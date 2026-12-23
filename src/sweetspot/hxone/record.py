"""A preset body (spec "Notation and protocol facts", design ADR-H5).

- 16 and 20: the model id pair, two uint32s.
- From 24: the parameter list, 8-byte entries: byte 0 the type (3 float32, 2 int32, 1 bool, 0 end of list),
  bytes 1-3 padding, bytes 4-7 the value in display units. At most 45 entries: the list ends before 384.
- 384-511: preset settings, 8-byte entries typed like the parameters. 416-487 hold the FLUX ramps (``FLUX_FIELDS``),
  which ``set_flux`` edits; a model change resets (``change_model``); the rest is copied untouched.
- 512-1411: the Expression/FLUX assignments, one 20-byte entry per parameter k at 512 + 20k (spike S2, discovery
  "Spike S2"): uint32 flag (1 = assigned), uint32 type, Min, uint32 type, Max; Min and Max are typed like the
  parameter (float32 for type 3, int32 for 2 and 1). Min > Max reverses the sweep (manual p. 24).
- 1412: the name, 16 bytes ASCII, NUL padded.
"""

from __future__ import annotations

import math
import struct
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Protocol

from sweetspot.hxone.codec import GLOBALS_BODY, PRESET_BODY

PAIR_AT = 16
PARAMS_AT = 24
PARAMS_END = 384
ENTRY = 8
MAX_ENTRIES = (PARAMS_END - PARAMS_AT) // ENTRY  # 45
NAME_AT = 1412
NAME_LEN = 16
EXP_AT = 512
EXP_ENTRY = 20

FLOAT, INT, BOOL, END = 3, 2, 1, 0

Value = float | int


@dataclass(frozen=True)
class Parsed:
    pair: tuple[int, int]  # the model id pair (offsets 16, 20)
    entries: tuple[tuple[int, Value], ...]  # (type, value) up to the end-of-list entry or offset 384
    name: str  # bytes 1412-1427 up to the first NUL, as Latin-1 (display with display_name)
    raw: bytes  # the whole 1,440-byte body


def entry_value(kind: int, value: bytes) -> Value:
    """An entry's value: float32 for type 3, int32 for type 2, else the uint32 (bools are 0 or 1)."""
    if kind == FLOAT:
        return float(struct.unpack("<f", value)[0])
    if kind == INT:
        return int(struct.unpack("<i", value)[0])
    return int(struct.unpack("<I", value)[0])


def parse(body: bytes) -> Parsed:
    """Read a preset body. Structural problems are left to validation (record.validate), so a damaged body
    can still be shown raw; only the length is required here."""
    if len(body) != PRESET_BODY:
        raise ValueError(f"a preset body is {PRESET_BODY} bytes, not {len(body)}")
    pair = (int.from_bytes(body[PAIR_AT : PAIR_AT + 4], "little"), int.from_bytes(body[PAIR_AT + 4 : PARAMS_AT], "little"))
    entries: list[tuple[int, Value]] = []
    for off in range(PARAMS_AT, PARAMS_END, ENTRY):
        kind = body[off]
        if kind == END:
            break
        entries.append((kind, entry_value(kind, body[off + 4 : off + 8])))
    name = body[NAME_AT : NAME_AT + NAME_LEN].split(b"\x00", 1)[0].decode("latin-1")
    return Parsed(pair, tuple(entries), name, bytes(body))


def display_name(name: str) -> str:
    """A preset name as text: anything outside 0x20-0x7E shows as "?" (spec AC5)."""
    return "".join(c if 0x20 <= ord(c) <= 0x7E else "?" for c in name)


def _pack(kind: int, value: Value) -> bytes:
    if kind == FLOAT:
        return struct.pack("<f", value)
    if kind == INT:
        return struct.pack("<i", int(value))
    return struct.pack("<I", int(value))


