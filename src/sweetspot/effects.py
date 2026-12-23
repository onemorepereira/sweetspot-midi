"""Effect-ID → name/parameter definitions for the MS-50G+.

Data derived from thammer/zoom-explorer @697d7c4c (MIT); see data/THIRD_PARTY_LICENSE.zoom-explorer.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import cache
from importlib.resources import files

EDTB_WIDTHS = (12, 12, 12, 12, 12, 8, 8, 8, 12, 8, 8, 8, 12, 8, 8, 8, 1, 1, 1)


@dataclass(frozen=True)
class ParamDef:
    name: str
    max: int
    default: int | None = None
    labels: tuple[str, ...] | None = None

    def label(self, value: int) -> str:
        if self.labels and 0 <= value < len(self.labels):
            return self.labels[value]
        return str(value)

    def parse(self, text: str) -> int:
        """Accept a number or (case-insensitively) one of the value labels."""
        if self.labels:
            for i, lab in enumerate(self.labels):
                if lab.lower() == text.lower():
                    return i
        try:
            return int(text)
        except ValueError:
            raise ValueError(f"{self.name}: {text!r} is not a number or a known value") from None


@dataclass(frozen=True)
class EffectDef:
    name: str
    params: tuple[ParamDef, ...]
    known: bool = True


@cache
def _table() -> dict[str, dict]:
    return json.loads(files("sweetspot.data").joinpath("effects_ms50gp.json").read_text())


EMPTY_ID = 0x00000000  # an unused effect slot (seen in the factory "Empty" patches 85-99)


@cache
def lookup(effect_id: int) -> EffectDef:
    if effect_id == EMPTY_ID:
        return EffectDef(name="(empty)", params=())
    entry = _table().get(f"{effect_id:08x}")
    if entry is None:
        return EffectDef(
            name=f"0x{effect_id:08X}",
            params=tuple(ParamDef(f"P{i + 1}", (1 << w) - 1) for i, w in enumerate(EDTB_WIDTHS)),
            known=False,
        )
    return EffectDef(
        name=entry["name"],
        params=tuple(
            ParamDef(p["name"], p["max"], p.get("default"), tuple(p["values"]) if "values" in p else None)
            for p in entry["params"]
        ),
    )
