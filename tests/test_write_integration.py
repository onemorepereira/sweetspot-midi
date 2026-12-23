"""cli.main → ops.safe_write → real Pedal → fake MIDI ports (byte-level pedal emulation).

Crosses the Pedal/ops seam that FakePedal skips (design review pass 3).
"""

import io

import mido
import pytest
from fake import stock_slots

from sweetspot import cli, codec
from sweetspot.device import Pedal
from sweetspot.patch import Patch

Z = codec.HEADER
IDENT = bytes.fromhex("F07E000602526E002300312E3130F7")


class WirePedal:
    """Speaks the MS Plus wire protocol for identity, 46 reads and 45 writes."""

    def __init__(self, ack: bytes | None, store: bool, reads_after_write: int = 99):
        self.slots = stock_slots()
        self.ack, self.store = ack, store
        self.reads_after_write = reads_after_write  # how many reads answer after the write
        self.wrote = False
        self.pending: list = []
        self.sent: list[bytes] = []

    # port interface
    def send(self, msg):
        raw = bytes(msg.bytes())
        self.sent.append(raw)
        for r in self.respond(raw):
            self.pending.append(mido.Message.from_bytes(list(r)))

    def iter_pending(self):
        out, self.pending = self.pending, []
        return iter(out)

    def close(self):
        pass

    selected = 0  # the patch the pedal is on

    def _current(self):  # the edit buffer: normally the selected slot as stored
        return self.slots[self.selected]

    def respond(self, raw: bytes):
        if raw.startswith(b"\xf0\x7e"):
            return [IDENT]
        if raw[0] == 0xB0 and raw[1] == 0x20:
            self._bank = raw[2]
            return []
        if raw[0] == 0xC0:
            self.selected = getattr(self, "_bank", 0) * 10 + raw[1]
            self.selections = getattr(self, "selections", []) + [self.selected]
            return []
        if raw[0] == 0xB0:
            return []
        if raw == Z + b"\x33\xf7":
            b, pr = divmod(self.selected, 10)
            return [bytes([0xB0, 0, 0]), bytes([0xB0, 0x20, b]), bytes([0xC0, pr])]
        if raw == Z + b"\x64\x13\xf7":
            return [codec.build_current_upload(self._current())]
        cmd = raw[4:]
        if cmd[0] == 0x46:
            if self.wrote:
                if self.reads_after_write <= 0:
                    return []
                self.reads_after_write -= 1
            slot = cmd[3] * 10 + cmd[5]
            return [codec.build_slot_upload(slot, self.slots[slot])]
        if cmd[0] == 0x45:
            dump = codec.parse_patch_dump(raw)
            self.wrote = True
            if self.store:
                self.slots[dump.slot] = dump.data
            return [self.ack] if self.ack else []
        return []


def run_write(tmp_path, wp: WirePedal, monkeypatch):
    t = [0.0]

    def factory(port=None):
        return Pedal(inp=wp, out=wp, clock=lambda: t[0], idle=lambda: t.__setitem__(0, t[0] + 0.1),
                     lock_path=str(tmp_path / "lock"))

    new = Patch(wp.slots[1]).renamed("Integration")
    f = tmp_path / "p.bin"
    f.write_bytes(new.raw)
    # no real sleeping in the A-W retry; monkeypatch undoes this after the test
    monkeypatch.setattr("sweetspot.ops.time.sleep", lambda s: t.__setitem__(0, t[0] + s))
    code = cli.main(["write", str(f), "86", "--yes", "--backup-dir", str(tmp_path / "b")],
                    pedal_factory=factory, out=io.StringIO())
    return code, new, wp


@pytest.mark.parametrize("ack,store,reads,expected", [
    (Z + b"\x00\x00\xf7", True, 99, 0),   # normal
    (None, True, 99, 0),                  # no ack, but verified → 0 with warning
    (Z + b"\x00\x0a\xf7", False, 99, 4),  # rejected, slot unchanged → 4
    (None, False, 99, 4),                 # silent, slot unchanged → 4
    (Z + b"\x00\x00\xf7", False, 99, 5),  # acked, yet still old after two reads: can't prove unchanged → 5
    (Z + b"\x00\x00\xf7", True, 0, 5),    # ack but read-back never answers → 5, not a generic 4
    (Z + b"\x00\x00\xf7", True, 2, 0),    # read-back and the settle re-check both answer → verified
    (Z + b"\x00\x00\xf7", True, 1, 5),    # verified once, but the settle re-check gets no answer → 5
])
def test_write_through_real_pedal(tmp_path, ack, store, reads, expected, capsys, monkeypatch):
    code, new, wp = run_write(tmp_path, WirePedal(ack, store, reads), monkeypatch)
    err = capsys.readouterr().err
    assert code == expected, err
    assert "Backed up slot 86" in err  # the pedal shows slot 85 as 86  # backup path printed before the upload
    assert sum(1 for m in wp.sent if m[4] == 0x45) == 1  # exactly one upload, never retried
    if expected == 5:
        assert "sweetspot write" in err and "--yes" in err
    if expected == 0:
        assert Patch(wp.slots[85]).content == new.content


