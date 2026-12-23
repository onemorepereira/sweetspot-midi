// The Backups drawer (design "Experience", approved layout A, with its additions): full backups, the
// backups taken before writes, interrupted ("Incomplete") full backups, import and export, delete, the
// storage note and the persist() warning (spec AC10, AC11, AC12, AC16), and what isn't in a file yet, with Download
// everything (archive.js). Text only through textContent.
import * as archive from "./archive.js";
import { download } from "./download.js";

let ctx = null;
let open = false;
let listed = null;        // the last backups_list result
let kept = null;          // archive.js's status(): what was sent to the owner's downloads
let importNote = null;    // {text, bad} shown at the top until dismissed
let seq = 0;              // the newest listing wins
let lastKey = null;
let asked = false;        // persist() asked on this page (AC10: the first drawer opening or first write confirm)
let persisted = null;     // its answer: true, false, or null before asking

export const TEXT = {
  may_clear: "This browser may clear stored backups.",
  second_tab: "Import and delete work in the tab that has the pedal.",
  in_use: "In use by the running job.",
};

export function initBackups(c) {
  ctx = c;
  const btn = document.getElementById("btn-backups");
  btn.addEventListener("click", () => (open ? closeBackups() : openBackups()));
  if (navigator.storage && navigator.storage.persisted) {
    navigator.storage.persisted().then((p) => { if (p) { persisted = true; ctx.app.engine.set_persisted(true); } }).catch(() => {});
  }
}

// spec AC10 "Keep backups": ask for persistent storage once, outside the pedal queue, before any job starts.
// A dismissed prompt counts as refused.
export async function ensurePersist() {
  if (asked || persisted === true) return persisted;
  asked = true;
  try {
    persisted = navigator.storage && navigator.storage.persist ? Boolean(await navigator.storage.persist()) : false;
  } catch {
    persisted = false;
  }
  try { ctx.app.engine.set_persisted(persisted); } catch { /* the state just won't show it */ }
  return persisted;
}

// the warning in both pedals' drawers when persist() was refused, else null
export function persistWarning(el) {
  if (persisted !== false) return null;
  const warn = el("div", "bk-warn");
  warn.append(el("span", "t", `⚠ ${TEXT.may_clear}`));
  return warn;
}

// the line every pre-write confirm dialog carries when persist() was refused (spec AC10)
export function persistNote(st) {
  const p = st && st.store ? st.store.persisted : persisted;
  if (p !== false) return document.createTextNode("");
  return ctx.el("p", "sub warn", `⚠ ${TEXT.may_clear}`);
}

export function openBackups() {
  if (open) return;
  open = true;
  lastKey = null;
  ctx.closeLog(false);
  ctx.closeSettings(false);
  document.getElementById("btn-backups").setAttribute("aria-expanded", "true");
  ensurePersist().finally(() => { refresh(); });
  draw(ctx.getState());
  const x = document.querySelector("#backups-drawer .set-x");
  if (x) x.focus();
}

export function closeBackups(returnFocus = true) {
  if (!open) return;
  open = false;
  const d = document.getElementById("backups-drawer");
  if (d) d.remove();
  const btn = document.getElementById("btn-backups");
  btn.setAttribute("aria-expanded", "false");
  if (returnFocus) btn.focus();
}

function refresh() {
  const mine = ++seq;
  Promise.all([ctx.call("backups_list"), archive.status()]).then(([r, s]) => { if (mine === seq) { listed = r; kept = s; lastKey = null; draw(ctx.getState()); } })
    .catch((e) => { if (mine === seq) { listed = { error: ctx.errText(e), backups: [] }; lastKey = null; draw(ctx.getState()); } });
}

// a state push: the drawer redraws when what it shows changed; the list is re-read after backups change
let lastCount = null;
export function renderBackups(st) {
  const btn = document.getElementById("btn-backups");
  if (!btn) return;
  btn.classList.toggle("hidden", !st);  // backups need no pedal (spec AC12): listed even when it isn't connected
  if (!open) return;
  const count = st && st.store ? `${st.store.count}:${st.store.size}` : null;
  if (count !== lastCount) { lastCount = count; refresh(); }
  draw(st);
}

const mb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const nn = (s) => String(s + 1).padStart(2, "0");

