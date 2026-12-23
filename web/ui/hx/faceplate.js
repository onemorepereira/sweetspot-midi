// The HX One preset editor (docs/ux AC14, AC15, approved r2-hx*.png; docs/hxone-ui spec U2, U5, U7; and the
// behaviour of docs/hxone spec AC13-AC15, AC17):
//   010 [Adriatic Delay] Rename        [Select on pedal] [Change model] [☆ Favourite] [More]     the name is edited in place
//   ┌ the faceplate, in the kind's paint ────────────────────────────────────────────────┐
//   │ (Controls | Expression and FLUX)                              Delay, 13 controls    │
//   │ [picture]        (Time)(Scale)(Feedback)(Noise)(BBD size)                           │
//   │ Based on …       …every control in the pedal's order, sized to fit the page         │
//   │ Play it now      Expression and FLUX: what they move, from where to where (range.js)│
//   │ [On/Off][Bypass]…  and how fast FLUX moves (flux.js)                                │
//   └─────────────────────────────────────────────────────────────────────────────────────┘
// Models with more than 18 controls show them in the model's named groups, all of them open.
// Edits stay in this page (a draft per preset with its undo history, history.js) until Save, one safe write of the
// values, the name, the Expression/FLUX entries and the FLUX ramps (ops.edit). A draft keeps the contents it was made on (its base):
// if the pedal's change meanwhile, the draft still shows and saves on its base, and Save asks first ("Changed on the
// pedal"). Edits made while a save runs carry over to what it wrote. A model change is its own safe write
// (ops.change_model), after a confirmation; it locks the faceplate while it runs and drops the draft. Compare shows
// the pedal's saved contents, read-only, without touching the draft.
import { stepButtons } from "../phone.js";
import { isFinger } from "../touch.js";
import { $, el, button, toast, n3, openDialog, closeDialog, actions, busyWith } from "./dom.js";
import { openMenu } from "../menu.js";
import { format, qualifiedNames, rawText } from "./format.js";
import { control } from "../controls.js";
import { fluxSection } from "./flux.js";
import { range } from "./range.js";
import { Gestures } from "../knob.js";
import { History } from "./history.js";
import { chooseModel } from "./modelbrowser.js";
import { picture, plain } from "./art.js";
import { parse, displayName, encodeName, expression, flux, fluxEditable, BOOL, INT } from "../../hxone/record.js";
import { equal } from "../../hxone/codec.js";
import { nameModelDialog } from "./settings.js";

const ROW = 7;            // two groups share a row up to this many controls each
const DEBOUNCE_MS = 250;  // moving through the rail: only the preset it rests on is read (R28)

let ctx = null;
let open = null;       // {n, live}: the preset shown and the pedal's contents of it as last read
let pending = null;    // the preset being read (or about to be)
let timer = null;      // the debounced read
let comparing = false;
let built = null;      // what the editor shows
let view = null;       // {variant, guess, about(key), refresh(), commit(), cancel()}: the controls shown
// preset -> {h: History, base: the contents its drafts are on top of, model: modelKey(base), stale: the pedal's
// contents aren't the base any more}
const histories = new Map();
const saving = new Set();     // presets a save is writing: Save and Revert wait for it
const locked = new Set();     // presets a model change is writing: read-only until it's over
let tab = "controls";         // the plate's tab: "controls" or "exp"

// a window tall enough for both of the plate's tabs: they show one under the other, without tabs
const TALL = "(min-width: 1181px) and (min-height: 1200px)";
const WIDE = "(min-width: 1700px)";  // six or seven controls fit side by side: no third row for the last one or two
let tall = null, wide = null, relayout = null;

export function initFaceplate(c) {
  ctx = c;
  tall = window.matchMedia(TALL);
  wide = window.matchMedia(WIDE);
  for (const m of [tall, wide]) m.addEventListener("change", () => relayout?.());
}

