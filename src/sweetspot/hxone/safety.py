"""HX One backup folders, their ``meta.json`` and its MAC (docs/hxone design ADR-H6, contract C5).

One-way door: these names and ``meta.json`` v1 persist in the owner's backups; later builds keep reading them.

| Folder              | Holds                                                                      |
|---------------------|----------------------------------------------------------------------------|
| ``hxone-<ts>``        | a full backup: ``HX One.hx1b`` and ``meta.json``                               |
| ``hxone-file-<ts>``   | an import: the same two files                                              |
| ``hxone-safety-<ts>`` | a job backup: ``slot-NNN.body`` (1,440 bytes) and/or ``globals.body`` (284), and ``meta.json`` |

``meta.json`` v1::

    {"v":1,"device":"hxone","kind":"full|file|safety","firmware":"3.8.3.0.0"|null,"source":"pedal|file",
     "slots":[…],"globals":true|false,"taken":"<ISO 8601 local>","invalid":{"<slot>|globals":"<reason>"},
     "mac":"<hex>"|null}

The MAC is HMAC-SHA256 with this install's key (``sweetspot.ops._key()``) over ``hxone-backup-v1``, NUL, the
canonical JSON of the meta without ``mac`` (sorted keys, no spaces, UTF-8), NUL, and the SHA-256 digests of the
folder's other files in name order. A backup is "from this pedal" only if its MAC verifies; otherwise it is
treated as ``source: "file"``, whatever its meta says.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import shutil
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from sweetspot import _platform, ops
from sweetspot.hxone import hx1b
from sweetspot.hxone.codec import GLOBALS_BODY, PRESET_BODY

DOMAIN = b"hxone-backup-v1"
META = "meta.json"
HX1B_NAME = "HX One.hx1b"
GLOBALS_NAME = "globals.body"
KINDS = {"full": "hxone-", "file": "hxone-file-", "safety": "hxone-safety-"}
_SLOT = re.compile(r"slot-(\d{3})\.body")
_META_KEYS = {"v", "device", "kind", "firmware", "source", "slots", "globals", "taken", "invalid", "mac"}


class BackupError(ValueError):
    """A backup folder that isn't one: missing or unexpected files, wrong sizes, or a bad meta.json."""


@dataclass(frozen=True)
class Backup:
    path: Path
    meta: dict[str, Any]
    slots: dict[int, bytes]  # preset bodies by slot
    globals_body: bytes | None
    trusted: bool  # the MAC verified with this install's key: "from this pedal"

    @property
    def source(self) -> str:
        """"pedal" only for a trusted backup that says so; anything else is a file of unknown origin."""
        return "pedal" if self.trusted and self.meta["source"] == "pedal" else "file"

    @property
    def firmware(self) -> str | None:
        return self.meta["firmware"] if self.trusted else None


def folder_name(kind: str, when: datetime) -> str:
    return f"{KINDS[kind]}{when.strftime('%Y%m%d-%H%M%S')}"


def slot_name(slot: int) -> str:
    return f"slot-{slot:03d}.body"


def canonical(meta: Mapping[str, Any]) -> bytes:
    body = {k: v for k, v in meta.items() if k != "mac"}
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def mac(meta: Mapping[str, Any], files: Mapping[str, bytes], key: bytes) -> str:
    digests = b"".join(hashlib.sha256(files[name]).digest() for name in sorted(files))
    return hmac.new(key, DOMAIN + b"\x00" + canonical(meta) + b"\x00" + digests, hashlib.sha256).hexdigest()


def verify(meta: Mapping[str, Any], files: Mapping[str, bytes]) -> bool:
    """True if the meta's MAC verifies with this install's key. Never creates the key."""
    tag = meta.get("mac")
    if not isinstance(tag, str) or not ops._key_path().exists():
        return False
    return hmac.compare_digest(tag, mac(meta, files, ops._key()))


def make_meta(kind: str, *, firmware: str | None, slots: list[int], globals_body: bool,
              invalid: Mapping[str, str] | None = None, taken: datetime | None = None) -> dict[str, Any]:
    if kind not in KINDS:
        raise ValueError(f"unknown backup kind {kind!r}")
    when = taken or datetime.now().astimezone()
    return {"v": 1, "device": "hxone", "kind": kind, "firmware": firmware,
            "source": "file" if kind == "file" else "pedal", "slots": sorted(slots), "globals": globals_body,
            "taken": when.isoformat(timespec="seconds"), "invalid": dict(invalid or {}), "mac": None}


