// The other controls of both pedals (docs/hxone-ui spec U5): a toggle for switches, a segmented control for
// labelled ints with up to 4 labels, a stepper (‹ label ›) for longer label lists, and the knob (knob.js) for
// everything else. Each change is one undo entry (onEdit(value, {begin: true}), R7). The choice and the value math
// are pure and exported (webtests/hx_knob.test.js); the DOM uses textContent only.
import { BOOL } from "../hxone/record.js";
import { fluxText, format } from "./hx/format.js";
import { knob, mark } from "./knob.js";
import { buzz } from "./touch.js";

export const SEGMENTS_MAX = 4;
// how a few choices are laid out: side by side while they are short, two by two (four short ones), else one above the other
export function choiceLayout(labels) {
  if (labels.join("").length <= 9) return "row";
  return labels.length === SEGMENTS_MAX && labels.every((l) => l.length <= 5) ? "grid" : "stack";
}

// "toggle" (Off and On, side by side as any two choices), "segmented", "stepper" or "knob"
export function controlKind(p) {
  const offOn = p.labels && p.labels.length === 2 && p.labels[0] === "Off" && p.labels[1] === "On";
  if (p.type === BOOL && (!p.labels || offOn)) return "toggle";
  if (p.labels) return p.labels.length <= SEGMENTS_MAX ? "segmented" : "stepper";
  return "knob";
}

// the stepper's next value: dir +1 or -1, stopping at the ends (a long list shouldn't wrap past its first entry)
export const stepperNext = (p, v, dir) => Math.min(p.max, Math.max(p.min, v + dir));
// the segmented control's arrow keys: move the selection, wrapping as radio groups do
export function segmentNext(p, v, dir) {
  const n = p.max - p.min + 1;
  return p.min + ((((v - p.min + dir) % n) + n) % n);
}

function html(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function btn(text, cls) {
  const b = html("button", cls, text);
  b.type = "button";
  return b;
}

// A control for parameter p at value v. opts: name (default p.ui_name), onEdit(value, {begin}), disabled, and the
// knob's own options (size, now). raw: a stored value outside min..max shows as "raw N" and stays until it's changed (U10).
// stack: the choices one above the other whatever their length; flat: little height, so choices too long for one row become
// a stepper; text(label): a choice as shown. Returns what knob() does (only a knob has a typed
// value to commit).
export function control(p, v, opts = {}) {
  let kind = controlKind(p);
  if (opts.flat && kind === "segmented" && (p.labels.length >= SEGMENTS_MAX || choiceLayout(p.labels) !== "row")) kind = "stepper";
  if (kind === "knob") return knob(p, v, opts);
  const { name = p.ui_name, onEdit = () => {}, disabled = false, raw = false, stack = false, text = null } = opts;
  let value = v;
  const root = html("div", "ctl");
  const label = html("span", "ctl-label", name);
  label.dataset.full = name;  // where it's cut, the card beside the control says it whole (hover.js)
  label.id = `c-${Math.random().toString(36).slice(2, 10)}`;
  root.append(label);
  const edit = (next) => {
    if (disabled || next === value) return;
    value = next;
    show();
    buzz("tick");
    onEdit(value, { begin: true });
  };
  let show;

  if (kind === "toggle" || kind === "segmented") {
    const labels = (p.labels ?? ["Off", "On"]).map((l) => (text ? text(l) : l));
    const group = html("div", `seg${{ row: "", grid: " seg-grid", stack: " stack" }[stack ? "stack" : choiceLayout(labels)]}`);
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-labelledby", label.id);
    const opts_ = labels.map((l, i) => {
      const b = btn(l);
      b.setAttribute("role", "radio");
      b.disabled = disabled;
      b.addEventListener("click", () => edit(p.min + i));
      return b;
    });
    group.addEventListener("keydown", (e) => {
      const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!dir || disabled || e.ctrlKey || e.altKey || e.metaKey) return;
      e.preventDefault();
      edit(segmentNext(p, value, dir));
      opts_[value - p.min].focus();
    });
    group.append(...opts_);
    show = () => opts_.forEach((b, i) => {
      const on = p.min + i === value;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on || (i === 0 && !(value >= p.min && value <= p.max)) ? 0 : -1;  // none picked: Tab reaches the first
    });
    root.append(group);
  } else {
    const box = html("div", "list");
    box.setAttribute("role", "group");
    box.setAttribute("aria-labelledby", label.id);
    const prev = btn("\u2039"), next = btn("\u203a"), shown = html("span", "list-value");
    prev.setAttribute("aria-label", `Previous ${name}`);
    next.setAttribute("aria-label", `Next ${name}`);
    shown.setAttribute("aria-live", "polite");
    prev.addEventListener("click", () => edit(stepperNext(p, value, -1)));
    next.addEventListener("click", () => edit(stepperNext(p, value, 1)));
    box.append(prev, shown, next);
    show = () => {
      shown.textContent = shown.dataset.full = raw ? fluxText(value, p) : format(value, p);
      prev.disabled = disabled || value <= p.min;
      next.disabled = disabled || value >= p.max;
    };
    root.append(box);
  }
  show();
  const main = root.lastChild;
  return { root, set(next) { value = next; show(); }, value: () => value, held: () => false, mark: (on) => mark(root, main, on), commit: () => true, cancel() {} };
}
