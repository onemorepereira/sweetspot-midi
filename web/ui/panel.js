// The explanations (docs/ux AC18-AC20): the one-line tip in the bottom bar, and the panel at the side that says what the
// control under the hand does. The pages give it what to say; this draws it.
import { $, button, el, setOff } from "./hx/dom.js";
import { adjusterOf, svgEl } from "./knob.js";
import { byThumb, isPhone } from "./touch.js";
import { createTurner } from "./turner.js";

// small pictures of a low and a high setting: [low, high], each a list of [class, path]
const bars = (n, k, gap = 11) => Array.from({ length: n }, (_, i) => [i ? "fig" : "fig-dry", `M${6 + i * gap} 38V${(38 - 34 * k ** i).toFixed(1)}`]);
const sine = (n, a) => { let d = "M4 20"; for (let x = 4; x <= 96; x += 2) d += `L${x} ${(20 - a * Math.sin(((x - 4) / 92) * n * 2 * Math.PI)).toFixed(1)}`; return [["fig", d]]; };
const clip = (a, max) => { let d = ""; for (let x = 4; x <= 96; x += 2) { const y = Math.max(-max, Math.min(max, a * Math.sin(((x - 4) / 92) * 4 * Math.PI))); d += `${d ? "L" : "M"}${x} ${(20 - y).toFixed(1)}`; } return [["fig", d]]; };
const FIGURES = {
  echo: [bars(3, 0.42), bars(9, 0.88)],
  gap: [bars(4, 0.7, 7), bars(4, 0.7, 26)],
  wave: [sine(2, 6), sine(4, 16)],
  grow: [clip(12, 16), clip(60, 16)],
  tilt: [[["fig", "M4 10H40C60 10 66 34 96 36"]], [["fig", "M4 30H40C60 30 66 6 96 4"]]],
  mix: [[["fig-dry", "M30 38V6"], ["fig", "M62 38V28"]], [["fig-dry", "M30 38V28"], ["fig", "M62 38V6"]]],
  line: [[["fig-dry", "M10 38V8M28 38V22M46 38V12M64 38V26M82 38V16"], ["fig", "M4 32H96"]], [["fig-dry", "M10 38V8M28 38V22M46 38V12M64 38V26M82 38V16"], ["fig", "M4 12H96"]]],
};
function figure(lines) {
  const s = svgEl("svg", { viewBox: "0 0 100 40", "aria-hidden": "true", focusable: "false", preserveAspectRatio: "xMinYMid meet" });
  s.append(...lines.map(([cls, d]) => svgEl("path", { class: cls, d })));
  return s;
}

// what a control does, as both the panel and the card beside a control (hover.js) show it. a: about, below
export function explanation({ text, facts = [], choices = [] }) {
  const t = text ?? {}, parts = [];
  if (t.what) parts.push(el("p", null, t.what));
  if (t.low || t.high) {
    const lh = el("div", "lowhigh");
    for (const [i, name, says] of [[0, "Low", t.low], [1, "High", t.high]]) {
      if (!says) continue;
      const d = el("div");
      if (FIGURES[t.figure]) d.append(figure(FIGURES[t.figure][i]));
      d.append(el("b", null, name), says);
      lh.append(d);
    }
    parts.push(lh);
  }
  if (choices.length) {
    const list = el("dl", "each");
    for (const c of choices) list.append(el("dt", c.now ? "now" : null, c.label), el("dd", null, c.says));
    parts.push(list);
  }
  if (t.care) parts.push(el("p", null, t.care));
  if (t.tip) { const p = el("p", "try"); p.append(el("b", null, "Try: "), t.tip); parts.push(p); }
  if (facts.length) parts.push(el("p", "facts", facts.join(" ")));
  return parts;
}

