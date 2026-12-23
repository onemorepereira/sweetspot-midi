"""The patch editor's worker commands (docs/chain/design.md: Worker; spec AC1, AC6a, AC8-AC13b, AC17)."""

from pathlib import Path

import pytest
from fake import FakePedal

from sweetspot import chain, ops
from sweetspot.chain import EMPTY_CONTENT
from sweetspot.device import ProtocolError
from sweetspot.effects import lookup
from sweetspot.patch import Patch
from sweetspot.web.worker import CommandError, PedalWorker

TS_DRIVE, MS_1959, HALL, KRAMPUS = 0x03000030, 0x04000021, 0x09000060, 0x04000111


def known(eid, on=True):
    return {"id": eid, "on": on, "values": [p.default or 0 for p in lookup(eid).params]}


class H:
    """The worker on a fake pedal; commands come from connection `conn` (as the server sends them)."""

    def __init__(self, tmp_path, pedal=None):
        self.pedal = pedal or FakePedal()
        self.sleeps: list[float] = []
        self.on_sleep = None  # a test's hook into the worker's waits (the owner acting mid-job)
        self.w = PedalWorker(lambda: self.pedal, tmp_path / "backups", out=open(tmp_path / "log.txt", "w"),  # noqa: SIM115
                             sleep=self._sleep)
        self.w.start()
        self("connect")

    def _sleep(self, s):
        self.sleeps.append(s)
        if self.on_sleep is not None:
            self.on_sleep(s)

    def __call__(self, op, conn="c1", **args):
        return self.w.submit(op, args, conn).result(timeout=10)

    def fails(self, op, kind="usage", match=None, conn="c1", **args):
        with pytest.raises(CommandError) as e:
            self(op, conn=conn, **args)
        assert e.value.kind == kind, str(e.value)
        if match:
            assert match in str(e.value), str(e.value)
        return str(e.value)

    def empty(self, *slots):
        for s in slots:
            self.pedal.slots[s] = chain.erase_bytes(self.pedal.slots[s])
        self("connect")  # re-read the library

    def close(self):
        self.w.stop()
        self.w.join(5)


@pytest.fixture
def h(tmp_path):
    hh = H(tmp_path)
    yield hh
    hh.close()


def chain_of(raw):
    return [e.id for e in Patch(raw).effects]


def save(h, sid, version, target, name, effects, conn="c1"):
    plan = h("editor_plan", conn=conn, session=sid, version=version, target=target, name=name, effects=effects)
    run = "run_switch_write" if plan["kind"] in ("switch", "switch_restore") else "run_write"
    return plan, h(run, conn=conn, plan_id=plan["plan_id"])


# ---- open / new / close -----------------------------------------------------------------------
def test_open_returns_draft_snapshot_and_catalog(h):
    r = h("editor_open", slot=1)
    assert r["slot"] == 1 and r["version"] == 1 and not r["playing"]
    assert [e["id"] for e in r["draft"]["effects"]] == chain_of(h.pedal.slots[1])
    assert len(r["catalog"]) == 106 and h.pedal.writes == []


def test_open_the_playing_patch_uses_the_edit_buffer(h):
    """AC1: what I hear, including live tweaks not yet saved."""
    tweaked = Patch(h.pedal.slots[1]).renamed("Tweaked live").raw
    h("select", slot=1)
    h.pedal.edit_buffer(tweaked)
    r = h("editor_open", slot=1)
    assert r["playing"] and r["name"] == "Tweaked live"


def test_open_refusals(h):
    h.pedal.slots[5] = b"PTCF" + bytes(844)
    h("connect")
    h.fails("editor_open", slot=5, match="can't be decoded")
    h.fails("editor_open", slot=100, match="slot must be")
    h.fails("editor_open", slot="3", match="slot must be")
    h.fails("editor_open", slot=True, match="slot must be")


