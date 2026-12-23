"""Static checks over src/sweetspot (design ADR-H3, contract C3): one send to a port, in wire.Wire.send,
right after the injected guard's check."""

import re
from pathlib import Path

PKG = Path(__file__).resolve().parent.parent / "src" / "sweetspot"
SOURCES = {p.relative_to(PKG).as_posix(): p.read_text(encoding="utf-8") for p in sorted(PKG.rglob("*.py"))}


def hits(pattern: str) -> list[tuple[str, int, str]]:
    rx = re.compile(pattern)
    return [(name, i, line) for name, text in SOURCES.items()
            for i, line in enumerate(text.splitlines(), 1) if rx.search(line)]


def test_the_scan_sees_the_package():
    assert {"wire.py", "device.py", "guard.py"} <= set(SOURCES)


def test_exactly_one_out_send_in_wire_py_after_the_guard_check():
    sends = hits(r"_out\.send\(")
    assert [(n, s.strip()) for n, _, s in sends] == [("wire.py", "self._out.send(mido.Message.from_bytes(list(raw)))")]
    _, line, _ = sends[0]
    lines = SOURCES["wire.py"].splitlines()
    starts = [i for i, s in enumerate(lines[:line], 1) if re.match(r"\s{4}def send\(self, raw: bytes, cap: object = None\) -> None:", s)]
    assert starts, "the send is inside Wire.send(raw, cap=None)"
    body = [s for s in lines[starts[-1] : line - 1] if s.strip() and not s.strip().startswith(('"""', "#"))]
    assert [s.strip() for s in body] == ["self._guard.check(raw, cap)"], "the guard's check is the only statement before the send"


def test_no_other_send_on_a_port_or_output():
    others = [(n, i, s.strip()) for n, i, s in hits(r"\.\s*send\s*\(")
              for m in re.finditer(r"([A-Za-z_]\w*)\s*\.\s*send\s*\(", s)
              if m.group(1).lower().endswith(("out", "port")) and not (n == "wire.py" and m.group(1) == "_out")]
    assert others == []
