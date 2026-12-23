"""`sweetspot hxone …` against the simulator (docs/hxone spec AC21, design C8, task 9): commands, flags,
refusals, every exit code and Ctrl-C. Never touches a real port or the user's config."""

import hashlib
import io
import json
import os
import shlex
import signal

import pytest
from hx_fixtures import HX1B, HX1B_SHA256, backup
from sim_hx import SimHx, VClock, wire_for

from sweetspot import cli
from sweetspot.hxone import codec, hx1b, record, safety
from sweetspot.hxone.models import Models
from sweetspot.wire import DeviceNotFound


@pytest.fixture(autouse=True)
def config_home(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))


class Pedal:
    """One simulated HX One that every CLI invocation connects to, as the real pedal would be."""

    def __init__(self, tmp_path, **kw):
        self.clock = VClock()
        self.sim = SimHx(HX1B, clock=self.clock, **kw)
        self.tmp = tmp_path
        self.opened = 0

    def __call__(self, port):
        self.opened += 1
        self.port = port
        return wire_for(self.sim, self.clock, str(self.tmp / f"lock{self.opened}"))


@pytest.fixture
def hx(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    pedal = Pedal(tmp_path)

    def run(*argv, pedal_=None):
        out = io.StringIO()
        code = cli.main(["hxone", *argv], out=out, hx_wire=pedal_ or pedal)
        err = capsys.readouterr().err
        return code, out.getvalue(), err

    run.pedal = pedal
    return run


def first_backup(root="backups"):
    return min(p for p in (os.listdir(root)) if p.startswith("hxone-2"))


# ---- reads ---------------------------------------------------------------------------------------------
def test_info(hx):
    code, out, _ = hx("info")
    assert code == 0
    assert "Firmware: 3.83 (3.8.3.0.0)" in out and "Current preset: 000 Glow Plug" in out
    assert "Unsaved edits on the pedal: unknown" in out
    assert hx.pedal.port is None


def test_port_flag_is_passed(hx):
    hx("info", "--port", "HX One MIDI 1")
    assert hx.pedal.port == "HX One MIDI 1"
    code = cli.main(["--port", "Other", "hxone", "info"], out=io.StringIO(), hx_wire=hx.pedal)
    assert code == 0 and hx.pedal.port == "Other"


def test_list(hx):
    hx.pedal.sim.current = 3
    code, out, _ = hx("list")
    lines = out.splitlines()
    assert code == 0 and len(lines) == 128
    assert lines[0] == " 000  Glow Plug" and lines[3].startswith("*003")


def test_show_known_and_unknown_models(hx):
    code, out, _ = hx("show", "91")
    assert code == 0 and "Model: Comet Trails" in out and "Speed" in out and "-- Page 1 --" in out
    names = [record.parse(b).name for b in backup()[0]]
    models = Models.load()
    unknown = next(n for n, b in enumerate(backup()[0]) if models.variant_for(record.parse(b).pair) is None)
    code, out, _ = hx("show", str(unknown))
    assert code == 0 and "Model not in Sweetspot's data" in out and "Param 1" in out and names[unknown] in out


def test_select(hx):
    code, out, _ = hx("select", "42")
    assert code == 0 and hx.pedal.sim.current == 42 and out.startswith("Selected 042")


def test_bad_slot_is_usage(hx):
    with pytest.raises(SystemExit) as e:
        hx("select", "128")
    assert e.value.code == 2


# ---- backup, export, import -----------------------------------------------------------------------------
def test_backup_export_import(hx, tmp_path):
    code, out, _ = hx("backup")
    assert code == 0 and "Backed up 128 presets and the settings" in out
    folder = tmp_path / "backups" / first_backup(tmp_path / "backups")
    assert hashlib.sha256((folder / "HX One.hx1b").read_bytes()).hexdigest() == HX1B_SHA256
    code, out, _ = hx("export", str(folder), "copy.hx1b")
    assert code == 0 and (tmp_path / "copy.hx1b").read_bytes() == HX1B.read_bytes()
    code, _, err = hx("export", str(folder), "copy.hx1b")
    assert code == 2 and "already exists" in err
    code, out, _ = hx("import", "copy.hx1b")
    assert code == 0 and "hxone-file-" in out
    (tmp_path / "short.hx1b").write_bytes(HX1B.read_bytes()[:-1])
    code, _, err = hx("import", "short.hx1b")
    assert code == 4 and "187,313" in err
    assert hx.pedal.sim.writes == []


def test_backup_to_a_given_dir(hx, tmp_path):
    code, _, _ = hx("backup", "elsewhere")
    assert code == 0 and first_backup(tmp_path / "elsewhere")


def test_export_refuses_a_safety_backup(hx, tmp_path):
    hx("copy", "1", "2")
    safety_dir = next((tmp_path / "backups").glob("hxone-safety-*"))
    code, _, err = hx("export", str(safety_dir), "x.hx1b")
    assert code == 2 and "safety backup" in err


# ---- writes and their flags ---------------------------------------------------------------------------------
def test_restore_needs_flags_and_names_them(hx, tmp_path):
    hx("import", str(HX1B))
    imported = str(next((tmp_path / "backups").glob("hxone-file-*")))
    code, _, err = hx("restore", imported, "--all", "--globals")
    assert code == 2 and "--globals-from-file" in err
    code, _, err = hx("restore", imported, "--slots", "0-2")
    assert code == 2 and "--discard-pedal-edits" in err
    assert hx.pedal.sim.writes == []
    code, out, _ = hx("restore", imported, "--slots", "0-2", "--discard-pedal-edits")
    assert code == 0 and "Wrote 000–002, checked." in out and "Safety backup:" in out
    hx.pedal.sim.faults["globals_ack_ms"] = 100
    code, out, _ = hx("restore", imported, "--slots", "none", "--globals", "--globals-from-file")
    assert code == 0 and "the settings" in out and hx.pedal.sim.writes == [0, 1, 2, 128]


def test_restore_to_another_slot(hx, tmp_path):
    hx("backup")
    folder = str(tmp_path / "backups" / first_backup(tmp_path / "backups"))
    code, _out, _ = hx("restore", folder, "--slots", "7", "--to", "99")
    assert code == 0 and hx.pedal.sim.presets[99] == backup()[0][7]
    code, _, err = hx("restore", folder, "--slots", "7,8", "--to", "99")
    assert code == 2 and "--to takes exactly one preset" in err


def test_untested_firmware_needs_its_flag(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    pedal = Pedal(tmp_path, firmware="3.9.0.0.0")
    code = cli.main(["hxone", "copy", "1", "2"], out=io.StringIO(), hx_wire=pedal)
    assert code == 2 and "--allow-untested-firmware" in capsys.readouterr().err
    code = cli.main(["hxone", "copy", "1", "2", "--allow-untested-firmware"], out=io.StringIO(), hx_wire=pedal)
    assert code == 0 and pedal.sim.writes == [2]


def test_mismatch_exits_5_with_the_backup_path(hx):
    hx.pedal.sim.faults["corrupt_readback"] = 30
    code, _, err = hx("copy", "1", "30")
    assert code == 5 and "doesn't match" in err
    path = err.split("Safety backup: ")[1].splitlines()[0]
    assert safety.read(path).slots == {30: backup()[0][30]}
    assert f"sweetspot hxone restore {path} --slots 30" in err
    del hx.pedal.sim.faults["corrupt_readback"]
    code, _, _ = hx("restore", path)
    assert code == 0 and hx.pedal.sim.presets[30] == backup()[0][30]


def _hint(err):
    """The command after "To put it back:", as the owner would paste it."""
    line = next(x for x in err.splitlines() if x.startswith("To put it back: "))
    return shlex.split(line.removeprefix("To put it back: sweetspot hxone "))


def test_the_put_back_command_puts_back_every_preset_the_job_changed(hx):
    presets, _ = backup()
    hx.pedal.sim.faults["drop_ack"] = 16
    code, _, err = hx("swap", "15", "16")
    assert code == 5 and _hint(err)[-2:] == ["--slots", "15-16"]
    del hx.pedal.sim.faults["drop_ack"]
    assert hx(*_hint(err))[0] == 0
    assert hx.pedal.sim.presets[15] == presets[15] and hx.pedal.sim.presets[16] == presets[16]


def test_the_put_back_command_works_on_the_current_preset(hx):
    hx.pedal.sim.faults["drop_ack"] = 0
    code, _, err = hx("copy", "10", "0", "--discard-pedal-edits")
    assert code == 5 and "--discard-pedal-edits" in _hint(err)
    del hx.pedal.sim.faults["drop_ack"]
    code, _, err = hx(*_hint(err))
    assert code == 0 and hx.pedal.sim.presets[0] == backup()[0][0], err


def test_the_put_back_command_names_the_port_the_owner_chose(hx):
    hx.pedal.sim.faults["drop_ack"] = 20
    code, _, err = hx("copy", "10", "20", "--port", "HX One MIDI 2")
    assert code == 5
    del hx.pedal.sim.faults["drop_ack"]
    hint = _hint(err)
    assert hint[hint.index("--port") + 1] == "HX One MIDI 2"
    assert hx(*hint)[0] == 0 and hx.pedal.port == "HX One MIDI 2"
    assert hx.pedal.sim.presets[20] == backup()[0][20]


def test_the_put_back_command_works_on_untested_firmware_and_for_the_settings(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    pedal = Pedal(tmp_path, firmware="3.8.4.0.0")

    def run(*argv):
        code = cli.main(["hxone", *argv], out=io.StringIO(), hx_wire=pedal)
        return code, capsys.readouterr().err

    assert run("backup", "b k")[0] == 0
    folder = next((tmp_path / "b k").iterdir())
    pedal.sim.faults["drop_ack"] = 128
    code, err = run("restore", str(folder), "--slots", "3", "--globals", "--allow-untested-firmware", "--backup-dir", "b k")
    assert code == 5 and {"--globals", "--allow-untested-firmware", "3"} <= set(_hint(err)), err
    del pedal.sim.faults["drop_ack"]
    assert run(*_hint(err))[0] == 0


def test_copy_and_swap(hx):
    presets, _ = backup()
    assert hx("copy", "10", "20")[0] == 0 and hx.pedal.sim.presets[20] == presets[10]
    assert hx("swap", "15", "16")[0] == 0
    assert hx.pedal.sim.presets[15] == presets[16] and hx.pedal.sim.presets[16] == presets[15]


def test_swap_failing_second_write_exits_5(hx):
    hx.pedal.sim.faults["drop_ack"] = 16
    code, _, err = hx("swap", "15", "16")
    assert code == 5 and "Safety backup:" in err


def test_set_and_rename(hx):
    code, out, _ = hx("set", "127", "Speed=1.0", "Mix=50%")
    assert code == 0, out
    parsed = record.parse(hx.pedal.sim.presets[127])
    assert parsed.entries[0][1] == 1.0
    code, _, err = hx("set", "127", "Nope=1")
    assert code == 2 and "has no parameter" in err
    code, _, err = hx("set", "127", "Speed=99")
    assert code == 2 and "must be" in err
    code, _, _ = hx("rename", "5", "Brand New")
    assert code == 0 and record.parse(hx.pedal.sim.presets[5]).name == "Brand New"
    code, _, err = hx("rename", "5", "x" * 17)
    assert code == 2 and "1-16 characters" in err


def test_show_uses_human_names_and_the_pedals_units(hx):
    """docs/hxone-ui R3, R22: the index, the human name (group-qualified when the model repeats it) and the
    value in its ui_unit."""
    code, out, _ = hx("show", "127")
    assert code == 0
    assert "   1 Speed               0.40 Hz" in out and "   4 Volume sensitivity  70%" in out
    assert "   6 Level               0.0 dB" in out and "   7 Sync                1/1" in out
    code, out, _ = hx("show", "14")  # 3 OSC Synth: names repeat across its groups
    assert "   1 Osc 1 Wave                3.0" in out and "  13 Osc 3 Wave" in out
    assert "  34 Amp env Decay             6.42 s" in out and "  43 Envelope depth            +2.50 kHz" in out


@pytest.mark.parametrize("change, why", [
    ("Mix=50", "Mix: say 50% (percent) or 0.5x (fraction)"),  # R32: a unit is required on percent and time
    ("Mix=150%", "Mix must be 0% to 100%."),
    ("Speed=fast", "Speed takes a number"),
    ("Speed=1e400", "Speed takes a number"),
    ("Level=3furlongs", "Level doesn't take 'furlongs'"),
    ("Sync=1/5", "Sync is one of: "),
])
def test_set_refuses_bad_values(hx, change, why):
    code, _, err = hx("set", "127", change)
    assert code == 2 and why in err and hx.pedal.sim.writes == []


def test_set_accepts_units_and_refuses_ambiguous_names(hx):
    code, _, err = hx("set", "14", "Wave=0.5")
    assert code == 2 and "Wave is 1, 7, 13: use the number" in err and hx.pedal.sim.writes == []
    code, _, err = hx("set", "127", "Mix=0.5x", "Level=-3dB", "Sync=1/4")
    assert code == 0, err
    entries = record.parse(hx.pedal.sim.presets[127]).entries
    assert entries[4][1] == 0.5 and entries[5][1] == -3 and _label(6, entries[6][1]) == "1/4"
    code, _, err = hx("set", "14", "Osc 1 Wave=7.5", "SyncSelect1=1/4")
    assert code == 2 and "has no parameter 'SyncSelect1'" in err  # 3 OSC Synth has no sync
    code, _, err = hx("set", "14", "Osc 1 Wave=7.5", "Amp env Decay=1.5s")
    assert code == 0, err
    entries = record.parse(hx.pedal.sim.presets[14]).entries
    assert entries[0][1] == 0.75 and entries[33][1] == 1.5


def test_set_on_an_unknown_model_is_refused(hx):
    models = Models.load()
    unknown = next(n for n, b in enumerate(backup()[0]) if models.variant_for(record.parse(b).pair) is None)
    code, _, err = hx("set", str(unknown), "1=0.5")
    assert code == 2 and "read-only" in err and hx.pedal.sim.writes == []


def test_stale_needs_overwrite(hx, monkeypatch):
    from sweetspot.hxone import ops
    real = ops.read

    def read_then_owner_saves(session, n):
        got = real(session, n)
        if n == 8 and not hx.pedal.sim.writes:
            hx.pedal.sim.presets[8] = hx.pedal.sim.presets[9]  # changed on the pedal meanwhile
        return got

    monkeypatch.setattr(ops, "read", read_then_owner_saves)
    code, _, err = hx("rename", "8", "Mine")
    assert code == 2 and "--overwrite" in err and "changed on the pedal" in err


def test_exp_assigns_shows_and_unassigns(hx):
    """AC17: the S2 assignment from the CLI, then show lists it, then --off restores the metadata range."""
    before = hx.pedal.sim.presets[127]
    code, out, err = hx("exp", "127", "Speed", "--min", "0.5", "--max", "5 Hz")
    assert code == 0, err
    assert "Exp/FLUX: Speed 0.50 Hz → 5.00 Hz" in out and "Safety backup:" in out
    after = hx.pedal.sim.presets[127]
    assert [i for i in range(1440) if after[i] != before[i]] == [512, 523, 530, 531]
    code, out, _ = hx("show", "127")
    assert code == 0 and "Exp/FLUX: Speed 0.50 Hz → 5.00 Hz; Volume sensitivity 70% → 0%" in out
    code, out, _ = hx("exp", "127", "1", "--off")
    assert code == 0 and "Exp/FLUX: Speed unassigned" in out
    assert hx.pedal.sim.presets[127] == before


def test_exp_one_bound_keeps_the_other_and_labels(hx):
    code, out, err = hx("exp", "127", "SyncSelect1", "--max", "1/4")
    assert code == 0, err
    a = record.expression(hx.pedal.sim.presets[127])[6]
    assert a.assigned and a.min == 1 and out.strip().endswith(f"Exp/FLUX: Sync 1/1 → {_label(6, a.max)}")


def _label(i, v):
    p = Models.load().variant_for(record.parse(backup()[0][127]).pair).params[i]
    return p.labels[v - p.min]


def test_show_without_assignments_and_unknown_models(hx):
    code, out, _ = hx("show", "91")  # Comet Trails
    exp = [line for line in out.splitlines() if line.startswith("Exp/FLUX:")]
    assert code == 0 and len(exp) == 1
    code, out, _ = hx("show", "93")  # Dhyana Drive: no metadata, entries by position
    assert code == 0 and "Exp/FLUX: Param 1 0.25 → 0.75" in out


@pytest.mark.parametrize("argv, why", [
    (("exp", "127", "TempoSync1", "--min", "0", "--max", "1"), "is a switch"),
    (("exp", "127", "Speed", "--min", "99"), "Speed must be"),
    (("exp", "127", "Speed"), "--min and/or --max"),
    (("exp", "127", "Speed", "--off", "--min", "1"), "--off takes no"),
    (("exp", "127", "Nope", "--off"), "has no parameter"),
    (("exp", "93", "1", "--off"), "Model not in Sweetspot's data"),
    (("exp", "127", "Mix", "--min", "50"), "Mix: say 50% (percent) or 0.5x (fraction)"),
])
def test_exp_refusals_write_nothing(hx, argv, why):
    code, _, err = hx(*argv)
    assert code == 2 and why in err
    assert hx.pedal.sim.writes == []


def test_a_hidden_parameter_is_not_shown_and_the_others_keep_their_numbers(hx):
    """U13: 4 OSC Generator's RiseTimeSwitch (22), which the pedal doesn't show."""
    preset = bytearray(hx.pedal.sim.presets[51])
    preset[24 + 8 * 21 + 4] = 1  # stored On, and assigned to Expression/FLUX: kept, and not a crash
    preset[512 + 20 * 21] = 1
    hx.pedal.sim.presets[51] = bytes(preset)
    code, out, _ = hx("show", "51")
    assert code == 0 and "  21 Level" in out and "  22 " not in out and "ise time" not in out
    assert "  -- Page 7 --" in out and "-- Page 8 --" not in out
    assert out.split("Exp/FLUX: ")[1].startswith("Osc 2 freq ") and "Osc 4 level 3.0 → 8.0\n" in out  # its other assignments
    for argv in (("set", "51", "22=On"), ("set", "51", "RiseTimeSwitch=On"), ("exp", "51", "22", "--off")):
        code, _, err = hx(*argv)
        assert code == 2 and "has no parameter" in err and "21 Level" in err and "22 " not in err.split("Valid:")[1]
    code, _, err = hx("set", "51", "21=-3dB")
    assert code == 0, err
    after = hx.pedal.sim.presets[51]
    assert record.parse(after).entries[20][1] == -3 and {i for i in range(1440) if after[i] != preset[i]} <= set(range(188, 192))
    # a model change sets it to its default, as before
    code, out, err = hx("model", "15", "4 OSC Generator")
    assert code == 0 and "its 21 parameters at their defaults" in out, err
    assert record.parse(hx.pedal.sim.presets[15]).entries[21] == (record.BOOL, 0)


# ---- the FLUX ramps (docs/hxone-ui U12) ----------------------------------------------------------------------
def test_show_prints_the_flux_settings(hx):
    """The readings the owner took on the pedal (docs/hxone-ui design, "FLUX ramp settings")."""
    for n, on, off in (("51", "time 8 Beats, curve Linear", "time 8 Beats, curve Linear"),
                       ("69", "time 4 Beats, curve Slow 1", "time 4 Beats, curve Slow 2"),
                       ("9", "time 1/8, curve Linear", "time 4 Beats, curve Linear"),
                       ("125", "time 0 ms, curve Linear", "time 0 ms, curve Linear"),
                       ("93", "", "")):  # Dhyana Drive: no metadata, shown all the same
        code, out, _ = hx("show", n)
        assert code == 0 and out.splitlines()[-2].startswith(f"FLUX on: {on}")
        assert out.splitlines()[-1].startswith(f"FLUX off: {off}")


def test_flux_sets_what_is_given_and_keeps_the_rest(hx):
    before = hx.pedal.sim.presets[9]
    code, out, err = hx("flux", "9", "--on-time", "1.2s", "--off-curve", "fast 3")
    assert code == 0, err
    assert "Wrote 009, checked." in out and "Safety backup:" in out
    assert out.splitlines()[-2:] == ["FLUX on: time 1.2 s, curve Linear", "FLUX off: time 4 Beats, curve Fast 3"]
    after = hx.pedal.sim.presets[9]
    assert record.flux(after) == {**record.flux(before), "on_ms": 1200, "on_sync": 0, "off_curve": 8}
    assert {i for i in range(1440) if after[i] != before[i]} <= {*range(428, 432), *range(444, 448), *range(468, 472)}
    code, out, err = hx("flux", "9", "--on-time", "1/8", "--off-time", "8 beats", "--on-curve", "Linear", "--off-curve", "linear")
    assert code == 0, err
    assert record.flux(hx.pedal.sim.presets[9]) == {**record.flux(before), "on_ms": 1200, "off_beat": 24}
    assert hx.pedal.sim.writes == [9, 9]


@pytest.mark.parametrize("argv, why", [
    (("9",), "give --on-time, --on-curve, --off-time and/or --off-curve"),
    (("9", "--on-time", "500"), "On time: say 500ms, 1.2s, 1/8 or 4 beats"),
    (("9", "--off-time", "9s"), "Off time must be 0 ms to 8.0 s."),
    (("9", "--off-time", "3 beats"), "Off time: no beat length '3 beats'"),
    (("9", "--on-curve", "Slow 6"), "On curve is one of: Slow 5, "),
    (("9", "--on-curve", "4"), "On curve is one of: "),
    (("9", "--on-time", "1/8", "--off-curve", ""), "Off curve: type a value."),
])
def test_flux_refusals_never_open_the_pedal(hx, argv, why):
    code, _, err = hx("flux", *argv)
    assert code == 2 and why in err and hx.pedal.opened == 0


def test_flux_is_a_safe_write_with_its_refusals(hx):
    code, _, err = hx("flux", "93", "--on-time", "1/8")
    assert code == 2 and "Model not in Sweetspot's data" in err  # read-only, as for set and exp
    code, _, err = hx("flux", "0", "--on-time", "1/8")
    assert code == 2 and "--discard-pedal-edits" in err
    odd = bytearray(hx.pedal.sim.presets[9])
    odd[24] = 7
    hx.pedal.sim.presets[8] = bytes(odd)
    code, _, err = hx("flux", "8", "--on-time", "1/8")
    assert code == 4 and "didn't pass Sweetspot's checks" in err
    other = bytearray(hx.pedal.sim.presets[9])
    other[480] = 3
    hx.pedal.sim.presets[7] = bytes(other)
    code, _, err = hx("flux", "7", "--on-time", "1/8")
    assert code == 2 and "aren't laid out as Sweetspot knows them" in err
    assert "aren't laid out as Sweetspot knows them" in hx("show", "7")[1]
    assert "aren't laid out" not in hx("show", "9")[1]
    assert hx.pedal.sim.writes == []
    code, _, _ = hx("flux", "0", "--on-time", "1/8", "--discard-pedal-edits")
    assert code == 0 and hx.pedal.sim.writes == [0]
    hx.pedal.sim.faults["corrupt_readback"] = 9
    code, _, err = hx("flux", "9", "--on-time", "1/4")
    assert code == 5 and "sweetspot hxone restore" in err


def test_show_prints_odd_flux_values_raw(hx):
    odd = bytearray(hx.pedal.sim.presets[9])
    for off, v in ((444, 0), (428, 9000), (468, 11), (476, 2)):
        odd[off : off + 4] = v.to_bytes(4, "little")
    hx.pedal.sim.presets[9] = bytes(odd)
    code, out, _ = hx("show", "9")
    assert code == 0 and out.splitlines()[-2:] == ["FLUX on: time raw 9000, curve Linear",
                                                   "FLUX off: time in unknown unit raw 2, curve raw 11"]


def test_exp_is_refused_until_verified(hx, monkeypatch):
    real = Models.load

    def unverified(*a, **kw):
        m = real(*a, **kw)
        m.verified = {**m.verified, "expression": False}
        return m
    monkeypatch.setattr(Models, "load", unverified)
    code, _, err = hx("exp", "127", "Speed", "--off")
    assert code == 2 and "not verified on a pedal yet" in err and hx.pedal.opened == 0


def test_model_change_is_refused_until_verified(hx, monkeypatch):
    real = Models.load

    def unverified(*a, **kw):
        m = real(*a, **kw)
        m.verified = {**m.verified, "model_change": False}
        return m
    monkeypatch.setattr(Models, "load", unverified)
    code, _, err = hx("model", "5", "Comet Trails")
    assert code == 2 and "not verified on a pedal yet" in err
    assert hx.pedal.opened == 0


def test_model_change(hx):
    """AC15: 111 Ampeg Liquifier -> Trinity Chorus as the owner did on the pedal; the name is kept."""
    code, out, err = hx("model", "111", "trinity chorus")
    assert code == 0, err
    assert "Model: Trinity Chorus, its 14 parameters at their defaults, the FLUX settings too; name kept." in out and "Safety backup:" in out
    after = hx.pedal.sim.presets[111]
    pedal_after = (HX1B.parent / "model_change" / "111-after.body").read_bytes()
    assert [o for o in range(1440) if after[o] != pedal_after[o]] == [*range(1412, 1427), 1432]
    code, out, _ = hx("show", "111")
    assert "Model: Trinity Chorus" in out and "Ampeg Liquifier" in out


@pytest.mark.parametrize("model, why", [("Kinky Comp", "no known id pair"), ("Nope", "no metadata")])
def test_model_change_refusals_write_nothing(hx, model, why):
    code, _, err = hx("model", "15", model)
    assert code == 2 and why in err and hx.pedal.sim.writes == []


# ---- learned pairs ----------------------------------------------------------------------------------------------
def test_learn_and_models_export_import(hx, tmp_path):
    models = Models.load()
    presets, _ = backup()
    pick = None
    for b in presets:  # a preset with an unknown pair whose types match some model's variant
        p = record.parse(b)
        if models.variant_for(p.pair) is not None:
            continue
        types = tuple(k for k, _ in p.entries)
        name = next((n for n in models.names if models.pair_of(n) is None
                     and any(v.types == types for v in models.variants(n))), None)
        if name:
            pick = (p.pair, name)
            break
    assert pick is not None
    (a, b), name = pick
    code, _, err = hx("learn", str(a), str(b), name)
    assert code == 2 and "Read a preset that uses this model first" in err
    hx("backup")
    code, out, _ = hx("learn", str(a), str(b), name)
    assert code == 0 and f"Learned {a}/{b} = {name}" in out
    learned = tmp_path / "config" / "sweetspot" / "hxone-models.json"
    assert json.loads(learned.read_text())["pairs"] == {f"{a}/{b}": name}
    code, _, err = hx("learn", str(a), str(b), name)
    assert code == 2 and "already" in err
    code, out, _ = hx("models", "export", "pairs.json")
    assert code == 0 and json.loads((tmp_path / "pairs.json").read_text())["pairs"] == {f"{a}/{b}": name}
    learned.unlink()
    code, out, _ = hx("models", "import", "pairs.json")
    assert code == 0 and json.loads(learned.read_text())["pairs"] == {f"{a}/{b}": name}
    (tmp_path / "bad.json").write_text('{"v":1,"pairs":{"1/2":"No Such Model"}}')
    code, _, err = hx("models", "import", "bad.json")
    assert code == 0 and "dropped" in err and "no metadata" in err


# ---- exit codes 3, 4, 70, 130 --------------------------------------------------------------------------------------
def test_no_pedal_exits_3(hx):
    def missing(port):
        raise DeviceNotFound("No HX One MIDI port found. Is the pedal connected and powered?")
    code, _, err = hx("info", pedal_=missing)
    assert code == 3 and "No HX One MIDI port" in err


def test_not_an_hx_one_exits_3(hx):
    reply = bytearray(hx.pedal.sim.identity_reply)
    reply[10] = 0x06
    hx.pedal.sim.identity_reply = bytes(reply)
    code, _, err = hx("info")
    assert code == 3 and "isn't an HX One" in err


def test_protocol_error_exits_4(hx):
    hx.pedal.sim.faults["malformed:flags"] = "read:9"
    code, _, err = hx("show", "9")
    assert code == 4 and "flags" in err


def _cut_replies(sim, after):
    """Once ``after()`` holds, every reply arrives cut short: the MIDI layer raises ValueError on it."""
    release = sim.release

    def cut():
        got = release()
        return [got[0][:-1], *got[1:]] if got and after() else got

    sim.release = cut


def test_a_cut_message_after_a_write_exits_5_with_the_backup_path(hx):
    sim = hx.pedal.sim
    _cut_replies(sim, lambda: sim.writes)
    code, _, err = hx("copy", "10", "20")
    assert (code, sim.writes) == (5, [20])
    assert "Its state is unknown" in err and "Safety backup: backups/hxone-safety-" in err


def test_a_cut_message_before_any_write_exits_4(hx):
    sim = hx.pedal.sim
    _cut_replies(sim, lambda: len(sim.received) > 7)
    code, _, err = hx("copy", "10", "20")
    assert (code, sim.writes) == (4, []) and "cut short" in err


def test_a_cut_message_during_the_reload_leaves_the_write_a_success(hx):
    sim = hx.pedal.sim
    _cut_replies(sim, lambda: sim.selects)
    code, out, _ = hx("copy", "10", "0", "--discard-pedal-edits")
    assert (code, sim.writes) == (0, [0])
    assert "Wrote 000, checked." in out and "Select it on the pedal" in out


def test_learned_models_that_cannot_be_saved_after_a_write_exit_5(hx, monkeypatch):
    learn = Models.learn
    monkeypatch.setattr(Models, "learn", lambda self, body: _no_space() if hx.pedal.sim.writes else learn(self, body))
    code, _, err = hx("copy", "10", "20")
    assert (code, hx.pedal.sim.writes) == (5, [20])
    assert "No space left" in err and "Safety backup: backups/hxone-safety-" in err


def _no_space():
    raise OSError(28, "No space left on device")


def test_a_failed_read_after_a_finished_write_still_exits_0(hx):
    """The save is written, checked and reported; only showing the new values failed."""
    sim = hx.pedal.sim
    read, seen = sim._read, []
    sim._read = lambda n: (seen.append(n), read(n) if len(seen) < 4 else None)[1]
    code, out, err = hx("flux", "20", "--on-time", "500ms")
    assert code == 0 and "Wrote 020, checked." in out
    assert "couldn't be read again" in err


def test_guard_refusal_exits_70(hx, monkeypatch):
    from sweetspot.hxone.session import HxSession

    monkeypatch.setattr(HxSession, "read_name", lambda self, n: self.cc(72, 0))  # a bug: an unlisted CC
    code, _, err = hx("select", "3")
    assert code == 70 and "refused unsafe message" in err and "b0 48 00" in err and "CC72" in err
    assert err[:4].isdigit()  # the time comes first


def _sigint_on_write(sim, slot, times=1):
    real = sim.receive

    def receive(raw):
        real(raw)
        m = codec.parse(raw)
        if m is not None and (m.fa, m.fb) == codec.PRESET_ANNOUNCE and codec.words(m.payload)[2] == slot:
            for _ in range(times):
                os.kill(os.getpid(), signal.SIGINT)

    sim.receive = receive


def test_ctrl_c_stops_after_the_current_read_back(hx, tmp_path):
    hx("backup")
    folder = str(tmp_path / "backups" / first_backup(tmp_path / "backups"))
    _sigint_on_write(hx.pedal.sim, 43)
    code, out, err = hx("restore", folder, "--discard-pedal-edits")
    assert code == 130
    assert "Stopped after 043. Written: 000–043. Unchanged: 044–127." in out
    assert "Stopping after the current record" in err
    assert hx.pedal.sim.writes == list(range(44))
    assert signal.getsignal(signal.SIGINT) is signal.default_int_handler  # put back


def test_ctrl_c_during_the_safety_backup_writes_nothing(hx, tmp_path):
    hx("backup")
    folder = str(tmp_path / "backups" / first_backup(tmp_path / "backups"))
    sim, read = hx.pedal.sim, hx.pedal.sim._read
    sim._read = lambda n: (os.kill(os.getpid(), signal.SIGINT) if n == 9 else None, read(n))[1]
    code, out, _ = hx("restore", folder, "--discard-pedal-edits")
    assert (code, sim.writes) == (130, [])
    assert "Stopped before anything was written. Nothing changed." in out


def test_second_ctrl_c_exits_at_once(hx, tmp_path):
    hx("backup")
    folder = str(tmp_path / "backups" / first_backup(tmp_path / "backups"))
    _sigint_on_write(hx.pedal.sim, 43, times=2)
    code, _, err = hx("restore", folder, "--discard-pedal-edits")
    assert code == 130 and "Interrupted." in err and "printed above" not in err
    path = err.split("Safety backup: ")[1].splitlines()[0]
    assert safety.read(path).slots[43] == backup()[0][43]
    assert hx.pedal.sim.writes == list(range(43))  # 043's announcement went out, then nothing more


def test_interrupted_before_any_write_says_so(hx):
    sim, read = hx.pedal.sim, hx.pedal.sim._read

    def twice(n):
        for _ in range(2):
            os.kill(os.getpid(), signal.SIGINT)
        read(n)

    sim._read = twice
    code, _, err = hx("copy", "10", "20")
    assert code == 130 and "Interrupted. Nothing was written." in err and "ackup" not in err.split("Interrupted.")[1]
    assert sim.writes == []


def test_imported_file_with_a_bad_record_restores_the_rest(hx, tmp_path):
    presets, globals_body = backup()
    bad = bytearray(presets[3])
    bad[24] = 7
    (tmp_path / "bad.hx1b").write_bytes(hx1b.write([bytes(bad) if n == 3 else p for n, p in enumerate(presets)],
                                                   globals_body))
    code, _, err = hx("import", "bad.hx1b")
    assert code == 0 and "record 3 didn't pass" in err
    imported = str(next((tmp_path / "backups").glob("hxone-file-*")))
    code, out, err = hx("restore", imported, "--slots", "2-4")
    assert code == 0 and "skipped 003" in err and "Wrote 002, 004, checked." in out
    code, _, err = hx("restore", imported, "--slots", "3")
    assert code == 4 and "every record failed" in err


# ---- R35: the current preset is reloaded after a write (docs/hxone-ui design) ----------------------------------
WRITES = [("flux", "0", "--on-time", "2.5s"), ("set", "0", "1=5.0"), ("exp", "0", "1", "--off"), ("rename", "0", "New"),
          ("model", "0", "Boctaver"), ("copy", "9", "0"), ("swap", "9", "0")]


@pytest.mark.parametrize("argv", WRITES, ids=lambda a: a[0])
def test_a_write_to_the_current_preset_reloads_it(hx, argv):
    code, _, err = hx(*argv)
    assert code == 2 and "--discard-pedal-edits" in err and hx.pedal.sim.writes == hx.pedal.sim.selects == []  # G4 first
    code, out, err = hx(*argv, "--discard-pedal-edits")
    assert code == 0 and "on the pedal to hear the change" not in out, err
    assert hx.pedal.sim.selects == [0] and hx.pedal.sim.loaded == hx.pedal.sim.presets[0]


@pytest.mark.parametrize("argv", WRITES, ids=lambda a: a[0])
def test_a_failed_reload_still_exits_0_and_says_what_to_do(hx, argv):
    hx.pedal.sim.faults["drop_reply"] = "select:0"
    code, out, err = hx(*argv, "--discard-pedal-edits")
    which = "000" if argv[0] == "swap" else "it"
    wrote = "000, 009" if argv[0] == "swap" else "000"
    assert (code, err) == (0, "")
    assert out.splitlines()[0] == f"Wrote {wrote}, checked. Select {which} on the pedal to hear the change."
    assert "Safety backup:" in out


def test_a_failed_second_write_names_the_first_preset_to_select(hx):
    hx.pedal.sim.owner_select(15)
    hx.pedal.sim.faults["drop_ack"] = 16
    code, _, err = hx("swap", "15", "16", "--discard-pedal-edits")
    assert code == 5 and "Select 015 on the pedal to hear the change." in err.splitlines()[0]
