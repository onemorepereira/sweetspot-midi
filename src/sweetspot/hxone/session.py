"""A session with the HX One over the Line 6 protocol (docs/hxone spec AC1, AC3-AC5; design ADR-H3, task 7).

``HxSession(wire)`` sends through a ``sweetspot.wire.Wire`` built with the HX One guard, so every message passes
``hxone.guard.check`` first. It runs its own receive loop on the wire's injected clock:

- **ch 1 carries jobs,** one request at a time. The next ch 1 message after a request must be its reply, exactly as
  the spec table says; anything else, or a timeout, raises (``BadReply``, ``PedalTimeout``) and the session sends
  nothing more. Timeouts: 2 s to a reply's first message, 2 s between chunks, 30 s for the globals write's ack.
- **ch 0 is handled apart:** ping replies, state replies and notifications update ``state``; any other ch 0 message
  is ignored and logged. None of it touches a ch 1 job.
- **Sequence counters:** one per channel, from 0, wrapping after 127. The pedal has its own, which goes on across
  connects.
- **Another program's replies (R38):** every program hears all the pedal says, and a record reply doesn't name its
  record. So each record read ends with a ping on ch 1: the pedal answers in order, and if anything but the ping's
  reply comes next, one reply too many came, the record may be another program's, and the read fails
  (``crossed``). A gap in the pedal's ch 1 counter fails any request too (``sequence``).

There is no keep-alive here: the CLI opens a session per command (spec AC21); the browser engine polls the state
query every 2 s (spec AC4, amended 2026-12-20).

**Unsaved flag:** the pedal never pushes edits made on it to Sweetspot (discovery "Live state on the real pedal"),
so every state reply makes the flag unknown (``None``); only a notification (the one right after our own select or
the globals write) sets it, and the next state reply makes it unknown again.
"""

from __future__ import annotations

import logging
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Literal

from sweetspot.hxone import codec, guard, record
from sweetspot.hxone.models import Models
from sweetspot.wire import Wire

log = logging.getLogger(__name__)

TESTED_FIRMWARE = "3.8.3.0.0"
IDENTITY_REQUEST = guard.IDENTITY_REQUEST
LINE6 = bytes([0x00, 0x01, 0x0C])
FAMILY = bytes([0x25, 0x00])
MEMBER = bytes([0x05, 0x00])
RECORD_COUNT = 0x81  # 128 presets + the globals
REPLY = (0x00, 0x0B)
NAME_REPLY = (0x02, 0x00)
STATE_REPLY = (0x01, 0x03)
NOTIFICATION = (0x01, 0x07)
W = codec.to_words
OTHER_PROGRAM = "Is another program using the HX One? Close it and retry."


class HxError(RuntimeError):
    pass


class PedalTimeout(HxError):
    """No reply (or no next chunk) in time."""


class BadReply(HxError):
    """A ch 1 message that isn't the expected reply (spec AC5). ``kind`` names what was wrong."""

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


class NotHxOne(HxError):
    """The Identity Reply names another device (spec AC1)."""


class PortGone(HxError):
    """The MIDI port went away."""


@dataclass(frozen=True)
class Identity:
    firmware: str | None  # "3.8.3.0.0" from the image-info message, None when it didn't come ("unknown")
    version: bytes  # the Identity Reply's 4 version bytes

    @property
    def display(self) -> str:
        return firmware_display(self.firmware)

    @property
    def tested(self) -> bool:
        return self.firmware == TESTED_FIRMWARE


@dataclass
class State:
    current: int | None = None  # the pedal's current preset
    unsaved: bool | None = None  # its unsaved-edits flag; None (unknown) except right after a notification


@dataclass(frozen=True)
class Record:
    n: int  # 0-127, or 128 for the globals
    body: bytes
    problems: tuple[str, ...] = field(default=())  # spec AC8 checks that failed: "invalid", never writable

    @property
    def invalid(self) -> bool:
        return bool(self.problems)


def firmware_display(firmware: str | None) -> str:
    """"3.8.3.0.0" -> "3.83"; "3.10.2.0.0" -> "3.10.2"; None -> "unknown" (spec AC1)."""
    if firmware is None:
        return "unknown"
    parts = firmware.split(".")
    if len(parts) < 3:
        return firmware
    a, b, c = parts[:3]
    return f"{a}.{b}{c}" if len(b) == 1 and len(c) == 1 else f"{a}.{b}.{c}"


