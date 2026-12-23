"""pytest --record: run the pedal-changing tests on the byte simulator and record what the Python web app
sends (docs/browser design ADR-B3). Test-only: nothing in src/ changes.

- The worker's thread is replaced by a synchronous driver on a virtual clock. Operations a test submits back
  to back run back to back, with no idle work between them (PedalWorker._run only idles when its queue has
  been empty for 20 ms). Time passes only when the test waits: the test module's time.sleep/monotonic are
  mapped to the virtual clock, and each 20 ms of waiting is one idle tick on every live worker.
- Every message the host sends is recorded with the replies it triggered. Pedal traffic the test injects
  (notices, AUTO SAVE dumps) is recorded as unsolicited, at its position in the sequence.
- Worker operations, state pushes, sleeps and the tests' direct ops.* calls are recorded with their
  results. Temporary paths, timestamps and ids are normalised so transcripts are reproducible.

Transcripts go to tests/transcripts/<test>.json (only for tests that pass).
"""

from __future__ import annotations

import dataclasses
import functools
import json
import os as _os_mod
import re
from concurrent.futures import Future
from pathlib import Path

import mido
import pytest

OUT = Path(_os_mod.environ.get("SWEETSPOT_TRANSCRIPTS") or Path(__file__).parent / "transcripts")
RECORD_KEY = bytes(range(32))  # the origin key used while recording (tests/conftest.py otherwise makes a random one)
IDLE_S = 0.02


class VClock:
    def __init__(self):
        self.t = 0.0

    def now(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += max(0.0, dt)


class Recording:
    def __init__(self, tmp: Path):
        self.tmp = str(tmp)
        self.clock = VClock()
        self.events: list[dict] = []
        self.sends = 0
        self.depth = 0
        self.in_receive = False
        self.in_worker = False
        self.in_test = False  # test code running inside an app call (a hook): its changes are inputs
        self.workers: list = []
        self.sims: list = []
        self.tmp_path = tmp
        self.base_store: dict = {}
        self.base_pedal: dict = {}
        self.mtime_n = 0

    # -- inputs the test makes between steps (design ADR-B3: scenario inputs) -------------------------
    def store_snapshot(self) -> dict:
        import os
        snap = {}
        for p in sorted(self.tmp_path.rglob("*")):
            rel = str(p.relative_to(self.tmp_path))
            if rel.endswith(("log.txt", "origin.key")) or "/." in rel:
                continue
            try:
                if p.is_symlink():
                    snap[rel] = {"symlink": self.text(os.readlink(p))}
                elif p.is_file():
                    st = p.stat()
                    snap[rel] = {"hex": p.read_bytes().hex(), "mode": oct(st.st_mode & 0o777)}
                elif p.is_dir():
                    snap[rel] = {"dir": True, "mode": oct(p.stat().st_mode & 0o777)}
            except OSError as e:
                snap[rel] = {"unreadable": e.strerror}
        return snap

    def pedal_snapshot(self) -> dict:
        import hashlib
        out = {}
        for i, sm in enumerate(self.sims):
            d = {k: getattr(sm, k) for k in ("current", "present", "write_ack", "store_on_write", "store_mangled",
                                              "corrupt_read_at", "read_fail_after_write", "autosave_on_select",
                                              "setting_reply", "firmware", "model")}
            d["buffer"] = None if sm.buffer is None else sm.buffer.hex()
            d["store_tail"] = None if sm.store_tail is None else sm.store_tail.hex()
            d["select_fails"] = sorted(sm.select_fails)
            d["select_ignored"] = sorted(sm.select_ignored)
            d["late_store"] = None if sm.late_store is None else [sm.late_store[0], sm.late_store[1].hex(), sm.late_store[2]]
            d["slots"] = {j: b.hex() for j, b in enumerate(sm.slots)}
            d["before_ack"] = [b.hex() for b in sm.before_ack]
            out[i] = d
            out[i]["_h"] = hashlib.sha1(json.dumps(d, sort_keys=True, default=str).encode()).hexdigest()
        return out

    def inputs(self) -> None:
        """Record what the test changed since the last step: pedal state and backup files."""
        cur = self.pedal_snapshot()
        for i, d in cur.items():
            old = self.base_pedal.get(i, {})
            if d["_h"] != old.get("_h"):
                changed = {k: v for k, v in d.items() if k != "_h" and old.get(k) != v}
                if "slots" in changed and old:
                    changed["slots"] = {j: b for j, b in d["slots"].items() if old["slots"].get(j) != b}
                self.add("pedal_state", sim=i, changes=self.norm(changed))
        self.base_pedal = cur
        snap = self.store_snapshot()
        self.stamp(snap)
        diff = {k: v for k, v in snap.items() if self.base_store.get(k) != v}
        gone = [k for k in self.base_store if k not in snap]
        if diff or gone:
            self.add("store", put=self.norm(diff), delete=gone)
        self.base_store = snap

    def stamp(self, snap: dict) -> None:
        """Give files and folders that are new or changed since the last snapshot a modification time from
        the virtual clock, 1 ms apart in path order: listings sorted by mtime (worker list_backups) then
        follow the order things were made, the same on every machine (coarse file-system timestamps would
        otherwise leave ties to directory order)."""
        import os
        changed = [k for k, v in snap.items() if self.base_store.get(k) != v or k not in self.base_store]
        parents = {str(Path(k).parent) for k in changed} - {"."}
        for k in sorted(set(changed) | (parents & set(snap))):
            self.mtime_n += 1
            ns = 1_767_268_800_000_000_000 + int(self.clock.now() * 1e9) + self.mtime_n * 1_000_000
            try:
                os.utime(self.tmp_path / k, ns=(ns, ns), follow_symlinks=False)
            except (OSError, NotImplementedError):
                pass  # a file the test made unreadable or removed: its time doesn't matter

    def hook(self, fn, *a, **kw):
        """Run test code from inside a job (a sleep hook, a fault function): what it changes on the pedal or
        in the store is an input, recorded when it happens (the code's own changes before it are not)."""
        self.baseline()
        prev, self.in_test = self.in_test, True
        try:
            return fn(*a, **kw)
        finally:
            self.in_test = prev
            self.inputs()

    def app(self, fn, *a, **kw):
        """App code that test code inside a hook calls into (a pass-through to the real method): what the
        test changed so far comes first, and the app's own effects are not inputs."""
        if not self.in_test:
            return fn(*a, **kw)
        self.inputs()
        self.in_test = False
        try:
            return fn(*a, **kw)
        finally:
            self.baseline()
            self.in_test = True

    def baseline(self) -> None:
        """After a step: what exists now was made by the code under test, not by the test."""
        self.base_pedal = self.pedal_snapshot()
        snap = self.store_snapshot()
        self.stamp(snap)
        self.base_store = snap

    def add(self, kind: str, **kw) -> None:
        self.events.append({"t": round(self.clock.t * 1000, 3), "kind": kind, **kw})

    # -- normalisation ---------------------------------------------------------------------------------
    def norm(self, v):
        if isinstance(v, (bytes, bytearray)):
            return {"hex": bytes(v).hex()}
        if isinstance(v, Path):
            return self.text(str(v))
        if isinstance(v, str):
            return self.text(v)
        if isinstance(v, BaseException):
            return {"error": type(v).__name__, "message": self.text(str(v)), "kind": getattr(v, "kind", None)}
        if dataclasses.is_dataclass(v) and not isinstance(v, type):
            return {"$": type(v).__name__, **{f.name: self.norm(getattr(v, f.name)) for f in dataclasses.fields(v)}}
        if isinstance(v, dict):  # file mtimes are real filesystem times (and a spec-allowed difference)
            return {str(k): ("<mtime>" if k == "mtime" else self.norm(x)) for k, x in v.items()}
        if isinstance(v, (list, tuple, set, frozenset)):
            return [self.norm(x) for x in (sorted(v) if isinstance(v, (set, frozenset)) else v)]
        if callable(v):
            return "<fn>"
        if isinstance(v, (int, float, bool)) or v is None:
            return v
        return f"<{type(v).__name__}>"

    def text(self, s: str) -> str:
        s = s.replace(self.tmp, "<tmp>")
        s = s.replace(str(Path(self.tmp).parent), "<pytest>")  # pytest's base folder, wherever --basetemp puts it
        s = re.sub(r"/[^ '\"]*pytest-of-[^/]+/pytest-\d+", "<pytest>", s)  # pytest's numbered base folder
        s = re.sub(r"\d{8}-\d{6}-\d{6}-\d+", "<ts>", s)  # timestamped backup folders (ops.timestamped_dir)
        s = re.sub(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}:\d{2})?", "<iso>", s)
        s = re.sub(r"full-\d{8}-\d{6}", "full-<ts>", s)
        s = re.sub(r"\b\d{2}:\d{2}:\d{2}\b", "<time>", s)  # wall-clock times in log lines
        s = re.sub(r"pre-switch-\d{8}-\d{6}(-\d+)?", "pre-switch-<ts>", s)
        return s


