// IndexedDB storage for the browser app (design ADR-B6, "Store hooks in the ported sequences"; spec AC10,
// AC11, AC15, AC16).
//
//   openStore({idb, name})   the database DB_NAME, opened without a version (whatever version exists).
//                            Missing object stores or indexes are added by reopening with version + 1
//                            (additive only); a newer store is used as it is; an object store or index
//                            with the wrong key path is refused, and nothing is changed. The result is a
//                            Store whose `status` is "ok", "none" (IndexedDB can't be opened),
//                            "incompatible" or "updated" (another tab upgraded it). Only "ok" stores.
//   StoreFS                  the engine's path-based file tree (a MemFS) written through to the store:
//                            each folder under the backup root is one `backups` record. commit(path)
//                            resolves only on the transaction's `complete`, so ops._durable_write returns
//                            only once the backup is stored (the counterpart of Python's fsync).
//   JobRecorder              the AC16 job record (`jobs`, key "current").
//   openBrowserStorage()     the store, the tree, trust.js and ops.js's deps, wired together.
//
// Every write transaction asks for {durability: "strict"} and resolves only on `complete`; `error` or
// `abort` rejects with StoreError, an OSError, so the ported code handles it exactly where Python handles
// OSError (design "Failure modes"). New backups are written with `add`, so nothing is silently replaced.

import { MemFS, OSError, join, normpath, relative_to } from "./memfs.js";
import { OpError } from "../core/validate.js";
import { num } from "../core/patch.js";
import { Trust } from "./trust.js";

export const DB_NAME = "sweetspot";

// The object stores and indexes this version needs (ADR-B6). A newer version may add to these, never
// remove or rename them.
export const SCHEMA = {
  backups: { keyPath: "id", indexes: { taken: { keyPath: "taken", unique: false } } },
  records: { keyPath: ["backup_id", "slot"], indexes: {} },
  jobs: { keyPath: "id", indexes: {} },
  meta: { keyPath: "key", indexes: {} },
  hxone_models: { keyPath: "key", indexes: {} },  // the HX One's learned model pairs (docs/hxone ADR-H8)
};

// Texts the spec and design give verbatim (spec AC10, AC11, AC16; design "Store hooks")
export const TEXT = {
  none: "This browser won't let Sweetspot store backups, so writes are off. Allow site data for this page to enable them.",
  incompatible: "This browser's Sweetspot data has an unexpected shape. Nothing was changed; export what you can and report it.",
  updated: "Sweetspot was updated in another tab. Reload this page.",
  waiting: "Waiting for the other Sweetspot tab to finish",
  empty: "No backups in this browser yet. Exported backups can be imported.",
  only_here: "Backups live only in this browser. Export the ones you want to keep.",
  reimport: "Re-imports are trusted only while this browser keeps its backups.",
  in_use: "This backup is in use by the running job.",
  not_backup: "This zip isn't a Sweetspot backup.",
  already: "Already stored",
  job_record_failed: (e) => `Couldn't record the job before starting (${e}); nothing was changed.`,
  record_not_stored: (e) => `The write is verified, but this browser couldn't keep its record (${e}); 'Restore previous contents' after a reload may not be offered.`,
  interrupted: (slots) => `A write to patch(es) ${slots} was interrupted when the page closed; its outcome is uncertain.`,
  lose_restore: (nn) => `Restore previous contents for patch ${nn}`,
  lose_rerun: "Run the restore again",
  hxone_import: "HX One backups are imported as .hx1b files.",
};

// A failed store operation, handled where Python handles OSError (design "Failure modes"). The IndexedDB
// error text is the strerror; the filename is the backup file being stored, if any.
export class StoreError extends OSError {
  constructor(strerror, filename = null) {
    super(5, strerror, filename);
    this.name = "StoreError"; this.pyname = "OSError";
  }
}
const errText = (e) => (e?.name && e?.message ? `${e.name}: ${e.message}` : String(e?.message ?? e ?? "unknown error"));
export const toStoreError = (e, filename = null) => (e instanceof StoreError ? e : new StoreError(errText(e), filename));

