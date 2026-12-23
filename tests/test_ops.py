import json
from pathlib import Path

import pytest
from fake import FakePedal

from sweetspot import ops
from sweetspot.patch import Patch, PatchError


def new_patch(fake, name="New Sound"):
    return Patch(fake.slots[1]).renamed(name).raw


# ---- safe_write (ADR-4 table) ------------------------------------------------------------------
def test_safe_write_ok(tmp_path):
    f = FakePedal()
    old = f.slots[85]
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert res.code == 0 and "verified" in res.message
    assert f.slots[85] == new_patch(f)
    assert res.backup.read_bytes() == old


def test_safe_write_no_ack_but_verified(tmp_path):
    f = FakePedal()
    f.write_ack = False
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert res.code == 0 and any("did not acknowledge" in w for w in res.warnings)


def test_safe_write_not_written(tmp_path):
    f = FakePedal()
    f.write_ack, f.store_on_write = False, False
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert res.code == 4 and "was not changed" in res.message


def test_safe_write_mismatch_exit5_prints_restore(tmp_path):
    f = FakePedal()
    f.store_mangled = True
    slept = []
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=slept.append)
    assert res.code == 5
    assert f"sweetspot write {res.backup} 86 --yes" in res.message  # the pedal shows slot 85 as 86
    assert slept == [1.0]  # one delayed re-read (assumption A-W)
    assert len(f.writes) == 1  # never re-writes by itself


def test_safe_write_readback_fails_exit5(tmp_path):
    f = FakePedal()
    f.read_fail_after_write = True
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert res.code == 5 and "restore with" in res.message


def test_safe_write_refuses_other_model(tmp_path):
    f = FakePedal(model="MS-70CDR+")
    with pytest.raises(ops.OpError, match="only writes to an MS-50G\\+"):
        ops.safe_write(f, 85, new_patch(f), tmp_path)
    assert f.writes == []


def test_safe_write_refuses_untested_firmware_unless_allowed(tmp_path):
    f = FakePedal(firmware="1.20")
    with pytest.raises(ops.OpError, match="--allow-untested-firmware"):
        ops.safe_write(f, 85, new_patch(f), tmp_path)
    assert f.writes == []
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None, allow_untested_firmware=True)
    assert res.code == 0 and any("1.20" in w for w in res.warnings)


def test_stale_tail_difference_still_verifies(tmp_path):
    f = FakePedal()
    f.store_tail = bytes([0xAA]) * 848
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert res.code == 0 and f.slots[85] != new_patch(f)  # bytes differ only in the tail


def test_identical_content_not_written(tmp_path):
    f = FakePedal()
    res = ops.safe_write(f, 85, f.slots[85], tmp_path)
    assert res.code == 0 and "nothing written" in res.message and f.writes == []


def test_pre_write_read_failure_aborts_without_writing(tmp_path):
    f = FakePedal()
    f.corrupt_read_at = 85
    with pytest.raises(ops.OpError, match="nothing was written"):
        ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert f.writes == []


def test_backup_file_never_overwritten(tmp_path):
    f = FakePedal()
    ops.safe_write(f, 85, new_patch(f, "A"), tmp_path, sleep=lambda s: None)
    with pytest.raises(ops.OpError, match="refusing to overwrite"):
        ops.safe_write(f, 85, new_patch(f, "B"), tmp_path, sleep=lambda s: None)
    assert f.writes == [85]


def test_timestamped_dirs_unique():
    from pathlib import Path
    assert len({ops.timestamped_dir(Path("/x")) for _ in range(50)}) == 50


# ---- backup ------------------------------------------------------------------------------------
def test_backup_writes_100_and_manifest_last(tmp_path):
    f = FakePedal()
    d = tmp_path / "b"
    ops.backup(f, d)
    m = json.loads((d / "manifest.json").read_text())
    assert m["model"] == "MS-50G+" and m["format"] == 1 and len(m["slots"]) == 100
    assert m["slots"][7]["name"] == "Patch 07"
    assert len(list(d.glob("slot-*.bin"))) == 100


