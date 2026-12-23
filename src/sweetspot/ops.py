"""Flash-safety operations (design ADR-4): backup, safe_write, restore.

Each works against any object with the Pedal methods it uses, so it is tested offline with a fake.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import shlex
import stat
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from . import _platform
from .device import ProtocolError
from .effects import lookup
from .patch import NAME_CHARS, Patch, PatchError, num

log = logging.getLogger(__name__)

SUPPORTED_MODEL = "MS-50G+"
# Firmware versions verified on a real pedal: 1.10 (2026-12-18); 1.40 (2026-12-19: all 100 patches
# decode, pass structural_problems and rebuild byte for byte; a backed-up write and erase verified).
TESTED_FIRMWARES = ("1.10", "1.40")
SLOTS = 100
MAX_TEXT_CHUNK = 128  # largest comment chunk in any real patch is 108 bytes
SETTLE_S = 5.5  # AUTO SAVE stores within about 5 s (ADR-8)
PARTIAL_RESTORE = 6  # restore stopped after writing some slots; the pedal is partly restored


class OpError(RuntimeError):
    """Operation failed (exit 4)."""


class UsageError(ValueError):
    """Bad input from the user (exit 2)."""


@dataclass
class WriteResult:
    code: int  # 0 ok, 4 not written, 5 unknown/mismatched state
    message: str
    backup: Path | None
    warnings: list[str] = field(default_factory=list)
    uploaded: bool = True  # False only when nothing was sent (no-op, or refused before the upload)


@dataclass
class RestoreResult:
    code: int
    message: str
    results: list[WriteResult]
    warnings: list[str] = field(default_factory=list)


def _durable_write(path: Path, data: bytes, *, exclusive: bool = False) -> None:
    """Write + fsync file and parent dir. exclusive=True refuses to overwrite (backups)."""
    missing = [p for p in [path.parent, *path.parent.parents] if not p.exists()]
    path.parent.mkdir(parents=True, exist_ok=True)
    for p in missing:  # each new directory's entry must be durable in its parent
        _platform.fsync_dir(p.parent)
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    try:
        fd = os.open(path, flags | _platform.BINARY, 0o644)  # BINARY: 0 on POSIX; Windows would translate newlines
    except FileExistsError:
        raise OpError(f"refusing to overwrite existing backup {path}") from None
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())
    _platform.fsync_dir(path.parent)


def timestamped_dir(root: Path) -> Path:
    """Unique per call: microseconds + pid, so two quick writes never share a backup dir."""
    return Path(root).resolve() / f"{datetime.now().strftime('%Y%m%d-%H%M%S-%f')}-{os.getpid()}"


def same_content(a: bytes, b: bytes) -> bool:
    """Equal as the pedal sees them: identical [0:length]; stale tail ignored (design ADR-4)."""
    try:
        return Patch(a).content == Patch(b).content
    except PatchError:
        return a == b


def check_target(pedal, allow_untested_firmware: bool = False) -> list[str]:
    ident = pedal.identity()
    if ident.model != SUPPORTED_MODEL:
        raise OpError(f"This is a {ident.model}, firmware {ident.firmware}. "
                      f"Sweetspot only writes to an {SUPPORTED_MODEL}.")
    if ident.firmware not in TESTED_FIRMWARES:
        msg = f"firmware {ident.firmware} is untested (tested: {', '.join(TESTED_FIRMWARES)})"
        if not allow_untested_firmware:
            raise OpError(f"Refusing to write: {msg}. Re-run with --allow-untested-firmware to proceed.")
        return [msg]
    return []


def structural_problems(patch: Patch) -> list[str]:
    """Invariants every patch read from the pedal satisfies (all 308 real patch files checked, design
    ADR-9). A file breaking one is malformed; nobody knows how the firmware handles it, so it is
    never written (no override)."""
    probs = []
    raw = patch.raw
    if patch.chunks.get(b"PRM2", (0, 0))[1] != 32:
        return [f"PRM2 is {patch.chunks.get(b'PRM2', (0, 0))[1]} bytes (expected 32)"]
    if patch.chunk_order != [b"TXJ1", b"TXE1", b"EDTB", b"PRM2", b"NAME"]:
        order = " ".join(c.decode("latin-1") for c in patch.chunk_order)
        return [f"chunks are [{order}], expected exactly [TXJ1 TXE1 EDTB PRM2 NAME]"]
    if raw[20:26] != b"\0" * 6:
        probs.append("header padding (bytes 20-25) is not zero")
    n = len(patch.header_effect_ids)
    edtb_len = patch.chunks[b"EDTB"][1]
    if edtb_len != 24 * n:
        probs.append(f"EDTB is {edtb_len} bytes for {n} effects (expected {24 * n})")
    elif patch.header_effect_ids != [e.id for e in patch.effects]:
        probs.append("header effect IDs differ from the EDTB effect IDs")
    if patch.chunks[b"PRM2"][1] != 32:
        probs.append(f"PRM2 is {patch.chunks[b'PRM2'][1]} bytes (expected 32)")
    off, _ = patch.chunks[b"NAME"]
    name_bytes = patch.raw[off : off + 32]
    if name_bytes[28:] != b"\0\0\0\0" or any(chr(b) not in NAME_CHARS for b in name_bytes[:28]):
        probs.append("name has characters the pedal can't display")
    if not name_bytes[:28].strip(b" "):
        probs.append("name is blank")
    for cid in (b"TXJ1", b"TXE1"):
        if patch.chunks[cid][1] % 4:
            probs.append(f"{cid.decode()} length is not a multiple of 4")
        if patch.chunks[cid][1] > MAX_TEXT_CHUNK:
            probs.append(f"{cid.decode()} is {patch.chunks[cid][1]} bytes (real patches: at most 108)")
    toff, tlen = patch.chunks[b"TXE1"]
    if any(not (b == 0 or 0x20 <= b < 0x7F) for b in raw[toff : toff + tlen]):
        probs.append("comment (TXE1) has non-printable bytes")
    if raw[26:36] != name_bytes[:10]:
        probs.append("header short name differs from the first 10 name characters")
    prm_off, _ = patch.chunks[b"PRM2"]
    if raw[prm_off + 30] & 0x0F:
        probs.append("tempo field has unused bits set")
    eoff, elen = patch.chunks[b"EDTB"]
    for i in range(elen // 24):
        if int.from_bytes(raw[eoff + 24 * i : eoff + 24 * i + 24], "little") >> 189:
            probs.append(f"effect {i + 1} has unused EDTB bits set")
    if not 40 <= patch.tempo <= 250:
        probs.append(f"tempo {patch.tempo} outside 40-250")
    for e in patch.effects:
        d = lookup(e.id)
        if not d.known:
            continue  # handled by the unknown-effects gate
        for p, v in zip(d.params, e.params):
            if v > p.max:
                probs.append(f"effect {e.index + 1} ({d.name}) {p.name}={v} above its max {p.max}")
        if any(e.params[len(d.params):]):
            probs.append(f"effect {e.index + 1} ({d.name}) has values in parameters it doesn't have")
    return probs


def validate_patch(data: bytes, allow_unknown_effects: bool = False, *,
                   from_pedal: bool = False,
                   trusted_unknown_ids: frozenset[int] = frozenset()) -> tuple[Patch, list[str]]:
    """from_pedal: the bytes are a checksum-verified backup this tool read from the pedal (ADR-10).
    The firmware itself produced them, so they are written back as-is: only the parser's bounds
    apply, not the structural rules or the unknown-effects gate (which exist for files of unknown
    origin).

    trusted_unknown_ids: unknown effect IDs whose EDTB entries were copied byte for byte from a
    patch just read from this pedal (the app's chain editor `keep` and Copy, docs/chain
    ADR-16). They pass the unknown-effects gate; every other check still applies."""
    try:
        patch = Patch(data)
    except PatchError as e:
        raise UsageError(f"not a valid MS-50G+ patch: {e}") from e
    if from_pedal:
        return patch, []
    probs = structural_problems(patch)
    if probs:
        raise UsageError("malformed patch, refusing to write it: " + "; ".join(probs))
    ids = set(patch.header_effect_ids) | {e.id for e in patch.effects}
    unknown = [f"0x{i:08X}" for i in sorted(ids) if not lookup(i).known and i not in trusted_unknown_ids]
    if not unknown:
        return patch, []
    msg = f"patch uses effect IDs unknown on the MS-50G+: {', '.join(unknown)} (from another model?)"
    if not allow_unknown_effects:
        raise UsageError(f"{msg}. Re-run with --allow-unknown-effects to write it anyway.")
    return patch, [msg]


def safe_write(pedal, slot: int, data: bytes, backup_dir: Path, *,
               sleep: Callable[[float], None] | None = None, checked: bool = False,
               allow_untested_firmware: bool = False, allow_unknown_effects: bool = False,
               overwrite_unreadable: bool = False, from_pedal: bool = False, settle: float | None = None,
               expect_old: bytes | None = None, warn_playing: bool = True,
               trusted_unknown_ids: frozenset[int] = frozenset(),
               log: Callable[[str], None] = lambda s: None) -> WriteResult:
    """read old → back it up → upload → read back → compare. Never retries a write.

    backup_dir: a fresh directory (use timestamped_dir); the backup file is never overwritten.
    Returns WriteResult.code 0 (verified), 4 (nothing changed), 5 (state unknown/mismatch).
    Raises UsageError (bad slot/patch), OpError (wrong model/firmware, pre-write read failed).

    Contract with the pedal (design ADR-4): read_slot returns bytes or raises ProtocolError;
    write_slot returns True/False and never raises on timeout. Once the upload has started, every
    failure is mapped through the ADR-4 table (exit 0/4/5); nothing escapes as a generic exit 4.

    The selected patch is never written (design ADR-9): its edit buffer would still hold the old
    patch, and AUTO SAVE could store that back over the write. The selection is checked before the
    backup, before the upload, and after the verify.
    """
    sleep = sleep or time.sleep  # looked up per call, so tests can patch time.sleep
    settle = SETTLE_S if settle is None else settle
    if not 0 <= slot < SLOTS:
        raise UsageError("slot must be 0-99")
    warnings = [] if checked else check_target(pedal, allow_untested_firmware)
    ident = pedal.identity()
    patch, w = validate_patch(data, allow_unknown_effects, from_pedal=from_pedal,
                              trusted_unknown_ids=trusted_unknown_ids)
    warnings += w
    old: bytes | None
    try:
        try:
            old = pedal.read_slot(slot)
        except ProtocolError:
            sleep(0.5)  # one retry: never skip a backup because of a single bad read
            old = pedal.read_slot(slot)
    except ProtocolError as e:
        if not overwrite_unreadable:
            raise OpError(f"Could not read slot {num(slot)} before writing ({e}); nothing was written. "
                          "Power-cycle the pedal and retry. If the slot stays unreadable, "
                          "--overwrite-unreadable writes it without a backup.") from e
        old = None
        warnings.append(f"slot {num(slot)} was unreadable ({e}); written without a backup")
    if expect_old is not None and old is not None and not same_content(old, expect_old):
        raise OpError(f"Slot {num(slot)} changed since it was read (AUTO SAVE?); nothing was written. "
                      "Wait 5 s and retry.")
    backup = Path(backup_dir) / f"slot-{slot:02d}.bin"
    if old is not None and same_content(old, data):
        return WriteResult(0, f'Slot {num(slot)} already holds "{patch.name}"; nothing written.',
                           backup, warnings, uploaded=False)
    refuse_if_selected(pedal, slot)
    key_ready()  # the signed origin record must be writable before anything is backed up or sent
    backup_ready(Path(backup_dir))
    # The backup is pedal-origin (ADR-10), so the printed command writes it back as-is, whatever it
    # holds; only the firmware flag can still be needed.
    flags = " --allow-untested-firmware" if allow_untested_firmware else ""
    if old is not None:
        save_pedal_copy(ident, slot, old, backup_dir)
        log(f"Backed up slot {num(slot)} to {backup}; writing…")
        if _parses(old):
            restore_hint = (f"Its previous contents are in {backup}. Power-cycle the pedal if it is "
                            f"unresponsive, then restore with: sweetspot write {shlex.quote(str(backup))} "
                            f"{num(slot)} --yes{flags} --backup-dir {shlex.quote(str(Path(backup_dir).resolve().parent))}")
        else:
            restore_hint = (f"It held corrupt data before (saved in {backup}), so there is no patch to "
                            f"restore: power-cycle the pedal, then write any patch to slot {num(slot)}.")
    else:
        log(f"Slot {num(slot)} is unreadable: writing without a backup…")
        restore_hint = "It had no readable contents to back up; power-cycle the pedal and write it again."

    refuse_if_selected(pedal, slot)  # the user may have switched to it since the first check
    if old is not None:  # a late AUTO SAVE since the backup read would be overwritten unbacked
        try:
            again = pedal.read_slot(slot)
        except ProtocolError as e:
            raise OpError(f"Could not re-read slot {num(slot)} before writing ({e}); nothing was written. "
                          f"Its contents are backed up in {backup}.") from e
        if not same_content(again, old):
            raise OpError(f"Slot {num(slot)} changed while it was being backed up (AUTO SAVE?); nothing was "
                          "written. Wait 5 s and retry.")
    res = _upload_and_verify(pedal, slot, data, old, patch, backup if old is not None else None,
                             warnings, restore_hint, sleep, log)
    if res.code == 4 and old is not None:
        # "not changed" gets the same settle re-read: still old → 4, now new → 0, else unknown → 5
        wait = settle or SETTLE_S  # "not changed" always waits out a lagging commit (also in restore)
        sleep(wait)
        try:
            later = pedal.read_slot(slot)
        except Exception as e:  # noqa: BLE001 — after the upload nothing may escape unmapped
            return WriteResult(5, f"Slot {num(slot)}: could not re-read after {wait:g} s ({type(e).__name__}: "
                                  f"{e}). {restore_hint}", backup, warnings)
        if same_content(later, data):
            res = WriteResult(0, f'Wrote slot {num(slot)} "{patch.name}" (verified late). Backup: {backup}',
                              backup, warnings + ["the write showed up only after the settle wait"])
            settle = 0  # already waited; go on to the selection check below
        elif not same_content(later, old):
            return WriteResult(5, f"Slot {num(slot)} now holds unexpected data. {restore_hint}", backup, warnings)
        else:
            return res
    if res.code != 0:
        return res
    # Verified in flash. If the pedal is now on this patch (switched during the write), its edit
    # buffer must hold the new patch too, or AUTO SAVE could store the old one back.
    try:
        on_it = pedal.location() == slot
        stale = on_it and not same_content(pedal.current_patch(), data)
    except Exception as e:  # noqa: BLE001 — after the upload nothing may escape unmapped
        return WriteResult(5, f"Slot {num(slot)} verified, but the pedal's selection could not be checked "
                              f"afterwards ({type(e).__name__}: {e}). Re-check with `sweetspot list`. "
                              f"{restore_hint}", res.backup, res.warnings)
    if stale:
        return WriteResult(5, f"Slot {num(slot)} verified, but the pedal was switched to it during the write and "
                              "still plays different contents; AUTO SAVE may store them over the write. Switch to "
                              f"another patch, then check slot {num(slot)}. {restore_hint}", res.backup, res.warnings)
    if old is not None and warn_playing:
        try:
            if same_content(pedal.current_patch(), old):
                res.warnings.append(
                    f"the patch playing on the pedal is identical to slot {num(slot)}'s previous contents. If it "
                    f"is slot {num(slot)} (e.g. PRESELECT on), switch patches before editing it, or AUTO SAVE "
                    "could store the old patch back")
        except Exception:  # noqa: BLE001,S110 — advisory only; the verified result stands
            pass
    if settle:
        return settle_check(pedal, [(slot, data, restore_hint)], settle, sleep, res)
    return res


def settle_check(pedal, written: list[tuple[int, bytes, str]], wait: float, sleep, res):
    """Wait out AUTO SAVE (stores within about 5 s, ADR-8), then re-read: a late store of an old
    edit buffer would show up here instead of after we reported success (ADR-9)."""
    try:
        sleep(wait)
    except KeyboardInterrupt:
        slots = ", ".join(f"{num(s)}" for s, _, _ in written)
        print(f"Interrupted during the {wait:g} s AUTO SAVE re-check; slot(s) {slots} were written and "
              "verified once. Check them with `sweetspot list`.", file=sys.stderr)
        raise
    for slot, data, hint in written:
        try:
            ok = same_content(pedal.read_slot(slot), data)
        except Exception as e:  # noqa: BLE001 — after the upload nothing may escape unmapped
            return WriteResult(5, f"Slot {num(slot)} verified, but the re-check after {wait:g} s failed "
                                  f"({type(e).__name__}: {e}). {hint}", res.backup, res.warnings)
        if not ok:
            return WriteResult(5, f"Slot {num(slot)} verified, but {wait:g} s later it holds different data "
                                  f"(a late AUTO SAVE?). {hint}", res.backup, res.warnings)
    return res


def _parses(b: bytes) -> bool:
    try:
        Patch(b)
        return True
    except PatchError:
        return False


def _key_path() -> Path:
    """The key to read: ours, or the one from when the program was called ms50gp, until _key() has copied it. Without
    it, this install would no longer know its own older backups."""
    env = os.environ.get("SWEETSPOT_ORIGIN_KEY") or os.environ.get("MS50GP_ORIGIN_KEY")  # the second: its old name
    if env:
        return Path(env).expanduser().resolve()  # same key whatever the working directory
    p, old = (_platform.config_dir(name) / "origin.key" for name in (_platform.APP, _platform.OLD_APP))
    there = p.exists() or p.is_symlink()
    return old if not there and (old.exists() or old.is_symlink()) else p


def _key() -> bytes:
    """32 random bytes, created on first use (0600). Only this install can vouch for its backups."""
    p = _key_path()
    try:
        key = _checked_key(p)
    except FileNotFoundError:
        return _new_key(p, os.urandom(32))
    if p == _platform.config_dir(_platform.OLD_APP) / "origin.key":
        try:
            return _new_key(_platform.config_dir(_platform.APP) / "origin.key", key)
        except OSError as e:  # the old one goes on being used
            log.warning("The backup signing key %s couldn't be copied to its new folder: %s", p, e)
    return key


def _new_key(p: Path, key: bytes) -> bytes:
    missing = [d for d in [p.parent, *p.parent.parents] if not d.exists()]
    p.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        fd = _platform.open_nofollow(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:  # another process created it first
        return _checked_key(p)
    with os.fdopen(fd, "wb") as fh:
        fh.write(key)
        fh.flush()
        os.fsync(fh.fileno())
    for d in [p.parent, *(m.parent for m in missing)]:  # make the new entries durable too
        _platform.fsync_dir(d, directory_flag=True)
    return _checked_key(p)


def backup_ready(root: Path) -> None:
    """Fail before any upload (and in dry runs) if backups can't be written under `root`."""
    p = Path(root).resolve()
    if p.exists() and not p.is_dir():
        raise OpError(f"Backup directory {p} is not a directory; nothing was written. Use --backup-dir.")
    d = p
    while not d.exists():
        d = d.parent
    if not d.is_dir() or not os.access(d, os.W_OK | os.X_OK):
        raise OpError(f"Cannot write backups under {p} ({d} is not a writable directory); nothing was "
                      "written. Use --backup-dir to choose another place.")


