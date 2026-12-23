// Port of src/sweetspot/hxone/models.py: HX One model data and the model id-pair table (spec AC12, AC16; design
// ADR-H7, ADR-H8, C10). The shipped data (data/hxone_models.json) gives each model's parameters per Mono/Stereo
// variant, and the id pairs seeded from the owner's presets. Learned pairs come on top; shipped pairs win,
// except the ones seeded by hand (pair_src "seed", docs/hxone-ui R33): a pair the owner named wins over those.
// Learned pairs are kept by the caller (the browser engine: IndexedDB store `hxone_models`), as
//   {"v": 1, "pairs": {"<id16>/<id20>": "<model>"}, "pair_variants": {"<id16>/<id20>": "Mono"|"Stereo"|null}}
// through the `save(doc)` callback, called on every change, as Python saves its file.

import { ValueError } from "../core/errors.js";
import * as record from "./record.js";
import { repr } from "./pyfmt.js";

const VARIANT_PREFERENCE = ["Stereo", "Mono", null];  // when Mono and Stereo types are equal

export class ModelsError extends ValueError { constructor(m) { super(m); this.name = "ModelsError"; } }

export class Param {
  constructor(p) {
    this.key = p.key; this.name = p.name; this.type = p.type; this.default = p.def; this.min = p.min; this.max = p.max;
    this.unit = p.unit ?? null; this.labels = p.labels && p.labels.length ? Object.freeze([...p.labels]) : null; this.src = p.src;
    this.ui_name = p.ui_name ?? p.name; this.ui_unit = p.ui_unit ?? "raw";  // docs/hxone-ui design R1, R2
    this.hidden = p.hidden ?? false;  // stored, but not on the pedal's screen: kept, never shown (docs/hxone-ui U13)
    Object.freeze(this);
  }
}

export class Variant {
  constructor(model, variant, symbol, params) {
    this.model = model; this.variant = variant; this.symbol = symbol; this.params = Object.freeze(params);
    this.types = Object.freeze(params.map((p) => p.type));
    Object.freeze(this);
  }
}

export const pairKey = (pair) => `${pair[0]}/${pair[1]}`;

// models.parse_pair_key
export function parsePairKey(key) {
  if (typeof key !== "string") return null;
  const m = /^([0-9]{1,10})\/([0-9]{1,10})$/.exec(key);
  if (!m) return null;
  const pair = [Number(m[1]), Number(m[2])];
  return pair.every((x) => x < 2 ** 32) ? pair : null;
}

const sameTypes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const cmpPair = (a, b) => a[0] - b[0] || a[1] - b[1];

export class Models {
  // data: the shipped hxone_models.json; save(doc): keeps the learned pairs (null: not kept); log(line)
  constructor(data, { save = null, log = () => {} } = {}) {
    this.data = data;
    this.verified = { ...data.verified };
    this._variants = new Map(Object.entries(data.models).map(([name, m]) => [name, Object.freeze(m.variants.map(
      (v) => new Variant(name, v.variant ?? null, v.symbol, v.params.map((p) => new Param(p)))))]));
    this._pairs = new Map();  // pairKey -> Variant
    for (const [key, name] of Object.entries(data.pairs)) {
      const pair = parsePairKey(key);
      const variant = this._variantNamed(name, data.pair_variants[key] ?? null);
      if (pair === null || variant === null) throw new ValueError(`shipped pair ${key} -> ${repr(name)} is not valid`);
      this._pairs.set(pairKey(pair), variant);
    }
    this._shipped = new Set(this._pairs.keys());
    // the shipped pairs that are guesses, with their confidence: pairKey -> "confirmed", "high", "medium" or "low"
    this._seeds = new Map([...this._shipped].filter((k) => data.pair_src?.[k] === "seed").map((k) => [k, data.pair_confidence?.[k] ?? null]));
    this._save = save;
    this._log = log;
    this.dropped = [];  // entries dropped when the learned pairs were loaded
  }

  // Models.load: the shipped data plus the learned pairs kept so far (validated as an import)
  static load(data, learned = null, opts = {}) {
    const m = new Models(data, { ...opts, save: null });
    if (learned !== null && learned !== undefined) m.dropped = m._accept(learned);
    m._save = opts.save ?? null;
    return m;
  }

  // ---- lookups
  get names() { return [...this._variants.keys()]; }
  variants(model) { return this._variants.get(model) ?? []; }
  variantFor(pair) { return this._pairs.get(pairKey(pair)) ?? null; }
  pairOf(name) {
    for (const [k, v] of this._pairs) if (v.model === name) return parsePairKey(k);
    return null;
  }
  learned() { return new Map([...this._pairs].filter(([k]) => !this._shipped.has(k))); }
  isShipped(pair) { return this._shipped.has(pairKey(pair)); }
  // how sure a seeded pair's model is; null if it isn't (or is no longer) a seed
  seedConfidence(pair) { return this._seeds.get(pairKey(pair)) ?? null; }

  _variantNamed(model, variant) { return this.variants(model).find((v) => v.variant === variant) ?? null; }

  _variantByTypes(model, types) {
    const match = this.variants(model).filter((v) => sameTypes(v.types, types));
    match.sort((a, b) => VARIANT_PREFERENCE.indexOf(a.variant) - VARIANT_PREFERENCE.indexOf(b.variant));
    return match[0] ?? null;
  }

