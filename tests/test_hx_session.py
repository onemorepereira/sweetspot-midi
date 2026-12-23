"""HxSession on the simulator, on a virtual clock (docs/hxone spec AC1, AC3-AC5; design task 7)."""

import math
import struct

import pytest
from hx_fixtures import CAPTURES, HX1B, backup, capture
from sim_hx import SimHx, VClock, session_on, wire_for

from sweetspot.hxone import codec, guard
from sweetspot.hxone.models import Models
from sweetspot.hxone.session import (
    BadReply,
    HxSession,
    NotHxOne,
    PedalTimeout,
    PortGone,
    State,
    firmware_display,
)

W = codec.to_words


@pytest.fixture
def opened(tmp_path):
    made = []

    def make(**kw):
        d = tmp_path / str(len(made))
        d.mkdir()
        got = session_on(d, **kw)
        made.append(got[2])
        return got

    yield make
    for s in made:
        s.wire.close()
    guard.set_channel(1)


def sent(sim: SimHx, since: int = 0) -> list[bytes]:
    return [raw for _, raw in sim.received[since:]]


# ---- AC1, AC3: connect -------------------------------------------------------------------------------
def test_connect_sends_the_captured_sequence_byte_for_byte(opened):
    sim, _, s = opened()
    lines = capture("sync-and-backup")
    starts = [i for i, line in enumerate(lines) if line.sent and line.raw == guard.IDENTITY_REQUEST]
    captured = [line.raw for line in lines[starts[-1]:] if line.sent][:6]
    assert sent(sim) == captured
    assert s.identity is not None and s.identity.firmware == "3.8.3.0.0" and s.identity.tested
    assert s.identity.display == "3.83" and s.identity.version == bytes([0, 0, 0x53, 0x03])
    assert s.state == State(0, None)  # the state reply gives the preset, not the unsaved flag
    assert sim.protocol_errors == []


def test_untested_firmware_is_reported(opened):
    _, _, s = opened(firmware="3.9.0.0.0")
    assert s.firmware == "3.9.0.0.0" and not s.identity.tested and s.identity.display == "3.90"


@pytest.mark.parametrize(("fw", "shown"), [("3.8.3.0.0", "3.83"), ("3.10.2.0.0", "3.10.2"), (None, "unknown"),
                                           ("4.0.0.0.0", "4.00")])
def test_firmware_display(fw, shown):
    assert firmware_display(fw) == shown


def test_missing_image_info_means_firmware_unknown(opened):
    _, clock, s = opened(faults={"no_image_info": True})
    assert s.firmware is None and s.identity.display == "unknown" and not s.identity.tested
    assert clock.now() >= 2.0  # waited the 2 s for it
    assert any("no image-info" in line for line in s.log)


@pytest.mark.parametrize("edit", [(10, 0x06), (8, 0x26), (6, 0x02)])
def test_other_device_is_not_an_hx_one(opened, edit):
    sim, _, s = opened(connect=False)
    reply = bytearray(sim.identity_reply)
    reply[edit[0]] = edit[1]
    sim.identity_reply = bytes(reply)
    with pytest.raises(NotHxOne, match="isn't an HX One"):
        s.connect()
    assert sent(sim) == [guard.IDENTITY_REQUEST]  # nothing more


def test_counters_start_at_zero_per_channel_and_wrap(opened):
    sim, _, s = opened()
    for n in range(130):
        s.read_name(n % 128)
    seqs = [codec.parse(r).seq for r in sent(sim, 6)]
    assert seqs[:3] == [2, 3, 4]  # ch 1 went 0 (ping), 1 (count)
    assert seqs[125:128] == [127, 0, 1]
    s.ping(0)
    assert codec.parse(sent(sim)[-1]).seq == 3  # ch 0 went 0 (ping), 1 and 2 (state query)


def test_reply_timeout_is_two_seconds_on_the_virtual_clock(opened):
    sim, clock, s = opened()
    sim._name = lambda n: None  # type: ignore[method-assign]  # a pedal that stopped answering
    t0 = clock.now()
    with pytest.raises(PedalTimeout):
        s.read_name(3)
    assert 2.0 <= clock.now() - t0 < 2.01


def test_chunk_gap_timeout(opened):
    _sim, clock, s = opened(faults={"malformed:stall": "read:9"})
    t0 = clock.now()
    with pytest.raises(PedalTimeout, match=r"chunk 1"):
        s.read_record(9)
    assert 2.0 <= clock.now() - t0 < 2.01


