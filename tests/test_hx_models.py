"""HX One model data and learned pairs (docs/hxone spec AC12, AC16; design ADR-H7, ADR-H8, C10)."""

import json
import struct
import subprocess
import sys
from pathlib import Path

import pytest
from hx_fixtures import backup, records_read, rev_f_models

from sweetspot.hxone import codec, models, record

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def m():
    return models.Models.load()


def body_for(variant, pair, name, values=None):
    """A preset body using a model: the pair, its parameters at their defaults (or `values`), and the name."""
    b = bytearray(1440)
    b[16:24] = struct.pack("<II", *pair)
    for i, p in enumerate(variant.params):
        v = p.default if values is None else values[i]
        off = 24 + 8 * i
        b[off] = p.type
        b[off + 4 : off + 8] = struct.pack("<f", v) if p.type == record.FLOAT else struct.pack("<i", int(v))
    b[1412 : 1412 + len(name)] = name.encode()
    return bytes(b)


def test_generated_data_is_current():
    out = subprocess.run([sys.executable, str(ROOT / "tools" / "gen_hx_models.py"), "--check"],
                         check=False, capture_output=True, text=True)
    assert out.returncode == 0, out.stdout + out.stderr


def test_every_owner_preset_with_metadata_has_its_models_types_in_order(m):
    presets, _ = backup()
    checked = 0
    for slot, body in enumerate(presets):
        p = record.parse(body)
        v = m.variant_for(p.pair)
        if v is None:
            continue
        key = models.pair_key(p.pair)
        seeded = m.data["pair_src"].get(key) == "seed"
        assert (v.model != p.name) if seeded else (v.model == p.name), slot
        assert v.types == tuple(kind for kind, _ in p.entries), slot
        checked += 1
    # Exact name equality seeds 114 pairs; 13 of the other 14 presets (custom names, design C10) are seeded by hand
    # (docs/hxone-ui R33). 093 Dhyana Drive has no metadata.
    assert checked == len(m.data["pairs"]) == 127
    assert len(m.data["pair_src"]) == 13


def test_pair_table_is_one_to_one(m):
    pairs = m.data["pairs"]
    assert len(set(pairs.values())) == len(pairs)
    assert all(m.pair_of(name) == models.parse_pair_key(key) for key, name in pairs.items())


def test_shipped_pairs_of_the_capture_models(m):
    assert m.variant_for((1843, 445)).model == "Spin Cycle"
    assert m.variant_for((1840, 438)).model == "Comet Trails"
    assert m.pair_of("UK Wah 846") == (80, 282)
    assert m.variant_for((80, 282)).variant == "Stereo"


def test_comet_trails_defaults_equal_what_the_pedal_loaded():
    """Preset 127 after the model change (capture model127): Comet Trails at its defaults."""
    after = {n: codec.join_record(c) for n, c in records_read("model127")}[127]
    p = record.parse(after)
    v = models.Models.load().variant_for(p.pair)
    assert v.model == "Comet Trails"
    assert [kind for kind, _ in p.entries] == list(v.types)
    for (kind, value), param in zip(p.entries, v.params, strict=True):
        assert value == pytest.approx(param.default, abs=1e-6), param.key


def test_coverage_report_over_the_rev_f_list(m):
    listed = rev_f_models()
    assert len(listed) == 274
    coverage = m.data["coverage"]
    assert [(c["model"], c["section"]) for c in coverage] == [(name, section) for name, _, section in listed]
    missing = []
    for c in coverage:
        if c["key"] is None:
            assert c["reason"], c
            missing.append(c["model"])
        else:
            assert m.variants(c["key"]), c
            assert c["src"] == "helixgen"
    report = "\n".join(f"{c['model']}: {c['reason']}" for c in coverage if c["key"] is None)
    print(f"\nRev F models without metadata ({len(missing)} of {len(listed)}):\n{report}")
    assert sorted(missing) == ["Dhyana Drive", "Low and High Cut", "Low/High Shelf", "Simple EQ"]


@pytest.mark.parametrize("name", ["Spin Cycle", "Comet Trails", "Adriatic Delay", "UK Wah 846", "Stereo Width",
                                  "Volume Pedal", "Stereo Imager", "Gain", "Pan", "Ping Pong", "Ping Pong (Legacy)"])
def test_spot_models_have_metadata(m, name):
    assert m.variants(name)


