"""Build MS-50G+ patches from a chain draft (docs/chain/design.md, ADR-15..18).

Pure functions over bytes, no I/O. A patch is built from a *source* patch (whose comments, tempo,
reserved header bytes and unknown PRM2 bits are kept) and a *draft*: the name plus an ordered list
of effects, each either a known effect (map ID, on/off, values) or a `keep` reference that copies
one of the source's EDTB entries byte for byte. Every result is self-checked before it is returned.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

from .effects import EDTB_WIDTHS, EMPTY_ID, lookup
from .patch import NAME_CHARS, NAME_LEN, PATCH_SIZE, SHORT_NAME, Patch, PatchError

MAX_EFFECTS = 6
ENTRY = 24  # bytes per EDTB entry
LINESEL_IDS = frozenset({0x07000F00, 0x09000F00})  # MS-50G+ / MS-60B+ "LineSel" (zoom-explorer ZoomPatch.ts:591-600)
BPM_IDS = frozenset({0x07000FF0})
PREAMP_GROUP = 0x04
# The effect kinds shown in the UIs: the HX One's, plus Amp and SFX (docs/fx-categories). By the ID's group byte,
# except the effects that the pedal groups differently from Line 6. For display only: nothing written depends on them.
CATEGORIES = {1: "Dynamics", 2: "Filter", 3: "Distortion", 4: "Amp", 6: "Modulation", 7: "SFX", 8: "Delay", 9: "Reverb"}
CATEGORY_OF_EFFECT = {
    0x020000B0: "EQ",  # Gt GEQ 7
    0x020000D0: "EQ",  # ParaEQ
    0x030001A0: "EQ",  # Aco.Sim: Line 6 lists its Acoustic Sim under EQ
    0x06000130: "Pitch/Synth",  # Octaver
    0x06000150: "Pitch/Synth",  # PolyOct
    0x06000160: "Pitch/Synth",  # HPS
    0x06000171: "Pitch/Synth",  # PolyShift
    0x07000010: "Modulation",  # AutoPan
    0x07000020: "Looper",  # LoopRoll
    0x07000030: "Pitch/Synth",  # Sitar Sim
}
# zoom-explorer effectSlotToPrm2BitPattern (ZoomPatch.ts:633-648 @697d7c4)
_PRM2_PATTERN = 0b101010000110010000100000

# The factory "Empty" patch content (the same in every empty slot).
EMPTY_CONTENT = bytes.fromhex(
    "50544346a8000000020000000100000000000400000000000000456d70747920202020200000000054584a3100000000"
    "5458453100000000454454421800000001000000000000000000000000000000000000000000000050524d3220000000"
    "000000000000000000800c0000000000000000000000000000000000000080074e414d4520000000456d707479202020"
    "202020202020202020202020202020202020202000000000"
)  # checked by test_empty_constant_matches_corpus
EMPTY_ENTRY = EMPTY_CONTENT[64:88]  # its single EDTB entry: ID 0, every value 0, on/off bit 1


class OutOfRange(PatchError):
    """A known effect holds a value outside its map range (spec AC6a): the patch can't be edited."""

    def __init__(self, position: int, effect: str, param: str, value: int, maximum: int):
        self.position, self.effect, self.param, self.value, self.maximum = position, effect, param, value, maximum
        super().__init__(f"{effect} {param} is {value}, above its range 0–{maximum}")


@dataclass(frozen=True)
class DraftFx:
    """One effect of a draft: exactly one of `id` (a map effect) or `keep` (a source entry index)."""

    id: int | None = None
    keep: int | None = None
    on: bool = True
    values: tuple[int, ...] = ()


@dataclass(frozen=True)
class Draft:
    name: str
    effects: tuple[DraftFx, ...]  # 0-6; () is the empty chain


def category_of(effect_id: int) -> str:
    if effect_id == EMPTY_ID or not lookup(effect_id).known:
        return "Unknown"
    return CATEGORY_OF_EFFECT.get(effect_id) or CATEGORIES.get(effect_id >> 24, "Unknown")


def is_empty_form(p: Patch) -> bool:
    """One effect, ID 0: how the pedal stores a patch with no effects (manual p. 27, corpus)."""
    return p.header_effect_ids == [EMPTY_ID]


# ------------------------------------------------------------------------------------- EDTB
def decode_entry(entry: bytes) -> tuple[bool, int, tuple[int, ...]]:
    v = int.from_bytes(entry, "little")
    pos, vals = 30, []
    for w in EDTB_WIDTHS:
        vals.append((v >> pos) & ((1 << w) - 1))
        pos += w
    return bool(v & 1), (v >> 1) & ((1 << 29) - 1), tuple(vals)


def encode_entry(on: bool, effect_id: int, values: tuple[int, ...]) -> bytes:
    """A known effect's 24 bytes from its ID, on/off and values alone; every other bit is zero."""
    if len(values) > len(EDTB_WIDTHS):
        raise PatchError("too many values")
    v = (1 if on else 0) | (effect_id << 1)
    pos = 30
    for w, x in zip(EDTB_WIDTHS, values):
        if not 0 <= x < (1 << w):
            raise PatchError(f"value {x} doesn't fit a {w}-bit field")
        v |= x << pos
        pos += w
    return v.to_bytes(ENTRY, "little")


