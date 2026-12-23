// Spec AC10/AC11/AC17, design ADR-B8: zip.js's writer and reader, the import rules (content decides), the
// limits and the malicious entries, and the export/import round trips through the engine's store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { crc32 } from "../web/core/codec.js";
import { writeZip, readZip, checkImport, exportAll, uniqueFolders, ZipRefused, LIMITS } from "../web/engine/zip.js";
import { TEXT } from "../web/engine/store.js";
import * as ops from "../web/engine/ops.js";
import { makeEngine, newIdb, writeSlot } from "./store_env.js";
import { FakePedal, stockSlots } from "./fake_pedal.js";

const enc = new TextEncoder();
const blobBytes = async (b) => new Uint8Array(await b.arrayBuffer());
const refused = (reason, message = TEXT.not_backup) => (e) => {
  assert.ok(e instanceof ZipRefused, `${e}`);
  assert.equal(e.reason, reason);
  assert.equal(e.message, message);
  return true;
};

// A hand-made zip, for entries the writer would never make. Each entry: {name, data, method, comp, crc,
// usize, csize, extra}; opts: {zip64Locator, total}.
function craft(entries, { zip64Locator = false, total = null } = {}) {
  const parts = [], central = [];
  let o = 0;
  for (const e of entries) {
    const name = enc.encode(e.name), data = e.data ?? new Uint8Array(0), method = e.method ?? 0;
    const comp = e.comp ?? (method === 8 ? new Uint8Array(deflateRawSync(data)) : data);
    const crc = e.crc ?? crc32(data), usize = e.usize ?? data.length, csize = e.csize ?? comp.length, extra = e.extra ?? new Uint8Array(0);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(8, method, true);
    h.setUint32(14, crc, true); h.setUint32(18, csize, true); h.setUint32(22, usize, true); h.setUint16(26, name.length, true);
    parts.push(new Uint8Array(h.buffer), name, comp);
    central.push({ name, method, crc, usize, csize, offset: o, extra });
    o += 30 + name.length + comp.length;
  }
  const cdStart = o;
  for (const c of central) {
    const h = new DataView(new ArrayBuffer(46));
    h.setUint32(0, 0x02014b50, true); h.setUint16(4, 20, true); h.setUint16(6, 20, true); h.setUint16(10, c.method, true);
    h.setUint32(16, c.crc, true); h.setUint32(20, c.csize, true); h.setUint32(24, c.usize, true);
    h.setUint16(28, c.name.length, true); h.setUint16(30, c.extra.length, true); h.setUint32(42, c.offset, true);
    parts.push(new Uint8Array(h.buffer), c.name, c.extra);
    o += 46 + c.name.length + c.extra.length;
  }
  if (zip64Locator) {
    const l = new DataView(new ArrayBuffer(20));
    l.setUint32(0, 0x07064b50, true);
    parts.push(new Uint8Array(l.buffer));
  }
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, total ?? central.length, true); e.setUint16(10, total ?? central.length, true);
  e.setUint32(12, o - cdStart, true); e.setUint32(16, cdStart, true);
  parts.push(new Uint8Array(e.buffer));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let k = 0;
  for (const p of parts) { out.set(p, k); k += p.length; }
  return out;
}

const SLOTS = stockSlots();
const loadBackup = (d, fs) => ops.F._load_backup(d, fs);
const sha256hex = async (b) => Buffer.from(await crypto.subtle.digest("SHA-256", b)).toString("hex");

// ---- the writer and reader --------------------------------------------------------------------------------
test("zip: stored entries round-trip, and deflated entries are read through DecompressionStream", async () => {
  const z = writeZip([["a/slot-00.bin", SLOTS[0]], ["a/manifest.json", enc.encode("{}")]]);
  const { entries } = await readZip(z);
  assert.deepEqual(entries.map((e) => [e.folder, e.name]), [["a", "slot-00.bin"], ["a", "manifest.json"]]);
  assert.deepEqual(entries[0].data, SLOTS[0]);
  const d = craft([{ name: "slot-03.bin", data: SLOTS[3], method: 8 }]);
  assert.deepEqual((await readZip(d)).entries[0].data, SLOTS[3]);
});