def encode_name(name: str) -> bytes:
    """The 16 name bytes: 1-16 characters 0x20-0x7E, NUL padded (spec AC14)."""
    if not 1 <= len(name) <= NAME_LEN or any(not 0x20 <= ord(c) <= 0x7E for c in name):
        raise ValueError("a preset name is 1-16 characters from space to '~'")
    return name.encode("ascii").ljust(NAME_LEN, b"\x00")


def build(parsed: Parsed, base: bytes) -> bytes:
    """``base`` with ``parsed``'s edits (design ADR-H5, spec AC14). Writes only:

    - bytes 4-7 of each entry whose value differs from ``base``'s;
    - zeros in bytes 1-3 of every parameter entry;
    - the 16 name bytes.

    Everything else, including the model pair and 384-1411, is ``base``'s. The entry types and count must be
    ``base``'s: a model change is not a build.
    """
    old = parse(base)
    if parsed.pair != old.pair or [k for k, _ in parsed.entries] != [k for k, _ in old.entries]:
        raise ValueError("build edits values and the name only; the model and entry types must be the base's")
    out = bytearray(base)
    for i, (kind, value) in enumerate(parsed.entries):
        off = PARAMS_AT + i * ENTRY
        out[off + 1 : off + 4] = b"\x00\x00\x00"
        was = old.entries[i][1]
        unchanged = value == was or (kind == FLOAT and math.isnan(value) and math.isnan(was))
        if not unchanged:
            out[off + 4 : off + 8] = _pack(kind, value)
    out[NAME_AT : NAME_AT + NAME_LEN] = encode_name(parsed.name)
    return bytes(out)


# 384-511 words a model change writes on the pedal (int32), whatever they held: the FLUX settings, back to 1000 ms,
# Linear, ms and 1/4, On then Off. Times and beat lengths from the bytes the pedal saved (spike S1, discovery.md); curve
# and unit from its screen (docs/hxone-ui design). The rest of 384-511 is kept: no sample shows it change.
MODEL_CHANGE_SETTINGS = ((428, 1000), (436, 5), (444, 0), (452, 33), (460, 1000), (468, 5), (476, 0), (484, 33))


def change_model(base: bytes, pair: tuple[int, int], variant: _Variant) -> bytes:
    """``base`` changed to the model ``variant`` (id ``pair``), as the pedal does it (spec AC15, spike S1):

    - 16/20: the pair;
    - 24-383: the variant's parameters at their defaults (bytes 1-3 zero), then zeros (the end of the list);
    - 428-487: the FLUX settings, ``MODEL_CHANGE_SETTINGS``, whatever the type words beside them say (``flux_editable``);
      the rest of 384-511 is kept, those type words included;
    - 512-1411: per parameter k at 512 + 20k, unassigned with the metadata range (flag 0, type, min, type, max);
      zeros after the last;
    - 0-15 and 1412-1439 kept: the name, and 1432, which the pedal's save view sets with the name it offers.
    """
    if len(base) != PRESET_BODY:
        raise ValueError(f"a preset body is {PRESET_BODY} bytes, not {len(base)}")
    params = variant.params
    if not 1 <= len(params) < MAX_ENTRIES:
        raise ValueError(f"a model has 1-{MAX_ENTRIES - 1} parameters, not {len(params)}")
    out = bytearray(base)
    out[PAIR_AT:PARAMS_AT] = struct.pack("<II", *pair)
    out[PARAMS_AT:PARAMS_END] = bytes(PARAMS_END - PARAMS_AT)
    out[EXP_AT:NAME_AT] = bytes(NAME_AT - EXP_AT)
    for k, p in enumerate(params):
        if p.type not in (FLOAT, INT, BOOL):
            raise ValueError(f"parameter {k + 1} has type {p.type}")
        off = PARAMS_AT + k * ENTRY
        out[off] = p.type
        out[off + 4 : off + 8] = _pack(p.type, p.default)
        off = EXP_AT + EXP_ENTRY * k
        out[off : off + EXP_ENTRY] = (struct.pack("<II", 0, p.type) + _pack(p.type, p.min)
                                      + struct.pack("<I", p.type) + _pack(p.type, p.max))
    for off, value in MODEL_CHANGE_SETTINGS:
        out[off : off + 4] = struct.pack("<i", value)
    return bytes(out)


