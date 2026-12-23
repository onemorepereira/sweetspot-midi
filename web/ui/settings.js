// Pedal settings drawer (docs/settings, layout A). Values come only from the server's state:
// null means "not known yet" and is shown as "—" (spec AC2). DOM is built with textContent only.

import { buzzRow } from "./phone.js";

let ctx = null;
let open = false;
let lastKey = null; // rebuild only when something shown changes
const pending = new Map(); // setting key -> the value being sent
let lastFocus = null; // data-f of the drawer control that last had focus (kept across rebuilds)
// A send disables the control that has focus, which drops focus to <body>. Only then may a rebuild put
// focus back; any click or focus outside the drawer cancels that, so focus never returns by itself.
let keepFocus = false;
let confirmOpen = false; // the AUTO SAVE "Turn off" confirm belongs to the drawer: it closes with it
document.addEventListener("keydown", (e) => { // Esc closes the drawer even when focus fell to <body>
  if (e.key === "Escape" && open && !confirmOpen && (document.activeElement === document.body || document.activeElement === null)) closeSettings();
});
document.addEventListener("mousedown", (e) => { const d = document.getElementById("settings-drawer"); if (!d || !d.contains(e.target)) keepFocus = false; }, true);
document.addEventListener("focusin", (e) => { const d = document.getElementById("settings-drawer"); if (!d || !d.contains(e.target)) keepFocus = false; });
const chosen = new Map(); // unknown pitch/contrast: the dropdown value picked but not yet Set (survives rebuilds)

const TYPES = ["CHROM", "GUITAR", "OPEN A", "OPEN D", "OPEN E", "OPEN G", "DADGAD"];
const ONOFF = ["OFF", "ON"];
const PEDAL_ONLY = ["OUTPUT VOLUME", "BATTERY TYPE", "BACKLIGHT", "LIBRARY SOUND", "USB MIDI CH"];
// key: [label, kind, extra]; kind "step" has [min display offset, unit], "seg" has its labels
const ROWS = {
  tuner_pitch: ["Reference pitch", "step", [430, "Hz", 20], "430–450 Hz"],
  tuner_type: ["Type", "seg", TYPES],
  tuner_flat: ["Flat tuning", "seg", ["none", "b1", "b2", "b3"]],
  tuner_output: ["While tuning", "seg", ["BYPASS", "MUTE"]],
  preselect: ["PRESELECT", "seg", ONOFF, "When on, a patch switch on the pedal needs a second press"],
  contrast: ["Contrast", "step", [1, "", 12], "1–13, as on the pedal"],
  eco: ["ECO MODE", "seg", ONOFF],
  auto_save: ["AUTO SAVE", "seg", ONOFF],
};
const LABEL = (k) => ROWS[k][0];

export function initSettings(c) {
  ctx = c;
  const btn = document.getElementById("btn-settings");
  btn.addEventListener("click", () => (open ? closeSettings() : openSettings()));
}

export function settingsOpen() { return open; }

export function openSettings() {
  const st = ctx.getState();
  if (open || !st || st.status !== "connected" || ctx.editorOpen()) return;
  open = true;
  lastKey = null;
  document.getElementById("btn-settings").setAttribute("aria-expanded", "true");
  renderSettings(st);
  const first = document.querySelector("#settings-drawer button:not(:disabled), #settings-drawer select:not(:disabled)");
  const target = first || document.querySelector("#settings-drawer .set-x");
  if (target) target.focus();
}

export function closeSettings(returnFocus = true) {
  if (!open) return;
  open = false;
  lastKey = null;
  keepFocus = false;
  chosen.clear();
  if (confirmOpen) { confirmOpen = false; ctx.closeDialog(); }
  const d = document.getElementById("settings-drawer");
  if (d) d.remove();
  const btn = document.getElementById("btn-settings");
  btn.setAttribute("aria-expanded", "false");
  if (returnFocus) btn.focus();
}

// The AUTO SAVE strip and first-edit toast text (spec AC5).
export function autoSaveText(st) {
  const v = st && st.settings_tracked && st.settings ? st.settings.auto_save : null;
  if (v === 0) return "AUTO SAVE was set OFF from this app: live edits aren't stored on the pedal.";
  if (v === 1) return "AUTO SAVE was set ON from this app: live edits are stored within about 5 seconds.";
  return "If the pedal's AUTO SAVE is on, live edits are stored within about 5 seconds. Save the patch to be sure.";
}