function draw(st) {
  if (!open) return;
  const key = JSON.stringify([listed, kept, importNote, st && st.store, st && st.job_backups, st && st.holder, st && st.status, st && st.model_supported,
    st && st.firmware_tested, st && st.allow_untested_firmware, st && st.busy_with]);
  if (key === lastKey) return;
  lastKey = key;
  const { el, button } = ctx;
  const holder = !st || st.holder !== false;
  const box = el("aside", "set-drawer bk-drawer");
  box.id = "backups-drawer";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Backups");
  box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeBackups(); } });
  const head = el("div", "set-head");
  const x = button("✕", "ed-del set-x", () => closeBackups());
  x.setAttribute("aria-label", "Close backups");
  head.append(el("h2", null, "Backups"), x);
  box.append(head);

  const store = (st && st.store) || {};
  const storeOk = store.status === "ok";
  if (holder) {
    const top = el("div", "bk-actions");
    const take = button("Take a full backup", "btn", () => ctx.doBackup());
    take.disabled = !st || st.status !== "connected" || !st.model_supported || !storeOk;
    const file = el("input");
    file.type = "file"; file.accept = ".zip,application/zip"; file.className = "hidden"; file.id = "bk-import-file";
    file.addEventListener("change", () => { const f = file.files[0]; if (f) doImport(f); file.value = ""; });
    const imp = button("Import…", "btn", () => file.click());
    imp.disabled = !storeOk;
    top.append(take, imp, file);
    box.append(top);
  } else {
    box.append(el("p", "sub", TEXT.second_tab));
  }
  if (store.message) box.append(el("div", "banner bad", store.message));
  box.append(archive.everything(ctx, kept, "ms50g", refresh));
  const note = el("div", "bk-note");
  note.append(el("span", "mono", `Stored: ${mb(store.size || 0)} · ${store.count || 0} backup${store.count === 1 ? "" : "s"}`));
  box.append(note, el("p", "sub", listed && listed.reimport ? listed.reimport : "Re-imports are trusted only while this browser keeps its backups."));
  if (store.persisted === false) box.append(persistWarning(el));
  if (importNote) {
    const n = el("div", "banner" + (importNote.bad ? " bad" : ""));
    n.setAttribute("role", "status");
    n.append(el("span", "t", importNote.text), button("Dismiss", "btn small", () => { importNote = null; lastKey = null; draw(ctx.getState()); }));
    box.append(n);
  }
  if (!listed) box.append(el("p", "sub", "Loading backups…"));
  else if (listed.error) box.append(el("p", "sub", listed.error));
  else if (!listed.backups.length) box.append(el("p", null, listed.empty || "No backups in this browser yet. Exported backups can be imported."));
  else {
    const used = new Set((st && st.job_backups) || []);
    const sect = (title, items, row) => {
      if (!items.length) return;
      box.append(el("h3", "eyebrow bk-h", title));
      for (const b of items) box.append(row(b, used.has(b.id)));
    };
    const all = listed.backups.filter((b) => (b.device ?? "ms50g") === "ms50g");  // the MS-50G+'s (design ADR-H6)
    sect("FULL BACKUPS", all.filter((b) => b.kind === "full"), (b, inUse) => entry(b, `${b.when} · ${b.slots.length} patches · ${b.tag}`, [
      act("Restore…", () => { closeBackups(false); ctx.planRestore(b.restore_id); }, !holder || !canWrite(st)),
      act("Export", () => exportRow(b.id)),
      delBtn(b, inUse, holder),
    ], inUse));
    sect("BEFORE WRITES", all.filter((b) => b.kind === "prewrite" || b.kind === "preswitch"), (b, inUse) => {
      const slots = b.slots.map(nn).join(", ");
      const what = b.kind === "preswitch" ? `patch ${slots} (safety copy, switch-away)` : b.slots.length === 1 ? `patch ${slots}` : `patches ${slots}`;
      const btns = [];
      if (b.kind === "prewrite") {
        const label = b.files.length > 1 ? "Restore previous contents…" : "Restore previous contents";
        btns.push(act(label, () => restorePrevious(b), !holder || !canWrite(st) || !b.files.length));
      }
      btns.push(act("Export", () => exportRow(b.id)), delBtn(b, inUse, holder));
      return entry(b, `${b.when} · ${what}`, btns, inUse);
    });
    sect("INCOMPLETE", all.filter((b) => b.kind === "partial"), (b, inUse) => entry(b, `${b.when} · ${b.slots.length} of 100 patches (interrupted full backup)`, [
      act("Export", () => exportRow(b.id)), delBtn(b, inUse, holder),
    ], inUse));
  }
  const old = document.getElementById("backups-drawer");
  const a = document.activeElement;
  const hadFocus = !!(old && a && old.contains(a));
  const focusKey = hadFocus ? a.dataset.k || a.textContent : null;
  if (old) old.replaceWith(box); else document.getElementById("body").append(box);
  placeDrawer(box);
  if (hadFocus) {  // the drawer is rebuilt: keep focus on the same control, else on ✕
    const again = [...box.querySelectorAll("button")].find((b) => (b.dataset.k || b.textContent) === focusKey);
    (again && !again.disabled ? again : x).focus();
  }
}