  // why the pair can't be that model's, or null. byOwner: the owner's name wins over a seeded pair
  _conflict(pair, model, { byOwner = false } = {}) {
    const key = pairKey(pair);
    const held = this.variantFor(pair);
    if (held && !(byOwner && this._seeds.has(key))) return `pair ${key} is already ${repr(held.model)}`;
    const other = this.pairOf(model);
    if (other !== null && pairKey(other) !== key && !(byOwner && this._seeds.has(pairKey(other)))) return `${repr(model)} already holds pair ${pairKey(other)}`;
    return null;
  }

  // the owner's name for a pair: a seed for the same pair, or for the same model, gives way
  _setOwned(pair, variant) {
    const other = this.pairOf(variant.model);
    for (const k of [pairKey(pair), other === null ? null : pairKey(other)]) {
      if (this._seeds.delete(k)) { this._pairs.delete(k); this._shipped.delete(k); }
    }
    this._pairs.set(pairKey(pair), variant);
  }

  // ---- learning
  // Models.learn: learn the pair of a preset read from the pedal (spec AC16). True if a pair was added.
  learn(body) {
    let parsed;
    try { parsed = record.parse(body); } catch (e) { if (e instanceof ValueError) return false; throw e; }
    if (!this._variants.has(parsed.name)) return false;
    const held = this.variantFor(parsed.pair);
    if (held) {
      if (held.model !== parsed.name) this._log(`not learned: pair ${pairKey(parsed.pair)} is already ${repr(held.model)}`);
      return false;
    }
    const variant = this._variantByTypes(parsed.name, parsed.entries.map(([k]) => k));
    if (!variant) return false;
    const conflict = this._conflict(parsed.pair, parsed.name);
    if (conflict) { this._log(`not learned: ${conflict}`); return false; }
    this._pairs.set(pairKey(parsed.pair), variant);
    this._persist();
    return true;
  }

  // Models.name_pair: name an unknown (or seeded) pair by hand, checked against a preset body that uses it (spec AC16)
  namePair(pair, model, body) {
    pair = [Math.trunc(Number(pair[0])), Math.trunc(Number(pair[1]))];
    if (!this._variants.has(model)) throw new ModelsError(`${repr(model)} has no metadata`);
    const parsed = record.parse(body);
    if (parsed.pair[0] !== pair[0] || parsed.pair[1] !== pair[1]) throw new ModelsError(`that preset uses pair ${pairKey(parsed.pair)}, not ${pairKey(pair)}`);
    const conflict = this._conflict(pair, model, { byOwner: true });
    if (conflict) throw new ModelsError(conflict);
    const variant = this._variantByTypes(model, parsed.entries.map(([k]) => k));
    if (!variant) throw new ModelsError(`the preset's parameter types don't match ${repr(model)}`);
    this._setOwned(pair, variant);
    this._persist();
    return variant;
  }

  // ---- export and import
  export() {
    const learned = [...this.learned()].map(([k, v]) => [parsePairKey(k), v]).sort((a, b) => cmpPair(a[0], b[0]));
    return { v: 1, pairs: Object.fromEntries(learned.map(([p, v]) => [pairKey(p), v.model])),
      pair_variants: Object.fromEntries(learned.map(([p, v]) => [pairKey(p), v.variant])) };
  }

  // Models.import_: add the valid, non-conflicting pairs of an exported file; returns the dropped entries
  import_(doc) {
    const dropped = this._accept(doc);
    this._persist();
    return dropped;
  }

  _accept(doc) {
    const dropped = [];
    const isDict = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
    if (!isDict(doc) || doc.v !== 1 || !isDict(doc.pairs)) {
      dropped.push("not a v1 learned-models file: nothing imported");
    } else {
      const variants = isDict(doc.pair_variants) ? doc.pair_variants : {};
      for (const [key, model] of Object.entries(doc.pairs)) {
        const reason = this._acceptOne(key, model, Object.hasOwn(variants, key) ? variants[key] : undefined);
        if (reason) dropped.push(`${repr(key)} -> ${repr(model)}: ${reason}`);
      }
    }
    for (const d of dropped) this._log(`learned models: dropped ${d}`);
    return dropped;
  }

  _acceptOne(key, model, variantName) {
    const pair = parsePairKey(key);
    if (pair === null) return "not a pair";
    if (typeof model !== "string" || !this._variants.has(model)) return "no metadata for that model";
    let variant;
    if (variantName === undefined) {
      const sigs = new Set(this.variants(model).map((v) => v.types.join(",")));
      if (sigs.size !== 1) return "variant unknown (its Mono and Stereo parameters differ)";
      variant = this._variantByTypes(model, this.variants(model)[0].types);
    } else if (variantName === null || typeof variantName === "string") {
      variant = this._variantNamed(model, variantName);
    } else {
      variant = null;
    }
    if (!variant) return "no such variant";
    const conflict = this._conflict(pair, model, { byOwner: true });
    if (conflict) return conflict;
    this._setOwned(pair, variant);
    return null;
  }

  _persist() {
    if (this._save) this._save(this.export());
  }
}
