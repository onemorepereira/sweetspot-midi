// The MS-50G+'s patch list (docs/ux AC16, AC17; approved r2-zoom.png): search, all or by kind or favourites, a colour for
// each effect in a patch. A click plays the patch; ↑↓ move, Enter plays.
import { $, button, el } from "../hx/dom.js";
import { searchIcon } from "../hx/art.js";
import { openMenu, refreshMenu } from "../menu.js";
import { effectName, modelledOn } from "../names.js";
import { CATS, kindKey, kindName } from "./kinds.js";

const num = (slot) => String(slot + 1).padStart(2, "0");
const VIEWS = [["all", "All"], ["kind", "By kind"], ["fav", "Favourites"]];

// what a row is found by: its number, name, effects, what they are modelled on, and their kinds
export function matches(row, query, effectNames) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (/^\d+$/.test(q)) return num(row.slot).startsWith(q.padStart(Math.min(2, q.length), "0")) || String(row.slot + 1) === q || row.name.toLowerCase().includes(q);
  const fx = (row.chain?.fx ?? []).flatMap(([, id, cat]) => { const n = effectNames.get(id) ?? ""; return [n, effectName(n), modelledOn(n) ?? "", cat, kindName(cat)]; });
  return [row.name, ...fx].some((t) => t.toLowerCase().includes(q));
}

