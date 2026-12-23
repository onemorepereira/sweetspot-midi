"""The byte simulator (tests/sim.py) behaves like FakePedal (tests/fake.py), knob by knob, as seen through
the methods the app calls (docs/browser design B2: simulator self-test). SimPedal is a real Pedal on
the simulator, so this also checks that the bytes the sim answers with decode to what FakePedal returns."""

import fake
import pytest
import sim

from sweetspot.device import ProtocolError, SettingMismatch
from sweetspot.patch import Patch

FakePedal = getattr(fake, "OriginalFakePedal", fake.FakePedal)
ECO = 30


def new_data(p):
    return Patch(p.slots[1]).renamed("Sim Check").raw


def outcome(fn):
    try:
        r = fn()
    except (ProtocolError, SettingMismatch) as e:
        return ("raises", type(e).__name__, getattr(e, "got", None))
    return ("returns", r)


SCENARIOS = {
    "read": ({}, lambda p: [p.read_slot(3)]),
    "location_and_current": ({}, lambda p: [p.location(), p.current_patch()]),
    "corrupt_read_at": ({"corrupt_read_at": 3}, lambda p: [outcome(lambda: p.read_slot(3)), p.read_slot(4)]),
    "read_fail_after_write": ({"read_fail_after_write": True},
                              lambda p: [p.write_slot(5, new_data(p)), outcome(lambda: p.read_slot(5))]),
    "write_ack_false": ({"write_ack": False}, lambda p: [p.write_slot(5, new_data(p)), p.slots[5]]),
    "store_on_write_false": ({"store_on_write": False}, lambda p: [p.write_slot(5, new_data(p)), p.slots[5]]),
    "store_mangled": ({"store_mangled": True}, lambda p: [p.write_slot(5, new_data(p)), p.slots[5]]),
    "store_tail": ({"store_tail": b"\x11" * 2000}, lambda p: [p.write_slot(5, new_data(p)), p.slots[5]]),
    "autosave_on_select": ({"autosave_on_select": True},
                           lambda p: [p.edit_buffer(new_data(p)), p.select(7), p.slots[0], p.location()]),
    "select_without_autosave": ({}, lambda p: [p.edit_buffer(new_data(p)), p.select(7), p.slots[0], p.current_patch()]),
    "late_store": ({}, lambda p: [setattr(p, "late_store", [1, new_data(p), 1]), p.write_slot(5, p.slots[5]),
                                  p.read_slot(5), p.slots[1], p.read_slot(5), p.slots[1]]),
    "select_fails": ({"select_fails": {7}}, lambda p: [outcome(lambda: p.select(7))]),
    "select_ignored": ({"select_ignored": {7}}, lambda p: [p.select(7), p.location()]),
    "setting_ack": ({}, lambda p: [outcome(lambda: p.set_setting(ECO, 1))]),
    "setting_none": ({"setting_reply": "none"}, lambda p: [outcome(lambda: p.set_setting(ECO, 1))]),
    "setting_other_value": ({"setting_reply": 0}, lambda p: [outcome(lambda: p.set_setting(ECO, 1))]),
    "setting_highbytes": ({"setting_reply": "highbytes"}, lambda p: [outcome(lambda: p.set_setting(ECO, 1))]),
}


@pytest.mark.parametrize("name", sorted(SCENARIOS))
def test_sim_matches_fake(name):
    knobs, run = SCENARIOS[name]
    results = []
    for cls in (FakePedal, sim.SimPedal):
        p = cls()
        for k, v in knobs.items():
            setattr(p, k, v)
        results.append(run(p))
    assert results[0] == results[1]
