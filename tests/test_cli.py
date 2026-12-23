import io
from pathlib import Path

import pytest
from fake import FakePedal

from sweetspot import cli, codec
from sweetspot.events import describe
from sweetspot.patch import Patch

FIX = Path(__file__).parent / "fixtures"
Z = codec.HEADER


def run(argv, fake=None):
    fake = fake or FakePedal()
    out = io.StringIO()
    code = cli.main(argv, pedal_factory=lambda port=None: fake, out=out)
    return code, out.getvalue(), fake


def test_info():
    code, out, _ = run(["info"])
    assert code == 0 and "Model: MS-50G+  Firmware: 1.10  Patches: 100 (10 per bank)" in out


def test_current_and_list():
    code, out, _ = run(["current"])
    assert code == 0 and out.startswith("Patch 01 (bank 0, program 0): Patch 00   Tempo: 120")
    code, out, _ = run(["list"])
    assert code == 0 and len(out.splitlines()) == 100 and "08  Patch 07" in out and out.splitlines()[-1].startswith("100  ")


def test_show_file_and_bad_file(tmp_path):
    code, out, _ = run(["show", str(FIX / "slot-42.bin")])
    assert code == 0 and len(out.splitlines()) == 7
    bad = tmp_path / "x.bin"
    bad.write_bytes(b"nope")
    assert run(["show", str(bad)])[0] == 2


def test_param_by_name_label_and_validation(capsys):
    f = FakePedal()
    f.slots[0] = \
        codec.parse_patch_dump((FIX / "slot005_45.syx").read_bytes()).data  # Delay
    # values are what the pedal displays: Time label "500" (ms) is raw 499
    code, out, _ = run(["param", "1", "time", "500"], f)
    assert code == 0 and f.live == [(0, 2, 499)] and "Delay Time = 500" in out
    assert "AUTO SAVE" in capsys.readouterr().err
    assert run(["param", "1", "Time", "964"], f)[0] == 2  # past the last label / max
    assert run(["param", "1", "Bogus", "1"], f)[0] == 2
    assert run(["param", "2", "Time", "1"], f)[0] == 2  # only 1 effect
    assert f.live == [(0, 2, 499)]  # nothing else sent


def test_effect_tempo_tuner_select():
    code, out, f = run(["effect", "1", "off"])
    assert code == 0 and f.live == [(0, 0, 0)]
    assert run(["tempo", "300"])[0] == 2
    code, _, f = run(["tempo", "132"])
    assert f.live == [("tempo", 132)]
    code, _, f = run(["tuner", "on"])
    assert f.tuner_on is True
    code, out, f = run(["select", "38"])  # the pedal's numbering: 38 is slot 37
    assert code == 0 and f.current == 37 and "Selected 38: Patch 37" in out
    assert run(["select", "100"])[0] == 0 and run(["select", "101"])[0] == 2 and run(["select", "0"])[0] == 2


@pytest.mark.parametrize("argv", [["write", "FILE", "86"], ["rename", "86", "Hello"], ["restore", "DIR"]])
def test_requires_yes_dry_run(tmp_path, argv, capsys):
    f = FakePedal()
    (tmp_path / "p.bin").write_bytes(Patch(f.slots[1]).renamed("From File").raw)
    from sweetspot import ops
    ops.backup(f, tmp_path / "bk")
    f.slots[4] = Patch(f.slots[4]).renamed("Changed").raw
    argv = [a.replace("FILE", str(tmp_path / "p.bin")).replace("DIR", str(tmp_path / "bk")) for a in argv]
    code, _, f = run(argv + ["--backup-dir", str(tmp_path / "b")], f)
    err = capsys.readouterr().err
    assert code == 2 and "Re-run with --yes" in err and "Would" in err and f.writes == []


