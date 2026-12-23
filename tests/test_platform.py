"""The Windows branch of _platform, exercised on any OS with a fake msvcrt (design ADR-14)."""

import os
import sys
import types
from pathlib import Path

import pytest

from sweetspot import _platform


class FakeMsvcrt(types.ModuleType):
    LK_NBLCK, LK_UNLCK = 2, 0

    def __init__(self):
        super().__init__("msvcrt")
        self.held: dict[str, int] = {}  # path -> fd holding the lock
        self.calls: list[tuple[str, int]] = []

    def locking(self, fd, mode, nbytes):
        pos = os.lseek(fd, 0, os.SEEK_CUR)
        self.calls.append(("lock" if mode == self.LK_NBLCK else "unlock", pos))
        assert nbytes == 1 and pos == _platform.LOCK_OFFSET
        key = os.readlink(f"/proc/self/fd/{fd}") if os.path.exists(f"/proc/self/fd/{fd}") else str(fd)
        if mode == self.LK_NBLCK:
            if key in self.held and self.held[key] != fd:
                raise OSError(36, "Resource deadlock avoided")
            self.held[key] = fd
        else:
            self.held.pop(key, None)


@pytest.fixture
def windows(monkeypatch):
    fake = FakeMsvcrt()
    monkeypatch.setitem(sys.modules, "msvcrt", fake)
    monkeypatch.setattr(_platform, "WINDOWS", True)
    if not hasattr(os.path, "isjunction"):  # pragma: no cover - 3.12 has it
        monkeypatch.setattr(os.path, "isjunction", lambda p: False, raising=False)
    return fake


def test_windows_lock_writes_pid_and_locks_past_it(tmp_path, windows):
    p = str(tmp_path / "sweetspot.lock")
    fd = _platform.lock_file(p)
    try:
        assert windows.calls == [("lock", _platform.LOCK_OFFSET)]
        assert Path(p).read_bytes() == str(os.getpid()).encode()
    finally:
        _platform.unlock_file(fd)
        os.close(fd)
    assert windows.calls[-1] == ("unlock", _platform.LOCK_OFFSET) and not windows.held


def test_windows_busy_lock_reports_the_other_pid(tmp_path, windows):
    p = str(tmp_path / "sweetspot.lock")
    fd = _platform.lock_file(p)
    try:
        with pytest.raises(_platform.LockBusy) as e:
            _platform.lock_file(p)
        assert e.value.pid == str(os.getpid())
    finally:
        _platform.unlock_file(fd)
        os.close(fd)
    fd2 = _platform.lock_file(p)  # released: a retry in the same process works (AC2)
    _platform.unlock_file(fd2)
    os.close(fd2)


def test_windows_open_nofollow_refuses_links(tmp_path, windows):
    target = tmp_path / "real"
    target.write_bytes(b"x")
    link = tmp_path / "link"
    link.symlink_to(target)
    with pytest.raises(OSError, match="link"):
        _platform.open_nofollow(link, os.O_RDONLY)
    os.close(_platform.open_nofollow(target, os.O_RDONLY))


def test_windows_has_no_dir_fsync_or_mode_check(tmp_path, windows):
    _platform.fsync_dir(tmp_path)  # no-op, must not raise
    k = tmp_path / "k"
    k.write_bytes(b"k" * 32)
    k.chmod(0o644)
    assert _platform.key_permissions_problem(k) is False


def test_posix_branch_is_unchanged(tmp_path):
    p = str(tmp_path / "l")
    fd = _platform.lock_file(p)
    try:
        with pytest.raises(_platform.LockBusy):
            _platform.lock_file(p)
    finally:
        os.close(fd)
    k = tmp_path / "k"
    k.write_bytes(b"k" * 32)
    k.chmod(0o644)
    assert _platform.key_permissions_problem(k) is True


def test_a_malformed_midi_message_is_skipped_and_logged(caplog):
    """The tail of a SysEx whose start was lost isn't a message: the next one is still read."""
    from sweetspot.wire import PollingInput
    got = [([0x45, 0x00, 0xF7], 0.0), ([0xC0, 0x03], 0.0)]

    class Rt:
        def get_message(self):
            return got.pop(0) if got else None
    port = PollingInput.__new__(PollingInput)
    port._rt = Rt()
    assert [bytes(m.bytes()) for m in port.iter_pending()] == [b"\xc0\x03"]
    assert "malformed MIDI message: 45 00 f7" in caplog.text