def key_ready() -> None:
    """Fail before any backup or upload (and in dry runs) if the install key can't be used: an
    existing key must be valid; a missing one must be creatable."""
    p = _key_path()
    if p.exists() or p.is_symlink():
        _checked_key(p)
        return
    d = p.parent
    while not d.exists():
        d = d.parent
    if not d.is_dir() or not os.access(d, os.W_OK | os.X_OK):
        raise OpError(f"Cannot create the backup signing key {p} ({d} is not writable). "
                      "Set SWEETSPOT_ORIGIN_KEY to a writable path.")


def _checked_key(p: Path) -> bytes:
    try:
        fd = _platform.open_nofollow(p, os.O_RDONLY | _platform.NONBLOCK)  # a FIFO must not hang us
    except FileNotFoundError:
        raise  # _key() creates it
    except OSError as e:
        raise OpError(f"Cannot read the backup signing key {p}: {e.strerror} (symlinks are refused).") from e
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise OpError(f"The backup signing key {p} is not a regular file. Point SWEETSPOT_ORIGIN_KEY at a file.")
    with os.fdopen(fd, "rb") as fh:
        key = fh.read()
    if len(key) != 32:  # empty/short (e.g. a crash during creation) would make records forgeable
        raise OpError(f"{p} is damaged ({len(key)} bytes, expected 32). Delete it; a new key is created on "
                      "next use, and backups signed with the old key will then be checked like any file.")
    if _platform.key_permissions_problem(p):
        raise OpError(f"{p} is readable by other users; run `chmod 600 {p}`.")
    return key


