"""Invented test patches: nothing here comes from a pedal maker's or a player's patch.

A seeded generator picks effects and values within the ranges of the effect tables, so the files are the same on every
run. `python tools/gen_test_patches.py` writes them to tests/fixtures/, and `--check` compares.
"""

from __future__ import annotations

import hashlib
import json
import random
import struct
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

from sweetspot import chain, codec
from sweetspot.effects import _table, lookup
from sweetspot.hxone import hx1b, record
from sweetspot.hxone.models import Models
from sweetspot.patch import PATCH_SIZE, Patch

ROOT = Path(__file__).resolve().parent.parent
PAIRS = ROOT / "tools" / "hx_pairs.json"

# ------------------------------------------------------------------------------------------- MS-50G+
FIRST = ("Amber", "Copper", "Velvet", "Quiet", "Paper", "Broken", "Lunar", "Salty", "Rusty", "Hollow", "Tin", "Midnight",
         "Lazy", "Crooked", "Frozen", "Dusty", "Electric", "Wooden", "Distant", "Glass")
LAST = ("Harbour", "Lantern", "Tractor", "Orchard", "Ferry", "Marble", "Canyon", "Kettle", "Pigeon", "Attic", "Beacon",
        "Meadow", "Turbine", "Caravan", "Pebble", "Chimney", "Lagoon", "Staircase", "Thimble", "Comet")
TEXTS = ("An invented patch for the tests.", "Made by a script: play it at your own risk!",
         "Nobody has ever heard this sound.", "Random settings within the pedal's ranges.", "")
CORPUS = 93
# The patches the tests name: file -> (name, tempo, text, effects). Values not given are random.
NAMED: dict[str, tuple[str, int, str, tuple[str, ...]]] = {
    "slot-01.bin": ("Velvet Crumb", 120, "One invented fuzz.", ("NYC Muff",)),
    "slot-27.bin": ("MOTH", 96, "Five effects, made up for the tests.", ("NoiseGate", "Comp", "MS 1959", "Gt GEQ 7", "BrghtHall")),
    "slot-42.bin": ("Paper Boat    Rain", 132, "Six effects, made up for the tests.",
                    ("ZNR", "TS Drive", "RectiDual", "Gt GEQ 7", "P-P Delay", "Hall REV")),
    "current_64_12.syx": ("Quarry Engine", 120, "This invented sound is one amp.", ("POLLEX",)),
    "slot005_45.syx": ("Plain Repeats", 120, "One invented delay.", ("Delay",)),
}


# Their first values, where a test names them
VALUES = {"slot-01.bin": (62, 35, 48), "current_64_12.syx": (60, 45, 50), "slot005_45.syx": (284,)}
JAPANESE = "\u3053\u308c\u306f\u30c6\u30b9\u30c8\u7528\u306b\u81ea\u52d5\u3067\u4f5c\u3063\u305f\u67b6\u7a7a\u306e\u30d1\u30c3\u30c1\u3067\u3059\u3002"  # "This is an invented patch, made by a script for the tests."


def effect_ids() -> dict[str, int]:
    return {e["name"]: int(i, 16) for i, e in _table().items()}


def _values(rng: random.Random, effect_id: int) -> tuple[int, ...]:
    return tuple(rng.randint(0, p.max) for p in lookup(effect_id).params)


def zoom_patch(rng: random.Random, name: str, tempo: int, text: str, ids: Sequence[int], tail: bytes,
               first: tuple[int, ...] = ()) -> bytes:
    """A patch built by the app's own builder on an empty one with this comment and tempo; `tail` fills the unused
    end, as what an earlier, longer patch leaves there."""
    c = chain.EMPTY_CONTENT

    def comment(cid: bytes, data: bytes) -> bytes:
        data += bytes(-len(data) % 4)
        return cid + struct.pack("<I", len(data)) + data

    content = bytearray(c[: c.index(b"TXJ1")] + comment(b"TXJ1", JAPANESE.encode("shift_jis") if text else b"")
                        + comment(b"TXE1", text.encode("ascii")) + c[c.index(b"EDTB") :])
    struct.pack_into("<I", content, 4, len(content))
    prm2 = content.index(b"PRM2") + 8
    content[prm2 + 10] |= rng.randrange(max(1, len(ids))) << 5  # the effect last edited
    struct.pack_into("<H", content, prm2 + 30, tempo << 4)
    source = Patch(bytes(content) + tail[len(content) :])
    fx = [chain.DraftFx(id=i, on=n == 0 or rng.random() < 0.85, values=_values(rng, i)) for n, i in enumerate(ids)]
    if first:
        fx[0] = replace(fx[0], values=first + fx[0].values[len(first) :])
    return chain.build_patch(source, chain.Draft(name, tuple(fx)))


