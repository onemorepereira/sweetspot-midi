// Port of src/sweetspot/hxone/record.py: a preset body (spec "Notation and protocol facts", design ADR-H5, C6).
// - 16 and 20: the model id pair, two uint32s.
// - From 24: the parameter list, 8-byte entries: byte 0 the type (3 float32, 2 int32, 1 bool, 0 end of list),
//   bytes 1-3 padding, bytes 4-7 the value in display units. At most 45 entries: the list ends before 384.
// - 384-511: preset settings, 8-byte entries typed like the parameters. 416-487 hold the FLUX ramps (FLUX_FIELDS), which
//   setFlux edits; a model change resets (changeModel); the rest is copied untouched.
// - 512-1411: the Expression/FLUX assignments, one 20-byte entry per parameter k at 512 + 20k (spike S2): uint32 flag
//   (1 = assigned), uint32 type, Min, uint32 type, Max; Min and Max typed like the parameter (float32 for type 3,
//   int32 for 2 and 1). Min > Max reverses the sweep (manual p. 24).
// - 1412: the name, 16 bytes ASCII, NUL padded.

import { ValueError } from "../core/errors.js";
import { GLOBALS_BODY, PRESET_BODY, equal } from "./codec.js";
import { g, repr } from "./pyfmt.js";