// The drawer overlays the board below the header (layout A); under 1100 px it is a full-height sheet (CSS).
function placeDrawer(d) {
  const top = document.querySelector("header.top").getBoundingClientRect().bottom;
  d.style.setProperty("--set-top", `${Math.max(0, Math.round(top))}px`);
}
window.addEventListener("scroll", () => { const d = document.getElementById("settings-drawer"); if (d) placeDrawer(d); }, { passive: true });
window.addEventListener("resize", () => { const d = document.getElementById("settings-drawer"); if (d) placeDrawer(d); });

export function renderSettings(st) {
  const btn = document.getElementById("btn-settings");
  const connected = st && st.status === "connected";
  btn.classList.toggle("hidden", !connected);
  const blocked = ctx.editorOpen();
  btn.disabled = blocked;
  btn.title = blocked ? "Close the editor first" : "";
  if (!connected || blocked) { if (open) closeSettings(false); return; }
  if (!open) return;
  const cur = document.getElementById("settings-drawer");
  if (cur) placeDrawer(cur); // the header can change height as its buttons show or hide
  const key = JSON.stringify([st.settings, st.settings_writable, st.settings_tracked, st.settings_sendable,
    st.firmware, st.model_supported, [...pending]]);
  if (key === lastKey) return;
  lastKey = key;
  const old = document.getElementById("settings-drawer");
  const a = document.activeElement;
  const inOld = !!(old && a && old.contains(a));
  const focusInside = inOld || (keepFocus && (a === document.body || a === null));
  if (old && a && old.contains(a) && a.dataset && a.dataset.f) lastFocus = a.dataset.f;
  const drawer = build(st);
  if (old) old.replaceWith(drawer); else document.getElementById("body").append(drawer);
  placeDrawer(drawer);
  if (focusInside && lastFocus) {
    const again = drawer.querySelector(`[data-f="${CSS.escape(lastFocus)}"]`);
    const row = lastFocus.split(":")[0]; // the control may have changed kind (dropdown -> stepper)
    const target = again && !again.disabled ? again
      : drawer.querySelector(`[data-f^="${CSS.escape(row)}:"]:not(:disabled)`);
    if (target) target.focus();
  }
}

function build(st) {
  const { el, button } = ctx;
  const box = el("aside", "set-drawer");
  box.id = "settings-drawer";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Pedal settings");
  box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeSettings(); } });
  box.addEventListener("focusin", (e) => { if (e.target.dataset && e.target.dataset.f) lastFocus = e.target.dataset.f; });
  const head = el("div", "set-head");
  const x = button("✕", "ed-del set-x", () => closeSettings());
  x.setAttribute("aria-label", "Close pedal settings");
  head.append(el("h2", null, "Pedal settings"), x);
  box.append(head);
  if (!st.settings_writable) {
    box.append(el("p", "set-why", st.model_supported
      ? `Pedal settings are proven on firmware 1.40 only; this pedal has ${st.firmware}.`
      : `This is a ${st.model}; Sweetspot only supports the MS-50G+. Viewing only.`));
  }
  box.append(el("h3", "set-sec", "TUNER"));
  for (const k of ["tuner_pitch", "tuner_type", "tuner_flat", "tuner_output"]) box.append(row(st, k));
  box.append(el("h3", "set-sec", "SYSTEM"));
  for (const k of ["preselect", "contrast", "eco", "auto_save"]) box.append(row(st, k));
  box.append(el("h3", "set-sec dim", "CHANGE ON THE PEDAL"), el("p", "set-why", "The pedal doesn't share these with the app."));
  const chips = el("div", "set-chips");
  for (const c of PEDAL_ONLY) chips.append(el("span", "set-chip", c));
  box.append(chips, ...buzzRow(() => ctx.toast("This browser can't store it: it lasts until you close the page.", true)));
  return box;
}

function hintFor(st, k, v) {
  const sendable = (st.settings_sendable || []).includes(k);
  if (!st.settings_writable) return k === "auto_save" ? "Not shared by the pedal" : "Change this on the pedal";
  if (st.settings_writable && !sendable) return "Change this on the pedal";
  if (k === "auto_save") return v === null ? "Not shared by the pedal. Set it here" : "As set from this app; changes on the pedal aren't shared";
  if (k === "tuner_flat" && st.settings.tuner_type === 0) return "Not with Chromatic";
  if (k === "tuner_flat" && st.settings.tuner_type === null) return "Set the tuner type first";
  if (v === null) return "Not known yet: change it here or on the pedal";
  return ROWS[k][3] || "";
}