// On a phone it is a sheet over the page, with the control's big slider (docs/ux/phone.md); a new value never replaces the
// slider under the finger.
// ctx: {about() -> what to explain now or null, adjuster() -> its knob's adjuster or null, prefs(), tipNode(), button()}
// about: {at (which control), title, of, value, kind, text: explain()'s answer, facts: [sentence], choices: [{label, says}], starts: [{name, about, run}], startsOff, foot}
export function createPanel(ctx) {
  let box = null, key = null, bare = null, turner = null;
  let top = null, mid = null, rest = null;
  const isOpen = () => box !== null;

  // byUser: false when the page opens or closes it itself, which isn't remembered
  function toggle(on = !isOpen(), byUser = true) {
    if (on === isOpen()) return;
    if (on) {
      box = el("aside", "panel");
      box.id = "explain";
      box.setAttribute("aria-label", "Explanation");
      box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); toggle(false); } });
      [top, mid, rest] = ["panel-top", "panel-mid", "panel-rest"].map((c) => el("div", c));
      box.append(top, mid, rest);
      swipeAway();
      $("body").append(box);
    } else {
      box.remove();
      box = bare = turner = null;
      if (byUser) ctx.button()?.focus();
    }
    key = null;
    document.body.classList.toggle("with-panel", on);
    if (byUser && ctx.prefs()) ctx.prefs().explain = on;
    render();
  }

  // pulled down by its top, the sheet goes
  function swipeAway() {
    let y = null;
    top.addEventListener("pointerdown", (e) => { y = isPhone() && !e.target.closest("button") ? e.clientY : null; if (y !== null) top.setPointerCapture(e.pointerId); });
    top.addEventListener("pointermove", (e) => { if (y !== null) box.style.transform = `translateY(${Math.max(0, e.clientY - y)}px)`; });
    top.addEventListener("pointerup", (e) => { if (y === null) return; const far = e.clientY - y; y = null; box.style.transform = ""; if (far > 60) toggle(false, false); });
    top.addEventListener("pointercancel", () => { y = null; box.style.transform = ""; });
  }

  // opened by a tap on the control `root`: explained if it can be, and in view above the sheet
  function show(root) {
    root.dispatchEvent(new Event("explain"));
    bare = ctx.explains(root) ? null : root;
    toggle(true, false);
    render();
    const r = root.getBoundingClientRect(), s = box.getBoundingClientRect();
    if (s.width >= innerWidth - 1 && r.bottom > s.top - 12) scrollBy(0, r.bottom - s.top + 12);
  }

  function renderTurner(a) {
    if (turner?.of !== a) { turner = a ? { of: a, ...createTurner(a) } : null; mid.replaceChildren(...(turner ? [turner.node] : [])); }
    turner?.sync();
  }

  function render() {
    if (bare && !bare.isConnected) bare = null;
    const knob = byThumb() ? (bare ? adjusterOf(bare) : ctx.adjuster()) : null;
    const a = bare ? { at: "bare", title: knob?.name ?? "", of: "", kind: "unknown", text: null } : ctx.about(), tip = ctx.tipNode(), b = ctx.button();
    if (b) { b.setAttribute("aria-pressed", String(isOpen())); }
    if (tip) {
      const text = a && !isOpen() ? [`${a.title}${a.value ? ` ${a.value}` : ""}.`, ` ${a.text?.what ?? ""}`] : ["", ""];
      if (tip.dataset.text !== text.join("")) { tip.dataset.text = text.join(""); tip.replaceChildren(el("b", null, text[0]), text[1]); tip.title = text.join(""); }
    }
    if (!isOpen()) return;
    box.style.setProperty("--bar-now", `${$("bar").offsetHeight}px`);  // the sheet stands on the bar: Undo and Save stay in reach
    box.style.setProperty("--top-now", `${document.querySelector("header.top").offsetHeight}px`);
    renderTurner(a ? knob : null);
    const now = JSON.stringify([a && { ...a, starts: a.starts?.map((s) => [s.name, s.about]) }]);
    if (now === key) return;
    key = now;
    const inside = box.contains(document.activeElement) ? document.activeElement.dataset.f ?? "x" : null;
    const x = button("✕", "ed-del", () => toggle(false));
    x.setAttribute("aria-label", "Close the explanation");
    x.dataset.f = "x";
    const head = el("div", "panel-head");
    head.append(el("h2", null, a ? a.title : "Explain"), x);
    top.replaceChildren(head);
    if (!a) rest.replaceChildren(el("p", null, "Touch any knob or switch to see what it does."));
    else {
      box.className = `panel cat-${a.kind}`;
      const parts = [...(a.of ? [el("p", "of", `${a.of}${a.value ? `, now ${a.value}` : ""}`)] : []), ...explanation(a)];
      if (a.starts?.length) {
        const s = el("div", "starts");
        s.append(el("h3", null, "Try a starting point"));
        a.starts.forEach((p, i) => {
          const g = button(p.name, null, () => p.run());
          g.append(el("small", null, p.about));
          g.dataset.f = `s${i}`;
          setOff(g, a.startsOff);
          s.append(g);
        });
        parts.push(s, el("p", "foot", a.foot));
      }
      rest.replaceChildren(...parts);
    }
    if (inside !== null) (box.querySelector(`[data-f="${inside}"]:not(:disabled)`) ?? x).focus({ preventScroll: true });
  }
  return { toggle, render, show, get open() { return isOpen(); } };
}