def _entries(p: Patch) -> list[bytes]:
    off, n = p.chunks[b"EDTB"]
    return [p.raw[off + i * ENTRY : off + (i + 1) * ENTRY] for i in range(n // ENTRY)]


def draft_from_patch(p: Patch) -> Draft:
    """The editable form of a patch. Raises OutOfRange for a known effect holding a value above its
    map max (such a patch fails ops.structural_problems and could never be saved)."""
    if is_empty_form(p):
        return Draft(p.name, ())
    out = []
    for i, e in enumerate(p.effects):
        d = lookup(e.id)
        if e.id == EMPTY_ID or not d.known:
            out.append(DraftFx(keep=i, on=e.enabled))
            continue
        for pd, v in zip(d.params, e.params):
            if v > pd.max:
                raise OutOfRange(i, d.name, pd.name, v, pd.max)
        out.append(DraftFx(id=e.id, on=e.enabled, values=tuple(e.params[: len(d.params)])))
    return Draft(p.name, tuple(out))


# ------------------------------------------------------------------------------------- PRM2
def _mask(ids: list[int], pred) -> int:
    return sum(1 << i for i, x in enumerate(ids) if pred(x))


def edit_slot_pattern(edit: int, nfx: int) -> int:
    return ((_PRM2_PATTERN & (0xFFFFFF >> (4 * (MAX_EFFECTS - nfx)))) >> (4 * (edit + 1))) & 0xFFFF


def recompute_prm2(prm2: bytes, ids: list[int]) -> bytes:
    """Rewrite only the slot-dependent fields (ADR-18); every other bit is kept."""
    b = bytearray(prm2)
    n = len(ids)
    edit = min((b[10] & 0xE0) >> 5, n - 1)
    b[10] = (b[10] & 0x1F) | (edit << 5)
    pat = edit_slot_pattern(edit, n)
    b[11], b[12] = pat & 0xFF, pat >> 8
    pre = _mask(ids, lambda x: x >> 24 == PREAMP_GROUP)
    bpm = _mask(ids, lambda x: x in BPM_IDS)
    ls = _mask(ids, lambda x: x in LINESEL_IDS)
    b[20] = (b[20] & 0x81) | (pre << 1)
    b[21] = (b[21] & 0x0F) | ((bpm & 0x0F) << 4)
    b[22] = (b[22] & 0x7C) | (bpm >> 4) | ((ls & 1) << 7)
    b[23] = (b[23] & 0xE0) | (ls >> 1)
    return bytes(b)


def prm2_fields(prm2: bytes) -> dict[str, int]:
    """Decode the slot fields (zoom-explorer ZoomPatch.ts:1104-1140), for tests and diagnostics."""
    return {"edit": (prm2[10] & 0xE0) >> 5, "pattern": prm2[11] | (prm2[12] << 8),
            "preamp": (prm2[20] & 0x7E) >> 1, "bpm": ((prm2[21] & 0xF0) >> 4) | ((prm2[22] & 0x03) << 4),
            "linesel": ((prm2[22] & 0x80) >> 7) | ((prm2[23] & 0x1F) << 1)}


# ------------------------------------------------------------------------------------- rules
def _resolve_ids(source: Patch, d: Draft) -> list[int | None]:
    ids: list[int | None] = []
    for fx in d.effects:
        if fx.keep is not None:
            ids.append(source.effects[fx.keep].id if 0 <= fx.keep < len(source.effects) else None)
        else:
            ids.append(fx.id)
    return ids


def rule_problems(source: Patch, d: Draft) -> list[str]:
    """Every reason the pedal wouldn't accept this draft, as sentences the UI shows as they are."""
    probs: list[str] = []
    name = d.name
    bad = sorted({c for c in name if c not in NAME_CHARS})
    if not 1 <= len(name) <= NAME_LEN or bad or not name.strip():
        extra = f" (not allowed: {''.join(bad)!r})" if bad else ""
        probs.append(f"The name must be 1–{NAME_LEN} characters, not all spaces, from "
                     f"A–Z a–z 0–9 space ! % & ' + , - . = _{extra}.")
    if len(d.effects) > MAX_EFFECTS:
        probs.append("A patch holds up to 6 effects.")
    kept: set[int] = set()
    for i, fx in enumerate(d.effects):
        pos = i + 1
        if (fx.id is None) == (fx.keep is None):
            probs.append(f"Effect {pos} must be either a map effect or a kept effect.")
            continue
        if fx.keep is not None:
            if not 0 <= fx.keep < len(source.effects) or is_empty_form(source):
                probs.append(f"Effect {pos} refers to an effect the patch doesn't have.")
            elif fx.keep in kept:
                probs.append(f"Effect {pos} repeats an effect already in the chain.")
            kept.add(fx.keep)
            continue
        if fx.id is None:  # unreachable: the either/or check above (not an assert: -O would strip it)
            continue
        d_ = lookup(fx.id)
        if fx.id == EMPTY_ID or not d_.known:
            probs.append(f"Effect {pos}: 0x{fx.id:08X} isn't an MS-50G+ effect.")
            continue
        if len(fx.values) != len(d_.params):
            probs.append(f"Effect {pos} ({d_.name}) needs {len(d_.params)} values, got {len(fx.values)}.")
            continue
        for pd, v in zip(d_.params, fx.values):
            if not 0 <= v <= pd.max:
                probs.append(f"Effect {pos} ({d_.name}): {pd.name} must be 0–{pd.max}, not {v}.")
    ids = [x for x in _resolve_ids(source, d) if x is not None and x != EMPTY_ID]
    for label, pred in (("amp", lambda x: x >> 24 == PREAMP_GROUP), ("LINE SELECTOR", lambda x: x in LINESEL_IDS),
                        ("BPM module", lambda x: x in BPM_IDS)):
        hits = [x for x in ids if pred(x)]
        if len(hits) > 1:
            names = " and ".join(lookup(x).name for x in hits)
            probs.append(f"One {label} per patch: {names} are both in the chain.")
    return probs


# ------------------------------------------------------------------------------------- build
def _name_bytes(name: str) -> bytes:
    return name.encode("ascii").ljust(NAME_LEN, b" ") + b"\0\0\0\0"


def build_patch(source: Patch, d: Draft) -> bytes:
    """848 bytes: the source with the draft's chain and name. Raises PatchError on a rule problem,
    and (a bug) if the self-check fails. The tail after the new length keeps the source's bytes."""
    probs = rule_problems(source, d)
    if probs:
        raise PatchError(probs[0])
    src_entries = _entries(source)
    entries: list[bytes] = []
    for fx in d.effects:
        if fx.keep is not None:
            e = bytearray(src_entries[fx.keep])
            e[0] = (e[0] & 0xFE) | (1 if fx.on else 0)
            entries.append(bytes(e))
        else:
            if fx.id is None:  # unreachable after rule_problems
                raise PatchError("internal error: effect without an ID")
            entries.append(encode_entry(fx.on, fx.id, fx.values))
    if not entries:
        entries = [EMPTY_ENTRY]
    ids = [int.from_bytes(e, "little") >> 1 & ((1 << 29) - 1) for e in entries]
    name = _name_bytes(d.name)

    def chunk(cid: bytes, data: bytes) -> bytes:
        return cid + struct.pack("<I", len(data)) + data

    prm_off, prm_len = source.chunks[b"PRM2"]
    prm2 = recompute_prm2(source.raw[prm_off : prm_off + prm_len], ids)
    body = (chunk(b"TXJ1", source._chunk(b"TXJ1")) + chunk(b"TXE1", source._chunk(b"TXE1"))
            + chunk(b"EDTB", b"".join(entries)) + chunk(b"PRM2", prm2) + chunk(b"NAME", name))
    header = (b"PTCF" + struct.pack("<I", 0) + source.raw[8:12] + struct.pack("<I", len(entries))
              + source.raw[16:26] + name[:10] + b"".join(struct.pack("<I", x) for x in ids))
    content = bytearray(header + body)
    struct.pack_into("<I", content, 4, len(content))
    if len(content) > PATCH_SIZE:
        raise PatchError("patch too long")
    raw = bytes(content) + source.raw[len(content):]
    _self_check(source, d, raw, entries)
    return raw


def _self_check(source: Patch, d: Draft, raw: bytes, entries: list[bytes]) -> None:
    from .ops import structural_problems  # ops imports patch; a module-level import would be circular

    p = Patch(raw)
    probs = structural_problems(p)
    if probs:
        raise PatchError(f"internal error: built patch fails its checks: {probs[0]}")
    if p.name != d.name.rstrip(" ") or p.raw[SHORT_NAME] != _name_bytes(d.name)[:10]:
        raise PatchError("internal error: built patch name mismatch")
    got = _entries(p)
    if got != entries:
        raise PatchError("internal error: built EDTB differs from the draft")
    for fx, e in zip(d.effects, got):
        on, eid, vals = decode_entry(e)
        if fx.keep is None and (on != fx.on or eid != fx.id or vals[: len(fx.values)] != fx.values):
            raise PatchError("internal error: built effect differs from the draft")


def erase_bytes(raw: bytes) -> bytes:
    """The bytes Erase writes for a slot holding `raw` (848 bytes): the factory Empty content, then
    the slot's own stale tail, which the pedal ignores (spec AC13, AC13a)."""
    if len(raw) != PATCH_SIZE:
        raise PatchError(f"patch must be {PATCH_SIZE} bytes, got {len(raw)}")
    return EMPTY_CONTENT + raw[len(EMPTY_CONTENT):]


def is_empty_content(raw: bytes) -> bool:
    """Does this 848-byte slot hold the factory Empty patch (by content, the stale tail ignored)?"""
    try:
        return Patch(raw).content == EMPTY_CONTENT
    except PatchError:
        return False
