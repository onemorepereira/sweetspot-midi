"""Generate the shared test vectors for the browser port (docs/browser spec AC5, AC6).

The Python modules are the reference: this script runs them over the real fixtures and writes the
expected results as JSON under tests/vectors/. The JS tests (webtests/vectors.test.js) must reproduce
every value. `--check` fails if the committed files differ from a fresh run (stale vectors).

Usage: uv run python tools/gen_vectors.py [--check]

`--hx` instead writes (or with `--check`, checks) the HX One guard corpus tests/vectors/hx_guard.json
(docs/hxone spec AC6, design ADR-H4), built by tests/hx_guard_corpus.py from the capture fixtures.

`--hx-format` writes (or checks) tests/vectors/hx_format.json (docs/hxone-ui design R2, R19-R22, R32): the
HX One value formatting and parsing of src/sweetspot/hxone/format.py over real and edge parameters, the names qualified
by group, and a digest of every parameter's ui_name, ui_unit and hidden flag as the Python loader reads them (the JS
loader must read the same).

`--hx-flux` writes (or checks) tests/vectors/hx_flux.json (docs/hxone-ui design "FLUX ramp settings", U10, U11):
the FLUX settings of the owner's 128 presets as record.flux reads them, edits with the bytes record.set_flux changes,
the inputs it must refuse, and the texts shown.
"""

from __future__ import annotations

import hashlib
import json
import random
import sys
import tempfile
from pathlib import Path

from sweetspot import chain, codec, guard, ops, settings
from sweetspot.device import Identity
from sweetspot.effects import lookup
from sweetspot.patch import Patch, PatchError

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures"
OUT = ROOT / "tests" / "vectors"
SEED = 20261219


def hx(b: bytes) -> str:
    return b.hex()


def corpus() -> list[tuple[str, bytes]]:
    """Every real patch: the corpus, the slot files, and the two recorded SysEx dumps (decoded)."""
    files = sorted((FIX / "corpus").glob("*.bin")) + sorted(FIX.glob("slot-*.bin"))
    out = [(f.name, f.read_bytes()) for f in files]
    out += [(f.name, codec.parse_patch_dump(f.read_bytes()).data) for f in sorted(FIX.glob("*.syx"))]
    return out


def err(e: Exception) -> dict:
    return {"error": type(e).__name__, "message": str(e)}


# ------------------------------------------------------------------------------------------ codec
def codec_vectors() -> dict:
    out = {"pack": [], "dumps": [], "uploads": []}
    rng = random.Random(SEED)
    for name, raw in corpus():
        out["pack"].append({"name": name, "data": hx(raw), "pack7": hx(codec.pack7(raw)), "crc7": hx(codec.crc7(raw))})
    for n in (0, 1, 6, 7, 8, 13, 14, 15):  # edge lengths for 7-bit packing
        data = bytes(rng.randrange(256) for _ in range(n))
        out["pack"].append({"name": f"random-{n}", "data": hx(data), "pack7": hx(codec.pack7(data)), "crc7": hx(codec.crc7(data))})
    for f in sorted(FIX.glob("*.syx")):
        msg = f.read_bytes()
        try:
            d = codec.parse_patch_dump(msg)
            out["dumps"].append({"name": f.name, "msg": hx(msg), "data": hx(d.data), "slot": d.slot})
        except ValueError as e:
            out["dumps"].append({"name": f.name, "msg": hx(msg), **err(e)})
        bad = bytearray(msg)
        bad[-3] ^= 0x01  # corrupt the CRC
        short = bytearray(msg); short[7 if msg[4] == 0x64 else 11] ^= 0x01  # declared length off by one
        for label, m in (("declared-length", bytes(short)), ("bad-crc", bytes(bad)), ("truncated", msg[:12] + b"\xf7"), ("not-zoom", b"\xf0\x41\x10\xf7"),
                         ("other-cmd", codec.HEADER + b"\x44\xf7")):
            try:
                d = codec.parse_patch_dump(m)
                out["dumps"].append({"name": f"{f.name}:{label}", "msg": hx(m), "data": hx(d.data), "slot": d.slot})
            except ValueError as e:
                out["dumps"].append({"name": f"{f.name}:{label}", "msg": hx(m), **err(e)})
    for i, (name, raw) in enumerate(corpus()[:20]):
        slot = (i * 7) % 100
        out["uploads"].append({"name": name, "slot": slot, "data": hx(raw),
                               "slot_upload": hx(codec.build_slot_upload(slot, raw)),
                               "current_upload": hx(codec.build_current_upload(raw))})
    return out


# ------------------------------------------------------------------------------------------ patch
def patch_view(p: Patch) -> dict:
    return {"length": p.length, "header_effect_ids": p.header_effect_ids,
            "chunk_order": [c.decode("latin-1") for c in p.chunk_order],
            "chunks": {k.decode("latin-1"): list(v) for k, v in p.chunks.items()},
            "name": p.name, "description": p.description, "tempo": p.tempo, "content": hx(p.content),
            "effects": [{"index": e.index, "enabled": e.enabled, "id": e.id, "params": list(e.params),
                         "name": e.name, "values": [list(v) for v in e.values()]} for e in p.effects]}


