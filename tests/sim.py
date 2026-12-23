"""Byte-level MS-50G+ simulator (docs/browser design ADR-B3).

`Sim` answers the SysEx and channel messages a real `Pedal` sends, from the formats proven on the
owner's pedal (device.py, discovery docs). `SimPedal` is a real `sweetspot.device.Pedal` wired to a Sim,
exposing the attributes and fault flags of tests/fake.py's method-level `FakePedal`, so the existing
tests can run unchanged against real bytes (`pytest --sim`) and be recorded as scenarios.
"""

from __future__ import annotations

import mido
from fake import stock_slots

from sweetspot import codec
from sweetspot.device import Identity, Pedal, v5
from sweetspot.patch import Patch, PatchError

Z = codec.HEADER
ACK = Z + b"\x00\x00\xf7"
NAK = Z + b"\x00\x0a\xf7"
MODEL_CODES = {"MS-50G+": 0x23, "MS-60B+": 0x2E, "MS-70CDR+": 0x2F}


class Sim:
    """Pedal state and its replies. Fault flags match FakePedal's (tests/fake.py)."""

    def __init__(self, *, model: str = "MS-50G+", firmware: str = "1.10"):
        self.slots = stock_slots()
        self.model, self.firmware = model, firmware
        self.code = MODEL_CODES.get(model, 0x7E)  # an unknown Zoom model (7-bit, as on the wire)
        self.current = 0
        self.buffer: bytes | None = None
        self.writes: list[int] = []
        self.live: list[tuple] = []
        self.tuner_on: bool | None = None
        self.in_edit_mode = False
        self.present = True
        self.settings_sent: list[tuple[int, int]] = []
        # fault flags (FakePedal names)
        self.write_ack = True
        self.store_on_write = True
        self.store_mangled = False
        self.store_tail: bytes | None = None
        self.corrupt_read_at: int | None = None
        self.read_fail_after_write = False
        self.autosave_on_select = False
        self.late_store: list | None = None
        self.select_ignored: set[int] = set()  # program changes to these get no response; location stays
        self.select_fails: set[int] = set()
        self.setting_reply: str | int = "ack"
        self.before_ack: list[bytes] = []
        # transport state
        self.out: list[bytes] = []  # pedal -> host, not yet read (tests append to it as pedal.events)
        self.sent: list[bytes] = []  # host -> pedal, in order
        self._bank = 0

    # ---- helpers ------------------------------------------------------------------------------
    def playing(self) -> bytes:
        return self.buffer if self.buffer is not None else self.slots[self.current]

    def reply(self, *msgs: bytes) -> None:
        self.out.extend(msgs)

    def inject(self, raw: bytes) -> None:
        """Unsolicited traffic from the pedal (a notice, an AUTO SAVE dump)."""
        self.out.append(bytes(raw))

    # ---- the pedal ----------------------------------------------------------------------------
    def receive(self, raw: bytes) -> None:
        self.sent.append(raw)
        if not self.present:
            raise OSError("MIDI port is gone")
        if raw == bytes.fromhex("F07E7F0601F7"):
            fw = self.firmware.encode("ascii")[:4].ljust(4, b" ")
            return self.reply(bytes([0xF0, 0x7E, 0x00, 0x06, 0x02, 0x52, 0x6E, 0x00, self.code, 0x00]) + fw + b"\xf7")
        if raw[0] == 0xB0 and raw[1] == 0x20:
            self._bank = raw[2]
            return None
        if raw[0] == 0xB0:
            return None
        if raw[0] == 0xC0:
            return self._select(self._bank * 10 + raw[1])
        cmd = raw[len(Z):]
        if raw == Z + b"\x44\xf7":
            return self.reply(Z + b"\x43" + bytes([0x64, 0x00, 0x50, 0x06, 0x64, 0x00, 0x0A, 0x00, 0x02]) + bytes(16) + b"\xf7")
        if raw == Z + b"\x33\xf7":
            bank, prog = divmod(self.current, 10)
            return self.reply(bytes([0xB0, 0x00, 0x00]), bytes([0xB0, 0x20, bank]), bytes([0xC0, prog]))
        if raw == Z + b"\x50\xf7":
            self.in_edit_mode = True
            return self.reply(Z + b"\x00\x00\xf7")  # verified on the real pedal: same bytes as a write ACK
        if raw == Z + b"\x64\x13\xf7":
            return self.reply(codec.build_current_upload(self.playing()))
        if raw in (Z + b"\x64\x0b\xf7", Z + b"\x64\x0c\xf7"):
            self.tuner_on = raw[len(Z) + 1] == 0x0B
            return None
        if cmd[0] == 0x46:
            return self._read(cmd[3] * 10 + cmd[5])
        if cmd[:3] == codec.CMD_SLOT_DUMP:
            return self._write(raw)
        if cmd[:3] == b"\x64\x20\x00":
            return self._live(cmd)
        return None  # anything else: no answer (the guard never lets an unknown command through)

    def _read(self, slot: int) -> None:
        if self.late_store is not None and self.writes:  # a late AUTO SAVE lands after the read-back
            self.late_store[2] -= 1
            if self.late_store[2] < 0:
                self.slots[self.late_store[0]] = self.late_store[1]
                self.late_store = None
        if self.read_fail_after_write and self.writes:
            return None  # no answer: Pedal times out
        msg = codec.build_slot_upload(slot, self.slots[slot])
        if slot == self.corrupt_read_at:
            b = bytearray(msg); b[-3] ^= 0x01; msg = bytes(b)  # CRC mismatch
        return self.reply(msg)

    def _write(self, raw: bytes) -> None:
        dump = codec.parse_patch_dump(raw)
        slot, data = dump.slot, dump.data
        self.writes.append(slot)
        if self.store_on_write:
            if self.store_mangled:
                i = data.find(b"EDTB") + 10
                data = data[:i] + bytes([data[i] ^ 0x01]) + data[i + 1:]
            elif self.store_tail is not None:
                n = Patch(data).length
                data = data[:n] + self.store_tail[n:]
            self.slots[slot] = data
        return self.reply(ACK if self.write_ack else NAK)

    def _select(self, slot: int) -> None:
        if slot in self.select_fails or slot in self.select_ignored:
            return  # no response; location stays
        if self.autosave_on_select and self.buffer is not None:
            self.slots[self.current] = self.buffer
            self.inject(codec.build_current_upload(self.buffer))  # the AUTO SAVE stored-dump notice
        self.buffer = None
        self.current = slot
        # verified on fw 1.10 (docs/control/design.md, Select): the 64 26 notice, the tempo notice,
        # then the CC0/CC32/PC echoes
        bank, prog = divmod(slot, 10)
        try:
            tempo = Patch(self.slots[slot]).tempo
        except PatchError:
            tempo = None
        self.reply(Z + bytes([0x64, 0x26, 0x00, 0x00, bank & 0x7F, bank >> 7, prog & 0x7F, prog >> 7]) + b"\xf7")
        if tempo is not None:
            self.reply(Z + bytes([0x64, 0x20, 0x00, 0x64, 0x02]) + v5(tempo) + b"\xf7")
        self.reply(bytes([0xB0, 0x00, 0x00]), bytes([0xB0, 0x20, bank]), bytes([0xC0, prog]))

    def _live(self, cmd: bytes) -> None:
        target, param = cmd[3], cmd[4]
        value = cmd[5] | cmd[6] << 7
        if target == 0x64 and param == 0x02:  # tempo: acked by a notification (fw 1.10)
            self.live.append(("tempo", value))
            self.buffer = _with_tempo(self.playing(), value)
            return self.reply(Z + bytes([0x64, 0x20, 0x00, 0x64, 0x02]) + v5(value) + b"\xf7")
        if target == 0x64:  # a pedal setting (docs/settings)
            return self._setting(param, value)
        self.live.append((target, param, value))
        self.buffer = _with_param(self.playing(), target, param, value)
        return self.reply(Z + bytes([0x64, 0x20, 0x01, target, param]) + v5(value) + b"\xf7")

    def _setting(self, sid: int, value: int) -> None:
        self.settings_sent.append((sid, value))
        self.out.extend(self.before_ack)
        prefix = Z + bytes([0x64, 0x20, 0x01, 0x64, sid])
        if any(m.startswith(prefix) for m in self.before_ack):
            return None
        if self.setting_reply == "none":
            return None
        if self.setting_reply == "highbytes":
            return self.reply(Z + bytes([0x64, 0x20, 0x01, 0x64, sid, value, 1, 0, 0, 0]) + b"\xf7")
        got = value if self.setting_reply == "ack" else self.setting_reply
        return self.reply(Z + bytes([0x64, 0x20, 0x01, 0x64, sid]) + v5(got) + b"\xf7")


