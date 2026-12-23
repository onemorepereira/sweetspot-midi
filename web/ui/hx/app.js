// The HX One's page (docs/ux, approved r2-hx*.png; docs/hxone-ui design §Layout): this module mounts it on the
// shell both pedals share, wires its parts and draws the page's frame, driven by web/hxone/engine.js. web/ui/app.js mounts it
// instead of the MS-50G+ UI when the HX One is the pedal this page drives (docs/hxone ADR-H2).
//   top bar  the pedals, "Connected"        Tuner  Stage view  Backups  Settings  Log
//            (in full for screen readers and as a tooltip: "Connected, firmware 3.83. The pedal is on 010 Adriatic Delay". The
//            current preset is polled every 2 s; the HX One doesn't tell Sweetspot about edits made on it)
//   list     rail.js: the presets, by kind, favourites, with search
//   main     faceplate.js: the open preset, its model and its controls (modelbrowser.js to change the model)
//   bar      ../bar.js: Undo, Redo, Compare, the tip, Explain, Revert, Save. No A/B: edits are heard after saving
// The mount loads hx.css in place of app.css, on top of base.css (R10: neither pedal's own styles reach the other's screens).
// Every name is text (textContent), with anything outside 0x20-0x7E shown as "?" (docs/hxone spec AC5).
import { $, el, button, toast, openDialog, closeDialog, actions, n3, span, busyWith, connectedShort, helpLink } from "./dom.js";
import { displayName } from "../../hxone/record.js";
import { TEXT, NO_SELECT_DURING } from "../../hxone/engine.js";
import { closeMenu, openMenu } from "../menu.js";
import { createBar } from "../bar.js";
import { createPanel } from "../panel.js";
import { choices } from "../choices.js";
import { createHover } from "../hover.js";
import { openPrefs } from "../prefs.js";
import { useModels, usePrefs } from "../archive.js";
import { ensurePersist } from "../backups.js";
import { createStage, editSets } from "../stage.js";
import { explain, startingPoints } from "../explain.js";
import { INT } from "../../hxone/record.js";
import { adjusterOf, clampTo } from "../knob.js";
import { folded, onTap } from "../phone.js";
import { buzz, isPhone, stayAwake } from "../touch.js";
import { showList } from "../drawer.js";
import { HOME, PRESETS, TUNER, createLiveControls } from "./live.js";
import { initRail, renderRail, focusSearch, slotDialog } from "./rail.js";
import { initFaceplate, openPreset, renderFaceplate, editorSlot, dirtySlots, reload, refreshIfWritten, undo, redo, about, aboutControl, aboutRoot, save, revert, canUndo, canRedo, canRevert, isSaving, canCompare, isComparing, setCompare, ready } from "./faceplate.js";
import { closeModelBrowser } from "./modelbrowser.js";
import { initSettings, openSettings, closeSettings, renderSettings, settingsOpen } from "./settings.js";
import { initBackups, openBackups, closeBackups, renderBackups, backupsOpen } from "./backups.js";

let hx = null;      // {engine, models, choose}
let S = null;       // the engine's latest state
let jobLine = null; // what the running job shows ({stop, stopping})
let shownOnce = false;  // the editor was opened on this connection
const logLines = [];
let logOpen = false;
let prefs = null, bar = null, live = null, panel = null, stage = null;

const call = (op, args = {}) => hx.engine.submit(op, args);
const errText = (e) => (e && e.message) || String(e);
const rerender = () => { if (S) render(S); };

// ---------------------------------------------------------------- mount
// hx.css in, then app.css out: once it is in, so nothing is drawn unstyled
async function swapStyles() {
  await new Promise((resolve) => {
    const l = el("link");
    l.rel = "stylesheet"; l.href = "hx.css";
    l.addEventListener("load", resolve);
    l.addEventListener("error", resolve);
    document.head.append(l);
  });
  document.querySelector('link[href="app.css"]')?.remove();
}

