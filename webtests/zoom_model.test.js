// docs/ux AC9-AC13, ADR-X2, ADR-X3: the Zoom page's undo, compare, A/B and kept edits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Edits, History, difference, storedOf, valuesOf } from "../web/ui/zoom/model.js";
import { library_entry, patch_json } from "../web/engine/state.js";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";

const patch = (gain = 10, on = true, tempo = 120, id = 7) => ({ tempo, effects: [{ index: 0, id, enabled: on, params: [{ no: 2, value: gain }, { no: 4, value: 5 }] }] });
const chain = (gain = 10, on = 1, tempo = 120, id = 7) => ({ tempo, fx: [[0, id, "Delay", on, [gain, 5]]] });

test("a real patch's stored chain gives the same values as the patch playing", () => {
  for (const n of ["01", "27", "42", "85"]) {
    const raw = new Uint8Array(readFileSync(`${ROOT}tests/fixtures/slot-${n}.bin`)), p = patch_json(raw);
    assert.deepEqual(storedOf(library_entry(0, raw).chain, p), valuesOf(p).values);
  }
});

test("steps on one control join by time, a drag is one entry, and undo and redo give what to send", () => {
  const h = new History();
  h.record("0:2", 1, 2, 0); h.record("0:2", 2, 3, 500); h.record("0:2", 3, 4, 2000);
  assert.deepEqual(h.undo(), [{ key: "0:2", value: 3 }]);
  assert.deepEqual(h.undo(), [{ key: "0:2", value: 1 }]);
  assert.deepEqual(h.undo(), []);
  assert.deepEqual(h.redo(), [{ key: "0:2", value: 3 }]);
  h.record("0:2", 3, 9, 3000, 1); h.record("0:2", 9, 12, 9000, 1);
  assert.equal(h.canRedo, false);
  assert.deepEqual(h.undo(), [{ key: "0:2", value: 3 }]);
  h.recordAll([{ key: "a", from: 1, to: 2 }, { key: "b", from: 3, to: 3 }]);
  assert.deepEqual(h.undo(), [{ key: "a", value: 1 }]);
});

test("a drag that ends where it started leaves nothing to undo", () => {
  const h = new History();
  h.record("0:2", 5, 9, 0, 1); h.record("0:2", 9, 5, 10, 1);
  assert.equal(h.canUndo, false);
});

test("status: saved, unsaved, stored by the pedal, and edits already unsaved at connect", () => {
  const e = new Edits();
  e.update(3, patch(), chain());
  assert.equal(e.status, "saved");
  e.update(3, patch(20), chain());
  assert.equal(e.status, "unsaved");
  assert.ok(e.changed("0:2") && !e.changed("0:4"));
  e.update(3, patch(20), chain(20));  // AUTO SAVE stored it
  e.reread(3, chain(20), e.stamp);
  assert.equal(e.status, "autosaved");
  e.saved();
  assert.equal(e.status, "saved");
  e.update(3, patch(10), chain(20));  // turned back before the pedal's copy is read: no false "saved"
  assert.equal(e.status, "unsaved");
  const late = new Edits();
  late.update(3, patch(20), chain());
  assert.equal(late.status, "unsaved");
  late.update(3, patch(20, true, 120, 8), chain());
  assert.equal(late.status, "unknown");
});

test("compare plays the stored values and gives the edits back, also when AUTO SAVE fires in between", () => {
  const e = new Edits();
  e.update(3, patch(), chain());
  e.update(3, patch(20, false), chain());
  e.reread(3, chain(), e.stamp);
  assert.deepEqual(e.startCompare(), [{ key: "0:0", value: 1 }, { key: "0:2", value: 10 }]);
  e.update(3, patch(), chain());
  e.update(3, patch(), chain());  // the pedal stored what the comparison played
  assert.deepEqual(e.endCompare(), [{ key: "0:0", value: 0 }, { key: "0:2", value: 20 }]);
  e.update(3, patch(20, false), chain(20, 0));
  e.reread(3, chain(20, 0), e.stamp);
  assert.equal(e.status, "autosaved");
  assert.deepEqual(e.startCompare(), [{ key: "0:0", value: 1 }, { key: "0:2", value: 10 }]);
  assert.equal(e.compare.original, true);
});

test("A/B: B starts as A; switching gives only what differs", () => {
  const e = new Edits();
  e.update(3, patch(), chain());
  assert.deepEqual(e.toggleAB(), []);
  e.update(3, patch(30), chain());
  assert.deepEqual(e.toggleAB(), [{ key: "0:2", value: 10 }]);
  e.update(3, patch(10), chain());
  assert.deepEqual(e.toggleAB(), [{ key: "0:2", value: 30 }]);
});