def _with_tempo(raw: bytes, bpm: int) -> bytes:
    p = Patch(raw)
    off, _ = p.chunks[b"PRM2"]
    b = bytearray(raw)
    old = int.from_bytes(b[off + 30: off + 32], "little")
    b[off + 30: off + 32] = ((old & 0xF) | bpm << 4).to_bytes(2, "little")
    return bytes(b)


def _with_param(raw: bytes, target: int, param: int, value: int) -> bytes:
    p = Patch(raw)
    if target >= len(p.effects):
        return raw
    off, _ = p.chunks[b"EDTB"]
    entry = int.from_bytes(raw[off + 24 * target: off + 24 * target + 24], "little")
    if param == 0:
        entry = (entry & ~1) | (value & 1)
    elif param >= 2:
        from sweetspot.effects import EDTB_WIDTHS
        pos = 30 + sum(EDTB_WIDTHS[: param - 2])
        w = EDTB_WIDTHS[param - 2]
        entry = (entry & ~(((1 << w) - 1) << pos)) | ((value & ((1 << w) - 1)) << pos)
    b = bytearray(raw)
    b[off + 24 * target: off + 24 * target + 24] = entry.to_bytes(24, "little")
    return bytes(b)


class SimPort:
    """The in/out port objects Pedal expects (mido-like), backed by a Sim."""

    def __init__(self, sim: Sim):
        self.sim = sim

    def send(self, msg: mido.Message) -> None:
        self.sim.receive(bytes(msg.bytes()))

    def iter_pending(self):
        if not self.sim.present:  # rtmidi doesn't raise on a gone input: nothing more arrives
            return iter(())
        out = [mido.Message.from_bytes(list(r)) for r in self.sim.out]
        self.sim.out.clear()
        return iter(out)

    def close(self) -> None:
        pass


