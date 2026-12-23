// What the Zoom page knows about the playing patch's edits (docs/ux ADR-X2, ADR-X3): the values as opened, as
// stored and as playing, the undo history, A/B, and the edits kept when the patch changes. Pure: no DOM, nothing is
// sent from here; the page sends the {key, value} lists these functions return.
// An effect Sweetspot doesn't know has only its on/off here: its other values can't be sent.
// values: Map(key -> number), key "tempo" or "<effect index>:<param no>", param 0 being on/off.

export const GAP_MS = 600;  // steps on one control closer than this are one undo entry
const LIMIT = 200;          // undo entries kept

// the state's patch, as {ids, values}
export function valuesOf(patch) {
  if (patch.error) return { ids: "unreadable", values: new Map() };
  const values = new Map([["tempo", patch.tempo]]);
  for (const fx of patch.effects) {
    values.set(`${fx.index}:0`, fx.enabled ? 1 : 0);
    if (fx.known !== false) for (const p of fx.params) values.set(`${fx.index}:${p.no}`, p.value);
  }
  return { ids: idsOf(patch.effects.map((e) => [e.index, e.id])), values };
}
// a stored patch (a library row's `chain`), read with the playing patch's own keys; null if its effects differ
export function storedOf(chain, patch) {
  if (!chain || patch.error || idsOf(chain.fx) !== idsOf(patch.effects.map((e) => [e.index, e.id]))) return null;
  const values = new Map([["tempo", chain.tempo]]);
  chain.fx.forEach(([index, , , on, vals], i) => {
    values.set(`${index}:0`, on);
    if (patch.effects[i].known !== false) patch.effects[i].params.forEach((p, k) => values.set(`${index}:${p.no}`, vals[k]));
  });
  return values;
}
const idsOf = (list) => list.map(([index, id]) => `${index}:${id}`).join();

// what to send to go from one set of values to another: [{key, value}]
export function difference(from, to) {
  const out = [];
  for (const [key, value] of to) if (from.has(key) && from.get(key) !== value) out.push({ key, value });
  return out;
}
// a set of values with some controls changed
export const overlay = (values, changes) => { const m = new Map(values); for (const c of changes) m.set(c.key, c.value); return m; };
export const same = (a, b) => difference(a, b).length === 0;

export class History {
  constructor() { this.clear(); }
  clear() { this.done = []; this.undone = []; this.open = null; }
  // one step of one control. gesture: a drag's own token, else null (steps are then joined by time)
  record(key, from, to, now, gesture = null) {
    if (from === to) return;
    this.undone = [];
    const o = this.open, last = this.done.at(-1);
    const joins = o && last && o.key === key && (gesture !== null ? o.gesture === gesture : o.gesture === null && now - o.at < GAP_MS);
    if (joins) {
      last[0].to = to;
      if (last[0].from === to) { this.done.pop(); this.open = null; return; }
    } else this.push([{ key, from, to }]);
    this.open = { key, gesture, at: now };
  }
  // several controls as one entry: a starting point, a reset, revert
  recordAll(changes) {
    const real = changes.filter((c) => c.from !== c.to);
    if (!real.length) return;
    this.undone = [];
    this.push(real);
    this.open = null;
  }
  push(entry) { this.done.push(entry); if (this.done.length > LIMIT) this.done.shift(); }
  get canUndo() { return this.done.length > 0; }
  get canRedo() { return this.undone.length > 0; }
  undo() { return this.step(this.done, this.undone, "from"); }
  redo() { return this.step(this.undone, this.done, "to"); }
  step(a, b, side) {
    const e = a.pop();
    this.open = null;
    if (!e) return [];
    b.push(e);
    return e.map((c) => ({ key: c.key, value: c[side] }));
  }
}

