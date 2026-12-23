// The HX One ⚙ Settings drawer (docs/hxone design §Experience, the owner's addition of 2026-12-20):
//   MIDI channel [1 ▾]   (1-16; the live controls' CCs are sent on it; the guard allows CCs only on it, ADR-H4)
//   Learned models       a table of id pair → model, with [Name a model…] [Export…] [Import…] (spec AC16, ADR-H8)
//   Image credits        the openly licensed photos and logos with their authors and licences, and how many others there
//                        are (docs/hxone-ui design ADR-U3, R9), read from img/hx/SOURCES.json when opened
import { $, el, button, toast, openDialog, closeDialog, actions, pickFile } from "./dom.js";
import { download } from "../download.js";
import { placeDrawer } from "./app.js";
import { buzzRow } from "../phone.js";

let ctx = null;
let isOpen = false;
let credits = null;  // null: closed; else {rows, error}: SOURCES.json's entries, once read

export function initSettings(c) { ctx = c; }
export const settingsOpen = () => isOpen;

export function openSettings() {
  isOpen = true;
  $("btn-settings").setAttribute("aria-expanded", "true");
  renderSettings(ctx.getState());
  document.querySelector("#settings-drawer .set-x")?.focus();
}
export function closeSettings(returnFocus = true) {
  if (!isOpen) return;
  isOpen = false;
  $("settings-drawer")?.remove();
  $("btn-settings").setAttribute("aria-expanded", "false");
  if (returnFocus) $("btn-settings").focus();
}

export function renderSettings(st) {
  if (!isOpen || !st) return;
  const old = $("settings-drawer");
  const keep = old && old.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const box = el("aside", "set-drawer hx-settings");
  box.id = "settings-drawer";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "HX One settings");
  box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeSettings(); } });
  const head = el("div", "set-head");
  const x = button("✕", "ed-del set-x", () => closeSettings());
  x.setAttribute("aria-label", "Close the settings");
  x.dataset.key = "x";
  head.append(el("h2", null, "Settings"), x);
  // MIDI channel
  const row = el("div", "set-row");
  const lab = el("div");
  lab.append(el("div", "set-label", "MIDI channel"), el("div", "set-hint", "The live controls are sent on it. Match the pedal's MIDI channel."));
  const sel = el("select", "set-select");
  sel.dataset.key = "channel";
  sel.setAttribute("aria-label", "MIDI channel");
  for (let c = 1; c <= 16; c++) { const o = el("option", null, String(c)); o.value = String(c); sel.append(o); }
  sel.value = String(st.channel);
  sel.disabled = st.status !== "connected";
  sel.addEventListener("change", () => ctx.call("set_channel", { n: Number(sel.value) }).catch((e) => toast(ctx.errText(e), true)));
  row.append(lab, sel);
  // Learned models
  const learned = ctx.models.export();
  const table = el("div", "hx-learned");
  const keys = Object.keys(learned.pairs);
  if (!keys.length) table.append(el("p", "sub", "No models learned yet. Sweetspot learns a model when it reads a preset named after it."));
  for (const k of keys) {
    const line = el("div", "bk-line mono", `${k} → ${learned.pairs[k]}${learned.pair_variants[k] ? ` (${learned.pair_variants[k]})` : ""}`);
    table.append(line);
  }
  const btns = el("div", "bk-btns");
  const nm = button("Name a model…", "btn small", () => nameModelDialog(ctx, null));
  nm.dataset.key = "name";
  const ex = button("Export…", "btn small", () => exportModels());
  ex.dataset.key = "export";
  const im = button("Import…", "btn small", () => importModels());
  im.dataset.key = "import";
  btns.append(nm, ex, im);
  box.append(head, el("div", "set-sec", "MIDI"), row, el("div", "set-sec", "Learned models"),
    el("p", "set-why", "Model id pairs this browser has learned, on top of the ones Sweetspot ships."), table, btns);
  box.append(...buzzRow(() => toast("This browser can't store it: it lasts until you close the page.", true)), ...creditsPanel());
  const top = old ? old.scrollTop : 0;
  if (old) old.replaceWith(box); else $("body").append(box);
  placeDrawer(box);
  box.scrollTop = top;
  if (keep) box.querySelector(`[data-key="${keep}"]`)?.focus();
}

