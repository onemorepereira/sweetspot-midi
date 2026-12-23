// A patch as a draft (docs/ux ADR-X1; docs/chain/design.md): the same board as the playing patch, but nothing
// reaches the pedal until Save, which the engine previews, then writes through its backed-up path. A draft starts from the
// playing patch with the first change of its effects or name, or from another patch with Edit patch.
import { buildBoard, focusKey, focusOn } from "./zoom/board.js";
import { closePicker, pickEffect } from "./zoom/picker.js";
import { effectName } from "./names.js";
import { closeMenuIn } from "./menu.js";
import { same, storedOf } from "./zoom/model.js";

const MAX = 6;
const AMP_GROUP = 0x04;
const LINESEL = new Set([0x07000F00, 0x09000F00]);
const BPM = new Set([0x07000FF0]);
const NAME_OK = /^[A-Za-z0-9 !%&'+,\-.=_]*$/;
const GAP_MS = 600;  // typing in the name with shorter pauses is one undo step

// ctx: {call, el, button, num, toast, errText, openDialog, closeDialog, actions, onceButton, running, showResult, failure, getState,
//   catalog(), live, head(slot, nameNode), changed() (the bar and the panel), refresh() (the whole page), touch(key), ...}
let ctx = null;
// the open draft: {session, version, slot, draft, baseline, opened, source, chain, mm, isNew, playing, lost, quiet, past, future}
// quiet: a live save's session; the board stays the playing patch's
let E = null;
let board = null;

export function initEditor(c) { ctx = c; }
export const editorOpen = () => E !== null && !E.quiet;
export const editorSlot = () => (editorOpen() ? E.slot : null);
export const editorDirty = () => editorOpen() && dirty();

const byId = (id) => ctx.catalog().find((d) => d.id === id);
const idOf = (fx) => (fx.keep !== undefined ? E.source[fx.keep].id : fx.id);
const hex = (id) => `0x${id.toString(16).toUpperCase().padStart(8, "0")}`;
const nameOf = (id) => byId(id)?.name ?? (id === 0 ? "Empty" : hex(id));
const dirty = () => JSON.stringify(E.draft) !== E.baseline;
const copy = (x) => JSON.parse(JSON.stringify(x));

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

// the one-of-a-kind rules only, for the picker: why this effect can't join these, or null
function blockedBy(ids, id) {
  const effects = [...ids, id].map((x) => ({ keep: x }));
  return ruleProblems({ name: "x", effects }, Object.fromEntries([...ids, id].map((x) => [x, { id: x }])), new Map(ctx.catalog().map((d) => [d.id, d])))
    .find((s) => s.startsWith("One "))?.replace(/:.*/, ".") ?? null;
}

// ---------------------------------------------------------------- open and close
function fromReply(r, more = {}) {
  E = { session: r.session, version: r.version, slot: r.slot, mm: r.mm, isNew: Boolean(r.new), source: r.source_effects || [], chain: r.chain ?? null,
    playing: Boolean(r.playing), draft: copy(r.draft), opened: JSON.stringify(r.draft), past: [], future: [], lost: false, ...more };
  // a new patch, or a playing patch whose live edits aren't stored yet, starts as changed
  E.baseline = r.new || r.unstored ? "(not stored on the pedal)" : E.opened;
}
const closeSession = (sid) => ctx.call("editor_close", { session: sid }).catch(() => {});  // gone with the connection anyway
function drop() { if (E) { closeSession(E.session); E = null; board = null; closePicker(); } }

// The playing patch as a draft: every live send first, then the pedal's own copy of what plays, which must be what the page
// shows. Returns the engine's reply, or null when it said why not.
async function openPlaying() {
  const { live, call, toast, errText, getState } = ctx, slot = getState().selected;
  if (!(await live.settle())) return null;
  try {
    const r = await call("editor_open", { slot });
    const now = live.edits, seen = r.chain && now.patch ? storedOf(r.chain, now.patch) : null;
    if (r.playing && now.slot === slot && seen && [...seen].every(([k, v]) => now.now.get(k) === v)) return r;
    closeSession(r.session);
    toast("The pedal changed just now, so nothing was done. Try again.", true);
  } catch (e) { toast(errText(e), true); }
  return null;
}
// the first change of the playing patch's effects or name. change(draft): draft positions are the pedal's own (effect.index)
export async function startDraft(change, focus = null) {
  const main = document.getElementById("main"), bar = document.getElementById("bar");
  if (main.inert || opening) return;
  main.inert = bar.inert = true;  // no late turn and no second click until the draft is drawn
  try {
    const r = await openPlaying();
    if (!r) return;
    main.inert = false;  // the focus can't go into it while it is
    fromReply(r);
    E.past.push(JSON.stringify(E.draft));
    change(E.draft);
    render(focus);
    ctx.refresh();
  } finally { main.inert = bar.inert = false; }
}

let opening = false;  // a patch is on its way into the editor: the playing one isn't taken into a draft or saved meanwhile
export async function openEditor(slot) {
  if (opening || document.getElementById("main").inert || !(await leaveDraft())) return;
  opening = true;
  try {
    if (!(await ctx.live.settle())) return;
    fromReply(await ctx.call("editor_open", { slot }));
  } catch (e) { ctx.toast(errText(e), true); return; } finally { opening = false; }
  render("name");
  ctx.refresh();
}

export async function newPatch(slot) {
  if (!(await leaveDraft())) return;
  const { el, button, num, openDialog, closeDialog, actions, call } = ctx;
  const input = el("input");
  input.type = "text"; input.maxLength = 28; input.value = "New Patch";
  const msg = el("p", null, "");
  const go = button("Create and edit", "btn primary", async () => {
    if (!(await ctx.live.settle())) return;
    call("editor_new", { slot, name: input.value }).then((r) => { closeDialog(); fromReply(r); render("add"); ctx.refresh(); })
      .catch((e) => { msg.textContent = errText(e); });
  });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") go.click(); });
  const label = el("label", null, "Name");
  label.append(input);
  openDialog(el("h3", null, `New patch in slot ${num(slot)}`), label,
    el("div", "meta", "Up to 28 characters: A–Z a–z 0–9 space ! % & ' + , - . = _"), msg, actions(button("Cancel", "btn", closeDialog), go));
  input.focus();
  input.select();
}

function ask(title, text, stay, leave) {
  const { el, button, openDialog, closeDialog, actions } = ctx;
  return new Promise((resolve) => {
    let yes = false;
    openDialog(el("h3", null, title), el("p", null, text),
      actions(button(stay, "btn", closeDialog), button(leave, "btn danger", () => { yes = true; closeDialog(); })));
    document.getElementById("dlg").addEventListener("close", () => resolve(yes), { once: true });
  });
}
// before anything replaces the draft on the page: true if there is none, nothing to lose, or the user agrees
export async function leaveDraft() {
  if (!editorOpen()) return true;
  if (dirty() && !(await ask(`Discard changes to patch ${ctx.num(E.slot)}?`, "Nothing was saved to the pedal.", "Keep editing", "Discard"))) return false;
  drop();
  ctx.refresh();
  return true;
}
// before the page leaves for another pedal
export async function confirmDiscard() {
  const draft = editorDirty(), live = ctx.live.edits.pageOnly;
  if (!draft && !live) return true;
  return ask("Switch pedals?", draft ? `Your unsaved changes to patch ${ctx.num(E.slot)} will be lost.` : "Edits this page keeps for you, that the pedal isn't playing, will be lost.",
    "Keep editing", "Switch and lose the changes");
}

// the pedal went away: the draft stays, says so, and can be taken up again once it is back
export function connectionLost() {
  if (!E) return;
  if (E.quiet) { E = null; return; }
  if (E.lost) return;
  E.lost = true;
  closePicker();
  render();
}

// ---------------------------------------------------------------- the draft on the board
function effects() {
  return E.draft.effects.map((fx, index) => {
    const id = idOf(fx), d = byId(id), known = fx.keep === undefined;
    return { index, id, name: nameOf(id), category: d?.category ?? "Unknown", on: fx.on, known,
      params: known ? d.params.map((p, k) => ({ ...p, no: k + 2, value: fx.values[k] })).filter((p) => !p.hidden) : [],
      note: known ? null : id === 0 ? "An empty place in the patch." : "Sweetspot doesn't know this effect. It is kept as it is: you can move it, switch it on or off, or remove it." };
  });
}
export const draftEffects = () => (editorOpen() ? effects() : []);

function mutate(fn, focus = focusKey()) {
  E.past.push(JSON.stringify(E.draft));
  E.future = [];
  fn(E.draft);
  render(focus);
}
const shift = (list, from, to) => { const [x] = list.splice(from, 1); list.splice(to, 0, x); };
export const defaults = (d) => ({ id: d.id, on: true, values: d.params.map((p) => p.default) });

// what the board's ⋯ menus and drags do to a draft; the playing patch goes through startDraft with the same (app.js)
export const change = {
  put: (at, d) => (draft) => { draft.effects.splice(at, 0, defaults(d)); },
  swap: (at, d) => (draft) => { draft.effects[at] = { ...defaults(d), on: draft.effects[at].on }; },
  move: (from, to) => (draft) => shift(draft.effects, from, to),
  remove: (at) => (draft) => { draft.effects.splice(at, 1); },
};
// ids: the effects it joins; replaced: the id it takes the place of, or null
export function choose({ ids, replaced = null, back, onUse }) {
  pickEffect({ catalog: ctx.catalog(), title: replaced === null ? "Add an effect" : `Change ${effectName(nameOf(replaced))}`, use: replaced === null ? "Add" : "Use",
    current: replaced, blocked: (d) => blockedBy(ids, d.id), onUse, onClose: () => focusOn(back) });
}

const actionsOnBoard = {
  power: (i, on) => mutate((d) => { d.effects[i].on = Boolean(on); }),
  edit(i, no, value, begin) {
    if (begin) { E.past.push(JSON.stringify(E.draft)); E.future = []; }
    E.draft.effects[i].values[no - 2] = value;
    marks();
    ctx.changed();  // the control is being dragged: the board isn't drawn again
  },
  touch: (i, no) => ctx.touch(`${i}:${no}`),
  add: (at) => choose({ ids: E.draft.effects.map(idOf), back: "add", onUse: (d) => mutate(change.put(at, d), `${at}:more`) }),
  change: (i) => choose({ ids: E.draft.effects.filter((_, k) => k !== i).map(idOf), replaced: idOf(E.draft.effects[i]), back: `${i}:more`,
    onUse: (d) => mutate(change.swap(i, d), `${i}:more`) }),
  move: (from, to) => mutate(change.move(from, to), `${to}:more`),
  remove: (i) => mutate(change.remove(i), E.draft.effects.length > 1 ? `${Math.min(i, E.draft.effects.length - 2)}:more` : "add"),
  reset: (i) => mutate((d) => { d.effects[i].values = defaults(byId(d.effects[i].id)).values; }),
};
// a starting point: several controls of one effect as one step. set: [{key: "<i>:<no>", value}]
export const applyToDraft = (set) => mutate((d) => { for (const { key, value } of set) { const [i, no] = key.split(":").map(Number); d.effects[i].values[no - 2] = value; } });

// dots: what differs from the patch as opened; an effect is the one it was by its id and its turn among the same
function marks() {
  const was = JSON.parse(E.opened).effects, turn = new Map(), seen = new Map();
  was.forEach((fx) => { const id = idOf(fx); turn.set(id, [...(turn.get(id) ?? []), fx]); });
  E.draft.effects.forEach((fx, i) => {
    const id = idOf(fx), n = seen.get(id) ?? 0, old = turn.get(id)?.[n];
    seen.set(id, n + 1);
    board.power.get(i)?.mark(Boolean(old) && old.on !== fx.on);
    if (fx.values) fx.values.forEach((v, k) => board.controls.get(`${i}:${k + 2}`)?.mark(Boolean(old?.values) && old.values[k] !== v));
  });
}

let typed = 0;
export function render(focus = focusKey()) {
  if (!editorOpen()) return;
  closeMenuIn("#main");
  const { el, button } = ctx, main = document.getElementById("main");
  const root = el("div", "editor");
  const name = el("input", "name-input");
  name.type = "text"; name.maxLength = 28; name.value = E.draft.name; name.dataset.f = "name";
  name.setAttribute("aria-label", "Patch name");
  name.disabled = E.lost;
  name.addEventListener("input", () => {
    const now = performance.now();
    if (now - typed > GAP_MS) { E.past.push(JSON.stringify(E.draft)); E.future = []; }
    typed = now;
    E.draft.name = name.value;
    problems();
    ctx.changed();
  });
  typed = 0;
  const parts = [ctx.head(E.slot, name)];
  if (E.lost) {
    const b = el("div", "banner bad"), back = ctx.getState()?.status === "connected";
    b.append(el("span", "t", back ? "The pedal is back. Your draft is still here." : "The pedal was disconnected. Your draft is kept on this page until it's back."));
    if (back) b.append(button("Continue with my draft", "btn small", () => rebind()), button("Discard it", "btn small", () => { drop(); ctx.refresh(); }));
    parts.push(b);
  }
  const box = el("div", "problems hidden");
  box.setAttribute("role", "alert");
  board = buildBoard(effects(), actionsOnBoard, { locked: E.lost });
  root.append(...parts, box, board.node);
  main.replaceChildren(root);
  problems();
  marks();
  focusOn(focus);
  ctx.changed();
}
function problems() {
  E.problems = ruleProblems(E.draft, E.source, new Map(ctx.catalog().map((d) => [d.id, d])));
  const box = document.querySelector(".problems");
  box.replaceChildren(...E.problems.map((p) => ctx.el("div", null, p)));
  box.classList.toggle("hidden", !E.problems.length);
}

// undo and redo cover knobs, switches, effects and the name
export function draftUndo(redo = false) {
  if (E.lost) return;
  const [a, b] = redo ? [E.future, E.past] : [E.past, E.future];
  if (!a.length) return;
  b.push(JSON.stringify(E.draft));
  E.draft = JSON.parse(a.pop());
  render();
}
// a value still being typed is taken first; false if it can't be: its field stays, with why
const taken = () => !board || [...board.controls.values()].every((c) => c.commit?.() ?? true);
// what the bottom bar shows of the draft (zoom/bar.js)
export function draftView() {
  const st = ctx.getState(), playing = st?.selected === E.slot, d = dirty(), ok = !E.lost && ctx.writesAllowed() && !E.problems.length;
  return { draft: true, num: ctx.num(E.slot), canUndo: E.past.length > 0 && !E.lost, canRedo: E.future.length > 0 && !E.lost,
    state: d ? ["wait", "Save to hear your edits"] : ["", "No changes to save"], canRevert: d && !E.lost, canSave: ok && d, canSaveAs: ok,
    undo: () => draftUndo(), redo: () => draftUndo(true), save: () => { if (taken()) saveTo(E.slot); }, saveAs: () => { if (taken()) saveAsDialog(); },
    revert: () => (playing && !E.isNew ? leaveDraft() : mutate((x) => { const o = E.isNew ? { name: x.name, effects: [] } : JSON.parse(E.opened); x.name = o.name; x.effects = o.effects; })),
    close: () => leaveDraft() };
}

// ---------------------------------------------------------------- save
const errText = (e) => (e && e.error) || String(e);
function chips(names) {
  const d = ctx.el("div", "chips");
  if (!names.length) d.append(ctx.el("span", "sub", "No effects"));
  for (const n of names) d.append(ctx.el("span", "chip plain", effectName(n)));
  return d;
}
const LOST = "The pedal was disconnected, so nothing was saved. Your draft is still on this page.";
// the playing patch as it sounds now, saved without a draft on the page
export async function saveLive() {
  if (E || opening || !ctx.live.commit()) return;
  const r = await openPlaying();
  if (!r) return;
  if (E || opening) { closeSession(r.session); return; }  // another patch was opened to edit meanwhile
  if (!r.unstored) { closeSession(r.session); ctx.toast(`Patch ${ctx.num(r.slot)} is already saved.`); ctx.live.reread(r.slot); return; }
  fromReply(r, { quiet: true });
  saveTo(E.slot);
}
const quietEnd = () => { if (E?.quiet && !E.running) drop(); };

function saveTo(target) {
  const { call, el, button, num, openDialog, closeDialog, actions } = ctx;
  if (!E || E.lost) { closeDialog(); ctx.toast(LOST, true); return; }  // a dialog left open while the pedal went away
  const mine = E;
  call("editor_plan", { session: E.session, version: E.version, target, name: E.draft.name, effects: E.draft.effects })
    .then((res) => {
      if (E !== mine || E.lost) return;
      if (res.noop) { ctx.toast(res.message); quietEnd(); return; }
      const parts = [el("h3", null, `Save patch ${num(target)}?`)];
      if (res.replaces) parts.push(el("p", null, `Replaces ${num(target)} “${res.replaces}”.`));
      const before = res.before || [], after = res.after || [];
      if (before.join() === after.join()) parts.push(chips(after));
      else parts.push(el("div", "sub", "Before"), chips(before), el("div", "sub", "After"), chips(after));
      const ab = ctx.live.edits.ab;
      if (E.quiet && ab.other && !same(ab.other, ctx.live.edits.now)) parts.push(el("p", null, `Saves version ${ab.on}. Version ${ab.on === "A" ? "B" : "A"} stays on this page, not saved.`));
      const moved = E.playing && !E.quiet && E.draft.effects.map(idOf).join() !== E.source.map((s) => s.id).join();
      if (moved && ab.other && !same(ab.other, ctx.live.edits.now)) parts.push(el("p", null, `Version ${ab.on === "A" ? "B" : "A"} was made for the effects as they were. It can't be played on this patch once it's saved.`));
      if (res.kind === "switch") parts.push(el("div", "banner", res.message));
      parts.push(el("p", "sub", "A backup is taken first; the pedal's copy is read back to check it."), ctx.persistNote(ctx.getState()));
      // spec AC10: persist() is asked before the job starts, outside the pedal queue
      const go = ctx.onceButton(`Save patch ${num(target)}`, "btn primary", (open) => ctx.ensurePersist().then(() => open() && run(res, target)));
      openDialog(...parts, actions(button("Cancel", "btn", closeDialog), go));
      document.getElementById("dlg").addEventListener("close", quietEnd, { once: true });
      go.focus();
    }).catch((e) => {
      const m = errText(e);
      if (E === mine && !E.quiet && /changed on the pedal since you opened/.test(m)) { changedDialog(m); return; }
      ctx.toast(m, true);
      quietEnd();
    });
}
function run(res, target) {
  const { call, running, showResult, failure, num } = ctx, mine = E;
  if (!E || E.lost) { ctx.closeDialog(); ctx.toast(LOST, true); return; }
  E.running = true;
  running(res.kind === "switch" ? `Saving patch ${num(target)} (switching to ${num(res.mm)})…` : `Writing slot ${num(target)}…`);
  const op = res.kind === "switch" ? "run_switch_write" : "run_write";
  call(op, { plan_id: res.plan_id }).then((r) => {
    const saved = Boolean(r.editor) && E === mine && r.editor.session === E.session;
    if (saved) {
      ctx.live.edits.saved(target);
      if (E.playing || E.quiet) drop();  // back to the playing patch, live
      else {
        Object.assign(E, { version: r.editor.version, slot: r.editor.slot ?? target, draft: copy(r.editor.draft), source: r.editor.source_effects, isNew: false,
          chain: ctx.getState()?.library[target]?.chain ?? E.chain, past: [], future: [] });  // keep indexes now point into the new snapshot
        E.baseline = E.opened = JSON.stringify(E.draft);
        render(null);
      }
      ctx.refresh();
    }
    showResult({ op: "write", ...r });
  }).catch((e) => showResult(failure("write", e, target))).finally(() => { if (E === mine) { E.running = false; quietEnd(); } });
}
function changedDialog(m) {
  const { el, button, openDialog, closeDialog, actions } = ctx, slot = E.slot;
  openDialog(el("h3", null, "Changed on the pedal"), el("p", null, m), el("p", null, "Saving your draft anyway replaces what is there now. It is backed up first."),
    actions(button("Keep editing", "btn", closeDialog),
      button("Open the pedal's version", "btn", () => { closeDialog(); const now = ctx.getState().selected === slot; drop(); if (now) ctx.refresh(); else openEditor(slot); }),
      button("Save my draft anyway", "btn primary", () => { closeDialog(); rebind().then((ok) => { if (ok) saveTo(E.slot); }); })));
}
// The draft on a new session, after a disconnect or a change on the pedal. Its values are explicit; an effect Sweetspot doesn't
// know is taken from the pedal, so it must be the only one with its id there and here, and unchanged.
async function rebind() {
  const old = E;
  let r;
  try { r = await ctx.call(old.isNew ? "editor_new" : "editor_open", old.isNew ? { slot: old.slot, name: old.draft.name } : { slot: old.slot }); }
  catch (e) { ctx.toast(errText(e), true); return false; }
  const stored = (chain, id) => JSON.stringify((chain?.fx ?? []).filter((f) => f[1] === id).map((f) => f[4]));
  const effects2 = [];
  for (const fx of old.draft.effects) {
    if (fx.keep === undefined) { effects2.push(copy(fx)); continue; }
    const id = old.source[fx.keep].id, here = old.source.filter((s) => s.id === id), there = (r.source_effects ?? []).filter((s) => s.id === id);
    if (E !== old || here.length !== 1 || there.length !== 1 || stored(old.chain, id) !== stored(r.chain, id)) {
      closeSession(r.session);
      ctx.toast("This patch has an effect Sweetspot doesn't know, and it isn't the same on the pedal now. The draft can't be saved over it.", true);
      return false;
    }
    effects2.push({ keep: r.source_effects.indexOf(there[0]), on: fx.on });
  }
  if (E !== old) { closeSession(r.session); return false; }
  if (!old.lost) closeSession(old.session);
  const history = old.draft.effects.every((f) => f.keep === undefined) ? { past: old.past, future: old.future } : {};
  fromReply(r, history);
  E.draft = { name: old.draft.name, effects: effects2 };
  render();
  ctx.refresh();
  return true;
}
function saveAsDialog() {
  const { el, button, num, openDialog, closeDialog, actions, getState } = ctx;
  const st = getState();
  const sel = el("select");
  sel.setAttribute("aria-label", "Save into slot");
  for (const r of st.library) {
    if (r.slot === E.slot) continue;
    const o = el("option", null, `${num(r.slot)} ${r.name}${r.slot === st.selected ? " (playing)" : ""}`);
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

// A slot was written some other way (load, restore, copy): its waiting edits are for a patch that is gone, and an open draft
// of it without changes shows the new one.
export function afterRestore(slot, renamed = false) {
  if (!renamed) ctx.live.edits.drop(slot);
  if (editorOpen() && E.slot === slot && !dirty()) { drop(); if (ctx.getState()?.selected !== slot) openEditor(slot); else ctx.refresh(); }
}
