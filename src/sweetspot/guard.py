"""Allowlist for every message sent to the pedal (design ADR-2).

Anything not matching an exact known-safe shape is refused. Destructive opcodes documented by
thammer/zoom-explorer @697d7c4c README.md (01 firmware-update, 64 47 bank delete, 60 file API,
64 20 00 64 6E/09 effect delete/move) are therefore unreachable.
"""

from __future__ import annotations

from . import codec

PATCH_SIZE = 848
BANKS = 10
PER_BANK = 10
FX_SLOTS = 6
MAX_PARAM = 0x14  # param# 0 (on/off), 1 (effect id), 2..20 (19 params)
SYSTEM_TARGET = 0x64
SYSTEM_PARAMS_ALLOWED = {0x02}  # tempo (any 14-bit value; the device checks 40-250)
# Pedal settings proven on the owner's pedal (docs/settings/discovery.md): id -> max value.
# Filled from sweetspot.settings below; any other system id stays refused.
SYSTEM_SETTINGS: dict[int, int] = {}

_Z = codec.HEADER
_FIXED = {
    bytes([0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7]),  # universal identity request
    _Z + b"\x44\xf7",  # device info
    _Z + b"\x33\xf7",  # current bank/program
    _Z + b"\x50\xf7",  # parameter edit mode on
    _Z + b"\x64\x13\xf7",  # request current patch
    _Z + b"\x64\x0b\xf7",  # tuner on
    _Z + b"\x64\x0c\xf7",  # tuner off
}


class UnsafeMessage(ValueError):
    pass


def _u14(lo: int, hi: int) -> int:
    return lo | hi << 7


def _check_upload(msg: bytes) -> None:
    try:
        dump = codec.parse_patch_dump(msg, per_bank=PER_BANK)
    except ValueError as e:
        raise UnsafeMessage(f"malformed patch upload: {e}") from e
    if len(dump.data) != PATCH_SIZE or dump.data[:4] != b"PTCF":
        raise UnsafeMessage("patch upload must be exactly 848 bytes of PTCF data")
    if dump.slot is not None:
        body = msg[len(_Z) + 3 :]
        bank, prog = _u14(body[0], body[1]), _u14(body[2], body[3])
        if bank >= BANKS or prog >= PER_BANK:
            raise UnsafeMessage(f"slot out of range (bank {bank}, program {prog})")


def check(msg: bytes) -> None:
    """Raise UnsafeMessage unless msg is on the allowlist."""
    if not msg:
        raise UnsafeMessage("empty message")
    status = msg[0]
    if status != 0xF0:
        if len(msg) == 3 and status == 0xB0 and (msg[1], msg[2]) == (0x00, 0x00):
            return
        if len(msg) == 3 and status == 0xB0 and msg[1] == 0x20 and msg[2] < BANKS:
            return
        if len(msg) == 2 and status == 0xC0 and msg[1] < PER_BANK:
            return
        raise UnsafeMessage(f"channel message not allowed: {msg.hex(' ')}")
    if msg in _FIXED:
        return
    if not msg.startswith(_Z) or msg[-1] != 0xF7 or any(b > 0x7F for b in msg[1:-1]):
        raise UnsafeMessage(f"not an allowed Zoom message: {msg[:8].hex(' ')}")
    cmd = msg[len(_Z) :]
    # read slot: 46 00 00 bank(2) prog(2) F7
    if cmd[0] == 0x46 and len(cmd) == 8 and cmd[1:3] == b"\0\0":
        if _u14(cmd[3], cmd[4]) < BANKS and _u14(cmd[5], cmd[6]) < PER_BANK:
            return
    # live parameter: 64 20 00 target param v0..v4 F7
    elif cmd[:3] == b"\x64\x20\x00" and len(cmd) == 11:
        target, param = cmd[3], cmd[4]
        value_ok = cmd[7:10] == b"\0\0\0"  # values fit in 14 bits (max known: 4095)
        if value_ok and target < FX_SLOTS and param <= MAX_PARAM and param != 1:
            return
        if value_ok and target == SYSTEM_TARGET and param in SYSTEM_PARAMS_ALLOWED:
            return
        if (target == SYSTEM_TARGET and param in SYSTEM_SETTINGS and cmd[6:10] == b"\0\0\0\0"
                and cmd[5] <= SYSTEM_SETTINGS[param]):
            return
    # slot upload (edit-buffer upload 64 12 is deliberately not allowed: ADR-2)
    elif cmd[:3] == codec.CMD_SLOT_DUMP and len(cmd) > 100:
        _check_upload(msg)
        return
    raise UnsafeMessage(f"Zoom command not on allowlist: {cmd[:6].hex(' ')}")


def _load_settings() -> None:
    from .settings import SETTINGS  # imported here: settings imports codec only, guard is imported early

    SYSTEM_SETTINGS.update({st.sid: st.max for st in SETTINGS if st.sendable})


_load_settings()
