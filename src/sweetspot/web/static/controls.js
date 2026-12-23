// The controls of one effect card, shared by the live board and the patch editor (docs/chain S5.1).
// fx: {name, known, params: [{no, name, value, max, labels}]}; opts: {readOnly, onChange(no, value), onRelease(no)}.
import { createFader, createKnob, createSwitch, isBipolar } from "./knob.js";

const PARA_EQ = new Set(["FREQ", "Q", "GAIN"]);
const norm = (prm) => prm.name.trim().toUpperCase();
const isParaEq = (fx) => [...PARA_EQ].every((n) => fx.params.some((prm) => norm(prm) === n));
const isEqBand = (prm) => /^\d+(\.\d+)?k?Hz$/i.test(prm.name.trim()) && isBipolar(prm);

function div(cls) {
  const e = document.createElement("div");
  e.className = cls;
  return e;
}

// Returns {nodes, wide, apis: Map(no -> control api)}. Graphic-EQ bands become faders, ParaEQ's FREQ/Q/GAIN
// horizontal sliders, two-position parameters switches, everything else knobs.
export function buildControls(fx, { readOnly, onChange, onRelease }) {
  const bands = fx.params.filter(isEqBand);
  const faders = bands.length >= 3 ? div("faders") : null;
  const para = isParaEq(fx) ? div("hsliders") : null;
  const grid = div("knobs");
  const apis = new Map();
  for (const prm of fx.params) {
    const opts = { readOnly, onChange: (v) => onChange(prm.no, v) };
    const api = faders && isEqBand(prm) ? createFader(prm, opts)
      : para && PARA_EQ.has(norm(prm)) ? createFader(prm, { ...opts, horizontal: true })
      : prm.max <= 1 && prm.labels && prm.labels.length === 2 ? createSwitch(prm, opts) : createKnob(prm, opts);
    api.onRelease = () => onRelease && onRelease(prm.no);
    (faders && isEqBand(prm) ? faders : para && PARA_EQ.has(norm(prm)) ? para : grid).append(api.el);
    apis.set(prm.no, api);
  }
  const nodes = [faders, para, grid.childElementCount ? grid : null].filter(Boolean);
  return { nodes, wide: !!(faders || para), apis };
}