// ---- opening ---------------------------------------------------------------------------------------------
const req2p = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const sameKeyPath = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// what this version needs that `db` lacks, and whether anything it needs has the wrong shape
function inspect(db) {
  const missing = [];
  let incompatible = null;
  const present = Object.keys(SCHEMA).filter((n) => db.objectStoreNames.contains(n));
  for (const n of Object.keys(SCHEMA)) if (!present.includes(n)) missing.push({ store: n });
  if (present.length) {
    const tx = db.transaction(present, "readonly");
    for (const n of present) {
      const os = tx.objectStore(n), want = SCHEMA[n];
      if (!sameKeyPath(os.keyPath, want.keyPath)) { incompatible ??= `${n}: key path ${JSON.stringify(os.keyPath)}`; continue; }
      for (const [iname, spec] of Object.entries(want.indexes)) {
        if (!os.indexNames.contains(iname)) { missing.push({ store: n, index: iname }); continue; }
        const ix = os.index(iname);
        if (!sameKeyPath(ix.keyPath, spec.keyPath) || ix.unique !== spec.unique) incompatible ??= `${n}.${iname}: index ${JSON.stringify(ix.keyPath)}`;
      }
    }
  }
  return { missing, incompatible };
}

// adds what is missing; never changes or deletes what exists
function upgrade(db, tx) {
  for (const [n, spec] of Object.entries(SCHEMA)) {
    const os = db.objectStoreNames.contains(n) ? tx.objectStore(n) : db.createObjectStore(n, { keyPath: spec.keyPath });
    if (!sameKeyPath(os.keyPath, spec.keyPath)) continue;  // refused after opening; left untouched
    for (const [iname, ix] of Object.entries(spec.indexes)) {
      if (!os.indexNames.contains(iname)) os.createIndex(iname, ix.keyPath, { unique: ix.unique });
    }
  }
}

