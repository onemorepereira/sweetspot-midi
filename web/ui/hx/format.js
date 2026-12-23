// Parameter values as the pedal shows them (docs/hxone spec AC13; docs/hxone-ui spec U5).
import { BOOL, FLUX_FIELDS, INT } from "../../hxone/record.js";
import { Param } from "../../hxone/models.js";
import { fixed, g } from "../../hxone/pyfmt.js";

// a raw value with no metadata (spec AC13: "Param 1…n" with raw values)
export const rawText = (kind, v) => (kind === 3 ? g(v) : String(v));

// ---- values in each parameter's ui_unit (docs/hxone-ui design R1, R2, R19-R22, R32, R34) ------------------
// Port of src/sweetspot/hxone/format.py: format(value, p) and parse(text, p) follow the same rules, checked against
// tests/vectors/hx_format.json (tools/gen_vectors.py --hx-format). Rounding is Python's (pyfmt.fixed), so both
// languages show the same text.
export const UI_UNITS = Object.freeze(["time", "time_off", "ms", "s", "int_ms", "hz", "lowcut", "highcut", "db", "pct", "st", "oct",
  "cents", "dial10", "pan", "note", "raw"]);
export const MINUS = "\u2212";
const TIMES = ["time", "time_off", "ms", "s", "int_ms"];
const TIME = { ms: [1, 1000], s: [1, 1] }, HZ = { hz: [1, 1], khz: [1000, 1] };
const SUFFIXES = { time: TIME, time_off: TIME, ms: TIME, s: TIME, int_ms: { ms: [1, 1], s: [1000, 1] }, hz: HZ, lowcut: HZ, highcut: HZ, db: { db: [1, 1] },
  pct: { "%": [1, 100], x: [1, 1] }, st: { st: [1, 1] }, oct: { oct: [1, 1] }, cents: { cents: [1, 1], c: [1, 1] } };
const BARE = { time: [1, 1000], time_off: [1, 1000], ms: [1, 1000], s: [1, 1], pct: [1, 100], dial10: [1, 10] };
const EXAMPLE = { time: "150ms or 1.5s", time_off: "150ms or 1.5s", ms: "150ms", s: "1.5s", int_ms: "150ms or 1.5s", hz: "440Hz or 1.2kHz",
  lowcut: "80Hz or off", highcut: "8kHz or off", db: "-3dB", pct: "50%", st: "+5st", oct: "-1oct", cents: "+10cents",
  dial10: "5.0", pan: "L 50, Centre or R 50", raw: "a number" };
const NUMBER = /^([+\-\u2212]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\s*([A-Za-z%]*)$/;
const PAN = /^([LR])\s*([0-9]+(?:\.[0-9]*)?)$/i;
const fold = (s) => s.toLowerCase();

function num(v, d) {  // f"{v:.{d}f}" without a sign on zero, with a real minus sign
  let s = fixed(v, d);
  if (s.startsWith("-")) s = Number(s) === 0 ? s.slice(1) : MINUS + s.slice(1);
  return s;
}
const trim = (s) => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);
const zero = (s) => Number(s.replace(MINUS, "-")) === 0;
const signed = (s) => (s.startsWith(MINUS) || zero(s) ? s : `+${s}`);
const seconds = (v) => { const s = num(v, 2); return `${s.endsWith("0") ? s.slice(0, -1) : s} s`; };
const msText = (v) => { const ms = v * 1000; return `${num(ms, Math.abs(ms) < 10 && ms !== 0 ? 1 : 0)} ms`; };
const intMs = (v) => {  // whole ms, shown exactly: 990 ms, 1.0 s, 1.01 s, 1.234 s
  if (v < 1000) return `${num(v, 0)} ms`;
  const s = trim(num(v / 1000, 3));
  return `${s.includes(".") ? s : `${s}.0`} s`;
};
function hzText(v, isSigned) {
  const a = Math.abs(v);
  const [n, unit] = a >= 1000 ? [num(a / 1000, a < 10000 ? 2 : 1), "kHz"] : [num(a, a < 10 ? 2 : a < 100 ? 1 : 0), "Hz"];
  const sign = v < 0 && !zero(n) ? MINUS : isSigned && v > 0 && !zero(n) ? "+" : "";
  return `${sign}${n} ${unit}`;
}
const nameOf = (p, name) => name || p.ui_name || p.name;

