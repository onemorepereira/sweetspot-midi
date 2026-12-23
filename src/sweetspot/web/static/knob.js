// Knob and two-way switch controls. Value math is pure; the server re-validates every value.
const SVG = "http://www.w3.org/2000/svg";
const ARC = 127; // stroke length of the 270° track (r = 27)
const DRAG_PX = 200; // vertical pixels for the full range

export const clamp = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
export const pageStep = (max) => Math.max(1, Math.round(max / 10));
export const fromDrag = (start, dy, max, fine) => clamp(start - (dy / DRAG_PX) * max / (fine ? 10 : 1), max);
export const labelOf = (p, v) => (p.labels && v >= 0 && v < p.labels.length ? p.labels[v] : String(v));
export const fraction = (v, max) => (max > 0 ? v / max : 0);

// Same rule as ParamDef.parse: a value label (any case) or a whole number.
export function parse(p, text) {
  const t = String(text).trim();
  if (p.labels) {
    const i = p.labels.findIndex((l) => l.toLowerCase() === t.toLowerCase());
    if (i >= 0) return i;
  }
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 0 && n <= p.max ? n : null;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function svgEl(tag, attrs) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// p: {name, value, max, labels, known}; onChange(value) is called for every user change.
export function createKnob(p, { size = 64, onChange, readOnly = false } = {}) {
  const svg = svgEl("svg", { width: size, height: size, viewBox: "0 0 64 64", "aria-hidden": "true" });
  const track = { cx: 32, cy: 32, r: 27, fill: "none", "stroke-width": 4, "stroke-linecap": "round", transform: "rotate(135 32 32)" };
  svg.append(svgEl("circle", { ...track, stroke: "#2A2D33", "stroke-dasharray": `${ARC} 200` }));
  const arc = svgEl("circle", { ...track, stroke: "#FFB547" });
  svg.append(arc, svgEl("circle", { cx: 32, cy: 32, r: 19, fill: "#25282D", stroke: "#3A3E45", "stroke-width": 1.5 }));
  const ptr = svgEl("line", { x1: 32, y1: 32, x2: 32, y2: 17, stroke: "#ECE7DF", "stroke-width": 2.5, "stroke-linecap": "round" });
  svg.append(ptr);
  const draw = (f) => {
    arc.setAttribute("stroke-dasharray", `${(ARC * f).toFixed(1)} 200`);
    ptr.setAttribute("transform", `rotate(${(-135 + 270 * f).toFixed(1)} 32 32)`);
  };
  // A knob drags relative to where the pointer went down.
  return control(p, { onChange, readOnly, cls: "knob", visual: svg, draw,
    fromPointer: (start, e0, e) => fromDrag(start, e.clientY - e0.clientY, p.max, e.shiftKey) });
}

// Vertical fader, for graphic-EQ bands. Bipolar parameters (labels from "-x" to "+x") fill from the centre line.
export const isBipolar = (p) => !!(p.labels && p.labels.length > 2 && p.labels[0].trim().startsWith("-"));
export const fromTrack = (y, top, height, max) => clamp((1 - (y - top) / height) * max, max);
export const fromTrackX = (x, left, width, max) => clamp(((x - left) / width) * max, max);

// horizontal: true gives a left-to-right slider (ParaEQ); the default is a vertical fader (graphic EQ).
export function createFader(p, { onChange, readOnly = false, horizontal = false } = {}) {
  const box = el("div", "fader-track");
  box.setAttribute("aria-hidden", "true");
  const fill = el("div", "fader-fill");
  const thumb = el("div", "fader-thumb");
  if (isBipolar(p)) box.append(el("div", "fader-zero"));
  box.append(fill, thumb);
  const bipolar = isBipolar(p);
  const draw = (f) => {
    const pct = (x) => `${(x * 100).toFixed(2)}%`;
    const lo = bipolar ? Math.min(f, 0.5) : 0, hi = bipolar ? Math.max(f, 0.5) : f;
    if (horizontal) {
      fill.style.left = pct(lo);
      fill.style.width = pct(hi - lo);
      thumb.style.left = pct(f);
    } else {
      fill.style.bottom = pct(lo);
      fill.style.height = pct(hi - lo);
      thumb.style.bottom = pct(f);
    }
  };
  // A fader jumps to where the track is pressed, then follows the pointer; Shift drags finely from the start.
  return control(p, { onChange, readOnly, cls: horizontal ? "knob fader hslider" : "knob fader", visual: box, draw,
    orientation: horizontal ? "horizontal" : "vertical",
    fromPointer: (start, e0, e, first) => {
      if (e.shiftKey) {
        const d = horizontal ? -(e.clientX - e0.clientX) : e.clientY - e0.clientY;
        return fromDrag(start, d, p.max, true);
      }
      const r = box.getBoundingClientRect();
      if (first && (e.target !== box && !box.contains(e.target))) return start;  // pressed the label: no jump
      return horizontal ? fromTrackX(e.clientX, r.left, r.width, p.max) : fromTrack(e.clientY, r.top, r.height, p.max);
    } });
}

// Shared behaviour: ARIA slider, drag, wheel, keys, and typing a value (Enter or double-click).
function control(p, { onChange, readOnly, cls, visual, draw: drawVisual, fromPointer, orientation }) {
  let value = p.value;
  const root = el("div", cls);
  root.tabIndex = 0;
  root.setAttribute("role", "slider");
  root.setAttribute("aria-label", p.name);
  root.setAttribute("aria-valuemin", "0");
  root.setAttribute("aria-valuemax", String(p.max));
  if (orientation) root.setAttribute("aria-orientation", orientation);
  if (readOnly) root.setAttribute("aria-disabled", "true");
  const val = el("span", "val");
  root.append(visual, val, el("span", "lbl", p.name));

  const api = { el: root, active: false, get value() { return value; } };
  function draw() {
    drawVisual(fraction(value, p.max));
    val.textContent = labelOf(p, value);
    root.setAttribute("aria-valuenow", String(value));
    root.setAttribute("aria-valuetext", labelOf(p, value));
  }
  function change(v) {
    v = clamp(v, p.max);
    if (v === value) return;
    value = v;
    draw();
    onChange && onChange(v);
  }
  api.set = (v) => { value = clamp(v, p.max); draw(); };
  api.setPending = (on) => root.classList.toggle("pending", on);
  draw();
  if (readOnly) return api;

  let down = null, startV = 0;
  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.tagName === "INPUT") return;
    root.setPointerCapture(e.pointerId);
    api.active = true;
    down = e;
    startV = value;
    root.focus();
    change(fromPointer(startV, down, e, true));
  });
  root.addEventListener("pointermove", (e) => {
    if (api.active) change(fromPointer(startV, down, e, false));
  });
  const end = () => { if (api.active) { api.active = false; api.onRelease && api.onRelease(); } };
  root.addEventListener("pointerup", end);
  root.addEventListener("pointercancel", end);
  root.addEventListener("wheel", (e) => { e.preventDefault(); if (e.deltaY) change(value + (e.deltaY < 0 ? 1 : -1)); }, { passive: false });
  root.addEventListener("keydown", (e) => {
    const k = e.key;
    const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[k];
    if (step !== undefined) change(value + step);
    else if (k === "PageUp") change(value + pageStep(p.max));
    else if (k === "PageDown") change(value - pageStep(p.max));
    else if (k === "Home") change(0);
    else if (k === "End") change(p.max);
    else if (k === "Enter") { edit(); } else return;
    e.preventDefault();
  });
  root.addEventListener("dblclick", edit);

  function edit() {
    if (root.querySelector("input")) return;
    const input = el("input");
    input.type = "text";
    input.value = labelOf(p, value);
    input.setAttribute("aria-label", `${p.name} value`);
    val.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (apply) => {
      if (done) return;
      done = true;
      const v = apply ? parse(p, input.value) : null;
      input.replaceWith(val);
      if (v !== null) change(v);
      root.focus();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  }
  return api;
}

// Two-position parameter (max 1 with two labels): a radio pair.
export function createSwitch(p, { onChange, readOnly = false } = {}) {
  let value = p.value;
  const root = el("div", "knob sw");
  const group = el("div", "switch");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", p.name);
  const buttons = [0, 1].map((i) => {
    const b = el("button", null, labelOf(p, i));
    b.type = "button";
    b.setAttribute("role", "radio");
    b.disabled = readOnly;
    b.addEventListener("click", () => { if (value !== i) { value = i; draw(); onChange && onChange(i); } });
    group.append(b);
    return b;
  });
  root.append(group, el("span", "val", "·"), el("span", "lbl", p.name));
  const api = { el: root, active: false, get value() { return value; } };
  function draw() { buttons.forEach((b, i) => b.setAttribute("aria-checked", String(i === value))); }
  api.set = (v) => { value = v; draw(); };
  api.setPending = () => {};
  draw();
  return api;
}
