"""HX One operations: backup, the safe write job, restore, copy, swap, edit, rename, set_expression, change_model,
select (docs/hxone spec AC7-AC11, AC14-AC17; design "Flow of a write job", contract C7).

Every write goes through ``write_job``, the only holder of the write capability (``_WRITE``): the guard refuses
any write message sent without it (design ADR-H3). The gates are here, so no front end can skip them:

- G1 firmware: untested firmware is refused unless ``opts.allow_untested``;
- G2 validation: records failing spec AC8 are skipped and listed; if none remain, the job is refused;
- G3 globals: only from a trusted backup with the pedal's firmware, unless ``opts.globals_from_file``;
- G4 unsaved edits: writing the current preset (from a fresh state query) when the pedal has (or may have) unsaved
  edits needs ``opts.discard_pedal_edits``, asked once, before anything is sent;
- B: one safety backup of every record in the job, read and stored first; if it can't be stored, nothing is
  written.

A cancel before the first write stops the job with nothing written.
Then per record, in slot order: (editor saves) the stale check, write, ack, read back, compare, cancel check.
Last, however the writing ended, the pedal's current preset is reloaded if this job wrote it (``_reload``, R35).
Outcome codes: 0 all written and verified; 4 refused or failed before any write began; 5 any failure after a write
began (not only the pedal's: a garbled message, a learned model that can't be stored), so the pedal's state is unknown (the safety backup id is given).
"""

from __future__ import annotations

import threading
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from pathlib import Path
from typing import Literal

from sweetspot.hxone import guard, hx1b, record, safety
from sweetspot.hxone.codec import GLOBALS_BODY, GLOBALS_SLOT, PRESET_BODY
from sweetspot.hxone.session import TESTED_FIRMWARE, HxError, HxSession, Record, firmware_display

_WRITE = guard.register_write()  # the write capability: used only in write_job (tests/test_hx_static.py)

GLOBALS: Literal["globals"] = "globals"
Slot = int | Literal["globals"]


class UsageError(ValueError):
    """A request that can't be carried out as asked (bad slot, missing record); nothing was sent."""


class Cancelled(Exception):
    """A read-only job (backup) stopped by the cancel flag; nothing was stored."""


@dataclass(frozen=True)
class Source:
    """Where a record's body comes from (C7): a backup (``trusted`` if its MAC verified with this install's key),
    an imported file, or the editor (``base`` is the body the editor loaded, for the stale check)."""

    kind: Literal["backup", "file", "editor"]
    trusted: bool
    firmware: str | None
    base: bytes | None = None


@dataclass
class Opts:
    """The owner's confirmations (browser dialogs, CLI flags) and the cancel flag."""

    allow_untested: bool = False
    discard_pedal_edits: bool = False
    globals_from_file: bool = False
    overwrite: bool = False
    cancel: threading.Event = field(default_factory=threading.Event)
    backup_path: Path | None = None  # set by the job once its safety backup is stored, for a job that never returns


@dataclass
class JobResult:
    code: int  # 0 ok (also when cancelled: before any write, or after a verified record), 4 nothing changed, 5 state unknown
    outcome: str  # ok | cancelled | refused | needs | stale | failed | mismatch
    message: str
    written: list[Slot] = field(default_factory=list)  # verified, in order
    skipped: list[tuple[Slot, str]] = field(default_factory=list)  # failed validation (G2), not written
    needs: str | None = None  # the confirmation that would let the job run: an Opts field name
    backup_id: str | None = None  # the safety backup (folder name) taken in step B
    backup_path: Path | None = None
    slot: Slot | None = None  # the record whose write failed (code 5)
    not_reloaded: str | None = None  # R35: the reload failed, so the pedal may play old settings; what to do about it

    @property
    def cancelled(self) -> bool:
        return self.outcome == "cancelled"


@dataclass(frozen=True)
class BackupRef:
    path: Path
    id: str
    invalid: dict[str, str]


def num(slot: Slot) -> str:
    return "settings" if slot == GLOBALS else f"{slot:03d}"


def _record_no(slot: Slot) -> int:
    if slot == GLOBALS:
        return GLOBALS_SLOT
    if not isinstance(slot, int) or isinstance(slot, bool) or not 0 <= slot <= 127:
        raise UsageError(f"preset slots are 000-127, not {slot!r}")
    return slot


def _slot(n: int) -> Slot:
    return GLOBALS if n == GLOBALS_SLOT else n