def test_backup_corrupt_slot_no_manifest(tmp_path):
    f = FakePedal()
    f.corrupt_read_at = 40
    d = tmp_path / "b"
    with pytest.raises(ops.OpError, match="Backup incomplete"):
        ops.backup(f, d)
    assert not (d / "manifest.json").exists()
    assert len(list(d.glob("slot-*.bin"))) == 40


def test_backup_refuses_nonempty_dir(tmp_path):
    (tmp_path / "x").write_text("hi")
    with pytest.raises(ops.UsageError, match="not empty"):
        ops.backup(FakePedal(), tmp_path)


# ---- restore -----------------------------------------------------------------------------------
@pytest.fixture
def backed_up(tmp_path):
    f = FakePedal()
    d = tmp_path / "b"
    ops.backup(f, d)
    return f, d


def test_restore_skips_unchanged_and_restores_changed(backed_up, tmp_path):
    f, d = backed_up
    original = list(f.slots)
    f.slots[3] = new_patch(f, "Edited 3")
    f.slots[90] = new_patch(f, "Edited 90")
    plan = ops.plan_restore(f, d)
    assert [s for s, _, _ in plan] == [3, 90]
    res = ops.restore(f, d, tmp_path / "bk", sleep=lambda s: None)
    assert res.code == 0 and f.slots == original and f.writes == [3, 90]
    assert len({r.backup.parent for r in res.results}) == 1  # one timestamped dir


def test_restore_stops_at_first_failure(backed_up, tmp_path):
    f, d = backed_up
    for s in (3, 4, 5):
        f.slots[s] = new_patch(f, f"Edited {s}")
    f.write_ack, f.store_on_write = False, False
    res = ops.restore(f, d, tmp_path / "bk", sleep=lambda s: None)
    assert res.code == 4 and f.writes == [3] and "completed: none" in res.message


@pytest.mark.parametrize("damage", ["no_manifest", "bad_sha", "other_model", "bad_json"])
def test_restore_refuses_bad_backup(backed_up, tmp_path, damage):
    f, d = backed_up
    m = d / "manifest.json"
    if damage == "no_manifest":
        m.unlink()
    elif damage == "bad_sha":
        (d / "slot-10.bin").write_bytes(new_patch(f, "Tampered"))
    elif damage == "other_model":
        m.write_text(m.read_text().replace("MS-50G+", "MS-70CDR+"))
    else:
        m.write_text("{")
    with pytest.raises(ops.UsageError):
        ops.plan_restore(f, d)
    assert f.writes == []


def test_partial_restore_is_not_reported_as_nothing_changed(backed_up, tmp_path):
    f, d = backed_up
    for s in (3, 4):
        f.slots[s] = new_patch(f, f"Edited {s}")
    real_write = f.write_slot

    def write(slot, data, timeout=5.0):  # first slot lands, second is silently ignored
        if slot == 4:
            f.writes.append(slot)
            return False
        return real_write(slot, data, timeout)

    f.write_slot = write
    res = ops.restore(f, d, tmp_path / "bk", sleep=lambda s: None)
    assert res.code == ops.PARTIAL_RESTORE and "completed: 04" in res.message


@pytest.mark.parametrize("damage", ["reordered", "missing_file"])
def test_restore_refuses_inconsistent_backup(backed_up, damage):
    _f, d = backed_up
    m = d / "manifest.json"
    if damage == "reordered":
        j = json.loads(m.read_text())
        j["slots"][0], j["slots"][1] = j["slots"][1], j["slots"][0]
        m.write_text(json.dumps(j))
    else:
        (d / "slot-50.bin").unlink()
    with pytest.raises(ops.UsageError):
        ops.load_backup(d)


def test_backup_refuses_file_path(tmp_path):
    p = tmp_path / "afile"
    p.write_text("x")
    with pytest.raises(ops.UsageError, match="is a file"):
        ops.backup(FakePedal(), p)