def _chain(rng: random.Random, pool: list[int], count: int) -> list[int]:
    """`count` different effects the pedal accepts together (one amp, one line selector, one BPM module)."""
    while True:
        ids = rng.sample(pool, count)
        if sum(i >> 24 == chain.PREAMP_GROUP for i in ids) < 2 and sum(i in chain.LINESEL_IDS for i in ids) < 2:
            return ids


def zoom_files() -> dict[str, bytes]:
    """Every MS-50G+ file under tests/fixtures/, by its path there."""
    rng = random.Random("sweetspot ms-50g+")
    names = effect_ids()
    pool = sorted(names.values())
    out: dict[str, bytes] = {}
    empty = chain.EMPTY_CONTENT + bytes(PATCH_SIZE - len(chain.EMPTY_CONTENT))
    tail = zoom_patch(rng, "Leftover", 120, TEXTS[0], _chain(rng, pool, 6), empty)
    for file, (name, tempo, text, effects) in NAMED.items():
        raw = zoom_patch(rng, name, tempo, text, [names[e] for e in effects], tail, VALUES.get(file, ()))
        if file.startswith("slot-"):
            out[file] = raw
        elif file.startswith("slot005"):
            out[file] = bytes.fromhex("F052006E45000000000500 5006") + _stored_body(raw)
        else:
            out[file] = bytes.fromhex("F052006E6412015006") + _body(raw)
    out["slot-85.bin"] = empty

    corpus: dict[str, bytes] = {}

    def add(raw: bytes) -> None:
        corpus.setdefault(hashlib.sha256(Patch(raw).content).hexdigest()[:12], raw)

    for raw in list(out.values()):
        if raw[:4] == b"PTCF":
            add(raw)
    todo = pool[:]  # every effect appears at least once
    rng.shuffle(todo)
    titles = [f"{a} {b}" for a in FIRST for b in LAST]
    rng.shuffle(titles)
    while len(corpus) < CORPUS:
        count = rng.choice((1, 1, 1, 2, 2, 3, 4, 5, 6))
        ids = _chain(rng, todo if len(todo) > 12 else pool, count)
        if 0 < len(todo) <= 12:
            ids = [todo[0]]
        todo = [i for i in todo if i not in ids]
        add(zoom_patch(rng, titles.pop(), rng.randint(40, 250), rng.choice(TEXTS), ids, tail))
    if todo:
        raise SystemExit(f"{len(todo)} effects are in no patch: raise CORPUS")
    out.update({f"corpus/{k}.bin": v for k, v in corpus.items()})
    return out


def _body(raw: bytes) -> bytes:
    """A dump's length, packed patch and checksum, as the pedal sends them (codec.build_current_upload's)."""
    return codec.build_current_upload(raw)[-976:]


def _stored_body(raw: bytes) -> bytes:
    return codec.build_slot_upload(5, raw, per_bank=10)[-976:]


# ------------------------------------------------------------------------------------------- HX One
# Presets whose name isn't their effect's, as after a player renamed them: slot -> name
RENAMED = {0: "Glow Plug", 2: "Night Heron", 4: "Slow Lantern", 7: "Flanger on Tape", 19: "Barn Mouse", 35: "Old Tape Room",
           51: "Drone Garden", 60: "Candy Stripe", 66: "Table Tennis", 79: "Porch Swing", 92: "Loose Gear", 100: "Zigzag",
           126: "Talking Robot"}
# 384-511: typed entries, the same on every pedal seen; the eight FLUX fields are filled in per preset
SETTINGS = ((1, 0), (3, -48.0), (3, 0.5), (2, 0), (2, 8), (2, 1000), (2, 5), (1, 0), (2, 33), (2, 1000), (2, 5), (1, 0),
            (2, 33), (3, 120.0), (1, 0), (2, 0))
# FLUX ramps the tests read: on (ms, curve, sync, beat), off
FLUX = {9: (1000, 5, 1, 36, 250, 5, 1, 28), 51: (0, 5, 1, 24, 0, 5, 1, 24), 69: (1000, 4, 1, 28, 1010, 3, 1, 28),
        93: (0, 4, 0, 33, 0, 5, 0, 33), 125: (0, 5, 0, 33, 0, 5, 0, 33)}
# Values the tests read: slot -> {parameter: value}. The last four are a pedal's own rounding, just over the range.
SET: dict[int, dict[int, float]] = {0: {0: 0.62}, 10: {0: 0.36, 1: 0.75, 4: 2, 12: 6}, 14: {0: 0.3, 33: 6.42, 42: 2500.0}, 127: {0: 0.4, 1: 0.5, 3: 0.7, 5: 0.0, 6: 1, 7: 0},
                                    24: {8: 12.012}, 59: {4: 6.033}, 72: {6: 6.033}, 98: {4: 3.0045}}