def test_out_of_range_refused_open_and_copy_but_erase_and_rename_allowed(h):
    """AC6a."""
    raw = bytearray(h.pedal.slots[1])
    p = Patch(bytes(raw))
    off = p.chunks[b"EDTB"][0] + 24 * 2  # MS 1959: IN1 max 101
    v = int.from_bytes(raw[off : off + 24], "little")
    raw[off : off + 24] = ((v & ~(0xFFF << 30)) | (140 << 30)).to_bytes(24, "little")
    h.pedal.slots[6] = bytes(raw)
    h("connect")
    msg = h.fails("editor_open", slot=6)
    assert "MS 1959 IN1 is 140, above its range 0–101" in msg
    assert "MS 1959 IN1 is 140" in h.fails("plan_copy", source=6, target=9)
    assert h("plan_erase", slot=6)["plan_id"]
    assert h("plan_write", slot=6, rename_to="Still Renames")["plan_id"]


def test_new_requires_an_empty_slot_and_a_valid_name(h):
    h.empty(40)
    h.fails("editor_new", slot=3, name="X", match="isn't Empty")  # named "Patch 03": not Empty by content
    h.fails("editor_new", slot=40, name="   ")
    h.fails("editor_new", slot=40, name="bad/name")
    r = h("editor_new", slot=40, name="Fresh")
    assert r["new"] and r["draft"] == {"name": "Fresh", "effects": []}


def test_sessions_belong_to_their_connection_and_end_on_close_or_disconnect(h):
    sid = h("editor_open", slot=1)["session"]
    h.fails("editor_plan", conn="c2", session=sid, version=1, target=1, name="x", effects=[], match="has ended")
    h.fails("editor_close", conn="c2", session=sid, match="has ended")
    h("editor_close", session=sid)
    h.fails("editor_plan", session=sid, version=1, target=1, name="x", effects=[], match="has ended")
    sid2 = h("editor_open", slot=1)["session"]
    h.w.drop_connection("c1")
    h("state")  # the drop is queued; this runs after it
    h.fails("editor_plan", session=sid2, version=1, target=1, name="x", effects=[], match="has ended")


# ---- save, save as -----------------------------------------------------------------------------
def test_editor_save_plan_run_and_rebase(h):
    """AC8 + AC1: a verified save re-bases the editor (new version and draft)."""
    r = h("editor_open", slot=1)
    effects = [*r["draft"]["effects"][:4], known(TS_DRIVE)]  # replace BrghtHall with TS Drive
    plan, res = save(h, r["session"], 1, 1, "Edited", effects)
    assert plan["before"][-1] == "BrghtHall" and plan["after"][-1] == "TS Drive"
    assert res["code"] == 0 and h.pedal.writes == [1] and Patch(h.pedal.slots[1]).name == "Edited"
    assert res["editor"]["version"] == 2 and res["editor"]["draft"]["effects"][-1]["id"] == TS_DRIVE
    h.fails("editor_plan", session=r["session"], version=1, target=1, name="x", effects=[], match="refreshed")


def test_save_refused_when_the_source_changed_on_the_pedal(h):
    """AC17: checked at the preview and again before the upload."""
    sid = h("editor_open", slot=1)["session"]
    h.pedal.slots[1] = Patch(h.pedal.slots[1]).renamed("Changed meanwhile").raw
    h.fails("editor_plan", session=sid, version=1, target=1, name="x", effects=[], match="changed on the pedal")
    sid = h("editor_open", slot=2)["session"]
    plan = h("editor_plan", session=sid, version=1, target=2, name="Mine", effects=[])
    h.pedal.slots[2] = Patch(h.pedal.slots[2]).renamed("Changed again").raw
    h.fails("run_write", plan_id=plan["plan_id"], match="changed on the pedal")
    assert h.pedal.writes == []


def test_save_as_refuses_selected_and_unreadable_and_names_the_replaced_patch(h):
    """AC10."""
    sid = h("editor_open", slot=1)["session"]
    plan = h("editor_plan", session=sid, version=1, target=9, name="Copy Of 1", effects=[known(TS_DRIVE)])
    assert plan["replaces"] == "Patch 09"
    h.fails("editor_plan", session=sid, version=1, target=0, name="x", effects=[], match="is playing")
    h.pedal.corrupt_read_at = 12
    h.fails("editor_plan", session=sid, version=1, target=12, name="x", effects=[], kind="op")
    h.pedal.corrupt_read_at = None
    res = h("run_write", plan_id=plan["plan_id"])
    assert res["code"] == 0 and chain_of(h.pedal.slots[9]) == [TS_DRIVE]
    assert res["editor"]["slot"] == 9  # the editor now belongs to the slot just written