export async function mountHx({ app, models_data }) {
  app.setDevice("hxone");
  await swapStyles();
  // the shell's header buttons, without the MS-50G+ UI's listeners: cloned, then wired here
  const fresh = (id) => { const b = $(id); const c = b.cloneNode(true); b.replaceWith(c); return c; };
  for (const id of ["tempo", "btn-tap"]) $(id).classList.add("hidden");
  const backups = fresh("btn-backups"), settings = fresh("btn-settings"), log = fresh("btn-log"), tuner = fresh("btn-tuner"), stageBtn = fresh("btn-stage");
  settings.addEventListener("click", () => (settingsOpen() ? closeSettings() : (closeBackups(false), closeLog(false), openSettings())));
  backups.addEventListener("click", () => (backupsOpen() ? closeBackups() : (closeSettings(false), closeLog(false), openBackups())));
  log.addEventListener("click", () => (logOpen ? closeLog() : (closeSettings(false), closeBackups(false), openLog())));
  prefs = await openPrefs(app.prefs, "ui:hxone", 128, { onchange: rerender, onfail: () => toast("This browser can't store favourites and set lists: they last until you close the page.", true) });
  hx = await app.startHx({ models_data, push: onMessage });
  usePrefs("ui:hxone", prefs);
  useModels(hx);
  live = createLiveControls(sendCc, rerender);
  tuner.addEventListener("click", () => live.show(live.view === TUNER ? HOME : TUNER));
  bar = createBar();
  createHover(aboutControl);
  panel = createPanel({ about, adjuster: () => adjusterOf(aboutRoot()), explains: (root) => Boolean(aboutControl(root)), prefs: () => prefs, tipNode: () => bar.tip, button: () => bar.explain });
  onTap((root) => panel.show(root));
  stage = createStage(stageCtx);
  stageBtn.addEventListener("click", () => stage.open());
  const ctx = { call, getState: () => S, models: hx.models, runWrite, job, toast, errText, rerender, canWrite, sendCc, live, headButtons, explain: explained, touched: () => panel.render(),
    select: sendSelect, canSelect };
  initFaceplate(ctx);
  initRail(ctx, { open: openPreset, select: selectOnPedal, slot: editorSlot, dirty: dirtySlots, prefs: () => prefs });
  initSettings(ctx);
  initBackups(ctx);
  document.addEventListener("keydown", onKey);
  render(hx.engine.state);
  call("connect").catch(() => {});  // its outcome arrives as state
  return hx;
}

// ---------------------------------------------------------------- the title row's buttons, explanations, stage view
function headButtons(n) {
  const fav = button("", "btn ghost star", () => { prefs.toggleFavourite(n); show(); });
  const show = () => { const on = prefs.isFavourite(n); fav.replaceChildren(on ? "★" : "☆", el("span", "wide", " Favourite")); fav.setAttribute("aria-pressed", String(on)); };
  fav.setAttribute("aria-label", "Favourite");
  show();
  const more = button("More", "btn ghost head-more", () => openMenu(() => document.querySelector("#main .head-more"), () => [
    ...(bar.left().length || folded().length ? [...folded(), ...bar.left(), null] : []),
    { text: "Copy to…", run: () => slotDialog("copy") }, { text: "Swap…", run: () => slotDialog("swap") }, null,
    { text: prefs.active ? `Add to “${prefs.active.name}”` : "Add to a set list…", run: () => addToSet(n) }, { text: "Set lists…", run: () => editSets(stageCtx) }, null,
    { hint: "Show on the pedal" }, ...[[HOME, "Home"], [PRESETS, "Preset list"], [TUNER, "Tuner"]].map(([v, text]) => ({ text, checked: live.view === v, run: () => live.show(v) })),
  ]));
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  return [fav, more];
}
function addToSet(n) {
  const s = prefs.active ?? prefs.sets[0] ?? prefs.addSet("My set list");
  prefs.addItem(s.id, n);
  toast(`Added ${n3(n)} to “${s.name}”.`);
}

