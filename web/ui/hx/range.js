// How far Expression and FLUX move a control (docs/ux AC14, AC15; approved r2-hx-flux.png): one track with two thumbs, and
// each end's value under it, to type. The ends may cross: then the sweep runs the other way.
import { format, parse } from "./format.js";
import { GAP_MS, dragValue, keyStep, stepValue } from "../knob.js";
import { el } from "./dom.js";

const APART = 29;  // percent of the track two values need not to cover each other

// p: a models.Param. ends: [min, max]. onEdit([min, max], {begin}). Returns {root, set(ends), commit()}
export function range(p, ends, { name, disabled = false, onEdit }) {
  let v = [...ends], last = -Infinity;
  const root = el("div", "xr"), track = el("div", "xr-track"), fill = el("div", "xr-fill"), values = el("div", "xr-values");
  const at = (x) => (100 * (Math.min(p.max, Math.max(p.min, x)) - p.min)) / (p.max - p.min || 1);
  const change = (i, next, begin) => { error.textContent = ""; if (next === v[i]) return; v = i ? [v[0], next] : [next, v[1]]; show(); onEdit(v, { begin }); };
  const thumbs = ["Heel down", "Toe down"].map((where, i) => {
    const t = el("div", "xr-thumb");
    t.setAttribute("role", "slider");
    t.setAttribute("aria-label", `${name}, ${where.toLowerCase()}`);
    t.setAttribute("aria-valuemin", String(p.min));
    t.setAttribute("aria-valuemax", String(p.max));
    t.title = where;
    t.tabIndex = disabled ? -1 : 0;
    if (disabled) { t.setAttribute("aria-disabled", "true"); return t; }
    let from = null;
    t.addEventListener("pointerdown", (e) => { if (e.button === 0) { t.setPointerCapture(e.pointerId); t.focus(); from = { x: e.clientX, v: v[i], fresh: true }; } });
    t.addEventListener("pointermove", (e) => {
      if (!from) return;
      const next = dragValue(p, from.v, from.x - e.clientX, e.shiftKey, track.clientWidth || 200);
      if (next !== v[i]) { change(i, next, from.fresh); from.fresh = false; }
    });
    for (const up of ["pointerup", "pointercancel"]) t.addEventListener(up, () => { from = null; });
    t.addEventListener("keydown", (e) => {
      const s = e.ctrlKey || e.altKey || e.metaKey ? null : keyStep(e.key, e.shiftKey);
      if (!s) return;
      e.preventDefault();
      const now = performance.now();
      change(i, stepValue(p, v[i], s.dir, s), now - last > GAP_MS);
      last = now;
    });
    return t;
  });
  const error = el("span", "ctl-error");
  error.setAttribute("role", "alert");
  const inputs = ["Min", "Max"].map((which, i) => {
    const input = el("input");
    input.type = "text"; input.autocomplete = "off"; input.disabled = disabled;
    input.setAttribute("aria-label", `${name} ${which}`);
    input.addEventListener("focus", () => input.select());
    input.addEventListener("input", () => { error.textContent = ""; });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); take(i); }
      if (e.key === "Escape") { e.preventDefault(); error.textContent = ""; show(); input.select(); }
    });
    input.addEventListener("blur", () => { take(i); });  // a value that can't be taken stays, with why, and holds up a save
    return input;
  });
  // what's typed, if it's a value: false leaves the error in view
  function take(i) {
    if (inputs[i].value.trim() === format(v[i], p)) return true;
    const got = parse(inputs[i].value, p, { name: `${name} ${i ? "Max" : "Min"}` });
    if (!got.ok) { error.textContent = got.error; return false; }
    if (got.value === v[i]) show(); else change(i, got.value, true);
    return true;
  }
  function show() {
    const x = v.map(at), low = Math.min(...x), high = Math.max(...x), mid = Math.min(100 - APART / 2, Math.max(APART / 2, (low + high) / 2));
    const close = high - low < APART, flip = v[0] > v[1];
    fill.style.left = `${low}%`;
    fill.style.width = `${high - low}%`;
    v.forEach((value, i) => {
      const text = format(value, p), first = i === 0 ? !flip : flip;
      thumbs[i].style.left = `${x[i]}%`;
      thumbs[i].setAttribute("aria-valuenow", String(value));
      thumbs[i].setAttribute("aria-valuetext", text);
      inputs[i].style.left = `${close ? mid + (first ? -1 : 1) * (APART / 2) : x[i]}%`;
      if (document.activeElement !== inputs[i] || inputs[i].value !== text) inputs[i].value = text;
    });
    root.classList.toggle("reversed", flip);
  }
  track.append(fill, ...thumbs);
  values.append(...inputs);
  root.append(track, values, error);
  show();
  return { root, set(next) { v = [...next]; error.textContent = ""; show(); }, commit: () => inputs.every((input, i) => take(i) || (input.focus(), false)) };
}