def test_restore_preread_failure_after_progress_is_partial(backed_up, tmp_path):
    f, d = backed_up
    f.slots[3] = new_patch(f, "Edited 3")
    f.slots[7] = new_patch(f, "Edited 7")
    real_read = f.read_slot

    def read(slot):
        if slot == 7 and f.writes:  # after slot 3 was written, slot 7 becomes unreadable
            raise ops.ProtocolError("Pedal did not answer read slot 7 (46) within 2s.")
        return real_read(slot)

    f.read_slot = read
    res = ops.restore(f, d, tmp_path / "bk", sleep=lambda s: None)
    assert res.code == ops.PARTIAL_RESTORE and "completed: 04" in res.message


def test_restore_any_failure_after_progress_is_partial(backed_up, tmp_path, monkeypatch):
    f, d = backed_up
    f.slots[3] = new_patch(f, "Edited 3")
    f.slots[4] = new_patch(f, "Edited 4")
    real = ops._durable_write

    def durable(path, data, exclusive=False):
        if path.name == "slot-04.bin":
            raise OSError(28, "No space left on device")
        return real(path, data, exclusive=exclusive)

    monkeypatch.setattr(ops, "_durable_write", durable)
    res = ops.restore(f, d, tmp_path / "bk", sleep=lambda s: None)
    assert res.code == ops.PARTIAL_RESTORE and "completed: 04" in res.message and "No space" in res.message


