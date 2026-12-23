"""Pedal transport tested through fake MIDI ports and a fake clock (no sleeps, no hardware)."""

from pathlib import Path

import mido
import pytest

from sweetspot import codec
from sweetspot.device import Pedal, PedalBusy, ProtocolError
from sweetspot.guard import UnsafeMessage

FIX = Path(__file__).parent / "fixtures"
Z = codec.HEADER


class Ports:
    """Fake in/out ports. `responder(raw) -> list[bytes]` scripts the pedal's replies."""

    def __init__(self, responder):
        self.responder, self.sent, self.pending = responder, [], []

    def send(self, msg):
        raw = bytes(msg.bytes())
        self.sent.append(raw)
        self.pending += [mido.Message.from_bytes(list(r)) for r in self.responder(raw)]

    def iter_pending(self):
        out, self.pending = self.pending, []
        return iter(out)

    def close(self):
        pass


class Clock:
    def __init__(self):
        self.t = 0.0

    def now(self):
        return self.t

    def idle(self):
        self.t += 0.1


def make(responder, tmp_path, **kw):
    ports, clock = Ports(responder), Clock()
    pedal = Pedal(inp=ports, out=ports, clock=clock.now, idle=clock.idle,
                  lock_path=str(tmp_path / "lock"), **kw)
    return pedal, ports, clock


IDENT = bytes.fromhex("F07E000602526E0023003" "12E3130F7")


def test_identity_and_info(tmp_path):
    def r(raw):
        if raw.startswith(b"\xf0\x7e"):
            return [IDENT]
        if raw == Z + b"\x44\xf7":
            return [Z + bytes.fromhex("43 64 00 50 06 64 00 0A 00 02 00 00 F7")]
        return []

    with make(r, tmp_path)[0] as p:
        ident = p.identity()
        assert (ident.model, ident.firmware) == ("MS-50G+", "1.10")
        info = p.info()
        assert (info.patches, info.patch_size, info.per_bank) == (100, 848, 10)


def test_stale_input_does_not_satisfy_request(tmp_path):

    def r(raw):
        return [IDENT] if raw.startswith(b"\xf0\x7e") else []

    p, ports, _ = make(r, tmp_path)
    ports.pending.append(mido.Message.from_bytes(list(IDENT[:-5] + b"9.99\xf7")))
    assert p.identity().firmware == "1.10"
    p.close()


def test_timeout_uses_injected_clock(tmp_path):
    p, _, clock = make(lambda raw: [], tmp_path)
    with pytest.raises(ProtocolError, match="did not answer"):
        p.info()
    assert 2.0 <= clock.t < 2.5
    p.close()


def test_read_slot_matches_echo_and_rejects_error(tmp_path):
    dump = (FIX / "slot005_45.syx").read_bytes()

    def r(raw):
        if raw[4] == 0x46 and raw[9] == 5:
            other = codec.build_slot_upload(6, codec.parse_patch_dump(dump).data)
            return [other, dump]  # unrelated dump first: must be skipped
        if raw[4] == 0x46:
            return [Z + b"\x00\x0a\xf7"]
        return []

    with make(r, tmp_path)[0] as p:
        assert p.read_slot(5)[:4] == b"PTCF"
        with pytest.raises(ProtocolError, match="rejected"):
            p.read_slot(7)


def test_write_slot_ack_variants(tmp_path):
    data = codec.parse_patch_dump((FIX / "slot005_45.syx").read_bytes()).data
    for reply, expected in [([Z + b"\x00\x00\xf7"], True), ([Z + b"\x00\x0a\xf7"], False), ([], False)]:
        p, ports, clock = make(lambda raw, reply=reply: reply if raw[4] == 0x45 else [], tmp_path)
        assert p.write_slot(85, data) is expected
        assert ports.sent[-1][4] == 0x45
        if not reply:
            assert 5.0 <= clock.t < 5.5  # write timeout is 5 s
        assert p.timeout == 2.0
        p.close()


