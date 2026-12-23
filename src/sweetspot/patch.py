"""PTCF patch model (design: Data and contracts, ADR-3). Never rewrites bytes it does not own."""

from __future__ import annotations

import struct
from dataclasses import dataclass
from functools import cached_property

from .effects import EDTB_WIDTHS, EffectDef, lookup

PATCH_SIZE = 848
TARGET_MS50GP = 0x00040000
NAME_LEN = 28
# Characters the pedal accepts in patch names (MS-50G+ Operation Manual, "Changing patch memory names")
NAME_CHARS = frozenset("!%&'+,-.=_ ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
SHORT_NAME = slice(26, 36)


def num(slot: int) -> str:
    """A patch memory as the pedal's screen numbers it: slot 0-99 shows as 01-100. Internally, on the wire and in backup file names, slots stay 0-99."""
    return f"{slot + 1:02d}"


class PatchError(ValueError):
    pass


@dataclass(frozen=True)
class Effect:
    index: int  # 0-based effect slot
    enabled: bool
    id: int
    params: tuple[int, ...]  # 19 raw values in EDTB order

    @property
    def definition(self) -> EffectDef:
        return lookup(self.id)

    @property
    def name(self) -> str:
        return self.definition.name

    def values(self) -> list[tuple[str, int, str]]:
        """(param name, raw value, display label) for each defined parameter."""
        return [(p.name, v, p.label(v)) for p, v in zip(self.definition.params, self.params)]


def _decode_edtb(index: int, entry: bytes) -> Effect:
    v = int.from_bytes(entry, "little")
    pos, params = 30, []
    for w in EDTB_WIDTHS:
        params.append((v >> pos) & ((1 << w) - 1))
        pos += w
    return Effect(index, bool(v & 1), (v >> 1) & ((1 << 29) - 1), tuple(params))


class Patch:
    def __init__(self, raw: bytes):
        if len(raw) != PATCH_SIZE:
            raise PatchError(f"patch must be {PATCH_SIZE} bytes, got {len(raw)}")
        if raw[:4] != b"PTCF":
            raise PatchError("not a PTCF patch")
        length, version, nfx, target = struct.unpack_from("<IIII", raw, 4)
        if version != 2 or target != TARGET_MS50GP:
            raise PatchError(f"not an MS-50G+ patch (version {version}, target 0x{target:08X})")
        if not 1 <= nfx <= 6 or not 40 <= length <= PATCH_SIZE:
            raise PatchError(f"corrupt header (effects {nfx}, length {length})")
        self.raw = bytes(raw)
        self.length = length
        self.header_effect_ids = list(struct.unpack_from(f"<{nfx}I", raw, 36))
        self.chunks: dict[bytes, tuple[int, int]] = {}  # id -> (data offset, data length)
        self.chunk_order: list[bytes] = []  # as found, duplicates included (validation checks it)
        off = 36 + 4 * nfx
        while off < length:
            if off + 8 > length:
                raise PatchError(f"truncated chunk header at offset {off}")
            cid = raw[off : off + 4]
            (clen,) = struct.unpack_from("<I", raw, off + 4)
            if off + 8 + clen > length:
                raise PatchError(f"chunk {cid!r} overruns patch length")
            self.chunks[cid] = (off + 8, clen)
            self.chunk_order.append(bytes(cid))
            off += 8 + clen
        for need in (b"EDTB", b"PRM2", b"NAME"):
            if need not in self.chunks:
                raise PatchError(f"missing {need.decode()} chunk")
        if self.chunks[b"NAME"][1] != 32:
            raise PatchError("unexpected NAME chunk size")

    def _chunk(self, cid: bytes) -> bytes:
        off, n = self.chunks[cid]
        return self.raw[off : off + n]

    @property
    def name(self) -> str:
        return self._chunk(b"NAME")[:NAME_LEN].decode("ascii", "replace").rstrip(" \0")

    @property
    def description(self) -> str:
        if b"TXE1" not in self.chunks:
            return ""
        return self._chunk(b"TXE1").decode("ascii", "replace").rstrip("\0")

    @property
    def tempo(self) -> int:
        """H1: last u16 of PRM2, >> 4 (0x0780 -> 120 in every factory patch)."""
        prm = self._chunk(b"PRM2")
        if len(prm) < 32:
            raise PatchError("PRM2 chunk too short for tempo")
        return struct.unpack_from("<H", prm, 30)[0] >> 4

    @cached_property
    def effects(self) -> list[Effect]:
        edtb = self._chunk(b"EDTB")
        return [_decode_edtb(i, edtb[i * 24 : i * 24 + 24]) for i in range(len(edtb) // 24)]

    @property
    def content(self) -> bytes:
        """The bytes the pedal uses: [0:length]. The tail after it is stale and ignored."""
        return self.raw[: self.length]

    def renamed(self, new: str) -> Patch:
        bad = sorted({c for c in new if c not in NAME_CHARS})
        if not 1 <= len(new) <= NAME_LEN or bad or not new.strip():
            extra = f" (not allowed: {''.join(bad)!r})" if bad else ""
            raise PatchError(f"Name must be 1-{NAME_LEN} characters (not all spaces) from A-Z a-z 0-9 space ! % & ' + , - . = _{extra}")
        text = new.encode("ascii").ljust(NAME_LEN, b" ")
        buf = bytearray(self.raw)
        off, _ = self.chunks[b"NAME"]
        buf[off : off + NAME_LEN] = text
        buf[SHORT_NAME] = text[:10]
        return Patch(bytes(buf))