export const editorSlot = () => (pending !== null ? pending : open ? open.n : null);
// the editor shows the preset its bar acts on (false while another one is being read)
export const ready = () => open !== null && (pending === null || pending === open.n) && !locked.has(open.n);
const isDirty = (kept) => kept.h.dirty || kept.stale;
export function dirtySlots() {
  const out = new Set();
  for (const [n, kept] of histories) if (isDirty(kept)) out.add(n);
  return out;
}
const contents = ({ body, problems }) => ({ body, problems, parsed: parse(body) });
const typesOf = (parsed) => parsed.entries.map(([k]) => k).join(",");
function variantOf(parsed) {
  const v = ctx.models.variantFor(parsed.pair);
  return v && v.types.join(",") === typesOf(parsed) ? v : null;
}
const modelKey = ({ parsed }) => `${parsed.pair.join("/")}:${typesOf(parsed)}:${variantOf(parsed)?.model ?? ""}`;
// a shipped pair that is only a guess worth checking (docs/hxone-ui seed-pairs.md: medium or low confidence)
const isGuess = (pair) => ["medium", "low"].includes(ctx.models.seedConfidence(pair));
const historyOf = (n) => histories.get(n)?.h ?? null;
// what the faceplate shows under the draft: the draft's base, or (no draft, or comparing) the pedal's contents
const shown = () => (comparing ? open.live : histories.get(open.n)?.base ?? open.live);
const storedExp = (parsed, i) => { const s = expression(parsed)[i]; return [s.assigned, s.min, s.max]; };
const storedFlux = (parsed, field) => flux(parsed)[field];
function draft() { return historyOf(open.n)?.draft ?? new History().draft; }
// key: the control the change came from; a gesture is over once another one changes or is touched (R7)
function record(d, begin, key) {
  if (!histories.has(open.n)) histories.set(open.n, { h: new History(), base: open.live, model: modelKey(open.live), stale: false });
  historyOf(open.n).record(d, begin, key);
  ctx.rerender();
}
const touch = (key) => { if (open) { historyOf(open.n)?.touch(key); touched = key; ctx.touched(); } };
let touched = null;    // the control used last on this preset: what the explanation is about

// ---------------------------------------------------------------- opening
// debounce: the owner is moving through the rail; read only once it rests here for 250 ms
export function openPreset(n, { debounce = false } = {}) {
  clearTimeout(timer);
  timer = null;
  if (open === null || open.n !== n) { comparing = false; touched = null; }
  pending = n;
  ctx.rerender();
  if (debounce) timer = setTimeout(() => { timer = null; if (pending === n) read(n); }, DEBOUNCE_MS);
  else return read(n);
  return undefined;
}

async function read(n) {
  try {
    const r = await ctx.call("read", { n });
    if (pending !== n) return;
    const live = contents(r);
    if (open?.n === n) view?.commit();  // a value being typed: the controls are about to be drawn again
    if (fitsModel(n)) {
      const kept = histories.get(n);
      if (!isDirty(kept)) {
        if (!equal(kept.base.body, live.body)) histories.delete(n);
      } else if (kept.model !== modelKey(live)) {  // another model on the pedal now: the drafts don't fit it
        toast(`Preset ${n3(n)} has another model on the pedal now. Your unsaved edits to it were dropped.`, true);
        histories.delete(n);
      } else kept.stale = !equal(kept.base.body, live.body);
    }
    open = { n, live };
    built = null;
  } catch (e) {
    toast(ctx.errText(e), true);
  } finally {
    if (pending === n) pending = null;
    ctx.rerender();
  }
}

// whether preset n's drafts still belong to their model: naming its id pair (again) gives the controls new meanings
function fitsModel(n) {
  const kept = histories.get(n);
  if (!kept) return false;
  if (kept.model === modelKey(kept.base)) return true;
  if (isDirty(kept)) toast(`Preset ${n3(n)}'s model was named again. Your unsaved edits to it were dropped.`, true);
  histories.delete(n);
  return false;
}

// drop this page's draft of preset n and, if the editor shows it, read it again from the pedal
export function reload(n) {
  forget(n);
  if (open?.n === n && editorSlot() === n) openPreset(n); else ctx.rerender();
}

function forget(n) {
  histories.delete(n);
  if (open?.n === n) { comparing = false; built = null; }
}

// after a write job (Copy, Swap, restore): the undo history of what it wrote is over (R25). A draft stays in the page
// as it was; with none, the open preset is shown again, unless the owner has moved on to another one.
export function refreshIfWritten(written) {
  for (const n of written) {
    const kept = histories.get(n);
    if (!kept) continue;
    if (isDirty(kept)) { kept.h.rebase(); kept.stale = true; } else histories.delete(n);
  }
  if (!open || !written.includes(open.n)) return;
  if (editorSlot() !== open.n) open = null;  // what it held is old: read when it's opened again
  else if (dirtySlots().has(open.n)) readLive(open.n);
  else openPreset(open.n);
}

// the pedal's contents under a draft that stays as it is, for Compare
async function readLive(n) {
  try {
    const live = contents(await ctx.call("read", { n }));
    if (open?.n !== n) return;
    open.live = live;
    if (histories.has(n)) histories.get(n).stale = !equal(histories.get(n).base.body, live.body);
    if (comparing) built = null;
    ctx.rerender();
  } catch (e) {
    toast(ctx.errText(e), true);
  }
}

