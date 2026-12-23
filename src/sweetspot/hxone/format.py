"""HX One parameter values as the pedal shows them, and typed values back (docs/hxone-ui design R1, R2, R19-R22,
R26, R32, R34). The browser's web/ui/hx/format.js implements the same rules; tests/vectors/hx_format.json (made from
this module by ``tools/gen_vectors.py --hx-format``) holds the cases both must agree on.

A parameter is anything with ``type``, ``min``, ``max``, ``labels``, ``ui_name`` and ``ui_unit`` (models.Param).
``ui_unit`` is one of UI_UNITS:

- ``time`` (raw seconds; shown in ms below 1 s, else in s), ``time_off`` (the same, 0 is "Off"), ``ms``, ``s``;
- ``int_ms`` (raw whole milliseconds, the FLUX ramps': shown exactly, in ms below 1000, else in s);
- ``hz`` (Hz, or kHz from 1000), ``lowcut``/``highcut`` (Hz, "Off" below 20 Hz / above 20 kHz);
- ``db``, ``pct`` (raw 0-1 shown as 0-100 %), ``st`` (semitones), ``oct``, ``cents``;
- ``dial10`` (raw 0-1 shown as 0-10), ``pan`` (raw 0-1: L 100 to R 100, "Centre" in the middle);
- ``note`` (a sync note division: its label), ``raw`` (the number as stored).

Labelled switches and ints show their label and other switches On/Off, whatever the unit. A typed bare number is in the unit shown
(R20: "150" on a time is 150 ms); a suffix (ms, s, Hz, kHz, dB, %, x, st, oct, cents) overrides it. The CLI passes
``require_unit``: a bare number on a percent or time parameter is refused (R32). Out-of-range values are refused,
not clamped (R19), but the minimum or maximum typed as it is shown is that bound, whatever the rounding hides
("0.00 Hz" for 0.0001 Hz).

The FLUX ramps (docs/hxone-ui design "FLUX ramp settings", U10, U12) are parameters too: ``FLUX_PARAMS``, one per
field of ``record.FLUX_FIELDS``, with ``CURVES`` and ``BEATS`` as labels.
"""

from __future__ import annotations

import math
import re
from typing import Any

from sweetspot.hxone import record
from sweetspot.hxone.models import Param

UI_UNITS = ("time", "time_off", "ms", "s", "int_ms", "hz", "lowcut", "highcut", "db", "pct", "st", "oct", "cents", "dial10",
            "pan", "note", "raw")
MINUS = "\u2212"
TIMES = ("time", "time_off", "ms", "s", "int_ms")
# suffix -> (multiply, divide): value = number * multiply / divide, in the raw unit
_TIME = {"ms": (1, 1000), "s": (1, 1)}
_HZ = {"hz": (1, 1), "khz": (1000, 1)}
SUFFIXES: dict[str, dict[str, tuple[int, int]]] = {
    "time": _TIME, "time_off": _TIME, "ms": _TIME, "s": _TIME,
    "int_ms": {"ms": (1, 1), "s": (1000, 1)}, "hz": _HZ, "lowcut": _HZ, "highcut": _HZ,
    "db": {"db": (1, 1)}, "pct": {"%": (1, 100), "x": (1, 1)},
    "st": {"st": (1, 1)}, "oct": {"oct": (1, 1)}, "cents": {"cents": (1, 1), "c": (1, 1)},
}
# what a bare number means, per unit (R20)
BARE: dict[str, tuple[int, int]] = {"time": (1, 1000), "time_off": (1, 1000), "ms": (1, 1000), "s": (1, 1),
                                    "pct": (1, 100), "dial10": (1, 10)}
EXAMPLE = {"time": "150ms or 1.5s", "time_off": "150ms or 1.5s", "ms": "150ms", "s": "1.5s",
           "int_ms": "150ms or 1.5s", "hz": "440Hz or 1.2kHz", "lowcut": "80Hz or off",
           "highcut": "8kHz or off", "db": "-3dB", "pct": "50%", "st": "+5st", "oct": "-1oct", "cents": "+10cents", "dial10": "5.0", "pan": "L 50, Centre or R 50", "raw": "a number"}