// what the explanation says of one control (panel.js). c: {kind, model, p, key, value, editable, title, facts, params: [{key, p}], apply(set)}
function explained({ kind, model, p, key, value, editable, title, facts, params, apply }) {
  const of = (q) => explain("hxone", { kind, model, name: q.ui_name });
  const usable = params.filter(({ p: q }) => !q.labels && q.min < q.max);
  const starts = startingPoints(kind, usable.map(({ key: k, p: q }) => ({ key: k, concept: of(q)?.concept, min: q.min, max: q.max, fromMs: msOf(q) })))
    .map((s) => ({ ...s, run: () => apply(s.set.map((x) => { const q = params.find((y) => y.key === x.key).p, v = clampTo(q, x.value); return { key: x.key, value: q.type === INT ? Math.round(v) : v }; })) }));
  return { at: key, title, of: model, value, kind, text: of(p), facts, choices: choices(model, p.ui_name, p.labels), starts, startsOff: !editable, foot: "These set the knobs. Save to hear them." };
}
// milliseconds to a control's own value (format.js: whole milliseconds, or seconds); null for what isn't a time
const msOf = (p) => (p.ui_unit === "int_ms" ? (ms) => ms : ["ms", "s", "time", "time_off"].includes(p.ui_unit) ? (ms) => ms / 1000 : null);

const stageCtx = { prefs: () => prefs, item: (n) => ({ n, num: n3(n), name: displayName(S?.names?.[n] ?? "") }), current: () => S?.current ?? null,
  items: () => (S?.names ?? []).map((_, n) => stageCtx.item(n)),
  select: async (n) => {
    if (!canSelect()) { toast("The pedal is busy. Try again when it's done.", true); return false; }
    try { return await sendSelect(n, "Stage view"); } catch (e) { toast(errText(e), true); return false; }
  },
  tiles: () => {
    const kind = S?.presets?.[S.current]?.category ?? "unknown";
    return [["On/Off", null, live.press.power], ["Bypass", live.bypassed || null, live.press.bypass], ["FLUX", null, live.press.flux], ["Tap", null, live.press.tap]].map(([label, on, press]) => ({ label, kind, on, press }));
  },
  note: () => "", tuner: () => ({ on: live.view === TUNER, toggle: () => live.show(live.view === TUNER ? HOME : TUNER) }),
  opened(on) { if (!on && S?.status === "connected" && S.current !== null && S.current !== editorSlot() && !dirtySlots().has(editorSlot())) openPreset(S.current); } };

// ---------------------------------------------------------------- the bottom bar
const BAR = { noAB: true, side: null, canAB: false, undo, redo, revert, save, compare: () => setCompare(!isComparing()), explain: () => panel.toggle(), stop: () => stopJob() };
function renderBar(st) {
  const n = editorSlot(), dirty = n !== null && dirtySlots().has(n), cmp = isComparing();
  bar.render({ ...BAR, num: n === null ? "" : n3(n), canUndo: canUndo(), canRedo: canRedo(), canRevert: canRevert(), comparing: cmp, canCompare: cmp || canCompare(), job: jobText(st),
    canSave: !busyWith(st) && dirty && ready() && !isSaving() && !cmp && canWrite(),
    state: cmp ? ["wait", "Showing the saved version. Your edits are kept."] : dirty ? ["wait", "Save to hear your edits"] : ["", "Saved on the pedal"] });
  $("btn-tuner").setAttribute("aria-pressed", String(live.view === TUNER));
}

// R37: while a write, a backup or a restore runs, a select is ignored, not queued behind it (the engine refuses one
// that gets past this too). Resolves true once the pedal has it, false if it was ignored. cause: for the log (U15)
const canSelect = () => Boolean(S && S.status === "connected") && !jobLine && !NO_SELECT_DURING.has(S.busy_with);
function sendSelect(n, cause) {
  if (!canSelect()) return Promise.resolve(false);
  return call("select", { n, cause }).then(() => true, (e) => { if (e?.kind === "job_running") return false; throw e; });
}

// Enter on a row of the rail: the preset opens in the editor if it isn't there yet, and becomes the pedal's (R31).
// Enter in the search only opens it (R36).
function selectOnPedal(n, cause) {
  if (!canSelect()) return;
  if (editorSlot() !== n) openPreset(n);
  sendSelect(n, cause).then((done) => { if (done) buzz("done"); if (done) toast(`Loaded ${n3(n)} ${displayName(S.names?.[n] ?? "")} on the pedal`); }, (e) => toast(errText(e), true));
}

// the page's keys: / searches the presets, Ctrl+Z and Ctrl+Shift+Z undo and redo (a text field keeps its own)
function onKey(e) {
  if (!S || S.status !== "connected" || $("dlg").open || $("model-browser") || stage.isOpen) return;
  if (e.target instanceof Element && e.target.closest('input:not([type="range"]), textarea, select')) return;
  if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); focusSearch(); return; }
  if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); panel.toggle(); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
}

