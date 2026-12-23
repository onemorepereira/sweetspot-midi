import json
import re
from collections import Counter
from pathlib import Path

from sweetspot.patch import Patch
from sweetspot.web import state

FIX = Path(__file__).parent / "fixtures"
ROOT = Path(__file__).resolve().parent.parent


def test_patch_json_has_labels_and_hides_hidden_params():
    raw = (FIX / "slot-27.bin").read_bytes()
    j = state.patch_json(raw)
    assert j["name"] == Patch(raw).name and 40 <= j["tempo"] <= 250
    assert j["effects"], "a factory patch has effects"
    for fx in j["effects"]:
        assert fx["known"] and isinstance(fx["id"], int)
        for prm in fx["params"]:
            assert not prm["name"].startswith("Hidden")
            assert 0 <= prm["value"] <= prm["max"] and prm["no"] >= 2
            if prm["labels"]:
                assert prm["label"] == prm["labels"][prm["value"]]


def test_empty_patch_has_no_effect_cards():
    j = state.patch_json((FIX / "slot-85.bin").read_bytes())
    assert j["name"] == "Empty" and j["effects"] == []


def test_library_rows_for_ok_unreadable_and_corrupt_slots():
    ok = state.library_entry(85, (FIX / "slot-85.bin").read_bytes())
    assert ok == {"slot": 85, "name": "Empty", "state": "ok", "empty": True}
    gone = state.library_entry(3, None, TimeoutError("no answer"))
    assert gone["state"] == "unreadable" and gone["name"] == "(unreadable)"
    bad = state.library_entry(4, b"PTCF garbage")
    assert bad["state"] == "corrupt" and bad["name"] == "(corrupt data)"
    assert state.patch_json(b"junk")["error"].startswith("Can't show this patch")


def test_graphic_eq_bands_are_bipolar_frequency_params():
    """app.js shows a graphic EQ's bands as faders when 3+ params are named like '1.6kHz' and run from '-x' to 'x'."""
    import re

    from sweetspot.effects import lookup

    band = re.compile(r"^\d+(\.\d+)?k?Hz$", re.IGNORECASE)
    geq = lookup(0x020000B0)
    bands = [p for p in geq.params if band.match(p.name.strip())]
    assert geq.name == "Gt GEQ 7" and len(bands) == 7
    assert all(p.labels and p.labels[0].strip().startswith("-") and len(p.labels) > 2 for p in bands)
    para = lookup(0x020000D0)  # a single band stays a knob
    assert para.name == "ParaEQ" and not [p for p in para.params if band.match(p.name.strip())]


def test_empty_is_by_content_not_name():
    """docs/chain AC13a: a patch merely named "Empty" isn't an Empty slot."""
    named = Patch((FIX / "slot-01.bin").read_bytes()).renamed("Empty").raw
    assert state.library_entry(3, named)["empty"] is False


def test_effect_catalog_lists_every_map_effect_with_hidden_flags():
    cat = state.effect_catalog()
    assert len(cat) == 106 and len({e["id"] for e in cat}) == 106
    geq = next(e for e in cat if e["name"] == "Gt GEQ 7")
    assert geq["category"] == "EQ" and [p["hidden"] for p in geq["params"]][-1] is True
    assert all(0 <= p["default"] <= p["max"] for e in cat for p in e["params"])


def test_effect_kinds_follow_the_hx_one():
    """docs/fx-categories: every effect has one kind, the counts the owner agreed, and the ones moved from Zoom's."""
    cat = state.effect_catalog()
    kinds = Counter(e["category"] for e in cat)
    assert kinds == {"Distortion": 18, "Dynamics": 8, "EQ": 3, "Modulation": 20, "Delay": 13, "Reverb": 8,
                     "Pitch/Synth": 5, "Filter": 5, "Looper": 1, "Amp": 22, "SFX": 3}
    of = {e["name"]: e["category"] for e in cat}
    assert {n: of[n] for n in ("Gt GEQ 7", "ParaEQ", "Aco.Sim")} == dict.fromkeys(("Gt GEQ 7", "ParaEQ", "Aco.Sim"), "EQ")
    assert {n for n, c in of.items() if c == "Pitch/Synth"} == {"Octaver", "PolyOct", "HPS", "PolyShift", "Sitar Sim"}
    assert (of["AutoPan"], of["LoopRoll"], of["AutoWah"], of["Detune"], of["GEMINOS"]) == (
        "Modulation", "Looper", "Filter", "Modulation", "Modulation")
    assert {n for n, c in of.items() if c == "SFX"} == {"Bomber", "LineSel", "BPM"}
    hx = json.loads((ROOT / "src/sweetspot/data/hxone_models.json").read_text(encoding="utf-8"))["categories"]
    order = [c["label"] for c in hx if c["label"] in kinds]  # the HX One's names, in its order, then the Zoom's own
    for page in ("web/ui/zoom/kinds.js", "src/sweetspot/web/static/editor.js"):
        listed = re.search(r"const CATS = (\[.*?\]);", (ROOT / page).read_text(encoding="utf-8"))
        assert listed and json.loads(listed[1]) == ["All", *order, "Amp", "SFX"], page


def test_every_effect_kind_has_a_colour_and_a_glyph_in_both_uis():
    keys = {e["category"].lower().split("/")[0] for e in state.effect_catalog()} | {"unknown"}
    static, web = ROOT / "src/sweetspot/web/static", ROOT / "web"
    paints = (web / "hx-paints.css").read_text(encoding="utf-8") + (web / "app.css").read_text(encoding="utf-8")
    for root, sheet in ((web, "base.css"), (static, "app.css")):
        css = (root / sheet).read_text(encoding="utf-8")
        for k in keys:
            coloured = f".cat-{k} {{ color:" in css if root == static else re.search(rf"\.cat-{k} ?\{{ ?--paint:", paints)
            assert coloured and css.count(f'url("img/hx/cat-{k}.svg")') == 2, (root, k)
            assert (root / f"img/hx/cat-{k}.svg").read_bytes() == (ROOT / f"web/img/hx/cat-{k}.svg").read_bytes(), k