def _span(slots: Sequence[Slot]) -> str:
    """"000–043 and the settings", "003, 007", "nothing"."""
    presets = sorted(s for s in slots if isinstance(s, int))
    parts = []
    if len(presets) > 1 and presets == list(range(presets[0], presets[-1] + 1)):
        parts.append(f"{num(presets[0])}–{num(presets[-1])}")
    elif presets:
        parts.append(", ".join(num(s) for s in presets))
    if GLOBALS in slots:
        parts.append("the settings")
    return " and ".join(parts) or "nothing"


# ---- reading ----------------------------------------------------------------------------------------
def read(session: HxSession, n: int) -> Record:
    """Read record n and learn its model pair if it names one (spec AC16). Invalid records are returned with
    their reasons (spec AC5)."""
    got = session.read_record(n)
    if n < GLOBALS_SLOT and session.models is not None:
        session.models.learn(got.body)
    return got


def _unique(root: Path, kind: str, when: datetime) -> Path:
    """The folder for a new backup. Two in the same second take the next free second in the name (``taken`` in
    meta.json stays exact), so the C5 name format is kept."""
    for k in range(120):
        path = root / safety.folder_name(kind, when + timedelta(seconds=k))
        if not path.exists() and not path.with_name(f".{path.name}.tmp").exists():
            return path
    raise FileExistsError(f"no free {kind} backup name in {root}")


def backup(session: HxSession, backup_root: Path, cancel: threading.Event | None = None) -> BackupRef:
    """Read records 0-128 and store them as one full backup ``hxone-<ts>/`` "from this pedal" (spec AC7).
    Records that fail the checks are kept and named in ``invalid``."""
    presets: list[bytes] = []
    invalid: dict[str, str] = {}
    for n in range(GLOBALS_SLOT + 1):
        if cancel is not None and cancel.is_set():
            raise Cancelled(f"Stopped before record {n:03d}; no backup stored.")
        got = read(session, n)
        if got.problems:
            invalid["globals" if n == GLOBALS_SLOT else str(n)] = "; ".join(got.problems)
        presets.append(got.body)
    when = datetime.now().astimezone()
    backup_root = Path(backup_root)
    backup_root.mkdir(parents=True, exist_ok=True)
    path = _unique(backup_root, "full", when)
    safety.write_hx1b(path, "full", hx1b.write(presets[:GLOBALS_SLOT], presets[GLOBALS_SLOT]),
                      firmware=session.firmware, invalid=invalid, taken=when)
    return BackupRef(path, path.name, invalid)


def import_file(data: bytes, backup_root: Path, models: record._Limits | None) -> BackupRef:
    """Store an .hx1b file as ``hxone-file-<ts>/`` (spec AC8): exactly the layout, records checked and the
    failures named in ``invalid``. Never "from this pedal"."""
    presets, globals_body = hx1b.read(data)
    invalid = {str(n): "; ".join(p) for n, body in enumerate(presets) if (p := record.validate(body, models))}
    if problems := record.validate_globals(globals_body):
        invalid["globals"] = "; ".join(problems)
    when = datetime.now().astimezone()
    backup_root = Path(backup_root)
    backup_root.mkdir(parents=True, exist_ok=True)
    path = _unique(backup_root, "file", when)
    safety.write_hx1b(path, "file", data, firmware=None, invalid=invalid, taken=when)
    return BackupRef(path, path.name, invalid)


def source_of(b: safety.Backup) -> Source:
    """The C7 source of a stored backup's records: trusted only if this install signed it (C5)."""
    if b.meta["kind"] == "file" or not b.trusted:
        return Source("file", False, None)
    return Source("backup", True, b.firmware)


# ---- the write job ----------------------------------------------------------------------------------
def _refused(message: str, *, needs: str | None = None, skipped: list | None = None,
             outcome: str | None = None) -> JobResult:
    return JobResult(4, outcome or ("needs" if needs else "refused"), message, skipped=list(skipped or []), needs=needs)


def _cancelled(done: JobResult) -> JobResult:
    return replace(done, outcome="cancelled", message="Stopped before anything was written. Nothing changed.")


