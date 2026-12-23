"""The one thread that owns the Pedal (design: "Pedal worker").

Every pedal call happens here. The server submits named commands from an allowlist; none takes
bytes for the MIDI port. Flash is written only through ops.prepare_write/run_plan and ops.restore.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import queue
import secrets
import sys
import threading
import time
import traceback
from collections.abc import Callable
from concurrent.futures import Future, InvalidStateError
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from .. import codec, guard, ops
from .. import settings as psettings
from ..device import DeviceNotFound, PedalBusy, ProtocolError, SettingMismatch
from ..effects import lookup
from ..patch import Patch, PatchError
from . import state
from .editor import EditorMixin, WriteRecord

SUPPORTED_MODEL = "MS-50G+"
IDLE_S = 0.02  # queue wait before polling the pedal
DEBOUNCE_S = 0.15  # quiet time after the last pedal event before re-reading (ADR-13)
RETRY_S = 2.0  # between tries when the pedal keeps missing the re-read (the first retry comes after DEBOUNCE_S)
HEARTBEAT_S = 2.0  # unplug detection
PLAN_TTL_S = 600.0
MAX_UPLOAD = 4096
MAX_LISTED_FILES = 500
STORED_DUMP = codec.HEADER + b"\x64\x12"  # pedal sent a patch dump (e.g. AUTO SAVE stored)


def _midi_ports() -> list[str]:
    """MIDI input ports the OS lists (shown when the pedal isn't found, to help with --port)."""
    try:
        import mido

        return list(mido.get_input_names())
    except Exception:  # noqa: BLE001 — diagnostic only
        return []


class CommandError(Exception):
    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


def _patch_changed() -> CommandError:
    return CommandError("usage", "The patch changed on the pedal; the app has been refreshed.")


@dataclass
class _Stored:
    kind: str  # "write" | "restore"
    created: float
    inputs: dict[str, Any] = field(default_factory=dict)


def _now_iso() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S-%f")  # unique even for two backups in one second


def _settle(fut: Future, *, result: Any = None, exc: BaseException | None = None) -> None:
    """Resolve a future whose waiter may have been cancelled meanwhile (Ctrl-C): never raise."""
    with contextlib.suppress(InvalidStateError):
        if exc is not None:
            fut.set_exception(exc)
        else:
            fut.set_result(result)


_DROP_CONN = object()  # internal queue item: drop a closed connection's editor sessions


class PedalWorker(EditorMixin):
    def __init__(self, pedal_factory: Callable[..., Any], backup_root: Path, *,
                 port: str | None = None, allow_untested_firmware: bool = False,
                 push: Callable[[dict[str, Any]], None] = lambda m: None,
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] | None = None,
                 out=None):
        self._factory, self._port = pedal_factory, port
        self.backup_root = Path(backup_root).resolve()
        self.allow_untested = allow_untested_firmware
        self._push, self._clock, self._sleep = push, clock, sleep
        self._out = out or sys.stderr
        self._q: queue.Queue[tuple[Any, dict[str, Any], Future, Any] | None] = queue.Queue()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="sweetspot-pedal", daemon=False)
        self.pedal: Any = None
        self._ident: Any = None
        self.status = "starting"
        self._library: list[dict[str, Any]] = []
        self._selected: int | None = None
        self._patch: dict[str, Any] | None = None
        self._last_result: dict[str, Any] | None = None
        self._plans: dict[str, _Stored] = {}
        self._dirty_at: float | None = None
        self._stored_seen = False
        self._reread_failed = False  # the last re-read failed: it is asked again (ADR-13)
        self._settings: dict[str, int | None] = dict.fromkeys(psettings.BY_KEY)  # None = not known (AC2)
        self._next_heartbeat = 0.0
        self._known_files: dict[str, Path] = {}
        self._last_backup_cache: str | None = None
        self._ports_seen: list[str] = []
        self.busy_with: str | None = None  # the command running now (for Ctrl-C messages)
        self._sessions = {}  # editor sessions (web/editor.py)
        self._records: dict[str, WriteRecord] = {}  # backup_file_id -> write record
        self._switch_plans = {}
        self._conn: Any = None  # the connection whose command is running

    # ---- lifecycle (any thread) ---------------------------------------------------------
    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        """No new commands; the one running finishes; then the pedal is closed."""
        self._stop.set()
        self._q.put(None)

    def join(self, timeout: float | None = None) -> None:
        if self._thread.is_alive():
            self._thread.join(timeout)

    def submit(self, op: str, args: dict[str, Any] | None = None, conn: Any = None) -> Future:
        """conn: an id for the browser connection, which owns any editor session it opens."""
        fut: Future = Future()
        if self._stop.is_set():
            fut.set_exception(CommandError("internal", "Sweetspot is shutting down."))
        else:
            self._q.put((op, dict(args or {}), fut, conn))
        return fut

    def drop_connection(self, conn: Any) -> None:
        """A browser connection closed: drop its editor sessions after any command in progress."""
        if not self._stop.is_set():
            self._q.put((_DROP_CONN, {}, Future(), conn))

    # ---- the thread -------------------------------------------------------------------------
    def _run(self) -> None:
        try:
            while True:
                try:
                    item = self._q.get(timeout=IDLE_S)
                except queue.Empty:
                    if self._stop.is_set():
                        break
                    self._idle()
                    continue
                if item is None:
                    if self._stop.is_set():
                        break
                    continue
                op, args, fut, conn = item
                if op is _DROP_CONN:
                    self.drop_connection_sessions(conn)
                    continue
                if not fut.set_running_or_notify_cancel():
                    continue  # the caller went away (e.g. shutdown) before it started: don't run it
                if self._stop.is_set():
                    _settle(fut, exc=CommandError("internal", "Sweetspot is shutting down."))
                    continue
                self.busy_with, self._conn = op, conn
                try:
                    _settle(fut, result=self._dispatch(op, args))
                except CommandError as e:
                    _settle(fut, exc=e)
                finally:
                    self.busy_with = self._conn = None
            while True:  # refuse anything still queued
                try:
                    item = self._q.get_nowait()
                except queue.Empty:
                    break
                if item is not None and item[2].set_running_or_notify_cancel():
                    _settle(item[2], exc=CommandError("internal", "Sweetspot is shutting down."))
        finally:
            self._close()

    def _close(self) -> None:
        self._settings = dict.fromkeys(psettings.BY_KEY)  # nothing known survives a disconnect
        if self.pedal is not None:
            with contextlib.suppress(Exception):  # a vanished port; the lock fd is released regardless
                self.pedal.close()
            self.pedal = None

    def _emit(self, msg: dict[str, Any]) -> None:
        try:
            self._push(msg)
        except Exception:  # noqa: BLE001,S110 — a closed event loop must not kill the worker
            pass

    def _log(self, line: str) -> None:
        print(line, file=self._out, flush=True)
        self._emit({"type": "log", "line": line})

    # ---- commands -------------------------------------------------------------------------
    OPS = ("connect", "state", "select", "set_param", "set_tempo", "tuner", "plan_write", "run_write",
           "list_backups", "plan_restore", "run_restore", "backup", "dismiss_result",
           "editor_open", "editor_new", "editor_close", "editor_plan", "plan_copy", "plan_erase",
           "run_switch_write", "set_setting")
    LIVE = ("select", "set_param", "set_tempo", "tuner")
    WRITES = ("plan_write", "run_write", "plan_restore", "run_restore", "backup", "editor_open", "editor_new",
              "editor_plan", "plan_copy", "plan_erase", "run_switch_write", "set_setting")

    def _dispatch(self, op: str, args: dict[str, Any]) -> Any:
        if not isinstance(op, str) or op not in self.OPS:
            raise CommandError("usage", f"Unknown command {op!r}.")
        try:
            if op in self.LIVE or op in self.WRITES:
                self._require_supported()
            return getattr(self, f"_op_{op}")(**args)
        except CommandError:
            if op in self.LIVE:
                self._refresh_quietly()
            raise
        except TypeError as e:
            raise CommandError("usage", f"Bad arguments for {op}: {e}") from None
        except (ops.UsageError, PatchError, ValueError) as e:
            self._after_failure(op)
            raise CommandError("usage", str(e)) from None
        except ops.OpError as e:
            self._after_failure(op)
            raise CommandError("op", str(e)) from None
        except PedalBusy as e:
            raise CommandError("busy", str(e)) from None
        except DeviceNotFound as e:
            self._lost(str(e))
            raise CommandError("notfound", f"The pedal is not connected ({e}).") from None
        except OSError as e:  # a local file (backup folder, disk) or the MIDI port
            if self.pedal is not None and not self.pedal.port_present():
                self._lost(str(e))
                raise CommandError("notfound", f"The pedal was disconnected ({e}).") from None
            self._after_failure(op)
            raise CommandError("op", f"{e.strerror or e}: {e.filename or ''}".rstrip(": ")) from None
        except ProtocolError as e:
            if self.pedal is not None and not self.pedal.port_present():
                self._lost(str(e))
                raise CommandError("notfound", "The pedal was disconnected.") from None
            self._after_failure(op)
            raise CommandError("protocol", str(e)) from None
        except Exception as e:  # noqa: BLE001 — the worker must never die
            traceback.print_exc(file=self._out)
            self._after_failure(op)
            raise CommandError("internal", f"Internal error: {type(e).__name__}: {e}") from None

    def _after_failure(self, op: str) -> None:
        if op in self.LIVE:
            self._refresh_quietly()  # the browser reverts its control to the pedal's value

    def _require_connected(self) -> None:
        if self.pedal is None or self.status != "connected":
            raise CommandError("notfound", "The pedal is not connected. Press Retry.")

    def _require_supported(self) -> None:
        self._require_connected()
        if self._ident.model != SUPPORTED_MODEL:
            raise CommandError("usage", f"Sweetspot only supports the MS-50G+; this {self._ident.model} is view-only.")

    # connect / state ------------------------------------------------------------------------
    def _op_connect(self) -> dict[str, Any]:
        self._close()
        try:
            self.pedal = self._factory(self._port) if self._port else self._factory()
        except PedalBusy:
            self.status = "busy"
            self._emit(self._state_msg())
            raise
        except DeviceNotFound:
            self.status = "not_found"
            self._ports_seen = _midi_ports()
            self._emit(self._state_msg())
            raise
        self._update_last_backup()
        try:
            self._ident = self.pedal.identity()
            if self._ident.model == SUPPORTED_MODEL:
                self.pedal.edit_mode()  # makes the pedal report knob and effect changes
            self.pedal.hold_events()
            self.status = "connected"
            self._selected = self._patch = self._dirty_at = None  # nothing from an earlier connection
            self._reread_failed = False
            self._read_library()
            self._refresh()
        except Exception:
            self._close()
            self.status = "not_found"
            self._emit(self._state_msg())
            raise
        self._next_heartbeat = self._clock() + HEARTBEAT_S
        return self._state_msg()

    def _op_state(self) -> dict[str, Any]:
        return self._state_msg()

    def _op_dismiss_result(self) -> None:
        self._last_result = None
        self._emit(self._state_msg())

    def _state_msg(self) -> dict[str, Any]:
        ident = self._ident
        connected = self.status == "connected" and ident is not None
        return {
            "type": "state", "status": self.status,
            "model": ident.model if connected else None,
            "firmware": ident.firmware if connected else None,
            "firmware_tested": bool(connected and ident.firmware in ops.TESTED_FIRMWARES),
            "allow_untested_firmware": self.allow_untested,
            "model_supported": bool(connected and ident.model == SUPPORTED_MODEL),
            "selected": self._selected if connected else None,
            "library": self._library if connected else [],
            "patch": self._patch if connected else None,
            "last_result": self._last_result,
            "last_backup": self._last_backup(),
            "busy_with": self.busy_with,
            "ports_seen": self._ports_seen if self.status == "not_found" else [],
            "settings": dict(self._settings),
            "settings_tracked": self._settings_tracked(),
            "settings_writable": self._settings_tracked(),
            "settings_sendable": [st.key for st in psettings.SETTINGS if st.sendable],
        }

    def _settings_tracked(self) -> bool:
        """Settings are proven on one firmware only: elsewhere they are neither tracked nor sent."""
        ident = self._ident
        return bool(self.status == "connected" and self.pedal is not None and ident is not None
                    and ident.model == SUPPORTED_MODEL and ident.firmware == psettings.PROVEN_FIRMWARE)

    def _read_library(self) -> None:
        lib = []
        for slot in range(ops.SLOTS):
            try:
                lib.append(state.library_entry(slot, self.pedal.read_slot(slot)))
            except ProtocolError as e:
                if not self.pedal.port_present():
                    raise
                lib.append(state.library_entry(slot, None, e))
        self._library = lib

    def _refresh(self) -> None:
        """Re-read the playing patch: its number and its content are taken together or not at all (ADR-13)."""
        before = len(self.pedal.patch_changes())
        try:
            selected = self.pedal.location()
            patch = state.patch_json(self.pedal.current_patch())
        except Exception:  # still out of date: the idle poll asks again
            self._dirty_at = self._clock() + (RETRY_S if self._reread_failed else 0.0)
            self._reread_failed = True
            raise
        self._reread_failed = False
        # If the pedal announced another patch meanwhile, the two answers may be from different patches: keep what is
        # shown; the waiting notice brings the next re-read.
        if self._patch is None or self.pedal.patch_changes()[before:][-1:] in ([], [selected]):
            self._selected, self._patch = selected, patch
        if self._stored_seen and self._selected is not None:  # AUTO SAVE stored the playing slot
            self._stored_seen = False
            try:
                self._library[self._selected] = state.library_entry(self._selected,
                                                                    self.pedal.read_slot(self._selected))
            except ProtocolError as e:
                self._library[self._selected] = state.library_entry(self._selected, None, e)
        self._emit(self._state_msg())

    def _refresh_quietly(self) -> None:
        if self.pedal is None:
            self._emit(self._state_msg())
            return
        try:
            self._refresh()
        except Exception as e:  # noqa: BLE001
            self._emit({"type": "warning", "text": f"Couldn't re-read the pedal: {e}"})

    def _lost(self, why: str) -> None:
        self._close()
        self.status = "not_found"
        self._emit(self._state_msg())

    # live control ---------------------------------------------------------------------------
    @staticmethod
    def _int(v: Any, name: str, lo: int, hi: int) -> int:
        if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
            raise ops.UsageError(f"{name} must be a whole number from {lo} to {hi}.")
        return v

    def _op_set_setting(self, key: Any, value: Any) -> dict[str, Any]:
        st = psettings.BY_KEY.get(key) if isinstance(key, str) else None
        if st is None:
            raise ops.UsageError(f"Unknown setting {key!r}.")
        value = self._int(value, st.label, 0, st.max)
        if not self._settings_tracked():
            raise ops.UsageError(f"Pedal settings are proven on firmware {psettings.PROVEN_FIRMWARE} only; "
                                 f"this pedal has {self._ident.firmware}. Change it on the pedal.")
        if not st.sendable:
            raise ops.UsageError(f"{st.label} can't be set from the app. Change this on the pedal.")
        self._handle_events(self.pedal.poll_events())  # the no-op check must see every notice received
        if st.announced and self._settings[st.key] == value:
            return self._state_msg()
        try:
            self.pedal.set_setting(st.sid, value)
        except BaseException as e:
            # The send may have gone out: the value is unknown until the pedal says otherwise.
            self._settings[st.key] = None
            self._emit(self._state_msg())
            if not isinstance(e, ProtocolError) or not self.pedal.port_present():
                raise  # _dispatch maps it (an unplug goes to the lost-connection path)
            self._handle_events(self.pedal.poll_events(), emit=False)  # a mismatched ack: apply it, no flash
            if isinstance(e, SettingMismatch) and e.got is not None and self._settings[st.key] == e.got:
                self._emit(self._state_msg())
                raise CommandError("protocol", f"The pedal set {st.label} to "
                                               f"{psettings.display(st, e.got)} instead.") from None
            # No usable ack: older notices just applied must not stand in for the unknown result.
            self._settings[st.key] = None
            self._emit(self._state_msg())
            raise CommandError("protocol", f"The pedal didn't confirm {st.label}; it may or may not have "
                                           "changed.") from None
        try:
            self._handle_events(self.pedal.poll_events(), emit=False)  # applies the ack in arrival order (ADR-21)
        except BaseException:
            self._settings[st.key] = None  # confirmed, but the stream holding the ack couldn't be read
            self._emit(self._state_msg())
            raise
        msg = self._state_msg()
        self._emit(msg)
        return msg

    def _op_select(self, slot: Any) -> None:
        self.pedal.select(self._int(slot, "slot", 0, ops.SLOTS - 1))
        self._refresh()

    def _live_change(self, slot: Any, target: int, param: int, value: int,
                     send: Callable[[Callable[[], None]], None], validate: Callable[[], None] = lambda: None) -> None:
        """Send one live change to the patch it was made on, `slot` (docs/web ADR-22). The pedal's own
        footswitch can change the patch at any moment, so: the playing patch is read first; the change isn't sent
        if a patch-change notice has arrived since; and if the pedal switched while the change was on its way,
        _undo_stray deals with the patch that may have got it instead."""
        slot = self._int(slot, "slot", 0, ops.SLOTS - 1)
        self._handle_events(self.pedal.poll_events())  # from here on, every waiting notice is news

        def check() -> None:
            if self.pedal.patch_changes():
                raise _patch_changed()
        if self.pedal.location() != slot:
            raise _patch_changed()
        validate()
        try:
            send(check)
            self._refresh()
        except (ProtocolError, PatchError):  # the change may be in the patch now playing
            if self.pedal.port_present():
                self._undo_stray(slot, target, param)
            raise
        if self._selected != slot or self.pedal.patch_changes():
            self._undo_stray(slot, target, param)

    def _undo_stray(self, slot: int, target: int, param: int) -> None:
        """After a live change to `slot` was sent: if the pedal switched to one other patch meanwhile and that patch no
        longer plays its stored value, put the stored value back. If that can't be done or known, name the patches."""
        announced = self.pedal.patch_changes()
        now = slot

        def others() -> list[int]:
            return sorted({*announced, *self.pedal.patch_changes(), now} - {slot})

        def unsure() -> CommandError:
            return CommandError("protocol", "The pedal changed patch just as a change was sent, and the change may have "
                                            f"reached patch {' or '.join(ops.num(s) for s in others())} instead. Check "
                                            "that on the pedal.")

        def check() -> None:
            if self.pedal.patch_changes() != announced:
                raise unsure()
        try:
            now = self.pedal.location()
            if not others():
                return
            if others() != [now]:  # it moved on again: the change may be in a patch that no longer plays
                raise unsure()
            was = self.pedal.value_in(self.pedal.read_slot(now), target, param)
            plays = self.pedal.value_in(self.pedal.current_patch(), target, param)
            check()
            if was is None or plays == was:
                return  # the change reached the right patch, or none
            if target == guard.SYSTEM_TARGET:
                self.pedal.set_tempo(was, check)
            else:
                self.pedal.set_param(target, param, was, check)
            check()
        except (ProtocolError, ValueError):  # ValueError: a patch that can't be read (PatchError) or put back
            if not others():
                raise
            raise unsure() from None
        raise CommandError("usage", f"The pedal switched to patch {ops.num(now)} just as a change was sent. "
                                    f"Patch {ops.num(now)} got the change, and it was put back.")

    def _op_set_param(self, effect: Any, param: Any, value: Any, effect_id: Any, slot: Any) -> None:
        effect = self._int(effect, "effect", 0, 5)
        param = self._int(param, "param", 0, 20)
        value = self._int(value, "value", 0, 1 << 14)
        effect_id = self._int(effect_id, "effect_id", 0, (1 << 29) - 1)
        self._live_change(slot, effect, param, value, lambda check: self.pedal.set_param(effect, param, value, check),
                          lambda: self._check_param(effect, param, value, effect_id))

    def _check_param(self, effect: int, param: int, value: int, effect_id: int) -> None:
        patch = Patch(self.pedal.current_patch())  # fresh: the pedal may have moved on
        fx = next((e for e in patch.effects if e.index == effect), None)
        if fx is None or fx.id != effect_id:
            raise _patch_changed()
        d = lookup(fx.id)
        if param == 0:
            if value not in (0, 1):
                raise ops.UsageError("on/off must be 0 or 1.")
        else:
            if not d.known:
                raise ops.UsageError("This effect isn't in the effect map; its parameters are read-only.")
            i = param - 2
            if not 0 <= i < len(d.params) or d.params[i].name.startswith("Hidden"):
                raise ops.UsageError(f"{d.name} has no parameter #{param}.")
            if value > d.params[i].max:
                raise ops.UsageError(f"{d.name} {d.params[i].name} must be 0-{d.params[i].max}.")

    def _op_set_tempo(self, bpm: Any, slot: Any) -> None:
        bpm = self._int(bpm, "tempo", 40, 250)
        self._live_change(slot, guard.SYSTEM_TARGET, 0x02, bpm, lambda check: self.pedal.set_tempo(bpm, check))

    def _op_tuner(self, on: Any) -> None:
        if not isinstance(on, bool):
            raise ops.UsageError("on must be true or false.")
        self.pedal.tuner(on)

    # backups listing --------------------------------------------------------------------------
    def _id(self, path: Path) -> str:
        rel = path.resolve().relative_to(self.backup_root).as_posix()
        return hashlib.sha256(rel.encode()).hexdigest()[:16]

    def _inside(self, path: Path) -> bool:
        try:
            path.resolve().relative_to(self.backup_root)
        except ValueError:
            return False
        return True

    def _scan(self) -> tuple[dict[str, Path], dict[str, Path]]:
        full: dict[str, Path] = {}
        files: dict[str, Path] = {}
        if not self.backup_root.is_dir():
            return full, files
        for m in self.backup_root.rglob("manifest.json"):
            if self._inside(m) and m.parent.resolve() != self.backup_root:
                full[self._id(m.parent)] = m.parent.resolve()
        for f in self.backup_root.rglob("slot-*.bin"):  # all of them: directory order isn't age order
            if self._inside(f) and f.resolve().is_file():
                files[self._id(f)] = f.resolve()
        self._known_files.update(files)
        return full, files

    def _remember(self, path: Path | None) -> str | None:
        """An id for a backup this session just made, resolvable without a rescan."""
        if path is None or not self._inside(path):
            return None
        bid = self._id(path)
        self._known_files[bid] = path.resolve()
        return bid

    def _trust_key_exists(self) -> bool:
        try:
            return ops._key_path().exists()
        except OSError:
            return False

    def _last_backup(self) -> str | None:
        """Cached (state pushes happen on every knob step); recomputed on connect and after a backup."""
        return self._last_backup_cache

    def _update_last_backup(self) -> None:
        try:
            times = []
            for m in self.backup_root.rglob("manifest.json"):
                with contextlib.suppress(OSError):
                    times.append(m.parent.stat().st_mtime)
            self._last_backup_cache = (datetime.fromtimestamp(max(times)).isoformat(timespec="minutes")
                                       if times else None)
        except OSError:
            self._last_backup_cache = None

    def _op_list_backups(self) -> dict[str, Any]:
        full, files = self._scan()
        have_key = self._trust_key_exists()
        out_full = []
        for bid, d in full.items():
            if (d_mtime := _mtime(d)) is None:
                continue  # removed since the scan
            entry: dict[str, Any] = {"id": bid, "dir": d.relative_to(self.backup_root).as_posix(),
                                     "mtime": d_mtime, "tag": "fully checked"}
            try:
                m = json.loads((d / "manifest.json").read_text())
                if not isinstance(m, dict):
                    raise TypeError("manifest.json is not a JSON object")
                entry["created"] = m.get("created")
                if have_key and self._ident is not None and ops.manifest_trusted(m, self._ident):
                    entry["tag"] = "signed by this install"
            except (OSError, ValueError, TypeError, ops.OpError) as e:
                entry["error"] = str(e)
            out_full.append(entry)
        out_files = []
        stamped = [(fid, f, t) for fid, f in files.items() if (t := _mtime(f)) is not None]
        for fid, f, f_mtime in sorted(stamped, key=lambda x: -x[2])[:MAX_LISTED_FILES]:
            entry = {"id": fid, "path": f.relative_to(self.backup_root).as_posix(),
                     "mtime": f_mtime, "tag": "fully checked", "name": "?"}
            try:
                data = f.read_bytes()
                entry["name"] = ops.slot_label(data)
                if have_key and self._ident is not None and ops.pedal_origin(f, data, self._ident):
                    entry["tag"] = "from this pedal"
            except (OSError, ops.OpError) as e:
                entry["error"] = str(e)
            out_files.append(entry)
        out_full.sort(key=lambda e: -e["mtime"])
        return {"full": out_full, "files": out_files}

    def _resolve(self, kind: str, bid: Any) -> Path:
        if not isinstance(bid, str):
            raise ops.UsageError("Bad backup id.")
        p = self._known_files.get(bid) if kind == "file" else None
        if p is not None and not (p.is_file() and self._inside(p) and self._id(p) == bid):
            p = None
        if p is None:
            full, files = self._scan()
            p = (full if kind == "full" else files).get(bid)
        if p is None or not self._inside(p):
            raise ops.UsageError("That backup is no longer there; refresh the list.")
        return p

    # writes -----------------------------------------------------------------------------------
    def _new_plan(self, kind: str, inputs: dict[str, Any]) -> str:
        inputs = {**inputs, "conn": self._conn}
        now = self._clock()
        self._plans = {k: v for k, v in self._plans.items() if now - v.created < PLAN_TTL_S}
        pid = secrets.token_urlsafe(16)
        self._plans[pid] = _Stored(kind, now, inputs)
        return pid

    def _take_plan(self, kind: str, plan_id: Any) -> _Stored:
        st = self._plans.get(plan_id) if isinstance(plan_id, str) else None
        if st is None or st.kind != kind or st.inputs.get("conn") != self._conn:
            raise ops.UsageError("This preview has expired or was already used; review it again.")
        del self._plans[plan_id]
        if self._clock() - st.created >= PLAN_TTL_S:
            raise ops.UsageError("This preview has expired or was already used; review it again.")
        return st

    def _prepare(self, inp: dict[str, Any]) -> ops.WritePlan:
        return ops.prepare_write(self.pedal, inp["slot"], data=inp.get("data"), source_path=inp.get("source"),
                                 rename_to=inp.get("rename_to"), backup_root=self.backup_root,
                                 allow_untested_firmware=self.allow_untested,
                                 trusted_unknown_ids=inp.get("trusted", frozenset()))

    def _op_plan_write(self, slot: Any, backup_file_id: Any = None, upload_b64: Any = None,
                       rename_to: Any = None) -> dict[str, Any]:
        slot = self._int(slot, "slot", 0, ops.SLOTS - 1)
        if sum(x is not None for x in (backup_file_id, upload_b64, rename_to)) != 1:
            raise ops.UsageError("Choose one: a backup file, an uploaded file, or a new name.")
        inp: dict[str, Any] = {"slot": slot}
        if backup_file_id is not None:
            path = self._resolve("file", backup_file_id)
            inp["data"], inp["source"] = path.read_bytes(), path  # pinned now: the run writes these bytes
            if self.pedal.location() == slot:  # restoring the playing patch (docs/chain AC9, AC13b)
                rec = self._records.get(backup_file_id) if isinstance(backup_file_id, str) else None
                if rec is None or not rec.switch_away or rec.slot != slot:
                    raise ops.UsageError(f"Patch {ops.num(slot)} is playing. Switch to another patch first.")
                return self._plan_switch("switch_restore", slot, inp["data"], rec.written,
                                         (rec.observed_buffer,), frozenset(), path, None,
                                         also_stored=(rec.written, rec.observed_stored))
        elif upload_b64 is not None:
            if not isinstance(upload_b64, str) or len(upload_b64) > MAX_UPLOAD * 2:
                raise ops.UsageError("That file is too large to be a patch.")
            try:
                data = base64.b64decode(upload_b64, validate=True)
            except ValueError:
                raise ops.UsageError("The uploaded file couldn't be read.") from None
            if len(data) > MAX_UPLOAD:
                raise ops.UsageError("That file is too large to be a patch.")
            inp["data"] = data  # no source path: unknown origin, fully validated (ADR-10)
        else:
            if not isinstance(rename_to, str):
                raise ops.UsageError("The new name must be text.")
            inp["rename_to"] = rename_to
        plan = self._prepare(inp)
        if plan.noop:
            return {"plan_id": None, "noop": True, "message": plan.message}
        inp["current"] = plan.current
        return {"plan_id": self._new_plan("write", inp), "noop": False, "message": plan.message,
                "slot": plan.slot, "old_name": plan.old_name, "new_name": plan.new_name}

    def _op_run_write(self, plan_id: Any) -> dict[str, Any]:
        inp = self._take_plan("write", plan_id).inputs
        self._log(f"{time.strftime('%H:%M:%S')} confirmed write slot {ops.num(inp['slot'])}")
        sid = inp.get("session")
        if sid is not None:  # an editor save: the source must still be what was opened (AC17)
            s = self._sessions.get(sid)
            if s is None:
                raise ops.UsageError("This editor session has ended. Reopen the patch.")
            self._check_source(s)
        plan = self._prepare(inp)  # every check again, with the bytes pinned at preview time
        before, now = inp["current"], plan.current
        if (before is None) != (now is None) or (before is not None and now is not None and not ops.same_content(before, now)):
            raise ops.UsageError(f"Slot {ops.num(plan.slot)} changed since the preview; nothing was written. "
                                 "Review it again.")
        try:
            res = ops.run_plan(self.pedal, plan, self.backup_root, allow_untested_firmware=self.allow_untested,
                               sleep=self._sleep, log=self._log)
        finally:
            self._after_write()
        bid = self._remember(res.backup)
        out = {"code": res.code, "message": res.message, "warnings": res.warnings, "slot": plan.slot,
               "backup": str(res.backup) if res.backup else None, "backup_file_id": bid}
        if res.code == 0 and res.uploaded:
            if bid:
                self._records[bid] = WriteRecord(plan.slot, plan.data, plan.data, plan.data, False)
            if sid is not None and sid in self._sessions:  # the editor follows what was written
                s = self._sessions[sid]
                s.snapshot, s.slot, s.version = plan.data, plan.slot, s.version + 1
                out["editor"] = self._editor_payload(sid)
        self._log(f"{time.strftime('%H:%M:%S')} [slot {ops.num(plan.slot)}] exit {res.code}: {res.message}")
        self._last_result = {"op": "write", **out}
        self._emit(self._state_msg())
        return out

    def _after_write(self) -> None:
        try:
            self._read_library()
            self._refresh()
        except Exception as e:  # noqa: BLE001 — the write's own result is what matters
            self._emit({"type": "warning", "text": f"Couldn't re-read the pedal after the write: {e}"})

    def _op_plan_restore(self, backup_id: Any) -> dict[str, Any]:
        d = self._resolve("full", backup_id)
        rp = ops.prepare_restore(self.pedal, d, self.allow_untested)
        view = ops.plan_view(rp)
        res: dict[str, Any] = {
            "dir": d.relative_to(self.backup_root).as_posix(),
            "plan": [{"slot": s, "from": a, "to": b} for s, a, b in rp.plan],
            "skipped": [{"slot": s, "from": a, "to": b} for s, a, b in rp.skipped],
            "trusted": rp.trusted, "why_untrusted": rp.why_untrusted, "plan_id": None,
        }
        if rp.plan:
            ops.backup_ready(self.backup_root)
            res["plan_id"] = self._new_plan("restore", {"dir": d, "view": view})
        return res

    def _op_run_restore(self, plan_id: Any) -> dict[str, Any]:
        inp = self._take_plan("restore", plan_id).inputs
        try:
            r = ops.restore(self.pedal, inp["dir"], self.backup_root, sleep=self._sleep,
                            allow_untested_firmware=self.allow_untested, backup_dir_arg=str(self.backup_root),
                            expect_plan=inp["view"], log=self._log)
        finally:
            self._after_write()
        out = {"code": r.code, "message": r.message, "warnings": r.warnings,
               "results": [{"code": x.code, "message": x.message} for x in r.results]}
        self._log(f"[restore] exit {r.code}: {r.message}")
        self._last_result = {"op": "restore", **out}
        self._emit(self._state_msg())
        return out

    def _op_backup(self) -> dict[str, Any]:
        d = self.backup_root / f"full-{_now_iso()}"
        ops.backup(self.pedal, d)
        self._update_last_backup()
        self._read_library()
        self._emit(self._state_msg())
        return {"dir": d.relative_to(self.backup_root).as_posix()}

    # idle: events, debounce, heartbeat ---------------------------------------------------------
    def _handle_events(self, evs: list[bytes], now: float | None = None, *, emit: bool = True) -> None:
        """Apply pedal messages in arrival order. Setting notices and acknowledgements update the
        settings (on the proven firmware only) and never mark the patch dirty; every other message
        keeps the existing behaviour (ADR-13 debounce, AUTO SAVE stored dumps)."""
        tracked = self._settings_tracked()
        changed = False
        for e in evs:
            if tracked:
                hit = psettings.parse_notice(e)
                if hit is not None:
                    changed |= self._settings[hit[0].key] != hit[1]
                    self._settings[hit[0].key] = hit[1]
                    continue
                st = psettings.notice_sid(e)
                if st is not None:  # a known setting with a value we can't trust: unknown again
                    changed |= self._settings[st.key] is not None
                    self._settings[st.key] = None
                    continue
            self._dirty_at = self._clock() if now is None else now
            if e.startswith(STORED_DUMP):
                self._stored_seen = True
        if changed and emit:
            self._emit(self._state_msg())

    def _idle(self) -> None:
        if self.pedal is None or self.status != "connected":
            return
        now = self._clock()
        warned = self._reread_failed  # one warning, not one per retry
        try:
            self._handle_events(self.pedal.poll_events(), now)
            if self._dirty_at is not None and now - self._dirty_at >= DEBOUNCE_S:
                self._dirty_at = None
                self._refresh()
            if now >= self._next_heartbeat:
                self._next_heartbeat = now + HEARTBEAT_S
                if not self.pedal.port_present():
                    self._lost("port gone")
        except (OSError, DeviceNotFound) as e:
            self._lost(str(e))
        except ProtocolError as e:
            if self.pedal is not None and not self.pedal.port_present():
                self._lost(str(e))
            elif not warned:
                self._emit({"type": "warning", "text": f"Couldn't re-read the pedal: {e}"})
        except Exception as e:  # noqa: BLE001 — the worker must never die
            traceback.print_exc(file=self._out)
            if not warned:
                self._emit({"type": "warning", "text": f"Internal error while polling: {e}"})


def _mtime(p: Path) -> float | None:
    """A file's mtime, or None if it was removed (or became unreadable) after the scan."""
    try:
        return p.stat().st_mtime
    except OSError:
        return None
