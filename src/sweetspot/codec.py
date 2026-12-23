"""Wire encoding for Zoom MS Plus patch transfers.

Packing and CRC follow thammer/zoom-explorer @697d7c4c (src/tools.ts, src/ZoomDevice.ts, MIT),
verified byte-for-byte against dumps captured from an MS-50G+ running firmware 1.10.
"""

from __future__ import annotations

import zlib
from dataclasses import dataclass

HEADER = bytes([0xF0, 0x52, 0x00, 0x6E])
CMD_CURRENT_DUMP = bytes([0x64, 0x12, 0x01])
CMD_SLOT_DUMP = bytes([0x45, 0x00, 0x00])


class CrcError(ValueError):
    pass


class DumpFormatError(ValueError):
    pass


def pack7(data: bytes) -> bytes:
    """8-bit -> 7-bit: each 7 data bytes become a high-bit byte followed by 7 low-7-bit bytes."""
    out = bytearray()
    for i in range(0, len(data), 7):
        chunk = data[i : i + 7]
        hi = 0
        for k, b in enumerate(chunk):
            hi |= ((b >> 7) & 1) << (6 - k)
        out.append(hi)
        out.extend(b & 0x7F for b in chunk)
    return bytes(out)


def unpack7(packed: bytes) -> bytes:
    out = bytearray()
    for i in range(0, len(packed), 8):
        group = packed[i : i + 8]
        hi = group[0]
        for k, b in enumerate(group[1:]):
            out.append(b | (((hi >> (6 - k)) & 1) << 7))
    return bytes(out)


def crc7(data: bytes) -> bytes:
    """CRC32 (init -1, *no* final XOR) of the 8-bit data, as five 7-bit groups, LSB first."""
    crc = ~zlib.crc32(data) & 0xFFFFFFFF  # zlib applies the final XOR; Zoom does not
    return bytes([(crc >> s) & 0x7F for s in (0, 7, 14, 21)] + [(crc >> 28) & 0x0F])


def _u14(v: int) -> bytes:
    if not 0 <= v < 1 << 14:
        raise ValueError(f"value {v} out of 14-bit range")
    return bytes([v & 0x7F, v >> 7])


def _body(data: bytes) -> bytes:
    return _u14(len(data)) + pack7(data) + crc7(data) + b"\xf7"


@dataclass(frozen=True)
class PatchDump:
    data: bytes  # unpacked 8-bit PTCF patch
    slot: int | None  # None for the edit buffer (current patch)


def parse_patch_dump(msg: bytes, per_bank: int = 10) -> PatchDump:
    if not msg.startswith(HEADER) or msg[-1] != 0xF7:
        raise DumpFormatError("not a Zoom MS Plus SysEx message")
    rest = msg[len(HEADER) : -1]
    if rest.startswith(CMD_CURRENT_DUMP):
        slot, rest = None, rest[3:]
    elif rest.startswith(CMD_SLOT_DUMP) and len(rest) >= 7:
        bank = rest[3] | rest[4] << 7
        prog = rest[5] | rest[6] << 7
        slot, rest = bank * per_bank + prog, rest[7:]
    else:
        raise DumpFormatError(f"not a patch dump (command {rest[:3].hex(' ')})")
    if len(rest) < 2 + 5:
        raise DumpFormatError(f"truncated dump ({len(msg)} bytes)")
    length = rest[0] | rest[1] << 7
    packed, crc = rest[2:-5], rest[-5:]
    data = unpack7(packed)
    if len(data) != length:
        raise DumpFormatError(f"declared length {length}, decoded {len(data)}")
    if crc7(data) != crc:
        raise CrcError(f"CRC mismatch: device {crc.hex(' ')}, computed {crc7(data).hex(' ')}")
    return PatchDump(data=data, slot=slot)


def build_current_upload(data: bytes) -> bytes:
    return HEADER + CMD_CURRENT_DUMP + _body(data)


def build_slot_upload(slot: int, data: bytes, per_bank: int = 10) -> bytes:
    bank, prog = divmod(slot, per_bank)
    return HEADER + CMD_SLOT_DUMP + _u14(bank) + _u14(prog) + _body(data)
