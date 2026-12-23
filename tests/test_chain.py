"""Patch building (docs/chain/design.md S1; spec AC4, AC6a, AC7, AC13a, AC14, AC18)."""

import json
import time
from pathlib import Path

import pytest

from sweetspot import chain
from sweetspot.chain import (
    EMPTY_CONTENT,
    Draft,
    DraftFx,
    OutOfRange,
    build_patch,
    draft_from_patch,
    rule_problems,
)
from sweetspot.effects import EMPTY_ID, lookup
from sweetspot.ops import same_content, structural_problems
from sweetspot.patch import PATCH_SIZE, Patch, PatchError

FIX = Path(__file__).parent / "fixtures"
CORPUS = sorted((FIX / "corpus").glob("*.bin"))
TS_DRIVE, MS_1959, HALL, KRAMPUS, LINESEL, BPM = 0x03000030, 0x04000021, 0x09000060, 0x04000111, 0x07000F00, 0x07000FF0


def patches():
    return [Patch(f.read_bytes()) for f in CORPUS]


def empty_source():
    return Patch(EMPTY_CONTENT + bytes(PATCH_SIZE - len(EMPTY_CONTENT)))


def fx(effect_id, on=True, **over):
    d = lookup(effect_id)
    vals = [p.default or 0 for p in d.params]
    for k, v in over.items():
        vals[[p.name for p in d.params].index(k)] = v
    return DraftFx(id=effect_id, on=on, values=tuple(vals))


def test_corpus_is_93_distinct_patches():
    assert len(CORPUS) == 93
    contents = {Patch(f.read_bytes()).content for f in CORPUS}
    assert len(contents) == 93


def test_empty_constant_matches_corpus():
    empties = [p for p in patches() if p.name == "Empty" and p.header_effect_ids == [EMPTY_ID]]
    assert len(empties) == 1 and empties[0].content == EMPTY_CONTENT
    assert Patch((FIX / "slot-85.bin").read_bytes()).content == EMPTY_CONTENT  # a factory Empty slot
    assert chain.is_empty_form(empty_source()) and draft_from_patch(empty_source()) == Draft("Empty", ())


def test_every_edtb_entry_reencodes_exactly():
    n = 0
    for p in patches():
        off, _ = p.chunks[b"EDTB"]
        for e in p.effects:
            assert e.id == EMPTY_ID or lookup(e.id).known, f"unknown ID 0x{e.id:08X} in the corpus"
            raw = p.raw[off + 24 * e.index : off + 24 * e.index + 24]
            on, eid, vals = chain.decode_entry(raw)
            assert chain.encode_entry(on, eid, vals) == raw
            n += 1
    assert n > 200


def test_prm2_fields_match_corpus():
    """ADR-18: the slot fields follow from the IDs and the stored edit slot in every real patch."""
    for p in patches():
        off, n = p.chunks[b"PRM2"]
        prm2 = p.raw[off : off + n]
        assert chain.recompute_prm2(prm2, p.header_effect_ids) == prm2, p.name


def test_corpus_round_trip_known_path():
    """AC14: every patch, rebuilt from its own draft (known effects through id/values), is identical."""
    for p in patches():
        d = draft_from_patch(p)
        assert all(f.keep is None for f in d.effects), p.name  # no unknown effects in the corpus
        raw = build_patch(p, d)
        assert same_content(raw, p.raw), p.name
        assert raw == p.raw, p.name  # the stale tail is kept as well


def test_built_patches_pass_structural_checks_after_edits():
    for p in patches():
        d = draft_from_patch(p)
        if not d.effects or len(d.effects) == 6:
            continue
        ids = [f.id for f in d.effects]
        new = TS_DRIVE if not any(x == TS_DRIVE for x in ids) else HALL
        edited = Draft(d.name, (*d.effects, fx(new)))
        if rule_problems(p, edited):
            continue
        q = Patch(build_patch(p, edited))
        assert not structural_problems(q), (p.name, structural_problems(q))
        assert q.header_effect_ids == [*ids, new]
        assert q.description == p.description and q.tempo == p.tempo  # comments and tempo kept