def test_rename_write_restore_with_yes(tmp_path):
    f = FakePedal()
    from sweetspot import ops
    ops.backup(f, tmp_path / "bk")
    code, out, _ = run(["rename", "86", "Hello", "--yes", "--backup-dir", str(tmp_path / "b")], f)
    assert code == 0 and Patch(f.slots[85]).name == "Hello" and "verified" in out
    code, out, _ = run(["restore", str(tmp_path / "bk"), "--yes", "--backup-dir", str(tmp_path / "b")], f)
    assert code == 0 and Patch(f.slots[85]).name == "Patch 85" and "restored 1, unchanged 99" in out
    assert run(["rename", "86", "x" * 29, "--yes"], f)[0] == 2


def test_device_errors_map_to_exit_codes():
    from sweetspot.device import DeviceNotFound, PedalBusy, ProtocolError

    def boom(exc):
        def factory(port=None):
            raise exc("x")
        return factory

    for exc, code in [(DeviceNotFound, 3), (PedalBusy, 3), (ProtocolError, 4)]:
        assert cli.main(["info"], pedal_factory=boom(exc), out=io.StringIO()) == code


# ---- monitor event decoding (AC9) ------------------------------------------------------------
def test_event_decode():
    delay = Patch(codec.parse_patch_dump((FIX / "slot005_45.syx").read_bytes()).data)
    cur = lambda: delay
    names = lambda s: f"Name{s}"
    assert describe(Z + bytes.fromhex("64 20 00 00 02 44 03 00 00 00 F7"), cur, names) == \
        "param  slot 1 Delay Time = 453"  # raw 452 → label "453" (ms, labels start at 1)
    assert describe(Z + bytes.fromhex("64 20 00 00 00 00 00 00 00 00 F7"), cur, names) == \
        "effect slot 1 Delay OFF"
    assert describe(Z + bytes.fromhex("64 20 00 64 02 04 01 00 00 00 F7"), cur, names) == "tempo  132"
    assert describe(Z + bytes.fromhex("64 26 00 00 01 00 02 00 F7"), cur, names) == "patch  13: Name12"
    assert describe(bytes.fromhex("C0 05"), cur, names) == "program change 5"
    assert describe((FIX / "slot005_45.syx").read_bytes(), cur, names) == "stored slot 06 (auto-save)"
    assert describe(Z + b"\x7f\xf7", cur, names).startswith("raw")
    assert describe(Z + b"\x64\x20\x00", cur, names).startswith("raw")  # truncated: no crash


def test_noop_write_and_rename_exit_0_without_yes(tmp_path):
    f = FakePedal()
    (tmp_path / "same.bin").write_bytes(f.slots[85])
    code, out, _ = run(["write", str(tmp_path / "same.bin"), "86"], f)
    assert code == 0 and "nothing to do" in out and f.writes == []
    code, out, _ = run(["rename", "86", "Patch 85"], f)
    assert code == 0 and "already named" in out and f.writes == []


def test_ctrl_c_is_clean(capsys):
    def factory(port=None):
        raise KeyboardInterrupt
    assert cli.main(["info"], pedal_factory=factory, out=io.StringIO()) == 130
    assert "Interrupted" in capsys.readouterr().err


def test_ctrl_c_mid_restore_lists_completed_slots(tmp_path, capsys, monkeypatch):
    from sweetspot import ops
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    for s in (3, 4):
        f.slots[s] = Patch(f.slots[s]).renamed(f"Edited {s}").raw
    real = f.write_slot

    def write(slot, data, timeout=5.0):
        if slot == 4:
            raise KeyboardInterrupt
        return real(slot, data, timeout)

    f.write_slot = write
    monkeypatch.setattr("sweetspot.ops.time.sleep", lambda s: None)
    code, _, _ = run(["restore", str(tmp_path / "bk"), "--yes", "--backup-dir", str(tmp_path / "w")], f)
    err = capsys.readouterr().err
    assert code == 130 and "Restore interrupted at slot 05 (completed: 04)" in err