@pytest.mark.parametrize("hexmsg", __import__("test_guard").DESTRUCTIVE)
def test_send_path_refuses_destructive(tmp_path, hexmsg):
    p, ports, _ = make(lambda raw: [], tmp_path)
    with pytest.raises(UnsafeMessage):
        p.send(bytes.fromhex(hexmsg.replace(" ", "")))
    assert ports.sent == []
    p.close()


def test_tempo_accepts_pedal_notification_as_ack(tmp_path):
    # observed on fw 1.10: tempo is answered by a 64 20 00 64 02 notification, never 64 20 01
    p, _ports, clock = make(BufferPedal(), tmp_path)
    p.set_tempo(132)
    assert clock.t < 1.0  # acked, no timeout
    p.close()


def test_tuner_and_param_bytes(tmp_path):
    p, ports, _ = make(BufferPedal(), tmp_path)
    p.tuner(True)
    p.tuner(False)
    p.set_param(0, 2, 300 % 101)  # Gain 98
    p.set_tempo(132)
    live = [m for m in ports.sent if m[4:6] in (b"\x64\x0b", b"\x64\x0c", b"\x64\x20") or m[4] == 0x50]
    assert live == [Z + b"\x64\x0b\xf7", Z + b"\x64\x0c\xf7", Z + b"\x50\xf7",
                    Z + bytes.fromhex("64 20 00 00 02 62 00 00 00 00 F7"),
                    Z + bytes.fromhex("64 20 00 64 02 04 01 00 00 00 F7")]
    p.close()


def test_exclusive_lock(tmp_path):
    p, _, _ = make(lambda raw: [], tmp_path)
    with pytest.raises(PedalBusy, match="pid"):
        make(lambda raw: [], tmp_path)
    p.close()
    make(lambda raw: [], tmp_path)[0].close()  # free again after close


def test_select_sends_bank_and_program(tmp_path):
    p, ports, _ = make(lambda raw: [], tmp_path)
    p.select(37)
    assert ports.sent == [b"\xb0\x00\x00", b"\xb0\x20\x03", b"\xc0\x07"]
    p.close()


class BufferPedal:
    """Edit-buffer emulation: replies like fw 1.10 — no echo when a value doesn't change."""

    def __init__(self, silent=False):
        from sweetspot.patch import Patch
        self.patch = Patch(codec.parse_patch_dump((FIX / "current_64_12.syx").read_bytes()).data)
        self.silent = silent  # simulate a lost echo even when the value changes
        self.changes = 0

    def _set(self, raw):
        from sweetspot.patch import Patch
        target, param = raw[7], raw[8]
        value = raw[9] | raw[10] << 7
        buf = bytearray(self.patch.raw)
        if target == 0x64:
            off, _ = self.patch.chunks[b"PRM2"]
            old = int.from_bytes(buf[off + 30 : off + 32], "little")
            new = (old & 0xF) | value << 4
            same = old == new
            buf[off + 30 : off + 32] = new.to_bytes(2, "little")
            reply = raw
        else:
            off, _ = self.patch.chunks[b"EDTB"]
            v = int.from_bytes(buf[off : off + 24], "little")
            pos, width = (0, 1) if param == 0 else (30, 12)
            mask = ((1 << width) - 1) << pos
            new = (v & ~mask) | (value << pos)
            same = v == new
            buf[off : off + 24] = new.to_bytes(24, "little")
            reply = raw[:6] + b"\x01" + raw[7:]
        self.patch = Patch(bytes(buf))
        if same or self.silent:
            return []
        self.changes += 1
        return [reply]

    def __call__(self, raw):
        if raw == Z + b"\x64\x13\xf7":
            return [codec.build_current_upload(self.patch.raw)]
        if raw[4:7] == b"\x64\x20\x00":
            return self._set(raw)
        if raw == Z + b"\x50\xf7":
            return [Z + b"\x00\x00\xf7"]
        return []