function openDb(idb, name, version, onblocked) {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? idb.open(name) : idb.open(name, version);
    req.onupgradeneeded = () => {
      // a brand-new database (no version given) or our additive upgrade; inspect() refuses an
      // incompatible shape before an upgrade is ever asked for
      upgrade(req.result, req.transaction);
    };
    req.onblocked = () => onblocked();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function openStore({ idb = globalThis.indexedDB, name = DB_NAME, onchange = () => {} } = {}) {
  const store = new Store(null, "none", onchange);
  if (!idb) { store.reason = "IndexedDB is not available"; return store; }
  try {
    for (let attempt = 0; ; attempt++) {
      let db = await openDb(idb, name, undefined, () => store._blocked());
      const { missing, incompatible } = inspect(db);
      if (incompatible) {
        db.close();
        store.status = "incompatible"; store.reason = incompatible;
        return store;
      }
      if (missing.length) {
        const v = db.version + 1;
        db.close();
        try {
          db = await openDb(idb, name, v, () => store._blocked());
        } catch (e) {
          // another tab upgraded first: open what exists now and check again (ADR-B6)
          if (e?.name === "VersionError" && attempt < 5) continue;
          throw e;
        }
        const again = inspect(db);
        if (again.incompatible || again.missing.length) {
          db.close();
          store.status = "incompatible"; store.reason = again.incompatible ?? "upgrade incomplete";
          return store;
        }
      }
      store._attach(db);
      return store;
    }
  } catch (e) {
    store.status = "none"; store.reason = errText(e);
    return store;
  }
}

// ---- the store -------------------------------------------------------------------------------------------
export class Store {
  constructor(db, status, onchange = () => {}) {
    this.db = db; this.status = status; this.reason = null;
    this.onchange = onchange;
    this.durability = null;   // "strict" once a transaction confirmed it; "default" if the browser ignored it
    this._busy = 0;           // pedal jobs holding the store (a versionchange close waits for them)
    this._close_pending = false;
  }

  _attach(db) {
    this.db = db; this.status = "ok";
    db.onversionchange = () => {
      if (this._busy) this._close_pending = true;  // ADR-B6: close only when the running job ends
      else this._closeUpdated();
    };
  }

  _blocked() { this.waiting = true; try { this.onchange("waiting"); } catch { /* a listener */ } }

  _closeUpdated() {
    try { this.db?.close(); } catch { /* already closed */ }
    this.status = "updated"; this._close_pending = false;
    try { this.onchange("updated"); } catch { /* a listener */ }
  }

  // run a pedal job that may store backups: a versionchange waits for it (ADR-B6)
  async hold(fn) {
    this._busy++;
    try {
      return await fn();
    } finally {
      this._busy--;
      if (!this._busy && this._close_pending) this._closeUpdated();
    }
  }

  // store.ready(): the store is open and compatible (ops.key_ready / backup_ready, design "Store hooks")
  ready() {
    if (this.status !== "ok") throw new OpError(typeof TEXT[this.status] === "string" ? TEXT[this.status] : TEXT.none);
  }

  // one transaction; resolves with fn's value on `complete`, rejects on `error` or `abort`
  _tx(names, mode, fn, filename = null) {
    return new Promise((resolve, reject) => {
      if (this.status !== "ok") { reject(new StoreError(TEXT[this.status] ?? TEXT.none, filename)); return; }
      let tx;
      try {
        if (mode === "readwrite") {
          try {
            tx = this.db.transaction(names, mode, { durability: "strict" });
          } catch (e) {
            if (!(e instanceof TypeError)) throw e;
            tx = this.db.transaction(names, mode);  // an older browser without the options argument
          }
          this.durability = tx.durability === "strict" ? "strict" : "default";
        } else {
          tx = this.db.transaction(names, mode);
        }
      } catch (e) {
        reject(toStoreError(e, filename));
        return;
      }
      const out = { value: undefined };
      let failed = false;
      const fail = (e) => { if (!failed) { failed = true; reject(toStoreError(e ?? new Error("transaction aborted"), filename)); } };
      tx.oncomplete = () => { if (!failed) resolve(out.value); };
      tx.onerror = (ev) => fail(ev?.target?.error ?? tx.error);
      tx.onabort = () => fail(tx.error);
      try {
        fn(tx, out);
      } catch (e) {
        fail(e);
        try { tx.abort(); } catch { /* already finished */ }
      }
    });
  }

  _get(storeName, key) {
    return this._tx([storeName], "readonly", (tx, out) => {
      const r = tx.objectStore(storeName).get(key);
      r.onsuccess = () => { out.value = r.result; };
    });
  }

  _all(storeName) {
    return this._tx([storeName], "readonly", (tx, out) => {
      const r = tx.objectStore(storeName).getAll();
      r.onsuccess = () => { out.value = r.result; };
    });
  }

  _write(storeName, method, value, filename = null) {
    return this._tx([storeName], "readwrite", (tx) => { tx.objectStore(storeName)[method](value); }, filename);
  }

  // a put that keeps the fields of the stored row this version doesn't know (spec AC10: a newer store's
  // fields are left untouched), read and written in one transaction
  _merge(storeName, value) {
    return this._tx([storeName], "readwrite", (tx) => {
      const os = tx.objectStore(storeName), key = os.keyPath;
      const r = os.get(Array.isArray(key) ? key.map((k) => value[k]) : value[key]);
      r.onsuccess = () => { os.put(r.result ? { ...r.result, ...value } : value); };
    });
  }

  // meta: last_result, refusals_total, hmac_key, port_choice
  async get_meta(key) { return (await this._get("meta", key))?.value; }
  put_meta(key, value) { return this._merge("meta", { key, value }); }
  add_meta(key, value) { return this._write("meta", "add", { key, value }); }

  // AC15: the refusal count, read and increased in one transaction
  bump_refusals() {
    return this._tx(["meta"], "readwrite", (tx, out) => {
      const os = tx.objectStore("meta"), r = os.get("refusals_total");
      r.onsuccess = () => {
        out.value = (Number.isInteger(r.result?.value) ? r.result.value : 0) + 1;
        os.put({ ...(r.result ?? {}), key: "refusals_total", value: out.value });
      };
    });
  }

  // the HX One's learned model pairs (docs/hxone ADR-H8): {key: "learned", value: {v: 1, pairs, pair_variants}}
  async get_hx(key) { return (await this._get("hxone_models", key))?.value; }
  put_hx(key, value) { return this._write("hxone_models", "put", { key, value }); }

  // backups
  all_backups() { return this._all("backups"); }
  get_backup(id) { return this._get("backups", id); }
  add_backup(rec, filename = null) { return this._write("backups", "add", rec, filename); }
  put_backup(rec, filename = null) { return this._write("backups", "put", rec, filename); }
  add_backups(recs) {
    return this._tx(["backups"], "readwrite", (tx) => { for (const r of recs) tx.objectStore("backups").add(r); });
  }

  // a backup and the write records that point to it, in one transaction
  delete_backup(id) {
    return this._tx(["backups", "records"], "readwrite", (tx) => {
      tx.objectStore("backups").delete(id);
      const c = tx.objectStore("records").openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        if (cur.value.backup_id === id) cur.delete();
        cur.continue();
      };
    });
  }

  // write records (AC11)
  all_records() { return this._all("records"); }
  put_record(rec) { return this._merge("records", rec); }

  // the AC16 job record
  get_job() { return this._get("jobs", "current"); }
  put_job(job) { return this._write("jobs", "put", job); }
  clear_job() { return this._write("jobs", "delete", "current"); }

  // AC16 ("B4 as built"): a record left by a closed page moves to its own key, interrupted-<started>, in one
  // transaction, so a later job (the banner's own actions included) can't overwrite it
  keep_interrupted() {
    return this._tx(["jobs"], "readwrite", (tx) => {
      const os = tx.objectStore("jobs"), r = os.get("current");
      r.onsuccess = () => {
        if (!r.result) return;
        os.put({ ...r.result, id: `interrupted-${r.result.started}` });
        os.delete("current");
      };
    });
  }
  async interrupted_jobs() { return (await this._all("jobs")).filter((j) => typeof j.id === "string" && j.id.startsWith("interrupted-")); }
  clear_interrupted(id) { return this._write("jobs", "delete", id); }

  close() { try { this.db?.close(); } catch { /* already closed */ } }
}