def test_add_change_delete_and_reorder():
    src = empty_source()
    d = Draft("Sweetspot chain test", (fx(TS_DRIVE, Gain=70), fx(MS_1959), fx(HALL, on=False)))
    p = Patch(build_patch(src, d))
    assert [e.id for e in p.effects] == [TS_DRIVE, MS_1959, HALL] and p.name == "Sweetspot chain test"
    assert p.effects[0].params[0] == 70 and not p.effects[2].enabled
    assert chain.prm2_fields(p.raw[p.chunks[b"PRM2"][0]:])["preamp"] == 0b010
    # reorder: the amp moves first, its PRM2 bit moves with it
    d2 = Draft(d.name, (d.effects[1], d.effects[0], d.effects[2]))
    p2 = Patch(build_patch(p, d2))
    assert [e.id for e in p2.effects] == [MS_1959, TS_DRIVE, HALL]
    assert chain.prm2_fields(p2.raw[p2.chunks[b"PRM2"][0]:])["preamp"] == 0b001
    # change type at a position keeps position and on/off
    d3 = Draft(d.name, (d.effects[0], fx(KRAMPUS), d.effects[2]))
    assert [e.id for e in Patch(build_patch(p, d3)).effects] == [TS_DRIVE, KRAMPUS, HALL]
    # delete
    p4 = Patch(build_patch(p, Draft(d.name, (d.effects[0],))))
    assert [e.id for e in p4.effects] == [TS_DRIVE] and not structural_problems(p4)


def test_delete_last_gives_empty_form():
    """AC4 / AC13a: no effects is stored as the pedal's empty form, keeping name, comments and tempo."""
    src = next(p for p in patches() if p.description and len(p.effects) >= 2)
    p = Patch(build_patch(src, Draft(src.name, ())))
    off = p.chunks[b"EDTB"][0]
    assert p.header_effect_ids == [EMPTY_ID] and p.raw[off : off + 24] == chain.EMPTY_ENTRY
    assert p.name == src.name and p.description == src.description and p.tempo == src.tempo
    assert not structural_problems(p) and draft_from_patch(p) == Draft(src.name, ())


def test_keep_copies_bytes_and_toggles_only_on_off():
    src = next(p for p in patches() if len(p.effects) >= 3)
    d = Draft(src.name, (DraftFx(keep=2, on=not src.effects[2].enabled), DraftFx(keep=0, on=src.effects[0].enabled)))
    p = Patch(build_patch(src, d))
    off, soff = p.chunks[b"EDTB"][0], src.chunks[b"EDTB"][0]
    a, b = p.raw[off : off + 24], src.raw[soff + 48 : soff + 72]
    assert a[1:] == b[1:] and (a[0] ^ b[0]) == 1
    assert p.raw[off + 24 : off + 48] == src.raw[soff : soff + 24]


def test_out_of_range_value_refuses_editing():
    """AC6a."""
    p = next(p for p in patches() if p.effects and p.effects[0].id != EMPTY_ID)
    d = lookup(p.effects[0].id)
    raw = bytearray(p.raw)
    off = p.chunks[b"EDTB"][0]
    v = int.from_bytes(raw[off : off + 24], "little")
    v = (v & ~(0xFFF << 30)) | ((d.params[0].max + 1) << 30)
    raw[off : off + 24] = v.to_bytes(24, "little")
    with pytest.raises(OutOfRange) as e:
        draft_from_patch(Patch(bytes(raw)))
    assert d.name in str(e.value) and d.params[0].name in str(e.value)


def test_rule_cases():
    """AC7 / AC17: tests/fixtures/rule_cases.json is shared with the browser mirror (S5)."""
    cases = json.loads((FIX / "rule_cases.json").read_text())
    src = empty_source()
    for c in cases:
        effects = tuple(DraftFx(id=e["id"], on=e.get("on", True),
                                values=tuple(e["values"]) if "values" in e else fx(e["id"]).values)
                        if "id" in e else DraftFx(keep=e["keep"], on=e.get("on", True)) for e in c["effects"])
        got = rule_problems(src, Draft(c["name"], effects))
        assert [g.split(":")[0] if c.get("prefix") else g for g in got] == c["problems"], c["case"]