def test_globals_ack_waits_30_seconds(opened):
    tok = guard._token_for_tests()
    sim, clock, s = opened(faults={"globals_ack_ms": 29500})
    t0 = clock.now()
    s.write_record(128, sim.globals_body, tok)
    assert 29.5 <= clock.now() - t0 < 29.51
    sim2, _clock2, s2 = opened(faults={"globals_ack_ms": 30500})
    with pytest.raises(PedalTimeout, match="30s"):
        s2.write_record(128, sim2.globals_body, tok)


# ---- reads and writes ----------------------------------------------------------------------------
def test_reads_names_records_and_globals(opened):
    presets, globals_body = backup()
    sim, _, s = opened(models=Models.load())
    assert s.read_name(0) == "Glow Plug"
    r = s.read_record(15)
    assert r.body == presets[15] and not r.invalid and r.n == 15
    g = s.read_record(128)
    assert g.body == globals_body and not g.invalid
    s.select(42)
    assert sim.current == 42 and s.state == State(42, False)


def test_invalid_record_is_returned_with_its_reasons(opened):
    sim, _, s = opened()
    b = bytearray(sim.presets[7])
    b[28:32] = struct.pack("<f", math.nan)
    sim.presets[7] = bytes(b)
    r = s.read_record(7)
    assert r.invalid and any("finite" in p for p in r.problems) and r.body == bytes(b)


def test_write_record_sends_the_table_messages_and_takes_the_ack(opened):
    tok = guard._token_for_tests()
    presets, _ = backup()
    sim, _, s = opened()
    before = len(sim.received)
    s.write_record(3, presets[10], tok)
    msgs = [codec.parse(r) for r in sent(sim, before)]
    assert [(m.chunk, m.fa, m.fb) for m in msgs] == [(0, 1, 0x0B)] + [(i, 0x0D, 1) for i in range(6)] + [(6, 0x0A, 6)]
    assert {m.seq for m in msgs[1:]} == {msgs[0].seq + 1}
    assert sim.presets[3] == presets[10] and sim.writes == [3]
    s.read_name(3)  # the counter moved past both seqs
    assert codec.parse(sent(sim)[-1]).seq == msgs[0].seq + 2


def test_write_without_the_capability_is_refused_by_the_guard(opened):
    sim, _, s = opened()
    before = len(sim.received)
    with pytest.raises(guard.UnsafeMessage):
        s.write_record(3, sim.presets[3], None)
    assert len(sim.received) == before


def test_cc_goes_out_on_the_channel_setting(opened):
    sim, _, s = opened()
    s.cc(4, 127)
    s.set_channel(7)
    s.cc(3, 64)
    with pytest.raises(guard.UnsafeMessage):
        s.cc(72, 0)
    assert sent(sim)[-2:] == [bytes([0xB0, 4, 127]), bytes([0xB6, 3, 64])]


# ---- AC4: live state -----------------------------------------------------------------------------
def test_captured_notifications_update_the_state(tmp_path):
    """The model127 capture's ch 0 traffic, fed to a session as received: state follows it."""
    lines = [line.raw for line in capture("model127") if not line.sent]
    seen = []

    class Inp:
        def __init__(self):
            self.queue = []

        def iter_pending(self):
            import mido
            out, self.queue = self.queue, []
            return iter(mido.Message.from_bytes(list(r)) for r in out)

        def close(self):
            pass

    inp = Inp()
    from sweetspot.wire import Wire
    clock = VClock()
    s = HxSession(Wire(hint="HX One", guard=guard, inp=inp, out=inp, clock=clock, idle=clock.idle,  # type: ignore[arg-type]
                       lock_path=str(tmp_path / "l")))
    s.on_state = lambda st: seen.append((st.current, st.unsaved))
    for raw in lines:
        m = codec.parse(raw)
        if m is not None and m.ch == 0:
            inp.queue.append(raw)
            s.poll()
    # the state reply names the preset and makes the flag unknown; notifications carry the flag (the owner's edit at
    # 164.073 s, pushed to the Librarian: the owner's pedal doesn't push it to Sweetspot, spec AC4 amended)
    assert seen == [(127, None), (127, False), (127, True), (127, None), (127, False), (127, None), (127, False),
                    (116, None), (116, False), (127, None), (127, False)]
    assert s.log == []  # ping replies and state messages: nothing ignored
    s.wire.close()


