"""HX One record validation and build (docs/hxone spec AC8, AC14; design ADR-H5, C6)."""

import dataclasses
import math
import struct
import subprocess
import sys
from pathlib import Path

import pytest
from hx_fixtures import backup

from sweetspot.hxone import format as fmt
from sweetspot.hxone import models, record


@pytest.fixture(scope="module")
def m():
    return models.Models.load()


def edit(body, **at):
    """``body`` with bytes replaced: at={offset: bytes}."""
    b = bytearray(body)
    for off, data in at.items():
        o = int(off[1:])
        b[o : o + len(data)] = data
    return bytes(b)


def entry_off(i):
    return 24 + 8 * i


def with_value(body, i, packed):
    b = bytearray(body)
    b[entry_off(i) + 4 : entry_off(i) + 8] = packed
    return bytes(b)


def test_owner_file_passes_every_check(m):
    presets, globals_body = backup()
    assert [(n, record.validate(b, m)) for n, b in enumerate(presets) if record.validate(b, m)] == []
    assert record.validate_globals(globals_body) == []


@pytest.mark.parametrize(("slot", "index", "key", "value", "top"), [
    (24, 8, "Headroom", 12.012, 12),  # 70s Chorus
    (59, 4, "Level", 6.033, 6),  # 60s Bias Trem
    (72, 6, "Level", 6.033, 6),  # Mutant Filter
    (98, 4, "HighShelf", 3.0045, 3),  # 4-Voice Chorus
])
def test_genuine_values_over_their_max_pass_within_the_tolerance(m, slot, index, key, value, top):
    body = backup()[0][slot]
    p = record.parse(body)
    param = m.variant_for(p.pair).params[index]
    assert (param.key, param.max) == (key, top)
    assert p.entries[index][1] == pytest.approx(value, abs=1e-5)
    assert record.validate(body, m) == []
    span = param.max - param.min
    over = with_value(body, index, struct.pack("<f", param.max + 0.011 * span))
    problems = record.validate(over, m)
    assert len(problems) == 1 and problems[0].startswith(f"parameter {index + 1} is ")
    assert problems[0].endswith(f"outside {param.min:g} to {param.max:g}")
    edge = with_value(body, index, struct.pack("<f", param.max + 0.0099 * span))
    assert record.validate(edge, m) == []
    under = with_value(body, index, struct.pack("<f", param.min - 0.011 * span))
    assert "outside" in record.validate(under, m)[0]


def bad_cases():
    body = backup()[0][127]  # Spin Cycle: 8 entries, the 7th an int, the 8th a bool
    n = len(record.parse(body).entries)
    overlong = bytearray(body)
    for i in range(45):
        overlong[entry_off(i)] = record.FLOAT
        overlong[entry_off(i) + 4 : entry_off(i) + 8] = struct.pack("<f", 0.5)
    return {
        "truncated": (body[:-1], "1,440|1440"),
        "type byte": (edit(body, o24=b"\x07"), "type byte 7"),
        "NaN": (with_value(body, 0, struct.pack("<f", math.nan)), "finite"),
        "infinity": (with_value(body, 0, struct.pack("<f", math.inf)), "finite"),
        "bool 2": (with_value(body, n - 1, struct.pack("<I", 2)), "switch"),
        "overlong list": (bytes(overlong), "no end within 45"),
        "empty list": (edit(body, o24=b"\x00"), "empty"),
        "name byte": (edit(body, o1413=b"\x01"), "name"),
        "name 8-bit": (edit(body, o1412=b"\xe9"), "name"),
        "text after the name's end": (edit(body, o1425=b"\x00x"), "name"),
        "last byte": (edit(body, o1439=b"\x01"), "last byte"),
        "out of range": (with_value(body, 0, struct.pack("<f", 1000.0)), "outside"),
        "wrong types": (edit(body, **{f"o{entry_off(n - 1)}": b"\x03"}), "types don't match"),
    }


@pytest.mark.parametrize("case", list(bad_cases()))
def test_each_bad_case_is_refused(m, case):
    body, reason = bad_cases()[case]
    problems = record.validate(body, m)
    assert problems, case
    assert any(any(r in p for r in reason.split("|")) for p in problems), problems