// ---- backup records ----------------------------------------------------------------------------------------
const pad = (n, w = 2) => String(n).padStart(w, "0");

// a folder name's timestamp (%Y%m%d-%H%M%S[-%f], with an optional pre-switch- or full- prefix), read as
// local time (spec AC10); null if it has none
export function folderTime(name) {
  const m = /^(?:pre-switch-|full-)?(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(\d{6}))?(?:-|$)/.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number), us = m[7] ? Number(m[7]) : 0;
  const t = new Date(y, mo - 1, d, h, mi, s, Math.floor(us / 1000)).getTime();
  return Number.isFinite(t) ? t : null;
}

// a manifest's `created`, in datetime.isoformat() style and its variants (no zone: local time); null if unreadable
export function isoTime(s) {
  if (typeof s !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(s.trim());
  if (!m) return null;
  const [y, mo, d] = [m[1], m[2], m[3]].map(Number);
  const h = Number(m[4] ?? 0), mi = Number(m[5] ?? 0), sec = Number(m[6] ?? 0), ms = Math.floor(Number((m[7] ?? "0").padEnd(6, "0")) / 1000);
  let t;
  if (m[8] === undefined) t = new Date(y, mo - 1, d, h, mi, sec, ms).getTime();
  else {
    t = Date.UTC(y, mo - 1, d, h, mi, sec, ms);
    if (m[8] !== "Z") {
      const z = /^([+-])(\d{2}):?(\d{2})?$/.exec(m[8]);
      t -= (z[1] === "-" ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3] ?? 0)) * 60000;
    }
  }
  return Number.isFinite(t) ? t : null;
}