function creditsPanel() {
  const open = credits !== null;
  const b = button(open ? "Hide image credits" : "Show image credits", "btn small", () => (open ? hideCredits() : showCredits()));
  b.dataset.key = "credits";
  b.setAttribute("aria-expanded", String(open));
  const btns = el("div", "bk-btns");
  btns.append(b);
  const parts = [el("div", "set-sec", "Image credits"), btns];
  if (!open) return parts;
  if (credits.error) return [...parts, el("p", "sub warn", `The credits didn't load (${credits.error}).`)];
  if (!credits.rows) return [...parts, el("p", "sub", "Loading…")];
  const licensed = credits.rows.filter((r) => !r.private && r.kind !== "glyph");
  const list = el("ul", "credits");
  for (const r of licensed) {
    const li = el("li"), a = el("a", null, r.file);
    if (/^https:\/\//.test(r.source_url ?? "")) { a.href = r.source_url; a.target = "_blank"; a.rel = "noopener noreferrer"; }
    const by = el("div", "by", `${r.author} · `);
    if (/^https:\/\//.test(r.licence_url ?? "")) { const l = el("a", null, r.licence); l.href = r.licence_url; l.target = "_blank"; l.rel = "noopener noreferrer"; by.append(l); } else by.append(r.licence);
    li.append(a, by);
    list.append(li);
  }
  const others = credits.rows.filter((r) => r.private).length;
  return [...parts, el("p", "set-why", "Photos under an open licence or in the public domain. They were cropped and resized."), list,
    el("p", "set-why", "The category art is original work for Sweetspot."),
    ...(others ? [el("p", "set-why", `Whoever runs this site added ${others === 1 ? "1 picture that isn't" : `${others} pictures that aren't`} part of Sweetspot. The sources are in img/hx/SOURCES.json.`)] : [])];
}
function hideCredits() { credits = null; renderSettings(ctx.getState()); }
async function showCredits() {
  const mine = credits = { rows: null, error: null };
  renderSettings(ctx.getState());
  try {
    const r = await fetch("img/hx/SOURCES.json");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    mine.rows = await r.json();
  } catch (e) {
    mine.error = e?.message ?? String(e);
  }
  if (credits === mine) renderSettings(ctx.getState());
}

async function exportModels() {
  const doc = await ctx.call("models_export");
  download({ filename: "hxone-models.json", blob: new Blob([JSON.stringify(doc, null, 1)], { type: "application/json" }) });
}

async function importModels() {
  const f = await pickFile(".json,application/json");
  if (!f) return;
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(f.bytes)); } catch { toast("That file isn't a learned-models file (JSON).", true); return; }
  try {
    const dropped = await ctx.call("models_import", { doc });
    if (dropped.length) {
      openDialog(el("h3", null, "Learned models imported"), el("p", null, `Skipped ${dropped.length}:`), ...dropped.map((d) => el("p", "mono", d)),
        actions(button("Close", "btn primary", closeDialog)));
    } else toast("Learned models imported");
  } catch (e) {
    toast(ctx.errText(e), true);
  }
  renderSettings(ctx.getState());
}

// name an unknown (or guessed) model id pair by hand (spec AC16): checked against a preset that uses it (ADR-H8).
// model: the one it is taken for now, if any
export function nameModelDialog(c, pair, model = null) {
  const id16 = el("input"), id20 = el("input");
  for (const [inp, v, l] of [[id16, pair?.[0], "First id"], [id20, pair?.[1], "Second id"]]) {
    inp.type = "text"; inp.inputMode = "numeric"; inp.value = v === undefined || v === null ? "" : String(v); inp.setAttribute("aria-label", l);
  }
  const sel = el("select");
  sel.setAttribute("aria-label", "Model");
  for (const name of [...c.models.names].sort((a, b) => a.localeCompare(b))) { const o = el("option", null, name); o.value = name; sel.append(o); }
  if (model) sel.value = model;
  const err = el("p", "sub warn");
  const ids = el("div", "hx-ids");
  ids.append(id16, el("span", null, "/"), id20);
  const l1 = el("label", null, "Model id pair");
  l1.append(ids);
  const l2 = el("label", null, "Model");
  l2.append(sel);
  const go = button("Name it", "btn primary", async () => {
    const p = [id16.value.trim(), id20.value.trim()];
    if (!p.every((x) => /^\d{1,10}$/.test(x))) { err.textContent = "The ids are whole numbers."; return; }
    try {
      await c.call("name_pair", { pair: p.map(Number), model: sel.value });
      closeDialog();
      toast(`${p.join("/")} is ${sel.value}`);
      renderSettings(c.getState());
      c.rerender();
    } catch (e) {
      err.textContent = c.errText(e);
    }
  });
  openDialog(el("h3", null, "Name a model"), el("p", null, "Give an id pair Sweetspot doesn't know its model's name. It's checked against a preset that uses it."),
    l1, l2, err, actions(button("Cancel", "btn", closeDialog), go));
}
