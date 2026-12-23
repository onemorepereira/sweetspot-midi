// The rotary knob and the fader of both pedals (docs/ux AC5, AC6; docs/hxone-ui spec U5, design R7, R15, R19,
// R34): drag vertically (Shift: fine),
// scroll wheel, arrow keys (Shift: fine; PageUp/PageDown: coarse; Home/End: the ends), double-click or Delete to
// reset to the default (marked on the ring), and Enter or a click on the value to type it (format.parse; Enter or leaving the field takes it, Escape cancels, and
// an error shows inline and keeps the old value).
// A finger (docs/ux/phone.md): sliding sideways turns it, up and down scrolls the page, a tap opens the big slider (phone.js).
// Every way of moving the knob stays within min..max by construction (R19). One undo entry per gesture (R7): a drag,
// a run of wheel or key steps with less than 600 ms between them, a reset, or one typed entry.
// The value math, the gesture rule and the geometry are pure and exported (webtests/hx_knob.test.js); the DOM is
// built only by knob(), with createElementNS for the SVG and textContent for text; no HTML is ever parsed.
import { fluxText, format, parse } from "./hx/format.js";
import { INT } from "../hxone/record.js";
import { feel, isFinger } from "./touch.js";

const SVG = "http://www.w3.org/2000/svg";
export const DRAG_PX = 200;  // vertical pixels for the full range
export const FINE = 10;      // Shift divides drag, wheel and key steps by this
export const GAP_MS = 600;   // wheel or key steps closer than this are one undo entry (R7)

const SLIDE_PX = 8;           // sideways this far, a finger is turning the knob
const SLIDE_TRAVEL = 260;    // and this far is the full range
let slidAt = -Infinity;
export const justSlid = () => performance.now() - slidAt < 300;  // the click after a slide isn't a tap
// a knob's root -> what the big slider (turner.js) needs of it
const adjusters = new WeakMap();
export const adjusterOf = (root) => adjusters.get(root) ?? null;

// ---- value math --------------------------------------------------------------------------------------------------
const span = (p) => p.max - p.min;
const tidy = (v) => Number(v.toPrecision(12));  // no 0.30000000000000004 from repeated steps
export const clampTo = (p, v) => Math.min(p.max, Math.max(p.min, v));

// p.step: an int whose range is too wide to go through one by one (the FLUX ramps' 0-8000 ms). An arrow key or a wheel
// notch moves it by p.step, a page key by ten of them; with Shift, a key, a notch or a pixel of drag is p.step / FINE.

// the value after a vertical drag of dy pixels (down is positive) from `start`
export function dragValue(p, start, dy, fine = false, travel = DRAG_PX) {
  const v = start - (fine && p.step ? dy * (p.step / FINE) : (dy / travel) * span(p) / (fine ? FINE : 1));
  return clampTo(p, p.type === INT ? Math.round(v) : tidy(v));
}

// one step: "arrow" (1/100 of the range, ints 1), "page" (1/10, ints at least 1) or "end"; dir is +1 or -1
export function stepValue(p, v, dir, { size = "arrow", fine = false } = {}) {
  if (size === "end") return dir > 0 ? p.max : p.min;
  let step;
  if (p.step) step = size === "page" ? p.step * 10 : p.step / (fine ? FINE : 1);
  else if (p.type === INT) step = size === "page" ? Math.max(1, Math.round(span(p) / 10)) : 1;
  else step = span(p) / (size === "page" ? 10 : 100) / (fine ? FINE : 1);
  const next = p.type === INT ? Math.round(v) + dir * step : tidy(v + dir * step);
  return clampTo(p, next);
}

// the key's step, or null for keys the knob doesn't take
export function keyStep(key, shift = false) {
  const map = { ArrowUp: [1, "arrow"], ArrowRight: [1, "arrow"], ArrowDown: [-1, "arrow"], ArrowLeft: [-1, "arrow"],
    PageUp: [1, "page"], PageDown: [-1, "page"], Home: [-1, "end"], End: [1, "end"] };
  const hit = map[key];
  return hit ? { dir: hit[0], size: hit[1], fine: shift && hit[1] === "arrow" } : null;
}