NUMBER = re.compile(r"([+\-\u2212]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s*([A-Za-z%]*)")
PAN = re.compile(r"([LR])\s*([0-9]+(?:\.[0-9]*)?)", re.IGNORECASE)


def _fixed(v: float, d: int) -> str:
    """f"{v:.{d}f}" without a sign on zero, and with a real minus sign."""
    s = f"{v:.{d}f}"
    if s.startswith("-"):
        s = s[1:] if float(s) == 0 else MINUS + s[1:]
    return s


def _trim(s: str) -> str:
    return s.rstrip("0").rstrip(".") if "." in s else s


def _signed(s: str) -> str:
    return s if s.startswith(MINUS) or float(s) == 0 else "+" + s


def _seconds(v: float) -> str:
    s = _fixed(v, 2)
    return (s.removesuffix("0")) + " s"  # 4.0 s, 1.25 s, 45.1 s


def _ms(v: float) -> str:
    ms = v * 1000
    return f"{_fixed(ms, 1 if abs(ms) < 10 and ms != 0 else 0)} ms"


def _int_ms(v: float) -> str:
    if v < 1000:
        return f"{_fixed(v, 0)} ms"
    s = _trim(_fixed(v / 1000, 3))
    return f"{s if '.' in s else s + '.0'} s"  # 1.0 s, 1.01 s, 1.234 s


def _hz(v: float, signed: bool) -> str:
    a = abs(v)
    num, unit = (_fixed(a / 1000, 2 if a < 10000 else 1), "kHz") if a >= 1000 else \
        (_fixed(a, 2 if a < 10 else 1 if a < 100 else 0), "Hz")
    zero = float(num) == 0
    sign = MINUS if v < 0 and not zero else "+" if signed and v > 0 and not zero else ""
    return f"{sign}{num} {unit}"


def name_of(p: Any, name: str | None = None) -> str:
    return name or getattr(p, "ui_name", None) or p.name


def format_value(v: float, p: Any) -> str:
    """The value as the pedal shows it, in the parameter's ui_unit."""
    if p.labels and float(v).is_integer() and 0 <= int(v) - int(p.min) < len(p.labels):
        return str(p.labels[int(v) - int(p.min)])
    if p.type == record.BOOL:
        return "On" if v else "Off"
    unit = p.ui_unit
    if unit == "time_off" and v == 0:
        return "Off"
    if unit in ("time", "time_off"):
        return _ms(v) if abs(v) < 1 else _seconds(v)
    if unit == "ms":
        return _ms(v)
    if unit == "s":
        return _seconds(v)
    if unit == "int_ms":
        return _int_ms(v)
    if unit == "lowcut" and v < 20 or unit == "highcut" and v > 20000:
        return "Off"
    if unit in ("hz", "lowcut", "highcut"):
        return _hz(v, p.min < 0)
    if unit == "db":
        return _signed(_fixed(v, 1)) + " dB"
    if unit == "pct":
        return _fixed(v * 100, 0) + "%"
    if unit == "st":
        return _signed(_trim(_fixed(v, 2))) + " st"
    if unit == "oct":
        return _signed(_fixed(v, 0)) + " oct"
    if unit == "cents":
        return _signed(_trim(_fixed(v, 1))) + " cents"
    if unit == "dial10":
        return _fixed(v * 10, 1)
    if unit == "pan":
        d = int(_fixed((v - 0.5) * 200, 0).replace(MINUS, "-"))
        return "Centre" if d == 0 else f"L {-d}" if d < 0 else f"R {d}"
    if p.type == record.INT:
        return _fixed(v, 0)
    return _trim(_fixed(v, 2))


def range_text(p: Any, name: str | None = None) -> str:
    return f"{name_of(p, name)} must be {format_value(p.min, p)} to {format_value(p.max, p)}."


