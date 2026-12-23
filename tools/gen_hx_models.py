"""Generate the HX One model data, src/sweetspot/data/hxone_models.json (docs/hxone design ADR-H7, C10).

Inputs, all pinned and committed:
- helixgen-core (MIT) at HELIXGEN_SHA: `_defs_data.json` (per model symbol, the parameters with `id` = order,
  `def`, `min`, `max`, `type` f/i/b) and `_param_ui.json` (display names of models and parameters, unit tags);
- the HX One owner's manual Rev F model list (tests/fixtures/hxone/hxone-models-rev-f.txt);
- the id pairs observed on an HX One (tools/hx_pairs.json);
- the hand map tools/hx_ui_map.json (docs/hxone-ui design R1, R12, R23, R30, R33): each model's category,
  groups and image, each parameter's ui_name and ui_unit (and hidden, U13), the seeded pairs, and the category paints.

Only models in the Rev F list are shipped. Every field records its source in `src`: "helixgen", "factory" (read from
a preset the pedal came with) or "own" (Sweetspot's: a switch without names is Off/On). The output is also copied to
web/data/hxone_models.json (gitignored; tools/build_web.sh copies it too), and the category paints to
web/hx-paints.css (contrast-checked). `--check` fails if either committed file differs from a fresh run; `--paints`
writes only web/hx-paints.css and prints each paint's contrast.

Usage: uv run python tools/gen_hx_models.py [--check | --paints]
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

from sweetspot.hxone import format as hxformat
from sweetspot.hxone import record

ROOT = Path(__file__).resolve().parent.parent
HELIXGEN_SHA = "5327324b2cdad8e9e99557250a7eb20a64852067"
HELIXGEN = ROOT / "third_party" / "helixgen-core" / HELIXGEN_SHA
FIX = ROOT / "tests" / "fixtures" / "hxone"
REV_F = FIX / "hxone-models-rev-f.txt"
PAIRS = ROOT / "tools" / "hx_pairs.json"
OUT = ROOT / "src" / "sweetspot" / "data" / "hxone_models.json"
WEB_OUT = ROOT / "web" / "data" / "hxone_models.json"
UI_MAP = ROOT / "tools" / "hx_ui_map.json"
IMG = ROOT / "web" / "img" / "hx"
PAINTS_OUT = ROOT / "web" / "hx-paints.css"
MANUAL_URL = ("https://line6.com/data/6/0a0004220039697155cf001b7/application/pdf/"
              "HX%20One%20Owner's%20Manual%20-%20English%20.pdf")

# Rev F spellings that the sources (and the pedal's own factory preset names) spell differently. Each was
# checked by hand on 2026-12-20; the owner's factory presets 107, 111 and 125 are named "Alpaca Rouge",
# "Ampeg Liquifier" and "12-String", as the sources spell them.
ALIASES = {
    "Alpaca Rogue": "Alpaca Rouge",
    "Ratatoullie Dist": "Ratatouille Dist",
    "Ampeg Liquifier Chorus": "Ampeg Liquifier",
    "Warble-Matic": "Warble Matic",
    "Random S&H": "Random S/H",
    "\u201863 Spring": "'63 Spring",
    "12 String": "12-String",
    "Saturn 5 Ring Mod": "Saturn 5 RingMod",
}
LEGACY = " (Legacy)"  # helixgen-core's suffix where a legacy model shares an HX model's name
HG_TYPES = {"f": record.FLOAT, "i": record.INT, "b": record.BOOL}
VARIANT_PREFERENCE = ("Stereo", "Mono", None)  # HX One models process in stereo (manual Rev F p. 13)

def number(v: Any) -> Any:
    return int(v) if isinstance(v, bool) else v


def rev_f() -> list[tuple[str, str, str]]:
    out: list[tuple[str, str, str]] = []
    section = ""
    for line in REV_F.read_text(encoding="utf-8").splitlines():
        if line.startswith("# ") and " \u2014 " in line:
            section = line[2:]
        elif line and not line.startswith("#"):
            model, based_on = line.split("\t")
            out.append((model, based_on, section))
    return out


def split_variant(display: str) -> tuple[str, str | None]:
    m = re.fullmatch(r"(.*) (Mono|Stereo)", display)
    return (m.group(1), m.group(2)) if m else (display, None)


def base_symbol(sym: str) -> str:
    return re.sub(r"(Mono|Stereo)$", "", sym)


def compact_src(src: dict[str, str]) -> str | dict[str, str]:
    """The source of each field: one name when every field has the same source, else a field -> source map."""
    return next(iter(src.values())) if len(set(src.values())) == 1 else src


def labels_ok(labels: list[str], kind: int, lo: Any, hi: Any) -> bool:
    """Labels apply to ints and bools, one per value from min to max."""
    return kind in (record.INT, record.BOOL) and len(labels) == int(hi) - int(lo) + 1


def helixgen_labels(ui: dict[str, Any], controls: dict[str, Any]) -> list[str] | None:
    labels = ui.get("labels") or controls.get(ui.get("tag", ""), {}).get("labels")
    return list(labels) if labels else None


def load_sources() -> tuple[dict[str, list[dict[str, Any]]], dict[str, Any]]:
    defs = json.loads((HELIXGEN / "_defs_data.json").read_text(encoding="utf-8"))
    ui = json.loads((HELIXGEN / "_param_ui.json").read_text(encoding="utf-8"))

    hg: dict[str, list[dict[str, Any]]] = {}
    for num, sym in defs["model_names"].items():
        display = ui["model_names"].get(sym)
        if display is None:
            continue  # internal symbols (harnesses, null model): no display name, not selectable
        name, variant = split_variant(display)
        sibling = base_symbol(sym) + ("Stereo" if sym.endswith("Mono") else "Mono")
        ui_params = ui["models"].get(sym) or ui["models"].get(sibling) or {}
        params = []
        for key, p in sorted(defs["model_params"][num].items(), key=lambda kv: kv[1]["id"]):
            pui = ui_params.get(key, {})
            kind = HG_TYPES[p["type"]]
            param: dict[str, Any] = {"key": key, "name": pui.get("name", key), "type": kind,
                                     "def": number(p["def"]), "min": number(p["min"]), "max": number(p["max"])}
            src = dict.fromkeys(("key", "name", "type", "def", "min", "max"), "helixgen")
            if pui.get("tag"):
                param["unit"], src["unit"] = pui["tag"], "helixgen"
            labels = helixgen_labels(pui, ui["controls"])
            if labels and labels_ok(labels, kind, param["min"], param["max"]):
                param["labels"], src["labels"] = labels, "helixgen"
            elif kind == record.BOOL:
                param["labels"], src["labels"] = ["Off", "On"], "own"
            param["src"] = src
            params.append(param)
        hg.setdefault(name, []).append({"variant": variant, "symbol": sym, "params": params})
    # a note-length list without names gets the names of the others with its range (the source has one such list)
    everything = [p for vs in hg.values() for v in vs for p in v["params"]]
    notes = {(p["min"], p["max"]): p["labels"] for p in everything if p.get("unit") == "sync_note" and "labels" in p}
    for p in everything:
        if p["key"].startswith("SyncSelect") and "labels" not in p and (p["min"], p["max"]) in notes:
            p["labels"], p["src"]["labels"] = list(notes[p["min"], p["max"]]), "helixgen"
        p["src"] = compact_src(p["src"])
    for variants in hg.values():
        variants.sort(key=lambda v: VARIANT_PREFERENCE.index(v["variant"]))
    sources = {"defs": defs["source"], "ui": ui["source"]}
    return hg, sources


# ---- display data (docs/hxone-ui design R1, R12, R22, R30, R33) --------------------------------------
KEEP_CASE = {"Hz"}


def sentence(name: str) -> str:
    """'Room Size' -> 'Room size'; acronyms, units and numbers keep their case ('LFO Rate' -> 'LFO rate')."""
    words = name.split(" ")
    return " ".join([words[0]] + [w.lower() if re.fullmatch(r"[A-Z][a-z]+", w) and w not in KEEP_CASE else w
                                  for w in words[1:]])


def split_camel(name: str) -> str:
    """An internal one-word name to words ('BitDepth' -> 'Bit Depth'); '2200Hz' -> '2200 Hz'."""
    if " " not in name:
        name = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name)
    return re.sub(r"(?<=[0-9])(?=k?Hz$)", " ", name)


def sync_name(key: str, keys: set[str]) -> str | None:
    m = re.fullmatch(r"(SyncSelect|TempoSync)([12])", key)
    if not m:
        return None
    base = "Sync" if m.group(1) == "SyncSelect" else "Tempo sync"
    return f"{base} {m.group(2)}" if f"{m.group(1)}2" in keys else base


def category_of(name: str, section: str, umap: dict[str, Any]) -> str:
    hits = [c for c, names in umap["category_models"].items() if name in names]
    if len(hits) > 1:
        raise SystemExit(f"{name!r} is listed under two categories: {hits}")
    if hits:
        return str(hits[0])
    kind = section.split(" \u2014 ")[0]
    if kind not in umap["sections"]:
        raise SystemExit(f"{name!r}: section {section!r} has no category in tools/hx_ui_map.json")
    return str(umap["sections"][kind])


def image_files() -> set[str]:
    """The images that can be used: present in web/img/hx/ and listed in its SOURCES.json."""
    manifest = IMG / "SOURCES.json"
    if not manifest.exists():
        return set()
    listed = {e["file"] for e in json.loads(manifest.read_text(encoding="utf-8"))}
    return {f for f in listed if (IMG / f).is_file()}


def ui_unit_of(p: dict[str, Any], tag: str | None, umap: dict[str, Any], override: str | None) -> str:
    rules: dict[str, str] = umap["unit_rules"]
    if override:
        return override
    if tag is None:  # the source names no unit: the parameter's own name and range tell it (hx_ui_map.json)
        for rule in umap["unit_by_name"]:
            if p.get("labels") and rule["ui_unit"] != "note":
                continue
            if re.search(rule["match"], p["key"]) and rule["min"] <= p["min"] and p["max"] <= rule["max"]:
                return str(rule["ui_unit"])
    if tag in rules and not (p.get("labels") and rules[tag] != "note"):
        return rules[tag]
    if p["type"] == record.FLOAT and (p["min"], p["max"]) == (0, 1):
        return "dial10"
    return "raw"


def add_ui(models: dict[str, Any], umap: dict[str, Any]) -> None:
    """Adds each model's category, groups and image, and each parameter's ui_name and ui_unit, and hidden if so."""
    usable = image_files()
    images = [(re.compile(e["match"]), e["file"]) for e in umap["images"] if e["file"] in usable]
    for name in umap["params"]:
        if name not in models:
            raise SystemExit(f"tools/hx_ui_map.json params: no model {name!r}")
    for name, m in models.items():
        m["category"] = category_of(name, m["section"], umap)
        hit = next((f for rx, f in images if rx.search(m["based_on"])), None)
        if hit:
            m["image"] = hit
        over: dict[str, dict[str, str]] = umap["params"].get(name, {})
        keys = {p["key"] for v in m["variants"] for p in v["params"]}
        # a variant's parameter may lack the display name or unit tag its sibling has (same key)
        named = {p["key"]: p["name"] for v in m["variants"] for p in v["params"] if p["name"] != p["key"]}
        tagged = {p["key"]: p["unit"] for v in m["variants"] for p in v["params"] if p.get("unit")}
        for v in m["variants"]:
            for p in v["params"]:
                key, o = p["key"], over.get(p["key"], {})
                src = named.get(key, p["name"])
                p["ui_name"] = (o.get("ui_name") or umap["names"].get(key) or umap["names"].get(src)
                                or sync_name(key, keys) or sentence(split_camel(src)))
                p["ui_unit"] = ui_unit_of(p, p.get("unit") or tagged.get(key), umap, o.get("ui_unit"))
                if p["ui_unit"] not in hxformat.UI_UNITS:
                    raise SystemExit(f"{name}/{key}: ui_unit {p['ui_unit']!r} is not one of {hxformat.UI_UNITS}")
        groups = umap["groups"].get(name)
        if groups:
            check_groups(name, m, groups)
            m["groups"] = groups
        for v in m["variants"]:
            shown = hxformat.qualified_names([q["ui_name"] for q in v["params"]], [q["key"] for q in v["params"]],
                                             m.get("groups", []))
            if len(set(shown)) != len(shown):
                raise SystemExit(f"{name} ({v['variant']}): two parameters show the same name: {shown}")
    for name, hidden in umap["hidden"].items():
        if name not in models or not set(hidden) <= {p["key"] for v in models[name]["variants"] for p in v["params"]}:
            raise SystemExit(f"tools/hx_ui_map.json hidden: no model {name!r}, or not all of {hidden} are its parameters")
        for v in models[name]["variants"]:
            for p in v["params"]:
                if p["key"] in hidden:
                    p["hidden"] = True
    for name in umap["groups"]:
        if name not in models:
            raise SystemExit(f"tools/hx_ui_map.json groups: no model {name!r}")


def check_groups(name: str, m: dict[str, Any], groups: list[dict[str, Any]]) -> None:
    """Groups are runs of parameter keys (R30): together, every key of each variant once, in pedal order."""
    flat = [k for g in groups for k in g["keys"]]
    if len(set(flat)) != len(flat):
        raise SystemExit(f"{name}: a key is in two groups")
    every = {p["key"] for v in m["variants"] for p in v["params"]}
    if set(flat) != every:
        raise SystemExit(f"{name}: groups miss {sorted(every - set(flat))} or name unknown keys "
                         f"{sorted(set(flat) - every)}")
    for v in m["variants"]:
        order = [p["key"] for p in v["params"]]
        if [k for k in flat if k in order] != order:
            raise SystemExit(f"{name} ({v['variant']}): the groups are not in pedal order")


def add_pairs(models: dict[str, Any]) -> tuple[dict[str, str], dict[str, str | None], dict[str, str]]:
    """The pair table, checked one-to-one: (pair -> model, pair -> variant, pair -> confidence where the name
    was matched by hand). Also sets the pedal's own defaults of parameters it doesn't show."""
    observed = json.loads(PAIRS.read_text(encoding="utf-8"))
    pairs: dict[str, str] = {}
    variants: dict[str, str | None] = {}
    src: dict[str, str] = {}
    for row in observed["pairs"]:
        key, name = row["pair"], row["model"]
        if name is None:
            continue
        if name not in models or key in pairs or name in pairs.values():
            raise SystemExit(f"pair {key} -> {name!r}: no such model, or the pair table would not be one-to-one")
        pairs[key], variants[key] = name, models[name]["variants"][0]["variant"]
        if "confidence" in row:
            if row["confidence"] not in ("confirmed", "high", "medium", "low"):
                raise SystemExit(f"pair {key}: confidence is confirmed, high, medium or low, not {row['confidence']!r}")
            src[key] = row["confidence"]
    for d in observed["defaults"]:
        variant = next(v for v in models[d["model"]]["variants"] if v["variant"] == d["variant"])
        param = next(q for q in variant["params"] if q["key"] == d["key"])
        fields = (dict.fromkeys(("key", "name", "type", "def", "min", "max"), param["src"])
                  if isinstance(param["src"], str) else dict(param["src"]))
        param["def"], fields["def"] = d["value"], "factory"
        param["src"] = compact_src(fields)
    return pairs, variants, src


# ---- category paints (R23): every paint keeps >= 4.5:1 for the text on it -----------------------------------
INK_DARK, INK_LIGHT, CHROME, SHADE = "#17130E", "#F6F1E8", "#1D1F23", "#16181B"


def _rgb(h: str) -> list[int]:
    return [int(h[i:i + 2], 16) for i in (1, 3, 5)]


def _hex(c: list[float]) -> str:
    return "#" + "".join(f"{max(0, min(255, round(x))):02X}" for x in c)


def luminance(h: str) -> float:
    c = [x / 255 for x in _rgb(h)]
    c = [x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def contrast(a: str, b: str) -> float:
    x, y = luminance(a), luminance(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)


def mix(a: str, b: str, t: float) -> str:
    return _hex([x + (y - x) * t for x, y in zip(_rgb(a), _rgb(b), strict=True)])


def over(base: str, rgba: str) -> str:
    """An #RRGGBBAA well composited over its paint."""
    return mix(base, rgba[:7], int(rgba[7:9], 16) / 255)