def test_delete_all_saves_the_empty_form_keeping_the_name(h):
    """AC4 / AC13a."""
    sid = h("editor_open", slot=2)["session"]
    _, res = save(h, sid, 1, 2, "Patch 02", [])
    p = Patch(h.pedal.slots[2])
    assert res["code"] == 0 and chain.is_empty_form(p) and p.name == "Patch 02"


@pytest.mark.parametrize("effects,match", [
    ([known(TS_DRIVE)] * 7, "up to 6"),
    ([{"id": 1234, "on": True, "values": []}], "isn't an MS-50G+ effect"),
    ([{"id": 0, "on": True, "values": []}], "empty list"),
    ([{"id": TS_DRIVE, "on": True, "values": [101, 0, 0, 0]}], "must be 0–100"),
    ([{"id": TS_DRIVE, "on": True, "values": [-1, 0, 0, 0]}], "whole number"),
    ([{"id": TS_DRIVE, "on": True, "values": [1.5, 0, 0, 0]}], "whole number"),
    ([{"id": TS_DRIVE, "on": 1, "values": [1, 0, 0, 0]}], "true or false"),
    ([{"id": TS_DRIVE, "on": True, "values": [1]}], "needs 4 values"),
    ([{"id": TS_DRIVE, "on": True, "values": [1, 0, 0, 0], "extra": 1}], "either"),
    ([{"keep": 9, "on": True}], "whole number"),
    ([{"keep": 0, "on": True}, {"keep": 0, "on": True}], "repeats"),
    ([known(KRAMPUS), known(MS_1959)], "One amp per patch"),
    ("not a list", "up to 6"),
])
def test_abuse_cases_are_refused(h, effects, match):
    """AC17: each refusal straight to the worker; nothing is written."""
    sid = h("editor_open", slot=1)["session"]
    h.fails("editor_plan", session=sid, version=1, target=1, name="Ok", effects=effects, match=match)
    assert h.pedal.writes == []


def test_abuse_cases_other_commands(h):
    sid = h("editor_open", slot=1)["session"]
    h.fails("editor_plan", session="nope", version=1, target=1, name="x", effects=[], match="has ended")
    h.fails("editor_plan", session=sid, version=True, target=1, name="x", effects=[])
    h.fails("editor_plan", session=sid, version=1, target=1, name=5, effects=[], match="must be text")
    h.fails("editor_plan", session=sid, version=1, target=1, name="x", effects=[], extra=1)  # unknown arg
    h.fails("plan_copy", source=1, target=1, match="different slot")
    h.fails("plan_copy", source=1, target=0, match="selected")
    h.fails("plan_erase", slot=0, match="is playing")
    h.fails("run_write", plan_id="made-up", match="expired")
    h.fails("run_switch_write", plan_id="made-up", match="expired")
    assert h.pedal.writes == []


# ---- copy, erase -------------------------------------------------------------------------------
def test_copy_exact_bytes_and_copy_of_the_playing_patch_takes_the_buffer(h):
    """AC12."""
    plan = h("plan_copy", source=2, target=9)
    assert plan["replaces"] == "Patch 09"
    assert h("run_write", plan_id=plan["plan_id"])["code"] == 0
    assert Patch(h.pedal.slots[9]).content == Patch(h.pedal.slots[2]).content
    h("select", slot=1)
    h.pedal.edit_buffer(Patch(h.pedal.slots[1]).renamed("Heard Live").raw)
    plan = h("plan_copy", source=1, target=10)
    h("run_write", plan_id=plan["plan_id"])
    assert Patch(h.pedal.slots[10]).name == "Heard Live"