def write_folder(path: Path, files: Mapping[str, bytes], meta: dict[str, Any]) -> dict[str, Any]:
    """Create ``path`` holding ``files`` and ``meta.json``, signed unless it is an import. The folder appears
    whole or not at all (written beside it, then renamed). Returns the meta as written."""
    meta = dict(meta)
    meta["mac"] = None if meta["kind"] == "file" else mac(meta, files, ops._key())
    path = Path(path)
    if path.exists():
        raise FileExistsError(f"{path} already exists")
    tmp = path.with_name(f".{path.name}.tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    try:
        for name, data in {**files, META: json.dumps(meta, indent=1).encode()}.items():
            with open(tmp / name, "wb") as fh:
                fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
        _platform.fsync_dir(tmp, directory_flag=True)
        os.rename(tmp, path)
        _platform.fsync_dir(path.parent, directory_flag=True)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return meta


def write(path: Path, slots: Mapping[int, bytes], globals_body: bytes | None, *, firmware: str | None,
          invalid: Mapping[str, str] | None = None, taken: datetime | None = None) -> dict[str, Any]:
    """A safety backup (``hxone-safety-<ts>``) of the records a job is about to write, read from the pedal."""
    if not slots and globals_body is None:
        raise ValueError("a safety backup holds at least one record")
    files: dict[str, bytes] = {}
    for slot, body in slots.items():
        if not 0 <= slot <= 127 or len(body) != PRESET_BODY:
            raise ValueError(f"slot {slot}: a preset body is 1,440 bytes, for slots 0-127")
        files[slot_name(slot)] = bytes(body)
    if globals_body is not None:
        if len(globals_body) != GLOBALS_BODY:
            raise ValueError("the globals body is 284 bytes")
        files[GLOBALS_NAME] = bytes(globals_body)
    meta = make_meta("safety", firmware=firmware, slots=list(slots), globals_body=globals_body is not None,
                     invalid=invalid, taken=taken)
    return write_folder(path, files, meta)


def write_hx1b(path: Path, kind: str, data: bytes, *, firmware: str | None,
               invalid: Mapping[str, str] | None = None, taken: datetime | None = None) -> dict[str, Any]:
    """A full backup (``kind="full"``, read from the pedal) or an import (``kind="file"``): the .hx1b and meta."""
    if kind not in ("full", "file"):
        raise ValueError("an .hx1b folder is a full backup or an import")
    hx1b.read(data)  # refuses anything that isn't the layout (spec AC8)
    meta = make_meta(kind, firmware=firmware if kind == "full" else None, slots=list(range(hx1b.PRESETS)),
                     globals_body=True, invalid=invalid, taken=taken)
    return write_folder(path, {HX1B_NAME: data}, meta)


def _check_meta(meta: Any) -> dict[str, Any]:
    ok = (isinstance(meta, dict) and set(meta) == _META_KEYS and meta["v"] == 1 and meta["device"] == "hxone"
          and meta["kind"] in KINDS and meta["source"] in ("pedal", "file")
          and (meta["firmware"] is None or isinstance(meta["firmware"], str))
          and isinstance(meta["slots"], list) and all(type(s) is int and 0 <= s <= 127 for s in meta["slots"])
          and meta["slots"] == sorted(set(meta["slots"])) and isinstance(meta["globals"], bool)
          and isinstance(meta["taken"], str) and isinstance(meta["invalid"], dict)
          and all(isinstance(k, str) and isinstance(v, str) for k, v in meta["invalid"].items())
          and (meta["mac"] is None or isinstance(meta["mac"], str)))
    if not ok:
        raise BackupError("meta.json isn't an HX One backup description (v1)")
    return meta


def read(path: Path) -> Backup:
    """Any C5 backup folder: its records, checked against its meta.json, and whether this install signed it."""
    path = Path(path)
    try:
        meta = _check_meta(json.loads((path / META).read_text(encoding="utf-8")))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
        raise BackupError(f"{path}: no readable meta.json ({e})") from e
    names = sorted(p.name for p in path.iterdir() if p.name != META)
    files = {name: (path / name).read_bytes() for name in names}
    slots: dict[int, bytes] = {}
    globals_body: bytes | None = None
    if meta["kind"] == "safety":
        for name, data in files.items():
            m = _SLOT.fullmatch(name)
            if m and int(m.group(1)) <= 127 and len(data) == PRESET_BODY:
                slots[int(m.group(1))] = data
            elif name == GLOBALS_NAME and len(data) == GLOBALS_BODY:
                globals_body = data
            else:
                raise BackupError(f"{path}: unexpected file {name!r} in a safety backup")
    else:
        if names != [HX1B_NAME]:
            raise BackupError(f"{path}: a full backup or import holds only {HX1B_NAME!r} and {META!r}")
        try:
            presets, globals_body = hx1b.read(files[HX1B_NAME])
        except hx1b.Hx1bError as e:
            raise BackupError(f"{path}: {e}") from e
        slots = dict(enumerate(presets))
    if sorted(slots) != meta["slots"] or (globals_body is not None) != meta["globals"]:
        raise BackupError(f"{path}: its files don't match meta.json")
    return Backup(path, meta, slots, globals_body, verify(meta, files))
