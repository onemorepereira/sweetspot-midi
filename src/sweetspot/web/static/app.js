// Sweetspot browser app. DOM is built with textContent only (patch names are untrusted).
import { buildControls } from "./controls.js";
import { afterRestore, connectionLost, editorOpen, initEditor, newPatch, openEditor } from "./editor.js";
import { autoSaveText, initSettings, renderSettings } from "./settings.js";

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
const pad = (n) => String(n).padStart(2, "0");
// A patch memory as the pedal's screen numbers it: slot 0-99 shows as 01-100 (internally slots stay 0-99).
const num = (slot) => String(slot + 1).padStart(2, "0");
const NAME_OK = /^[A-Za-z0-9 !%&'+,\-.=_]*$/;

// ---------------------------------------------------------------- connection
const LAUNCH = "sweetspot.launch", SESSION = "sweetspot.session";
(function takeToken() {
  const m = location.hash.match(/^#t=([A-Za-z0-9_-]+)$/);
  if (m) sessionStorage.setItem(LAUNCH, m[1]);
  if (location.hash) history.replaceState(null, "", location.pathname);
})();

let ws = null, nextId = 1, everConnected = false;
const pending = new Map();
let S = null; // latest state from the server

function connect() {
  const session = sessionStorage.getItem(SESSION), launch = sessionStorage.getItem(LAUNCH);
  if (!session && !launch) return screen("noToken");
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.addEventListener("open", () => ws.send(JSON.stringify(session ? { op: "hello", session } : { op: "hello", token: launch })));
  ws.addEventListener("message", (ev) => onMessage(JSON.parse(ev.data)));
  ws.addEventListener("close", (ev) => {
    for (const p of pending.values()) p.reject({ kind: "notfound", error: "Lost connection to Sweetspot." });
    pending.clear();
    S = null; // nothing from the old session stays usable (the settings drawer reads it)
    if (ev.code === 4401) {
      if (session) { sessionStorage.removeItem(SESSION); return connect(); }
      sessionStorage.removeItem(LAUNCH);
      return screen(ev.reason === "link already used" ? "linkUsed" : "noToken");
    }
    screen(everConnected ? "stopped" : "noServer");
  });
}

function call(op, args = {}) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject({ kind: "notfound", error: "Not connected to Sweetspot." });
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, op, args }));
  });
}

function onMessage(m) {
  if (m.type === "hello") { sessionStorage.setItem(SESSION, m.session); sessionStorage.removeItem(LAUNCH); everConnected = true; return; }
  if (m.type === "state") return render(m);
  if (m.type === "log") return logLine(m.line);
  if (m.type === "warning") return toast(m.text, true);
  if ("id" in m && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.ok ? p.resolve(m.result) : p.reject(m);
  }
}

// ---------------------------------------------------------------- toasts
function toast(text, bad = false) {
  const t = el("div", "toast" + (bad ? " bad" : ""), text);
  $("toasts").append(t);
  setTimeout(() => t.remove(), bad ? 8000 : 4000);
}
const errText = (e) => (e && e.error) || String(e);

