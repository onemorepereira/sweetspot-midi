"""The HX One Librarian's ``.hx1b`` backup file (spec "Notation and protocol facts").

128 records of ``F19BinaryPresetHeader`` + a 1,440-byte preset body, then one record of the same header + the
284-byte globals body: 187,313 bytes in all. The bodies are byte-identical to what the pedal's record reads
return and to what a write sends (discovery.md).
"""

from __future__ import annotations

from collections.abc import Sequence

from sweetspot.hxone.codec import GLOBALS_BODY, PRESET_BODY

RECORD_HEADER = b"F19BinaryPresetHeader"
PRESETS = 128
SIZE = PRESETS * (len(RECORD_HEADER) + PRESET_BODY) + len(RECORD_HEADER) + GLOBALS_BODY  # 187,313


class Hx1bError(ValueError):
    pass


def read(data: bytes) -> tuple[list[bytes], bytes]:
    """(the 128 preset bodies, the globals body). Refuses any file that isn't exactly the layout."""
    if len(data) != SIZE:
        raise Hx1bError(f"an .hx1b file is {SIZE:,} bytes; this one is {len(data):,}")
    presets: list[bytes] = []
    pos = 0
    for n in range(PRESETS + 1):
        if data[pos : pos + len(RECORD_HEADER)] != RECORD_HEADER:
            raise Hx1bError(f"record {n} doesn't start with {RECORD_HEADER.decode()}")
        pos += len(RECORD_HEADER)
        size = PRESET_BODY if n < PRESETS else GLOBALS_BODY
        presets.append(data[pos : pos + size])
        pos += size
    return presets[:PRESETS], presets[PRESETS]


def write(presets: Sequence[bytes], globals_body: bytes) -> bytes:
    if len(presets) != PRESETS or any(len(p) != PRESET_BODY for p in presets):
        raise Hx1bError(f"an .hx1b file holds {PRESETS} preset bodies of {PRESET_BODY} bytes")
    if len(globals_body) != GLOBALS_BODY:
        raise Hx1bError(f"the globals body is {GLOBALS_BODY} bytes")
    return b"".join(RECORD_HEADER + p for p in presets) + RECORD_HEADER + globals_body
