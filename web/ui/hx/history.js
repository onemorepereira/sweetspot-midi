// Drafts and their undo history for the HX One editor (docs/hxone-ui spec U7; design R7, R25, R34). Pure:
// no DOM (webtests/hx_history.test.js).
// A draft is what this page has changed of one preset, on top of the pedal's body:
//   {edits: Map(entry -> value), name: string | null, exp: Map(entry -> [assigned, min, max]),
//    flux: Map(record.FLUX_FIELDS field -> value)}
// One History per preset holds its drafts, oldest first. The first is the undo floor: no edits, or, past CAP
// entries, the oldest draft still kept (never the saved body itself: R34). A gesture is one entry (R7): record()
// with begin false replaces the entry it is part of, if it is the same control's (key) and nothing came in between.
// A save starts the history over from what it wrote: mark() names the draft being saved, and settle() makes it the
// floor and carries over what was edited while the save ran.

export const CAP = 200;

export const emptyDraft = () => ({ edits: new Map(), name: null, exp: new Map(), flux: new Map() });
export const copyDraft = (d) => ({ edits: new Map(d.edits), name: d.name, exp: new Map([...d.exp].map(([k, v]) => [k, [...v]])), flux: new Map(d.flux) });
const NONE = Symbol("no gesture");
export const isDirty = (d) => d.edits.size > 0 || d.name !== null || d.exp.size > 0 || d.flux.size > 0;

const same = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]));

// draft d as a draft on top of the preset that saving `saved` gave. was(kind, key) is a value of the preset before
// the save (kind "edits", "exp" or "flux"; "name"): what d shows where the saved draft had a change and d has none.
export function carryOver(d, saved, was) {
  const out = emptyDraft();
  for (const kind of ["edits", "exp", "flux"]) {
    for (const k of new Set([...d[kind].keys(), ...saved[kind].keys()])) {
      if (d[kind].has(k) && saved[kind].has(k) && same(d[kind].get(k), saved[kind].get(k))) continue;
      out[kind].set(k, d[kind].has(k) ? d[kind].get(k) : was(kind, k));
    }
  }
  if (d.name !== saved.name) out.name = d.name ?? was("name");
  return copyDraft(out);
}

export class History {
  constructor() { this._stack = [emptyDraft()]; this._at = 0; this._key = NONE; }

  get draft() { return copyDraft(this._stack[this._at]); }
  get dirty() { return isDirty(this._stack[this._at]); }
  get canUndo() { return this._at > 0; }
  get canRedo() { return this._at < this._stack.length - 1; }

  // the draft after a change to the control `key`; begin: it starts a new undo entry (else it goes on with the
  // current one, if that is the same control's)
  record(draft, begin = true, key = null) {
    this._stack.length = this._at + 1;  // a new edit drops what was undone
    if (begin || this._at === 0 || key !== this._key) { this._stack.push(copyDraft(draft)); this._at += 1; }
    else this._stack[this._at] = copyDraft(draft);
    while (this._stack.length > CAP + 1) { this._stack.shift(); this._at -= 1; }
    this._key = key;
  }

  // back to the preset as saved, as one entry: undo brings the edits back
  revert() { this.record(emptyDraft()); this._key = NONE; }

  // another control was touched: the gesture so far is over
  touch(key) { if (key !== this._key) this._key = NONE; }

  // the current draft becomes the floor: nothing to undo or redo (R25: a write job wrote this preset)
  rebase() { this._stack = [this._stack[this._at]]; this._at = 0; this._key = NONE; }

  // the draft being saved, for settle(). The next edit starts a new entry
  mark() { this._key = NONE; return { entry: this._stack[this._at], old: new Set(this._stack) }; }

  isAt({ entry }) { return this._stack[this._at] === entry; }

  // the marked draft was saved: it is the floor, and what came after it is carried over to the new base (was: carryOver)
  settle({ entry, old }, was) {
    let i = this._stack.indexOf(entry);
    if (i < 0) { this._stack.splice(0, this._at, entry); this._at = 1; i = 0; }  // undone past, then edited: only the floor is left
    if (this._at <= i) this._stack = this._stack.filter((e, k) => k <= i || !old.has(e));  // what was undone before the save
    const from = Math.min(this._at, i);
    this._stack = this._stack.slice(from).map((d) => carryOver(d, entry, was));
    this._at -= from;
    this._key = NONE;
  }

  undo() { if (this.canUndo) this._at -= 1; this._key = NONE; return this.draft; }
  redo() { if (this.canRedo) this._at += 1; this._key = NONE; return this.draft; }
}
