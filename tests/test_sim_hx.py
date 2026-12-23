"""The HX One simulator replays the five captures (docs/hxone design ADR-H10, task 6): for every message
the Librarian sent, the simulator's replies until the next one equal the captured replies, byte for byte."""

import mido
import pytest
from hx_fixtures import CAPTURES, HX1B, capture, records_read
from sim_hx import SimHx, VClock

from sweetspot.hxone import codec


def _state_n(raw: bytes) -> int | None:
    m = codec.parse(raw)
    if m is None or m.ch != 0 or (m.fa, m.fb) not in ((0x01, 0x03), (0x01, 0x07)):
        return None
    w = codec.words(m.payload)
    return w[4] if (m.fa, m.fb) == (0x01, 0x03) else w[3]


def _owner_edit(raw: bytes) -> bool:
    """The pedal's push when the owner turns a knob: `2 10 2 N 3 1 0` (no request causes it)."""
    m = codec.parse(raw)
    return m is not None and m.ch == 0 and (m.fa, m.fb) == (0x01, 0x07) and codec.words(m.payload)[5] == 1


def replay(name: str) -> tuple[SimHx, list[list[bytes]], list[list[bytes]]]:
    lines = capture(name)
    clock = VClock(lines[0].t)
    sim = SimHx(HX1B, clock=clock, faults={"librarian_push": True})  # the Librarian saw the owner's edits pushed
    pedal = [codec.parse(line.raw) for line in lines if not line.sent]
    for ch in (0, 1):  # the capture may start mid-session: take up the pedal's counters and state
        first = next((m for m in pedal if m is not None and m.ch == ch), None)
        if first is not None:
            sim.seq[ch] = first.seq
    sim.current = next((n for line in lines if not line.sent and (n := _state_n(line.raw)) is not None), 0)
    first_name = next((m for m in pedal if m is not None and (m.fa, m.fb) == (0x02, 0x00)), None)
    if first_name is not None:
        sim.name_buf[:] = first_name.payload[16:33]
    reads = iter(records_read(name))
    edited = False
    got: list[list[bytes]] = [[]]
    want: list[list[bytes]] = [[]]
    for line in lines:
        clock.t = max(clock.t, line.t)
        m = codec.parse(line.raw)
        if not line.sent and _owner_edit(line.raw):
            sim.owner_edit()  # the owner's action on the pedal, at the time the capture shows it
            edited = True
        got[-1].extend(sim.release())
        if not line.sent:
            want[-1].append(line.raw)
            continue
        if m is not None and m.ch == 1 and (m.fa, m.fb) == (0, 0x0B) and codec.words(m.payload)[:2] == [0xC, 4]:
            n, chunks = next(reads)
            body = codec.join_record(chunks)
            if n < 128 and body != sim.presets[n]:
                assert edited, f"{name}: record {n} changed with no edit on the pedal"
                sim.owner_save(n, body)  # the owner saved the edit on the pedal (no message shows a save)
        sim.out.send(mido.Message.from_bytes(list(line.raw)))
        got.append([])
        want.append([])
    clock.advance(60)
    got[-1].extend(sim.release())
    return sim, got, want


@pytest.mark.parametrize("name", CAPTURES)
def test_replies_equal_the_capture(name):
    """Byte for byte, the pedal's seq numbers included."""
    sim, got, want = replay(name)
    assert sim.protocol_errors == []
    assert len(got) == len(want)
    for i, (g, w) in enumerate(zip(got, want, strict=True)):
        assert [r.hex(" ") for r in g] == [r.hex(" ") for r in w], f"{name}: replies after request {i}"


def test_restore_capture_leaves_the_backup_on_the_simulated_pedal():
    sim, _, _ = replay("restore")
    from hx_fixtures import backup
    presets, globals_body = backup()
    assert sim.presets == list(presets) and sim.globals_body == globals_body
    assert sim.writes == list(range(129))