def _reload(session: HxSession, res: JobResult) -> JobResult:
    """R35 (docs/hxone-ui design): a write leaves the loaded preset's FLUX settings as they were until it is
    selected, so if the pedal is on a preset this job wrote and verified, select it. A fresh query says which one it
    is on now. A failure here doesn't change the job's outcome: it is told apart, in ``not_reloaded``."""
    presets = [s for s in res.written if s != GLOBALS]
    if not presets:
        return res
    try:
        current = session.query_state().current
        if current in presets:
            session.select(current)
        return res
    except Exception as e:  # noqa: BLE001 — whatever went wrong, the records are written and checked
        session._note(b"", f"the reload after a write failed: {e}")
        known = session.state.current  # as last reported: the query itself may be what failed
    single = res.outcome == "ok" and len(res.written) == 1
    if known in presets:
        hint = f"Select {'it' if single else num(known)} on the pedal to hear the change."
    elif res.code == 0:
        hint = f"If the pedal is on {'it' if single else 'one of the presets written'}, select it again to hear the change."
    else:  # the write itself failed, on a preset the pedal wasn't on: nothing to add to that
        return res
    return replace(res, not_reloaded=hint)


def write_job(session: HxSession, records: Iterable[tuple[Slot, bytes, Source]], opts: Opts,
              backup_root: Path) -> JobResult:
    """Write records safely (spec AC9, design C7). See the module docstring for the gates and outcomes."""
    jobs = sorted(((_record_no(slot), bytes(body), src) for slot, body, src in records), key=lambda r: r[0])
    if len({n for n, _, _ in jobs}) != len(jobs):
        raise UsageError("a record appears twice in one job")
    if not jobs:
        raise UsageError("nothing to write")
    if opts.cancel.is_set():  # and again before each step up to the first write
        return _cancelled(JobResult(0, "cancelled", ""))
    # G1: firmware (spec AC1)
    if session.firmware != TESTED_FIRMWARE and not opts.allow_untested:
        return _refused(f"Firmware {firmware_display(session.firmware)} hasn't been tested with Sweetspot; "
                        "writes are off.", needs="allow_untested")
    # G2: validation (spec AC8); failing records are skipped and listed
    keep: list[tuple[int, bytes, Source]] = []
    skipped: list[tuple[Slot, str]] = []
    for n, body, src in jobs:
        problems = record.validate_globals(body) if n == GLOBALS_SLOT else record.validate(body, session.models)
        if problems:
            skipped.append((_slot(n), "; ".join(problems)))
        else:
            keep.append((n, body, src))
    if not keep:
        return _refused("Nothing written: every record failed Sweetspot's checks (" +
                        "; ".join(f"{num(s)}: {why}" for s, why in skipped) + ").", skipped=skipped)
    # G3: the globals only from a trusted backup with the pedal's firmware (spec AC8)
    for n, _, src in keep:
        if n == GLOBALS_SLOT and not (src.trusted and src.firmware is not None and src.firmware == session.firmware) \
                and not opts.globals_from_file:
            return _refused("The settings come from a backup that isn't from this pedal with its firmware "
                            f"({firmware_display(session.firmware)}); writing them is a risk.",
                            needs="globals_from_file", skipped=skipped)
    # G4: unsaved edits on the pedal's current preset, asked once before anything is sent (spec AC9). A fresh
    # state query first: the owner may have changed preset on the pedal, which never tells us (spec AC4, amended)
    if not opts.discard_pedal_edits and any(n != GLOBALS_SLOT for n, _, _ in keep):
        try:
            session.query_state()
        except HxError as e:
            return _refused(f"Nothing written: the state query failed: {e}", skipped=skipped, outcome="failed")
    if opts.cancel.is_set():
        return _cancelled(JobResult(0, "cancelled", "", skipped=skipped))
    state = session.state
    if state.current is not None and state.current in {n for n, _, _ in keep} and state.unsaved is not False \
            and not opts.discard_pedal_edits:
        if state.unsaved:
            why = f"Preset {num(state.current)} has unsaved edits on the pedal. Saving from sweetspot discards them."
        else:
            why = (f"Preset {num(state.current)} is the pedal's current preset, and Sweetspot can't tell whether it "
                   "has unsaved edits (the pedal doesn't report them). Writing it discards any.")
        return _refused(why, needs="discard_pedal_edits", skipped=skipped)
    # B: one safety backup of every record in the job
    before: dict[int, Record] = {}
    try:
        for n, _, _ in keep:
            before[n] = read(session, n)
            if opts.cancel.is_set():
                return _cancelled(JobResult(0, "cancelled", "", skipped=skipped))
    except HxError as e:
        return _refused(f"Nothing written: reading the records to back up failed: {e}", skipped=skipped,
                        outcome="failed")
    when = datetime.now().astimezone()
    try:
        root = Path(backup_root)
        root.mkdir(parents=True, exist_ok=True)
        path = _unique(root, "safety", when)
        safety.write(path, {n: r.body for n, r in before.items() if n != GLOBALS_SLOT},
                     before[GLOBALS_SLOT].body if GLOBALS_SLOT in before else None, firmware=session.firmware,
                     invalid={("globals" if n == GLOBALS_SLOT else str(n)): "; ".join(r.problems)
                              for n, r in before.items() if r.problems}, taken=when)
    except (OSError, ValueError) as e:
        return _refused(f"Nothing written: the safety backup couldn't be stored ({e}).", skipped=skipped)
    opts.backup_path = path
    done = JobResult(0, "ok", "", skipped=skipped, backup_id=path.name, backup_path=path)
    if opts.cancel.is_set():
        return _cancelled(done)
    # S: the stale check for editor saves (spec AC14), against step B's fresh read, before any write
    for n, _, src in keep:
        if src.kind == "editor" and src.base is not None and before[n].body != src.base and not opts.overwrite:
            return replace(done, code=4, outcome="stale", needs="overwrite",
                           message=f"Preset {num(n)} changed on the pedal since you opened it.")
    # per record, in slot order: write, ack, read back, compare, cancel
    for i, (n, body, _) in enumerate(keep):
        slot = _slot(n)
        try:
            session.write_record(n, body, _WRITE)
            after = read(session, n)
        except Exception as e:  # whatever failed (spec AC21): once a write is sent, its state is unknown
            if not isinstance(e, HxError) and not session.write_began and not done.written:
                raise  # a bug, before anything was sent
            return _reload(session, replace(
                done, code=5, outcome="failed", slot=slot,
                message=f"{num(slot).capitalize()}: {e} Its state is unknown; its previous contents "
                        f"are in {path.name}."))
        size = (PRESET_BODY if n < GLOBALS_SLOT else GLOBALS_BODY) - 1
        if after.body[:size] != body[:size]:
            return _reload(session, replace(
                done, code=5, outcome="mismatch", slot=slot,
                message=f"{num(slot).capitalize()} doesn't match what was written. Its previous "
                        f"contents are in {path.name}."))
        done.written.append(slot)
        if opts.cancel.is_set() and i < len(keep) - 1:
            rest = [_slot(m) for m, _, _ in keep[i + 1:]]
            return _reload(session, replace(
                done, outcome="cancelled",
                message=f"Stopped after {num(slot)}. Written: {_span(done.written)}. Unchanged: {_span(rest)}."))
    done.message = f"Wrote {_span(done.written)}, checked."
    return _reload(session, done)