@dataclass(frozen=True)
class Assign:
    """One parameter's Expression/FLUX entry, as stored."""

    param_index: int  # 0-based
    assigned: bool
    min: Value  # typed by the entry's own type fields (float32 for 3, else int32)
    max: Value


def _exp_value(kind: int, raw: bytes) -> Value:
    return float(struct.unpack("<f", raw)[0]) if kind == FLOAT else int(struct.unpack("<i", raw)[0])


def _exp_entry(body: bytes, k: int) -> tuple[int, int, Value, int, Value]:
    """(flag, type, Min, type, Max) of parameter k's entry."""
    off = EXP_AT + EXP_ENTRY * k
    flag, t_min = struct.unpack_from("<II", body, off)
    t_max = struct.unpack_from("<I", body, off + 12)[0]
    return flag, t_min, _exp_value(t_min, body[off + 8 : off + 12]), t_max, _exp_value(t_max, body[off + 16 : off + 20])


def expression(parsed_or_body: Parsed | bytes) -> list[Assign]:
    """Every parameter's Expression/FLUX entry, in parameter order (assigned or not). Read as stored: a bool
    parameter whose entry has int types (owner preset 096) reads as ints."""
    parsed = parsed_or_body if isinstance(parsed_or_body, Parsed) else parse(parsed_or_body)
    out = []
    for k in range(len(parsed.entries)):
        flag, _, lo, _, hi = _exp_entry(parsed.raw, k)
        out.append(Assign(k, flag == 1, lo, hi))
    return out


def set_expression(base: bytes, index: int, assigned: bool, min: Value | None = None, max: Value | None = None,
                   models: _Limits | None = None) -> bytes:
    """``base`` with parameter ``index``'s Expression/FLUX entry set (spike S2). Writes only that entry's flag,
    Min and Max (the type fields are kept). Float and int parameters only: no write to a switch's entry has been
    tried on a pedal.

    - Assign: flag 1, ``min`` and ``max`` (either may be None to keep the stored value). Min > Max reverses.
    - Unassign: flag 0, and Min/Max back to the parameter's metadata range when ``models`` knows the model (as
      every unassigned entry on the owner's pedal holds), else the stored values are kept.
    """
    parsed = parse(base)
    if not 0 <= index < len(parsed.entries):
        raise ValueError(f"the preset has parameters 1-{len(parsed.entries)}, not {index + 1}")
    kind = parsed.entries[index][0]
    if kind not in (FLOAT, INT):
        raise ValueError(f"parameter {index + 1} is a switch; only number parameters can be assigned here")
    _, t_min, old_min, t_max, old_max = _exp_entry(base, index)
    if t_min != kind or t_max != kind:
        raise ValueError(f"parameter {index + 1}'s expression entry has types {t_min}/{t_max}, not {kind}")
    if assigned:
        lo = old_min if min is None else min
        hi = old_max if max is None else max
    else:
        lo, hi = old_min, old_max
        variant = models.variant_for(parsed.pair) if models is not None else None
        if variant is not None and variant.types == tuple(k for k, _ in parsed.entries):
            lo, hi = variant.params[index].min, variant.params[index].max
    for v in (lo, hi):
        if not math.isfinite(float(v)):
            raise ValueError("an expression Min or Max must be a finite number")
        if kind == INT and not float(v).is_integer():
            raise ValueError(f"parameter {index + 1} takes whole numbers")
    off = EXP_AT + EXP_ENTRY * index
    out = bytearray(base)
    out[off : off + 4] = struct.pack("<I", 1 if assigned else 0)
    out[off + 8 : off + 12] = _pack(kind, lo)
    out[off + 16 : off + 20] = _pack(kind, hi)
    return bytes(out)