def test_backup_dir_is_absolute(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert ops.timestamped_dir(Path("backups")).is_absolute()


def _mutate(raw, fn):
    b = bytearray(raw)
    fn(b)
    return bytes(b)


def test_all_real_patches_pass_structural_checks():
    for f in sorted((Path(__file__).parent / "fixtures").glob("slot-*.bin")):
        assert ops.structural_problems(Patch(f.read_bytes())) == [], f.name


@pytest.mark.parametrize("what", ["header_id", "param_over_max", "name_ctrl", "name_tail"])
def test_malformed_patches_are_refused(what):
    from sweetspot.patch import Patch
    raw = (Path(__file__).parent / "fixtures" / "slot-42.bin").read_bytes()
    p = Patch(raw)
    noff = p.chunks[b"NAME"][0]
    eoff = p.chunks[b"EDTB"][0]
    if what == "header_id":
        bad = _mutate(raw, lambda b: b.__setitem__(slice(36, 40), (0x0BADF00D).to_bytes(4, "little")))
    elif what == "param_over_max":
        def f(b):
            v = int.from_bytes(b[eoff:eoff + 24], "little") | (0xFFF << 30)  # first param = 4095
            b[eoff:eoff + 24] = v.to_bytes(24, "little")
        bad = _mutate(raw, f)
    elif what == "name_ctrl":
        bad = _mutate(raw, lambda b: b.__setitem__(slice(noff, noff + 4), b"\x01\xff\x00\x7f"))
    else:
        bad = _mutate(raw, lambda b: b.__setitem__(noff + 30, 0x41))
    with pytest.raises(ops.UsageError, match="malformed|unknown"):
        ops.validate_patch(bad, allow_unknown_effects=what != "header_id")
    if what == "header_id":  # the flag must not wave through a header/EDTB mismatch
        with pytest.raises(ops.UsageError, match="malformed"):
            ops.validate_patch(bad, allow_unknown_effects=True)


@pytest.mark.parametrize("content", ['[1, 2]', '{"format": 1, "model": "MS-50G+", "slots": [{"slot": 0.0}]}',
                                     b"\xff\xfe"])
def test_malformed_manifest_is_usage_error(backed_up, content):
    _, d = backed_up
    m = d / "manifest.json"
    if isinstance(content, bytes):
        m.write_bytes(content)
    else:
        m.write_text(content)
    with pytest.raises(ops.UsageError):
        ops.load_backup(d)


@pytest.mark.parametrize("what", ["dup_edtb", "padding", "short_name", "txe1_ctrl", "tempo_bits", "edtb_high"])
def test_more_malformed_shapes_refused(what):
    import struct

    from sweetspot.patch import Patch
    raw = (Path(__file__).parent / "fixtures" / "slot-42.bin").read_bytes()
    p = Patch(raw)
    b = bytearray(raw)
    if what == "dup_edtb":  # garbage EDTB first, the real one after: parser keeps the last
        eo, el = p.chunks[b"EDTB"]
        length = struct.unpack_from("<I", raw, 4)[0]
        junk = b"EDTB" + struct.pack("<I", el) + b"\xff" * el
        b = bytearray(raw[: eo - 8] + junk + raw[eo - 8 :])
        struct.pack_into("<I", b, 4, length + len(junk))
        b = b[:848]
    elif what == "padding":
        b[22] = 7
    elif what == "short_name":
        b[26] = ord("Z") if b[26] != ord("Z") else ord("Y")
    elif what == "txe1_ctrl":
        to, tl = p.chunks[b"TXE1"]
        assert tl, "fixture needs a comment"
        b[to] = 0x1B
    elif what == "tempo_bits":
        b[p.chunks[b"PRM2"][0] + 30] |= 0x01
    else:
        eo, _ = p.chunks[b"EDTB"]
        b[eo + 23] |= 0x80
    with pytest.raises(ops.UsageError, match="malformed|not a valid"):
        ops.validate_patch(bytes(b), allow_unknown_effects=True)


def _odd(raw):
    """A pedal patch our file checks refuse: a non-ASCII byte in its comment."""
    to, tl = Patch(raw).chunks[b"TXE1"]
    assert tl, "fixture needs a comment"
    b = bytearray(raw)
    b[to] = 0xE9
    return bytes(b)


def _slot_with_comment(f):
    return next(s for s in range(100) if s not in (f.current, 1) and Patch(f.slots[s]).chunks[b"TXE1"][1])


def test_overwriting_an_odd_pedal_patch_leaves_a_restorable_backup(tmp_path):
    # pass 6/7: a pedal patch our file checks would refuse is still backed up AND writable back
    f = FakePedal()
    s = _slot_with_comment(f)
    f.slots[s] = _odd(f.slots[s])
    with pytest.raises(ops.UsageError):
        ops.validate_patch(f.slots[s])  # as a file of unknown origin it is refused
    assert ops.safe_write(f, s, new_patch(f), tmp_path / "w", sleep=lambda x: None).code == 0
    bk = next((tmp_path / "w").rglob(f"slot-{s:02d}.bin"))
    assert ops.pedal_origin(bk, bk.read_bytes(), f.identity())
    r2 = ops.safe_write(f, s, bk.read_bytes(), tmp_path / "w2", sleep=lambda x: None, from_pedal=True)
    assert r2.code == 0 and Patch(f.slots[s]).content == Patch(bk.read_bytes()).content


def test_pedal_origin_needs_matching_record(tmp_path):
    ident = FakePedal().identity()
    f = tmp_path / "slot-05.bin"
    f.write_bytes(b"abc")
    assert not ops.pedal_origin(f, b"abc", ident)  # no record
    ops._durable_write(ops._origin_path(f), b'{"source": "pedal", "sha256": "0"}')
    assert not ops.pedal_origin(f, b"abc", ident)  # wrong checksum


@pytest.mark.parametrize("model,firmware", [("MS-70CDR+", "1.10"), ("MS-50G+", "1.50")])
def test_backups_from_another_model_or_firmware_are_not_trusted(tmp_path, model, firmware):
    import hashlib
    ident = FakePedal().identity()
    f = tmp_path / "slot-05.bin"
    f.write_bytes(b"abc")
    digest = hashlib.sha256(b"abc").hexdigest()
    rec = {"source": "pedal", "model": model, "firmware": firmware, "sha256": digest,
           "mac": ops._mac("origin", model, firmware, digest)}  # even correctly signed
    ops._durable_write(ops._origin_path(f), json.dumps(rec).encode())
    assert not ops.pedal_origin(f, b"abc", ident)


def test_origin_record_needs_this_installs_signature(tmp_path):
    import hashlib
    ident = FakePedal().identity()
    f = tmp_path / "slot-05.bin"
    f.write_bytes(b"abc")
    digest = hashlib.sha256(b"abc").hexdigest()
    rec = {"source": "pedal", "model": "MS-50G+", "firmware": ident.firmware, "sha256": digest}
    ops._durable_write(ops._origin_path(f), json.dumps({**rec, "mac": "0" * 64}).encode())
    assert not ops.pedal_origin(f, b"abc", ident)  # forged / another install's record
    ops._origin_path(f).unlink()
    ops._durable_write(ops._origin_path(f), json.dumps(
        {**rec, "mac": ops._mac("origin", "MS-50G+", ident.firmware, digest)}).encode())
    assert ops.pedal_origin(f, b"abc", ident)


def test_restore_skips_the_selected_slot_and_says_how_to_finish(backed_up, tmp_path):
    f, d = backed_up
    f.slots[3] = new_patch(f, "Edited 3")
    f.slots[8] = new_patch(f, "Edited 8")
    f.current = 8
    res = ops.restore(f, d, tmp_path / "bk", sleep=lambda s: None)
    assert res.code == ops.PARTIAL_RESTORE and "slot 09 was skipped" in res.message
    assert f.writes == [3] and "sweetspot restore" in res.message


def test_restore_of_own_backup_writes_back_odd_pedal_bytes(tmp_path):
    # ADR-10: bytes this install backed up are written back as-is, even if file checks would refuse them
    f = FakePedal()
    s = _slot_with_comment(f)
    odd = _odd(f.slots[s])
    f.slots[s] = odd
    ops.backup(f, tmp_path / "bk")
    f.slots[s] = new_patch(f, "Changed")
    res = ops.restore(f, tmp_path / "bk", tmp_path / "w", sleep=lambda x: None)
    assert res.code == 0, res.message
    assert Patch(f.slots[s]).content == Patch(odd).content


def test_restore_of_untrusted_backup_checks_every_slot_first(tmp_path):
    import hashlib
    f = FakePedal()
    s = _slot_with_comment(f)
    ops.backup(f, tmp_path / "bk")
    d = tmp_path / "bk"
    odd = _odd(f.slots[s])
    (d / f"slot-{s:02d}.bin").write_bytes(odd)  # edited by hand: the manifest MAC no longer holds
    m = json.loads((d / "manifest.json").read_text())
    m["slots"][s]["sha256"] = hashlib.sha256(odd).hexdigest()
    (d / "manifest.json").write_text(json.dumps(m))
    f.slots[3] = new_patch(f, "Edited 3")
    with pytest.raises(ops.UsageError, match="checked like any file"):
        ops.restore(f, d, tmp_path / "w", sleep=lambda x: None)
    assert f.writes == []


def test_restore_failing_slot_gets_settle_reread(backed_up, tmp_path):
    f, d = backed_up
    f.slots[3] = new_patch(f, "Edited 3")
    f.write_ack, f.store_on_write = False, False
    slept = []
    res = ops.restore(f, d, tmp_path / "bk", sleep=slept.append)
    assert res.code == 4 and ops.SETTLE_S in slept


def test_rename_refuses_blank_name():
    raw = (Path(__file__).parent / "fixtures" / "slot-42.bin").read_bytes()
    with pytest.raises(PatchError):
        Patch(raw).renamed("   ")


def test_backup_refuses_another_model(tmp_path):
    with pytest.raises(ops.OpError, match="only backs up"):
        ops.backup(FakePedal(model="MS-70CDR+"), tmp_path / "bk")


def test_rename_refuses_if_slot_changed_since_read(tmp_path):
    f = FakePedal()
    before = f.slots[30]
    f.slots[30] = new_patch(f, "Auto Saved")
    with pytest.raises(ops.OpError, match="changed since it was read"):
        ops.safe_write(f, 30, Patch(before).renamed("X").raw, tmp_path, expect_old=before,
                       sleep=lambda s: None, from_pedal=True)
    assert f.writes == []


def test_change_between_backup_and_upload_aborts(tmp_path):
    f = FakePedal()
    real = f.read_slot
    n = {"i": 0}

    def read(slot):
        n["i"] += 1
        if n["i"] == 2:  # the pre-upload re-read sees a late AUTO SAVE
            f.slots[slot] = new_patch(f, "Late")
        return real(slot)
    f.read_slot = read
    with pytest.raises(ops.OpError, match="changed while it was being backed up"):
        ops.safe_write(f, 40, new_patch(f), tmp_path, sleep=lambda s: None)
    assert f.writes == []


def test_not_written_gets_settle_reread(tmp_path):
    f = FakePedal()
    f.write_ack, f.store_on_write = False, False
    r = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert r.code == 4
    f2 = FakePedal()
    f2.write_ack, f2.store_on_write = False, False
    data = new_patch(f2, "Late Land")

    def sleep(s):
        if s >= ops.SETTLE_S:
            f2.slots[85] = data  # the write lands during the settle wait
    r2 = ops.safe_write(f2, 85, data, tmp_path / "2", sleep=sleep)
    assert r2.code == 0 and "late" in r2.message


def test_corrupt_old_contents_hint_is_accurate(tmp_path):
    f = FakePedal()
    f.slots[85] = b"\xff" * 848
    f.store_mangled = True
    r = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert r.code == 5 and "corrupt data before" in r.message and "sweetspot write" not in r.message


def test_every_backup_taken_can_be_written_back(tmp_path):
    # property: whatever safe_write backs up passes validate_patch, or is unparseable raw data
    from sweetspot.patch import Patch, PatchError
    f = FakePedal()
    for slot in (1, 2, 3):
        ops.safe_write(f, slot, new_patch(f, f"Prop {slot}"), tmp_path / str(slot), sleep=lambda s: None)
    for bk in tmp_path.rglob("slot-*.bin"):
        data = bk.read_bytes()
        try:
            Patch(data)
        except PatchError:
            continue
        ops.validate_patch(data, allow_unknown_effects=True)


def test_real_backups_all_valid_if_present():
    root = Path(__file__).parent.parent / "backups"
    files = sorted(root.glob("*/slot-*.bin"))
    if not files:
        pytest.skip("no local backups (gitignored)")
    for f in files:
        ops.validate_patch(f.read_bytes(), allow_unknown_effects=True)


def test_nested_new_backup_dirs_are_created(tmp_path):
    ops._durable_write(tmp_path / "a" / "b" / "c" / "x.bin", b"1", exclusive=True)
    assert (tmp_path / "a" / "b" / "c" / "x.bin").read_bytes() == b"1"


def test_restore_settle_recheck_catches_late_change(backed_up, tmp_path):
    f, d = backed_up
    f.slots[3] = new_patch(f, "Edited 3")
    late = new_patch(f, "Late Autosave")

    def sleep(s):
        if s >= ops.SETTLE_S:  # a late AUTO SAVE lands during the settle window
            f.slots[3] = late
    res = ops.restore(f, d, tmp_path / "bk", sleep=sleep)
    assert res.code == 5 and "later it holds different data" in res.message


@pytest.mark.parametrize("content", [b"", b"short"])
def test_damaged_install_key_is_refused(tmp_path, monkeypatch, content):
    k = tmp_path / "bad.key"
    k.write_bytes(content)
    k.chmod(0o600)
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(k))
    with pytest.raises(ops.OpError, match="damaged"):
        ops._mac("x")


