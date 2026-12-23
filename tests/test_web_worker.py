"""The pedal worker: allowlisted commands, validation, plans, backups, events, failures."""

import ast
import base64
import time
from pathlib import Path

import pytest
from fake import FakePedal
from sim import SimPedal

from sweetspot import ops
from sweetspot.codec import HEADER as Z
from sweetspot.device import DeviceNotFound, PedalBusy, ProtocolError, v5
from sweetspot.patch import Patch
from sweetspot.web import worker as wmod
from sweetspot.web.worker import CommandError, PedalWorker


class Harness:
    def __init__(self, tmp_path, pedal=None, factory=None, **kw):
        self.pedal = pedal or FakePedal()
        self.pushes: list[dict] = []
        self.w = PedalWorker(factory or (lambda: self.pedal), tmp_path / "backups",
                             push=self.pushes.append, out=open(tmp_path / "log.txt", "w"), **kw)  # noqa: SIM115
        self.w.start()

    def __call__(self, op, **args):
        return self.w.submit(op, args).result(timeout=10)

    def fails(self, op, kind, **args):
        with pytest.raises(CommandError) as e:
            self(op, **args)
        assert e.value.kind == kind, str(e.value)
        return str(e.value)

    def close(self):
        self.w.stop()
        self.w.join(5)


@pytest.fixture
def h(tmp_path):
    hh = Harness(tmp_path)
    hh("connect")
    yield hh
    hh.close()


def first_effect(pedal):
    p = Patch(pedal.current_patch())
    return next(e for e in p.effects if e.id and e.definition.known)


def slot_with_effects(pedal):
    return next(i for i in range(1, 100)
                if any(e.id and e.definition.known for e in Patch(pedal.slots[i]).effects))


def test_connect_reads_library_and_patch(h):
    st = h("state")
    assert st["status"] == "connected" and st["model_supported"] and st["firmware_tested"]
    assert len(st["library"]) == 100 and st["selected"] == 0 and st["patch"]["name"]
    assert h.pedal.in_edit_mode


def test_not_found_then_retry(tmp_path):
    attempts = []
    pedal = FakePedal()

    def factory():
        attempts.append(1)
        if len(attempts) == 1:
            raise DeviceNotFound("no ZOOM MS Plus port")
        return pedal

    hh = Harness(tmp_path, factory=factory)
    try:
        hh.fails("connect", "notfound")
        assert hh("state")["status"] == "not_found"
        assert hh("connect")["status"] == "connected"
    finally:
        hh.close()


def test_busy_pedal(tmp_path):
    def factory():
        raise PedalBusy("Another Sweetspot command (pid 7) is using the pedal.")

    hh = Harness(tmp_path, factory=factory)
    try:
        hh.fails("connect", "busy")
        assert hh("state")["status"] == "busy"
    finally:
        hh.close()


def test_select_and_live_param(h):
    s = slot_with_effects(h.pedal)
    h("select", slot=s)
    assert h.pedal.current == s and h("state")["selected"] == s
    fx = first_effect(h.pedal)
    new = 1 if fx.params[0] == 0 else 0  # a real pedal isn't sent an unchanged value (Pedal._live_set)
    h("set_param", effect=fx.index, param=2, value=new, effect_id=fx.id, slot=h.pedal.current)
    assert h.pedal.live[-1] == (fx.index, 2, new)


def _effect(raw, i=0):
    return Patch(raw).effects[i]


@pytest.fixture
def s(tmp_path):
    """The worker on the byte simulator, playing slot 4; slot 8 has the same effects (tests/fake.py), so only
    the patch itself tells them apart. `stomp` steps on the pedal's footswitch once, to slot 8,
    just before the pedal applies a live change, or just after it handled a message."""
    hh = Harness(tmp_path, pedal=SimPedal(firmware="1.40"))
    sim = hh.pedal.sim
    hh("connect")
    hh("select", slot=4)
    assert _effect(sim.slots[4]).id == _effect(sim.slots[8]).id
    receive, live = sim.receive, sim._live

    def stomp(before=None, after=None):
        left = [8]

        def on_receive(raw):
            receive(raw)
            if left and after is not None and raw.startswith(after):
                sim._select(left.pop())

        def on_live(cmd):  # inside the pedal's handling, so a recording shows the notice arriving after the send
            if left and before is not None and (Z + cmd).startswith(before):
                sim._select(left.pop())
            live(cmd)
        sim.receive, sim._live = on_receive, on_live
    hh.stomp = stomp
    yield hh
    hh.close()


PARAM, TEMPO = Z + bytes([0x64, 0x20, 0, 0, 2]), Z + bytes([0x64, 0x20, 0, 0x64, 2])
READ_CURRENT = Z + b"\x64\x13\xf7"


def _change(hh, kind, slot=4):
    """(op, its arguments, the pedal message it sends) for a changed knob or tempo of the patch in `slot`."""
    raw = hh.pedal.sim.slots[slot]
    if kind == "tempo":
        return "set_tempo", {"bpm": Patch(raw).tempo + 7, "slot": slot}, TEMPO
    fx = _effect(raw)
    return "set_param", {"effect": 0, "param": 2, "value": fx.params[0] ^ 1, "effect_id": fx.id, "slot": slot}, PARAM


