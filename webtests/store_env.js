// The browser engine on fake-indexeddb and a fake pedal, for the store tests (webtests only).
import { IDBFactory } from "fake-indexeddb";
import { openBrowserStorage } from "../web/engine/store.js";
import { createEngine } from "../web/engine/engine.js";
import { FakePedal } from "./fake_pedal.js";
import { Patch } from "../web/core/patch.js";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";

const EFFECTS_TABLE = JSON.parse(readFileSync(`${ROOT}src/sweetspot/data/effects_ms50gp.json`, "utf8"));

export const newIdb = () => new IDBFactory();

export async function makeEngine({ idb = newIdb(), pedal = new FakePedal(), name = "sweetspot", storage = null, wrap = null } = {}) {
  storage ??= await openBrowserStorage({ idb, name });
  if (wrap) wrap(storage);
  const pushes = [];
  const engine = createEngine({ factory: () => pedal, backup_root: storage.root, storage, sleep: async () => {},
    clock: () => performance.now() / 1000, out: () => {}, push: (m) => pushes.push(m), midi_ports: () => [], effects_table: EFFECTS_TABLE });
  await engine.load();
  return { engine, storage, pedal, idb, pushes };
}

export const b64 = (u8) => Buffer.from(u8).toString("base64");
export const renamed = (raw, name) => new Patch(raw).renamed(name).raw;

// a write of a renamed copy of slot `src` into `slot`, through plan_write / run_write
export async function writeSlot(engine, pedal, slot, name = "Test Write", src = 1) {
  const plan = await engine.submit("plan_write", { slot, upload_b64: b64(renamed(pedal.slots[src], name)) });
  return engine.submit("run_write", { plan_id: plan.plan_id });
}

// raw IndexedDB helpers for setting up and inspecting a database from outside the app
export function rawOpen(idb, name, version, upgrade = () => {}) {
  return new Promise((resolve, reject) => {
    const r = version === undefined ? idb.open(name) : idb.open(name, version);
    r.onupgradeneeded = () => upgrade(r.result, r.transaction);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export function rawAll(db, store) {
  return new Promise((resolve, reject) => {
    const r = db.transaction(store).objectStore(store).getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export function rawPut(db, store, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
