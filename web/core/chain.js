// Port of src/sweetspot/chain.py: build MS-50G+ patches from a chain draft (docs/chain, ADR-15..18).
// Pure functions over bytes. Every result is self-checked before it is returned.
import { EDTB_WIDTHS, EMPTY_ID, lookup, id_hex } from "./effects.js";
import { NAME_CHARS, NAME_LEN, PATCH_SIZE, SHORT_NAME, Patch, PatchError, pyrepr, le_bigint } from "./patch.js";
import { concat, equal } from "./codec.js";
import { structural_problems } from "./validate.js";

export const MAX_EFFECTS = 6;
export const ENTRY = 24;
const _LINESEL = [0x07000F00, 0x09000F00], _BPM = [0x07000FF0];
export const LINESEL_IDS = Object.freeze({ has: (x) => _LINESEL.includes(x) });
export const BPM_IDS = Object.freeze({ has: (x) => _BPM.includes(x) });
export const PREAMP_GROUP = 0x04;
// the effect kinds shown in the UIs: the HX One's, plus Amp and SFX (docs/fx-categories); display only
export const CATEGORIES = Object.freeze({ 1: "Dynamics", 2: "Filter", 3: "Distortion", 4: "Amp", 6: "Modulation", 7: "SFX", 8: "Delay", 9: "Reverb" });
export const CATEGORY_OF_EFFECT = Object.freeze({
  [0x020000B0]: "EQ",  // Gt GEQ 7
  [0x020000D0]: "EQ",  // ParaEQ
  [0x030001A0]: "EQ",  // Aco.Sim: Line 6 lists its Acoustic Sim under EQ
  [0x06000130]: "Pitch/Synth",  // Octaver
  [0x06000150]: "Pitch/Synth",  // PolyOct
  [0x06000160]: "Pitch/Synth",  // HPS
  [0x06000171]: "Pitch/Synth",  // PolyShift
  [0x07000010]: "Modulation",  // AutoPan
  [0x07000020]: "Looper",  // LoopRoll
  [0x07000030]: "Pitch/Synth",  // Sitar Sim
});
const PRM2_PATTERN = 0b101010000110010000100000;
const fromHex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const _EMPTY_CONTENT = fromHex(
  "50544346a8000000020000000100000000000400000000000000456d70747920202020200000000054584a3100000000"
  + "5458453100000000454454421800000001000000000000000000000000000000000000000000000050524d3220000000"
  + "000000000000000000800c0000000000000000000000000000000000000080074e414d4520000000456d707479202020"
  + "202020202020202020202020202020202020202000000000");
// Exported copies: changing them can't change erase_bytes or build_patch.
export const EMPTY_CONTENT = Uint8Array.from(_EMPTY_CONTENT);
export const EMPTY_ENTRY = _EMPTY_CONTENT.slice(64, 88);

export class OutOfRange extends PatchError {
  constructor(position, effect, param, value, maximum) {
    super(`${effect} ${param} is ${value}, above its range 0–${maximum}`);
    this.name = "OutOfRange";
    Object.assign(this, { position, effect, param, value, maximum });
  }
}

// DraftFx: exactly one of id / keep. Draft: {name, effects}
export const DraftFx = ({ id = null, keep = null, on = true, values = [] } = {}) => ({ id, keep, on, values });
export const Draft = (name, effects) => ({ name, effects });

const group = (id) => Math.floor(id / 0x1000000);
export function category_of(effect_id) {
  if (effect_id === EMPTY_ID || !lookup(effect_id).known) return "Unknown";
  return CATEGORY_OF_EFFECT[effect_id] ?? CATEGORIES[group(effect_id)] ?? "Unknown";
}
export const is_empty_form = (p) => p.header_effect_ids.length === 1 && p.header_effect_ids[0] === EMPTY_ID;

export function decode_entry(entry) {
  const v = le_bigint(entry);
  let pos = 30n;
  const vals = [];
  for (const w of EDTB_WIDTHS) { vals.push(Number((v >> pos) & ((1n << BigInt(w)) - 1n))); pos += BigInt(w); }
  return [Boolean(v & 1n), Number((v >> 1n) & ((1n << 29n) - 1n)), vals];
}