// ---------------------------------------------------------------- the bar's actions
export async function save() {
  if (!ready() || comparing) return;
  if (view && !view.commit()) return;  // a typed value that can't be taken: its error shows, nothing is written
  const n = open.n, kept = histories.get(n);
  if (!kept || !isDirty(kept) || saving.has(n)) return;  // a double click saves once
  const d = draft();
  if (d.name !== null) {
    try { encodeName(d.name); } catch { toast("A preset name is 1-16 characters from space to '~'.", true); return; }
  }
  const mark = kept.h.mark();
  saving.add(n);
  try {
    await ctx.runWrite("save", { n, changes: [...d.edits], name: d.name, expression: [...d.exp], flux: [...d.flux], base: kept.base.body }, {
      slots: [n], label: n3(n), onOk: (res) => saved(n, kept, mark, res),
    });
  } finally {
    saving.delete(n);
    ctx.rerender();
  }
}

// preset n was saved: its history starts over from what was written, with any edit made since on top of it
function saved(n, kept, mark, res) {
  if (histories.get(n) !== kept) return;
  const back = res.read_back?.[n];
  if (!back) {  // written and checked, but not read again: later edits stay on the old base, so their save asks first
    if (kept.h.isAt(mark)) reload(n);
    return;
  }
  const was = kept.base.parsed, now = contents(back);
  kept.h.settle(mark, (kind, i) => (kind === "name" ? was.name : kind === "edits" ? was.entries[i][1] : kind === "flux" ? storedFlux(was, i) : storedExp(was, i)));
  Object.assign(kept, { base: now, model: modelKey(now), stale: false });
  if (!kept.h.dirty && !kept.h.canUndo && !kept.h.canRedo) histories.delete(n);
  if (open?.n !== n) return;
  open.live = now;
  if (comparing) { comparing = dirtySlots().has(n); built = null; }
  else view?.refresh({ soft: true });
}

export const isSaving = () => Boolean(open) && saving.has(open.n);
export const canRevert = () => ready() && dirtySlots().has(open.n) && !saving.has(open.n);
export function revert() {
  if (!canRevert()) return;
  if (histories.get(open.n).stale) { forget(open.n); comparing = false; built = null; }  // the pedal has something newer: that is what it goes back to
  else {
    view?.cancel();  // a value being typed goes too
    historyOf(open.n).revert();
    if (comparing) { comparing = false; built = null; }  // drawn again: the controls were read only
    else view?.refresh();
  }
  ctx.rerender();
}

export const canUndo = () => ready() && !comparing && Boolean(historyOf(open.n)?.canUndo);
export const canRedo = () => ready() && !comparing && Boolean(historyOf(open.n)?.canRedo);
export function undo() { if (canUndo()) { historyOf(open.n).undo(); view?.refresh(); ctx.rerender(); } }
export function redo() { if (canRedo()) { historyOf(open.n).redo(); view?.refresh(); ctx.rerender(); } }

export const isComparing = () => comparing;
export const canCompare = () => ready() && dirtySlots().has(open.n);
export function setCompare(on) {
  comparing = Boolean(on) && canCompare();
  built = null;
  ctx.rerender();
}

// ---------------------------------------------------------------- drawing
export function renderFaceplate(st) {
  const box = $("main").querySelector(".hx-editor");
  if (!box) return;
  if (pending !== null && !(open && open.n === pending)) {  // reading another preset: what the scan knows of it
    const seen = st.presets?.[pending] ?? null;
    const key = `reading ${pending} ${seen?.model ?? ""}`;
    if (box.dataset.key !== key) { box.dataset.key = key; view?.cancel(); view = null; built = null; reading(box, st, pending, seen); }
    return;
  }
  if (!open) { view = null; built = null; box.dataset.key = ""; box.replaceChildren(el("p", "sub", "Pick a preset in the list.")); return; }
  fitsModel(open.n);
  const { parsed } = shown();
  if (view && (view.variant !== variantOf(parsed) || view.guess !== isGuess(parsed.pair))) built = null;  // named or learned since
  if (built === null || box.dataset.key !== built) {
    view?.cancel();
    built = `${open.n}:${Math.random()}`;
    box.dataset.key = built;
    build(box);
  }
  const load = box.querySelector(".hx-load");
  load.disabled = Boolean(busyWith(st)) || !ctx.canSelect();  // also while a write, backup or restore waits its turn (R37)
  load.classList.toggle("hidden", open.n === st.current);
}

// Select on pedal is disabled while it works and hidden once the pedal is on the preset: the keyboard focus it had goes
// back to it, or to the preset's head, never to the top of the page
function keepFocus(n) {
  const box = $("main").querySelector(".hx-editor"), load = box?.querySelector(".hx-load");
  if (open?.n !== n || !load || ![document.body, load].includes(document.activeElement)) return;
  (load.classList.contains("hidden") ? box.querySelector(".head") : load).focus({ preventScroll: true });
}

