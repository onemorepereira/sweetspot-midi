// Sweetspot browser app: the MS-50G+'s page (docs/ux), and what both pedals' pages stand on: the engine, the connection
// (connect.js) and the pick between two pedals. DOM is built with textContent only (patch names are untrusted). Messages are
// shown by template id with their browser text (messages.js).
// The playing patch is live: zoom/live.js sends its changes. A change of its effects or name makes it a draft: editor.js.
import { afterRestore, change, choose, confirmDiscard, connectionLost, defaults, draftEffects, draftUndo, draftView, editorDirty, editorOpen, editorSlot, initEditor,
  leaveDraft, newPatch, openEditor, applyToDraft, render as renderDraft, saveLive, startDraft } from "./editor.js";
import { autoSaveText, closeSettings, initSettings, renderSettings } from "./settings.js";
import { loadMessages, render as renderText } from "./messages.js";
import { initConnect, connectScreen, connectRender } from "./connect.js";
import { initBackups, renderBackups, openBackups, closeBackups, exportBackup, ensurePersist, persistNote } from "./backups.js";
import { initArchive, usePrefs } from "./archive.js";
import { startEngine } from "../engine/browser.js";
import { effect_catalog } from "../engine/state.js";
import { takeLock, DEVICE_LABELS } from "../engine/midi.js";
import { connectedShort, helpLink } from "./hx/dom.js";
import { mountHx, confirmLeave, leave } from "./hx/app.js";
import { closeMenu, closeMenuIn, openMenu } from "./menu.js";
import { controlName, effectName, valueText } from "./names.js";
import { explain, startingPoints } from "./explain.js";
import { createPanel } from "./panel.js";
import { choices } from "./choices.js";
import { createHover } from "./hover.js";
import { openPrefs } from "./prefs.js";
import { folded, onTap, openBuzz, stepButtons } from "./phone.js";
import { adjusterOf } from "./knob.js";
import { buzz, feel, isFinger, isPhone, stayAwake } from "./touch.js";
import { createStage, editSets } from "./stage.js";
import { buildBoard, focusKey, focusOn } from "./zoom/board.js";
import { createBar } from "./bar.js";
import { showList } from "./drawer.js";
import { shownValue } from "./zoom/controls.js";
import { kindKey, kindName } from "./zoom/kinds.js";
import { createList } from "./zoom/list.js";
import { createLive } from "./zoom/live.js";

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}
function button(text, cls, onClick) {
  const b = el("button", cls, text);
  b.type = "button";
  if (onClick) b.addEventListener("click", onClick);
  return b;
}
// A patch memory as the pedal's screen numbers it: slot 0-99 shows as 01-100 (internally slots stay 0-99).
const num = (slot) => String(slot + 1).padStart(2, "0");
const NAME_OK = /^[A-Za-z0-9 !%&'+,\-.=_]*$/;

// ---------------------------------------------------------------- the engine
// the operations an AC16 job record covers: the page asks before closing while one runs (beforeunload)
const JOB_OPS = ["run_write", "run_restore", "run_switch_write"];
let app = null;   // {engine, midi, storage, choose, permission} once started
let S = null;     // latest state from the engine
let jobsRunning = 0;
let backingUp = 0;  // full backups on their way: they read every patch, so none may be played meanwhile (ADR-X7)

// The engine's texts are Python's; the owner sees each one's browser text (spec AC7, AC9)
const TEXT_KEYS = new Set(["message", "warnings", "error", "text", "line", "why_untrusted", "reason"]);
function renderDeep(v, key = null) {
  if (typeof v === "string") return key !== null && TEXT_KEYS.has(key) ? renderText(v) : v;
  if (Array.isArray(v)) return v.map((x) => renderDeep(x, key === "warnings" ? key : null));
  if (v && typeof v === "object" && !(v instanceof Blob) && !(v instanceof Uint8Array)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = k === "library" ? x.map((r) => (r && r.error ? { ...r, error: renderText(r.error) } : r)) : renderDeep(x, k);
    return out;
  }
  return v;
}

function call(op, args = {}) {
  if (!app) return Promise.reject({ kind: "notfound", error: "Not connected to the pedal yet." });
  const job = JOB_OPS.includes(op);
  if (job) jobsRunning += 1;
  if (op === "backup") backingUp += 1;
  const awake = () => stayAwake("job", jobsRunning > 0 || backingUp > 0);
  awake();
  return app.engine.submit(op, args).then((r) => renderDeep(r), (e) => {
    throw { kind: e && e.kind ? e.kind : "internal", error: renderText(e && e.message ? e.message : String(e)) };
  }).finally(() => {
    if (op === "backup") backingUp -= 1;
    if (job) jobsRunning -= 1;
    awake();
    if (!job) return;
    if (jobsRunning === 0 && S) render(S);  // the interrupted-job actions come back once no job runs
  });
}

// docs/hxone ADR-H2: the device this page drives. With the HX One mounted, its own UI (ui/hx/) draws
// the page and the MS-50G+ engine's pushes are not drawn.
let mounted = "ms50g";
function onMessage(m) {
  if (mounted === "hxone") return undefined;
  if (m.type === "state") return render(renderDeep(m));
  if (m.type === "log") return logLine(renderText(m.line));
  if (m.type === "warning") { logLine(`warning: ${renderText(m.text)}`); return toast(renderText(m.text), true); }
  if (m.type === "refusal") return refusalLine(m);
}

let leaving = false;  // the user has agreed to lose them
// spec AC16: while a write, restore, switch-away write or restore runs, leaving the page asks first
window.addEventListener("beforeunload", (e) => {
  if (mounted === "hxone") return;  // its own page asks
  // or while the page holds edits the pedal isn't playing (docs/ux AC13)
  if (jobsRunning > 0 || (S && JOB_OPS.includes(S.busy_with)) || (!leaving && (editorDirty() || live.edits.pageOnly))) { e.preventDefault(); e.returnValue = ""; }
});

// ---------------------------------------------------------------- toasts
function toast(text, bad = false, ms = bad ? 8000 : 4000) {
  const t = el("div", "toast" + (bad ? " bad" : ""), text);
  $("toasts").append(t);
  if (bad) buzz("fail");
  setTimeout(() => t.remove(), ms);
}
const errText = (e) => (e && e.error) || String(e);

// ---------------------------------------------------------------- whole-page states
const SCREENS = {
  not_found: ["Pedal not found", "Plug in the MS-50G+ by USB. It appears as a MIDI device named like ZOOM MS Plus.", null],
  no_pedal: ["Pedal not found", "Plug in your pedal by USB. The MS-50G+ shows up as ZOOM MS Plus, the HX One as HX One.", null],  // before one was seen
  busy: ["The pedal is in use", "The pedal is in use by another program. Close Sweetspot, Zoom's software or other MIDI apps, then press Retry.", "Retry"],
};
// a whole-page state screen: {title, text, actions: [button], extra: [nodes]}
// stay: the pedal may come back by itself, so the stage view waits for it (ADR-X7)
// help: the anchor of its answer in help.html. kind: the light
function stateScreen({ title, text, actions: btns = [], extra = [], stay = false, help = null, kind = "bad" }) {
  setStatus(kind, title);
  for (const id of ["rail", "tempo", "btn-tap", "btn-tuner", "btn-stage", "btn-list"]) $(id).classList.add("hidden");
  document.body.classList.add("solo");
  showTuner(false);
  live.gone();
  asked = null;
  if (stay) stage.gone(title, text); else stage.close();
  panel.toggle(false, false);
  bar.hide();
  renderSettings(null); // whole-page states: no drawer
  $("banners").replaceChildren();
  bannersKey = null;
  $("notice").replaceChildren();
  const box = el("div", "state-screen");
  box.append(el("h2", null, title));
  if (text) box.append(el("p", null, text));
  box.append(...extra, ...btns, ...(help ? [helpLink(help)] : []));
  if (editorOpen()) {  // the editor stays on screen with its own notice; this state goes above it
    connectionLost();
    drawn = null;  // drawn again with a way on once the pedal is back
    $("banners").replaceChildren(box);
    return;
  }
  $("main").replaceChildren(box);
  drawn = null;
  const first = box.querySelector("button, input");
  if (first && !box.contains(document.activeElement)) first.focus({ preventScroll: true });
}
function screen(kind) {
  const [title, text, action] = SCREENS[kind === "not_found" && !zoomName ? "no_pedal" : kind];
  const extra = [];
  if (kind === "not_found" && S && S.ports_seen && S.ports_seen.length) {
    extra.push(el("p", null, "MIDI ports this browser lists:"));
    for (const p of S.ports_seen) extra.push(el("code", null, p));
  }
  if (kind === "not_found") extra.push(el("p", "sub", "Sweetspot connects by itself when the pedal appears."));
  stateScreen({ title, text, extra, stay: kind === "not_found", help: kind === "busy" ? "in-use" : "not-found", actions: action ? [button(action, "btn primary", () => { call("connect").catch(() => {}); })] : [] });
}
// kind: ok, wait, bad, or idle (the first page: nothing to report)
function setStatus(kind, text) {
  $("status-led").className = "led" + (kind === "idle" ? " hidden" : kind === "ok" ? " ok" : kind === "wait" ? " pulse" : " bad");
  $("status-text").textContent = text;
  $("status-short").replaceChildren(...(kind === "ok" ? connectedShort(S.firmware) : [text]));
  $("status").title = text;
  if (kind === "ok") $("status").dataset.firmware = S.firmware; else delete $("status").dataset.firmware;
}

// ---------------------------------------------------------------- render
const storeOk = () => S && S.store && S.store.status === "ok" && !S.store.waiting;
const writesAllowed = () => S && S.model_supported && (S.firmware_tested || S.allow_untested_firmware) && storeOk();
let wasConnected = false;
let zoomName = null;  // what the top bar calls the Zoom, once one is known: plugged in, in use or connected
let zoomSeen = false;  // an MS-50G+ was connected on this page: unplugging it never hands the page to the HX One

function render(st) {
  if (mounted === "hxone") return;  // the HX One UI draws the page (ADR-H2)
  S = st;
  renderBackups(st);
  renderLog(st);
  if (connectRender(st)) { wasConnected = false; closeMenu(); return; }  // connect.js shows its own state
  if (["connected", "busy", "choose"].includes(st.status)) nameZoom(st.status === "connected" && !st.model_supported ? "Zoom pedal" : "MS-50G+");
  if (st.status !== "connected") {
    wasConnected = false;
    closeMenu();
    if (st.status === "choose") return connectScreen("choose", st);
    return screen(st.status === "busy" ? "busy" : "not_found");
  }
  zoomSeen = true;
  if (!wasConnected) { wasConnected = true; showAppsNotice(); if (panelWanted()) panel.toggle(true, false); }  // spec AC12: once per connect
  setStatus("ok", `${st.model} · firmware ${st.firmware} · Connected`);
  document.body.classList.remove("solo");
  $("rail").classList.remove("hidden");
  $("btn-list").classList.remove("hidden");
  for (const id of ["tempo", "btn-tap"]) $(id).classList.toggle("hidden", !st.patch || !!st.patch.error);
  $("btn-tuner").classList.toggle("hidden", !st.model_supported);
  $("btn-stage").classList.toggle("hidden", !st.model_supported);
  renderBanners(st);
  draw(st);
  renderSettings(st);
  if (st.last_result && !resultShown && !dismissing && !dlg.open && jobsRunning === 0) showResult(st.last_result);
}

// ---------------------------------------------------------------- the page of a connected pedal
let drawn = null;     // what #main shows: "draft", or a key of the live board
let locked = false;   // the live board is drawn read only (comparing)
let lastTouched = null;   // the control the explanation is about: "<position on the board>:<no>" or "tempo"
let catalog = [], names = new Map();
let prefs = null;

const live = createLive({ call, toast, errText: (e) => errText(e), getState: () => S, changed: () => changed(), lockBoard: () => { locked = live.edits.compare !== null; drawn = null; draw(S); },
  firstEdit() { if (!firstEditSaid) { firstEditSaid = true; toast(autoSaveText(S)); } } });
let firstEditSaid = false;
const catalogOf = (id) => catalog.find((d) => d.id === id);
// the playing patch's effects as the board takes them; `index` is the pedal's own position
const liveEffects = () => (S?.patch && !S.patch.error ? S.patch.effects : []).map((fx) => ({ index: fx.index, id: fx.id, name: fx.name, category: fx.category, on: fx.enabled, known: fx.known,
  params: fx.params.map((p) => ({ ...p, default: catalogOf(fx.id)?.params[p.no - 2]?.default })),
  note: fx.known ? null : "Sweetspot doesn't know this effect: its values are shown as they are and can't be changed here." }));

function draw(st) {
  if (!asking && st.loads !== null) asked = null;
  st = live.steady(st);
  S = st;
  const board = live.update(st);
  if (board) { locked = false; lastTouched = null; }
  drawTempoState(st);
  if (editorOpen()) { if (drawn !== "draft") { drawn = "draft"; renderDraft(); } }
  else drawLive(st, board);
  list?.render(st);
  stage.back();
  changed();
}

function drawLive(st, board) {
  const p = st.patch, main = $("main");
  const key = JSON.stringify(!p || p.error ? ["error", st.selected, p && p.error] : [st.selected, p.name, p.effects.map((e) => [e.index, e.id]), st.model_supported, writesAllowed(), locked]);
  if (key !== drawn || board) {
    const focus = focusKey();
    closeMenuIn("#main");
    drawn = key;
    live.clear();
    if (!p || p.error) { main.replaceChildren(head(st.selected, null), el("div", "state-screen", p && p.error ? p.error : "Can't show this pedal's patches.")); registerTempo(st); return; }
    main.replaceChildren(head(st.selected, null), liveBoard(st));
    registerTempo(st);
    focusOn(focus);
  }
  if (!p || p.error) return;
  live.applyState("tempo", p.tempo);
  for (const fx of p.effects) {
    live.applyState(`${fx.index}:0`, fx.enabled ? 1 : 0);
    for (const prm of fx.params) live.applyState(`${fx.index}:${prm.no}`, prm.value);
  }
}

let liveFx = [];  // the effects on the live board, by position
function liveBoard(st) {
  liveFx = liveEffects();
  const at = (i) => liveFx[i].index, end = () => Math.max(-1, ...liveFx.map((f) => f.index)) + 1, ids = () => liveFx.map((f) => f.id);
  const on = {
    power: (i, v) => live.edit(`${at(i)}:0`, v, true),
    edit: (i, no, v, begin) => live.edit(`${at(i)}:${no}`, v, begin),
    release: (i, no) => live.letGo(`${at(i)}:${no}`),
    touch: (i, no) => touch(`${i}:${no}`),
    add: (i) => choose({ ids: ids(), back: "add", onUse: (d) => startDraft(change.put(i < liveFx.length ? at(i) : end(), d), `${i}:more`) }),
    change: (i) => choose({ ids: ids().filter((_, k) => k !== i), replaced: liveFx[i].id, back: `${i}:more`, onUse: (d) => startDraft(change.swap(at(i), d), `${i}:more`) }),
    move: (from, to) => startDraft(change.move(at(from), at(to)), `${to}:more`),
    remove: (i) => startDraft(change.remove(at(i)), liveFx.length > 1 ? `${Math.min(i, liveFx.length - 2)}:more` : "add"),
    reset: (i) => live.apply(defaults(catalogOf(liveFx[i].id)).values.map((value, k) => ({ key: `${at(i)}:${k + 2}`, value }))),
  };
  const b = buildBoard(liveFx, on, { locked: locked || !st.model_supported, structure: writesAllowed() });
  liveFx.forEach((fx, i) => {
    live.register(`${fx.index}:0`, b.power.get(i), { slot: st.selected, effect: fx.index, id: fx.id, no: 0 }, fx.on ? 1 : 0);
    for (const prm of fx.params) live.register(`${fx.index}:${prm.no}`, b.controls.get(`${i}:${prm.no}`), { slot: st.selected, effect: fx.index, id: fx.id, no: prm.no }, prm.value);
  });
  return b.node;
}

// the title row: number, name (or the draft's name field), and what can be done with the whole patch
function head(slot, nameNode) {
  const h = el("div", "head"), row = S.library[slot] ?? {}, name = S.patch && slot === S.selected && !S.patch.error ? S.patch.name : row.name ?? "";
  h.append(el("span", "num", num(slot)), nameNode ?? el("h1", null, name));
  if (!nameNode) h.lastChild.title = name;  // a long one is cut
  if (!nameNode) { const [prev, next] = stepButtons(slot, () => stageCtx.items().map((it) => it.n), play); h.prepend(prev); h.append(next); }
  if (!nameNode) {
    const rename = button("Rename", "btn ghost", () => startDraft(() => {}, "name"));
    rename.disabled = !writesAllowed();
    rename.dataset.f = "rename";
    h.append(rename);
  }
  h.append(el("span", "spacer"));
  const fav = button("", "btn ghost star", () => { prefs.toggleFavourite(slot); showFav(); });
  const showFav = () => { const on = Boolean(prefs?.isFavourite(slot)); fav.replaceChildren(on ? "★" : "☆", el("span", "wide", " Favourite")); fav.setAttribute("aria-pressed", String(on)); };
  fav.setAttribute("aria-label", "Favourite");
  fav.dataset.f = "fav";
  showFav();
  const more = button("More", "btn ghost", () => openMenu(() => document.querySelector("#main .head .head-more"), () => patchItems(slot, true)));
  more.classList.add("head-more");
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  more.dataset.f = "more";
  h.append(fav, more);
  return h;
}

// what can be done with a patch: a row's ⋯, and More for the one on the page
function patchItems(slot, here = false) {
  const r = S.library[slot], playing = slot === S.selected, can = writesAllowed(), ok = r.state === "ok", left = here ? [...folded(), ...bar.left()] : [], items = left.length ? [...left, null] : [];
  if (!here && !playing) items.push({ text: "Play this patch", run: () => play(slot), disabled: !S.model_supported });
  if (!here && !playing) items.push(r.empty ? { text: "New patch…", run: () => newPatch(slot), disabled: !can } : { text: "Edit patch without playing it…", run: () => openEditor(slot), disabled: !ok || !can });
  if (!r.empty) {
    if (!here) items.push({ text: `Rename “${r.name}”…`, run: () => (playing ? startDraft(() => {}, "name") : renameDialog(slot)), disabled: !ok || !can });
    items.push({ text: "Copy to…", run: () => copyDialog(slot), disabled: !ok || !can });
  }
  items.push({ text: "Load a patch file here…", run: () => loadDialog(slot), disabled: playing || r.state === "unreadable" || !can });
  if (prefs && !here) items.push({ text: "Favourite", checked: prefs.isFavourite(slot), run: () => { prefs.toggleFavourite(slot); changed(); } });
  if (prefs) items.push({ text: prefs.active ? `Add to “${prefs.active.name}”` : "Add to a set list…", run: () => addToSet(slot) }, { text: "Set lists…", run: () => editSets(stageCtx) });
  if (here) items.push({ text: "Back up the whole pedal", run: doBackup, disabled: !S.model_supported || !storeOk() });
  if (!r.empty) items.push(null, { text: "Erase…", run: () => eraseDialog(slot), danger: true, disabled: playing || r.state === "unreadable" || !can });
  if (playing) items.push({ hint: "To load over or erase this patch, play another one first: the pedal would save over it." });
  if (r.state === "unreadable") {
    items.push({ hint: "The pedal doesn't answer for this slot. Sweetspot in the browser can't replace it: only the Python CLI can, without a backup:" },
      { code: `uv run sweetspot write <patch.bin> ${num(slot)} --overwrite-unreadable --yes` });
  }
  if (!can && S.model_supported) items.push({ hint: storeOk() ? "Writing is off for this firmware." : "Writing is off: this browser can't store backups." });
  return items;
}
function addToSet(slot) {
  const s = prefs.active ?? prefs.sets[0] ?? prefs.addSet("My set list");
  prefs.addItem(s.id, slot);
  toast(`Added ${num(slot)} to “${s.name}”.`);
}

// ---------------------------------------------------------------- the bottom bar, dots, waiting edits, explanations
const bar = createBar();
function liveView() {
  const e = live.edits, can = !live.switching && Boolean(S.model_supported), cmp = e.compare !== null, state = e.status;
  const text = live.switching ? ["wait", "Switching…"]
    : cmp ? ["wait", `Playing ${e.compare.original ? "it as you opened it" : "the saved version"}. Your edits are kept.`]
      : { unsaved: ["live", "You're hearing your edits"], autosaved: ["", "The pedal saved your changes"], saved: ["", "Saved on the pedal"], unknown: !S.patch || S.patch.error ? ["", ""] : live.unread ? ["", "Can't read what's saved"] : ["wait", "Checking what's saved…"] }[state];
  const shown = Boolean(S.patch) && !S.patch.error;
  return { draft: false, num: num(S.selected), canUndo: can && !cmp && e.history.canUndo, canRedo: can && !cmp && e.history.canRedo, side: e.ab.on, canAB: can && !cmp && shown,
    comparing: cmp, canCompare: can && shown && (cmp || e.canCompare), original: cmp ? e.compare.original : state === "autosaved", state: text,
    canRevert: can && !cmp && e.anyChanged, canSave: can && shown && writesAllowed() && state !== "saved",
    undo: live.undo, redo: live.redo, ab: live.toggleAB, compare: live.compare, revert: live.revert, save: saveLive };
}
function changed() {
  if (!S || S.status !== "connected" || mounted === "hxone") return;
  const draft = editorOpen(), e = live.edits;
  bar.render({ ...(draft ? draftView() : liveView()), explain: () => panel.toggle() });
  $("main").classList.toggle("switching", live.switching);
  if (!draft) {
    liveFx.forEach((fx) => { for (const no of [0, ...fx.params.map((p) => p.no)]) live.control(`${fx.index}:${no}`)?.api.mark(e.changed(`${fx.index}:${no}`)); });
    $("tempo").classList.toggle("changed", e.changed("tempo"));
    drawBack();
  }
  panel.render();
  list?.render(S);
}
// edits left on this patch earlier (AC13)
function drawBack() {
  const e = live.edits, left = e.left, other = !left && e.misfits.length > 0, main = $("main"), old = main.querySelector(".back");
  const key = left && !live.switching ? "left" : other ? "other" : null;
  if ((old?.dataset.key ?? null) === key) return;
  if (old?.contains(document.activeElement)) $("bar-undo").focus();  // where the edits just brought back can be taken away
  old?.remove();
  if (!key) return;
  const b = el("div", "back");
  b.dataset.key = key;
  b.setAttribute("role", "status");
  b.append(el("span", "t", left ? "You changed this patch earlier and didn't save it." : "You changed this patch earlier, when it had other effects. Those edits don't fit it now."));
  if (left) b.append(button("Bring back your edits", "btn small", () => live.bringBack()));
  b.append(button("Dismiss", "btn small ghost", () => { e.drop(); changed(); }));
  main.querySelector(".head")?.after(b);
}

function touch(key) { lastTouched = key; panel.render(); }
// what the explanation says: the control touched last, on the playing patch or the draft
function about(touched = lastTouched) {
  if (!S || S.status !== "connected") return null;
  if (touched === "tempo") return S.patch && { at: "tempo", title: "Tempo", of: "The whole patch", value: `${tempo.value()} BPM`, kind: "delay", text: { what: "The speed that effects set to follow the tempo keep to.", low: "Slow", high: "Fast" } };
  if (touched === null) return null;
  const draft = editorOpen(), [i, no] = touched.split(":").map(Number), fx = (draft ? draftEffects() : liveEffects())[i], prm = fx?.params.find((p) => p.no === no);
  if (!prm) return null;
  const kind = kindKey(fx.category), text = explain("ms50g", { kind, model: fx.name, name: prm.name });
  const full = controlName(fx.name, prm.name), normal = prm.default, facts = [
    typeof normal === "number" ? `Normally ${shownValue(fx.name, prm, normal)}.` : "", full.toLowerCase() !== prm.name.toLowerCase() ? `Called ${prm.name} on the pedal.` : ""].filter(Boolean);
  const keyOf = (p) => (draft ? `${i}:${p.no}` : `${fx.index}:${p.no}`);
  const starts = !fx.known ? [] : startingPoints(kind, fx.params.map((p) => ({ key: keyOf(p), concept: explain("ms50g", { kind, model: fx.name, name: p.name })?.concept, min: 0, max: p.max, fromMs: msOf(fx, p) })))
    .map((s) => ({ ...s, run: () => { const set = s.set.map((c) => ({ key: c.key, value: Math.round(c.value) })); if (draft) applyToDraft(set); else live.apply(set); } }));
  return { at: keyOf(prm), title: controlName(fx.name, prm.name), of: effectName(fx.name), value: shownValue(fx.name, prm, prm.value), kind, text, facts, choices: choices(fx.name, prm.name, prm.labels).map((c) => ({ ...c, label: valueText(fx.name, prm.name, c.label) })), starts, startsOff: !draft && live.locked(),
    foot: draft ? "These set the knobs. Save to hear them." : "These turn the knobs live. Undo brings yours back." };
}
// a control in milliseconds: from a time to its value
function msOf(fx, p) {
  if (!/ ms$/.test(shownValue(fx.name, p, 1)) && !/ ms$/.test(shownValue(fx.name, p, p.max >> 1))) return null;
  if (!p.labels) return (ms) => Math.min(p.max, ms);
  const all = p.labels.map((l, v) => [Number(l), v]).filter(([n]) => Number.isFinite(n));
  return (ms) => all.reduce((a, b) => (Math.abs(b[0] - ms) < Math.abs(a[0] - ms) ? b : a))[1];
}
createHover((root) => { const ped = root.closest(".ped"); return mounted !== "hxone" && ped && root.dataset.no ? about(`${ped.dataset.effect}:${root.dataset.no}`) : null; });
const touchedRoot = () => { const [i, no] = (lastTouched ?? ":").split(":"); return no ? document.querySelector(`#main .ped[data-effect="${i}"] .ctl[data-no="${no}"]`) : null; };
const panel = createPanel({ about: () => about(), adjuster: () => (lastTouched === "tempo" ? tempo.adjuster : adjusterOf(touchedRoot())), explains: (root) => root.id === "tempo" || root.dataset.no !== undefined, prefs: () => prefs, tipNode: () => bar.tip, button: () => bar.explain });
const panelWanted = () => Boolean(prefs?.explain) && !isPhone();
onTap((root) => { if (mounted !== "hxone") panel.show(root); });

let list = null;  // made at boot, once the effects are known; the HX One's page has its own
const stageCtx = { prefs: () => prefs, item: (n) => ({ n, num: num(n), name: S?.library[n]?.name ?? "" }), current: () => S?.selected ?? null,
  items: () => (S?.library ?? []).filter((r) => !r.empty && r.state === "ok").map((r) => stageCtx.item(r.slot)),
  select: (n) => play(n),
  tiles: () => liveEffects().map((fx) => ({ label: effectName(fx.name), kind: kindKey(fx.category), on: fx.on, press: () => { const c = live.control(`${fx.index}:0`); if (c && !live.locked()) { const v = c.api.value() ? 0 : 1; c.api.set(v); live.edit(`${fx.index}:0`, v, true); } } })),
  note: () => (S?.patch && !S.patch.error ? `${S.patch.tempo} BPM` : ""), tuner: () => ({ on: tunerOn, toggle: () => $("btn-tuner").click() }), opened: () => {} };
const stage = createStage(stageCtx);
$("btn-stage").addEventListener("click", async () => { if ((await leaveDraft()) && (await live.settle())) stage.open(); });

// the page's keys: / searches, ? explains, Ctrl+Z and Ctrl+Shift+Z undo and redo (a text field keeps its own)
document.addEventListener("keydown", (e) => {
  if (mounted === "hxone" || !S || S.status !== "connected" || dlg.open || stage.isOpen || $("effect-picker")) return;
  if (e.target instanceof Element && e.target.closest('input:not([type="range"]), textarea, select')) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    if (editorOpen()) draftUndo(e.shiftKey); else if (e.shiftKey) live.redo(); else live.undo();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "/") { e.preventDefault(); showList(true); list.focusSearch(); }
  if (e.key === "?") { e.preventDefault(); panel.toggle(); }
});