test("zip: __MACOSX/ and .DS_Store are ignored", async () => {
  const z = craft([{ name: "x/slot-01.bin", data: SLOTS[1] }, { name: "__MACOSX/x/._slot-01.bin", data: new Uint8Array(5) },
    { name: "x/.DS_Store", data: new Uint8Array(9) }, { name: ".DS_Store", data: new Uint8Array(1) }, { name: "x/", data: new Uint8Array(0) }]);
  const { entries } = await readZip(z);
  assert.deepEqual(entries.map((e) => e.name), ["slot-01.bin"]);
});

test("zip: malicious entries are refused", async () => {
  const one = (name, extra = {}) => craft([{ name, data: SLOTS[0], ...extra }]);
  await assert.rejects(readZip(one("../slot-00.bin")), refused("bad-path"));
  await assert.rejects(readZip(one("a/../slot-00.bin")), refused("bad-path"));
  await assert.rejects(readZip(one("/slot-00.bin")), refused("bad-path"));
  await assert.rejects(readZip(one("C:/slot-00.bin")), refused("bad-path"));
  await assert.rejects(readZip(one("a\\slot-00.bin")), refused("bad-path"));
  await assert.rejects(readZip(one("a/b/slot-00.bin")), refused("too-deep"));
  await assert.rejects(readZip(one("a/evil.sh")), refused("unknown-file"));
  await assert.rejects(readZip(craft([{ name: "slot-00.bin", data: SLOTS[0] }, { name: "slot-00.bin", data: SLOTS[1] }])), refused("duplicate"));
  await assert.rejects(readZip(one("slot-00.bin", { crc: 12345 })), refused("crc"));
  await assert.rejects(readZip(one("slot-00.bin", { method: 8, crc: 1 })), refused("crc"));
  await assert.rejects(readZip(one("slot-00.bin", { method: 12 })), refused("method"));
  await assert.rejects(readZip(one("slot-00.bin", { usize: 0xffffffff })), refused("zip64"));
  await assert.rejects(readZip(one("slot-00.bin", { extra: Uint8Array.from([1, 0, 0, 0]) })), refused("zip64"));
  await assert.rejects(readZip(craft([{ name: "slot-00.bin", data: SLOTS[0] }], { zip64Locator: true })), refused("zip64"));
  await assert.rejects(readZip(craft([{ name: "slot-00.bin", data: SLOTS[0] }], { total: 0xffff })), refused("zip64"));
  await assert.rejects(readZip(new Uint8Array(100)), refused("no-eocd"));
});

test("zip: a deflate bomb stops at the cap; a declared size past the cap is refused before inflating", async () => {
  const bomb = new Uint8Array(10 * 1024 * 1024);  // inflates to 10 MB, declared as one patch
  await assert.rejects(readZip(craft([{ name: "slot-00.bin", data: bomb, method: 8, usize: 848 }])), refused("inflate-cap"));
  await assert.rejects(readZip(craft([{ name: "slot-00.bin", data: bomb, method: 8 }])), refused("entry-too-large"));
  const json = new Uint8Array(300 * 1024).fill(0x20);
  await assert.rejects(readZip(craft([{ name: "manifest.json", data: json, method: 8 }])), refused("entry-too-large"));
});

test("zip: the limits: one backup 4 MB and 400 entries, a Download everything zip 40 MB, 4,000 entries and 80 MB unpacked", async () => {
  const big = new Uint8Array(64 * 1024);
  const heavy = craft(Array.from({ length: 70 }, (_, i) => ({ name: `slot-${String(i).padStart(2, "0")}.bin`, data: big })));
  assert.ok(heavy.length > LIMITS.one.bytes);
  await assert.rejects(checkImport(heavy, { load_backup: loadBackup }), refused("too-large"));
  const many = craft(Array.from({ length: 401 }, (_, i) => ({ name: `__MACOSX/f${i}`, data: new Uint8Array(0) })).concat([{ name: "slot-00.bin", data: SLOTS[0] }]));
  await assert.rejects(checkImport(many, { load_backup: loadBackup }), refused("too-large"));
  await assert.rejects(readZip(new Uint8Array(LIMITS.all.bytes + 1)), refused("too-large"));
  await assert.rejects(readZip(craft([{ name: "__MACOSX/x", data: new Uint8Array(0) }], { total: 4001 })), refused("too-many-entries"));
  // deflated, it is small: what it unpacks to is limited too, before anything is unpacked
  const flat = new Uint8Array(256 * 1024).fill(0x20), comp = new Uint8Array(deflateRawSync(flat)), crc = crc32(flat);
  const bomb = craft(Array.from({ length: 321 }, (_, i) => ({ name: `f${i}/manifest.json`, data: flat, comp, crc, method: 8 })));
  assert.ok(bomb.length < 1024 * 1024);
  await assert.rejects(readZip(bomb), refused("too-large"));
});