// datetime.fromtimestamp(t).isoformat(timespec="minutes"), local time
export const isoMinutes = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };

const MANIFEST = "manifest.json";

function manifestCreated(files) {
  const m = files.find(([n]) => n === MANIFEST);
  if (!m) return null;
  try {
    const j = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(m[1]));
    return j && typeof j === "object" && !Array.isArray(j) ? isoTime(j.created) : null;
  } catch {
    return null;
  }
}

// a record's kind from its content; a stored kind other than "partial" is kept (an imported folder's)
export function kindOf(id, files, prior = null) {
  if (files.some(([n]) => n === MANIFEST)) return "full";
  if (prior && prior !== "partial" && prior !== "full") return prior;
  if (id.startsWith("pre-switch-")) return "preswitch";
  if (id.startsWith("full-")) return "partial";  // an interrupted full backup (spec AC16, "Incomplete")
  return "prewrite";
}

// the device a backup belongs to, from its folder name (design ADR-H6): "hxone-…" is the HX One's, anything else the MS-50G+'s
export const deviceOf = (id) => (typeof id === "string" && id.startsWith("hxone-") ? "hxone" : "ms50g");

// an HX One backup's meta.json `taken` (ISO 8601 local, design ADR-H6); null if unreadable
function metaTaken(files) {
  const m = files.find(([n]) => n === "meta.json");
  if (!m) return null;
  try {
    const j = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(m[1]));
    return j && typeof j === "object" && !Array.isArray(j) ? isoTime(j.taken) : null;
  } catch {
    return null;
  }
}

// the backup's taken time: the manifest's `created`, else the folder's timestamp, else when it was stored.
// An HX One backup's is its meta.json `taken`, else when it was stored (its folder name isn't read).
export const takenOf = (id, files, stored_at) => deviceOf(id) === "hxone" ? (metaTaken(files) ?? stored_at)
  : (manifestCreated(files) ?? folderTime(id) ?? stored_at);

// A newer version's extra fields on a stored record are kept (spec AC10: left untouched).
export function backupRecord(id, files, { prior = null, created_in_this_browser = true, now = Date.now() } = {}) {
  const stored_at = prior?.stored_at ?? now;
  const { slots: _computed, ...extra } = prior ?? {};
  return {
    ...extra, id, device: deviceOf(id), kind: kindOf(id, files, prior?.kind ?? null), taken: takenOf(id, files, stored_at),
    created_in_this_browser: prior ? prior.created_in_this_browser : created_in_this_browser,
    stored_at, files, size: files.reduce((s, [, b]) => s + b.length, 0),
  };
}
// a stored record from before R0 has no `device`: the folder name decides (design ADR-H6)
const headerOf = (rec) => { const { files, ...h } = rec; return { ...h, device: deviceOf(rec.id), slots: slotsOf(files) }; };
export const slotsOf = (files) => files.map(([n]) => /^slot-(\d{2})\.bin$/.exec(n)).filter(Boolean).map((m) => Number(m[1]));

// ---- the engine's file tree, written through to the store ----------------------------------------------------
export class StoreFS extends MemFS {
  constructor({ store, root = "/backups", clock = () => Date.now() / 1000, now = () => Date.now() } = {}) {
    super({ clock });
    this.store = store; this.root = normpath(root); this.now = now;
    this.headers = new Map();   // backup id -> its record without the files (stored ones only)
    this._prev = new Map();     // path -> the node a write replaced (null: new), for a failed commit
    this.mkdir(this.root, { parents: true, exist_ok: true });
  }

  // the stored backups, read into the tree (on load)
  async hydrate() {
    if (this.store?.status !== "ok") return this;
    for (const rec of await this.store.all_backups()) this._put_folder(rec);
    return this;
  }