// the value as the pedal shows it
export function format(v, p) {
  if (p.labels && Number.isInteger(v) && v - p.min >= 0 && v - p.min < p.labels.length) return p.labels[v - p.min];
  if (p.type === BOOL) return v ? "On" : "Off";
  const u = p.ui_unit;
  if (u === "time_off" && v === 0) return "Off";
  if (u === "time" || u === "time_off") return Math.abs(v) < 1 ? msText(v) : seconds(v);
  if (u === "ms") return msText(v);
  if (u === "s") return seconds(v);
  if (u === "int_ms") return intMs(v);
  if ((u === "lowcut" && v < 20) || (u === "highcut" && v > 20000)) return "Off";
  if (u === "hz" || u === "lowcut" || u === "highcut") return hzText(v, p.min < 0);
  if (u === "db") return `${signed(num(v, 1))} dB`;
  if (u === "pct") return `${num(v * 100, 0)}%`;
  if (u === "st") return `${signed(trim(num(v, 2)))} st`;
  if (u === "oct") return `${signed(num(v, 0))} oct`;
  if (u === "cents") return `${signed(trim(num(v, 1)))} cents`;
  if (u === "dial10") return num(v * 10, 1);
  if (u === "pan") {
    const d = Number(num((v - 0.5) * 200, 0).replace(MINUS, "-"));
    return d === 0 ? "Centre" : d < 0 ? `L ${-d}` : `R ${d}`;
  }
  if (p.type === INT) return num(v, 0);
  return trim(num(v, 2));
}

// text as compared with a shown bound: case, spaces and the kind of minus sign don't matter
const asShown = (s) => fold(s.replace(/\s+/g, "")).replaceAll(MINUS, "-");

export const rangeText = (p, name) => `${nameOf(p, name)} must be ${format(p.min, p)} to ${format(p.max, p)}.`;

function checked(v, p, label) {
  const lo = p.min, hi = p.max;
  if (!Number.isFinite(v) || v < lo - 1e-9 * Math.max(1, Math.abs(lo)) || v > hi + 1e-9 * Math.max(1, Math.abs(hi))) {
    return { ok: false, error: rangeText(p, label) };
  }
  v = Math.min(Math.max(v + 0, lo), hi);  // no -0; within rounding of a bound: the bound itself
  if (p.type === INT && !Number.isInteger(v)) return { ok: false, error: `${label} takes ${p.ui_unit === "int_ms" ? "whole milliseconds" : "a whole number"}.` };
  return { ok: true, value: v };
}