def parse(text: str, p: Any, *, require_unit: bool = False, name: str | None = None) -> float | int:
    """A typed value in the raw unit, or ValueError with the message to show (R19, R20, R32)."""
    label = name_of(p, name)
    t = text.strip()
    if not t:
        raise ValueError(f"{label}: type a value.")
    if p.type == record.BOOL:
        low = t.lower()
        for i, lab in enumerate(p.labels or ()):
            if lab.lower() == low:
                return int(p.min) + i
        if low in ("on", "true", "1", "yes"):
            return 1
        if low in ("off", "false", "0", "no"):
            return 0
        raise ValueError(f"{label} is {' or '.join(p.labels or ('On', 'Off'))}.")
    if p.labels:
        for i, lab in enumerate(p.labels):
            if lab.lower() == t.lower():
                return int(p.min) + i
        raise ValueError(f"{label} is one of: {', '.join(p.labels)}.")
    if _as_shown(t) == _as_shown(format_value(p.min, p)):
        return _checked(float(p.min), p, label)
    if _as_shown(t) == _as_shown(format_value(p.max, p)):
        return _checked(float(p.max), p, label)
    unit = p.ui_unit
    low = t.lower()
    if low == "off":
        if unit == "time_off" and p.min == 0:
            return _checked(0.0, p, label)
        if unit == "lowcut" and p.min < 20:
            return _checked(float(p.min), p, label)
        if unit == "highcut" and p.max > 20000:
            return _checked(float(p.max), p, label)
        raise ValueError(f"{label} has no Off.")
    if unit == "pan":
        if low in ("centre", "center", "c"):
            return _checked(0.5, p, label)
        m = PAN.fullmatch(t)
        if m:
            n = float(m.group(2))
            return _checked(0.5 - n / 200 if m.group(1).upper() == "L" else 0.5 + n / 200, p, label)
    m = NUMBER.fullmatch(t)
    if not m:
        raise ValueError(f"{label} takes a number: say {EXAMPLE.get(unit, 'a number')}.")
    x = float(m.group(1).replace(MINUS, "-"))
    suffix = m.group(2).lower()
    if not suffix:
        if require_unit and unit == "pct":
            raise ValueError(f"{label}: say 50% (percent) or 0.5x (fraction)")
        if require_unit and unit in TIMES:
            raise ValueError(f"{label}: say 150ms or 1.5s")
        mul, div = BARE.get(unit, (1, 1))
        v = 0.5 + x / 200 if unit == "pan" else x * mul / div
    else:
        scale = SUFFIXES.get(unit, {}).get(suffix)
        if scale is None:
            raise ValueError(f"{label} doesn't take '{m.group(2)}': say {EXAMPLE.get(unit, 'a number')}.")
        v = x * scale[0] / scale[1]
        if unit == "int_ms" and math.isfinite(v) and abs(v - round(v)) < 1e-6:
            v = float(round(v))  # 1.001 s is 1000.9999999999999
    return _checked(v, p, label)


def _as_shown(text: str) -> str:
    """Text as compared with a shown bound: case, spaces and the kind of minus sign don't matter."""
    return "".join(text.split()).lower().replace(MINUS, "-")


def _checked(v: float, p: Any, label: str) -> float | int:
    lo, hi = float(p.min), float(p.max)
    if not math.isfinite(v) or v < lo - 1e-9 * max(1.0, abs(lo)) or v > hi + 1e-9 * max(1.0, abs(hi)):
        raise ValueError(range_text(p, label))
    v = min(max(v + 0.0, lo), hi)  # no -0; within rounding of a bound: the bound itself
    if p.type == record.INT:
        if not v.is_integer():
            raise ValueError(f"{label} takes {'whole milliseconds' if p.ui_unit == 'int_ms' else 'a whole number'}.")
        return int(v)
    return v


def exp_text(p: Any, lo: float, hi: float, name: str | None = None) -> str:
    """An Expression/FLUX range in display units: "Speed 0.50 Hz → 5.00 Hz", "Mix 60% → 0%"."""
    return f"{name_of(p, name)} {format_value(lo, p)} → {format_value(hi, p)}"