// ---------------------------------------------------------------- whole-page states
const SCREENS = {
  noToken: ["Open the link from your terminal", "Open the link printed in the terminal where `sweetspot ui` is running.", null],
  linkUsed: ["This link was already used", "Press Ctrl-C in the terminal and start `uv run sweetspot ui` again, or use the tab that's already open.", null],
  stopped: ["Sweetspot stopped", "Start it again with `uv run sweetspot ui` and use the new link it opens.", null],
  noServer: ["Can't reach Sweetspot", "Start it with `uv run sweetspot ui` and use the link it opens.", null],
  not_found: ["Pedal not found", "Connect the MS-50G+ by USB and press Retry. If it was plugged in after Sweetspot started and Retry doesn't find it, restart `uv run sweetspot ui`.", "Retry"],
  busy: ["The pedal is in use", "Another Sweetspot command is using the pedal. Close it and press Retry.", "Retry"],
};
let lastScreen = null;
function screen(kind) {
  lastScreen = kind;
  const [title, text, action] = SCREENS[kind];
  setStatus(kind === "busy" || kind === "not_found" ? "bad" : "bad", title);
  for (const id of ["rail", "tempo", "btn-tuner", "btn-backup", "btn-restore"]) $(id).classList.add("hidden");
  showTuner(false);
  renderSettings(null); // whole-page states: no drawer
  $("banners").replaceChildren();
  const box = el("div", "state-screen");
  box.append(el("h2", null, title), el("p", null, text));
  if (kind === "not_found" && S && S.ports_seen && S.ports_seen.length) {
    box.append(el("p", null, "MIDI ports this computer lists (start with `sweetspot --port \"NAME\" ui` to pick one):"));
    for (const p of S.ports_seen) box.append(el("code", null, p));
  }
  if (action) box.append(button(action, "btn primary", () => { call("connect").catch(() => {}); }));
  if (editorOpen()) {  // the editor stays on screen with its own notice; this state goes above it
    connectionLost();
    $("banners").replaceChildren(box);
    return;
  }
  $("main").replaceChildren(box);
  boardKey = null;
}
function setStatus(kind, text) {
  $("status-led").className = "led" + (kind === "ok" ? " ok" : kind === "wait" ? " pulse" : " bad");
  $("status-text").textContent = text;
}

// ---------------------------------------------------------------- render
let boardKey = null; // rebuild the effect board only when the chain itself changes
const controls = new Map(); // key -> {api, p, inflight, queued, stateValue}
const writesAllowed = () => S && S.model_supported && (S.firmware_tested || S.allow_untested_firmware);

function render(st) {
  S = st;
  if (st.status !== "connected") { closeMenu(); return screen(st.status === "busy" ? "busy" : "not_found"); }
  setStatus("ok", `${st.model} · firmware ${st.firmware} · Connected`);
  for (const id of ["rail", "btn-backup", "btn-restore"]) $(id).classList.remove("hidden");
  $("tempo").classList.toggle("hidden", !st.patch || !!st.patch.error);
  $("btn-tuner").classList.toggle("hidden", !st.model_supported);
  $("btn-restore").disabled = !writesAllowed();
  $("btn-backup").disabled = !st.model_supported;
  $("btn-load").disabled = !writesAllowed();
  renderBanners(st);
  renderRail(st);
  if (st.patch && !st.patch.error) setTempo(st.patch.tempo, st.selected);
  if (!editorOpen()) renderMain(st); // the editor replaces the board, so its live controls are hidden
  renderSettings(st);
  const strip = editorOpen() ? null : document.querySelector("#main .autosave-strip .t"); // board only
  if (strip) strip.textContent = autoSaveText(st); // the board is rebuilt only when its chain changes
  if (st.last_result && !resultShown) showResult(st.last_result);
}

function renderBanners(st) {
  const b = [];
  if (!st.model_supported) b.push([`This is a ${st.model}; Sweetspot only supports the MS-50G+. Viewing only.`, false]);
  else if (!st.firmware_tested) {
    b.push([st.allow_untested_firmware
      ? `Firmware ${st.firmware} isn't tested with Sweetspot; writing is allowed because you started it with --allow-untested-firmware.`
      : `Firmware ${st.firmware} isn't tested with Sweetspot: viewing and live control work; writing patches is off.`, false]);
  }
  $("banners").replaceChildren(...b.map(([t, bad]) => el("div", "banner" + (bad ? " bad" : ""), t)));
}

