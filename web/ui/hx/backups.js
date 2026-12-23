// The HX One Backups drawer (docs/hxone design §Experience, ADR-H6; spec AC7, AC8, AC10):
//   [Take a full backup] [Import…]                      Import… takes an .hx1b file, or a zip from any Sweetspot drawer
//   Last downloaded 3 days ago. 5 backups are newer.   [Download everything]                             (archive.js)
//   HX One · 2026-12-20 11:13 · 128 presets + settings · from this pedal (fw 3.83)    [Restore…] [Export] [Delete]
//   HX One · before saving 015 · 2026-12-20 12:40                                     [Restore…] [Export] [Delete]
// Restore… picker: All 128 / Choose presets…, neither picked beforehand (docs/hxone-ui spec U14), and Settings
// (globals) as a separate checkbox; then a confirmation that names what is written: "Restore 127 Spin Cycle to HX One?",
// "Restore 127 of the 128 presets (all but 005 Vital Dist) to HX One?": a count never reads like a preset number
import { $, el, button, toast, openDialog, closeDialog, actions, pickFile, n3, span, busyWith } from "./dom.js";
import { placeDrawer } from "./app.js";
import { writeZip, exportFolders } from "../../engine/zip.js";
import * as archive from "../archive.js";
import { ensurePersist, persistNote, persistWarning } from "../backups.js";
import { download } from "../download.js";

let ctx = null;
let isOpen = false;
let rows = null;     // the last list, newest first
let kept = null;     // archive.js's status(): what was sent to the owner's downloads
let notice = null;   // {text, bad}: the import result shown at the top

export function initBackups(c) { ctx = c; }
export const backupsOpen = () => isOpen;

export function openBackups() {
  isOpen = true;
  $("btn-backups").setAttribute("aria-expanded", "true");
  ensurePersist().finally(() => refresh());
  refresh();
}
export function closeBackups(returnFocus = true) {
  if (!isOpen) return;
  isOpen = false;
  $("backups-drawer")?.remove();
  $("btn-backups").setAttribute("aria-expanded", "false");
  if (returnFocus) $("btn-backups").focus();
}

async function refresh() {
  try { [rows, kept] = await Promise.all([ctx.call("backups_list"), archive.status()]); } catch (e) { rows = []; toast(ctx.errText(e), true); }
  renderBackups(ctx.getState());
}

const when = (iso) => String(iso ?? "").slice(0, 16).replace("T", " ");

function rowText(b) {
  if (b.kind === "damaged") return `HX One · ${b.id} · can't be read: ${b.error}`;
  if (b.kind === "safety") {
    const what = b.slots.length === 1 && !b.globals ? `before saving ${n3(b.slots[0])}` : `before writing ${span([...b.slots, ...(b.globals ? ["globals"] : [])])}`;
    return `HX One · ${what} · ${when(b.taken)}${b.trusted ? "" : " · from a file"}`;
  }
  const what = `${b.slots.length} presets${b.globals ? " + settings" : ""}`;
  const from = b.kind === "file" || !b.trusted ? "from a file" : `from this pedal (fw ${b.display})`;
  return `HX One · ${when(b.taken)} · ${what} · ${from}`;
}

export function renderBackups(st) {
  if (!isOpen || !st) return;
  const old = $("backups-drawer");
  const keep = old && old.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const box = el("aside", "set-drawer bk-drawer");
  box.id = "backups-drawer";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Backups");
  box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeBackups(); } });
  const head = el("div", "set-head");
  const x = button("✕", "ed-del set-x", () => closeBackups());
  x.setAttribute("aria-label", "Close the backups");
  x.dataset.key = "x";
  head.append(el("h2", null, "Backups"), x);
  const top = el("div", "bk-actions");
  const take = button("Take a full backup", "btn primary", () => takeBackup());
  take.dataset.key = "take";
  take.disabled = st.status !== "connected" || Boolean(busyWith(st));
  const imp = button("Import…", "btn", () => importFile());
  imp.dataset.key = "import";
  top.append(take, imp);
  const parts = [head, top, archive.everything({ el, button, toast, errText: ctx.errText }, kept, "hxone", refresh)];
  const warn = persistWarning(el);
  if (warn) parts.push(warn);
  if (notice) {
    const n = el("div", "banner" + (notice.bad ? " bad" : ""));
    n.setAttribute("role", "status");
    const gone = button("Dismiss", "btn small", () => { notice = null; renderBackups(ctx.getState()); });
    gone.dataset.key = "dismiss";  // the focus then goes to ✕, not out of the drawer
    n.append(el("span", "t", notice.text), gone);
    parts.push(n);
  }
  if (rows === null) parts.push(el("p", "sub", "Loading…"));
  else if (!rows.length) parts.push(el("p", "sub", "No HX One backups in this browser yet."));
  for (const b of rows ?? []) {
    const r = el("div", "bk-row");
    r.dataset.id = b.id;
    r.append(el("div", "bk-line", rowText(b)));
    const inv = Object.keys(b.invalid ?? {});
    if (inv.length) r.append(el("div", "bk-line sub warn", `Didn't pass Sweetspot's checks: ${inv.map((k) => (k === "globals" ? "settings" : n3(Number(k)))).join(", ")} (can't be restored)`));
    const btns = el("div", "bk-btns");
    const busy = st.status !== "connected" || Boolean(busyWith(st));
    const mk = (text, key, fn, disabled = false) => { const bb = button(text, "btn small", fn); bb.dataset.key = `${key}:${b.id}`; bb.disabled = disabled; btns.append(bb); return bb; };
    if (b.kind !== "damaged") {
      mk("Restore…", "restore", () => restoreDialog(b), busy);
      mk("Export", "export", () => exportBackup(b.id).catch((e) => toast(ctx.errText(e), true)));
    }
    mk("Delete", "delete", () => deleteDialog(b), st.busy_with === "restore");
    r.append(btns);
    parts.push(r);
  }
  box.append(...parts);
  placeDrawer(box);
  if (old && old.isEqualNode(box)) return;  // nothing changed: replacing a button between press and release would lose the click
  if (old) old.replaceWith(box); else $("body").append(box);
  if (keep) {  // on the same control, or on ✕ if that is gone or off now: outside the drawer, Escape wouldn't close it
    const again = box.querySelector(`[data-key="${CSS.escape(keep)}"]`);
    (again && !again.disabled ? again : x).focus();
  }
}

