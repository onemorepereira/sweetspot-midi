// The big slider in the explanation sheet of a phone (docs/ux/phone.md): turns the knob it was opened from. It moves with
// the finger from where the value is, so touching it never makes the sound jump.
import { button, el, setOff } from "./hx/dom.js";
import { keyStep } from "./knob.js";

const WAIT_MS = 400, AGAIN_MS = 70;  // holding − or + goes on

// a: a knob's adjuster (knob.js). Returns {node, sync()}
export function createTurner(a) {
  const node = el("div", "turner"), track = el("div", "turn-track"), fill = el("div", "turn-fill"), mark = el("div", "turn-mark"), error = el("span", "turn-error");
  error.setAttribute("role", "alert");
  track.setAttribute("role", "slider");
  track.setAttribute("aria-label", a.name);
  track.setAttribute("aria-valuemin", String(a.p.min));
  track.setAttribute("aria-valuemax", String(a.p.max));
  const part = (v) => `${(100 * (v - a.p.min)) / (a.p.max - a.p.min || 1)}%`;
  track.append(fill);
  if (a.normal !== null) { mark.style.left = part(a.normal); track.append(mark); }

  const step = (sign, dir, says) => {
    const b = button(sign, "turn-step");
    b.setAttribute("aria-label", `${a.name} ${says}`);
    let timer = null, ran = false;
    const go = () => { a.step(dir); sync(); };
    const stop = () => { clearTimeout(timer); timer = null; };
    const again = () => { ran = true; go(); timer = setTimeout(again, AGAIN_MS); };
    b.addEventListener("pointerdown", (e) => { if (e.button !== 0 || a.off()) return; ran = false; b.setPointerCapture(e.pointerId); timer = setTimeout(again, WAIT_MS); });
    for (const up of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(up, stop);
    b.addEventListener("click", () => { if (!ran && !a.off()) go(); ran = false; });
    b.addEventListener("contextmenu", (e) => e.preventDefault());
    return b;
  };
  const less = step("−", -1, "down"), more = step("+", 1, "up");

  let from = null;
  track.addEventListener("pointerdown", (e) => { if (e.button !== 0 || a.off()) return; track.setPointerCapture(e.pointerId); from = e.clientX; a.grab(); });
  track.addEventListener("pointermove", (e) => { if (from !== null) { a.pull(e.clientX - from, track.clientWidth); sync(); } });
  const drop = () => { if (from !== null) { from = null; a.drop(); } };
  for (const up of ["pointerup", "pointercancel"]) track.addEventListener(up, drop);
  track.addEventListener("touchmove", (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });  // no flick: it would swallow the next tap
  track.addEventListener("keydown", (e) => {
    const s = a.off() || e.ctrlKey || e.altKey || e.metaKey ? null : keyStep(e.key, e.shiftKey);
    if (s) { e.preventDefault(); a.step(s.dir, s); sync(); }
  });

  // the value, to type; the field takes its place
  const value = button("", "turn-value", () => {
    const input = el("input", "turn-input");
    input.value = a.text();
    input.setAttribute("aria-label", `${a.name}, type a value`);
    let over = false;
    const close = () => { over = true; error.textContent = ""; input.replaceWith(value); sync(); };
    const take = () => {
      if (over) return;
      const bad = input.value.trim() === a.text() ? null : a.type(input.value);
      if (bad) error.textContent = bad; else close();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); take(); } if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } });
    input.addEventListener("blur", () => { if (!over && document.visibilityState === "visible") { take(); if (!over) close(); } });
    value.replaceWith(input);
    input.focus();
    input.select();
  });
  const reset = button("Back to normal", "btn small", () => { a.reset(); sync(); });
  reset.classList.toggle("hidden", a.normal === null);

  const top = el("div", "turn-top"), row = el("div", "turn-row");
  top.append(value, reset);
  row.append(less, track, more);
  node.append(top, error, row);

  function sync() {
    const v = a.at(), off = a.off();
    fill.style.width = part(v);
    track.setAttribute("aria-valuenow", String(v));
    track.setAttribute("aria-valuetext", a.text());
    track.tabIndex = off ? -1 : 0;
    if (off) track.setAttribute("aria-disabled", "true"); else track.removeAttribute("aria-disabled");
    if (value.textContent !== a.text()) value.textContent = a.text();
    value.setAttribute("aria-label", `${a.name} ${a.text()}, type a value`);
    setOff(value, off);
    setOff(less, off || v <= a.p.min);
    setOff(more, off || v >= a.p.max);
    setOff(reset, off || v === a.normal);
  }
  sync();
  return { node, sync };
}