# The FLUX ramps (docs/hxone-ui design "FLUX ramp settings"): field -> (offset of its uint32, largest value,
# its name in messages). "on" is the ramp when FLUX turns on, "off" when it turns off. ms applies when sync is 0, else
# beat (a code: format.BEATS); the pedal keeps both. curve: format.CURVES. Every range starts at 0.
FLUX_FIELDS: dict[str, tuple[int, int, str]] = {
    "on_ms": (428, 8000, "On time in ms"), "on_curve": (436, 10, "On curve"),
    "on_sync": (444, 1, "On time unit"), "on_beat": (452, 46, "On beat length"),
    "off_ms": (460, 8000, "Off time in ms"), "off_curve": (468, 10, "Off curve"),
    "off_sync": (476, 1, "Off time unit"), "off_beat": (484, 46, "Off beat length"),
}
# the entry type words before, between and after those fields: the same in all 128 of the owner's presets. A body with
# others isn't laid out as decoded, so its FLUX settings are never written.
FLUX_TYPES = ((416, INT), (424, INT), (432, INT), (440, BOOL), (448, INT), (456, INT), (464, INT), (472, BOOL),
              (480, INT), (488, FLOAT))


def flux(parsed_or_body: Parsed | bytes) -> dict[str, int]:
    """The FLUX settings as stored (uint32s), whatever their value: ``validate`` doesn't check them, so a preset
    with an odd one still reads, restores and saves."""
    parsed = parsed_or_body if isinstance(parsed_or_body, Parsed) else parse(parsed_or_body)
    return {f: int(struct.unpack_from("<I", parsed.raw, off)[0]) for f, (off, _, _) in FLUX_FIELDS.items()}


def flux_editable(body: bytes) -> bool:
    """Whether the body's FLUX settings are laid out as decoded (``FLUX_TYPES``)."""
    return len(body) == PRESET_BODY and all(struct.unpack_from("<I", body, off)[0] == t for off, t in FLUX_TYPES)


def set_flux(base: bytes, changes: Mapping[str, int]) -> bytes:
    """``base`` with the given FLUX settings (field of ``FLUX_FIELDS`` -> value). Writes only the 4 bytes of each
    field given. Refuses an unknown field, a value outside its range (never clamped) and a body laid out otherwise."""
    parse(base)  # the length
    if not flux_editable(base):
        raise ValueError("the FLUX settings aren't laid out as Sweetspot knows them; they can't be changed")
    out = bytearray(base)
    for field, value in changes.items():
        if field not in FLUX_FIELDS:
            raise ValueError(f"there is no FLUX setting {field!r}")
        off, top, name = FLUX_FIELDS[field]
        if type(value) is not int or not 0 <= value <= top:
            raise ValueError(f"{name} must be a whole number from 0 to {top}")
        struct.pack_into("<I", out, off, value)
    return bytes(out)


class _Limits(Protocol):
    def variant_for(self, pair: tuple[int, int]) -> _Variant | None: ...


class _Variant(Protocol):
    @property
    def types(self) -> tuple[int, ...]: ...
    @property
    def params(self) -> Sequence[_Param]: ...


class _Param(Protocol):
    @property
    def type(self) -> int: ...
    @property
    def default(self) -> float | int: ...
    @property
    def min(self) -> float | int: ...
    @property
    def max(self) -> float | int: ...


TOLERANCE = 0.01  # of a parameter's range, each side (spec AC8; the owner's presets exceed a max by <= 0.05%)


PRESET_HEADER = bytes.fromhex("000000000100000000000000")


