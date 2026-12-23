// Port of the pure validation layer of src/sweetspot/ops.py (structural_problems, validate_patch,
// same_content, slot_label): the checks every write depends on (spec AC5).
import { lookup, id_hex } from "./effects.js";
import { Patch, PatchError, NAME_CHARS, latin1, le_bigint } from "./patch.js";
import { equal } from "./codec.js";
import { ValueError } from "./errors.js";

export const SUPPORTED_MODEL = "MS-50G+";
export const TESTED_FIRMWARES = Object.freeze(["1.10", "1.40"]);
export const SLOTS = 100;
export const MAX_TEXT_CHUNK = 128;

export class OpError extends Error { constructor(m) { super(m); this.name = "OpError"; } }
export class UsageError extends ValueError { constructor(m) { super(m); this.name = "UsageError"; } }

const u16 = (raw, off) => raw[off] | (raw[off + 1] << 8);

// ops.structural_problems
export function structural_problems(patch) {
  const probs = [];
  const raw = patch.raw;
  const prm_len = patch.chunks.has("PRM2") ? patch.chunks.get("PRM2")[1] : 0;
  if (prm_len !== 32) return [`PRM2 is ${prm_len} bytes (expected 32)`];
  const order = patch.chunk_order;
  if (order.join(" ") !== "TXJ1 TXE1 EDTB PRM2 NAME" || order.length !== 5)
    return [`chunks are [${order.join(" ")}], expected exactly [TXJ1 TXE1 EDTB PRM2 NAME]`];
  if (raw.subarray(20, 26).some((b) => b !== 0)) probs.push("header padding (bytes 20-25) is not zero");
  const n = patch.header_effect_ids.length;
  const edtb_len = patch.chunks.get("EDTB")[1];
  if (edtb_len !== 24 * n) probs.push(`EDTB is ${edtb_len} bytes for ${n} effects (expected ${24 * n})`);
  else if (patch.header_effect_ids.some((x, i) => x !== patch.effects[i].id) || patch.effects.length !== n)
    probs.push("header effect IDs differ from the EDTB effect IDs");
  const [off] = patch.chunks.get("NAME");
  const name_bytes = raw.subarray(off, off + 32);
  if (name_bytes.subarray(28).some((b) => b !== 0) || [...name_bytes.subarray(0, 28)].some((b) => !NAME_CHARS.has(String.fromCharCode(b))))
    probs.push("name has characters the pedal can't display");
  if (name_bytes.subarray(0, 28).every((b) => b === 0x20)) probs.push("name is blank");
  for (const cid of ["TXJ1", "TXE1"]) {
    const len = patch.chunks.get(cid)[1];
    if (len % 4) probs.push(`${cid} length is not a multiple of 4`);
    if (len > MAX_TEXT_CHUNK) probs.push(`${cid} is ${len} bytes (real patches: at most 108)`);
  }
  const [toff, tlen] = patch.chunks.get("TXE1");
  if (raw.subarray(toff, toff + tlen).some((b) => !(b === 0 || (b >= 0x20 && b < 0x7F)))) probs.push("comment (TXE1) has non-printable bytes");
  if (!equal(raw.subarray(26, 36), name_bytes.subarray(0, 10))) probs.push("header short name differs from the first 10 name characters");
  const [prm_off] = patch.chunks.get("PRM2");
  if (raw[prm_off + 30] & 0x0F) probs.push("tempo field has unused bits set");
  const [eoff, elen] = patch.chunks.get("EDTB");
  for (let i = 0; i < Math.floor(elen / 24); i++)
    if (le_bigint(raw.subarray(eoff + 24 * i, eoff + 24 * i + 24)) >> 189n) probs.push(`effect ${i + 1} has unused EDTB bits set`);
  const tempo = patch.tempo;
  if (!(tempo >= 40 && tempo <= 250)) probs.push(`tempo ${tempo} outside 40-250`);
  for (const e of patch.effects) {
    const d = lookup(e.id);
    if (!d.known) continue;
    d.params.forEach((p, i) => { if (e.params[i] > p.max) probs.push(`effect ${e.index + 1} (${d.name}) ${p.name}=${e.params[i]} above its max ${p.max}`); });
    if (e.params.slice(d.params.length).some((v) => v)) probs.push(`effect ${e.index + 1} (${d.name}) has values in parameters it doesn't have`);
  }
  return probs;
}

// ops.validate_patch -> [patch, warnings]
export function validate_patch(data, allow_unknown_effects = false, { from_pedal = false, trusted_unknown_ids = [] } = {}) {
  let patch;
  try { patch = new Patch(data); } catch (e) {
    if (e instanceof PatchError) throw new UsageError(`not a valid MS-50G+ patch: ${e.message}`);
    throw e;
  }
  if (from_pedal) return [patch, []];
  const probs = structural_problems(patch);
  if (probs.length) throw new UsageError("malformed patch, refusing to write it: " + probs.join("; "));
  const trusted = new Set(trusted_unknown_ids);
  const ids = [...new Set([...patch.header_effect_ids, ...patch.effects.map((e) => e.id)])].sort((a, b) => a - b);
  const unknown = ids.filter((i) => !lookup(i).known && !trusted.has(i)).map(id_hex);
  if (!unknown.length) return [patch, []];
  const msg = `patch uses effect IDs unknown on the MS-50G+: ${unknown.join(", ")} (from another model?)`;
  if (!allow_unknown_effects) throw new UsageError(`${msg}. Re-run with --allow-unknown-effects to write it anyway.`);
  return [patch, [msg]];
}

// ops.same_content: equal as the pedal sees them ([0:length]; stale tail ignored)
export function same_content(a, b) {
  try { return equal(new Patch(a).content, new Patch(b).content); }
  catch (e) { if (e instanceof PatchError) return equal(a, b); throw e; }
}

export function slot_label(raw) {
  if (raw === null || raw === undefined) return "(unreadable)";
  try { return new Patch(raw).name; } catch (e) { if (e instanceof PatchError) return "(corrupt data)"; throw e; }
}

export const parses = (b) => { try { new Patch(b); return true; } catch (e) { if (e instanceof PatchError) return false; throw e; } };
export { latin1 };
