"""The patch editor's worker commands (docs/chain/design.md: Worker; ADR-15..18).

Mixed into PedalWorker, so everything here runs on the single pedal thread. The browser sends
structured drafts, never bytes; the server keeps a snapshot of each opened patch and builds every save
from it with sweetspot.chain, then writes through ops.prepare_write / run_plan (the reviewed path).
"""

from __future__ import annotations

import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .. import chain, ops
from ..chain import Draft, DraftFx, OutOfRange
from ..device import ProtocolError
from ..effects import EMPTY_ID, lookup
from ..patch import Patch, PatchError
from . import state

MAX_SESSIONS_PER_CONN = 8
PLAN_TTL_S = 600.0  # the same as the worker's plans


@dataclass
class EditorSession:
    slot: int
    snapshot: bytes
    conn: Any
    version: int = 1


@dataclass(frozen=True)
class WriteRecord:
    """A verified (or post-check-failed switch-away) write by the app, for "Restore previous contents"."""

    slot: int
    written: bytes
    observed_buffer: bytes
    observed_stored: bytes
    switch_away: bool


@dataclass
class SwitchPlan:
    kind: str  # "switch" (save) or "switch_restore"
    nn: int
    built: bytes
    snapshot: bytes  # the edit buffer must equal this (or one of `also_buffer`) before switching
    also_buffer: tuple[bytes, ...]
    stored_at_preview: bytes
    also_stored: tuple[bytes, ...]
    mm: int
    mm_content: bytes
    mm_empty: bool
    trusted: frozenset[int]
    source_path: Path | None  # a restore's backup file (ADR-10 trust at preview and at run time)
    session: str | None
    conn: Any = None
    created: float = field(default_factory=time.monotonic)


def _unknown_ids(raw: bytes) -> frozenset[int]:
    try:
        p = Patch(raw)
    except PatchError:
        return frozenset()
    return frozenset(e.id for e in p.effects if e.id != EMPTY_ID and not lookup(e.id).known)


def _same(a: bytes, b: bytes) -> bool:
    return ops.same_content(a, b)


