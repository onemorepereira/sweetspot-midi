// The patch editor (docs/chain/design.md, layout A). It edits a draft only: nothing reaches the pedal
// until Save, which the server previews, then writes through its backed-up path. DOM via textContent only.
import { buildControls } from "./controls.js";

const MAX = 6;
const AMP_GROUP = 0x04;
const LINESEL = new Set([0x07000F00, 0x09000F00]);
const BPM = new Set([0x07000FF0]);
const NAME_OK = /^[A-Za-z0-9 !%&'+,\-.=_]*$/;
// the HX One's kinds in its order, then the two only the MS-50G+ has (docs/fx-categories)
const CATS = ["All", "Distortion", "Dynamics", "EQ", "Modulation", "Delay", "Reverb", "Pitch/Synth", "Filter", "Looper", "Amp", "SFX"];
const CAT_LABEL = { Amp: "Amp (Preamp)" };

let ctx = null; // {call, el, button, pad, num, toast, openDialog, closeDialog, actions, running, showResult, failure, getState, onClose, onOpen}
let E = null; // the open editor: {session, version, slot, draft, baseline, source, catalog, byId, picker, isNew, mm, problems}

export function initEditor(c) { ctx = c; }
export const editorOpen = () => E !== null;
export const editorSlot = () => (E ? E.slot : null);

const idOf = (fx) => (fx.keep !== undefined ? E.source[fx.keep].id : fx.id);
const nameOf = (id) => (E.byId.get(id) || {}).name || `0x${id.toString(16).toUpperCase().padStart(8, "0")}`;
const catOf = (id) => (E.byId.get(id) || {}).category || "Unknown";
const catKey = (cat) => cat.toLowerCase().split("/")[0]; // "Pitch/Synth" -> "pitch": the css classes and glyph files
const glyph = (cat) => { const g = ctx.el("span", `glyph g-${catKey(cat)} cat-${catKey(cat)}`); g.setAttribute("aria-hidden", "true"); return g; };
const dirty = () => JSON.stringify(E.draft) !== E.baseline;

// ---------------------------------------------------------------- rules (a mirror of chain.rule_problems)
export function ruleProblems(draft, source, byId) {
  const probs = [];
  const n = draft.name;
  const bad = [...new Set([...n].filter((ch) => !NAME_OK.test(ch)))].sort();
  if (n.length < 1 || n.length > 28 || bad.length || !n.trim()) {
    probs.push(`The name must be 1–28 characters, not all spaces, from A–Z a–z 0–9 space ! % & ' + , - . = _${bad.length ? ` (not allowed: '${bad.join("")}')` : ""}.`);
  }
  if (draft.effects.length > MAX) probs.push("A patch holds up to 6 effects.");
  const ids = [];
  draft.effects.forEach((fx, i) => {
    if (fx.keep !== undefined) {
      if (!source[fx.keep]) probs.push(`Effect ${i + 1} refers to an effect the patch doesn't have.`);
      else ids.push(source[fx.keep].id);
      return;
    }
    const d = byId.get(fx.id);
    if (!d) { probs.push(`Effect ${i + 1}: 0x${fx.id.toString(16).toUpperCase().padStart(8, "0")} isn't an MS-50G+ effect.`); return; }
    ids.push(fx.id);
    if (fx.values.length !== d.params.length) { probs.push(`Effect ${i + 1} (${d.name}) needs ${d.params.length} values, got ${fx.values.length}.`); return; }
    d.params.forEach((p, k) => {
      const v = fx.values[k];
      if (!(v >= 0 && v <= p.max)) probs.push(`Effect ${i + 1} (${d.name}): ${p.name} must be 0–${p.max}, not ${v}.`);
    });
  });
  const name = (id) => (byId.get(id) || {}).name || `0x${id.toString(16).toUpperCase().padStart(8, "0")}`;
  for (const [label, pred] of [["amp", (x) => x >>> 24 === AMP_GROUP], ["LINE SELECTOR", (x) => LINESEL.has(x)], ["BPM module", (x) => BPM.has(x)]]) {
    const hits = ids.filter((x) => x !== 0 && pred(x));
    if (hits.length > 1) probs.push(`One ${label} per patch: ${hits.map(name).join(" and ")} are both in the chain.`);
  }
  return probs;
}

// ---------------------------------------------------------------- open / close
function fromReply(r) {
  E = E || {};
  Object.assign(E, { session: r.session, version: r.version, slot: r.slot, mm: r.mm, isNew: !!r.new,
    source: r.source_effects || [], catalog: r.catalog || E.catalog, playing: r.playing });
  E.byId = new Map(E.catalog.map((d) => [d.id, d]));
  E.draft = JSON.parse(JSON.stringify(r.draft));
  E.opened = JSON.stringify(r.draft);
  // A New patch's baseline is the Empty snapshot: a named new patch starts as changed (design: states).
  // A New patch, or a playing patch whose live tweaks aren't stored yet (AUTO SAVE off), starts as changed.
  E.baseline = r.new || r.unstored ? "(not stored on the pedal)" : JSON.stringify(r.draft);
}

export function openEditor(slot) {
  return ctx.call("editor_open", { slot }).then((r) => { E = null; fromReply(r); render(); ctx.onOpen(); })
    .catch((e) => ctx.toast(errText(e), true));
}

export function newPatch(slot) {
  const { el, button, num, openDialog, closeDialog, actions, call } = ctx;
  const input = el("input");
  input.type = "text";
  input.maxLength = 28;
  input.value = "New Patch";
  const msg = el("p", null, "");
  const go = button("Create and edit", "btn primary", () => {
    call("editor_new", { slot, name: input.value }).then((r) => { closeDialog(); E = null; fromReply(r); render(); ctx.onOpen(); })
      .catch((e) => { msg.textContent = errText(e); });
  });
  const label = el("label", null, "Name");
  label.append(input);
  openDialog(el("h3", null, `New patch in slot ${num(slot)}`), label,
    el("div", "meta", "Up to 28 characters: A–Z a–z 0–9 space ! % & ' + , - . = _"), msg, actions(button("Cancel", "btn", closeDialog), go));
  input.focus();
  input.select();
}

function close(force = false) {
  if (!E) return;
  if (!force && dirty()) {
    const { el, button, openDialog, closeDialog, actions, num } = ctx;
    openDialog(el("h3", null, `Discard changes to patch ${num(E.slot)}?`), el("p", null, "Nothing was saved to the pedal."),
      actions(button("Keep editing", "btn", closeDialog), button("Discard", "btn danger", () => { closeDialog(); close(true); })));
    return;
  }
  const sid = E.session;
  E = null;
  ctx.call("editor_close", { session: sid }).catch(() => {});
  ctx.onClose();
}

// the pedal (or Sweetspot) went away: the editor stays, says so, and can only be closed (spec AC1)
export function connectionLost() {
  if (!E || E.lost) return;
  E.lost = true;
  E.picker = null;
  render();
}

// ---------------------------------------------------------------- render
let focusAfter = null; // a selector to focus after the next render
function render() {
  const { el, button, pad, num } = ctx;
  const main = document.getElementById("main");
  const prevFocus = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.focusKey : null;
  E.problems = ruleProblems(E.draft, E.source, E.byId);
  const root = el("div", "editor");
  // top bar
  const top = el("div", "ed-top");
  const nameBox = el("label", "ed-name");
  const name = el("input");
  name.type = "text";
  name.maxLength = 28;
  name.value = E.draft.name;
  name.setAttribute("aria-label", "Patch name");
  name.dataset.focusKey = "name";
  name.addEventListener("input", () => { E.draft.name = name.value; refreshStatus(); });
  nameBox.append(name);
  const status = el("span", "ed-status");
  const save = button(`Save to ${num(E.slot)}`, "btn primary", () => saveTo(E.slot));
  save.dataset.focusKey = "save";
  const saveAs = button("Save as…", "btn", saveAsDialog);
  const revert = button("Revert", "btn", () => { E.draft = E.isNew ? { name: E.draft.name, effects: [] } : JSON.parse(E.opened); render(); });
  const closeB = button("Close", "btn", () => close());
  top.append(el("span", "kicker", `EDITING · PATCH ${num(E.slot)}`), nameBox, status, el("span", "spacer"), revert, closeB, saveAs, save);
  function refreshStatus() {
    E.problems = ruleProblems(E.draft, E.source, E.byId);
    const d = dirty();
    status.textContent = `${E.draft.effects.length} effect${E.draft.effects.length === 1 ? "" : "s"} · ${d ? "unsaved changes" : "no changes"}`;
    const blocked = E.problems.length > 0 || E.lost;
    save.disabled = blocked || !d;
    save.title = !d ? "No changes" : "";
    saveAs.disabled = blocked;
    revert.disabled = !d;
    probBox.replaceChildren(...E.problems.map((p) => el("div", null, p)));
    probBox.classList.toggle("hidden", !E.problems.length);
  }
  const probBox = el("div", "ed-problems hidden");
  probBox.setAttribute("role", "alert");
  // chain
  const area = el("div", "ed-area");
  const left = el("div", "ed-left");
  const lab = el("div", "chain-label");
  lab.append(el("span", null, "IN"), el("span", "ln"), el("span", null, "SIGNAL CHAIN · DRAG ⋮⋮ TO REORDER · + TO INSERT"), el("span", "ln r"), el("span", null, "OUT"));
  const chainBox = el("div", "ed-chain");
  const full = E.draft.effects.length >= MAX;
  const plus = (pos) => {
    const b = button("+", "ed-plus", () => openPicker({ mode: "add", pos }));
    b.setAttribute("aria-label", `Add an effect at position ${pos + 1}`);
    b.dataset.focusKey = `plus-${pos}`;
    b.disabled = full || E.lost;
    if (full) b.title = "A patch holds up to 6 effects.";
    return b;
  };
  chainBox.append(plus(0));
  E.draft.effects.forEach((fx, i) => { chainBox.append(card(fx, i), plus(i + 1)); });
  const tile = button(full ? "A patch holds up to 6 effects." : `+ Add effect (${E.draft.effects.length} of 6)`, "ed-addtile", () => openPicker({ mode: "add", pos: E.draft.effects.length }));
  tile.disabled = full || E.lost;
  chainBox.append(tile);
  if (!E.draft.effects.length) chainBox.prepend(el("div", "ed-emptytext", "No effects. Add one with +."));
  const note = el("div", "note");
  let text = "Nothing reaches the pedal until you save.";
  const st = ctx.getState();
  if (st && st.selected === E.slot) {
    const mm = E.mm ? `${num(E.mm.slot)} ${E.mm.empty ? "(Empty)" : `“${E.mm.name}”`}` : "another patch";
    text += ` Patch ${num(E.slot)} is playing: saving switches to patch ${mm} for a few seconds, saves, then switches back.`;
  }
  note.append(el("span", "t", text));
  left.append(lab, probBox, chainBox, note);
  if (E.lost) left.prepend(el("div", "banner bad", LOST));
  area.append(left);
  if (E.picker) area.append(picker());
  root.append(top, area);
  main.replaceChildren(root);
  refreshStatus();
  const want = focusAfter || prevFocus;
  focusAfter = null;
  if (want) { const t = root.querySelector(`[data-focus-key="${want}"]`); if (t) t.focus({ preventScroll: true }); }
}

function card(fx, i) {
  const { el, button, pad, num } = ctx;
  const id = idOf(fx);
  const known = fx.keep === undefined;
  const c = el("section", "card ed-card" + (fx.on ? "" : " off"));
  c.dataset.index = i;
  const head = el("div", "card-head");
  const handle = button("⋮⋮", "ed-handle");
  handle.setAttribute("aria-label", `Move ${nameOf(id)}, position ${i + 1} of ${E.draft.effects.length}. Use the left and right arrow keys.`);
  handle.dataset.focusKey = `handle-${i}`;
  handle.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" && i > 0) { move(i, i - 1); focusAfter = `handle-${i - 1}`; render(); e.preventDefault(); }
    if (e.key === "ArrowRight" && i < E.draft.effects.length - 1) { move(i, i + 1); focusAfter = `handle-${i + 1}`; render(); e.preventDefault(); }
    if (e.key === "Delete") { remove(i); e.preventDefault(); }
  });
  dragHandle(handle, i);
  const chip = el("span", "chip cat-" + catKey(catOf(id)));
  chip.append(glyph(catOf(id)), catOf(id).toUpperCase());
  head.append(handle, el("span", "n", pad(i + 1)), el("h2", null, nameOf(id)), chip);
  const row = el("div", "ed-row");
  const onoff = button(fx.on ? "ON" : "OFF", "onoff");
  onoff.setAttribute("aria-pressed", String(fx.on));
  onoff.setAttribute("aria-label", `${nameOf(id)} on`);
  onoff.dataset.focusKey = `on-${i}`;
  const led = el("span", "led" + (fx.on ? " amber" : ""));
  onoff.prepend(led);
  onoff.addEventListener("click", () => { fx.on = !fx.on; focusAfter = `on-${i}`; render(); });
  row.append(onoff);
  if (known) {
    const ch = button("⇄ Change", "btn small", () => openPicker({ mode: "change", pos: i }));
    ch.dataset.focusKey = `change-${i}`;
    row.append(ch);
  }
  row.append(el("span", "spacer"));
  const del = button("✕", "ed-del", () => remove(i));
  del.setAttribute("aria-label", `Delete ${nameOf(id)}`);
  row.append(del);
  c.append(head, row);
  if (!known) {
    const src = E.source[fx.keep];
    c.append(el("div", "unknown", src.known ? "Kept as it is." : `Not in Sweetspot's effect map (ID 0x${id.toString(16).toUpperCase().padStart(8, "0")}): kept as it is. You can move it, switch it on or off, or delete it.`));
    return c;
  }
  const d = E.byId.get(id);
  const params = d.params.map((p, k) => ({ ...p, no: k + 2, value: fx.values[k], known: true })).filter((p) => !p.hidden);
  const built = buildControls({ name: d.name, known: true, params }, {
    readOnly: !!E.lost,
    onChange: (no, v) => { fx.values[no - 2] = v; liveStatus(); },
  });
  if (built.wide) c.classList.add("wide");
  c.append(...built.nodes);
  return c;
}

