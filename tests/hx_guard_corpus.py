"""The HX One guard corpus (docs/hxone spec AC6, design ADR-H4): every captured request, plus allowed and
refused examples of each AC6 class. `tools/gen_vectors.py --hx` writes it to tests/vectors/hx_guard.json with the
Python guard's decision on each; tests/test_hx_guard.py (and the JS port's tests) replay it.

Each case: {"msg": hex, "cap": "write" | "wrong" | null, "channel": 1-16, "class": str, "allowed": bool}.
"write" means the registered write capability, "wrong" any other object.
"""

from __future__ import annotations

from hx_fixtures import CAPTURES, capture

from sweetspot.hxone import codec, guard

W = codec.to_words
REFUSED_CLASSES = (
    "write-without-token", "write-wrong-token", "write-bad-shape", "n-out-of-range", "d-other-length",
    "unlisted-command", "unlisted-flags", "image-info", "malformed", "other-cc", "cc-other-channel",
    "program-change", "note-on", "clock", "other-sysex", "other-channel-message", "empty",
)


def token() -> object:
    return guard._token_for_tests()


def _msg(ch: int, seq: int, chunk: int, fa: int, fb: int, payload: bytes) -> bytes:
    return codec.frame(ch, seq, chunk, fa, fb, payload)


def _req(ch: int, flags: tuple[int, int], *ws: int, seq: int = 0) -> bytes:
    return _msg(ch, seq, 0, *flags, W(*ws))


def captured() -> list[bytes]:
    """Every distinct message the Librarian sent in the five captures, in capture order."""
    seen: dict[bytes, None] = {}
    for name in CAPTURES:
        for line in capture(name):
            if line.sent:
                seen.setdefault(line.raw, None)
    return list(seen)


def _writes() -> list[bytes]:
    return [r for r in captured() if (m := codec.parse(r)) is not None
            and (m.fa, m.fb) in (codec.PRESET_ANNOUNCE, codec.PRESET_CHUNK, codec.PRESET_LAST, codec.GLOBALS_ANNOUNCE,
                                 codec.GLOBALS_LAST, (0x0A, 0x07))]