export function encode_entry(on, effect_id, values) {
  if (values.length > EDTB_WIDTHS.length) throw new PatchError("too many values");
  let v = (on ? 1n : 0n) | (BigInt(effect_id) << 1n);
  let pos = 30n;
  values.forEach((x, i) => {
    const w = EDTB_WIDTHS[i];
    if (!(Number.isInteger(x) && x >= 0 && x < 2 ** w)) throw new PatchError(`value ${x} doesn't fit a ${w}-bit field`);
    v |= BigInt(x) << pos; pos += BigInt(w);
  });
  const out = new Uint8Array(ENTRY);
  for (let i = 0; i < ENTRY; i++) { out[i] = Number(v & 0xFFn); v >>= 8n; }
  return out;
}

function entries(p) {
  const [off, n] = p.chunks.get("EDTB");
  return Array.from({ length: Math.floor(n / ENTRY) }, (_, i) => p.raw.slice(off + i * ENTRY, off + (i + 1) * ENTRY));
}

export function draft_from_patch(p) {
  if (is_empty_form(p)) return Draft(p.name, []);
  const out = [];
  p.effects.forEach((e, i) => {
    const d = lookup(e.id);
    if (e.id === EMPTY_ID || !d.known) { out.push(DraftFx({ keep: i, on: e.enabled })); return; }
    d.params.forEach((pd, k) => { if (e.params[k] > pd.max) throw new OutOfRange(i, d.name, pd.name, e.params[k], pd.max); });
    out.push(DraftFx({ id: e.id, on: e.enabled, values: e.params.slice(0, d.params.length) }));
  });
  return Draft(p.name, out);
}

const mask = (ids, pred) => ids.reduce((m, x, i) => (pred(x) ? m | (1 << i) : m), 0);
export const edit_slot_pattern = (edit, nfx) => ((PRM2_PATTERN & (0xFFFFFF >> (4 * (MAX_EFFECTS - nfx)))) >> (4 * (edit + 1))) & 0xFFFF;

export function recompute_prm2(prm2, ids) {
  const b = Uint8Array.from(prm2);
  const n = ids.length;
  const edit = Math.min((b[10] & 0xE0) >> 5, n - 1);
  b[10] = (b[10] & 0x1F) | (edit << 5);
  const pat = edit_slot_pattern(edit, n);
  b[11] = pat & 0xFF; b[12] = pat >> 8;
  const pre = mask(ids, (x) => group(x) === PREAMP_GROUP);
  const bpm = mask(ids, (x) => BPM_IDS.has(x));
  const ls = mask(ids, (x) => LINESEL_IDS.has(x));
  b[20] = (b[20] & 0x81) | (pre << 1);
  b[21] = (b[21] & 0x0F) | ((bpm & 0x0F) << 4);
  b[22] = (b[22] & 0x7C) | (bpm >> 4) | ((ls & 1) << 7);
  b[23] = (b[23] & 0xE0) | (ls >> 1);
  return b;
}

export const prm2_fields = (p) => ({ edit: (p[10] & 0xE0) >> 5, pattern: p[11] | (p[12] << 8), preamp: (p[20] & 0x7E) >> 1,
  bpm: ((p[21] & 0xF0) >> 4) | ((p[22] & 0x03) << 4), linesel: ((p[22] & 0x80) >> 7) | ((p[23] & 0x1F) << 1) });

function resolve_ids(source, d) {
  return d.effects.map((fx) => (fx.keep !== null
    ? (fx.keep >= 0 && fx.keep < source.effects.length ? source.effects[fx.keep].id : null) : fx.id));
}

export function rule_problems(source, d) {
  const probs = [];
  const name = d.name;
  const bad = [...new Set([...name].filter((c) => !NAME_CHARS.has(c)))].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  const len = [...name].length;
  if (!(len >= 1 && len <= NAME_LEN) || bad.length || !name.trim()) {
    const extra = bad.length ? ` (not allowed: ${pyrepr(bad.join(""))})` : "";
    probs.push(`The name must be 1–${NAME_LEN} characters, not all spaces, from A–Z a–z 0–9 space ! % & ' + , - . = _${extra}.`);
  }
  if (d.effects.length > MAX_EFFECTS) probs.push("A patch holds up to 6 effects.");
  const kept = new Set();
  d.effects.forEach((fx, i) => {
    const pos = i + 1;
    if ((fx.id === null) === (fx.keep === null)) { probs.push(`Effect ${pos} must be either a map effect or a kept effect.`); return; }
    if (fx.keep !== null) {
      if (!(fx.keep >= 0 && fx.keep < source.effects.length) || is_empty_form(source)) probs.push(`Effect ${pos} refers to an effect the patch doesn't have.`);
      else if (kept.has(fx.keep)) probs.push(`Effect ${pos} repeats an effect already in the chain.`);
      kept.add(fx.keep);
      return;
    }
    const dd = lookup(fx.id);
    if (fx.id === EMPTY_ID || !dd.known) { probs.push(`Effect ${pos}: ${id_hex(fx.id)} isn't an MS-50G+ effect.`); return; }
    if (fx.values.length !== dd.params.length) { probs.push(`Effect ${pos} (${dd.name}) needs ${dd.params.length} values, got ${fx.values.length}.`); return; }
    dd.params.forEach((pd, k) => { const v = fx.values[k]; if (!(v >= 0 && v <= pd.max)) probs.push(`Effect ${pos} (${dd.name}): ${pd.name} must be 0–${pd.max}, not ${v}.`); });
  });
  const ids = resolve_ids(source, d).filter((x) => x !== null && x !== EMPTY_ID);
  for (const [label, pred] of [["amp", (x) => group(x) === PREAMP_GROUP], ["LINE SELECTOR", (x) => LINESEL_IDS.has(x)], ["BPM module", (x) => BPM_IDS.has(x)]]) {
    const hits = ids.filter(pred);
    if (hits.length > 1) probs.push(`One ${label} per patch: ${hits.map((x) => lookup(x).name).join(" and ")} are both in the chain.`);
  }
  return probs;
}