// spec AC12: a non-blocking notice under the header, once per connect, with Dismiss
function showAppsNotice() {
  const n = el("div", "note notice");
  n.setAttribute("role", "status");
  n.append(el("span", "t", "Close Sweetspot and other MIDI apps that use the pedal"), button("Dismiss", "btn small", () => n.remove()));
  $("notice").replaceChildren(n);
}

function renderBanners(st) {
  // rebuilding on every push would drop focus from a banner's button
  const key = JSON.stringify([st.model, st.model_supported, st.firmware, st.firmware_tested, st.allow_untested_firmware, st.store, st.job_interrupted, st.holder, jobsRunning > 0]);
  if (key === bannersKey) return;
  bannersKey = key;
  const b = [];
  if (!st.model_supported) b.push(banner(`This is a ${st.model}; Sweetspot only supports the MS-50G+. Viewing only.`));
  else if (!st.firmware_tested) b.push(untestedBanner(st));
  const store = st.store || {};
  if (store.status && store.status !== "ok" && store.message) {
    const bb = banner(store.message, true);
    if (store.status === "updated") bb.append(button("Reload", "btn small", () => location.reload()));
    b.push(bb);
  } else if (store.waiting) b.push(banner("Waiting for the other Sweetspot tab to finish"));
  if (st.job_interrupted && st.holder !== false) b.push(interruptedBanner(st));
  $("banners").replaceChildren(...b);
}
let bannersKey = null;
function banner(text, bad = false) { return el("div", "banner" + (bad ? " bad" : ""), text); }