REC: Recording | None = None
# Tests whose outcome depends on files outside the test (they skip on a clean clone): never recorded.
MACHINE_DEPENDENT = {"test_real_backups_all_valid_if_present"}


def _install(monkeypatch, rec: Recording) -> None:
    # --- time-derived names: datetime follows the virtual clock, the pid is fixed ---------------------
    import datetime as _dt
    import os as _os

    import sim

    from sweetspot import ops
    from sweetspot.web import editor as emod
    from sweetspot.web import worker as wmod
    base = _dt.datetime(2026, 1, 1, 12, 0, 0)

    calls = [0]

    class VDatetime(_dt.datetime):
        @classmethod
        def now(cls, tz=None):
            calls[0] += 1  # one microsecond per call: names stay unique (Python relies on it) and reproducible
            t = base + _dt.timedelta(seconds=rec.clock.now(), microseconds=calls[0])
            return t.replace(tzinfo=tz) if tz else t
    monkeypatch.setattr(ops, "datetime", VDatetime)
    monkeypatch.setattr(wmod, "datetime", VDatetime)
    monkeypatch.setattr(_os, "getpid", lambda: 4242)

    # --- the OS's MIDI port list: fixed, so transcripts don't depend on what's plugged in here ----------
    import mido as _mido
    monkeypatch.setattr(_mido, "get_input_names", lambda: ["Midi Through Port-0 14:0"])
    monkeypatch.setattr(_mido, "get_output_names", lambda: ["Midi Through Port-0 14:0"])

    # --- ids: deterministic tokens (session, plan and file ids), same format as secrets' -------------
    import secrets
    counter = [0]

    def token_hex(n=32):
        counter[0] += 1
        return f"{counter[0]:0{2 * n}x}"

    def token_urlsafe(n=32):
        counter[0] += 1
        return f"tok{counter[0]:0{max(4, n)}d}"
    monkeypatch.setattr(secrets, "token_hex", token_hex)
    monkeypatch.setattr(secrets, "token_urlsafe", token_urlsafe)

    # --- the simulator: sends, replies, unsolicited traffic --------------------------------------------
    class OutList(list):
        def append(self, x):
            if not rec.in_receive:
                if not rec.in_worker:
                    rec.inputs()  # what the test changed before injecting this comes first
                rec.add("unsolicited", msg=bytes(x).hex(), before_send=rec.sends)
            super().append(bytes(x))

        def extend(self, xs):
            for x in xs:
                self.append(x)

    orig_init = sim.Sim.__init__

    def sim_init(self, *a, **kw):
        orig_init(self, *a, **kw)
        self.out = OutList()
        rec.sims.append(self)
    monkeypatch.setattr(sim.Sim, "__init__", sim_init)

    orig_receive = sim.Sim.receive

    def receive(self, raw):
        if rec.in_test:
            return rec.app(receive, self, raw)
        if not self.present:
            try:
                return orig_receive(self, raw)
            except Exception as e:  # nothing reached the pedal
                rec.add("send_error", msg=bytes(raw).hex(), raised=rec.norm(e))
                raise
        idx = rec.sends
        rec.add("send", msg=bytes(raw).hex(), index=idx)
        rec.sends += 1
        n = len(self.out)
        rec.in_receive = True
        try:
            return orig_receive(self, raw)
        finally:
            rec.in_receive = False
            for r in self.out[n:]:
                rec.add("reply", msg=bytes(r).hex(), to=idx)
    monkeypatch.setattr(sim.Sim, "receive", receive)

    # --- the SimPedal's clock ------------------------------------------------------------------------
    orig_sp_init = sim.SimPedal.__init__

    def sp_init(self, *a, **kw):
        kw.setdefault("clock", rec.clock.now)
        kw.setdefault("idle", lambda: rec.clock.advance(0.002))
        orig_sp_init(self, *a, **kw)
    monkeypatch.setattr(sim.SimPedal, "__init__", sp_init)

    orig_sp_setattr = sim.SimPedal.__setattr__

    def sp_setattr(self, name, value):
        if callable(value) and not name.startswith("_") and hasattr(type(self), name) and name not in sim._SIM_ATTRS:
            rec.add("fault_set", method=name)

            def faulty(*a, _v=value, _n=name, **kw):
                try:
                    r = rec.hook(_v, *a, **kw) if (rec.in_worker or rec.depth) else _v(*a, **kw)
                    rec.add("fault_call", method=_n, args=rec.norm(list(a)), returned=rec.norm(r))
                    return r
                except Exception as e:
                    rec.add("fault_call", method=_n, args=rec.norm(list(a)), raised=rec.norm(e))
                    raise
            return object.__setattr__(self, name, faulty)
        return orig_sp_setattr(self, name, value)
    monkeypatch.setattr(sim.SimPedal, "__setattr__", sp_setattr)

    orig_select = sim.SimPedal.select

    def select(self, slot):
        try:
            return orig_select(self, slot)
        except Exception as e:
            rec.add("fault_call", method="select", args=[slot], raised=rec.norm(e), via="select_fails")
            raise
    monkeypatch.setattr(sim.SimPedal, "select", select)

    # --- the worker: synchronous, virtual clock --------------------------------------------------------
    orig_w_init = wmod.PedalWorker.__init__

    def w_init(self, *a, **kw):
        test_sleep = kw.get("sleep")

        def sleep(s, _ts=test_sleep):
            rec.add("sleep", seconds=s)
            rec.clock.advance(s)
            if _ts is not None:
                rec.hook(_ts, s)
        kw["sleep"] = sleep
        kw["clock"] = rec.clock.now
        factory = a[0] if a else kw.pop("pedal_factory")

        def pedal_factory(*fa, _f=factory, **fkw):
            try:
                p = _f(*fa, **fkw)
            except Exception as e:
                rec.add("factory", raised=rec.norm(e))
                raise
            rec.add("factory", opened=type(p).__name__)
            return p
        rec.add("worker_new", args=rec.norm({k: v for k, v in kw.items()
                                             if k in ("port", "allow_untested_firmware")}))
        orig_w_init(self, pedal_factory, *a[1:], **kw)
        rec.workers.append(self)
    monkeypatch.setattr(wmod.PedalWorker, "__init__", w_init)
    monkeypatch.setattr(wmod.PedalWorker, "start", lambda self: None)

    orig_w_setattr = wmod.PedalWorker.__setattr__

    def w_setattr(self, name, value):
        if not rec.in_worker and rec.workers and self in rec.workers and name in (
                "_next_heartbeat", "_dirty_at", "allow_untested", "_stored_seen", "status", "_library"):
            rec.add("worker_state", name=name, value=rec.norm(value))
        return orig_w_setattr(self, name, value)
    monkeypatch.setattr(wmod.PedalWorker, "__setattr__", w_setattr)

    orig_handle = wmod.PedalWorker._handle_events

    def handle_events(self, evs, *a, **kw):
        if not rec.in_worker:
            rec.add("handle_events", msgs=[bytes(e).hex() for e in evs])
            rec.in_worker = True
            try:
                return orig_handle(self, evs, *a, **kw)
            finally:
                rec.in_worker = False
        return orig_handle(self, evs, *a, **kw)
    monkeypatch.setattr(wmod.PedalWorker, "_handle_events", handle_events)

    for mname in ("_choose_mm",):  # worker logic the tests call directly (test_web_editor.test_mm_choice)
        orig_m = getattr(wmod.PedalWorker, mname)

        def direct(self, *a, _o=orig_m, _n=mname, **kw):
            if rec.in_worker or rec.depth:
                return _o(self, *a, **kw)
            rec.inputs()
            rec.add("call", fn=f"worker.{_n}", args=rec.norm(list(a)), kwargs=rec.norm(kw),
                    library=rec.norm(getattr(self, "_library", None)))
            rec.depth += 1
            try:
                r = _o(self, *a, **kw)
            except Exception as e:
                rec.add("result", error=rec.norm(e))
                raise
            finally:
                rec.depth -= 1
            rec.add("result", value=rec.norm(r))
            return r
        monkeypatch.setattr(wmod.PedalWorker, mname, direct)

    # the tests' own Pedal calls (a helper reading the playing patch, FakePedal().identity()): their bytes
    # are the test's, not the app's, so they are marked with a call event
    from sweetspot.device import Pedal
    for pname in ("identity", "info", "location", "current_patch", "read_slot", "select", "edit_mode", "set_param",
                  "set_tempo", "set_setting", "tuner", "write_slot"):
        orig_p = getattr(Pedal, pname)

        def test_call(self, *a, _o=orig_p, _n=pname, **kw):
            if rec.in_worker or rec.depth:
                return _o(self, *a, **kw)
            rec.inputs()
            rec.add("call", fn=f"pedal.{_n}", args=rec.norm(list(a)), kwargs=rec.norm(kw))
            rec.depth += 1
            try:
                r = _o(self, *a, **kw)
            except Exception as e:
                rec.add("result", error=rec.norm(e))
                raise
            finally:
                rec.depth -= 1
                rec.baseline()
            rec.add("result", value=rec.norm(r))
            return r
        monkeypatch.setattr(Pedal, pname, test_call)
    monkeypatch.setattr(wmod.PedalWorker, "join", lambda self, timeout=None: None)

    def stop(self):
        self._stop.set()
        self._close()
    monkeypatch.setattr(wmod.PedalWorker, "stop", stop)

    def tick(w):
        rec.inputs()
        rec.add("tick")
        rec.in_worker = True
        try:
            w._idle()
        finally:
            rec.in_worker = False
            rec.baseline()

    def tick_all():  # one 20 ms poll interval: every live worker polls once
        rec.clock.advance(IDLE_S)
        for w in list(rec.workers):
            if not w._stop.is_set():
                tick(w)
    rec.tick_all = tick_all

    def run_one(self, op, args, conn, fut):
        if getattr(fut, "_rec_queued", False):
            rec.add("start", op=op)  # a queued op starts once the job before it is done
        rec.in_worker = True
        self.busy_with, self._conn = op, conn
        try:
            res = self._dispatch(op, dict(args or {}))
            rec.add("result", value=rec.norm(res))
            fut.set_result(res)
        except wmod.CommandError as e:
            rec.add("result", error=rec.norm(e))
            fut.set_exception(e)
        finally:
            self.busy_with = self._conn = None
            rec.in_worker = False
            rec.baseline()

    def submit(self, op, args=None, conn=None):
        fut: Future = Future()
        if self._stop.is_set():
            fut.set_exception(wmod.CommandError("internal", "Sweetspot is shutting down."))
            return fut
        if self.busy_with is not None:  # submitted while a job runs (from a sleep or fault hook): queued, as in
            rec.add("op", op=op, args=rec.norm(dict(args or {})), conn=conn, queued=True)  # _run
            fut._rec_queued = True
            self.__dict__.setdefault("_rec_queue", []).append((op, args, conn, fut))
            return fut
        rec.inputs()
        rec.add("op", op=op, args=rec.norm(dict(args or {})), conn=conn)
        run_one(self, op, args, conn, fut)
        q = self.__dict__.get("_rec_queue", [])
        while q:  # what queued during the job runs next, back to back (no idle: the queue isn't empty)
            run_one(self, *q.pop(0))
        return fut
    monkeypatch.setattr(wmod.PedalWorker, "submit", submit)

    orig_emit = wmod.PedalWorker._emit

    def emit(self, msg):
        rec.add("push", value=rec.norm(msg))
        return orig_emit(self, msg)
    monkeypatch.setattr(wmod.PedalWorker, "_emit", emit)

    class _ETime:
        def __getattr__(self, n):
            import time as real
            return getattr(real, n)

        @staticmethod
        def monotonic():
            return rec.clock.now()
    monkeypatch.setattr(emod, "time", _ETime())
    for cls in [c for c in vars(emod).values() if isinstance(c, type) and dataclasses.is_dataclass(c)
                and "created" in {f.name for f in dataclasses.fields(c)}]:
        orig_ci = cls.__init__

        def c_init(self, *a, _o=orig_ci, **kw):
            _o(self, *a, **kw)
            if "created" not in kw:
                object.__setattr__(self, "created", rec.clock.now())
        monkeypatch.setattr(cls, "__init__", c_init)

    # --- the tests' direct ops.* calls (depth 0 only) -------------------------------------------------
    for name in ("safe_write", "restore", "backup", "prepare_write", "run_plan", "prepare_restore", "plan_restore",
                 "settle_check", "check_target", "load_backup", "save_pedal_copy", "refuse_if_selected",
                 "pedal_origin", "manifest_trusted"):  # trust checks (design ADR-B7)
        fn = getattr(ops, name)

        def wrapped(*a, _fn=fn, _name=name, **kw):
            if rec.depth or rec.in_worker:  # nested, or the worker's own call (already recorded as its op)
                return rec.app(_fn, *a, **kw)
            rec.depth += 1
            rec.inputs()
            if callable(kw.get("sleep")):
                kw["sleep"] = rec_sleep(kw["sleep"], test_code=True)
            rec.add("call", fn=f"ops.{_name}", args=rec.norm([x for x in a if not hasattr(x, "sim")]), kwargs=rec.norm(kw))
            try:
                res = _fn(*a, **kw)
                rec.add("result", value=rec.norm(res))
                return res
            except Exception as e:
                rec.add("result", error=rec.norm(e))
                raise
            finally:
                rec.depth -= 1
                rec.baseline()
        monkeypatch.setattr(ops, name, functools.update_wrapper(wrapped, fn))

    # app functions a test's fault may capture and call through to (real = ops._durable_write): inside a
    # hook, what they do is the app's own effect, not a test input
    for name in ("_durable_write",):
        fn = getattr(ops, name)

        def app_only(*a, _fn=fn, **kw):
            return rec.app(_fn, *a, **kw)
        monkeypatch.setattr(ops, name, functools.update_wrapper(app_only, fn))

    def rec_sleep(inner, test_code=False):
        def sleep(s, _inner=inner):
            rec.add("sleep", seconds=s)
            rec.clock.advance(s)
            return rec.hook(_inner, s) if test_code else _inner(s)
        return sleep
    # the default sleep ops uses when none is passed (conftest's no_real_sleep replaced it)
    import time as _time
    monkeypatch.setattr(_time, "sleep", rec_sleep(_time.sleep))