// a write in progress (its outcome would be unknown) or unsaved edits (they live only in this page: R40): leaving asks
let leaving = false;  // the owner has said to lose the edits, and the page is being reloaded
window.addEventListener("beforeunload", (e) => {
  const writing = S && ["save", "change_model", "copy", "swap", "restore"].includes(S.busy_with);
  if (hx && (writing || (!leaving && dirtySlots().size))) { e.preventDefault(); e.returnValue = ""; }
  leaving = false;  // good for this one reload: if the page stays after all, its edits are asked about again
});

// the reload after confirmLeave() said yes: the edits aren't asked about twice
export function leave() { leaving = true; location.reload(); }

// before the header switches to the other pedal, which reloads the page: false if the owner would rather keep the edits
export function confirmLeave() {
  const slots = [...dirtySlots()].sort((a, b) => a - b);
  if (!slots.length) return Promise.resolve(true);
  return new Promise((resolve) => {
    const closed = () => { if (!$("dlg").open) done(false); };  // Escape is Cancel
    const done = (v) => { $("dlg").removeEventListener("close", closed); closeDialog(); resolve(v); };
    $("dlg").addEventListener("close", closed);
    openDialog(el("h3", null, "Unsaved edits"), el("p", null, `Your unsaved edits to ${slots.map(n3).join(", ")} will be lost.`),
      actions(button("Cancel", "btn", () => done(false)), button("Switch and lose the edits", "btn danger", () => done(true))));
  });
}

function onMessage(m) {
  if (m.type === "state") return render(m);
  if (m.type === "log") return logLine(m.line);
  if (m.type === "warning") { logLine(`warning: ${m.text}`); return toast(m.text, true); }
  if (m.type === "refusal") { logLines.push(`${m.time} refused ${m.bytes}: ${m.reason}`); return renderLog(); }
  return undefined;
}

// ---------------------------------------------------------------- state
function setStatus(kind, text) {
  $("status-led").className = "led" + (kind === "ok" ? " ok" : kind === "wait" ? " pulse" : " bad");
  $("status-text").replaceChildren(...[text].flat());
  $("status").title = $("status-text").textContent;
  if (kind === "ok") $("status").dataset.firmware = S.display; else delete $("status").dataset.firmware;
  const scan = S?.scan ?? null;
  $("status-short").replaceChildren(...(kind !== "ok" ? [$("status-text").textContent] : scan === null ? connectedShort(S.display) : [`Reading presets… ${scan + 1}/128`]));
}

// "Connected, firmware 3.83. The pedal is on 010 Adriatic Delay", with the preset scan's progress while it runs
function connectedText(st) {
  const known = st.current !== null && st.names;
  const parts = [`Connected, firmware ${st.display}.${known ? " The pedal is on " : ""}`];
  if (known) parts.push(el("span", "mono", n3(st.current)), ` ${displayName(st.names[st.current] ?? "")}`);
  if (st.scan !== null) parts.push(`${known ? ". " : " "}Reading presets… ${st.scan + 1}/128`);
  return parts;
}

function stateScreen({ title, text, actions: btns = [], extra = [], stay = false, help = null }) {
  setStatus("bad", title);
  for (const id of ["rail", "btn-settings", "btn-list", "btn-tuner", "btn-stage"]) $(id).classList.add("hidden");
  document.body.classList.add("solo");
  bar.hide();
  closeMenu();
  showList(false);
  panel.toggle(false, false);
  if (stay) stage.gone(title, text); else stage.close();  // stay: it may come back by itself (ADR-X7)
  $("banners").replaceChildren();
  closeSettings(false);
  closeModelBrowser();
  shownOnce = false;
  const box = el("div", "state-screen");
  box.append(el("h2", null, title));
  if (text) box.append(el("p", null, text));
  box.append(...extra, ...btns, ...(help ? [helpLink(help)] : []));
  $("main").replaceChildren(box);
  const first = box.querySelector("button, input");
  if (first && !box.contains(document.activeElement)) first.focus({ preventScroll: true });
}