def test_world_readable_install_key_is_refused(tmp_path, monkeypatch):
    k = tmp_path / "open.key"
    k.write_bytes(b"k" * 32)
    k.chmod(0o644)
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(k))
    with pytest.raises(ops.OpError, match="chmod 600"):
        ops._mac("x")


def test_restore_warning_printed_once_not_per_slot(tmp_path):
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    m = json.loads((tmp_path / "bk" / "manifest.json").read_text())
    del m["mac"]  # an unsigned (older) backup
    (tmp_path / "bk" / "manifest.json").write_text(json.dumps(m))
    for s in (3, 4, 5):
        f.slots[s] = new_patch(f, f"Edited {s}")
    res = ops.restore(f, tmp_path / "bk", tmp_path / "w", sleep=lambda x: None)
    assert res.code == 0 and len(res.warnings) == 1 and all(not r.warnings for r in res.results)


def test_restore_partial_code_does_not_depend_on_patch_names(tmp_path):
    # pass 12: a slot named "nothing written" was misread as a no-op; the uploaded flag decides
    f = FakePedal()
    f.slots[3] = Patch(f.slots[3]).renamed("nothing written").raw
    ops.backup(f, tmp_path / "bk")
    f.slots[3] = Patch(f.slots[3]).renamed("Edited 3").raw
    f.slots[4] = Patch(f.slots[4]).renamed("Edited 4").raw
    real = f.write_slot
    def flaky(slot, data):
        if slot == 4:
            return False  # rejected; slot stays as it was
        return real(slot, data)
    f.write_slot = flaky
    res = ops.restore(f, tmp_path / "bk", tmp_path / "w", sleep=lambda x: None)
    assert res.code == ops.PARTIAL_RESTORE and "04" in res.message