def test_erase_writes_the_factory_empty_and_can_be_restored(h):
    """AC13."""
    before = h.pedal.slots[5]
    plan = h("plan_erase", slot=5)
    res = h("run_write", plan_id=plan["plan_id"])
    assert res["code"] == 0 and Patch(h.pedal.slots[5]).content == EMPTY_CONTENT
    assert h("state")["library"][5]["empty"] is True
    assert h("plan_erase", slot=5)["noop"]
    back = h("plan_write", slot=5, backup_file_id=res["backup_file_id"])
    h("run_write", plan_id=back["plan_id"])
    assert h.pedal.slots[5] == before


def test_erase_a_corrupt_slot_backs_it_up_verbatim(h):
    junk = b"PTCF" + bytes(844)
    h.pedal.slots[7] = junk
    h("connect")
    res = h("run_write", plan_id=h("plan_erase", slot=7)["plan_id"])
    assert res["code"] == 0 and Patch(h.pedal.slots[7]).content == EMPTY_CONTENT
    assert Path(res["backup"]).read_bytes() == junk


def test_restore_of_a_normal_write_refused_when_its_slot_is_playing(h):
    """AC13b."""
    res = h("run_write", plan_id=h("plan_erase", slot=5)["plan_id"])
    h("select", slot=5)
    h.fails("plan_write", slot=5, backup_file_id=res["backup_file_id"], match="Switch to another patch first")


# ---- the switch-away write (AC9) --------------------------------------------------------------
def open_playing(h, slot=1):
    h("select", slot=slot)
    return h("editor_open", slot=slot)


def test_switch_write_success_switches_back_and_rebases(h):
    h.empty(40, 60)
    r = open_playing(h)
    effects = [known(TS_DRIVE), *r["draft"]["effects"][1:]]
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Live Edit", effects=effects)
    assert plan["kind"] == "switch" and plan["mm"] == 40 and plan["mm_empty"]
    assert "switch to patch 41" in plan["message"]  # slot 40, as the pedal numbers it
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 0 and res["playing"] == 1 and h.pedal.current == 1
    assert chain_of(h.pedal.slots[1])[0] == TS_DRIVE and h.pedal.writes == [1]
    assert ops.SETTLE_S in h.sleeps  # the injected sleep, never a real clock
    assert res["editor"]["version"] == 2


def test_tempo_change_during_a_switch_away_write_waits_for_it(h):
    """Spec AC7/AC8: the owner changes the tempo while a switch-away write waits out AUTO SAVE; the change
    is queued and sent after the job, once the original patch is playing again."""
    h.empty(40, 60)
    r = open_playing(h)
    effects = [known(TS_DRIVE), *r["draft"]["effects"][1:]]
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Live Edit", effects=effects)
    seen: dict = {}

    def mid_job(s):
        if s == ops.SETTLE_S and "f" not in seen:
            seen["f"] = h.w.submit("set_tempo", {"bpm": 133, "slot": 1}, "c1")
            seen["live"], seen["current"] = list(h.pedal.live), h.pedal.current
    h.on_sleep = mid_job
    res = h("run_switch_write", plan_id=plan["plan_id"])
    seen["f"].result(timeout=10)
    assert res["code"] == 0 and seen["current"] == 40  # the job was on the switch-away slot then
    assert ("tempo", 133) not in seen["live"] and h.pedal.live[-1] == ("tempo", 133) and h.pedal.current == 1


def test_mm_choice(h):
    """Lowest Empty first; else NN+1, NN-1, ... wrapping; never NN, never corrupt; none -> refused."""
    w = h.w
    lib = [{"slot": i, "state": "ok", "empty": False} for i in range(100)]
    w._library = lib
    assert w._choose_mm(5) == 6
    lib[6]["state"] = "corrupt"
    assert w._choose_mm(5) == 4
    lib[99]["empty"] = lib[50]["empty"] = True
    assert w._choose_mm(5) == 50 and w._choose_mm(50) == 99
    assert w._choose_mm(99, frozenset()) == 50
    lib2 = [{"slot": i, "state": "unreadable", "empty": False} for i in range(100)]
    lib2[0] = {"slot": 0, "state": "ok", "empty": False}
    w._library = lib2
    assert w._choose_mm(99) == 0
    with pytest.raises(ops.UsageError, match="no other patch"):
        w._choose_mm(0)
    h("connect")