def _record_patches(monkeypatch, rec: Recording) -> None:
    """From here on, every monkeypatch the test makes is an input: record its target and value, and every
    call a patched function receives, with what it returned or raised (design ADR-B3: faults)."""
    import inspect

    def target_name(t, name):
        if isinstance(t, str):
            return t
        return f"{getattr(t, '__name__', type(t).__name__)}.{name}"

    def wrap(label, v):
        if not (inspect.isfunction(v) or inspect.ismethod(v) or inspect.isbuiltin(v)):
            return v

        if label.endswith("time.sleep"):  # the test's own sleep (a fake clock): still a wait the code made
            @functools.wraps(v)
            def slept(s, *a, **kw):
                rec.add("sleep", seconds=s)
                r = v(s, *a, **kw)
                rec.clock.advance(s)
                return r
            return slept

        @functools.wraps(v)
        def patched(*a, **kw):
            try:
                r = rec.hook(v, *a, **kw) if (rec.in_worker or rec.depth) else v(*a, **kw)
            except BaseException as e:
                rec.add("fault_call", target=label, args=rec.norm([x for x in a if not hasattr(x, "sim")]),
                        kwargs=rec.norm(kw), raised=rec.norm(e))
                raise
            rec.add("fault_call", target=label, args=rec.norm([x for x in a if not hasattr(x, "sim")]),
                    kwargs=rec.norm(kw), returned=rec.norm(r))
            return r
        return patched

    orig_setattr, orig_setitem = monkeypatch.setattr, monkeypatch.setitem
    orig_delattr, orig_delitem = monkeypatch.delattr, monkeypatch.delitem

    def setattr_(target, name, value=None, *a, **kw):
        if isinstance(target, str) and value is None and not isinstance(name, str):
            label, value = target, name
            rec.add("patch", target=label, value=rec.norm(value))
            return orig_setattr(target, wrap(label, value), *a, **kw)
        label = target_name(target, name)
        rec.add("patch", target=label, value=rec.norm(value))
        if hasattr(target, "sim"):  # a SimPedal method: its calls are recorded by the SimPedal hook
            return orig_setattr(target, name, value, *a, **kw)
        return orig_setattr(target, name, wrap(label, value), *a, **kw)

    import gc

    def owner(dic):  # which module-level table the test edits (e.g. settings.BY_KEY)
        for ref in gc.get_referrers(dic):
            if isinstance(ref, dict) and "__name__" in ref:
                for k, v in ref.items():
                    if v is dic:
                        return f"{ref['__name__']}.{k}"
        return type(dic).__name__

    def setitem_(dic, name, value):
        rec.add("patch_item", table=owner(dic), key=rec.norm(name), value=rec.norm(value))
        return orig_setitem(dic, name, value)

    def delattr_(target, name=None, *a, **kw):
        rec.add("patch_del", target=target_name(target, name) if name else target)
        return orig_delattr(target, name, *a, **kw) if name else orig_delattr(target, *a, **kw)

    def delitem_(dic, name, *a, **kw):
        rec.add("patch_del_item", table=owner(dic), key=rec.norm(name))
        return orig_delitem(dic, name, *a, **kw)
    monkeypatch.setattr = setattr_
    monkeypatch.setitem = setitem_
    monkeypatch.delattr = delattr_
    monkeypatch.delitem = delitem_


