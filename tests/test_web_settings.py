"""Pedal settings in the app's worker (docs/settings AC2-AC6)."""

import pytest
from fake import FakePedal
from test_web_worker import Harness

from sweetspot import codec
from sweetspot.device import v5

Z = codec.HEADER


def notice(sid, v, kind=0x00):
    return Z + bytes([0x64, 0x20, kind, 0x64, sid]) + v5(v) + b"\xf7"


@pytest.fixture
def s(tmp_path):
    hh = Harness(tmp_path, pedal=FakePedal(firmware="1.40"))
    hh("connect")
    yield hh
    hh.close()


def settings_of(h):
    return h("state")["settings"]


def test_settings_unknown_after_connect(s):
    st = s("state")
    assert set(st["settings"].values()) == {None} and st["settings_tracked"] and st["settings_writable"]
    assert set(st["settings_sendable"]) == set(st["settings"])


def test_settings_follow_pedal_notices_without_rereading_the_patch(s):
    s.w._dirty_at = None
    s.w._handle_events([notice(0x0C, 0x0B), notice(0x14, 7), notice(0x0E, 2)])
    assert s.w._dirty_at is None  # settings live outside the patch
    got = settings_of(s)
    assert (got["tuner_pitch"], got["contrast"], got["tuner_flat"]) == (0x0B, 7, 2)
    assert s.pushes[-1]["settings"]["contrast"] == 7


def test_out_of_range_or_malformed_notice_makes_setting_unknown(s):
    s.w._handle_events([notice(0x14, 7)])
    s.w._handle_events([notice(0x14, 13)])
    assert settings_of(s)["contrast"] is None
    s.w._handle_events([notice(0x14, 7), Z + bytes.fromhex("64 20 00 64 14 07 01 00 00 00 f7")])
    assert settings_of(s)["contrast"] is None


def test_set_setting_waits_for_ack_and_records_it(s):
    st = s("set_setting", key="tuner_pitch", value=0x0B)
    assert s.pedal.settings_sent == [(0x0C, 0x0B)] and st["settings"]["tuner_pitch"] == 0x0B


def test_set_setting_same_value_sends_nothing_for_announced_settings(s):
    s("set_setting", key="eco", value=1)
    s("set_setting", key="eco", value=1)
    assert s.pedal.settings_sent == [(0x1E, 1)]


def test_auto_save_always_sent_and_stays_as_set(s):
    s("set_setting", key="auto_save", value=1)
    s("set_setting", key="auto_save", value=1)
    assert s.pedal.settings_sent == [(0x0F, 1), (0x0F, 1)] and settings_of(s)["auto_save"] == 1


def test_same_value_check_sees_pending_notices(s):
    s("set_setting", key="eco", value=1)
    s.pedal.events.append(notice(0x1E, 0))  # owner turned ECO off on the pedal; not yet polled
    s("set_setting", key="eco", value=1)
    assert s.pedal.settings_sent == [(0x1E, 1), (0x1E, 1)] and settings_of(s)["eco"] == 1


def test_settings_apply_in_arrival_order(s):
    """ADR-21: a notice sent before the ack must not overwrite the acknowledged value."""
    s.pedal.before_ack = [notice(0x0C, 0x0C)]
    st = s("set_setting", key="tuner_pitch", value=0x0B)
    assert st["settings"]["tuner_pitch"] == 0x0B


def test_set_setting_timeout_makes_unknown(s):
    s("set_setting", key="contrast", value=7)
    s.pedal.setting_reply = "none"
    msg = s.fails("set_setting", "protocol", key="contrast", value=8)
    assert "may or may not have changed" in msg and settings_of(s)["contrast"] is None


def test_set_setting_mismatch_shows_pedal_value(s):
    s.pedal.setting_reply = 0
    msg = s.fails("set_setting", "protocol", key="preselect", value=1)
    assert msg == "The pedal set PRESELECT to OFF instead." and settings_of(s)["preselect"] == 0


def test_set_setting_out_of_range_mismatch_uses_timeout_wording(s):
    s.pedal.setting_reply = 40
    msg = s.fails("set_setting", "protocol", key="contrast", value=3)
    assert "may or may not have changed" in msg and settings_of(s)["contrast"] is None


