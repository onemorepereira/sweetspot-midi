// docs/hxone-ui spec U3, U7; design R5, R7, R25, R34: the HX One editor's undo history (web/ui/hx/history.js)
// and the preset rail's order and filter (web/ui/hx/order.js). Pure modules, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAP, History, carryOver, emptyDraft } from "../web/ui/hx/history.js";
import { UNREAD, grouped, matching, slotCategory, step } from "../web/ui/hx/order.js";

const edit = (h, i, v, begin = true) => { const d = h.draft; d.edits.set(i, v); h.record(d, begin); };

test("undo and redo step through values, the name and Expression/FLUX entries, back to no edits", () => {
  const h = new History();
  assert.deepEqual([h.dirty, h.canUndo, h.canRedo], [false, false, false]);
  edit(h, 0, 0.5);
  h.record({ ...h.draft, name: "New" });
  const d = h.draft; d.exp.set(2, [true, 0, 1]); h.record(d);
  assert.deepEqual([...h.draft.exp], [[2, [true, 0, 1]]]);
  assert.equal(h.undo().exp.size, 0);
  assert.equal(h.undo().name, null);
  assert.deepEqual(h.undo(), emptyDraft());
  assert.deepEqual([h.dirty, h.canUndo, h.canRedo], [false, false, true]);
  assert.equal(h.redo().edits.get(0), 0.5);
  edit(h, 1, 7);
  assert.equal(h.canRedo, false, "a new edit drops what was undone");
});

test("R7: a gesture is one entry, and never overwrites the floor", () => {
  const h = new History();
  edit(h, 0, 1); edit(h, 0, 2, false); edit(h, 0, 3, false);
  assert.equal(h.draft.edits.get(0), 3);
  h.undo();
  assert.equal(h.canUndo, false);
  edit(h, 0, 9, false);
  assert.equal(h.undo().edits.size, 0);
});

test("the drafts handed out are copies", () => {
  const h = new History();
  edit(h, 0, 1);
  h.draft.edits.set(0, 99);
  assert.equal(h.draft.edits.get(0), 1);
});

test("R7/R34: 200 entries; past them the oldest are the undo floor, not the saved values", () => {
  const h = new History();
  for (let i = 1; i <= CAP + 5; i++) edit(h, 0, i);
  let undone = 0;
  while (h.canUndo) { h.undo(); undone += 1; }
  assert.equal(undone, 200);
  assert.equal(h.draft.edits.get(0), 5);
  assert.equal(h.dirty, true);
});

test("R25: rebase forgets the undo entries and keeps the draft", () => {
  const h = new History();
  edit(h, 0, 1); edit(h, 0, 2); h.undo();
  h.rebase();
  assert.deepEqual([h.draft.edits.get(0), h.canUndo, h.canRedo], [1, false, false]);
});

test("R7: a gesture ends when another control changes or is touched, and at an undo or a redo", () => {
  const h = new History();
  const at = (key, i, v) => { const d = h.draft; d.edits.set(i, v); h.record(d, false, key); };  // begin false: "the run goes on"
  at("a", 0, 1); at("b", 1, 1); at("a", 0, 2); at("a", 0, 3);
  assert.deepEqual([...h.undo().edits], [[0, 1], [1, 1]]);
  assert.deepEqual([...h.undo().edits], [[0, 1]]);
  assert.deepEqual([...h.undo().edits], []);
  h.redo();
  at("a", 0, 5);  // right after a redo: not merged into the entry it went back to
  assert.deepEqual([...h.undo().edits], [[0, 1]]);
  const g = new History();
  const run = (v) => { const d = g.draft; d.edits.set(0, v); g.record(d, false, "a"); };
  run(1); g.touch("a"); run(2);
  assert.deepEqual([...g.undo().edits], [], "touching the same control goes on with it");
  g.redo(); run(3); g.touch("b"); run(4);
  assert.equal(g.undo().edits.get(0), 3);
});

// the preset before the save: entry i holds 10 * i, unassigned
const was = (kind, i) => (kind === "name" ? "Old" : kind === "edits" ? 10 * i : [false, 0, 1]);

test("carryOver: a draft on the old contents, as a draft on what the save wrote", () => {
  const d = (edits, name = null, exp = []) => ({ ...emptyDraft(), edits: new Map(edits), name, exp: new Map(exp) });
  const saved = d([[0, 1], [1, 2]], "New", [[3, [true, 0, 1]]]);
  assert.deepEqual(carryOver(d([[0, 1], [1, 2]], "New", [[3, [true, 0, 1]]]), saved, was), emptyDraft());
  assert.deepEqual(carryOver(d([[0, 1], [1, 5], [2, 7]], "Newer", [[3, [true, 0.5, 1]]]), saved, was), d([[1, 5], [2, 7]], "Newer", [[3, [true, 0.5, 1]]]));
  // undone since: the old values are edits now
  assert.deepEqual(carryOver(d([[1, 2]]), saved, was), d([[0, 0]], "Old", [[3, [false, 0, 1]]]));
});