def test_unchanged_value_is_not_sent_and_succeeds_fast(tmp_path):
    bp = BufferPedal()
    p, ports, clock = make(bp, tmp_path)
    p.set_param(0, 2, 60)  # Gain already 60
    p.set_tempo(120)  # already 120
    assert clock.t < 0.5 and bp.changes == 0
    assert not any(m[4:7] == b"\x64\x20\x00" for m in ports.sent)
    p.close()


def test_changed_value_acked(tmp_path):
    bp = BufferPedal()
    p, _, clock = make(bp, tmp_path)
    p.set_param(0, 2, 61)
    p.set_tempo(132)
    p.set_param(0, 0, 0)
    assert bp.changes == 3 and clock.t < 0.5
    assert bp.patch.tempo == 132 and bp.patch.effects[0].params[0] == 61 and not bp.patch.effects[0].enabled
    p.close()


def test_lost_echo_verified_from_edit_buffer(tmp_path):
    bp = BufferPedal(silent=True)
    p, _, _ = make(bp, tmp_path)
    p.set_param(0, 2, 61)  # applied, echo lost → verified by reading the buffer
    assert bp.patch.effects[0].params[0] == 61
    p.close()


def test_change_not_applied_raises(tmp_path):
    bp = BufferPedal(silent=True)
    bp._set = lambda raw: []  # pedal ignores the change entirely
    p, _, _ = make(bp, tmp_path)
    with pytest.raises(ProtocolError, match="did not apply"):
        p.set_param(0, 2, 61)
    p.close()


def test_request_during_events_keeps_queued_events(tmp_path):
    knob1 = Z + bytes.fromhex("64 20 00 00 02 01 00 00 00 00 F7")
    knob2 = Z + bytes.fromhex("64 20 00 00 02 02 00 00 00 00 F7")

    def r(raw):
        return [IDENT] if raw.startswith(b"\xf0\x7e") else []

    p, ports, _ = make(r, tmp_path)
    ports.pending = [mido.Message.from_bytes(list(m)) for m in (knob1, knob2)]
    ev = p.events()
    assert next(ev) == knob1  # knob2 is now queued
    p.identity()  # a request made mid-monitor (like current_patch) must not swallow knob2
    assert next(ev) == knob2
    ev.close()
    assert p._held is None


def test_location_ignores_stray_program_change_before_bank(tmp_path):
    def r(raw):
        if raw == Z + b"\x33\xf7":  # a stray PC arrives first, then the real reply (bank 4, prog 2)
            return [bytes([0xC0, 7]), bytes([0xB0, 0, 0]), bytes([0xB0, 0x20, 4]), bytes([0xC0, 2])]
        return []
    p, _, _ = make(r, tmp_path)
    assert p.location() == 42


def test_poll_events_keeps_traffic_set_aside_by_requests(tmp_path):
    def r(raw):
        if raw.startswith(b"\xf0\x7e"):
            return [IDENT]
        return []

    p, ports, _ = make(r, tmp_path)
    with p:
        p.hold_events()
        assert p.poll_events() == []
        ports.pending.append(mido.Message.from_bytes([0xC0, 7]))  # user changed patch on the pedal
        p.identity()  # a request sets stray traffic aside...
        assert p.poll_events() == [bytes([0xC0, 7])]  # ...and it is still delivered
        assert p.poll_events() == []
        assert len(ports.sent) == 1  # poll_events sends nothing


def test_port_present_follows_the_os_port_list(tmp_path, monkeypatch):
    p, _, _ = make(lambda raw: [], tmp_path)
    with p:
        assert p.port_present()  # injected ports: nothing to watch
        p._port_name = "ZOOM MS Plus Series MIDI 1"
        monkeypatch.setattr(mido, "get_input_names", lambda: ["ZOOM MS Plus Series MIDI 1"])
        assert p.port_present()
        monkeypatch.setattr(mido, "get_input_names", list)
        assert not p.port_present()


