// Download everything and its way back (web/ui/archive.js), on two browsers' stores: both pedals' backups, favourites,
// set lists and learned models; what the drawer says is in a file; and what an import may never do.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { makeEngine, newIdb, writeSlot } from "./store_env.js";
import { FakePedal } from "./fake_pedal.js";
import { shippedModels } from "./hx_store.js";
import { hxStore } from "../web/engine/browser.js";
import { writeZip, exportFolders } from "../web/engine/zip.js";
import { backupRecord } from "../web/engine/store.js";
import * as safety from "../web/hxone/safety.js";
import * as hx1b from "../web/hxone/hx1b.js";
import { Models } from "../web/hxone/models.js";
import { openPrefs } from "../web/ui/prefs.js";
import * as archive from "../web/ui/archive.js";

const HX1B = new Uint8Array(readFileSync(`${ROOT}tests/fixtures/hxone/HX One.hx1b`));
const FW = "3.8.3.0.0", at = (d) => ({ ms: Date.UTC(2026, 11, d, 12), offset: 0 });
const enc = new TextEncoder();
const bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());

// a model pair this version doesn't ship, that models.js accepts
const NEW_PAIR = (() => {
  const data = shippedModels();
  for (const model of Object.keys(data.models)) {
    const m = Models.load(data), doc = { v: 1, pairs: { "9999/9999": model } };
    if (!m.import_(doc).length && m.learned().size === 1) return m.export();
  }
  throw new Error("no model to learn");
})();

// the download's URL is let go after a minute: the tests don't wait for that
const later = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => { const t = later(f, ms, ...a); if (ms >= 60_000) t.unref(); return t; };
// the owner's downloads
let sent = [];
beforeEach(() => {
  sent = [];
  let blob = null;
  URL.createObjectURL = (b) => { blob = b; return "blob:x"; };
  URL.revokeObjectURL = () => {};
  globalThis.document = { createElement: () => ({ click() { sent.push({ name: this.download, blob }); }, remove() {} }), body: { append() {} } };
});

async function browser() {
  const pedal = new FakePedal(), env = await makeEngine({ idb: newIdb(), pedal });
  const { engine, storage } = env, db = storage.store;
  const app = { storage, prefs: { get: (k) => db.get_meta(k), put: (k, v) => db.put_meta(k, v) } };
  archive.initArchive({ app, call: (op, args) => engine.submit(op, args), models_data: shippedModels() });
  return { ...env, pedal, db, app, hx: hxStore(storage), ids: async () => (await db.all_backups()).map((b) => b.id).sort() };
}
// a browser with something of everything
async function filled() {
  const b = await browser();
  await b.engine.submit("connect");
  const { dir } = await b.engine.submit("backup");
  await writeSlot(b.engine, b.pedal, 5);
  const { presets } = hx1b.read(HX1B);
  await safety.writeHx1b(b.hx, "hxone-20261220-120000", "full", HX1B, { firmware: FW, taken: at(20) });
  await safety.write(b.hx, "hxone-safety-20261221-120000", new Map([[15, presets[15]]]), null, { firmware: FW, taken: at(21) });
  await b.db.put_meta("ui:ms50g", { v: 1, favourites: [4, 9], sets: [{ id: "s1", name: "Friday", items: [3, 1] }], active: "s1", explain: false });
  await b.db.put_meta("ui:hxone", { v: 1, favourites: [127], sets: [], active: null, explain: true });
  await b.db.put_hx("learned", NEW_PAIR);
  return { ...b, dir };
}

