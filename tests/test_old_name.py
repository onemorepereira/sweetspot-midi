"""What was kept in ~/.config/ms50gp, from when the program was called ms50gp (until 2026-12), is not lost."""
import hashlib
import hmac

import pytest

from sweetspot import ops


@pytest.fixture
def old_home(tmp_path, monkeypatch):
    monkeypatch.delenv("SWEETSPOT_ORIGIN_KEY", raising=False)
    monkeypatch.delenv("MS50GP_ORIGIN_KEY", raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    old = tmp_path / "ms50gp" / "origin.key"
    old.parent.mkdir(mode=0o700)
    old.write_bytes(b"o" * 32)
    old.chmod(0o600)
    return old, tmp_path / "sweetspot" / "origin.key"


def test_the_old_programs_key_is_copied_so_its_backups_stay_trusted(old_home):
    old, new = old_home
    signed = hmac.new(b"o" * 32, b"x", hashlib.sha256).hexdigest()
    ops.key_ready()
    assert ops._key_path() == old and not new.exists()  # looking doesn't copy
    assert ops._mac("x") == signed
    assert new.read_bytes() == old.read_bytes() == b"o" * 32
    assert new.stat().st_mode & 0o777 == 0o600
    old.unlink()
    assert ops._mac("x") == signed  # it stands on its own


def test_a_key_of_its_own_wins_over_the_old_one(old_home):
    old, new = old_home
    new.parent.mkdir(mode=0o700)
    new.write_bytes(b"n" * 32)
    new.chmod(0o600)
    assert ops._key() == b"n" * 32 and old.read_bytes() == b"o" * 32


def test_a_damaged_old_key_is_refused_not_replaced(old_home):
    old, new = old_home
    old.write_bytes(b"short")
    with pytest.raises(ops.OpError, match="damaged"):
        ops._key()
    assert not new.exists()


def test_the_old_key_is_used_when_it_cannot_be_copied(old_home, monkeypatch, caplog):
    def full(*a):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(ops, "_new_key", full)
    assert ops._key() == b"o" * 32 and "couldn't be copied" in caplog.text


def test_the_old_environment_variable_still_works(old_home, tmp_path, monkeypatch):
    k = tmp_path / "mine.key"
    k.write_bytes(b"e" * 32)
    k.chmod(0o600)
    monkeypatch.setenv("MS50GP_ORIGIN_KEY", str(k))
    assert ops._key() == b"e" * 32