def paint_vars(key: str, base: str) -> tuple[str, str]:
    paint = base
    ink = INK_DARK if contrast(paint, INK_DARK) >= contrast(paint, INK_LIGHT) else INK_LIGHT
    while contrast(paint, ink) < 4.6:  # too mid-tone for either ink: darken the plate under cream ink
        ink, paint = INK_LIGHT, mix(paint, "#000000", 0.04)
    dark = ink == INK_DARK
    hi = mix(paint, "#FFFFFF", 0.16) if dark else paint
    lo = paint if dark else mix(paint, "#000000", 0.18)
    well, well2 = ("#FFFFFF2E", "#FFFFFF1F") if dark else ("#0000002E", "#0000001F")
    text = base
    while contrast(text, CHROME) < 4.6:  # the category name on the dark chrome
        text = mix(text, "#FFFFFF", 0.05)
    worst = min(contrast(c, ink) for c in (hi, lo, paint, over(hi, well), over(lo, well), over(hi, well2),
                                           over(lo, well2)))
    if worst < 4.5:
        raise SystemExit(f"paint {key}: text contrast {worst:.2f} < 4.5")
    track = "#17130E40" if dark else "#F6F1E84D"
    css = (f".cat-{key}{{--paint:{paint};--plate-hi:{hi};--plate-lo:{lo};--ink:{ink};--paint-text:{text};"
           f"--plate-track:{track};--well:{well};--well-2:{well2};--tint:{mix(base, SHADE, 0.82)};"
           f"--tint-2:{mix(base, SHADE, 0.7)}}}")
    return css, f"{key}: plate {paint} ink {ink} worst {worst:.2f}; text on chrome {text} {contrast(text, CHROME):.2f}"