class CorruptReadback(WirePedal):
    """Read-backs after the write come back with a flipped CRC bit (the real codec raises CrcError)."""

    def respond(self, raw):
        out = super().respond(raw)
        if self.wrote and raw[4] == 0x46 and out:
            bad = bytearray(out[0])
            bad[-2] ^= 0x01
            return [bytes(bad)]
        return out


def test_corrupt_readback_maps_to_exit5_not_traceback(tmp_path, capsys, monkeypatch):
    code, _, _wp = run_write(tmp_path, CorruptReadback(Z + b"\x00\x00\xf7", True), monkeypatch)
    err = capsys.readouterr().err
    assert code == 5, err
    assert "sweetspot write" in err and "Traceback" not in err


class LaggingCommit(WirePedal):
    """Acks, but the first read-back still shows the old slot (flash commit lag, assumption A-W)."""

    def __init__(self):
        super().__init__(Z + b"\x00\x00\xf7", store=False)
        self.pending_store = None
        self.reads = 0

    def respond(self, raw):
        if raw[4] == 0x45:
            self.pending_store = codec.parse_patch_dump(raw)
            self.wrote = True
            return [self.ack]
        if raw[4] == 0x46 and self.wrote:
            self.reads += 1
            if self.reads == 2 and self.pending_store:  # lands before the second read
                self.slots[self.pending_store.slot] = self.pending_store.data
        return super().respond(raw)


def test_acked_write_rereads_before_saying_nothing_changed(tmp_path, capsys, monkeypatch):
    code, new, wp = run_write(tmp_path, LaggingCommit(), monkeypatch)
    assert code == 0, capsys.readouterr().err
    assert Patch(wp.slots[85]).content == new.content


def test_backup_with_corrupt_slot_is_clean_error(tmp_path, capsys):
    wp = CorruptReadback(None, False)
    wp.wrote = True  # every read is corrupt
    t = [0.0]
    code = cli.main(["backup", str(tmp_path / "bk")],
                    pedal_factory=lambda port=None: Pedal(inp=wp, out=wp, clock=lambda: t[0],
                                                          idle=lambda: t.__setitem__(0, t[0] + 0.1),
                                                          lock_path=str(tmp_path / "lock")),
                    out=io.StringIO())
    err = capsys.readouterr().err
    assert code == 4 and "Backup incomplete" in err and "Traceback" not in err
    assert not (tmp_path / "bk" / "manifest.json").exists()


@pytest.mark.parametrize("store", [True, False])
def test_unplugged_mid_write_no_ack_no_readback_exits_5(tmp_path, capsys, monkeypatch, store):
    code, _, _ = run_write(tmp_path, WirePedal(None, store, 0), monkeypatch)
    err = capsys.readouterr().err
    assert code == 5 and "sweetspot write" in err and "Traceback" not in err


class TruncatedReadback(WirePedal):
    def respond(self, raw):
        out = super().respond(raw)
        if self.wrote and raw[4] == 0x46 and out:
            return [out[0][:12] + b"\xf7"]  # bare echo header, no data
        return out


def test_truncated_readback_exits_5(tmp_path, capsys, monkeypatch):
    code, _, _ = run_write(tmp_path, TruncatedReadback(Z + b"\x00\x00\xf7", True), monkeypatch)
    assert code == 5, capsys.readouterr().err


class ExplodingUpload(WirePedal):
    def send(self, msg):
        if bytes(msg.bytes())[4] == 0x45:
            raise OSError("ALSA: device unplugged")
        super().send(msg)


def test_os_error_during_upload_exits_5_with_hint(tmp_path, capsys, monkeypatch):
    code, _, _ = run_write(tmp_path, ExplodingUpload(None, False), monkeypatch)
    err = capsys.readouterr().err
    assert code == 5 and "sweetspot write" in err


def _cli_write(tmp_path, wp, data, slot="86", extra=()):  # CLI numbers: 86 = slot 85
    t = [0.0]
    f = tmp_path / "in.bin"
    f.write_bytes(data)

    def factory(port=None):
        return Pedal(inp=wp, out=wp, clock=lambda: t[0], idle=lambda: t.__setitem__(0, t[0] + 0.1),
                     lock_path=str(tmp_path / "lock"))
    return cli.main(["write", str(f), slot, "--yes", "--backup-dir", str(tmp_path / "b"), *extra],
                    pedal_factory=factory, out=io.StringIO())


def test_recovery_write_over_corrupt_slot(tmp_path, capsys, monkeypatch):
    # exit 5's printed command must work when the slot holds garbage (e.g. erased flash)
    monkeypatch.setattr("sweetspot.ops.time.sleep", lambda s: None)
    wp = WirePedal(Z + b"\x00\x00\xf7", True)
    wp.slots[85] = b"\xff" * 848
    good = wp.slots[1]
    assert _cli_write(tmp_path, wp, good) == 0, capsys.readouterr().err
    assert Patch(wp.slots[85]).content == Patch(good).content
    backups = list((tmp_path / "b").rglob("slot-85.bin"))
    assert backups and backups[0].read_bytes() == b"\xff" * 848  # garbage backed up verbatim


