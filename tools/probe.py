"""Send one SysEx (hex) through the guarded Pedal and print every reply for a while.

Usage: uv run python tools/probe.py "F0 52 00 6E 44 F7" [seconds]
Messages not on the allowlist (sweetspot.guard) are refused, so this can't send destructive opcodes.
"""

import sys
import time

from sweetspot.device import Pedal


def main() -> None:
    raw = bytes.fromhex(sys.argv[1].replace(" ", ""))
    if raw[:5] == bytes.fromhex("F052006E45"):
        sys.exit("probe refuses slot uploads (45): they write flash. Use `sweetspot write`, which backs up first.")
    wait = float(sys.argv[2]) if len(sys.argv) > 2 else 1.5
    with Pedal() as p:
        p.send(raw)
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            for raw in p.drain():
                print(raw.hex(" ").upper())
            time.sleep(0.01)


if __name__ == "__main__":
    main()
