"""HX One operations on the simulator, on a virtual clock (docs/hxone spec AC7, AC9-AC11, AC14-AC17;
design C7, task 8)."""

import dataclasses
import hashlib
import math
import struct
import threading
from pathlib import Path

import pytest
from hx_fixtures import HX1B, HX1B_SHA256, backup
from sim_hx import session_on, wire_for

from sweetspot.hxone import codec, ops, record, safety
from sweetspot.hxone.models import Models, shipped
from sweetspot.hxone.ops import GLOBALS, Opts, Source
from sweetspot.hxone.session import BadReply, HxSession


@pytest.fixture(autouse=True)
def config_home(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))


@pytest.fixture
def pedal(tmp_path):
    made = []

    def make(**kw):
        d = tmp_path / f"s{len(made)}"
        d.mkdir()
        kw.setdefault("models", Models.load())
        got = session_on(d, **kw)
        made.append(got[2])
        return got

    yield make
    for s in made:
        s.wire.close()


def full_backup(session, root):
    return safety.read(ops.backup(session, root).path)


def files(folder):
    return sorted(p.name for p in folder.iterdir())


# ---- AC7: full backup ------------------------------------------------------------------------------
def test_full_backup_is_the_owners_file_byte_for_byte(pedal, tmp_path):
    sim, clock, s = pedal()
    t0 = clock.now()
    ref = ops.backup(s, tmp_path / "backups")
    data = (ref.path / "HX One.hx1b").read_bytes()
    assert hashlib.sha256(data).hexdigest() == HX1B_SHA256
    b = safety.read(ref.path)
    assert b.trusted and b.source == "pedal" and b.firmware == "3.8.3.0.0" and b.meta["kind"] == "full"
    assert ref.path.name.startswith("hxone-") and ref.invalid == {}
    assert clock.now() - t0 <= 60  # spec AC7 budget (virtual clock, captured reply timing)
    assert sim.writes == []


def test_backup_keeps_and_names_invalid_records(pedal, tmp_path):
    sim, _, s = pedal()
    b = bytearray(sim.presets[9])
    b[28:32] = struct.pack("<f", math.inf)
    sim.presets[9] = bytes(b)
    ref = ops.backup(s, tmp_path / "b")
    assert list(ref.invalid) == ["9"] and "finite" in ref.invalid["9"]
    assert safety.read(ref.path).slots[9] == bytes(b)


def test_backup_can_be_cancelled_before_storing(pedal, tmp_path):
    _, _, s = pedal()
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(ops.Cancelled):
        ops.backup(s, tmp_path / "b", cancel)
    assert not (tmp_path / "b").exists() or list((tmp_path / "b").iterdir()) == []


# ---- AC9: the safe write -----------------------------------------------------------------------------
def test_copy_match_writes_and_verifies_with_a_safety_backup(pedal, tmp_path):
    sim, _, s = pedal()
    presets, _ = backup()
    res = ops.copy(s, 10, 20, Opts(), tmp_path / "b")
    assert (res.code, res.outcome, res.written) == (0, "ok", [20])
    assert sim.presets[20] == presets[10] and sim.writes == [20]
    safe = safety.read(res.backup_path)
    assert safe.meta["kind"] == "safety" and safe.slots == {20: presets[20]} and safe.trusted
    assert res.backup_id == res.backup_path.name and res.backup_id.startswith("hxone-safety-")
    assert res.message == "Wrote 020, checked."


def test_mismatch_stops_with_state_unknown(pedal, tmp_path):
    sim, _, s = pedal(faults={"corrupt_readback": 21})
    res = ops.restore(s, full_backup(s, tmp_path / "b").path, Opts(discard_pedal_edits=True), tmp_path / "b",
                      slots=[20, 21, 22])
    assert (res.code, res.outcome, res.slot, res.written) == (5, "mismatch", 21, [20])
    assert sim.writes == [20, 21]  # nothing after the mismatch
    assert res.backup_id in res.message and "doesn't match" in res.message
    assert sorted(safety.read(res.backup_path).slots) == [20, 21, 22]


def test_missing_ack_is_state_unknown(pedal, tmp_path):
    _sim, _, s = pedal(faults={"drop_ack": 30})
    res = ops.copy(s, 1, 30, Opts(), tmp_path / "b")
    assert (res.code, res.outcome, res.slot, res.written) == (5, "failed", 30, [])
    assert res.backup_path is not None and safety.read(res.backup_path).slots[30] == backup()[0][30]


@pytest.mark.parametrize("at", [record.NAME_AT, record.NAME_AT + record.NAME_LEN - 1, 0, codec.PRESET_BODY - 2])
def test_the_read_back_compares_every_byte_written(pedal, tmp_path, at):
    """The name and both ends of the body too. The very last byte is never sent, so it can't be compared."""
    _, _, s = pedal(faults={"corrupt_readback": 30, "corrupt_at": at})
    res = ops.copy(s, 1, 30, Opts(), tmp_path / "b")
    assert (res.code, res.written, res.slot) == (5, [], 30), res.message


