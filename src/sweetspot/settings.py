"""The pedal's tuner and system settings that Sweetspot may read from notifications and set
(each one proven on the owner's MS-50G+, firmware 1.40)."""

from __future__ import annotations

from dataclasses import dataclass

from . import codec

PROVEN_FIRMWARE = "1.40"  # every setting below was proven on this firmware only (discovery.md)
TUNER_TYPES = ("CHROMATIC", "GUITAR", "OPEN A", "OPEN D", "OPEN E", "OPEN G", "DADGAD")


@dataclass(frozen=True)
class Setting:
    key: str
    sid: int  # the id in `64 20 00 64 <sid> <v>`
    label: str
    max: int  # values are 0..max
    announced: bool  # does the pedal send a notification when it changes on the pedal?
    labels: tuple[str, ...] | None = None
    sendable: bool = True  # False disables sending (guard, worker, UI) if an AC7 step fails on the pedal


SETTINGS: tuple[Setting, ...] = (
    Setting("tuner_pitch", 0x0C, "Reference pitch", 20, True),  # 430 + v Hz (manual p. 50; 0A = 440 observed)
    Setting("tuner_type", 0x0D, "Tuner type", 6, True, TUNER_TYPES),
    Setting("tuner_flat", 0x0E, "Flat tuning", 3, True, ("none", "b1", "b2", "b3")),
    Setting("tuner_output", 0x10, "While tuning", 1, True, ("BYPASS", "MUTE")),
    Setting("preselect", 0x1F, "PRESELECT", 1, True, ("OFF", "ON")),
    Setting("contrast", 0x14, "Contrast", 12, True),  # the pedal shows v + 1 (1-13)
    Setting("eco", 0x1E, "ECO MODE", 1, True, ("OFF", "ON")),
    Setting("auto_save", 0x0F, "AUTO SAVE", 1, False, ("OFF", "ON")),  # never announced (experiment 3)
)
BY_SID = {s.sid: s for s in SETTINGS}
BY_KEY = {s.key: s for s in SETTINGS}


def display(s: Setting, v: int) -> str:
    if s.key == "tuner_pitch":
        return f"{430 + v} Hz"
    if s.key == "contrast":
        return str(v + 1)
    return s.labels[v] if s.labels and 0 <= v < len(s.labels) else str(v)


def _shape(raw: bytes) -> Setting | None:
    z = codec.HEADER
    if len(raw) != len(z) + 11 or not raw.startswith(z) or raw[-1] != 0xF7:
        return None
    cmd = raw[len(z):]
    if cmd[0:2] != b"\x64\x20" or cmd[2] not in (0x00, 0x01) or cmd[3] != 0x64:
        return None
    return BY_SID.get(cmd[4])


def notice_sid(raw: bytes) -> Setting | None:
    """The setting a notice or acknowledgement is about, whatever its value bytes (design: an
    out-of-range or malformed value makes that setting unknown)."""
    return _shape(raw)


def parse_notice(raw: bytes) -> tuple[Setting, int] | None:
    """A change notification (`64 20 00 64 <sid> <v> 00 00 00 00`) or acknowledgement (`64 20 01 64 …`)
    for one of SETTINGS, with an in-range value; else None."""
    s = _shape(raw)
    cmd = raw[len(codec.HEADER):]
    if s is None or cmd[6:10] != b"\0\0\0\0":
        return None
    v = cmd[5]
    return (s, v) if 0 <= v <= s.max else None