def test_new_patch_on_the_playing_empty_slot_never_picks_itself(h):
    h.empty(40, 41)
    h("select", slot=40)
    r = h("editor_new", slot=40, name="Brand New")
    plan = h("editor_plan", session=r["session"], version=1, target=40, name="Brand New", effects=[known(TS_DRIVE)])
    assert plan["kind"] == "switch" and plan["mm"] == 41
    assert h("run_switch_write", plan_id=plan["plan_id"])["code"] == 0
    assert Patch(h.pedal.slots[40]).name == "Brand New"


def test_switch_write_when_the_pedal_did_not_switch(h):
    """Spec AC7 switch-away branch: the pedal ignores the program change, so nothing is written."""
    h.empty(40, 60)
    r = open_playing(h)
    effects = [known(TS_DRIVE), *r["draft"]["effects"][1:]]
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Live Edit", effects=effects)
    assert plan["mm"] == 40
    h.pedal.select_ignored = {40}
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 4 and "didn't switch to patch 41" in res["message"] and h.pedal.writes == []


def test_new_patch_saved_to_an_empty_slot_that_is_not_playing(h):
    """Spec AC7: a New patch from an Empty slot, saved by a normal write (the slot isn't playing)."""
    h.empty(50)
    r = h("editor_new", slot=50, name="Fresh One")
    plan, res = save(h, r["session"], 1, 50, "Fresh One", [known(TS_DRIVE)])
    assert plan["kind"] != "switch" and res["code"] == 0 and h.pedal.writes == [50]
    assert Patch(h.pedal.slots[50]).name == "Fresh One" and chain_of(h.pedal.slots[50]) == [TS_DRIVE]


def test_switch_write_with_autosave_storing_the_snapshot(h):
    h.empty(40)
    h.pedal.autosave_on_select = True
    h("select", slot=1)
    h.pedal.edit_buffer(Patch(h.pedal.slots[1]).renamed("Unsaved Tweak").raw)
    r = h("editor_open", slot=1)
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 0 and Patch(h.pedal.slots[1]).name == "Saved"


def test_switch_write_refuses_if_autosave_stored_something_else(h):
    h.empty(40)
    r = open_playing(h)
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])
    real_select = h.pedal.select

    def select_and_store(slot):
        real_select(slot)
        if slot == 40:
            h.pedal.slots[1] = Patch(h.pedal.slots[1]).renamed("Something Else").raw
    h.pedal.select = select_and_store
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 4 and res["playing"] == 40 and h.pedal.writes == []
    assert "changed on the pedal when Sweetspot switched away" in res["message"] and res["backup_file_id"]


def test_switch_write_refused_before_switching(h):
    h.empty(40)
    r = open_playing(h)
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])
    h.pedal.current = 2  # the owner stomped to another patch
    h.fails("run_switch_write", plan_id=plan["plan_id"], match="no longer playing")
    h.pedal.current = 1
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])
    h.pedal.slots[40] = Patch(h.pedal.slots[2]).renamed("Not Empty Now").raw
    h.fails("run_switch_write", plan_id=plan["plan_id"], match="changed since the preview")
    assert h.pedal.current == 1 and h.pedal.writes == []


def test_switch_write_safety_copy_failure_changes_nothing(h, monkeypatch):
    h.empty(40)
    r = open_playing(h)
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])

    def boom(*a, **k):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(ops, "save_pedal_copy", boom)
    h.fails("run_switch_write", plan_id=plan["plan_id"], kind="op", match="safety copy")
    assert h.pedal.current == 1 and h.pedal.writes == []


def test_switch_write_select_back_fails_is_still_verified(h):
    h.empty(40)
    r = open_playing(h)
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])
    h.pedal.select_fails = {1}
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 0 and res["playing"] == 40 and "couldn't switch back" in res["message"]
    assert h.w._sessions[r["session"]].version == 2