test("a save starts the history over from what it wrote; what came after it stays", () => {
  const settled = (steps) => { const h = new History(); edit(h, 0, 1); edit(h, 1, 2); const m = steps.before?.(h) ?? h.mark(); steps.after?.(h); h.settle(m, was); return h; };
  let h = settled({});
  assert.deepEqual([h.dirty, h.canUndo, h.canRedo], [false, false, false]);
  // an edit since, though it says it goes on with the gesture before the save
  h = settled({ after: (x) => edit(x, 1, 3, false) });
  assert.deepEqual([[...h.draft.edits], h.canUndo], [[[1, 3]], true]);
  assert.deepEqual([h.undo(), h.canUndo, h.dirty], [emptyDraft(), false, false]);
  // undone since: dirty, and redo goes back to what was saved
  h = settled({ after: (x) => x.undo() });
  assert.deepEqual([[...h.draft.edits], h.canUndo, h.canRedo], [[[1, 10]], false, true]);
  assert.deepEqual([h.redo(), h.canRedo], [emptyDraft(), false]);
  // undone and edited since: undo stops at what was saved
  h = settled({ after: (x) => { x.undo(); edit(x, 0, 9); } });
  assert.deepEqual([...h.draft.edits], [[0, 9], [1, 10]]);
  assert.deepEqual([h.undo(), h.canUndo], [emptyDraft(), false]);
  // undone before the save: those entries are over
  h = settled({ before: (x) => { x.undo(); return x.mark(); } });
  assert.deepEqual([h.dirty, h.canUndo, h.canRedo], [false, false, false]);
  // more edits than the cap keeps while the save ran
  h = settled({ after: (x) => { for (let i = 0; i < CAP + 5; i++) edit(x, 2, i + 100); } });
  assert.deepEqual([...h.draft.edits], [[2, CAP + 104]]);
  assert.deepEqual([h.undo(), h.canUndo], [emptyDraft(), false]);
});

const NAMES = ["Slap", "Fuzzy", "Hall", "Bad\u0001Name"];
const PRESETS = [{ model: "Simple Delay", category: "delay" }, { model: "Jumbo Fuzz", category: "distortion" }, { model: "Hall", category: "reverb" }, null];

test("U3: search by preset name, number or model, ignoring case; names as shown", () => {
  assert.deepEqual(matching(NAMES, PRESETS, ""), [0, 1, 2, 3]);
  assert.deepEqual(matching(NAMES, PRESETS, " DELAY "), [0]);
  assert.deepEqual(matching(NAMES, PRESETS, "fuzz"), [1]);
  assert.deepEqual(matching(NAMES, PRESETS, "002"), [2]);
  assert.deepEqual(matching(NAMES, PRESETS, "bad?"), [3]);
  assert.deepEqual(matching(NAMES, PRESETS, "nothing"), []);
});

test("U3: grouped by category in the data's order, unread presets last; or one list by number", () => {
  assert.equal(slotCategory(PRESETS, 3), UNREAD);
  assert.deepEqual(grouped([0, 1, 2, 3], PRESETS, "category", ["distortion", "delay", "reverb", "unknown"]),
    [{ key: "distortion", slots: [1] }, { key: "delay", slots: [0] }, { key: "reverb", slots: [2] }, { key: UNREAD, slots: [3] }]);
  assert.deepEqual(grouped([0, 1], PRESETS, "number", []), [{ key: null, slots: [0, 1] }]);
});

test("R5: arrows step through the order shown, wrapping at the ends", () => {
  const order = [1, 0, 2];
  assert.equal(step(order, 1, 1), 0);
  assert.equal(step(order, 2, 1), 1);
  assert.equal(step(order, 1, -1), 2);
  assert.equal(step(order, 9, 1), 1);
  assert.equal(step(order, null, -1), 2);
  assert.equal(step([], 1, 1), null);
});

test("U11: the FLUX ramps are part of a draft: dirty, copied, undone, and carried over a save", () => {
  const h = new History();
  const set = (field, v) => { const d = h.draft; d.flux.set(field, v); h.record(d, true, field); };
  set("on_ms", 500);
  assert.equal(h.dirty, true);
  h.draft.flux.set("on_ms", 1);
  assert.equal(h.draft.flux.get("on_ms"), 500, "the drafts handed out are copies");
  const mark = h.mark();
  set("off_curve", 3);
  const was = (kind, k) => ({ flux: { on_ms: 1000, off_curve: 5 } })[kind][k];
  h.settle(mark, was);  // saved: on_ms is the base's now, off_curve still an edit
  assert.deepEqual([[...h.draft.flux], h.dirty, h.canUndo], [[["off_curve", 3]], true, true]);
  assert.deepEqual([h.undo().flux.size, h.dirty, h.canUndo], [0, false, false]);
  const saved = { ...emptyDraft(), flux: new Map([["on_ms", 500], ["on_sync", 0]]) };
  assert.deepEqual([...carryOver(emptyDraft(), saved, (k, f) => ({ on_ms: 1000, on_sync: 1 })[f]).flux], [["on_ms", 1000], ["on_sync", 1]], "undone meanwhile: back to the old values");
});
