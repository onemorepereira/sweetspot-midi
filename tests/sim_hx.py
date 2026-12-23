"""Byte-level HX One simulator (docs/hxone design ADR-H10, task 6).

`SimHx` answers every request of the spec table exactly as the five captures show (tests/test_sim_hx.py replays
them): the Identity Reply and the unrequested image-info message, ping, count, the state query, read name, read
record (256 data bytes + 3 zero filler bytes per chunk), select, and the preset and globals writes, acknowledged
once after the last chunk. It keeps the 128 preset bodies and the globals body (from an .hx1b), the current preset
and the unsaved-edits flag, and its own seq counter per channel (one step per message it sends).

It plugs into `sweetspot.wire.Wire` through `sim.inp` / `sim.out` and runs on an injected (virtual) clock: replies are
released when the clock reaches their due time, so delays (the ~17 s globals ack) cost no real time.

Read from the captures (and reproduced by the replay):
- the state query (`D 4 0` then `1E`) is answered with `1 C 0 2 N` only (sync capture). The `2 10 2 N 3 d 0`
  message is a notification: ~40 ms after a select (a second select within that time replaces it: restore
  capture), and 40 ms after the globals write's ack (restore capture). The Librarian's captures also show it
  when the owner edits on the pedal, but the owner's pedal never pushes that to Sweetspot (discovery "Live state on
  the real pedal", 2026-12-20): `owner_edit` / `owner_select` push nothing unless the `librarian_push` fault is
  set; the state query still reports the new preset;
- the loaded copy (`loaded`): the pedal plays and shows a copy of the current preset, taken when it is selected. A
  write to the current slot refreshes it except for the FLUX settings (416-487), which keep their old values until a
  select of that slot, even though it is already the current one (docs/hxone-ui design "First FLUX write on
  the pedal", 2026-12-21);
- the pedal answers one request at a time (sync capture: a ping sent during the 142 ms count reply is answered
  after it);
- a select clears the unsaved flag (model127 capture: a select of the edited preset reported d = 0);
- a name reply copies the name, up to and including its NUL, over the previous reply's 17 bytes (the stale bytes
  seen after the NUL in every capture).

Assumed (no capture shows it):
- a write to the current preset clears the unsaved flag, without a notification;
- the state query is answered after its `1E` (both halves always arrive together).

The seq counters go on across an Identity Request (recorded on the owner's pedal, 2026-12-21: 89 before a connect, 90
in its first replies, on both channels).

Fault keys (`faults={...}`):
- `drop_ack`: True, or a record number: no ack after that write's last chunk;
- `globals_ack_ms`: the globals ack delay (default 16929, as captured: "about 17 s");
- `corrupt_readback`: True, or a record number: the pedal stores a write with one byte changed (at `corrupt_at`);
- `ch0_during_job`: a ch 0 notification goes out just before each ch 1 reply (and halfway through an ack delay);
- `malformed:<kind>`: the next ch 1 reply (True) or the next reply about record N (N, or "read:N",
  "write:N", "select:N", "name:N") is malformed, once. Kinds: `command`, `length`, `flags`, `header`,
  `chunk_order`, `packing`, `stall` (only the first message of the reply comes);
- `drop_reply`: like the malformed targets, or "state" for the state query: that request is never answered, once;
- `unsaved`: the pedal starts with unsaved edits;
- `librarian_push`: an edit or preset change made on the pedal is pushed at once as a notification, as the
  Librarian has seen (the owner's pedal doesn't do this for sweetspot);
- `no_image_info`: the image-info message never comes;
- `unplug`: like the malformed targets: the port disappears when that request arrives;
- `other_read`: [m, n, k]: another program's read of record m reaches the pedal just before our k-th read of record n,
  once. Every program hears every reply, and a record reply doesn't say which record it is;
- `read_ms`: how long the pedal takes over each record read (default 0).
"""

from __future__ import annotations

import itertools
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

