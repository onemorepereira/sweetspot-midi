"""The generic MIDI port path (design ADR-H3, contract C1): the only place a message reaches a pedal.

Every outgoing message passes the injected guard's check(raw, cap) first, then the output port's send.
`cap` is a capability token for guards that need one; the Zoom guard (device.Pedal) ignores it.
Moved here unchanged from device.Pedal, so the Zoom bytes and behaviour are as before.
"""

from __future__ import annotations

import logging
import os
import time
from collections import deque
from collections.abc import Callable, Iterator
from typing import Protocol, Self

import mido
import rtmidi

from . import _platform

log = logging.getLogger(__name__)


class DeviceNotFound(RuntimeError):
    pass


class ProtocolError(RuntimeError):
    pass


class PedalBusy(RuntimeError):
    pass


def default_lock_path() -> str:
    return _platform.default_lock_path()


def _acquire_lock(path: str) -> int:
    try:
        return _platform.lock_file(path)
    except _platform.LockBusy as e:
        raise PedalBusy(
            f"Another Sweetspot command (pid {e.pid}) is using the pedal. "
            "Stop it (e.g. sweetspot monitor) and retry."
        ) from None


class _In(Protocol):
    def iter_pending(self) -> Iterator[mido.Message]: ...
    def close(self) -> None: ...


class _Out(Protocol):
    def send(self, msg: mido.Message) -> None: ...
    def close(self) -> None: ...


class Guard(Protocol):
    """Raises (a guard.UnsafeMessage) for any message that may not be sent."""

    def check(self, raw: bytes, cap: object = None) -> None: ...


class PollingInput:
    """MIDI input read by polling python-rtmidi directly, with NO Python callback.

    mido's rtmidi backend always installs a callback. python-rtmidi 1.5.8 runs that callback
    `with gil` (src/_rtmidi.pyx:206) while `close_port` calls `closePort()` without releasing
    the GIL (src/_rtmidi.pyx:660), and closePort joins the ALSA thread. If the pedal sends a
    message while we close (it does after every patch change), the process deadlocks.
    Without a callback the ALSA thread only queues in C++ and never needs the GIL.
    """

    def __init__(self, name: str):
        self._rt = rtmidi.MidiIn(queue_size_limit=4096)
        ports = self._rt.get_ports()
        if name not in ports:
            self._rt.delete()
            raise DeviceNotFound(f"MIDI input port {name!r} not found (have: {ports})")
        self._rt.ignore_types(sysex=False, timing=True, active_sense=True)
        self._rt.open_port(ports.index(name))

    def iter_pending(self) -> Iterator[mido.Message]:
        while (got := self._rt.get_message()) is not None:
            try:
                yield mido.Message.from_bytes(got[0])
            except ValueError:  # e.g. the tail of a SysEx whose start was lost: no reply, so a request times out
                log.warning("ignored a malformed MIDI message: %s", bytes(got[0]).hex(" "))

    def close(self) -> None:
        self._rt.close_port()
        self._rt.delete()


def to_bytes(m: mido.Message) -> bytes:
    return bytes(m.bytes())


def find_port(hint: str) -> str:
    names = [n for n in mido.get_output_names() if hint in n]
    if not names:
        raise DeviceNotFound(
            f"No {hint} MIDI port found. Is the pedal connected and powered? "
            "(amidi -l should list it)"
        )
    return names[0]


def _idle() -> None:
    time.sleep(0.002)