def test_restore_previous_contents_is_a_write_job_of_the_safety_backup(pedal, tmp_path):
    sim, _, s = pedal(faults={"corrupt_readback": 30})
    presets, _ = backup()
    bad = ops.copy(s, 1, 30, Opts(), tmp_path / "b")
    assert bad.code == 5 and sim.presets[30] != presets[30]
    del sim.faults["corrupt_readback"]
    good = ops.restore(s, bad.backup_path, Opts(), tmp_path / "b")
    assert good.code == 0 and good.written == [30] and sim.presets[30] == presets[30]


def test_unsaved_edits_are_asked_once_before_anything_is_sent(pedal, tmp_path):
    sim, _, s = pedal()
    sim.owner_edit()  # preset 0 has unsaved edits (the pedal doesn't say so: spec AC4, amended)
    s.poll()
    before = len(sim.received)
    res = ops.restore(s, full_backup(s, tmp_path / "b").path, Opts(), tmp_path / "b", slots=[0, 1])
    assert (res.code, res.outcome, res.needs) == (4, "needs", "discard_pedal_edits")
    assert "unsaved edits" in res.message
    assert len(sim.received) == before + 2 * 129 + 2  # the backup's reads above, each with its ping (R38), then only the job's state query
    res = ops.restore(s, full_backup(s, tmp_path / "b").path, Opts(discard_pedal_edits=True), tmp_path / "b",
                      slots=[0, 1])
    assert res.code == 0 and res.written == [0, 1]


def test_unknown_unsaved_state_is_asked_too(pedal, tmp_path):
    _, _, s = pedal()
    assert s.state.unsaved is None and s.state.current == 0
    res = ops.copy(s, 5, 0, Opts(), tmp_path / "b")
    assert res.needs == "discard_pedal_edits" and "can't tell" in res.message
    s.select(0)  # a select reports the preset clean, but only until the next state query: the gate's own
    res = ops.copy(s, 5, 0, Opts(), tmp_path / "b")
    assert res.needs == "discard_pedal_edits" and "can't tell" in res.message
    assert ops.copy(s, 5, 0, Opts(discard_pedal_edits=True), tmp_path / "b").code == 0


def test_the_gate_asks_about_the_preset_now_current_on_the_pedal(pedal, tmp_path):
    """Spec AC4, amended: the owner changed preset on the pedal, which never tells us; the gate's fresh query does."""
    sim, _, s = pedal()
    assert s.state.current == 0
    sim.owner_select(7)
    res = ops.copy(s, 5, 7, Opts(), tmp_path / "b")
    assert (res.needs, s.state.current) == ("discard_pedal_edits", 7) and sim.writes == []
    assert ops.copy(s, 5, 0, Opts(), tmp_path / "b").code == 0  # 0 is no longer the current preset


def test_no_store_refuses_before_any_write(pedal, tmp_path):
    sim, _, s = pedal()
    root = tmp_path / "not-a-folder"
    root.write_text("")
    res = ops.copy(s, 5, 6, Opts(), root)
    assert (res.code, res.outcome) == (4, "refused") and "safety backup couldn't be stored" in res.message
    assert sim.writes == []


def test_reading_for_the_backup_fails_before_any_write(pedal, tmp_path):
    sim, _, s = pedal(faults={"malformed:flags": "read:6"})
    res = ops.write_job(s, [(6, backup()[0][6], Source("backup", True, "3.8.3.0.0"))], Opts(), tmp_path / "b")
    assert (res.code, res.outcome) == (4, "failed") and sim.writes == []


# ---- AC10: restore ------------------------------------------------------------------------------------
def test_full_restore_with_globals_in_budget(pedal, tmp_path):
    sim, clock, s = pedal()
    b = full_backup(s, tmp_path / "b")
    for n in range(128):  # make the pedal differ from the backup
        sim.presets[n] = sim.presets[(n + 1) % 128]
    t0 = clock.now()
    res = ops.restore(s, b.path, Opts(discard_pedal_edits=True), tmp_path / "b", globals_=True)
    assert res.code == 0 and res.written == [*range(128), GLOBALS]
    assert sim.presets == list(backup()[0]) and sim.writes == [*range(128), 128]
    assert clock.now() - t0 <= 180  # spec AC10 budget, including the up-front backup and the 17 s globals ack
    assert res.message == "Wrote 000–127 and the settings, checked."
    safe = safety.read(res.backup_path)
    assert sorted(safe.slots) == list(range(128)) and safe.globals_body is not None


def test_restore_cancel_stops_after_the_current_read_back(pedal, tmp_path):
    sim, _, s = pedal()
    b = full_backup(s, tmp_path / "b")
    opts = Opts(discard_pedal_edits=True)
    real = s.write_record

    def counting(n, body, cap):
        real(n, body, cap)
        if n == 43:
            opts.cancel.set()  # Ctrl-C during 043's write

    s.write_record = counting  # type: ignore[method-assign]
    res = ops.restore(s, b.path, opts, tmp_path / "b")
    assert res.cancelled and res.code == 0 and res.written == list(range(44))
    assert sim.writes == list(range(44))
    assert res.message == "Stopped after 043. Written: 000–043. Unchanged: 044–127."