const metaOf = (model) => (model ? ctx.models.data.models[model] ?? null : null);
// the parameters shown, in the pedal's order: a hidden one is stored but not on the pedal's screen (U13). It keeps its
// place in the preset, and what the preset holds for it is saved back as it is
const visible = (variant) => variant.params.map((_, i) => i).filter((i) => !variant.params[i].hidden);
const labelOf = (cat) => ctx.models.data.categories.find((c) => c.key === cat)?.label ?? cat;

// what the explanation says (panel.js): the control touched last
// the same for any control on the plate, for the card beside it (hover.js)
export const aboutRoot = () => (touched === null ? null : document.querySelector(`#main .ctl[data-param="${touched}"]`));
export function aboutControl(root) { return view && root.dataset.param !== undefined ? view.about(Number(root.dataset.param)) : null; }
export function about() { return open && !comparing && touched !== null && view ? view.about(touched) : null; }

function head(n, name, { disabled = true, btns = [] } = {}) {
  const h = el("div", "head");
  h.tabIndex = -1;  // keepFocus()
  h.setAttribute("role", "group");
  h.setAttribute("aria-label", `Preset ${n3(n)}`);
  const input = el("input", "name-input");
  input.type = "text"; input.maxLength = 16; input.value = displayName(name); input.disabled = disabled;
  input.spellcheck = false; input.autocomplete = "off";
  input.setAttribute("aria-label", "Preset name");
  if (!disabled) input.title = "Click to rename";
  const rename = button("Rename", "btn ghost rename", () => { input.focus(); input.select(); });
  rename.disabled = disabled;
  const [prev, next] = stepButtons(n, () => (ctx.getState()?.names ?? []).map((_, i) => i), (to) => openPreset(to));
  h.append(prev, el("span", "num", n3(n)), input, next, rename, el("span", "spacer"), ...btns);
  return { h, input };
}

function reading(box, st, n, seen) {
  const { h } = head(n, st.names?.[n] ?? "");
  const cat = seen?.category ?? "unknown", meta = metaOf(seen?.model), body = el("div", "face-body");
  const plate = el("section", `plate face cat-${cat}`), before = box.querySelector(".plate");
  plate.classList.toggle("tall", tall.matches);
  if (before) plate.style.minHeight = `${before.offsetHeight}px`;  // the same size while it reads: the page doesn't jump
  body.append(side(seen?.model ?? "", meta ? basedOn(meta) : "", meta, cat, []), el("p", "face-wait", `Reading preset ${n3(n)}…`));
  plate.append(el("div", "face-top"), body);
  box.replaceChildren(h, plate);
}

const basedOn = (meta) => (!meta?.based_on ? "" : /^Line 6 original$/i.test(plain(meta.based_on)) ? "Line 6 original" : `Based on ${plain(meta.based_on)}`);

const guessNote = () => el("p", "guess", "Model guessed. Check it against the pedal.");

// the plate's left side: the picture, the model (when the preset isn't called that already), its original, and the live controls
function side(title, sub, meta, cat, extra, guess = false) {
  const s = el("div", "face-side"), id = el("div", "face-id");
  id.append(el("h2", "silk", title));
  if (sub) id.append(el("p", "silk-sub", sub));
  if (guess) id.append(guessNote());
  s.append(picture(meta, cat, { label: `${labelOf(cat)} artwork` }), id, ...extra);
  return s;
}
function playNow() {
  const p = el("div", "play-now");
  p.setAttribute("role", "group");
  p.setAttribute("aria-label", "Live controls");
  p.append(el("h3", null, "Play it now"), ...ctx.live.buttons(), ctx.live.exp());
  return p;
}
// [columns, rows] for a number of controls
const shape = (n) => (wide.matches && n > 10 && n <= 14 ? [Math.ceil(n / 2), 2] : tall.matches && !wide.matches && n > 10 && n <= 12 ? [4, 3] : n <= 4 ? [Math.max(n, 2), 1] : n <= 6 ? [3, 2] : n <= 8 ? [4, 2] : n <= 10 ? [5, 2] : n <= 15 ? [5, 3] : [6, Math.ceil(n / 6)]);
function setShape(box, [c, r]) {
  box.style.setProperty("--c", String(c));
  box.style.setProperty("--r", String(r));
}
function sized(nodes, [c, r]) {
  const box = el("div", "ctls"), grid = el("div", "ctl-grid");
  setShape(box, [c, r]);
  grid.append(...nodes);
  box.append(grid);
  return box;
}

