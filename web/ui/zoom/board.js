// The pedalboard (docs/ux ADR-X1, ADR-X4; approved r2-zoom.png): the patch's effects as pedals, for the playing patch
// and for a draft alike. It draws and reports; what a change does is its caller's (app.js live, editor.js draft).
import { button, el } from "../hx/dom.js";
import { openMenu } from "../menu.js";
import { effectName, modelledOn } from "../names.js";
import { effectControls } from "./controls.js";
import { kindKey, kindName } from "./kinds.js";
import { buzz, isFinger } from "../touch.js";

const MAX = 6;
// [columns, rows] for a number of controls
const shape = (n) => (n <= 4 ? [Math.max(n, 2), 1] : n <= 6 ? [3, 2] : n <= 8 ? [4, 2] : n <= 10 ? [5, 2] : [5, 3]);

// effects: [{index, id, name, category, on, known, params, note}]. on: {power(i, on), edit(i, no, value, begin), release(i, no),
// touch(i, no), change(i), add(at), move(from, to), remove(i), reset(i)}; locked: nothing can be changed (its values still read).
// Returns {node, controls: Map("<i>:<no>" -> api), power: Map(i -> api)}
export function buildBoard(effects, on, { locked = false, structure = true } = {}) {
  const board = el("div", "board"), controls = new Map(), power = new Map();
  effects.forEach((fx, i) => {
    const kind = kindKey(fx.category), full = effectName(fx.name), like = modelledOn(fx.name);
    const ped = el("section", `ped cat-${kind}`);
    ped.dataset.effect = String(i);
    ped.setAttribute("aria-label", full);
    const head = el("div", "ped-head"), title = el("div", "ped-title"), h = el("h2", null, full);
    h.title = [fx.name !== full ? `${fx.name} on the pedal` : "", like ? `Modelled on ${like}` : ""].filter(Boolean).join(". ");
    title.append(h, el("p", null, kindName(fx.category)));

    const sw = button(null, "onoff"), led = el("span", "led"), word = el("span");
    sw.append(led, word);
    sw.setAttribute("aria-label", `${full} on`);
    sw.dataset.f = `${i}:on`;
    sw.disabled = locked;
    let value = fx.on ? 1 : 0;
    const show = () => { sw.setAttribute("aria-pressed", String(Boolean(value))); word.textContent = value ? "On" : "Off"; ped.classList.toggle("off", !value); };
    show();
    sw.addEventListener("click", () => { value = value ? 0 : 1; show(); buzz("tick"); on.power(i, value); });
    power.set(i, { root: sw, set(v) { value = v; show(); }, value: () => value, held: () => false,
      mark(c) { if (c) sw.setAttribute("aria-description", "Changed"); else sw.removeAttribute("aria-description"); } });

    const more = button("⋯", "ped-more", () => openMenu(() => document.querySelector(`.ped[data-effect="${i}"] .ped-more`), () => [
      ...(fx.known ? [{ text: "Change effect…", run: () => on.change(i) }, { text: "Reset to defaults", run: () => on.reset(i) }] : []),
      { text: "Add an effect before it…", run: () => on.add(i), disabled: effects.length >= MAX },
      { text: oneColumn() ? "Move up" : "Move left", run: () => on.move(i, i - 1), disabled: i === 0 },
      { text: oneColumn() ? "Move down" : "Move right", run: () => on.move(i, i + 1), disabled: i === effects.length - 1 },
      null, { text: "Remove", run: () => on.remove(i), danger: true },
    ]));
    more.setAttribute("aria-label", `Actions for ${full}`);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.dataset.f = `${i}:more`;
    more.disabled = locked || !structure;
    head.append(title, sw, more);
    ped.append(head);
    if (!locked && structure) drag(head, i, on.move);

    if (!fx.params.length) ped.append(el("p", "ped-note", fx.note ?? "This effect has no controls."));
    else {
      const built = effectControls(fx, { disabled: locked || !fx.known, onEdit: (no, v, begin) => on.edit(i, no, v, begin),
        onRelease: (no) => on.release?.(i, no), touch: (no) => on.touch?.(i, no) });
      for (const [no, api] of built.controls) controls.set(`${i}:${no}`, api);
      const nodes = [...built.controls.values()].map((c) => c.root);
      if (built.eq) { const f = el("div", "ped-faders"); f.append(...nodes); ped.append(f); }
      else {
        const box = el("div", "ctls"), grid = el("div", "ctl-grid"), [c, r] = shape(nodes.length);
        box.style.setProperty("--c", String(c));
        box.style.setProperty("--r", String(r));
        grid.append(...nodes);
        box.append(grid);
        ped.append(box);
      }
      if (fx.note) ped.append(el("p", "ped-foot", fx.note));
    }
    board.append(ped);
  });
  if (effects.length < MAX && structure) {
    const add = button("+ Add an effect", "add", () => on.add(effects.length));
    add.dataset.f = "add";
    add.disabled = locked;
    board.append(add);
  }
  return { node: board, controls, power };
}