def test_restore_missing_ack_partway(pedal, tmp_path):
    sim, _, s = pedal(faults={"drop_ack": 40})
    res = ops.restore(s, full_backup(s, tmp_path / "b").path, Opts(discard_pedal_edits=True), tmp_path / "b")
    assert (res.code, res.slot, res.written) == (5, 40, list(range(40)))
    assert sim.writes == list(range(41))


def test_restore_skips_invalid_records_and_writes_the_rest(pedal, tmp_path):
    sim, _, s = pedal()
    presets, globals_body = backup()
    bad = bytearray(presets[3])
    bad[1412] = 0x01  # a control byte in the name
    from sweetspot.hxone import hx1b
    ref = ops.import_file(hx1b.write([bytes(bad) if n == 3 else p for n, p in enumerate(presets)], globals_body),
                          tmp_path / "b", s.models)
    assert list(ref.invalid) == ["3"]
    res = ops.restore(s, ref.path, Opts(), tmp_path / "b", slots=[2, 3, 4])
    assert res.code == 0 and res.written == [2, 4] and [k for k, _ in res.skipped] == [3]
    res = ops.restore(s, ref.path, Opts(), tmp_path / "b", slots=[3])
    assert (res.code, res.outcome) == (4, "refused") and sim.writes == [2, 4]


def test_restore_one_preset_to_another_slot(pedal, tmp_path):
    sim, _, s = pedal()
    b = full_backup(s, tmp_path / "b")
    res = ops.restore(s, b.path, Opts(), tmp_path / "b", slots=[7], to=99)
    assert res.written == [99] and sim.presets[99] == backup()[0][7]
    with pytest.raises(ops.UsageError):
        ops.restore(s, b.path, Opts(), tmp_path / "b", slots=[7, 8], to=99)


def test_restore_from_a_safety_backup(pedal, tmp_path):
    sim, _, s = pedal()
    first = ops.copy(s, 1, 2, Opts(), tmp_path / "b")
    res = ops.restore(s, first.backup_path, Opts(), tmp_path / "b")
    assert res.code == 0 and res.written == [2] and sim.presets[2] == backup()[0][2]


# ---- AC11: copy and swap --------------------------------------------------------------------------------
def test_swap(pedal, tmp_path):
    sim, _, s = pedal()
    presets, _ = backup()
    res = ops.swap(s, 15, 16, Opts(), tmp_path / "b")
    assert res.code == 0 and res.written == [15, 16]
    assert sim.presets[15] == presets[16] and sim.presets[16] == presets[15]
    assert safety.read(res.backup_path).slots == {15: presets[15], 16: presets[16]}


def test_swap_second_write_fails(pedal, tmp_path):
    sim, clock, s = pedal(faults={"drop_ack": 16})
    presets, _ = backup()
    res = ops.swap(s, 15, 16, Opts(), tmp_path / "b")
    assert (res.code, res.slot, res.written) == (5, 16, [15])
    # the session is spent (no ack); a new one puts the first slot back from the job's safety backup
    sim.faults.clear()
    s2 = HxSession(wire_for(sim, clock, str(tmp_path / "again.lock")), models=Models.load())
    s2.connect()
    s2.select(3)
    back = ops.restore(s2, res.backup_path, Opts(), tmp_path / "b", slots=[15])
    assert back.code == 0 and sim.presets[15] == presets[15]
    s2.wire.close()


def test_copy_includes_the_name(pedal, tmp_path):
    sim, _, s = pedal()
    ops.copy(s, 0, 50, Opts(), tmp_path / "b")
    assert record.parse(sim.presets[50]).name == "Glow Plug"


# ---- AC14: edit and rename ---------------------------------------------------------------------------------
def test_edit_changes_only_the_allowed_bytes(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 127).body
    res = ops.edit(s, 127, {0: 1.0}, base, Opts(), tmp_path / "b")
    assert res.code == 0
    after = sim.presets[127]
    changed = [i for i in range(1440) if after[i] != base[i]]
    allowed = set(range(28, 32)) | {i for e in range(45) for i in range(25 + 8 * e, 28 + 8 * e)} | set(range(1412, 1428))
    assert changed and set(changed) <= allowed
    assert record.parse(after).entries[0] == (3, 1.0)


def test_rename(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 5).body
    res = ops.rename(s, 5, "New Name", base, Opts(), tmp_path / "b")
    assert res.code == 0 and record.parse(sim.presets[5]).name == "New Name"
    with pytest.raises(ops.UsageError):
        ops.rename(s, 5, "x" * 17, base, Opts(), tmp_path / "b")