def _mac(*parts: str) -> str:
    return hmac.new(_key(), "\n".join(parts).encode(), hashlib.sha256).hexdigest()


def _manifest_mac(model: str, firmware: str, slots: list) -> str:
    return _mac("manifest", model, firmware, *(f"{e['slot']}:{e['sha256']}" for e in slots))


def manifest_trusted(m, ident) -> bool:
    """A full-backup manifest vouches for pedal-origin bytes only if this install wrote it (MAC),
    for an MS-50G+ on the connected pedal's firmware (ADR-10)."""
    try:
        return (ident.model == SUPPORTED_MODEL and m.get("model") == SUPPORTED_MODEL
                and m.get("firmware") == ident.firmware and isinstance(m.get("mac"), str)
                and hmac.compare_digest(m["mac"], _manifest_mac(m["model"], m["firmware"], m["slots"])))
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def _origin_path(backup: Path) -> Path:
    return backup.with_suffix(".origin.json")


def pedal_origin(path: Path, data: bytes, ident) -> bool:
    """True if `data` is a backup this tool read from an MS-50G+ on the connected pedal's firmware:
    listed with this sha256 in the full-backup manifest beside it, or in its per-write origin record
    (ADR-10). Anything else, including backups from other models or firmware, is a file of unknown
    origin and gets full validation."""
    if not _key_path().exists():  # no key yet: nothing was signed by this install (and don't create one)
        return False
    if ident.model != SUPPORTED_MODEL:
        return False
    digest = hashlib.sha256(data).hexdigest()
    path = Path(path)

    try:
        rec = json.loads(_origin_path(path).read_text())
        if (isinstance(rec, dict) and rec.get("source") == "pedal" and rec.get("sha256") == digest
                and rec.get("model") == SUPPORTED_MODEL and rec.get("firmware") == ident.firmware
                and isinstance(rec.get("mac"), str)
                and hmac.compare_digest(rec["mac"], _mac("origin", SUPPORTED_MODEL, ident.firmware, digest))):
            return True
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    try:
        m = json.loads((path.parent / "manifest.json").read_text())
        return manifest_trusted(m, ident) and any(
            isinstance(e, dict) and isinstance(e.get("slot"), int) and e.get("sha256") == digest
            and path.name == f"slot-{e['slot']:02d}.bin" for e in m["slots"])
    except (OSError, ValueError, TypeError, AttributeError, KeyError):
        return False