@pytest.mark.parametrize("kind", ["knob", "tempo"])
def test_a_change_made_on_another_patch_is_refused(s, kind):
    """The board still showed slot 4 when the pedal went to slot 8, which has the same effects."""
    op, args, _ = _change(s, kind)
    s("select", slot=8)
    assert "changed on the pedal" in s.fails(op, "usage", **args)
    assert s.pedal.sim.live == [] and s.pedal.sim.buffer is None


@pytest.mark.parametrize("kind", ["knob", "tempo"])
def test_a_patch_change_during_the_checks_stops_the_change(s, kind):
    op, args, _ = _change(s, kind)
    s.stomp(after=READ_CURRENT)
    assert "changed on the pedal" in s.fails(op, "usage", **args)
    assert s.pedal.sim.live == [] and s.pedal.sim.current == 8


@pytest.mark.parametrize("kind", ["knob", "tempo"])
def test_a_change_that_reaches_another_patch_is_put_back(s, kind):
    """The footswitch wins the race by a hair: the pedal is on slot 8 when the change arrives."""
    op, args, sent = _change(s, kind)
    s.stomp(before=sent)
    msg = s.fails(op, "usage", **args)
    assert "switched to patch 09" in msg and "it was put back" in msg
    sim = s.pedal.sim
    assert len(sim.live) == 2 and sim.playing() == sim.slots[8]


def test_a_stray_change_when_the_pedal_moves_on_names_both_patches(s):
    """05 -> 09 just before the change arrives, 09 -> 13 right after: 09 has it, and no longer plays."""
    op, args, sent = _change(s, "knob")
    s.stomp(before=sent)
    receive = s.pedal.sim.receive

    def then_on(raw):
        receive(raw)
        if raw.startswith(sent):
            s.pedal.sim._select(12)
    s.pedal.sim.receive = then_on
    assert "patch 09 or 13" in s.fails(op, "protocol", **args)
    assert len(s.pedal.sim.live) == 1


@pytest.mark.parametrize("nth", [2, 3])
def test_a_patch_change_during_the_put_back_names_both_patches(s, nth):
    op, args, sent = _change(s, "knob")
    s.stomp(before=sent)
    receive, reads = s.pedal.sim.receive, []

    def then_on(raw):
        receive(raw)
        if raw == READ_CURRENT and s.pedal.sim.live:
            reads.append(raw)
            if len(reads) == nth:  # after the look at the new patch (2), or the last read before the put-back (3)
                s.pedal.sim._select(12)
    s.pedal.sim.receive = then_on
    assert "patch 09 or 13" in s.fails(op, "protocol", **args)
    assert len(s.pedal.sim.live) == 1  # nothing was sent to the third patch


def test_a_stray_value_the_pedal_capped_is_put_back(s):
    op, args, sent = _change(s, "knob")
    s.stomp(before=sent)
    live = s.pedal.sim._live

    def capped(cmd):  # a pedal that stores a lower value than it was sent
        live(cmd[:5] + bytes([cmd[5] - 1]) + cmd[6:] if not s.pedal.sim.live else cmd)
    s.pedal.sim._live = capped
    args["value"] = 9
    assert "it was put back" in s.fails(op, "usage", **args)
    assert s.pedal.sim.playing() == s.pedal.sim.slots[8]


def test_a_stray_change_whose_patch_cannot_be_read_names_it(s):
    op, args, sent = _change(s, "knob")
    s.stomp(before=sent)
    s.pedal.corrupt_read_at = 8
    assert "patch 09" in s.fails(op, "protocol", **args)


@pytest.mark.parametrize("kind", ["knob", "tempo"])
def test_a_patch_change_after_the_change_arrived_leaves_the_new_patch_alone(s, kind):
    op, args, sent = _change(s, kind)
    s.stomp(after=sent)
    s(op, **args)
    sim = s.pedal.sim
    assert len(sim.live) == 1 and sim.current == 8 and sim.buffer is None


def test_live_param_validated_against_a_fresh_read(h):
    h("select", slot=slot_with_effects(h.pedal))
    fx = first_effect(h.pedal)
    n = len(h.pedal.live)
    assert "changed on the pedal" in h.fails("set_param", "usage", effect=fx.index, param=2, value=0,
                                             effect_id=fx.id + 1, slot=h.pedal.current)
    big = fx.definition.params[0].max + 1
    h.fails("set_param", "usage", effect=fx.index, param=2, value=big, effect_id=fx.id, slot=h.pedal.current)
    h.fails("set_param", "usage", effect=fx.index, param=0, value=2, effect_id=fx.id, slot=h.pedal.current)
    h.fails("set_param", "usage", effect=fx.index, param=2, value="5", effect_id=fx.id, slot=h.pedal.current)
    h.fails("select", "usage", slot=100)
    h.fails("set_tempo", "usage", bpm=300, slot=h.pedal.current)
    assert len(h.pedal.live) == n  # nothing reached the pedal
    assert h.pushes[-1]["type"] == "state"  # the browser gets the pedal's value back