def test_stale_editor_needs_overwrite(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 8).body
    sim.presets[8] = sim.presets[9]  # changed on the pedal since the editor loaded it
    res = ops.rename(s, 8, "Mine", base, Opts(), tmp_path / "b")
    assert (res.code, res.outcome, res.needs) == (4, "stale", "overwrite") and sim.writes == []
    assert "changed on the pedal" in res.message
    res = ops.rename(s, 8, "Mine", base, Opts(overwrite=True), tmp_path / "b")
    assert res.code == 0 and record.parse(sim.presets[8]).name == "Mine"


# ---- R35: the pedal's current preset is reloaded after a write (docs/hxone-ui design) --------------------------
HEAR = "to hear the change."
FLUX_EDIT = {"on_ms": 2500, "on_sync": 0, "on_curve": 8}


def during_write(session, slot, action):
    """Run action once record ``slot`` is written and acknowledged, as something done on the pedal or by the owner."""
    real = session.write_record

    def wrapped(n, body, cap):
        real(n, body, cap)
        if n == slot:
            action()

    session.write_record = wrapped


def _save(s, n, root, **opts):
    return ops.edit(s, n, {}, ops.read(s, n).body, Opts(discard_pedal_edits=True, **opts), root, flux=FLUX_EDIT)


@pytest.mark.parametrize("job", ["flux", "set", "exp", "rename", "model", "copy", "swap", "restore"])
def test_every_job_reloads_the_current_preset(pedal, tmp_path, job):
    sim, _, s = pedal()
    sim.owner_select(127)
    base, root, opts = ops.read(s, 127).body, tmp_path / "b", Opts(discard_pedal_edits=True)
    if job == "restore":  # from a backup with other FLUX settings than the pedal has now
        saved = full_backup(s, root)
        sim.owner_save(127, record.set_flux(base, FLUX_EDIT))
    res = {
        "flux": lambda: ops.edit(s, 127, {}, base, opts, root, flux=FLUX_EDIT),
        "set": lambda: ops.edit(s, 127, {0: 1.0}, base, opts, root),
        "exp": lambda: ops.set_expression(s, 127, {0: (True, 0.5, 5.0)}, base, opts, root),
        "rename": lambda: ops.rename(s, 127, "New", base, opts, root),
        "model": lambda: ops.change_model(s, 127, "Boctaver", base, opts, root),
        "copy": lambda: ops.copy(s, 9, 127, opts, root),
        "swap": lambda: ops.swap(s, 9, 127, opts, root),
        "restore": lambda: ops.restore(s, saved.path, opts, root, slots=[126, 127]),
    }[job]()
    assert (res.code, res.outcome, res.not_reloaded) == (0, "ok", None)
    assert sim.selects == [127]
    assert sim.loaded == sim.presets[127] != base or job == "restore" and sim.loaded == base


def test_a_job_that_does_not_write_the_current_preset_selects_nothing(pedal, tmp_path):
    sim, _, s = pedal()
    res = ops.copy(s, 9, 20, Opts(), tmp_path / "b")
    assert (res.code, res.not_reloaded, sim.selects, sim.current) == (0, None, [], 0)


def test_a_preset_change_on_the_pedal_during_the_job_is_respected(pedal, tmp_path):
    sim, _, s = pedal()
    during_write(s, 0, lambda: sim.owner_select(50))
    res = _save(s, 0, tmp_path / "b")
    assert (res.code, res.not_reloaded, sim.selects, sim.current) == (0, None, [], 50)
    assert s.state.current == 50


def test_a_change_to_another_preset_of_the_job_reloads_that_one(pedal, tmp_path):
    """The owner goes to 2 before the job writes it: 2 is what plays old settings at the end, not 0."""
    sim, _, s = pedal()
    b = full_backup(s, tmp_path / "b")
    for n in range(3):
        sim.owner_save(n, record.set_flux(sim.presets[n], FLUX_EDIT))
    during_write(s, 1, lambda: sim.owner_select(2))
    res = ops.restore(s, b.path, Opts(discard_pedal_edits=True), tmp_path / "b", slots=[0, 1, 2])
    assert (res.code, sim.selects) == (0, [2]) and sim.loaded == sim.presets[2] == b.slots[2]


def test_a_full_restore_selects_once_at_the_end(pedal, tmp_path):
    sim, _, s = pedal()
    sim.owner_select(5)
    b = full_backup(s, tmp_path / "b")
    sim.owner_save(5, record.set_flux(sim.presets[5], FLUX_EDIT))
    during_write(s, 128, lambda: sim.selects.append("globals written"))
    res = ops.restore(s, b.path, Opts(discard_pedal_edits=True), tmp_path / "b", globals_=True)
    assert res.code == 0 and sim.selects == ["globals written", 5] and sim.loaded == b.slots[5]


def test_a_settings_only_restore_asks_and_selects_nothing(pedal, tmp_path):
    sim, _, s = pedal()
    b = full_backup(s, tmp_path / "b")
    sent = len(sim.received)
    res = ops.restore(s, b.path, Opts(), tmp_path / "b", slots=[], globals_=True)
    assert res.code == 0 and sim.selects == []
    assert len(sim.received) == sent + 2 + 3 + 2  # the backup's read and its ping, the write's three messages, the read-back and its ping


