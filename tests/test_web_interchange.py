"""Backups move both ways between the browser app and the Python app (docs/browser spec AC10,
AC11, AC17). The browser side runs in node (webtests/interchange.js, on fake-indexeddb) with its own key;
the Python side uses this test's key (conftest's origin_key), so neither trusts the other's backups."""

import hashlib
import io
import json
import shutil
import subprocess
import zipfile
from pathlib import Path

import pytest
from fake import FakePedal, stock_slots

from sweetspot import cli, ops

ROOT = Path(__file__).resolve().parent.parent

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")


def node(*args) -> object:
    if not (ROOT / "node_modules" / "fake-indexeddb").exists():
        pytest.fail("the browser tests' devDependencies are missing: run `npm ci`")
    r = subprocess.run(["node", str(ROOT / "webtests" / "interchange.js"), *map(str, args)], cwd=ROOT, check=False,
                       capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-4000:]
    return json.loads(r.stdout)


def unzip(z: Path, to: Path) -> Path:
    with zipfile.ZipFile(z) as zf:
        assert zf.testzip() is None  # every CRC checks out in Python's own reader
        zf.extractall(to)
    return to


def cli_run(argv, fake):
    out = io.StringIO()
    return cli.main(argv, pedal_factory=lambda port=None: fake, out=out), out.getvalue()


def test_browser_exports_load_in_python_untrusted(tmp_path):
    made = node("export", tmp_path)
    # a full backup: ops._load_backup and plan_restore accept it, and Python's key doesn't verify it
    d = unzip(tmp_path / "full.zip", tmp_path / "u") / made["full_dir"]
    manifest, wanted = ops._load_backup(d)
    assert len(wanted) == 100 and list(manifest) == ["format", "model", "firmware", "created", "slots", "mac"]
    f = FakePedal()
    f.slots[3] = stock_slots()[9]
    assert [p[0] for p in ops.plan_restore(f, d)] == [3]
    assert not ops.manifest_trusted(manifest, f.identity())
    rp = ops.prepare_restore(f, d)
    assert rp.trusted is False and rp.why_untrusted == "not signed by this install"
    code, out = cli_run(["restore", str(d), "--yes", "--backup-dir", str(tmp_path / "b")], f)
    assert code == 0 and "restored 1, unchanged 99" in out and f.slots[3] == stock_slots()[3]
    # a pre-write backup: `sweetspot write <file> <slot>` takes it as an untrusted file
    p = unzip(tmp_path / "prewrite.zip", tmp_path / "v") / made["prewrite_dir"]
    assert sorted(x.name for x in p.iterdir()) == ["slot-05.bin", "slot-05.origin.json"]
    rec = json.loads((p / "slot-05.origin.json").read_text())
    assert list(rec) == ["format", "source", "slot", "model", "firmware", "sha256", "mac"]
    assert rec["sha256"] == hashlib.sha256((p / "slot-05.bin").read_bytes()).hexdigest()
    data = (p / "slot-05.bin").read_bytes()
    assert not ops.pedal_origin(p / "slot-05.bin", data, f.identity())
    code, out = cli_run(["write", str(p / "slot-05.bin"), "08", "--yes", "--backup-dir", str(tmp_path / "b")], f)
    assert code == 0 and "verified" in out and f.slots[7] == data


def _zip(folder: Path, z: Path, *, at_root: bool = False) -> Path:
    with zipfile.ZipFile(z, "w", compression=zipfile.ZIP_DEFLATED) as zf:  # deflated, as `zip -r` makes them
        for f in sorted(folder.iterdir()):
            zf.write(f, f.name if at_root else f"{folder.name}/{f.name}")
        zf.writestr("__MACOSX/._x", b"finder noise")
    return z


def test_python_backups_import_into_the_browser_untrusted(tmp_path):
    f = FakePedal()
    ops.backup(f, tmp_path / "my backup")  # any folder name: content decides
    pre = ops.timestamped_dir(tmp_path / "root")
    ops.save_pedal_copy(f.identity(), 5, f.slots[5], pre)
    zips = [_zip(tmp_path / "my backup", tmp_path / "full.zip"), _zip(tmp_path / "my backup", tmp_path / "flat.zip", at_root=True),
            _zip(pre, tmp_path / "pre.zip")]
    got = node("import", *zips)
    sha = lambda b: hashlib.sha256(b).hexdigest()
    for res, folder in ((got[0], "my backup"), (got[1], "full-")):
        assert [r["status"] for r in res["results"]] == ["imported"]
        (b,) = res["backups"]
        assert b["kind"] == "full" and b["id"].startswith(folder) and b["tag"] == "fully checked"
        assert b["files"] == {p.name: sha(p.read_bytes()) for p in (tmp_path / "my backup").iterdir()}
        assert b["restore"] == {"trusted": False, "why_untrusted": "not signed by this install", "slots": [3]}
        assert not any(b["trusted"].values())
    (b,) = got[2]["backups"]
    assert b["id"] == pre.name and b["kind"] == "prewrite"
    assert b["files"] == {p.name: sha(p.read_bytes()) for p in pre.iterdir()}
    assert b["trusted"] == {"slot-05.bin": False}