def _install_wire(monkeypatch, rec: Recording, mod) -> None:
    """test_write_integration.py drives a real Pedal over its own wire-level fake (WirePedal): record that
    port's traffic, port errors and the test's clock; the CLI's ops calls are recorded by _install."""
    from sweetspot.device import Pedal
    orig_send = mod.WirePedal.send

    def send(self, msg):
        idx = rec.sends
        raw = bytes(msg.bytes())
        n = len(self.pending)
        rec.in_receive = True
        try:
            orig_send(self, msg)
        except Exception as e:
            if not getattr(self, "_rec_in_send", False):
                rec.add("send_error", msg=raw.hex(), raised=rec.norm(e))
            raise
        finally:
            rec.in_receive = False
        rec.add("send", msg=raw.hex(), index=idx)
        rec.sends += 1
        for m in self.pending[n:]:
            rec.add("reply", msg=bytes(m.bytes()).hex(), to=idx)
    monkeypatch.setattr(mod.WirePedal, "send", send)
    # subclasses that override send (an upload that raises): their errors are port errors too
    for cls in [c for c in vars(mod).values() if isinstance(c, type) and issubclass(c, mod.WirePedal)
                and c is not mod.WirePedal and "send" in vars(c)]:
        own_send = vars(cls)["send"]

        def sub_send(self, msg, _o=own_send):
            if getattr(self, "_rec_in_send", False):
                return _o(self, msg)
            object.__setattr__(self, "_rec_in_send", True)
            try:
                return _o(self, msg)
            except Exception as e:
                rec.add("send_error", msg=bytes(msg.bytes()).hex(), raised=rec.norm(e))
                raise
            finally:
                object.__setattr__(self, "_rec_in_send", False)
        monkeypatch.setattr(cls, "send", sub_send)
    orig_pedal_init = Pedal.__init__

    def pedal_init(self, *a, clock=None, **kw):
        if clock is not None:
            def vclock(_c=clock):
                t = _c()
                rec.clock.t = t
                return t
            kw["clock"] = vclock
        orig_pedal_init(self, *a, **kw)
    monkeypatch.setattr(Pedal, "__init__", pedal_init)
    orig_wp_setattr = mod.WirePedal.__setattr__
    orig_wp_init = mod.WirePedal.__init__

    def wp_init(self, *a, **kw):
        orig_wp_init(self, *a, **kw)
        rec.add("wire_pedal", cls=type(self).__name__, args=rec.norm(list(a)), kwargs=rec.norm(kw),
                state=rec.norm({k: v for k, v in vars(self).items() if k not in ("pending", "sent", "slots")}))
        object.__setattr__(self, "_rec_ready", True)
    monkeypatch.setattr(mod.WirePedal, "__init__", wp_init)

    def wp_setattr(self, name, value):
        if getattr(self, "_rec_ready", False) and not rec.in_receive and not getattr(self, "_rec_in_send", False) \
                and name not in ("pending", "sent", "_rec_in_send"):
            rec.add("pedal_state", changes={name: rec.norm(value)})
        return orig_wp_setattr(self, name, value)
    monkeypatch.setattr(mod.WirePedal, "__setattr__", wp_setattr)


