"""Default-deny allowlist for every message sent to the HX One (docs/hxone spec AC6, design ADR-H3,
ADR-H4, contract C4).

``check(raw, cap=None)`` allows only:

- the Identity Request ``F0 7E 7F 06 01 F7``;
- the spec table's ping, count, state query, read name, read record and select messages, exactly as framed,
  with any seq 0-127;
- the spec table's write messages (a preset or the globals: announcement and chunks, at their exact lengths),
  and only when ``cap`` is the token registered by ``sweetspot.hxone.ops``;
- CC1 and CC2 = 127, CC3 0-127, CC4 0 or 127, CC5 0-2 and CC93 = 127, on the MIDI channel set with
  ``set_channel`` (1-16, default 1).

Everything else raises ``UnsafeMessage``, whose text holds the first 16 bytes and the reason.
"""

from __future__ import annotations

from types import MappingProxyType

from sweetspot import guard as _zoom_guard
from sweetspot.hxone import codec

IDENTITY_REQUEST = bytes([0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7])

# (ch values, flags, command words) of each request, as captured (spec "Notation and protocol facts").
_PING = (0x1, 0, 0)
_COUNT = (0x5, 0, 0)
_STATE = (0xD, 4, 0)
_STATE_TYPE = 0x1E
_NAME, _RECORD, _SELECT = 0x6, 0xC, 0xE
_ARG_REQUEST = (0x00, 0x0B)
_PLAIN_REQUEST = (0x00, 0x07)
_STATE_TYPE_FLAGS = (0x00, 0x03)
_MAX_N = MappingProxyType({_NAME: 127, _RECORD: 128, _SELECT: 127})

# Write shapes (spec table, corrected in Build task 2): payload lengths unpacked, including the zero padding.
_PRESET_SENT = codec.PRESET_BODY - 1  # 1,439 body bytes are sent
_PRESET_ANNOUNCE_WORDS = (0xD, _PRESET_SENT + 8, None, _PRESET_SENT)  # None: the slot, 0-127
_PRESET_HEAD = codec.to_words(0, 1, 0)  # body bytes 0-11, the same in every preset
_PRESET_CHUNKS = 7  # 0-5 full (210 bytes), 6 the rest
_PRESET_LAST_LEN = _PRESET_SENT - 12 - 6 * codec.WRITE_CHUNK  # 167
_GLOBALS_SENT = codec.GLOBALS_BODY - 1  # 283
_GLOBALS_ANNOUNCE = codec.to_words(0xD, _GLOBALS_SENT + 8, codec.GLOBALS_SLOT, _GLOBALS_SENT, 0)
_GLOBALS_LAST_LEN = _GLOBALS_SENT - codec.WRITE_CHUNK  # 73

# CCs (spec AC6): number -> allowed values.
_CCS = MappingProxyType({
    1: frozenset({127}),
    2: frozenset({127}),
    3: frozenset(range(128)),
    4: frozenset({0, 127}),
    5: frozenset({0, 1, 2}),
    93: frozenset({127}),
})

_channel = 1  # the app's MIDI channel setting, 1-16
_token: object | None = None  # the write capability, registered once by sweetspot.hxone.ops


class UnsafeMessage(_zoom_guard.UnsafeMessage):
    """An HX One message the guard refused (so a handler for the Zoom guard's refusals catches it too)."""


class _Token:
    __slots__ = ()

    def __repr__(self) -> str:
        return "<hxone write capability>"


def register_write() -> object:
    """Create the write capability. Called once, by ``sweetspot.hxone.ops`` at import time; a second call raises."""
    global _token
    if _token is not None:
        raise RuntimeError("the HX One write capability is already registered")
    _token = _Token()
    return _token


def _token_for_tests() -> object:
    """The registered token, for tests only (a static test keeps callers under tests/)."""
    if _token is None:
        import sweetspot.hxone.ops  # noqa: F401  (registers the token at import)
    assert _token is not None
    return _token