def test_unknown_model_passes_on_structure_alone(m):
    body = edit(backup()[0][127], o16=struct.pack("<II", 7777, 1))
    assert m.variant_for((7777, 1)) is None
    out_of_range = with_value(body, 0, struct.pack("<f", 1000.0))
    assert record.validate(out_of_range, m) == []
    assert record.validate(with_value(body, 0, struct.pack("<f", math.nan)), m)
    assert record.validate(out_of_range, None) == []


def test_globals_validation():
    g = backup()[1]
    assert record.validate_globals(g[:-1])
    assert record.validate_globals(g[:-1] + b"\x01")


def changed(a, b):
    return {i for i, (x, y) in enumerate(zip(a, b, strict=True)) if x != y}


def allowed(n_entries, edited):
    ok = set(range(1412, 1428))
    for i in range(n_entries):
        ok |= {entry_off(i) + 1, entry_off(i) + 2, entry_off(i) + 3}
    for i in edited:
        ok |= set(range(entry_off(i) + 4, entry_off(i) + 8))
    return ok


def test_build_unchanged_is_identical():
    for body in backup()[0]:
        assert record.build(record.parse(body), body) == body


def test_build_writes_only_edited_values_the_name_and_zero_padding():
    base = backup()[0][127]
    # Stray padding, as the pedal left after a save (discovery.md): build writes zeros there.
    stray = edit(base, o25=b"\x22\x40", o33=b"\x01")
    p = record.parse(stray)
    entries = list(p.entries)
    entries[0] = (record.FLOAT, 1.0)
    entries[6] = (record.INT, entries[6][1] + 1)
    entries[7] = (record.BOOL, 1 - entries[7][1])
    out = record.build(dataclasses.replace(p, entries=tuple(entries), name="Spun"), stray)
    assert changed(stray, out) <= allowed(len(entries), {0, 6, 7})
    assert out[25:28] == b"\x00\x00\x00" and out[33:36] == b"\x00\x00\x00"
    q = record.parse(out)
    assert q.name == "Spun" and out[1412:1428] == b"Spun" + bytes(12)
    assert q.entries == tuple(entries)
    assert out[384:1412] == base[384:1412] and out[:24] == base[:24] and out[1428:] == base[1428:]


def test_build_refuses_model_changes_and_bad_names():
    base = backup()[0][127]
    p = record.parse(base)
    with pytest.raises(ValueError, match="model"):
        record.build(dataclasses.replace(p, pair=(1840, 438)), base)
    with pytest.raises(ValueError, match="model"):
        record.build(dataclasses.replace(p, entries=p.entries[:-1]), base)
    for name in ("", "x" * 17, "caf\u00e9", "tab\there"):
        with pytest.raises(ValueError, match="name"):
            record.build(dataclasses.replace(p, name=name), base)



def test_validate_refuses_a_preset_header_the_guard_would_refuse():
    presets, _ = backup()
    body = bytearray(presets[0])
    assert record.validate(bytes(body), None) == []
    body[4] = 2  # the header is 00 00 00 00 01 00 00 00 00 00 00 00 in every captured preset
    assert record.validate(bytes(body), None) == ["the preset's first 12 bytes aren't the HX One preset header"]


# ---- AC17: Expression/FLUX (spike S2) ---------------------------------------------------------------------
S2_BEFORE = Path(__file__).parent / "fixtures" / "hxone" / "expression" / "127-before.body"


def exp_off(k):
    return 512 + 20 * k


def test_s2_write_is_reproduced_byte_for_byte(m):
    """The S2 test write on the owner's pedal: preset 127 (Spin Cycle), entry 0 (Speed) = (1, 3, 0.5, 3, 5.0).
    The before body is the job's safety backup; the pedal showed the markers and FLUX swept 0.5-5.0 Hz."""
    before = S2_BEFORE.read_bytes()
    assert before == backup()[0][127]  # the owner's file holds the same Spin Cycle
    want = bytearray(before)
    want[exp_off(0) : exp_off(0) + 20] = struct.pack("<IIfIf", 1, 3, 0.5, 3, 5.0)
    after = record.set_expression(before, 0, True, 0.5, 5.0, m)
    assert after == bytes(want)
    assert [i for i in range(1440) if after[i] != before[i]] == [512, 523, 530, 531]
    assert record.validate(after, m) == []
    # and unassigning restores the metadata range: the before body again
    assert record.set_expression(after, 0, False, models=m) == before