  _put_folder(rec) {
    const dir = join(this.root, rec.id), t = rec.taken / 1000;
    this.mkdir(dir, { exist_ok: true });
    for (const [n, b] of rec.files) {
      super.write(join(dir, n), b);
      this.nodes.get(join(dir, n)).mtime = t;
    }
    this.nodes.get(dir).mtime = t;
    this.headers.set(rec.id, headerOf(rec));
  }

  write(p, data, opts = {}) {
    const n = this.resolve(p), old = this.nodes.get(n);
    super.write(p, data, opts);
    this._prev.set(n, old?.type === "file" ? old : null);
  }

  // the backup folder a file belongs to: <root>/<id>/<file>, else null
  folderOf(path) {
    let rel;
    try {
      rel = relative_to(this.resolve(path), this.root);
    } catch {
      return null;
    }
    const parts = rel.split("/");
    return parts.length === 2 ? parts[0] : null;
  }

  files(id) {
    const dir = join(this.root, id);
    return this.list(dir).filter((n) => this.is_file(join(dir, n))).map((n) => [n, this.read(join(dir, n))]);
  }

  // ops._durable_write's durability: store the file's backup record and wait for `complete`. The first
  // file of a new backup is an `add`; later files `put` that record only. On failure the tree is put back
  // as it was, and StoreError (an OSError) is raised.
  async commit(path) {
    const n = this.resolve(path), id = this.folderOf(n), prior = id === null ? null : (this.headers.get(id) ?? null);
    try {
      if (id === null) throw new StoreError("not inside a backup folder", path);
      if (this.store?.status !== "ok") throw new StoreError(TEXT[this.store?.status] ?? TEXT.none, path);
      const rec = backupRecord(id, this.files(id), { prior, now: this.now() });
      if (prior === null) await this.store.add_backup(rec, path);
      else await this.store.put_backup(rec, path);
      this.headers.set(id, headerOf(rec));
      this._prev.delete(n);
    } catch (e) {
      this._rollback(n, id, prior);
      throw toStoreError(e, path);
    }
  }

  _rollback(n, id, prior) {
    if (this._prev.has(n)) {
      const old = this._prev.get(n);
      if (old) this.nodes.set(n, old); else this.nodes.delete(n);
      this._prev.delete(n);
    }
    if (id !== null && prior === null) {
      const dir = join(this.root, id);
      if (this.exists(dir) && !this.list(dir).length) this.rmtree(dir);
    }
  }

  // new backups from an import, in one transaction
  async add_imported(recs) {
    await this.store.add_backups(recs);
    for (const r of recs) this._put_folder(r);
  }

  async delete_backup(id) {
    await this.store.delete_backup(id);
    this.rmtree(join(this.root, id));
    this.headers.delete(id);
  }

  // spec AC10: the newest `created` among the full backups this browser took (imports don't count)
  last_backup() {
    const times = [...this.headers.values()].filter((h) => h.device === "ms50g" && h.kind === "full" && h.created_in_this_browser).map((h) => h.taken);
    return times.length ? isoMinutes(Math.max(...times)) : null;
  }

  summary() {
    const hs = [...this.headers.values()];
    return { count: hs.length, size: hs.reduce((s, h) => s + h.size, 0) };
  }
}

// ---- the AC16 job record ------------------------------------------------------------------------------------
// Stored before the first command that changes the pedal, updated as each slot's pre-write backup is stored
// (before that slot's upload), cleared when the job ends. The first write failing refuses the job
// (job-record-failed); a later one fails like a failed backup (StoreError, an OSError).
export class JobRecorder {
  constructor(store, fs, { now = () => Date.now() } = {}) {
    this.store = store; this.fs = fs; this.now = now;
    this.job = null; this.stored = false;
  }

  // the per-slot id of a backup file: "<backup_id>/slot-NN"
  _id(path) {
    const id = this.fs.folderOf(path);
    return id === null ? null : `${id}/${path.split("/").pop().replace(/\.bin$/, "")}`;
  }

