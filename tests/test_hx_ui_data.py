"""The HX One display data in hxone_models.json (docs/hxone-ui spec U1, U6; design R1, R11, R12, R22, R29,
R30, R33): every model's category, every parameter's human name and unit, the groups, and the seeded pairs."""

import json
import re
from pathlib import Path

import patch_factory
import pytest
from hx_fixtures import backup

from sweetspot.hxone import format as fmt
from sweetspot.hxone import record
from sweetspot.hxone.models import Models, pair_key

ROOT = Path(__file__).resolve().parent.parent
UI_MAP = json.loads((ROOT / "tools" / "hx_ui_map.json").read_text(encoding="utf-8"))
INTERNAL = re.compile(r"[A-Z][a-z]+[A-Z]{2}$|_|\d$")  # spec U6: names that look like internal keys
# U6 allowlist (R11): names that end in a digit because they are one of a numbered set the model shows together
# ("Delay 1", "Delay 2"), checked below, plus these single names.
ALLOWED = {"FM 3 to 1", "Heads 1-2", "Heads 3-4"}


@pytest.fixture(scope="module")
def m():
    return Models.load()


@pytest.fixture(scope="module")
def data(m):
    return m.data


def test_u1_every_model_has_exactly_one_category_with_art(data):
    cats = {c["key"]: c for c in data["categories"]}
    assert len(cats) == 12 and "unknown" in cats and "looper" in cats  # R12: 10 shown, Looper empty, unknown
    assert all(c["art"] == f"cat-{k}.svg" for k, c in cats.items())
    assert len(data["models"]) == 270
    for name, model in data["models"].items():
        assert model["category"] in cats and model["category"] not in ("unknown", "looper"), name
        listed = [c for c, names in UI_MAP["category_models"].items() if name in names]
        assert len(listed) <= 1, name
    used = {mo["category"] for mo in data["models"].values()}
    assert used == set(cats) - {"unknown", "looper"}
    assert data["models"]["UK Wah 846"]["category"] == "wah" and data["models"]["Autofilter"]["category"] == "filter"
    assert data["models"]["Volume Pedal"]["category"] == "volume"
    assert data["models"]["Analog Echo"]["category"] == "delay"  # a legacy model falls under its kind


def numbered_sets(params):
    """The names ending in a digit that share their stem with another such name of the same variant."""
    stems = {}
    for p in params:
        m = re.fullmatch(r"(.+) (\d)", p.ui_name)
        if m:
            stems.setdefault(m.group(1), set()).add(m.group(2))
    return {f"{stem} {d}" for stem, ds in stems.items() if len(ds) > 1 for d in ds}


def test_u6_no_displayed_name_looks_like_an_internal_key(m):
    """R29: over all models, not only the owner's presets' models."""
    bad = []
    for name in m.names:
        for v in m.variants(name):
            ok = numbered_sets(v.params) | ALLOWED
            bad += [f"{name}/{p.key}: {p.ui_name!r}" for p in v.params
                    if INTERNAL.search(p.ui_name) and p.ui_name not in ok]
            bad += [f"{name}/{p.key}: {p.ui_name!r}" for p in v.params if re.search(r"[a-z][A-Z]", p.ui_name)
                    and "kHz" not in p.ui_name]
    assert bad == []


def test_u6_covers_the_owner_presets_models(m):
    presets, _ = backup()
    seen = [v for v in (m.variant_for(record.parse(b).pair) for b in presets) if v is not None]
    assert len(seen) == 127  # every preset but 093 Dhyana Drive (no metadata)
    for v in seen:
        assert all(p.ui_name and p.ui_unit in fmt.UI_UNITS for p in v.params), v.model


def test_units(m):
    """R1: ui_unit from the unit rules, the known cases right, and the old unit tag kept."""
    units = {p.ui_unit for name in m.names for v in m.variants(name) for p in v.params}
    assert units <= set(fmt.UI_UNITS)
    hall = {p.key: p for p in m.variants("Dynamic Hall")[0].params}
    assert (hall["Predelay"].ui_unit, hall["Predelay"].unit) == ("time", "time_ms")
    assert (hall["Decay"].ui_unit, hall["Decay"].unit) == ("s", "time_sec_DynamicHall")
    spin = {p.key: p for p in m.variants("Spin Cycle")[0].params}
    assert [spin[k].ui_unit for k in ("Speed", "Mix", "Level", "SyncSelect1")] == ["hz", "pct", "db", "note"]
    # a variant without its sibling's tag takes the sibling's (Vintage Digital's Stereo variant has none)
    vd = {v.variant: {p.key: p for p in v.params} for v in m.variants("Vintage Digital")}
    assert vd["Stereo"]["Time"].ui_unit == vd["Mono"]["Time"].ui_unit == "time"
    assert vd["Stereo"]["BitDepth"].ui_name == "Bit depth"


def test_groups_are_runs_of_keys_and_qualified_names_are_unique(m, data):
    """R30: groups name parameter keys, cover each variant once in pedal order; R22: shown names are unique."""
    for name, model in data["models"].items():
        groups = model.get("groups", [])
        assert bool(groups) == (name in UI_MAP["groups"]), name
        for v in m.variants(name):
            keys = [p.key for p in v.params]
            if groups:
                assert [k for g in groups for k in g["keys"] if k in keys] == keys, name
            else:
                assert len(keys) <= 18, f"{name} has {len(keys)} parameters and no groups"
            shown = fmt.qualified_names([p.ui_name for p in v.params], keys, groups)
            assert len(set(shown)) == len(shown), name


def test_u13_hidden_parameters(m, data):
    """Only 4 OSC Generator's RiseTimeSwitch, in both variants: the owner read all its pages on the pedal (051). The
    flag is additive: the place, the default and the type of every parameter are as before."""
    hidden = [(name, v.variant, i, p.key) for name in m.names for v in m.variants(name)
              for i, p in enumerate(v.params) if p.hidden]
    assert hidden == [("4 OSC Generator", "Stereo", 21, "RiseTimeSwitch"), ("4 OSC Generator", "Mono", 16, "RiseTimeSwitch")]
    raw = [p for mo in data["models"].values() for v in mo["variants"] for p in v["params"]]
    assert sum("hidden" in p for p in raw) == 2 and all(p.get("hidden", True) is True for p in raw)
    shown = [p.ui_name for p in m.variants("4 OSC Generator")[0].params if not p.hidden]
    # the pedal's 21 names on pages 1-7, as the owner read them
    assert len(shown) == 21 and shown[16:] == ["Attack", "Decay", "Dry level", "Dry pan", "Level"]


def test_r33_pairs_matched_by_hand(m, data):
    """The 13 pairs whose preset didn't have its effect's name: none is a guess any more, and each one's entry types
    are its model's."""
    slots = {row["pair"]: (slot, row) for slot, row in enumerate(patch_factory.hx_pairs())}
    assert set(data["pair_src"]) == {k for k, (_, row) in slots.items() if "confidence" in row}
    assert {slots[k][0] for k, c in data["pair_confidence"].items() if c == "confirmed"} == {0, 7, 51}
    assert len(data["pair_confidence"]) == 13 and set(data["pair_confidence"].values()) == {"confirmed", "high"}
    presets, _ = backup()
    for key in data["pair_src"]:
        slot, row = slots[key]
        p = record.parse(presets[slot])
        v = m.variant_for(p.pair)
        assert v is not None and v.model == row["model"] != p.name and pair_key(p.pair) == key
        assert v.types == tuple(kind for kind, _ in p.entries), slot