// a typed value: {ok: true, value} in the raw unit, or {ok: false, error} with the message to show (R19, R20, R32).
// requireUnit (the CLI's rule, R32): a bare number on a percent or time parameter is refused.
export function parse(text, p, { requireUnit = false, name = null } = {}) {
  const label = nameOf(p, name);
  const bad = (error) => ({ ok: false, error });
  const t = String(text).trim();
  if (!t) return bad(`${label}: type a value.`);
  const low = fold(t);
  if (p.type === BOOL) {
    const i = (p.labels ?? []).findIndex((l) => fold(l) === low);
    if (i >= 0) return { ok: true, value: p.min + i };
    if (["on", "true", "1", "yes"].includes(low)) return { ok: true, value: 1 };
    if (["off", "false", "0", "no"].includes(low)) return { ok: true, value: 0 };
    return bad(`${label} is ${(p.labels ?? ["On", "Off"]).join(" or ")}.`);
  }
  if (p.labels) {
    const i = p.labels.findIndex((l) => fold(l) === low);
    return i >= 0 ? { ok: true, value: p.min + i } : bad(`${label} is one of: ${p.labels.join(", ")}.`);
  }
  // a bound typed as it is shown is that bound, whatever the rounding hides ("0.00 Hz" for 0.0001 Hz)
  for (const bound of [p.min, p.max]) if (asShown(t) === asShown(format(bound, p))) return checked(bound, p, label);
  const u = p.ui_unit;
  if (low === "off") {
    if (u === "time_off" && p.min === 0) return checked(0, p, label);
    if (u === "lowcut" && p.min < 20) return checked(p.min, p, label);
    if (u === "highcut" && p.max > 20000) return checked(p.max, p, label);
    return bad(`${label} has no Off.`);
  }
  if (u === "pan") {
    if (["centre", "center", "c"].includes(low)) return checked(0.5, p, label);
    const m = PAN.exec(t);
    if (m) { const n = Number(m[2]); return checked(m[1].toUpperCase() === "L" ? 0.5 - n / 200 : 0.5 + n / 200, p, label); }
  }
  const m = NUMBER.exec(t);
  if (!m) return bad(`${label} takes a number: say ${EXAMPLE[u] ?? "a number"}.`);
  const x = Number(m[1].replace(MINUS, "-"));
  const suffix = fold(m[2]);
  let v;
  if (!suffix) {
    if (requireUnit && u === "pct") return bad(`${label}: say 50% (percent) or 0.5x (fraction)`);
    if (requireUnit && TIMES.includes(u)) return bad(`${label}: say 150ms or 1.5s`);
    const [mul, div] = BARE[u] ?? [1, 1];
    v = u === "pan" ? 0.5 + x / 200 : (x * mul) / div;
  } else {
    const scale = SUFFIXES[u]?.[suffix];
    if (!scale) return bad(`${label} doesn't take '${m[2]}': say ${EXAMPLE[u] ?? "a number"}.`);
    v = (x * scale[0]) / scale[1];
    if (u === "int_ms" && Math.abs(v - Math.round(v)) < 1e-6) v = Math.round(v);  // 1.001 s is 1000.9999999999999
  }
  return checked(v, p, label);
}

export const expText = (p, lo, hi, name) => `${nameOf(p, name)} ${format(lo, p)} → ${format(hi, p)}`;

// ---- the FLUX ramps (design "FLUX ramp settings", U10): parameters too, one per field of record.FLUX_FIELDS ------------
export const CURVES = Object.freeze([...[5, 4, 3, 2, 1].map((n) => `Slow ${n}`), "Linear", ...[1, 2, 3, 4, 5].map((n) => `Fast ${n}`)]);
export const BEATS = Object.freeze([...Array.from({ length: 29 }, (_, i) => `${32 - i} Beats`),
  ...[2, 4, 8, 16, 32, 64].flatMap((n) => [`1/${n} Dotted`, `1/${n}`, `1/${n} Triplet`])]);
export const TIME_UNITS = Object.freeze(["ms", "Beats"]);

// the defaults are what a model change sets (record.MODEL_CHANGE_SETTINGS)
const fluxParams = (side, name) => [["ms", `${name} time`, 1000, null, "int_ms"], ["beat", `${name} time`, 33, BEATS, "raw"],
  ["sync", `${name} time unit`, 0, TIME_UNITS, "raw"], ["curve", `${name} curve`, 5, CURVES, "raw"]].map(([kind, ui, def, labels, unit]) =>
  Object.freeze({ ...new Param({ key: `${side}_${kind}`, name: ui, type: INT, def, min: 0, max: FLUX_FIELDS[`${side}_${kind}`][1], labels, src: "manual", ui_name: ui, ui_unit: unit }),
    ...(labels ? {} : { step: 10 }) }));  // step: 10 ms a key or wheel notch, 1 ms with Shift (knob.js)
export const FLUX_PARAMS = Object.freeze(Object.fromEntries([...fluxParams("on", "On"), ...fluxParams("off", "Off")].map((p) => [p.key, p])));

// a stored FLUX value as shown; one outside the known range is shown raw (U10)
export const fluxText = (v, p) => (p.min <= v && v <= p.max ? format(v, p) : `raw ${v}`);

// names to show outside their group (R22): a name the model repeats gets its group's short name in front
export function qualifiedNames(names, keys, groups = []) {
  const short = new Map(groups.flatMap((g) => g.keys.map((k) => [k, g.short ?? null])));
  return names.map((n, i) => {
    const prefix = short.get(keys[i]);
    return prefix && names.filter((x) => x === n).length > 1 ? `${prefix} ${n}` : n;
  });
}