def test_expression_reads_every_entry_as_stored():
    presets = backup()[0]
    spin = record.expression(presets[127])
    assert len(spin) == 8 and spin[0] == record.Assign(0, False, 0.0, 15.0)
    assert spin[3].assigned and spin[3].min == pytest.approx(0.7) and spin[3].max == 0.0  # Min > Max: reversed
    assert record.expression(record.parse(presets[15]))[0] == record.Assign(0, True, 0.0, 1.0)  # UK Wah
    # 096: a switch's entry with int types, flag 1: read faithfully as ints
    la = record.expression(presets[96])[2]
    assert la == record.Assign(2, True, 0, 1) and all(type(v) is int for v in (la.min, la.max))


def test_set_expression_writes_only_flag_min_and_max(m):
    base = backup()[0][127]
    after = record.set_expression(base, 5, True, -10.0, 3.0, m)  # Level, dB
    changed = {i for i in range(1440) if after[i] != base[i]}
    off = exp_off(5)
    assert changed and changed <= set(range(off, off + 4)) | set(range(off + 8, off + 12)) | set(range(off + 16, off + 20))
    assert record.expression(after)[5] == record.Assign(5, True, -10.0, 3.0)
    # a bound not given keeps the stored one; an int parameter stores int32
    one = record.set_expression(base, 5, True, None, 2.0, m)
    assert record.expression(one)[5] == record.Assign(5, True, -60.0, 2.0)
    ints = record.set_expression(base, 6, True, 3, 9, m)  # SyncSelect1
    assert struct.unpack_from("<IIiIi", ints, exp_off(6)) == (1, 2, 3, 2, 9)


def test_unassign_without_metadata_keeps_the_stored_range(m):
    base = backup()[0][127]
    on = record.set_expression(base, 1, True, 0.1, 0.9, m)
    off = record.set_expression(on, 1, False)  # no models: the stored Min/Max stay
    assert struct.unpack_from("<IIfIf", off, exp_off(1)) == (0, 3, pytest.approx(0.1), 3, pytest.approx(0.9))
    meta = record.set_expression(on, 1, False, models=m)  # Frequency: back to its range, 0-1
    assert struct.unpack_from("<IIfIf", meta, exp_off(1)) == (0, 3, 0.0, 3, 1.0)


def test_set_expression_refusals(m):
    base = backup()[0][127]
    with pytest.raises(ValueError, match="switch"):
        record.set_expression(base, 7, True, 0, 1, m)  # TempoSync1, a bool
    with pytest.raises(ValueError, match="parameters 1-8"):
        record.set_expression(base, 8, True, 0, 1, m)
    with pytest.raises(ValueError, match="finite"):
        record.set_expression(base, 0, True, math.nan, 1.0, m)
    with pytest.raises(ValueError, match="whole"):
        record.set_expression(base, 6, True, 1.5, 9, m)
    odd = edit(base, **{f"o{exp_off(0) + 4}": struct.pack("<I", 2)})
    with pytest.raises(ValueError, match="types 2/3"):
        record.set_expression(odd, 0, True, 0.5, 5.0, m)


@pytest.mark.parametrize("case", [
    ("flag", lambda b: edit(b, **{f"o{exp_off(0)}": struct.pack("<I", 2)}), "expression flag is 2"),
    ("type", lambda b: edit(b, **{f"o{exp_off(0) + 12}": struct.pack("<I", 2)}), "has types 3/2, not 3"),
    ("min out", lambda b: edit(b, **{f"o{exp_off(0)}": struct.pack("<IIfIf", 1, 3, -1.0, 3, 5.0)}),
     "expression Min is -1"),
    ("max out", lambda b: edit(b, **{f"o{exp_off(0)}": struct.pack("<IIfIf", 1, 3, 0.5, 3, 16.0)}),
     "expression Max is 16"),
    ("nan", lambda b: edit(b, **{f"o{exp_off(0)}": struct.pack("<IIfIf", 1, 3, math.nan, 3, 5.0)}),
     "expression Min is nan"),
], ids=lambda c: c[0] if isinstance(c, tuple) else None)
def test_validate_refuses_bad_expression_entries(m, case):
    _, make, why = case
    problems = record.validate(make(backup()[0][127]), m)
    assert any(why in p for p in problems), problems