class EditorMixin:
    """Requires the PedalWorker attributes it uses (pedal, _library, backup_root, _new_plan, ...)."""

    # set up in PedalWorker.__init__
    _sessions: dict[str, EditorSession]
    _records: dict[str, WriteRecord]
    _switch_plans: dict[str, SwitchPlan]
    _conn: Any
    pedal: Any
    _ident: Any
    _library: list[dict[str, Any]]
    backup_root: Path
    allow_untested: bool
    _sleep: Callable[[float], None] | None
    _plans: dict[str, Any]
    _last_result: dict[str, Any] | None

    if TYPE_CHECKING:  # provided by PedalWorker
        @staticmethod
        def _int(v: Any, name: str, lo: int, hi: int) -> int: ...
        def _log(self, line: str) -> None: ...
        def _emit(self, msg: dict[str, Any]) -> None: ...
        def _state_msg(self) -> dict[str, Any]: ...
        def _new_plan(self, kind: str, inputs: dict[str, Any]) -> str: ...
        def _remember(self, path: Path | None) -> str | None: ...
        def _after_write(self) -> None: ...

    # ---- helpers ------------------------------------------------------------------------------
    def current_content(self, slot: int) -> bytes:
        """The edit buffer if `slot` is playing now, else its stored bytes (design: Worker)."""
        return self.pedal.current_patch() if self.pedal.location() == slot else self.pedal.read_slot(slot)

    def _session(self, sid: Any) -> tuple[str, EditorSession]:
        s = self._sessions.get(sid) if isinstance(sid, str) else None
        if s is None or s.conn != self._conn:
            raise ops.UsageError("This editor session has ended. Reopen the patch.")
        return sid, s

    def _new_session(self, slot: int, snapshot: bytes) -> str:
        mine = [k for k, v in self._sessions.items() if v.conn == self._conn]
        for k in mine[: max(0, len(mine) - MAX_SESSIONS_PER_CONN + 1)]:  # the oldest go first
            self._drop_session(k)
        sid = secrets.token_hex(16)
        self._sessions[sid] = EditorSession(slot, snapshot, self._conn)
        return sid

    def _drop_session(self, sid: str) -> None:
        self._sessions.pop(sid, None)
        self._plans = {k: v for k, v in self._plans.items() if v.inputs.get("session") != sid}
        self._switch_plans = {k: v for k, v in self._switch_plans.items() if v.session != sid}

    def drop_connection_sessions(self, conn: Any) -> None:
        for sid in [k for k, v in self._sessions.items() if v.conn == conn]:
            self._drop_session(sid)

    @staticmethod
    def _draft_json(d: Draft) -> dict[str, Any]:
        return {"name": d.name, "effects": [
            {"keep": f.keep, "on": f.on} if f.keep is not None else {"id": f.id, "on": f.on, "values": list(f.values)}
            for f in d.effects]}

    def _editor_payload(self, sid: str) -> dict[str, Any]:
        """The editor's view of its session: draft and the snapshot's effects (`keep` indexes point here)."""
        s = self._sessions[sid]
        p = Patch(s.snapshot)
        source = [] if chain.is_empty_form(p) else [
            {"index": e.index, "id": e.id, "name": e.name, "known": lookup(e.id).known and e.id != EMPTY_ID,
             "category": chain.category_of(e.id), "enabled": e.enabled} for e in p.effects]
        return {"session": sid, "version": s.version, "slot": s.slot, "source_effects": source,
                "draft": self._draft_json(chain.draft_from_patch(p))}

    def _open_reply(self, sid: str, s: EditorSession) -> dict[str, Any]:
        p = Patch(s.snapshot)
        mm = None
        try:
            m = self._choose_mm(s.slot)
            mm = {"slot": m, "name": self._library[m]["name"], "empty": bool(self._library[m].get("empty"))}
        except ops.UsageError:
            pass
        playing = self.pedal.location() == s.slot
        unstored = playing and not _same(s.snapshot, self.pedal.read_slot(s.slot))
        return {**self._editor_payload(sid), "playing": playing, "unstored": unstored, "mm": mm,
                "name": p.name, "catalog": state.effect_catalog()}

    def _parse_draft(self, name: Any, effects: Any) -> Draft:
        if not isinstance(name, str) or len(name) > 64:
            raise ops.UsageError("The name must be text.")
        if not isinstance(effects, list) or len(effects) > chain.MAX_EFFECTS:
            raise ops.UsageError("A patch holds up to 6 effects.")
        out = []
        for i, e in enumerate(effects):
            if not isinstance(e, dict):
                raise ops.UsageError(f"Effect {i + 1} is malformed.")
            keys = set(e)
            on = e.get("on")
            if not isinstance(on, bool):
                raise ops.UsageError(f"Effect {i + 1}: on must be true or false.")
            if keys == {"keep", "on"}:
                out.append(DraftFx(keep=self._int(e["keep"], f"Effect {i + 1} keep", 0, chain.MAX_EFFECTS - 1), on=on))
            elif keys == {"id", "on", "values"}:
                eid = self._int(e["id"], f"Effect {i + 1} id", 0, (1 << 29) - 1)
                if eid == EMPTY_ID:
                    raise ops.UsageError("Send an empty list for an empty chain.")
                vals = e["values"]
                if not isinstance(vals, list) or len(vals) > 19:
                    raise ops.UsageError(f"Effect {i + 1}: values must be a list.")
                out.append(DraftFx(id=eid, on=on, values=tuple(
                    self._int(v, f"Effect {i + 1} value", 0, 4095) for v in vals)))
            else:
                raise ops.UsageError(f"Effect {i + 1} must be either {{id, on, values}} or {{keep, on}}.")
        return Draft(name, tuple(out))

    def _check_source(self, s: EditorSession) -> None:
        if not _same(self.current_content(s.slot), s.snapshot):
            raise ops.UsageError(f"Patch {ops.num(s.slot)} changed on the pedal since you opened the editor.")

    def _choose_mm(self, nn: int, exclude: frozenset[int] = frozenset()) -> int:
        cands = [r for r in self._library if r["slot"] != nn and r["state"] == "ok" and r["slot"] not in exclude]
        empties = [r["slot"] for r in cands if r.get("empty")]
        if empties:
            return min(empties)
        ok = {r["slot"] for r in cands}
        for k in range(1, ops.SLOTS):
            for slot in ((nn + k) % ops.SLOTS, (nn - k) % ops.SLOTS):
                if slot in ok:
                    return slot
        raise ops.UsageError("There is no other patch to switch to while saving.")

    def _pick_mm(self, nn: int) -> tuple[int, bytes, bool]:
        """Choose MM and re-read it now; re-pick once if it no longer matches the library."""
        tried: set[int] = set()
        for _ in range(2):
            mm = self._choose_mm(nn, frozenset(tried))
            was_empty = bool(self._library[mm].get("empty"))
            raw = self.pedal.read_slot(mm)
            try:
                p = Patch(raw)
            except PatchError:
                p = None
            if p is not None and (not was_empty or p.content == chain.EMPTY_CONTENT):
                return mm, raw, was_empty
            self._library[mm] = state.library_entry(mm, raw)
            tried.add(mm)
        raise ops.UsageError("There is no other patch to switch to while saving.")

    def _refresh_slot(self, slot: int) -> None:
        try:
            self._library[slot] = state.library_entry(slot, self.pedal.read_slot(slot))
        except ProtocolError as e:
            self._library[slot] = state.library_entry(slot, None, e)

    # ---- commands -------------------------------------------------------------------------------
    def _op_editor_open(self, slot: Any) -> dict[str, Any]:
        slot = self._int(slot, "slot", 0, ops.SLOTS - 1)
        try:
            raw = self.current_content(slot)
        except ProtocolError as e:
            raise ops.UsageError(f"Patch {ops.num(slot)} can't be read ({e}); it can't be edited.") from None
        try:
            p = Patch(raw)
        except PatchError:
            raise ops.UsageError(f"Patch {ops.num(slot)} can't be decoded: it can't be edited. "
                                 "Erase it or load a patch into it.") from None
        try:
            chain.draft_from_patch(p)
        except OutOfRange as e:
            raise ops.UsageError(f"Patch {ops.num(slot)} can't be edited: {e}.") from None
        probs = ops.structural_problems(p)
        if probs:
            raise ops.UsageError(f"Patch {ops.num(slot)} can't be edited: {probs[0]}.")
        sid = self._new_session(slot, raw)
        return self._open_reply(sid, self._sessions[sid])

    def _op_editor_new(self, slot: Any, name: Any) -> dict[str, Any]:
        slot = self._int(slot, "slot", 0, ops.SLOTS - 1)
        raw = self.current_content(slot)
        if not chain.is_empty_content(raw):
            raise ops.UsageError(f"Slot {ops.num(slot)} isn't Empty; open it with Edit patch instead.")
        if not isinstance(name, str):
            raise ops.UsageError("The name must be text.")
        probs = chain.rule_problems(Patch(raw), Draft(name, ()))
        if probs:
            raise ops.UsageError(probs[0])
        sid = self._new_session(slot, raw)
        out = self._open_reply(sid, self._sessions[sid])
        out["draft"]["name"] = name  # a New patch starts changed: its baseline is the Empty snapshot
        out["new"] = True
        return out

    def _op_editor_close(self, session: Any) -> None:
        sid, _ = self._session(session)
        self._drop_session(sid)

    def _op_editor_plan(self, session: Any, version: Any, target: Any, name: Any, effects: Any) -> dict[str, Any]:
        sid, s = self._session(session)
        if self._int(version, "version", 0, 1 << 30) != s.version:
            raise ops.UsageError("The editor was refreshed. Review the patch and save again.")
        target = self._int(target, "target", 0, ops.SLOTS - 1)
        d = self._parse_draft(name, effects)
        self._check_source(s)
        src = Patch(s.snapshot)
        probs = chain.rule_problems(src, d)
        if probs:
            raise ops.UsageError(probs[0])
        built = chain.build_patch(src, d)
        trusted = _unknown_ids(s.snapshot)
        playing = self.pedal.location()
        # no-op only when the pedal's memory already holds it too (with AUTO SAVE off, the edit buffer can
        # hold live tweaks that were never stored: saving them unchanged must still write)
        if target == s.slot and _same(built, s.snapshot) and _same(built, self.pedal.read_slot(target)):
            return {"plan_id": None, "noop": True, "message": f"Patch {ops.num(target)} has no changes to save."}
        if target == s.slot and playing == target:
            return self._plan_switch("switch", target, built, s.snapshot, (), trusted, None, sid)
        if target == playing:
            raise ops.UsageError(f"Patch {ops.num(target)} is playing. Choose another slot, or switch the pedal "
                                 "to another patch first.")
        plan = ops.prepare_write(self.pedal, target, data=built, backup_root=self.backup_root,
                                 allow_untested_firmware=self.allow_untested, trusted_unknown_ids=trusted)
        before_raw = plan.current
        if plan.noop:
            return {"plan_id": None, "noop": True, "message": plan.message}
        inp = {"slot": target, "data": built, "trusted": trusted, "current": plan.current, "session": sid}
        return {"plan_id": self._new_plan("write", inp), "noop": False, "kind": "write", "message": plan.message,
                "slot": target, "old_name": plan.old_name, "new_name": plan.new_name,
                "before": state.chain_names(before_raw) if before_raw else [], "after": state.chain_names(built),
                "replaces": None if target == s.slot or self._library[target].get("empty") else plan.old_name}

    def _op_plan_copy(self, source: Any, target: Any) -> dict[str, Any]:
        source = self._int(source, "source", 0, ops.SLOTS - 1)
        target = self._int(target, "target", 0, ops.SLOTS - 1)
        if source == target:
            raise ops.UsageError("Choose a different slot to copy to.")
        try:
            raw = self.current_content(source)
            p = Patch(raw)
        except ProtocolError as e:
            raise ops.UsageError(f"Patch {ops.num(source)} can't be read ({e}); it can't be copied.") from None
        except PatchError:
            raise ops.UsageError(f"Patch {ops.num(source)} can't be decoded; it can't be copied.") from None
        try:
            chain.draft_from_patch(p)
        except OutOfRange as e:
            raise ops.UsageError(f"Patch {ops.num(source)} can't be copied: {e}.") from None
        trusted = _unknown_ids(raw)
        plan = ops.prepare_write(self.pedal, target, data=raw, backup_root=self.backup_root,
                                 allow_untested_firmware=self.allow_untested, trusted_unknown_ids=trusted)
        if plan.noop:
            return {"plan_id": None, "noop": True, "message": plan.message}
        inp = {"slot": target, "data": raw, "trusted": trusted, "current": plan.current}
        empty = bool(self._library[target].get("empty"))
        return {"plan_id": self._new_plan("write", inp), "noop": False, "kind": "write", "message": plan.message,
                "slot": target, "old_name": plan.old_name, "new_name": plan.new_name,
                "replaces": None if empty else plan.old_name}

    def _op_plan_erase(self, slot: Any) -> dict[str, Any]:
        slot = self._int(slot, "slot", 0, ops.SLOTS - 1)
        if self.pedal.location() == slot:
            raise ops.UsageError(f"Patch {ops.num(slot)} is playing. Switch to another patch first.")
        try:
            raw = self.pedal.read_slot(slot)
        except ProtocolError as e:
            raise ops.UsageError(f"Slot {ops.num(slot)} is unreadable ({e}); it can't be backed up, so it "
                                 "can't be erased.") from None
        if chain.is_empty_content(raw):
            return {"plan_id": None, "noop": True, "message": f"Slot {ops.num(slot)} is already Empty."}
        data = chain.erase_bytes(raw)
        plan = ops.prepare_write(self.pedal, slot, data=data, backup_root=self.backup_root,
                                 allow_untested_firmware=self.allow_untested)
        if plan.noop:
            return {"plan_id": None, "noop": True, "message": f"Slot {ops.num(slot)} is already Empty."}
        inp = {"slot": slot, "data": data, "trusted": frozenset(), "current": plan.current}
        return {"plan_id": self._new_plan("write", inp), "noop": False, "kind": "write",
                "message": f'Would erase slot {ops.num(slot)} "{plan.old_name}" (it becomes Empty)',
                "slot": slot, "old_name": plan.old_name, "new_name": "Empty"}

    # ---- the switch-away write (ADR-17) ---------------------------------------------------------
    def _plan_switch(self, kind: str, nn: int, built: bytes, snapshot: bytes, also_buffer: tuple[bytes, ...],
                     trusted: frozenset[int], source_path: Path | None, sid: str | None,
                     also_stored: tuple[bytes, ...] = ()) -> dict[str, Any]:
        from_pedal = bool(source_path and self._ident and ops.pedal_origin(source_path, built, self._ident))
        ops.validate_patch(built, from_pedal=from_pedal, trusted_unknown_ids=trusted)
        ops.check_target(self.pedal, self.allow_untested)
        ops.key_ready()
        ops.backup_ready(self.backup_root)
        try:
            stored = self.pedal.read_slot(nn)
        except ProtocolError as e:
            raise ops.UsageError(f"Slot {ops.num(nn)} can't be read ({e}); its stored copy couldn't be backed up.") from None
        mm, mm_raw, mm_empty = self._pick_mm(nn)
        plan = SwitchPlan(kind, nn, built, snapshot, also_buffer, stored, also_stored, mm, mm_raw, mm_empty,
                          trusted, source_path, sid, conn=self._conn)
        pid = secrets.token_urlsafe(16)
        now = time.monotonic()
        self._switch_plans = {k: v for k, v in self._switch_plans.items() if now - v.created < PLAN_TTL_S}
        self._switch_plans[pid] = plan
        mm_name = self._library[mm]["name"]
        meanwhile = "(Empty)" if mm_empty else f"“{mm_name}” will sound meanwhile"
        verb = "restore" if kind == "switch_restore" else "save"
        return {"plan_id": pid, "noop": False, "kind": kind, "slot": nn, "mm": mm, "mm_name": mm_name,
                "mm_empty": mm_empty, "new_name": Patch(built).name,
                "before": state.chain_names(snapshot), "after": state.chain_names(built),
                "message": f"Patch {ops.num(nn)} is playing. Sweetspot will switch to patch {ops.num(mm)} {meanwhile} "
                           f"for a few seconds, {verb}, then switch back."}

    def _op_run_switch_write(self, plan_id: Any) -> dict[str, Any]:
        sp = self._switch_plans.get(plan_id) if isinstance(plan_id, str) else None
        if sp is None or sp.conn != self._conn or time.monotonic() - sp.created >= PLAN_TTL_S:
            raise ops.UsageError("This preview has expired or was already used; review it again.")
        del self._switch_plans[plan_id]
        nn, mm = sp.nn, sp.mm
        sleep = self._sleep or time.sleep
        stamp = time.strftime("%H:%M:%S")
        self._log(f"{stamp} confirmed {sp.kind} slot {ops.num(nn)} (switching to {ops.num(mm)})")
        # 1. NN still playing, edit buffer as expected: nothing has changed yet if this fails
        if self.pedal.location() != nn:
            raise ops.UsageError(f"Patch {ops.num(nn)} is no longer playing; nothing was changed. Save again.")
        buf = self.pedal.current_patch()
        if not any(_same(buf, b) for b in (sp.snapshot, *sp.also_buffer)):
            raise ops.UsageError(f"Patch {ops.num(nn)} changed on the pedal since you opened the editor; "
                                 "nothing was changed.")
        # 2. MM still what the preview named
        if not _same(self.pedal.read_slot(mm), sp.mm_content):
            raise ops.UsageError(f"Patch {ops.num(mm)} changed since the preview; nothing was changed. Save again.")
        # 3. safety copy of NN's stored bytes, then switch
        stamped = ops.timestamped_dir(self.backup_root)
        try:
            safety = ops.save_pedal_copy(self._ident, nn, sp.stored_at_preview,
                                         stamped.with_name("pre-switch-" + stamped.name))
        except (OSError, ops.OpError) as e:
            raise ops.OpError(f"Couldn't save a safety copy of patch {ops.num(nn)} ({e}); nothing was changed.") from None
        safety_id = self._remember(safety)
        started = False  # run_plan entered: from here a failure may have reached the pedal

        def where() -> int | None:
            try:
                return self.pedal.location()
            except ProtocolError:
                return None

        try:
            self.pedal.select(mm)
            sleep(ops.SETTLE_S)
            # 4. what AUTO SAVE did to NN
            stored = self.pedal.read_slot(nn)
            if not any(_same(stored, b) for b in (sp.stored_at_preview, sp.snapshot, *sp.also_stored)):
                return self._switch_result(4, f"Patch {ops.num(nn)} changed on the pedal when Sweetspot switched away; "
                                              f"nothing was written. Patch {ops.num(mm)} is playing. {ops.num(nn)}'s earlier "
                                              f"copy is backed up at {safety}.", nn, where(), None, safety_id,
                                           sp, backup=safety)
            # 5. the selection really moved
            if self.pedal.location() != mm:
                return self._switch_result(4, f"The pedal didn't switch to patch {ops.num(mm)}; nothing was written.",
                                           nn, where(), None, safety_id, sp, backup=safety)
            # 6. the normal write path (refuse_if_selected passes: NN isn't selected now). source_path gives
            # the same ADR-10 trust as at preview time (a restore of a pedal-origin backup).
            plan = ops.prepare_write(self.pedal, nn, data=sp.built, source_path=sp.source_path,
                                     backup_root=self.backup_root, allow_untested_firmware=self.allow_untested,
                                     trusted_unknown_ids=sp.trusted)
            plan = ops.WritePlan(plan.slot, plan.data, stored, plan.old_name, plan.new_name, plan.from_pedal,
                                 plan.overwrite_unreadable, plan.allow_unknown_effects, plan.noop, plan.message,
                                 plan.trusted_unknown_ids)
            started = True
            res = ops.run_plan(self.pedal, plan, self.backup_root, allow_untested_firmware=self.allow_untested,
                               sleep=self._sleep, log=self._log)
        except ProtocolError as e:
            if not self.pedal.port_present():
                raise  # the existing lost-connection mapping
            now = where()
            playing = f"Patch {ops.num(now)} is playing." if now is not None else "Playing patch unknown."
            if started:
                return self._switch_result(5, f"The pedal didn't answer during the save ({e}). Patch {ops.num(nn)}: "
                                              f"outcome uncertain. {playing} Its earlier copy is backed up at "
                                              f"{safety}.", nn, now, safety_id, safety_id, sp, backup=safety)
            return self._switch_result(4, f"The pedal didn't answer ({e}); nothing was written. {playing}",
                                       nn, now, None, safety_id, sp, backup=safety)
        except (ops.UsageError, ops.OpError, PatchError, OSError) as e:
            # refusals and local errors (disk full): prepare_write and safe_write raise these only before
            # any upload; an OSError from a vanished MIDI port goes to the lost-connection mapping
            if isinstance(e, OSError) and not self.pedal.port_present():
                raise
            now = where()
            playing = f"Patch {ops.num(now)} is playing." if now is not None else "Playing patch unknown."
            return self._switch_result(4, f"{e} {playing} Patch {ops.num(nn)} wasn't loaded.", nn, now, None,
                                       safety_id, sp, backup=safety)
        except Exception as e:  # noqa: BLE001 — after switching away, always say what is playing
            now = where()
            playing = f"Patch {ops.num(now)} is playing." if now is not None else "Playing patch unknown."
            if started:
                return self._switch_result(5, f"Internal error during the save ({type(e).__name__}: {e}). Patch "
                                              f"{ops.num(nn)}: outcome uncertain. {playing}", nn, now, safety_id,
                                           safety_id, sp, backup=safety)
            return self._switch_result(4, f"Internal error before the save ({type(e).__name__}: {e}); nothing "
                                          f"was written. {playing}", nn, now, None, safety_id, sp, backup=safety)
        bid = self._remember(res.backup) or safety_id
        if res.code != 0:
            now = where()
            playing = f"Patch {ops.num(now)} is playing." if now is not None else "Playing patch unknown."
            return self._switch_result(res.code, f"{res.message} {playing} Patch {ops.num(nn)} wasn't loaded.",
                                       nn, now, bid, bid, sp, backup=res.backup)
        # 7. switch back only after a verified write
        try:
            self.pedal.select(nn)
        except ProtocolError:
            now = where()
            self._after_switch_success(sp, nn, bid)
            who = f"patch {ops.num(now)} is playing" if now is not None else "playing patch unknown"
            return self._switch_result(0, f"Saved and verified, but couldn't switch back: {who}.",
                                       nn, now, bid, bid, sp, backup=res.backup)
        # 8. post-check: no extra wait (ADR-17)
        try:
            got_stored, got_buf = self.pedal.read_slot(nn), self.pedal.current_patch()
        except ProtocolError as e:
            if bid:
                self._records[bid] = WriteRecord(nn, sp.built, sp.built, sp.built, True)
            return self._switch_result(5, f"Saved and verified, but the check after switching back failed ({e}): "
                                          f"outcome uncertain. Check patch {ops.num(nn)}, or use Restore previous "
                                          "contents.", nn, where(), bid, bid, sp, backup=res.backup)
        if not (_same(got_stored, sp.built) and _same(got_buf, sp.built)):
            if bid:
                self._records[bid] = WriteRecord(nn, sp.built, got_buf, got_stored, True)
            return self._switch_result(5, f"Patch {ops.num(nn)} doesn't hold the saved version after switching back. "
                                          "Check it, or use Restore previous contents.", nn, nn, bid, bid, sp,
                                       backup=res.backup)
        # 9. verified
        self._after_switch_success(sp, nn, bid)
        verb = "Saved" if sp.kind == "switch" else "Restored"
        return self._switch_result(0, f"{verb} patch {ops.num(nn)} (verified). Backup: {res.backup}", nn, nn, bid, bid,
                                   sp, backup=res.backup)

    def _after_switch_success(self, sp: SwitchPlan, nn: int, bid: str | None) -> None:
        if bid:
            self._records[bid] = WriteRecord(nn, sp.built, sp.built, sp.built, True)
        if sp.session and sp.session in self._sessions:
            s = self._sessions[sp.session]
            s.snapshot, s.slot, s.version = sp.built, nn, s.version + 1

    def _switch_result(self, code: int, message: str, nn: int, playing: int | None, bid: str | None,
                       restore_id: str | None, sp: SwitchPlan, *, backup: Any = None) -> dict[str, Any]:
        self._after_write()
        out: dict[str, Any] = {"code": code, "message": message, "warnings": [], "slot": nn, "playing": playing,
                               "backup_file_id": restore_id, "backup": str(backup) if backup else None,
                               "switch": True}
        if code == 0 and sp.kind == "switch" and sp.session in self._sessions:
            out["editor"] = self._editor_payload(sp.session)
        self._log(f"{time.strftime('%H:%M:%S')} [slot {ops.num(nn)}] exit {code}: {message}")
        self._last_result = {"op": "write", **out}
        self._emit(self._state_msg())
        return out
