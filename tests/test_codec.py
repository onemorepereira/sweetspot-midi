from pathlib import Path

import pytest

from sweetspot import codec

FIX = Path(__file__).parent / "fixtures"


def load(name: str) -> bytes:
    return (FIX / name).read_bytes()


def test_pack_unpack_roundtrip_all_lengths():
    for n in range(40):
        data = bytes((i * 37 + 200) & 0xFF for i in range(n))
        packed = codec.pack7(data)
        assert all(b < 0x80 for b in packed)
        assert codec.unpack7(packed) == data


def test_current_patch_dump_decodes_and_crc_matches():
    msg = load("current_64_12.syx")
    patch = codec.parse_patch_dump(msg)
    assert len(patch.data) == 848
    assert patch.data[:4] == b"PTCF"
    assert patch.slot is None


def test_slot_dump_decodes_with_slot_echo():
    patch = codec.parse_patch_dump(load("slot005_45.syx"))
    assert patch.slot == 5
    assert patch.data[:4] == b"PTCF"


def test_reencode_matches_device_bytes_exactly():
    for name, enc in [
        ("current_64_12.syx", lambda d, s: codec.build_current_upload(d)),
        ("slot005_45.syx", lambda d, s: codec.build_slot_upload(s, d, per_bank=10)),
    ]:
        msg = load(name)
        patch = codec.parse_patch_dump(msg)
        # device dump and our upload share the same body after the command bytes
        ours = enc(patch.data, patch.slot)
        assert ours[-976:] == msg[-976:]


def test_bad_crc_rejected():
    msg = bytearray(load("current_64_12.syx"))
    msg[-3] ^= 0x01
    with pytest.raises(codec.CrcError):
        codec.parse_patch_dump(bytes(msg))


@pytest.mark.parametrize("msg", [
    bytes.fromhex("F0 52 00 6E 45 00 00 08 00 05 00 F7"),
    bytes.fromhex("F0 52 00 6E 64 12 01 F7"),
    bytes.fromhex("F0 52 00 6E F7"),
])
def test_truncated_dumps_raise_format_error(msg):
    with pytest.raises(codec.DumpFormatError):
        codec.parse_patch_dump(msg)
