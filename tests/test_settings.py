"""Pedal settings (docs/settings): the table, notice parsing and the guard (spec AC6)."""

import pytest

from sweetspot import codec, guard, settings
from sweetspot.device import v5

Z = codec.HEADER


def msg(sid, v, kind=0x00):
    return Z + bytes([0x64, 0x20, kind, 0x64, sid]) + v5(v) + b"\xf7"


def test_table_matches_the_discovery():
    assert {s.key: (s.sid, s.max, s.announced) for s in settings.SETTINGS} == {
        "tuner_pitch": (0x0C, 20, True), "tuner_type": (0x0D, 6, True), "tuner_flat": (0x0E, 3, True),
        "tuner_output": (0x10, 1, True), "preselect": (0x1F, 1, True), "contrast": (0x14, 12, True),
        "eco": (0x1E, 1, True), "auto_save": (0x0F, 1, False)}
    d = settings.display
    assert d(settings.BY_KEY["tuner_pitch"], 0x0A) == "440 Hz" and d(settings.BY_KEY["contrast"], 7) == "8"
    assert d(settings.BY_KEY["tuner_type"], 6) == "DADGAD" and d(settings.BY_KEY["tuner_output"], 1) == "MUTE"


def test_parse_notice_reads_notices_and_acks_seen_on_the_pedal():
    # bytes as captured from the owner's pedal (discovery experiments 1 and 2)
    n = bytes.fromhex("f0 52 00 6e 64 20 00 64 0c 0b 00 00 00 00 f7")
    a = bytes.fromhex("f0 52 00 6e 64 20 01 64 14 07 00 00 00 00 f7")
    assert settings.parse_notice(n) == (settings.BY_KEY["tuner_pitch"], 0x0B)
    assert settings.parse_notice(a) == (settings.BY_KEY["contrast"], 7)
    assert settings.parse_notice(msg(0x02, 120)) is None  # tempo is not a setting
    assert settings.parse_notice(msg(0x14, 13)) is None  # out of range
    assert settings.parse_notice(Z + b"\x64\x0b\xf7") is None
    assert settings.parse_notice(msg(0x0C, 5)[:-2] + b"\xf7") is None  # truncated


def test_guard_allows_only_proven_settings_in_range():
    """AC6: each proven id allows 0..max and refuses max+1; unknown system ids stay refused."""
    assert guard.SYSTEM_SETTINGS == {s.sid: s.max for s in settings.SETTINGS}
    for s in settings.SETTINGS:
        guard.check(msg(s.sid, 0))
        guard.check(msg(s.sid, s.max))
        with pytest.raises(guard.UnsafeMessage):
            guard.check(msg(s.sid, s.max + 1))
    for sid in (0x00, 0x09, 0x0B, 0x11, 0x12, 0x13, 0x28, 0x39, 0x42, 0x47, 0x6E, 0x7F):
        with pytest.raises(guard.UnsafeMessage):
            guard.check(msg(sid, 0))
    guard.check(msg(0x02, 120))  # tempo still allowed
    with pytest.raises(guard.UnsafeMessage):
        guard.check(msg(0x0C, 1, kind=0x01))  # acks are pedal-to-host only


def test_notice_sid_ignores_the_value_bytes():
    assert settings.notice_sid(msg(0x14, 13)) is settings.BY_KEY["contrast"]  # out of range: still that setting
    assert settings.notice_sid(Z + bytes.fromhex("64 20 00 64 14 01 01 00 00 00 f7")) is settings.BY_KEY["contrast"]
    assert settings.parse_notice(Z + bytes.fromhex("64 20 00 64 14 01 01 00 00 00 f7")) is None
    assert settings.notice_sid(msg(0x02, 120)) is None


def test_guard_skips_settings_that_are_not_sendable(monkeypatch):
    import dataclasses
    off = tuple(dataclasses.replace(s, sendable=False) if s.key == "eco" else s for s in settings.SETTINGS)
    monkeypatch.setattr(settings, "SETTINGS", off)
    monkeypatch.setattr(guard, "SYSTEM_SETTINGS", {})
    guard._load_settings()
    assert 0x1E not in guard.SYSTEM_SETTINGS and 0x14 in guard.SYSTEM_SETTINGS
    with pytest.raises(guard.UnsafeMessage):
        guard.check(msg(0x1E, 0))


def test_guard_refuses_settings_with_high_value_bytes():
    for s in settings.SETTINGS:
        with pytest.raises(guard.UnsafeMessage):
            guard.check(Z + bytes([0x64, 0x20, 0x00, 0x64, s.sid, 0, 1, 0, 0, 0]) + b"\xf7")  # v5(128)