def mutations(raw: bytes) -> list[tuple[str, bytes]]:
    m = []
    m.append(("short", raw[:-1]))
    m.append(("not-ptcf", b"XTCF" + raw[4:]))
    b = bytearray(raw); b[8] = 3; m.append(("version-3", bytes(b)))
    b = bytearray(raw); b[12] = 0; m.append(("zero-effects", bytes(b)))
    b = bytearray(raw); b[12] = 7; m.append(("seven-effects", bytes(b)))
    b = bytearray(raw); b[4:8] = (900).to_bytes(4, "little"); m.append(("length-900", bytes(b)))
    b = bytearray(raw); b[20] = 1; m.append(("header-padding", bytes(b)))
    p = Patch(raw)
    off, _ = p.chunks[b"NAME"]
    b = bytearray(raw); b[off] = 0x7E; m.append(("name-tilde", bytes(b)))
    b = bytearray(raw); b[off:off + 28] = b" " * 28; m.append(("name-blank", bytes(b)))
    b = bytearray(raw); b[26] ^= 0x01; m.append(("short-name", bytes(b)))
    poff, _ = p.chunks[b"PRM2"]
    b = bytearray(raw); b[poff + 30] |= 0x01; m.append(("tempo-bits", bytes(b)))
    b = bytearray(raw); b[poff + 30:poff + 32] = (300 << 4).to_bytes(2, "little"); m.append(("tempo-300", bytes(b)))
    eoff, _ = p.chunks[b"EDTB"]
    b = bytearray(raw); b[eoff + 23] = 0xFF; m.append(("edtb-unused-bits", bytes(b)))
    b = bytearray(raw); b[eoff + 4:eoff + 8] = b"\xff\xff\xff\xff"; m.append(("edtb-values", bytes(b)))
    b = bytearray(raw); b[eoff:eoff + 4] = (0x12345678 << 1 | 1).to_bytes(4, "little"); m.append(("unknown-effect", bytes(b)))
    b = bytearray(raw); b[36:40] = (0x12345678).to_bytes(4, "little"); m.append(("header-id-differs", bytes(b)))
    b = bytearray(raw); b[eoff:eoff + 4] = (0x12345678 << 1 | (b[eoff] & 1)).to_bytes(4, "little")
    b[36:40] = (0x12345678).to_bytes(4, "little"); m.append(("unknown-effect-consistent", bytes(b)))
    toff, tlen = p.chunks[b"TXE1"]
    if tlen:
        b = bytearray(raw); b[toff] = 0x07; m.append(("comment-bell", bytes(b)))
    return m


def rebuilt(raw: bytes, chunks: list[tuple[bytes, bytes]]) -> bytes:
    """A patch with the source's header and the given chunks (to make bad chunk layouts)."""
    p = Patch(raw)
    n = len(p.header_effect_ids)
    body = b"".join(cid + len(d).to_bytes(4, "little") + d for cid, d in chunks)
    content = bytearray(raw[: 36 + 4 * n] + body)
    content[4:8] = len(content).to_bytes(4, "little")
    return bytes(content[:848]) + raw[len(content):] if len(content) <= 848 else bytes(content[:848])


def layout_mutations(raw: bytes) -> list[tuple[str, bytes]]:
    p = Patch(raw)
    ch = {c: p._chunk(c) for c in p.chunk_order}
    order = [(c, ch[c]) for c in p.chunk_order]
    out = []
    swapped = order[:]; swapped[0], swapped[1] = swapped[1], swapped[0]
    out.append(("order-swapped", rebuilt(raw, swapped)))
    out.append(("prm2-short", rebuilt(raw, [(c, d[:28] if c == b"PRM2" else d) for c, d in order])))
    out.append(("edtb-short", rebuilt(raw, [(c, d[:-24] if c == b"EDTB" and len(d) > 24 else (d[:-4] if c == b"EDTB" else d)) for c, d in order])))
    out.append(("txj1-odd", rebuilt(raw, [(c, d + b"\0\0" if c == b"TXJ1" else d) for c, d in order])))
    out.append(("txe1-long", rebuilt(raw, [(c, (d + b"x" * 140)[:140] if c == b"TXE1" else d) for c, d in order])))
    out.append(("extra-chunk", rebuilt(raw, order + [(b"ZZZZ", b"")])))
    out.append(("no-name", rebuilt(raw, [(c, d) for c, d in order if c != b"NAME"])))
    return out


def patch_vectors() -> dict:
    out = {"parse": [], "rename": [], "num": [[s, ops.num(s)] for s in (0, 9, 26, 98, 99)]}
    for n, (name, raw) in enumerate(corpus()):
        out["parse"].append({"case": name, "raw": hx(raw), **patch_view(Patch(raw))})
        for label, m in (mutations(raw) if n < 20 else mutations(raw)[:6]):
            try:
                out["parse"].append({"case": f"{name}:{label}", "raw": hx(m), **patch_view(Patch(m))})
            except PatchError as e:
                out["parse"].append({"case": f"{name}:{label}", "raw": hx(m), **err(e)})
    out["param_parse"] = []
    pd = lookup(0x04000021).params
    for p_ in pd[:3]:
        for text in ("0", "12", " 7 ", "+3", "-1", "1_0", "x", "", "１２", p_.labels[0] if p_.labels else "On", "07"):
            try:
                out["param_parse"].append({"effect": 0x04000021, "param": p_.name, "text": text, "value": p_.parse(text)})
            except ValueError as e:
                out["param_parse"].append({"effect": 0x04000021, "param": p_.name, "text": text, **err(e)})
    raw = (FIX / "slot-27.bin").read_bytes()
    for new in ("Lead", "A" * 28, "A" * 29, "", "   ", "Bad~Name", "Kevin's 2", "Ünïcode", "x" * 10 + "y",
                "a\u00a0", "a\u200b", "a\u00ad", "a\x80b", "a\u2028", "a\ufeff", "tab\there", "q\"'mix", "emoji\U0001F3B8",
                "\x00", "a\x7f", "a\\b", 'say "hi"'):
        try:
            out["rename"].append({"raw": hx(raw), "new": new, "result": hx(Patch(raw).renamed(new).raw)})
        except PatchError as e:
            out["rename"].append({"raw": hx(raw), "new": new, **err(e)})
    return out


# ------------------------------------------------------------------------------------------ validation
def validation_vectors() -> dict:
    """Patches are stored once in "raws" (by case name); cases refer to them by name."""
    out = {"raws": {}, "structural": [], "validate": [], "same_content": [], "slot_label": []}
    for n, (name, raw) in enumerate(corpus()):
        cases = [("as-is", raw)] + mutations(raw) + (layout_mutations(raw) if n < 10 else [])
        for label, m in cases:
            key = f"{name}:{label}"
            out["raws"][key] = hx(m)
            try:
                p = Patch(m)
                out["structural"].append({"name": key, "problems": ops.structural_problems(p)})
            except PatchError:
                pass  # still validated below: "not a valid MS-50G+ patch: …"
            # every option combination on 5 patches; the default options on all of them
            combos = [(a, t, f) for a in (False, True) for t in ([], [0x12345678]) for f in (False, True)] if n < 5 \
                else [(False, [], False)]
            for allow, trusted, from_pedal in combos:
                try:
                    _, warns = ops.validate_patch(m, allow, from_pedal=from_pedal, trusted_unknown_ids=frozenset(trusted))
                    res = {"ok": True, "warnings": warns}
                except ops.UsageError as e:
                    res = err(e)
                out["validate"].append({"name": key, "allow_unknown": allow, "trusted_unknown_ids": trusted,
                                        "from_pedal": from_pedal, **res})
    a = (FIX / "slot-27.bin").read_bytes()
    tail = a[: Patch(a).length] + bytes((x ^ 0x55) for x in a[Patch(a).length:])
    for x, y in ((a, a), (a, tail), (a, (FIX / "slot-42.bin").read_bytes()), (b"\x00" * 10, b"\x00" * 10), (b"\x00", b"\x01")):
        out["same_content"].append({"a": hx(x), "b": hx(y), "same": ops.same_content(x, y)})
    for raw in (a, b"\x00" * 848, None):
        out["slot_label"].append({"raw": None if raw is None else hx(raw), "label": ops.slot_label(raw)})
    return out


