// The controls of one Zoom effect (docs/ux ADR-X4): the shared knob, fader and choice, with the pedal's whole-number
// values, names written in full and units. The same for the playing patch and for a draft.
import { control } from "../controls.js";
import { knob } from "../knob.js";
import { isFinger } from "../touch.js";
import { controlName, typedLabel, valueText } from "../names.js";
import { INT } from "../../hxone/record.js";

export const isBand = (name) => /^\d+(\.\d+)?k?Hz$/i.test(name.trim());
// an equaliser: its bands and volume are faders
export const isEq = (fx) => fx.params.filter((p) => isBand(p.name)).length >= 3;
const choice = (p) => p.labels && p.labels.length === p.max + 1 && p.labels.length <= 3 && p.labels.some((l) => /[a-z]/i.test(l));

// a value as the page shows it
export const shownValue = (effect, p, v) => valueText(effect, p.name, p.labels?.[v] ?? String(v));
// what was typed -> a value: a label, a number the pedal shows, or a whole number in range
export function readValue(effect, p, text) {
  const i = typedLabel(effect, p.name, p.labels, text);
  if (i !== null) return { ok: true, value: i };
  const m = /^\s*(\d+)\s*(?:ms|%)?\s*$/i.exec(text);
  if (m && !p.labels && Number(m[1]) <= p.max) return { ok: true, value: Number(m[1]) };
  const ends = [shownValue(effect, p, 0), shownValue(effect, p, p.max)];
  return { ok: false, error: `Type a value from ${ends[0]} to ${ends[1]}.` };
}

// on a narrow fader: "1.6 kHz" is "1.6k", "Volume" is "Vol"; the full words stay in its accessible name and tooltip
const bandLabel = (name) => name.replace(/\s*kHz$/i, "k").replace(/\s*Hz$/i, "").replace(/^Volume$/, "Vol");

// fx: {name, params: [{no, name, value, max, labels, default}]}. onEdit(no, value, begin); touch(no): a control is being used
export function effectControls(fx, { disabled, onEdit, onRelease = () => {}, touch = () => {} }) {
  const eq = isEq(fx), out = new Map();
  for (const prm of fx.params) {
    const p = { min: 0, max: prm.max, type: INT, default: prm.default, labels: prm.labels, short: prm.name, ui_name: controlName(fx.name, prm.name),
      bipolar: eq && isBand(prm.name) };
    const opts = { name: p.ui_name, disabled, onEdit: (v, { begin }) => onEdit(prm.no, v, begin), onRelease: () => onRelease(prm.no) };
    const c = choice(prm) ? control(p, prm.value, { ...opts, stack: true, text: (l) => valueText(fx.name, prm.name, l) })
      : knob(p, prm.value, { ...opts, fader: eq, short: eq ? bandLabel(p.ui_name) : null, text: (v) => shownValue(fx.name, prm, v), brief: eq ? (v) => shownValue(fx.name, prm, v).replace(/ dB$/, "") : null, read: (t) => readValue(fx.name, prm, t) });
    for (const on of ["focusin", "pointerdown", "explain"]) c.root.addEventListener(on, (e) => { if (!isFinger(e)) touch(prm.no); });
    c.root.dataset.no = String(prm.no);
    out.set(prm.no, c);
  }
  return { eq, controls: out };
}
