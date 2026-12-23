// The HX One's preset list (docs/ux AC16, AC17, approved r2-hx.png; docs/hxone-ui spec U3, design R4, R5, R18, R31):
//   [⌕ Preset, model or original   /]   finds by preset name, number, model, original and kind
//   All | By kind | Favourites
//   010 Adriatic Delay        ✎ ● ▮     ● the pedal's current preset, ✎ unsaved changes in this app, ▮ the kind
// ↑↓ move through the presets in the order shown, wrapping, and open the one they land on in the editor; Enter on a
// row, or a double click on it, selects it on the pedal: once a press, and never while a write, backup or restore runs
// (R37). Enter in the search opens a preset in the editor and never changes the pedal (R36, owner decision 2026-12-21).
// Neither one click nor an arrow ever changes the pedal's preset.
// The order and the filter are order.js's; names are text only, through textContent.
import { $, el, button, openDialog, closeDialog, actions, n3 } from "./dom.js";
import { displayName } from "../../hxone/record.js";
import { plain, searchIcon } from "./art.js";
import { showList } from "../drawer.js";
import { persistNote } from "../backups.js";
import { UNREAD, grouped, matching, slotCategory, step } from "./order.js";

let ctx = null, api = null;
let mode = "number", query = "";  // "number" (All), "category" (By kind) or "fav"
const opened = new Map();   // category -> open or closed, as the owner left it
let shown = null;           // the last open preset scrolled into view, with the category it was in ("10 delay")
let key = null;             // what the rows show
let own = null;             // the part of it that isn't the scan's progress
let listed = [];            // the slots the rows show, in order: what the keys act on
let held = false;           // the pointer is down on the rows: they aren't rebuilt under it

// api: {open(n, {debounce}), select(n, cause), slot(), dirty(), prefs()}
export function initRail(c, a) {
  ctx = c; api = a;
  const rail = $("rail");
  rail.setAttribute("aria-label", "Presets");
  if (!$("rail-find").querySelector("svg")) $("rail-find").prepend(searchIcon());
  const fresh = (id) => { const old = $(id), n = old.cloneNode(false); old.replaceWith(n); return n; };  // without the MS-50G+ list's listeners
  const input = fresh("rail-search"), modes = fresh("list-tabs"), rows = fresh("rows");
  input.placeholder = "Preset, model or original";
  input.setAttribute("aria-label", "Search presets and models");
  input.addEventListener("input", () => { query = input.value; draw(); });
  input.addEventListener("keydown", onSearchKey);
  for (const [m, text] of MODES) {
    const b = button(text, null, () => setMode(m));
    b.setAttribute("role", "radio");
    b.dataset.mode = m;
    modes.append(b);
  }
  modes.addEventListener("keydown", (e) => {
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!by) return;
    e.preventDefault();
    setMode(MODES[(MODES.findIndex(([m]) => m === mode) + by + MODES.length) % MODES.length][0]);
    modes.querySelector('[aria-checked="true"]').focus();
  });
  rows.setAttribute("aria-label", "Presets");
  rows.addEventListener("keydown", onRowsKey);
  $("rows").addEventListener("dblclick", onRowsDouble);
  rows.addEventListener("pointerdown", (e) => { if (e.button === 0) held = true; });  // a right click's release may never come
  for (const up of ["pointerup", "pointercancel"]) window.addEventListener(up, () => { if (held) { held = false; setTimeout(draw, 0); } });
  showMode();
}
const MODES = [["number", "All"], ["category", "By kind"], ["fav", "Favourites"]];

export function focusSearch() {
  showList(true);
  const i = $("rail-search");
  i.focus();
  i.select();
}

function setMode(m) {
  mode = m;
  showMode();
  shown = null;
  draw();
}
function showMode() {
  for (const b of $("list-tabs").children) {
    const on = b.dataset.mode === mode;
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
  }
}