def test_switch_write_late_autosave_is_caught_by_the_post_check(h):
    h.empty(40)
    r = open_playing(h)
    old = h.pedal.slots[1]
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])
    h.pedal.late_store = [1, old, 2]  # lands after the write's read-back
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 5 and res["playing"] == 1 and "doesn't hold the saved version" in res["message"]
    assert h.w._sessions[r["session"]].version == 1  # not re-based
    # Restore previous contents still runs (the record holds what the post-check saw)
    back = h("plan_write", slot=1, backup_file_id=res["backup_file_id"])
    assert back["kind"] == "switch_restore"
    assert h("run_switch_write", plan_id=back["plan_id"])["code"] == 0


def test_switch_restore_after_switch_write(h):
    """AC9 + AC13b: the restore of a switch-away save switches away too."""
    h.empty(40)
    r = open_playing(h)
    before = h.pedal.slots[1]
    _, res = save(h, r["session"], 1, 1, "Saved", [known(TS_DRIVE)])
    assert res["code"] == 0 and h.pedal.current == 1
    back = h("plan_write", slot=1, backup_file_id=res["backup_file_id"])
    assert back["kind"] == "switch_restore"
    out = h("run_switch_write", plan_id=back["plan_id"])
    assert out["code"] == 0 and Patch(h.pedal.slots[1]).content == Patch(before).content and h.pedal.current == 1
    h.fails("run_write", plan_id=back["plan_id"], match="expired")  # never through run_write


def test_switch_write_autosave_during_the_write_check_stays_on_mm(h):
    """A store landing during the write's own read-back/settle check: uncertain, and the app doesn't switch back."""
    h.empty(40)
    r = open_playing(h)
    old = h.pedal.slots[1]
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Saved", effects=r["draft"]["effects"])
    h.pedal.late_store = [1, old, 0]
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 5 and res["playing"] == 40 and h.pedal.current == 40
    assert "wasn't loaded" in res["message"] and res["backup_file_id"]


# ---- Verify pass 1: errors after the switch are reported truthfully ------------------------------
def _switch_plan(h, name="Saved", effects=None):
    h.empty(40)
    r = open_playing(h)
    return r, h("editor_plan", session=r["session"], version=1, target=1, name=name,
                 effects=r["draft"]["effects"] if effects is None else effects)


def test_switch_refusal_after_switching_says_mm_is_playing(h):
    """B1: a late AUTO SAVE after step 4 makes safe_write refuse (OpError): not written, patch 40 playing."""
    _r, plan = _switch_plan(h)
    real_read, reads = h.pedal.read_slot, []

    def read(slot):
        out = real_read(slot)
        if slot == 1 and h.pedal.current == 40:
            reads.append(1)
            if len(reads) == 1:  # after step 4's read, NN changes before the write's own read
                h.pedal.slots[1] = Patch(h.pedal.slots[1]).renamed("Late Store").raw
        return out
    h.pedal.read_slot = read
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 4 and res["playing"] == 40 and "Patch 41 is playing" in res["message"]
    assert h.pedal.writes == [] and h("state")["selected"] == 40 and res["backup_file_id"]


@pytest.mark.parametrize("exc", ["usage", "patch"])
def test_switch_other_refusals_after_switching(h, monkeypatch, exc):
    _r, plan = _switch_plan(h)
    from sweetspot.patch import PatchError

    def boom(*a, **k):
        raise ops.UsageError("refused for a test") if exc == "usage" else PatchError("bad for a test")
    monkeypatch.setattr(ops, "prepare_write", boom)
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 4 and res["playing"] == 40 and h.pedal.writes == []


def test_switch_restore_of_a_patch_with_an_unknown_effect(h):
    """B2: the restore's ADR-10 trust holds at run time too."""
    raw = bytearray(h.pedal.slots[1])
    p = Patch(bytes(raw))
    off = p.chunks[b"EDTB"][0]
    v = int.from_bytes(raw[off : off + 24], "little")
    raw[off : off + 24] = ((v & ~(((1 << 29) - 1) << 1)) | (0x0B000010 << 1)).to_bytes(24, "little")
    raw[36:40] = (0x0B000010).to_bytes(4, "little")
    h.pedal.slots[1] = bytes(raw)
    h.empty(40)
    r = open_playing(h)
    assert r["draft"]["effects"][0] == {"keep": 0, "on": True}
    _, res = save(h, r["session"], 1, 1, "Kept Unknown", r["draft"]["effects"])
    assert res["code"] == 0
    back = h("plan_write", slot=1, backup_file_id=res["backup_file_id"])
    out = h("run_switch_write", plan_id=back["plan_id"])
    assert out["code"] == 0 and h.pedal.slots[1] == bytes(raw) and h.pedal.current == 1


