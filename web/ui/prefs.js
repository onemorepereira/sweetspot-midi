// Favourites, set lists and whether the explanations are open (docs/ux AC17, ADR-X6): kept in this browser, one record
// per pedal. Pure but for the store it is given: {get(key), put(key, value)}, or null when this browser stores nothing.
const LIMIT = { sets: 50, items: 200, name: 40 };
const slotOk = (n, max) => Number.isInteger(n) && n >= 0 && n < max;

// what was stored -> what the page uses; anything unexpected in it is left out
export function clean(doc, slots) {
  const d = doc && typeof doc === "object" && doc.v === 1 ? doc : {};
  const list = (a) => (Array.isArray(a) ? a.filter((n) => slotOk(n, slots)) : []);
  const sets = (Array.isArray(d.sets) ? d.sets : []).filter((s) => s && typeof s.id === "string" && typeof s.name === "string").slice(0, LIMIT.sets)
    .map((s) => ({ id: s.id, name: s.name.slice(0, LIMIT.name), items: list(s.items).slice(0, LIMIT.items) }));
  return { v: 1, favourites: [...new Set(list(d.favourites))], sets, active: sets.some((s) => s.id === d.active) ? d.active : null, explain: d.explain === true };
}

// mine, plus what theirs (another browser's, from a file) adds: every favourite, and each set list that isn't there yet with
// the same name and items. Nothing of mine changes. -> {doc, favourites, sets: how many were added, left: set lists past the limit}
export function mergeDocs(mine, theirs, slots) {
  const doc = clean(mine, slots), more = clean(theirs, slots), empty = !doc.sets.length;
  const favourites = more.favourites.filter((n) => !doc.favourites.includes(n));
  doc.favourites.push(...favourites);
  const same = (a, b) => a.name === b.name && a.items.join() === b.items.join();
  let sets = 0, left = 0;
  for (const s of more.sets) {
    if (doc.sets.some((x) => same(x, s))) continue;
    if (doc.sets.length >= LIMIT.sets) { left += 1; continue; }
    const id = freeId(doc.sets);
    doc.sets.push({ ...s, id });
    if (empty && s.id === more.active) doc.active = id;
    sets += 1;
  }
  return { doc, favourites: favourites.length, sets, left };
}
function freeId(sets) {
  let i = 1;
  while (sets.some((s) => s.id === `s${i}`)) i += 1;
  return `s${i}`;
}

// onfail: told once if this browser can't keep them; they then last until the page closes
export async function openPrefs(store, key, slots, { onfail = () => {}, onchange = () => {} } = {}) {
  let doc = clean(null, slots), failed = false, tail = Promise.resolve(), waiting = false;
  if (store) { try { doc = clean(await store.get(key), slots); } catch { failed = true; } } else failed = true;
  let told = false;
  const fail = () => { failed = true; if (!told) { told = true; onfail(); } };
  const save = () => {
    onchange();
    if (!store) { fail(); return tail; }
    if (waiting) return tail;  // the save waiting its turn takes what is there by then: a slow disk never queues more than one
    waiting = true;
    tail = tail.then(() => { waiting = false; return store.put(key, JSON.parse(JSON.stringify(doc))); }).then(() => { failed = false; }, fail);
    return tail;
  };
  const find = (id) => doc.sets.find((s) => s.id === id) ?? null;
  return {
    get kept() { return !failed; },
    get explain() { return doc.explain; },
    set explain(on) { if (doc.explain !== on) { doc.explain = on; save(); } },
    get favourites() { return doc.favourites; },
    isFavourite: (n) => doc.favourites.includes(n),
    toggleFavourite(n) { doc.favourites = doc.favourites.includes(n) ? doc.favourites.filter((x) => x !== n) : [...doc.favourites, n]; return save(); },
    get sets() { return doc.sets; },
    get active() { return find(doc.active); },
    use(id) { doc.active = find(id) ? id : null; return save(); },
    addSet(name) {
      if (doc.sets.length >= LIMIT.sets) return null;
      const s = { id: freeId(doc.sets), name: name.trim().slice(0, LIMIT.name) || "Set list", items: [] };
      doc.sets.push(s);
      doc.active = s.id;
      save();
      return s;
    },
    renameSet(id, name) { const s = find(id); if (s && name.trim()) { s.name = name.trim().slice(0, LIMIT.name); save(); } },
    removeSet(id) { doc.sets = doc.sets.filter((s) => s.id !== id); if (doc.active === id) doc.active = null; return save(); },
    addItem(id, n) { const s = find(id); if (s && slotOk(n, slots) && s.items.length < LIMIT.items) { s.items.push(n); save(); } },
    removeItem(id, at) { const s = find(id); if (s && s.items[at] !== undefined) { s.items.splice(at, 1); save(); } },
    moveItem(id, at, by) {
      const s = find(id), to = at + by;
      if (!s || s.items[at] === undefined || s.items[to] === undefined) return false;
      [s.items[at], s.items[to]] = [s.items[to], s.items[at]];
      save();
      return true;
    },
    // mergeDocs into these, stored before it resolves; rejects if this browser couldn't store them. What counts is what is
    // stored, not what this page shows: another tab, or a save that failed, can make the two differ. Always saved
    async merge(theirs) {
      await tail;
      const stored = store ? await store.get(key) : null, r = mergeDocs(stored, theirs, slots);
      const all = mergeDocs(mergeDocs(doc, stored, slots).doc, theirs, slots);
      doc = all.doc;
      await save();
      if (failed) throw new Error("this browser couldn't store them");
      return { doc, favourites: r.favourites, sets: Math.max(0, r.sets + r.left - all.left), left: all.left };
    },
    done: () => tail,
  };
}
