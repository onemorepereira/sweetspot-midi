"""HX One values in the pedal's units (docs/hxone-ui spec U5; design R1, R2, R19-R22, R32, R34). The shared
vectors (tests/vectors/hx_format.json) come from src/sweetspot/hxone/format.py; webtests/hx_format.test.js replays them
against web/ui/hx/format.js."""

import subprocess
import sys
from pathlib import Path

import pytest

from sweetspot.hxone import format as fmt
from sweetspot.hxone.models import Models

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def m():
    return Models.load()


def param(m, model, key):
    return next(p for p in m.variants(model)[0].params if p.key == key)


def test_vectors_are_current():
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "gen_vectors.py"), "--hx-format", "--check"],
                       check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr


def test_the_known_wrong_cases(m):
    """Spec Problem: Predelay showed "0.15 ms" for 150 ms and Decay "45.1" with no unit."""
    predelay, decay = param(m, "Dynamic Hall", "Predelay"), param(m, "Dynamic Hall", "Decay")
    assert fmt.format_value(0.15, predelay) == "150 ms"
    assert fmt.format_value(45.1, decay) == "45.1 s"
    assert fmt.parse("150", predelay) == 0.15 and fmt.parse("150 ms", predelay) == 0.15
    assert fmt.parse("45.1 s", decay) == 45.1
    assert fmt.format_value(4.0, param(m, "Simple Delay", "Time")) == "4.0 s"


@pytest.mark.parametrize("model, key, value, text", [
    ("Spin Cycle", "Speed", 0.2, "0.20 Hz"),
    ("Spin Cycle", "Mix", 0.5, "50%"),
    ("Spin Cycle", "Level", -3, "\u22123.0 dB"),
    ("Spin Cycle", "Level", 0, "0.0 dB"),
    ("Spin Cycle", "SyncSelect1", 6, "1/4"),
    ("Spin Cycle", "TempoSync1", 0, "Off"),
    ("Dual Pitch", "Time1", 0, "Off"),
    ("Dual Pitch", "Interval1", 7, "+7 st"),
    ("Dual Pitch", "Cents1", -12.5, "\u221212.5 cents"),
    ("3 OSC Synth", "OctaveVoice1", -1, "\u22121 oct"),
    ("3 OSC Synth", "PanVoice1", 0.5, "Centre"),
    ("3 OSC Synth", "PanVoice1", 0.25, "L 50"),
    ("3 OSC Synth", "ShapeVoice1", 0.5, "5.0"),
    ("3 OSC Synth", "DepthEF", -2000, "\u22122.00 kHz"),
    ("Euclidean Delay", "LowCut", 19.9, "Off"),
    ("Euclidean Delay", "HighCut", 20100, "Off"),
    ("Dynamic Hall", "Damping", 12500, "12.5 kHz"),
])
def test_every_unit(m, model, key, value, text):
    assert fmt.format_value(value, param(m, model, key)) == text


@pytest.mark.parametrize("text, error", [
    ("", "Mix: type a value."),
    ("NaN", "Mix takes a number"),
    ("Infinity", "Mix takes a number"),
    ("1e400", "Mix takes a number"),
    ("50 furlongs", "Mix doesn't take 'furlongs'"),
    ("101%", "Mix must be 0% to 100%."),
])
def test_must_deny(m, text, error):
    with pytest.raises(ValueError, match=error.replace("(", r"\(").replace(".", r"\.")):
        fmt.parse(text, param(m, "Spin Cycle", "Mix"))


def test_ints_labels_and_the_cli_unit_rule(m):
    with pytest.raises(ValueError, match="whole number"):
        fmt.parse("2.5", param(m, "Deluxe Phaser", "Stages"))
    with pytest.raises(ValueError, match="Sync is one of"):
        fmt.parse("1/5", param(m, "Spin Cycle", "SyncSelect1"))
    mix, predelay = param(m, "Spin Cycle", "Mix"), param(m, "Dynamic Hall", "Predelay")
    with pytest.raises(ValueError, match=r"Mix: say 50% \(percent\) or 0\.5x \(fraction\)"):
        fmt.parse("50", mix, require_unit=True)
    with pytest.raises(ValueError, match="Predelay: say 150ms or 1.5s"):
        fmt.parse("150", predelay, require_unit=True)
    assert fmt.parse("50%", mix, require_unit=True) == 0.5 and fmt.parse("0.5x", mix, require_unit=True) == 0.5
    assert fmt.parse("-3", param(m, "Spin Cycle", "Level"), require_unit=True) == -3  # dB: bare is fine