def test_other_model_is_view_only(tmp_path):
    pedal = FakePedal(model="MS-70CDR+")
    hh = Harness(tmp_path, pedal=pedal)
    try:
        st = hh("connect")
        assert st["status"] == "connected" and not st["model_supported"]
        assert not getattr(pedal, "in_edit_mode", False)
        hh.fails("select", "usage", slot=1)
        hh.fails("tuner", "usage", on=True)
        hh.fails("backup", "usage")
        assert pedal.live == [] and pedal.current == 0
    finally:
        hh.close()


def test_rename_plan_run_and_single_use(h):
    p = h("plan_write", slot=5, rename_to="Web Rename")
    assert p["plan_id"] and p["message"].startswith("Would rename slot 06")
    r = h("run_write", plan_id=p["plan_id"])
    assert r["code"] == 0 and Patch(h.pedal.slots[5]).name == "Web Rename"
    assert r["backup_file_id"] and h("state")["library"][5]["name"] == "Web Rename"
    h.fails("run_write", "usage", plan_id=p["plan_id"])  # used
    # the "Restore previous contents" path: write the backup back by its id
    back = h("plan_write", slot=5, backup_file_id=r["backup_file_id"])
    assert h("run_write", plan_id=back["plan_id"])["code"] == 0


def test_write_refused_if_slot_changed_since_preview(h):
    p = h("plan_write", slot=5, rename_to="Planned")
    h.pedal.slots[5] = Patch(h.pedal.slots[5]).renamed("Edited on pedal").raw
    assert "changed since the preview" in h.fails("run_write", "usage", plan_id=p["plan_id"])
    assert h.pedal.writes == []


def test_selected_slot_refused_at_plan_time(h):
    assert "selected" in h.fails("plan_write", "usage", slot=0, rename_to="Nope")


def test_upload_is_fully_validated_and_pinned(h):
    bad = base64.b64encode(b"PTCF" + b"\x00" * 60).decode()
    h.fails("plan_write", "usage", slot=5, upload_b64=bad)
    good = Patch(h.pedal.slots[3]).renamed("Uploaded").raw
    p = h("plan_write", slot=5, upload_b64=base64.b64encode(good).decode())
    assert h("run_write", plan_id=p["plan_id"])["code"] == 0
    assert ops.same_content(h.pedal.slots[5], good)
    h.fails("plan_write", "usage", slot=5, upload_b64="x" * 10000)


def test_backup_ids_are_stable_and_confined(h, tmp_path):
    h("backup")
    lst = h("list_backups")
    assert len(lst["full"]) == 1 and len(lst["files"]) == 100
    assert lst["full"][0]["tag"] == "signed by this install"
    assert {f["tag"] for f in lst["files"]} == {"from this pedal"}  # vouched for by the signed manifest
    assert h("list_backups") == lst  # same ids on a second listing
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (outside / "slot-07.bin").write_bytes(h.pedal.slots[7])
    (h.w.backup_root / "link").symlink_to(outside)
    ids = {f["path"] for f in h("list_backups")["files"]}
    assert not any(p.startswith("link") for p in ids)
    h.fails("plan_write", "usage", slot=5, backup_file_id="0" * 16)


def test_listing_never_creates_the_key(tmp_path, monkeypatch):
    key = tmp_path / "newkey" / "origin.key"
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(key))
    hh = Harness(tmp_path)
    try:
        hh("connect")
        d = hh.w.backup_root / "full-x"
        d.mkdir(parents=True)
        (d / "manifest.json").write_text('{"model": "MS-50G+"}')
        assert hh("list_backups")["full"][0]["tag"] == "fully checked"
        assert not key.exists()
    finally:
        hh.close()


def test_restore_plan_and_run(h):
    h("backup")
    bid = h("list_backups")["full"][0]["id"]
    h.pedal.slots[5] = Patch(h.pedal.slots[5]).renamed("Edited 5").raw
    p = h("plan_restore", backup_id=bid)
    assert [x["slot"] for x in p["plan"]] == [5] and p["trusted"]
    r = h("run_restore", plan_id=p["plan_id"])
    assert r["code"] == 0 and h("state")["last_result"]["op"] == "restore"
    h("dismiss_result")
    assert h("state")["last_result"] is None


def test_restore_refused_if_plan_changed(h):
    h("backup")
    bid = h("list_backups")["full"][0]["id"]
    h.pedal.slots[5] = Patch(h.pedal.slots[5]).renamed("Edited 5").raw
    p = h("plan_restore", backup_id=bid)
    h.pedal.slots[6] = Patch(h.pedal.slots[6]).renamed("Edited 6").raw
    assert "changed since the preview" in h.fails("run_restore", "usage", plan_id=p["plan_id"])
    assert h.pedal.writes == []


def test_unreadable_slot_does_not_break_the_library(tmp_path):
    pedal = FakePedal()
    pedal.corrupt_read_at = 42
    hh = Harness(tmp_path, pedal=pedal)
    try:
        st = hh("connect")
        assert st["status"] == "connected" and st["library"][42]["state"] == "unreadable"
        assert st["library"][41]["state"] == "ok"
    finally:
        hh.close()