class Wire:
    def __init__(self, port: str | None = None, *, hint: str, guard: Guard, inp: _In | None = None,
                 out: _Out | None = None, clock: Callable[[], float] = time.monotonic,
                 idle: Callable[[], None] = _idle, timeout: float = 2.0, lock_path: str | None = None):
        self._lock_fd = _acquire_lock(lock_path or default_lock_path())
        self._port_name: str | None = None  # None: ports were injected (tests), no OS port to watch
        try:
            if inp is None or out is None:
                name = port or find_port(hint)
                self._port_name = name
                try:
                    inp, out = PollingInput(name), mido.open_output(name)
                except (OSError, RuntimeError, ValueError) as e:  # rtmidi errors subclass these
                    raise DeviceNotFound(f"could not open MIDI port {name!r}: {e}") from e
        except BaseException:
            _platform.unlock_file(self._lock_fd)
            os.close(self._lock_fd)
            raise
        self._in, self._out = inp, out
        self._guard = guard
        self.timeout, self._clock, self._idle = timeout, clock, idle
        self._backlog: deque[bytes] = deque()
        self._held: deque[bytes] | None = None  # set while events() runs: stale traffic kept for it

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        try:
            self._in.close()
            self._out.close()
        finally:
            _platform.unlock_file(self._lock_fd)
            os.close(self._lock_fd)  # releases the flock

    # ---- low level -------------------------------------------------------------------------
    def send(self, raw: bytes, cap: object = None) -> None:
        """The only send to a port in src/sweetspot (tests/test_static.py): the guard's check comes first."""
        self._guard.check(raw, cap)
        self._out.send(mido.Message.from_bytes(list(raw)))

    def _drain(self) -> None:
        for m in self._in.iter_pending():
            self._backlog.append(to_bytes(m))

    def receive(self, match: Callable[[bytes], bool], what: str) -> bytes:
        deadline = self._clock() + self.timeout
        while True:
            self._drain()
            for i, raw in enumerate(self._backlog):
                if match(raw):
                    del self._backlog[i]
                    return raw
            if self._clock() >= deadline:
                raise ProtocolError(
                    f"Pedal did not answer {what} within {self.timeout:g}s. "
                    "Close other MIDI apps using the pedal and retry."
                )
            self._idle()

    def request(self, raw: bytes, prefix: bytes, what: str) -> bytes:
        self._set_aside_stale()  # stale traffic must not satisfy this request
        self.send(raw)
        return self.receive(lambda r: r.startswith(prefix), what)

    def drain(self) -> list[bytes]:
        """Return (and clear) every message received so far, without waiting."""
        self._drain()
        out = list(self._backlog)
        self._backlog.clear()
        return out

    def _set_aside_stale(self) -> None:
        """Before a request: move pending traffic out of the reply path. Dropped, unless events()
        is running, in which case it is kept so the monitor doesn't lose events."""
        self._drain()
        if self._held is not None:
            self._held.extend(self._backlog)
        self._backlog.clear()

    def hold_events(self) -> None:
        """From now on, traffic set aside by requests is kept for poll_events (as in events())."""
        if self._held is None:
            self._held = deque()

    def poll_events(self) -> list[bytes]:
        """Non-blocking: every message received so far, including traffic set aside by requests
        since the last call (after hold_events). Sends nothing."""
        self._drain()
        out = list(self._held or ()) + list(self._backlog)
        if self._held is not None:
            self._held.clear()
        self._backlog.clear()
        return out

    def port_present(self) -> bool:
        """Is the pedal's MIDI port still listed by the OS (unplug detection)? Sends nothing."""
        if self._port_name is None:
            return True
        try:
            return self._port_name in mido.get_input_names()
        except (OSError, RuntimeError):
            return False

    def events(self) -> Iterator[bytes]:
        """Yield every incoming message (for monitor). Blocks; Ctrl-C to stop.
        Requests made while iterating (e.g. current_patch) don't swallow queued events."""
        self._held = deque()
        try:
            while True:
                self._drain()
                while self._held or self._backlog:
                    yield (self._held or self._backlog).popleft()
                self._idle()
        finally:
            self._held = None

    def now(self) -> float:
        """The injected clock (for callers that run their own receive loop, e.g. hxone.session)."""
        return self._clock()

    def pause(self) -> None:
        """One idle step of the injected idle function."""
        self._idle()