class HxSession:
    def __init__(self, wire: Wire, *, models: Models | None = None, channel: int = 1,
                 timeout: float = 2.0, globals_timeout: float = 30.0) -> None:
        self.wire = wire
        self.port: str | None = None  # the port the owner named, if any: for the commands the CLI suggests
        self.models = models
        self.channel = channel
        self.timeout, self.globals_timeout = timeout, globals_timeout
        self.firmware: str | None = None
        self.identity: Identity | None = None
        self.state = State()
        self.log: list[str] = []  # ignored or stale messages (time, first 16 bytes, why)
        self.on_state: Callable[[State], None] | None = None
        self._seq = {0: 0, 1: 0}
        self._ch1: deque[bytes] = deque()
        self._pedal_seq: int | None = None  # the pedal's own counter on its last ch 1 message; None: not known yet
        self._other: deque[bytes] = deque()  # non-Line 6 traffic (Identity Reply, image info) until connect takes it
        self._ping_replies = 0
        self._state_replies = 0
        self._failed: str | None = None
        self.write_began = False  # the last write_record sent something: from then on its record's state is unknown

    # ---- plumbing --------------------------------------------------------------------------------
    def _note(self, raw: bytes, why: str) -> None:
        line = f"{self.wire.now():.3f} {raw[:16].hex(' ')} {why}"
        self.log.append(line)
        log.info("%s", line)

    def _next_seq(self, ch: int) -> int:
        seq = self._seq[ch]
        self._seq[ch] = (seq + 1) % 128
        return seq

    def _check_alive(self) -> None:
        if self._failed is not None:
            raise BadReply("aborted", f"The session stopped after an error ({self._failed}); reconnect.")

    def _fail(self, e: HxError) -> HxError:
        self._failed = str(e)
        return e

    def _send(self, raw: bytes, cap: object = None) -> None:
        try:
            self.wire.send(raw, cap)
        except OSError as e:
            raise self._fail(PortGone(f"The HX One's MIDI port is gone ({e}). Reconnect it and retry.")) from e

    def _pump(self) -> None:
        """Take everything received so far: ch 0 to its handler, ch 1 to the job queue."""
        try:
            got = self.wire.drain()
        except OSError as e:
            raise self._fail(PortGone(f"The HX One's MIDI port is gone ({e}).")) from e
        except ValueError as e:  # the MIDI layer can't make a message of what came
            raise self._fail(BadReply("packing", f"a message from the pedal was cut short or garbled ({e}).")) from e
        for raw in got:
            if not raw.startswith(codec.HEADER):
                self._other.append(raw)
                continue
            m = codec.parse(raw)
            ch = raw[7] if len(raw) > 7 else None
            if m is None:
                if ch == 1:
                    self._ch1.append(raw)  # malformed: the job that reads it aborts
                else:
                    self._note(raw, "malformed Line 6 message ignored")
            elif m.ch == 0:
                self._on_ch0(raw, m)
            elif m.ch == 1:
                self._ch1.append(raw)
            else:
                self._note(raw, f"message on ch {m.ch} ignored")

    def _on_ch0(self, raw: bytes, m: codec.Msg) -> None:
        flags, p = (m.fa, m.fb), m.payload
        w = codec.words(p)
        if m.chunk == 0 and flags == REPLY and len(p) == 14 and w[:2] == [1, 4]:
            self._ping_replies += 1
            return
        if m.chunk == 0 and flags == STATE_REPLY and len(p) == 21 and w[:4] == [1, 0xC, 0, 2] and w[4] <= 127:
            # the reply names the preset only; the owner may have edited it on the pedal since any notification
            self.state = State(w[4], None)
            self._state_replies += 1
            self._changed()
            return
        if m.chunk == 0 and flags == NOTIFICATION and len(p) == 28 and w[:3] == [2, 0x10, 2] and w[3] <= 127 \
                and w[4] == 3 and w[5] in (0, 1) and w[6] == 0:
            self.state = State(w[3], bool(w[5]))
            self._changed()
            return
        self._note(raw, "ch 0 message ignored")

    def _changed(self) -> None:
        if self.on_state is not None:
            self.on_state(self.state)

    def _wait(self, ready: Callable[[], bool], timeout: float, what: str, *, job: bool = True) -> None:
        deadline = self.wire.now() + timeout
        while True:
            self._pump()
            if ready():
                return
            if self.wire.now() >= deadline:
                e = PedalTimeout(f"HX One did not answer {what} within {timeout:g}s.")
                raise self._fail(e) if job else e
            if not self.wire.port_present():
                raise self._fail(PortGone("The HX One's MIDI port is gone."))
            self.wire.pause()

    def _next_ch1(self, timeout: float, what: str) -> codec.Msg:
        self._wait(lambda: bool(self._ch1), timeout, what)
        raw = self._ch1.popleft()
        m = codec.parse(raw)
        if m is None:
            raise self._fail(BadReply("packing", f"malformed reply to {what}: {raw[:16].hex(' ')}"))
        last, self._pedal_seq = self._pedal_seq, m.seq
        if last is not None and m.seq != (last + 1) % 128:
            raise self._fail(BadReply("sequence", f"{what}: the pedal's message counter went from {last} to {m.seq}, so "
                                                  f"messages were missed. {OTHER_PROGRAM}"))
        return m

    def _drop_stale(self, before: str) -> None:
        while self._ch1:
            raw = self._ch1.popleft()
            m = codec.parse(raw)
            self._pedal_seq = m.seq if m is not None else None
            self._note(raw, f"stale ch 1 message dropped before a {before}")

    def _only_reply(self, what: str) -> None:
        """Fail unless the reply just taken was the only one: see "Another program's replies" above."""
        self._pump()
        if not self._ch1:
            self._send(codec.frame(1, self._next_seq(1), 0, 0x00, 0x07, W(1, 0, 0)))
            m = self._next_ch1(self.timeout, f"the ping after {what}")
            if (m.chunk, m.fa, m.fb) == (0, *REPLY) and len(m.payload) == 14 and codec.words(m.payload)[:2] == [1, 4]:
                return
        raise self._fail(BadReply("crossed", f"{what}: more came from the pedal than was asked for, so this may be "
                                             f"another preset's data. {OTHER_PROGRAM}"))

    def _request(self, ch: int, flags: tuple[int, int], *ws: int) -> None:
        """Send one request. Stale ch 1 traffic can't answer it: it is logged and dropped first."""
        self._check_alive()
        self._pump()
        self._drop_stale("request")
        self._send(codec.frame(ch, self._next_seq(ch), 0, *flags, W(*ws)))

    def _expect(self, m: codec.Msg, flags: tuple[int, int], words: list[int] | None, length: int, what: str) -> None:
        if m.chunk != 0:
            raise self._fail(BadReply("chunk_order", f"reply to {what} starts at chunk {m.chunk}"))
        if (m.fa, m.fb) != flags:
            raise self._fail(BadReply("flags", f"reply to {what} has flags {m.fa:02X}/{m.fb:02X}"))
        w = codec.words(m.payload)
        if words is not None and w[:1] != words[:1]:
            raise self._fail(BadReply("command", f"reply to {what} has command {w[:1]}"))
        if len(m.payload) != length or (words is not None and w[1:2] != words[1:2]):
            raise self._fail(BadReply("length", f"reply to {what} has the wrong length"))
        if words is not None and w[2 : len(words)] != words[2:]:
            raise self._fail(BadReply("value", f"reply to {what} is {[hex(x) for x in w[: len(words)]]}"))

    # ---- connect ---------------------------------------------------------------------------------
    def connect(self) -> Identity:
        """The spec AC3 sequence: Identity Request, ping ch 0, ping ch 1, count, state query."""
        self._check_alive()
        self._send(IDENTITY_REQUEST)

        def identity_reply() -> bool:
            return any(r.startswith(b"\xf0\x7e") and r[3:5] == b"\x06\x02" for r in self._other)

        self._wait(identity_reply, self.timeout, "the Identity Request")
        reply = next(r for r in self._other if r.startswith(b"\xf0\x7e") and r[3:5] == b"\x06\x02")
        self._other.remove(reply)
        if len(reply) != 17 or reply[5:8] != LINE6 or reply[8:10] != FAMILY or reply[10:12] != MEMBER:
            raise self._fail(NotHxOne("This device isn't an HX One (Line 6 family 25, member 05 expected)."))
        info: codec.ImageInfo | None = None
        try:
            self._wait(lambda: any(codec.image_info(r) for r in self._other), self.timeout, "image info", job=False)
        except PedalTimeout:
            self._note(b"", "no image-info message: firmware unknown, writes off")
        for r in list(self._other):
            got = codec.image_info(r)
            if got is not None and info is None:
                info = got
                self._other.remove(r)
        self.firmware = info.firmware if info else None
        self.identity = Identity(self.firmware, reply[12:16])
        self.ping(0)
        self.ping(1)
        self.count()
        self.query_state()
        guard.set_channel(self.channel)
        return self.identity

    # ---- requests --------------------------------------------------------------------------------
    def ping(self, ch: int) -> int:
        """Ping on ch 0 (answered through the ch 0 handler) or ch 1. Returns the reply's value on ch 1."""
        if ch == 0:
            before = self._ping_replies
            self._request(0, (0x00, 0x07), 1, 0, 0)
            self._wait(lambda: self._ping_replies > before, self.timeout, "ping (ch 0)")
            return 0
        self._request(1, (0x00, 0x07), 1, 0, 0)
        m = self._next_ch1(self.timeout, "ping (ch 1)")
        self._expect(m, REPLY, [1, 4], 14, "ping (ch 1)")
        return codec.words(m.payload)[2]

    def count(self) -> int:
        self._request(1, (0x00, 0x07), 5, 0, 0)
        m = self._next_ch1(self.timeout, "count")
        self._expect(m, REPLY, [1, 4, RECORD_COUNT], 14, "count")
        return RECORD_COUNT

    def query_state(self) -> State:
        """The state query (`D 4 0`, `1E` on ch 0). Its reply gives the pedal's current preset (also one changed on
        the pedal) and makes the unsaved flag unknown: the flag comes only in notifications (spec AC4, amended)."""
        before = self._state_replies
        self._request(0, (0x00, 0x07), 0xD, 4, 0)
        self._send(codec.frame(0, self._next_seq(0), 0, 0x00, 0x03, W(0x1E)))
        self._wait(lambda: self._state_replies > before, self.timeout, "the state query")
        return self.state

    def poll(self) -> State:
        """Handle what has arrived (notifications) without sending anything."""
        self._pump()
        return self.state

    def read_name(self, n: int) -> str:
        if not 0 <= n <= 127:
            raise ValueError("presets are 0-127")
        what = f"read name {n:03d}"
        self._request(1, (0x00, 0x0B), 0x6, 4, n)
        m = self._next_ch1(self.timeout, what)
        self._expect(m, NAME_REPLY, [1, 0x19, 0, 0x11], 35, what)
        return m.payload[16:32].split(b"\x00", 1)[0].decode("latin-1")

    def read_record(self, n: int) -> Record:
        """Record n (0-127 a preset, 128 the globals), checked (spec AC8): failures are in ``problems``."""
        if not 0 <= n <= 128:
            raise ValueError("records are 0-128")
        what = f"read record {n:03d}" if n < 128 else "read settings"
        last = codec.READ_LAST_PRESET if n < 128 else codec.READ_LAST_GLOBALS
        size = 12 + (codec.PRESET_BODY if n < 128 else codec.GLOBALS_BODY)
        most = -(-size // codec.READ_CHUNK)
        self._request(1, (0x00, 0x0B), 0xC, 4, n)
        chunks: list[codec.Msg] = []
        while True:
            m = self._next_ch1(self.timeout, what if not chunks else f"{what} (chunk {len(chunks)})")
            if m.chunk != len(chunks):
                raise self._fail(BadReply("chunk_order", f"{what}: chunk {m.chunk} where {len(chunks)} was expected"))
            flags = (m.fa, m.fb)
            if flags == codec.READ_MORE and len(chunks) < most - 1:
                if len(m.payload) != codec.READ_CHUNK + codec.READ_FILLER:
                    raise self._fail(BadReply("length", f"{what}: chunk {m.chunk} has the wrong length"))
                chunks.append(m)
                continue
            if flags != last or len(chunks) != most - 1:
                raise self._fail(BadReply("flags", f"{what}: chunk {m.chunk} has flags {m.fa:02X}/{m.fb:02X}"))
            chunks.append(m)
            break
        try:
            body = codec.join_record(chunks)
        except codec.RecordError as e:
            raise self._fail(BadReply("header", f"{what}: {e}")) from e
        self._only_reply(what)
        if n < 128:
            problems = record.validate(body, self.models)
        else:
            problems = record.validate_globals(body)
        return Record(n, body, tuple(problems))

    def select(self, n: int) -> None:
        if not 0 <= n <= 127:
            raise ValueError("presets are 0-127")
        what = f"select {n:03d}"
        self._request(1, (0x00, 0x0B), 0xE, 4, n)
        self._expect(self._next_ch1(self.timeout, what), REPLY, [1, 4, 0], 14, what)
        self.state = State(n, False)  # the pedal reports the selected preset clean (model127 capture)
        self._changed()

    def write_record(self, n: int, body: bytes, cap: object) -> None:
        """Write record n (0-127 a preset, 128 the globals) with the spec table's write messages, then wait for
        the single ack. Low level: no backup, gate or read-back; only ``hxone.ops.write_job`` calls this, and the
        guard refuses the messages without ``cap``, the write capability."""
        kind: Literal["preset", "globals"] = "preset" if n < 128 else "globals"
        what = f"write {n:03d}" if n < 128 else "write settings"
        self.write_began = False
        self._check_alive()
        self._pump()
        self._drop_stale("write")
        seqs = (self._seq[1], (self._seq[1] + 1) % 128)
        msgs = codec.write_messages(kind, n, body, seqs)
        self._seq[1] = (seqs[1] + 1) % 128
        for raw in msgs:
            self._send(raw, cap)
            self.write_began = True
        timeout = self.globals_timeout if n == 128 else self.timeout
        self._expect(self._next_ch1(timeout, what), REPLY, [1, 4, 0], 14, what)

    def cc(self, num: int, value: int) -> None:
        """A Control Change on the app's MIDI channel (spec AC6, AC18). The guard allows only the listed ones."""
        self._send(bytes([0xB0 | (self.channel - 1), num & 0xFF, value & 0xFF]))

    def set_channel(self, n: int) -> None:
        guard.set_channel(n)
        self.channel = n