@pytest.mark.parametrize("current, selects", [(1, [1]), (3, [])])
def test_a_cancelled_job_reloads_only_what_it_wrote(pedal, tmp_path, current, selects):
    sim, _, s = pedal()
    b = full_backup(s, tmp_path / "b")
    sim.owner_select(current)
    opts = Opts(discard_pedal_edits=True)
    during_write(s, 1, lambda: opts.cancel.set())  # looked up then: the recorder replaces the flag
    res = ops.restore(s, b.path, opts, tmp_path / "b", slots=[0, 1, 2, 3])
    assert res.cancelled and res.written == [0, 1] and res.not_reloaded is None
    assert sim.selects == selects


@pytest.mark.parametrize("current, selects", [(20, [20]), (21, []), (22, [])])
def test_a_mismatch_reloads_a_current_preset_already_verified(pedal, tmp_path, current, selects):
    sim, _, s = pedal(faults={"corrupt_readback": 21})
    b = full_backup(s, tmp_path / "b")
    sim.owner_select(current)
    res = ops.restore(s, b.path, Opts(discard_pedal_edits=True), tmp_path / "b", slots=[20, 21, 22])
    assert (res.code, res.outcome, res.written, res.not_reloaded) == (5, "mismatch", [20], None)
    assert sim.selects == selects


@pytest.mark.parametrize("current, hint", [(15, f"Select 015 on the pedal {HEAR}"), (0, None)])
def test_after_a_missing_ack_nothing_more_is_sent(pedal, tmp_path, current, hint):
    """Spec AC5: the session is spent, so the reload isn't tried; the owner is told if the preset was written."""
    sim, _, s = pedal(faults={"drop_ack": 16})
    sim.owner_select(current)
    s.query_state()
    res = ops.swap(s, 15, 16, Opts(discard_pedal_edits=True), tmp_path / "b")
    assert (res.code, res.outcome, res.written, res.not_reloaded) == (5, "failed", [15], hint)
    assert sim.selects == [] and codec.parse(sim.received[-1][1]).chunk == 6  # 016's last chunk


def test_nothing_is_selected_once_the_port_is_gone(pedal, tmp_path):
    sim, _, s = pedal(faults={"unplug": "write:16"})
    sim.owner_select(15)
    s.query_state()
    res = ops.swap(s, 15, 16, Opts(discard_pedal_edits=True), tmp_path / "b")
    assert (res.code, res.outcome, res.written, sim.selects) == (5, "failed", [15], [])


@pytest.mark.parametrize("fault, value", [("drop_reply", "state"), ("drop_reply", "select:0"),
                                          ("malformed:flags", "select:0"), ("unplug", "select:0")])
def test_a_failed_reload_leaves_the_write_a_success(pedal, tmp_path, fault, value):
    sim, _, s = pedal()
    base = ops.read(s, 0).body
    during_write(s, 0, lambda: sim.faults.update({fault: value}))
    res = ops.edit(s, 0, {}, base, Opts(discard_pedal_edits=True), tmp_path / "b", flux=FLUX_EDIT)
    assert (res.code, res.outcome, res.written, res.message) == (0, "ok", [0], "Wrote 000, checked.")
    assert res.not_reloaded == f"Select it on the pedal {HEAR}"
    assert record.flux(sim.presets[0])["on_ms"] == 2500


def test_a_failed_reload_names_the_preset_of_a_longer_job(pedal, tmp_path):
    sim, _, s = pedal()
    sim.owner_select(16)
    s.query_state()
    sim.faults["drop_reply"] = "select:16"
    res = ops.swap(s, 15, 16, Opts(discard_pedal_edits=True), tmp_path / "b")
    assert (res.code, res.not_reloaded) == (0, f"Select 016 on the pedal {HEAR}")


@pytest.mark.parametrize("job, which", [("copy", "it"), ("swap", "one of the presets written")])
def test_a_failed_query_does_not_claim_to_know_the_current_preset(pedal, tmp_path, job, which):
    sim, _, s = pedal()
    during_write(s, 16, lambda: sim.faults.update({"drop_reply": "state"}))
    res = getattr(ops, job)(s, 15, 16, Opts(), tmp_path / "b")
    assert res.code == 0 and res.not_reloaded == f"If the pedal is on {which}, select it again {HEAR}"


def test_two_saves_in_a_row_each_ask_and_each_reload(pedal, tmp_path):
    """G4 still asks before the write; the select's clean flag lasts only until the next save's own state query."""
    sim, _, s = pedal()
    root, base = tmp_path / "b", ops.read(s, 0).body
    for ms in (2500, 990):
        res = ops.edit(s, 0, {}, base, Opts(), root, flux={"on_ms": ms})
        assert res.needs == "discard_pedal_edits" and sim.writes == sim.selects  # nothing written, nothing selected
        res = ops.edit(s, 0, {}, base, Opts(discard_pedal_edits=True), root, flux={"on_ms": ms})
        assert res.code == 0 and record.flux(sim.loaded)["on_ms"] == ms
        assert (s.state.current, s.state.unsaved) == (0, False)
        base = ops.read(s, 0).body
        assert (s.state.current, s.state.unsaved) == (0, False)  # the select's own notification says the same
    assert sim.writes == sim.selects == [0, 0]


