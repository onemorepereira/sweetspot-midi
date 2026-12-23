"""The HX One guard (docs/hxone spec AC6, design ADR-H3, ADR-H4, contract C4)."""

import json
import subprocess
import sys
from pathlib import Path

import hx_guard_corpus
import pytest

from sweetspot import guard as zoom_guard
from sweetspot.hxone import codec, guard

ROOT = Path(__file__).resolve().parent.parent
VECTORS = ROOT / "tests" / "vectors" / "hx_guard.json"
ALLOWED_CLASSES = {"cc", "request", "request-any-seq", "write"}


@pytest.fixture(autouse=True)
def channel_one():
    guard.set_channel(1)
    yield
    guard.set_channel(1)


def corpus() -> list[dict]:
    return json.loads(VECTORS.read_text())["cases"]


def decide(raw: bytes, cap: object = None) -> bool:
    try:
        guard.check(raw, cap)
        return True
    except guard.UnsafeMessage:
        return False


def test_corpus_is_fresh():
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "gen_vectors.py"), "--hx", "--check"], check=False,
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr


def test_corpus_size_and_coverage():
    cases = corpus()
    assert len(cases) >= 300
    classes = {c["class"] for c in cases}
    assert set(hx_guard_corpus.REFUSED_CLASSES) <= classes
    for cls in hx_guard_corpus.REFUSED_CLASSES:
        assert not any(c["allowed"] for c in cases if c["class"] == cls), cls
    for cls in ALLOWED_CLASSES:
        assert all(c["allowed"] for c in cases if c["class"] == cls), cls
    captured = {c["msg"] for c in cases if c["class"] == "captured"}
    assert captured == {r.hex() for r in hx_guard_corpus.captured()}  # every captured request


def test_corpus_replays_with_the_same_decisions():
    tok = guard._token_for_tests()
    for c in corpus():
        guard.set_channel(c["channel"])
        cap = tok if c["cap"] == "write" else (object() if c["cap"] == "wrong" else None)
        assert decide(bytes.fromhex(c["msg"]), cap) is c["allowed"], c


def test_captured_requests_are_allowed_except_the_unlisted_ones():
    """Every captured request passes, except command 12 (not in the spec table) and the Paste-form write
    (`D 5A8`, last chunk 0A/07), which the table replaced by the Restore form."""
    tok = guard._token_for_tests()
    refused = []
    for raw in hx_guard_corpus.captured():
        if not decide(raw, tok):
            m = codec.parse(raw)
            assert m is not None
            refused.append((codec.words(m.payload)[0], m.fa, m.fb))
    assert sorted(set(refused)) == [(0x0, 0x0A, 0x07), (0xD, 0x01, 0x0B), (0x12, 0x00, 0x0B)]


def test_write_shapes_need_the_registered_token():
    tok = guard._token_for_tests()
    body = codec.to_words(0, 1, 0) + bytes(1427) + b"\x00"
    for raw in codec.write_messages("preset", 5, body, (0, 1)):
        assert decide(raw, tok)
        assert not decide(raw)  # a write given to check without the token
        assert not decide(raw, object())
        with pytest.raises(guard.UnsafeMessage, match="without the write capability"):
            guard.check(raw)


def test_register_write_only_once():
    guard._token_for_tests()
    with pytest.raises(RuntimeError):
        guard.register_write()


def test_set_channel_moves_the_cc_allowlist():
    assert decide(bytes([0xB0, 3, 64]))
    guard.set_channel(10)
    assert guard.channel() == 10
    assert not decide(bytes([0xB0, 3, 64]))
    assert decide(bytes([0xB9, 3, 64]))
    assert decide(bytes([0xB9, 93, 127]))
    for bad in (0, 17, "1", 1.0, True):
        with pytest.raises(ValueError):
            guard.set_channel(bad)  # type: ignore[arg-type]
    assert guard.channel() == 10


def test_refusal_names_the_first_16_bytes_and_the_reason():
    raw = codec.frame(1, 0, 0, 0, 0x0B, codec.to_words(0xC, 4, 129))
    with pytest.raises(guard.UnsafeMessage) as e:
        guard.check(raw)
    assert raw[:16].hex(" ") in str(e.value)
    assert "not on the allowlist" in str(e.value)
    assert isinstance(e.value, zoom_guard.UnsafeMessage)  # one refusal handler covers both devices