// spec AC3: untested firmware; the switch's confirm; it lasts until a reload or a different firmware
function untestedBanner(st) {
  const on = !!st.allow_untested_firmware;
  const bb = el("div", "banner untested");
  bb.append(el("span", "t", on
    ? `Firmware ${st.firmware} isn't tested with Sweetspot; writes are allowed until you reload this page. Settings stay off.`
    : `Firmware ${st.firmware} isn't tested with Sweetspot; writes and settings are off.`));
  const sw = button(null, "switch-btn", () => {
    if (on) { call("allow_untested", { firmware: null }).catch((e) => toast(errText(e), true)); return; }
    const fw = st.firmware;
    openDialog(el("h3", null, `Allow writes on firmware ${fw}?`),
      el("p", null, `Allow writes on firmware ${fw}? It isn't tested with Sweetspot. Every write is still backed up and verified.`),
      actions(button("Cancel", "btn", closeDialog), button("Allow", "btn primary", () => {
        closeDialog();
        call("allow_untested", { firmware: fw }).catch((e) => toast(errText(e), true));
      })));
  });
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-checked", String(on));
  sw.append(el("span", "led" + (on ? " amber" : "")), el("span", null, "Allow writes on untested firmware"));
  bb.append(sw);
  return bb;
}

// spec AC16: the interrupted-job banner, with the actions that already exist
function interruptedBanner(st) {
  const job = st.job_interrupted;
  const bb = el("div", "banner bad interrupted");
  bb.append(el("div", "t", job.message));
  // spec AC16: only while no job is running (jobs start only from this tab: the AC12 lock)
  const busy = jobsRunning > 0 || !st.model_supported || st.status !== "connected";
  const row = el("div", "actions-row");
  const act = (text, fn) => { const x = button(text, "btn small", fn); x.disabled = busy; row.append(x); return x; };
  act("Check", () => call("job_resume", { action: "check" }).then((r) => {
    const list = el("div", "plan");
    for (const s of r.slots) list.append(el("div", null, `${num(s.slot)} “${s.name}”${s.state !== "ok" ? ` (${s.state})` : ""}`));
    openDialog(el("h3", null, "Patches the interrupted job reached"), list, actions(button("Close", "btn primary", closeDialog)));
  }).catch((e) => toast(errText(e), true)));
  if (job.full_backup) act("Run the restore again", () => call("job_resume", { action: "rerun" }).then(showRestorePlan).catch((e) => toast(errText(e), true)));
  for (const s of job.slots || []) {
    const has = (job.backups || []).some((x) => x.slot === s) || !!job.preswitch;
    const x = act(`Restore previous contents of patch ${num(s)}`, () => call("job_resume", { action: "restore", slot: s })
      .then((res) => (res.noop ? toast(res.message) : confirmWrite(res, s))).catch((e) => toast(errText(e), true)));
    if (!has) x.disabled = true;
  }
  const dismiss = button("Dismiss", "btn small", () => call("job_dismiss").catch((e) => toast(errText(e), true)));
  dismiss.disabled = jobsRunning > 0;
  row.append(dismiss);
  bb.append(row);
  return bb;
}