function build(box) {
  const { n } = open, { parsed, problems } = shown(), variant = variantOf(parsed);
  const known = variant !== null && !problems.length, guess = known && isGuess(parsed.pair);
  const editable = known && !comparing && !locked.has(n);
  const stored = (i) => shown().parsed.entries[i][1];
  const d = draft();
  const meta = known ? metaOf(variant.model) : null;
  const cat = meta?.category ?? "unknown";
  const parts = [];
  // the number and the name (spec AC14: renamed in place)
  const load = button("Select on pedal", "btn hx-load", () => {  // ignored during a job (R37)
    ctx.select(n, "Select on pedal").catch((e) => toast(ctx.errText(e), true)).finally(() => keepFocus(n));
  });
  load.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); });  // Enter held down selects once
  // an unknown model can be changed to a known one too
  const change = !problems.length && ctx.models.verified.model_change
    ? button("Change model", "btn hx-change", (e) => chooseModel(ctx, { n, model: known ? variant.model : null, from: e.currentTarget, onUse: (m) => changeModelDialog(n, m) })) : null;
  if (change) change.disabled = comparing || locked.has(n);
  const { h, input } = head(n, !comparing && d.name !== null ? d.name : parsed.name, { disabled: !editable, btns: [load, change, ...ctx.headButtons(n)].filter(Boolean) });
  const typing = new Gestures();
  const checkName = () => input.classList.toggle("bad", !/^[\x20-\x7E]{1,16}$/.test(input.value));
  input.addEventListener("input", () => {
    const next = draft();
    next.name = input.value === shown().parsed.name ? null : input.value;
    checkName();
    titled();
    record(next, typing.begin("name", performance.now()), "name");
  });
  input.addEventListener("focus", () => touch("name"));
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } });
  parts.push(h);
  if (problems.length) parts.push(el("div", "banner bad", `This preset didn't pass Sweetspot's checks: ${problems.join("; ")}. Shown raw; it can't be saved or restored.`));

  // the controls: one cell per parameter, in the pedal's order
  const cells = new Map();
  const names = known ? qualifiedNames(variant.params.map((p) => p.ui_name), variant.params.map((p) => p.key), meta.groups ?? []) : null;
  const big = Boolean(meta?.groups?.length);
  const cell = (i) => {
    if (!known) return rawCell(i);
    const p = variant.params[i];
    const value = !comparing && d.edits.has(i) ? d.edits.get(i) : stored(i);
    const ctl = control(p, value, { flat: big, disabled: !editable, onEdit: (v, { begin }) => {
      const next = draft();
      if (v === stored(i)) next.edits.delete(i); else next.edits.set(i, v);
      ctl.mark(next.edits.has(i));
      record(next, begin, i);
    } });
    for (const on of ["focusin", "pointerdown", "explain"]) ctl.root.addEventListener(on, (e) => { if (!isFinger(e)) touch(i); });
    ctl.root.dataset.param = String(i);
    ctl.root.querySelector(".ctl-label").dataset.full = names[i];
    ctl.mark(!comparing && d.edits.has(i));
    cells.set(i, ctl);
    return ctl.root;
  };
  const ix = known ? visible(variant) : parsed.entries.map((_, i) => i), count = ix.length;
  const naming = guess || (!known && !problems.length)
    ? button("Name this model…", "plate-btn", () => nameModelDialog(ctx, parsed.pair, variant?.model)) : null;
  const title = known ? variant.model : "Unknown model";
  const sub = known ? basedOn(meta) : problems.length ? `id ${parsed.pair[0]}/${parsed.pair[1]}`
    : `Model not in Sweetspot's data (id ${parsed.pair[0]}/${parsed.pair[1]}). Parameters shown by position, read-only.`;

  // the plate: two tabs over the same picture and live controls
  const plate = el("section", `plate face cat-${cat}${big ? " big" : ""}${count > 10 ? " many" : ""}`), top = el("div", "face-top"), body = el("div", "face-body");
  plate.setAttribute("aria-label", known ? `${variant.model} controls` : "Unknown model controls");
  const tabs = el("div", "seg face-tabs"), note = el("p", "face-note");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Show");
  const panes = { controls: el("div", "face-pane"), exp: el("div", "face-pane face-exp") };
  const tabOf = [["controls", "Controls"], ["exp", "Expression and FLUX"]].map(([k, text]) => {
    const b = button(text, null, () => showTab(k));
    b.id = `tab-${k}`;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-controls", `pane-${k}`);
    panes[k].id = `pane-${k}`;
    panes[k].setAttribute("role", "tabpanel");
    panes[k].setAttribute("aria-labelledby", b.id);
    return [k, b];
  });
  const fit = () => {
    showTab();
    if (big) return;
    plate.style.setProperty("--rows", String(shape(count)[1]));
    setShape(panes.controls.querySelector(".ctls"), shape(count));
  };
  relayout = fit;
  tabs.append(...tabOf.map(([, b]) => b));
  tabs.addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    showTab(tab === "exp" ? "controls" : "exp");
    tabOf.find(([k]) => k === tab)[1].focus();
  });
  const assigned = () => ix.filter((i) => expNow(i).assigned).length;
  function showTab(k = tab) {
    tab = k;
    plate.classList.toggle("tall", tall.matches);
    tabs.classList.toggle("hidden", tall.matches);
    for (const [key, b] of tabOf) {
      b.setAttribute("aria-selected", String(key === k));
      b.tabIndex = key === k ? 0 : -1;
      panes[key].classList.toggle("hidden", !tall.matches && key !== k);
      panes[key].setAttribute("role", tall.matches ? "group" : "tabpanel");
    }
    noted();
  }
  function noted() {
    const a = assigned(), what = `${count} control${count === 1 ? "" : "s"}`;
    note.textContent = tab === "exp" && !tall.matches ? (a === 0 ? "No controls assigned" : `${a} control${a === 1 ? "" : "s"} assigned`) : `${!big ? labelOf(cat) : input.value === title ? sub || labelOf(cat) : title}, ${what}`;
  }
  const expNow = (i) => { const s = expression(shown().parsed)[i], e = comparing ? null : draft().exp.get(i); return e ? { assigned: e[0], min: e[1] ?? s.min, max: e[2] ?? s.max } : s; };
  top.append(tabs, note);
  if (big) {
    if (guess) top.append(guessNote());
    if (naming) top.append(naming);
    const live = el("div", "face-live");
    live.setAttribute("role", "group");
    live.setAttribute("aria-label", "Live controls");
    live.append(ctx.live.exp(), ...ctx.live.buttons());
    top.append(el("span", "spacer"), live);
    panes.controls.append(...grouped(meta, variant, ix, cell));
    const h2 = el("h2", "silk sr-only", title);
    body.append(h2, panes.controls, panes.exp);
  } else {
    panes.controls.append(sized(ix.map(cell), shape(count)));
    body.append(side(title, sub, meta, cat, [naming, playNow()].filter(Boolean), guess), panes.controls, panes.exp);
  }
  plate.append(top, body);
  const titled = () => { noted(); if (!big) plate.querySelector(".silk").classList.toggle("sr-only", input.value === title); };

  const xp = el("section", "xp-assign"), ramps = el("section", "xp-flux");
  xp.addEventListener("focusin", () => touch("exp"));
  panes.exp.append(xp, ramps);
  ramps.append(el("h3", null, "How fast FLUX moves"));
  const rampsKnown = fluxEditable(shown().body);
  if (!rampsKnown) ramps.append(el("p", "fx-note", "The FLUX settings aren't laid out as Sweetspot knows them. Shown read-only."));
  const edited = (field) => !comparing && draft().flux.has(field);
  const fx = fluxSection(ramps, { disabled: !editable || !rampsKnown, changed: edited, touch,
    value: (field) => (edited(field) ? draft().flux.get(field) : storedFlux(shown().parsed, field)),
    onEdit: (field, v, { begin }) => {
      const next = draft();
      if (v === storedFlux(shown().parsed, field)) next.flux.delete(field); else next.flux.set(field, v);
      record(next, begin, field);
    } });
  const badges = (i, on) => {
    const root = cells.get(i)?.root, has = root?.querySelector(".exp-tag");
    if (!root) return;
    if (on && !has) { const t = el("span", "badge exp-tag", "Exp"); t.setAttribute("aria-hidden", "true"); root.querySelector(".ctl-label").append(t); }
    if (!on && has) has.remove();
  };
  let exp = null;
  const drawExp = () => { exp = expSection(xp, { names, editable, now: expNow, changed: () => { ix.forEach((i) => badges(i, expNow(i).assigned)); noted(); } }); };
  drawExp();
  fit();
  parts.push(plate);
  box.replaceChildren(...parts);
  checkName();
  titled();
  view = { variant, guess: isGuess(parsed.pair),
    about(key) {
      const factsOf = (i) => {
        const p = variant.params[i], e = expNow(i), page = Math.floor(ix.indexOf(i) / 3) + 1, dial = cells.get(i).root.querySelector(".knob");
        return [e.assigned && p.type !== BOOL ? `Expression and FLUX move it from ${format(e.min, p)} to ${format(e.max, p)}.` : "",
          p.default === undefined || p.default === null ? "" : `Normally ${format(p.default, p)}${dial && editable ? ": double-click the knob to go back to it" : ""}.`,
          `${p.short && p.short !== p.ui_name ? `Called ${p.short}, on` : "On"} page ${page} on the pedal.`].filter(Boolean);
      };
      if (!known || typeof key !== "number") return aboutFlux(key, cat);
      const p = variant.params[key], valueOf = (i) => cells.get(i).value();
      return ctx.explain({ kind: cat, model: variant.model, p, key, value: format(valueOf(key), p), editable, title: names[key], facts: factsOf(key),
        params: ix.map((i) => ({ key: i, p: variant.params[i] })),
        apply: (set) => {  // a starting point: one undo step
          const next = draft();
          for (const c of set) { if (c.value === stored(c.key)) next.edits.delete(c.key); else next.edits.set(c.key, c.value); }
          record(next, true, "start");
          view.refresh();
        } });
    },
    // after undo, redo or a save: the draft's values, in place, so the focus and the open groups stay. soft: nothing
    // the owner is on is replaced (a save ended under their hands)
    refresh({ soft = false } = {}) {
      const now = draft();
      for (const [i, ctl] of cells) {
        ctl.set(now.edits.has(i) ? now.edits.get(i) : stored(i));
        ctl.mark(now.edits.has(i));
      }
      fx.refresh();
      const name = displayName(now.name ?? shown().parsed.name);
      if (input.value !== name) input.value = name;
      checkName();
      titled();
      if (!soft || !xp.contains(document.activeElement)) drawExp(); else exp.marks();
    },
    // take the values being typed; false: one can't be, and its field and error are in view
    commit() {
      const on = tab;
      for (const [key, take] of [["controls", () => [...cells.values()].every((c) => c.commit())], ["exp", () => exp.commit() && fx.commit()]]) {
        if (take()) continue;
        if (key !== on) { showTab(key); take(); }
        return false;
      }
      return true;
    },
    cancel() { for (const ctl of cells.values()) ctl.cancel(); fx.cancel(); },
  };
}

