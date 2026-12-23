"""The HX One fixtures (docs/hxone design, task 1): the owner's Librarian backup, the capture dumps
and the Rev F model list, with small readers shared by the HX One tests."""

from __future__ import annotations

import hashlib
from functools import cache
from pathlib import Path

from sweetspot.hxone import codec, hx1b

FIX = Path(__file__).parent / "fixtures" / "hxone"
HX1B = FIX / "HX One.hx1b"
HX1B_SHA256 = hashlib.sha256(HX1B.read_bytes()).hexdigest()
CAPTURES = ("sync-and-backup", "paste127", "speed127", "model127", "restore")
REV_F = FIX / "hxone-models-rev-f.txt"


@cache
def capture(name: str) -> tuple[codec.DumpLine, ...]:
    return tuple(codec.parse_dump((FIX / "captures" / f"{name}.txt").read_text(encoding="utf-8")))


@cache
def backup() -> tuple[tuple[bytes, ...], bytes]:
    presets, globals_body = hx1b.read(HX1B.read_bytes())
    return tuple(presets), globals_body


def records_read(name: str) -> list[tuple[int, list[codec.Msg]]]:
    """Every record read in a capture: (record number, the reply chunks), in capture order."""
    out: list[tuple[int, list[codec.Msg]]] = []
    want: int | None = None
    chunks: list[codec.Msg] = []
    for line in capture(name):
        m = codec.parse(line.raw)
        if m is None or m.ch != 1:
            continue
        if line.sent:
            w = codec.words(m.payload)
            if w[:2] == [0xC, 4]:
                want, chunks = w[2], []
        elif want is not None and (m.fa, m.fb) in (codec.READ_MORE, codec.READ_LAST_PRESET, codec.READ_LAST_GLOBALS):
            chunks.append(m)
            if (m.fa, m.fb) != codec.READ_MORE:
                out.append((want, chunks))
                want = None
    return out


def rev_f_models() -> list[tuple[str, str, str]]:
    """(model, based on, section) for every model line of the Rev F list."""
    out: list[tuple[str, str, str]] = []
    section = ""
    for line in REV_F.read_text(encoding="utf-8").splitlines():
        if line.startswith("# ") and " — " in line:
            section = line[2:]
        elif line and not line.startswith("#"):
            model, based_on = line.split("\t")
            out.append((model, based_on, section))
    return out
