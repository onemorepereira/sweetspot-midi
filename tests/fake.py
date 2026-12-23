"""In-memory MS-50G+ for ops/CLI tests. Implements the Pedal methods ops and cli use."""

from __future__ import annotations

from pathlib import Path

from sweetspot.device import Identity, Info, ProtocolError

FIX = Path(__file__).parent / "fixtures"


def stock_slots() -> list[bytes]:
    names = ["slot-01.bin", "slot-27.bin", "slot-42.bin", "slot-85.bin"]
    pool = [(FIX / n).read_bytes() for n in names]
    from sweetspot.patch import Patch

    return [Patch(pool[i % 4]).renamed(f"Patch {i:02d}").raw for i in range(100)]


class FakePedal:
    def __init__(self, *, model: str = "MS-50G+", firmware: str = "1.10"):
        self.slots = stock_slots()
        self.ident = Identity(model, 0x23 if model == "MS-50G+" else 0x99, firmware)
        self.current = 0
        self.writes: list[int] = []
        self.live: list[tuple] = []
        self.tuner_on = None
        # fault injection
        self.write_ack = True  # what write_slot returns
        self.store_on_write = True  # whether a write actually changes the slot
        self.store_mangled = False  # store different bytes than sent
        self.store_tail: bytes | None = None  # simulate stale bytes after PTCF length
        self.corrupt_read_at: int | None = None
        self.read_fail_after_write = False
        # the edit buffer (docs/chain): None = the playing slot's stored bytes, unedited
        self.buffer: bytes | None = None
        self.autosave_on_select = False  # selecting another patch stores a pending edit buffer
        self.late_store: list | None = None  # [slot, bytes, reads]: stored after that many reads following a write
        self.select_fails: set[int] = set()  # selecting these slots raises ProtocolError
        self.select_ignored: set[int] = set()  # the pedal ignores program changes to these: location stays
        self.setting_reply: str | int = "ack"  # "ack", "none" (timeout), or an int: acknowledge that instead
        self.before_ack: list[bytes] = []  # messages the pedal sends between a setting and its ack

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def close(self):
        pass

    def identity(self):
        return self.ident

    def info(self):
        return Info(100, 848, 10)

    def location(self):
        return self.current

    def current_patch(self):
        return self.buffer if self.buffer is not None else self.slots[self.current]

    def edit_buffer(self, data):
        """Test helper: the owner edits the playing patch on the pedal (not yet auto-saved)."""
        self.buffer = data

    def read_slot(self, slot):
        if self.late_store is not None and self.writes:  # a late AUTO SAVE lands after the read-back
            self.late_store[2] -= 1
            if self.late_store[2] < 0:
                self.slots[self.late_store[0]] = self.late_store[1]
                self.late_store = None
        if slot == self.corrupt_read_at:
            raise ProtocolError(f"corrupt reply to read slot {slot}: CRC mismatch")  # == Pedal._decode
        if self.read_fail_after_write and self.writes:
            raise ProtocolError(f"Pedal did not answer read slot {slot} (46) within 2s.")
        return self.slots[slot]

    def write_slot(self, slot, data, timeout=5.0):
        self.writes.append(slot)
        if self.store_on_write:
            if self.store_mangled:  # corrupt a byte inside the patch content (EDTB area)
                i = data.find(b"EDTB") + 10
                data = data[:i] + bytes([data[i] ^ 0x01]) + data[i + 1 :]
            elif self.store_tail is not None:  # pedal keeps only [0:length]; tail is whatever it had
                from sweetspot.patch import Patch
                n = Patch(data).length
                data = data[:n] + self.store_tail[n:]
            self.slots[slot] = data
        return self.write_ack

    def select(self, slot):
        if slot in self.select_fails:
            raise ProtocolError(f"Pedal did not answer select {slot} within 2s.")
        if slot in self.select_ignored:
            return
        if self.autosave_on_select and self.buffer is not None:
            self.slots[self.current] = self.buffer
        self.buffer = None
        self.current = slot

    def patch_changes(self):
        return []

    def value_in(self, raw, target, param_no):
        from sweetspot.device import Pedal
        return Pedal.value_in(raw, target, param_no)

    def set_param(self, fx_slot, param_no, value, check=None):
        if check is not None:
            check()
        self.live.append((fx_slot, param_no, value))

    def set_tempo(self, bpm, check=None):
        if check is not None:
            check()
        self.live.append(("tempo", bpm))

    def tuner(self, on):
        self.tuner_on = on

    # --- pedal settings (docs/settings) ---

    def set_setting(self, sid, value):
        from sweetspot import guard
        from sweetspot.codec import HEADER
        from sweetspot.device import SettingMismatch, v5
        raw = HEADER + bytes([0x64, 0x20, 0x00, 0x64, sid]) + v5(value) + b"\xf7"
        guard.check(raw)  # the real Pedal sends through the guard
        self.settings_sent = getattr(self, "settings_sent", []) + [(sid, value)]
        self.events = getattr(self, "events", []) + list(self.before_ack)
        prefix = HEADER + bytes([0x64, 0x20, 0x01, 0x64, sid])
        early = next((m for m in self.before_ack if m.startswith(prefix)), None)
        if early is not None:  # like the real Pedal: the first ack for this id answers the send
            if len(early) != len(HEADER) + 11 or early[-1] != 0xF7 or early[10:14] != b"\0\0\0\0":
                raise SettingMismatch(sid, value, None)  # same shape check as Pedal.set_setting
            if early[9] != value:
                raise SettingMismatch(sid, value, early[9])
            return
        if self.setting_reply == "none":
            raise ProtocolError(f"Pedal did not answer setting {sid:#04x} within 2s.")
        if self.setting_reply == "highbytes":  # right value, non-zero high bytes
            self.events.append(HEADER + bytes([0x64, 0x20, 0x01, 0x64, sid, value, 1, 0, 0, 0]) + b"\xf7")
            raise SettingMismatch(sid, value, None)  # as the real Pedal: malformed shape, got=None
        got = value if self.setting_reply == "ack" else self.setting_reply
        self.events.append(HEADER + bytes([0x64, 0x20, 0x01, 0x64, sid]) + v5(got) + b"\xf7")
        if got != value:
            raise SettingMismatch(sid, value, got)

    # --- used by the browser app's worker ---
    events: list[bytes]
    present = True

    def edit_mode(self):
        self.in_edit_mode = True

    def hold_events(self):
        if not hasattr(self, "events"):
            self.events = []

    def poll_events(self):
        out, self.events = getattr(self, "events", []), []
        return out

    def port_present(self):
        return self.present