def test_pedal_events_trigger_a_state_push(h):
    h.pushes.clear()
    h.pedal.current = 7
    h.pedal.events = [bytes([0xC0, 7])]
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and not any(m.get("selected") == 7 for m in h.pushes):
        time.sleep(0.02)
    assert any(m["type"] == "state" and m["selected"] == 7 for m in h.pushes)


def test_select_echoes_cause_one_debounced_reread(h):
    """The pedal answers a select with a 64 26 notice, a tempo notice and CC0/CC32/PC echoes
    (docs/control/design.md, verified). Idle work re-reads once, after the 150 ms quiet time."""
    h("select", slot=12)
    if not hasattr(h.pedal, "sim"):  # FakePedal has no wire: give it the replies the real pedal sends
        tempo = Patch(h.pedal.slots[12]).tempo
        h.pedal.events = [Z + bytes([0x64, 0x26, 0, 0, 1, 0, 2, 0]) + b"\xf7",
                          Z + bytes([0x64, 0x20, 0x00, 0x64, 0x02]) + v5(tempo) + b"\xf7",
                          bytes([0xB0, 0x00, 0x00]), bytes([0xB0, 0x20, 1]), bytes([0xC0, 2])]
    h.pushes.clear()
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and not any(m["type"] == "state" for m in h.pushes):
        time.sleep(0.02)
    time.sleep(0.4)  # well past the quiet time: no second re-read
    states = [m for m in h.pushes if m["type"] == "state"]
    assert len(states) == 1 and states[0]["selected"] == 12


READ_LOCATION = Z + b"\x33\xf7"


def _miss(sim, *msgs):
    """The pedal leaves each of `msgs` unanswered once, in order."""
    receive, reply, left = sim.receive, sim.reply, list(msgs)

    def on_receive(raw):
        if left and raw == left[0]:
            left.pop(0)
            sim.reply = lambda *m: None
        try:
            receive(raw)
        finally:
            sim.reply = reply
    sim.receive = on_receive
    return left