# ---- AC17: Expression/FLUX -------------------------------------------------------------------------------
def test_set_expression_assigns_speed_as_the_s2_write(pedal, tmp_path):
    """The S2 write on the simulator: 127's Speed assigned 0.5-5.0 Hz, only its flag, Min and Max change."""
    sim, _, s = pedal()
    base = ops.read(s, 127).body
    res = ops.set_expression(s, 127, {0: (True, 0.5, 5.0)}, base, Opts(), tmp_path / "b")
    assert res.code == 0 and sim.writes == [127]
    after = sim.presets[127]
    assert [i for i in range(1440) if after[i] != base[i]] == [512, 523, 530, 531]
    assert record.expression(after)[0] == record.Assign(0, True, 0.5, 5.0)


def test_set_expression_several_and_unassign(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 127).body
    res = ops.set_expression(s, 127, {1: (True, 0.9, 0.1), 3: (False, None, None), 6: (True, 2, None)}, base,
                             Opts(), tmp_path / "b")
    assert res.code == 0
    exp = record.expression(sim.presets[127])
    assert exp[1].assigned and (exp[1].min, exp[1].max) == (pytest.approx(0.9), pytest.approx(0.1))
    assert exp[3] == record.Assign(3, False, 0.0, 1.0)  # Volume Sensitivity: back to its metadata range
    assert exp[6] == record.Assign(6, True, 2, 19)


def test_set_expression_refusals_send_nothing(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 127).body
    with pytest.raises(ops.UsageError, match="switch"):
        ops.set_expression(s, 127, {7: (True, 0, 1)}, base, Opts(), tmp_path / "b")
    res = ops.set_expression(s, 127, {0: (True, 0.5, 99.0)}, base, Opts(), tmp_path / "b")  # out of range: G2
    assert (res.code, res.outcome) == (4, "refused") and "expression Max is 99" in res.message
    assert sim.writes == []


def test_edit_with_expression_is_one_write(pedal, tmp_path):
    """The editor's Save: values and Expression/FLUX in one safe write."""
    sim, _, s = pedal()
    base = ops.read(s, 127).body
    res = ops.edit(s, 127, {0: 1.0}, base, Opts(), tmp_path / "b", expression={0: (True, 0.5, 5.0)})
    assert res.code == 0 and sim.writes == [127]
    after = sim.presets[127]
    assert record.parse(after).entries[0] == (3, 1.0)
    assert record.expression(after)[0] == record.Assign(0, True, 0.5, 5.0)


# ---- the FLUX ramps (docs/hxone-ui U11) ---------------------------------------------------------------------
def test_edit_flux_writes_only_its_bytes_through_the_safe_write(pedal, tmp_path):
    """009 Heliosphere: on 1/8 to 500 ms Slow 1. Stray entry padding, as the pedal leaves, isn't touched either."""
    sim, _, s = pedal()
    stray = bytearray(sim.presets[9])
    stray[25:28] = b"\x22\x40\x01"
    sim.presets[9] = bytes(stray)
    base = ops.read(s, 9).body
    res = ops.edit(s, 9, {}, base, Opts(), tmp_path / "b", flux={"on_ms": 500, "on_sync": 0, "on_curve": 4})
    assert (res.code, res.message) == (0, "Wrote 009, checked.") and sim.writes == [9]
    want = bytearray(base)
    want[428:432], want[436:440], want[444:448] = struct.pack("<I", 500), struct.pack("<I", 4), bytes(4)
    assert sim.presets[9] == bytes(want)
    assert record.flux(sim.presets[9])["on_beat"] == 36  # the other unit's time is kept
    assert safety.read(res.backup_path).slots == {9: base}


def test_edit_flux_with_values_and_expression_is_one_write(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 127).body
    res = ops.edit(s, 127, {0: 1.0}, base, Opts(), tmp_path / "b", expression={0: (True, 0.5, 5.0)},
                   flux={"off_beat": 46, "off_sync": 1})
    assert res.code == 0 and sim.writes == [127]
    after = sim.presets[127]
    assert record.parse(after).entries[0] == (3, 1.0) and record.expression(after)[0].assigned
    assert record.flux(after) == {**record.flux(base), "off_beat": 46, "off_sync": 1}