def test_restore_warns_once_when_playing_patch_matches_a_restored_slot(tmp_path):
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    x = Patch(f.slots[3]).renamed("Shared X").raw
    f.slots[5] = x
    f.slots[6] = x
    f.current = 6  # slot 6 plays X; slot 5 holds X and differs from the backup
    res = ops.restore(f, tmp_path / "bk", tmp_path / "w", sleep=lambda x: None)
    hits = [w for w in res.warnings if "identical to the previous contents" in w]
    assert len(hits) == 1 and "06" in hits[0]


def test_exit5_restore_hint_repeats_backup_dir(tmp_path):
    f = FakePedal()
    f.write_slot = lambda slot, data: (f.slots.__setitem__(slot, Patch(f.slots[9]).raw), True)[1]  # garbled store
    res = ops.safe_write(f, 5, Patch(f.slots[3]).renamed("New").raw, ops.timestamped_dir(tmp_path / "bk"),
                         sleep=lambda x: None)
    assert res.code == 5 and f"--backup-dir {tmp_path / 'bk'}" in res.message


def test_restore_playing_warning_only_for_written_slots(tmp_path):
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    x = Patch(f.slots[3]).renamed("Shared X").raw
    f.slots[5] = x
    f.slots[6] = x
    f.current = 6
    f.write_slot = lambda slot, data: False  # rejected: nothing written
    res = ops.restore(f, tmp_path / "bk", tmp_path / "w", sleep=lambda x: None)
    assert res.code == 4 and not any("identical to the previous contents" in w for w in res.warnings)


