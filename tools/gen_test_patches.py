#!/usr/bin/env python3
"""Write the invented test patches to tests/fixtures/ (tests/patch_factory.py). `--check`: fail if they differ."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "src"), str(ROOT / "tests")]

import patch_factory

FIX = ROOT / "tests" / "fixtures"


def main() -> int:
    files = {**patch_factory.zoom_files(), **patch_factory.hx_files()}
    extra = [p for p in (FIX / "corpus").glob("*.bin") if f"corpus/{p.name}" not in files]
    if "--check" in sys.argv:
        stale = [f for f, data in files.items() if not (FIX / f).is_file() or (FIX / f).read_bytes() != data]
        for f in [*stale, *(f"corpus/{p.name}" for p in extra)]:
            print(f"stale test patch (run tools/gen_test_patches.py): {f}")
        return 1 if stale or extra else 0
    (FIX / "corpus").mkdir(parents=True, exist_ok=True)
    for p in extra:
        p.unlink()
    for f, data in files.items():
        (FIX / f).write_bytes(data)
    print(f"wrote {len(files)} files to tests/fixtures/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
