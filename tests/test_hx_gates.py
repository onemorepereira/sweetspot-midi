"""The write job's gates G1-G4 (docs/hxone design C7; spec AC1, AC8, AC9)."""

import pytest
from hx_fixtures import backup
from sim_hx import session_on

from sweetspot.hxone import ops
from sweetspot.hxone.models import Models
from sweetspot.hxone.ops import GLOBALS, Opts, Source

FW = "3.8.3.0.0"


@pytest.fixture
def pedal(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
    made = []

    def make(**kw):
        d = tmp_path / f"s{len(made)}"
        d.mkdir()
        got = session_on(d, models=Models.load(), **kw)
        made.append(got[2])
        return got

    yield make
    for s in made:
        s.wire.close()


def job(s, tmp_path, records, **opts):
    return ops.write_job(s, records, Opts(**opts), tmp_path / "b")


# ---- G1 ----
def test_g1_untested_firmware_refused_unless_allowed(pedal, tmp_path):
    sim, _, s = pedal(firmware="3.9.0.0.0")
    rec = [(5, backup()[0][6], Source("backup", True, "3.9.0.0.0"))]
    before = len(sim.received)
    res = job(s, tmp_path, rec)
    assert (res.code, res.outcome, res.needs) == (4, "needs", "allow_untested") and "3.90" in res.message
    assert len(sim.received) == before
    assert job(s, tmp_path, rec, allow_untested=True).code == 0


def test_g1_unknown_firmware_refused(pedal, tmp_path):
    _, _, s = pedal(faults={"no_image_info": True})
    res = job(s, tmp_path, [(5, backup()[0][6], Source("backup", True, None))])
    assert res.needs == "allow_untested" and "unknown" in res.message


# ---- G2 ----
def test_g2_invalid_records_are_skipped_and_listed(pedal, tmp_path):
    sim, _, s = pedal()
    presets, _ = backup()
    bad = bytearray(presets[7])
    bad[24] = 9  # a bad type byte
    src = Source("backup", True, FW)
    res = job(s, tmp_path, [(5, presets[5], src), (7, bytes(bad), src)])
    assert res.code == 0 and res.written == [5] and res.skipped[0][0] == 7 and "type byte 9" in res.skipped[0][1]
    res = job(s, tmp_path, [(7, bytes(bad), src)])
    assert (res.code, res.outcome) == (4, "refused") and sim.writes == [5]


def test_g2_globals_must_be_284_bytes_ending_in_zero(pedal, tmp_path):
    sim, _, s = pedal()
    _, g = backup()
    res = job(s, tmp_path, [(GLOBALS, g[:-1] + b"\x01", Source("backup", True, FW))])
    assert res.code == 4 and sim.writes == []


# ---- G3 ----
@pytest.mark.parametrize(("source", "allowed"), [
    (Source("backup", True, FW), True),  # trusted, same firmware
    (Source("backup", True, "3.8.2.0.0"), False),  # trusted, another firmware
    (Source("file", False, FW), False),  # untrusted
    (Source("backup", False, FW), False),
    (Source("backup", True, None), False),  # null firmware
])
def test_g3_globals_source(pedal, tmp_path, source, allowed):
    sim, _, s = pedal(faults={"globals_ack_ms": 100})
    _, g = backup()
    res = job(s, tmp_path, [(GLOBALS, g, source)])
    if allowed:
        assert res.code == 0 and res.written == [GLOBALS]
    else:
        assert (res.code, res.needs) == (4, "globals_from_file") and sim.writes == []
        res = job(s, tmp_path, [(GLOBALS, g, source)], globals_from_file=True)
        assert res.code == 0 and sim.writes == [128]


# ---- G4 ----
def test_g4_unsaved_edits_on_a_slot_in_the_job(pedal, tmp_path):
    sim, _, s = pedal()
    s.select(12)
    sim.owner_edit()
    s.poll()
    src = Source("backup", True, FW)
    presets, _ = backup()
    assert job(s, tmp_path, [(11, presets[0], src)]).code == 0  # not the current preset: no question
    res = job(s, tmp_path, [(11, presets[1], src), (12, presets[0], src)])
    assert res.needs == "discard_pedal_edits" and sim.writes == [11]
    res = job(s, tmp_path, [(11, presets[1], src), (12, presets[0], src)], discard_pedal_edits=True)
    assert res.code == 0 and sim.writes == [11, 11, 12]


def test_gates_run_in_order(pedal, tmp_path):
    """Untested firmware is reported before anything else, even for records that would fail validation."""
    _, _, s = pedal(firmware="3.9.0.0.0")
    res = job(s, tmp_path, [(0, bytes(1440), Source("file", False, None))])
    assert res.needs == "allow_untested"