// Value changes don't re-render (the control is being dragged): only the status line and buttons follow.
function liveStatus() {
  const root = document.querySelector(".editor");
  if (!root) return;
  E.problems = ruleProblems(E.draft, E.source, E.byId);
  const d = dirty();
  root.querySelector(".ed-status").textContent = `${E.draft.effects.length} effect${E.draft.effects.length === 1 ? "" : "s"} · ${d ? "unsaved changes" : "no changes"}`;
  const [revert, , saveAs, save] = root.querySelectorAll(".ed-top .btn");
  save.disabled = E.problems.length > 0 || !d || !!E.lost;
  saveAs.disabled = E.problems.length > 0 || !!E.lost;
  revert.disabled = !d;
}

function move(from, to) {
  const [x] = E.draft.effects.splice(from, 1);
  E.draft.effects.splice(to, 0, x);
}
function remove(i) {
  E.draft.effects.splice(i, 1);
  focusAfter = `plus-${i}`;
  render();
}

// Pointer reorder: drop where the pointer is, between the nearest cards (cards wrap onto several rows).
function dragHandle(handle, i) {
  let dragging = false;
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    dragging = true;
    handle.setPointerCapture(e.pointerId);
    handle.closest(".ed-card").classList.add("dragging");
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    document.querySelectorAll(".ed-card.drop-before, .ed-card.drop-after").forEach((c) => c.classList.remove("drop-before", "drop-after"));
    const t = dropTarget(e.clientX, e.clientY);
    if (t) t.card.classList.add(t.after ? "drop-after" : "drop-before");
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    const t = dropTarget(e.clientX, e.clientY);
    document.querySelectorAll(".ed-card").forEach((c) => c.classList.remove("dragging", "drop-before", "drop-after"));
    if (!t) return;
    let to = Number(t.card.dataset.index) + (t.after ? 1 : 0);
    if (to > i) to -= 1;
    if (to !== i) { move(i, to); focusAfter = `handle-${to}`; render(); }
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", () => { dragging = false; document.querySelectorAll(".ed-card").forEach((c) => c.classList.remove("dragging", "drop-before", "drop-after")); });
}
function dropTarget(x, y) {
  let best = null;
  for (const c of document.querySelectorAll(".ed-card")) {
    const r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const d = (x - cx) ** 2 + (y - cy) ** 2;
    if (!best || d < best.d) best = { d, card: c, after: x > cx };
  }
  return best;
}

