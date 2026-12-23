"""The HX One UI's images and their manifest (docs/hxone-ui spec U2; design ADR-U3, R14, R27)."""

import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import hx_images  # tools/hx_images.py

IMG = ROOT / "web" / "img" / "hx"
DATA = json.loads((ROOT / "src" / "sweetspot" / "data" / "hxone_models.json").read_text(encoding="utf-8"))


def test_manifest_and_files_agree_within_limits():
    """Every file is in SOURCES.json and every entry's file exists; WebP, PNG or SVG by their bytes, <= 60 KB."""
    assert hx_images.problems() == []
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "hx_images.py"), "--check"], capture_output=True,
                       text=True, check=False)
    assert r.returncode == 0, r.stdout


def test_every_entry_says_where_it_came_from():
    for e in hx_images.manifest():
        assert e["licence"] and e["author"] and e["note"], e["file"]
        assert e["source_url"].startswith("https://") or e["file"].startswith("cat-"), e["file"]


def test_every_image_and_category_art_the_data_names_exists():
    files = {e["file"] for e in hx_images.manifest()}
    for c in DATA["categories"]:
        assert c["art"] in files, c["key"]
    for name, model in DATA["models"].items():
        if "image" in model:
            assert model["image"] in files and (IMG / model["image"]).is_file(), name
    assert sum((IMG / f).stat().st_size for f in files) <= 3 * 1024 * 1024  # design Performance: <= 3 MB


def test_a_bad_file_is_caught(tmp_path, monkeypatch):
    img = tmp_path / "hx"
    shutil.copytree(IMG, img)
    monkeypatch.setattr(hx_images, "IMG", img)
    monkeypatch.setattr(hx_images, "MANIFEST", img / "SOURCES.json")
    listed = json.loads((img / "SOURCES.json").read_text(encoding="utf-8"))
    by_file = {e["file"]: e for e in listed}
    by_file["re201.webp"]["licence"] = "found on a shop's page"
    by_file["dod250.webp"]["licence_url"] = "https://example.org/"
    (img / "SOURCES.json").write_text(json.dumps(listed), encoding="utf-8")
    (img / "extra.webp").write_bytes(b"RIFF\0\0\0\0WEBP")
    (img / "klon.webp").write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(10))
    (img / "rat.webp").write_bytes(b"RIFF\0\0\0\0WEBP" + bytes(61 * 1024))
    (img / "cat-eq.svg").write_text('<svg onload="x()"></svg>')
    (img / "ts808.webp").unlink()
    found = "\n".join(hx_images.problems())
    for want in ("extra.webp: not in SOURCES.json", "klon.webp: its bytes are png", "rat.webp: 62476 bytes",
                 "cat-eq.svg: SVG with script", "re201.webp: \"found on a shop's page\" is not an open licence",
                 "dod250.webp: licence_url isn't that of CC BY-SA 3.0", "ts808.webp: listed in SOURCES.json but missing"):
        assert want in found


def test_private_pictures_are_added_to_a_copy_and_the_models_use_them(tmp_path):
    """The site at home may show pictures that can't be shared (tools/image.sh, SWEETSPOT_PRIVATE)."""
    copy = tmp_path / "copy"
    for part in ("tools", "third_party", "web/img", "web/hx-paints.css", "src/sweetspot/data", "tests/fixtures/hxone"):
        src, dst = ROOT / part, copy / part
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_dir():
            shutil.copytree(src, dst)
        else:
            shutil.copyfile(src, dst)
    private = tmp_path / "private"
    private.mkdir()
    shutil.copyfile(IMG / "klon.webp", private / "logo-boss.png")
    entry = {"file": "logo-boss.png", "source_url": "", "licence": "none", "author": "x", "note": "x", "kind": "logo"}
    (private / "SOURCES.json").write_text(json.dumps([entry]), encoding="utf-8")
    r = subprocess.run([sys.executable, str(copy / "tools" / "hx_images.py"), "--add-private", str(private)],
                       capture_output=True, text=True, check=False)
    assert r.returncode == 0, r.stdout + r.stderr
    models = json.loads((copy / "src/sweetspot/data/hxone_models.json").read_text(encoding="utf-8"))["models"]
    assert "image" not in DATA["models"]["Tremolo/Autopan"]
    assert models["Tremolo/Autopan"]["image"] == "logo-boss.png"
    manifest = json.loads((copy / "web/img/hx/SOURCES.json").read_text(encoding="utf-8"))
    assert manifest[-1] == {**entry, "private": True}