// what has the focus on the board, to give it back after a redraw: "<effect>:<what>"
export function focusKey() {
  const a = document.activeElement, ped = a?.closest?.(".ped");
  if (!a || !a.closest(".board, .head")) return null;
  if (a.dataset.f) return a.dataset.f;
  const c = a.closest(".ctl");
  return ped && c ? `${ped.dataset.effect}:${c.dataset.no}` : null;
}
export function focusOn(key) {
  if (key === null) return;
  const main = document.getElementById("main"), by = main.querySelector(`[data-f="${key}"]`);
  if (by) { (by.disabled ? main.querySelector(".head button:not(:disabled)") : by)?.focus({ preventScroll: true }); return; }
  const [i, no] = key.split(":");
  main.querySelector(`.ped[data-effect="${i}"] .ctl[data-no="${no}"]`)?.querySelector('[role="slider"], [role="radio"][tabindex="0"], button')?.focus({ preventScroll: true });
}

// drag a pedal by its top to another place; the ⋯ menu does the same without a drag
// By touch the pedal is held first, until it buzzes: until then a finger only scrolls the page.
const START_PX = 6, HOLD_MS = 400, EDGE = 90;
const oneColumn = () => { const all = [...document.querySelectorAll(".ped")]; return all.length > 1 && all.every((p) => p.offsetLeft === all[0].offsetLeft); };
function drag(head, i, move) {
  let down = null, moving = false, timer = null, at = null, roll = null;
  const clear = () => document.querySelectorAll(".ped").forEach((p) => p.classList.remove("dragging", "drop-before", "drop-after"));
  const target = (x, y) => {
    let best = null;
    const column = oneColumn();
    for (const p of document.querySelectorAll(".ped")) {
      const r = p.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, d = (column ? 0 : (x - cx) ** 2) + (y - cy) ** 2;
      if (!best || d < best.d) best = { d, p, after: column ? y > cy : x > cx };
    }
    return best;
  };
  const to = (e) => { const t = target(e.clientX, e.clientY); if (!t) return i; const n = Number(t.p.dataset.effect) + (t.after ? 1 : 0); return n > i ? n - 1 : n; };
  head.addEventListener("pointerdown", (e) => { if (e.button === 0 && !e.target.closest("button")) {
    down = e; moving = false;
    if (isFinger(e)) timer = setTimeout(() => { moving = true; at = e; head.setPointerCapture(e.pointerId); buzz("tick"); follow(e); roll = setInterval(scroll, 16); }, HOLD_MS);
    else head.setPointerCapture(e.pointerId);
  } });
  // near the top or the bottom of the window the page goes along
  const scroll = () => { const by = at.clientY < EDGE + 50 ? -8 : at.clientY > innerHeight - EDGE ? 8 : 0; if (by) { scrollBy(0, by); follow(at); } };
  const stop = () => { clearTimeout(timer); clearInterval(roll); timer = roll = null; };
  head.addEventListener("touchmove", (e) => { if (moving && e.cancelable) e.preventDefault(); }, { passive: false });  // held: it moves, the page doesn't
  head.addEventListener("contextmenu", (e) => { if (down && isFinger(down)) e.preventDefault(); });
  const follow = (e) => {
    clear();
    head.closest(".ped").classList.add("dragging");
    const t = target(e.clientX, e.clientY);
    if (t && to(e) !== i) t.p.classList.add(t.after ? "drop-after" : "drop-before");
  };
  head.addEventListener("pointermove", (e) => {
    if (!down) return;
    const far = Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= START_PX;
    if (!moving && isFinger(down)) { if (far) { stop(); down = null; } return; }  // it scrolls
    if (!moving && !far) return;
    moving = true;
    at = e;
    follow(e);
  });
  head.addEventListener("pointerup", (e) => { stop(); if (moving) buzz("tick"); const was = moving, n = down ? to(e) : i; down = null; moving = false; clear(); if (was && n !== i) move(i, n); });
  head.addEventListener("pointercancel", () => { stop(); down = null; moving = false; clear(); });
}