// ---------------------------------------------------------------- the tempo: a live control in the top bar
const tempo = (() => {
  const t = $("tempo");
  let v = 120, held = false, y0 = 0, v0 = 0, token = false;
  const show = () => { $("tempo-v").textContent = v; t.setAttribute("aria-valuenow", String(v)); };
  const set = (next, begin) => {
    next = Math.max(40, Math.min(250, Math.round(next)));
    if (next === v || !S || !S.model_supported || editorOpen() || live.locked()) return;
    if (next % 10 === 0) feel(adjuster.p, v, next);
    v = next;
    show();
    live.edit("tempo", v, begin);
  };
  const end = () => { if (held) { held = false; live.letGo("tempo"); } };
  t.addEventListener("pointerdown", (e) => { if (e.button !== 0 || isFinger(e) || e.target.closest("input")) return; t.setPointerCapture(e.pointerId); held = token = true; y0 = e.clientY; v0 = v; touch("tempo"); });
  t.addEventListener("pointermove", (e) => { if (held) { const was = v; set(v0 - (e.clientY - y0) / 2, token); if (v !== was) token = false; } });
  t.addEventListener("pointerup", end);
  t.addEventListener("pointercancel", end);
  for (const on of ["focusin", "explain"]) t.addEventListener(on, () => touch("tempo"));
  const adjuster = { p: { min: 40, max: 250 }, name: "Tempo", normal: null, off: () => t.getAttribute("aria-disabled") === "true", at: () => v, text: () => `${v} BPM`,
    grab() { held = token = true; v0 = v; }, pull(px, width) { const was = v; set(v0 + (px / width) * 210, token); if (v !== was) token = false; }, drop: () => end(),
    step: (dir, { size } = {}) => step(dir * (size === "page" ? 10 : 1)), reset() {},
    type(text) { const m = /^\s*(\d+)\s*(bpm)?\s*$/i.exec(text), n = m && Number(m[1]); if (!m || n < 40 || n > 250) return "The tempo goes from 40 to 250."; set(n, true); return null; } };
  let last = 0;
  const step = (by) => { const now = performance.now(); set(v + by, now - last > 600); last = now; };
  t.addEventListener("wheel", (e) => { e.preventDefault(); if (e.deltaY) step(e.deltaY < 0 ? 1 : -1); }, { passive: false });
  t.addEventListener("dblclick", () => type());
  t.addEventListener("keydown", (e) => {
    if (e.target !== t) return;
    const by = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 }[e.key];
    if (by) { e.preventDefault(); step(by); }
    if (e.key === "Enter") { e.preventDefault(); type(); }
  });
  function type() {
    const input = el("input"), was = $("tempo-v");
    if (!was) return;
    input.value = String(v);
    input.setAttribute("aria-label", "Tempo, 40 to 250");
    held = true;
    const close = (take) => {
      if (!input.isConnected) return;
      const n = /^\s*\d+\s*$/.test(input.value) ? Number(input.value) : null, back = document.activeElement === input;
      input.replaceWith(was);
      end();
      if (take && n !== null && n >= 40 && n <= 250) set(n, true); else if (take && n !== v) toast("The tempo goes from 40 to 250.", true);
      if (back) t.focus();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(e.key === "Enter"); } });
    input.addEventListener("blur", () => close(true));
    was.replaceWith(input);
    input.focus();
    input.select();
  }
  // Tap: the average of the last taps, four at most, less than 2 s apart
  let taps = [];
  $("btn-tap").addEventListener("click", (e) => {
    const now = e.timeStamp;
    if (taps.length && now - taps.at(-1) > 2000) taps = [];
    taps = [...taps, now].slice(-4);
    if (taps.length > 1) set(60000 / ((taps.at(-1) - taps[0]) / (taps.length - 1)), taps.length === 2);
  });
  return { adjuster, set(next) { v = next; show(); }, value: () => v, held: () => held, mark() {}, release: () => { held = false; } };
})();
function registerTempo(st) { if (st.patch && !st.patch.error) { tempo.release(); tempo.set(st.patch.tempo); live.register("tempo", tempo, { slot: st.selected, no: "tempo" }, st.patch.tempo); } }
// a draft has no live controls: the top bar still says the playing patch's tempo
function drawTempoState(st) {
  const off = editorOpen();
  if (off && st.patch && !st.patch.error) tempo.set(st.patch.tempo);
  if (off) $("tempo").setAttribute("aria-disabled", "true"); else $("tempo").removeAttribute("aria-disabled");
  $("btn-tap").disabled = off;
}