def _install_transport(monkeypatch, rec: Recording, mod) -> None:
    """test_device.py drives Pedal through its own fake ports: record those ports' traffic and the tests'
    direct Pedal calls (design ADR-B3, transport-level scenarios)."""
    from sweetspot.device import Pedal

    orig_ports_init = mod.Ports.__init__

    def ports_init(self, *a, **kw):
        orig_ports_init(self, *a, **kw)
        self.pending = _PendingList(rec)
    monkeypatch.setattr(mod.Ports, "__init__", ports_init)
    orig_ports_setattr = mod.Ports.__setattr__

    def ports_setattr(self, name, value):
        if name == "pending" and not isinstance(value, _PendingList):
            old = {id(m) for m in getattr(self, "pending", [])}
            lst = _PendingList(rec)
            for m in value:  # a list the test assigns: the new messages are traffic it injects
                (lst.append if id(m) not in old else super(_PendingList, lst).append)(m)
            value = lst
        return orig_ports_setattr(self, name, value)
    monkeypatch.setattr(mod.Ports, "__setattr__", ports_setattr)

    def send(self, msg):
        idx = rec.sends
        raw = bytes(msg.bytes())
        rec.add("send", msg=raw.hex(), index=idx)
        rec.sends += 1
        rec.in_receive = True
        try:
            replies = [mido.Message.from_bytes(list(r)) for r in self.responder(raw)]
        finally:
            rec.in_receive = False
        self.sent.append(raw)
        self.pending = _PendingList(rec, list(self.pending) + replies)
        for m in replies:
            rec.add("reply", msg=bytes(m.bytes()).hex(), to=idx)
    monkeypatch.setattr(mod.Ports, "send", send)
    if hasattr(mod, "Clock"):  # the test's own clock drives the recording's time
        orig_now = mod.Clock.now

        def now(self):
            t = orig_now(self)
            rec.clock.t = t
            return t
        monkeypatch.setattr(mod.Clock, "now", now)
    orig_pedal_init = Pedal.__init__

    def pedal_init(self, *a, **kw):
        if rec.depth:
            return orig_pedal_init(self, *a, **kw)
        rec.add("call", fn="pedal.open", args=[], kwargs={})
        try:
            orig_pedal_init(self, *a, **kw)
            rec.add("result", value=None)
        except Exception as e:
            rec.add("result", error=rec.norm(e))
            raise
    monkeypatch.setattr(Pedal, "__init__", pedal_init)

    def pedal_setattr(self, name, value):
        if name == "_port_name" and not rec.depth and not rec.in_worker and hasattr(self, "_port_name"):
            rec.add("pedal_state", changes={name: rec.norm(value)})  # the test renames the OS port
        object.__setattr__(self, name, value)
    monkeypatch.setattr(Pedal, "__setattr__", pedal_setattr)
    for name in ("identity", "info", "location", "current_patch", "read_slot", "select", "edit_mode", "set_param",
                 "set_tempo", "set_setting", "tuner", "write_slot", "hold_events", "poll_events", "drain", "send",
                 "port_present", "events", "close"):
        fn = getattr(Pedal, name)

        def wrapped(self, *a, _fn=fn, _name=name, **kw):
            if rec.depth:
                return _fn(self, *a, **kw)
            if _name == "events":  # a generator: record each message it yields
                rec.add("call", fn="pedal.events", args=[], kwargs={})

                inner = _fn(self, *a, **kw)

                def gen(_g=inner):
                    try:
                        for m in _g:
                            rec.add("yield", msg=bytes(m).hex())
                            yield m
                    finally:
                        rec.add("call", fn="pedal.events.close", args=[], kwargs={})
                        _g.close()
                return gen()
            rec.depth += 1
            rec.add("call", fn=f"pedal.{_name}", args=rec.norm(list(a)), kwargs=rec.norm(kw))
            try:
                res = _fn(self, *a, **kw)
                rec.add("result", value=rec.norm(res))
                return res
            except Exception as e:
                rec.add("result", error=rec.norm(e))
                raise
            finally:
                rec.depth -= 1
        monkeypatch.setattr(Pedal, name, wrapped)