export const PAIR_AT = 16, PARAMS_AT = 24, PARAMS_END = 384, ENTRY = 8;
export const MAX_ENTRIES = (PARAMS_END - PARAMS_AT) / ENTRY;  // 45
export const NAME_AT = 1412, NAME_LEN = 16;
export const EXP_AT = 512, EXP_ENTRY = 20;
export const FLOAT = 3, INT = 2, BOOL = 1, END = 0;
export const TOLERANCE = 0.01;  // of a parameter's range, each side (spec AC8)
const PRESET_HEADER = Object.freeze([0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);

const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

// record.Parsed
export class Parsed {
  constructor(pair, entries, name, raw) {
    this.pair = Object.freeze([...pair]);       // the model id pair (offsets 16, 20)
    this.entries = Object.freeze(entries.map((e) => Object.freeze([...e])));  // [type, value] up to the end
    this.name = name;                          // bytes 1412-1427 up to the first NUL, as Latin-1
    this.raw = raw;                            // the whole 1,440-byte body
    Object.freeze(this);
  }
  with(changes) { return new Parsed(changes.pair ?? this.pair, changes.entries ?? this.entries, changes.name ?? this.name, changes.raw ?? this.raw); }
}

// record.entry_value: float32 for type 3, int32 for type 2, else the uint32
export function entryValue(kind, body, off) {
  const dv = view(body);
  if (kind === FLOAT) return dv.getFloat32(off, true);
  if (kind === INT) return dv.getInt32(off, true);
  return dv.getUint32(off, true);
}

const latin1 = (b) => String.fromCharCode(...b);
const nameBytes = (body) => {
  const n = body.subarray(NAME_AT, NAME_AT + NAME_LEN);
  const end = n.indexOf(0);
  return end < 0 ? n : n.subarray(0, end);
};

export const pairOf = (body) => [view(body).getUint32(PAIR_AT, true), view(body).getUint32(PAIR_AT + 4, true)];

// record.parse: structural problems are left to validate, so a damaged body can still be shown raw
export function parse(body) {
  if (body.length !== PRESET_BODY) throw new ValueError(`a preset body is ${PRESET_BODY} bytes, not ${body.length}`);
  const entries = [];
  for (let off = PARAMS_AT; off < PARAMS_END; off += ENTRY) {
    const kind = body[off];
    if (kind === END) break;
    entries.push([kind, entryValue(kind, body, off + 4)]);
  }
  return new Parsed(pairOf(body), entries, latin1(nameBytes(body)), Uint8Array.from(body));
}

// record.display_name: anything outside 0x20-0x7E shows as "?" (spec AC5)
export const displayName = (name) => Array.from(String(name), (c) => (c.codePointAt(0) >= 0x20 && c.codePointAt(0) <= 0x7E ? c : "?")).join("");

function pack(kind, value, out, off) {
  const dv = view(out);
  if (kind === FLOAT) dv.setFloat32(off, value, true);
  else if (kind === INT) dv.setInt32(off, Math.trunc(value), true);
  else dv.setUint32(off, Math.trunc(value) >>> 0, true);
}

// record.encode_name: the 16 name bytes, 1-16 characters 0x20-0x7E, NUL padded (spec AC14)
export function encodeName(name) {
  const chars = Array.from(String(name));
  if (!(chars.length >= 1 && chars.length <= NAME_LEN) || chars.some((c) => c.codePointAt(0) < 0x20 || c.codePointAt(0) > 0x7E)) {
    throw new ValueError("a preset name is 1-16 characters from space to '~'");
  }
  const out = new Uint8Array(NAME_LEN);
  chars.forEach((c, i) => { out[i] = c.charCodeAt(0); });
  return out;
}

const sameValue = (kind, a, b) => a === b || (kind === FLOAT && Number.isNaN(a) && Number.isNaN(b));

// record.build: base with parsed's edits (design ADR-H5, spec AC14). Writes only bytes 4-7 of each entry whose
// value differs from base's, zeros in bytes 1-3 of every entry, and the 16 name bytes.
export function build(parsed, base) {
  const old = parse(base);
  const kinds = (p) => p.entries.map(([k]) => k).join(",");
  if (parsed.pair[0] !== old.pair[0] || parsed.pair[1] !== old.pair[1] || kinds(parsed) !== kinds(old)) {
    throw new ValueError("build edits values and the name only; the model and entry types must be the base's");
  }
  const out = Uint8Array.from(base);
  parsed.entries.forEach(([kind, value], i) => {
    const off = PARAMS_AT + i * ENTRY;
    out.fill(0, off + 1, off + 4);
    if (!sameValue(kind, value, old.entries[i][1])) pack(kind, value, out, off + 4);
  });
  out.set(encodeName(parsed.name), NAME_AT);
  return out;
}

// record.MODEL_CHANGE_SETTINGS: 384-511 words a model change writes on the pedal (int32), whatever they held: the
// FLUX settings, back to 1000 ms, Linear, ms and 1/4, On then Off. The rest of 384-511 is kept.
export const MODEL_CHANGE_SETTINGS = Object.freeze([[428, 1000], [436, 5], [444, 0], [452, 33], [460, 1000], [468, 5], [476, 0], [484, 33]]);

// record.change_model: base changed to the model `variant` (id `pair`), as the pedal does it (spec AC15, spike S1):
// 16/20 the pair; 24-383 the variant's parameters at their defaults (bytes 1-3 zero), then zeros; the FLUX settings
// MODEL_CHANGE_SETTINGS, whatever their type words say (the rest of 384-511 kept); 512-1411 per parameter unassigned with the metadata range,
// zeros after the last; 0-15 and 1412-1439 kept (the name, and 1432, which the pedal's save view sets).
export function changeModel(base, pair, variant) {
  if (base.length !== PRESET_BODY) throw new ValueError(`a preset body is ${PRESET_BODY} bytes, not ${base.length}`);
  const params = variant.params;
  if (!(params.length >= 1 && params.length < MAX_ENTRIES)) throw new ValueError(`a model has 1-${MAX_ENTRIES - 1} parameters, not ${params.length}`);
  const out = Uint8Array.from(base), dv = view(out);
  dv.setUint32(PAIR_AT, pair[0], true);
  dv.setUint32(PAIR_AT + 4, pair[1], true);
  out.fill(0, PARAMS_AT, PARAMS_END);
  out.fill(0, EXP_AT, NAME_AT);
  params.forEach((p, k) => {
    if (![FLOAT, INT, BOOL].includes(p.type)) throw new ValueError(`parameter ${k + 1} has type ${p.type}`);
    const off = PARAMS_AT + k * ENTRY;
    out[off] = p.type;
    pack(p.type, Number(p.default), out, off + 4);
    const e = EXP_AT + EXP_ENTRY * k;
    dv.setUint32(e, 0, true);
    dv.setUint32(e + 4, p.type, true);
    pack(p.type, Number(p.min), out, e + 8);
    dv.setUint32(e + 12, p.type, true);
    pack(p.type, Number(p.max), out, e + 16);
  });
  for (const [off, value] of MODEL_CHANGE_SETTINGS) dv.setInt32(off, value, true);
  return out;
}

// record.Assign: one parameter's Expression/FLUX entry, as stored
export const Assign = (param_index, assigned, min, max) => Object.freeze({ param_index, assigned, min, max });

const expValue = (kind, body, off) => (kind === FLOAT ? view(body).getFloat32(off, true) : view(body).getInt32(off, true));

// record._exp_entry: [flag, type, Min, type, Max] of parameter k's entry
function expEntry(body, k) {
  const off = EXP_AT + EXP_ENTRY * k, dv = view(body);
  const tMin = dv.getUint32(off + 4, true), tMax = dv.getUint32(off + 12, true);
  return [dv.getUint32(off, true), tMin, expValue(tMin, body, off + 8), tMax, expValue(tMax, body, off + 16)];
}

// record.expression: every parameter's Expression/FLUX entry, in parameter order, read as stored
export function expression(parsedOrBody) {
  const parsed = parsedOrBody instanceof Parsed ? parsedOrBody : parse(parsedOrBody);
  return parsed.entries.map((_, k) => { const [flag, , lo, , hi] = expEntry(parsed.raw, k); return Assign(k, flag === 1, lo, hi); });
}

// record.set_expression: base with parameter index's Expression/FLUX entry set; writes only its flag, Min and Max.
// Float and int parameters only. Assign: flag 1, min/max (null keeps the stored value). Unassign: flag 0, and
// Min/Max back to the metadata range when models knows the model, else the stored values are kept.
export function setExpression(base, index, assigned, min = null, max = null, models = null) {
  const parsed = parse(base);
  if (!(Number.isInteger(index) && index >= 0 && index < parsed.entries.length)) {
    throw new ValueError(`the preset has parameters 1-${parsed.entries.length}, not ${index + 1}`);
  }
  const kind = parsed.entries[index][0];
  if (kind !== FLOAT && kind !== INT) throw new ValueError(`parameter ${index + 1} is a switch; only number parameters can be assigned here`);
  const [, tMin, oldMin, tMax, oldMax] = expEntry(base, index);
  if (tMin !== kind || tMax !== kind) throw new ValueError(`parameter ${index + 1}'s expression entry has types ${tMin}/${tMax}, not ${kind}`);
  let lo = oldMin, hi = oldMax;
  if (assigned) {
    if (min !== null && min !== undefined) lo = min;
    if (max !== null && max !== undefined) hi = max;
  } else {
    const variant = models ? models.variantFor(parsed.pair) : null;
    if (variant && variant.types.join(",") === parsed.entries.map(([k]) => k).join(",")) {
      lo = variant.params[index].min; hi = variant.params[index].max;
    }
  }
  for (const v of [lo, hi]) {
    if (!Number.isFinite(Number(v))) throw new ValueError("an expression Min or Max must be a finite number");
    if (kind === INT && !Number.isInteger(Number(v))) throw new ValueError(`parameter ${index + 1} takes whole numbers`);
  }
  const off = EXP_AT + EXP_ENTRY * index;
  const out = Uint8Array.from(base);
  view(out).setUint32(off, assigned ? 1 : 0, true);
  pack(kind, Number(lo), out, off + 8);
  pack(kind, Number(hi), out, off + 16);
  return out;
}

// record.FLUX_FIELDS: the FLUX ramps (docs/hxone-ui design "FLUX ramp settings"): field -> [offset of its uint32,
// largest value, its name in messages]. "on" is the ramp when FLUX turns on, "off" when it turns off. ms applies when sync
// is 0, else beat (a code: ui/hx/format.js BEATS); the pedal keeps both. curve: CURVES. Every range starts at 0.
export const FLUX_FIELDS = Object.freeze({
  on_ms: [428, 8000, "On time in ms"], on_curve: [436, 10, "On curve"],
  on_sync: [444, 1, "On time unit"], on_beat: [452, 46, "On beat length"],
  off_ms: [460, 8000, "Off time in ms"], off_curve: [468, 10, "Off curve"],
  off_sync: [476, 1, "Off time unit"], off_beat: [484, 46, "Off beat length"],
});
// record.FLUX_TYPES: the entry type words before, between and after those fields. A body with others isn't laid out as
// decoded, so its FLUX settings are never written.
export const FLUX_TYPES = Object.freeze([[416, INT], [424, INT], [432, INT], [440, BOOL], [448, INT], [456, INT], [464, INT],
  [472, BOOL], [480, INT], [488, FLOAT]]);

// record.flux: the FLUX settings as stored (uint32s), whatever their value: validate doesn't check them, so a preset with
// an odd one still reads, restores and saves
export function flux(parsedOrBody) {
  const dv = view((parsedOrBody instanceof Parsed ? parsedOrBody : parse(parsedOrBody)).raw);
  return Object.fromEntries(Object.entries(FLUX_FIELDS).map(([f, [off]]) => [f, dv.getUint32(off, true)]));
}

// record.flux_editable: whether the body's FLUX settings are laid out as decoded
export const fluxEditable = (body) => body.length === PRESET_BODY && FLUX_TYPES.every(([off, t]) => view(body).getUint32(off, true) === t);

// record.set_flux: base with the given FLUX settings (field -> value: an object, a Map or pairs). Writes only the 4 bytes of
// each field given. Refuses an unknown field, a value outside its range (never clamped) and a body laid out otherwise.
export function setFlux(base, changes) {
  parse(base);  // the length
  if (!fluxEditable(base)) throw new ValueError("the FLUX settings aren't laid out as Sweetspot knows them; they can't be changed");
  const out = Uint8Array.from(base), dv = view(out);
  for (const [field, value] of Symbol.iterator in changes ? changes : Object.entries(changes)) {
    if (!Object.hasOwn(FLUX_FIELDS, field)) throw new ValueError(`there is no FLUX setting ${repr(field)}`);
    const [off, top, name] = FLUX_FIELDS[field];
    if (!(Number.isInteger(value) && value >= 0 && value <= top)) throw new ValueError(`${name} must be a whole number from 0 to ${top}`);
    dv.setUint32(off, value, true);
  }
  return out;
}

// record.validate: why body may not be written (spec AC8, design C6); empty means valid
export function validate(body, models) {
  if (body.length !== PRESET_BODY) return [`a preset body is ${PRESET_BODY} bytes, not ${body.length}`];
  const problems = [];
  if (!equal(body.subarray(0, 12), PRESET_HEADER)) problems.push("the preset's first 12 bytes aren't the HX One preset header");
  const entries = [];
  let ended = false;
  for (let i = 0; i < MAX_ENTRIES; i++) {
    const off = PARAMS_AT + i * ENTRY;
    const kind = body[off];
    if (kind === END) { ended = true; break; }
    if (kind !== FLOAT && kind !== INT && kind !== BOOL) {
      problems.push(`parameter ${i + 1} has type byte ${kind}`);
      return problems;
    }
    const value = entryValue(kind, body, off + 4);
    if (kind === FLOAT && !Number.isFinite(value)) problems.push(`parameter ${i + 1} is not a finite number`);
    if (kind === BOOL && value !== 0 && value !== 1) problems.push(`parameter ${i + 1} is a switch with value ${value}`);
    entries.push([kind, value]);
  }
  if (!ended) problems.push(`the parameter list has no end within ${MAX_ENTRIES} entries`);
  else if (!entries.length) problems.push("the parameter list is empty");
  let text = body.subarray(NAME_AT, NAME_AT + NAME_LEN);
  let end = text.length;
  while (end > 0 && text[end - 1] === 0) end -= 1;
  text = text.subarray(0, end);
  if (text.some((b) => b < 0x20 || b > 0x7E)) problems.push("the name has bytes outside space to '~', or text after its end");
  if (body[body.length - 1] !== 0) problems.push("the last byte isn't 0");
  if (problems.length || models === null || models === undefined) return problems;
  const variant = models.variantFor(pairOf(body));
  if (!variant) return problems;  // unknown model: structural checks only (spec AC8)
  if (entries.map(([k]) => k).join(",") !== variant.types.join(",")) {
    return [`the parameter types don't match the model's (${entries.length} entries, ${variant.types.length} expected)`];
  }
  entries.forEach(([, value], i) => {
    const p = variant.params[i];
    const slack = TOLERANCE * (Number(p.max) - Number(p.min));
    if (!(Number(p.min) - slack <= value && value <= Number(p.max) + slack)) {
      problems.push(`parameter ${i + 1} is ${g(value)}, outside ${g(p.min)} to ${g(p.max)}`);
    }
  });
  // the Expression/FLUX entries (spike S2): flag 0 or 1, the parameter's types (a switch with int types, as owner
  // preset 096 holds, is accepted as stored), an assigned entry's Min and Max finite and in the widened range
  variant.params.forEach((p, i) => {
    const [flag, tMin, lo, tMax, hi] = expEntry(body, i);
    if (flag !== 0 && flag !== 1) problems.push(`parameter ${i + 1}'s expression flag is ${flag}`);
    const typesOk = (tMin === p.type && tMax === p.type) || (p.type === BOOL && tMin === INT && tMax === INT);
    if (!typesOk) { problems.push(`parameter ${i + 1}'s expression entry has types ${tMin}/${tMax}, not ${p.type}`); return; }
    if (flag === 1) {
      const slack = TOLERANCE * (Number(p.max) - Number(p.min));
      for (const [which, v] of [["Min", lo], ["Max", hi]]) {
        if (!Number.isFinite(v) || !(Number(p.min) - slack <= v && v <= Number(p.max) + slack)) {
          problems.push(`parameter ${i + 1}'s expression ${which} is ${g(v)}, outside ${g(p.min)} to ${g(p.max)}`);
        }
      }
    }
  });
  return problems;
}

// record.validate_globals: the globals body is 284 bytes ending in 0 (spec AC8)
export function validateGlobals(body) {
  if (body.length !== GLOBALS_BODY) return [`the settings body is ${GLOBALS_BODY} bytes, not ${body.length}`];
  return body[body.length - 1] === 0 ? [] : ["the settings body's last byte isn't 0"];
}