// Wheel travel in steps: a mouse notch is about 100 px, and a trackpad sends many small deltas that add up to one.
// add(px, t) is how many whole steps the travel has reached; a pause or a change of direction starts it over.
export const WHEEL_PX = 100;
export class WheelTravel {
  constructor() { this.px = 0; this.last = -Infinity; }
  add(px, t) {
    if (t - this.last >= GAP_MS || px * this.px < 0) this.px = 0;
    this.last = t;
    this.px += px;
    const steps = Math.trunc(this.px / WHEEL_PX) + 0;  // no -0
    this.px -= steps * WHEEL_PX;
    return steps;
  }
}
// a wheel event's vertical travel in pixels (deltaMode: pixels, lines (3 a notch) or pages)
// deltaMode is read first: Firefox gives a mouse wheel's delta in lines (3 per notch) only to a page that asks for the mode
// before the delta, and otherwise in pixels, fewer than a step's per notch.
export function wheelPx(e) {
  const unit = [1, WHEEL_PX / 3, WHEEL_PX][e.deltaMode];
  return e.deltaY * unit;
}

// ---- undo gestures (R7) ----------------------------------------------------------------------------------------
// begin(kind, t) is true when this edit starts a new undo entry: a new kind, a gap of GAP_MS or more, or a kind that
// is always one entry by itself ("type", "reset"). A drag is one entry from pointer down to up: start("drag") at
// pointer down, then begin("drag", t) is true only for its first change.
export class Gestures {
  constructor(gap = GAP_MS) { this.gap = gap; this.kind = null; this.last = -Infinity; this.held = false; this.fresh = false; }
  start(kind) { this.kind = kind; this.held = true; this.fresh = true; }
  stop() { this.held = false; this.kind = null; }
  begin(kind, t) {
    let fresh;
    if (this.held && kind === this.kind) { fresh = this.fresh; this.fresh = false; }
    else fresh = kind !== this.kind || t - this.last >= this.gap || kind === "type" || kind === "reset";
    if (!this.held) this.kind = kind;
    this.last = t;
    return fresh;
  }
}