def save_pedal_copy(ident, slot: int, raw: bytes, backup_dir: Path) -> Path:
    """Write `raw`, just read from slot `slot` of this pedal, as `backup_dir/slot-NN.bin` with its signed
    origin record (ADR-10). Never overwrites. Used by safe_write's pre-write backup and by the app's
    switch-away safety copy (docs/chain ADR-17)."""
    backup = Path(backup_dir) / f"slot-{slot:02d}.bin"
    _durable_write(backup, raw, exclusive=True)
    digest = hashlib.sha256(raw).hexdigest()
    _durable_write(_origin_path(backup), json.dumps(
        {"format": 1, "source": "pedal", "slot": slot, "model": ident.model, "firmware": ident.firmware,
         "sha256": digest, "mac": _mac("origin", ident.model, ident.firmware, digest)}).encode(),
        exclusive=True)
    return backup


def refuse_if_selected(pedal, slot: int) -> None:
    try:
        active = pedal.location()
    except ProtocolError as e:
        raise OpError(f"Could not read which patch is selected ({e}); nothing was written. "
                      "Power-cycle the pedal and retry.") from e
    if active == slot:
        raise UsageError(f"Slot {num(slot)} is the patch selected on the pedal; nothing was written. Its live "
                         "copy would still hold the old patch, and AUTO SAVE could store that over the write. "
                         f"Switch to another patch (e.g. `sweetspot select {num((slot + 1) % SLOTS)}`), wait 5 s for AUTO "
                         "SAVE, then retry.")


