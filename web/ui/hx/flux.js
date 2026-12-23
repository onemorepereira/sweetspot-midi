// The FLUX ramps of the Expression/FLUX panel (docs/hxone-ui spec U10, U11; design "FLUX ramp settings"): how long,
// and along which curve, FLUX takes to turn on and off. Two groups:
//   Switching on  (ms|Beats)       Switching off  (ms|Beats)
//   [curve]  time, ‹ Linear ›     [curve]  time, ‹ Slow 1 ›
// Time is a knob in ms or a list of beat lengths. The preset stores both and which one applies, so the switch changes only
// that. A stored value outside the known range shows as "raw N", and stays until the owner changes it.
import { FLUX_PARAMS } from "./format.js";
import { control } from "../controls.js";
import { H, W, curvePath } from "./curve.js";
import { svgEl } from "../knob.js";
import { el } from "./dom.js";

const MS = 0, IN_BEATS = 1;  // the values of on_sync and off_sync
export const SIDES = Object.freeze([["on", "Switching on"], ["off", "Switching off"]]);

// Draws both groups into sec. value(field) is a setting as shown now and changed(field) whether it's an edit; onEdit(field,
// value, {begin}) takes a change and touch(field) hears of a control being used. Returns {refresh(), commit(), cancel()}, as
// a control's set(), commit() and cancel() (knob.js).
export function fluxSection(sec, { value, changed, onEdit, touch, disabled }) {
  const ctls = new Map(), updates = [];
  const add = (field, cls, opts = {}) => {
    const c = control(FLUX_PARAMS[field], value(field), { ...opts, raw: true, disabled, onEdit: (v, how) => { onEdit(field, v, how); refresh(); } });
    c.root.dataset.flux = field;
    c.root.classList.add(cls);
    for (const on of ["focusin", "pointerdown"]) c.root.addEventListener(on, () => touch(field));
    ctls.set(field, c);
    return c;
  };
  for (const [side, title] of SIDES) {
    const group = el("div", "fx-ramp"), head = el("div", "fx-head"), body = el("div", "fx-body");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", `FLUX ${side}`);
    const unit = add(`${side}_sync`, "fx-unit"), ms = add(`${side}_ms`, "fx-time", { size: 44 });
    ms.root.classList.add("fx-knob");
    const beat = add(`${side}_beat`, "fx-time"), curve = add(`${side}_curve`, "fx-curve");
    const odd = el("span", "readout fx-odd");  // neither unit: the stored switch isn't one Sweetspot knows
    odd.title = "The time unit stored isn't one Sweetspot knows. Pick one to change it.";
    const svg = svgEl("svg", { class: "fx-line", width: W, height: H, viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true", focusable: "false" });
    const line = svgEl("path", { d: "" });
    svg.append(line);
    head.append(el("h4", null, title), unit.root);
    const set = el("div", "fx-set");
    set.append(ms.root, beat.root, odd, curve.root);
    body.append(svg, set);
    group.append(head, body);
    sec.append(group);
    updates.push(() => {
      const sync = value(`${side}_sync`);
      for (const [c, on] of [[ms, sync === MS], [beat, sync === IN_BEATS]]) {
        if (!on) c.cancel();  // a value being typed goes with its field
        c.root.classList.toggle("hidden", !on);
      }
      odd.classList.toggle("hidden", sync === MS || sync === IN_BEATS);
      odd.textContent = `raw ${sync}`;
      line.setAttribute("d", curvePath(value(`${side}_curve`), side === "off"));
    });
  }
  function refresh() {
    for (const [field, c] of ctls) {
      if (c.value() !== value(field)) c.set(value(field));
      c.mark(changed(field));
    }
    for (const u of updates) u();
  }
  refresh();
  return { refresh, commit: () => [...ctls.values()].every((c) => c.commit()), cancel() { for (const c of ctls.values()) c.cancel(); } };
}
