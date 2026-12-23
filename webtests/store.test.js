// Spec AC10 (the store's versions, durability, an empty or missing store), AC11 (records kept across
// reloads), AC15 (the refusal count) and AC16 (the job record), against fake-indexeddb (design ADR-B6,
// "Store hooks in the ported sequences").
import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore, openBrowserStorage, SCHEMA, TEXT, StoreError, backupRecord, takenOf, deviceOf, jobUses } from "../web/engine/store.js";
import { createEngine } from "../web/engine/engine.js";
import { writeZip, readZip } from "../web/engine/zip.js";
import { CommandError } from "../web/engine/engine.js";
import { UnsafeMessage } from "../web/core/guard.js";
import { FakePedal } from "./fake_pedal.js";
import { makeEngine, newIdb, writeSlot, rawOpen, rawAll, rawPut, b64, renamed } from "./store_env.js";

const STORES = Object.keys(SCHEMA).sort();
const names = (db) => [...db.objectStoreNames].sort();

// ---- AC10: store versions --------------------------------------------------------------------------------
test("AC10 empty store: a first visit creates the stores, lists nothing, and creates no key", async () => {
  const idb = newIdb();
  const { engine, storage } = await makeEngine({ idb });
  assert.equal(storage.store.status, "ok");
  assert.deepEqual(names(storage.store.db), STORES);
  const list = await engine.submit("backups_list");
  assert.deepEqual(list.backups, []);
  assert.equal(list.empty, TEXT.empty);
  assert.equal(list.note, TEXT.only_here);
  assert.equal(storage.trust.key_exists(), false, "the key is created on the first backup or write, not on load");
  assert.equal(await storage.store.get_meta("hmac_key"), undefined);
  await engine.submit("connect");
  assert.equal(engine._state_msg().last_backup, null);
  assert.equal(engine._state_msg().store.status, "ok");
});

test("AC10 older store: a missing object store and index are added with version+1, and everything is kept", async () => {
  const idb = newIdb();
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const old = await rawOpen(idb, "sweetspot", 1, (db) => {
    db.createObjectStore("backups", { keyPath: "id" });   // no `taken` index yet
    db.createObjectStore("meta", { keyPath: "key" });
  });
  await rawPut(old, "backups", { id: "20261219-150203-000001-web", kind: "prewrite", taken: 1, created_in_this_browser: true,
    files: [["slot-05.bin", new Uint8Array([1, 2, 3])]], size: 3 });
  await rawPut(old, "meta", { key: "hmac_key", value: key });
  old.close();
  const storage = await openBrowserStorage({ idb });
  assert.equal(storage.store.status, "ok");
  assert.equal(storage.store.db.version, 2);
  assert.deepEqual(names(storage.store.db), STORES);
  assert.ok(storage.store.db.transaction("backups").objectStore("backups").indexNames.contains("taken"));
  const kept = await storage.store.all_backups();
  assert.equal(kept.length, 1);
  assert.deepEqual([...kept[0].files[0][1]], [1, 2, 3]);
  assert.equal(storage.trust.key_exists(), true, "the key is kept");
  assert.equal(await storage.trust.mac("x"), Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("x"))).toString("hex"));
});