# ------------------------------------------------------------------------------------------ chain
def chain_vectors() -> dict:
    out = {"drafts": [], "entries": [], "prm2": [], "builds": [], "erase": [], "rules": [],
           "sources": {"slot-27.bin": hx((FIX / "slot-27.bin").read_bytes())}}
    for name, raw in corpus():
        p = Patch(raw)
        cases = [(name, raw)]
        # a known effect holding a value above its map max (chain AC6a): draft_from_patch refuses it
        known = [e for e in p.effects if e.id and lookup(e.id).known and lookup(e.id).params]
        if known:
            e = known[0]
            pd = lookup(e.id).params[0]
            ent_off = p.chunks[b"EDTB"][0] + 24 * e.index
            ent = bytearray(raw[ent_off: ent_off + 24])
            on, eid, vals = chain.decode_entry(bytes(ent))
            vals = list(vals); vals[0] = min(pd.max + 1, (1 << 12) - 1)
            if vals[0] > pd.max:
                b = bytearray(raw); b[ent_off: ent_off + 24] = chain.encode_entry(on, eid, tuple(vals))
                cases.append((f"{name}:above-max", bytes(b)))
        for cname, craw in cases:
            try:
                d = chain.draft_from_patch(Patch(craw))
                out["drafts"].append({"name": cname, "raw": hx(craw), "draft": draft_json(d)})
            except chain.OutOfRange as e:
                out["drafts"].append({"name": cname, "raw": hx(craw), **err(e)})
        eoff, elen = p.chunks[b"EDTB"]
        for i in range(elen // 24):
            ent = raw[eoff + i * 24: eoff + i * 24 + 24]
            on, eid, vals = chain.decode_entry(ent)
            out["entries"].append({"entry": hx(ent), "on": on, "id": eid, "values": list(vals),
                                   "encoded": hx(chain.encode_entry(on, eid, vals)) if lookup(eid).known else None})
        poff, plen = p.chunks[b"PRM2"]
        prm = raw[poff: poff + plen]
        ids = p.header_effect_ids
        out["prm2"].append({"prm2": hx(prm), "ids": ids, "result": hx(chain.recompute_prm2(prm, ids)),
                            "fields": chain.prm2_fields(prm)})
        out["erase"].append({"raw": hx(raw), "erased": hx(chain.erase_bytes(raw)), "is_empty": chain.is_empty_content(raw)})
        for label, d in build_drafts(p):
            try:
                out["builds"].append({"name": f"{name}:{label}", "source": hx(raw), "draft": draft_json(d),
                                      "result": hx(chain.build_patch(p, d))})
            except PatchError as e:
                out["builds"].append({"name": f"{name}:{label}", "source": hx(raw), "draft": draft_json(d), **err(e)})
    # synthetic PRM2 cases: random bytes and chains mixing amps, BPM and LINE SELECTOR (every bit exercised)
    rng = random.Random(SEED)
    special = [0x07000FF0, 0x07000F00, 0x09000F00, 0x04000021, 0x04000111, 0x01000010, 0x08000030, 0x00000000]
    for _ in range(300):
        prm = bytes(rng.randrange(256) for _ in range(32))
        ids = [rng.choice(special) for _ in range(rng.randint(1, 6))]
        out["prm2"].append({"prm2": hx(prm), "ids": ids, "result": hx(chain.recompute_prm2(prm, ids)),
                            "fields": chain.prm2_fields(prm)})
    empty_src = Patch(chain.EMPTY_CONTENT + bytes(848 - len(chain.EMPTY_CONTENT)))
    for c in json.loads((FIX / "rule_cases.json").read_text()):
        fxs = tuple(chain.DraftFx(id=e["id"], on=e.get("on", True),
                                  values=tuple(e["values"]) if "values" in e else tuple(p_.default or 0 for p_ in lookup(e["id"]).params))
                    if "id" in e else chain.DraftFx(keep=e["keep"], on=e.get("on", True)) for e in c["effects"])
        d = chain.Draft(c["name"], fxs)
        out["rules"].append({"case": c["case"], "source": "empty", "draft": draft_json(d), "problems": chain.rule_problems(empty_src, d)})
    # seeded random drafts over a real source (keeps, ranges, counts, the one-per-patch rules)
    src = Patch((FIX / "slot-27.bin").read_bytes())
    known = sorted(int(k, 16) for k in json.loads((ROOT / "src/sweetspot/data/effects_ms50gp.json").read_text()))
    picks = [0x07000FF0, 0x07000F00, 0x04000021, 0x04000111, 0x00000000, 0x12345678] + known[::9]
    for _ in range(400):
        fxs = []
        for _k in range(rng.randint(0, 8)):
            r = rng.random()
            if r < 0.2:
                fxs.append(chain.DraftFx(keep=rng.randint(-1, len(src.effects)), on=rng.random() < 0.5))
            elif r < 0.25:
                fxs.append(chain.DraftFx(id=rng.choice(picks), keep=0))
            else:
                eid = rng.choice(picks)
                n = len(lookup(eid).params)
                vals = [rng.choice([0, 1, 50, 4095, 5000, -1]) for _ in range(n + rng.choice([0, 0, 0, 1, -1]) if n else 0)]
                fxs.append(chain.DraftFx(id=eid, on=rng.random() < 0.5, values=tuple(vals)))
        name = rng.choice(["Lead", "", "   ", "x" * 29, "bad~", "a\u00a0b", "Clean 2"])
        d = chain.Draft(name, tuple(fxs))
        out["rules"].append({"case": "random", "source": "slot-27.bin", "draft": draft_json(d), "problems": chain.rule_problems(src, d)})
    return out


def draft_json(d: chain.Draft) -> dict:
    return {"name": d.name, "effects": [{"id": f.id, "keep": f.keep, "on": f.on, "values": list(f.values)} for f in d.effects]}


def build_drafts(p: Patch):
    try:
        d = chain.draft_from_patch(p)
    except chain.OutOfRange:
        return []
    out = [("same", d), ("renamed", chain.Draft("Renamed 1", d.effects))]
    if d.effects:
        out.append(("drop-first", chain.Draft(d.name, d.effects[1:])))
        out.append(("reversed", chain.Draft(d.name, tuple(reversed(d.effects)))))
        first = d.effects[0]
        out.append(("toggle-first", chain.Draft(d.name, (chain.DraftFx(id=first.id, keep=first.keep, on=not first.on, values=first.values),) + d.effects[1:])))
    out.append(("empty", chain.Draft(d.name, ())))
    out.append(("bad-name", chain.Draft("bad~", d.effects)))
    return out


# ------------------------------------------------------------------------------------------ settings
def settings_vectors() -> dict:
    out = {"table": [{"key": s.key, "sid": s.sid, "label": s.label, "max": s.max, "announced": s.announced,
                      "labels": list(s.labels) if s.labels else None, "sendable": s.sendable} for s in settings.SETTINGS],
           "display": [], "notices": []}
    for s in settings.SETTINGS:
        for v in range(s.max + 2):
            out["display"].append({"key": s.key, "v": v, "text": settings.display(s, v)})
    Z = codec.HEADER
    for s in settings.SETTINGS:
        for kind in (0, 1, 2):
            for v in (0, s.max, s.max + 1, 0x7F):
                for hi in (b"\0\0\0\0", b"\x01\0\0\0"):
                    msg = Z + bytes([0x64, 0x20, kind, 0x64, s.sid, v]) + hi + b"\xf7"
                    pn = settings.parse_notice(msg)
                    ns = settings.notice_sid(msg)
                    out["notices"].append({"msg": hx(msg), "parse": [pn[0].key, pn[1]] if pn else None,
                                           "sid": ns.key if ns else None})
    for msg in (Z + b"\x64\x20\x00\x64\x02\x78\0\0\0\0\xf7", Z + b"\x64\x0b\xf7", Z + b"\x64\x20\x00\x64\x0c\x0a\0\0\0\xf7"):
        pn, ns = settings.parse_notice(msg), settings.notice_sid(msg)
        out["notices"].append({"msg": hx(msg), "parse": [pn[0].key, pn[1]] if pn else None, "sid": ns.key if ns else None})
    return out


# ------------------------------------------------------------------------------------------ guard
def guard_vectors() -> dict:
    rng = random.Random(SEED)
    Z = codec.HEADER
    base: list[bytes] = []
    import importlib.util
    spec = importlib.util.spec_from_file_location("test_guard", ROOT / "tests" / "test_guard.py")
    tg = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(ROOT / "tests"))
    spec.loader.exec_module(tg)
    base += [tg.h(m) for m in tg.SAFE + tg.DESTRUCTIVE]
    base += sorted(guard._FIXED)  # a set: sorted, so the seeded mutations are reproducible
    for slot in (0, 9, 42, 99):
        base.append(Z + bytes([0x46, 0, 0, slot // 10, 0, slot % 10, 0, 0xF7]))
    for t in range(7):
        for prm in (0, 1, 2, 20, 21):
            base.append(Z + bytes([0x64, 0x20, 0x00, t, prm, 5, 0, 0, 0, 0, 0xF7]))
    for s in settings.SETTINGS:
        for v in (0, s.max, s.max + 1):
            base.append(Z + bytes([0x64, 0x20, 0x00, 0x64, s.sid, v, 0, 0, 0, 0, 0xF7]))
    for sid in range(0, 0x80, 3):
        base.append(Z + bytes([0x64, 0x20, 0x00, 0x64, sid, 0, 0, 0, 0, 0, 0xF7]))
    raw = (FIX / "slot-27.bin").read_bytes()
    base.append(codec.build_slot_upload(26, raw))
    base.append(codec.build_slot_upload(99, raw))
    base.append(codec.build_current_upload(raw))  # the edit-buffer upload: refused (ADR-2)
    bad = bytearray(codec.build_slot_upload(26, raw)); bad[-3] ^= 1; base.append(bytes(bad))
    base.append(Z + bytes([0x45, 0, 0, 10, 0, 0, 0]) + codec.build_slot_upload(0, raw)[11:])  # bank 10
    base.append(Z + bytes([0x45, 0, 0, 0, 0, 10, 0]) + codec.build_slot_upload(0, raw)[11:])  # program 10
    # tests/test_guard.py function-level cases (test_upload_wrong_size_or_not_ptcf_rejected, ...)
    base.append(codec.build_slot_upload(26, raw[:847]))
    base.append(codec.build_slot_upload(26, raw + b"\0"))
    base.append(codec.build_slot_upload(26, b"XTCF" + raw[4:]))
    for op in (0x01, 0x04, 0x51, 0x60, 0x5B):
        base.append(Z + bytes([op, 0xF7]))
        base.append(Z + bytes([op, 0x00, 0x01, 0x02, 0x03, 0x00, 0x00, 0xF7]))  # with a payload
    base.append(Z + bytes([0x60, 0x05, 0x00]) + b"x.ZDL\0" + b"\0" * 100 + b"\xf7")  # file API with a long frame
    base.append(codec.HEADER + codec.CMD_CURRENT_DUMP + codec.build_slot_upload(26, raw)[11:])  # 64 12 upload, slot-style body
    base += [b"", b"\xf0", b"\xf7", b"\xb0\x00", b"\xc0\x0a", b"\xc0\x09", b"\xb0\x20\x09", b"\x90\x40\x7f"]
    msgs = list(base)
    while len(msgs) < 600:
        m = bytearray(rng.choice(base) or b"\xf0\xf7")
        kind = rng.randrange(4)
        if kind == 0 and m:
            m[rng.randrange(len(m))] = rng.randrange(256)
        elif kind == 1 and len(m) > 1:
            del m[rng.randrange(len(m))]
        elif kind == 2:
            m.insert(rng.randrange(len(m) + 1), rng.randrange(256))
        else:
            m += m[-4:]
        msgs.append(bytes(m))
    out = []
    seen = set()
    for m in msgs:
        if m in seen:
            continue
        seen.add(m)
        try:
            guard.check(m)
            out.append({"msg": hx(m), "allowed": True})
        except guard.UnsafeMessage as e:
            out.append({"msg": hx(m), "allowed": False, "message": str(e)})
    return {"seed": SEED, "cases": out}


def call(fn) -> dict:
    try:
        r = fn()
        return {"result": hx(r) if isinstance(r, bytes) else r}
    except Exception as e:  # noqa: BLE001 - the vector records whatever Python raises
        return err(e)


def error_vectors() -> dict:
    """One committed case per refusal message of codec, patch and chain that the corpus never reaches."""
    raw = (FIX / "slot-27.bin").read_bytes()
    p = Patch(raw)
    out = {"patch": [], "codec": [], "encode": [], "build": [], "tempo": [], "category": []}

    def put(label, b):
        out["patch"].append({"case": label, "raw": hx(b), **call(lambda: Patch(b).length)})
    first = 36 + 4 * len(p.header_effect_ids)  # offset of the first chunk header
    b = bytearray(raw); b[first + 4:first + 8] = (900).to_bytes(4, "little"); put("chunk-overruns", bytes(b))
    b = bytearray(raw); nm = p.chunks[b"NAME"][0] - 8; b[nm:nm + 4] = b"ZZZZ"; put("missing-name", bytes(b))
    for cid in (b"EDTB", b"PRM2"):
        b = bytearray(raw); o = p.chunks[cid][0] - 8; b[o:o + 4] = b"ZZZZ"; put(f"missing-{cid.decode()}", bytes(b))
    b = bytearray(raw); o = p.chunks[b"NAME"][0] - 8
    b[o + 4:o + 8] = (31).to_bytes(4, "little"); b[4:8] = (p.length - 1).to_bytes(4, "little"); put("name-size", bytes(b))
    b = bytearray(raw); b[4:8] = (first + 4).to_bytes(4, "little"); put("truncated-header", bytes(b))
    b = bytearray(raw); o = p.chunks[b"TXJ1"][0] - 8; b[o:o + 4] = b"'ve "; b[o + 4:o + 8] = (900).to_bytes(4, "little")
    put("overrun-quote-id", bytes(b))
    short = rebuilt(raw, [(c, p._chunk(c)[:16] if c == b"PRM2" else p._chunk(c)) for c in p.chunk_order])
    out["tempo"].append({"case": "prm2-short", "raw": hx(short), **call(lambda: Patch(short).tempo)})
    for slot, data in ((163840, raw), (0, b"\0" * 16384)):
        out["codec"].append({"slot": slot, "data": hx(data), **call(lambda s=slot, d=data: codec.build_slot_upload(s, d))})
    out["codec"].append({"slot": None, "data": hx(b"\0" * 16384), **call(lambda: codec.build_current_upload(b"\0" * 16384))})
    for on, eid, vals in ((True, 0x04000021, tuple(range(20))), (True, 0x04000021, (4096,)), (True, 0x04000021, (0, 256 * 0 + 300, 0, 0, 0, 256))):
        out["encode"].append({"on": on, "id": eid, "values": list(vals), **call(lambda o=on, i=eid, v=vals: chain.encode_entry(o, i, v))})
    big = rebuilt(raw, [(c, (p._chunk(c) + b"A" * 500)[:500] if c == b"TXE1" else p._chunk(c)) for c in p.chunk_order])
    d6 = chain.Draft("Long", tuple(chain.DraftFx(id=0x01000010, values=tuple(x.default or 0 for x in lookup(0x01000010).params)) for _ in range(6)))
    out["build"].append({"case": "patch-too-long", "source": hx(big), "draft": draft_json(d6), **call(lambda: chain.build_patch(Patch(big), d6))})
    out["erase"] = [{"raw": hx(b), **call(lambda b=b: chain.erase_bytes(b))} for b in (b"", raw[:847], raw + b"\0")]
    out["is_empty"] = [{"raw": hx(b), "is_empty": chain.is_empty_content(b)} for b in (b"\0" * 848, raw[:847], b"XTCF" + raw[4:])]
    out["corpus"] = {name: hx(craw) for name, craw in corpus()}
    out["rename_all"] = []
    for name, craw in corpus():
        for new in ("Lead 2", "A" * 28, "x~"):
            out["rename_all"].append({"case": name, "new": new, **call(lambda r=craw, n=new: Patch(r).renamed(n).raw)})
    ids = sorted(int(k, 16) for k in json.loads((ROOT / "src/sweetspot/data/effects_ms50gp.json").read_text()))
    for i in ids + [0, 0x12345678, 0x05000010, 0x0A000010]:
        out["category"].append([i, chain.category_of(i)])
    return out


# ------------------------------------------------------------------------------------------ trust
TRUST_KEY = bytes(range(32))  # a fixed test key; the JS test imports it as non-extractable (ADR-B7)


def trust_vectors() -> dict:
    """Spec AC5/AC11: Python's MACs and trust verdicts with a fixed key, for trust.js and ops.js."""
    real_key, real_path = ops._key, ops._key_path
    with tempfile.TemporaryDirectory() as tmp:
        key_file = Path(tmp) / "origin.key"
        key_file.write_bytes(TRUST_KEY)
        ops._key, ops._key_path = (lambda: TRUST_KEY), (lambda: key_file)
        try:
            return _trust_cases(Path(tmp))
        finally:
            ops._key, ops._key_path = real_key, real_path


def _trust_cases(tmp: Path) -> dict:
    data = (FIX / "slot-27.bin").read_bytes()
    other = (FIX / "slot-42.bin").read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    ms, v110, v140 = "MS-50G+", Identity("MS-50G+", 0x23, "1.10"), Identity("MS-50G+", 0x23, "1.40")
    other_model = Identity("MS-60B+", 0x99, "1.10")
    out = {"key": hx(TRUST_KEY), "macs": [], "manifest": [], "origin": []}
    for parts in (["origin", ms, "1.10", sha], ["manifest", ms, "1.10", f"0:{sha}", f"1:{sha}"], [""], ["x", "é ✓", ""], []):
        out["macs"].append({"parts": parts, "mac": ops._mac(*parts)})

    entries = [{"slot": i, "name": f"P{i}", "sha256": sha} for i in range(3)]
    good = {"format": 1, "model": ms, "firmware": "1.10", "created": "2026-12-19T15:02:03.123456+00:00",
            "slots": entries, "mac": ops._manifest_mac(ms, "1.10", entries)}
    tampered = {**good, "slots": [*entries[:2], {"slot": 2, "name": "P2", "sha256": "0" * 64}]}
    manifest_cases = [("ok", good, v110), ("wrong-firmware", good, v140), ("pedal-other-model", good, other_model),
                      ("manifest-other-model", {**good, "model": "MS-60B+"}, v110), ("tampered-sha", tampered, v110),
                      ("uppercase-mac", {**good, "mac": good["mac"].upper()}, v110), ("mac-not-str", {**good, "mac": 5}, v110),
                      ("no-mac", {k: v for k, v in good.items() if k != "mac"}, v110), ("slots-not-list", {**good, "slots": 3}, v110)]
    for name, m, ident in manifest_cases:
        out["manifest"].append({"name": name, "manifest": m, "ident": {"model": ident.model, "firmware": ident.firmware},
                                "trusted": ops.manifest_trusted(m, ident)})

    def origin_rec(d: bytes, fw: str = "1.10", model: str = ms) -> dict:
        digest = hashlib.sha256(d).hexdigest()
        return {"format": 1, "source": "pedal", "slot": 5, "model": model, "firmware": fw, "sha256": digest,
                "mac": ops._mac("origin", model, fw, digest)}

    def man(slot: int, d: bytes, fw: str = "1.10") -> dict:
        e = [{"slot": slot, "name": "P", "sha256": hashlib.sha256(d).hexdigest()}]
        return {"format": 1, "model": ms, "firmware": fw, "created": "2026-12-19T15:02:03", "slots": e,
                "mac": ops._manifest_mac(ms, fw, e)}

    js = lambda v: json.dumps(v).encode()
    bad_mac = {**origin_rec(data), "mac": "0" * 64}
    origin_cases = [
        ("origin-ok", "slot-05.bin", data, {"slot-05.bin": data, "slot-05.origin.json": js(origin_rec(data))}, v110),
        ("origin-wrong-firmware", "slot-05.bin", data, {"slot-05.bin": data, "slot-05.origin.json": js(origin_rec(data))}, v140),
        ("origin-recorded-1.40", "slot-05.bin", data, {"slot-05.bin": data, "slot-05.origin.json": js(origin_rec(data, "1.40"))}, v110),
        ("origin-other-model", "slot-05.bin", data, {"slot-05.bin": data, "slot-05.origin.json": js(origin_rec(data))}, other_model),
        ("origin-wrong-sha", "slot-05.bin", other, {"slot-05.bin": other, "slot-05.origin.json": js(origin_rec(data))}, v110),
        ("origin-bad-mac", "slot-05.bin", data, {"slot-05.bin": data, "slot-05.origin.json": js(bad_mac)}, v110),
        ("origin-not-json", "slot-05.bin", data, {"slot-05.bin": data, "slot-05.origin.json": b"{"}, v110),
        ("manifest-ok", "slot-05.bin", data, {"slot-05.bin": data, "manifest.json": js(man(5, data))}, v110),
        ("manifest-wrong-name", "slot-06.bin", data, {"slot-06.bin": data, "manifest.json": js(man(5, data))}, v110),
        ("manifest-wrong-firmware", "slot-05.bin", data, {"slot-05.bin": data, "manifest.json": js(man(5, data, "1.40"))}, v110),
        ("manifest-wrong-sha", "slot-05.bin", other, {"slot-05.bin": other, "manifest.json": js(man(5, data))}, v110),
        ("nothing", "slot-05.bin", data, {"slot-05.bin": data}, v110),
    ]
    for i, (name, fname, d, files, ident) in enumerate(origin_cases):
        folder = tmp / f"case-{i:02d}"
        folder.mkdir()
        for n, b in files.items():
            (folder / n).write_bytes(b)
        out["origin"].append({"name": name, "file": fname, "data": hx(d), "files": {n: hx(b) for n, b in files.items()},
                              "ident": {"model": ident.model, "firmware": ident.firmware},
                              "trusted": ops.pedal_origin(folder / fname, d, ident)})
    return out


TEMPLATES = [
    ("not-valid", "not a valid MS-50G+ patch:"), ("malformed", "malformed patch, refusing to write it:"),
    ("unknown-ids", "patch uses effect IDs unknown on the MS-50G+"), ("prm2-size", "PRM2 is"), ("chunk-order", "chunks are ["),
    ("padding", "header padding"), ("edtb-size", "EDTB is"), ("ids-differ", "header effect IDs differ"),
    ("name-chars", "name has characters"), ("name-blank", "name is blank"), ("text-4", "length is not a multiple of 4"),
    ("text-long", "(real patches: at most 108)"), ("comment-bytes", "comment (TXE1) has non-printable"),
    ("short-name", "header short name differs"), ("tempo-bits", "tempo field has unused bits"), ("edtb-bits", "has unused EDTB bits"),
    ("tempo-range", "outside 40-250"), ("above-max", "above its max"), ("extra-values", "has values in parameters it doesn't have"),
]


def template_index(validation: dict) -> dict:
    """Spec AC5: one case per validation refusal template, listed by name (the test checks each is hit)."""
    texts = [(c["name"], c.get("message", "") + " " + " ".join(c.get("warnings", []))) for c in validation["validate"]]
    texts += [(c["name"], " ".join(c["problems"])) for c in validation["structural"]]
    return {tid: next((n for n, t in texts if needle in t), None) for tid, needle in TEMPLATES}


def hx_main(check: bool) -> int:
    """The HX One guard corpus. Built under tests/ (the only place the write token may be obtained: design C4)."""
    sys.path.insert(0, str(ROOT / "tests"))
    import hx_guard_corpus

    text = json.dumps(hx_guard_corpus.corpus(), separators=(",", ":"), sort_keys=True) + "\n"
    path = OUT / "hx_guard.json"
    if check:
        if not path.exists() or path.read_text() != text:
            print("stale vectors (run tools/gen_vectors.py --hx): hx_guard.json")
            return 1
        return 0
    OUT.mkdir(exist_ok=True)
    path.write_text(text)
    print(f"wrote tests/vectors/hx_guard.json ({path.stat().st_size // 1024} KB)")
    return 0


# ---- HX One values (docs/hxone-ui design R2) ------------------------------------------------------------
HX_PARAMS = [  # (model, key): one or more of every ui_unit, and the known wrong cases (Predelay, Decay)
    ("Dynamic Hall", "Predelay"), ("Dynamic Hall", "Decay"), ("Simple Delay", "Time"), ("Spin Cycle", "Speed"),
    ("Spin Cycle", "Mix"), ("Spin Cycle", "Level"), ("Spin Cycle", "SyncSelect1"), ("Spin Cycle", "TempoSync1"),
    ("Dual Pitch", "Time1"), ("Dual Pitch", "Interval1"), ("Dual Pitch", "Cents1"), ("3 OSC Synth", "OctaveVoice1"),
    ("3 OSC Synth", "PitchVoice1"), ("3 OSC Synth", "PanVoice1"), ("3 OSC Synth", "ShapeVoice1"),
    ("3 OSC Synth", "DepthEF"), ("3 OSC Synth", "EADecay"), ("Euclidean Delay", "LowCut"),
    ("Euclidean Delay", "HighCut"), ("Dynamic Hall", "LowCut"), ("Parametric", "LowQ"), ("Deluxe Phaser", "Stages"),
    ("AM Ring Mod", "AMFreq"), ("Dynamic Hall", "Damping"), ("Shimmer", "Shift1"), ("Rochester Comp", "Attack"),
    ("Stereo Imager", "Width"), ("FlexoVibe", "Warp"), ("Multi-Head", "HD1"),
    ("AM Ring Mod", "LFORate"), ("Ubiquitous Vibe", "Mode"), ("Dimension", "SW1"),  # a rounded minimum; labelled switches
]
HX_SYNTHETIC = [  # ui_units no shipped parameter uses yet, and edge ranges
    {"key": "x_ms", "name": "Delay", "ui_name": "Delay", "ui_unit": "ms", "type": 3, "min": 0, "max": 2, "def": 0.5,
     "labels": None},
    {"key": "x_time_neg", "name": "Offset", "ui_name": "Offset", "ui_unit": "time", "type": 3, "min": -1, "max": 1,
     "def": 0, "labels": None},
    {"key": "x_pct_int", "name": "Amount", "ui_name": "Amount", "ui_unit": "pct", "type": 2, "min": 0, "max": 1,
     "def": 0, "labels": None},
]
HX_TEXTS = ["", "  ", "NaN", "nan", "Infinity", "-Infinity", "1e400", "1e3", "abc", "0", "1", "5.", ".5", "0.5", "1.5",
            "2.5", "50", "150", "200", "-3", "+5", "\u22123", "-0", "50%", "50 %", "150%", "0.5x", "150ms", "150 ms",
            "0.15s", "1.5s", "45.1s", "45.2 s", "1.2kHz", "440Hz", "440 hz", "20.1kHz", "-3dB", "+5st", "-1oct",
            "10cents", "10c", "off", "Off", "centre", "Center", "L 50", "r100", "L 150", "3 furlongs", "On", "yes",
            "1/4", "1/4 Dotted", "vibrato", "4000", "-4000", "4.001kHz", "0.0001", "1.2s", "1.001s", "1.2345s", "0.5ms",
            "8000", "8001", "8.0 s", "8.001 s", "8 beats", "1/64 triplet", "1/1", "slow 1", "LINEAR", "Fast 6"]


def hx_param_dicts() -> list[dict]:
    from sweetspot.hxone.models import Models

    m = Models.load()
    out = []
    for model, key in HX_PARAMS:
        p = next(q for q in m.variants(model)[0].params if q.key == key)
        out.append({"key": f"{model}/{key}", "name": p.name, "ui_name": p.ui_name, "ui_unit": p.ui_unit, "type": p.type,
                    "min": p.min, "max": p.max, "def": p.default, "labels": list(p.labels) if p.labels else None})
    from sweetspot.hxone.format import FLUX_PARAMS

    for p in (FLUX_PARAMS[k] for k in ("on_ms", "on_beat", "off_curve")):
        out.append({"key": f"FLUX/{p.key}", "name": p.name, "ui_name": p.ui_name, "ui_unit": p.ui_unit, "type": p.type,
                    "min": p.min, "max": p.max, "def": p.default, "labels": list(p.labels) if p.labels else None})
    return out + HX_SYNTHETIC


def hx_format_vectors() -> dict:
    from types import SimpleNamespace

    from sweetspot.hxone import format as fmt
    from sweetspot.hxone.models import Models

    params = hx_param_dicts()
    fmt_cases, parse_cases = [], []
    for i, d in enumerate(params):
        p = SimpleNamespace(**d)
        lo, hi = d["min"], d["max"]
        values = [lo, hi, d["def"]]
        if d["type"] == 3:
            values += [lo + (hi - lo) * t for t in (0.123456, 0.25, 0.5, 0.75, 0.999)] + [0.0004995, 0.9995, 9.995]
        elif d["labels"] is None:
            values += [round(lo + (hi - lo) / 2)] + ([1, 990, 999, 1010, 1234, 7999] if d["ui_unit"] == "int_ms" else [])
        for v in values:
            if lo <= v <= hi:
                fmt_cases.append({"p": i, "v": v, "text": fmt.format_value(v, p)})
        shown = [fmt.format_value(v, p) for v in (lo, hi)]  # a bound typed as shown is the bound, spaced or not
        texts = HX_TEXTS + shown + [f" {s.replace(' ', '').upper().replace(fmt.MINUS, '-')} " for s in shown]
        for text in texts:
            for req in (False, True):
                try:
                    parse_cases.append({"p": i, "text": text, "require_unit": req, "value": fmt.parse(text, p, require_unit=req)})
                except ValueError as e:
                    parse_cases.append({"p": i, "text": text, "require_unit": req, "error": str(e)})
    m = Models.load()
    rows = [[v.model, v.variant, q.key, q.ui_name, q.ui_unit, q.hidden] for name in m.names for v in m.variants(name)
            for q in v.params]
    blob = json.dumps(rows, separators=(",", ":"), ensure_ascii=False)
    synth = m.variants("3 OSC Synth")[0]
    groups = m.data["models"]["3 OSC Synth"]["groups"]
    qualified = {"names": [q.ui_name for q in synth.params], "keys": [q.key for q in synth.params], "groups": groups,
                 "shown": fmt.qualified_names([q.ui_name for q in synth.params], [q.key for q in synth.params], groups)}
    return {"params": params, "format": fmt_cases, "parse": parse_cases, "qualified": qualified,
            "loader": {"params": len(rows), "sha256": hashlib.sha256(blob.encode()).hexdigest()}}


def hx_format_main(check: bool) -> int:
    text = json.dumps(hx_format_vectors(), separators=(",", ":"), sort_keys=True, ensure_ascii=False) + "\n"
    path = OUT / "hx_format.json"
    if check:
        if not path.exists() or path.read_text(encoding="utf-8") != text:
            print("stale vectors (run tools/gen_vectors.py --hx-format): hx_format.json")
            return 1
        return 0
    path.write_text(text, encoding="utf-8")
    print(f"wrote tests/vectors/hx_format.json ({path.stat().st_size // 1024} KB)")
    return 0


def hx_flux_vectors() -> dict:
    import struct

    from sweetspot.hxone import format as fmt
    from sweetspot.hxone import hx1b, record
    from sweetspot.hxone.models import Models

    presets, _ = hx1b.read((FIX / "hxone" / "HX One.hx1b").read_bytes())
    cases = []

    def case(name: str, slot: int, changes: dict, patch: tuple[tuple[int, int], ...] = ()) -> None:
        """patch: uint32s put in the preset first, [offset, value]."""
        base = bytearray(presets[slot])
        for off, v in patch:
            struct.pack_into("<I", base, off, v)
        entry = {"case": name, "slot": slot, "patch": [list(p) for p in patch], "changes": changes}
        try:
            out = record.set_flux(bytes(base), changes)
            entry["changed"] = [[i, b] for i, (a, b) in enumerate(zip(base, out, strict=True)) if a != b]
        except ValueError as e:
            entry["error"] = str(e)
        cases.append(entry)

    for field, (off, top, _) in record.FLUX_FIELDS.items():
        for v in sorted({0, 1, top // 2, top}):
            case(f"{field} = {v}", 9, {field: v})
        bad: tuple = (-1, top + 1, 2**32, 1.5, None, "1", True, [])
        for x in bad:
            case(f"{field} refused: {x!r}", 9, {field: x})
        case(f"{field}: an odd stored value replaced", 9, {field: 1}, ((off, 0xFFFFFFFF),))
        case(f"{field}: odd stored values kept", 9, {"on_curve" if field != "on_curve" else "off_curve": 7}, ((off, 9999),))
    case("no change", 69, {})
    case("several at once", 69, {"on_ms": 500, "on_sync": 0, "off_beat": 46, "off_curve": 10})
    case("a good and a bad one: neither", 69, {"on_ms": 500, "off_curve": 11})
    for name in ("on", "on_time", "", "toString"):
        case(f"no such field: {name!r}", 9, {name: 0})
    for off, kind in record.FLUX_TYPES:
        case(f"type word at {off} differs", 9, {"on_curve": 4}, ((off, kind + 1),))
        case(f"type word at {off} has high bytes", 9, {"on_curve": 4}, ((off, kind + 256),))
    m = Models.load()
    changed = []  # a model change: bytes 384-511 after it
    for slot, model, patch in ((69, "Boctaver", ()), (12, "Comet Trails", ()), (69, "Boctaver", ((420, 7), (440, 7), (472, 7), (500, 7)))):
        base = bytearray(presets[slot])
        for off, v in patch:
            struct.pack_into("<I", base, off, v)
        pair = m.pair_of(model)
        variant = m.variant_for(pair) if pair is not None else None
        assert pair is not None and variant is not None, model
        changed.append({"slot": slot, "model": model, "patch": [list(p) for p in patch],
                        "settings": record.change_model(bytes(base), pair, variant)[384:512].hex()})
    texts = [[f, v, fmt.flux_text(v, p)] for f, p in fmt.FLUX_PARAMS.items()
             for v in (range(int(p.max) + 2) if p.labels else (0, 1, 999, 1000, 1010, 8000, 8001, 2**32 - 1))]
    return {"fields": {f: list(x) for f, x in record.FLUX_FIELDS.items()}, "types": [list(t) for t in record.FLUX_TYPES],
            "defaults": {f: p.default for f, p in fmt.FLUX_PARAMS.items()},
            "presets": [list(record.flux(b).values()) for b in presets], "set": cases, "texts": texts,
            "model_change": {"settings": [list(s) for s in record.MODEL_CHANGE_SETTINGS], "cases": changed}}


def hx_flux_main(check: bool) -> int:
    text = json.dumps(hx_flux_vectors(), separators=(",", ":"), ensure_ascii=False) + "\n"
    path = OUT / "hx_flux.json"
    if check:
        if not path.exists() or path.read_text(encoding="utf-8") != text:
            print("stale vectors (run tools/gen_vectors.py --hx-flux): hx_flux.json")
            return 1
        return 0
    path.write_text(text, encoding="utf-8")
    print(f"wrote tests/vectors/hx_flux.json ({path.stat().st_size // 1024} KB)")
    return 0


def main() -> int:
    if "--hx-flux" in sys.argv:
        return hx_flux_main("--check" in sys.argv)
    if "--hx-format" in sys.argv:
        return hx_format_main("--check" in sys.argv)
    if "--hx" in sys.argv:
        return hx_main("--check" in sys.argv)
    validation = validation_vectors()
    validation["template_index"] = template_index(validation)
    missing = [k for k, v in validation["template_index"].items() if v is None]
    if missing:
        print("validation templates with no case:", ", ".join(missing))
        return 1
    vectors = {"codec": codec_vectors(), "patch": patch_vectors(), "validation": validation, "errors": error_vectors(),
               "chain": chain_vectors(), "settings": settings_vectors(), "guard": guard_vectors(),
               "trust": trust_vectors()}
    check = "--check" in sys.argv
    OUT.mkdir(exist_ok=True)
    stale = []
    for name, data in vectors.items():
        text = json.dumps(data, separators=(",", ":"), sort_keys=True) + "\n"
        path = OUT / f"{name}.json"
        if check:
            if not path.exists() or path.read_text() != text:
                stale.append(path.name)
        else:
            path.write_text(text)
    if stale:
        print("stale vectors (run tools/gen_vectors.py):", ", ".join(stale))
        return 1
    if not check:
        for name in vectors:
            print(f"wrote tests/vectors/{name}.json ({(OUT / f'{name}.json').stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