// ---------------------------------------------------------------- header actions
// play a patch: true once the pedal has it. Refused while a write, backup or restore runs (ADR-X7); the playing one sends nothing
function play(slot) {
  closeMenu();
  showList(false);
  return live.during(() => select(slot));  // from the click on, the controls of the patch that is left take nothing more
}
let asked = null, asking = 0;  // the patch last asked for, until the pedal is seen on it: what the next click is compared with
async function select(slot) {
  if (!(await leaveDraft())) return false;
  if (slot === (asked ?? S.selected)) return true;
  if (jobsRunning > 0 || backingUp > 0 || JOB_OPS.includes(S.busy_with)) { toast("The pedal is busy. Try again when it's done.", true); return false; }
  asked = slot;
  asking += 1;
  let ok = false;
  try { if (await live.settle()) { await call("select", { slot }); ok = true; if (!stage.isOpen) buzz("done"); } } catch (e) { toast(errText(e), true); }
  asking -= 1;
  if (!asking && (!ok || S.selected === asked)) asked = null;
  return ok;
}

let tunerOn = false;
$("btn-tuner").addEventListener("click", () => {
  const next = !tunerOn;
  call("tuner", { on: next }).then(() => showTuner(next)).catch((e) => toast(errText(e), true));
});
function showTuner(on) {  // off again whenever the pedal goes away: the next click must turn it on
  tunerOn = on;
  $("btn-tuner").setAttribute("aria-pressed", String(on));
  stage.render();
}
function doBackup() {
  toast("Backing up all 100 slots…");
  call("backup").then(async (r) => {  // it is stored: a file that can't be made is said beside that, not instead of it
    try {
      toast(`Backed up 100 slots. Sent ${await exportBackup(r.dir)} to your browser's downloads. Not there? Use Export in Backups.`, false, 8000);
    } catch (e) {
      toast(`Backed up 100 slots as backup ${r.dir}`);
      toast(`Couldn't make the file: ${errText(e)} The backup is in this browser.`, true);
    }
  }).catch((e) => toast(errText(e), true));
}
// ---------------------------------------------------------------- dialogs
const dlg = $("dlg");
let dlgLocked = false;
dlg.addEventListener("cancel", (e) => { if (dlgLocked) e.preventDefault(); });
dlg.addEventListener("close", () => { if (!resultShown) return;
  resultShown = false;
  dismissing = true;
  if (S) S.last_result = null;
  call("dismiss_result").catch(() => {}).finally(() => { dismissing = false; });
});
function openDialog(...children) {
  dlgLocked = false;
  $("dlg-body").replaceChildren(...children);
  if (!dlg.open) dlg.showModal();
}
function closeDialog() { if (!dlgLocked) dlg.close(); }
// a dialog's button that starts a write: off while its click is handled, so a double click can't start it twice
// fn(open): open() is false once the owner closed the dialog, so nothing may start after that; ready(): may it be
// pressed again afterwards
function onceButton(text, cls, fn, ready = () => true) {
  const open = () => dlg.open && b.isConnected;
  const b = button(text, cls, async () => {
    b.disabled = true;
    try { await fn(open); } catch (e) { toast(errText(e), true); } finally { b.disabled = !ready(); }
  });
  return b;
}
const actions = (...btns) => { const a = el("div", "actions"); a.append(...btns); return a; };