// ---------------------------------------------------------------- picker
function openPicker(p) {
  E.picker = { ...p, cat: "All", q: "" };
  focusAfter = "pick-search";
  render();
}
function closePicker() {
  const p = E.picker;
  E.picker = null;
  focusAfter = p && p.mode === "change" ? `change-${p.pos}` : `plus-${p ? p.pos : 0}`;
  render();
}
function wouldBreak(id) {
  const p = E.picker;
  const effects = E.draft.effects.slice();
  const fx = { id, on: true, values: E.byId.get(id).params.map((q) => q.default) };
  if (p.mode === "add") effects.splice(p.pos, 0, fx); else effects[p.pos] = fx;
  const probs = ruleProblems({ name: "x", effects }, E.source, E.byId).filter((s) => s.startsWith("One ") || s.startsWith("A patch holds"));
  return probs[0] || null;
}
function picker() {
  const { el, button, pad, num } = ctx;
  const p = E.picker;
  const box = el("aside", "ed-picker");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", p.mode === "add" ? "Add an effect" : "Change effect");
  box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closePicker(); } });
  const head = el("div", "ed-picker-head");
  const title = p.mode === "add" ? `Add an effect · ${p.pos === 0 ? "first" : `after ${pad(p.pos)}`}` : `Change ${pad(p.pos + 1)} ${nameOf(idOf(E.draft.effects[p.pos]))} to…`;
  const x = button("✕", "ed-del", closePicker);
  x.setAttribute("aria-label", "Close the effect list");
  head.append(el("h3", null, title), x);
  const search = el("input");
  search.type = "search";
  search.placeholder = `Search ${E.catalog.length} effects…`;
  search.setAttribute("aria-label", "Search effects");
  search.value = p.q;
  search.dataset.focusKey = "pick-search";
  const chips = el("div", "ed-cats");
  chips.setAttribute("role", "radiogroup");
  chips.setAttribute("aria-label", "Category");
  CATS.forEach((c) => {
    const b = button(CAT_LABEL[c] || c, "ed-cat");
    if (c !== "All") b.prepend(glyph(c));
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(p.cat === c));
    b.tabIndex = p.cat === c ? 0 : -1;
    b.dataset.focusKey = `cat-${c}`;
    b.addEventListener("click", () => { p.cat = c; focusAfter = `cat-${c}`; render(); });
    b.addEventListener("keydown", (e) => {
      const k = CATS.indexOf(c) + (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0);
      if (k !== CATS.indexOf(c) && k >= 0 && k < CATS.length) { p.cat = CATS[k]; focusAfter = `cat-${CATS[k]}`; render(); e.preventDefault(); }
    });
    chips.append(b);
  });
  const list = el("div", "ed-list");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Effects");
  const q = p.q.trim().toLowerCase();
  const items = E.catalog.filter((d) => (p.cat === "All" || d.category === p.cat) && (!q || d.name.toLowerCase().includes(q)))
    .sort((a, b) => CATS.indexOf(a.category) - CATS.indexOf(b.category));  // by kind, in the filters' order
  items.forEach((d, k) => {
    const why = wouldBreak(d.id);
    const it = el("div", "ed-item" + (why ? " disabled" : ""));
    it.setAttribute("role", "option");
    it.setAttribute("aria-disabled", String(!!why));
    it.tabIndex = k === 0 ? 0 : -1;
    it.dataset.focusKey = `item-${d.id}`;
    it.append(glyph(d.category), el("span", "nm", d.name), el("span", "why", why || d.category));
    const pick = () => {
      if (why) return;
      const fx = { id: d.id, on: true, values: d.params.map((x2) => x2.default) };
      if (p.mode === "add") { E.draft.effects.splice(p.pos, 0, fx); focusAfter = `handle-${p.pos}`; }
      else { fx.on = E.draft.effects[p.pos].on; E.draft.effects[p.pos] = fx; focusAfter = `change-${p.pos}`; }
      E.picker = null;
      render();
    };
    it.addEventListener("click", pick);
    it.addEventListener("keydown", (e) => {
      const opts = [...list.querySelectorAll(".ed-item")];
      const at = opts.indexOf(it);
      if (e.key === "ArrowDown" && opts[at + 1]) { opts[at + 1].focus(); e.preventDefault(); }
      if (e.key === "ArrowUp" && opts[at - 1]) { opts[at - 1].focus(); e.preventDefault(); }
      if (e.key === "Enter" || e.key === " ") { pick(); e.preventDefault(); }
    });
    list.append(it);
  });
  if (!items.length) {
    const none = el("div", "ed-none", `No effects match “${p.q}”.`);
    none.append(button("Clear search", "btn small", () => { p.q = ""; focusAfter = "pick-search"; render(); }));
    list.append(none);
  }
  search.addEventListener("input", () => { p.q = search.value; focusAfter = "pick-search"; render(); });
  const foot = el("div", "ed-picker-foot", `${E.draft.effects.length} of 6 effects · new effects start at their default values`);
  box.append(head, search, chips, list, foot);
  return box;
}