const words = (model) => { const m = ctx.models.data.models[model]; return m ? `${plain(m.based_on)} ${ctx.models.data.categories.find((c) => c.key === m.category)?.label ?? ""}` : ""; };
function groups(st) {
  const found = matching(st.names ?? [], st.presets, query, words), favs = api.prefs()?.favourites ?? [];
  if (mode === "fav") { const slots = found.filter((n) => favs.includes(n)); return slots.length ? [{ key: null, slots }] : []; }
  return found.length ? grouped(found, st.presets, mode, ctx.models.data.categories.map((c) => c.key)) : [];
}

// ---------------------------------------------------------------- keys
function onRowsKey(e) {
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const at = e.target.closest(".row");
  if (e.key === "Enter" && at) { e.preventDefault(); if (!e.repeat) api.select(Number(at.dataset.slot), "Enter in the list"); return; }
  const dir = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!dir) return;
  e.preventDefault();
  move(at ? Number(at.dataset.slot) : api.slot(), dir);
}

function onSearchKey(e) {
  if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key === "Escape" && query) { e.preventDefault(); e.target.value = ""; query = ""; draw(); return; }
  if (e.key === "Enter") {  // opens the open preset if the search shows it, else the first it found; never selects (R36)
    e.preventDefault();
    if (e.repeat) return;
    const n = listed.includes(api.slot()) ? api.slot() : listed[0];
    if (n !== undefined) api.open(n);
    return;
  }
  const dir = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!dir) return;
  e.preventDefault();
  if (listed.includes(api.slot())) move(api.slot(), dir); else move(null, dir);
}

function move(from, dir) {
  const n = step(listed, from, dir);
  if (n === null) return;
  api.open(n, { debounce: true });
  rowOf(n)?.querySelector(".play").focus({ preventScroll: true });
  rowOf(n)?.scrollIntoView({ block: "nearest" });
}

// on the list, not on the rows: the first click has drawn them again
function onRowsDouble(e) {
  const at = e.target.closest(".row");
  if (!at) return;
  closeList(0);
  api.select(Number(at.dataset.slot), "Double click in the list");
}
// in a narrow window the list lies over the page: it stays for a double click's second one, which would land on a knob
let closing = null;
function closeList(ms) { clearTimeout(closing); closing = setTimeout(() => showList(false), ms); }

const rowOf = (n) => $("rows").querySelector(`.row[data-slot="${n}"]`);

// ---------------------------------------------------------------- drawing
export function renderRail(st) { draw(st); }

function draw(st) {
  st = st ?? ctx.getState();
  if (!st || !st.names || held) return;
  const rows = $("rows"), dirty = api.dirty(), open = api.slot(), favs = api.prefs()?.favourites ?? [];
  const place = open === null ? null : `${open} ${slotCategory(st.presets, open)}`;
  if (place !== null && place !== shown) opened.set(slotCategory(st.presets, open), true);  // its category opens with it
  const ui = JSON.stringify([st.names, st.current, open, [...dirty], favs, mode, query, [...opened]]);
  if (ui === own && st.scan % 8) return;  // the scan: every 8th slot
  own = ui;
  const gs = groups(st);
  const now = JSON.stringify([gs, ui, st.scan !== null]);
  if (now !== key || !rows.firstChild) {  // unchanged: the rows aren't rebuilt under the pointer
    key = now;
    listed = gs.flatMap((g) => g.slots);
    const a = document.activeElement;
    const focus = rows.contains(a) ? a.closest(".row")?.dataset.slot ?? a.closest(".rgroup")?.dataset.cat ?? null : null;
    const top = rows.scrollTop;
    const labels = new Map(ctx.models.data.categories.map((c) => [c.key, c.label]));
    const tab = gs.some((g) => g.slots.includes(open)) ? open : gs[0]?.slots[0];
    const list = (g) => { const ul = el("ul", "rows"); ul.append(...g.slots.map((n) => row(st, n, open, dirty, n === tab))); return ul; };
    rows.replaceChildren(...(gs.length ? gs.map((g) => {
      if (g.key === null) return list(g);
      const cat = g.key === UNREAD ? "unknown" : g.key;
      const d = el("details", `rgroup cat-${cat}`);
      d.dataset.cat = g.key;
      d.open = Boolean(query.trim()) || opened.get(g.key) === true;
      const s = el("summary");
      const reading = st.scan !== null;
      s.append(el("span", "mark"), el("span", "rname", g.key === UNREAD ? (reading ? "Reading…" : "Not read yet") : labels.get(g.key) ?? g.key), el("span", "count", String(g.slots.length)));
      s.addEventListener("click", () => { if (!query.trim()) opened.set(g.key, !d.open); });
      d.append(s, list(g));
      return d;
    }) : [el("p", "rail-none", query.trim() ? `No preset or model matches “${query.trim()}”.` : "No favourites yet. Open a preset and press Favourite.")]));
    rows.scrollTop = top;
    if (focus !== null) (rowOf(focus)?.querySelector(".play") ?? rows.querySelector(`.rgroup[data-cat="${focus}"] summary`))?.focus({ preventScroll: true });
  }
  if (place !== shown) {
    shown = place;
    rowOf(open)?.scrollIntoView({ block: "nearest" });
  }
}