// ---- geometry: 270 degrees of travel, 0 degrees at 12 o'clock (from the approved mockup's fmt.js) --------------
export const angle = (p, v) => -135 + 270 * ((v - p.min) / (span(p) || 1));
export const polar = (c, r, a) => [c + r * Math.sin((a * Math.PI) / 180), c - r * Math.cos((a * Math.PI) / 180)];
export function arc(c, r, a0, a1) {
  if (a1 < a0) [a0, a1] = [a1, a0];
  if (a1 - a0 < 0.5) a1 = a0 + 0.5;
  const [x0, y0] = polar(c, r, a0), [x1, y1] = polar(c, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
// where the value arc starts: the centre for pan and bipolar ranges (not dB, whose 0 isn't a detent), else the left end
export function origin(p) {
  if (p.ui_unit === "pan") return angle(p, 0.5);
  if (p.min < 0 && p.max > 0 && p.ui_unit !== "db") return angle(p, 0);
  return -135;
}
// ints with few values show ticks instead of an arc
export const stepped = (p) => p.type === INT && span(p) <= 12;

// a control changed since the patch was opened or saved: a dot, and the same said to screen readers (AC6)
export function mark(root, control, on) {
  if (root.classList.contains("changed") === on) return;
  root.classList.toggle("changed", on);
  if (on) control.setAttribute("aria-description", "Changed"); else control.removeAttribute("aria-description");
}

// ---- DOM --------------------------------------------------------------------------------------------------------
export function svgEl(tag, attrs) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function draw(svg, p, v) {
  const c = 32, a = angle(p, v);
  const parts = [];
  if (stepped(p)) {
    for (let s = p.min; s <= p.max; s++) {
      const [x, y] = polar(c, 30.5, angle(p, s));
      parts.push(svgEl("circle", { class: "k-tick", cx: x.toFixed(2), cy: y.toFixed(2), r: 1.3 }));
    }
  } else {
    parts.push(svgEl("path", { class: "k-track", d: arc(c, 29, -135, 135) }), svgEl("path", { class: "k-val", d: arc(c, 29, origin(p), a) }));
  }
  if (typeof p.default === "number") {  // the default, on the ring
    const [dx, dy] = polar(c, 25, angle(p, clampTo(p, p.default))), [ex, ey] = polar(c, 32, angle(p, clampTo(p, p.default)));
    parts.push(svgEl("line", { class: "k-def", x1: dx.toFixed(2), y1: dy.toFixed(2), x2: ex.toFixed(2), y2: ey.toFixed(2) }));
  }
  const [px, py] = polar(c, 18, a), [qx, qy] = polar(c, 2, a);
  parts.push(svgEl("circle", { class: "k-skirt", cx: 32, cy: 32, r: 22 }), svgEl("circle", { class: "k-knurl", cx: 32, cy: 32, r: 20 }),
    svgEl("circle", { class: "k-top", cx: 32, cy: 32, r: 17 }),
    svgEl("line", { class: "k-ptr", x1: qx.toFixed(2), y1: qy.toFixed(2), x2: px.toFixed(2), y2: py.toFixed(2) }));
  svg.replaceChildren(...parts);
}

// a fader: a track with its middle marked, and a thumb at v
function drawFader(track, p, v) {
  if (!track.firstChild) {
    if (p.bipolar) track.append(html("div", "fader-zero"));
    track.append(html("div", "fader-thumb"));
  }
  track.lastChild.style.bottom = `${((100 * (v - p.min)) / (span(p) || 1)).toFixed(2)}%`;
}

function html(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// A knob for parameter p (a models.Param) at value v. opts:
//   name       the label shown (default p.ui_name); labelId: the id of an external label instead
//   size       pixels (default: the stylesheet's --kn)
//   fader      a vertical fader in place of the knob
//   text(v), read(text)  the value as shown, and what was typed: {ok, value} | {ok: false, error} (default: format.js)
//   short, brief(v)  the label and the value where there is little room; the full ones stay for screen readers and tooltips
//   onRelease()  the pointer let go
//   onEdit(value, {begin})   each change; begin: true when it starts a new undo entry (R7)
//   now()      the clock for gestures (default performance.now; page.clock fakes it in the walkthroughs)
//   disabled   read-only (no listeners act)
//   raw        a stored value outside min..max shows as "raw N" and stays until it's changed (U10); else it's clamped
// Returns {root, set(value), value(), held(), mark(changed), commit(), cancel()}: held() is true while it's dragged or typed; commit() takes the value being typed, if any, and is false
// (the field and its error stay, focused) when it can't be taken; cancel() closes the field without it.
export function knob(p, v, { name = p.ui_name, labelId = null, size = null, fader = false, text = null, brief = null, short = null, read = null, onRelease = () => {}, onEdit = () => {}, now = () => performance.now(), disabled = false, raw = false } = {}) {
  const held = (x) => (raw ? x : clampTo(p, x));
  let value = held(v);
  const g = new Gestures(), travel = new WheelTravel();
  let typing = null;  // the open typed-value field: {input, take(), close()}
  const root = html("div", "ctl");
  const label = html("span", "ctl-label", short ?? name);
  if (short) label.setAttribute("aria-label", name);
  label.id = labelId ?? `k-${Math.random().toString(36).slice(2, 10)}`;
  label.dataset.full = name;  // where it's cut, the card beside the control says it whole (hover.js)
  const dial = html("div", fader ? "fader" : "knob");
  dial.setAttribute("role", "slider");
  dial.tabIndex = disabled ? -1 : 0;
  dial.setAttribute("aria-labelledby", label.id);
  dial.setAttribute("aria-valuemin", String(p.min));
  dial.setAttribute("aria-valuemax", String(p.max));
  if (disabled) dial.setAttribute("aria-disabled", "true");
  if (size !== null) root.style.setProperty("--kn", `${size}px`);
  if (fader) dial.setAttribute("aria-orientation", "vertical");
  const face = fader ? html("div", "fader-track") : svgEl("svg", { viewBox: "0 0 64 64", "aria-hidden": "true", focusable: "false" });
  dial.append(face);
  const readout = html("button", "readout");
  readout.type = "button";
  readout.disabled = disabled;
  const error = html("span", "ctl-error");
  error.setAttribute("role", "alert");
  root.append(label, dial, readout, error);

  function show() {
    const shown = text ? text(value) : raw ? fluxText(value, p) : format(value, p), at = clampTo(p, value);
    dial.setAttribute("aria-valuenow", String(at));
    dial.setAttribute("aria-valuetext", shown);
    readout.textContent = brief ? brief(value) : shown;
    root.dataset.now = shown;  // over the finger while it turns
    (fader ? drawFader : draw)(face, p, at);
  }
  function change(next, kind) {
    next = clampTo(p, next);
    if (next === value) return;
    if (kind !== "type") feel(p, clampTo(p, value), next);
    value = next;
    show();
    error.textContent = "";
    onEdit(value, { begin: g.begin(kind, now()) });
  }

  let y0 = 0, v0 = 0, slide = null;  // slide: a finger's, {x, y, on}
  dial.addEventListener("pointerdown", (e) => {
    if (disabled || e.button !== 0) return;
    if (isFinger(e)) { slide = { x: e.clientX, y: e.clientY, on: false }; return; }
    dial.setPointerCapture(e.pointerId);
    y0 = e.clientY; v0 = value;
    g.start("drag");
    dial.focus();
  });
  dial.addEventListener("pointermove", (e) => {
    if (slide) {
      const dx = e.clientX - slide.x;
      if (!slide.on) {
        if (Math.abs(dx) < SLIDE_PX || Math.abs(dx) <= Math.abs(e.clientY - slide.y)) return;
        slide = { x: e.clientX, y: 0, on: true };
        v0 = value;
        g.start("drag");
        dial.setPointerCapture(e.pointerId);
        dial.focus({ preventScroll: true });
        root.classList.add("turning");
        return;
      }
      change(dragValue(p, v0, -dx, false, SLIDE_TRAVEL), "drag");
      return;
    }
    if (!dial.hasPointerCapture(e.pointerId) || (e.clientY === y0 && value === v0)) return;
    change(dragValue(p, v0, e.clientY - y0, e.shiftKey, fader ? face.clientHeight || DRAG_PX : DRAG_PX), "drag");
  });
  const release = () => { if (slide?.on) { slidAt = performance.now(); root.classList.remove("turning"); } slide = null; if (g.held) { g.stop(); onRelease(); } };
  // the slide is the knob's alone: else Chrome takes a fast one for a flick of the page, and swallows the tap that follows it
  dial.addEventListener("touchmove", (e) => { if (slide?.on && e.cancelable) e.preventDefault(); }, { passive: false });
  dial.addEventListener("pointerup", release);
  dial.addEventListener("pointercancel", release);
  dial.addEventListener("wheel", (e) => {
    if (disabled) return;
    e.preventDefault();
    const steps = travel.add(wheelPx(e), now());
    let next = value;
    for (let i = 0; i < Math.abs(steps); i++) next = stepValue(p, next, steps < 0 ? 1 : -1, { fine: e.shiftKey });
    change(next, "wheel");
  }, { passive: false });
  dial.addEventListener("keydown", (e) => {
    if (disabled || e.ctrlKey || e.altKey || e.metaKey) return;  // the browser's or the page's shortcut
    if (e.key === "Enter") { e.preventDefault(); if (!e.repeat) readout.click(); return; }
    if (e.key === "Delete" && typeof p.default === "number") { e.preventDefault(); change(p.default, "reset"); return; }
    const s = keyStep(e.key, e.shiftKey);
    if (!s) return;
    e.preventDefault();
    change(stepValue(p, value, s.dir, s), "key");
  });
  dial.addEventListener("dblclick", () => { if (!disabled && typeof p.default === "number") change(p.default, "reset"); });

  const typed = (t) => (read ? read(t) : parse(t, p, { name }));
  const normal = typeof p.default === "number" ? clampTo(p, p.default) : null;
  adjusters.set(root, { p, name, normal, off: () => disabled, at: () => clampTo(p, value), text: () => root.dataset.now,
    grab() { v0 = value; g.start("drag"); }, pull: (px, width) => change(dragValue(p, v0, -px, false, width), "drag"), drop: release,
    step: (dir, s = {}) => change(stepValue(p, value, dir, s), "key"), reset: () => change(p.default, "reset"),
    type(t) { const got = typed(t); if (!got.ok) return got.error; change(got.value, "type"); return null; } });
  readout.addEventListener("click", () => {
    if (disabled) return;
    const input = html("input", "readout-input");
    input.value = readout.textContent;
    input.setAttribute("aria-labelledby", label.id);
    const close = () => {  // removing the field fires blur: closed first
      typing = null;
      error.textContent = "";
      input.replaceWith(readout);
      onRelease();
    };
    const take = () => {
      if (input.value.trim() === readout.textContent) { close(); return true; }  // as shown: the exact value stays
      const got = typed(input.value);
      if (!got.ok) { error.textContent = got.error; return false; }  // R19: the old value stays
      close();
      change(got.value, "type");
      return true;
    };
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== "Escape") return;
      e.preventDefault();
      if (e.key === "Escape") close(); else if (!take()) return;
      readout.focus();
    });
    // leaving the field takes the value, as Exp Min and Max do; leaving the window doesn't
    input.addEventListener("blur", () => { if (typing?.input === input && document.activeElement !== input) take(); });
    typing = { input, take, close };
    readout.replaceWith(input);
    input.focus();
    input.select();
  });

  show();
  return { root, set(next) { value = held(next); show(); }, value: () => value, held: () => g.held || typing !== null, mark: (on) => mark(root, dial, on),
    commit() { if (!typing || typing.take()) return true; typing.input.focus(); return false; },
    cancel() { typing?.close(); } };
}