test("edits left on a patch are offered on return, unless the patch has other effects or they were saved", () => {
  const e = new Edits();
  e.update(3, patch(), chain());
  e.update(3, patch(20), chain());
  e.startCompare();
  e.update(3, patch(), chain());          // comparing: the pedal plays the stored values
  assert.equal(e.update(4, patch(1), chain(1)), true);
  assert.equal(e.left, null);
  e.update(3, patch(), chain());
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
  e.update(3, patch(10, true, 120, 9), chain(10, 1, 120, 9));
  assert.equal(e.left, null);
  e.update(3, patch(), chain());
  e.drop();
  assert.equal(e.left, null);
  assert.equal(e.compare, null);
  assert.equal(e.history.canUndo, false);
});

test("difference never names a control the patch doesn't have", () => {
  assert.deepEqual(difference(new Map([["a", 1]]), new Map([["a", 2], ["b", 3]])), [{ key: "a", value: 2 }]);
});

// the second design review's sequences (docs/ux ADR-X2, ADR-X3)
const editing = () => { const e = new Edits(); e.update(3, patch(), chain(), 1); e.update(3, patch(20), chain(), 1); return e; };

test("the same patch loaded again: a new board, and the edits it dropped are offered", () => {
  const e = editing();
  assert.equal(e.update(3, patch(), chain(), 2), true);
  assert.equal(e.status, "unknown");  // nothing is claimed until the pedal's copy is read
  e.reread(3, chain(), e.stamp);
  assert.equal(e.status, "saved");
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
});

test("edits the pedal stored after the footswitch are not offered, and later ones aren't undone by an old offer", () => {
  const e = editing();
  e.update(4, patch(1), chain(1), 2);
  assert.equal(e.pageOnly, true);
  e.reread(3, chain(20));
  assert.equal(e.pageOnly, false);
  const f = editing();
  f.update(4, patch(1), chain(1), 2);
  f.update(3, patch(20), chain(), 3);  // stored late: the patch plays them
  f.update(3, patch(25), chain(), 3);
  assert.equal(f.left, null);
});

test("a footswitch during a comparison with the original keeps the edits, whatever the pedal stored meanwhile", () => {
  const e = editing();
  e.reread(3, chain(20), e.stamp);
  assert.equal(e.status, "autosaved");
  e.startCompare();
  e.update(3, patch(), chain(20), 1);
  e.reread(3, chain());  // it stored the original
  e.update(4, patch(1), chain(1), 2);
  e.update(3, patch(), chain(), 3);
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
});

test("the other A/B side comes back with its patch, and nothing is sent for it", () => {
  const e = editing();
  e.toggleAB();
  e.update(3, patch(30), chain(), 1);
  e.update(4, patch(1), chain(1), 2);
  e.update(3, patch(), chain(), 3);
  assert.deepEqual(e.left, [{ key: "0:2", value: 30 }]);
  assert.deepEqual(e.toggleAB(), [{ key: "0:2", value: 20 }]);
});

test("unplugged with edits: they wait for the pedal to return", () => {
  const e = editing();
  e.gone();
  assert.equal(e.pageOnly, true);
  e.update(3, patch(), chain(), 1);
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
  e.update(3, patch(20), chain(), 1);
  assert.equal(e.pageOnly, false);
});

test("a comparison's edits stay kept until the patch plays all of them again", () => {
  const e = editing();
  e.startCompare();
  e.update(3, patch(), chain(), 1);
  e.endCompare();
  assert.equal(e.pageOnly, true);
  e.update(3, patch(20), chain(), 1);
  assert.equal(e.pageOnly, false);
});

// the third design review's sequences
const two = (gain, tone) => { const p = patch(gain); p.effects[0].params[1].value = tone; return p; };
const twoStored = (gain, tone) => ({ tempo: 120, fx: [[0, 7, "Delay", 1, [gain, tone]]] });

test("a new edit on a patch with edits waiting joins them; neither is lost, and the offer keeps the new one", () => {
  const e = editing();
  e.update(4, patch(1), chain(1), 2);
  e.update(3, patch(), chain(), 3);
  e.update(3, two(10, 9), chain(), 3);
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
  e.update(4, patch(1), chain(1), 4);
  e.update(3, patch(), chain(), 5);
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }, { key: "0:4", value: 9 }]);
});

test("both sides of A/B survive a second visit where nothing was touched", () => {
  const e = editing();
  e.toggleAB();
  e.update(3, patch(30), chain(), 1);
  for (let n = 2; n < 6; n += 2) { e.update(4, patch(1), chain(1), n); e.update(3, patch(), chain(), n + 1); }
  assert.deepEqual(e.left, [{ key: "0:2", value: 30 }]);
  assert.deepEqual([...e.ab.other].find(([k]) => k === "0:2"), ["0:2", 20]);
});

test("a footswitch halfway through sending edits back keeps all of them", () => {
  for (const interrupted of ["compare", "ab", "bring back"]) {
    const e = new Edits();
    e.update(3, patch(), chain(), 1);
    e.update(3, two(20, 9), chain(), 1);
    if (interrupted === "compare") { e.startCompare(); e.update(3, patch(), chain(), 1); e.endCompare(); }
    if (interrupted === "ab") { e.toggleAB(); e.update(3, patch(), chain(), 1); e.toggleAB(); }
    if (interrupted === "bring back") { e.update(4, patch(1), chain(1), 2); e.update(3, patch(), chain(), 3); e.aim(e.left); }
    e.update(3, two(20, 5), chain(), e.loads);  // one of two arrived
    e.update(4, patch(1), chain(1), 8);
    e.update(3, patch(), chain(), 9);
    assert.deepEqual(e.left, [{ key: "0:2", value: 20 }, { key: "0:4", value: 9 }], interrupted);
  }
});