def _upload_and_verify(pedal, slot, data, old, patch, backup, warnings, restore_hint, sleep, log) -> WriteResult:
    # From here on the slot's state is unknown until proven: any failure (including ones the
    # contract says can't happen, e.g. OSError from a vanished port) is exit 5 with the hint.
    try:
        acked = pedal.write_slot(slot, data)
        try:
            now = pedal.read_slot(slot)
        except ProtocolError:
            now = None
        first = now
        if now is None or not same_content(now, data):
            sleep(1.0)  # assumption A-W: flash commit may lag the ack
            now = pedal.read_slot(slot)
    except KeyboardInterrupt:
        log(f"Interrupted during the write. {restore_hint}")
        raise
    except Exception as e:  # noqa: BLE001 — deliberate: nothing after the upload may escape unmapped
        return WriteResult(5, f"Could not confirm slot {num(slot)} ({type(e).__name__}: {e}). {restore_hint}",
                           backup, warnings)

    if same_content(now, data):
        if not acked:
            warnings.append("pedal did not acknowledge the write but the slot verified")
        return WriteResult(0, f'Wrote slot {num(slot)} "{patch.name}" (verified). Backup: {backup or "none"}',
                           backup, warnings)
    if old is not None and same_content(now, old) and acked:
        return WriteResult(5, f"Pedal acknowledged the write, but slot {num(slot)} still shows its previous "
                              f"contents; its state is uncertain. {restore_hint}", backup, warnings)
    if old is None:  # unreadable before the write: nothing proves "unchanged", so never 4
        return WriteResult(5, f"Slot {num(slot)} does not hold the new patch after the write. {restore_hint}",
                           backup, warnings)
    if first is not None and not same_content(first, old) and not same_content(first, data):
        return WriteResult(5, f"Slot {num(slot)} showed unexpected data on the first read-back. {restore_hint}",
                           backup, warnings)
    if old is not None and same_content(now, old):
        why = "did not confirm the write and"
        reads = "two reads 1 s apart" if first is not None and same_content(first, old) else "the second read"
        return WriteResult(4, f"Pedal {why} slot {num(slot)} still holds its previous contents "
                              f"({reads}). This slot was not changed.", backup, warnings)
    return WriteResult(5, f"Slot {num(slot)} now holds unexpected data. {restore_hint}", backup, warnings)


