// The playing patch's live edits (docs/ux ADR-X2, ADR-X3): what each control sends, one message in flight per control,
// and undo, compare, A/B, revert and kept edits on top of that same path. model.js decides what to send; the board and the
// bar (board.js, bar.js) draw what this says.
import { Edits, difference } from "./model.js";

const REREAD_MS = [6000, 12000];  // AUTO SAVE was seen storing within 5 s of a change

// ctx: {call, toast, errText, getState, changed(), firstEdit()}: changed() is told whenever what the page shows may differ
export function createLive(ctx) {
  const edits = new Edits();
  const controls = new Map();  // key -> {key, api, target, inflight, queued, stateValue}
  let switching = 0;           // groups of sends on their way: every control and button waits
  let token = 0;               // the gesture a control's change belongs to
  let shown = null;            // the state the page shows
  let waiting = [];            // resolvers of idle()
  let unread = null;           // the edits' stamp when the pedal's copy couldn't be read
  const timers = new Map();    // slot -> the rereads to come

  // ---------------------------------------------------------------- the state
  // A state whose loads is null was read while the pedal changed patch: the page keeps what it shows until the next one.
  function steady(st) {
    if (st.loads !== null || !shown?.patch) return st;
    return { ...st, patch: shown.patch, selected: shown.selected };
  }
  // returns true if the board must be built again
  function update(st) {
    const before = edits.slot, stamp = edits.stamp;
    shown = st;
    if (st.loads === null) return false;
    const board = edits.update(st.selected, st.patch, st.library[st.selected]?.chain ?? null, st.loads);
    if (board && before !== null) {
      if (before !== st.selected) later(before);
      reread(st.selected);
    }
    if (edits.stamp !== stamp) later(st.selected);
    release();
    return board;
  }
  function gone() {
    if (edits.slot === null) return;
    edits.gone();
    for (const ts of timers.values()) ts.forEach(clearTimeout);
    timers.clear();
    controls.clear();
    shown = null;
    switching = 0;
    release();
  }

  // the pedal's own copy of a slot, read again: the only way to know what AUTO SAVE did
  function reread(slot) {
    const stamp = edits.stamp;
    return ctx.call("reread", { slot }).then((row) => { edits.reread(slot, row.chain ?? null, stamp); if (slot === edits.slot) unread = row.chain ? null : stamp; ctx.changed(); },
      () => { if (slot === edits.slot) { unread = stamp; ctx.changed(); } });  // no answer: no claim
  }
  function later(slot) {
    for (const t of timers.get(slot) ?? []) clearTimeout(t);
    timers.set(slot, REREAD_MS.map((ms) => setTimeout(() => reread(slot), ms)));
  }

  // ---------------------------------------------------------------- sending: one in flight per control, the newest value kept
  // Each control belongs to the board it was built for: once that is rebuilt, nothing an old control still holds is sent.
  function register(key, api, target, value) {
    const c = { key, api, target, inflight: false, queued: null, stateValue: value };
    controls.set(key, c);
    return c;
  }
  const onBoard = (c) => controls.get(c.key) === c;
  const busy = () => [...controls.values()].some((c) => c.inflight || c.queued !== null);

  function applyState(key, value) {
    const c = controls.get(key);
    if (!c) return;
    c.stateValue = value;
    settleOne(c);
  }
  function settleOne(c) {
    if (onBoard(c) && !c.api.held() && !c.inflight && c.queued === null && c.api.value() !== c.stateValue) c.api.set(c.stateValue);
  }

  function send(c, value) {
    if (!onBoard(c)) return;
    if (c.inflight) { c.queued = value; return; }
    c.inflight = true;
    c.api.root?.classList.add("pending");
    const { slot, effect, id, no } = c.target;
    const sent = no === "tempo" ? ctx.call("set_tempo", { bpm: value, slot }) : ctx.call("set_param", { effect, param: no, value, effect_id: id, slot });
    sent.then(() => { if (c.queued !== null && !onBoard(c)) ctx.toast("The patch changed: your last change wasn't sent.", true); },
      (e) => ctx.toast(ctx.errText(e), true))
      .finally(() => {
        const q = c.queued;
        c.inflight = false;
        c.queued = null;
        if (q !== null && onBoard(c)) { send(c, q); return; }
        c.api.root?.classList.remove("pending");
        settleOne(c);
        release();
      });
  }
  // everything sent was answered, and the page shows a state read after it
  const idle = () => new Promise((resolve) => { waiting.push(resolve); release(); });
  function release() {
    if (busy() || (shown && shown.loads === null)) return;
    const w = waiting;
    waiting = [];
    for (const f of w) f();
  }

  // a change by hand. begin: it starts a new gesture (one undo step)
  function edit(key, value, begin) {
    const c = controls.get(key);
    if (!c) return;
    if (locked()) { settleOne(c); return; }  // not taken: it shows the patch's value again
    if (begin) token += 1;
    edits.history.record(key, c.inflight ? c.last : c.stateValue, value, performance.now(), token);
    c.last = value;
    ctx.firstEdit();
    send(c, value);
    ctx.changed();
  }
  // values still being typed are taken; false if one can't be: its field stays, with why
  const commit = () => [...controls.values()].every((c) => c.api.commit?.() ?? true);
  // the pointer let go, or a typed value was taken: from here on the control follows the pedal again
  function letGo(key) { const c = controls.get(key); if (c) settleOne(c); }

  // ---------------------------------------------------------------- groups of changes
  const locked = () => switching > 0 || edits.compare !== null;
  async function group(changes) {
    for (const { key, value } of changes) {
      const c = controls.get(key);
      if (!c) continue;
      c.api.set(value);
      send(c, value);
    }
    await idle();
  }
  async function during(fn) {
    switching += 1;
    ctx.changed();
    try { return await fn(); } finally { switching = Math.max(0, switching - 1); ctx.changed(); }
  }
  // play a list of changes; true if the patch then plays all of them
  async function play(changes, opts) {
    edits.aim(changes, opts);
    await group(changes);
    return edits.landed();
  }
  const refused = () => ctx.toast("The pedal didn't take every change.", true);

  function step(which) {
    if (locked()) return Promise.resolve();
    return during(async () => {
      await idle();
      let changes = [];
      while (!changes.length && edits.history[which === "undo" ? "canUndo" : "canRedo"]) {  // a step that was refused is skipped
        changes = edits.history[which]().filter(({ key, value }) => edits.now.get(key) !== value);
      }
      if (changes.length && !(await play(changes, { edits: false }))) refused();
    });
  }
  // several controls as one undo step: a starting point, a reset, revert
  function apply(changes) {
    if (locked()) return Promise.resolve();
    return during(async () => {
      await idle();
      const real = changes.map(({ key, value }) => ({ key, from: edits.now?.get(key), to: value })).filter((c) => c.from !== undefined && c.from !== c.to);
      if (!real.length) return;
      const slot = edits.slot;
      ctx.firstEdit();
      if (!(await play(real.map(({ key, to }) => ({ key, value: to }))))) refused();
      if (edits.slot === slot) edits.history.recordAll(real);
    });
  }
  const revert = () => (edits.opened ? apply(difference(edits.now, edits.opened)) : Promise.resolve());

  function compare() {
    if (switching) return Promise.resolve();
    return during(async () => {
      await idle();
      if (edits.compare) return back();
      await reread(edits.slot);
      if (!edits.canCompare) { ctx.toast("Nothing to compare: this is what's saved on the pedal."); return undefined; }
      const target = edits.startCompare();
      ctx.lockBoard();  // drawn again, read only: the controls to send through are the new ones
      await group(target);
      if (edits.compare && target.some(({ key, value }) => edits.now.get(key) !== value)) { refused(); return back(); }
      return undefined;
    });
  }
  async function back() {
    const changes = edits.endCompare();
    ctx.lockBoard();
    await group(changes);
    if (!edits.landed()) { ctx.toast("Not all of your edits came back. “Bring back your edits” sends the rest.", true); return false; }
    return true;
  }
  function toggleAB() {
    if (locked()) return Promise.resolve();
    return during(async () => {
      await idle();
      await group(edits.toggleAB());
      if (!edits.landed()) refused();
    });
  }
  function bringBack() {
    const left = edits.left;
    if (!left || locked()) return Promise.resolve();
    return apply(left);
  }

  // The one gate before anything that reads, leaves or replaces what plays: false if an edit didn't come back.
  async function settle() {
    await idle();
    if (!edits.compare) return true;
    return during(back);
  }

  return { edits, steady, update, gone, reread, later, register, applyState, edit, commit, letGo, locked, idle, settle, compare, toggleAB, bringBack, apply, revert,
    during, undo: () => step("undo"), redo: () => step("redo"), clear: () => controls.clear(), control: (key) => controls.get(key),
    get unread() { return unread !== null && unread === edits.stamp; }, get switching() { return switching > 0; } };
}