function renameDialog(slot) {
  const r = S.library[slot];
  const input = el("input");
  input.type = "text";
  input.maxLength = 28;
  input.value = r.name;
  const count = el("span", "mono", "");
  const meta = el("div", "meta");
  meta.append(el("span", null, "Letters, digits, space and ! % & ' + , - . = _"), count);
  const label = el("label", null, "New name");
  label.append(input);
  const preview = el("p", null, "");
  const go = onceButton(`Rename slot ${num(slot)}`, "btn primary", (open) => {
    const id = planId;  // the name as it was when pressed; one typed since is checked first
    return ensurePersist().then(() => id && id === planId && open() && runWrite(id, slot, true));
  }, () => planId !== null);
  go.disabled = true;
  let planId = null, seq = 0, timer = null;
  const check = () => {
    const v = input.value;
    count.textContent = `${v.length} / 28`;
    planId = null;
    go.disabled = true;
    clearTimeout(timer);  // whatever was being checked is no longer in the field
    const mine = ++seq;
    if (!v.trim() || !NAME_OK.test(v)) { preview.textContent = v.trim() ? "That name has characters the pedal doesn't accept." : ""; return; }
    timer = setTimeout(() => call("plan_write", { slot, rename_to: v }).then((res) => {
      if (mine !== seq) return;
      preview.textContent = res.noop ? res.message : `${res.message}. The current contents are backed up first, and the slot is read back to check.`;
      planId = res.plan_id;
      go.disabled = !planId;
    }).catch((e) => { if (mine === seq) preview.textContent = errText(e); }), 250);
  };
  input.addEventListener("input", check);
  openDialog(el("h3", null, `Rename patch ${num(slot)}`), label, meta, preview, persistNote(S), actions(button("Cancel", "btn", closeDialog), go));
  check();
  input.focus();
  input.select();
}

function loadDialog(slot) {
  let source = null; // {backup_file_id} | {upload_b64}
  let tab = "backups";
  const tabs = el("div", "tabs");
  tabs.setAttribute("role", "tablist");
  const tb = button("From backups", null, () => setTab("backups"));
  const tc = button("From this computer", null, () => setTab("computer"));
  for (const t of [tb, tc]) { t.setAttribute("role", "tab"); tabs.append(t); }
  const pane = el("div");
  const target = el("select");
  target.setAttribute("aria-label", "Target slot");
  for (const r of S.library) {
    if (r.slot === S.selected || r.state === "unreadable") continue;
    const o = el("option", null, `${num(r.slot)} ${r.name}`);
    o.value = r.slot;
    target.append(o);
  }
  if (slot !== null) target.value = String(slot);
  const into = el("div", "meta");
  into.append(el("span", null, "Into slot"), target);
  const msg = el("p", null, "");
  const review = button("Review and write…", "btn primary", () => {
    if (!source) { msg.textContent = "Choose a patch first."; return; }
    const s = Number(target.value);
    call("plan_write", { slot: s, ...source }).then((res) => {
      if (res.noop) { msg.textContent = res.message; return; }
      confirmWrite(res, s);
    }).catch((e) => { msg.textContent = errText(e); });
  });
  function setTab(t) {
    tab = t;
    source = null;
    tb.setAttribute("aria-selected", String(t === "backups"));
    tc.setAttribute("aria-selected", String(t === "computer"));
    if (t === "computer") {
      const f = el("input");
      f.type = "file";
      f.accept = ".bin";
      f.addEventListener("change", () => {
        const file = f.files[0];
        source = null;  // the file picked before no longer counts
        msg.textContent = "";
        if (!file) return;
        if (file.size > 4096) { msg.textContent = "That file is too large to be a patch."; return; }
        const rd = new FileReader();
        rd.onload = () => { if (f.files[0] !== file || tab !== "computer") return; source = { upload_b64: String(rd.result).split(",")[1] || "" }; msg.textContent = `${file.name} will be checked like any patch file.`; };
        rd.readAsDataURL(file);
      });
      const lab = el("label", null, "Patch file (.bin)");
      lab.append(f);
      pane.replaceChildren(lab);
    } else {
      const list = el("div", "list", "Loading backups…");
      pane.replaceChildren(list);
      call("list_backups").then((b) => {
        if (tab !== "backups") return;
        if (!b.files.length) { list.textContent = "No patch files in this browser's backups yet."; return; }
        list.replaceChildren(...b.files.map((f) => {
          const pick = button(null, "pick");
          pick.setAttribute("aria-pressed", "false");
          const two = el("span", "two");
          const m = /slot-(\d{2})\.bin$/.exec(f.path); // file names keep the internal 0-99 number
          two.append(el("span", null, m ? `${f.name}, from patch ${num(Number(m[1]))}` : f.name), el("span", "sub", f.path.split("/")[0]));
          pick.append(two, el("span", "tag" + (f.tag === "from this pedal" ? " good" : ""), f.tag));
          pick.addEventListener("click", () => {
            list.querySelectorAll(".pick").forEach((x) => x.setAttribute("aria-pressed", "false"));
            pick.setAttribute("aria-pressed", "true");
            source = { backup_file_id: f.id };
            msg.textContent = "";
          });
          return pick;
        }));
      }).catch((e) => { list.textContent = errText(e); });
    }
  }
  openDialog(el("h3", null, "Load a patch"), tabs, pane, into, msg, actions(button("Cancel", "btn", closeDialog), review));
  setTab("backups");
}

function confirmWrite(res, slot, label) {
  const sw = res.kind === "switch" || res.kind === "switch_restore";
  const go = onceButton(label || `Write to slot ${num(slot)}`, "btn primary", (open) => ensurePersist().then(() => (sw ? live.settle() : true)).then((ok) => ok && open() && (sw ? runSwitch(res, slot) : runWrite(res.plan_id, slot))));
  const parts = [el("h3", null, "Review")];
  if (res.replaces) parts.push(el("p", null, `Replaces ${num(slot)} “${res.replaces}”.`));
  parts.push(sw ? el("div", "banner", res.message) : el("p", null, `${res.message}.`),
    el("p", "sub", "The current contents are backed up first, and the slot is read back to check."), persistNote(S));
  openDialog(...parts, actions(button("Cancel", "btn", closeDialog), go));
}
function runSwitch(res, slot) {
  running(`Restoring patch ${num(slot)} (switching to ${num(res.mm)})…`);
  call("run_switch_write", { plan_id: res.plan_id }).then((r) => { dlgLocked = false; showResult({ op: "write", ...r }); if (r.code === 0) afterRestore(slot); })
    .catch((e) => { dlgLocked = false; showResult(failure("write", e, slot)); });
}