const name_bytes = (name) => concat(Uint8Array.from(name.padEnd(NAME_LEN, " "), (c) => c.charCodeAt(0)), new Uint8Array(4));
const le32 = (v) => Uint8Array.of(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF);
const chunk = (cid, data) => concat(Uint8Array.from(cid, (c) => c.charCodeAt(0)), le32(data.length), data);

export function build_patch(source, d) {
  const probs = rule_problems(source, d);
  if (probs.length) throw new PatchError(probs[0]);
  const src_entries = entries(source);
  let ents = d.effects.map((fx) => {
    if (fx.keep !== null) { const e = Uint8Array.from(src_entries[fx.keep]); e[0] = (e[0] & 0xFE) | (fx.on ? 1 : 0); return e; }
    return encode_entry(fx.on, fx.id, fx.values);
  });
  if (!ents.length) ents = [_EMPTY_CONTENT.slice(64, 88)];
  const ids = ents.map((e) => Number((le_bigint(e) >> 1n) & ((1n << 29n) - 1n)));
  const name = name_bytes(d.name);
  const [prm_off, prm_len] = source.chunks.get("PRM2");
  const prm2 = recompute_prm2(source.raw.subarray(prm_off, prm_off + prm_len), ids);
  const body = concat(chunk("TXJ1", source.chunk("TXJ1")), chunk("TXE1", source.chunk("TXE1")), chunk("EDTB", concat(...ents)), chunk("PRM2", prm2), chunk("NAME", name));
  const header = concat(Uint8Array.from("PTCF", (c) => c.charCodeAt(0)), le32(0), source.raw.subarray(8, 12), le32(ents.length),
    source.raw.subarray(16, 26), name.subarray(0, 10), concat(...ids.map(le32)));
  const content = concat(header, body);
  content.set(le32(content.length), 4);
  if (content.length > PATCH_SIZE) throw new PatchError("patch too long");
  const raw = concat(content, source.raw.subarray(content.length));
  self_check(d, raw, ents);
  return raw;
}

function self_check(d, raw, ents) {
  const p = new Patch(raw);
  const probs = structural_problems(p);
  if (probs.length) throw new PatchError(`internal error: built patch fails its checks: ${probs[0]}`);
  if (p.name !== d.name.replace(/ +$/, "") || !equal(p.raw.subarray(...SHORT_NAME), name_bytes(d.name).subarray(0, 10))) throw new PatchError("internal error: built patch name mismatch");
  const got = entries(p);
  if (got.length !== ents.length || got.some((e, i) => !equal(e, ents[i]))) throw new PatchError("internal error: built EDTB differs from the draft");
  d.effects.forEach((fx, i) => {
    const [on, eid, vals] = decode_entry(got[i]);
    if (fx.keep === null && (on !== fx.on || eid !== fx.id || fx.values.some((v, k) => vals[k] !== v)))
      throw new PatchError("internal error: built effect differs from the draft");
  });
}

export function erase_bytes(raw) {
  if (raw.length !== PATCH_SIZE) throw new PatchError(`patch must be ${PATCH_SIZE} bytes, got ${raw.length}`);
  return concat(_EMPTY_CONTENT, raw.subarray(_EMPTY_CONTENT.length));
}

export function is_empty_content(raw) {
  try { return equal(new Patch(raw).content, _EMPTY_CONTENT); } catch (e) { if (e instanceof PatchError) return false; throw e; }
}
