"""The HX One UI's images: web/img/hx/ and its manifest, web/img/hx/SOURCES.json (docs/hxone-ui spec U2;
design ADR-U3, R14, R27).

Every file in web/img/hx/ is listed in SOURCES.json, with {file, source_url, licence, author, note, kind} and, for a
Creative Commons licence, licence_url. Only the licences in OPEN are accepted. Files are WebP or PNG (photos) or SVG
(category glyphs), each at most 60 KB.

Usage: uv run python tools/hx_images.py [--check | --add-private DIR]
  (no flag)          the coverage report: models with an image
  --check            fail on any file not in the manifest, entry without its file, bad format or size, missing
                     field, or licence that isn't open
  --add-private DIR  add DIR's pictures (with their own SOURCES.json) to this copy of the site, for a build that
                     isn't shared: tools/image.sh does it in a temporary copy, so they can't be committed by accident
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
IMG = ROOT / "web" / "img" / "hx"
MANIFEST = IMG / "SOURCES.json"
MODELS = ROOT / "src" / "sweetspot" / "data" / "hxone_models.json"
HX1B = ROOT / "tests" / "fixtures" / "hxone" / "HX One.hx1b"
MAX_BYTES = 60 * 1024
FIELDS = ("file", "source_url", "licence", "author", "note", "kind")
CC = "https://creativecommons.org/licenses/"
OPEN = {"Original work for Sweetspot": None, "Public domain": None, "CC0": None,
        **{f"CC {k.upper()} {v}": f"{CC}{k}/{v}/" for k in ("by", "by-sa") for v in ("2.0", "3.0", "4.0")}}
NAME = re.compile(r"[a-z0-9][a-z0-9-]*\.(webp|png|svg)")
SVG_UNSAFE = re.compile(r"<script|\son[a-z]+\s*=|href\s*=|<foreignObject|url\(|@import", re.IGNORECASE)


def manifest() -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = json.loads(MANIFEST.read_text(encoding="utf-8"))
    return entries


def kind_of(data: bytes) -> str | None:
    """The file's real format, from its bytes."""
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data.lstrip()[:4] == b"<svg":
        return "svg"
    return None


def problems() -> list[str]:
    out: list[str] = []
    entries = manifest()
    listed = [e.get("file") for e in entries]
    files = sorted(p.name for p in IMG.iterdir() if p.name != MANIFEST.name)
    if len(set(listed)) != len(listed):
        out.append("a file is listed twice in SOURCES.json")
    out += [f"{f}: not in SOURCES.json" for f in files if f not in listed]
    for e in entries:
        f = e.get("file", "?")
        missing = [k for k in FIELDS if k not in e]
        if missing:
            out.append(f"{f}: SOURCES.json entry lacks {', '.join(missing)}")
        if e.get("licence") not in OPEN:
            out.append(f"{f}: {e.get('licence')!r} is not an open licence")
        elif e.get("licence_url") != OPEN[e["licence"]]:
            out.append(f"{f}: licence_url isn't that of {e['licence']}")
        path = IMG / f
        if not path.is_file():
            out.append(f"{f}: listed in SOURCES.json but missing")
            continue
        if not NAME.fullmatch(f):
            out.append(f"{f}: name must be lowercase-kebab .webp, .png or .svg")
        data = path.read_bytes()
        if len(data) > MAX_BYTES:
            out.append(f"{f}: {len(data)} bytes, over {MAX_BYTES}")
        real = kind_of(data)
        if real != path.suffix[1:]:
            out.append(f"{f}: its bytes are {real or 'no known format'}, not {path.suffix[1:]}")
        if real == "svg" and SVG_UNSAFE.search(data.decode("utf-8", "replace")):
            out.append(f"{f}: SVG with script, handlers or references")
    return out


def preset_models() -> list[str | None]:
    """The model of each of the owner's 128 presets (None: unknown)."""
    sys.path.insert(0, str(ROOT / "src"))
    from sweetspot.hxone import hx1b, record
    from sweetspot.hxone.models import Models

    m = Models.load()
    presets, _ = hx1b.read(HX1B.read_bytes())
    return [v.model if v else None for v in (m.variant_for(record.parse(b).pair) for b in presets)]


def coverage() -> None:
    models = json.loads(MODELS.read_text(encoding="utf-8"))["models"]
    entries = {e["file"]: e for e in manifest()}
    with_image = {n: m["image"] for n, m in models.items() if "image" in m}
    slots = preset_models()
    presets_hx1b = {s for s in slots if s}
    covered = [s for s in slots if s in with_image]
    photos = [s for s in covered if entries[with_image[s]].get("kind") == "photo"]
    total = sum((IMG / f).stat().st_size for f in entries)
    print(f"{len(entries)} files, {total:,} bytes")
    print(f"models with an image: {len(with_image)} of {len(models)} "
          f"({sum(1 for f in with_image.values() if entries[f].get('kind') == 'photo')} with a photo)")
    print(f"the owner's presets with an image: {len(covered)} of 128 ({len(photos)} with a photo); "
          f"their models: {len(presets_hx1b & set(with_image))} of {len(presets_hx1b)}")
    lacking = sorted(n for n in presets_hx1b - set(with_image) if "Line 6 Original" not in models[n]["based_on"])
    print("owner's models based on a real unit, with no image: " + (", ".join(lacking) or "none"))
    for n in sorted(with_image):
        print(f"  {n}: {with_image[n]}")


def add_private(folder: Path) -> int:
    """Adds a folder of pictures with its own SOURCES.json to this copy of the site and regenerates the model data;
    returns how many. For a site whose owner may show pictures that can't be shared (tools/image.sh)."""
    extra: list[dict[str, Any]] = json.loads((folder / MANIFEST.name).read_text(encoding="utf-8"))
    entries = manifest()
    clash = {e["file"] for e in entries} & {e["file"] for e in extra}
    if clash:
        raise SystemExit(f"already in web/img/hx: {', '.join(sorted(clash))}")
    for e in extra:
        if not NAME.fullmatch(e["file"]):
            raise SystemExit(f"{e['file']}: name must be lowercase-kebab .webp, .png or .svg")
        shutil.copyfile(folder / e["file"], IMG / e["file"])
        entries.append({**e, "private": True})
    MANIFEST.write_text("[\n" + ",\n".join(json.dumps(e, ensure_ascii=False) for e in entries) + "\n]\n", encoding="utf-8")
    subprocess.run([sys.executable, str(ROOT / "tools" / "gen_hx_models.py")], check=True)
    return len(extra)


def main() -> int:
    if "--add-private" in sys.argv:
        print(f"added {add_private(Path(sys.argv[sys.argv.index('--add-private') + 1]))} private pictures")
        return 0
    found = problems()
    for p in found:
        print(p)
    if "--check" in sys.argv:
        if not found:
            print(f"web/img/hx: {len(manifest())} files, all listed, within limits")
        return 1 if found else 0
    coverage()
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