def set_channel(n: int) -> None:
    """The MIDI channel (1-16) the CCs are allowed on: the app's setting, set on connect and on every change."""
    global _channel
    if type(n) is not int or not 1 <= n <= 16:
        raise ValueError("the MIDI channel is 1-16")
    _channel = n


def channel() -> int:
    return _channel


def _refuse(raw: bytes, reason: str) -> UnsafeMessage:
    return UnsafeMessage(f"{reason}: {raw[:16].hex(' ')}")


def _write_shape(m: codec.Msg) -> str | None:
    """The name of the write message ``m`` is, or None if it isn't exactly one of the table's."""
    if m.ch != 1:
        return None
    flags = (m.fa, m.fb)
    p = m.payload
    if m.chunk == 0 and flags == codec.PRESET_ANNOUNCE and len(p) == 28:
        w = codec.words(p[:16])
        if (w[0], w[1], w[3]) == (0xD, _PRESET_SENT + 8, _PRESET_SENT) and w[2] <= 127 and p[16:] == _PRESET_HEAD:
            return "preset announcement"
        return None
    if m.chunk == 0 and flags == codec.GLOBALS_ANNOUNCE and p == _GLOBALS_ANNOUNCE + bytes(1):
        return "globals announcement"
    if flags == codec.PRESET_CHUNK and m.chunk <= _PRESET_CHUNKS - 2 and len(p) == codec.WRITE_CHUNK:
        return "write chunk"  # a preset's chunks 0-5, or the globals' chunk 0: the same shape
    if flags == codec.PRESET_LAST and m.chunk == _PRESET_CHUNKS - 1 and len(p) == _PRESET_LAST_LEN + 1 \
            and p[-1] == 0:
        return "preset last chunk"
    if flags == codec.GLOBALS_LAST and m.chunk == 1 and len(p) == _GLOBALS_LAST_LEN + 4 and p[-4:] == bytes(4):
        return "globals last chunk"
    return None


def _request_ok(m: codec.Msg) -> bool:
    if m.chunk != 0:
        return False
    flags, p = (m.fa, m.fb), m.payload
    if flags == _STATE_TYPE_FLAGS:
        return m.ch == 0 and p == codec.to_words(_STATE_TYPE) + bytes(3)
    if len(p) != 14 or p[12:] != b"\x00\x00":
        return False
    w = tuple(codec.words(p))
    if flags == _PLAIN_REQUEST:
        return (w == _PING and m.ch in (0, 1)) or (w == _COUNT and m.ch == 1) or (w == _STATE and m.ch == 0)
    if flags == _ARG_REQUEST and m.ch == 1 and w[0] in _MAX_N and w[1] == 4:
        return w[2] <= _MAX_N[w[0]]
    return False


def check(raw: bytes, cap: object = None) -> None:
    """Raise UnsafeMessage unless ``raw`` is on the allowlist (spec AC6). Write shapes need ``cap``, the token."""
    raw = bytes(raw)
    if not raw:
        raise UnsafeMessage("empty message")
    status = raw[0]
    if status != 0xF0:
        if len(raw) == 3 and status == 0xB0 | (_channel - 1) and raw[1] in _CCS and raw[2] in _CCS[raw[1]]:
            return
        if len(raw) == 3 and status & 0xF0 == 0xB0:
            raise _refuse(raw, f"CC{raw[1]} = {raw[2]} on channel {(status & 0x0F) + 1} is not allowed")
        raise _refuse(raw, "channel and system messages other than the listed CCs are not allowed")
    if raw == IDENTITY_REQUEST:
        return
    if not raw.startswith(codec.HEADER):
        raise _refuse(raw, "not an allowed HX One message")
    m = codec.parse(raw)
    if m is None or codec.frame(m.ch, m.seq, m.chunk, m.fa, m.fb, m.payload) != raw:
        raise _refuse(raw, "malformed Line 6 message")
    if _request_ok(m):
        return
    shape = _write_shape(m)
    if shape is not None:
        if cap is not None and cap is _token:
            return
        raise _refuse(raw, f"{shape} without the write capability")
    raise _refuse(raw, "Line 6 command not on the allowlist")