function renderRail(st) {
  const rows = $("rows");
  const used = st.library.filter((r) => r.state === "ok" && !r.empty).length;
  $("lib-count").textContent = `Library · ${used} patches`;
  // Only when something in it changed: a row replaced between mouse down and mouse up loses the click.
  const key = JSON.stringify([st.library, st.selected, st.model_supported, writesAllowed()]);
  if (key === railKey) return;
  const keep = openMenuSlot;
  // The rows are rebuilt: put keyboard focus back on the same row's control.
  const a = document.activeElement;
  const fr = rows.contains(a) ? a.closest(".row") : null;
  const focusSlot = fr ? fr.dataset.slot : null;
  const oldMenu = fr ? fr.querySelector(".menu") : null;
  const menuIndex = oldMenu && oldMenu.contains(a) ? [...oldMenu.querySelectorAll("button")].indexOf(a) : -1;
  const focusPlay = fr ? a.classList.contains("play") : false;
  rows.replaceChildren(...st.library.map((r) => railRow(r, st)));
  railKey = key;
  if (keep !== null) openMenu(keep, false);  // reopen without moving focus: focus may be on a knob
  if (focusSlot !== null) {
    const row = rows.querySelector(`.row[data-slot="${focusSlot}"]`);
    const menu = row && row.querySelector(".menu");
    const target = !row ? null
      : menuIndex >= 0 && menu ? enabledOr(menu.querySelectorAll("button")[menuIndex], row.querySelector(".more"))
      : focusPlay ? row.querySelector(".play") : row.querySelector(".more");
    if (target) target.focus({ preventScroll: true });
  }
  if (st.selected !== lastScrolled) {  // keep the playing patch in view when it changes
    lastScrolled = st.selected;
    const row = rows.querySelector(`.row[data-slot="${st.selected}"]`);
    if (row) row.scrollIntoView({ block: "center" });
  }
}
let lastScrolled = null;
let railKey = null;  // what the list shows

function railRow(r, st) {
  const sel = r.slot === st.selected;
  const row = el("div", "row" + (sel ? " sel" : "") + (r.empty ? " empty" : "") + (r.state !== "ok" ? " bad" : ""));
  row.dataset.slot = r.slot;
  const play = button(null, "play", () => select(r.slot));
  const dot = el("span", "led" + (sel ? " amber" : ""));
  if (!sel) dot.style.background = "transparent";
  play.append(dot, el("span", "num", num(r.slot)), el("span", "nm", r.name));
  play.setAttribute("aria-current", sel ? "true" : "false");
  play.addEventListener("keydown", (e) => {
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const next = document.querySelector(`.row[data-slot="${r.slot + d}"] .play`);
    if (next) next.focus();
  });
  const more = button("⋯", "more", (e) => { e.stopPropagation(); openMenuSlot === r.slot ? closeMenu() : openMenu(r.slot); });
  more.setAttribute("aria-label", `Actions for slot ${num(r.slot)}`);
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  row.append(play, more);
  return row;
}

