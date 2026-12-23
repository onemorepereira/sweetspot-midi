"""The browser port's shared vectors (tests/vectors/) must match a fresh run of the Python reference
(docs/browser spec AC5/AC6). Regenerate with: uv run python tools/gen_vectors.py"""

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_vectors_are_fresh():
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "gen_vectors.py"), "--check"], check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