def test_edit_flux_refusals_send_nothing(pedal, tmp_path):
    sim, _, s = pedal()
    odd = bytearray(sim.presets[9])
    odd[440] = 2  # not laid out as decoded
    sim.presets[8] = bytes(odd)
    base, other = ops.read(s, 9).body, ops.read(s, 8).body
    sent = len(sim.received)
    for bad in ({"on_ms": 8001}, {"on_ms": 500, "off_curve": 11}, {"on_beat": 47}, {"off_sync": 2}, {"on_time": 1}):
        with pytest.raises(ops.UsageError):
            ops.edit(s, 9, {}, base, Opts(), tmp_path / "b", flux=bad)
    with pytest.raises(ops.UsageError, match="laid out"):
        ops.edit(s, 8, {}, other, Opts(), tmp_path / "b", flux={"on_curve": 4})
    assert sim.writes == [] and len(sim.received) == sent
    assert ops.edit(s, 8, {0: 0.5}, other, Opts(), tmp_path / "b", flux={}).code == 0  # its other values still save
    assert sim.presets[8][384:512] == other[384:512]


def test_edit_flux_keeps_the_gates(pedal, tmp_path):
    """The stale check and the current preset's question, as for any editor save."""
    sim, _, s = pedal()
    base = ops.read(s, 9).body
    sim.presets[9] = record.set_flux(base, {"off_curve": 0})  # changed on the pedal meanwhile
    res = ops.edit(s, 9, {}, base, Opts(), tmp_path / "b", flux={"on_curve": 4})
    assert (res.outcome, res.needs) == ("stale", "overwrite")
    res = ops.edit(s, 0, {}, ops.read(s, 0).body, Opts(), tmp_path / "b", flux={"on_curve": 4})
    assert res.needs == "discard_pedal_edits" and sim.writes == []


def test_odd_stored_flux_values_are_kept_by_other_saves(pedal, tmp_path):
    sim, _, s = pedal()
    odd = bytearray(sim.presets[9])
    odd[428:432], odd[484:488] = struct.pack("<I", 90000), struct.pack("<I", 99)
    sim.presets[9] = bytes(odd)
    res = ops.edit(s, 9, {0: 0.5}, bytes(odd), Opts(), tmp_path / "b", flux={"on_curve": 4})
    assert res.code == 0
    assert (record.flux(sim.presets[9])["on_ms"], record.flux(sim.presets[9])["off_beat"]) == (90000, 99)
    assert ops.copy(s, 9, 10, Opts(), tmp_path / "b").code == 0
    assert ops.restore(s, res.backup_path, Opts(), tmp_path / "b").code == 0 and sim.presets[9] == bytes(odd)


# ---- AC15: model change --------------------------------------------------------------------------------
MC = Path(__file__).parent / "fixtures" / "hxone" / "model_change"


def test_change_model_writes_the_pedals_body(pedal, tmp_path):
    """111 Ampeg Liquifier -> Trinity Chorus, as the owner did on the pedal (S1 second round): the written body is
    the pedal's save but for the name and 1432, which the pedal's save view set ("Spin Cycle", 8)."""
    sim, _, s = pedal()
    base = ops.read(s, 111).body
    assert base == (MC / "111-before.body").read_bytes()
    res = ops.change_model(s, 111, "Trinity Chorus", base, Opts(), tmp_path / "b")
    assert res.code == 0 and sim.writes == [111] and res.backup_id
    after, pedal_after = sim.presets[111], (MC / "111-after.body").read_bytes()
    assert [o for o in range(1440) if after[o] != pedal_after[o]] == [*range(1412, 1427), 1432]
    assert record.parse(after).name == "Ampeg Liquifier"


def test_change_model_resets_the_flux_settings(pedal, tmp_path):
    """069 12-String, in beats with bent curves, as the pedal's current preset: what it plays is reset too (R35)."""
    sim, _, s = pedal()
    sim.owner_select(69)
    res = ops.change_model(s, 69, "Boctaver", ops.read(s, 69).body, Opts(discard_pedal_edits=True), tmp_path / "b")
    assert res.code == 0 and sim.loaded == sim.presets[69]
    assert list(record.flux(sim.loaded).values()) == [1000, 5, 0, 33] * 2


def test_change_model_shrinks_the_list(pedal, tmp_path):
    """014 3 OSC Synth (43 parameters) -> Boctaver (3), the pedal's case C."""
    sim, _, s = pedal()
    base = ops.read(s, 14).body
    res = ops.change_model(s, 14, "Boctaver", base, Opts(), tmp_path / "b")
    assert res.code == 0
    after, pedal_after = sim.presets[14], (MC / "014-after.body").read_bytes()
    assert [o for o in range(1440) if after[o] != pedal_after[o] and not 1412 <= o < 1428 and o != 1432] == []
    assert record.parse(after).name == "3 OSC Synth" and after[1432] == base[1432]


def test_change_model_refusals_send_nothing(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 15).body
    with pytest.raises(ops.UsageError, match="known id pair"):
        ops.change_model(s, 15, "Kinky Comp", base, Opts(), tmp_path / "b")  # metadata, no pair
    with pytest.raises(ops.UsageError, match="known id pair"):
        ops.change_model(s, 15, "No Such Model", base, Opts(), tmp_path / "b")
    sim2, _, s2 = pedal(models=None)
    with pytest.raises(ops.UsageError, match="not verified"):
        ops.change_model(s2, 15, "Boctaver", base, Opts(), tmp_path / "b")
    assert sim.writes == [] and sim2.writes == []


