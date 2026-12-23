from pathlib import Path

import pytest

from sweetspot import codec
from sweetspot.effects import lookup
from sweetspot.patch import Patch, PatchError

FIX = Path(__file__).parent / "fixtures"


def raw(name: str) -> bytes:
    if name.endswith(".syx"):
        return codec.parse_patch_dump((FIX / name).read_bytes()).data
    return (FIX / name).read_bytes()


def test_decode_single_effect_patch():
    p = Patch(raw("current_64_12.syx"))
    assert p.name == "Quarry Engine"
    assert p.tempo == 120
    assert p.description.startswith("This invented sound")
    (fx,) = p.effects
    assert (fx.index, fx.enabled, fx.id, fx.name) == (0, True, 0x04000161, "POLLEX")
    assert fx.values()[:3] == [("Gain", 60, "60"), ("VOL", 45, "45"), ("Bass", 50, "50")]


def test_decode_six_effect_patch_ids_match_header():
    p = Patch(raw("slot-42.bin"))
    assert len(p.effects) == 6
    assert [e.id for e in p.effects] == p.header_effect_ids
    for e in p.effects:
        for pdef, v in zip(e.definition.params, e.params):
            assert 0 <= v <= pdef.max, (e.name, pdef.name, v)


def test_value_labels():
    p = Patch(raw("slot005_45.syx"))
    (fx,) = p.effects
    assert fx.name == "Delay"
    assert fx.values()[0] == ("Time", 284, fx.definition.params[0].label(284))


def test_unknown_effect_fallback():
    d = lookup(0x0FFFFFFF)
    assert d.name == "0x0FFFFFFF"
    assert [p.name for p in d.params][:2] == ["P1", "P2"]
    assert d.params[0].max == 4095 and d.params[5].max == 255


@pytest.mark.parametrize("name", ["slot-01.bin", "slot-27.bin", "slot-42.bin", "slot-85.bin"])
def test_raw_roundtrip_including_stale_tail(name):
    data = raw(name)
    assert Patch(data).raw == data


def test_rename_changes_only_name_fields():
    data = raw("slot-01.bin")
    new = Patch(data).renamed("My Funky Tone")
    assert new.name == "My Funky Tone"
    assert new.raw[26:36] == b"My Funky T"
    i = data.find(b"NAME") + 8
    changed = {k for k in range(848) if data[k] != new.raw[k]}
    assert changed <= set(range(26, 36)) | set(range(i, i + 28))
    assert new.raw[i + 28 : i + 32] == b"\0\0\0\0"


@pytest.mark.parametrize("bad", ["", "x" * 29, "naïve", "tab\there", "AC/DC", "Why?", "#1"])
def test_rename_rejects_invalid(bad):
    with pytest.raises(PatchError):
        Patch(raw("slot-01.bin")).renamed(bad)


def test_rejects_foreign_or_corrupt_data():
    data = bytearray(raw("slot-01.bin"))
    with pytest.raises(PatchError):
        Patch(bytes(data[:800]))
    data[16] = 0x01  # target byte
    with pytest.raises(PatchError):
        Patch(bytes(data))


def test_chunk_header_at_end_is_patch_error():
    data = bytearray(raw("slot-01.bin"))
    import struct
    struct.pack_into("<I", data, 4, 848)  # claim the whole buffer is PTCF
    data[840:844] = b"ZZZZ"  # a chunk id whose length field would run past the end
    with pytest.raises(PatchError):
        Patch(bytes(data))