def cases() -> list[tuple[bytes, str | None, int, str]]:
    """(message, cap, channel, class), before the guard's decision."""
    out: list[tuple[bytes, str | None, int, str]] = []
    add = lambda raw, cls, cap=None, channel=1: out.append((bytes(raw), cap, channel, cls))

    writes = set(_writes())
    for raw in captured():
        add(raw, "captured", "write" if raw in writes else None)

    # allowed shapes, any seq
    for seq in range(128):
        add(_req(0, (0, 7), 1, 0, 0, seq=seq), "request-any-seq")
        add(_req(1, (0, 0x0B), 0xC, 4, seq % 129, seq=seq), "request-any-seq")
    for n in (0, 64, 127, 128):
        add(_req(1, (0, 0x0B), 0xC, 4, n), "request")
    for n in (0, 127):
        add(_req(1, (0, 0x0B), 0x6, 4, n), "request")
        add(_req(1, (0, 0x0B), 0xE, 4, n), "request")
    add(_req(1, (0, 7), 5, 0, 0), "request")
    add(_req(0, (0, 7), 0xD, 4, 0, seq=127), "request")
    add(_msg(0, 5, 0, 0, 3, W(0x1E)), "request")

    # writes: our own builds are allowed with the token, refused without it or with another object
    presets_written = [r for r in writes if (m := codec.parse(r)) is not None and (m.fa, m.fb) == codec.PRESET_ANNOUNCE]
    body = bytes(codec.to_words(0, 1, 0)) + bytes(1428)
    for kind, slot, size in (("preset", 0, codec.PRESET_BODY), ("preset", 127, codec.PRESET_BODY),
                             ("globals", 128, codec.GLOBALS_BODY)):
        b = (body if kind == "preset" else bytes(range(256)) + bytes(28))[:size]
        b = b[:-1] + b"\x00"
        for raw in codec.write_messages(kind, slot, b, (5, 6)):  # type: ignore[arg-type]
            add(raw, "write", "write")
            add(raw, "write-without-token")
            add(raw, "write-wrong-token", "wrong")
    for raw in sorted(presets_written)[:8]:
        add(raw, "write-without-token")
        add(raw, "write-wrong-token", "wrong")
    for raw in sorted(writes)[:4]:
        add(raw, "write-without-token")
    # write shapes that aren't the table's, even with the token
    add(_msg(1, 0, 0, *codec.PRESET_ANNOUNCE, W(0xD, 0x5A7, 128, 0x59F) + W(0, 1, 0)), "write-bad-shape", "write")
    add(_msg(1, 0, 0, *codec.PRESET_ANNOUNCE, W(0xD, 0x5A7, 3, 0x59F) + W(0, 2, 0)), "write-bad-shape", "write")
    add(_msg(1, 0, 0, *codec.PRESET_ANNOUNCE, W(0xD, 0x5A8, 3, 0x5A0) + W(0, 1, 0)), "write-bad-shape", "write")
    add(_msg(1, 0, 0, *codec.GLOBALS_ANNOUNCE, W(0xD, 0x123, 0x7F, 0x11B, 0)), "write-bad-shape", "write")
    add(_msg(0, 0, 0, *codec.GLOBALS_ANNOUNCE, W(0xD, 0x123, 0x80, 0x11B, 0)), "write-bad-shape", "write")
    add(_msg(1, 0, 6, *codec.PRESET_CHUNK, bytes(210)), "write-bad-shape", "write")
    add(_msg(1, 0, 0, *codec.PRESET_CHUNK, bytes(203)), "write-bad-shape", "write")
    add(_msg(1, 0, 6, *codec.PRESET_LAST, bytes(161)), "write-bad-shape", "write")
    add(_msg(1, 0, 6, 0x0A, 0x07, bytes(168)), "write-bad-shape", "write")
    add(_msg(1, 0, 2, *codec.GLOBALS_LAST, bytes(73)), "write-bad-shape", "write")
    add(_msg(1, 0, 1, *codec.GLOBALS_LAST, bytes(70)), "write-bad-shape", "write")
    add(_msg(1, 0, 1, *codec.GLOBALS_LAST, bytes(73) + b"\x01"), "write-bad-shape", "write")

    # spec AC6 refused classes
    for cmd, n in ((0xC, 129), (0xC, 0x7FFFFFFF), (0x6, 128), (0x6, 129), (0xE, 128), (0xE, 0xFFFFFFFF)):
        add(_req(1, (0, 0x0B), cmd, 4, n), "n-out-of-range")
    for ws, ch, fl in (((0xD, 4, 0), 1, (0, 7)), ((0xD, 5, 0), 0, (0, 7)), ((0xD, 0, 0), 0, (0, 7)),
                       ((0xD, 4, 1), 0, (0, 7)), ((0xD, 0x5A7, 0), 1, (0, 0x0B)), ((0xD, 0x123, 0x80), 1, (0, 0x0B))):
        add(_req(ch, fl, *ws), "d-other-length")
    for ws, ch in (((0x12, 4, 0), 1), ((0x12, 4, 1), 1), ((0x2, 0, 0), 1), ((0x3, 0, 0), 0), ((0x7, 4, 0), 1),
                   ((0xF, 4, 0), 1), ((0x1, 4, 0), 0), ((0x5, 0, 0), 0), ((0x1E, 0, 0), 1), ((0x1, 0, 1), 0),
                   ((0x13, 4, 0), 1), ((0x4, 4, 0), 1)):
        add(_req(ch, (0, 7) if ws[1] == 0 else (0, 0x0B), *ws), "unlisted-command")
    for ws, ch, fl in (((1, 0, 0), 0, (0, 0x0B)), ((0xC, 4, 1), 1, (0, 7)), ((0xE, 4, 1), 1, (1, 0x0B)),
                       ((5, 0, 0), 1, (0, 3)), ((0xD, 4, 0), 0, (0, 3)), ((6, 4, 1), 1, (2, 0))):
        add(_req(ch, fl, *ws), "unlisted-flags")
    add(_msg(0, 0, 0, 0, 3, W(0x1E, 0)), "unlisted-flags")
    add(_msg(1, 0, 0, 0, 3, W(0x1E)), "unlisted-flags")
    add(_msg(0, 0, 1, 0, 7, W(1, 0, 0)), "unlisted-flags")
    add(_msg(1, 0, 3, 0, 0x0B, W(0xC, 4, 1)), "unlisted-flags")
    add(_msg(1, 0, 0, 0x0F, 0x0F, W(0xC, 4, 1)), "unlisted-flags")
    info = bytes.fromhex("F0 00 01 0C 25 05 06 02") + b"L6ImageType:main\x00L6ImageVersion:3.8.3.0.0\x00\xf7"
    add(info, "image-info")
    add(bytes.fromhex("F0 00 01 0C 25 05 06 02 F7"), "image-info")
    add(bytes.fromhex("F0 00 01 0C 25 05 06 01 F7"), "image-info")
    ping = _req(0, (0, 7), 1, 0, 0)
    add(ping[:-1], "malformed")
    add(ping[:-2] + b"\xf7", "malformed")
    add(ping + b"\x00", "malformed")
    add(ping[:12] + bytes([0x7F]) + ping[13:], "malformed")  # top bits set for bytes that are zero: not canonical
    add(ping[:7] + bytes([2]) + ping[8:], "malformed")  # ch 2: valid framing, not an allowed shape
    add(ping[:7] + bytes([0x80]) + ping[8:], "malformed")
    add(codec.HEADER + b"\xf7", "malformed")
    add(bytes.fromhex("F0 00 01 0C 25 06 4D") + ping[7:], "other-sysex")
    add(bytes.fromhex("F0 00 01 0C 26 05 4D") + ping[7:], "other-sysex")
    add(bytes.fromhex("F0 7E 7F 06 01"), "malformed")
    add(bytes.fromhex("F0 7E 00 06 01 F7"), "other-sysex")
    add(bytes.fromhex("F0 7E 7F 06 01 00 F7"), "other-sysex")
    add(bytes.fromhex("F0 7E 7F 06 02 F7"), "other-sysex")
    add(bytes.fromhex("F0 52 00 6E 44 F7"), "other-sysex")
    add(bytes.fromhex("F0 52 00 6E 64 13 F7"), "other-sysex")
    add(bytes.fromhex("F0 43 10 4C 00 00 7E 00 F7"), "other-sysex")
    add(bytes.fromhex("F0 7F 7F 04 01 00 7F F7"), "other-sysex")
    add(bytes.fromhex("F0 F7"), "other-sysex")

    # CCs (spec AC6): allowed on the app's channel only
    for v in range(128):
        add(bytes([0xB0, 3, v]), "cc")
    for num, v in ((1, 127), (2, 127), (4, 0), (4, 127), (5, 0), (5, 1), (5, 2), (93, 127)):
        add(bytes([0xB0, num, v]), "cc")
        add(bytes([0xB4, num, v]), "cc", channel=5)
        add(bytes([0xBF, num, v]), "cc", channel=16)
        add(bytes([0xB1, num, v]), "cc-other-channel")
        add(bytes([0xB0, num, v]), "cc-other-channel", channel=5)
    for num, v in ((1, 0), (1, 64), (2, 0), (4, 64), (4, 1), (5, 3), (5, 127), (93, 0), (72, 0), (72, 127),
                   (21, 10), (33, 0), (46, 0), (60, 127), (66, 0), (0, 0), (32, 0), (64, 127), (3, 128)):
        add(bytes([0xB0, num, v]), "other-cc")
    add(bytes([0xB0, 3]), "other-cc")
    add(bytes([0xB0, 3, 1, 2]), "other-cc")
    for raw in (b"\xc0\x00", b"\xc0\x7f", b"\xc4\x05"):
        add(raw, "program-change")
    for raw in (b"\x90\x00\x7f", b"\x90\x02\x7f", b"\x80\x00\x00", b"\x91\x01\x40"):
        add(raw, "note-on")
    for raw in (b"\xf8", b"\xfa", b"\xfb", b"\xfc"):
        add(raw, "clock")
    for raw in (b"\xe0\x00\x40", b"\xd0\x10", b"\xa0\x01\x01", b"\xfe", b"\xff", b"\xf2\x00\x00", b"\x03"):
        add(raw, "other-channel-message")
    add(b"", "empty")
    return out


def corpus() -> dict:
    tok = token()
    rows = []
    for raw, cap, channel, cls in cases():
        guard.set_channel(channel)
        try:
            guard.check(raw, tok if cap == "write" else (object() if cap == "wrong" else None))
            allowed = True
        except guard.UnsafeMessage:
            allowed = False
        rows.append({"msg": raw.hex(), "cap": cap, "channel": channel, "class": cls, "allowed": allowed})
    guard.set_channel(1)
    return {"v": 1, "cases": rows}