def backup(pedal, directory: Path) -> dict:
    d = Path(directory)
    if d.exists() and not d.is_dir():
        raise UsageError(f"{d} is a file; choose a new directory")
    if d.exists() and any(d.iterdir()):
        raise UsageError(f"{d} is not empty; choose a new directory")
    key_ready()  # the manifest is signed at the end: fail before reading 100 slots
    ident = pedal.identity()
    if ident.model != SUPPORTED_MODEL:  # manifests vouch for pedal-origin bytes (ADR-10)
        raise OpError(f"This is a {ident.model}; Sweetspot only backs up an {SUPPORTED_MODEL}.")
    d.mkdir(parents=True, exist_ok=True)
    entries = []
    for slot in range(SLOTS):
        try:
            data = pedal.read_slot(slot)
            name = Patch(data).name
        except (ProtocolError, PatchError) as e:
            raise OpError(f"Backup incomplete: no manifest written (slot {num(slot)}: {e})") from e
        _durable_write(d / f"slot-{slot:02d}.bin", data)
        entries.append({"slot": slot, "name": name, "sha256": hashlib.sha256(data).hexdigest()})
    manifest = {"format": 1, "model": ident.model, "firmware": ident.firmware,
                "created": datetime.now(UTC).isoformat(), "slots": entries,
                "mac": _manifest_mac(ident.model, ident.firmware, entries)}
    _durable_write(d / "manifest.json", json.dumps(manifest, indent=1).encode())  # last: marks complete
    return manifest


def load_backup(directory: Path) -> list[bytes]:
    return _load_backup(directory)[1]


def _load_backup(directory: Path) -> tuple[dict, list[bytes]]:
    d = Path(directory)
    try:
        m = json.loads((d / "manifest.json").read_text())
    except FileNotFoundError:
        raise UsageError(f"{d} has no manifest.json (incomplete or not a backup)") from None
    except json.JSONDecodeError as e:
        raise UsageError(f"{d}/manifest.json is not valid JSON: {e}") from None
    except UnicodeDecodeError:
        raise UsageError(f"{d}/manifest.json is not UTF-8 text") from None
    if not isinstance(m, dict) or m.get("format") != 1 or m.get("model") != SUPPORTED_MODEL \
            or not isinstance(m.get("slots"), list) or len(m["slots"]) != SLOTS:
        raise UsageError(f"{d} is not a complete {SUPPORTED_MODEL} backup")
    if not all(isinstance(e, dict) and type(e.get("slot")) is int and isinstance(e.get("sha256"), str)
               for e in m["slots"]):
        raise UsageError(f"{d}/manifest.json has malformed slot entries")
    if [e["slot"] for e in m["slots"]] != list(range(SLOTS)):
        raise UsageError(f"{d}/manifest.json slot list must be 0-{SLOTS - 1}, once each, in order")
    out = []
    for entry in m["slots"]:
        path = d / f"slot-{entry['slot']:02d}.bin"
        try:
            data = path.read_bytes()
        except OSError as e:
            raise UsageError(f"cannot read {path}: {e.strerror}") from None
        if hashlib.sha256(data).hexdigest() != entry["sha256"]:
            raise UsageError(f"{path.name} does not match the manifest checksum")
        try:
            Patch(data)
        except PatchError as e:
            raise UsageError(f"{path.name} is not a valid patch: {e}") from None
        out.append(data)
    return m, out


def plan_restore(pedal, directory: Path) -> list[tuple[int, str, str]]:
    """[(slot, current name, backup name)] for slots that differ."""
    wanted = load_backup(directory)
    plan = []
    for slot, data in enumerate(wanted):
        now = pedal.read_slot(slot)
        if not same_content(now, data):
            plan.append((slot, Patch(now).name if _is_patch(now) else "?", Patch(data).name))
    return plan


def _is_patch(b: bytes) -> bool:
    try:
        Patch(b)
        return True
    except PatchError:
        return False


@dataclass
class RestorePlan:
    plan: list[tuple[int, str, str]]  # slots that will be written
    skipped: list[tuple[int, str, str]]  # the selected slot, if it differs (never written)
    trusted: bool
    wanted: list[bytes]
    why_untrusted: str = ""


RestorePlanView = tuple[tuple[tuple[int, str, str], ...], tuple[tuple[int, str, str], ...], tuple[str, ...]]


def plan_view(rp: RestorePlan) -> RestorePlanView:
    """What a restore preview showed: (slot, current name, backup name) to write and to skip,
    plus the sha256 of each backup patch to be written (so an edited backup file is caught too).
    Compared at confirm time."""
    return (tuple(rp.plan), tuple(rp.skipped),
            tuple(hashlib.sha256(rp.wanted[slot]).hexdigest() for slot, _, _ in rp.plan))


def prepare_restore(pedal, directory: Path, allow_untested_firmware: bool = False) -> RestorePlan:
    """Everything restore decides before writing, so the dry run says exactly what --yes will do."""
    manifest, wanted = _load_backup(directory)
    plan = plan_restore(pedal, directory)
    ident = pedal.identity()
    try:
        active = pedal.location()
    except ProtocolError as e:
        raise OpError(f"Could not read which patch is selected ({e}); nothing was written.") from e
    skipped = [p for p in plan if p[0] == active]  # the selected patch is never written
    plan = [p for p in plan if p[0] != active]
    if not plan:  # nothing will be written: no-op and "switch patch" answers need no firmware or key
        return RestorePlan(plan, skipped, False, wanted, "")
    check_target(pedal, allow_untested_firmware)
    key_ready()  # a usable key is needed to check the signature and to sign per-slot backups
    trusted = _key_path().exists() and manifest_trusted(manifest, ident)  # never creates it
    why = "" if trusted else (
        f"taken on firmware {manifest.get('firmware')}, the pedal runs {ident.firmware}"
        if manifest.get("firmware") != ident.firmware else "not signed by this install")
    if not trusted:
        # Not a backup this install took from this pedal's model and firmware (ADR-10): every slot
        # it would write is a file of unknown origin. Check them all before writing any.
        bad = []
        for slot, _, _ in plan:
            try:
                validate_patch(wanted[slot])
            except UsageError as e:  # restore has no override flags: drop the "Re-run with" advice
                bad.append(f"slot {num(slot)}: {str(e).split('. Re-run with')[0]}")
        if bad:
            raise UsageError(f"Nothing was restored. This backup is {why}, so its patches are checked like "
                             "any file, and these fail: " + "; ".join(bad))
    return RestorePlan(plan, skipped, trusted, wanted, why)


