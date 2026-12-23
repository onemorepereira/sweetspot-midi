"""Protections a write relies on when something changes between its steps (ops.py)."""

import pytest
from fake import FakePedal

from sweetspot import ops
from sweetspot.patch import Patch


def test_the_slot_selected_after_the_first_check_is_not_written(tmp_path, monkeypatch):
    f = FakePedal()
    save = ops.save_pedal_copy

    def then_selected(*a):
        f.current = 85  # the owner steps to it while its backup is being stored
        return save(*a)
    monkeypatch.setattr(ops, "save_pedal_copy", then_selected)
    with pytest.raises(ops.UsageError, match="is the patch selected on the pedal; nothing was written"):
        ops.safe_write(f, 85, Patch(f.slots[1]).renamed("New Sound").raw, tmp_path, sleep=lambda s: None)
    assert f.writes == []


def test_a_backup_file_is_never_overwritten(tmp_path):
    f = FakePedal()
    first = ops.save_pedal_copy(f.ident, 85, f.slots[85], tmp_path)
    with pytest.raises(ops.OpError):
        ops.save_pedal_copy(f.ident, 85, f.slots[1], tmp_path)
    assert first.read_bytes() == f.slots[85]