function rawCell(i) {
  const [kind, v] = shown().parsed.entries[i];
  const c = el("div", "ctl raw");
  c.dataset.param = String(i);
  c.append(el("span", "ctl-label", `Param ${i + 1}`), el("span", "readout", rawText(kind, v)));
  return c;
}

// a big model: its named groups, two to a row where they fit
function grouped(meta, variant, ix, cell) {
  const slotOf = new Map(ix.map((i) => [variant.params[i].key, i]));
  const groups = meta.groups.map((g) => ({ name: g.name, ix: g.keys.filter((k) => slotOf.has(k)).map((k) => slotOf.get(k)) })).filter((g) => g.ix.length);
  const listed = new Set(groups.flatMap((g) => g.ix)), rest = ix.filter((i) => !listed.has(i));
  if (rest.length) groups.push({ name: "More", ix: rest });
  const rows = [];
  for (const g of groups) {
    const last = rows.at(-1);
    if (last?.length === 1 && last[0].ix.length <= ROW && g.ix.length <= ROW) last.push(g); else rows.push([g]);
  }
  return rows.map((row) => {
    const r = el("div", "group-row");
    r.append(...row.map((g) => {
      const s = el("section", "group");
      s.setAttribute("aria-label", g.name);
      s.style.flexGrow = String(g.ix.length);
      s.append(el("h3", null, g.name), sized(g.ix.map(cell), [g.ix.length, 1]));
      return s;
    }));
    return r;
  });
}
const aboutFlux = (key, cat) => {
  const what = key === "exp" ? ["Expression and FLUX", "The pedal's Exp input and its FLUX switch sweep the same controls, from the first value to the second."]
    : /_sync$/.test(key) ? ["Time in ms or beats", "Beats follow the tempo you tap; ms stay as you set them."]
      : /_(ms|beat)$/.test(key) ? [key.startsWith("on") ? "Switching on" : "Switching off", "How long FLUX takes to move the controls."]
        : /_curve$/.test(key) ? ["Curve", "Slow starts gently and speeds up. Fast moves at once and eases in."] : null;
  return what && { at: key, title: what[0], of: "Expression and FLUX", value: "", kind: cat, text: { what: what[1] } };
};