def test_key_path_that_is_a_directory_is_refused(tmp_path, monkeypatch):
    d = tmp_path / "keydir"
    d.mkdir()
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(d))
    with pytest.raises(ops.OpError):
        ops._mac("x")


def test_prepare_write_plan_matches_cli_checks(tmp_path):
    f = FakePedal()
    new = Patch(f.slots[3]).renamed("Planned").raw
    plan = ops.prepare_write(f, 5, data=new, backup_root=tmp_path / "b")
    assert not plan.noop and plan.message.startswith('Would overwrite slot 06') and not plan.from_pedal
    assert ops.prepare_write(f, 5, data=f.slots[5], backup_root=tmp_path / "b").noop
    with pytest.raises(ops.UsageError, match="selected"):
        ops.prepare_write(f, f.current, data=new, backup_root=tmp_path / "b")
    with pytest.raises(ops.UsageError, match="Name must be"):
        ops.prepare_write(f, 5, rename_to="Bad(name)", backup_root=tmp_path / "b")
    assert f.writes == []


def test_run_plan_refuses_a_slot_changed_since_the_preview(tmp_path):
    f = FakePedal()
    plan = ops.prepare_write(f, 5, data=Patch(f.slots[3]).renamed("Planned").raw, backup_root=tmp_path / "b")
    f.slots[5] = Patch(f.slots[5]).renamed("Changed meanwhile").raw  # e.g. edited on the pedal
    with pytest.raises(ops.OpError, match="changed since it was read"):
        ops.run_plan(f, plan, tmp_path / "b", sleep=lambda x: None)
    assert f.writes == []