def paints_css(umap: dict[str, Any]) -> str:
    keys = [c["key"] for c in umap["categories"]]
    if set(keys) != set(umap["paints"]):
        raise SystemExit("tools/hx_ui_map.json: paints and categories differ")
    lines = [paint_vars(k, umap["paints"][k])[0] for k in keys]
    return ("/* generated by tools/gen_hx_models.py from tools/hx_ui_map.json: category enclosure paints, "
            "contrast-checked (docs/hxone-ui design R23, R24) */\n" + "\n".join(lines) + "\n")


def build() -> dict[str, Any]:
    hg, hg_source = load_sources()
    umap = json.loads(UI_MAP.read_text(encoding="utf-8"))
    models: dict[str, Any] = {}
    coverage: list[dict[str, Any]] = []
    for manual, based_on, section in rev_f():
        name = ALIASES.get(manual, manual)
        if "Legacy" in section and name + LEGACY in hg:
            name += LEGACY
        entry: dict[str, Any] = {"model": manual, "section": section}
        if name in hg:
            variants, src = hg[name], "helixgen"
        else:
            coverage.append({**entry, "key": None, "src": None,
                             "reason": "not in helixgen-core (searched by name): parameters are shown by position"})
            continue
        if name in models:
            raise SystemExit(f"two Rev F models map to {name!r}")
        models[name] = {"manual": manual, "based_on": based_on, "section": section, "variants": variants}
        cov = {**entry, "key": name, "src": src}
        if name != manual:
            cov["note"] = f"listed in the sources as {name!r}"
        coverage.append(cov)

    pairs, pair_variants, confidence = add_pairs(models)
    pair_src = dict.fromkeys(confidence, "seed")
    add_ui(models, umap)
    return {
        "v": 1,
        "sources": {
            "helixgen-core": {"url": "https://github.com/sheax0r/helixgen-core", "sha": HELIXGEN_SHA, "licence": "MIT",
                              "files": ["src/helixgen/device/_defs_data.json", "src/helixgen/device/_param_ui.json"],
                              "upstream": hg_source},
            "manual": {"title": "HX One Owner's Manual Rev F (firmware 3.83)", "url": MANUAL_URL,
                       "list": "tests/fixtures/hxone/hxone-models-rev-f.txt"},
            "pairs": {"file": "tools/hx_pairs.json",
                      "rule": "observed on an HX One; the pairs in pair_src were matched by hand (docs/hxone-ui R33)"},
            "ui": {"file": "tools/hx_ui_map.json",
                   "fields": ["categories", "models.*.category", "models.*.groups", "models.*.image",
                              "variants.*.params.*.ui_name", "variants.*.params.*.ui_unit",
                              "variants.*.params.*.hidden"]},
            "factory": {"file": "tools/hx_pairs.json",
                        "rule": "a default the pedal holds where helixgen-core's differs (a parameter it doesn't show)"},
        },
        "categories": [{"key": c["key"], "label": c["label"], "art": f"cat-{c['key']}.svg"}
                       for c in umap["categories"]],
        "models": models,
        "pairs": pairs,
        "pair_variants": pair_variants,
        "pair_src": pair_src,
        "pair_confidence": confidence,
        "coverage": coverage,
        "verified": {"model_change": True, "expression": True},  # spikes S1 and S2 passed (2026-12-20)
    }