test("AC10 newer store: extra object stores and fields are used as they are and left untouched", async () => {
  const idb = newIdb();
  const db = await rawOpen(idb, "sweetspot", 7, (d) => {
    for (const [n, spec] of Object.entries(SCHEMA)) {
      const os = d.createObjectStore(n, { keyPath: spec.keyPath });
      for (const [i, ix] of Object.entries(spec.indexes)) os.createIndex(i, ix.keyPath, { unique: ix.unique });
    }
    d.createObjectStore("future", { keyPath: "k" });
    d.createObjectStore("backups_v9", { autoIncrement: true });
  });
  await rawPut(db, "future", { k: 1, x: "keep me" });
  await rawPut(db, "meta", { key: "refusals_total", value: 4, note: "a newer field" });
  await rawPut(db, "backups", { id: "full-20261219-150203-000001", kind: "partial", taken: 5, created_in_this_browser: true,
    files: [["slot-00.bin", new Uint8Array([9])]], size: 1, future_field: { a: 1 } });
  db.close();
  const { engine, storage, pedal } = await makeEngine({ idb });
  assert.equal(storage.store.status, "ok");
  assert.equal(storage.store.db.version, 7, "no upgrade");
  await engine.submit("connect");
  await writeSlot(engine, pedal, 5);  // writes go ahead in a newer store
  const raw = await rawOpen(idb, "sweetspot");
  assert.deepEqual(await rawAll(raw, "future"), [{ k: 1, x: "keep me" }]);
  const b = (await rawAll(raw, "backups")).find((r) => r.id === "full-20261219-150203-000001");
  assert.deepEqual(b.future_field, { a: 1 });
  const meta = await rawAll(raw, "meta");
  assert.deepEqual(meta.find((m) => m.key === "last_result").value.op, "write");
  assert.equal(engine._state_msg().refusals_total, 4);
  assert.equal((await rawAll(raw, "backups")).length, 2);
  raw.close();
  await storage.store.put_meta("refusals_total", 5);  // a row this version rewrites keeps the newer field
  const raw2 = await rawOpen(idb, "sweetspot");
  assert.deepEqual((await rawAll(raw2, "meta")).find((m) => m.key === "refusals_total"), { key: "refusals_total", value: 5, note: "a newer field" });
  raw2.close();
});

test("AC10 incompatible store: refused with the spec's text, writes are off, nothing is changed", async () => {
  const idb = newIdb();
  const db = await rawOpen(idb, "sweetspot", 3, (d) => {
    d.createObjectStore("backups", { keyPath: "name" });  // the wrong key path
    d.createObjectStore("meta", { keyPath: "key" });
  });
  await rawPut(db, "backups", { name: "x", files: [] });
  db.close();
  const { engine, storage, pedal } = await makeEngine({ idb });
  assert.equal(storage.store.status, "incompatible");
  await engine.submit("connect");
  assert.equal(engine._state_msg().store.message, TEXT.incompatible);
  const plan = engine.submit("plan_write", { slot: 5, upload_b64: b64(renamed(pedal.slots[1], "X")) });
  await assert.rejects(plan, (e) => e instanceof CommandError && e.message === TEXT.incompatible);
  await assert.rejects(engine.submit("backup"), (e) => e.message === TEXT.incompatible);
  await assert.rejects(engine.submit("backup_import", { file: new Uint8Array(30) }), (e) => e.message === TEXT.incompatible);
  assert.deepEqual(pedal.writes, []);
  const raw = await rawOpen(idb, "sweetspot");
  assert.equal(raw.version, 3);
  assert.deepEqual(names(raw), ["backups", "meta"]);
  assert.deepEqual(await rawAll(raw, "backups"), [{ name: "x", files: [] }]);
  raw.close();
});

test("AC10 incompatible index: an index with the wrong key path is refused too", async () => {
  const idb = newIdb();
  const db = await rawOpen(idb, "sweetspot", 1, (d) => {
    for (const [n, spec] of Object.entries(SCHEMA)) d.createObjectStore(n, { keyPath: spec.keyPath });
  });
  db.close();
  const up = await rawOpen(idb, "sweetspot", 2, (d, tx) => tx.objectStore("backups").createIndex("taken", "stored_at"));
  up.close();
  assert.equal((await openStore({ idb })).status, "incompatible");
});