let openMenuSlot = null;
const enabledOr = (b, fallback) => (b && !b.disabled ? b : fallback);  // focus() on a disabled button does nothing
function openMenu(slot, focusFirst = true) {
  closeMenu();
  const row = document.querySelector(`.row[data-slot="${slot}"]`);
  const r = S && S.library[slot];
  if (!row || !r) return;
  openMenuSlot = slot;
  row.querySelector(".more").setAttribute("aria-expanded", "true");
  const m = el("div", "menu");
  m.setAttribute("role", "menu");
  const playing = slot === S.selected, canWrite = writesAllowed();
  const item = (text, fn, disabled) => {
    // Focus goes back to ⋯ before the menu goes away; a dialog that opens then takes it.
    const b = button(text, null, () => { row.querySelector(".more").focus(); closeMenu(); fn(); });
    b.setAttribute("role", "menuitem");
    b.disabled = !!disabled;
    m.append(b);
    return b;
  };
  if (r.empty) item("New patch…", () => newPatch(slot), !canWrite);
  else item("Edit patch…", () => openEditor(slot), r.state !== "ok" || !canWrite);
  if (!r.empty) {  // an Empty slot offers New, Load and Play only (approved actions board)
    item(`Rename “${r.name}”…`, () => renameDialog(slot), playing || r.state !== "ok" || !canWrite);
    item("Copy to…", () => copyDialog(slot), r.state !== "ok" || !canWrite);
  }
  item(`Load a patch into slot ${num(slot)}…`, () => loadDialog(slot), playing || r.state === "unreadable" || !canWrite);
  if (!r.empty) {
    const erase = item("Erase…", () => eraseDialog(slot), playing || r.state === "unreadable" || !canWrite);
    erase.classList.add("danger-item");
  }
  item("Play this patch", () => select(slot), playing || !S.model_supported);
  if (playing) m.append(el("div", "hint", "Switch to another patch first — the pedal would save over it."));
  if (r.state === "unreadable") {
    m.append(el("div", "hint", "The pedal doesn't answer for this slot. It can only be replaced from the terminal, without a backup. Stop the app first (Ctrl-C), then run:"));
    m.append(el("code", null, `uv run sweetspot write <patch.bin> ${num(slot)} --overwrite-unreadable --yes`));
  }
  if (!canWrite && S.model_supported) m.append(el("div", "hint", "Writing is off for this firmware."));
  row.append(m);
  const first = m.querySelector("button:not(:disabled)");
  if (first && focusFirst) first.focus();
  m.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeMenu(); row.querySelector(".more").focus(); } });
}
function closeMenu() {
  document.querySelectorAll(".menu").forEach((m) => m.remove());
  document.querySelectorAll('.more[aria-expanded="true"]').forEach((b) => b.setAttribute("aria-expanded", "false"));
  openMenuSlot = null;
}
document.addEventListener("click", (e) => { if (!e.target.closest(".menu")) closeMenu(); });

function renderMain(st) {
  const p = st.patch;
  if (!p || p.error) {
    const errKey = JSON.stringify(["error", st.selected, p && p.error, st.last_backup, st.model_supported]);
    if (errKey !== boardKey) {  // rebuilding on every push would drop focus from the backup button
      $("main").replaceChildren(el("div", "state-screen", p && p.error ? p.error : "Can't show this pedal's patches."), autoSaveNote(st));
      boardKey = errKey;
    }
    return;
  }
  const key = JSON.stringify([st.selected, p.name, p.effects.map((e) => [e.index, e.id, e.params.length])]);
  if (key !== boardKey) { buildBoard(st); boardKey = key; }
  for (const fx of p.effects) {
    const card = document.querySelector(`.card[data-effect="${fx.index}"]`);
    if (!card) continue;
    applyState(`${fx.index}:0`, fx.enabled ? 1 : 0);
    for (const prm of fx.params) applyState(`${fx.index}:${prm.no}`, prm.value);
  }
}

function buildBoard(st) {
  const p = st.patch;
  controls.clear();
  const live = st.model_supported;
  const head = el("div", "board-head");
  const titles = el("div");
  titles.append(el("div", "kicker", `PATCH ${num(st.selected)}`), el("h1", null, p.name));
  const row = st.library[st.selected] || {};
  const edit = row.empty ? button("New patch…", "btn", () => newPatch(st.selected)) : button("Edit patch", "btn", () => openEditor(st.selected));
  edit.disabled = !writesAllowed();
  head.append(titles, edit);
  const chain = el("div", "chain-label");
  chain.append(el("span", null, "IN"), el("span", "ln"), el("span", null, `SIGNAL CHAIN · ${p.effects.length} OF 6`), el("span", "ln r"), el("span", null, "OUT"));
  const board = el("div", "board");
  for (const fx of p.effects) board.append(effectCard(fx, live, st.selected));
  for (let i = p.effects.length; i < 6; i++) board.append(el("div", "empty-slot", `Slot ${pad(i + 1)} · empty`));
  $("main").replaceChildren(head, chain, board, autoSaveNote(st));
}