def test_qualified_names_outside_groups(m):
    v = m.variants("3 OSC Synth")[0]
    groups = m.data["models"]["3 OSC Synth"]["groups"]
    shown = fmt.qualified_names([p.ui_name for p in v.params], [p.key for p in v.params], groups)
    assert shown[:2] == ["Osc 1 Wave", "Osc 1 Duty cycle"] and shown[23] == "Level" and shown[5] == "Osc 1 Level"


def test_a_bound_typed_as_shown_is_that_bound(m):
    """AM Ring Mod's LFO rate starts at 0.0001 Hz and shows "0.00 Hz": typing that back is the minimum, not an error."""
    rate = param(m, "AM Ring Mod", "LFORate")
    assert fmt.format_value(rate.min, rate) == "0.00 Hz"
    assert fmt.parse("0.00 Hz", rate) == rate.min == 0.0001 and fmt.parse(" 0.00hz", rate, require_unit=True) == 0.0001
    assert fmt.parse("10.0 Hz", rate) == 10
    with pytest.raises(ValueError, match="LFO rate must be 0.00 Hz to 10.0 Hz"):
        fmt.parse("0 Hz", rate)
    for name in m.names:
        for p in m.variants(name)[0].params:
            assert fmt.parse(fmt.format_value(p.min, p), p, require_unit=True) == p.min, (name, p.key)
            assert fmt.parse(fmt.format_value(p.max, p), p, require_unit=True) == p.max, (name, p.key)


def test_labelled_switches_show_and_take_their_labels(m):
    mode, sync = param(m, "Ubiquitous Vibe", "Mode"), param(m, "Ubiquitous Vibe", "TempoSync1")
    assert [fmt.format_value(v, mode) for v in (0, 1)] == ["Chorus", "Vibrato"]
    assert fmt.parse("vibrato", mode) == 1 and fmt.parse("Chorus", mode) == 0
    assert fmt.parse("on", mode) == 1 and fmt.parse("0", mode) == 0
    assert fmt.exp_text(mode, 0, 1) == "Mode Chorus → Vibrato"
    assert [fmt.format_value(v, sync) for v in (0, 1)] == ["Off", "On"]
    with pytest.raises(ValueError, match=r"Mode is Chorus or Vibrato\."):
        fmt.parse("Tremolo", mode)
    with pytest.raises(ValueError, match=r"Tempo sync is Off or On\."):
        fmt.parse("maybe", sync)


# ---- the FLUX ramp times the CLI takes (docs/hxone-ui U12) ------------------------------------------------------
@pytest.mark.parametrize("text, want", [
    ("500ms", {"on_ms": 500, "on_sync": 0}), ("1.2s", {"on_ms": 1200, "on_sync": 0}),
    ("1.001 s", {"on_ms": 1001, "on_sync": 0}), ("0ms", {"on_ms": 0, "on_sync": 0}), ("8s", {"on_ms": 8000, "on_sync": 0}),
    ("1/8", {"on_beat": 36, "on_sync": 1}), ("4 beats", {"on_beat": 28, "on_sync": 1}),
    ("8Beat", {"on_beat": 24, "on_sync": 1}), ("32 BEATS", {"on_beat": 0, "on_sync": 1}),
    (" 1/64  triplet ", {"on_beat": 46, "on_sync": 1}), ("1/4 Dotted", {"on_beat": 32, "on_sync": 1}),
])
def test_flux_times(text, want):
    assert fmt.parse_flux_time(text, "on") == want


@pytest.mark.parametrize("text, why", [
    ("500", "Off time: say 500ms, 1.2s, 1/8 or 4 beats"), ("0", "say 500ms"), ("1.5", "say 500ms"), ("", "type a value"),
    ("  ", "type a value"), ("nan", "say 500ms"), ("1e400", "say 500ms"), ("fast", "say 500ms"),
    ("8001ms", "Off time must be 0 ms to 8.0 s."), ("-1ms", "must be"), ("9" * 400 + "ms", "must be"),
    ("1.2345s", "Off time takes whole milliseconds."), ("5Hz", "doesn't take 'Hz'"),
    ("3 beats", "no beat length '3 beats'"), ("33 beats", "no beat length"), ("4.5 beats", "no beat length"),
    ("1/1", "no beat length"), ("1/5", "no beat length"), ("1/8 of a beat", "no beat length"),
])
def test_flux_times_refused(text, why):
    with pytest.raises(ValueError) as e:
        fmt.parse_flux_time(text, "off")
    assert why in str(e.value)