// ---- content decides -----------------------------------------------------------------------------------
test("import: a full backup is checked with ops._load_backup's rules and refused with Python's message", async () => {
  const bad = enc.encode(JSON.stringify({ format: 2, model: "MS-50G+", slots: [] }));
  await assert.rejects(checkImport(writeZip([["mine/manifest.json", bad], ["mine/slot-00.bin", SLOTS[0]]]), { load_backup: loadBackup }),
    refused("full-backup", "mine is not a complete MS-50G+ backup"));
  await assert.rejects(checkImport(writeZip([["manifest.json", enc.encode("{")]]), { load_backup: loadBackup, label: "upload" }),
    (e) => e.reason === "full-backup" && e.message.startsWith("upload/manifest.json is not valid JSON"));
});

test("import: files at the root or in one folder of any name; pre-write slots with optional origin records", async () => {
  const pre = await checkImport(writeZip([["anything/slot-04.bin", SLOTS[4]], ["anything/slot-04.origin.json", enc.encode("{}")], ["anything/slot-07.bin", SLOTS[7]]]), { load_backup: loadBackup });
  assert.deepEqual(pre.found.map((b) => [b.folder, b.kind, b.files.map(([n]) => n)]), [["anything", "prewrite", ["slot-04.bin", "slot-04.origin.json", "slot-07.bin"]]]);
  const root = await checkImport(writeZip([["slot-09.bin", SLOTS[9]]]), { load_backup: loadBackup });
  assert.deepEqual(root.found.map((b) => [b.folder, b.kind]), [[null, "prewrite"]]);
  const sw = await checkImport(writeZip([["pre-switch-20261219-150203-000001-web/slot-09.bin", SLOTS[9]]]), { load_backup: loadBackup });
  assert.equal(sw.found[0].kind, "preswitch");
  await assert.rejects(checkImport(writeZip([["a/slot-04.origin.json", enc.encode("{}")]]), { load_backup: loadBackup }), refused("no-slots"));
  await assert.rejects(checkImport(writeZip([["a/slot-04.bin", SLOTS[4]], ["a/slot-05.origin.json", enc.encode("{}")]]), { load_backup: loadBackup }), refused("orphan-origin"));
  await assert.rejects(checkImport(writeZip([["slot-04.bin", SLOTS[4]], ["a/slot-05.bin", SLOTS[5]]]), { load_backup: loadBackup }), refused("mixed-layout"));
  await assert.rejects(checkImport(writeZip([]), { load_backup: loadBackup }), refused("empty"));
});

test("export all: unique folder names, split into zips under the limit, each importable", async () => {
  assert.deepEqual(uniqueFolders(["a", "b", "a", "a"]), ["a", "b", "a-2", "a-3"]);
  const backups = Array.from({ length: 5 }, (_, i) => ({ folder: i < 2 ? "same" : `f${i}`, files: [[`slot-${String(i).padStart(2, "0")}.bin`, SLOTS[i]]] }));
  const zips = exportAll(backups, { limits: { bytes: 2500, entries: 4000 } });
  assert.ok(zips.length > 1);
  const seen = [];
  for (const z of zips) {
    assert.ok(z.length <= 2500);
    for (const b of (await checkImport(z, { load_backup: loadBackup })).found) seen.push(b.folder);
  }
  assert.deepEqual(seen, ["same", "same-2", "f2", "f3", "f4"]);
});