class _PendingList(list):
    """test_device's Ports.pending: messages the test pushes in directly are unsolicited traffic."""

    def __init__(self, rec, items=()):
        super().__init__(items)
        self.rec = rec

    def append(self, m):
        if not self.rec.in_receive:
            self.rec.add("unsolicited", msg=bytes(m.bytes()).hex(), before_send=self.rec.sends)
        super().append(m)


class _Time:
    """The test module's `time`: waiting advances the virtual clock and runs idle ticks."""

    def __init__(self, rec: Recording):
        import time as real
        self._rec, self._real = rec, real

    def sleep(self, s: float) -> None:
        start = self._rec.clock.now()
        n = max(1, int(s / IDLE_S + 1e-9))  # each full 20 ms interval is one idle poll
        for _ in range(n):
            self._rec.tick_all()
        self._rec.clock.t = max(self._rec.clock.t, start + s)  # the clock advances by exactly the wait

    def monotonic(self) -> float:
        return self._rec.clock.now()

    def __getattr__(self, name):
        return getattr(self._real, name)


BLOB_MIN = 200


def _blobs(events: list[dict], blobs: dict) -> list[dict]:
    """Large hex strings and large values are stored once in tests/transcripts/_blobs.json, by hash."""
    import hashlib

    def ref(text: str) -> str:
        h = hashlib.sha1(text.encode()).hexdigest()[:16]
        blobs[h] = text
        return "@" + h

    def walk(v):
        """Bottom-up: large hex strings, and any nested value whose JSON is >= 1000 chars, become blob refs,
        so a value repeated inside different results (the editor's effect catalog) is stored once."""
        if isinstance(v, str) and len(v) >= BLOB_MIN and re.fullmatch(r"[0-9a-f]+", v):
            return ref(v)
        if isinstance(v, dict):
            v = {k: walk(x) for k, x in v.items()}
        elif isinstance(v, list):
            v = [walk(x) for x in v]
        else:
            return v
        s = json.dumps(v, sort_keys=True, separators=(",", ":"))
        return {"$blob": ref(s)} if len(s) >= 1000 else v
    out = [{k: walk(x) for k, x in e.items()} for e in events]  # the event itself stays readable
    return out


