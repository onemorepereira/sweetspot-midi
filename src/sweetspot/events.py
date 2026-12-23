"""Decode unsolicited pedal messages for `monitor` (formats: zoom-explorer @697d7c4c README.md)."""

from __future__ import annotations

from collections.abc import Callable

from . import codec
from .patch import Patch, PatchError, num

Z = codec.HEADER


def _v5(b: bytes) -> int:
    return sum((x & 0x7F) << (7 * i) for i, x in enumerate(b[:5]))


def describe(raw: bytes, current: Callable[[], Patch | None], name_of: Callable[[int], str]) -> str:
    """One human-readable line per incoming message. Never raises on odd input."""
    try:
        if raw[0] == 0xC0:
            return f"program change {raw[1]}"
        if raw[0] == 0xB0:
            return f"control change {raw[1]} = {raw[2]}"
        if not raw.startswith(Z):
            return f"raw    {raw.hex(' ')}"
        cmd = raw[len(Z):]
        if cmd[:3] in (b"\x64\x20\x00", b"\x64\x20\x01") and len(cmd) >= 11:
            target, param, value = cmd[3], cmd[4], _v5(cmd[5:10])
            if target == 0x64 and param == 0x02:
                return f"tempo  {value}"
            if target < 6:
                patch = current()
                fx = patch.effects[target] if patch and target < len(patch.effects) else None
                fxname = fx.name if fx else "?"
                if param == 0:
                    return f"effect slot {target + 1} {fxname} {'ON' if value else 'OFF'}"
                if param >= 2 and fx and param - 2 < len(fx.definition.params):
                    pdef = fx.definition.params[param - 2]
                    return f"param  slot {target + 1} {fxname} {pdef.name} = {pdef.label(value)}"
                return f"param  slot {target + 1} {fxname} #{param} = {value}"
        if cmd[:2] == b"\x64\x26" and len(cmd) >= 9:
            slot = (cmd[4] | cmd[5] << 7) * 10 + (cmd[6] | cmd[7] << 7)
            return f"patch  {num(slot)}: {name_of(slot)}"
        if cmd[:3] == codec.CMD_CURRENT_DUMP:
            p = Patch(codec.parse_patch_dump(raw).data)
            return "effects changed: " + " ".join(f"[{e.index + 1}] {e.name}" for e in p.effects)
        if cmd[:3] == codec.CMD_SLOT_DUMP:
            d = codec.parse_patch_dump(raw)
            return f"stored slot {num(d.slot) if d.slot is not None else '?'} (auto-save)"
    except (IndexError, ValueError, PatchError):
        pass
    return f"raw    {raw.hex(' ')}"