def test_rule_replace_only_amp_is_allowed():
    src = empty_source()
    assert not rule_problems(src, Draft("x", (fx(KRAMPUS),)))
    assert rule_problems(src, Draft("x", (fx(KRAMPUS), fx(MS_1959)))) == [
        "One amp per patch: KRAMPUS and MS 1959 are both in the chain."]
    assert "One LINE SELECTOR" in rule_problems(src, Draft("x", (fx(LINESEL), fx(LINESEL))))[0]
    assert "One BPM module" in rule_problems(src, Draft("x", (fx(BPM), fx(BPM))))[0]
    with pytest.raises(PatchError):
        build_patch(src, Draft("x", tuple(fx(TS_DRIVE) for _ in range(7))))


def test_build_speed():
    """AC18 (server half): building and validating stays far under 50 ms, even on a slow CI machine."""
    worst = 0.0
    for p in patches():
        d = draft_from_patch(p)
        t = time.perf_counter()
        build_patch(p, d)
        worst = max(worst, time.perf_counter() - t)
    assert worst < 0.05


def test_unknown_effect_is_kept_byte_for_byte():
    """AC17 keep path: an effect not in the map travels only as `keep`, moved and toggled, bytes unchanged."""
    src = next(p for p in patches() if len(p.effects) >= 2 and p.effects[1].id != EMPTY_ID)
    raw = bytearray(src.raw)
    unknown = 0x0B000010
    assert not lookup(unknown).known
    off = src.chunks[b"EDTB"][0] + 24
    v = int.from_bytes(raw[off : off + 24], "little")
    v = (v & ~(((1 << 29) - 1) << 1)) | (unknown << 1)
    raw[off : off + 24] = v.to_bytes(24, "little")
    raw[36 + 4 : 36 + 8] = unknown.to_bytes(4, "little")  # header ID of effect 2
    patched = Patch(bytes(raw))
    d = draft_from_patch(patched)
    assert d.effects[1] == DraftFx(keep=1, on=patched.effects[1].enabled)
    moved = Draft(d.name, (DraftFx(keep=1, on=not d.effects[1].on), d.effects[0]))
    q = Patch(build_patch(patched, moved))
    assert q.header_effect_ids[0] == unknown
    a, b = q.raw[q.chunks[b"EDTB"][0] : q.chunks[b"EDTB"][0] + 24], bytes(raw[off : off + 24])
    assert a[1:] == b[1:] and (a[0] ^ b[0]) == 1


def test_erase_bytes():
    raw = CORPUS[0].read_bytes()
    e = chain.erase_bytes(raw)
    p = Patch(e)
    assert p.content == EMPTY_CONTENT and e[len(EMPTY_CONTENT):] == raw[len(EMPTY_CONTENT):]
    assert not structural_problems(p)
    with pytest.raises(PatchError):
        chain.erase_bytes(raw[:100])


def test_built_layout_is_exact():
    """AC14: length = header + chunks, chunk order, header IDs = EDTB IDs, for every edit shape."""
    import struct
    src = empty_source()
    for effects in ((), (fx(TS_DRIVE),), (fx(TS_DRIVE), fx(MS_1959), fx(HALL)), tuple(fx(TS_DRIVE) for _ in range(6))):
        p = Patch(build_patch(src, Draft("Layout", effects)))
        n = len(p.header_effect_ids)
        assert p.length == 36 + 4 * n + sum(8 + p.chunks[c][1] for c in p.chunk_order)
        assert p.chunk_order == [b"TXJ1", b"TXE1", b"EDTB", b"PRM2", b"NAME"]
        assert p.header_effect_ids == [e.id for e in p.effects]
        assert struct.unpack_from("<I", p.raw, 12)[0] == n