function canWrite(st) { return ctx.writesAllowed(); }

function entry(b, text, btns, inUse) {
  const { el } = ctx;
  const row = el("div", "bk-row");
  row.dataset.id = b.id;
  const line = el("div", "bk-line");
  line.append(el("span", null, text));
  row.append(line);
  const acts = el("div", "bk-btns");
  acts.append(...btns);
  row.append(acts);
  if (inUse) row.append(el("div", "sub", TEXT.in_use));
  for (const btn of btns) btn.dataset.k = `${b.id}:${btn.textContent}`;
  return row;
}
function act(text, fn, disabled = false) { const b = ctx.button(text, "btn small", fn); b.disabled = !!disabled; return b; }
function delBtn(b, inUse, holder) {
  if (!holder) return document.createTextNode("");
  return act("Delete", () => confirmDelete(b), inUse);
}

function placeDrawer(d) {
  const top = document.querySelector("header.top").getBoundingClientRect().bottom;
  d.style.setProperty("--set-top", `${Math.max(0, Math.round(top))}px`);
}

// "Restore previous contents" from a before-writes row: one patch through the single-slot path
// (plan_write with that slot file), or a short list to pick one when the backup holds several
function restorePrevious(b) {
  const { el, button, openDialog, closeDialog, actions, call, confirmWrite, toast, errText } = ctx;
  const go = (f) => call("plan_write", { slot: f.slot, backup_file_id: f.id })
    .then((res) => (res.noop ? toast(res.message) : confirmWrite(res, f.slot))).catch((e) => toast(errText(e), true));
  if (b.files.length === 1) return go(b.files[0]);
  const list = el("div", "list");
  for (const f of b.files) list.append(button(`Patch ${nn(f.slot)}`, "pick", () => go(f)));
  openDialog(el("h3", null, "Restore previous contents"), el("p", null, `Backup ${b.when} holds several patches. Pick one to write back.`), list,
    actions(button("Cancel", "btn", closeDialog)));
}

// one backup to the owner's downloads -> its file's name
export async function exportBackup(id) {
  const f = await ctx.call("backup_export", { id });
  download(f);
  await archive.noted([{ id, size: f.size }]);
  if (open) refresh();
  return f.filename;
}
const exportRow = (id) => { exportBackup(id).catch((e) => ctx.toast(ctx.errText(e), true)); };

function doImport(file) {
  archive.importZip(file, file.name).then((r) => {
    importNote = r;
    lastKey = null;
    refresh();
  }).catch((e) => { importNote = { text: ctx.errText(e), bad: true }; lastKey = null; draw(ctx.getState()); });
}

// spec AC10: deleting asks first; the confirm names what a kept record or an interrupted job loses
function confirmDelete(b) {
  const { el, button, openDialog, closeDialog, actions, call, toast, errText } = ctx;
  const parts = [el("h3", null, `Delete backup ${b.when}?`), el("p", null, "It is removed from this browser. An exported copy stays wherever you saved it.")];
  if (b.lost && b.lost.length) {
    parts.push(el("p", null, "After this, these won't be possible any more:"));
    const ul = el("ul");
    for (const l of b.lost) ul.append(el("li", null, l));
    parts.push(ul);
  }
  const go = button("Delete", "btn danger", () => {
    closeDialog();
    call("backup_delete", { id: b.id, confirmed: true }).then(() => refresh()).catch((e) => toast(errText(e), true));
  });
  openDialog(...parts, actions(button("Cancel", "btn", closeDialog), go));
}