def test_restore_dry_run_says_what_yes_will_do(tmp_path, capsys):
    from sweetspot import ops
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    f.slots[3] = Patch(f.slots[3]).renamed("Edited 3").raw
    f.slots[8] = Patch(f.slots[8]).renamed("Edited 8").raw
    f.current = 8
    code, _, _ = run(["restore", str(tmp_path / "bk")], f)
    err = capsys.readouterr().err
    assert code == 2 and f.writes == []
    assert '04 "Edited 3"' in err and "slot 09 differs but is the selected patch" in err


def test_dry_run_checks_the_signing_key(tmp_path, monkeypatch, capsys):
    k = tmp_path / "open.key"
    k.write_bytes(b"k" * 32)
    k.chmod(0o644)
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(k))
    f = FakePedal()
    src = tmp_path / "p.bin"
    src.write_bytes(Patch(f.slots[3]).renamed("Dry").raw)
    code, _, _ = run(["write", str(src), "6"], f)
    assert code == 4 and "chmod 600" in capsys.readouterr().err and f.writes == []


@pytest.mark.parametrize("kind", ["file", "below_file", "readonly"])
def test_dry_run_checks_backup_dir(tmp_path, capsys, kind):
    f = FakePedal()
    src = tmp_path / "p.bin"
    src.write_bytes(Patch(f.slots[3]).renamed("Dry").raw)
    if kind == "file":
        bd = tmp_path / "b"
        bd.write_text("x")
    elif kind == "below_file":
        (tmp_path / "f").write_text("x")
        bd = tmp_path / "f" / "b"
    else:
        ro = tmp_path / "ro"
        ro.mkdir()
        ro.chmod(0o500)
        bd = ro / "b"
    for extra in ([], ["--yes"]):
        code, _, _ = run(["write", str(src), "6", "--backup-dir", str(bd), *extra], f)
        assert code == 4 and "nothing was written" in capsys.readouterr().err
    assert f.writes == []


def test_noop_write_ignores_damaged_key(tmp_path, monkeypatch):
    k = tmp_path / "bad.key"
    k.write_bytes(b"")
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(k))
    f = FakePedal()
    src = tmp_path / "p.bin"
    src.write_bytes(f.slots[5])
    code, _, _ = run(["write", str(src), "6"], f)
    assert code == 0


def test_noop_commands_exit_0_on_untested_firmware(tmp_path):
    from sweetspot import ops
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    g = FakePedal(firmware="1.50")
    g.slots = list(f.slots)
    src = tmp_path / "p.bin"
    src.write_bytes(g.slots[5])
    assert run(["write", str(src), "6"], g)[0] == 0
    assert run(["restore", str(tmp_path / "bk")], g)[0] == 0


@pytest.mark.parametrize("cmd", ["rename", "restore"])
def test_rename_and_restore_dry_runs_check_backup_dir(tmp_path, capsys, cmd):
    from sweetspot import ops
    f = FakePedal()
    bd = tmp_path / "b"
    bd.write_text("x")
    if cmd == "rename":
        argv = ["rename", "6", "Dry"]
    else:
        ops.backup(f, tmp_path / "bk")
        f.slots[5] = Patch(f.slots[5]).renamed("Edited").raw
        argv = ["restore", str(tmp_path / "bk")]
    for extra in ([], ["--yes"]):
        code, _, _ = run([*argv, "--backup-dir", str(bd), *extra], f)
        assert code == 4 and "nothing was written" in capsys.readouterr().err