def test_labels_cover_min_to_max_and_sources_are_marked(m):
    for name in m.names:
        for v in m.variants(name):
            for p in v.params:
                if p.labels is not None:
                    assert p.type in (record.INT, record.BOOL)
                    assert len(p.labels) == int(p.max) - int(p.min) + 1, (name, p.key)
                srcs = {p.src} if isinstance(p.src, str) else set(p.src.values())
                assert srcs <= {"helixgen", "factory", "own"}
    sync = m.variants("Comet Trails")[0].params[6]
    assert (sync.key, sync.min, sync.max, sync.labels[0], sync.labels[-1]) == ("SyncSelect1", 1, 19, "1/1", "1/64 Triplet")


def test_learn_conflicts_and_types(tmp_path):
    path = tmp_path / "hxone-models.json"
    m = models.Models.load(path)
    kinky = m.variants("Kinky Comp")[0]
    assert m.pair_of("Kinky Comp") is None
    assert m.learn(body_for(kinky, (9001, 7), "Kinky Comp"))
    assert m.variant_for((9001, 7)) == kinky
    assert json.loads(path.read_text())["pairs"] == {"9001/7": "Kinky Comp"}
    assert models.Models.load(path).variant_for((9001, 7)) == kinky
    assert not m.learn(body_for(kinky, (9001, 7), "Kinky Comp"))  # already known
    assert not m.learn(body_for(kinky, (9002, 7), "Kinky Comp"))  # the model already holds a pair
    assert not m.learn(body_for(kinky, (1843, 445), "Kinky Comp"))  # the pair is Spin Cycle's
    assert m.variant_for((1843, 445)).model == "Spin Cycle"
    tilt = m.variants("Tilt")[0]
    assert not m.learn(body_for(kinky, (9003, 7), "Tilt"))  # wrong types for Tilt
    assert not m.learn(body_for(tilt, (9004, 7), "My Tilt"))  # not a model name
    assert not m.learn(b"short")
    assert m.learn(body_for(tilt, (9005, 7), "Tilt"))
    assert set(m.export()["pairs"]) == {"9001/7", "9005/7"}


def test_name_pair_by_hand():
    m = models.Models.load()
    tilt = m.variants("Tilt")[0]
    body = body_for(tilt, (9100, 1), "My EQ")
    with pytest.raises(models.ModelsError, match="no metadata"):
        m.name_pair((9100, 1), "Dhyana Drive", body)
    with pytest.raises(models.ModelsError, match="uses pair"):
        m.name_pair((9100, 2), "Tilt", body)
    with pytest.raises(models.ModelsError, match="types"):
        m.name_pair((9100, 1), "Kinky Comp", body)
    with pytest.raises(models.ModelsError, match="already"):
        m.name_pair((9100, 1), "Comet Trails", body)
    assert m.name_pair((9100, 1), "Tilt", body) == tilt
    with pytest.raises(models.ModelsError, match="already"):
        m.name_pair((9100, 1), "Tilt", body)


def test_import_of_a_crafted_file_keeps_only_valid_entries():
    m = models.Models.load()
    assert m.import_("nope") == ["not a v1 learned-models file: nothing imported"]
    assert m.import_({"v": 2, "pairs": {}})
    assert m.import_({"v": 1, "pairs": []})
    stereo_differs = next(n for n in m.names if len({v.types for v in m.variants(n)}) > 1 and m.pair_of(n) is None)
    doc = {"v": 1, "pairs": {
        "9200/1": "Kinky Comp",  # valid: Mono and Stereo types are equal
        "abc": "Tilt", "1/2/3": "Tilt", "99999999999/1": "Tilt", "-1/2": "Tilt",
        "9200/2": "<script>",  # not a model
        "1843/445": "Tilt",  # the pair is shipped (Spin Cycle)
        "9200/3": "Comet Trails",  # the model already holds a pair
        "9200/4": stereo_differs,  # variant unknown
        "9200/5": "Tilt",
        "9200/6": "Bitcrusher",
        "9200/7": 5,
    }, "pair_variants": {"9200/5": "Quad", "9200/6": None if m.variants("Bitcrusher")[0].variant is None else "Mono"}}
    dropped = m.import_(doc)
    assert m.variant_for((9200, 1)).model == "Kinky Comp"
    assert m.variant_for((9200, 6)).model == "Bitcrusher"
    assert m.variant_for((1843, 445)).model == "Spin Cycle"
    assert len(dropped) == 10
    for key in ("abc", "1/2/3", "99999999999/1", "-1/2", "9200/2", "1843/445", "9200/3", "9200/4", "9200/5", "9200/7"):
        assert any(d.startswith(repr(key)) for d in dropped), key