// ---------------------------------------------------------------- change model (spec AC15)
function changeModelDialog(n, model) {
  const dirty = dirtySlots().has(n);
  const go = button("Change model", "btn primary", async () => {
    closeDialog();
    const lock = (on) => { if (on) locked.add(n); else locked.delete(n); if (open?.n === n) built = null; ctx.rerender(); };
    const base = open.live.body;
    lock(true);  // an edit is a parameter's position: made on the old model, it would mean nothing on the new one
    try {
      await ctx.runWrite("change_model", { n, model, base }, {
        slots: [n], label: `${n3(n)} to ${model}`,
        onOk: (res) => {
          const back = res.read_back?.[n];
          if (!back) { reload(n); return; }
          forget(n);
          if (open?.n === n) open.live = contents(back);
        },
      });
    } finally {
      lock(false);
    }
  });
  openDialog(el("h3", null, "Change model"),
    el("p", null, `Change ${n3(n)} to ${model}? Its parameters and FLUX settings go to their defaults; the name is kept.`),
    ...(dirty ? [el("p", "sub", "Your unsaved edits to this preset are dropped.")] : []),
    el("p", "sub", "The preset is backed up first."),
    actions(button("Cancel", "btn", closeDialog), go));
}

// ---------------------------------------------------------------- Expression and FLUX (spec AC17)
// The stored entries with this page's draft on top. Number parameters are editable, in their display units (R26); a
// switch's assignment is shown as stored (no write to one has been tried on a pedal). now(i) is an entry as shown now.
// Returns {marks(), commit()}
function expSection(sec, { names, editable, now, changed }) {
  const { parsed } = shown(), variant = variantOf(parsed), ranges = new Map();
  sec.replaceChildren(el("h3", null, "What it moves"));
  changed();
  const done = { marks: () => { for (const r of sec.querySelectorAll(".hx-xp-row")) r.classList.toggle("changed", !comparing && draft().exp.has(Number(r.dataset.param))); },
    commit: () => [...ranges.values()].every((r) => r.commit()) };
  if (!ctx.models.verified.expression) {
    sec.append(el("p", "hx-expr", "Not verified on your pedal yet. Shown after the test write."));
    return done;
  }
  const params = names ? variant.params : null;  // null: no metadata, or a damaged body shown raw
  const change = (i, entry, begin, redraw) => {
    const s0 = expression(shown().parsed)[i];  // read when it's needed: a save gives the draft a new base
    const same = entry[0] === s0.assigned && (!entry[0] || (entry[1] === s0.min && entry[2] === s0.max));
    const next = draft();
    if (same) next.exp.delete(i); else next.exp.set(i, entry);
    record(next, begin, redraw ? "exp" : `exp ${i}`);
    if (redraw) view.refresh(); else { done.marks(); changed(); }
  };
  const rows = [];
  parsed.entries.forEach((_, i) => {
    const e = now(i), p = params ? params[i] : null;
    if (!e.assigned || p?.hidden) return;  // a hidden parameter's assignment is kept, not shown
    const row = el("div", "hx-xp-row"), name = p ? names[i] : `Param ${i + 1}`;
    row.dataset.param = String(i);
    row.append(el("span", "hx-pn", name));
    if (p && p.type !== BOOL) {
      const r = range(p, [e.min, e.max], { name, disabled: !editable, onEdit: ([lo, hi], { begin }) => change(i, [true, lo, hi], begin, false) });
      ranges.set(i, r);
      row.append(r.root);
    } else {
      const v = el("span", "hx-xp-raw");
      v.append(...[e.min, e.max].map((x) => el("span", "hx-pv", p ? format(x, p) : rawText(parsed.entries[i][0], x))));
      row.append(v);
    }
    if (editable && p && p.type !== BOOL) {
      const x = button("✕", "xp-drop", () => { change(i, [false, null, null], true, true); $("main").querySelector(".xp-add")?.focus(); });
      x.setAttribute("aria-label", `Unassign ${name}`);
      row.append(x);
    }
    rows.push(row);
  });
  sec.append(el("p", "hx-expr", rows.length ? "Heel down gives the first value, toe down the second. FLUX sweeps the same way." : "Nothing yet. Assign a control, and Exp or FLUX sweeps it between two values."), ...rows);
  const free = editable && params ? params.map((p, i) => [p, i]).filter(([p, i]) => p.type !== BOOL && !p.hidden && !now(i).assigned) : [];
  if (free.length) {
    const add = button("+ Assign a control", "plate-btn xp-add", () => openMenu(() => $("main").querySelector(".xp-add"), () => free.map(([p, i]) => ({
      text: names[i], run: () => {  // the whole range to start with
        change(i, [true, p.min, p.max], true, true);
        sec.querySelector(`.hx-xp-row[data-param="${i}"] .xr-thumb`)?.focus();
      } }))));
    add.setAttribute("aria-haspopup", "menu");
    add.setAttribute("aria-expanded", "false");
    sec.append(add);
  }
  done.marks();
  return done;
}