test("AC10 store unavailable: live control works, backups and every write are off", async () => {
  const idb = { open() { throw new DOMException("The operation is insecure.", "SecurityError"); } };
  const { engine, storage, pedal } = await makeEngine({ idb });
  assert.equal(storage.store.status, "none");
  await engine.submit("connect");
  const st = engine._state_msg();
  assert.equal(st.status, "connected");
  assert.equal(st.store.status, "none");
  assert.equal(st.store.message, TEXT.none);
  await engine.submit("select", { slot: 3 });
  assert.equal(pedal.current, 3);
  await engine.submit("set_tempo", { bpm: 120, slot: 3 });
  await assert.rejects(engine.submit("backup"), (e) => e.message === TEXT.none);
  await assert.rejects(engine.submit("plan_write", { slot: 5, upload_b64: b64(renamed(pedal.slots[1], "X")) }), (e) => e.message === TEXT.none);
  assert.deepEqual(pedal.writes, []);
  assert.equal((await openStore({ idb: undefined })).status, "none");
});

test("AC10 another tab upgrades the store: this tab closes, turns writes off and says so", async () => {
  const idb = newIdb();
  const { engine, storage } = await makeEngine({ idb });
  await engine.submit("connect");
  const other = await rawOpen(idb, "sweetspot", storage.store.db.version + 1, (d) => d.createObjectStore("v2", { keyPath: "k" }));
  other.close();
  assert.equal(storage.store.status, "updated");
  assert.equal(engine._state_msg().store.message, TEXT.updated);
  await assert.rejects(engine.submit("backup"), (e) => e.message === TEXT.updated);
});

// ---- AC10: durability and order -----------------------------------------------------------------------------
test("AC10 durability: every write transaction asks for durability 'strict'", async () => {
  const { engine, storage, pedal } = await makeEngine();
  const seen = [];
  const real = storage.store.db.transaction.bind(storage.store.db);
  storage.store.db.transaction = (n, mode, opts) => { if (mode === "readwrite") seen.push(opts?.durability); return real(n, mode, opts); };
  await engine.submit("connect");
  await writeSlot(engine, pedal, 5);
  assert.ok(seen.length >= 3);
  assert.ok(seen.every((d) => d === "strict"), JSON.stringify(seen));
  assert.equal(storage.store.durability, "strict");
});

test("AC10/AC17 order: the upload waits for the backup's and the job record's `complete`", async () => {
  const { engine, storage, pedal } = await makeEngine();
  const log = pedal.log;
  const st = storage.store;
  for (const m of ["add_backup", "put_backup", "put_job"]) {
    const real = st[m].bind(st);
    st[m] = async (...a) => {
      log.push(`${m} start`);
      await new Promise((r) => setTimeout(r, 15));  // a transaction that completes late
      const v = await real(...a);
      log.push(`${m} complete`);
      return v;
    };
  }
  await engine.submit("connect");
  log.length = 0;
  const res = await writeSlot(engine, pedal, 5);
  assert.equal(res.code, 0);
  const w = log.indexOf("write_slot 5");
  assert.ok(w > 0, log.join("\n"));
  for (const m of ["add_backup", "put_backup", "put_job"]) {
    assert.ok(log.includes(`${m} complete`), `${m} ran`);
    assert.ok(log.lastIndexOf(`${m} complete`) < w, `${m} completed before the upload:\n${log.join("\n")}`);
  }
});

test("AC10/AC17 order: a failed backup store sends nothing that changes the pedal", async () => {
  const { engine, storage, pedal } = await makeEngine();
  storage.store.add_backup = async () => { throw new StoreError("QuotaExceededError: no space", "x"); };
  await engine.submit("connect");
  await assert.rejects(writeSlot(engine, pedal, 5), (e) => e instanceof CommandError && e.kind === "op" && /QuotaExceededError/.test(e.message));
  assert.deepEqual(pedal.writes, []);
  assert.equal(storage.fs.summary().count, 0, "the tree was put back as it was");
});