// ---------------------------------------------------------------- save
const errText = (e) => (e && e.error) || String(e);
function chips(names) {
  const d = ctx.el("div", "chips");
  if (!names.length) d.append(ctx.el("span", "sub", "(no effects)"));
  for (const n of names) d.append(ctx.el("span", "chip plain", n));
  return d;
}
const LOST = "Connection lost: this draft can't be saved; reopen the patch.";
function saveTo(target) {
  const { call, el, button, num, openDialog, closeDialog, actions } = ctx;
  if (!E || E.lost) { closeDialog(); ctx.toast(LOST, true); return; }  // a dialog left open while the pedal went away
  call("editor_plan", { session: E.session, version: E.version, target, name: E.draft.name, effects: E.draft.effects })
    .then((res) => {
      if (!E || E.lost) return;
      if (res.noop) { ctx.toast(res.message); return; }
      const parts = [el("h3", null, `Save patch ${num(target)}?`)];
      if (res.replaces) parts.push(el("p", null, `Replaces ${num(target)} “${res.replaces}”.`));
      parts.push(el("div", "sub", "Before"), chips(res.before || []), el("div", "sub", "After"), chips(res.after || []));
      if (res.kind === "switch") parts.push(el("div", "banner", res.message));
      parts.push(el("p", "sub", "A backup is taken first; the pedal's copy is read back to check it."));
      const go = ctx.onceButton(`Save patch ${num(target)}`, "btn primary", () => run(res, target));
      openDialog(...parts, actions(button("Cancel", "btn", closeDialog), go));
    }).catch((e) => {
      const m = errText(e);
      if (/changed on the pedal since you opened/.test(m)) return changedDialog(m);
      ctx.toast(m, true);
    });
}
function run(res, target) {
  const { call, running, showResult, failure } = ctx;
  if (!E || E.lost) { ctx.closeDialog(); ctx.toast(LOST, true); return; }
  running(res.kind === "switch" ? `Saving patch ${ctx.num(target)} (switching to ${ctx.num(res.mm)})…` : `Writing slot ${ctx.num(target)}…`);
  const op = res.kind === "switch" ? "run_switch_write" : "run_write";
  call(op, { plan_id: res.plan_id }).then((r) => {
    if (r.editor && E && r.editor.session === E.session) {
      E.version = r.editor.version;
      E.slot = r.editor.slot !== undefined ? r.editor.slot : target;
      E.draft = JSON.parse(JSON.stringify(r.editor.draft));
      E.baseline = E.opened = JSON.stringify(E.draft);
      E.isNew = false;
      E.source = r.editor.source_effects; // keep indexes now point into the new snapshot
      render();
    }
    showResult({ op: "write", ...r });
  }).catch((e) => showResult(failure("write", e, target)));
}
function changedDialog(m) {
  const { el, button, openDialog, closeDialog, actions } = ctx;
  const slot = E.slot;
  openDialog(el("h3", null, "Changed on the pedal"), el("p", null, m),
    actions(button("Keep editing", "btn", closeDialog), button("Reopen (discard the draft)", "btn primary", () => { closeDialog(); const sid = E.session; ctx.call("editor_close", { session: sid }).catch(() => {}); openEditor(slot); })));
}
function saveAsDialog() {
  const { el, button, num, openDialog, closeDialog, actions, getState } = ctx;
  const st = getState();
  const sel = el("select");
  sel.setAttribute("aria-label", "Save into slot");
  for (const r of st.library) {
    if (r.slot === E.slot) continue;
    const o = el("option", null, `${num(r.slot)} · ${r.name}${r.slot === st.selected ? " (playing)" : ""}`);
    o.value = r.slot;
    o.disabled = r.slot === st.selected || r.state === "unreadable";
    sel.append(o);
  }
  const firstEmpty = st.library.find((r) => r.empty && r.slot !== st.selected && r.slot !== E.slot);
  if (firstEmpty) sel.value = String(firstEmpty.slot);
  else { const o = [...sel.options].find((x) => !x.disabled); if (o) sel.value = o.value; }
  const lab = el("label", null, "Save into slot");
  lab.append(sel);
  openDialog(el("h3", null, "Save as"), lab, actions(button("Cancel", "btn", closeDialog), button("Review…", "btn primary", () => saveTo(Number(sel.value)))));
  sel.focus();
}

// Restore refreshes from the server: an open editor on that slot reopens if it has no unsaved changes.
export function afterRestore(slot) {
  if (E && E.slot === slot && !dirty()) { const sid = E.session; ctx.call("editor_close", { session: sid }).catch(() => {}); openEditor(slot); }
}
