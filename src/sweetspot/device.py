"""Transport to a Zoom MS-50G+ over USB-MIDI. Every outgoing message passes guard.check()
(through wire.Wire, the one send to a port: design ADR-H3)."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass

from . import codec, guard
from .patch import Patch
from .wire import (  # noqa: F401  (re-exported: callers import these from sweetspot.device)
    DeviceNotFound,
    PedalBusy,
    PollingInput,
    ProtocolError,
    Wire,
    _acquire_lock,
    _In,
    _Out,
    default_lock_path,
    to_bytes,
)
from .wire import find_port as _find_port

PORT_HINT = "ZOOM MS Plus"
MODELS = {0x23: "MS-50G+"}
Z = codec.HEADER


class SettingMismatch(ProtocolError):
    """The pedal acknowledged a setting with a different value (or a malformed one)."""

    def __init__(self, sid: int, sent: int, got: int | None):
        super().__init__(f"Pedal acknowledged setting {sid:#04x} with {got}, not {sent}.")
        self.sid, self.sent, self.got = sid, sent, got


@dataclass(frozen=True)
class Identity:
    model: str
    model_code: int
    firmware: str


@dataclass(frozen=True)
class Info:
    patches: int
    patch_size: int
    per_bank: int


def find_port(hint: str = PORT_HINT) -> str:
    return _find_port(hint)


def v5(value: int) -> bytes:
    if not 0 <= value < 1 << 32:
        raise ValueError(f"value {value} out of range")
    return bytes([(value >> s) & 0x7F for s in (0, 7, 14, 21)] + [(value >> 28) & 0x0F])


def from_v5(b: bytes) -> int:
    return sum((x & 0x7F) << (7 * i) for i, x in enumerate(b[:5]))


class _ZoomGuard:
    """The Zoom guard ignores the capability: the bytes it allows are as before the Wire split (ADR-H3)."""

    @staticmethod
    def check(raw: bytes, cap: object = None) -> None:
        guard.check(raw)


class Pedal(Wire):
    def __init__(self, port: str | None = None, *, inp: _In | None = None, out: _Out | None = None,
                 timeout: float = 2.0, clock: Callable[[], float] = time.monotonic,
                 idle: Callable[[], None] = lambda: time.sleep(0.002),
                 lock_path: str | None = None):
        super().__init__(port, hint=PORT_HINT, guard=_ZoomGuard(), inp=inp, out=out, clock=clock, idle=idle,
                         timeout=timeout, lock_path=lock_path)
        self._edit_mode = False

    # ---- inspect ---------------------------------------------------------------------------
    def identity(self) -> Identity:
        r = self.request(bytes.fromhex("F07E7F0601F7"), bytes.fromhex("F07E"), "identity request")
        if len(r) < 15 or r[3:5] != b"\x06\x02" or r[5] != 0x52 or r[6:8] != b"\x6e\x00":
            raise ProtocolError(f"unexpected identity reply {r.hex(' ')} (not a Zoom MS Plus pedal?)")
        code = r[8]
        fw = r[10:14]
        if not all(0x20 <= b < 0x7F for b in fw):
            raise ProtocolError(f"unexpected firmware string in identity reply {r.hex(' ')}")
        return Identity(MODELS.get(code, f"unknown Zoom 0x{code:02X}"), code, fw.decode("ascii"))

    def info(self) -> Info:
        r = self.request(Z + b"\x44\xf7", Z + b"\x43", "device info (44)")
        b = r[len(Z) + 1 :]
        if len(b) < 9:
            raise ProtocolError(f"short device info reply {r.hex(' ')}")
        return Info(patches=b[0] | b[1] << 7, patch_size=b[2] | b[3] << 7, per_bank=b[6] | b[7] << 7)

    def location(self) -> int:
        self._set_aside_stale()
        self.send(Z + b"\x33\xf7")
        bank = None
        deadline = self._clock() + self.timeout  # overall, so a stream of stray CCs can't keep us here
        while True:  # the reply is CC0, CC32 (bank), PC; a PC before our CC32 is someone else's
            if self._clock() >= deadline:
                raise ProtocolError(f"Pedal did not answer current location (33) within {self.timeout:g}s.")
            r = self.receive(lambda x: x[0] in (0xB0, 0xC0), "current location (33)")
            if r[0] == 0xB0 and r[1] == 0x20:
                bank = r[2]
            elif r[0] == 0xC0 and bank is not None:
                return bank * guard.PER_BANK + r[1]

    @staticmethod
    def _decode(raw: bytes, what: str) -> codec.PatchDump:
        """Decode a dump; CRC/format errors are ProtocolError like every other read failure."""
        try:
            return codec.parse_patch_dump(raw, per_bank=guard.PER_BANK)
        except ValueError as e:  # CrcError, DumpFormatError
            raise ProtocolError(f"corrupt reply to {what}: {e}") from e

    def current_patch(self) -> bytes:
        r = self.request(Z + b"\x64\x13\xf7", Z + codec.CMD_CURRENT_DUMP, "current patch (64 13)")
        return self._decode(r, "current patch").data

    def read_slot(self, slot: int) -> bytes:
        bank, prog = divmod(slot, guard.PER_BANK)
        req = Z + bytes([0x46, 0, 0, bank, 0, prog, 0, 0xF7])
        echo = Z + bytes([0x45, 0, 0, bank, 0, prog, 0])
        err = Z + b"\x00\x0a"
        self._set_aside_stale()
        self.send(req)
        r = self.receive(lambda x: x.startswith((echo, err)), f"read patch {slot + 1:02d} (46)")
        if r.startswith(err):
            raise ProtocolError(f"patch {slot + 1:02d} rejected by device")
        dump = self._decode(r, f"read patch {slot + 1:02d}")
        if dump.slot != slot:
            raise ProtocolError(f"asked for patch {slot + 1:02d}, pedal answered with "
                                f"{'an unnumbered dump' if dump.slot is None else f'patch {dump.slot + 1:02d}'}")
        return dump.data

    # ---- control (edit buffer) ---------------------------------------------------------------
    def select(self, slot: int) -> None:
        if not 0 <= slot < guard.BANKS * guard.PER_BANK:
            raise ValueError("slot must be 0-99")
        bank, prog = divmod(slot, guard.PER_BANK)
        for raw in (bytes([0xB0, 0, 0]), bytes([0xB0, 0x20, bank]), bytes([0xC0, prog])):
            self.send(raw)

    def edit_mode(self) -> None:
        if not self._edit_mode:
            self.send(Z + b"\x50\xf7")
            self._edit_mode = True

    def patch_changes(self) -> list[int]:
        """The slots the pedal announced switching to (`64 26 00 00 bank(2) prog(2)`) in the messages waiting to be
        polled, oldest first. Consumes nothing, sends nothing."""
        self._drain()
        n = len(Z)
        return [(r[n + 4] | r[n + 5] << 7) * guard.PER_BANK + (r[n + 6] | r[n + 7] << 7)
                for r in (*(self._held or ()), *self._backlog) if r.startswith(Z + b"\x64\x26") and len(r) >= n + 9]

    def _buffer_value(self, target: int, param_no: int) -> int | None:
        return self.value_in(self.current_patch(), target, param_no)

    @staticmethod
    def value_in(raw: bytes, target: int, param_no: int) -> int | None:
        """One live value (an effect's on/off or parameter, or the tempo) of a patch; None if it has no such one."""
        patch = Patch(raw)
        if target == guard.SYSTEM_TARGET and param_no == 0x02:
            return patch.tempo
        if target < len(patch.effects):
            fx = patch.effects[target]
            if param_no == 0:
                return int(fx.enabled)
            if 2 <= param_no < 2 + len(fx.params):
                return fx.params[param_no - 2]
        return None

    def _live_set(self, target: int, param_no: int, value: int, ack: bytes, what: str,
                  check: Callable[[], None] | None = None) -> None:
        """Change one edit-buffer value. Observed on fw 1.10: the pedal sends no reply when the
        value is unchanged, so an unchanged value is not sent, and a missing reply is settled by
        reading the edit buffer back. `check` runs last before the change is sent; it raises to stop it."""
        self.edit_mode()
        now = self._buffer_value(target, param_no)
        if check is not None:
            check()
        if now == value:
            return
        raw = Z + bytes([0x64, 0x20, 0x00, target, param_no]) + v5(value) + b"\xf7"
        try:
            self.request(raw, ack, what)
        except ProtocolError:
            now = self._buffer_value(target, param_no)
            if now != value:
                raise ProtocolError(f"Pedal did not apply {what}: value is {now}, wanted {value}.") from None

    def set_param(self, fx_slot: int, param_no: int, value: int, check: Callable[[], None] | None = None) -> None:
        """param_no: 0 = on/off, 2.. = knob index + 2. fx_slot counts from 0."""
        self._live_set(fx_slot, param_no, value, Z + bytes([0x64, 0x20, 0x01, fx_slot, param_no]),
                       f"parameter change (slot {fx_slot + 1}, param {param_no})", check)

    def set_tempo(self, bpm: int, check: Callable[[], None] | None = None) -> None:
        """Observed on fw 1.10: acked by a `64 20 00 64 02 <bpm>` notification, not `64 20 01`."""
        if not 40 <= bpm <= 250:
            raise ValueError("tempo must be 40-250 BPM")
        self._live_set(guard.SYSTEM_TARGET, 0x02, bpm, Z + bytes([0x64, 0x20, 0x00, 0x64, 0x02]),
                       "tempo change", check)

    def set_setting(self, sid: int, value: int) -> None:
        """Set one pedal setting (sweetspot.settings; docs/settings ADR-20, ADR-21). The pedal
        acknowledges with `64 20 01 64 <sid> <value>` (observed on fw 1.40, also for an unchanged value).
        These settings aren't in the edit buffer, so nothing is read back.

        When events are held (the app's worker), the acknowledgement is left in the event stream at its
        arrival position, so notices and acknowledgements can be applied in order. The move happens
        before the value check: a mismatched acknowledgement still reaches the event stream.
        Raises ProtocolError on timeout, SettingMismatch if the pedal acknowledged another value."""
        raw = Z + bytes([0x64, 0x20, 0x00, 0x64, sid]) + v5(value) + b"\xf7"  # the guard checks id and range
        prefix = Z + bytes([0x64, 0x20, 0x01, 0x64, sid])
        self._set_aside_stale()  # held when events are held; dropped otherwise (as in request)
        self.send(raw)
        deadline = self._clock() + self.timeout
        while True:
            self._drain()
            i = next((k for k, r in enumerate(self._backlog) if r.startswith(prefix)), None)
            if i is not None:
                ack = self._backlog[i]
                if self._held is not None:  # keep order: everything before the ack, then the ack
                    for _ in range(i + 1):
                        self._held.append(self._backlog.popleft())
                else:
                    del self._backlog[i]
                break
            if self._clock() >= deadline:
                raise ProtocolError(f"Pedal did not answer setting {sid:#04x} within {self.timeout:g}s.")
            self._idle()
        # exactly the 15-byte shape the app's parser accepts (sweetspot.settings.parse_notice), else a mismatch
        if len(ack) != len(Z) + 11 or ack[-1] != 0xF7 or ack[len(Z) + 6 : len(Z) + 10] != b"\0\0\0\0":
            raise SettingMismatch(sid, value, None)
        if ack[len(Z) + 5] != value:
            raise SettingMismatch(sid, value, ack[len(Z) + 5])

    def tuner(self, on: bool) -> None:
        self.send(Z + (b"\x64\x0b\xf7" if on else b"\x64\x0c\xf7"))

    # ---- configure (flash) -------------------------------------------------------------------
    def write_slot(self, slot: int, data: bytes, timeout: float = 5.0) -> bool:
        """Upload to a stored slot (flash). Returns True iff the pedal acked 00 00.

        Low level: no backup or verification; use ops.safe_write.
        """
        msg = codec.build_slot_upload(slot, data, per_bank=guard.PER_BANK)
        saved, self.timeout = self.timeout, timeout
        try:
            r = self.request(msg, Z + b"\x00", f"write patch {slot + 1:02d} (45)")
        except ProtocolError:
            return False
        finally:
            self.timeout = saved
        return r == Z + b"\x00\x00\xf7"