// ---- AC11: write records and the last result persist --------------------------------------------------------
test("AC11 a write's record and the last result are kept across a reload", async () => {
  const idb = newIdb();
  const pedal = new FakePedal();
  const a = await makeEngine({ idb, pedal });
  await a.engine.submit("connect");
  const before = pedal.slots[5];
  const res = await writeSlot(a.engine, pedal, 5);
  assert.equal(res.code, 0);
  assert.ok(res.backup_file_id);
  assert.deepEqual(res.warnings, []);
  const b = await makeEngine({ idb, pedal });  // a reload
  await b.engine.submit("connect");
  assert.equal(b.engine._state_msg().last_result.message, res.message);
  const rec = b.engine._records.get(res.backup_file_id);
  assert.ok(rec, "the record is found again under the same backup_file_id");
  assert.equal(rec.slot, 5);
  // "Restore previous contents" still works after the reload: the backup file id resolves
  const plan = await b.engine.submit("plan_write", { slot: 5, backup_file_id: res.backup_file_id });
  assert.equal(plan.noop, false);
  const back = await b.engine.submit("run_write", { plan_id: plan.plan_id });
  assert.equal(back.code, 0);
  assert.deepEqual(pedal.slots[5], before);
});

test("AC11 record-not-stored: a verified write whose record can't be stored stays code 0, with the warning", async () => {
  const { engine, storage, pedal } = await makeEngine();
  storage.store.put_record = async () => { throw new StoreError("UnknownError: disk", null); };
  await engine.submit("connect");
  const res = await writeSlot(engine, pedal, 5);
  assert.equal(res.code, 0);
  assert.deepEqual(res.warnings, [TEXT.record_not_stored("UnknownError: disk")]);
});

test("AC11 a switch-away write keeps its record (switch_away) across a reload", async () => {
  const idb = newIdb(), pedal = new FakePedal();
  const a = await makeEngine({ idb, pedal });
  await a.engine.submit("connect");
  const s = await a.engine.submit("editor_open", { slot: 0 });
  const draft = s.draft ?? s;
  const plan = await a.engine.submit("editor_plan", { session: s.session, version: s.version, target: 0, name: "Saved Away", effects: draft.effects });
  const res = await a.engine.submit("run_switch_write", { plan_id: plan.plan_id });
  assert.equal(res.code, 0, res.message);
  const b = await makeEngine({ idb, pedal });
  const rec = b.engine._records.get(res.backup_file_id);
  assert.ok(rec?.switch_away);
});

// ---- AC15 -----------------------------------------------------------------------------------------------------
test("AC15 a guard refusal increases the stored refusal count", async () => {
  const idb = newIdb(), pedal = new FakePedal();
  pedal.before.set_tempo = () => { throw new UnsafeMessage("Zoom command not on allowlist: f0 52 00 6e 64 99"); };
  const a = await makeEngine({ idb, pedal });
  await a.engine.submit("connect");
  assert.equal(a.engine._state_msg().refusals_total, 0);
  await assert.rejects(a.engine.submit("set_tempo", { bpm: 120, slot: 0 }));
  await assert.rejects(a.engine.submit("set_tempo", { bpm: 121, slot: 0 }));
  assert.equal(a.engine._state_msg().refusals_total, 2);
  const b = await makeEngine({ idb, pedal });
  assert.equal(b.engine._state_msg().refusals_total, 2);
});

// ---- AC16: the job record ----------------------------------------------------------------------------------
test("AC16 a write's job record is stored before the upload, lists its backup, and is cleared at the end", async () => {
  const { engine, storage, pedal } = await makeEngine();
  let during = null;
  pedal.before.write_slot = async () => { during = await storage.store.get_job(); };
  await engine.submit("connect");
  const res = await writeSlot(engine, pedal, 5);
  assert.equal(during.kind, "write");
  assert.deepEqual(during.slots, [5]);
  assert.equal(during.backups.length, 1);
  assert.equal(during.backups[0].slot, 5);
  assert.match(during.backups[0].id, /^\d{8}-\d{6}-\d{6}-web\/slot-05$/);
  assert.equal(await storage.store.get_job(), undefined, "cleared when the job ends");
  assert.equal(res.code, 0);
});

