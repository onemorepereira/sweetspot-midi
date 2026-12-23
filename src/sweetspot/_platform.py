"""OS-specific file primitives (design ADR-14 of docs/web/design.md).

The POSIX branch of each function is the code that was reviewed in device.py / ops.py, moved here
unchanged. The Windows branch exists so the package imports and runs there.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

WINDOWS = sys.platform == "win32"
LOCK_OFFSET = 1 << 20  # Windows: lock a byte past the pid text, so the pid stays readable

NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
NONBLOCK = getattr(os, "O_NONBLOCK", 0)  # Windows has no FIFOs in the file system
DIRECTORY = getattr(os, "O_DIRECTORY", 0)
BINARY = getattr(os, "O_BINARY", 0)


class LockBusy(Exception):
    """The lock is held by another process; `pid` is what that process wrote (or "?")."""

    def __init__(self, pid: str):
        super().__init__(pid)
        self.pid = pid


APP, OLD_APP = "sweetspot", "ms50gp"  # until 2026-12 the program was called ms50gp


def config_dir(app: str = APP) -> Path:
    """``$XDG_CONFIG_HOME/<app>``, else ``~/.config/<app>``."""
    return Path(os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")) / app


# The lock keeps the old name, so an older copy of the program and this one never use the pedal at the same time.
def default_lock_path() -> str:
    if WINDOWS:
        base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
        os.makedirs(os.path.join(base, OLD_APP), exist_ok=True)
        return os.path.join(base, OLD_APP, f"{OLD_APP}.lock")
    run = os.environ.get("XDG_RUNTIME_DIR")
    return os.path.join(run, f"{OLD_APP}.lock") if run else f"/tmp/{OLD_APP}-{os.getuid()}.lock"  # type: ignore[attr-defined,unused-ignore]


def open_nofollow(path: str | os.PathLike[str], flags: int, mode: int = 0o777) -> int:
    """os.open that refuses a symlink (POSIX: O_NOFOLLOW; Windows: symlink or junction check)."""
    if WINDOWS:
        if os.path.islink(path) or os.path.isjunction(path):
            raise OSError(f"refusing to follow a link: {path}")
        return os.open(path, flags | BINARY, mode)
    return os.open(path, flags | NOFOLLOW, mode)


def _read_pid(fd: int) -> str:
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        return os.read(fd, 32).decode(errors="replace").strip() or "?"
    except OSError:
        return "?"


def lock_file(path: str) -> int:
    """Take the exclusive, non-blocking pedal lock; write our pid. Raises LockBusy."""
    if WINDOWS:
        import msvcrt

        fd = open_nofollow(path, os.O_RDWR | os.O_CREAT, 0o600)  # adds O_BINARY
        try:
            os.lseek(fd, LOCK_OFFSET, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)  # type: ignore[attr-defined,unused-ignore]
        except OSError:
            other = _read_pid(fd)
            os.close(fd)
            raise LockBusy(other) from None
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, str(os.getpid()).encode())
        return fd
    import fcntl

    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        other = os.read(fd, 32).decode(errors="replace").strip() or "?"
        os.close(fd)
        raise LockBusy(other) from None
    os.ftruncate(fd, 0)
    os.write(fd, str(os.getpid()).encode())
    return fd


def unlock_file(fd: int) -> None:
    """Release the lock before the fd is closed. POSIX: closing releases the flock (no-op here)."""
    if WINDOWS:
        import msvcrt

        try:
            os.lseek(fd, LOCK_OFFSET, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)  # type: ignore[attr-defined,unused-ignore]
        except OSError:
            pass  # not locked (already released); closing the fd is all that's left


def fsync_dir(path: str | os.PathLike[str], *, directory_flag: bool = False) -> None:
    """Make a directory's entries durable. Windows: not possible through os.open (no-op)."""
    if WINDOWS:
        return
    dfd = os.open(path, os.O_RDONLY | (DIRECTORY if directory_flag else 0))
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def key_permissions_problem(path: Path) -> bool:
    """True if the key file is readable or writable by other users (POSIX mode bits only)."""
    if WINDOWS:
        return False
    return bool(path.stat().st_mode & 0o077)
