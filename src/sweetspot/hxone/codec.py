"""Line 6 framing for the HX One (docs/hxone spec "Notation and protocol facts").

Every Line 6 message is ``F0 00 01 0C 25 05 4D ch seq chunk fA fB <payload> F7``. The payload is padded with
zeros to a multiple of 7 bytes and packed 7-to-8: each group starts with a byte holding the top bits of the next
7, bit 6 for the first. Unpacked control payloads are little-endian uint32 words. All of it was observed on
firmware 3.83 (discovery.md); the tests re-frame every captured message byte for byte.
"""

from __future__ import annotations

import re
import struct
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Literal

HEADER = bytes([0xF0, 0x00, 0x01, 0x0C, 0x25, 0x05, 0x4D])
IMAGE_INFO = bytes([0xF0, 0x00, 0x01, 0x0C, 0x25, 0x05, 0x06, 0x02])

PRESET_BODY = 1440  # bytes in a preset body (.hx1b record after its header)
GLOBALS_BODY = 284  # bytes in the globals body
GLOBALS_SLOT = 128  # record number of the globals
WRITE_CHUNK = 210  # unpacked body bytes per write chunk
READ_CHUNK = 256  # data bytes per non-last read chunk (each also carries 3 filler bytes)
READ_FILLER = 3

# Write messages, as captured in the Librarian's full Restore (discovery.md, "Full Restore, captured").
PRESET_ANNOUNCE = (0x01, 0x0B)
PRESET_CHUNK = (0x0D, 0x01)
PRESET_LAST = (0x0A, 0x06)
GLOBALS_ANNOUNCE = (0x00, 0x0F)
GLOBALS_CHUNK = (0x0D, 0x01)
GLOBALS_LAST = (0x04, 0x08)

# Read replies: non-last chunks, and the last chunk of a preset or of the globals.
READ_MORE = (0x0F, 0x0F)
READ_LAST_PRESET = (0x0A, 0x0B)
READ_LAST_GLOBALS = (0x02, 0x07)
RECORD_MAGIC = bytes([0x01, 0x00, 0x00, 0x00])


class RecordError(ValueError):
    """A record reply that doesn't assemble: chunks out of order, wrong flags or a bad header."""


@dataclass(frozen=True)
class Msg:
    ch: int
    seq: int
    chunk: int
    fa: int
    fb: int
    payload: bytes  # unpacked, including any zero padding to a multiple of 7


def pack7(data: bytes) -> bytes:
    """8-bit -> 7-bit: each group of up to 7 bytes becomes a top-bits byte (bit 6 = first) and the low 7 bits."""
    out = bytearray()
    for i in range(0, len(data), 7):
        group = data[i : i + 7]
        hi = 0
        for j, b in enumerate(group):
            if b & 0x80:
                hi |= 0x40 >> j
        out.append(hi)
        out.extend(b & 0x7F for b in group)
    return bytes(out)


def unpack7(packed: bytes) -> bytes:
    out = bytearray()
    for i in range(0, len(packed), 8):
        group = packed[i : i + 8]
        for j, b in enumerate(group[1:]):
            out.append(b | (0x80 if group[0] & (0x40 >> j) else 0))
    return bytes(out)


def frame(ch: int, seq: int, chunk: int, fa: int, fb: int, payload: bytes) -> bytes:
    """One Line 6 message. The payload is zero-padded to a multiple of 7 bytes, then packed."""
    for name, v in (("ch", ch), ("seq", seq), ("chunk", chunk), ("fa", fa), ("fb", fb)):
        if not 0 <= v <= 0x7F:
            raise ValueError(f"{name} {v} is not a 7-bit value")
    padded = payload + bytes(-len(payload) % 7)
    return HEADER + bytes([ch, seq, chunk, fa, fb]) + pack7(padded) + b"\xf7"


def parse(raw: bytes) -> Msg | None:
    """The fields of a Line 6 ``4D`` message, or None for anything else (or anything not exactly as framed)."""
    if len(raw) < 13 or not raw.startswith(HEADER) or raw[-1] != 0xF7:
        return None
    packed = raw[12:-1]
    if any(b & 0x80 for b in raw[7:-1]) or len(packed) % 8:
        return None
    ch, seq, chunk, fa, fb = raw[7:12]
    return Msg(ch, seq, chunk, fa, fb, unpack7(packed))


def words(payload: bytes) -> list[int]:
    """The payload as little-endian uint32 words (a trailing partial word is ignored)."""
    n = len(payload) // 4
    return list(struct.unpack(f"<{n}I", payload[: n * 4]))


def to_words(*values: int) -> bytes:
    return struct.pack(f"<{len(values)}I", *values)