# ---- jobs -------------------------------------------------------------------------------------------
def restore(session: HxSession, backup_path: Path, opts: Opts, backup_root: Path, *,
            slots: Sequence[int] | None = None, globals_: bool = False, to: int | None = None) -> JobResult:
    """Restore from any C5 backup folder (spec AC10): the given preset slots (default: every one it holds), the
    globals only with ``globals_``, and one slot to another with ``to``."""
    try:
        b = safety.read(Path(backup_path))
    except safety.BackupError as e:
        raise UsageError(str(e)) from e
    src = source_of(b)
    chosen = sorted(b.slots) if slots is None else sorted(set(slots))
    missing = [s for s in chosen if s not in b.slots]
    if missing:
        raise UsageError(f"the backup has no preset {', '.join(num(s) for s in missing)}")
    if globals_ and b.globals_body is None:
        raise UsageError("the backup has no settings (globals) record")
    if to is not None:
        if len(chosen) != 1 or globals_:
            raise UsageError("--to takes exactly one preset")
        _record_no(to)
    records: list[tuple[Slot, bytes, Source]] = [(to if to is not None else s, b.slots[s], src) for s in chosen]
    if globals_ and b.globals_body is not None:
        records.append((GLOBALS, b.globals_body, src))
    if not records:
        raise UsageError("nothing to restore")
    return write_job(session, records, opts, backup_root)


def _pedal_source(session: HxSession) -> Source:
    return Source("backup", True, session.firmware)


def copy(session: HxSession, a: int, b: int, opts: Opts, backup_root: Path) -> JobResult:
    """Copy slot A's whole body, name included, onto slot B (spec AC11)."""
    _record_no(a), _record_no(b)
    if a == b:
        raise UsageError("copy needs two different slots")
    body = read(session, a).body
    return write_job(session, [(b, body, _pedal_source(session))], opts, backup_root)