def test_a_write_to_the_current_slot_keeps_the_loaded_flux_until_a_select():
    """As the owner's pedal does (docs/hxone-ui design "First FLUX write on the pedal")."""
    clock = VClock()
    sim = SimHx(HX1B, clock=clock)
    old, new = sim.presets[0], bytearray(sim.presets[9])
    new[428:432] = (2500).to_bytes(4, "little")
    for raw in codec.write_messages("preset", 0, bytes(new), (0, 1)):
        sim.out.send(mido.Message.from_bytes(list(raw)))
    assert sim.presets[0] == bytes(new)
    assert sim.loaded[416:488] == old[416:488] != new[416:488]
    assert sim.loaded[:416] + sim.loaded[488:] == bytes(new[:416] + new[488:])
    sim.out.send(mido.Message.from_bytes(list(codec.frame(1, 2, 0, 0, 0x0B, codec.to_words(0xE, 4, 0)))))
    assert sim.loaded == bytes(new)
    for raw in codec.write_messages("preset", 5, old, (3, 4)):  # another slot: nothing to do with what is loaded
        sim.out.send(mido.Message.from_bytes(list(raw)))
    assert sim.loaded == bytes(new) and sim.protocol_errors == []


def test_runs_on_the_virtual_clock():
    clock = VClock()
    sim = SimHx(HX1B, clock=clock)
    body = sim.presets[3]
    for raw in codec.write_messages("preset", 3, body, (0, 1)):
        sim.out.send(mido.Message.from_bytes(list(raw)))
    assert list(sim.inp.iter_pending()) == []  # the ack is due 40 ms later
    clock.advance(0.040)
    (ack,) = [bytes(m.bytes()) for m in sim.inp.iter_pending()]
    assert codec.words(codec.parse(ack).payload)[:3] == [1, 4, 0]


def test_plugs_into_wire(tmp_path):
    from sweetspot.hxone import guard
    from sweetspot.wire import Wire

    clock = VClock()
    sim = SimHx(HX1B, clock=clock)
    with Wire(hint="HX One", guard=guard, inp=sim.inp, out=sim.out, clock=clock, idle=clock.idle,
              lock_path=str(tmp_path / "lock")) as wire:
        wire.send(codec.frame(1, 0, 0, 0, 7, codec.to_words(5, 0, 0)))
        reply = wire.receive(lambda r: codec.parse(r) is not None, "count")
    assert codec.words(codec.parse(reply).payload)[:3] == [1, 4, 0x81]
    assert 0.142 <= clock.now() < 0.15  # the count reply's captured delay, on the virtual clock


def test_faults_are_one_shot_and_targeted():
    clock = VClock()
    sim = SimHx(HX1B, clock=clock, faults={"malformed:flags": "read:5", "drop_ack": 7, "corrupt_readback": 8})
    send = lambda raw: sim.out.send(mido.Message.from_bytes(list(raw)))
    send(codec.frame(1, 0, 0, 0, 0x0B, codec.to_words(0xC, 4, 4)))
    assert next((m.fa, m.fb) for m in map(codec.parse, sim.release())) == codec.READ_MORE
    send(codec.frame(1, 1, 0, 0, 0x0B, codec.to_words(0xC, 4, 5)))
    assert next((m.fa, m.fb) for m in map(codec.parse, sim.release())) == (0x00, 0x0C)
    send(codec.frame(1, 2, 0, 0, 0x0B, codec.to_words(0xC, 4, 5)))
    assert next((m.fa, m.fb) for m in map(codec.parse, sim.release())) == codec.READ_MORE
    for slot, seqs in ((7, (3, 4)), (8, (5, 6))):
        for raw in codec.write_messages("preset", slot, sim.presets[0], seqs):
            send(raw)
    clock.advance(1)
    assert len(sim.release()) == 1  # slot 7's ack was dropped; slot 8's came
    assert sim.presets[7] == sim.presets[0] and sim.presets[8] != sim.presets[0]
    assert sim.protocol_errors == []