async function takeBackup() {
  try {
    const ref = await ctx.job(() => ctx.call("backup"));
    const done = `Backed up 128 presets + settings${Object.keys(ref.invalid).length ? ` (${Object.keys(ref.invalid).length} didn't pass the checks)` : ""}`;
    try {
      toast(`${done}. Sent ${await exportBackup(ref.id)} to your browser's downloads. Not there? Use Export in Backups.`, false, 8000);
    } catch (e) {  // it is stored all the same
      toast(done);
      toast(`Couldn't make the file: ${ctx.errText(e)} The backup is in this browser.`, true);
    }
  } catch (e) {
    toast(ctx.errText(e), true);
  }
  refresh();
}

async function importFile() {
  const f = await pickFile(".hx1b,.zip,application/zip");
  if (!f) return;
  if (f.bytes[0] === 0x50 && f.bytes[1] === 0x4b) {  // "PK": a zip, whatever it is called
    try { notice = await archive.importZip(f.bytes, f.name); } catch (e) { notice = { text: ctx.errText(e), bad: true }; }
    return refresh();
  }
  try {
    const ref = await ctx.call("import", { data: f.bytes });
    const bad = Object.keys(ref.invalid);
    await archive.notedStored(ref.id);
    notice = { text: `Imported ${f.name} (128 presets + settings)${bad.length ? `; ${bad.length} didn't pass the checks and can't be restored` : ""}.`, bad: false };
  } catch (e) {
    notice = { text: `${f.name} isn't an HX One backup: ${ctx.errText(e)}`, bad: true };
  }
  return refresh();
}

// one backup to the owner's downloads -> its file's name: a full backup or an import as its .hx1b, a pre-save one as a zip
async function exportBackup(id) {
  const ex = await ctx.call("backup_export", { id });
  const blob = ex.kind === "hx1b" ? new Blob([ex.bytes], { type: "application/octet-stream" })
    : new Blob([writeZip(exportFolders([{ folder: ex.folder, files: ex.files }]))], { type: "application/zip" });
  download({ filename: ex.name, blob });
  await archive.notedStored(id);
  if (isOpen) refresh();
  return ex.name;
}

function deleteDialog(b) {
  openDialog(el("h3", null, "Delete this backup?"), el("p", null, rowText(b)), el("p", null, "It is removed from this browser. Export it first to keep a copy."),
    actions(button("Cancel", "btn", closeDialog), button("Delete", "btn danger", async () => {
      closeDialog();
      try { await ctx.call("backup_delete", { id: b.id }); } catch (e) { toast(ctx.errText(e), true); }
      refresh();
    })));
}

// spec AC10: all, a chosen set (one of them to another slot), and the settings as a separate choice. U14: with more than
// one preset in the backup nothing is chosen at first, and Restore… waits for a choice
function restoreDialog(b) {
  const names = b.names ?? {};
  const invalid = new Set(Object.keys(b.invalid ?? {}));
  const slots = b.slots;
  const all = el("input"); all.type = "radio"; all.name = "hx-scope"; all.checked = slots.length === 1;
  const some = el("input"); some.type = "radio"; some.name = "hx-scope";
  const allLab = el("label", "hx-check"); allLab.append(all, el("span", null, b.kind === "safety" ? `All ${slots.length} in this backup` : `All ${slots.length}`));
  const someLab = el("label", "hx-check"); someLab.append(some, el("span", null, "Choose presets…"));
  const list = el("div", "list hx-pick hidden");
  const boxes = new Map();
  for (const s of slots) {
    const l = el("label", "hx-check");
    const c = el("input"); c.type = "checkbox"; c.value = String(s); c.disabled = invalid.has(String(s));
    l.append(c, el("span", "mono", `${n3(s)} ${names[s] ?? ""}${invalid.has(String(s)) ? " (didn't pass the checks)" : ""}`));
    boxes.set(s, c);
    list.append(l);
  }
  const toRow = el("label", "hx-check hidden");
  const toSel = el("select");
  toSel.setAttribute("aria-label", "To slot");
  for (let n = 0; n < 128; n++) { const o = el("option", null, n3(n)); o.value = String(n); toSel.append(o); }
  toRow.append(el("span", null, "To slot"), toSel);
  const glob = el("input"); glob.type = "checkbox"; glob.disabled = !b.globals;
  const globLab = el("label", "hx-check"); globLab.append(glob, el("span", null, "Settings (globals)"));
  if (!b.globals) globLab.classList.add("hidden");
  if (!slots.length) for (const l of [allLab, someLab]) l.classList.add("hidden");  // the settings alone
  const chosen = () => (all.checked ? slots.filter((s) => !invalid.has(String(s))) : some.checked ? slots.filter((s) => boxes.get(s).checked) : []);
  const toAnother = () => some.checked && chosen().length === 1 && !glob.checked;  // one preset and nothing else
  const go = button("Restore…", "btn primary", () => {
    const c = chosen(), to = toAnother() && Number(toSel.value) !== c[0] ? Number(toSel.value) : null;
    confirmRestore(b, c, glob.checked, to, all.checked ? slots.filter((s) => invalid.has(String(s))) : []);
  });
  const update = () => {
    list.classList.toggle("hidden", !some.checked);
    const c = chosen();
    go.disabled = !c.length && !glob.checked;
    toRow.classList.toggle("hidden", !toAnother());
    if (c.length === 1 && toRow.dataset.for !== String(c[0])) { toSel.value = String(c[0]); toRow.dataset.for = String(c[0]); }
  };
  for (const i of [all, some, glob, ...boxes.values()]) i.addEventListener("change", update);
  update();
  openDialog(el("h3", null, "Restore"), el("p", null, rowText(b)), allLab, someLab, list, toRow, globLab,
    actions(button("Cancel", "btn", closeDialog), go));
}

// what a restore writes, as the confirmation and its button say it (U14). A count is never left bare, where it could
// read like a preset number: "127 Spin Cycle", "all 128 presets", "3 presets: 009 Heliosphere, 114 Hot Springs, 127
// Spin Cycle", "127 of the 128 presets (all but 005 Vital Dist)", "40 of the 128 presets". of: the backup's presets
const NAMED = 3;  // up to this many presets, chosen or left out, are named in the text itself
function restoreText(label, slots, globals, to, of) {
  const out = of.filter((s) => !slots.includes(s));
  const settings = globals ? "the settings" : null;
  if (slots.length === 1) return [label(slots[0]) + (to !== null ? ` to slot ${n3(to)}` : ""), settings].filter(Boolean).join(" and ");
  if (slots.length > 1 && slots.length <= NAMED) {  // the settings first: the list ends the text
    return [settings, `${slots.length} presets: ${slots.map(label).join(", ")}`].filter(Boolean).join(" and ");
  }
  const presets = !slots.length ? null : !out.length ? `all ${slots.length} presets`
    : `${slots.length} of the ${of.length} presets${out.length <= NAMED ? ` (all but ${out.map(label).join(", ")})` : ""}`;
  return [presets, settings].filter(Boolean).join(" and ");
}
// the confirmation lists the presets one per line when its text doesn't name them, short of all 128
const listed = (slots) => slots.length > NAMED && slots.length < 128;

// left: the presets of "All" that didn't pass the checks
function confirmRestore(b, slots, globals, to, left) {
  const label = (s) => `${n3(s)} ${b.names?.[s] ?? ""}`.trim();
  const what = restoreText(label, slots, globals, to, b.slots);
  const parts = [el("h3", null, "Restore"), el("p", null, `Restore ${what}${to === null ? " to HX One" : ""}? ${slots.length ? "Your current presets are" : "Your current settings are"} backed up first.`)];
  if (listed(slots)) {
    const list = el("div", "list hx-what");
    list.append(...slots.map((s) => el("div", "mono", label(s))));
    parts.push(list);
  }
  if (left.length) parts.push(el("p", null, `Not restored, as they didn't pass the checks: ${left.map(label).join(", ")}.`));
  if (globals) parts.push(el("p", null, "Writing settings: the pedal pauses for about 17 s."));
  parts.push(persistNote(null));
  openDialog(...parts, actions(button("Cancel", "btn", closeDialog), button(`Restore ${what}`, "btn primary", () => {
    closeDialog();
    const written = to !== null ? [to] : [...slots, ...(globals ? ["globals"] : [])];
    ctx.runWrite("restore", { id: b.id, slots, globals_: globals, to }, { slots: written }).then(() => refresh());
  })));
}