def write_messages(kind: Literal["preset", "globals"], slot: int, body: bytes,
                   seqs: tuple[int, int]) -> list[bytes]:
    """The spec table's write messages for one record: the announcement, then the chunks.

    ``seqs`` is (announcement seq, chunk seq): the chunks of one write all share the seq after the announcement's.
    A preset sends body bytes 0-1438 (12 in the announcement, the rest in chunks); the globals send 0-282.
    The last body byte, always 0, is not sent (as the Librarian's Restore does).
    """
    s_announce, s_chunks = seqs
    if kind == "preset":
        if not 0 <= slot <= 127 or len(body) != PRESET_BODY:
            raise ValueError("a preset write takes slot 0-127 and a 1,440-byte body")
        sent = PRESET_BODY - 1
        first = frame(1, s_announce, 0, *PRESET_ANNOUNCE, to_words(0xD, sent + 8, slot, sent) + body[:12])
        data, middle, last = body[12:sent], PRESET_CHUNK, PRESET_LAST
    elif kind == "globals":
        if slot != GLOBALS_SLOT or len(body) != GLOBALS_BODY:
            raise ValueError("a globals write takes slot 128 and a 284-byte body")
        sent = GLOBALS_BODY - 1
        first = frame(1, s_announce, 0, *GLOBALS_ANNOUNCE, to_words(0xD, sent + 8, slot, sent, 0))
        data, middle, last = body[:sent], GLOBALS_CHUNK, GLOBALS_LAST
    else:
        raise ValueError(f"unknown write kind {kind!r}")
    parts = [data[i : i + WRITE_CHUNK] for i in range(0, len(data), WRITE_CHUNK)]
    return [first] + [frame(1, s_chunks, i, *(last if i == len(parts) - 1 else middle), part)
                      for i, part in enumerate(parts)]


def join_record(msgs: Sequence[Msg]) -> bytes:
    """The body carried by the chunks of one read-record reply, checked: chunk order, flags and header."""
    if not msgs:
        raise RecordError("no chunks")
    data = bytearray()
    last_flags = (msgs[-1].fa, msgs[-1].fb)
    for i, m in enumerate(msgs):
        if m.chunk != i:
            raise RecordError(f"chunk {m.chunk} where {i} was expected")
        flags = (m.fa, m.fb)
        if i < len(msgs) - 1:
            if flags != READ_MORE or len(m.payload) != READ_CHUNK + READ_FILLER:
                raise RecordError(f"chunk {i} is not a full middle chunk (flags {m.fa:02X}/{m.fb:02X})")
            data += m.payload[:READ_CHUNK]
        else:
            if flags not in (READ_LAST_PRESET, READ_LAST_GLOBALS):
                raise RecordError(f"last chunk {i} has flags {m.fa:02X}/{m.fb:02X}")
            data += m.payload
    if len(data) < 12 or bytes(data[:4]) != RECORD_MAGIC or bytes(data[8:12]) != bytes(4):
        raise RecordError("bad record header")
    length = int.from_bytes(data[4:8], "little")
    size = length - 4
    expected = PRESET_BODY if last_flags == READ_LAST_PRESET else GLOBALS_BODY
    if size != expected or 12 + size > len(data):
        raise RecordError(f"record header length {length} doesn't match its body")
    return bytes(data[12 : 12 + size])


@dataclass(frozen=True)
class ImageInfo:
    images: tuple[tuple[str, str], ...]  # (L6ImageType, L6ImageVersion) per image slot

    @property
    def firmware(self) -> str | None:
        """The main image's version, e.g. "3.8.3.0.0"."""
        for kind, version in self.images:
            if kind == "main":
                return version
        return None


def image_info(raw: bytes) -> ImageInfo | None:
    """The unrequested ``F0 00 01 0C 25 05 06 02`` message after the Identity Reply: NUL-terminated
    ``L6ImageType:…`` / ``L6ImageVersion:…`` strings, one pair per image slot. None if it isn't one."""
    if not raw.startswith(IMAGE_INFO) or raw[-1] != 0xF7 or any(b & 0x80 for b in raw[1:-1]):
        return None
    fields = raw[len(IMAGE_INFO) : -1].split(b"\x00")
    if fields[-1] != b"":
        return None
    images: list[tuple[str, str]] = []
    kind: str | None = None
    for f in fields[:-1]:
        key, sep, value = f.decode("ascii").partition(":")
        if not sep:
            return None
        if key == "L6ImageType" and kind is None:
            kind = value
        elif key == "L6ImageVersion" and kind is not None:
            images.append((kind, value))
            kind = None
        else:
            return None
    if kind is not None or not images:
        return None
    return ImageInfo(tuple(images))


@dataclass(frozen=True)
class DumpLine:
    t: float  # seconds from the start of the capture
    sent: bool  # True: PC -> pedal
    raw: bytes


_DUMP = re.compile(r"\s*([\d.]+)\s+dev\d+\s+(PC -> pedal|pedal -> PC)\s+(\d+)\s+(.*)")


def parse_dump(text: str) -> Iterator[DumpLine]:
    """The messages in a ``tools/hxone-wine/usbmidi_dump.py`` text dump (for tools and tests)."""
    for line in text.splitlines():
        m = _DUMP.match(line)
        if m:
            t, direction, n, hexes = m.groups()
            raw = bytes.fromhex(hexes.replace(" ", ""))
            if len(raw) != int(n):
                raise ValueError(f"dump line at {t}: {len(raw)} bytes where {n} were announced")
            yield DumpLine(float(t), direction.startswith("PC"), raw)
