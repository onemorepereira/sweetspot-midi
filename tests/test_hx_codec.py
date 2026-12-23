"""HX One codec, .hx1b and record parsing (docs/hxone design task 2), against the owner's captures."""

import hashlib

import pytest
from hx_fixtures import CAPTURES, HX1B, HX1B_SHA256, backup, capture, records_read

from sweetspot.hxone import codec, hx1b, record


def test_pack_unpack_roundtrip_all_lengths():
    for n in range(40):
        data = bytes((i * 37 + 200) & 0xFF for i in range(n))
        packed = codec.pack7(data)
        assert all(b < 0x80 for b in packed)
        assert codec.unpack7(packed) == data


@pytest.mark.parametrize("name", CAPTURES)
def test_every_captured_line6_message_reframes_identically(name):
    seen = 0
    for line in capture(name):
        m = codec.parse(line.raw)
        if line.raw.startswith(codec.HEADER):
            assert m is not None, line
            assert codec.frame(m.ch, m.seq, m.chunk, m.fa, m.fb, m.payload) == line.raw
            seen += 1
        else:
            assert m is None
    assert seen > 0


def test_frame_pads_to_a_multiple_of_seven():
    ping = codec.frame(0, 0, 0, 0x00, 0x07, codec.to_words(1, 0, 0))
    assert len(ping) == 29
    assert ping == bytes.fromhex("F000010C25054D00000000070001" + "00" * 14 + "F7")
    assert len(codec.frame(0, 2, 0, 0x00, 0x03, codec.to_words(0x1E))) == 21


@pytest.mark.parametrize("raw", [
    b"", bytes.fromhex("F07E7F0601F7"),
    bytes.fromhex("F000010C25054D0000000007000100000000000000000000000000F7"),  # packed length not a multiple of 8
    bytes.fromhex("F000010C25054D00000000070001000000000000000000000000000000"),  # no F7
    bytes.fromhex("F000010C25054D0080000007000100000000000000000000000000000000F7"),  # 8-bit seq
])
def test_parse_refuses_what_is_not_a_framed_message(raw):
    assert codec.parse(raw) is None


def test_frame_refuses_values_over_seven_bits():
    with pytest.raises(ValueError):
        codec.frame(0, 128, 0, 0, 7, b"")


def test_words():
    assert codec.words(codec.to_words(0xD, 0x5A7, 127, 0x59F) + b"\x01") == [0xD, 0x5A7, 127, 0x59F]


def test_image_info_from_the_capture():
    raw = capture("sync-and-backup")[2].raw
    info = codec.image_info(raw)
    assert info is not None
    assert info.images == (("main", "3.8.3.0.0"), ("none", "none"))
    assert info.firmware == "3.8.3.0.0"
    assert codec.image_info(capture("sync-and-backup")[1].raw) is None  # the Identity Reply
    assert codec.image_info(raw[:-2] + b"\xf7") is None  # last string not NUL-terminated
    assert codec.image_info(codec.IMAGE_INFO + b"L6ImageVersion:1\x00\xf7") is None  # version before type


def test_owner_backup_rebuilt_from_the_backup_capture():
    reads = {n: codec.join_record(chunks) for n, chunks in records_read("sync-and-backup")}
    assert sorted(reads) == list(range(129))
    rebuilt = hx1b.write([reads[n] for n in range(128)], reads[128])
    assert hashlib.sha256(rebuilt).hexdigest() == HX1B_SHA256
    assert rebuilt == HX1B.read_bytes()


def write_jobs(name):
    """Each write in a capture: (record number, announcement seq, the messages sent)."""
    jobs = []
    for line in capture(name):
        m = codec.parse(line.raw)
        if m is None or not line.sent or m.ch != 1:
            continue
        w = codec.words(m.payload)
        if (m.fa, m.fb) in (codec.PRESET_ANNOUNCE, codec.GLOBALS_ANNOUNCE) and w[0] == 0xD:
            jobs.append((w[2], m.seq, [line.raw]))
        elif (m.fa, m.fb) in (codec.PRESET_CHUNK, codec.PRESET_LAST, codec.GLOBALS_LAST):
            jobs[-1][2].append(line.raw)
    return jobs