def restore(pedal, directory: Path, backup_root: Path, *,
            sleep: Callable[[float], None] | None = None,
            allow_untested_firmware: bool = False, backup_dir_arg: str | None = None,
            expect_plan: RestorePlanView | None = None,
            log: Callable[[str], None] = lambda s: None) -> RestoreResult:
    """expect_plan: what a preview showed (plan_view of prepare_restore). If the plan made now
    differs, nothing is written (the app's confirm step; the CLI passes None)."""
    advice: dict = {}
    res = _restore(pedal, directory, backup_root, sleep=sleep, allow_untested_firmware=allow_untested_firmware,
                   backup_dir_arg=backup_dir_arg, log=log, _advice=advice, _expect=expect_plan)
    written = {x for x, r in zip(advice.get("plan", []), res.results, strict=False) if r.uploaded and r.code != 4}
    hit = [x for x in advice.get("playing_like", []) if x in written]
    if hit:
        lst = ", ".join(f"{num(x)}" for x in hit)
        res.warnings = res.warnings + [(
            f"the patch playing on the pedal is identical to the previous contents of slot(s) {lst}. If it is one "
            "of them (e.g. PRESELECT on), switch patches before editing it, or AUTO SAVE could store the old "
            "patch back")]
    return res


def _restore(pedal, directory: Path, backup_root: Path, *,
            sleep: Callable[[float], None] | None = None,
            allow_untested_firmware: bool = False, backup_dir_arg: str | None = None,
            log: Callable[[str], None] = lambda s: None, _advice: dict, _expect: RestorePlanView | None = None) -> RestoreResult:
    rp = prepare_restore(pedal, directory, allow_untested_firmware)
    if _expect is not None and plan_view(rp) != _expect:
        raise UsageError("The backup or the pedal changed since the preview; nothing was restored. "
                         "Review the restore again.")
    warnings = check_target(pedal, allow_untested_firmware) if rp.plan else []
    if rp.plan:
        backup_ready(backup_root)
    playing_like: list[int] = []  # planned slots whose contents equal the playing patch (PRESELECT advice)
    try:
        live = pedal.current_patch() if rp.plan else None
        playing_like = [s for s, _, _ in rp.plan if live is not None and same_content(pedal.read_slot(s), live)]
    except ProtocolError:
        pass  # advisory only
    _advice["playing_like"] = playing_like
    _advice["plan"] = [x for x, _, _ in rp.plan]
    plan, skipped, trusted, wanted = rp.plan, rp.skipped, rp.trusted, rp.wanted
    if not trusted and plan:
        warnings = warnings + [f"backup {rp.why_untrusted}: patches were fully checked"]
    again = f"sweetspot restore {shlex.quote(str(Path(directory).resolve()))} --yes" + (
        " --allow-untested-firmware" if allow_untested_firmware else "") + (
        f" --backup-dir {shlex.quote(str(Path(backup_dir_arg).resolve()))}" if backup_dir_arg else "")
    bdir = timestamped_dir(backup_root)
    results: list[WriteResult] = []
    for slot, _, _ in plan:
        try:
            r = safe_write(pedal, slot, wanted[slot], bdir, sleep=sleep, checked=True, settle=0, warn_playing=False,
                           allow_untested_firmware=allow_untested_firmware, from_pedal=trusted, log=log)
        except KeyboardInterrupt:
            done = ", ".join(f"{num(x)}" for x, _, _ in plan[: len(results)]) or "none"
            log(f"Restore interrupted at slot {num(slot)} (completed: {done}). Run restore again; "
                "it skips slots that already match.")
            raise
        except Exception as e:  # noqa: BLE001 — before this slot's upload (pre-write read, backup file):
            # this slot is untouched; earlier ones were written, so it must not read as "nothing changed"
            msg = str(e) if isinstance(e, (OpError, UsageError)) else f"{type(e).__name__}: {e}"
            r = WriteResult(4, msg, None, [], uploaded=False)
        results.append(r)  # restore-wide warnings go on the RestoreResult, once
        if r.code:
            completed = [x for (x, _, _), rr in zip(plan, results[:-1], strict=False) if rr.uploaded]
            done = ", ".join(f"{num(x)}" for x in completed) or "none"
            # 4 means "nothing changed": only true if no earlier slot was written (else 6: partial).
            # 5 (a slot in an unknown state) takes precedence over 6; the message lists completed slots.
            code = PARTIAL_RESTORE if (r.code == 4 and completed) else r.code
            msg = f"Stopped at slot {num(slot)} (completed: {done}): {r.message}" + "".join(
                f" Slot {num(x)} was skipped (selected patch)." for x, _, _ in skipped)
            if completed:  # the slots already restored still get the AUTO SAVE re-check
                hint = f"Run `{again}` again."
                chk = settle_check(pedal, [(x, wanted[x], hint) for x in completed], SETTLE_S,
                                   sleep or time.sleep, r)
                if chk is not r:
                    return RestoreResult(5, f"{msg} Also: {chk.message}", results, warnings)
            return RestoreResult(code, msg, results, warnings)
    if plan:  # one AUTO SAVE settle window for the whole restore, then re-read every written slot
        hint = f"Run `{again}` again to finish."
        last = settle_check(pedal, [(s, wanted[s], hint) for s, _, _ in plan], SETTLE_S,
                            sleep or time.sleep, results[-1])
        if last.code:
            return RestoreResult(5, last.message, results, warnings)
    if skipped:
        s0 = skipped[0][0]
        other = plan[0][0] if plan else (s0 + 1) % SLOTS
        return RestoreResult(PARTIAL_RESTORE,
                             f"restored {sum(r.uploaded for r in results)}; slot {num(s0)} was skipped because it "
                             f"is the patch selected on the pedal. Switch to another patch (e.g. `sweetspot select {num(other)}`), wait 5 s "
                             f"for AUTO SAVE, then run `{again}` to restore it.", results, warnings)
    written = sum(r.uploaded for r in results)
    return RestoreResult(0, f"restored {written}, unchanged {SLOTS - written}", results, warnings)