test("a refused send-back is said and offered again; a refused undo isn't", () => {
  const e = editing();
  e.startCompare();
  e.update(3, patch(), chain(), 1);
  e.endCompare();
  assert.equal(e.landed(), false);
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
  const f = editing();
  f.aim([{ key: "0:2", value: 10 }], { edits: false });
  assert.equal(f.landed(), false);
  assert.equal(f.left, null);
});

test("turned back before AUTO SAVE's store is read: no false claim, and the change is kept if the patch changes", () => {
  const e = editing();
  const asked = e.stamp;
  e.update(3, patch(), chain(), 1);      // undone, but the pedal had stored 20
  e.reread(3, chain(), asked);           // an answer to an older question
  assert.equal(e.status, "unknown");
  e.update(4, patch(1), chain(1), 2);
  e.reread(3, chain(20), e.stamp);
  e.update(3, patch(20), chain(20), 3);
  assert.deepEqual(e.left, [{ key: "0:2", value: 10 }]);
});

test("a load notice that changed nothing isn't a new board: history and dots stay", () => {
  const e = editing();
  e.history.record("0:2", 10, 20, 0);
  assert.equal(e.update(3, patch(20), chain(), 2), false);
  assert.ok(e.history.canUndo && e.changed("0:2"));
});

test("a patch that can't be shown makes no claim and loses nothing", () => {
  const e = editing();
  e.update(4, { error: "Can't show this patch" }, null, 2);
  assert.equal(e.status, "unknown");
  assert.equal(e.kept.size, 1);
});

test("saving another slot leaves the playing patch's edits alone", () => {
  const e = editing();
  e.saved(9);
  assert.equal(e.status, "unsaved");
  assert.ok(e.changed("0:2"));
  assert.equal(storedOf(twoStored(1, 2), patch()).get("0:4"), 2);
});

// the fourth design review's sequences
test("bringing back one control's edit never undoes another's that was saved since", () => {
  for (const how of ["footswitch", "unplugged"]) {
    const e = new Edits();
    e.update(3, patch(), chain(), 1);
    e.update(3, patch(20), chain(), 1);
    if (how === "unplugged") {
      e.gone();
      e.update(3, two(10, 9), twoStored(10, 9), 1);  // tone was set and stored on the pedal meanwhile
    } else {
      e.update(4, patch(1), chain(1), 2);
      e.update(3, patch(), chain(), 3);
      e.update(3, two(10, 9), chain(), 3);
      e.reread(3, twoStored(10, 9), e.stamp);
      e.update(4, patch(1), chain(1), 4);
      e.update(3, two(10, 9), twoStored(10, 9), 5);
    }
    assert.deepEqual(e.left, [{ key: "0:2", value: 20 }], how);
  }
});

test("effects changed on the pedal: the edits made before wait for the patch as it was", () => {
  const e = editing();
  e.reread(3, chain(), e.stamp);
  e.update(3, patch(5, true, 120, 9), chain(), 1);
  e.reread(3, chain(), e.stamp);
  assert.equal(e.status, "unsaved");       // the stored patch has other effects
  assert.equal(e.misfits.length, 1);
  e.update(3, patch(6, true, 120, 9), chain(), 1);
  e.update(4, patch(1), chain(1), 2);
  e.update(3, patch(), chain(), 3);
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
  e.drop();
  assert.equal(e.pageOnly, false);
});

test("a send-back cut short by another patch isn't reported as done", () => {
  const e = editing();
  e.startCompare();
  e.update(3, patch(), chain(), 1);
  e.endCompare();
  e.update(4, patch(1), chain(1), 2);
  assert.equal(e.landed(), false);
});

test("a knob turned on the pedal during a comparison is an edit too", () => {
  const e = editing();
  e.startCompare();
  e.update(3, two(10, 5), chain(), 1);
  e.update(3, two(10, 8), chain(), 1);
  assert.deepEqual(e.endCompare(), [{ key: "0:2", value: 20 }]);  // tone 8 stays
});

test("saving with edits still on offer keeps the offer", () => {
  const e = editing();
  e.update(4, patch(1), chain(1), 2);
  e.update(3, patch(), chain(), 3);
  e.update(3, two(10, 9), chain(), 3);
  e.saved();
  assert.deepEqual(e.left, [{ key: "0:2", value: 20 }]);
});

test("an effect Sweetspot doesn't know: only its on/off is compared or sent", () => {
  const p = patch(); p.effects[0].known = false;
  assert.deepEqual([...valuesOf(p).values.keys()], ["tempo", "0:0"]);
  assert.deepEqual([...storedOf(chain(), p).keys()], ["tempo", "0:0"]);
});