def test_patch_numbers_are_the_pedals_01_to_100():
    """The pedal's screen numbers patches 01-100 (slot 0 is "001 Quarry Engine" in Zoom's patch list).
    The CLI takes and prints those numbers; internally, on the wire and in backup files, slots stay 0-99."""
    from sweetspot.ops import num
    assert num(0) == "01" and num(8) == "09" and num(99) == "100"
    code, out, f = run(["select", "1"])
    assert code == 0 and f.current == 0 and out.startswith("Selected 01: ")
    code, out, f = run(["select", "100"])
    assert code == 0 and f.current == 99 and out.startswith("Selected 100: ")
    for bad in ("0", "101"):
        code, _, f = run(["select", bad])
        assert code == 2 and f.current == 0


def test_write_number_maps_to_the_right_slot_and_backup_file(tmp_path):
    f = FakePedal()
    src = tmp_path / "p.bin"
    src.write_bytes(Patch(f.slots[2]).renamed("Mapped").raw)
    code, out, _ = run(["write", str(src), "11", "--yes", "--backup-dir", str(tmp_path / "b")], f)
    assert code == 0 and f.writes == [10] and Patch(f.slots[10]).name == "Mapped"
    assert 'slot 11 "Mapped"' in out
    assert list((tmp_path / "b").rglob("slot-10.bin"))  # file names keep the internal 0-99 number


def _hinted_select(text):
    import re
    m = re.search(r"`sweetspot select (\d+)`", text)
    assert m, text
    return m.group(1)


def test_select_hints_point_to_another_patch(tmp_path, capsys):
    """Every "switch to another patch (e.g. `sweetspot select N`)" hint, run as printed, leaves the playing patch."""
    from sweetspot import ops
    for playing in (0, 41, 99):
        f = FakePedal()
        f.current = playing
        src = tmp_path / "p.bin"
        src.write_bytes(Patch(f.slots[2]).renamed("Hint").raw)
        capsys.readouterr()
        code, _, _ = run(["write", str(src), ops.num(playing), "--yes", "--backup-dir", str(tmp_path / "b")], f)
        assert code == 2
        n = _hinted_select(capsys.readouterr().err)
        code, _, f = run(["select", n], f)
        assert code == 0 and f.current != playing, (playing, n)


def test_restore_hints_point_to_another_patch(tmp_path, capsys):
    from sweetspot import ops
    for playing in (41, 99):
        f = FakePedal()
        d = tmp_path / f"bk{playing}"
        ops.backup(f, d)
        f.slots[playing] = Patch(f.slots[playing]).renamed("Changed").raw
        f.current = playing
        capsys.readouterr()
        code, _, _ = run(["restore", str(d), "--yes", "--backup-dir", str(tmp_path / "w")], f)
        assert code == 2
        n = _hinted_select(capsys.readouterr().err)
        assert run(["select", n], f)[0] == 0 and f.current != playing
    # partial restore: two slots differ, one playing
    f = FakePedal()
    d = tmp_path / "bkp"
    ops.backup(f, d)
    for s in (8, 9):
        f.slots[s] = Patch(f.slots[s]).renamed(f"E{s}").raw
    f.current = 8
    res = ops.restore(f, d, tmp_path / "w2", sleep=lambda s: None)
    assert res.code == ops.PARTIAL_RESTORE
    assert run(["select", _hinted_select(res.message)], f)[0] == 0 and f.current != 8


def test_monitor_autosave_renames_the_stored_slot():
    """An auto-save of slot 5 (shown as patch 06) refreshes slot 5's name, not slot 6's."""
    stored = (FIX / "slot005_45.syx").read_bytes()
    new_name = Patch(codec.parse_patch_dump(stored).data).name

    class Mon(FakePedal):
        def events(self):
            yield stored
            yield Z + bytes.fromhex("64 26 00 00 00 00 05 00 F7")  # select patch 06 (slot 5)
            yield Z + bytes.fromhex("64 26 00 00 00 00 06 00 F7")  # select patch 07 (slot 6)
            raise KeyboardInterrupt
    _code, out, _ = run(["monitor"], Mon())
    assert "stored slot 06 (auto-save)" in out
    assert f"patch  06: {new_name}" in out and "patch  07: Patch 06" in out
