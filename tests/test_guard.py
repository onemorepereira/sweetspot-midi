from pathlib import Path

import pytest

from sweetspot import codec
from sweetspot.guard import UnsafeMessage, check

FIX = Path(__file__).parent / "fixtures"
Z = "F0 52 00 6E "


def h(s: str) -> bytes:
    return bytes.fromhex(s.replace(" ", ""))


SAFE = [
    "F0 7E 7F 06 01 F7",
    Z + "44 F7",
    Z + "33 F7",
    Z + "50 F7",
    Z + "64 13 F7",
    Z + "46 00 00 00 00 05 00 F7",
    Z + "46 00 00 09 00 09 00 F7",
    Z + "64 0B F7",
    Z + "64 0C F7",
    Z + "64 20 00 00 02 32 00 00 00 00 F7",  # slot 0, first knob = 50
    Z + "64 20 00 05 00 01 00 00 00 00 F7",  # slot 5 on
    Z + "64 20 00 64 02 78 00 00 00 00 F7",  # tempo 120
    "B0 00 00",
    "B0 20 03",
    "C0 07",
]

DESTRUCTIVE = [
    Z + "01 F7",  # firmware update mode
    Z + "04 F7",
    Z + "64 47 F7",  # create bank / delete current bank
    Z + "60 05 00 F7",  # file API
    Z + "64 20 00 64 6E 00 00 00 00 00 F7",  # delete effect
    Z + "64 20 00 64 09 0B 00 00 00 00 F7",  # move effect (freezes > 0x0A)
    Z + "64 20 00 64 01 00 00 00 00 00 F7",  # select slot: not allowlisted yet
    Z + "64 20 00 64 0F 02 00 00 00 00 F7",  # auto-save out of range (0-1 allowed since docs/settings)
    Z + "64 20 00 64 11 00 00 00 00 00 F7",  # unknown system id
    Z + "64 20 00 06 02 00 00 00 00 00 F7",  # slot 6 does not exist
    Z + "64 20 00 00 15 00 00 00 00 00 F7",  # param 0x15 out of range
    Z + "64 42 F7",
    Z + "51 F7",  # edit-mode off: unverified on Plus
    Z + "46 00 00 0A 00 00 00 F7",  # bank 10 doesn't exist
    Z + "46 00 00 00 00 0A 00 F7",  # prog 10 doesn't exist
    "F0 41 10 42 12 F7",  # other manufacturer
    "B0 07 64",  # CC7 not allowlisted
    "B0 20 0A",  # bank 10 doesn't exist
    "B0 00 01",  # CC0 must be 0
    "C1 00",  # channel 2
    Z + "64 20 00 00 02 00 00 01 00 00 F7",  # value beyond 14 bits
    "90 40 7F",
]


@pytest.mark.parametrize("msg", SAFE)
def test_safe_messages_pass(msg):
    check(h(msg))


@pytest.mark.parametrize("msg", DESTRUCTIVE)
def test_destructive_or_unknown_rejected(msg):
    with pytest.raises(UnsafeMessage):
        check(h(msg))


def _slot5():
    return codec.parse_patch_dump((FIX / "slot005_45.syx").read_bytes()).data


def test_valid_slot_upload_passes():
    check(codec.build_slot_upload(5, _slot5()))


def test_edit_buffer_upload_not_allowed():
    with pytest.raises(UnsafeMessage):
        check(codec.build_current_upload(_slot5()))


def test_upload_with_bad_crc_rejected():
    msg = bytearray(codec.build_slot_upload(5, _slot5()))
    msg[-2] ^= 1
    with pytest.raises(UnsafeMessage):
        check(bytes(msg))


def test_upload_wrong_size_or_not_ptcf_rejected():
    with pytest.raises(UnsafeMessage):
        check(codec.build_slot_upload(5, _slot5()[:840]))
    bad = b"XXXX" + _slot5()[4:]
    with pytest.raises(UnsafeMessage):
        check(codec.build_slot_upload(5, bad))


def test_upload_slot_out_of_range_rejected():
    with pytest.raises(UnsafeMessage):
        check(codec.build_slot_upload(100, _slot5()))
