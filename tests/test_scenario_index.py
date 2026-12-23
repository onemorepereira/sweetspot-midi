"""Spec AC7: every pedal-changing Python test has a recorded transcript or an allowed "not applicable" reason,
and the index, the transcripts and the message table are current (docs/browser design ADR-B3)."""

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def run(tool):
    return subprocess.run([sys.executable, str(ROOT / "tools" / tool), "--check"], check=False, capture_output=True, text=True)


def test_scenario_index_covers_every_pedal_changing_test():
    r = run("gen_scenario_index.py")
    assert r.returncode == 0, r.stdout + r.stderr


def test_message_table_is_current():
    r = run("gen_messages.py")
    assert r.returncode == 0, r.stdout + r.stderr


def test_every_recorded_message_maps_to_a_template():
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "check_messages.py")], check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stdout[-3000:] + r.stderr


RECORDED = ["tests/test_device.py", "tests/test_web_worker.py", "tests/test_web_settings.py", "tests/test_web_editor.py",
            "tests/test_ops.py", "tests/test_write_integration.py"]


def test_transcripts_are_current(tmp_path):
    """Re-record everything into a temporary folder: the committed transcripts must be exactly what the
    current Python code records (no stale, missing or extra transcript)."""
    import os
    env = {**os.environ, "SWEETSPOT_TRANSCRIPTS": str(tmp_path)}
    for f in RECORDED:  # one run per file, as the committed set was recorded
        subprocess.run([sys.executable, "-m", "pytest", "-q", "--record", "-p", "no:randomly", "-p", "no:cacheprovider",
                        "--deselect", "tests/test_scenario_index.py", f], cwd=ROOT, env=env, check=False, capture_output=True)
    committed = ROOT / "tests" / "transcripts"
    fresh = {p.name: p.read_text() for p in tmp_path.glob("*.json")}
    old = {p.name: p.read_text() for p in committed.glob("*.json")}
    assert sorted(fresh) == sorted(old), f"missing: {sorted(set(fresh) - set(old))[:5]} stale: {sorted(set(old) - set(fresh))[:5]}"
    differ = [n for n in fresh if fresh[n] != old[n]]
    assert not differ, f"re-record with pytest --record: {differ[:5]}"


HX_RECORDED = ["tests/test_hx_scenarios.py", "tests/test_hx_gates.py", "tests/test_hx_session.py"]


def test_hx_transcripts_are_current(tmp_path):
    """The HX One transcripts (docs/hxone design C9): re-recorded with pytest --record-hx, they must equal
    the committed tests/transcripts/hx/ exactly (no stale, missing or extra transcript or blob)."""
    import os
    env = {**os.environ, "SWEETSPOT_TRANSCRIPTS_HX": str(tmp_path)}
    r = subprocess.run([sys.executable, "-m", "pytest", "-q", "--record-hx", "-p", "no:randomly", "-p", "no:cacheprovider",
                        *HX_RECORDED], cwd=ROOT, env=env, check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stdout[-3000:]
    committed = ROOT / "tests" / "transcripts" / "hx"
    fresh = {p.name: p.read_text() for p in tmp_path.glob("*.json")}
    old = {p.name: p.read_text() for p in committed.glob("*.json")}
    assert sorted(fresh) == sorted(old), f"missing: {sorted(set(fresh) - set(old))[:5]} stale: {sorted(set(old) - set(fresh))[:5]}"
    differ = [n for n in fresh if fresh[n] != old[n]]
    assert not differ, f"re-record with pytest --record-hx: {differ[:5]}"
    assert len(fresh) > 70  # every HX One simulator test (tests/scenario_index.json lists them)