// ---- round trips through the store ---------------------------------------------------------------------------
test("round trip: a full export re-imported into the same browser is 'Already stored', and after a delete is trusted again", async () => {
  const pedal = new FakePedal();
  const { engine } = await makeEngine({ pedal });
  await engine.submit("connect");
  const { dir } = await engine.submit("backup");
  const ex = await engine.submit("backup_export", { id: dir });
  assert.equal(ex.filename, `${dir}.zip`);
  const zip = await blobBytes(ex.blob);
  const again = await engine.submit("backup_import", { file: new Blob([zip]), name: ex.filename });
  assert.deepEqual(again.results.map((r) => [r.status, r.message]), [["already", TEXT.already]]);
  await engine.submit("backup_delete", { id: dir, confirmed: true });
  const imp = await engine.submit("backup_import", { file: zip, name: ex.filename });
  assert.equal(imp.results[0].status, "imported");
  assert.match(imp.results[0].message, /^Imported \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(100 patches\)$/);
  const list = await engine.submit("backups_list");
  assert.equal(list.backups[0].id, dir, "the folder name is kept");
  assert.equal(list.backups[0].tag, "signed by this install", "this browser's key verifies its own export");
  assert.equal(list.backups[0].created_in_this_browser, false);
  pedal.slots[3] = SLOTS[9];  // something to restore
  const plan = await engine.submit("plan_restore", { backup_id: (await engine.submit("list_backups")).full[0].id });
  assert.equal(plan.trusted, true);
  assert.deepEqual(plan.plan.map((x) => x.slot), [3]);
});

test("round trip: an export into another browser imports with identical bytes and is untrusted there", async () => {
  const a = await makeEngine();
  await a.engine.submit("connect");
  const { dir } = await a.engine.submit("backup");
  const zip = await blobBytes((await a.engine.submit("backup_export", { id: dir })).blob);
  const b = await makeEngine({ idb: newIdb() });
  await b.engine.submit("connect");
  await b.storage.trust.mac("own key");  // the other browser has a key of its own
  await b.engine.submit("backup_import", { file: zip });
  assert.deepEqual(b.storage.fs.files(dir), a.storage.fs.files(dir));
  assert.equal((await b.engine.submit("backups_list")).backups[0].tag, "fully checked");
  b.pedal.slots[3] = SLOTS[9];  // something to restore
  const plan = await b.engine.submit("plan_restore", { backup_id: (await b.engine.submit("list_backups")).full[0].id });
  assert.equal(plan.trusted, false);
  assert.equal(plan.why_untrusted, "not signed by this install");
  assert.equal(b.engine._state_msg().last_backup, null, "imported full backups don't count as this browser's last backup");
});

test("round trip: a pre-write backup exports as <ts>/slot-NN.bin + origin, and re-imports with its trust", async () => {
  const pedal = new FakePedal();
  const { engine, storage } = await makeEngine({ pedal });
  await engine.submit("connect");
  const res = await writeSlot(engine, pedal, 5);
  const id = storage.fs.folderOf(engine._known_files.get(res.backup_file_id));
  assert.match(id, /^\d{8}-\d{6}-\d{6}-web$/);
  const zip = await blobBytes((await engine.submit("backup_export", { id })).blob);
  const { entries } = await readZip(zip);
  assert.deepEqual(entries.map((e) => `${e.folder}/${e.name}`), [`${id}/slot-05.bin`, `${id}/slot-05.origin.json`]);
  const origin = JSON.parse(new TextDecoder().decode(entries[1].data));
  assert.deepEqual(Object.keys(origin), ["format", "source", "slot", "model", "firmware", "sha256", "mac"]);
  assert.equal(origin.sha256, await sha256hex(entries[0].data));
  await engine.submit("backup_delete", { id, confirmed: true });
  await engine.submit("backup_import", { file: zip });
  const path = `${storage.root}/${id}/slot-05.bin`;
  assert.equal(await ops.F.pedal_origin(path, storage.fs.read(path), pedal.ident), true, "trusted again in the browser that made it");
  const other = await makeEngine({ idb: newIdb() });
  await other.storage.trust.mac("own key");
  await other.engine.submit("backup_import", { file: zip });
  assert.equal(await ops.F.pedal_origin(path, other.storage.fs.read(path), pedal.ident), false, "untrusted in another browser");
  assert.equal((await other.engine.submit("backups_list")).backups[0].kind, "prewrite");
});