test("everything goes out, and comes back in an empty browser; a second import adds nothing", async () => {
  const a = await filled(), ids = await a.ids();
  assert.equal(ids.length, 4);
  assert.match(await archive.downloadEverything(), /^Sent sweetspot-everything-\d{8}-\d{6}\.zip to your browser's downloads\.$/);
  assert.equal(sent.length, 1);
  const zip = await bytes(sent[0].blob), before = await a.db.all_backups();
  const b = await browser();
  const r = await archive.importZip(zip, sent[0].name);
  assert.deepEqual(r, { text: "Imported 4 backups. Added 3 favourites, 1 set list and 1 learned model.", bad: false });
  assert.deepEqual(await b.ids(), ids);
  for (const rec of await b.db.all_backups()) {
    const was = before.find((x) => x.id === rec.id), sort = (f) => [...f].sort((x, y) => (x[0] < y[0] ? -1 : 1));
    assert.deepEqual(sort(rec.files), sort(was.files), rec.id);
    assert.deepEqual([rec.taken, rec.kind, rec.device], [was.taken, was.kind, was.device], rec.id);
  }
  assert.deepEqual(await b.db.get_meta("ui:ms50g"), await a.db.get_meta("ui:ms50g"));
  assert.deepEqual((await b.db.get_meta("ui:hxone")).favourites, [127]);
  assert.deepEqual(await b.db.get_hx("learned"), NEW_PAIR);
  assert.deepEqual(await archive.importZip(zip, "x.zip"), { text: "Already stored.", bad: false });
  assert.deepEqual(await b.ids(), ids);
  assert.equal(archive.statusText(await archive.status(), "ms50g"), "Every backup here was sent to your downloads or came from a file.");
});

test("trust: a backup from another browser is 'from a file' there, whatever its meta.json says; at home it is trusted again", async () => {
  const a = await filled();
  await archive.downloadEverything();
  const zip = await bytes(sent[0].blob), ids = (await a.ids()).filter((x) => x.startsWith("hxone-"));
  for (const id of ids) await a.hx.remove(id);
  await archive.importZip(zip, "x.zip");
  for (const id of ids) assert.equal((await safety.read(a.hx, id)).trusted, true, id);
  const b = await browser();
  await b.storage.trust.mac("own key");
  await archive.importZip(zip, "x.zip");
  for (const id of ids) {
    const got = await safety.read(b.hx, id);
    assert.deepEqual([got.trusted, got.source, got.firmware], [false, "file", null], id);
  }
});

test("an HX One pre-save zip comes back by itself; a damaged one is refused and changes nothing", async () => {
  const a = await filled(), id = "hxone-safety-20261221-120000", files = await a.hx.readFolder(id);
  await a.hx.remove(id);
  const good = writeZip(exportFolders([{ folder: id, files }]));
  assert.match((await archive.importZip(good, `${id}.zip`)).text, /^Imported 2026-12-21 \d\d:\d\d \(HX One, 1 preset\)\.$/);
  assert.deepEqual([...(await safety.read(a.hx, id)).slots.keys()], [15]);
  await a.hx.remove(id);
  const ids = await a.ids();
  const bad = [
    files.map(([n, b]) => [n, n.endsWith(".body") ? b.subarray(1) : b]), files.filter(([n]) => n !== "meta.json"),
    files.filter(([n]) => n === "meta.json"), files.map(([n, b]) => [n, n === "meta.json" ? enc.encode("{}") : b]),
  ];
  for (const f of bad) await assert.rejects(archive.importZip(writeZip(exportFolders([{ folder: id, files: f }])), "x.zip"), /hxone-safety-20261221-120000|meta\.json isn't/);
  const flipped = Uint8Array.from(good);
  flipped[200] ^= 1;
  await assert.rejects(archive.importZip(flipped, "x.zip"), /isn't a Sweetspot backup/);
  assert.deepEqual(await a.ids(), ids);
});

test("an id that another backup has: the import gets a name of its own, on either pedal, and nothing is replaced", async () => {
  const b = await browser(), { presets } = hx1b.read(HX1B), id = "hxone-safety-20261221-120000";
  await safety.write(b.hx, id, new Map([[1, presets[1]]]), null, { firmware: FW, taken: at(21) });  // written after the page opened
  const other = await browser();
  await safety.write(other.hx, id, new Map([[2, presets[2]]]), null, { firmware: FW, taken: at(21) });
  const zip = writeZip(exportFolders([{ folder: id, files: await other.hx.readFolder(id) }]));
  archive.initArchive({ app: b.app, call: (op, args) => b.engine.submit(op, args), models_data: shippedModels() });
  await archive.importZip(zip, "x.zip");
  assert.deepEqual(await b.ids(), [id, `${id}-2`]);
  assert.deepEqual([...(await safety.read(b.hx, id)).slots.keys()], [1]);
});

test("the count: what isn't in a file as it is now, over both pedals; an export or a changed backup counts by its size", async () => {
  const a = await filled(), say = async (d = "ms50g") => archive.statusText(await archive.status(), d);
  assert.equal(await say(), "4 backups are only in this browser, 2 of them from the HX One.");
  const f = await a.engine.submit("backup_export", { id: a.dir });
  await archive.noted([{ id: a.dir, size: f.size }]);
  await archive.notedStored("hxone-20261220-120000");
  assert.equal(await say("hxone"), "2 backups are only in this browser, 1 of them from the MS-50G+.");
  await archive.downloadEverything();
  assert.equal(await say(), "Last downloaded today. No backups are newer.");
  await writeSlot(a.engine, a.pedal, 6);
  assert.equal(await say(), "Last downloaded today. 1 backup is newer.");
  assert.equal(await say("hxone"), "Last downloaded today. 1 backup is newer, from the MS-50G+.");
  // one that was still being taken when it was packed, and has grown
  const rec = await a.db.get_backup(a.dir);
  await a.db.put_backup(backupRecord(a.dir, [...rec.files, ["extra", new Uint8Array(3)]], { prior: rec }));
  assert.equal(await say(), "Last downloaded today. 2 backups are newer.");
  await a.db.put_meta("downloads", { v: 1, files: 7 });  // not a row of ours: as if nothing was ever downloaded
  assert.equal(await say(), "5 backups are only in this browser, 2 of them from the HX One.");
});

test("the line's words", () => {
  const now = new Date(2026, 11, 23, 0, 5).getTime(), day = 86400000;
  const st = (x) => ({ count: 1, open: { ms50g: 0, hxone: 0 }, all: null, settings: false, settingsKept: false, ...x });
  const say = (x, d = "ms50g") => archive.statusText(st(x), d, now);
  assert.equal(archive.statusText(null, "ms50g"), "");
  assert.equal(say({ count: 0 }), "");
  assert.equal(say({ all: now - 10 * 60000 }), "Last downloaded yesterday. No backups are newer.");
  assert.equal(say({ all: now - 3 * day, open: { ms50g: 5, hxone: 0 } }), "Last downloaded 3 days ago. 5 backups are newer.");
  assert.equal(say({ all: now + day }), "Last downloaded today. No backups are newer.");
  assert.equal(say({ open: { ms50g: 0, hxone: 2 } }), "2 backups are only in this browser, all from the HX One.");
  assert.equal(say({ open: { ms50g: 1, hxone: 0 } }), "1 backup is only in this browser.");
  assert.equal(say({ count: 0, settings: true }), "Favourites, set lists and learned models are only in this browser.");
  assert.equal(say({ count: 0, settings: true, settingsKept: true }), "");
});

test("nothing stored: nothing to download; favourites alone are enough", async () => {
  const b = await browser();
  await assert.rejects(archive.downloadEverything(), /No backups in this browser yet/);
  await b.db.put_meta("ui:ms50g", { v: 1, favourites: [1], sets: [], active: null, explain: false });
  await archive.downloadEverything();
  assert.equal(sent.length, 1);
  assert.equal(archive.statusText(await archive.status(), "ms50g"), "Last downloaded today. No backups are newer.");
});

test("the open page's favourites take the import at once; ones that can't be read are left alone, and the backups still come in", async () => {
  await filled();
  await archive.downloadEverything();
  const zip = await bytes(sent[0].blob), b = await browser();
  const live = await openPrefs(b.app.prefs, "ui:ms50g", 100);
  live.toggleFavourite(50);
  await live.done();
  archive.usePrefs("ui:ms50g", live);
  const newer = { v: 2, stars: [1] };
  await b.db.put_meta("ui:hxone", newer);
  const r = await archive.importZip(zip, "x.zip");
  assert.equal(r.bad, true);
  assert.equal(r.text, "Imported 4 backups. The HX One's favourites and set lists weren't added: the ones in this browser can't be read by this version, and are left as they are. Added 2 favourites, 1 set list and 1 learned model.");
  assert.deepEqual([live.favourites, live.sets.length], [[50, 4, 9], 1]);
  assert.deepEqual(await b.db.get_meta("ui:hxone"), newer);
});

test("with the HX One's page open, its models learn what the file has, stored; a pair shipped since doesn't stop that", async () => {
  await filled();
  await archive.downloadEverything();
  const zip = await bytes(sent[0].blob), b = await browser(), data = shippedModels();
  const [key, model] = Object.entries(data.pairs).find(([k]) => data.pair_src?.[k] !== "seed");  // not one of the guesses
  await b.db.put_hx("learned", { v: 1, pairs: { [key]: model }, pair_variants: { [key]: data.pair_variants[key] ?? null } });
  const models = Models.load(data, await b.db.get_hx("learned"));
  archive.useModels({ models, engine: { submit: async (op, { doc }) => { assert.equal(op, "models_import"); return models.import_(doc); } } });
  assert.match((await archive.importZip(zip, "x.zip")).text, /1 learned model\.$/);
  assert.equal(models.learned().size, 1);
  assert.deepEqual(await b.db.get_hx("learned"), NEW_PAIR);
});

test("someone else's file doesn't count this browser's own favourites as kept; part of a backup doesn't change what is noted", async () => {
  await filled();
  await archive.downloadEverything();
  const zip = await bytes(sent[0].blob), b = await browser();
  await b.db.put_meta("ui:ms50g", { v: 1, favourites: [77], sets: [], active: null, explain: false });
  await archive.importZip(zip, "x.zip");
  assert.equal(archive.statusText(await archive.status(), "ms50g"),
    "Every backup here was sent to your downloads or came from a file. Favourites, set lists and learned models are only in this browser.");
  const full = (await b.db.all_backups()).find((r) => r.kind === "full"), slot = full.files.find(([n]) => n === "slot-07.bin");
  assert.deepEqual(await archive.importZip(writeZip([["x/slot-07.bin", slot[1]]]), "x.zip"), { text: "Already stored.", bad: false });
  assert.equal((await archive.status()).open.ms50g, 0);
});

test("two tabs: what the other tab overwrote is stored again by importing again, and the other tab's own stay", async () => {
  await filled();
  await archive.downloadEverything();
  const zip = await bytes(sent[0].blob), b = await browser();
  const tabA = await openPrefs(b.app.prefs, "ui:ms50g", 100), tabB = await openPrefs(b.app.prefs, "ui:ms50g", 100);
  archive.usePrefs("ui:ms50g", tabA);
  await archive.importZip(zip, "x.zip");
  await tabB.toggleFavourite(60);  // stores its older copy over the import
  assert.deepEqual((await b.db.get_meta("ui:ms50g")).favourites, [60]);
  assert.equal((await archive.importZip(zip, "x.zip")).text, "Added 2 favourites and 1 set list.");
  assert.deepEqual([...(await b.db.get_meta("ui:ms50g")).favourites].sort((x, y) => x - y), [4, 9, 60]);
  assert.equal(tabA.sets.length, 1);
});

test("models: a failed save is never 'Already stored', on the HX One's page or not; ones not taken are said", async () => {
  await filled();
  await archive.downloadEverything();
  const zip = await bytes(sent[0].blob);
  for (const open of [true, false]) {
    const b = await browser(), put = b.db.put_hx;
    if (open) { const models = Models.load(shippedModels()); archive.useModels({ models, engine: { submit: async (op, { doc }) => models.import_(doc) } }); }
    b.db.put_hx = async () => { throw new Error("full"); };
    for (let i = 0; i < 2; i++) assert.match((await archive.importZip(zip, "x.zip")).text, /Learned models weren't added: full\. Import it again\./);
    b.db.put_hx = put;
    assert.equal((await archive.importZip(zip, "x.zip")).text, "Added 1 learned model.");
    assert.deepEqual(await b.db.get_hx("learned"), NEW_PAIR);
    const other = (pairs, v = 1) => writeZip([["sweetspot-settings/settings.json", enc.encode(JSON.stringify({ v: 1, prefs: {}, learned: { v, pairs } }))]]);
    assert.deepEqual(await archive.importZip(other({ "9999/9999": "No Such Model" }), "x.zip"),
      { text: "Left out 1 learned model: this version doesn't know it, or another is in its place.", bad: true });
    assert.match((await archive.importZip(other({}, 2), "x.zip")).text, /^Learned models weren't added: those in the file can't be read by this version\.$/);
    assert.deepEqual(await b.db.get_hx("learned"), NEW_PAIR);
  }
});

test("Download everything says when the page's latest favourites couldn't be stored, and goes on reminding", async () => {
  const b = await filled(), p = await openPrefs({ get: b.app.prefs.get, put: async () => { throw new Error("full"); } }, "ui:ms50g", 100);
  archive.usePrefs("ui:ms50g", p);
  p.toggleFavourite(33);
  assert.match(await archive.downloadEverything(), /Your latest favourites and set lists aren't in it: this browser couldn't store them\.$/);
  assert.equal(archive.statusText(await archive.status(), "ms50g"), "Last downloaded today. No backups are newer. Favourites, set lists and learned models aren't in it.");
});

test("an HX One backup deleted on its page comes back under its own name", async () => {
  const id = "hxone-20261220-120000", a = await filled();
  const { storage, engine } = await makeEngine({ idb: a.idb });  // the page loaded again: its engine has read them all
  archive.initArchive({ app: { storage }, call: (op, args) => engine.submit(op, args), models_data: shippedModels() });
  const zip = writeZip(exportFolders([{ folder: id, files: await a.hx.readFolder(id) }]));
  await hxStore(storage).remove(id);
  await archive.importZip(zip, "x.zip");
  assert.deepEqual((await a.ids()).filter((x) => x.startsWith(id)), [id]);
});
