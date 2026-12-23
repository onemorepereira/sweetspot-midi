"""Pedal data → JSON-safe dicts for the browser (design: `state` payload)."""

from __future__ import annotations

import json
from functools import cache
from importlib.resources import files
from typing import Any

from ..chain import EMPTY_CONTENT, category_of
from ..effects import EMPTY_ID, lookup
from ..patch import Patch, PatchError


def library_entry(slot: int, raw: bytes | None, error: Exception | None = None) -> dict[str, Any]:
    """One library row. raw=None with an error means the pedal didn't answer for this slot."""
    if raw is None:
        return {"slot": slot, "name": "(unreadable)", "state": "unreadable", "empty": False,
                "error": str(error) if error else ""}
    try:
        p = Patch(raw)
    except PatchError as e:
        return {"slot": slot, "name": "(corrupt data)", "state": "corrupt", "empty": False, "error": str(e)}
    # Empty means the factory Empty content, not the name (spec AC13a)
    return {"slot": slot, "name": p.name, "state": "ok", "empty": p.content == EMPTY_CONTENT}


def patch_json(raw: bytes) -> dict[str, Any]:
    """The playing patch: name, tempo and each effect with its visible parameters."""
    try:
        p = Patch(raw)
        effects = []
        for e in p.effects:
            if e.id == EMPTY_ID:
                continue
            d = e.definition
            params = []
            for i, (pdef, value) in enumerate(zip(d.params, e.params, strict=False)):
                if pdef.name.startswith("Hidden"):
                    continue
                params.append({"no": i + 2, "name": pdef.name, "value": value, "max": pdef.max,
                               "label": pdef.label(value), "labels": list(pdef.labels) if pdef.labels else None,
                               "known": d.known})
            effects.append({"index": e.index, "id": e.id, "name": e.name, "known": d.known,
                            "category": category_of(e.id), "enabled": e.enabled, "params": params})
        return {"name": p.name, "tempo": p.tempo, "effects": effects}
    except PatchError as e:
        return {"error": f"Can't show this patch: {e}"}


@cache
def effect_catalog() -> list[dict[str, Any]]:
    """Every MS-50G+ effect for the editor's picker (design: Data and contracts)."""
    table = json.loads(files("sweetspot.data").joinpath("effects_ms50gp.json").read_text())
    out = []
    for key in table:
        eid = int(key, 16)
        d = lookup(eid)
        out.append({"id": eid, "name": d.name, "category": category_of(eid),
                    "params": [{"name": p.name, "max": p.max, "default": p.default or 0,
                                "labels": list(p.labels) if p.labels else None,
                                "hidden": p.name.startswith("Hidden")} for p in d.params]})
    return out


def chain_names(raw: bytes) -> list[str]:
    """The effect names of a patch in order, for previews ([] for the empty chain)."""
    try:
        return [e.name for e in Patch(raw).effects if e.id != EMPTY_ID]
    except PatchError:
        return []