// The edits of the patch now playing, and those left behind (AC13). What is kept is only the controls that were changed, by
// slot and effects: an edit of one control never brings back another's old value.
const boardOf = (slot, ids) => `${slot}|${ids}`;
export class Edits {
  constructor() { this.kept = new Map(); this.history = new History(); this.stamp = 0; this.boards = 0; this.gone(true); }
  reset() { this.history.clear(); this.compare = null; this.goal = null; this.ab = { on: "A", other: null }; }
  // the pedal went away: what was only heard is kept for when it returns
  gone(first = false) {
    if (!first) this.keep();
    this.slot = this.ids = this.patch = this.opened = this.stored = this.now = null;
    this.loads = 0;
    this.trusted = this.rebuilt = false;
    this.touched = new Set();  // controls changed since the pedal's copy was last read
    this.boards += 1;
    this.reset();
  }
  store(chain) {
    this.stored = storedOf(chain, this.patch);
    this.rebuilt = Boolean(chain) && !this.patch.error && this.stored === null;  // the stored patch has other effects
  }
  // Each state from the engine. Returns true on a new board: another patch, other effects, or the patch loaded again. A
  // load that left every value as it was changed nothing the page knows, so it isn't one.
  update(slot, patch, chain, loads = 0) {
    const { ids, values } = valuesOf(patch), connecting = this.slot === null;
    const moved = this.now !== null && ids === this.ids ? difference(this.now, values) : [];
    const board = slot !== this.slot || ids !== this.ids || (loads !== this.loads && moved.length > 0);
    if (board && !connecting) this.keep();
    Object.assign(this, { slot, ids, loads, patch, now: values });
    this.store(chain);
    if (board || moved.length) this.stamp += 1;
    if (board) {
      this.reset();
      this.boards += 1;
      this.touched = new Set();
      this.trusted = connecting;  // the whole library was read just now
      this.opened = new Map(connecting && this.stored ? this.stored : values);
      const k = this.fits();
      if (k?.other) { this.ab.other = overlay(values, k.other); k.other = null; }
    } else if (moved.length) {
      this.trusted = false;  // the pedal may have stored the values before this change
      for (const { key, value } of moved) {
        this.touched.add(key);
        // turned on the pedal during a comparison: that is an edit too
        if (this.compare && value !== this.compare.target.get(key)) this.compare.edits.set(key, value);
      }
    }
    if (this.goal && same(this.now, this.goal.values)) this.goal = null;
    this.settle(this.fits(), values);
    return board;
  }
  // The pedal's copy of a slot was read. stamp: this.stamp when the read was asked for; a change since makes it old news.
  reread(slot, chain, stamp) {
    if (slot !== this.slot) {
      for (const k of [...this.kept.values()]) if (k.slot === slot) { const s = storedOf(chain, k.patch); if (s) this.settle(k, s); }
      return;
    }
    if (stamp !== this.stamp) return;
    this.store(chain);
    this.trusted = true;
    this.touched = new Set();
  }
  // edits that are all in `values` need no keeping
  settle(k, values) {
    if (!k) return;
    if (k.changes.every(({ key, value }) => values.get(key) === value)) k.changes = [];
    if (!k.changes.length && !k.other) this.kept.delete(boardOf(k.slot, k.ids));
  }
  fits() { return this.kept.get(boardOf(this.slot, this.ids)) ?? null; }
  // edits waiting for this patch with other effects in it than it has now
  get misfits() { return [...this.kept.values()].filter((k) => k.slot === this.slot && k.ids !== this.ids); }
  // the waiting changes that nothing newer replaced; mine: the values that count as the user's now
  waiting(k, mine) { return k ? k.changes.filter(({ key }) => mine.get(key) === this.opened.get(key)) : []; }
  put(changes, other, mine) {
    const k = this.fits(), all = new Map(this.waiting(k, mine).map((c) => [c.key, c.value]));
    for (const { key, value } of changes) all.set(key, value);
    other = other ?? k?.other ?? null;
    if (!all.size && !other) { this.kept.delete(boardOf(this.slot, this.ids)); return; }
    this.kept.set(boardOf(this.slot, this.ids), { slot: this.slot, ids: this.ids, patch: this.patch, changes: [...all].map(([key, value]) => ({ key, value })), other });
  }
  // what stops playing: what it was to sound like, not what a comparison or a half-sent switch played
  keep() {
    if (this.now === null) return;
    const mine = this.compare?.edits ?? this.goal?.values ?? this.now, known = this.trusted && this.stored && !this.compare && !this.goal;
    const changes = new Map(difference(known ? this.stored : this.opened, mine).map((c) => [c.key, c]));
    if (!known) for (const key of this.touched) if (mine.has(key)) changes.set(key, { key, value: mine.get(key) });
    const other = this.ab.other ? difference(mine, this.ab.other) : [];
    this.put([...changes.values()], other.length ? other : null, mine);
  }
  // Several controls are about to be sent: where they are to end up, until the patch plays all of it. edits: false for a
  // step whose failure loses nothing of the user's (undo).
  aim(changes, { edits = true } = {}) {
    this.aimed = this.boards;
    this.goal = changes.length ? { values: overlay(this.now, changes), edits } : null;
  }
  // every send was answered. false if the patch doesn't play what was aimed at; those edits are then waiting to be sent again
  landed() {
    const goal = this.goal;
    this.goal = null;
    if (this.aimed !== this.boards) return false;  // another patch came first: keep() has them
    if (!goal || same(this.now, goal.values)) return true;
    if (goal.edits) this.put(difference(this.now, goal.values), null, this.now);
    return false;
  }
  // unsaved edits left on this patch earlier: what to send, or null
  get left() {
    if (this.now === null || this.compare || this.goal) return null;
    const list = this.waiting(this.fits(), this.now).filter(({ key, value }) => this.now.has(key) && this.now.get(key) !== value);
    return list.length ? list : null;
  }
  // the slot holds something else now, or the user let them go
  drop(slot = this.slot) { for (const [key, k] of [...this.kept]) if (k.slot === slot) this.kept.delete(key); }
  // would a reload of the page lose something the pedal doesn't play?
  get pageOnly() {
    const here = this.fits();
    return [...this.kept.values()].some((k) => k !== here) || this.left !== null || Boolean(here?.other) || this.compare !== null || this.goal !== null
      || (this.ab.other !== null && !same(this.ab.other, this.now));
  }
  // this page saved what the slot plays: that is the new starting point. Edits still waiting stay on offer.
  saved(slot = this.slot) {
    if (slot !== this.slot) { this.drop(slot); return; }
    const k = this.fits();
    if (k) { k.changes = this.waiting(k, this.now); this.settle(k, this.now); }
    this.opened = new Map(this.now);
    this.touched = new Set();
    const { ab } = this;
    this.reset();
    this.ab = ab;  // the version not saved stays a click away
  }
  // "comparing" | "saved" | "unsaved" | "autosaved" (the pedal stored the edits itself) | "unknown" (no claim to make)
  get status() {
    if (this.compare) return "comparing";
    if (this.now === null) return "unknown";
    if (this.trusted && this.rebuilt) return "unsaved";
    if (!this.stored || !this.trusted) return this.anyChanged ? "unsaved" : "unknown";
    if (!same(this.stored, this.now)) return "unsaved";
    return this.anyChanged ? "autosaved" : "saved";
  }
  changed(key) { return this.opened !== null && this.opened.has(key) && this.opened.get(key) !== this.now.get(key); }
  get anyChanged() { return this.opened !== null && !same(this.opened, this.now); }
  // compare: play the stored values; or, when the pedal stored the edits or its copy isn't known, the ones the patch was
  // opened with (compare.original)
  get useStored() { return Boolean(this.trusted && this.stored && !same(this.stored, this.now)); }
  get canCompare() { return this.compare !== null || (this.now !== null && (this.useStored || this.anyChanged)); }
  startCompare() {
    const original = !this.useStored, target = original ? this.opened : this.stored;
    this.compare = { edits: new Map(this.now), target: new Map(target), original };
    return difference(this.now, target);
  }
  endCompare() {
    const back = difference(this.now, this.compare.edits);
    this.compare = null;
    this.aim(back);
    return back;
  }
  toggleAB() {
    const now = new Map(this.now), other = this.ab.other ?? now, changes = difference(now, other);
    this.ab = { on: this.ab.on === "A" ? "B" : "A", other: now };
    this.history.clear();
    this.aim(changes);
    return changes;
  }
}