def test_set_setting_waits_for_the_pedals_ack(tmp_path):
    """docs/settings: `64 20 00 64 <sid> <v>` is answered by `64 20 01 64 <sid> <v>` (fw 1.40)."""
    def ack(raw):
        if raw[4:8] == b"\x64\x20\x00\x64":
            return [Z + b"\x64\x20\x01" + raw[7:]]
        return []
    p, ports, clock = make(ack, tmp_path)
    p.set_setting(0x0C, 0x0B)
    assert ports.sent[-1] == Z + bytes.fromhex("64 20 00 64 0c 0b 00 00 00 00 f7") and clock.t < 1.0
    p.close()


def test_set_setting_without_ack_or_with_wrong_value_raises(tmp_path):
    p, _, clock = make(lambda raw: [], tmp_path)
    with pytest.raises(ProtocolError):
        p.set_setting(0x1F, 1)
    assert clock.t >= p.timeout
    p.close()
    q, _, _ = make(lambda raw: [Z + bytes.fromhex("64 20 01 64 1f 00 00 00 00 00 f7")]
                   if raw[4:8] == b"\x64\x20\x00\x64" else [], tmp_path)
    with pytest.raises(ProtocolError, match="not 1"):
        q.set_setting(0x1F, 1)
    q.close()


def test_set_setting_refuses_unproven_ids_and_ranges(tmp_path):
    from sweetspot.guard import UnsafeMessage
    p, ports, _ = make(lambda raw: [], tmp_path)
    for sid, v in ((0x11, 0), (0x14, 13), (0x6E, 0)):
        with pytest.raises(UnsafeMessage):
            p.set_setting(sid, v)
    assert not any(m[4:8] == b"\x64\x20\x00\x64" for m in ports.sent)
    p.close()


def test_set_setting_keeps_ack_in_arrival_order_when_events_held(tmp_path):
    """ADR-21: a notice that arrived before the ack must be polled before it, not after."""
    notice = Z + bytes.fromhex("64 20 00 64 0c 0c 00 00 00 00 f7")
    later = Z + bytes.fromhex("64 20 00 64 0c 09 00 00 00 00 f7")

    def pedal(raw):
        if raw[4:8] == b"\x64\x20\x00\x64":
            return [notice, Z + b"\x64\x20\x01" + raw[7:], later]
        return []
    p, _, _ = make(pedal, tmp_path)
    p.hold_events()
    p.set_setting(0x0C, 0x0B)
    ev = p.poll_events()
    acks = [e for e in ev if e[4:8] == b"\x64\x20\x01\x64"]
    assert ev.index(notice) < ev.index(acks[0]) < ev.index(later)
    p.close()


def test_set_setting_mismatch_still_reaches_the_event_stream(tmp_path):
    from sweetspot.device import SettingMismatch
    bad = Z + bytes.fromhex("64 20 01 64 1f 00 00 00 00 00 f7")
    p, _, _ = make(lambda raw: [bad] if raw[4:8] == b"\x64\x20\x00\x64" else [], tmp_path)
    p.hold_events()
    with pytest.raises(SettingMismatch) as e:
        p.set_setting(0x1F, 1)
    assert e.value.got == 0 and bad in p.poll_events()
    p.close()


def test_set_setting_ack_with_high_bytes_is_a_mismatch(tmp_path):
    from sweetspot.device import SettingMismatch
    odd = Z + bytes.fromhex("64 20 01 64 1f 01 01 00 00 00 f7")
    p, _, _ = make(lambda raw: [odd] if raw[4:8] == b"\x64\x20\x00\x64" else [], tmp_path)
    with pytest.raises(SettingMismatch):
        p.set_setting(0x1F, 1)
    p.close()


def test_set_setting_ack_of_wrong_length_is_a_mismatch(tmp_path):
    from sweetspot.device import SettingMismatch
    long_ack = Z + bytes.fromhex("64 20 01 64 14 08 00 00 00 00 00 f7")
    p, _, _ = make(lambda raw: [long_ack] if raw[4:8] == b"\x64\x20\x00\x64" else [], tmp_path)
    with pytest.raises(SettingMismatch) as e:
        p.set_setting(0x14, 8)
    assert e.value.got is None
    p.close()