function row(st, n, open, dirty, tabbable) {
  const name = displayName(st.names[n]);
  const li = el("li", `row${n === open ? " sel" : ""}${n === st.current ? " live" : ""}`), fav = api.prefs()?.isFavourite(n);
  li.dataset.slot = String(n);
  const play = button(null, "play", () => { closeList(300); api.open(n); });
  play.tabIndex = tabbable ? 0 : -1;  // one tab stop for the list: ↑↓ move inside it
  play.append(el("span", "num", n3(n)), el("span", "nm", name));
  const marks = el("span", "hx-marks");
  if (dirty.has(n)) { const m = el("span", "hx-dirty", "✎"); m.title = "Unsaved changes in this app"; marks.append(m); }
  if (n === st.current) { const m = el("span", "hx-cur", "●"); m.title = "On the pedal now"; marks.append(m); }
  if (fav) { const s = el("span", "fav", "★"); s.setAttribute("aria-hidden", "true"); play.append(s); }
  play.append(marks, el("span", `mark cat-${slotCategory(st.presets, n) === UNREAD ? "unknown" : slotCategory(st.presets, n)}`));
  const model = st.presets?.[n]?.model;
  play.title = model && model !== name ? `${name}: ${model}` : "";
  play.setAttribute("aria-label", `${n3(n)} ${name}${n === st.current ? ", current on the pedal" : ""}${dirty.has(n) ? ", unsaved changes" : ""}${fav ? ", favourite" : ""}`);
  if (n === open) play.setAttribute("aria-current", "true");
  li.append(play);
  return li;
}

// ---------------------------------------------------------------- Copy to… and Swap…
// a slot picker and a preview ("015 UK Wah 846 ⇄ 016 Asheville Pattrn"), then the action
export function slotDialog(kind) {
  const a = api.slot();
  if (a === null) return;
  const names = ctx.getState().names ?? [];
  const label = (n) => `${n3(n)} ${displayName(names[n] ?? "")}`;
  const sel = el("select");
  sel.setAttribute("aria-label", kind === "copy" ? "Copy to slot" : "Swap with slot");
  for (let n = 0; n < 128; n++) if (n !== a) { const o = el("option", null, label(n)); o.value = String(n); sel.append(o); }
  sel.value = String(a === 127 ? 126 : a + 1);
  const preview = el("p", "hx-preview mono");
  const show = () => { preview.textContent = `${label(a)} ${kind === "copy" ? "→" : "⇄"} ${label(Number(sel.value))}`; };
  sel.addEventListener("change", show);
  show();
  const what = kind === "copy" ? `Copy ${n3(a)} to another slot` : `Swap ${n3(a)} with another slot`;
  const note = kind === "copy" ? "The whole preset, name included, replaces the slot you pick. That slot is backed up first."
    : "The two presets change places. Both are backed up first.";
  const go = button(kind === "copy" ? "Copy" : "Swap", "btn primary", () => {
    closeDialog();
    const b = Number(sel.value);
    ctx.runWrite(kind, { a, b }, { slots: kind === "copy" ? [b] : [a, b] });
  });
  const lab = el("label", null, kind === "copy" ? "To" : "With");
  lab.append(sel);
  openDialog(el("h3", null, what), lab, preview, el("p", null, note), persistNote(null), actions(button("Cancel", "btn", closeDialog), go));
}