# ---- the FLUX ramps -------------------------------------------------------------------------------------------------
CURVES = (*(f"Slow {n}" for n in range(5, 0, -1)), "Linear", *(f"Fast {n}" for n in range(1, 6)))
BEATS = (*(f"{n} Beats" for n in range(32, 3, -1)),
         *(f"1/{n}{kind}" for n in (2, 4, 8, 16, 32, 64) for kind in (" Dotted", "", " Triplet")))
TIME_UNITS = ("ms", "Beats")


def _flux_params(side: str) -> dict[str, Param]:
    """One side's settings. The defaults are what a model change sets (record.MODEL_CHANGE_SETTINGS)."""
    name = side.capitalize()

    def param(kind: str, ui_name: str, default: int, labels: tuple[str, ...] | None = None, unit: str = "raw") -> Param:
        field = f"{side}_{kind}"
        return Param(field, ui_name, record.INT, default, 0, record.FLUX_FIELDS[field][1], None, labels, "manual", ui_name, unit)

    params = (param("ms", f"{name} time", 1000, unit="int_ms"), param("beat", f"{name} time", 33, BEATS),
              param("sync", f"{name} time unit", 0, TIME_UNITS), param("curve", f"{name} curve", 5, CURVES))
    return {p.key: p for p in params}


FLUX_PARAMS: dict[str, Param] = {**_flux_params("on"), **_flux_params("off")}


def flux_text(v: int, p: Any) -> str:
    """A stored FLUX value as shown; one outside the known range is shown raw (U10)."""
    return format_value(v, p) if p.min <= v <= p.max else f"raw {v}"


def flux_lines(values: dict[str, int]) -> list[str]:
    """The four settings of ``record.flux``, as the CLI prints them."""
    out = []
    for side in ("on", "off"):
        sync = values[f"{side}_sync"]
        field = {0: f"{side}_ms", 1: f"{side}_beat"}.get(sync)
        time = flux_text(values[field], FLUX_PARAMS[field]) if field else f"in unknown unit raw {sync}"
        out.append(f"FLUX {side}: time {time}, curve {flux_text(values[f'{side}_curve'], FLUX_PARAMS[f'{side}_curve'])}")
    return out


def parse_flux_time(text: str, side: str) -> dict[str, int]:
    """A typed ramp time as the settings it changes: "500ms" or "1.2s", or a beat length ("1/8", "4 beats"). A bare
    number is refused (U12). The other unit's stored value isn't touched."""
    p = FLUX_PARAMS[f"{side}_ms"]
    t = " ".join(text.split())
    beats = re.sub(r"(?i)^([0-9]+) ?beats?$", r"\1 beats", t).lower()
    for code, label in enumerate(BEATS):
        if label.lower() == beats:
            return {f"{side}_beat": code, f"{side}_sync": 1}
    if "/" in t or "beat" in beats:
        raise ValueError(f"{p.ui_name}: no beat length {text.strip()!r}. Say 32 beats to 4 beats, or 1/2, 1/4 … 1/64, "
                         "with Dotted or Triplet after it.")
    m = NUMBER.fullmatch(t)
    if t and (not m or not m.group(2)):
        raise ValueError(f"{p.ui_name}: say 500ms, 1.2s, 1/8 or 4 beats")
    return {f"{side}_ms": int(parse(t, p, require_unit=True)), f"{side}_sync": 0}


def qualified_names(names: list[str], keys: list[str], groups: list[dict[str, Any]]) -> list[str]:
    """Names to show outside their group (R22): a name the model repeats gets its group's short name in front
    ("Osc 1 Wave"); the others stay short. ``names`` and ``keys`` are one variant's parameters, in order."""
    short = {k: g.get("short") for g in groups for k in g["keys"]}
    out = []
    for name, key in zip(names, keys, strict=True):
        prefix = short.get(key)
        out.append(f"{prefix} {name}" if prefix and names.count(name) > 1 else name)
    return out