def _until(hh, done, seconds=20.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline and not done():
        time.sleep(0.02)
    assert done()


def _shown(hh):
    """(slot, patch name) of every state the page was sent."""
    return [(m["selected"], m["patch"]["name"]) for m in hh.pushes if m["type"] == "state"]


@pytest.mark.parametrize("missed", [[READ_LOCATION], [READ_CURRENT], [READ_CURRENT, READ_CURRENT]],
                         ids=["location", "patch", "patch-twice"])
def test_a_missed_answer_after_a_footswitch_press_is_asked_again(s, missed):
    """ADR-13: the page follows the pedal even if a re-read goes unanswered, is warned once, and never shows one
    patch's number with another patch's knobs."""
    sim = s.pedal.sim
    old, new = (4, Patch(sim.slots[4]).name), (8, Patch(sim.slots[8]).name)
    time.sleep(0.4)  # the select's own re-read
    left = _miss(sim, *missed)
    s.pushes.clear()
    sim._select(8)
    _until(s, lambda: new in _shown(s))
    assert not left and set(_shown(s)) <= {old, new}
    assert len([m for m in s.pushes if m["type"] == "warning"]) == 1
    s.pushes.clear()
    time.sleep(0.6)
    assert s.pushes == []  # answered: no more re-reads


def test_a_patch_change_between_the_two_reads_never_mixes_two_patches(s):
    sim = s.pedal.sim
    names = {n: Patch(sim.slots[n]).name for n in (4, 6, 8)}
    time.sleep(0.4)
    s.stomp(after=READ_LOCATION)  # to slot 8, once the pedal has answered that it plays slot 6
    s.pushes.clear()
    sim._select(6)
    _until(s, lambda: (8, names[8]) in _shown(s))
    assert all(names[slot] == name for slot, name in _shown(s))


class MidJob:
    """The owner acts while a job is in its settle wait (spec AC7/AC8: one queue for every pedal job): the
    worker's settle sleep submits `op` with `args` (set before the job runs), and the pedal may send a notice
    then. The submitted op must wait for the job."""

    def __init__(self, tmp_path):
        self.op, self.args, self.notice = None, {}, None
        self.future, self.live_then, self.writes_then = None, None, None
        self.h = Harness(tmp_path, sleep=self._settle)
        self.h("connect")

    def _settle(self, s):
        if s == ops.SETTLE_S and self.op and self.future is None:
            self.future = self.h.w.submit(self.op, self.args)
            if self.notice is not None:
                self.h.pedal.events.append(self.notice)
            self.live_then, self.writes_then = list(self.h.pedal.live), list(self.h.pedal.writes)


def test_knob_turn_during_a_write_waits_for_the_write(tmp_path):
    m = MidJob(tmp_path)
    try:
        m.h("select", slot=slot_with_effects(m.h.pedal))
        fx = first_effect(m.h.pedal)
        new = 1 if fx.params[0] == 0 else 0
        m.op, m.args = "set_param", {"effect": fx.index, "param": 2, "value": new, "effect_id": fx.id, "slot": m.h.pedal.current}
        p = m.h("plan_write", slot=5, rename_to="Queued Knob")
        assert m.h("run_write", plan_id=p["plan_id"])["code"] == 0
        m.future.result(timeout=10)
        assert m.live_then == [] and m.h.pedal.live[-1] == (fx.index, 2, new)  # not sent during the write
    finally:
        m.h.close()


def test_select_and_a_notice_during_a_restore_wait_for_the_restore(tmp_path):
    m = MidJob(tmp_path)
    try:
        m.h("backup")
        bid = m.h("list_backups")["full"][0]["id"]
        m.h.pedal.slots[5] = Patch(m.h.pedal.slots[5]).renamed("Edited 5").raw
        p = m.h("plan_restore", backup_id=bid)
        m.op, m.args, m.notice = "select", {"slot": 9}, bytes([0xC0, 3])  # the owner also steps on the pedal
        assert m.h("run_restore", plan_id=p["plan_id"])["code"] == 0
        m.future.result(timeout=10)
        assert m.writes_then == [5] and m.h.pedal.current == 9
        time.sleep(0.3)  # idle after the jobs: the notice set aside mid-job is applied, then one re-read
        assert m.h("state")["selected"] == 9
    finally:
        m.h.close()


def test_unplug_detected_by_heartbeat(h, monkeypatch):
    monkeypatch.setattr(wmod, "HEARTBEAT_S", 0.05)
    h.w._next_heartbeat = 0
    h.pedal.present = False
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and h.w.status != "not_found":
        time.sleep(0.02)
    assert h("state")["status"] == "not_found"
    h.fails("select", "notfound", slot=1)


def test_protocol_error_with_port_gone_means_not_found(h):
    def boom(slot):
        raise ProtocolError("Pedal did not answer")

    h.pedal.select = boom
    h.pedal.present = False
    h.fails("select", "notfound", slot=1)


def test_unexpected_exception_keeps_the_worker_alive(h):
    def boom(on):
        raise ZeroDivisionError("bug")

    h.pedal.tuner = boom
    assert "ZeroDivisionError" in h.fails("tuner", "internal", on=True)
    assert h("state")["status"] == "connected"


def test_unknown_op_and_stop(tmp_path):
    hh = Harness(tmp_path)
    hh("connect")
    hh.fails("write_slot", "usage")
    hh.close()
    assert hh.w.pedal is None
    with pytest.raises(CommandError):
        hh.w.submit("state").result(timeout=2)


def test_web_code_never_reaches_flash_directly():
    """AC12: no write_slot; ops only through the reviewed entry points."""
    allowed_ops = {"prepare_write", "run_plan", "WritePlan", "safe_write", "timestamped_dir", "SETTLE_S",
                   "prepare_restore", "plan_view", "restore", "backup", "backup_ready", "key_ready",
                   "pedal_origin", "manifest_trusted", "load_backup", "check_target", "UsageError",
                   "OpError", "SLOTS", "TESTED_FIRMWARES", "same_content", "slot_label", "_key_path",
                   # the chain editor (docs/chain): checks, the shared backup helper and the plan type
                   "structural_problems", "validate_patch", "save_pedal_copy", "num"}
    web = Path(__file__).parent.parent / "src" / "sweetspot" / "web"
    for f in web.glob("*.py"):
        tree = ast.parse(f.read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute):
                assert node.attr != "write_slot", f"{f.name} references write_slot"
                if isinstance(node.value, ast.Name) and node.value.id == "ops":
                    assert node.attr in allowed_ops, f"{f.name} uses ops.{node.attr}"


def test_cancelled_command_is_never_run(tmp_path):
    hh = Harness(tmp_path)
    try:
        hh("connect")
        gate = hh.w.submit("select", {"slot": 3})  # occupies the worker briefly
        fut = hh.w.submit("select", {"slot": 9})
        fut.cancel()  # e.g. the event loop went away (Ctrl-C) before the worker reached it
        gate.result(timeout=5)
        hh("state")
        assert hh.pedal.current == 3
    finally:
        hh.close()


def test_local_file_errors_are_not_reported_as_a_lost_pedal(h, tmp_path):
    h("backup")
    f = next(iter(sorted((h.w.backup_root).rglob("slot-05.bin"))))
    fid = next(x["id"] for x in h("list_backups")["files"] if x["path"].endswith("slot-05.bin"))
    f.chmod(0)
    try:
        msg = h.fails("plan_write", "op", slot=5, backup_file_id=fid)
        assert "Permission denied" in msg and h("state")["status"] == "connected"
    finally:
        f.chmod(0o644)


def test_restore_previous_works_with_thousands_of_backup_files(h):
    root = h.w.backup_root
    for i in range(2100):  # more than any listing cap; directory order is not age order
        d = root / f"old-{i:04d}"
        d.mkdir(parents=True)
        (d / "slot-01.bin").write_bytes(h.pedal.slots[1])
    p = h("plan_write", slot=5, rename_to="Many Backups")
    r = h("run_write", plan_id=p["plan_id"])
    back = h("plan_write", slot=5, backup_file_id=r["backup_file_id"])
    assert back["plan_id"]
    h.w._known_files.clear()  # a fresh session must still find it by a full scan
    assert h("plan_write", slot=5, backup_file_id=r["backup_file_id"])["plan_id"]


def test_state_pushes_do_not_rescan_backups(h, monkeypatch):
    h("backup")
    assert h("state")["last_backup"]
    monkeypatch.setattr(h.w, "_scan", lambda: (_ for _ in ()).throw(AssertionError("rescanned")))
    h("select", slot=4)
    assert h("state")["selected"] == 4


def test_two_backups_in_one_second(h):
    h("backup")
    h("backup")
    assert len(h("list_backups")["full"]) == 2


def test_lock_released_after_stop(tmp_path):
    """AC14: while the app runs the CLI gets 'busy'; after Ctrl-C (stop) the pedal is free."""
    import os

    from sweetspot.device import _acquire_lock

    lock = str(tmp_path / "lock")

    class LockedFake(FakePedal):  # a fake pedal holding the real pedal lock, like Pedal does
        def __init__(self):
            super().__init__()
            self._fd = _acquire_lock(lock)

        def close(self):
            os.close(self._fd)

    hh = Harness(tmp_path, factory=LockedFake)
    assert hh("connect")["status"] == "connected"
    with pytest.raises(PedalBusy):
        _acquire_lock(lock)  # what any CLI command does first: exit 3
    hh.close()
    os.close(_acquire_lock(lock))  # free again


def test_worker_uses_only_allowlisted_pedal_methods():
    """AC12: the worker touches the Pedal only through these attributes."""
    allowed = {"select", "set_param", "set_tempo", "tuner", "identity", "location", "current_patch",
               "read_slot", "edit_mode", "hold_events", "poll_events", "port_present", "close", "set_setting",
               "patch_changes", "value_in"}  # these two send nothing
    web = Path(__file__).parent.parent / "src" / "sweetspot" / "web"
    used = set()
    for node in (n for f in web.glob("*.py") for n in ast.walk(ast.parse(f.read_text()))):
        if (isinstance(node, ast.Attribute) and isinstance(node.value, ast.Attribute)
                and node.value.attr == "pedal" and isinstance(node.value.value, ast.Name)
                and node.value.value.id == "self"):
            used.add(node.attr)
    assert used and used <= allowed, used - allowed


def test_list_backups_skips_a_file_removed_mid_scan(h, monkeypatch):
    h("backup")
    real_scan = h.w._scan

    def scan_then_remove():
        full, files = real_scan()
        victim = next(f for f in files.values() if f.name == "slot-99.bin")  # by name: listing order depends on the disk
        victim.unlink()  # gone between the scan and the listing
        return full, files

    monkeypatch.setattr(h.w, "_scan", scan_then_remove)
    listed = h("list_backups")
    assert listed["full"] and len(listed["files"]) == 99


def test_list_backups_survives_a_manifest_that_is_not_an_object(h):
    h("backup")
    bad = h.w.backup_root / "full-bad"
    bad.mkdir()
    (bad / "manifest.json").write_text("[]")
    listed = h("list_backups")
    entry = next(e for e in listed["full"] if e["dir"] == "full-bad")
    assert "not a JSON object" in entry["error"]
    assert any("error" not in e for e in listed["full"])



# --- spec AC7 scenarios through the web flow (worker), not only through ops or the CLI ---------------

def _name_ctrl(raw: bytes) -> bytes:
    """The same patch with control bytes in its name: malformed, refused when its origin isn't trusted."""
    b = bytearray(raw)
    noff = Patch(raw).chunks[b"NAME"][0]
    b[noff:noff + 4] = b"\x01\xff\x00\x7f"
    return bytes(b)


def test_tuner_on_and_off(h):
    h("tuner", on=True)
    assert h.pedal.tuner_on is True
    h("tuner", on=False)
    assert h.pedal.tuner_on is False


def test_load_from_backups_untrusted_file_is_validated(h):
    d = h.w.backup_root / "from-elsewhere"  # files with no origin record: not signed by this install
    d.mkdir(parents=True)
    (d / "slot-07.bin").write_bytes(Patch(h.pedal.slots[7]).renamed("Foreign Ok").raw)
    (d / "slot-08.bin").write_bytes(_name_ctrl(h.pedal.slots[8]))
    files = {x["path"].rsplit("/", 1)[-1]: x["id"] for x in h("list_backups")["files"]}
    p = h("plan_write", slot=5, backup_file_id=files["slot-07.bin"])  # valid: written like any file
    assert h("run_write", plan_id=p["plan_id"])["code"] == 0 and Patch(h.pedal.slots[5]).name == "Foreign Ok"
    assert "malformed" in h.fails("plan_write", "usage", slot=6, backup_file_id=files["slot-08.bin"])
    assert h.pedal.writes == [5]


def test_untrusted_full_restore_that_fails_validation_writes_nothing(h):
    import hashlib
    import json as _json
    h("backup")
    full = h("list_backups")["full"][0]
    d = h.w.backup_root / full["dir"]
    (d / "slot-04.bin").write_bytes(_name_ctrl(h.pedal.slots[4]))  # edited by hand: the manifest MAC fails
    m = _json.loads((d / "manifest.json").read_text())
    m["slots"][4]["sha256"] = hashlib.sha256((d / "slot-04.bin").read_bytes()).hexdigest()
    (d / "manifest.json").write_text(_json.dumps(m))
    assert "Nothing was restored" in h.fails("plan_restore", "usage", backup_id=full["id"])
    assert h.pedal.writes == []


def test_write_refused_on_untested_firmware(tmp_path):
    hh = Harness(tmp_path, pedal=FakePedal(firmware="1.20"))
    try:
        hh("connect")
        assert "untested" in hh.fails("plan_write", "op", slot=5, rename_to="Not Here")
        assert hh.pedal.writes == []
    finally:
        hh.close()


def _on_settle(tmp_path, action, pedal=None):
    """A connected harness whose settle wait runs `action(harness)` once: something happens mid-job."""
    box: dict = {}

    def sleep(s):
        if s == ops.SETTLE_S and not box.get("done"):
            box["done"] = True
            action(box["h"])
    hh = Harness(tmp_path, pedal=pedal, sleep=sleep)
    box["h"] = hh
    hh("connect")
    return hh


def test_full_restore_of_several_slots(h):
    h("backup")
    bid = h("list_backups")["full"][0]["id"]
    before = {s: h.pedal.slots[s] for s in (5, 6, 9)}
    for s in (5, 6, 9):
        h.pedal.slots[s] = Patch(h.pedal.slots[s]).renamed(f"Edited {s}").raw
    p = h("plan_restore", backup_id=bid)
    assert [x["slot"] for x in p["plan"]] == [5, 6, 9]
    assert h("run_restore", plan_id=p["plan_id"])["code"] == 0
    assert all(ops.same_content(h.pedal.slots[s], before[s]) for s in (5, 6, 9))


def test_load_from_backups_trusted_slot_of_a_full_backup(h):
    """A slot from a full backup this install signed is trusted: a patch the pedal itself held, with an
    effect the table doesn't know, may go back. The same bytes from an unsigned file are refused."""
    from test_ops import _with_unknown_effect
    odd = _with_unknown_effect(Patch(h.pedal.slots[3]).renamed("Odd").raw)
    h.pedal.slots[5] = odd
    h("connect")
    h("backup")
    h.pedal.slots[5] = Patch(h.pedal.slots[4]).renamed("Since").raw
    d = h.w.backup_root / "from-elsewhere"
    d.mkdir(parents=True)
    (d / "slot-05.bin").write_bytes(odd)
    files = h("list_backups")["files"]
    signed = next(x["id"] for x in files if x["path"].startswith("full-") and x["path"].endswith("slot-05.bin"))
    unsigned = next(x["id"] for x in files if x["path"].startswith("from-elsewhere/"))
    assert "unknown" in h.fails("plan_write", "usage", slot=5, backup_file_id=unsigned)
    p = h("plan_write", slot=5, backup_file_id=signed)
    assert h("run_write", plan_id=p["plan_id"])["code"] == 0 and ops.same_content(h.pedal.slots[5], odd)


def test_late_autosave_inside_the_settle_window_is_caught(tmp_path):
    late: dict = {}
    hh = _on_settle(tmp_path, lambda x: x.pedal.slots.__setitem__(5, late["raw"]))
    try:
        late["raw"] = Patch(hh.pedal.slots[5]).renamed("Late Autosave").raw
        p = hh("plan_write", slot=5, rename_to="Written Here")
        r = hh("run_write", plan_id=p["plan_id"])
        assert r["code"] == 5 and "later it holds different data" in r["message"]
    finally:
        hh.close()


def test_unplug_mid_write_is_a_lost_connection(tmp_path, monkeypatch):
    """The pedal is unplugged during the settle wait, after the upload and its read-back: the re-check
    fails (code 5, outcome uncertain), then the heartbeat finds the port gone."""
    monkeypatch.setattr(wmod, "HEARTBEAT_S", 0.05)

    def unplug(x):
        x.pedal.present = False
        if not hasattr(x.pedal, "sim"):  # FakePedal has no port: its reads fail as a gone port's do
            def gone(slot):
                raise OSError("MIDI port is gone")
            x.pedal.read_slot = gone
    hh = _on_settle(tmp_path, unplug)
    try:
        p = hh("plan_write", slot=5, rename_to="Unplugged")
        r = hh("run_write", plan_id=p["plan_id"])
        assert r["code"] == 5 and "MIDI port is gone" in r["message"]
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and hh.w.status != "not_found":
            time.sleep(0.02)
        assert hh("state")["status"] == "not_found"
    finally:
        hh.close()


def test_lost_read_back_after_a_write(h):
    h.pedal.read_fail_after_write = True  # the pedal stops answering reads once the upload is in
    p = h("plan_write", slot=5, rename_to="No Read Back")
    r = h("run_write", plan_id=p["plan_id"])
    assert r["code"] == 5 and h.pedal.writes == [5]


def test_files_with_an_unknown_effect_or_an_out_of_range_value_are_refused(h):
    from test_ops import _mutate, _with_unknown_effect
    unknown = _with_unknown_effect(Patch(h.pedal.slots[3]).renamed("Unknown Fx").raw)
    assert "unknown" in h.fails("plan_write", "usage", slot=5, upload_b64=base64.b64encode(unknown).decode())
    raw = Patch(h.pedal.slots[1]).renamed("Over Max").raw
    off = Patch(raw).chunks[b"EDTB"][0] + 24 * 2  # effect 3, MS 1959: IN1's max is 101

    def over(b):
        v = int.from_bytes(b[off:off + 24], "little")
        b[off:off + 24] = ((v & ~(0xFFF << 30)) | (140 << 30)).to_bytes(24, "little")
    bad = _mutate(raw, over)
    msg = h.fails("plan_write", "usage", slot=5, upload_b64=base64.b64encode(bad).decode())
    assert "MS 1959" in msg and "IN1=140 above its max 101" in msg
    assert h.pedal.writes == []


def test_restore_previous_of_a_corrupt_slot_erase_is_refused(h):
    h.pedal.slots[7] = b"PTCF" + bytes(844)
    h("connect")
    res = h("run_write", plan_id=h("plan_erase", slot=7)["plan_id"])
    assert res["code"] == 0 and res["backup_file_id"]
    h.fails("plan_write", "usage", slot=7, backup_file_id=res["backup_file_id"])
    assert h.pedal.writes == [7]


def test_other_model_refuses_live_control_tempo_and_writes(tmp_path):
    pedal = FakePedal(model="MS-70CDR+")
    hh = Harness(tmp_path, pedal=pedal)
    try:
        hh("connect")
        hh.fails("set_param", "usage", effect=0, param=2, value=1, effect_id=1, slot=0)
        hh.fails("set_tempo", "usage", bpm=120, slot=0)
        hh.fails("plan_write", "usage", slot=5, rename_to="Other Model")
        assert pedal.live == [] and pedal.writes == []
    finally:
        hh.close()


def test_write_whose_backup_cannot_be_stored_changes_nothing(h, monkeypatch):
    def full(*a, **kw):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(ops, "save_pedal_copy", full)
    p = h("plan_write", slot=5, rename_to="No Room")
    msg = h.fails("run_write", "op", plan_id=p["plan_id"])
    assert "No space left on device" in msg and h.pedal.writes == []


def test_full_restore_stops_at_the_first_failing_slot(h):
    h("backup")
    bid = h("list_backups")["full"][0]["id"]
    for s in (5, 6, 9):
        h.pedal.slots[s] = Patch(h.pedal.slots[s]).renamed(f"Edited {s}").raw
    p = h("plan_restore", backup_id=bid)
    h.pedal.write_ack, h.pedal.store_on_write = False, False  # the pedal refuses the first upload
    r = h("run_restore", plan_id=p["plan_id"])
    assert r["code"] != 0 and r["message"].startswith("Stopped at slot 06") and h.pedal.writes == [5]


def _backed_up_and_edited(hh, slots):
    hh("backup")
    bid = hh("list_backups")["full"][0]["id"]
    for s in slots:
        hh.pedal.slots[s] = Patch(hh.pedal.slots[s]).renamed(f"Edited {s}").raw
    return bid


def test_tempo_change(h):
    h("set_tempo", bpm=133, slot=h.pedal.current)
    assert h.pedal.live[-1] == ("tempo", 133)


def test_full_restore_skips_the_selected_slot(h):
    bid = _backed_up_and_edited(h, (5, 6))
    h("select", slot=6)
    p = h("plan_restore", backup_id=bid)
    r = h("run_restore", plan_id=p["plan_id"])
    assert r["code"] == ops.PARTIAL_RESTORE and h.pedal.writes == [5] and "slot 07 was skipped" in r["message"]


def test_full_restore_settle_recheck_catches_a_late_change(tmp_path):
    late: dict = {}
    hh = _on_settle(tmp_path, lambda x: x.pedal.slots.__setitem__(5, late["raw"]))
    try:
        bid = _backed_up_and_edited(hh, (5,))
        late["raw"] = Patch(hh.pedal.slots[5]).renamed("Late Autosave").raw
        p = hh("plan_restore", backup_id=bid)
        r = hh("run_restore", plan_id=p["plan_id"])
        assert r["code"] == 5 and "later it holds different data" in r["message"]
    finally:
        hh.close()


def test_full_restore_partial_after_progress(h):
    bid = _backed_up_and_edited(h, (5, 6, 9))
    p = h("plan_restore", backup_id=bid)
    real_write = h.pedal.write_slot

    def write(slot, data, timeout=5.0):  # the first slot lands, the second is refused
        if slot == 6:
            return False
        return real_write(slot, data, timeout)
    h.pedal.write_slot = write
    r = h("run_restore", plan_id=p["plan_id"])
    assert r["code"] == ops.PARTIAL_RESTORE and r["message"].startswith("Stopped at slot 07 (completed: 06)")