def test_switch_pedal_timeout_before_the_upload_is_not_written(h):
    """B3a: a select that times out before any upload: code 4, not 'uncertain'."""
    _r, plan = _switch_plan(h)
    h.pedal.select_fails = {40}
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 4 and "nothing was written" in res["message"] and h.pedal.writes == []
    assert res["playing"] == 1


def test_switch_failed_post_check_read_keeps_the_record(h):
    """B3b: verified write, then the post-check read fails: uncertain, with Restore offered."""
    _r, plan = _switch_plan(h)
    real_read = h.pedal.read_slot

    def read(slot):
        if slot == 1 and h.pedal.writes and h.pedal.current == 1:
            raise ProtocolError("corrupt reply to read slot 1: CRC mismatch")
        return real_read(slot)
    h.pedal.read_slot = read
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 5 and res["playing"] == 1 and res["backup_file_id"]
    assert res["backup_file_id"] in h.w._records


def test_plans_belong_to_their_connection(h):
    plan = h("plan_erase", slot=5)
    h.fails("run_write", conn="c2", plan_id=plan["plan_id"], match="expired")
    _r, sp = _switch_plan(h)
    h.fails("run_switch_write", conn="c2", plan_id=sp["plan_id"], match="expired")
    assert h("run_switch_write", plan_id=sp["plan_id"])["code"] == 0  # still usable by its owner


def test_switch_disk_error_after_switching_says_what_is_playing(h, monkeypatch):
    """Verify pass 2: an OSError in step 6 (the pre-write backup) is not-written with the real playing patch."""
    _r, plan = _switch_plan(h)
    real, calls = ops.save_pedal_copy, []

    def copy(*a, **k):
        calls.append(1)
        if len(calls) == 2:
            raise OSError(28, "No space left on device")
        return real(*a, **k)
    monkeypatch.setattr(ops, "save_pedal_copy", copy)
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 4 and res["playing"] == 40 and "Patch 41 is playing" in res["message"]
    assert h.pedal.writes == []


def test_switch_failure_message_names_the_real_playing_patch(h):
    _r, plan = _switch_plan(h)
    real_write = h.pedal.write_slot

    def write(slot, data, timeout=5.0):
        h.pedal.current = 7  # the owner stomps to patch 07 during the write
        h.pedal.store_on_write = False
        return real_write(slot, data, timeout)
    h.pedal.write_slot = write
    h.pedal.write_ack = False
    res = h("run_switch_write", plan_id=plan["plan_id"])
    assert res["code"] == 4 and res["playing"] == 7 and "Patch 08 is playing" in res["message"]


def test_unchanged_save_is_a_noop(h):
    r = open_playing(h)
    out = h("editor_plan", session=r["session"], version=1, target=1, name=r["draft"]["name"],
            effects=r["draft"]["effects"])
    assert out["noop"] and h.pedal.writes == []


def test_unstored_live_tweaks_can_be_saved_unchanged(h):
    """Verify pass 3: with AUTO SAVE off, the edit buffer can differ from flash; saving it unchanged writes."""
    h.empty(40)
    h("select", slot=1)
    tweaked = Patch(h.pedal.slots[1]).renamed("Live Only").raw
    h.pedal.edit_buffer(tweaked)
    r = h("editor_open", slot=1)
    assert r["unstored"] is True
    plan = h("editor_plan", session=r["session"], version=1, target=1, name=r["draft"]["name"],
             effects=r["draft"]["effects"])
    assert not plan["noop"] and plan["kind"] == "switch"
    assert h("run_switch_write", plan_id=plan["plan_id"])["code"] == 0
    assert Patch(h.pedal.slots[1]).name == "Live Only"