const reconnect = () => button("Reconnect", "btn primary", () => call("connect").catch(() => {}));
const SCREENS = {
  not_hxone: () => ({ title: "Not an HX One", text: TEXT.not_hxone }),
  not_answering: () => ({ title: "HX One stopped answering", text: TEXT.not_answering, stay: true, help: "stopped", actions: [reconnect()] }),
  lost: () => ({ title: "HX One disconnected", text: TEXT.lost, stay: true, help: "stopped", actions: [reconnect()] }),
  not_found: () => ({ title: "HX One not found", text: TEXT.not_found, stay: true, help: "not-found", actions: [button("Retry", "btn primary", () => call("connect").catch(() => {}))] }),
  busy: () => ({ title: "The HX One is in use", text: TEXT.busy, help: "in-use", actions: [button("Retry", "btn primary", () => call("connect").catch(() => {}))] }),
  error: (st) => ({ title: "HX One error", text: st.message, actions: [reconnect()] }),
};

const scanning = (st) => Boolean(st && st.progress && st.progress.op === "scan");
function render(st) {
  const scanStep = st !== S && scanning(st) && scanning(S);  // only the preset scan went on: the drawers stay as they are
  S = st;
  if (st.progress && st.progress.step === "write" && st.progress.slot !== "globals") lastWritten = st.progress.slot;
  $("btn-backups").classList.remove("hidden");
  if (!scanStep) { renderLog(); renderBackups(st); }
  if (st.status === "starting" || st.status === "connecting") {
    const p = st.progress && st.progress.op === "names" ? `Reading preset names… ${st.progress.n + 1}/128` : "";
    setStatus("wait", TEXT.connecting);
    if (!$("main").querySelector(".hx-connecting")) {
      stateScreen({ title: TEXT.connecting, text: "\u00a0", stay: true });  // the line the names' progress goes on
      setStatus("wait", TEXT.connecting);
      $("main").firstChild.classList.add("hx-connecting");
    }
    const t = $("main").querySelector(".hx-connecting p");
    if (t) t.textContent = p || "\u00a0";
    return;
  }
  if (st.status === "choose") return chooseScreen(st);
  if (st.status !== "connected") return stateScreen(SCREENS[st.status] ? SCREENS[st.status](st) : SCREENS.error(st));
  setStatus("ok", connectedText(st));
  for (const id of ["rail", "btn-settings", "btn-list", "btn-tuner", "btn-stage"]) $(id).classList.remove("hidden");
  document.body.classList.remove("solo");
  renderBanners(st);
  if (!shownOnce) {  // connected (again): the open preset, or the pedal's, read from the pedal
    shownOnce = true;
    if (prefs.explain && !isPhone()) panel.toggle(true, false);
    $("main").replaceChildren(el("div", "hx-editor"));
    openPreset(editorSlot() ?? st.current ?? 0);  // draws the page again
    return;
  }
  renderRail(st);
  renderFaceplate(st);
  renderBar(st);
  panel.render();
  stage.back();
  if (!scanStep) renderSettings(st);
}

// several HX One ports and none remembered: the AC3 picker
function chooseScreen(st) {
  const group = el("div", "ports");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "MIDI ports");
  (st.ports ?? []).forEach((p, i) => {
    const lab = el("label", "port");
    const r = el("input");
    r.type = "radio"; r.name = "hx-port"; r.value = p; r.checked = i === 0;
    lab.append(r, el("span", null, p));
    group.append(lab);
  });
  stateScreen({ title: "Choose the HX One's port", text: "More than one MIDI port looks like the HX One. Pick its port; this browser remembers it.",
    extra: [group], actions: [button("Connect", "btn primary", () => {
      const picked = group.querySelector("input:checked");
      if (picked) hx.choose(picked.value).catch(() => {});
    })] });
}