// ctx: {getState, effectNames: Map(id -> name), prefs(), play(slot), items(slot) -> menu items, openSlot() -> the patch on the board}
export function createList(ctx) {
  let view = "all", query = "", key = null, held = false, scrolled = null, st = null;
  const opened = new Set();
  const rows = $("rows"), input = $("rail-search");
  $("rail-find").prepend(searchIcon());
  const tabs = $("list-tabs");
  tabs.append(...VIEWS.map(([v, text]) => {
    const b = button(text, null, () => setView(v));
    b.setAttribute("role", "radio");
    b.dataset.view = v;
    return b;
  }));
  tabs.addEventListener("keydown", (e) => {
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!by) return;
    e.preventDefault();
    setView(VIEWS[(VIEWS.findIndex(([v]) => v === view) + by + VIEWS.length) % VIEWS.length][0]);
    tabs.querySelector('[aria-checked="true"]').focus();
  });
  function setView(v) { view = v; showView(); draw(); }
  function showView() { for (const b of tabs.children) { const on = b.dataset.view === view; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; } }
  showView();

  input.addEventListener("input", () => { query = input.value; draw(); });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const all = [...rows.querySelectorAll(".play")].filter((b) => b.offsetParent);
    if (e.key === "Escape" && query) { e.preventDefault(); input.value = query = ""; draw(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); all[0]?.focus(); }
    else if (e.key === "Enter" && query.trim()) { e.preventDefault(); if (!e.repeat) all[0]?.click(); }
  });
  rows.addEventListener("keydown", (e) => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!by || !e.target.classList.contains("play")) return;
    e.preventDefault();
    const all = [...rows.querySelectorAll(".play")].filter((b) => b.offsetParent);
    all[all.indexOf(e.target) + by]?.focus();
  });
  // a row replaced between press and release would lose the click
  rows.addEventListener("pointerdown", (e) => { if (e.button === 0) held = true; });
  for (const up of ["pointerup", "pointercancel"]) window.addEventListener(up, () => { if (held) { held = false; setTimeout(draw, 0); } });

  function row(r) {
    const li = el("li", "row"), here = r.slot === ctx.openSlot(), live = r.slot === st.selected, fav = ctx.prefs()?.isFavourite(r.slot);
    li.classList.toggle("sel", here); li.classList.toggle("live", live); li.classList.toggle("empty", r.empty); li.classList.toggle("bad", r.state !== "ok");
    li.dataset.slot = String(r.slot);
    const play = button(null, "play", () => ctx.play(r.slot));
    const kinds = [...new Set((r.chain?.fx ?? []).map(([, , cat]) => cat))];
    const marks = el("span", "marks");
    marks.append(...(r.chain?.fx ?? []).map(([, , cat]) => el("span", `mark cat-${kindKey(cat)}`)));
    play.append(el("span", "num", num(r.slot)), el("span", "nm", r.name));
    if (fav) { const s = el("span", "fav", "★"); s.setAttribute("aria-hidden", "true"); play.append(s); }
    play.append(marks);
    play.title = [`${num(r.slot)} ${r.name}`, kinds.map(kindName).join(", ")].filter(Boolean).join(": ");
    play.setAttribute("aria-label", `${num(r.slot)} ${r.name}${live ? ", playing" : ""}${fav ? ", favourite" : ""}${kinds.length ? `. ${kinds.map(kindName).join(", ")}` : ""}`);
    play.setAttribute("aria-current", live ? "true" : "false");
    const more = button("⋯", "more", () => openMenu(() => rows.querySelector(`.row[data-slot="${r.slot}"] .more`), () => ctx.items(r.slot)));
    more.setAttribute("aria-label", `Actions for patch ${num(r.slot)}`);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    li.append(play, more);
    return li;
  }

  function draw() {
    if (!st || held) return;
    const favs = ctx.prefs()?.favourites ?? [];
    const now = JSON.stringify([st.library, st.selected, ctx.openSlot(), view, query, favs]);
    refreshMenu();
    if (now === key) return;
    key = now;
    const a = document.activeElement, fr = rows.contains(a) ? a.closest(".row, .rgroup") : null;
    const back = fr ? [fr.dataset.slot, fr.dataset.kind, a.classList.contains("more") ? ".more" : a.classList.contains("play") ? ".play" : "summary"] : null;
    const top = rows.scrollTop;
    const found = st.library.filter((r) => matches(r, query, ctx.effectNames));
    const list = (rs) => { const ul = el("ul", "rows"); ul.append(...rs.map(row)); return ul; };
    let parts;
    if (view === "kind") {
      parts = CATS.slice(1).map((c) => [c, found.filter((r) => (r.chain?.fx ?? []).some(([, , k]) => k === c))]).filter(([, rs]) => rs.length).map(([c, rs]) => {
        const d = el("details", `rgroup cat-${kindKey(c)}`), s = el("summary");
        d.dataset.kind = c;
        d.open = Boolean(query.trim()) || opened.has(c);
        s.append(el("span", "mark"), el("span", null, kindName(c)), el("span", "count", String(rs.length)));
        s.title = kindName(c);
        s.addEventListener("click", () => { if (!query.trim()) { if (d.open) opened.delete(c); else opened.add(c); } });
        d.append(s, list(rs));
        return d;
      });
    } else {
      const rs = view === "fav" ? found.filter((r) => favs.includes(r.slot)) : found;
      parts = rs.length ? [list(rs)] : [];
    }
    if (!parts.length) {
      parts = [el("p", "rail-none", query.trim() ? `Nothing matches “${query.trim()}”.` : view === "fav" ? "No favourites yet. Open a patch and press Favourite." : "No patches.")];
    }
    rows.replaceChildren(...parts);
    rows.scrollTop = top;
    if (back) {
      const r = back[0] !== undefined ? rows.querySelector(`.row[data-slot="${back[0]}"]`) : rows.querySelector(`.rgroup[data-kind="${CSS.escape(back[1])}"]`);
      r?.querySelector(back[2])?.focus({ preventScroll: true });
    }
    refreshMenu();
    if (st.selected !== scrolled) {  // keep the playing patch in view when it changes
      scrolled = st.selected;
      rows.querySelector(`.row[data-slot="${st.selected}"]`)?.scrollIntoView({ block: "nearest" });
    }
  }
  return { render(s) { st = s; draw(); }, focusSearch() { input.focus(); input.select(); }, reset() { key = null; rows.replaceChildren(); } };
}