def test_notifications_arrive_within_the_job_without_touching_it(opened):
    sim, _, s = opened(faults={"ch0_during_job": True})
    sim.unsaved = True
    sim.current = 0
    r = s.read_record(5)
    assert not r.invalid
    assert s.state.unsaved is True


def test_notification_during_a_globals_write(opened):
    """Spec AC5's proof case: the pedal pushes ch 0 state while the globals ack is pending (~17 s)."""
    tok = guard._token_for_tests()
    sim, clock, s = opened(faults={"ch0_during_job": True})
    sim.unsaved = True
    t0 = clock.now()
    s.write_record(128, sim.globals_body, tok)
    assert clock.now() - t0 >= 16.9
    assert s.state == State(0, True)
    assert s.log == []


def test_the_pedal_pushes_nothing_the_state_query_sees_a_preset_change(opened):
    """Spec AC4, amended 2026-12-20: the owner's pedal never pushes an edit or a preset change made on it."""
    sim, clock, s = opened()
    s.select(3)
    clock.advance(0.1)
    assert s.poll() == State(3, False)  # our own select's notification: clean
    n = len(sim.released)
    sim.owner_edit()
    sim.owner_select(9)
    clock.advance(1)
    assert s.poll() == State(3, False) and len(sim.released) == n  # nothing came
    assert s.query_state() == State(9, None)  # the new preset; its unsaved flag is never known
    assert s.query_state() == State(9, None)


def test_a_state_reply_makes_the_unsaved_flag_unknown(opened):
    """After our own select reported the preset clean, the owner may edit it on the pedal unseen."""
    _, clock, s = opened()
    s.select(3)
    clock.advance(0.1)
    assert s.poll() == State(3, False)
    assert s.query_state() == State(3, None)


def test_librarian_push_notifications_are_still_handled(opened):
    sim, clock, s = opened(faults={"librarian_push": True})
    sim.owner_edit()
    assert s.poll() == State(0, True)
    sim.owner_select(9)
    clock.advance(0.01)
    assert s.poll() == State(9, False)


# ---- AC5: unexpected replies -----------------------------------------------------------------------
@pytest.mark.parametrize(("kind", "op", "run"), [
    ("command", "select:4", lambda s: s.select(4)),
    ("length", "select:4", lambda s: s.select(4)),
    ("flags", "select:4", lambda s: s.select(4)),
    ("header", "select:4", lambda s: s.select(4)),
    ("chunk_order", "select:4", lambda s: s.select(4)),
    ("packing", "select:4", lambda s: s.select(4)),
    ("command", "name:4", lambda s: s.read_name(4)),
    ("flags", "read:4", lambda s: s.read_record(4)),
    ("header", "read:4", lambda s: s.read_record(4)),
    ("length", "read:4", lambda s: s.read_record(4)),
    ("chunk_order", "read:4", lambda s: s.read_record(4)),
    ("packing", "read:4", lambda s: s.read_record(4)),
    ("flags", "read:128", lambda s: s.read_record(128)),
    ("header", "read:128", lambda s: s.read_record(128)),
])
def test_a_malformed_reply_aborts_and_nothing_more_is_sent(opened, kind, op, run):
    sim, _, s = opened(faults={f"malformed:{kind}": op})
    before = len(sim.received)
    with pytest.raises(BadReply):
        run(s)
    after = len(sim.received)
    assert after == before + 1  # the request, nothing after it
    with pytest.raises(BadReply, match="reconnect"):
        s.read_name(0)
    assert len(sim.received) == after


@pytest.mark.parametrize("kind", ["command", "length", "flags", "header", "packing"])
def test_a_malformed_write_ack_aborts(opened, kind):
    tok = guard._token_for_tests()
    sim, _, s = opened(faults={f"malformed:{kind}": "write:6"})
    with pytest.raises(BadReply):
        s.write_record(6, sim.presets[6], tok)


@pytest.mark.parametrize("n, limit", [(6, 2.0), (128, 30.0)])
def test_a_missing_ack_times_out(opened, n, limit):
    tok = guard._token_for_tests()
    sim, clock, s = opened(faults={"drop_ack": n})
    start = clock.now()
    with pytest.raises(PedalTimeout):
        s.write_record(n, sim.presets[6] if n < 128 else sim.globals_body, tok)
    assert clock.now() - start == pytest.approx(limit, abs=0.05)