function copyDialog(source) {
  const sel = el("select");
  sel.setAttribute("aria-label", "Copy into slot");
  for (const r of S.library) {
    if (r.slot === source) continue;
    const o = el("option", null, `${num(r.slot)} ${r.name}${r.slot === S.selected ? " (playing)" : ""}`);
    o.value = r.slot;
    o.disabled = r.slot === S.selected || r.state === "unreadable";
    sel.append(o);
  }
  const firstEmpty = S.library.find((r) => r.empty && r.slot !== S.selected && r.slot !== source);
  if (firstEmpty) sel.value = String(firstEmpty.slot);
  const info = el("p", null, "");
  const show = () => { const r = S.library[Number(sel.value)]; info.textContent = r && r.empty ? `Slot ${num(r.slot)} is empty. Nothing is replaced.` : `Replaces ${num(Number(sel.value))} “${r ? r.name : ""}”.`; };
  sel.addEventListener("change", show);
  show();
  const lab = el("label", null, "Copy into slot");
  lab.append(sel);
  const go = button("Copy…", "btn primary", () => {
    const t = Number(sel.value);
    call("plan_copy", { source, target: t }).then((res) => (res.noop ? toast(res.message) : confirmWrite(res, t, `Copy to ${num(t)}`)))
      .catch((e) => { info.textContent = errText(e); });
  });
  openDialog(el("h3", null, `Copy “${S.library[source].name}” to…`), lab, info, actions(button("Cancel", "btn", closeDialog), go));
  sel.focus();
}

function eraseDialog(slot) {
  const r = S.library[slot];
  const go = onceButton(`Erase patch ${num(slot)}`, "btn danger", (open) => call("plan_erase", { slot })
    .then((res) => {
      if (!open()) return undefined;
      return res.noop ? (toast(res.message), closeDialog()) : ensurePersist().then(() => open() && runWrite(res.plan_id, slot));
    }));
  openDialog(el("h3", null, `Erase patch ${num(slot)} “${r.name}”?`),
    el("p", null, "The slot becomes an Empty patch, like the pedal's ERASE PATCH. A backup is taken first, and you can bring it back with “Restore previous contents”."),
    persistNote(S), actions(button("Cancel", "btn", closeDialog), go));
}

// ---------------------------------------------------------------- the log panel (spec AC15)
let logBox = null;
const logLines = [];   // every log line and guard refusal of this page, newest last
function logLine(line) {
  logLines.push({ kind: "log", text: line });
  if (logLines.length > 500) logLines.shift();
  if (logBox) { logBox.textContent += line + "\n"; logBox.scrollTop = logBox.scrollHeight; }
  renderLog(S);
}
function refusalLine(m) {
  logLines.push({ kind: "refusal", text: `${m.time} refused ${m.bytes}: ${m.reason}` });
  renderLog(S);
}
let logOpen = false;
function renderLog(st) {
  const btn = $("btn-log");
  const total = st && typeof st.refusals_total === "number" ? st.refusals_total : 0;
  btn.textContent = total ? `Log (${total} refused)` : "Log";
  btn.classList.toggle("bad", total > 0);
  if (!logOpen) return;
  const old = $("log-drawer");
  const box = el("aside", "set-drawer log-drawer");
  box.id = "log-drawer";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Log");
  box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeLog(); } });
  const head = el("div", "set-head");
  const x = button("✕", "ed-del set-x", () => closeLog());
  x.setAttribute("aria-label", "Close the log");
  head.append(el("h2", null, "Log"), x);
  const count = el("p", "sub", `Messages the safety check refused, in all time in this browser: ${total}.`);
  const lines = el("div", "logbox");
  lines.textContent = logLines.map((l) => l.text).join("\n") || "Nothing logged on this page yet.";
  box.append(head, count, lines);
  const keep = old && old.contains(document.activeElement);
  if (old) old.replaceWith(box); else $("body").append(box);
  placeDrawer(box);
  if (keep) x.focus();
}
function placeDrawer(d) {
  const top = document.querySelector("header.top").getBoundingClientRect().bottom;
  d.style.setProperty("--set-top", `${Math.max(0, Math.round(top))}px`);
}
function openLog() { closeSettings(false); closeBackups(false); logOpen = true; $("btn-log").setAttribute("aria-expanded", "true"); renderLog(S); const x = document.querySelector("#log-drawer .set-x"); if (x) x.focus(); }
function closeLog(returnFocus = true) {
  if (!logOpen) return;
  logOpen = false;
  const d = $("log-drawer");
  if (d) d.remove();
  $("btn-log").setAttribute("aria-expanded", "false");
  if (returnFocus) $("btn-log").focus();
}
$("btn-log").addEventListener("click", () => (logOpen ? closeLog() : openLog()));

function running(title) {
  logBox = el("div", "logbox");
  const head = el("div", "result neutral");
  const h = el("div", "head");
  h.append(el("span", "spin"), el("span", null, title));
  head.append(h, el("div", "body2", "Don't unplug the pedal or close this page. This takes a few seconds (it waits for the pedal's AUTO SAVE)."));
  openDialog(head, logBox);
  dlgLocked = true;
}

let resultShown = false;
let dismissing = false;  // closed, but the engine may still send a state read before it knew
// A refusal before anything was sent ("usage"/"op") means nothing was written. Anything else (lost
// connection, pedal gone, internal error) can't tell us what happened: never claim "not written".
const UNKNOWN = "The outcome is unknown: Sweetspot lost track of the write. Its steps are in the Log. Check the slot in the patch list once the pedal is connected again; “Restore previous contents” in the Backups drawer brings back the backup taken before the write.";
function failure(op, e, slot) {
  if (e.kind === "usage" || e.kind === "op") return { op, code: 2, message: errText(e), slot };
  return { op, code: 5, message: `${errText(e)} ${UNKNOWN}`, slot };
}
// renamed: only the name changes, so edits waiting for the patch still fit
function runWrite(planId, slot, renamed = false) {
  running(`Writing slot ${num(slot)}…`);
  call("run_write", { plan_id: planId }).then((r) => { dlgLocked = false; showResult({ op: "write", ...r }); if (r.code === 0) afterRestore(slot, renamed); })
    .catch((e) => { dlgLocked = false; showResult(failure("write", e, slot)); });
}

const MEANING = { 0: "verified", 2: "nothing was written", 4: "not written", 5: "outcome uncertain", 6: "partly restored" };
function showResult(r) {
  resultShown = true;
  buzz(r.code === 0 ? "done" : "fail");
  const ok = r.code === 0, bad = r.code === 5 || r.code === 6;
  const box = el("div", "result " + (ok ? "ok" : bad ? "bad" : "neutral"));
  const title = r.op === "restore" ? `Restore: ${MEANING[r.code] || "exit " + r.code}` :
    ok ? `Slot ${num(r.slot)} written — verified` : bad ? `Slot ${num(r.slot)}: outcome uncertain` : `Slot ${num(r.slot)}: ${MEANING[r.code] || "exit " + r.code}`;
  box.append(el("div", "head", title), el("div", "body2", r.message));
  for (const w of r.warnings || []) box.append(el("div", "body2", "Warning: " + w));
  if (r.op === "restore" && r.results) for (const x of r.results) box.append(el("div", "body2 mono", `exit ${x.code}: ${x.message}`));
  const btns = [];
  const name = r.backup ? String(r.backup).split("/").filter(Boolean).slice(-2, -1)[0] : null;  // the backup's name, not its path
  if (name) {
    box.append(el("div", "body2", `Backup: ${name}`));
    btns.push(button("Export", "btn", () => exportBackup(name).catch((e) => toast(errText(e), true))));
  }
  if (r.op === "write" && r.backup_file_id) {
    btns.push(button("Restore previous contents", bad ? "btn danger" : "btn", () => {
      call("plan_write", { slot: r.slot, backup_file_id: r.backup_file_id }).then((res) => (res.noop ? toast(res.message) : confirmWrite(res, r.slot)))
        .catch((e) => toast(errText(e), true));
    }));
  }
  btns.push(button("Done", "btn primary", () => { dlgLocked = false; dlg.close(); }));
  openDialog(box, actions(...btns));
}