test("AC16 job-record-failed: the first job-record write failing refuses the job; nothing is sent", async () => {
  const { engine, storage, pedal } = await makeEngine();
  storage.store.put_job = async () => { throw new StoreError("AbortError: aborted"); };
  await engine.submit("connect");
  await assert.rejects(writeSlot(engine, pedal, 5), (e) => e.kind === "op" && e.message === TEXT.job_record_failed("AbortError: aborted"));
  assert.deepEqual(pedal.writes, []);
});

test("AC16 a page closed mid-write leaves the record; the next load shows it", async () => {
  const idb = newIdb(), pedal = new FakePedal();
  const a = await makeEngine({ idb, pedal });
  await a.engine.submit("connect");
  pedal.before.write_slot = () => new Promise(() => {});  // the page closes during the upload
  void writeSlot(a.engine, pedal, 7);
  for (let i = 0; i < 200 && !pedal.log.includes("write_slot 7"); i++) await new Promise((r) => setTimeout(r, 2));
  const b = await makeEngine({ idb, pedal: new FakePedal() });
  const j = b.engine._state_msg().job_interrupted;
  assert.equal(j.kind, "write");
  assert.deepEqual(j.slots, [7]);
  assert.equal(j.message, "A write to patch(es) 08 was interrupted when the page closed; its outcome is uncertain.");
  assert.equal(j.backups.length, 1);
  await b.engine.submit("job_dismiss");
  assert.equal(b.engine._state_msg().job_interrupted, null);
  assert.equal(await b.storage.store.get_job(), undefined);
});

test("AC16 a full restore's record lists each slot reached and its backup, and the full backup", async () => {
  const { engine, storage, pedal } = await makeEngine();
  await engine.submit("connect");
  const { dir } = await engine.submit("backup");
  for (const s of [3, 4, 6]) pedal.slots[s] = renamed(pedal.slots[s], `Changed ${s}`);
  const list = await engine.submit("list_backups");
  const full = list.full[0];
  const plan = await engine.submit("plan_restore", { backup_id: full.id });
  assert.equal(plan.plan.length, 3);
  const seen = [];
  pedal.before.write_slot = async () => { seen.push(structuredClone(await storage.store.get_job())); };
  const r = await engine.submit("run_restore", { plan_id: plan.plan_id });
  assert.equal(r.code, 0, r.message);
  assert.deepEqual(seen.map((j) => j.slots), [[3], [3, 4], [3, 4, 6]]);
  assert.deepEqual(seen[1].backups.map((b) => b.slot), [3, 4]);
  assert.equal(new Set(seen[2].backups.map((b) => b.id.split("/")[0])).size, 1, "one pre-write backup record for the restore");
  assert.equal(seen[0].full_backup, dir);
  assert.equal(seen[0].kind, "restore");
});

test("AC16 a per-slot record update failing mid-restore stops it as a failed backup does", async () => {
  const { engine, storage, pedal } = await makeEngine();
  await engine.submit("connect");
  await engine.submit("backup");
  for (const s of [3, 4]) pedal.slots[s] = renamed(pedal.slots[s], `Changed ${s}`);
  const full = (await engine.submit("list_backups")).full[0];
  const plan = await engine.submit("plan_restore", { backup_id: full.id });
  const real = storage.store.put_job.bind(storage.store);
  let n = 0;
  storage.store.put_job = async (j) => { if (++n === 2) throw new StoreError("UnknownError: gone"); return real(j); };
  const r = await engine.submit("run_restore", { plan_id: plan.plan_id });
  assert.match(r.message, /^Stopped at slot 05 \(completed: 04\): OSError: \[Errno 5\] UnknownError: gone/);
  assert.deepEqual(pedal.writes, [3]);
});