import mido

from sweetspot.hxone import codec, hx1b

W = codec.to_words
PING_VALUE = 0x3530000
ACK_DELAY = 0.040  # captured: ~43 ms after the last chunk of a preset write
SELECT_NOTIFY_DELAY = 0.040  # captured: 42-57 ms after a select
GLOBALS_NOTIFY_DELAY = 0.040  # restore capture: a notification 40 ms after the globals ack
COUNT_DELAY = 0.142  # captured: both count replies came 142 ms after the request
FLUX = slice(416, 488)  # the FLUX settings: a write doesn't refresh them in the loaded preset
GLOBALS_ACK_MS = 16929  # captured: the globals ack came 16.929 s after the last chunk
IDENTITY = bytes.fromhex("F0 7E 00 06 02 00 01 0C 25 00 05 00")
MALFORMED = ("command", "length", "flags", "header", "chunk_order", "packing", "stall")


class VClock:
    """A virtual clock: `now()` (also the instance itself, as a callable) and `idle()`, which advances 2 ms."""

    def __init__(self, t: float = 0.0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t

    def now(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt

    def idle(self) -> None:
        self.t += 0.002


@dataclass
class _Out:
    due: float  # delivered when the clock reaches this
    order: int
    ch: int | None  # None: a raw (non-Line 6) message in `raw`
    chunk: int = 0
    fa: int = 0
    fb: int = 0
    payload: bytes = b""
    raw: bytes = b""
    mangle: str | None = None
    tag: str | None = None  # "notify": a select's notification, which a newer select cancels
    live: bool = False  # a notification: its payload is the state when it goes out


def _version_bytes(firmware: str) -> bytes:
    parts = firmware.split(".")
    try:
        major, minor = int(parts[0]), int(parts[1]) * 10 + int(parts[2])
    except (IndexError, ValueError):
        return bytes(4)
    return bytes([0, 0, minor & 0x7F, major & 0x7F])


class _Port:
    def __init__(self, sim: SimHx) -> None:
        self.sim = sim

    def send(self, msg: mido.Message) -> None:
        self.sim.receive(bytes(msg.bytes()))

    def iter_pending(self) -> Iterator[mido.Message]:
        return iter([mido.Message.from_bytes(list(r)) for r in self.sim.release()])

    def close(self) -> None:
        pass


class SimHx:
    def __init__(self, hx1b_path: Path | str, *, firmware: str = "3.8.3.0.0", faults: dict | None = None,
                 clock: Callable[[], float]) -> None:
        presets, globals_body = hx1b.read(Path(hx1b_path).read_bytes())
        self.presets: list[bytes] = list(presets)
        self.globals_body = globals_body
        self.firmware = firmware
        self.faults: dict = dict(faults or {})
        self.clock = clock
        self.current = 0
        self.loaded = self.presets[0]  # what the pedal plays and shows
        self.unsaved = bool(self.faults.get("unsaved", False))
        self.present = True
        self.identity_reply = IDENTITY + _version_bytes(firmware) + b"\xf7"
        self.name_buf = bytearray(17)
        self.seq = {0: 0, 1: 0}  # the pedal's own counter per channel
        self.received: list[tuple[float, bytes]] = []  # host -> pedal
        self.released: list[tuple[float, bytes]] = []  # pedal -> host, as delivered
        self.writes: list[int] = []  # record numbers written (acked or not)
        self.selects: list[int] = []
        self.protocol_errors: list[str] = []  # requests the sim didn't understand (a test fails on any)
        self._pending: list[_Out] = []
        self._ready: list[bytes] = []
        self._busy_until = 0.0
        self._order = itertools.count()
        self._write: dict | None = None  # the write in progress: kind, slot, seq, data, next chunk
        self.inp = _Port(self)
        self.out = self.inp

    # ---- what the owner does on the pedal --------------------------------------------------------
    def owner_edit(self) -> None:
        """The owner turns a knob: the current preset now has unsaved edits. Pushed (`2 10 2 N 3 1 0`) only with the
        `librarian_push` fault."""
        self.unsaved = True
        if self.faults.get("librarian_push"):
            self._notify(0.0)

    def owner_save(self, slot: int | None = None, body: bytes | None = None) -> None:
        """The owner saves on the pedal (no message is captured for it). `body` is what got stored."""
        slot = self.current if slot is None else slot
        if body is not None:
            self.presets[slot] = bytes(body)
        if slot == self.current:
            self.loaded = self.presets[slot]
        self.unsaved = False

    def owner_select(self, n: int) -> None:
        """The owner changes preset on the pedal: the state query reports it; pushed only with `librarian_push`."""
        self._load(n)
        if self.faults.get("librarian_push"):
            self._notify(0.0)

    def _load(self, n: int) -> None:
        self.current, self.unsaved, self.loaded = n, False, self.presets[n]

    def unplug(self) -> None:
        self.present = False

    def inject(self, raw: bytes, delay: float = 0.0) -> None:
        """Unsolicited traffic from the pedal, delivered as is (tests: junk on ch 0, a late reply…)."""
        self._push(delay, None, raw=bytes(raw))

    # ---- output ----------------------------------------------------------------------------------
    def _push(self, delay: float, ch: int | None, chunk: int = 0, fa: int = 0, fb: int = 0, payload: bytes = b"",
              raw: bytes = b"", mangle: str | None = None, tag: str | None = None, *, reply: bool = False,
              live: bool = False) -> None:
        """Queue a message. A reply to a request waits until the pedal is done with the previous one (the
        sync capture: a ping sent during the 142 ms count reply was answered after it)."""
        start = max(self.clock(), self._busy_until) if reply else self.clock()
        due = start + delay
        if reply:
            self._busy_until = due
        self._pending.append(_Out(due, next(self._order), ch, chunk, fa, fb, payload, raw, mangle, tag, live))

    def _notify(self, delay: float, tag: str | None = None) -> None:
        self._push(delay, 0, 0, 0x01, 0x07, W(2, 0x10, 2, self.current, 3, int(self.unsaved), 0), tag=tag, live=True)

    def _settle(self) -> None:
        """Move what is due to the ready list, in due order, numbered with the pedal's seq as it goes out."""
        now = self.clock()
        due = sorted((o for o in self._pending if o.due <= now), key=lambda o: (o.due, o.order))
        self._pending = [o for o in self._pending if o.due > now]
        for o in due:
            if o.ch is None:
                self._ready.append(o.raw)
                continue
            seq = self.seq[o.ch]
            self.seq[o.ch] = (seq + 1) % 128
            if o.live:  # a notification tells the state as it is when it goes out
                o.payload = W(2, 0x10, 2, self.current, 3, int(self.unsaved), 0)
            raw = codec.frame(o.ch, seq, o.chunk, o.fa, o.fb, o.payload)
            if o.mangle == "packing":
                raw = raw[:-2] + b"\xf7"  # packed length no longer a multiple of 8
            self._ready.append(raw)

    def release(self) -> list[bytes]:
        """Messages due by now, in due order."""
        if not self.present:
            return []
        self._settle()
        out, self._ready = self._ready, []
        now = self.clock()
        self.released.extend((now, raw) for raw in out)
        return out

    # ---- faults ----------------------------------------------------------------------------------
    def _target(self, key: str, op: str, n: int | None) -> bool:
        """Is the one-shot fault `key` aimed at this reply (op on record n)? Consumes it if so."""
        if key not in self.faults:
            return False
        v = self.faults[key]
        hit = v is True or (isinstance(v, int) and not isinstance(v, bool) and v == n) or v == (op if n is None else f"{op}:{n}")
        if hit:
            del self.faults[key]
        return hit

    def _malformation(self, op: str, n: int | None) -> str | None:
        for kind in MALFORMED:
            if self._target(f"malformed:{kind}", op, n):
                return kind
        return None

    def _matches(self, key: str, n: int) -> bool:
        v = self.faults.get(key)
        return v is True or (isinstance(v, int) and not isinstance(v, bool) and v == n)

    def _reply(self, delay: float, op: str, n: int | None, msgs: list[tuple[int, int, int, bytes]]) -> None:
        """Queue a ch 1 reply (chunk, fa, fb, payload per message), applying any malformation aimed at it."""
        if self._target("drop_reply", op, n):
            return
        kind = self._malformation(op, n)
        msgs = [list(m) for m in msgs]  # type: ignore[misc]
        if kind == "command":
            msgs[0][3] = bytes([msgs[0][3][0] ^ 0x10]) + msgs[0][3][1:]
        elif kind == "length":
            if len(msgs) == 1:
                msgs[0][3] = msgs[0][3][:4] + W(8) + msgs[0][3][8:]
            else:
                msgs[-1][3] = msgs[-1][3][:-28]  # the record comes up short
        elif kind == "flags":
            msgs[0][1], msgs[0][2] = 0x00, 0x0C
        elif kind == "header":
            if len(msgs) > 1:
                p = bytearray(msgs[0][3])
                p[4] = (p[4] + 1) & 0xFF  # the record header's length, one too many
                msgs[0][3] = bytes(p)
            else:
                msgs[0][3] = msgs[0][3][:8] + W(5) + msgs[0][3][12:]  # an ack that isn't `1 4 0`
        elif kind == "chunk_order":
            if len(msgs) > 2:
                msgs[1][0], msgs[2][0] = msgs[2][0], msgs[1][0]
            else:
                msgs[0][0] = 1
        elif kind == "stall":
            msgs = msgs[:1]
        if self.faults.get("ch0_during_job"):
            self._notify(delay / 2)  # before the reply (queued first, so released first when both are due)
        for i, (chunk, fa, fb, payload) in enumerate(msgs):
            self._push(delay, 1, chunk, fa, fb, payload, mangle=kind if (kind == "packing" and i == 0) else None,
                       reply=True)

    # ---- the pedal -------------------------------------------------------------------------------
    def receive(self, raw: bytes) -> None:
        if not self.present:
            raise OSError("MIDI port is gone")
        self._settle()  # what happened before this message (seq numbers taken, a select's notification) stays
        self.received.append((self.clock(), raw))
        if raw == bytes.fromhex("F07E7F0601F7"):
            self._push(0.0, None, raw=self.identity_reply)
            if not self.faults.get("no_image_info"):
                fw = self.firmware.encode("ascii")
                info = (b"L6ImageType:main\x00L6ImageVersion:" + fw + b"\x00L6ImageType:none\x00"
                        b"L6ImageVersion:none\x00")
                self._push(0.0, None, raw=codec.IMAGE_INFO + info + b"\xf7")
            return
        m = codec.parse(raw)
        if m is None:
            if raw[0] != 0xF0:
                return  # a CC: no reply (the HX One sends no MIDI for its own actions)
            self.protocol_errors.append(f"not a Line 6 message: {raw[:16].hex(' ')}")
            return
        if self._write is not None and m.ch == 1 and (m.fa, m.fb) in (codec.PRESET_CHUNK, codec.PRESET_LAST,
                                                                      codec.GLOBALS_LAST, (0x0A, 0x07)):
            return self._chunk(m)
        if self._write is not None:
            self.protocol_errors.append("a request in the middle of a write")
            self._write = None
        w = codec.words(m.payload)
        flags = (m.fa, m.fb)
        if flags == (0x00, 0x07) and w[:3] == [1, 0, 0]:
            if m.ch == 1:
                return self._reply(0.0, "ping", None, [(0, 0, 0x0B, W(1, 4, PING_VALUE))])
            return self._push(0.0, 0, 0, 0x00, 0x0B, W(1, 4, PING_VALUE), reply=True)
        if m.ch == 1 and flags == (0x00, 0x07) and w[:3] == [5, 0, 0]:
            return self._reply(COUNT_DELAY, "count", None, [(0, 0, 0x0B, W(1, 4, 0x81))])
        if m.ch == 0 and flags == (0x00, 0x07) and w[:3] == [0xD, 4, 0]:
            return None  # the state query's first half: answered after its `1E`
        if m.ch == 0 and flags == (0x00, 0x03) and w[:1] == [0x1E]:
            if self._target("drop_reply", "state", None):
                return None
            return self._push(0.0, 0, 0, 0x01, 0x03, W(1, 0xC, 0, 2, self.current), reply=True)
        if m.ch == 1 and flags == (0x00, 0x0B) and len(w) >= 3 and w[1] == 4:
            cmd, n = w[0], w[2]
            if cmd == 0x6 and n <= 127:
                return self._name(n)
            if cmd == 0xC and n <= 128:
                return self._read(n)
            if cmd == 0xE and n <= 127:
                return self._select(n)
            if cmd == 0x12:  # not in the spec table (the guard refuses it); answered as captured
                return self._reply(0.0, "other", n, [(0, 0x00, 0x0B, W(1, 4, 0xFFFFFFFF))])
        if m.ch == 1 and m.chunk == 0 and flags in (codec.PRESET_ANNOUNCE, codec.GLOBALS_ANNOUNCE):
            return self._announce(m, w)
        self.protocol_errors.append(f"unknown request {raw[:16].hex(' ')}")
        return None

    def _unplug_if(self, op: str, n: int) -> bool:
        if self._target("unplug", op, n):
            self.present = False
            return True
        return False

    def _name(self, n: int) -> None:
        if self._unplug_if("name", n):
            return
        name = self.presets[n][1412:1428]
        end = name.find(b"\x00")
        copy = name + b"\x00" if end < 0 else name[: end + 1]
        self.name_buf[: len(copy)] = copy
        self._reply(0.0, "name", n, [(0, 0x02, 0x00, W(1, 0x19, 0, 0x11) + bytes(self.name_buf))])

    def _read(self, n: int) -> None:
        if self._unplug_if("read", n):
            return
        other = self.faults.get("other_read")
        if other and other[1] == n:
            other[2] -= 1
            if other[2] == 0:
                del self.faults["other_read"]
                self._read(other[0])
        body = self.presets[n] if n < 128 else self.globals_body
        record = codec.RECORD_MAGIC + W(len(body) + 4) + bytes(4) + body
        parts = [record[i : i + codec.READ_CHUNK] for i in range(0, len(record), codec.READ_CHUNK)]
        last = codec.READ_LAST_PRESET if n < 128 else codec.READ_LAST_GLOBALS
        msgs = [(i, *codec.READ_MORE, p + bytes(codec.READ_FILLER)) for i, p in enumerate(parts[:-1])]
        msgs.append((len(parts) - 1, *last, parts[-1]))
        self._reply(self.faults.get("read_ms", 0) / 1000, "read", n, msgs)

    def _select(self, n: int) -> None:
        if self._unplug_if("select", n):
            return
        self.selects.append(n)
        self._load(n)
        self._reply(0.0, "select", n, [(0, 0x00, 0x0B, W(1, 4, 0))])
        self._pending = [o for o in self._pending if o.tag != "notify"]  # a newer select replaces it
        self._notify(SELECT_NOTIFY_DELAY, tag="notify")

    def _announce(self, m: codec.Msg, w: list[int]) -> None:
        flags = (m.fa, m.fb)
        if flags == codec.PRESET_ANNOUNCE and w[:2] == [0xD, 0x5A7] and w[3] == 0x59F and w[2] <= 127:
            self._write = {"kind": "preset", "slot": w[2], "seq": (m.seq + 1) % 128, "data": bytearray(m.payload[16:28]),
                           "next": 0, "chunks": 7, "last": codec.PRESET_LAST, "size": codec.PRESET_BODY - 1}
        elif flags == codec.PRESET_ANNOUNCE and w[:2] == [0xD, 0x5A8] and w[3] == 0x5A0 and w[2] <= 127:
            # the Librarian's Paste form (paste127 capture): all 1,440 bytes, last chunk 0A/07
            self._write = {"kind": "preset", "slot": w[2], "seq": (m.seq + 1) % 128, "data": bytearray(m.payload[16:28]),
                           "next": 0, "chunks": 7, "last": (0x0A, 0x07), "size": codec.PRESET_BODY}
        elif flags == codec.GLOBALS_ANNOUNCE and w[:5] == [0xD, 0x123, 0x80, 0x11B, 0]:
            self._write = {"kind": "globals", "slot": 128, "seq": (m.seq + 1) % 128, "data": bytearray(),
                           "next": 0, "chunks": 2, "last": codec.GLOBALS_LAST, "size": codec.GLOBALS_BODY - 1}
        else:
            self.protocol_errors.append(f"unknown write announcement {[hex(x) for x in w[:5]]}")
            return
        self._unplug_if("write", self._write["slot"])

    def _chunk(self, m: codec.Msg) -> None:
        wr = self._write
        assert wr is not None
        last = m.chunk == wr["chunks"] - 1
        want = wr["last"] if last else codec.PRESET_CHUNK
        if m.chunk != wr["next"] or (m.fa, m.fb) != want or m.seq != wr["seq"]:
            self.protocol_errors.append(f"write chunk {m.chunk} (seq {m.seq}) out of order")
            self._write = None
            return
        wr["data"] += m.payload
        wr["next"] += 1
        if not last:
            return
        self._write = None
        slot = wr["slot"]
        body = bytes(wr["data"][: wr["size"]])
        body += bytes((codec.PRESET_BODY if slot < 128 else codec.GLOBALS_BODY) - len(body))  # the unsent last byte, 0
        if self._matches("corrupt_readback", slot):
            b = bytearray(body)
            b[self.faults.get("corrupt_at", 500 if slot < 128 else 100)] ^= 0x01
            body = bytes(b)
        self.writes.append(slot)
        if slot < 128:
            self.presets[slot] = body
            if slot == self.current:
                self.unsaved = False
                self.loaded = body[:FLUX.start] + self.loaded[FLUX] + body[FLUX.stop:]
        else:
            self.globals_body = body
        if self._matches("drop_ack", slot):
            return
        delay = self.faults.get("globals_ack_ms", GLOBALS_ACK_MS) / 1000 if slot == 128 else ACK_DELAY
        self._reply(delay, "write", slot, [(0, 0x00, 0x0B, W(1, 4, 0))])
        if slot == 128:
            self._notify(delay + GLOBALS_NOTIFY_DELAY)


def wire_for(sim: SimHx, clock: VClock, lock_path: str):
    """A real `sweetspot.wire.Wire` (with the HX One guard) on the simulator, idling on the virtual clock."""
    from sweetspot.hxone import guard
    from sweetspot.wire import Wire

    return Wire(hint="HX One", guard=guard, inp=sim.inp, out=sim.out, clock=clock, idle=clock.idle,
                lock_path=lock_path)


def session_on(tmp_path, *, connect: bool = True, models=None, hx1b_path=None, **sim_kw):
    """(sim, clock, session): an `HxSession` on a fresh simulator, connected unless asked otherwise."""
    from hx_fixtures import HX1B

    from sweetspot.hxone.session import HxSession

    clock = VClock()
    sim = SimHx(hx1b_path or HX1B, clock=clock, **sim_kw)
    session = HxSession(wire_for(sim, clock, str(tmp_path / "hx.lock")), models=models)
    if connect:
        session.connect()
    return sim, clock, session