def test_load_validates_the_learned_file(tmp_path, caplog):
    path = tmp_path / "hxone-models.json"
    path.write_text("{not json")
    m = models.Models.load(path)
    assert len(m.dropped) == 1 and "unreadable" in m.dropped[0]
    assert m.learned() == {}
    path.write_text(json.dumps({"v": 1, "pairs": {"9300/1": "Kinky Comp", "1840/438": "Tilt"}}))
    m = models.Models.load(path)
    assert m.variant_for((9300, 1)).model == "Kinky Comp"
    assert m.variant_for((1840, 438)).model == "Comet Trails"
    assert len(m.dropped) == 1 and "already 'Comet Trails'" in m.dropped[0]
    assert "dropped" in caplog.text


def test_default_learned_path_follows_xdg(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    assert models.default_learned_path() == tmp_path / "sweetspot" / "hxone-models.json"


def test_the_owners_name_wins_over_a_seeded_pair(tmp_path):
    """docs/hxone-ui R33: a seed is a guess; only a pair named by the owner replaces it."""
    path = tmp_path / "hxone-models.json"
    # the three the owner confirmed on the pedal (U13); as they were, a guess's confidence is still read
    confirmed = models.Models.load()
    assert [confirmed.seed_confidence(p) for p in ((488, 389), (1567, 630), (2021, 373))] == ["confirmed"] * 3
    data = models.shipped()
    data["pair_confidence"].update({"488/389": "low", "1567/630": "medium"})
    assert [models.Models(data).seed_confidence(p) for p in ((488, 389), (1567, 630))] == ["low", "medium"]
    m = models.Models.load(path)
    dove, ratatouille, barberpole = (2258, 749), (804, 622), (1355, 457)
    assert m.seed_confidence(dove) == "high"
    assert m.seed_confidence((1843, 445)) is None  # learned from an exact name: not a seed
    tilt = m.variants("Tilt")[0]
    # reading a preset named after a model never overrides a seed
    assert not m.learn(body_for(tilt, dove, "Tilt"))
    assert m.variant_for(dove).model == "Dark Dove Fuzz"
    # wrong types are still refused, and leave the seed
    with pytest.raises(models.ModelsError, match="types"):
        m.name_pair(dove, "Kinky Comp", body_for(tilt, dove, "Night Heron"))
    assert m.variant_for(dove).model == "Dark Dove Fuzz" and m.seed_confidence(dove) == "high"
    # another pair's seeded model, named for this pair: both seeds give way, so the table stays one-to-one
    assert m.name_pair(dove, "Ratatouille Dist", body_for(tilt, dove, "Night Heron")).model == "Ratatouille Dist"
    assert m.variant_for(dove).model == "Ratatouille Dist" and m.pair_of("Ratatouille Dist") == dove
    assert m.variant_for(ratatouille) is None and m.seed_confidence(dove) is None and m.pair_of("Dark Dove Fuzz") is None
    # an exact-name pair and the owner's own names still can't be replaced
    with pytest.raises(models.ModelsError, match="already"):
        m.name_pair(dove, "Tilt", body_for(tilt, dove, "Night Heron"))
    with pytest.raises(models.ModelsError, match="already"):
        m.name_pair((80, 282), "Tilt", body_for(tilt, (80, 282), "UK Wah 846"))
    # naming the seeded model itself confirms it
    pole = m.variants("Barberpole")[0]
    m.name_pair(barberpole, "Barberpole", body_for(pole, barberpole, "Candy Stripe"))
    assert m.seed_confidence(barberpole) is None
    assert m.export()["pairs"] == {"1355/457": "Barberpole", "2258/749": "Ratatouille Dist"}
    # kept: loaded again, and through an export and import
    again, other = models.Models.load(path), models.Models.load()
    assert other.import_(m.export()) == []
    for x in (again, other):
        assert x.dropped == [] and x.export() == m.export()
        assert x.variant_for(dove).model == "Ratatouille Dist" and x.variant_for(ratatouille) is None


def test_models_learned_under_the_old_name_are_kept(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    old, new = models.old_learned_path(), models.default_learned_path()
    assert old == tmp_path / "ms50gp" / "hxone-models.json"
    old.parent.mkdir()
    text = json.dumps({"v": 1, "pairs": {"9300/1": "Kinky Comp"}})
    old.write_text(text)
    m = models.Models.load(new, old)
    assert m.variant_for((9300, 1)).model == "Kinky Comp" and m.learned_path == new and not new.exists()
    new.parent.mkdir()
    new.write_text(json.dumps({"v": 1, "pairs": {}}))
    assert models.Models.load(new, old).learned() == {}  # its own file wins
    assert old.read_text() == text