_SIM_ATTRS = {"slots", "current", "buffer", "writes", "live", "tuner_on", "in_edit_mode", "settings_sent", "present",
              "write_ack", "store_on_write", "store_mangled", "store_tail", "corrupt_read_at", "read_fail_after_write",
              "autosave_on_select", "late_store", "select_fails", "select_ignored", "setting_reply", "before_ack"}


class SimPedal(Pedal):
    """A real Pedal on a Sim, with FakePedal's test-facing attributes (tests/fake.py)."""

    def __init__(self, *, model: str = "MS-50G+", firmware: str = "1.10", clock=None, idle=None, lock_path=None):
        import tempfile
        object.__setattr__(self, "sim", Sim(model=model, firmware=firmware))
        port = SimPort(self.sim)
        self._t = [0.0]
        clk = clock or (lambda: self._t[0])
        idl = idle or (lambda: self._t.__setitem__(0, self._t[0] + 0.01))
        self._open_args = {"clock": clk, "idle": idl,
                           "lock_path": lock_path or tempfile.mktemp(prefix="sweetspot-sim-", suffix=".lock")}
        self._closed = False
        super().__init__(inp=port, out=port, **self._open_args)

    def close(self) -> None:
        super().close()
        self._closed = True
        self.sim.out.clear()  # what the pedal sent to a closed port is gone

    def reopen(self) -> SimPedal:
        """Open a new connection to the same simulated pedal, as the real app's factory does (cli.py opens a new
        Pedal per connect): edit mode is sent again and nothing held carries over."""
        if self._closed:
            port = SimPort(self.sim)
            Pedal.__init__(self, inp=port, out=port, **self._open_args)
            self._closed = False
        return self


    def __getattr__(self, name):
        if name in _SIM_ATTRS:
            return getattr(self.__dict__["sim"], name)
        raise AttributeError(name)

    def __setattr__(self, name, value):
        if name in _SIM_ATTRS and "sim" in self.__dict__:
            setattr(self.sim, name, value)
        else:
            object.__setattr__(self, name, value)

    @property
    def ident(self) -> Identity:
        return Identity(self.sim.model, self.sim.code, self.sim.firmware)

    @ident.setter
    def ident(self, value: Identity) -> None:
        self.sim.model, self.sim.code, self.sim.firmware = value.model, value.code, value.firmware

    @property
    def events(self) -> list[bytes]:
        return self.sim.out  # live: tests append pedal traffic to it

    @events.setter
    def events(self, value: list[bytes]) -> None:
        self.sim.out.clear()
        self.sim.out.extend(bytes(v) for v in value)  # through append, so a recorder sees it

    def select(self, slot: int) -> None:
        """select_fails is a fault on the method (design ADR-B3): the real Pedal.select never raises."""
        if slot in self.sim.select_fails:
            from sweetspot.device import ProtocolError
            raise ProtocolError(f"Pedal did not answer select {slot} within 2s.")
        super().select(slot)

    def edit_buffer(self, data: bytes) -> None:
        self.sim.buffer = data

    def port_present(self) -> bool:
        return self.sim.present


def fresh_factory(factory):
    """Wrap a worker's pedal factory: a SimPedal it returns again after a close is reopened first."""
    def make(*a, **kw):
        p = factory(*a, **kw)
        return p.reopen() if isinstance(p, SimPedal) else p
    return make