// AC7: this strip is on screen whenever a pedal is connected, even when the patch can't be shown.
function autoSaveNote(st) {
  const note = el("div", "note autosave-strip");
  const lb = st.last_backup ? `Last backup ${st.last_backup.replace("T", " ")}` : "No backup yet";
  note.append(el("span", "t", autoSaveText(st)), el("span", null, lb));
  const take = button("Take a backup", "btn small", doBackup);
  take.disabled = !st.model_supported;
  note.append(take);
  return note;
}

function effectCard(fx, live, slot) {
  const card = el("section", "card" + (fx.enabled ? "" : " off"));
  card.dataset.effect = fx.index;
  const h = el("div", "card-head");
  const onoff = button(null, "onoff");
  const led = el("span", "led");
  onoff.append(led, el("span", null, "ON"));
  onoff.setAttribute("aria-label", `${fx.name} on`);
  onoff.disabled = !live;
  h.append(el("span", "n", pad(fx.index + 1)), el("h2", null, fx.name), onoff);
  card.append(h);
  const sw = {
    el: onoff, active: false,
    set(v) { onoff.setAttribute("aria-pressed", String(!!v)); led.className = "led" + (v ? " amber" : ""); onoff.lastChild.textContent = v ? "ON" : "OFF"; card.classList.toggle("off", !v); },
    setPending() {},
  };
  let on = fx.enabled ? 1 : 0;
  sw.set(on);
  // Toggle from what is shown: a pedal-side change or a refused edit may have changed it since the last click.
  onoff.addEventListener("click", () => { on = onoff.getAttribute("aria-pressed") === "true" ? 0 : 1; sw.set(on); sendLive(onoffCtl, on); });
  const onoffCtl = register(`${fx.index}:0`, sw, { fx, no: 0, slot }, on);
  const ctl = new Map();  // param no -> its control on this board
  const built = buildControls(fx, { readOnly: !live || !fx.known,
    onChange: (no, v) => sendLive(ctl.get(no), v), onRelease: (no) => settle(ctl.get(no)) });
  if (built.wide) card.classList.add("wide");
  for (const prm of fx.params) ctl.set(prm.no, register(`${fx.index}:${prm.no}`, built.apis.get(prm.no), { fx, no: prm.no, slot }, prm.value));
  card.append(...built.nodes);
  if (!fx.known) card.append(el("div", "unknown", "This effect isn't in Sweetspot's effect map: its values are shown read-only (unknown)."));
  return card;
}

// ---------------------------------------------------------------- live edits: one in flight per control
// Each control belongs to the patch its board was built for (target.slot): once the board is rebuilt, nothing the
// old control still holds (a queued value, a knob being dragged) may reach the new patch.
function register(key, api, target, value) {
  const c = { key, api, target, inflight: false, queued: null, stateValue: value };
  controls.set(key, c);
  return c;
}
const onBoard = (c) => controls.get(c.key) === c;

function applyState(key, value) {
  const c = controls.get(key);
  if (!c) return;
  c.stateValue = value;
  if (!c.api.active && !c.inflight && c.queued === null) c.api.set(value);
}
function settle(c) {
  if (onBoard(c) && !c.api.active && !c.inflight && c.queued === null) c.api.set(c.stateValue);
}

let autoSaveNoted = false;
function sendLive(c, value) {
  if (!onBoard(c)) return;
  if (!autoSaveNoted) { autoSaveNoted = true; toast(autoSaveText(S)); }
  if (c.inflight) { c.queued = value; return; }
  c.inflight = true;
  c.api.setPending(true);
  const fx = c.target.fx;
  call("set_param", { effect: fx.index, param: c.target.no, value, effect_id: fx.id, slot: c.target.slot })
    .then(() => { if (c.queued !== null && !onBoard(c)) toast("The patch changed: your last change wasn't sent.", true); },
      (e) => toast(errText(e), true))
    .finally(() => {
      const q = c.queued;
      c.inflight = false;
      c.queued = null;
      if (q !== null && onBoard(c)) { sendLive(c, q); return; }
      c.api.setPending(false);
      settle(c);
    });
}