def render(doc: dict[str, Any]) -> str:
    """Compact JSON, one model, pair or coverage entry per line (small to fetch, readable in a diff)."""
    def one(v: Any) -> str:
        return json.dumps(v, ensure_ascii=False, separators=(",", ":"))

    def block(d: dict[str, Any] | list[Any]) -> str:
        if isinstance(d, list):
            return "[\n" + ",\n".join(one(x) for x in d) + "\n]"
        return "{\n" + ",\n".join(f"{one(k)}:{one(v)}" for k, v in d.items()) + "\n}"

    by_line = ("categories", "models", "pairs", "pair_variants", "pair_src", "pair_confidence", "coverage")
    parts = [f"{one(k)}:{block(v) if k in by_line else one(v)}" for k, v in doc.items()]
    return "{\n" + ",\n".join(parts) + "\n}\n"


def main() -> None:
    umap = json.loads(UI_MAP.read_text(encoding="utf-8"))
    css = paints_css(umap)
    if "--paints" in sys.argv:
        PAINTS_OUT.write_text(css, encoding="utf-8")
        for k in umap["paints"]:
            print(paint_vars(k, umap["paints"][k])[1])
        print(f"wrote {PAINTS_OUT.relative_to(ROOT)}")
        return
    text = render(build())
    if "--check" in sys.argv:
        stale = [str(f.relative_to(ROOT)) for f, want in ((OUT, text), (PAINTS_OUT, css))
                 if not f.exists() or f.read_text(encoding="utf-8") != want]
        if stale:
            raise SystemExit(f"{', '.join(stale)} stale: run tools/gen_hx_models.py")
        print("hxone_models.json and hx-paints.css are current")
        return
    OUT.write_text(text, encoding="utf-8")
    PAINTS_OUT.write_text(css, encoding="utf-8")
    WEB_OUT.parent.mkdir(parents=True, exist_ok=True)
    WEB_OUT.write_text(text, encoding="utf-8")
    doc = json.loads(text)
    have = sum(1 for c in doc["coverage"] if c["key"])
    imaged = sum(1 for m in doc["models"].values() if "image" in m)
    print(f"wrote {OUT.relative_to(ROOT)}, {WEB_OUT.relative_to(ROOT)} and {PAINTS_OUT.relative_to(ROOT)}: "
          f"{len(doc['models'])} models, {have}/{len(doc['coverage'])} Rev F models with metadata, "
          f"{len(doc['pairs'])} pairs ({len(doc['pair_src'])} seeded), {imaged} models with an image")


if __name__ == "__main__":
    main()