def swap(session: HxSession, a: int, b: int, opts: Opts, backup_root: Path) -> JobResult:
    """Exchange slots A and B: one safety backup of both, then two safe writes (spec AC11)."""
    _record_no(a), _record_no(b)
    if a == b:
        raise UsageError("swap needs two different slots")
    body_a, body_b = read(session, a).body, read(session, b).body
    src = _pedal_source(session)
    return write_job(session, [(a, body_b, src), (b, body_a, src)], opts, backup_root)


Exp = tuple[bool, record.Value | None, record.Value | None]  # (assigned, Min, Max); None keeps the stored value


def _with_expression(n: int, body: bytes, expression: Mapping[int, Exp], models: record._Limits | None) -> bytes:
    for i, (assigned, lo, hi) in expression.items():
        try:
            body = record.set_expression(body, i, bool(assigned), lo, hi, models)
        except ValueError as e:
            raise UsageError(f"preset {num(n)}: {e}") from e
    return body


def edit(session: HxSession, n: int, changes: Mapping[int, record.Value], base: bytes, opts: Opts,
         backup_root: Path, expression: Mapping[int, Exp] | None = None,
         flux: Mapping[str, int] | None = None) -> JobResult:
    """Save parameter edits (0-based entry index -> value) on top of ``base``, the body the editor loaded
    (spec AC14): only the edited values, the name bytes and zeroed entry padding differ from it. ``expression``
    (entry index -> (assigned, Min, Max)) sets Expression/FLUX entries in the same write (spec AC17), and ``flux``
    (``record.FLUX_FIELDS`` field -> value) the FLUX ramps (docs/hxone-ui U11). Without a parameter edit only
    the bytes of those are written: the padding is left as it is."""
    parsed = record.parse(base)
    entries = list(parsed.entries)
    for i, value in changes.items():
        if not 0 <= i < len(entries):
            raise UsageError(f"preset {num(n)} has parameters 1-{len(entries)}")
        entries[i] = (entries[i][0], value)
    try:
        body = record.build(replace(parsed, entries=tuple(entries)), base) if changes else bytes(base)
        if flux:
            body = record.set_flux(body, flux)
    except ValueError as e:
        raise UsageError(str(e)) from e
    body = _with_expression(n, body, expression or {}, session.models)
    return write_job(session, [(n, body, Source("editor", False, None, base=base))], opts, backup_root)


def set_expression(session: HxSession, n: int, changes: Mapping[int, Exp], base: bytes, opts: Opts,
                   backup_root: Path) -> JobResult:
    """Assign or unassign parameters to Expression/FLUX (entry index -> (assigned, Min, Max)) on top of ``base``
    (spec AC17, spike S2): only those entries' flag, Min and Max differ from it."""
    if not changes:
        raise UsageError("no expression change given")
    body = _with_expression(n, bytes(base), changes, session.models)
    return write_job(session, [(n, body, Source("editor", False, None, base=base))], opts, backup_root)


def change_model(session: HxSession, n: int, model: str, base: bytes, opts: Opts, backup_root: Path) -> JobResult:
    """Change preset n to ``model`` on top of ``base``, as the pedal does (spec AC15, ``record.change_model``): its
    parameters go to the model's defaults; the name is kept. Only models with metadata and a known id pair."""
    models = session.models
    if models is None or not models.verified.get("model_change"):
        raise UsageError("model change is not verified on a pedal yet")
    pair = models.pair_of(model)
    variant = models.variant_for(pair) if pair is not None else None
    if pair is None or variant is None:
        raise UsageError(f"{model!r} can't be chosen: it needs metadata and a known id pair")
    try:
        body = record.change_model(base, pair, variant)
    except ValueError as e:
        raise UsageError(f"preset {num(n)}: {e}") from e
    return write_job(session, [(n, body, Source("editor", False, None, base=base))], opts, backup_root)


def rename(session: HxSession, n: int, name: str, base: bytes, opts: Opts, backup_root: Path) -> JobResult:
    """Rename preset n (1-16 characters, space to '~'), on top of ``base`` (spec AC14)."""
    try:
        record.encode_name(name)
        body = record.build(replace(record.parse(base), name=name), base)
    except ValueError as e:
        raise UsageError(str(e)) from e
    return write_job(session, [(n, body, Source("editor", False, None, base=base))], opts, backup_root)


def select(session: HxSession, n: int) -> None:
    _record_no(n)
    session.select(n)