// ---------------------------------------------------------------- banners
function renderBanners(st) {
  const b = [];
  if (!st.tested) {
    const bb = el("div", "banner untested");
    if (st.untested_allowed) {
      bb.append(el("span", "t", `Firmware ${st.display} hasn't been tested with Sweetspot; writes are allowed until you reload this page.`));
    } else {
      bb.append(el("span", "t", `Firmware ${st.display} hasn't been tested with Sweetspot. You can read and back up; writes are off.`),
        button("Allow writes on untested firmware", "btn small", () => openDialog(
          el("h3", null, `Allow writes on firmware ${st.display}?`),
          el("p", null, "It isn't tested with Sweetspot. Every write is still backed up first and read back. This lasts until you reload the page."),
          actions(button("Cancel", "btn", closeDialog), button("Allow", "btn primary", () => { closeDialog(); call("allow_untested", { on: true }).catch((e) => toast(errText(e), true)); })))));
    }
    b.push(bb);
  }
  $("banners").replaceChildren(...b);
}

// ---------------------------------------------------------------- writes
// A write job (save, copy, swap, restore) through the engine, with the owner's confirmations (spec AC1, AC8,
// AC9, AC14): a refusal that names the confirmation it needs asks for it, then runs the job again with it.
const PROGRESS = { backup: (s) => `Backing up ${s === "globals" ? "the settings" : n3(s)}…`, write: (s) => (s === "globals" ? "Writing settings. The pedal pauses for about 17 s." : "Writing…"), check: () => "Checking…" };
// origin: this job puts back what an earlier one changed (failed()); if it fails too, that is still what to put back
async function runWrite(op, args, { slots = [], onOk = null, label = null, origin = null } = {}) {
  const opts = { ...(args.opts ?? {}) };
  const names = S.names;  // the presets as they were called before the job
  ensurePersist();  // asked once; not waited for: the backup is stored whatever the answer
  for (;;) {
    let res;
    try {
      res = await job(() => call(op, { ...args, opts }), { stop: op === "restore" });
    } catch (e) {
      notWritten(errText(e), origin);
      return null;
    }
    if (res.outcome === "needs" || res.outcome === "stale") {
      const ok = await confirmNeeds(res, slots, op);
      if (ok === "reload") { reload(slots[0]); return res; }
      if (!ok) { if (origin) notWritten("Nothing was put back.", origin); return res; }
      opts[res.needs] = true;
      continue;
    }
    showResult(op, res, { onOk, label, names, origin });
    return res;
  }
}

function confirmNeeds(res, slots, op) {
  return new Promise((resolve) => {
    // Escape closes the dialog too: that is Cancel (the save or the model change waiting on it is over)
    const closed = () => { if (!$("dlg").open) done(false); };
    const done = (v) => { $("dlg").removeEventListener("close", closed); closeDialog(); resolve(v); };
    $("dlg").addEventListener("close", closed);
    if (res.needs === "discard_pedal_edits") {
      openDialog(el("h3", null, "The pedal's current preset"), el("p", null, res.message),
        actions(button("Cancel", "btn", () => done(false)), button(op === "save" ? "Save anyway" : "Write anyway", "btn primary", () => done(true))));
    } else if (res.needs === "overwrite") {
      const n = slots[0];
      openDialog(el("h3", null, "Changed on the pedal"), el("p", null, `Preset ${n3(n)} changed on the pedal since you opened it.`),
        actions(button("Reload", "btn", () => done("reload")), button("Overwrite", "btn primary", () => done(true))));
    } else if (res.needs === "globals_from_file") {
      openDialog(el("h3", null, "Settings from another source"), el("p", null, res.message),
        actions(button("Cancel", "btn", () => done(false)), button("Write settings anyway", "btn danger", () => done(true))));
    } else {
      openDialog(el("h3", null, "Not written"), el("p", null, res.message), actions(button("Close", "btn primary", () => done(false))));
    }
  });
}

// up to three presets by number and name, more as a count (never a bare one: U14)
function named(slots, names) {
  const presets = slots.filter((s) => s !== "globals");
  const list = presets.length > 3 ? `${presets.length} presets (${span(presets)})`
    : presets.map((s) => `${n3(s)} ${displayName(names?.[s] ?? "")}`.trim()).join(" and ");
  return [list, slots.includes("globals") ? "the settings" : ""].filter(Boolean).join(" and ");
}