def test_change_model_on_a_stale_editor_needs_overwrite(pedal, tmp_path):
    sim, _, s = pedal()
    base = ops.read(s, 15).body
    sim.presets[15] = record.build(dataclasses.replace(record.parse(base), name="Changed"), base)
    res = ops.change_model(s, 15, "Boctaver", base, Opts(), tmp_path / "b")
    assert (res.code, res.outcome) == (4, "stale") and sim.writes == []
    res = ops.change_model(s, 15, "Boctaver", base, Opts(overwrite=True), tmp_path / "b")
    assert res.code == 0 and record.parse(sim.presets[15]).name == "UK Wah 846"


def test_select(pedal):
    sim, _, s = pedal()
    ops.select(s, 77)
    assert sim.current == 77 and s.state.current == 77
    with pytest.raises(ops.UsageError):
        ops.select(s, 128)


# ---- AC16: learning on every body read ---------------------------------------------------------------------
def test_reads_learn_unknown_pairs(pedal, tmp_path):
    data = shipped()
    presets, _ = backup()
    pair = record.parse(presets[91]).pair  # Comet Trails
    key = f"{pair[0]}/{pair[1]}"
    data = {**data, "pairs": {k: v for k, v in data["pairs"].items() if k != key},
            "pair_variants": {k: v for k, v in data["pair_variants"].items() if k != key}}
    models = Models(data, tmp_path / "learned.json")
    assert models.variant_for(pair) is None
    _, _, s = pedal(models=models)
    ops.read(s, 91)
    assert models.variant_for(pair) is not None and models.variant_for(pair).model == "Comet Trails"
    assert (tmp_path / "learned.json").exists()


def test_fixture_is_the_owners_backup():
    assert hashlib.sha256(HX1B.read_bytes()).hexdigest() == HX1B_SHA256


# ---- cancel before the first write -----------------------------------------------------------------------------
@pytest.mark.parametrize("after", [0, 3, 6])  # the job's record reads done when Stop comes: none, half, all
def test_a_cancel_before_the_first_write_writes_nothing(pedal, tmp_path, after):
    sim, _, s = pedal()
    b = full_backup(s, tmp_path / "b")
    opts = Opts()
    if after == 0:
        opts.cancel.set()
    reply, left = sim._reply, [after]

    def replying(delay, op, n, msgs):  # at the ping that ends that read
        left[0] -= op == "ping"
        if left[0] == 0:
            opts.cancel.set()
        reply(delay, op, n, msgs)

    sim._reply = replying
    sent = len(sim.received)
    res = ops.restore(s, b.path, opts, tmp_path / "b", slots=[1, 2, 3, 4, 5, 6])
    assert (res.code, res.outcome, res.written, sim.writes) == (0, "cancelled", [], [])
    assert res.message == "Stopped before anything was written. Nothing changed."
    assert len(sim.received) - sent == (0 if after == 0 else 2 + 2 * after)  # nothing more is read either
    assert res.backup_path is None


# ---- another program's reads (R38): every program hears every reply, and a record reply names no slot -------------
@pytest.mark.parametrize("read_ms", [0, 20])
def test_another_programs_reply_never_becomes_the_safety_backup(pedal, tmp_path, read_ms):
    sim, _, s = pedal(faults={"other_read": [5, 20, 1], "read_ms": read_ms})
    res = ops.copy(s, 10, 20, Opts(), tmp_path / "b")
    assert (res.code, res.outcome, sim.writes) == (4, "failed", [])
    assert "another program" in res.message
    assert not (tmp_path / "b").exists()


@pytest.mark.parametrize("read_ms", [0, 20])
def test_another_programs_reply_never_ends_up_in_a_full_backup(pedal, tmp_path, read_ms):
    _, _, s = pedal(faults={"other_read": [5, 20, 1], "read_ms": read_ms})
    with pytest.raises(BadReply) as e:
        ops.backup(s, tmp_path / "b")
    assert e.value.kind == "crossed"
    assert not (tmp_path / "b").exists()


def test_another_programs_reply_during_the_read_back_is_state_unknown(pedal, tmp_path):
    sim, _, s = pedal(faults={"other_read": [10, 20, 2]})  # what it read is just what was written
    res = ops.copy(s, 10, 20, Opts(), tmp_path / "b")
    assert (res.code, res.outcome, res.slot, sim.writes) == (5, "failed", 20, [20])
    assert safety.read(res.backup_path).slots == {20: backup()[0][20]}


def test_a_lost_reply_leaves_a_gap_in_the_pedals_counter(pedal, tmp_path):
    """Another program's read is answered and lost on the way: only the pedal's own counter shows it."""
    sim, _, s = pedal()
    sim.seq[1] = (sim.seq[1] + 6) % 128
    with pytest.raises(BadReply) as e:
        ops.copy(s, 10, 20, Opts(), tmp_path / "b")
    assert (e.value.kind, sim.writes) == ("sequence", [])