test("AC16 a switch-away write's record holds the safety copy before the select, then the pre-write backup", async () => {
  const { engine, storage, pedal } = await makeEngine();
  await engine.submit("connect");
  const snaps = [];
  pedal.before.select = async () => { snaps.push(structuredClone(await storage.store.get_job())); };
  pedal.before.write_slot = async () => { snaps.push(structuredClone(await storage.store.get_job())); };
  const s = await engine.submit("editor_open", { slot: 0 });
  const plan = await engine.submit("editor_plan", { session: s.session, version: s.version, target: 0, name: "Away", effects: (s.draft ?? s).effects });
  const res = await engine.submit("run_switch_write", { plan_id: plan.plan_id });
  assert.equal(res.code, 0, res.message);
  assert.equal(snaps[0].kind, "switch_write");
  assert.match(snaps[0].preswitch, /^pre-switch-\d{8}-\d{6}-\d{6}-web\/slot-00$/);
  assert.deepEqual(snaps[0].backups, []);
  assert.equal(snaps[1].backups.length, 1);
  assert.equal(await storage.store.get_job(), undefined);
});

// ---- AC10: deleting backups ---------------------------------------------------------------------------------
test("AC10 delete: a backup a kept record points to names what is lost; confirm deletes it and its records", async () => {
  const { engine, storage, pedal } = await makeEngine();
  await engine.submit("connect");
  const res = await writeSlot(engine, pedal, 5);
  const id = storage.fs.folderOf(engine._known_files.get(res.backup_file_id));
  const ask = await engine.submit("backup_delete", { id });
  assert.deepEqual(ask, { confirm: true, lost: ["Restore previous contents for patch 06"] });
  assert.equal((await engine.submit("backups_list")).backups.length, 1, "Cancel keeps it");
  const done = await engine.submit("backup_delete", { id, confirmed: true });
  assert.equal(done.deleted, id);
  assert.equal((await engine.submit("backups_list")).backups.length, 0);
  assert.deepEqual(await storage.store.all_records(), []);
  assert.equal(engine._records.size, 0);
});

test("AC10 delete: a backup used by the running job is refused", async () => {
  const { engine, storage, pedal } = await makeEngine();
  await engine.submit("connect");
  let id = null, refusal = null;
  pedal.before.write_slot = async () => {
    id = (await storage.store.get_job()).backups[0].id.split("/")[0];
    refusal = await engine.submit("backup_delete", { id, confirmed: true }).then(() => null, (e) => e);
  };
  await writeSlot(engine, pedal, 5);
  assert.ok(id);
  assert.equal(refusal?.message, TEXT.in_use);
  assert.equal((await engine.submit("backups_list")).backups.length, 1);
});

test("AC10 delete: an interrupted job's full backup names 'Run the restore again'", async () => {
  const idb = newIdb();
  const a = await makeEngine({ idb });
  await a.engine.submit("connect");
  const { dir } = await a.engine.submit("backup");
  await a.storage.store.put_job({ id: "current", kind: "restore", slots: [3], backups: [], preswitch: null, full_backup: dir, started: 1 });
  const b = await makeEngine({ idb });
  const ask = await b.engine.submit("backup_delete", { id: dir });
  assert.deepEqual(ask, { confirm: true, lost: [TEXT.lose_rerun] });
});