def test_restore_refuses_when_the_plan_changed_since_the_preview(tmp_path):
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    f.slots[5] = Patch(f.slots[5]).renamed("Edited 5").raw
    view = ops.plan_view(ops.prepare_restore(f, tmp_path / "bk"))
    f.slots[6] = Patch(f.slots[6]).renamed("Edited 6").raw  # a slot the user never saw
    with pytest.raises(ops.UsageError, match="changed since the preview"):
        ops.restore(f, tmp_path / "bk", tmp_path / "w", sleep=lambda x: None, expect_plan=view)
    assert f.writes == []
    view = ops.plan_view(ops.prepare_restore(f, tmp_path / "bk"))
    assert ops.restore(f, tmp_path / "bk", tmp_path / "w", sleep=lambda x: None, expect_plan=view).code == 0


def test_restore_preview_includes_backup_contents(tmp_path):
    f = FakePedal()
    ops.backup(f, tmp_path / "bk")
    f.slots[5] = Patch(f.slots[5]).renamed("Edited 5").raw
    rp = ops.prepare_restore(f, tmp_path / "bk")
    view = ops.plan_view(rp)
    rp.wanted[5] = Patch(rp.wanted[5]).renamed(Patch(rp.wanted[5]).name).raw[:-1] + b"\x01"
    assert ops.plan_view(rp)[:2] == view[:2] and ops.plan_view(rp) != view  # same names, other bytes


def _with_unknown_effect(raw: bytes, unknown: int = 0x0B000010) -> bytes:
    p = Patch(raw)
    buf = bytearray(raw)
    off = p.chunks[b"EDTB"][0]
    v = int.from_bytes(buf[off : off + 24], "little")
    buf[off : off + 24] = ((v & ~(((1 << 29) - 1) << 1)) | (unknown << 1)).to_bytes(24, "little")
    buf[36:40] = unknown.to_bytes(4, "little")
    return bytes(buf)


def test_trusted_unknown_ids_pass_the_gate_only_for_those_ids(tmp_path):
    """docs/chain S2: unknown IDs copied from the pedal's own patch may be written; others not."""
    f = FakePedal()
    data = _with_unknown_effect(Patch(f.slots[3]).renamed("Kept Unknown").raw)
    with pytest.raises(ops.UsageError, match="unknown on the MS-50G"):
        ops.prepare_write(f, 5, data=data, backup_root=tmp_path / "b")
    with pytest.raises(ops.UsageError, match="unknown on the MS-50G"):
        ops.prepare_write(f, 5, data=data, backup_root=tmp_path / "b", trusted_unknown_ids=frozenset({0x0B000020}))
    plan = ops.prepare_write(f, 5, data=data, backup_root=tmp_path / "b", trusted_unknown_ids=frozenset({0x0B000010}))
    assert plan.trusted_unknown_ids == {0x0B000010}
    res = ops.run_plan(f, plan, tmp_path / "b", sleep=lambda x: None)  # safe_write re-validates with the same trust
    assert res.code == 0 and f.slots[5] == data


def test_trusted_unknown_ids_do_not_bypass_structural_checks(tmp_path):
    f = FakePedal()
    data = bytearray(_with_unknown_effect(Patch(f.slots[3]).renamed("Kept Unknown").raw))
    data[20] = 1  # header padding must be zero
    with pytest.raises(ops.UsageError, match="malformed"):
        ops.prepare_write(f, 5, data=bytes(data), backup_root=tmp_path / "b", trusted_unknown_ids=frozenset({0x0B000010}))
    assert f.writes == []


@pytest.mark.parametrize("fw", ["1.10", "1.40"])
def test_tested_firmwares_write_without_override(tmp_path, fw):
    """1.40 verified on the owner's pedal 2026-12-19 (all patches decode and rebuild; write and erase verified)."""
    f = FakePedal(firmware=fw)
    assert ops.check_target(f) == []
    res = ops.safe_write(f, 85, new_patch(f), tmp_path, sleep=lambda s: None)
    assert res.code == 0 and not any("untested" in w for w in res.warnings)