def test_a_stale_ack_cannot_answer_a_write(opened):
    tok = guard._token_for_tests()
    sim, _, s = opened(faults={"drop_ack": 6})
    sim._push(0.0, 1, 0, 0x00, 0x0B, W(1, 4, 0))  # a late ack from nowhere
    s.poll()
    with pytest.raises(PedalTimeout):
        s.write_record(6, sim.presets[6], tok)
    assert any("stale ch 1 message dropped before a write" in line for line in s.log)


def test_ch0_junk_is_ignored_and_logged(opened):
    sim, _, s = opened()
    junk = codec.frame(0, 9, 0, 0x01, 0x07, W(7, 4, 1))
    sim.inject(junk)
    sim.inject(bytes([0xF0, 0x7E, 0x00, 0x06, 0x02, 0xF7]))
    assert s.read_name(1) == "Vital Dist"
    assert any(junk[:16].hex(" ") in line and "ignored" in line for line in s.log)


def test_stale_ch1_traffic_cannot_answer_a_request(opened):
    sim, _, s = opened()
    sim._push(0.0, 1, 0, 0x00, 0x0B, W(1, 4, 0))  # a late ack from nowhere
    s.poll()
    assert s.read_name(2) == "Night Heron"  # the stale ack was dropped, not taken as the reply
    assert any("stale ch 1" in line for line in s.log)


# ---- the pedal's own ch 1 counter, and the ping that ends a read (R38) ------------------------------------
@pytest.mark.parametrize("name", CAPTURES)
def test_the_captured_counters_have_no_gap(name):
    """The evidence for the check: in every capture, each message the pedal sent is one after the last on its
    channel, wrapping after 127, whatever it is (chunks, names, acks, count, notifications)."""
    last: dict[int, int] = {}
    for line in capture(name):
        m = None if line.sent else codec.parse(line.raw)
        if m is None:
            continue
        if m.ch in last:
            assert m.seq == (last[m.ch] + 1) % 128, f"{name} at {line.t}"
        last[m.ch] = m.seq
    assert set(last) == {0, 1}


def test_the_counter_may_start_anywhere_and_wrap_inside_a_record(opened):
    sim, clock, s = opened(connect=False)
    sim.seq = {0: 90, 1: 122}  # as recorded on the pedal: a connect doesn't restart it
    s.connect()
    for n in range(30):
        s.read_record(n)  # wraps inside the replies
        s.select(n)
        clock.advance(0.1)
    assert s.read_record(128).problems == ()


@pytest.mark.parametrize("read_ms", [0, 20])
def test_a_read_that_answered_another_program_fails(opened, read_ms):
    _, _, s = opened(faults={"other_read": [5, 20, 1], "read_ms": read_ms})
    s.read_record(19)
    with pytest.raises(BadReply, match="another program") as e:
        s.read_record(20)
    assert e.value.kind == "crossed"


def test_a_gap_in_the_pedals_counter_fails_the_read(opened):
    sim, _, s = opened()
    s.read_record(19)
    sim.seq[1] = (sim.seq[1] + 1) % 128
    with pytest.raises(BadReply, match="another program") as e:
        s.read_record(20)
    assert e.value.kind == "sequence"


def test_another_programs_finished_traffic_between_our_requests_is_harmless(opened):
    sim, clock, s = opened(models=Models.load())
    s.read_record(19)
    sim._read(5)
    clock.advance(0.1)
    assert s.read_record(20).body == sim.presets[20]
    assert any("stale ch 1" in line for line in s.log)


def test_port_gone(opened):
    sim, _, s = opened()
    sim.unplug()
    with pytest.raises(PortGone):
        s.read_name(2)


def test_ack_on_the_wrong_channel_is_not_a_reply(tmp_path):
    clock = VClock()
    sim = SimHx(HX1B, clock=clock)
    s = HxSession(wire_for(sim, clock, str(tmp_path / "l")))
    s.connect()
    sim.inject(codec.frame(0, 3, 0, 0x00, 0x0B, W(1, 4, 0)))  # a ping reply on ch 0: the ch 0 handler's
    assert s.read_name(5) == sim.presets[5][1412:1428].split(b"\x00")[0].decode()
    s.wire.close()