def test_validate_expression_tolerance_and_unassigned_entries(m):
    base = backup()[0][127]
    # within 1% of the range (Speed 0-15: 0.15) passes; an unassigned entry's values aren't range-checked
    ok = edit(base, **{f"o{exp_off(0)}": struct.pack("<IIfIf", 1, 3, -0.1, 3, 15.1)})
    assert record.validate(ok, m) == []
    unassigned = edit(base, **{f"o{exp_off(0)}": struct.pack("<IIfIf", 0, 3, -99.0, 3, 99.0)})
    assert record.validate(unassigned, m) == []
    # unknown model: structure only
    assert record.validate(edit(base, **{f"o{exp_off(0)}": struct.pack("<I", 7)}), None) == []


# ---- AC15: model change (spike S1, two rounds on the owner's pedal) ----------------------------------------
MC = Path(__file__).parent / "fixtures" / "hxone" / "model_change"
# (fixture, model after, variant): every model change saved on the pedal. 101 is Shimmer -> Double Tank -> Shimmer.
MODEL_CHANGES = [("127", "Comet Trails", None), ("101", "Shimmer", "Stereo"), ("114", "Nonlinear", "Stereo"),
                 ("111", "Trinity Chorus", None), ("014", "Boctaver", "Stereo")]
NAME = range(1412, 1428)
SAVE_VIEW = 1432  # set by the pedal's save view with the name it offers, not by the model change (see below)


def mc(tag):
    return (MC / f"{tag}-before.body").read_bytes(), (MC / f"{tag}-after.body").read_bytes()


def mc_allowed(off):
    """The bytes the pedal's own save may set that a model change doesn't: entry padding, the name and 1432."""
    return (24 <= off < 384 and (off - 24) % 8 in (1, 2, 3)) or off in NAME or off == SAVE_VIEW


@pytest.mark.parametrize("tag,model,variant", MODEL_CHANGES, ids=[t for t, _, _ in MODEL_CHANGES])
def test_model_change_reproduces_the_pedals_save(m, tag, model, variant):
    before, after = mc(tag)
    pair = record.parse(after).pair
    v = m.variant_for(pair)
    assert (v.model, v.variant) == (model, variant)
    assert m.pair_of(model) == pair
    built = record.change_model(before, pair, v)
    assert [o for o in range(1440) if built[o] != after[o] and not mc_allowed(o)] == []
    assert built[1412:1440] == before[1412:1440]  # the name and 1432 are the base's
    assert record.validate(built, m) == []


def test_model_change_127_is_exact_with_no_exception(m):
    """Spin Cycle -> Comet Trails, saved under its own name: every byte."""
    before, after = mc("127")
    pair = record.parse(after).pair
    assert record.change_model(before, pair, m.variant_for(pair)) == after


def test_1432_follows_the_save_view_not_the_model():
    """1432 after each save equals 1432 of the preset whose name the save view offered (the last one saved): a
    plain save (A) keeps it; the changes to Trinity Chorus and Boctaver, saved as "Spin Cycle", took Spin Cycle's 8
    (not the new models' factory 8 and 4); saved as "Double Tank", 101 took Double Tank's 0."""
    plain_before, plain_after = mc("127-save")
    assert plain_before[SAVE_VIEW] == plain_after[SAVE_VIEW] == 8
    assert [o for o in range(1440) if plain_before[o] != plain_after[o]] == [28, 29, 30, 31]  # Speed, after FLUX
    presets, _ = backup()
    spin = presets[127][SAVE_VIEW]
    for tag in ("111", "014"):
        before, after = mc(tag)
        assert record.parse(after).name == "Spin Cycle" and after[SAVE_VIEW] == spin != before[SAVE_VIEW]
    assert record.parse(mc("101")[1]).name == "Double Tank" and mc("101")[1][SAVE_VIEW] == presets[123][SAVE_VIEW]


