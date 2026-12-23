// Choosing an effect, over the page (approved r2-zoom-add.png): the kinds, a search by name or original, and every effect of the
// MS-50G+. Picking one only calls onUse.
import { $, button, el } from "../hx/dom.js";
import { searchIcon } from "../hx/art.js";
import { controlName, effectName, modelledOn } from "../names.js";
import { CATS, kindKey, kindName } from "./kinds.js";

// catalog: the effects, each {id, name, category, params}. blocked(d): why it can't go here, or null. current: the id it replaces
export function pickEffect({ catalog, title, use, current = null, blocked, onUse, onClose }) {
  let cat = current === null ? "All" : catalog.find((d) => d.id === current)?.category ?? "All", query = "", picked = null, cards = [];
  const scrim = el("div", "scrim");
  scrim.id = "effect-picker";
  const box = el("div", "dialog");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", title);
  const head = el("div", "dialog-head"), search = el("label", "search"), input = el("input");
  input.type = "text"; input.autocomplete = "off";
  input.placeholder = `Search ${catalog.length} effects`;
  input.setAttribute("aria-label", "Search effects");
  input.setAttribute("aria-controls", "fx-list");
  search.append(searchIcon(), input);
  head.append(el("h2", null, title), search, el("span", "spacer"), button("Close", "btn ghost picker-close", () => close()));
  const cats = el("div", "cats"), grid = el("div", "fxgrid"), foot = el("div", "dialog-foot");
  cats.setAttribute("role", "radiogroup");
  cats.setAttribute("aria-label", "Category");
  grid.id = "fx-list";
  grid.setAttribute("role", "listbox");
  grid.setAttribute("aria-label", "Effects");
  const why = el("span", null, ""), go = button("", "btn primary", () => take());
  why.setAttribute("role", "status");
  foot.append(why, el("span", "spacer"), button("Cancel", "btn", () => close()), go);
  box.append(head, cats, grid, foot);
  scrim.append(box);

  const words = (d) => `${d.name} ${effectName(d.name)} ${modelledOn(d.name) ?? ""} ${d.category}`.toLowerCase();
  const matching = () => { const q = query.trim().toLowerCase(); return catalog.filter((d) => !q || words(d).includes(q)); };

  function drawCats() {
    const found = matching();
    cats.replaceChildren(...CATS.map((c) => {
      const b = button(null, c === "All" ? null : `cat-${kindKey(c)}`, () => { cat = c; draw(); cats.querySelector('[aria-checked="true"]').focus(); });
      if (c !== "All") b.append(el("span", "mark"));
      b.append(c === "All" ? "All" : kindName(c), el("span", "count", String(c === "All" ? found.length : found.filter((d) => d.category === c).length)));
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(c === cat));
      b.tabIndex = c === cat ? 0 : -1;
      return b;
    }));
  }
  function draw() {
    drawCats();
    const list = matching().filter((d) => cat === "All" || d.category === cat).sort((a, b) => CATS.indexOf(a.category) - CATS.indexOf(b.category));
    cards = [];
    const parts = [];
    let kind = null;
    for (const d of list) {
      if (cat === "All" && d.category !== kind) { kind = d.category; const h = el("h3", null, kindName(kind)); h.setAttribute("role", "presentation"); parts.push(h); }
      const reason = d.id === current ? "In this patch now" : blocked(d);
      const c = el("div", `fx cat-${kindKey(d.category)}`), names = d.params.filter((p) => !p.hidden).map((p) => controlName(d.name, p.name));
      c.append(el("b", null, effectName(d.name)), el("span", null, reason ?? (names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", "))));
      c.title = modelledOn(d.name) ? `Modelled on ${modelledOn(d.name)}` : "";
      c.id = `fx-${d.id}`;
      c.setAttribute("role", "option");
      c.setAttribute("aria-disabled", String(Boolean(reason)));
      c.dataset.effect = d.name;
      c.addEventListener("click", () => { pick(d); });
      c.addEventListener("dblclick", () => take());
      cards.push({ d, c, reason });
      parts.push(c);
    }
    if (!list.length) parts.push(el("p", "rail-none", `No effect matches “${query.trim()}”.`));
    grid.replaceChildren(...parts);
    grid.scrollTop = 0;
    pick(cards.find((x) => x.d.id === picked?.id)?.d ?? cards.find((x) => !x.reason)?.d ?? null);
  }
  function pick(d) {
    picked = d;
    for (const x of cards) {
      const on = x.d === d;
      x.c.setAttribute("aria-selected", String(on));
      x.c.tabIndex = on ? 0 : -1;
      if (on) x.c.scrollIntoView({ block: "nearest" });
    }
    if (d) input.setAttribute("aria-activedescendant", `fx-${d.id}`); else input.removeAttribute("aria-activedescendant");
    const reason = cards.find((x) => x.d === d)?.reason ?? null;
    go.disabled = !d || reason !== null;
    go.textContent = d ? `${use} ${effectName(d.name)}` : use;
    why.textContent = reason && d.id !== current ? reason : d && modelledOn(d.name) ? `Modelled on ${modelledOn(d.name)}` : "Changing effects reaches the pedal when you save.";
  }
  function take() {
    if (go.disabled) return;
    const d = picked;
    close(false);
    onUse(d);
  }
  function step(key) {
    const i = cards.findIndex((x) => x.d === picked);
    if (i < 0) return;
    if (key === "ArrowLeft" || key === "ArrowRight") { const n = cards[i + (key === "ArrowRight" ? 1 : -1)]; if (n) pick(n.d); return; }
    const down = key === "ArrowDown", here = cards[i].c.getBoundingClientRect();
    const other = cards.map((x) => [x, x.c.getBoundingClientRect()]).filter(([, r]) => (down ? r.top > here.top + 1 : r.top < here.top - 1));
    if (!other.length) return;
    const top = down ? Math.min(...other.map(([, r]) => r.top)) : Math.max(...other.map(([, r]) => r.top));
    pick(other.filter(([, r]) => Math.abs(r.top - top) < 2).sort((a, b) => Math.abs(a[1].left - here.left) - Math.abs(b[1].left - here.left))[0][0].d);
  }
  scrim.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === "Tab") {
      const stops = [...box.querySelectorAll("input, button:not(:disabled), [tabindex='0']")].filter((x) => x.tabIndex >= 0), end = e.shiftKey ? stops[0] : stops.at(-1);
      if (document.activeElement === end) { e.preventDefault(); (e.shiftKey ? stops.at(-1) : stops[0]).focus(); }
      return;
    }
    const arrow = /^Arrow/.test(e.key);
    if (e.target.closest(".cats")) {
      const by = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (!by) return;
      e.preventDefault();
      cat = CATS[(CATS.indexOf(cat) + by + CATS.length) % CATS.length];
      draw();
      cats.querySelector('[aria-checked="true"]').focus();
      return;
    }
    const inGrid = Boolean(e.target.closest(".fxgrid"));
    if (e.target !== input && !inGrid) return;
    if (e.key === "Enter" || (e.key === " " && inGrid)) { e.preventDefault(); if (!e.repeat) take(); return; }
    if (!arrow || (e.target === input && input.value && /Left|Right/.test(e.key))) return;
    e.preventDefault();
    step(e.key);
    if (inGrid) cards.find((x) => x.d === picked)?.c.focus({ preventScroll: true });
  });
  scrim.addEventListener("pointerdown", (e) => { if (e.target === scrim) { e.preventDefault(); close(); } });
  input.addEventListener("input", () => { query = input.value; if (query.trim()) cat = "All"; draw(); });

  const app = document.querySelector(".app");
  function close(cancelled = true) {
    if (!scrim.isConnected) return;
    scrim.remove();
    app.inert = false;
    if (cancelled) onClose?.();
  }
  closePicker();
  document.body.append(scrim);
  app.inert = true;
  draw();
  input.focus();
}
// the pedal went away: the overlay goes too
export function closePicker() {
  if (!$("effect-picker")) return;
  $("effect-picker").remove();
  document.querySelector(".app").inert = false;
}