test("download everything: every backup in one zip per 40 MB, re-imported as 'Already stored'", async () => {
  const pedal = new FakePedal();
  const { engine } = await makeEngine({ pedal });
  await engine.submit("connect");
  await engine.submit("backup");
  await writeSlot(engine, pedal, 5);
  const { zips, packed, settings } = await engine.submit("everything_export");
  assert.equal(zips.length, 1);
  assert.match(zips[0].filename, /^sweetspot-everything-\d{8}-\d{6}\.zip$/);
  assert.deepEqual([packed.length, settings], [2, false]);
  const r = await engine.submit("backup_import", { file: zips[0].blob });
  assert.deepEqual(r.results.map((x) => x.status), ["already", "already"]);
  const fresh = await makeEngine({ idb: newIdb() });
  const r2 = await fresh.engine.submit("backup_import", { file: zips[0].blob });
  assert.deepEqual(r2.results.map((x) => x.status), ["imported", "imported"]);
});

test("import: a backup that only partly overlaps a stored one is stored as a new backup", async () => {
  const { engine } = await makeEngine();
  await engine.submit("backup_import", { file: writeZip([["x/slot-01.bin", SLOTS[1]]]) });
  const r = await engine.submit("backup_import", { file: writeZip([["x/slot-01.bin", SLOTS[1]], ["x/slot-02.bin", SLOTS[2]]]) });
  assert.deepEqual(r.results.map((x) => [x.status, x.id]), [["imported", "x-2"]]);
  const bad = engine.submit("backup_import", { file: writeZip([["x/notes.txt", SLOTS[1]]]) });
  await assert.rejects(bad, (e) => e.kind === "usage" && e.message === TEXT.not_backup);
});

test("import: one bad backup among several is left out and named; alone, it is refused and nothing is stored", async () => {
  const { engine, storage } = await makeEngine();
  const bad = [["bad/slot-04.bin", SLOTS[4]], ["bad/slot-05.origin.json", enc.encode("{}")]];
  const r = await engine.submit("backup_import", { file: writeZip([...bad, ["good/slot-01.bin", SLOTS[1]]]) });
  assert.deepEqual([r.results.map((x) => [x.id, x.status]), r.left_out], [[["good", "imported"]], [{ folder: "bad", reason: TEXT.not_backup }]]);
  await assert.rejects(engine.submit("backup_import", { file: writeZip(bad) }), (e) => e.kind === "usage" && e.message === TEXT.not_backup);
  assert.deepEqual((await storage.store.all_backups()).map((b) => b.id), ["good"]);
});

test("import: two backups in one zip that hold the same are both kept, and neither comes twice", async () => {
  const { engine, storage } = await makeEngine();
  const file = writeZip([["20261219-150203-000001-web/slot-01.bin", SLOTS[1]], ["20261220-150203-000001-web/slot-01.bin", SLOTS[1]]]);
  for (let i = 0; i < 2; i++) await engine.submit("backup_import", { file });
  assert.equal((await storage.store.all_backups()).length, 2);
});

test("zip: the settings folder holds settings.json only, v1; an HX One folder only its own files", async () => {
  const opts = { load_backup: loadBackup, load_hx: async () => 1 };
  const s = (doc) => writeZip([["sweetspot-settings/settings.json", enc.encode(doc)]]);
  assert.deepEqual(await checkImport(s('{"v":1,"prefs":{}}'), opts), { found: [], settings: { v: 1, prefs: {} }, left_out: [] });
  for (const doc of ["{", "null", "[]", '{"v":2}']) await assert.rejects(checkImport(s(doc), opts), refused("settings", TEXT.bad_settings));
  await assert.rejects(checkImport(writeZip([["sweetspot-settings/slot-01.bin", SLOTS[1]]]), opts), refused("unknown-file"));
  await assert.rejects(checkImport(writeZip([["hxone-20261220-101010/slot-01.bin", SLOTS[1]]]), opts), refused("unknown-file"));
  await assert.rejects(checkImport(writeZip([["mine/meta.json", enc.encode("{}")]]), opts), refused("unknown-file"));
});