// ---- AC10: what the owner sees ----------------------------------------------------------------------------
test("AC10 last backup: the newest `created` among full backups this browser took", async () => {
  const idb = newIdb();
  const a = await makeEngine({ idb });
  await a.engine.submit("connect");
  assert.equal(a.engine._state_msg().last_backup, null);
  await a.engine.submit("backup");
  const lb = a.engine._state_msg().last_backup;
  assert.match(lb, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  const list = await a.engine.submit("backups_list");
  assert.equal(list.backups[0].kind, "full");
  assert.equal(list.backups[0].tag, "signed by this install");
  assert.equal(list.backups[0].slots.length, 100);
  const b = await makeEngine({ idb });
  await b.engine.submit("connect");
  assert.equal(b.engine._state_msg().last_backup, lb, "kept across a reload");
});

test("AC10/AC16 an interrupted full backup stays 'partial' (Incomplete) and doesn't count as a full backup", async () => {
  const { engine, storage, pedal } = await makeEngine();
  await engine.submit("connect");
  const real = pedal.read_slot.bind(pedal);
  pedal.read_slot = async (s) => { if (s === 40) throw new (await import("../web/engine/transport.js")).ProtocolError("no reply"); return real(s); };
  await assert.rejects(engine.submit("backup"));
  const list = await engine.submit("backups_list");
  assert.equal(list.backups.length, 1);
  assert.equal(list.backups[0].kind, "partial");
  assert.equal(list.backups[0].slots.length, 40);
  assert.equal(engine._state_msg().last_backup, null);
  void storage;
});

// ---- design ADR-H6 (release R0): backups know their device; hxone- folders are not Zoom backups ---------------
const enc = new TextEncoder();
const HX = "hxone-20261220-101010";
const hxMeta = (taken) => enc.encode(JSON.stringify({ v: 1, device: "hxone", kind: "safety", firmware: null, source: "pedal",
  slots: [5], globals: false, taken, invalid: {}, mac: null }));
// an HX One folder that also holds Zoom-looking files, so only the device filter keeps it out
const hxFiles = (pedal) => [["meta.json", hxMeta("2026-12-20T09:08:07")], ["slot-005.body", new Uint8Array(1440)], ["slot-05.bin", pedal.slots[5]]];

test("ADR-H6 backup records: device from the folder name; an hxone- folder's taken time is meta.json `taken`", () => {
  assert.equal(deviceOf("hxone-x"), "hxone");
  for (const id of ["full-20261219-150203", "pre-switch-20261219-150203-000001", "20261219-150203-000001-web", "my hxone-x"]) assert.equal(deviceOf(id), "ms50g", id);
  const files = [["meta.json", hxMeta("2026-12-20T09:08:07")]];
  assert.equal(takenOf("hxone-20990101-000000", files, 5), new Date(2026, 11, 20, 9, 8, 7).getTime(), "meta.json, not the folder name");
  assert.equal(takenOf("hxone-20990101-000000", [], 5), 5, "no meta.json: when it was stored, never the folder name");
  assert.equal(takenOf("hxone-20990101-000000", [["meta.json", enc.encode("{")]], 5), 5);
  assert.equal(takenOf("full-20261219-150203", files, 5), new Date(2026, 11, 19, 15, 2, 3).getTime(), "Zoom folders are unchanged");
  assert.equal(backupRecord(HX, files, { now: 5 }).device, "hxone");
  assert.equal(backupRecord("20261219-150203-000001-web", [["slot-05.bin", new Uint8Array(3)]], { now: 5 }).device, "ms50g");
});

test("ADR-H6: an hxone-x folder isn't listed, planned or exported by the Zoom engine, also after a reload", async () => {
  const idb = newIdb(), pedal = new FakePedal();
  const a = await makeEngine({ idb, pedal });
  await a.storage.fs.add_imported([backupRecord(HX, hxFiles(pedal), { created_in_this_browser: false })]);
  await a.engine.submit("connect");
  const { dir } = await a.engine.submit("backup");
  for (const { engine, storage } of [a, await makeEngine({ idb, pedal })]) {
    assert.equal(storage.fs.headers.get(HX).device, "hxone", "the header carries the device");
    assert.equal(storage.fs.headers.get(dir).device, "ms50g");
    const list = await engine.submit("backups_list");
    assert.deepEqual(list.backups.map((b) => [b.id, b.device]), [[dir, "ms50g"]], "the drawer's list has only the MS-50G+ backup");
    await engine.submit("connect");
    const scan = await engine.submit("list_backups");
    assert.ok(!scan.files.some((f) => f.path.startsWith(`${HX}/`)), "no plan can pick a file from it");
    assert.ok(!scan.full.some((f) => f.dir === HX));
    await assert.rejects(engine.submit("backup_export", { id: HX }), (e) => e instanceof CommandError && e.message === "That backup is no longer there; refresh the list.");
    await assert.rejects(engine.submit("backup_delete", { id: HX, confirmed: true }), (e) => e instanceof CommandError && e.message === "That backup is no longer there; refresh the list.");
    const zips = await engine.submit("backup_export_all");
    const { entries } = await readZip(new Uint8Array(await zips[0].blob.arrayBuffer()));
    assert.deepEqual([...new Set(entries.map((e) => e.folder))], [dir], "export all leaves it out");
    assert.equal(engine._state_msg().last_backup !== null, true);
    assert.ok(storage.fs.headers.has(HX), "kept in the store, untouched");
  }
});

test("ADR-H6: export all with only an hxone- folder stored has nothing to export", async () => {
  const pedal = new FakePedal();
  const { engine, storage } = await makeEngine({ pedal });
  await storage.fs.add_imported([backupRecord(HX, hxFiles(pedal), { created_in_this_browser: false })]);
  assert.deepEqual((await engine.submit("backups_list")).backups, []);
  await assert.rejects(engine.submit("backup_export_all"), (e) => e instanceof CommandError && e.message === TEXT.empty);
});

test("ADR-H6: a zip holding an hxone-… folder is refused and nothing is stored", async () => {
  const pedal = new FakePedal();
  const { engine, storage } = await makeEngine({ pedal });
  const only = writeZip([[`${HX}/HX One.hx1b`, new Uint8Array(64)], ...hxFiles(pedal).map(([n, b]) => [`${HX}/${n}`, b])]);
  const mixed = writeZip([["20261219-150203-000001-web/slot-05.bin", pedal.slots[5]], ...hxFiles(pedal).map(([n, b]) => [`${HX}/${n}`, b])]);
  for (const zip of [only, mixed]) {
    await assert.rejects(engine.submit("backup_import", { file: zip, name: "x.zip" }),
      (e) => e instanceof CommandError && e.kind === "usage" && e.message === "HX One backups are imported as .hx1b files.");
  }
  assert.equal(TEXT.hxone_import, "HX One backups are imported as .hx1b files.");
  assert.deepEqual([...storage.fs.headers.keys()], []);
  assert.deepEqual(await storage.store.all_backups(), []);
});

test("AC16: deleting an interrupted write's backup names the patch as the pedal numbers it", () => {
  const job = { backups: [{ slot: 5, id: "write-1/slot-05.bin" }], slots: [5], preswitch: "switch-1/slot-05.bin", full_backup: null };
  assert.deepEqual(jobUses(job, "write-1"), [TEXT.lose_restore("06")]);
  assert.deepEqual(jobUses(job, "switch-1"), [TEXT.lose_restore("06")]);
});

test("a patch switched to while it is written: the outcome is uncertain, as AUTO SAVE may store the old one", async () => {
  const { engine, pedal } = await makeEngine();
  await engine.submit("connect");
  const old = pedal.slots[5];
  pedal.before.write_slot = () => { pedal.current = 5; };
  pedal.current_patch = async () => (pedal.current === 5 ? old : pedal.slots[pedal.current]);  // it still plays the old one
  const res = await writeSlot(engine, pedal, 5);
  assert.equal(res.code, 5);
  assert.match(res.message, /switched to it during the write/);
});

test("AC12: a second tab's engine never opens the pedal", async () => {
  let opened = 0;
  const engine = createEngine({ factory: () => { opened += 1; return new FakePedal(); }, backup_root: "/b", holder: false,
    sleep: async () => {}, clock: () => 0, out: () => {}, push: () => {}, midi_ports: () => [] });
  await assert.rejects(engine.submit("connect"), (e) => e.kind === "busy");
  await assert.rejects(engine.submit("select", { slot: 1 }), (e) => e.kind === "busy");
  assert.equal(opened, 0);
});
