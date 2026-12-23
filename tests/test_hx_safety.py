"""HX One backup folders, meta.json and MAC (docs/hxone design ADR-H6, C5)."""

import hashlib
import hmac
import json
from datetime import datetime, timedelta, timezone

import pytest
from hx_fixtures import HX1B, backup

from sweetspot import ops
from sweetspot.hxone import safety

WHEN = datetime(2026, 12, 20, 12, 40, 5, tzinfo=timezone(timedelta(hours=-5)))


def write_safety(root, **kw):
    presets, globals_body = backup()
    path = root / safety.folder_name("safety", WHEN)
    meta = safety.write(path, {15: presets[15], 3: presets[3]}, globals_body, firmware="3.8.3.0.0", taken=WHEN, **kw)
    return path, meta


def test_folder_names():
    assert safety.folder_name("full", WHEN) == "hxone-20261220-124005"
    assert safety.folder_name("file", WHEN) == "hxone-file-20261220-124005"
    assert safety.folder_name("safety", WHEN) == "hxone-safety-20261220-124005"


def test_safety_backup_round_trip(tmp_path):
    presets, globals_body = backup()
    path, meta = write_safety(tmp_path, invalid={"3": "a reason"})
    assert sorted(p.name for p in path.iterdir()) == ["globals.body", "meta.json", "slot-003.body", "slot-015.body"]
    assert meta == {"v": 1, "device": "hxone", "kind": "safety", "firmware": "3.8.3.0.0", "source": "pedal",
                    "slots": [3, 15], "globals": True, "taken": "2026-12-20T12:40:05-05:00",
                    "invalid": {"3": "a reason"}, "mac": meta["mac"]}
    assert json.loads((path / "meta.json").read_text()) == meta
    b = safety.read(path)
    assert b.trusted and b.source == "pedal" and b.firmware == "3.8.3.0.0"
    assert b.slots == {3: presets[3], 15: presets[15]} and b.globals_body == globals_body
    assert not list(tmp_path.glob(".*.tmp"))


def test_mac_is_the_contract_c5_construction(tmp_path):
    path, meta = write_safety(tmp_path)
    files = {p.name: p.read_bytes() for p in sorted(path.iterdir()) if p.name != "meta.json"}
    canon = json.dumps({k: v for k, v in meta.items() if k != "mac"}, sort_keys=True, separators=(",", ":")).encode()
    msg = b"hxone-backup-v1\x00" + canon + b"\x00" + b"".join(hashlib.sha256(files[n]).digest() for n in sorted(files))
    assert meta["mac"] == hmac.new(ops._key(), msg, hashlib.sha256).hexdigest()


def test_mac_reference_vector():
    """A fixed key, meta and file, for the JS port (task 12) to reproduce."""
    meta = safety.make_meta("safety", firmware="3.8.3.0.0", slots=[0], globals_body=False,
                            invalid={"0": "caf\u00e9"}, taken=WHEN)
    tag = safety.mac(meta, {"slot-000.body": bytes(1440)}, bytes(range(32)))
    assert tag == "f553ce9db428b325f40c2832c9e77e9b0a35f4910994e059753d190f7b70e574"


@pytest.mark.parametrize("tamper", ["slot byte", "firmware", "slots", "source", "mac"])
def test_tampering_breaks_trust(tmp_path, tamper):
    path, meta = write_safety(tmp_path)
    if tamper == "slot byte":
        data = bytearray((path / "slot-015.body").read_bytes())
        data[100] ^= 1
        (path / "slot-015.body").write_bytes(bytes(data))
    else:
        meta = dict(meta)
        if tamper == "firmware":
            meta["firmware"] = "3.9.0.0.0"
        elif tamper == "source":
            meta["source"] = "file"
        elif tamper == "mac":
            meta["mac"] = "00" * 32
        else:
            (path / "slot-003.body").unlink()
            meta["slots"] = [15]
        (path / "meta.json").write_text(json.dumps(meta))
    b = safety.read(path)
    assert not b.trusted and b.source == "file" and b.firmware is None


@pytest.mark.parametrize("damage", ["extra file", "missing file", "short slot", "no meta", "bad meta", "meta keys"])
def test_damaged_folders_are_refused(tmp_path, damage):
    path, meta = write_safety(tmp_path)
    if damage == "extra file":
        (path / "notes.txt").write_text("hi")
    elif damage == "missing file":
        (path / "globals.body").unlink()
    elif damage == "short slot":
        (path / "slot-003.body").write_bytes(bytes(100))
    elif damage == "no meta":
        (path / "meta.json").unlink()
    elif damage == "bad meta":
        (path / "meta.json").write_text("{")
    else:
        (path / "meta.json").write_text(json.dumps({**meta, "extra": 1}))
    with pytest.raises(safety.BackupError):
        safety.read(path)


def test_another_install_does_not_trust_it(tmp_path, monkeypatch):
    path, _ = write_safety(tmp_path)
    other = tmp_path / "other.key"
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(other))
    assert not safety.read(path).trusted
    assert not other.exists()  # verifying never creates a key


def test_full_backup_and_import(tmp_path):
    data = HX1B.read_bytes()
    full = tmp_path / safety.folder_name("full", WHEN)
    meta = safety.write_hx1b(full, "full", data, firmware="3.8.3.0.0", taken=WHEN)
    assert meta["kind"] == "full" and meta["source"] == "pedal" and meta["slots"] == list(range(128))
    b = safety.read(full)
    assert b.trusted and b.source == "pedal" and len(b.slots) == 128 and b.globals_body == backup()[1]
    imp = tmp_path / safety.folder_name("file", WHEN)
    meta = safety.write_hx1b(imp, "file", data, firmware="3.8.3.0.0", taken=WHEN)
    assert meta["mac"] is None and meta["source"] == "file" and meta["firmware"] is None
    b = safety.read(imp)
    assert not b.trusted and b.source == "file"
    with pytest.raises(Exception, match="187,313"):
        safety.write_hx1b(tmp_path / "x", "file", data[:-1], firmware=None)
    assert not (tmp_path / "x").exists()


def test_an_import_saying_pedal_is_still_a_file(tmp_path):
    imp = tmp_path / safety.folder_name("file", WHEN)
    meta = safety.write_hx1b(imp, "file", HX1B.read_bytes(), firmware=None, taken=WHEN)
    (imp / "meta.json").write_text(json.dumps({**meta, "source": "pedal", "kind": "full", "firmware": "3.8.3.0.0"}))
    b = safety.read(imp)
    assert not b.trusted and b.source == "file" and b.firmware is None


def test_write_refuses_bad_input_and_existing_folders(tmp_path):
    presets, globals_body = backup()
    path, _ = write_safety(tmp_path)
    with pytest.raises(FileExistsError):
        safety.write(path, {1: presets[1]}, None, firmware=None)
    with pytest.raises(ValueError):
        safety.write(tmp_path / "a", {}, None, firmware=None)
    with pytest.raises(ValueError):
        safety.write(tmp_path / "b", {128: presets[0]}, None, firmware=None)
    with pytest.raises(ValueError):
        safety.write(tmp_path / "c", {1: presets[1][:-1]}, None, firmware=None)
    with pytest.raises(ValueError):
        safety.write(tmp_path / "d", {}, globals_body[:-1], firmware=None)
    assert sorted(p.name for p in tmp_path.iterdir() if p.name != "origin.key") == [path.name]