// tempo spin control
let tempoVal = 120, tempoInflight = false, tempoQueued = null, tempoActive = false, tempoPushed = 120;
let tempoSlot = null;  // the patch whose tempo is shown; a drag or a waiting change ends when it changes
function setTempo(v, slot) {
  if (slot !== tempoSlot) { tempoSlot = slot; tempoActive = false; tempoQueued = null; }
  tempoPushed = v;  // the pedal's tempo, as last pushed; a failed change reverts to it
  if (tempoActive || tempoInflight || tempoQueued !== null) return;
  tempoVal = v;
  drawTempo();
}
function drawTempo() {
  $("tempo-v").textContent = tempoVal;
  $("tempo").setAttribute("aria-valuenow", String(tempoVal));
}
function changeTempo(v) {
  v = Math.max(40, Math.min(250, Math.round(v)));
  if (v === tempoVal || !S || !S.model_supported) return;
  tempoVal = v;
  drawTempo();
  if (tempoInflight) { tempoQueued = v; return; }
  tempoInflight = true;
  let failed = false;
  const slot = tempoSlot;
  call("set_tempo", { bpm: v, slot }).catch((e) => { failed = true; toast(errText(e), true); }).finally(() => {
    tempoInflight = false;
    if (tempoQueued !== null) { const q = tempoQueued; tempoQueued = null; tempoVal = tempoPushed; changeTempo(q); drawTempo(); }
    else if ((failed || slot !== tempoSlot) && !tempoActive) { tempoVal = tempoPushed; drawTempo(); }
  });
}
(function tempoInput() {
  const t = $("tempo");
  let y0 = 0, v0 = 0;
  t.addEventListener("pointerdown", (e) => { t.setPointerCapture(e.pointerId); tempoActive = true; y0 = e.clientY; v0 = tempoVal; });
  t.addEventListener("pointermove", (e) => { if (tempoActive) changeTempo(v0 - (e.clientY - y0) / 2); });
  // On release, show the pedal's tempo unless a change is still on its way (a failure while held left nothing to revert to).
  const end = () => {
    tempoActive = false;
    if (!tempoInflight && tempoQueued === null && tempoVal !== tempoPushed) { tempoVal = tempoPushed; drawTempo(); }
  };
  t.addEventListener("pointerup", end);
  t.addEventListener("pointercancel", end);
  t.addEventListener("wheel", (e) => { e.preventDefault(); if (e.deltaY) changeTempo(tempoVal + (e.deltaY < 0 ? 1 : -1)); }, { passive: false });
  t.addEventListener("keydown", (e) => {
    const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 }[e.key];
    if (d) { e.preventDefault(); changeTempo(tempoVal + d); }
    if (e.key === "Enter") {
      const v = prompt("Tempo (40–250 BPM)", String(tempoVal));
      if (v !== null && /^\d+$/.test(v.trim())) changeTempo(Number(v));
    }
  });
})();

// ---------------------------------------------------------------- header actions
function select(slot) { closeMenu(); call("select", { slot }).catch((e) => toast(errText(e), true)); }

let tunerOn = false;
$("btn-tuner").addEventListener("click", () => {
  const next = !tunerOn;
  call("tuner", { on: next }).then(() => showTuner(next)).catch((e) => toast(errText(e), true));
});
function showTuner(on) {  // off again whenever the pedal goes away: the next click must turn it on
  tunerOn = on;
  $("btn-tuner").setAttribute("aria-pressed", String(on));
  $("btn-tuner").classList.toggle("on", on);
}
function doBackup() {
  toast("Backing up all 100 slots…");
  call("backup").then((r) => toast(`Backed up 100 slots to ${r.dir}`)).catch((e) => toast(errText(e), true));
}
$("btn-backup").addEventListener("click", doBackup);
$("btn-restore").addEventListener("click", restoreDialog);
$("btn-load").addEventListener("click", () => {
  const empty = S && S.library.find((r) => r.empty && r.slot !== S.selected);
  loadDialog(empty ? empty.slot : null);
});