// a full backup's restore plan (the Backups drawer's Restore…, and the AC16 banner's Run the restore again)
function showRestorePlan(p) {
  const lines = el("div", "plan");
  for (const x of p.plan) {
    lines.append(el("div", null, x.from === x.to ? `${num(x.slot)} “${x.to}” (settings differ)` : `${num(x.slot)} “${x.from}” → “${x.to}”`));
  }
  const parts = [el("h3", null, "Restore"), el("p", null, `Backup ${p.dir} · ${p.trusted ? "signed by this install" : p.why_untrusted + ": patches were fully checked"}`)];
  if (p.plan.length) parts.push(lines);
  for (const x of p.skipped) parts.push(el("p", null, `Slot ${num(x.slot)} also differs but is the patch you're playing, so it will be skipped.`));
  if (!p.plan.length) {
    parts.push(el("p", null, p.skipped.length ? `Only slot ${num(p.skipped[0].slot)} differs and it's the patch you're playing: switch patches first.` : "Nothing to restore: every slot already matches the backup."));
    return openDialog(...parts, actions(button("Close", "btn", closeDialog)));
  }
  const go = onceButton(`Restore ${p.plan.length} slot${p.plan.length === 1 ? "" : "s"}`, "btn primary", (open) => ensurePersist().then(() => {
    if (!open()) return;
    running("Restoring…");
    call("run_restore", { plan_id: p.plan_id }).then((r) => { dlgLocked = false; p.plan.forEach((x, i) => { if (r.results?.[i]?.code === 0) live.edits.drop(x.slot); }); showResult({ op: "restore", ...r }); })
      .catch((e) => { dlgLocked = false; showResult(failure("restore", e)); });
  }));
  openDialog(...parts, persistNote(S), actions(button("Cancel", "btn", closeDialog), go));
}
function planRestore(restoreId) {
  call("plan_restore", { backup_id: restoreId }).then(showRestorePlan).catch((e) => toast(errText(e), true));
}

// ---------------------------------------------------------------- start
const ctx = { call, el, button, onceButton, num, toast, openDialog, closeDialog, actions, running, failure, errText,
  showResult: (r) => { dlgLocked = false; showResult(r); }, getState: () => S, stateScreen, setStatus, confirmWrite,
  planRestore, doBackup, writesAllowed, storeOk, closeLog, ensurePersist, persistNote, closeSettings };
// one drawer at a time: opening Settings closes Backups and the Log
$("btn-settings").addEventListener("click", () => { closeBackups(false); closeLog(false); }, true);
initEditor({ ...ctx, catalog: () => catalog, live, head, touch, changed, refresh: () => { drawn = editorOpen() ? "draft" : null; if (S?.status === "connected") { draw(S); renderSettings(S); } } });
initSettings({ ...ctx, editorOpen });

// docs/hxone ADR-H2: which pedal to drive. One present: that one. Both: the remembered pick, else the
// owner picks (connect.js). None: the MS-50G+'s "not found" screen, which switches to the HX One if it appears.
let hxModels = null;
async function pickDevice() {
  const present = app.midi.devices();
  if (present.length > 1) {
    const remembered = await app.deviceChoice();
    return present.includes(remembered) ? remembered : null;
  }
  return present[0] ?? "ms50g";
}
async function useDevice(d, remember = false) {
  if (remember) await app.rememberDevice(d);
  if (d === "hxone") {
    mounted = "hxone";
    deviceSwitch();
    renderSettings(null);
    $("notice").replaceChildren();
    bar.hide();
    await mountHx({ app, models_data: hxModels });
  } else if (app.midi.devices().includes("ms50g")) nameZoom("MS-50G+");
  return d;
}
function nameZoom(name) { if (name !== zoomName) { zoomName = name; deviceSwitch(); } }
// the pedal's name in the top bar and the title, or the site's until one is known. The other pedal is present: the header offers it (the pick is remembered; the page reloads to switch)
const SITE_TITLE = document.title;  // index.html's, for search results: it says which pedals
function deviceSwitch() {
  const present = app ? app.midi.devices() : [];
  let b = $("btn-device");
  const other = mounted === "hxone" ? "ms50g" : "hxone";
  const name = mounted === "hxone" ? "HX One" : zoomName;
  $("dev-name").textContent = name ?? "Sweetspot MIDI";
  document.title = name ? `Sweetspot MIDI · ${name}` : SITE_TITLE;
  if (!name || !present.includes(other)) { if (b) b.remove(); return; }
  if (!b) {
    b = button("", null, async () => {
      if (!(await (mounted === "hxone" ? confirmLeave() : confirmDiscard()))) return;
      await app.rememberDevice(b.dataset.device);
      leaving = true;
      if (mounted === "hxone") leave(); else location.reload();
    });
    b.id = "btn-device";
  }
  if (other === "hxone") $("dev-now").after(b); else $("dev-now").before(b);  // the same order on both pages
  b.dataset.device = other;
  b.textContent = other === "hxone" ? "HX One" : "MS-50G+";
  b.setAttribute("aria-label", `Switch to ${DEVICE_LABELS[other]}`);
}

async function boot() {
  setStatus("wait", "Starting…");
  let effects, messages;
  try {
    [effects, messages, hxModels] = await Promise.all(["data/effects_ms50gp.json", "data/messages.json", "data/hxone_models.json"].map((u) => fetch(u).then((r) => {
      if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
      return r.json();
    })));
  } catch (e) {
    return stateScreen({ title: "Sweetspot couldn't start", text: `Its data files didn't load (${e.message}). Reload the page.`, actions: [button("Reload", "btn primary", () => location.reload())] });
  }
  loadMessages(messages);
  const holder = await takeLock().catch(() => true);
  try {
    app = await startEngine({ effects_table: effects, push: onMessage, holder });
  } catch (e) {
    return stateScreen({ title: "Sweetspot couldn't start", text: String(e && e.message ? e.message : e), actions: [button("Reload", "btn primary", () => location.reload())] });
  }
  catalog = effect_catalog(effects);
  names = new Map(catalog.map((d) => [d.id, d.name]));
  prefs = await openPrefs(app.prefs, "ui:ms50g", 100, { onchange: () => { if (mounted !== "hxone") changed(); }, onfail: () => toast("This browser can't store favourites and set lists: they last until you close the page.", true) });
  await openBuzz(app.prefs);
  initArchive({ app, call, models_data: hxModels });
  usePrefs("ui:ms50g", prefs);
  initBackups({ ...ctx, app });
  app.onPorts(() => {
    deviceSwitch();
    // no MS-50G+ was found on this page and the HX One appears alone: drive the HX One
    if (mounted === "ms50g" && !zoomSeen && S && S.status === "not_found" && app.midi.devices().join() === "hxone") useDevice("hxone");
  });
  list = createList({ getState: () => S, effectNames: names, prefs: () => prefs, play, items: (slot) => patchItems(slot), openSlot: () => (editorOpen() ? editorSlot() : S?.selected) });
  initConnect({ ...ctx, app, holder, openBackups, pickDevice, useDevice });
  call("state").then((st) => render(st)).catch(() => {});
}
boot();