class UnreadableSlot(WirePedal):
    def respond(self, raw):
        if raw[4] == 0x46 and raw[7] == 8 and raw[9] == 5 and not self.wrote:  # slot 85 before write
            return [Z + b"\x00\x0a\xf7"]
        return super().respond(raw)


def test_unreadable_slot_needs_explicit_flag(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr("sweetspot.ops.time.sleep", lambda s: None)
    wp = UnreadableSlot(Z + b"\x00\x00\xf7", True)
    assert _cli_write(tmp_path, wp, wp.slots[1]) == 4
    assert "--overwrite-unreadable" in capsys.readouterr().err and not wp.wrote
    assert _cli_write(tmp_path, wp, wp.slots[1], extra=["--overwrite-unreadable"]) == 0
    assert "without a backup" in capsys.readouterr().err


def test_writing_the_selected_patch_is_refused(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr("sweetspot.ops.time.sleep", lambda s: None)
    wp = WirePedal(Z + b"\x00\x00\xf7", True)
    wp.selected = 85
    assert _cli_write(tmp_path, wp, Patch(wp.slots[1]).renamed("Active Slot").raw) == 2
    assert "selected on the pedal" in capsys.readouterr().err
    assert not wp.wrote and not any(m[0] == 0xC0 for m in wp.sent)  # no upload, no patch change


class SwitchedDuringWrite(WirePedal):
    """The player steps onto slot 85 while the upload is in flight; the live copy is the old patch."""

    def respond(self, raw):
        out = super().respond(raw)
        if raw[4:5] == b"\x45":
            self.selected = 85
            self.live = self.old85  # the player lands on 85 while its live copy is still the old patch
        return out

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.old85 = self.slots[85]
        self.live = self.slots[0]

    def _current(self):
        return self.live


def test_switch_onto_slot_during_write_with_stale_live_copy_is_5(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr("sweetspot.ops.time.sleep", lambda s: None)
    wp = SwitchedDuringWrite(Z + b"\x00\x00\xf7", True)
    code = _cli_write(tmp_path, wp, Patch(wp.slots[1]).renamed("Mid Write").raw)
    err = capsys.readouterr().err
    assert code == 5 and "AUTO SAVE may store" in err and "sweetspot write" in err


def test_probe_refuses_uploads():
    import subprocess
    import sys
    r = subprocess.run([sys.executable, "tools/probe.py", "F0 52 00 6E 45 00 00 08 00 05 00 F7"],
                       capture_output=True, text=True, timeout=20, check=False)
    assert r.returncode != 0 and "refuses slot uploads" in r.stderr


@pytest.mark.parametrize("ack", [Z + b"\x00\x0a\xf7", None, Z + b"\x00\x00\xf7"])
def test_overwrite_unreadable_failed_write_is_5_not_traceback(tmp_path, capsys, ack):
    # pass 10: with no readable old contents, a read-back that isn't the new patch must be exit 5
    wp = UnreadableSlot(ack, False)
    code = _cli_write(tmp_path, wp, wp.slots[1], extra=["--overwrite-unreadable"])
    err = capsys.readouterr().err
    assert code == 5 and "Traceback" not in err


def test_write_to_empty_slot_while_another_empty_slot_plays_succeeds_with_warning(tmp_path, capsys):
    # pass 12: identical Empty patches in many slots must not block writing one of them
    wp = WirePedal(Z + b"\x00\x00\xf7", True)
    wp.slots[86] = wp.slots[85]
    wp.selected = 86
    wp._current = lambda: wp.slots[86]  # an identical Empty patch is playing
    assert _cli_write(tmp_path, wp, Patch(wp.slots[1]).renamed("New").raw) == 0
    assert "switch patches before editing it" in capsys.readouterr().err


def test_dry_runs_check_model_and_firmware(tmp_path, capsys):
    wp = WirePedal(Z + b"\x00\x00\xf7", True)
    import sweetspot.device as dev
    t = [0.0]
    f = tmp_path / "in.bin"
    f.write_bytes(Patch(wp.slots[1]).renamed("X").raw)

    class Fw140(WirePedal):
        def respond(self, raw):
            if raw.startswith(b"\xf0\x7e"):
                return [IDENT.replace(b"1.10", b"1.50")]
            return super().respond(raw)
    wp = Fw140(Z + b"\x00\x00\xf7", True)

    def factory(port=None):
        return dev.Pedal(inp=wp, out=wp, clock=lambda: t[0], idle=lambda: t.__setitem__(0, t[0] + 0.1),
                         lock_path=str(tmp_path / "lock"))
    code = cli.main(["write", str(f), "86"], pedal_factory=factory, out=io.StringIO())  # dry run
    assert code == 4 and "untested" in capsys.readouterr().err
