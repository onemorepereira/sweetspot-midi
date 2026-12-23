// docs/ux AC17, ADR-X6: favourites, set lists and the explanations' state, kept per pedal in this browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clean, mergeDocs, openPrefs } from "../web/ui/prefs.js";

const memory = (docs = {}) => ({ docs, async get(k) { return structuredClone(docs[k]); }, async put(k, v) { docs[k] = structuredClone(v); } });

test("AC17: favourites and set lists come back as they were, each pedal its own", async () => {
  const store = memory();
  const p = await openPrefs(store, "ui:ms50g", 100);
  p.toggleFavourite(4); p.toggleFavourite(9); p.toggleFavourite(4);
  const s = p.addSet(" Friday ");
  for (const n of [3, 1, 3, 100, -1, 2.5]) p.addItem(s.id, n);  // twice in a set is fine; what isn't a patch is left out
  p.moveItem(s.id, 1, -1);
  p.explain = true;
  await p.done();
  const again = await openPrefs(store, "ui:ms50g", 100);
  assert.deepEqual([again.favourites, again.active, again.explain, again.kept], [[9], { id: "s1", name: "Friday", items: [1, 3, 3] }, true, true]);
  assert.deepEqual((await openPrefs(store, "ui:hxone", 128)).sets, []);
});

test("a set list's edits: rename, move at the ends, remove; deleting the one in use goes back to all", async () => {
  const p = await openPrefs(memory(), "k", 100), a = p.addSet("A"), b = p.addSet("B");
  p.addItem(a.id, 1); p.addItem(a.id, 2);
  assert.equal(p.moveItem(a.id, 0, -1), false);
  assert.equal(p.moveItem(a.id, 1, 1), false);
  p.removeItem(a.id, 0);
  p.renameSet(a.id, "   ");  // no name: it keeps the one it has
  assert.deepEqual(p.sets[0], { id: a.id, name: "A", items: [2] });
  assert.equal(p.active.id, b.id);
  p.removeSet(b.id);
  assert.equal(p.active, null);
  assert.equal(p.addSet("C").id, "s2");  // never the id of one that exists
});

test("AC17: a browser that stores nothing: said once, and they last until the page closes", async () => {
  for (const store of [null, { get: async () => { throw new Error("no"); }, put: async () => { throw new Error("no"); } }]) {
    let told = 0;
    const p = await openPrefs(store, "k", 100, { onfail: () => { told += 1; } });
    p.toggleFavourite(1); p.toggleFavourite(2);
    await p.done();
    assert.deepEqual([told, p.kept, p.favourites], [1, false, [1, 2]]);
  }
});

test("whatever is stored, only what makes sense is used", () => {
  const empty = { v: 1, favourites: [], sets: [], active: null, explain: false };
  for (const bad of [undefined, null, 7, "x", { v: 2, favourites: [1] }]) assert.deepEqual(clean(bad, 100), empty);
  assert.deepEqual(clean({ v: 1, favourites: [1, 1, 100, "2", null], sets: [null, { id: 1, name: "x" }, { id: "a", name: "N".repeat(60), items: [5, 999] }], active: "zz", explain: 1 }, 100),
    { ...empty, favourites: [1], sets: [{ id: "a", name: "N".repeat(40), items: [5] }] });
});

test("on a slow disk only the newest state waits its turn, and done() means it is stored", async () => {
  const docs = {}, free = [];
  let puts = 0;
  const store = { get: async () => undefined, put: (k, v) => { puts += 1; return new Promise((r) => { free.push(() => { docs[k] = v; r(); }); }); } };
  const p = await openPrefs(store, "k", 100), s = p.addSet("A");
  await Promise.resolve();  // the first save is on its way
  for (const n of [1, 2, 3]) p.addItem(s.id, n);
  p.removeItem(s.id, 0);
  let kept = false;
  const all = p.done().then(() => { kept = true; });
  while (!kept) { free.shift()?.(); await new Promise((r) => { setTimeout(r, 0); }); }
  await all;
  assert.deepEqual([puts, docs.k.sets[0].items], [2, [2, 3]]);
});

test("merging a file's favourites and set lists: mine stay as they are, what isn't there is added, twice adds nothing", async () => {
  const mine = { v: 1, favourites: [1, 2], sets: [{ id: "s1", name: "A", items: [1] }], active: null, explain: true };
  const theirs = { v: 1, favourites: [2, 3, 999], sets: [{ id: "s1", name: "A", items: [1] }, { id: "s2", name: "A", items: [2] }], active: "s2", explain: false };
  const r = mergeDocs(mine, theirs, 100);
  assert.deepEqual(r, { doc: { v: 1, favourites: [1, 2, 3], sets: [mine.sets[0], { id: "s2", name: "A", items: [2] }], active: null, explain: true }, favourites: 1, sets: 1, left: 0 });
  assert.deepEqual([mine.favourites, mine.sets.length], [[1, 2], 1], "what was given isn't changed");
  const again = mergeDocs(r.doc, theirs, 100);
  assert.deepEqual([again.doc, again.favourites, again.sets], [r.doc, 0, 0]);
  assert.equal(mergeDocs(null, theirs, 100).doc.active, "s2", "into an empty browser, the set list in use comes along");
  const full = { v: 1, sets: Array.from({ length: 50 }, (_, i) => ({ id: `s${i + 1}`, name: `N${i}`, items: [] })) };
  assert.deepEqual([mergeDocs(full, theirs, 100).left, mergeDocs(full, theirs, 100).doc.sets.length], [2, 50]);
});

test("merge() is stored before it resolves, and says so if it can't be", async () => {
  const store = memory(), p = await openPrefs(store, "k", 100), theirs = { v: 1, favourites: [7], sets: [] };
  await p.merge(theirs);
  assert.deepEqual([p.favourites, store.docs.k.favourites], [[7], [7]]);
  const broken = await openPrefs({ get: async () => undefined, put: async () => { throw new Error("full"); } }, "k", 100);
  await assert.rejects(broken.merge(theirs), /couldn't store them/);
  await assert.rejects(broken.merge(theirs), /couldn't store them/, "again: they are on the page, but still not stored");
  const docs = {};
  let full = true;
  const p2 = await openPrefs({ get: async () => undefined, put: async (k, v) => { if (full) throw new Error("full"); docs[k] = v; } }, "k", 100);
  await assert.rejects(p2.merge(theirs));
  full = false;
  await p2.merge(theirs);
  assert.deepEqual(docs.k.favourites, [7], "once there is room, importing again stores them");
});