function row(st, k) {
  const { el } = ctx;
  const [label, kind, extra] = ROWS[k];
  const v = st.settings ? st.settings[k] : null;
  const r = el("div", "set-row" + (pending.has(k) ? " pending" : ""));
  const left = el("div", "set-label");
  const name = el("div", null, label);
  name.id = `set-l-${k}`;
  left.append(name);
  const hint = hintFor(st, k, v);
  if (hint) left.append(el("div", "set-hint", hint));
  let disabled = !st.settings_writable || !(st.settings_sendable || []).includes(k) || pending.has(k);
  if (k === "tuner_flat" && (st.settings.tuner_type === null || st.settings.tuner_type === 0)) disabled = true;
  const ctrl = kind === "step" ? stepper(k, v, extra, disabled) : segmented(k, v, extra, disabled);
  if (pending.has(k)) r.setAttribute("aria-busy", "true");
  r.append(left, ctrl);
  return r;
}

function segmented(k, v, labels, disabled) {
  const { el, button } = ctx;
  const g = el("div", "set-seg");
  g.setAttribute("role", "radiogroup");
  g.setAttribute("aria-labelledby", `set-l-${k}`);
  if (v === null) g.append(el("span", "set-unknown", "—"));
  labels.forEach((t, i) => {
    const b = button(t, null, () => choose(k, i));
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(v === i));
    if (pending.get(k) === i) b.classList.add("sending");
    b.dataset.f = `${k}:${i}`;
    b.disabled = disabled;
    g.append(b);
  });
  return g;
}

function stepper(k, v, [base, unit, max], disabled) {
  const { el, button } = ctx;
  const show = (x) => `${base + x}${unit ? " " + unit : ""}`;
  if (v === null) { // unknown: a stepper can't step from "—" (design deviation): pick a value, then Set
    const w = el("div", "set-pick");
    const s = el("select", "set-select");
    s.setAttribute("aria-labelledby", `set-l-${k}`);
    s.dataset.f = `${k}:sel`;
    const none = el("option", null, "—");
    none.value = "";
    s.append(none);
    for (let x = 0; x <= max; x++) { const o = el("option", null, show(x)); o.value = String(x); s.append(o); }
    if (pending.has(k)) s.value = String(pending.get(k));
    else if (chosen.has(k)) s.value = String(chosen.get(k));
    s.disabled = disabled;
    // arrow keys on a closed select fire "change": nothing is sent until Set is pressed
    const go = button("Set", "btn small", () => { if (s.value !== "") choose(k, Number(s.value)); });
    go.dataset.f = `${k}:set`;
    go.disabled = disabled || s.value === "";
    s.addEventListener("change", () => {
      if (s.value === "") chosen.delete(k); else chosen.set(k, Number(s.value));
      go.disabled = disabled || s.value === "";
    });
    w.append(s, go);
    return w;
  }
  const w = el("div", "set-step");
  const minus = button("−", "set-sb", () => choose(k, v - 1));
  minus.setAttribute("aria-label", `${LABEL(k)} down`);
  minus.dataset.f = `${k}:-`;
  minus.disabled = disabled || v <= 0;
  const val = el("span", "set-val" + (pending.has(k) ? " sending" : ""), show(pending.has(k) ? pending.get(k) : v));
  val.setAttribute("aria-live", "polite");
  const plus = button("+", "set-sb", () => choose(k, v + 1));
  plus.setAttribute("aria-label", `${LABEL(k)} up`);
  plus.dataset.f = `${k}:+`;
  plus.disabled = disabled || v >= max;
  w.append(minus, val, plus);
  return w;
}

function choose(k, value) {
  const st = ctx.getState();
  if (pending.has(k)) return;
  if (k === "auto_save" && value === 0) {
    const { el, button, openDialog, closeDialog, actions } = ctx;
    const go = button("Turn off", "btn primary", () => { confirmOpen = false; closeDialog(); send(k, value); });
    const cancel = button("Cancel", "btn", () => { confirmOpen = false; closeDialog(); });
    confirmOpen = true;
    document.getElementById("dlg").addEventListener("close", () => { confirmOpen = false; }, { once: true });
    openDialog(el("h2", null, "Turn AUTO SAVE off?"),
      el("p", null, "Knob changes you make in the app or on the pedal are lost when you switch patches, unless you save the patch."),
      actions(cancel, go));
    return;
  }
  if (st.settings && st.settings[k] === value && k !== "auto_save") return;
  send(k, value);
}

function send(k, value) {
  const d = document.getElementById("settings-drawer");
  keepFocus = !!(d && d.contains(document.activeElement));
  pending.set(k, value);
  chosen.delete(k);
  renderSettings(ctx.getState());
  ctx.call("set_setting", { key: k, value })
    .catch((e) => ctx.toast((e && e.error) || String(e), true))
    .finally(() => { pending.delete(k); renderSettings(ctx.getState()); keepFocus = false; });
}