// ---------------------------------------------------------------- dialogs
const dlg = $("dlg");
let dlgLocked = false;
dlg.addEventListener("cancel", (e) => { if (dlgLocked) e.preventDefault(); });
dlg.addEventListener("close", () => { if (resultShown) { resultShown = false; call("dismiss_result").catch(() => {}); } });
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
  const go = onceButton(`Rename slot ${num(slot)}`, "btn primary", () => planId && runWrite(planId, slot), () => planId !== null);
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
  openDialog(el("div", "kicker", `SLOT ${num(slot)}`), label, meta, preview, actions(button("Cancel", "btn", closeDialog), go));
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
    const o = el("option", null, `${num(r.slot)} · ${r.name}`);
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
        if (!b.files.length) { list.textContent = "No patch files in the backup folder yet."; return; }
        list.replaceChildren(...b.files.map((f) => {
          const pick = button(null, "pick");
          pick.setAttribute("aria-pressed", "false");
          const two = el("span", "two");
          const m = /slot-(\d{2})\.bin$/.exec(f.path); // file names keep the internal 0-99 number
          two.append(el("span", null, m ? `${f.name} · from patch ${num(Number(m[1]))}` : f.name), el("span", "sub", f.path));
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
  const go = onceButton(label || `Write to slot ${num(slot)}`, "btn primary", () => (sw ? runSwitch(res, slot) : runWrite(res.plan_id, slot)));
  const parts = [el("h3", null, "Review")];
  if (res.replaces) parts.push(el("p", null, `Replaces ${num(slot)} “${res.replaces}”.`));
  parts.push(sw ? el("div", "banner", res.message) : el("p", null, `${res.message}.`),
    el("p", "sub", "The current contents are backed up first, and the slot is read back to check."));
  openDialog(...parts, actions(button("Cancel", "btn", closeDialog), go));
}
function runSwitch(res, slot) {
  running(`Restoring patch ${num(slot)} (switching to ${num(res.mm)})…`);
  call("run_switch_write", { plan_id: res.plan_id }).then((r) => { dlgLocked = false; showResult({ op: "write", ...r }); afterRestore(slot); })
    .catch((e) => { dlgLocked = false; showResult(failure("write", e, slot)); });
}

function copyDialog(source) {
  const sel = el("select");
  sel.setAttribute("aria-label", "Copy into slot");
  for (const r of S.library) {
    if (r.slot === source) continue;
    const o = el("option", null, `${num(r.slot)} · ${r.name}${r.slot === S.selected ? " (playing)" : ""}`);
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
      if (!open()) return;
      if (res.noop) { toast(res.message); closeDialog(); } else runWrite(res.plan_id, slot);
    }));
  openDialog(el("h3", null, `Erase patch ${num(slot)} “${r.name}”?`),
    el("p", null, "The slot becomes an Empty patch, like the pedal's ERASE PATCH. A backup is taken first, and you can bring it back with “Restore previous contents”."),
    actions(button("Cancel", "btn", closeDialog), go));
}

let logBox = null;
function logLine(line) { if (logBox) { logBox.textContent += line + "\n"; logBox.scrollTop = logBox.scrollHeight; } }
function running(title) {
  logBox = el("div", "logbox");
  const head = el("div", "result neutral");
  const h = el("div", "head");
  h.append(el("span", "spin"), el("span", null, title));
  head.append(h, el("div", "body2", "Don't unplug the pedal. This takes a few seconds (it waits for the pedal's AUTO SAVE)."));
  openDialog(head, logBox);
  dlgLocked = true;
}