FLUX_RESET = {"on_ms": 1000, "on_curve": 5, "on_sync": 0, "on_beat": 33,
              "off_ms": 1000, "off_curve": 5, "off_sync": 0, "off_beat": 33}
FLUX_KEPT = [o for o in range(384, 512) if o // 4 * 4 not in {off for off, _, _ in record.FLUX_FIELDS.values()}]


@pytest.mark.parametrize("slot, model", [(69, "Boctaver"), (12, "Comet Trails")])
def test_model_change_resets_the_flux_settings(m, slot, model):
    """The bases that use beats (docs/hxone-ui design "What a model change
    does to the FLUX settings"): the owner changed 069 on the pedal and read 1.000 s and straight for both."""
    base = backup()[0][slot]
    odd = bytearray(base)
    for off in (420, 440, 472, 500):  # whatever these hold is kept
        odd[off : off + 4] = struct.pack("<I", 7)
    pair = m.pair_of(model)
    for body in (base, bytes(odd)):
        out = record.change_model(body, pair, m.variant_for(pair))
        assert record.flux(out) == FLUX_RESET != record.flux(body)
        assert all(out[o] == body[o] for o in FLUX_KEPT)
    assert fmt.flux_lines(record.flux(out)) == ["FLUX on: time 1.0 s, curve Linear", "FLUX off: time 1.0 s, curve Linear"]


def test_model_change_on_an_unfamiliar_flux_layout_writes_the_same_words(m):
    """All eight values or none would be a second rule: they are written, the type words are kept, so the preset stays
    marked as laid out otherwise."""
    base = bytearray(backup()[0][69])
    base[440] = 2
    pair = m.pair_of("Boctaver")
    out = record.change_model(bytes(base), pair, m.variant_for(pair))
    assert record.flux(out) == FLUX_RESET and all(out[o] == base[o] for o in FLUX_KEPT)
    assert not record.flux_editable(out) and record.validate(out, m) == []


def test_model_change_rule_parts(m):
    """Unit by unit, on a body with assignments and odd settings: a shrinking list, then a growing one."""
    base = backup()[0][14]  # 3 OSC Synth, 43 parameters; 428/460 = 200
    base = record.set_expression(base, 0, True, None, None, m)
    boct = m.variant_for(m.pair_of("Boctaver"))
    out = record.change_model(base, m.pair_of("Boctaver"), boct)
    assert struct.unpack_from("<II", out, 16) == m.pair_of("Boctaver")
    assert record.parse(out).entries == tuple((p.type, pytest.approx(p.default)) for p in boct.params)
    assert out[24 + 8 * 3 : 384] == bytes(384 - 48)  # end of list, then zeros over the old 40 entries
    assert record.flux(out) == FLUX_RESET
    assert all(out[o] == base[o] for o in FLUX_KEPT)
    assert all(not a.assigned for a in record.expression(out))
    assert [(a.min, a.max) for a in record.expression(out)] == [(p.min, p.max) for p in boct.params]
    assert out[512 + 20 * 3 : 1412] == bytes(1412 - 572)
    assert out[:16] == base[:16] and out[1412:] == base[1412:]
    nl = m.variant_for(m.pair_of("Nonlinear"))
    grown = record.change_model(out, m.pair_of("Nonlinear"), nl)
    assert len(record.parse(grown).entries) == 19 and record.validate(grown, m) == []
    assert record.parse(grown).entries[16] == (3, pytest.approx(0.784662))  # Width: the pedal's default


def test_model_change_refusals(m):
    v = m.variant_for(m.pair_of("Boctaver"))
    with pytest.raises(ValueError, match="1440"):
        record.change_model(b"\x00" * 10, (1, 2), v)
    with pytest.raises(ValueError, match="parameters"):
        record.change_model(backup()[0][0], (1, 2), dataclasses.replace(v, params=v.params * 15))


# ---- the FLUX ramps (docs/hxone-ui U10, U11; design "FLUX ramp settings") ------------------------------------
def test_flux_vectors_are_current():
    root = Path(__file__).resolve().parent.parent
    r = subprocess.run([sys.executable, str(root / "tools" / "gen_vectors.py"), "--hx-flux", "--check"], check=False,
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr


def test_flux_reads_what_the_owner_read_on_the_pedal():
    """051, 069 and 009 as on the pedal's screen (design, "Read on the pedal by the owner")."""
    presets = backup()[0]
    assert fmt.flux_lines(record.flux(presets[51])) == ["FLUX on: time 8 Beats, curve Linear", "FLUX off: time 8 Beats, curve Linear"]
    assert fmt.flux_lines(record.flux(presets[69])) == ["FLUX on: time 4 Beats, curve Slow 1", "FLUX off: time 4 Beats, curve Slow 2"]
    assert fmt.flux_lines(record.flux(presets[9])) == ["FLUX on: time 1/8, curve Linear", "FLUX off: time 4 Beats, curve Linear"]


def test_flux_beat_lengths_are_the_sync_list_of_the_model_data(m):
    sync = next(p for p in m.variants("Spin Cycle")[0].params if p.unit == "sync_note")
    assert fmt.BEATS[:29] == tuple(f"{32 - c} Beats" for c in range(29)) and fmt.BEATS[29:] == sync.labels[1:]
    for f, (_, top, _) in record.FLUX_FIELDS.items():
        p = fmt.FLUX_PARAMS[f]
        assert (p.min, p.max) == (0, top) and (p.labels is None or len(p.labels) == top + 1), f


def test_flux_defaults_are_what_a_model_change_writes(m):
    changed = record.flux((S2_BEFORE.parent.parent / "model_change" / "111-after.body").read_bytes())
    stored = {off: v for off, v in record.MODEL_CHANGE_SETTINGS}
    for f in record.FLUX_FIELDS:
        assert fmt.FLUX_PARAMS[f].default == stored[record.FLUX_FIELDS[f][0]] == changed[f]


def test_flux_set_to_the_same_values_is_identical_for_every_preset():
    for n, body in enumerate(backup()[0]):
        assert record.flux_editable(body), n
        assert record.set_flux(body, record.flux(body)) == body, n


def test_each_flux_edit_changes_only_its_own_bytes(m):
    for n, body in enumerate(backup()[0]):
        for f, (off, top, _) in record.FLUX_FIELDS.items():
            was = record.flux(body)
            value = top if was[f] != top else 0
            out = record.set_flux(body, {f: value})
            assert out[:off] == body[:off] and out[off + 4 :] == body[off + 4 :], (n, f)
            assert record.flux(out) == {**was, f: value}, (n, f)
            assert record.validate(out, m) == [], (n, f)


def test_odd_stored_flux_values_still_validate_and_are_kept(m):
    """A preset with values outside the known range reads, restores and saves: only an edit is checked."""
    body = bytearray(backup()[0][9])
    for off, _, _ in record.FLUX_FIELDS.values():
        body[off : off + 4] = b"\xff\xff\xff\xff"
    odd = bytes(body)
    assert record.validate(odd, m) == []
    assert set(record.flux(odd).values()) == {0xFFFFFFFF}
    p = record.parse(odd)
    out = record.build(dataclasses.replace(p, name="Other"), odd)
    assert out[384:512] == odd[384:512]
    out = record.set_flux(odd, {"off_curve": 3})
    assert changed(odd, out) == {468, 469, 470, 471}
    assert fmt.flux_lines(record.flux(out))[1] == "FLUX off: time in unknown unit raw 4294967295, curve Slow 2"


def test_flux_refuses_a_body_laid_out_otherwise():
    body = backup()[0][9]
    for off, kind in record.FLUX_TYPES:
        for word in (kind + 1, kind + 256):
            other = edit(body, **{f"o{off}": struct.pack("<I", word)})
            assert not record.flux_editable(other)
            with pytest.raises(ValueError, match="laid out"):
                record.set_flux(other, {"on_curve": 4})
    with pytest.raises(ValueError, match="1440"):
        record.set_flux(body[:-1], {"on_curve": 4})
    for bad in (math.nan, math.inf, 5.0, "4", None, True, -1, 11):
        with pytest.raises(ValueError, match="On curve must be a whole number from 0 to 10"):
            record.set_flux(body, {"on_curve": bad})