def slot_label(raw: bytes | None) -> str:
    """A slot's name for messages: its patch name, or why there isn't one."""
    if raw is None:
        return "(unreadable)"
    try:
        return Patch(raw).name
    except PatchError:
        return "(corrupt data)"


@dataclass(frozen=True)
class WritePlan:
    """Everything decided before a write (CLI dry run, app preview). Run it with run_plan."""

    slot: int
    data: bytes
    current: bytes | None  # the slot's contents when planned (None = unreadable)
    old_name: str
    new_name: str
    from_pedal: bool  # ADR-10 trust, decided here
    overwrite_unreadable: bool
    allow_unknown_effects: bool
    noop: bool  # the slot already holds this patch: nothing to do
    message: str  # the preview sentence, or the "nothing to do" sentence when noop
    trusted_unknown_ids: frozenset[int] = frozenset()  # see validate_patch


def prepare_write(pedal, slot: int, *, data: bytes | None = None, source_path: Path | None = None,
                  rename_to: str | None = None, backup_root: Path,
                  allow_untested_firmware: bool = False, allow_unknown_effects: bool = False,
                  overwrite_unreadable: bool = False,
                  trusted_unknown_ids: frozenset[int] = frozenset()) -> WritePlan:
    """The checks `write`/`rename` make before writing, in the CLI's order (design rev 4).

    Exactly one of `data` (optionally with `source_path`, used only for the ADR-10 origin check)
    or `rename_to`. Raises UsageError (exit 2), OpError (exit 4), PedalBusy/DeviceNotFound (3).
    """
    if (data is None) == (rename_to is None):
        raise UsageError("give either a patch or a new name")
    if not 0 <= slot < SLOTS:
        raise UsageError("slot must be 0-99")
    current: bytes | None
    try:
        current = pedal.read_slot(slot)
    except ProtocolError as e:
        if not overwrite_unreadable or rename_to is not None:
            raise OpError(f"Could not read slot {num(slot)} ({e}); nothing was written. "
                          "Power-cycle the pedal and retry. If it stays unreadable, `write` with "
                          "--overwrite-unreadable replaces it without a backup.") from e
        current = None
    old = slot_label(current)
    if data is not None:
        try:
            new = Patch(data)
        except PatchError as e:
            raise UsageError(str(e)) from None
        if current is not None and same_content(current, new.raw):
            return WritePlan(slot, new.raw, current, old, new.name, False, False, allow_unknown_effects,
                             True, f'Slot {num(slot)} already holds "{new.name}"; nothing to do.',
                             frozenset(trusted_unknown_ids))
        from_pedal = source_path is not None and pedal_origin(Path(source_path), new.raw, pedal.identity())
        if not from_pedal:
            validate_patch(new.raw, allow_unknown_effects, trusted_unknown_ids=frozenset(trusted_unknown_ids))
        nob = " (it is unreadable: no backup is possible)" if current is None else ""
        message = f'Would overwrite slot {num(slot)} "{old}" with "{new.name}"{nob}'
    else:
        assert rename_to is not None
        if current is None or not _parses(current):
            raise UsageError(f"Slot {num(slot)} holds no valid patch to rename; write a patch to it instead.")
        try:
            new = Patch(current).renamed(rename_to)
        except PatchError as e:
            raise UsageError(str(e)) from None
        if same_content(current, new.raw):
            return WritePlan(slot, new.raw, current, old, new.name, True, False, allow_unknown_effects,
                             True, f'Slot {num(slot)} is already named "{new.name}"; nothing to do.')
        from_pedal = True  # renamed() changes only the name fields of the pedal's own bytes
        message = f'Would rename slot {num(slot)} "{old}" → "{new.name}"'
    refuse_if_selected(pedal, slot)
    check_target(pedal, allow_untested_firmware)
    key_ready()
    backup_ready(Path(backup_root))
    return WritePlan(slot, new.raw, current, old, new.name, from_pedal,
                     overwrite_unreadable and current is None, allow_unknown_effects, False, message,
                     frozenset(trusted_unknown_ids))


def run_plan(pedal, plan: WritePlan, backup_root: Path, *, allow_untested_firmware: bool = False,
             sleep: Callable[[float], None] | None = None,
             log: Callable[[str], None] = lambda s: None) -> WriteResult:
    """Run a write plan through safe_write. expect_old = the contents seen when planning, so a
    slot that changed since the preview is refused (writes and renames alike)."""
    if plan.noop:
        return WriteResult(0, plan.message, None, [], uploaded=False)
    return safe_write(pedal, plan.slot, plan.data, timestamped_dir(Path(backup_root)), sleep=sleep,
                      allow_untested_firmware=allow_untested_firmware,
                      allow_unknown_effects=plan.allow_unknown_effects,
                      overwrite_unreadable=plan.overwrite_unreadable, from_pedal=plan.from_pedal,
                      settle=SETTLE_S, expect_old=plan.current,
                      trusted_unknown_ids=plan.trusted_unknown_ids, log=log)