@pytest.fixture(autouse=True)
def _record(request, monkeypatch, tmp_path):
    global REC
    if not request.config.getoption("--record"):
        yield
        return
    request.getfixturevalue("sim_reconnects")  # conftest's own patches come before the test's (not recorded)
    REC = Recording(tmp_path)
    # a fixed signing key, so MACs are reproducible (the JS replay imports the same raw key)
    import os
    request.getfixturevalue("origin_key")
    kp = os.environ["SWEETSPOT_ORIGIN_KEY"]
    fd = os.open(kp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.write(fd, RECORD_KEY)
    os.close(fd)
    _install(monkeypatch, REC)
    if hasattr(request.module, "time"):
        monkeypatch.setattr(request.module, "time", _Time(REC))
    if request.module.__name__ == "test_device":
        _install_transport(monkeypatch, REC, request.module)
    if request.module.__name__ == "test_write_integration":
        _install_wire(monkeypatch, REC, request.module)
    old_umask = os.umask(0o022)  # file modes in store snapshots don't depend on the recording machine
    REC.baseline()
    _record_patches(monkeypatch, REC)
    try:
        yield
    finally:
        os.umask(old_umask)
    rep = getattr(request.node, "rep_call", None)
    if rep is not None and rep.passed and request.node.originalname not in MACHINE_DEPENDENT:
        OUT.mkdir(exist_ok=True)
        name = re.sub(r"[^A-Za-z0-9_.-]+", "_", request.node.nodeid.replace("tests/", ""))
        bp = OUT / "_blobs.json"
        blobs = json.loads(bp.read_text()) if bp.exists() else {}
        events = _blobs(REC.events, blobs)
        bp.write_text(json.dumps(blobs, sort_keys=True, separators=(",", ":")) + "\n")
        (OUT / f"{name}.json").write_text(json.dumps({"test": request.node.nodeid, "events": events},
                                                     sort_keys=True, separators=(",", ":")) + "\n")
    REC = None


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    rep = outcome.get_result()
    if rep.when == "call":
        item.rep_call = rep


# ---- HX One mode: pytest --record-hx (docs/hxone design ADR-H10, contract C9, task 11) ----------------
# The HX One tests drive sweetspot.hxone directly (there is no web worker for it). Each test that talks to the
# simulator is recorded as tests/transcripts/hx/<test>.json:
#   {"v":1,"device":"hxone","sim":{…initial knobs…},"sessions":[…],"steps":[…],"wire":[…],"results":[…],"store":[…]}
# - steps: the test's top-level calls of sweetspot.hxone.ops functions and HxSession methods, with their arguments,
#   the session they ran on and the virtual time they started at;
# - wire: every message each session's Wire sent ("send"), refused at its guard ("refused") or received
#   ("recv"), in order, with the virtual time (t in ms, rounded; s in seconds, exact), the wire index and the step
#   it happened in; "cancel" marks where the test set the job's
#   cancel flag;
# - results: per step, the value (or error), the session's state and log lines after it, and the learned pairs;
# - store: every file of every backup folder (hxone-…) the test ended with, as {path, sha256}.
# Backup times come from a virtual datetime (HX_BASE + the session's clock, in UTC), and the signing key is
# RECORD_KEY, so folder names, meta.json and its MAC are the same on every machine. The JS replay
# (webtests/hx_replay.test.js) runs the same steps against web/hxone and must match all of it.

HX_OUT = Path(_os_mod.environ.get("SWEETSPOT_TRANSCRIPTS_HX") or Path(__file__).parent / "transcripts" / "hx")
HX_MODULES = {"test_hx_scenarios", "test_hx_gates", "test_hx_session"}
HX_SESSION_METHODS = ("connect", "ping", "count", "query_state", "poll", "read_name", "read_record", "select",
                      "write_record", "cc", "set_channel")
HX_OPS = ("backup", "import_file", "write_job", "restore", "copy", "swap", "edit", "rename", "set_expression",
          "change_model", "select", "read")


class HxRecording:
    def __init__(self, tmp: Path):
        self.tmp = str(tmp)
        self.tmp_path = tmp
        self.sim: dict | None = None
        self.sessions: list[dict] = []
        self.steps: list[dict] = []
        self.results: list[dict] = []
        self.wire: list[dict] = []
        self.depth = 0
        self._wires: dict[int, int] = {}  # id(Wire) -> index
        self._clocks: dict[int, int] = {}  # id(clock) -> index
        self._sessions: dict[int, int] = {}  # id(HxSession) -> index
        self._objs: list = []  # keep recorded objects alive, so ids stay unique
        self.clock = None  # the clock of the running step (for the virtual datetime)
        self.last_clock = None

    # -- indexes ---------------------------------------------------------------------------------------
    def clock_index(self, clock) -> int:
        self._objs.append(clock)
        return self._clocks.setdefault(id(clock), len(self._clocks))

    def wire_index(self, wire) -> int | None:
        return self._wires.get(id(wire))

    def session_index(self, session) -> int | None:
        return self._sessions.get(id(session))

    def now_ms(self, clock) -> float:
        return round(clock() * 1000, 6)

    # -- normalisation ---------------------------------------------------------------------------------
    def text(self, s: str) -> str:
        return s.replace(self.tmp, "<tmp>")

    def path(self, p) -> str:
        p = Path(p)
        try:
            return str(p.relative_to(self.tmp_path))
        except ValueError:
            return self.text(str(p))

    def norm(self, v):
        from sweetspot.hxone import guard, ops, session
        from sweetspot.hxone.models import Models
        if v is None or isinstance(v, (bool, int, float)):
            return v
        if isinstance(v, str):
            return self.text(v)
        if isinstance(v, (bytes, bytearray)):
            return bytes(v).hex()
        if isinstance(v, Path):
            return self.path(v)
        if isinstance(v, BaseException):
            return {"error": type(v).__name__, "message": self.text(str(v)), "kind": getattr(v, "kind", None)}
        if isinstance(v, session.HxSession):
            return {"$session": self.session_index(v)}
        if isinstance(v, Models):
            owner = next((i for i, s in enumerate(self._objs) if isinstance(s, session.HxSession) and s.models is v),
                         None)
            return {"$models": self.session_index(self._objs[owner]) if owner is not None else None}
        if v is guard._token:
            return {"$cap": "write"}
        if isinstance(v, ops.Opts):
            return {"allow_untested": v.allow_untested, "discard_pedal_edits": v.discard_pedal_edits,
                    "globals_from_file": v.globals_from_file, "overwrite": v.overwrite, "cancel": v.cancel.is_set()}
        if isinstance(v, (_HxCancel, threading_event_type())):
            return {"$cancel": v.is_set()}
        if isinstance(v, ops.JobResult):
            return {"code": v.code, "outcome": v.outcome, "message": self.text(v.message), "written": list(v.written),
                    "skipped": [[s, self.text(w)] for s, w in v.skipped], "needs": v.needs, "backup_id": v.backup_id,
                    "backup_path": None if v.backup_path is None else self.path(v.backup_path), "slot": v.slot,
                    **({} if v.not_reloaded is None else {"not_reloaded": v.not_reloaded})}
        if isinstance(v, ops.BackupRef):
            return {"path": self.path(v.path), "id": v.id, "invalid": dict(v.invalid)}
        if isinstance(v, session.Record):
            return {"n": v.n, "body": v.body.hex(), "problems": list(v.problems)}
        if isinstance(v, session.Identity):
            return {"firmware": v.firmware, "version": v.version.hex(), "display": v.display, "tested": v.tested}
        if isinstance(v, session.State):
            return {"current": v.current, "unsaved": v.unsaved}
        if isinstance(v, ops.Source):
            return {"kind": v.kind, "trusted": v.trusted, "firmware": v.firmware,
                    "base": None if v.base is None else v.base.hex()}
        if isinstance(v, dict):
            return [[self.norm(k), self.norm(x)] for k, x in v.items()]  # keys may be ints (edit's changes)
        if isinstance(v, (list, tuple)):
            return [self.norm(x) for x in v]
        return f"<{type(v).__name__}>"

    # -- events ----------------------------------------------------------------------------------------
    def add_wire(self, wire, kind: str, raw: bytes = b"", **kw) -> None:
        i = self.wire_index(wire)
        if i is None:
            return
        self.wire.append({"w": i, "t": self.now_ms(wire._clock), "s": wire._clock(), "step": len(self.steps) - 1,
                          "dir": kind, "hex": bytes(raw).hex(), **kw})

    def step(self, op: str, fn, args: dict, session=None):
        """A top-level call by the test: recorded with its result. Calls inside it are the code under test."""
        if self.depth:
            return fn()
        clock = session.wire._clock if session is not None else self.last_clock
        before_log = len(session.log) if session is not None else 0
        entry: dict = {"op": op, "args": {k: self.norm(v) for k, v in args.items()}}
        if session is not None:
            entry["session"] = self.session_index(session)
        if clock is not None:
            entry["t"] = self.now_ms(clock)
            entry["s"] = clock()  # exact (t is rounded): the replay starts the step at this virtual time
            entry["clock"] = self._clocks.get(id(clock))
        roots = [v for k, v in args.items() if k == "backup_root"]
        if roots and Path(roots[0]).exists() and not Path(roots[0]).is_dir():
            entry["root_is_a_file"] = True  # the store can't be written (the "no store" gate)
        self.steps.append(entry)
        self.depth += 1
        prev, self.clock = self.clock, clock
        out: dict = {}
        try:
            value = fn()
            out["value"] = self.norm(value)
            return value
        except BaseException as e:
            out["value"] = self.norm(e)
            raise
        finally:
            self.depth -= 1
            self.clock = prev
            if session is not None:
                out["state"] = self.norm(session.state)
                out["log"] = [self.text(line) for line in session.log[before_log:]]
                if session.models is not None:
                    out["learned"] = session.models.export()["pairs"]
            self.results.append(out)

    def store(self) -> list[dict]:
        import hashlib
        out = []
        for p in sorted(self.tmp_path.rglob("*")):
            if p.is_file() and any(part.startswith("hxone-") for part in p.relative_to(self.tmp_path).parts[:-1]):
                out.append({"path": str(p.relative_to(self.tmp_path)), "sha256": hashlib.sha256(p.read_bytes()).hexdigest()})
        return out


def threading_event_type():
    import threading
    return threading.Event


class _HxCancel:
    """A job's cancel flag: when the test sets it (from inside the job), the point is marked in the wire."""

    def __init__(self, rec: HxRecording, inner, wire) -> None:
        self._rec, self._inner, self._wire = rec, inner, wire

    def set(self) -> None:
        if not self._inner.is_set():
            self._rec.add_wire(self._wire, "cancel")
        self._inner.set()

    def is_set(self) -> bool:
        return self._inner.is_set()

    def clear(self) -> None:
        self._inner.clear()

    def wait(self, timeout=None):
        return self._inner.wait(timeout)




def _install_hx(monkeypatch, rec: HxRecording) -> None:
    import inspect
    from datetime import UTC, datetime, timedelta

    import sim_hx

    from sweetspot import wire as wire_mod
    from sweetspot.hxone import ops, session

    base = datetime(2026, 12, 20, tzinfo=UTC)

    class VDateTime(datetime):
        @classmethod
        def now(cls, tz=None):  # type: ignore[override]
            clock = rec.clock or rec.last_clock
            d = base + timedelta(seconds=clock() if clock is not None else 0.0)
            return cls(d.year, d.month, d.day, d.hour, d.minute, d.second, d.microsecond, tzinfo=UTC)

        def astimezone(self, tz=None):  # the recording's "local" time is UTC, on every machine
            return self if tz is None else super().astimezone(tz)

    monkeypatch.setattr(ops, "datetime", VDateTime)

    sim_init = sim_hx.SimHx.__init__

    def sim_init_(self, *a, **kw):
        sim_init(self, *a, **kw)
        if rec.sim is None:
            rec.sim = {"faults": {k: rec.norm(v) for k, v in self.faults.items()}, "firmware": self.firmware, "current": self.current,
                       "unsaved": self.unsaved}
    monkeypatch.setattr(sim_hx.SimHx, "__init__", sim_init_)

    w_init, w_send, w_drain = wire_mod.Wire.__init__, wire_mod.Wire.send, wire_mod.Wire.drain

    def w_init_(self, *a, **kw):
        w_init(self, *a, **kw)
        rec._objs.append(self)
        rec._wires[id(self)] = len(rec._wires)
        rec.clock_index(self._clock)
        rec.last_clock = self._clock

    def w_send_(self, raw, cap=None):
        from sweetspot.hxone import guard
        try:
            w_send(self, raw, cap)
        except guard.UnsafeMessage:
            rec.add_wire(self, "refused", raw)
            raise
        except OSError as e:
            rec.add_wire(self, "send", raw, error=str(e))
            raise
        rec.add_wire(self, "send", raw)

    def w_drain_(self):
        got = w_drain(self)
        for raw in got:
            rec.add_wire(self, "recv", raw)
        return got
    monkeypatch.setattr(wire_mod.Wire, "__init__", w_init_)
    monkeypatch.setattr(wire_mod.Wire, "send", w_send_)
    monkeypatch.setattr(wire_mod.Wire, "drain", w_drain_)

    s_init = session.HxSession.__init__

    def s_init_(self, wire, **kw):
        s_init(self, wire, **kw)
        rec._objs.append(self)
        rec._sessions[id(self)] = len(rec.sessions)
        desc = None
        if self.models is not None:
            from sweetspot.hxone.models import shipped
            data = shipped()
            without = sorted(k for k in data["pairs"] if k not in self.models.data["pairs"])
            desc = {"without": without, "learned": self.models.export()["pairs"]}
        rec.sessions.append({"wire": rec.wire_index(wire), "clock": rec._clocks.get(id(wire._clock)), "models": desc,
                             "channel": self.channel, "timeout": self.timeout, "globals_timeout": self.globals_timeout})
    monkeypatch.setattr(session.HxSession, "__init__", s_init_)

    def method(name):
        real = getattr(session.HxSession, name)
        params = list(inspect.signature(real).parameters)[1:]

        def wrapped(self, *a, **kw):
            args = dict(zip(params, a, strict=False)) | kw
            return rec.step(f"session.{name}", lambda: real(self, *a, **kw), args, session=self)
        return wrapped
    for name in HX_SESSION_METHODS:
        monkeypatch.setattr(session.HxSession, name, method(name))

    def op(name):
        real = getattr(ops, name)
        params = list(inspect.signature(real).parameters)

        def wrapped(*a, **kw):
            args = dict(zip(params, a, strict=False)) | kw
            sess = args.pop("session", None)
            if rec.depth == 0:
                for k in ("opts", "cancel"):
                    o = args.get(k)
                    target = o if isinstance(o, ops.Opts) else None
                    if target is not None and not isinstance(target.cancel, _HxCancel):
                        target.cancel = _HxCancel(rec, target.cancel, sess.wire if sess is not None else None)
            return rec.step(name, lambda: real(*a, **kw), args, session=sess)
        return wrapped
    for name in HX_OPS:
        monkeypatch.setattr(ops, name, op(name))


HXREC: HxRecording | None = None


@pytest.fixture(autouse=True)
def _record_hx(request, monkeypatch, tmp_path):
    global HXREC
    if not request.config.getoption("--record-hx") or request.module.__name__ not in HX_MODULES:
        yield
        return
    import os
    request.getfixturevalue("origin_key")
    kp = os.environ["SWEETSPOT_ORIGIN_KEY"]
    fd = os.open(kp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.write(fd, RECORD_KEY)
    os.close(fd)
    HXREC = HxRecording(tmp_path)
    _install_hx(monkeypatch, HXREC)
    yield
    rep = getattr(request.node, "rep_call", None)
    rec, HXREC = HXREC, None
    if rep is None or not rep.passed or not rec.steps:
        return
    HX_OUT.mkdir(parents=True, exist_ok=True)
    name = re.sub(r"[^A-Za-z0-9_.-]+", "_", request.node.nodeid.replace("tests/", ""))
    bp = HX_OUT / "_blobs.json"
    blobs = json.loads(bp.read_text()) if bp.exists() else {}
    doc = {"v": 1, "device": "hxone", "test": request.node.nodeid, "sim": rec.sim, "sessions": rec.sessions,
           "steps": rec.steps, "wire": rec.wire, "results": rec.results, "store": rec.store()}
    doc = _hx_blobs(doc, blobs)
    bp.write_text(json.dumps(blobs, sort_keys=True, separators=(",", ":")) + "\n")
    (HX_OUT / f"{name}.json").write_text(json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n")


HX_HEAD = 18  # hex chars of a Line 6 message kept inline: F0 00 01 0C 25 05 4D ch seq


def _hx_blobs(doc: dict, blobs: dict) -> dict:
    """Long hex strings are stored once in tests/transcripts/hx/_blobs.json, by hash: a value as "@<hash>"; a
    wire message as its first 9 bytes inline (header, channel and the sender's seq) + "@<hash>" of the rest, so
    the same reply chunk is stored once whatever seq it carried."""
    import hashlib

    def ref(text: str) -> str:
        h = hashlib.sha1(text.encode()).hexdigest()[:16]
        blobs[h] = text
        return "@" + h

    def walk(v):
        if isinstance(v, str) and len(v) >= BLOB_MIN and re.fullmatch(r"[0-9a-f]+", v):
            return ref(v)
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items()}
        if isinstance(v, list):
            return [walk(x) for x in v]
        return v
    wire = []
    for e in doc["wire"]:
        h = e["hex"]
        if len(h) >= BLOB_MIN:
            e = {**e, "hex": h[:HX_HEAD] + ref(h[HX_HEAD:])}
        wire.append(e)
    return {**{k: walk(v) for k, v in doc.items() if k != "wire"}, "wire": wire}