// the button that puts back what a failed job changed. back: {id, slots, names, onOk}
const putBack = (back) => button("Restore previous contents", "btn danger", () => {
  closeDialog();
  runWrite("restore", { id: back.id, slots: back.slots.filter((s) => s !== "globals"), globals_: back.slots.includes("globals"), opts: { discard_pedal_edits: true } },
    { slots: back.slots, origin: back, onOk: back.onOk });
});
// a put-back that was refused or stopped: what it leaves changed on the pedal, and the offer again (R39)
const stillChanged = (back) => el("p", null, `Still to put back: ${named(back.slots, back.names)}, from ${back.id} in Backups.`);

// putting back a failed save reopens that preset from the pedal: its unsaved edits go (said every time it is offered)
const dropsEdits = (back) => (dirtySlots().has(back.reloads) ? [`Restoring also drops your unsaved edits to ${n3(back.reloads)}.`] : []);

// a write that failed after it was sent (code 5): what the job changed, and the offer to put all of that back (R39)
function failed(op, res, { names, origin }) {
  const slot = res.slot, own = op === "save" || op === "change_model";
  const head = res.outcome === "mismatch" ? `${slot === "globals" ? "The settings don't" : `${n3(slot)} doesn't`} match what was written.` : `${slot === "globals" ? "Settings" : n3(slot)}: the write didn't finish`;
  const back = origin ?? { id: res.backup_id, slots: [...res.written, slot], names };
  back.onOk ??= () => { if (own) reload(slot); };
  if (own) back.reloads = slot;
  // after a failed put-back the message names the put-back's own backup; the one to use is on the last line
  const message = origin ? res.message.replace(/[;.] its previous contents are in .*\.$/i, ".") : res.message;
  openDialog(el("div", "result bad"), actions(button("Close", "btn", closeDialog), putBack(back)));
  const line = (text) => el("div", "body2", text);
  $("dlg-body").querySelector(".result").append(el("div", "head", head), line(message),
    ...(res.written.length && !origin ? [line(`Already overwritten: ${named(res.written, names)}.`)] : []),
    ...(res.not_reloaded ? [line(res.not_reloaded)] : []),
    line(`Restore previous contents puts back ${named(back.slots, back.names)}.`),
    ...dropsEdits(back).map(line), line(`Backup: ${back.id}`));
}

function notWritten(text, origin) {
  openDialog(el("h3", null, "Not written"), el("p", null, text),
    ...(origin ? [stillChanged(origin), ...dropsEdits(origin).map((t) => el("p", null, t))] : []),
    origin ? actions(button("Close", "btn", closeDialog), putBack(origin)) : actions(button("Close", "btn primary", closeDialog)));
}

function showResult(op, res, { onOk, label, names, origin }) {
  buzz(res.code === 0 && res.outcome === "ok" ? "done" : "fail");
  const own = op === "save" || op === "change_model";  // the editor reopens the preset itself (onOk)
  const touched = [...(res.written ?? []), ...(res.code === 5 ? [res.slot] : [])];  // or may have been
  if (!own && touched.length) refreshIfWritten(touched);
  if (res.code === 0 && res.outcome === "ok") {
    const what = label ?? `${span(res.written)}`;
    const text = op === "save" ? `Saved ${what}, checked` : op === "change_model" ? `Changed ${what}, checked`
      : op === "restore" ? `Restored ${span(res.written)}, checked` : `${res.message}`;
    // R35: written, but the pedal may still play the old settings; shown longer, as there is something to do
    if (res.not_reloaded) toast(`${text.replace(/\.$/, "")}. ${res.not_reloaded}`, false, 8000); else toast(text);
    if (res.skipped.length) {
      openDialog(el("h3", null, "Some records were skipped"), ...res.skipped.map(([s, why]) => el("p", null, `${s === "globals" ? "Settings" : n3(s)}: ${why}`)),
        actions(button("Close", "btn primary", closeDialog)));
    }
    if (onOk) onOk(res);
    return;
  }
  if (res.outcome === "cancelled") {
    const all = res.written.concat([]);
    const left = origin && { ...origin, slots: origin.slots.filter((s) => !all.includes(s)) };
    if (left?.slots.length) {
      openDialog(el("h3", null, "Stopped"), el("p", null, all.length ? `Put back: ${named(all, origin.names)}.` : "Nothing was put back."), stillChanged(left), ...dropsEdits(left).map((t) => el("p", null, t)),
        ...(res.not_reloaded ? [el("p", null, res.not_reloaded)] : []), actions(button("Close", "btn", closeDialog), putBack(left)));
      return;
    }
    const last = all.filter((s) => s !== "globals").at(-1);
    const m = /Unchanged: (.*)\.$/.exec(res.message);
    openDialog(el("h3", null, "Stopped"), el("p", null, !all.length ? "Nothing was written." : `Restored ${span(all)}.${m ? ` ${m[1]} unchanged.` : ""}`), ...(res.not_reloaded ? [el("p", null, res.not_reloaded)] : []),
      actions(button("Close", "btn primary", closeDialog)));
    if (onOk && last !== undefined) onOk(res);
    return;
  }
  if (res.code === 5) { failed(op, res, { names, origin }); return; }
  notWritten(res.message, origin);
}

// a pedal job with its progress line in the bar (and a Stop button for a restore)
async function job(fn, { stop = false } = {}) {
  jobLine = { stop, stopping: false };
  stayAwake("job", true);
  lastWritten = null;
  rerender();
  try {
    return await fn();
  } finally {
    jobLine = null;
    stayAwake("job", false);
    rerender();
  }
}

function progressText(st) {
  const p = st && st.progress;
  if (!p || p.op === "scan") return busyWith(st) ? "Working…" : "";
  if (p.op === "backup") return `Backing up… ${Math.min(p.n + 1, 129)}/129`;
  if (p.op === "restore" && p.step === "write" && p.slot !== "globals") return `Restoring ${n3(p.slot)}…`;
  if (p.step && PROGRESS[p.step]) return PROGRESS[p.step](p.slot);
  return "Working…";
}

// ---------------------------------------------------------------- the bar's needs: control changes, the running job
// one at a time, in order; the Exp slider's waiting value is replaced by a newer one, a button's is never dropped
const EXP_CC = 3;
const ccQueue = [];
let ccBusy = false;
function sendCc(args) {
  if (args.num === EXP_CC && ccQueue.at(-1)?.num === EXP_CC) ccQueue.pop();
  ccQueue.push(args);
  nextCc();
}
function nextCc() {
  if (ccBusy || !ccQueue.length) return;
  ccBusy = true;
  call("cc", ccQueue.shift()).catch((e) => toast(errText(e), true)).finally(() => { ccBusy = false; nextCc(); });
}

let lastWritten = null;
const canWrite = () => Boolean(S && S.status === "connected" && (S.tested || S.untested_allowed));

function jobText(st) {
  const text = !jobLine && !busyWith(st) ? "" : jobLine && jobLine.stopping ? (lastWritten === null ? "Stopping…" : `Stopping after preset ${n3(lastWritten)}…`) : progressText(st);
  return { text, stop: Boolean(jobLine && jobLine.stop && !jobLine.stopping) };
}
function stopJob() { if (jobLine) jobLine.stopping = true; call("cancel").catch(() => {}); rerender(); }

// ---------------------------------------------------------------- the log drawer (spec AC6: the refusal count)
function logLine(line) {
  logLines.push(line);
  if (logLines.length > 500) logLines.shift();
  renderLog();
}
function renderLog() {
  const btn = $("btn-log");
  const total = S && typeof S.refusals_total === "number" ? S.refusals_total : 0;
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
  const count = el("p", "sub", `Refused: ${total}. Messages the safety check refused, in all time in this browser.`);
  const lines = el("div", "logbox");
  lines.textContent = logLines.join("\n") || "Nothing logged on this page yet.";
  box.append(head, count, lines);
  const keep = old && old.contains(document.activeElement);
  if (old) old.replaceWith(box); else $("body").append(box);
  placeDrawer(box);
  if (keep) x.focus();
}
export function placeDrawer(d) {
  const top = document.querySelector("header.top").getBoundingClientRect().bottom;
  d.style.setProperty("--set-top", `${Math.max(0, Math.round(top))}px`);
}
function openLog() { logOpen = true; $("btn-log").setAttribute("aria-expanded", "true"); renderLog(); document.querySelector("#log-drawer .set-x")?.focus(); }
function closeLog(returnFocus = true) {
  if (!logOpen) return;
  logOpen = false;
  $("log-drawer")?.remove();
  $("btn-log").setAttribute("aria-expanded", "false");
  if (returnFocus) $("btn-log").focus();
}