  begin(kind, { full_backup = null } = {}) {
    this.job = { id: "current", kind, slots: [], backups: [], preswitch: null, full_backup, started: this.now() };
    this.stored = false;
  }

  async _put() {
    try {
      await this.store.put_job(structuredClone(this.job));
    } catch (e) {
      if (!this.stored) throw new OpError(TEXT.job_record_failed(e instanceof OSError ? e.strerror : errText(e)));
      throw toStoreError(e);
    }
    this.stored = true;
  }

  // ops.safe_write, before the upload: this slot and its backup (null when it was unreadable)
  async step(slot, backup) {
    if (this.job === null) return;
    if (!this.job.slots.includes(slot)) this.job.slots.push(slot);
    const id = backup === null ? null : this._id(backup);
    if (id !== null && !this.job.backups.some((b) => b.slot === slot && b.id === id)) this.job.backups.push({ slot, id });
    await this._put();
  }

  // editor, before select(MM): the switch-away job's safety copy
  async preswitch(slot, path) {
    if (this.job === null) return;
    if (!this.job.slots.includes(slot)) this.job.slots.push(slot);
    this.job.preswitch = this._id(path);
    await this._put();
  }

  async end() {
    const was = this.stored;
    this.job = null; this.stored = false;
    if (was) await this.store.clear_job();
  }
}

// the per-slot ids a job record names, with what each makes possible (for the delete confirm)
export function jobUses(job, backup_id) {
  if (!job) return [];
  const out = [];
  for (const b of job.backups ?? []) if (b.id?.split("/")[0] === backup_id) out.push(TEXT.lose_restore(num(b.slot)));
  if (job.preswitch?.split("/")[0] === backup_id) for (const s of job.slots ?? []) out.push(TEXT.lose_restore(num(s)));
  if (job.full_backup === backup_id) out.push(TEXT.lose_rerun);
  return [...new Set(out)];
}

// ---- wiring for the browser --------------------------------------------------------------------------------
const p2 = (n) => String(n).padStart(2, "0");
// wall-clock time in microseconds, strictly increasing, so two folder names made in one millisecond still
// differ (Python's have microseconds and a pid; a browser's clock has no pid, spec AC10)
let lastUs = 0;
function nowUs() {
  const t = Math.max(Math.round((performance.timeOrigin + performance.now()) * 1000), lastUs + 1);
  lastUs = t;
  return t;
}
function fields(utc) {
  const t = nowUs(), d = new Date(Math.floor(t / 1000)), us = t % 1_000_000;
  return utc
    ? { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), us }
    : { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds(), us };
}
export const localNow = () => fields(false);
export const utcNow = () => fields(true);
export const strftimeLocal = (t = localNow()) => `${t.y}${p2(t.mo)}${p2(t.d)}-${p2(t.h)}${p2(t.mi)}${p2(t.s)}`;

// The store, the engine's tree, trust and ops.js's deps. With no usable store, the tree is an in-memory
// one (live control works; key_ready refuses every write with the store's text, spec AC10).
export async function openBrowserStorage({ idb = globalThis.indexedDB, name = DB_NAME, root = "/backups", onchange,
  subtle = globalThis.crypto.subtle, now = localNow, now_utc = utcNow } = {}) {
  const store = await openStore({ idb, name, onchange });
  const ok = store.status === "ok";
  const fs = ok ? await new StoreFS({ store, root }).hydrate() : new MemFS({ clock: () => Date.now() / 1000 });
  if (!ok) fs.mkdir(root, { parents: true, exist_ok: true });
  const meta = ok ? { get: (k) => store.get_meta(k), add: (k, v) => store.add_meta(k, v) } : null;
  const trust = await new Trust({ meta, ready: () => store.ready(), subtle }).load();
  const deps = {
    fs, now, now_utc, pid: () => "web",
    sha256hex: async (b) => Array.from(new Uint8Array(await subtle.digest("SHA-256", b)), (x) => x.toString(16).padStart(2, "0")).join(""),
    ...trust.deps(),
  };
  return { store, fs, trust, deps, root };
}
