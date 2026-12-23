"""Runs the browser port's JS tests (node --test webtests/) from pytest, so one command checks both."""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_browser_port_js_tests():
    if not (ROOT / "node_modules" / "fake-indexeddb").exists():
        pytest.fail("the browser tests' devDependencies are missing: run `npm ci`")
    files = sorted(str(p) for p in (ROOT / "webtests").glob("*.test.js"))
    r = subprocess.run(["node", "--test", *files], cwd=ROOT, check=False, capture_output=True, text=True, timeout=600)
    assert r.returncode == 0, r.stdout[-4000:] + r.stderr[-2000:]