def validate(body: bytes, models: _Limits | None) -> list[str]:
    """Why ``body`` may not be written (spec AC8, design C6); empty means valid.

    Structure always; with ``models`` and metadata for the body's model pair, also the entry types, each value
    against its ``min``/``max`` widened by 1% of the range, and the Expression/FLUX entries (spike S2): flags 0 or
    1, types equal the parameter's (a switch's entry with int types, as owner preset 096 holds, is accepted as
    stored), and an assigned entry's Min and Max finite and within the same widened range.
    """
    if len(body) != PRESET_BODY:
        return [f"a preset body is {PRESET_BODY} bytes, not {len(body)}"]
    problems: list[str] = []
    if body[:12] != PRESET_HEADER:
        # every captured preset (owner's 128, and every write the Librarian sent) starts with these bytes, and
        # the guard accepts a preset write only with them: refuse here with a reason instead of at the guard
        problems.append("the preset's first 12 bytes aren't the HX One preset header")
    entries: list[tuple[int, Value]] = []
    ended = False
    for i in range(MAX_ENTRIES):
        off = PARAMS_AT + i * ENTRY
        kind = body[off]
        if kind == END:
            ended = True
            break
        if kind not in (FLOAT, INT, BOOL):
            problems.append(f"parameter {i + 1} has type byte {kind}")
            return problems
        value = entry_value(kind, body[off + 4 : off + 8])
        if kind == FLOAT and not math.isfinite(value):
            problems.append(f"parameter {i + 1} is not a finite number")
        if kind == BOOL and value not in (0, 1):
            problems.append(f"parameter {i + 1} is a switch with value {value}")
        entries.append((kind, value))
    if not ended:
        problems.append(f"the parameter list has no end within {MAX_ENTRIES} entries")
    elif not entries:
        problems.append("the parameter list is empty")
    name = body[NAME_AT : NAME_AT + NAME_LEN]
    text = name.rstrip(b"\x00")
    if any(not 0x20 <= b <= 0x7E for b in text):
        problems.append("the name has bytes outside space to '~', or text after its end")
    if body[-1] != 0:
        problems.append("the last byte isn't 0")
    if problems or models is None:
        return problems
    pair = (int.from_bytes(body[PAIR_AT : PAIR_AT + 4], "little"), int.from_bytes(body[PAIR_AT + 4 : PARAMS_AT], "little"))
    variant = models.variant_for(pair)
    if variant is None:
        return problems  # unknown model: structural checks only (spec AC8)
    if tuple(k for k, _ in entries) != variant.types:
        expected = len(variant.types)
        return [f"the parameter types don't match the model's ({len(entries)} entries, {expected} expected)"]
    for i, ((_, value), p) in enumerate(zip(entries, variant.params, strict=True)):
        slack = TOLERANCE * (float(p.max) - float(p.min))
        if not float(p.min) - slack <= float(value) <= float(p.max) + slack:
            problems.append(f"parameter {i + 1} is {value:g}, outside {p.min:g} to {p.max:g}")
    for i, p in enumerate(variant.params):
        flag, t_min, lo, t_max, hi = _exp_entry(body, i)
        if flag not in (0, 1):
            problems.append(f"parameter {i + 1}'s expression flag is {flag}")
        types_ok = t_min == t_max == p.type or (p.type == BOOL and t_min == t_max == INT)
        if not types_ok:
            problems.append(f"parameter {i + 1}'s expression entry has types {t_min}/{t_max}, not {p.type}")
            continue
        if flag == 1:
            slack = TOLERANCE * (float(p.max) - float(p.min))
            for which, v in (("Min", lo), ("Max", hi)):
                if not math.isfinite(float(v)) or not float(p.min) - slack <= float(v) <= float(p.max) + slack:
                    problems.append(f"parameter {i + 1}'s expression {which} is {v:g}, outside {p.min:g} to {p.max:g}")
    return problems


def validate_globals(body: bytes) -> list[str]:
    """The globals body: 284 bytes ending in 0 (spec AC8)."""
    if len(body) != GLOBALS_BODY:
        return [f"the settings body is {GLOBALS_BODY} bytes, not {len(body)}"]
    return [] if body[-1] == 0 else ["the settings body's last byte isn't 0"]