def test_restore_capture_writes_rebuilt_from_the_backup_bodies():
    presets, globals_body = backup()
    jobs = write_jobs("restore")
    assert [n for n, _, _ in jobs] == list(range(129))
    for n, seq, sent in jobs:
        kind = "globals" if n == 128 else "preset"
        body = globals_body if n == 128 else presets[n]
        assert codec.write_messages(kind, n, body, (seq, (seq + 1) % 128)) == sent, n
    preset_msgs = codec.write_messages("preset", 0, presets[0], (5, 6))
    assert [len(m) for m in preset_msgs] == [45] + [253] * 6 + [205]
    assert [len(m) for m in codec.write_messages("globals", 128, globals_body, (5, 6))] == [37, 253, 101]


def test_write_messages_refuse_wrong_shapes():
    presets, globals_body = backup()
    with pytest.raises(ValueError):
        codec.write_messages("preset", 128, presets[0], (0, 1))
    with pytest.raises(ValueError):
        codec.write_messages("preset", 0, presets[0][:-1], (0, 1))
    with pytest.raises(ValueError):
        codec.write_messages("globals", 127, globals_body, (0, 1))


def test_join_record_refuses_bad_replies():
    _, chunks = records_read("sync-and-backup")[0]
    with pytest.raises(codec.RecordError, match="expected"):
        codec.join_record([chunks[1], chunks[0], *chunks[2:]])
    with pytest.raises(codec.RecordError, match="flags"):
        codec.join_record(chunks[:-1] + [codec.Msg(1, 0, len(chunks) - 1, 0x0F, 0x0B, chunks[-1].payload)])
    first = chunks[0]
    bad_len = first.payload[:4] + (2000).to_bytes(4, "little") + first.payload[8:]
    with pytest.raises(codec.RecordError, match="length"):
        codec.join_record([codec.Msg(1, first.seq, 0, first.fa, first.fb, bad_len), *chunks[1:]])
    with pytest.raises(codec.RecordError, match="header"):
        codec.join_record([codec.Msg(1, first.seq, 0, first.fa, first.fb, b"\x02" + first.payload[1:]), *chunks[1:]])
    with pytest.raises(codec.RecordError):
        codec.join_record([])


def test_hx1b_read_and_write_round_trip():
    data = HX1B.read_bytes()
    presets, globals_body = hx1b.read(data)
    assert len(presets) == 128 and len(globals_body) == 284
    assert hx1b.write(presets, globals_body) == data


def test_hx1b_refuses_bad_files():
    data = HX1B.read_bytes()
    with pytest.raises(hx1b.Hx1bError, match="187,313"):
        hx1b.read(data[:-1])
    at = 5 * (21 + 1440)
    with pytest.raises(hx1b.Hx1bError, match="record 5"):
        hx1b.read(data[:at] + b"X" + data[at + 1 :])
    with pytest.raises(hx1b.Hx1bError):
        hx1b.write(list(hx1b.read(data)[0])[:127], hx1b.read(data)[1])


def test_record_parse_owner_presets():
    presets, _ = backup()
    spin = record.parse(presets[127])
    assert spin.pair == (1843, 445)
    assert spin.name == "Spin Cycle"
    assert spin.raw == presets[127]
    comet = record.parse(presets[91])
    assert comet.pair == (1840, 438)
    assert comet.name == "Comet Trails"
    pairs = {record.parse(b).pair for b in presets}
    assert len(pairs) == 128  # every factory preset has a distinct pair (discovery.md)
    assert max(len(record.parse(b).entries) for b in presets) == 43
    first = record.parse(presets[0])
    assert first.name == "Glow Plug"
    assert first.entries[0] == (record.FLOAT, pytest.approx(0.62))
    assert all(kind in (1, 2, 3) for b in presets for kind, _ in record.parse(b).entries)


def test_record_parse_needs_a_whole_body_and_display_name_hides_non_printables():
    with pytest.raises(ValueError):
        record.parse(bytes(100))
    assert record.display_name("Ab\x01\xe9") == "Ab??"
