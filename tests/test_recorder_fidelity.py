"""The recorder's synchronous driver (tests/recorder.py) sends the same bytes, in the same order, as the
real threaded PedalWorker, for five flows on the byte simulator (docs/browser design ADR-B3).
Between steps both drivers do idle work until the worker is quiet (at least two idle polls, no pending
re-read), so the pedal's replies to select and edit mode are polled by both: the byte order doesn't depend on
how fast the machine is. The heartbeat is time-based in the threaded run, so it is moved out of reach here."""

import threading

import pytest
import sim
import test_web_editor as E

from sweetspot import ops


def flow(h):
    s = next(i for i in range(1, 100) if E.Patch(h.pedal.slots[i]).effects)
    h("select", slot=s)
    fx = E.Patch(h.pedal.slots[s]).effects[0]
    h("set_param", effect=fx.index, param=0, value=0 if fx.enabled else 1, effect_id=fx.id, slot=s)
    p = h("plan_write", slot=5, rename_to="Fidelity")
    h("run_write", plan_id=p["plan_id"])
    h("backup")
    full = h("list_backups")["full"][0]  # restore from that backup (only slots that differ are written)
    h("plan_write", slot=3, rename_to="Restore Me")  # make one slot differ from the backup
    h("run_write", plan_id=h("plan_write", slot=3, rename_to="Restore Me")["plan_id"])
    plan = h("plan_restore", backup_id=full["id"])
    if plan.get("plan_id"):
        h("run_restore", plan_id=plan["plan_id"])
    p = h("plan_write", slot=7, backup_file_id=h("run_write", plan_id=h("plan_write", slot=7, rename_to="Again")["plan_id"])["backup_file_id"])
    h("run_write", plan_id=p["plan_id"])
    h.pedal.slots[40] = E.chain.erase_bytes(h.pedal.slots[40])
    r = E.open_playing(h)
    effects = [E.known(E.TS_DRIVE), *r["draft"]["effects"][1:]]
    plan = h("editor_plan", session=r["session"], version=1, target=1, name="Live Edit", effects=effects)
    h("run_switch_write", plan_id=plan["plan_id"])


IDLES = [0]


class Threaded(E.H):
    def __call__(self, op, conn="c1", **args):
        res = self.w.submit(op, args, conn).result(timeout=20)
        start, waited = IDLES[0], 0.0
        # real waiting (conftest replaces time.sleep): at least two idle polls and nothing pending
        while waited < 5 and (IDLES[0] < start + 2 or not self.w._q.empty() or self.w.busy_with
                              or self.w._dirty_at is not None):
            threading.Event().wait(0.005)
            waited += 0.005
        assert waited < 5, "the threaded worker never went quiet"
        return res


class Synced(E.H):
    def __call__(self, op, **args):
        res = super().__call__(op, **args)
        for n in range(1, 200):  # the same idle work, on the virtual clock
            self.rec.tick_all()
            if n >= 2 and self.w._dirty_at is None:
                break
        return res


@pytest.fixture
def fast(monkeypatch):
    from sweetspot.web import worker as wmod
    monkeypatch.setattr(ops, "SETTLE_S", 0.05)
    monkeypatch.setattr(wmod, "HEARTBEAT_S", 1e9)


def test_recorder_driver_matches_the_threaded_worker(tmp_path, monkeypatch, fast):
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    from sweetspot.web import worker as wmod
    orig_idle = wmod.PedalWorker._idle

    def counted(self):
        IDLES[0] += 1
        return orig_idle(self)
    with monkeypatch.context() as m:
        m.setattr(wmod.PedalWorker, "_idle", counted)
        threaded = Threaded(tmp_path / "a", pedal=sim.SimPedal())
        try:
            flow(threaded)
        finally:
            threaded.close()
    with monkeypatch.context() as m:
        import recorder  # the recorder's own driver: synchronous submit, virtual clock, idle only on waits
        rec = recorder.Recording(tmp_path / "b")
        recorder._install(m, rec)
        Synced.rec = rec
        synced = Synced(tmp_path / "b", pedal=sim.SimPedal())
        try:
            flow(synced)
        finally:
            synced.w._close()
    a = threaded.pedal.sim.sent
    b = [bytes.fromhex(e["msg"]) for e in rec.events if e["kind"] == "send"]  # what the recorder recorded
    assert len(a) > 300
    assert [x.hex() for x in a] == [x.hex() for x in b]