# Expression assignments the tests read, a preset's only ones: slot -> {parameter: (Min, Max)}
EXP: dict[int, dict[int, tuple[float, float]]] = {2: {0: (0.3, 0.9), 1: (0.6, 0.2), 2: (0.1, 0.4)},
                                                  15: {0: (0.0, 1.0)}, 61: {k: (1 - k % 2, k % 2) for k in range(4)}, 51: {5: (300.0, 440.0), 15: (0.3, 0.8)}, 91: {},
                                                  93: {0: (0.25, 0.75)}, 127: {3: (0.7, 0.0)}}
SAVE_VIEW = {123: 0, 127: 8}  # the word at 1432, which the pedal's save view sets (tests/test_hx_record.py)


def hx_pairs() -> list[dict[str, Any]]:
    data: dict[str, Any] = json.loads(PAIRS.read_text(encoding="utf-8"))
    return list(data["pairs"])


def _word(kind: int, value: float) -> bytes:
    return struct.pack("<f", value) if kind == record.FLOAT else struct.pack("<i", int(value))


def _random(rng: random.Random, kind: int, lo: float, hi: float) -> float:
    """A value a player could set: whole numbers, or three figures of a float."""
    if kind != record.FLOAT:
        return rng.randint(int(lo), int(hi))
    v = float(f"{rng.uniform(lo, hi):.3g}")
    return min(max(v, lo), hi)


def hx_preset(slot: int, row: dict[str, Any], models: Models) -> bytes:
    rng = random.Random(f"sweetspot hx one {slot}")
    a, b = (int(x) for x in row["pair"].split("/"))
    variant = models.variant_for((a, b))
    if variant is not None:
        params = [(p.type, p.min, p.max) for p in variant.params]
    else:  # a model without data: only its entry types are known
        params = [(k, 0, 1) for k in row["types"]]
    out = bytearray(record.PRESET_BODY)
    struct.pack_into("<IIIIII", out, 0, 0, 1, 0, 1, a, b)
    floats = [k for k, p in enumerate(params) if p[0] != record.BOOL]
    assigned = set(rng.sample(floats, min(len(floats), rng.choice((0, 1, 1, 2, 3)))))
    ends_of = {k: (_random(rng, *params[k]), _random(rng, *params[k])) for k in sorted(assigned)}
    ends_of = EXP.get(slot, ends_of)
    for k, (kind, lo, hi) in enumerate(params):
        off = record.PARAMS_AT + record.ENTRY * k
        out[off] = kind
        out[off + 4 : off + 8] = _word(kind, SET.get(slot, {}).get(k, _random(rng, kind, lo, hi)))
        ends = ends_of.get(k, (lo, hi))
        off = record.EXP_AT + record.EXP_ENTRY * k
        out[off : off + record.EXP_ENTRY] = (struct.pack("<II", int(k in ends_of), kind) + _word(kind, ends[0])
                                             + struct.pack("<I", kind) + _word(kind, ends[1]))
    for i, (kind, value) in enumerate(SETTINGS):
        struct.pack_into("<I", out, 384 + 8 * i, kind)
        out[388 + 8 * i : 392 + 8 * i] = _word(kind, value)
    flux = FLUX.get(slot) or tuple(x for _ in range(2) for x in (rng.randrange(0, 8001, 50), rng.randrange(11),
                                                                  rng.randrange(2), rng.randrange(47)))
    for (off, _, _), v in zip(record.FLUX_FIELDS.values(), flux, strict=True):
        struct.pack_into("<I", out, off, v)
    name = RENAMED.get(slot, row["model"] or row["name"])
    out[record.NAME_AT : record.NAME_AT + record.NAME_LEN] = record.encode_name(name)
    struct.pack_into("<I", out, 1432, SAVE_VIEW.get(slot, rng.randrange(8)))
    return bytes(out)


def hx_presets() -> list[bytes]:
    models = Models.load()
    presets = [hx_preset(slot, row, models) for slot, row in enumerate(hx_pairs())]
    edits: list[tuple[int, int, bytes]] = [
        # 96: a switch's expression entry stored with whole-number types, as a pedal holds one
        (96, record.EXP_AT + record.EXP_ENTRY * 2, struct.pack("<IIiIi", 1, 2, 0, 2, 1)),
    ]
    for slot, off, data in edits:
        body = bytearray(presets[slot])
        body[off : off + len(data)] = data
        presets[slot] = bytes(body)
    return presets


def globals_body() -> bytes:
    """The settings record: the words a pedal holds, all at plain values."""
    return bytes.fromhex((ROOT / "tests" / "fixtures" / "hxone" / "globals.hex").read_text(encoding="ascii"))


def hx_files() -> dict[str, bytes]:
    return {"hxone/HX One.hx1b": hx1b.write(hx_presets(), globals_body())}