def test_late_ack_from_earlier_send_ends_on_the_truth(s):
    s.pedal.setting_reply = "none"
    s.fails("set_setting", "protocol", key="eco", value=0)
    s.pedal.setting_reply = "ack"
    s.pedal.before_ack = [notice(0x1E, 0, kind=0x01)]  # the late ack of the first send
    msg = s.fails("set_setting", "protocol", key="eco", value=1)  # the late ack answers this send first
    assert msg == "The pedal set ECO MODE to OFF instead." and settings_of(s)["eco"] == 0  # what it said
    s.w._handle_events([notice(0x1E, 1, kind=0x01)])  # then the real ack arrives
    assert settings_of(s)["eco"] == 1


def test_oserror_after_send_makes_unknown(s, monkeypatch):
    s("set_setting", key="eco", value=1)

    def boom(sid, value):
        raise OSError("port write failed")
    monkeypatch.setattr(s.pedal, "set_setting", boom)
    s.fails("set_setting", "op", key="eco", value=0)
    assert settings_of(s)["eco"] is None


def test_set_setting_validation(s):
    for key, value in (("nope", 0), ("contrast", 13), ("contrast", -1), ("eco", True), ("eco", "1"), (3, 0)):
        s.fails("set_setting", "usage", key=key, value=value)
    assert not getattr(s.pedal, "settings_sent", [])


def test_unplug_mid_send_is_a_lost_connection(s):
    s("set_setting", key="eco", value=1)
    s.pedal.setting_reply = "none"
    s.pedal.present = False
    s.fails("set_setting", "notfound", key="eco", value=0)
    st = s("state")
    assert st["status"] == "not_found" and set(st["settings"].values()) == {None}


def test_settings_reset_on_reconnect(s):
    s("set_setting", key="eco", value=0)
    s("connect")
    assert set(settings_of(s).values()) == {None}


@pytest.mark.parametrize("firmware", ["1.10", "1.30"])
def test_settings_read_only_off_140(tmp_path, firmware):
    h = Harness(tmp_path, pedal=FakePedal(firmware=firmware), allow_untested_firmware=True)
    try:
        h("connect")
        st = h("state")
        assert not st["settings_tracked"] and not st["settings_writable"]
        h.fails("set_setting", "usage", key="eco", value=1)
        h.w._dirty_at = None
        h.w._handle_events([notice(0x14, 7)])
        assert settings_of(h)["contrast"] is None and h.w._dirty_at is not None  # today's handling
    finally:
        h.close()


def test_other_model_cannot_set_settings(tmp_path):
    h = Harness(tmp_path, pedal=FakePedal(model="MS-70CDR", firmware="1.40"))
    try:
        h("connect")
        h.fails("set_setting", "usage", key="eco", value=1)
    finally:
        h.close()


def test_ack_with_high_bytes_makes_unknown(s):
    s("set_setting", key="contrast", value=7)
    s.pedal.setting_reply = "highbytes"
    msg = s.fails("set_setting", "protocol", key="contrast", value=8)
    assert "may or may not have changed" in msg and settings_of(s)["contrast"] is None


def test_non_sendable_setting_is_refused(s, monkeypatch):
    import dataclasses

    from sweetspot import settings as ps
    off = dataclasses.replace(ps.BY_KEY["eco"], sendable=False)
    monkeypatch.setitem(ps.BY_KEY, "eco", off)
    monkeypatch.setattr(ps, "SETTINGS", tuple(off if x.key == "eco" else x for x in ps.SETTINGS))
    assert "eco" not in s("state")["settings_sendable"]
    s.fails("set_setting", "usage", key="eco", value=1)
    assert not getattr(s.pedal, "settings_sent", [])


def test_unexpected_error_after_send_makes_unknown(s, monkeypatch):
    s("set_setting", key="eco", value=1)

    def boom(sid, value):
        raise ValueError("bad MIDI data")
    monkeypatch.setattr(s.pedal, "set_setting", boom)
    s.fails("set_setting", "usage", key="eco", value=0)
    assert settings_of(s)["eco"] is None


def test_timeout_after_an_older_notice_stays_unknown(s):
    """A notice that arrived before a lost ack must not stand in for the unknown result."""
    s.pedal.before_ack = [notice(0x14, 3)]
    s.pedal.setting_reply = "none"
    s.fails("set_setting", "protocol", key="contrast", value=8)
    assert settings_of(s)["contrast"] is None


def test_malformed_ack_after_a_notice_stays_unknown(s):
    s.pedal.before_ack = [notice(0x14, 3), Z + bytes.fromhex("64 20 01 64 14 08 00 00 00 00 00 f7")]
    msg = s.fails("set_setting", "protocol", key="contrast", value=8)
    assert "may or may not have changed" in msg and settings_of(s)["contrast"] is None