let resultShown = false;
// A refusal before anything was sent ("usage"/"op") means nothing was written. Anything else (lost
// connection, pedal gone, internal error) can't tell us what happened: never claim "not written".
const UNKNOWN = "The outcome is unknown: Sweetspot lost track of the write. The terminal where `sweetspot ui` runs printed the result. To check the pedal from the terminal, stop the app first (Ctrl-C), then run `uv run sweetspot list`.";
function failure(op, e, slot) {
  if (e.kind === "usage" || e.kind === "op") return { op, code: 2, message: errText(e), slot };
  return { op, code: 5, message: `${errText(e)} ${UNKNOWN}`, slot };
}
function runWrite(planId, slot) {
  running(`Writing slot ${num(slot)}…`);
  call("run_write", { plan_id: planId }).then((r) => { dlgLocked = false; showResult({ op: "write", ...r }); afterRestore(slot); })
    .catch((e) => { dlgLocked = false; showResult(failure("write", e, slot)); });
}

const MEANING = { 0: "verified", 2: "nothing was written", 4: "not written", 5: "outcome uncertain", 6: "partly restored" };
function showResult(r) {
  resultShown = true;
  const ok = r.code === 0, bad = r.code === 5 || r.code === 6;
  const box = el("div", "result " + (ok ? "ok" : bad ? "bad" : "neutral"));
  const title = r.op === "restore" ? `Restore: ${MEANING[r.code] || "exit " + r.code}` :
    ok ? `Slot ${num(r.slot)} written — verified` : bad ? `Slot ${num(r.slot)}: outcome uncertain` : `Slot ${num(r.slot)}: ${MEANING[r.code] || "exit " + r.code}`;
  box.append(el("div", "head", title), el("div", "body2", r.message));
  for (const w of r.warnings || []) box.append(el("div", "body2", "Warning: " + w));
  if (r.op === "restore" && r.results) for (const x of r.results) box.append(el("div", "body2 mono", `exit ${x.code}: ${x.message}`));
  const btns = [];
  const cmd = /restore with: (.+)$/.exec(r.message || "");
  if (cmd) {
    box.append(el("code", null, cmd[1]));
    btns.push(button("Copy command", "btn", () => navigator.clipboard && navigator.clipboard.writeText(cmd[1]).then(() => toast("Copied."))));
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

function restoreDialog() {
  const list = el("div", "list", "Loading backups…");
  openDialog(el("h3", null, "Restore from a backup"), el("p", null, "Pick a full backup. You'll see exactly which slots change before anything is written."), list,
    actions(button("Cancel", "btn", closeDialog)));
  call("list_backups").then((b) => {
    if (!b.full.length) { list.textContent = "No full backups yet. Use Backup to take one."; return; }
    list.replaceChildren(...b.full.map((f) => {
      const pick = button(null, "pick");
      const two = el("span", "two");
      two.append(el("span", null, f.dir), el("span", "sub", f.created || ""));
      pick.append(two, el("span", "tag" + (f.tag === "signed by this install" ? " good" : ""), f.tag));
      pick.addEventListener("click", () => planRestore(f));
      return pick;
    }));
  }).catch((e) => { list.textContent = errText(e); });
}

function planRestore(f) {
  call("plan_restore", { backup_id: f.id }).then((p) => {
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
    const go = button(`Restore ${p.plan.length} slot${p.plan.length === 1 ? "" : "s"}`, "btn primary", () => {
      running("Restoring…");
      call("run_restore", { plan_id: p.plan_id }).then((r) => { dlgLocked = false; showResult({ op: "restore", ...r }); })
        .catch((e) => { dlgLocked = false; showResult(failure("restore", e)); });
    });
    openDialog(...parts, actions(button("Cancel", "btn", closeDialog), go));
  }).catch((e) => toast(errText(e), true));
}

initEditor({ call, el, button, onceButton, pad, num, toast, openDialog, closeDialog, actions, running, failure,
  showResult: (r) => { dlgLocked = false; showResult(r); }, getState: () => S,
  onClose: () => { boardKey = null; if (S) render(S); else screen(lastScreen); }, onOpen: () => renderSettings(S) });
initSettings({ call, el, button, toast, openDialog, closeDialog, actions, getState: () => S, editorOpen });
connect();
