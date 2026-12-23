// Port of src/sweetspot/effects.py. The table (data/effects_ms50gp.json, from zoom-explorer, MIT) is
// loaded once with set_table(): fetched by the app, read from disk by the tests.

import { pyrepr } from "./patch.js";
import { ValueError } from "./errors.js";

export const EDTB_WIDTHS = Object.freeze([12, 12, 12, 12, 12, 8, 8, 8, 12, 8, 8, 8, 12, 8, 8, 8, 1, 1, 1]);
export const EMPTY_ID = 0x00000000;

let TABLE = null;
const CACHE = new Map();
const deepFreeze = (o) => { if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
// The table is copied and frozen, and can be set only once: nobody holding the original object, and no
// later call, can change a max value or make an unknown effect "known".
export function set_table(table) {
  if (TABLE !== null) throw new Error("effects table already loaded");
  TABLE = deepFreeze(structuredClone(table));
  CACHE.clear();
}

export class ParamDef {
  constructor(name, max, deflt = null, labels = null) { this.name = name; this.max = max; this.default = deflt; this.labels = labels; }
  label(value) { return this.labels && value >= 0 && value < this.labels.length ? this.labels[value] : String(value); }
  parse(text) {
    if (this.labels) {
      const i = this.labels.findIndex((l) => l.toLowerCase() === text.toLowerCase());
      if (i >= 0) return i;
    }
    // Like Python int(text) for ASCII input: surrounding whitespace, a sign, digits with single underscores.
    // Non-ASCII digits and whitespace can differ from int() (NFKC is used); only the Python CLI parses
    // typed values with ParamDef.parse, the app's knobs have their own parser.
    const t = text.normalize("NFKC").trim();
    if (/^[+-]?\d(_?\d)*$/.test(t)) return parseInt(t.replace(/_/g, ""), 10) + 0;  // + 0 turns -0 into 0, as int("-0")
    throw new ValueError(`${this.name}: ${pyrepr(text)} is not a number or a known value`);
  }
}

const id8 = (id) => (id >>> 0).toString(16).padStart(8, "0");
export const id_hex = (id) => "0x" + id8(id).toUpperCase();

// effects.lookup -> {name, params: ParamDef[], known}
export function lookup(effect_id) {
  if (!Number.isInteger(effect_id) || effect_id < 0 || effect_id >= 2 ** 32) throw new TypeError(`effect id must be a 32-bit integer, got ${effect_id}`);
  if (CACHE.has(effect_id)) return CACHE.get(effect_id);
  let def;
  if (effect_id === EMPTY_ID) def = { name: "(empty)", params: [], known: true };
  else {
    if (!TABLE) throw new Error("effects table not loaded (call set_table)");
    const entry = TABLE[id8(effect_id)];
    if (!entry) def = { name: id_hex(effect_id), params: EDTB_WIDTHS.map((w, i) => new ParamDef(`P${i + 1}`, (1 << w) - 1)), known: false };
    else def = { name: entry.name, params: entry.params.map((p) => new ParamDef(p.name, p.max, p.default ?? null, p.values ?? null)), known: true };
  }
  def.params.forEach((p) => { if (p.labels) Object.freeze(p.labels); Object.freeze(p); });
  Object.freeze(def.params); Object.freeze(def);  // like Python's frozen dataclasses
  CACHE.set(effect_id, def);
  return def;
}
