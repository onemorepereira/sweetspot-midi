"""The test patches are the ones tests/patch_factory.py makes: none comes from a pedal."""

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_the_test_patches_are_the_generated_ones():
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "gen_test_patches.py"), "--check"], check=False,
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
