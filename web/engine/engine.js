// Port of src/sweetspot/web/worker.py (PedalWorker): the one owner of the pedal (design ADR-B1, ADR-B5).
// Every pedal operation runs as one job on a single FIFO queue: owner commands, the debounced re-read and
// the heartbeat (`_idle`). Nothing interleaves; a long job holds the queue, as Python's worker thread does.
// Function for function with worker.py, keeping its names; each function names its Python source.
//
// createEngine({factory, backup_root, port, allow_untested_firmware, push, clock, sleep, out, deps, ...})
//   factory(port?)   opens the pedal: a transport.js Pedal (may be async); throws DeviceNotFound / PedalBusy
//   deps             ops.js's environment (fs, now, now_utc, pid, sha256hex, mac, key_exists, key_ready)
//   token_hex(n), token_urlsafe(n)   secrets.token_* (session and plan ids)
//   midi_ports()     the input port names (shown when the pedal isn't found); effects_table: the effect map
//   storage          the browser's storage (store.js openBrowserStorage: store, fs, trust, deps). With it,
//                    write records, the last result, the refusal count and the AC16 job record persist
//                    (call load() before start()), the store-only operations exist, and the state has
//                    `store`, `job_interrupted` and `refusals_total`. The Python replays run without it.
//   auto_reconnect() -> bool   browser only: a pedal port is visible. While no pedal is connected, the idle
//                    heartbeat (and a queued port check after a statechange) reconnects when it returns
//                    (design ADR-B4); the Python replays run without it, as Python waits for Retry.
//   holder           false in a second tab of the app (spec AC12): nothing reaches the pedal, and store
//                    import, delete and the interrupted-job actions are refused.
// Tests replace entries of K (module constants) and S (the settings tables), as Python's tests monkeypatch
// wmod.HEARTBEAT_S or settings.SETTINGS; ops functions are replaced through ops.F.

import * as ops from "./ops.js";
import { OSError, join, parent, relative_to } from "./memfs.js";
import { strftime_ts } from "./py.js";
import { TEXT, JobRecorder, jobUses, slotsOf, isoMinutes, strftimeLocal, backupRecord, deviceOf, sizeOf } from "./store.js";
import { writeZip, exportFolders, exportAll, checkImport, alreadyStored, ZipRefused, SETTINGS } from "./zip.js";
import * as hxSafety from "../hxone/safety.js";
import { library_entry, patch_json } from "./state.js";
import { EditorMixin, WriteRecord } from "./editor.js";
import { DeviceNotFound, PedalBusy, ProtocolError, SettingMismatch } from "./transport.js";
import { HEADER, startsWith } from "../core/codec.js";
import { ValueError } from "../core/errors.js";
import { lookup } from "../core/effects.js";
import { Patch, PatchError, num, pyrepr } from "../core/patch.js";
import * as psettings from "../core/settings.js";
import * as guard from "../core/guard.js";

const { F, UsageError, OpError, SLOTS, TESTED_FIRMWARES } = ops;

export const SUPPORTED_MODEL = "MS-50G+";
// worker.py's module constants (a test may patch one, as wmod.HEARTBEAT_S)
export const K = {
  IDLE_S: 0.02,        // queue wait before polling the pedal
  DEBOUNCE_S: 0.15,    // quiet time after the last pedal event before re-reading (ADR-13)
  RETRY_S: 2.0,        // between tries when the pedal keeps missing the re-read (the first retry comes after DEBOUNCE_S)
  HEARTBEAT_S: 2.0,    // unplug detection
  PLAN_TTL_S: 600.0,
  MAX_UPLOAD: 4096,
  MAX_LISTED_FILES: 500,
};
// the settings tables the worker reads (settings.SETTINGS / settings.BY_KEY)
export const S = { SETTINGS: psettings.SETTINGS, BY_KEY: new Map(psettings.SETTINGS.map((s) => [s.key, s])) };
const STORED_DUMP = Uint8Array.from([...HEADER, 0x64, 0x12]);  // pedal sent a patch dump (e.g. AUTO SAVE stored)

// worker.CommandError
export class CommandError extends Error {
  constructor(kind, message) { super(message); this.name = "CommandError"; this.kind = kind; }
}
// worker._patch_changed
const patchChanged = () => new CommandError("usage", "The patch changed on the pedal; the app has been refreshed.");
// Python's TypeError from calling _op_<op>(**args) with the wrong arguments
class BadArguments extends Error { constructor(m) { super(m); this.name = "TypeError"; } }

// ---- small Python behaviours -------------------------------------------------------------------------
export const isOSError = (e) => e instanceof OSError || e?.pyname === "OSError" || e?.name === "OSError";
const isValueError = (e) => e instanceof ValueError || e?.name === "ValueError";
const pyname = (e) => e?.pyname ?? e?.name ?? "Error";
const rstrip = (s, chars) => { let i = s.length; while (i > 0 && chars.includes(s[i - 1])) i--; return s.slice(0, i); };
// repr() of a JSON value, as f"{v!r}" prints it
export function pyr(v) {
  if (typeof v === "string") return pyrepr(v);
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : (String(v).includes(".") || String(v).includes("e") ? String(v) : `${v}.0`);
  if (Array.isArray(v)) return `[${v.map(pyr).join(", ")}]`;
  return `{${Object.entries(v).map(([k, x]) => `${pyr(k)}: ${pyr(x)}`).join(", ")}}`;
}
// Path.rglob(name) on the file tree (Python 3.12: symlinked folders aren't followed; unreadable ones are skipped)
export function* rglob(fs, root, match) {
  const test = typeof match === "string" ? (n) => n === match : (n) => match.test(n);
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let names;
    try {
      names = fs.list(d);
    } catch (e) {
      if (isOSError(e)) continue;
      throw e;
    }
    for (const n of names) if (test(n)) yield join(d, n);
    for (const n of [...names].reverse()) if (fs.lnode(join(d, n))?.type === "dir") stack.push(join(d, n));
  }
}

const utf8 = (s) => new TextEncoder().encode(s);
function rand_bytes(n) { const b = new Uint8Array(n); globalThis.crypto.getRandomValues(b); return b; }
const default_token_hex = (n = 32) => Array.from(rand_bytes(n), (x) => x.toString(16).padStart(2, "0")).join("");
const default_token_urlsafe = (n = 32) => btoa(String.fromCharCode(...rand_bytes(n))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const p2 = (n) => String(n).padStart(2, "0");
const hms = () => { const d = new Date(); return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; };  // time.strftime("%H:%M:%S")
// datetime.fromtimestamp(t).isoformat(timespec="minutes")
const iso_minutes = (t) => { const d = new Date(t * 1000); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`; };

// base64.b64decode(s, validate=True): only the alphabet, '=' only at the end; padding as binascii accepts it
function b64decode_strict(s) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new ValueError("Non-base64 digit found");
  const data = s.replace(/=+$/, ""), pad = s.length - data.length, r = data.length % 4;
  if (r === 1 || (r === 2 && pad !== 2) || (r === 3 && pad < 1) || (r === 0 && pad && data.length === 0)) throw new ValueError("Incorrect padding");
  const bin = atob(data + "=".repeat((4 - r) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// the _op_ methods' parameters, for Python's argument binding (and its TypeError texts)
const W = "PedalWorker", E = "EditorMixin";
const SIG = {
  connect: [W, []], state: [W, []], dismiss_result: [W, []], set_setting: [W, ["key", "value"]],
  select: [W, ["slot"]], set_param: [W, ["effect", "param", "value", "effect_id", "slot"]], set_tempo: [W, ["bpm", "slot"]],
  tuner: [W, ["on"]], list_backups: [W, []],
  plan_write: [W, ["slot", ["backup_file_id", null], ["upload_b64", null], ["rename_to", null]]],
  run_write: [W, ["plan_id"]], plan_restore: [W, ["backup_id"]], run_restore: [W, ["plan_id"]], backup: [W, []],
  editor_open: [E, ["slot"]], editor_new: [E, ["slot", "name"]], editor_close: [E, ["session"]],
  editor_plan: [E, ["session", "version", "target", "name", "effects"]], plan_copy: [E, ["source", "target"]],
  plan_erase: [E, ["slot"]], run_switch_write: [E, ["plan_id"]],
  reread: [W, ["slot"]], job_resume: [W, ["action", ["slot", null]]], allow_untested: [W, ["firmware"]],
};
function bind(op, args) {
  const [owner, params] = SIG[op];
  const q = `${owner}._op_${op}()`, names = params.map((p) => (Array.isArray(p) ? p[0] : p));
  for (const k of Object.keys(args)) if (!names.includes(k)) throw new BadArguments(`${q} got an unexpected keyword argument '${k}'`);
  const missing = params.filter((p) => !Array.isArray(p) && !(p in args)).map((p) => `'${p}'`);
  if (missing.length) {
    const list = missing.length === 1 ? missing[0] : missing.length === 2 ? missing.join(" and ")
      : `${missing.slice(0, -1).join(", ")}, and ${missing[missing.length - 1]}`;
    throw new BadArguments(`${q} missing ${missing.length} required positional argument${missing.length > 1 ? "s" : ""}: ${list}`);
  }
  return params.map((p) => (Array.isArray(p) ? (p[0] in args ? args[p[0]] : p[1]) : args[p]));
}

// worker._Stored
class _Stored { constructor(kind, created, inputs = {}) { this.kind = kind; this.created = created; this.inputs = inputs; } }

const DROP_CONN = Symbol("drop connection");  // internal queue item: drop a closed connection's editor sessions
const PORT_CHECK = Symbol("port check");      // internal queue item: a MIDI statechange happened (ADR-B4)
const noop = () => {};
// spec AC12: what a second tab of the app says when asked to do what only the lock holder may
export const SECOND_TAB = "Sweetspot is open in another tab. Close it, then reload this one.";
export const SECOND_TAB_STORE = "Import and delete work in the tab that has the pedal.";

// Store-only operations: they don't touch the pedal, so they don't use the pedal queue; a store lock
// serializes them, and every pedal job that stores or reads backups holds it too (design ADR-B5).
export const STORE_OPS = ["backups_list", "backup_export", "everything_export", "backup_import", "backup_delete", "job_dismiss"];
const PREF_KEYS = ["ui:ms50g", "ui:hxone"];  // web/ui/prefs.js's documents: favourites and set lists, one per pedal
const HOLDER_ONLY = ["backup_import", "backup_delete", "job_dismiss"];
// the jobs an AC16 job record covers
const JOB_OPS = ["run_write", "run_restore", "run_switch_write"];

class Lock {
  constructor() { this._tail = Promise.resolve(); }
  run(fn) { const r = this._tail.then(fn); this._tail = r.catch(() => {}); return r; }
}

// the write records (backup_file_id -> WriteRecord), noting which changed since they were last stored
class RecordMap extends Map {
  set(k, v) { (this.dirty ??= new Set()).add(k); return super.set(k, v); }
  take_dirty() { const d = [...(this.dirty ?? [])].filter((k) => this.has(k)).map((k) => [k, this.get(k)]); this.dirty = new Set(); return d; }
}

// worker.PedalWorker
export class PedalWorker extends EditorMixin(Object) {
  static OPS = ["connect", "state", "select", "set_param", "set_tempo", "tuner", "plan_write", "run_write",
    "list_backups", "plan_restore", "run_restore", "backup", "dismiss_result",
    "editor_open", "editor_new", "editor_close", "editor_plan", "plan_copy", "plan_erase",
    "run_switch_write", "set_setting", "job_resume", "allow_untested", "reread"];
  static LIVE = ["select", "set_param", "set_tempo", "tuner"];
  static WRITES = ["plan_write", "run_write", "plan_restore", "run_restore", "backup", "editor_open", "editor_new",
    "editor_plan", "plan_copy", "plan_erase", "run_switch_write", "set_setting", "job_resume"];

  // PedalWorker.__init__
  constructor({ factory, backup_root, port = null, allow_untested_firmware = false, push = () => {}, clock,
    sleep = null, out = null, deps = {}, token_hex = default_token_hex, token_urlsafe = default_token_urlsafe,
    midi_ports = () => [], effects_table = null, timers = globalThis, storage = undefined, auto_reconnect = null,
    holder = true }) {
    super();
    if (storage !== undefined) Object.assign(ops.deps, storage.deps);
    Object.assign(ops.deps, deps);
    if (sleep !== null) ops.deps.sleep = sleep;
    this._fs = ops.deps.fs;
    this._factory = factory; this._port = port;
    this.backup_root = this._fs.resolve(backup_root);
    // a boolean, as in Python; or, in the browser, the firmware string the owner allowed (ADR-B4): it then
    // counts only while the connected pedal has that firmware
    this.allow_untested = allow_untested_firmware;
    this._auto_reconnect = auto_reconnect;
    this._holder = holder;
    this._next_watch = 0.0;
    this._push = push; this._clock = clock ?? (() => performance.now() / 1000); this._sleep = sleep ?? ops.deps.sleep;
    this._out = out ?? ((line) => console.error(line));
    this._token_hex = token_hex; this._token_urlsafe = token_urlsafe;
    this._midi_ports_fn = midi_ports; this._effects_table = effects_table;
    this._timers = timers;
    this._q = [];
    this._running = false;
    this._stopped = false;
    this._idle_timer = null;
    this._started = false;
    this.pedal = null;
    this._ident = null;
    this.status = "starting";
    this._library = [];
    this._selected = null;
    this._patch = null;
    this._loads = 0;
    this._last_result = null;
    this._plans = new Map();
    this._dirty_at = null;
    this._stored_seen = false;
    this._reread_failed = false;  // the last re-read failed: it is asked again (ADR-13)
    this._settings = this._unknown_settings();  // null = not known (AC2)
    this._next_heartbeat = 0.0;
    this._known_files = new Map();
    this._last_backup_cache = null;
    this._ports_seen = [];
    this.busy_with = null;  // the command running now
    this._sessions = new Map();  // editor sessions (editor.js)
    this._records = new RecordMap();   // backup_file_id -> write record
    this._switch_plans = new Map();
    this._conn = null;  // the connection whose command is running
    // the browser's storage (absent in the Python replays)
    this._storage = storage;
    this._store_lock = new Lock();
    this._refusals_total = 0;
    this._job_interrupted = null;
    this._interrupted = [];   // AC16 records found at load, oldest first; the banner shows the first
    this._job = storage !== undefined ? new JobRecorder(storage.store, this._fs) : null;
    ops.deps.job = this._job ?? undefined;
  }

  // ---- the browser's storage (store.js) -----------------------------------------------------------------
  get _store() { return this._storage?.store ?? null; }
  _store_ok() { return this._store?.status === "ok"; }

  // what the store kept: write records, the last result, the refusal count and an interrupted job (AC11,
  // AC15, AC16). A record whose backup file is gone is dropped.
  async load() {
    if (!this._store_ok()) return this;
    const st = this._store;
    for (const row of await st.all_records()) {
      const path = join(this.backup_root, row.backup_id, `slot-${String(row.slot).padStart(2, "0")}.bin`);
      if (!this._fs.is_file(path)) continue;
      const bid = await this._id(path);
      this._known_files.set(bid, path);
      Map.prototype.set.call(this._records, bid, new WriteRecord(row.slot, row.written, row.observed_buffer, row.observed_stored, row.switch_away));
    }
    this._last_result = (await st.get_meta("last_result")) ?? null;
    this._refusals_total = (await st.get_meta("refusals_total")) ?? 0;
    // AC16: a job record left by a closed page is moved to its own key ("B4 as built"), so no later job
    // overwrites it. Only the tab that holds the AC12 lock acts on it.
    if (this._holder) {
      await st.keep_interrupted();
      this._interrupted = (await st.interrupted_jobs()).sort((a, b) => a.started - b.started);
      this._show_interrupted();
    }
    this._update_last_backup();
    return this;
  }

  _show_interrupted() {
    const job = this._interrupted[0] ?? null;
    if (!job) { this._job_interrupted = null; return; }
    const slots = (job.slots ?? []).map((x) => num(x)).join(", ");
    this._job_interrupted = { ...job, message: TEXT.interrupted(slots) };
  }

  // the state's storage fields (only with storage, so the Python replays compare Python's fields)
  _store_state() {
    const st = this._store, sum = this._fs.summary?.() ?? { count: 0, size: 0 };
    return {
      store: { status: st?.status ?? "none", message: st && typeof TEXT[st.status] === "string" ? TEXT[st.status] : null,
        durability: st?.durability ?? null, persisted: this._persisted ?? null, size: sum.size, count: sum.count,
        waiting: Boolean(st?.waiting && st?.status === "ok") },
      job_interrupted: this._job_interrupted,
      refusals_total: this._refusals_total,
      untested_allowed: typeof this.allow_untested === "string" ? this.allow_untested : null,
      job_backups: this._job_backups(),
      holder: this._holder,
    };
  }

  // after a write or restore: keep its records and the last result (AC11). A failure after a verified
  // write doesn't fail it: the result gets the record-not-stored warning (design "Store hooks").
  async _keep(out, last) {
    if (!this._store_ok()) return;
    const warn = (e) => {
      const text = TEXT.record_not_stored(e?.strerror ?? e?.message ?? String(e));
      if (out.code === 0) { if (!out.warnings.includes(text)) out.warnings.push(text); } else this._emit({ type: "warning", text });
    };
    for (const [bid, rec] of this._records.take_dirty()) {
      const path = this._known_files.get(bid), folder = path ? this._fs.folderOf?.(path) : null;
      if (!folder) continue;
      const m = /slot-(\d{2})\.bin$/.exec(path);
      try {
        await this._store.put_record({ backup_id: folder, slot: m ? Number(m[1]) : rec.slot, file_id: bid, written: rec.written,
          observed_buffer: rec.observed_buffer, observed_stored: rec.observed_stored, switch_away: rec.switch_away });
      } catch (e) {
        warn(e);
      }
    }
    try {
      await this._store.put_meta("last_result", structuredClone(last));
    } catch (e) {
      warn(e);
    }
  }

  // the AC16 job record: begun when a job starts (nothing is stored until its first pedal-changing step)
  _job_begin(kind, extra) { this._job?.begin(kind, extra); }
  async _job_end() {
    if (!this._job) return;
    try {
      await this._job.end();
    } catch (e) {
      this._emit({ type: "warning", text: `Couldn't clear the job record: ${e?.message ?? e}` });
    }
  }

  // ---- store-only operations (ADR-B5: off the pedal queue, serialized by the store lock) ------------------
  async _store_op(op, args) {
    try {
      if (!this._holder && HOLDER_ONLY.includes(op)) throw new UsageError(SECOND_TAB_STORE);
      if (op === "backup_delete") this._refuse_in_use(args.id);  // don't wait out the job only to refuse
      return await this._store_lock.run(() => {
        const known = { backups_list: [], backup_export: ["id"], everything_export: [], backup_import: ["file", ["name", null]],
          backup_delete: ["id", ["confirmed", false]], job_dismiss: [] }[op];
        const names = known.map((p) => (Array.isArray(p) ? p[0] : p));
        for (const k of Object.keys(args)) if (!names.includes(k)) throw new CommandError("usage", `Bad arguments for ${op}: unexpected ${pyr(k)}`);
        for (const p of known) if (!Array.isArray(p) && !(p in args)) throw new CommandError("usage", `Bad arguments for ${op}: missing ${pyr(p)}`);
        return this[`_store_${op}`](...known.map((p) => (Array.isArray(p) ? (p[0] in args ? args[p[0]] : p[1]) : args[p])));
      });
    } catch (e) {
      if (e instanceof CommandError) throw e;
      if (e instanceof ZipRefused || e instanceof UsageError) throw new CommandError("usage", e.message);
      if (e instanceof OpError) throw new CommandError("op", e.message);
      if (isOSError(e)) throw new CommandError("op", rstrip(`${e.strerror || e.message}: ${e.filename || ""}`, ": "));
      try { this._out(e?.stack ?? String(e)); } catch { /* best effort */ }
      throw new CommandError("internal", `Internal error: ${pyname(e)}: ${e?.message ?? e}`);
    }
  }

  _headers() { return this._fs.headers instanceof Map ? this._fs.headers : new Map(); }
  // the MS-50G+'s backups: this engine lists, plans, exports and deletes only these (design ADR-H6)
  _zoom_headers() { return [...this._headers().values()].filter((h) => h.device === "ms50g"); }
  _header(id) {
    const h = typeof id === "string" ? this._headers().get(id) : undefined;
    if (h && h.device !== "ms50g") throw new UsageError("That backup is no longer there; refresh the list.");
    if (!h) throw new UsageError("That backup is no longer there; refresh the list.");
    return h;
  }
  _need_store() { if (!this._store_ok()) throw new OpError(TEXT[this._store?.status] ?? TEXT.none); }

  // the backups the running job uses (spec AC10: the drawer disables their Delete)
  _job_backups() {
    const job = this.busy_with !== null ? this._job?.job : null;
    if (!job) return [];
    return [...new Set([...(job.backups ?? []).map((b) => b.id), job.preswitch].filter(Boolean).map((x) => x.split("/")[0]).concat(job.full_backup ?? []))];
  }

  // spec AC10: a backup used by the running job can't be deleted
  _refuse_in_use(id) {
    if (this._job_backups().includes(id)) throw new UsageError(TEXT.in_use);
  }

  // the Backups drawer's list (design "Experience"): newest first by taken time
  async _store_backups_list() {
    const have_key = this._trust_key_exists(), out = [];
    for (const h of this._zoom_headers().sort((a, b) => b.taken - a.taken)) {
      const e = { id: h.id, device: h.device, kind: h.kind, taken: h.taken, when: isoMinutes(h.taken).replace("T", " "), slots: h.slots,
        size: h.size, created_in_this_browser: h.created_in_this_browser, tag: "fully checked" };
      if (h.kind === "full" && have_key && this._ident !== null) {
        try {
          const m = JSON.parse(this._fs.read_text(join(this.backup_root, h.id, "manifest.json")));
          if (await F.manifest_trusted(m, this._ident)) e.tag = "signed by this install";
        } catch { /* listed as fully checked */ }
      }
      // the ids the drawer's actions take: plan_restore's for a full backup, plan_write's per slot file
      if (h.kind === "full") e.restore_id = await this._id(join(this.backup_root, h.id));
      else e.files = await Promise.all(slotsOf(this._fs.files(h.id)).map(async (slot) => ({ slot, id: await this._remember(join(this.backup_root, h.id, `slot-${String(slot).padStart(2, "0")}.bin`)) })));
      // what deleting it would make impossible (spec AC10), so the drawer's one confirm can name it
      const lost = [];
      for (const [bid, rec] of this._records) if (this._fs.folderOf(this._known_files.get(bid) ?? "") === h.id) lost.push(TEXT.lose_restore(num(rec.slot)));
      for (const job of this._interrupted) lost.push(...jobUses(job, h.id));
      e.lost = [...new Set(lost)];
      out.push(e);
    }
    return { backups: out, empty: out.length ? null : TEXT.empty, reimport: TEXT.reimport, ...this._store_state().store };
  }

  // spec AC10: one zip per backup, in today's layout (<folder>/slot-NN.bin ...)
  async _store_backup_export(id) {
    const h = this._header(id), files = this._fs.files(h.id);
    const zip = writeZip(exportFolders([{ folder: h.id, files }]));
    return { filename: `${h.id}.zip`, blob: new Blob([zip], { type: "application/zip" }), size: sizeOf(files) };
  }

  // Everything this browser keeps, for both pedals: every backup (one folder each) and the favourites, set lists and
  // learned models, in zips of at most 40 MB and 4,000 files (ADR-B8). Read from the database: the HX One's page stores
  // its backups there without this engine's tree. packed: what went in, with its size, so one that grows later isn't
  // taken as kept
  async _store_everything_export() {
    this._need_store();
    const recs = (await this._store.all_backups()).sort((a, b) => a.taken - b.taken);
    const prefs = {};
    for (const key of PREF_KEYS) { const doc = await this._store.get_meta(key); if (doc !== undefined) prefs[key] = doc; }
    const learned = (await this._store.get_hx("learned")) ?? null;
    const settings = Object.keys(prefs).length > 0 || learned !== null;
    if (!recs.length && !settings) throw new UsageError(TEXT.empty);
    const folders = recs.map((r) => ({ folder: r.id, files: r.files }));
    if (settings) folders.unshift({ folder: SETTINGS.folder, files: [[SETTINGS.file, new TextEncoder().encode(JSON.stringify({ v: 1, prefs, learned }))]] });
    const zips = exportAll(folders), ts = strftimeLocal();
    return { zips: zips.map((z, i) => ({ filename: `sweetspot-everything-${ts}${zips.length > 1 ? `-${i + 1}` : ""}.zip`, blob: new Blob([z], { type: "application/zip" }) })),
      packed: recs.map((r) => ({ id: r.id, size: sizeOf(r.files) })), settings };
  }

  // spec AC10: content decides; damaged full backups are refused with Python's message; a backup already
  // stored byte for byte is skipped. Imported backups are untrusted unless their MAC verifies with this
  // browser's key (trust is judged when one is used, against the pedal connected then).
  // HX One backups too: what is taken or already there is looked up in the database, which that page also writes to.
  // The settings are handed to the page (web/ui/archive.js). Two backups in one zip that hold the same are both kept.
  async _store_backup_import(file, name = null) {
    this._need_store();
    if (file && typeof file.size === "number" && !(file instanceof Uint8Array) && file.size > 40 * 1024 * 1024) throw new ZipRefused("too-large");
    const bytes = file instanceof Uint8Array ? file : file instanceof ArrayBuffer ? new Uint8Array(file)
      : new Uint8Array(await file.arrayBuffer());
    const label = typeof name === "string" && name ? name.replace(/\.zip$/i, "").split("/").pop() : "backup";
    const { found, settings, left_out } = await checkImport(bytes, { load_backup: (d, fs) => F._load_backup(d, fs), label,
      load_hx: (folder, files) => this._load_hx(folder, files) });
    const stored = await this._store.all_backups();
    const results = [], recs = [], taken = new Set([...this._zoom_headers().map((h) => h.id), ...stored.map((r) => r.id)]);
    const ts = strftimeLocal();
    for (const b of found) {
      const same = alreadyStored(b.files, stored), size = sizeOf(b.files);
      if (same) { results.push({ id: same.id, size: size === sizeOf(same.files) ? size : null, status: "already", message: TEXT.already }); continue; }  // null: only part of it
      let base = b.folder ?? (b.kind === "full" ? `full-${ts}` : `${ts}-import`), id = base;
      for (let k = 2; taken.has(id); k++) id = `${base}-${k}`;
      taken.add(id);
      const rec = backupRecordFor(id, b);
      recs.push(rec);
      const n = b.presets ?? slotsOf(rec.files).length;
      const what = b.presets === undefined ? `${n} patch${n === 1 ? "" : "es"}` : `HX One, ${n} preset${n === 1 ? "" : "s"}`;
      results.push({ id, size, status: "imported", message: `Imported ${isoMinutes(rec.taken).replace("T", " ")} (${what})` });
    }
    if (recs.length) await this._fs.add_imported(recs);
    this._update_last_backup();
    this._emit(this._state_msg());
    return { results, settings, left_out };
  }

  // an HX One backup from a zip: safety.js's own reader, on a store holding just these files. -> its number of presets
  async _load_hx(folder, files) {
    try {
      const b = await hxSafety.read({ trust: this._storage.trust, pathOf: (name) => name, readFolder: async () => files }, folder);
      return b.slots.size;
    } catch (e) {
      if (e instanceof hxSafety.BackupError) throw new ZipRefused("hxone-backup", e.message);
      throw e;
    }
  }

  // spec AC10: deleting a backup; what a kept record or an interrupted job loses is named first
  async _store_backup_delete(id, confirmed = false) {
    this._need_store();
    const h = this._header(id);
    this._refuse_in_use(h.id);
    const lost = [];
    for (const [bid, rec] of this._records) if (this._fs.folderOf(this._known_files.get(bid) ?? "") === h.id) lost.push(TEXT.lose_restore(num(rec.slot)));
    for (const job of this._interrupted) lost.push(...jobUses(job, h.id));
    const uniq = [...new Set(lost)];
    if (uniq.length && confirmed !== true) return { confirm: true, lost: uniq };
    await this._fs.delete_backup(h.id);
    for (const [bid, path] of [...this._known_files]) {
      if (this._fs.folderOf(path) === h.id || path.startsWith(join(this.backup_root, h.id) + "/")) { this._known_files.delete(bid); this._records.delete(bid); }
    }
    this._update_last_backup();
    this._emit(this._state_msg());
    return { deleted: h.id, lost: uniq };
  }

  // the interrupted-job banner's Dismiss (AC16); never while a job runs
  async _store_job_dismiss() {
    if (this.busy_with !== null) throw new UsageError(TEXT.in_use);
    const job = this._interrupted.shift();
    if (job && this._store_ok()) await this._store.clear_interrupted(job.id);
    this._show_interrupted();
    this._emit(this._state_msg());
    return null;
  }

  // AC15: the transport reports every message the guard refuses (time, first bytes, reason)
  _refused(raw, e) {
    const head = raw instanceof Uint8Array ? Array.from(raw.subarray(0, 8), (x) => x.toString(16).padStart(2, "0")).join(" ") : String(raw).slice(0, 40);
    this._emit({ type: "refusal", time: this._hms(), bytes: head, reason: e?.message ?? String(e) });
    this._count_refusal().then(() => this._emit(this._state_msg()), noop);
  }

  // AC15: a refused message is counted in the store
  async _count_refusal() {
    this._refusals_total += 1;
    if (!this._store_ok()) return;
    try {
      this._refusals_total = await this._store.bump_refusals();
    } catch (e) {
      this._emit({ type: "warning", text: `Couldn't store the refusal count: ${e?.message ?? e}` });
    }
  }

  _unknown_settings() { return Object.fromEntries([...S.BY_KEY.keys()].map((k) => [k, null])); }  // dict.fromkeys(BY_KEY)

  // worker._midi_ports
  _midi_ports() {
    try {
      return [...this._midi_ports_fn()];
    } catch {
      return [];  // diagnostic only
    }
  }

  // ---- lifecycle ----------------------------------------------------------------------------------
  // PedalWorker.start: idle polling every IDLE_S while the queue is empty (_run's queue.get timeout)
  start() { this._started = true; this._schedule_idle(); }

  // PedalWorker.stop: no new commands; the one running finishes; then the pedal is closed
  stop() {
    this._stopped = true;
    this._cancel_idle();
    if (!this._running) this._shutdown();
  }

  _shutdown() {  // _run's exit: refuse anything still queued, then close
    for (const item of this._q.splice(0)) if (item.op !== DROP_CONN) item.reject(new CommandError("internal", "Sweetspot is shutting down."));
    this._close();
  }

  // PedalWorker.submit: conn is an id for the page connection, which owns any editor session it opens
  submit(op, args = null, conn = null) {
    if (this._storage !== undefined && STORE_OPS.includes(op)) return this._store_op(op, { ...(args ?? {}) });
    return new Promise((resolve, reject) => {
      if (!this._holder && op !== "state") { reject(new CommandError("busy", SECOND_TAB)); return; }
      if (this._stopped) { reject(new CommandError("internal", "Sweetspot is shutting down.")); return; }
      this._q.push({ op, args: { ...(args ?? {}) }, conn, resolve, reject });
      this._pump();
    });
  }

  // PedalWorker.drop_connection: drop a closed connection's editor sessions after any command in progress
  drop_connection(conn) {
    if (!this._stopped) { this._q.push({ op: DROP_CONN, conn }); this._pump(); }
  }

  // the store changed under us (another tab upgraded it, or is waiting for this one: ADR-B6)
  store_changed() { this._emit(this._state_msg()); }

  // the UI's persist() answer (AC10), shown in the Backups drawer and the pre-write dialogs
  set_persisted(v) { this._persisted = v; this._emit(this._state_msg()); }

  // A MIDI statechange (ADR-B4): it only queues a port check, so _lost and the automatic reconnect run as
  // jobs of their own, never in the middle of one. The running job sees the latched port and fails as
  // Python does.
  port_changed() {
    if (this._stopped || this._q.some((x) => x.op === PORT_CHECK)) return;
    this._q.push({ op: PORT_CHECK });
    this._pump();
  }

  async _port_check() {
    if (this.pedal !== null && this.status === "connected") {
      if (!this.pedal.port_present()) this._lost("port gone");
    }
    if (this.pedal === null) this._watch(true);
  }

  // while no pedal is connected: reconnect when a pedal port is visible again (AC3's automatic retry). Not
  // after "busy" or the port picker: those wait for the owner.
  _watch(now_ = false) {
    if (!this._auto_reconnect || this.status !== "not_found" || this._stopped) return;
    const now = this._clock();
    if (!now_ && now < this._next_watch) return;
    this._next_watch = now + K.HEARTBEAT_S;
    let seen = false;
    try { seen = Boolean(this._auto_reconnect()); } catch { seen = false; }
    if (seen && !this._q.some((x) => x.op === "connect")) this._q.push({ op: "connect", args: {}, conn: null, resolve: noop, reject: noop });
  }

  // PedalWorker._run: one job at a time, in submission order (ADR-B5)
  async _pump() {
    if (this._running) return;
    this._running = true;
    this._cancel_idle();
    try {
      while (this._q.length) {
        const { op, args, conn, resolve, reject } = this._q.shift();
        if (op === DROP_CONN) { this.drop_connection_sessions(conn); continue; }
        if (op === PORT_CHECK) {
          try { await this._port_check(); } catch (e) { try { this._out(e?.stack ?? String(e)); } catch { /* best effort */ } }
          continue;
        }
        if (this._stopped) { reject(new CommandError("internal", "Sweetspot is shutting down.")); continue; }
        this.busy_with = op; this._conn = conn;
        try {
          const run = () => this._dispatch(op, args);
          // a pedal job that may store or read backups holds the store lock (ADR-B5) and defers a
          // versionchange close until it ends (ADR-B6)
          resolve(await (this._storage !== undefined && PedalWorker.WRITES.includes(op)
            ? this._store_lock.run(() => (this._store ? this._store.hold(run) : run())) : run()));
        } catch (e) {
          reject(e);
        } finally {
          this.busy_with = this._conn = null;
        }
        // with more queued, let the caller see this job's result before the next job starts (no idle work
        // runs here: the queue isn't empty)
        if (this._q.length) await new Promise((r) => this._timers.setTimeout(r, 0));
      }
    } finally {
      this._running = false;
    }
    if (this._stopped) this._shutdown();
    else this._schedule_idle();
  }

  // the idle poll as a job of its own: it holds the queue like any other (ADR-B5)
  async run_idle() {
    if (this._running || this._q.length) return;
    this._running = true;
    try {
      await this._idle();
      if (this.pedal === null || this.status !== "connected") this._watch();
    } finally {
      this._running = false;
    }
    if (this._q.length) this._pump();
    else this._schedule_idle();
  }

  _schedule_idle() {
    if (!this._started || this._stopped || this._idle_timer !== null) return;
    this._idle_timer = this._timers.setTimeout(() => { this._idle_timer = null; this.run_idle(); }, K.IDLE_S * 1000);
  }

  _cancel_idle() {
    if (this._idle_timer !== null) { this._timers.clearTimeout(this._idle_timer); this._idle_timer = null; }
  }

  // PedalWorker._close
  _close() {
    this._settings = this._unknown_settings();  // nothing known survives a disconnect
    if (this.pedal !== null) {
      try { this.pedal.close(); } catch { /* a vanished port */ }
      this.pedal = null;
    }
  }

  // PedalWorker._emit: a failing listener must not kill the worker
  _emit(msg) {
    try { this._push(msg); } catch { /* ignored, as in Python */ }
  }

  // time.strftime("%H:%M:%S") in log lines (wall-clock time)
  _hms() { return hms(); }

  // PedalWorker._log
  _log(line) {
    try { this._out(line); } catch { /* the log sink is best effort */ }
    this._emit({ type: "log", line });
  }

  // ---- commands -------------------------------------------------------------------------------------
  // PedalWorker._dispatch
  async _dispatch(op, args) {
    const C = PedalWorker;
    if (typeof op !== "string" || !C.OPS.includes(op)) throw new CommandError("usage", `Unknown command ${pyr(op)}.`);
    try {
      if (C.LIVE.includes(op) || C.WRITES.includes(op)) this._require_supported();
      try {
        return await this[`_op_${op}`](...bind(op, args));
      } finally {
        if (JOB_OPS.includes(op)) await this._job_end();
      }
    } catch (e) {
      if (this._storage !== undefined && e?.name === "UnsafeMessage" && !e.counted) await this._count_refusal();
      if (e instanceof CommandError) {
        if (C.LIVE.includes(op)) await this._refresh_quietly();
        throw e;
      }
      if (e instanceof BadArguments) throw new CommandError("usage", `Bad arguments for ${op}: ${e.message}`);
      if (e instanceof UsageError || e instanceof PatchError || isValueError(e)) {
        await this._after_failure(op);
        throw new CommandError("usage", e.message);
      }
      if (e instanceof OpError) {
        await this._after_failure(op);
        throw new CommandError("op", e.message);
      }
      if (e instanceof PedalBusy) throw new CommandError("busy", e.message);
      if (e?.name === "ChoosePort") throw new CommandError("choose", e.message);
      if (e instanceof DeviceNotFound) {
        this._lost(e.message);
        throw new CommandError("notfound", `The pedal is not connected (${e.message}).`);
      }
      if (isOSError(e)) {  // a local file (backup folder) or the MIDI port
        if (this.pedal !== null && !this.pedal.port_present()) {
          this._lost(e.message);
          throw new CommandError("notfound", `The pedal was disconnected (${e.message}).`);
        }
        await this._after_failure(op);
        throw new CommandError("op", rstrip(`${e.strerror || e.message}: ${e.filename || ""}`, ": "));
      }
      if (e instanceof ProtocolError) {
        if (this.pedal !== null && !this.pedal.port_present()) {
          this._lost(e.message);
          throw new CommandError("notfound", "The pedal was disconnected.");
        }
        await this._after_failure(op);
        throw new CommandError("protocol", e.message);
      }
      // the worker must never die
      try { this._out(e?.stack ?? String(e)); } catch { /* best effort */ }
      await this._after_failure(op);
      throw new CommandError("internal", `Internal error: ${pyname(e)}: ${e?.message ?? e}`);
    }
  }

  // PedalWorker._after_failure
  async _after_failure(op) {
    if (PedalWorker.LIVE.includes(op)) await this._refresh_quietly();  // the page reverts its control to the pedal's value
  }

  // PedalWorker._require_connected
  _require_connected() {
    if (this.pedal === null || this.status !== "connected") throw new CommandError("notfound", "The pedal is not connected. Press Retry.");
  }

  // PedalWorker._require_supported
  _require_supported() {
    this._require_connected();
    if (this._ident.model !== SUPPORTED_MODEL) throw new CommandError("usage", `Sweetspot only supports the MS-50G+; this ${this._ident.model} is view-only.`);
  }

  // connect / state ---------------------------------------------------------------------------------
  // PedalWorker._op_connect
  async _op_connect() {
    this._close();
    try {
      this.pedal = await (this._port ? this._factory(this._port) : this._factory());
    } catch (e) {
      if (e instanceof PedalBusy) {
        this.status = "busy";
        this._emit(this._state_msg());
      } else if (e instanceof DeviceNotFound) {
        this.status = "not_found";
        this._ports_seen = this._midi_ports();
        this._emit(this._state_msg());
      } else if (e?.name === "ChoosePort") {  // spec AC3: several matching ports, none remembered
        this.status = "choose";
        this._ports_seen = [...(e.ports ?? [])];
        this._emit(this._state_msg());
      }
      throw e;
    }
    if ("on_refusal" in this.pedal) this.pedal.on_refusal = (raw, err) => this._refused(raw, err);
    this._update_last_backup();
    try {
      this._ident = await this.pedal.identity();
      // spec AC3: the untested-firmware switch lasts only while the pedal has the firmware it was given for
      if (typeof this.allow_untested === "string" && this.allow_untested !== this._ident.firmware) this.allow_untested = false;
      if (this._ident.model === SUPPORTED_MODEL) await this.pedal.edit_mode();  // makes the pedal report knob and effect changes
      this.pedal.hold_events();
      this.status = "connected";
      this._selected = this._patch = this._dirty_at = null;  // nothing from an earlier connection
      this._reread_failed = false;
      await this._read_library();
      await this._refresh();
    } catch (e) {
      this._close();
      this.status = "not_found";
      this._emit(this._state_msg());
      throw e;
    }
    this._next_heartbeat = this._clock() + K.HEARTBEAT_S;
    return this._state_msg();
  }

  // PedalWorker._op_state
  _op_state() { return this._state_msg(); }

  // PedalWorker._op_dismiss_result
  async _op_dismiss_result() {
    this._last_result = null;
    if (this._store_ok()) {
      try {
        await this._store.put_meta("last_result", null);
      } catch (e) {
        this._emit({ type: "warning", text: `Couldn't store that the result was dismissed: ${e?.message ?? e}` });
      }
    }
    this._emit(this._state_msg());
    return null;
  }

  // PedalWorker._state_msg
  _state_msg() {
    const ident = this._ident;
    const connected = this.status === "connected" && ident !== null;
    return {
      type: "state", status: this.status,
      model: connected ? ident.model : null,
      firmware: connected ? ident.firmware : null,
      firmware_tested: Boolean(connected && TESTED_FIRMWARES.includes(ident.firmware)),
      allow_untested_firmware: typeof this.allow_untested === "string"
        ? Boolean(connected && this.allow_untested === ident.firmware) : this.allow_untested,
      model_supported: Boolean(connected && ident.model === SUPPORTED_MODEL),
      selected: connected ? this._selected : null,
      library: connected ? this._library : [],
      patch: connected ? this._patch : null,
      loads: this._loads,
      last_result: this._last_result,
      last_backup: this._last_backup(),
      busy_with: this.busy_with,
      ports_seen: this.status === "not_found" || this.status === "choose" ? this._ports_seen : [],
      settings: { ...this._settings },
      settings_tracked: this._settings_tracked(),
      settings_writable: this._settings_tracked(),
      settings_sendable: S.SETTINGS.filter((st) => st.sendable).map((st) => st.key),
      ...(this._storage !== undefined ? this._store_state() : {}),
    };
  }

  // PedalWorker._settings_tracked: settings are proven on one firmware only; elsewhere neither tracked nor sent
  _settings_tracked() {
    const ident = this._ident;
    return Boolean(this.status === "connected" && this.pedal !== null && ident !== null
      && ident.model === SUPPORTED_MODEL && ident.firmware === psettings.PROVEN_FIRMWARE);
  }

  // PedalWorker._read_library
  async _read_library() {
    const lib = [];
    for (let slot = 0; slot < SLOTS; slot++) {
      try {
        lib.push(library_entry(slot, await this.pedal.read_slot(slot)));
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        if (!this.pedal.port_present()) throw e;
        lib.push(library_entry(slot, null, e));
      }
    }
    this._library = lib;
  }

  // PedalWorker._refresh
  async _refresh() {
    let selected, patch;
    const before = this.pedal.patch_changes().length, loads = this.pedal.loads ?? 0;
    try {  // the patch's number and its content are taken together or not at all (ADR-13)
      selected = await this.pedal.location();
      patch = patch_json(await this.pedal.current_patch());
    } catch (e) {  // still out of date: the idle poll asks again
      this._dirty_at = this._clock() + (this._reread_failed ? K.RETRY_S : 0);
      this._reread_failed = true;
      throw e;
    }
    this._reread_failed = false;
    // If the pedal announced another patch meanwhile, the two answers may be from different patches: keep what is shown;
    // the waiting notice brings the next re-read.
    const last = this.pedal.patch_changes().slice(before).at(-1);
    if (this._patch === null || last === undefined || last === selected) {
      // a load announced while reading: the page can't tell which side of it the values are from (null until the re-read
      // that notice brings; docs/ux ADR-X2)
      this._loads = this._patch !== null && (this.pedal.loads ?? 0) !== loads ? null : this.pedal.loads ?? 0;
      this._selected = selected; this._patch = patch;
    }
    if (this._stored_seen && this._selected !== null) {  // AUTO SAVE stored the playing slot
      this._stored_seen = false;
      await this._read_row(this._selected);
    }
    this._emit(this._state_msg());
  }

  // PedalWorker._refresh_quietly
  async _refresh_quietly() {
    if (this.pedal === null) {
      this._emit(this._state_msg());
      return;
    }
    try {
      await this._refresh();
    } catch (e) {
      this._emit({ type: "warning", text: `Couldn't re-read the pedal: ${e?.message ?? e}` });
    }
  }

  // PedalWorker._lost
  _lost(why) {  // eslint-disable-line no-unused-vars
    this._close();
    this.status = "not_found";
    this._emit(this._state_msg());
  }

  // live control --------------------------------------------------------------------------------------
  // PedalWorker._int
  _int(v, name, lo, hi) {
    if (typeof v !== "number" || !Number.isInteger(v) || !(lo <= v && v <= hi)) throw new UsageError(`${name} must be a whole number from ${lo} to ${hi}.`);
    return v;
  }

  // PedalWorker._op_set_setting
  async _op_set_setting(key, value) {
    const st = typeof key === "string" ? (S.BY_KEY.get(key) ?? null) : null;
    if (st === null) throw new UsageError(`Unknown setting ${pyr(key)}.`);
    value = this._int(value, st.label, 0, st.max);
    if (!this._settings_tracked()) {
      throw new UsageError(`Pedal settings are proven on firmware ${psettings.PROVEN_FIRMWARE} only; ` +
        `this pedal has ${this._ident.firmware}. Change it on the pedal.`);
    }
    if (!st.sendable) throw new UsageError(`${st.label} can't be set from the app. Change this on the pedal.`);
    this._handle_events(this.pedal.poll_events());  // the no-op check must see every notice received
    if (st.announced && this._settings[st.key] === value) return this._state_msg();
    try {
      await this.pedal.set_setting(st.sid, value);
    } catch (e) {
      // The send may have gone out: the value is unknown until the pedal says otherwise.
      this._settings[st.key] = null;
      this._emit(this._state_msg());
      if (!(e instanceof ProtocolError) || !this.pedal.port_present()) throw e;  // _dispatch maps it
      this._handle_events(this.pedal.poll_events(), null, { emit: false });  // a mismatched ack: apply it, no flash
      if (e instanceof SettingMismatch && e.got !== null && this._settings[st.key] === e.got) {
        this._emit(this._state_msg());
        throw new CommandError("protocol", `The pedal set ${st.label} to ${psettings.display(st, e.got)} instead.`);
      }
      // No usable ack: older notices just applied must not stand in for the unknown result.
      this._settings[st.key] = null;
      this._emit(this._state_msg());
      throw new CommandError("protocol", `The pedal didn't confirm ${st.label}; it may or may not have changed.`);
    }
    try {
      this._handle_events(this.pedal.poll_events(), null, { emit: false });  // applies the ack in arrival order (ADR-21)
    } catch (e) {
      this._settings[st.key] = null;  // confirmed, but the stream holding the ack couldn't be read
      this._emit(this._state_msg());
      throw e;
    }
    const msg = this._state_msg();
    this._emit(msg);
    return msg;
  }

  // PedalWorker._op_select
  async _op_select(slot) {
    await this.pedal.select(this._int(slot, "slot", 0, SLOTS - 1));
    await this._refresh();
    return null;
  }

  // Read one stored patch again and refresh its library row (docs/ux ADR-X2). The website's own: nothing is written.
  async _op_reread(slot) {
    slot = this._int(slot, "slot", 0, SLOTS - 1);
    this._require_connected();
    await this._read_row(slot);
    this._emit(this._state_msg());
    return this._library[slot];
  }

  async _read_row(slot) {
    try {
      this._library[slot] = library_entry(slot, await this.pedal.read_slot(slot));
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      this._library[slot] = library_entry(slot, null, e);
    }
  }

  // PedalWorker._live_change: send one live change to the patch it was made on, `slot` (docs/web ADR-22)
  async _live_change(slot, target, param, value, send, validate = async () => {}) {
    slot = this._int(slot, "slot", 0, SLOTS - 1);
    this._handle_events(this.pedal.poll_events());  // from here on, every waiting notice is news
    const check = () => { if (this.pedal.patch_changes().length) throw patchChanged(); };
    if ((await this.pedal.location()) !== slot) throw patchChanged();
    await validate();
    try {
      await send(check);
      await this._refresh();
    } catch (e) {  // the change may be in the patch now playing
      if ((e instanceof ProtocolError || e instanceof PatchError) && this.pedal.port_present()) await this._undo_stray(slot, target, param);
      throw e;
    }
    if (this._selected !== slot || this.pedal.patch_changes().length) await this._undo_stray(slot, target, param);
  }

  // PedalWorker._undo_stray: if the pedal switched to one other patch around a change, and that patch no longer plays its
  // stored value, put the stored value back; if that can't be done or known, name the patches
  async _undo_stray(slot, target, param) {
    const announced = this.pedal.patch_changes();
    let now = slot;
    const others = () => [...new Set([...announced, ...this.pedal.patch_changes(), now])].filter((s) => s !== slot).sort((a, b) => a - b);
    const unsure = () => new CommandError("protocol", "The pedal changed patch just as a change was sent, and the change may have " +
      `reached patch ${others().map(num).join(" or ")} instead. Check that on the pedal.`);
    const check = () => { if (this.pedal.patch_changes().join() !== announced.join()) throw unsure(); };
    try {
      now = await this.pedal.location();
      if (!others().length) return;
      if (others().join() !== String(now)) throw unsure();  // it moved on again: the change may be in a patch that no longer plays
      const was = this.pedal.value_in(await this.pedal.read_slot(now), target, param);
      const plays = this.pedal.value_in(await this.pedal.current_patch(), target, param);
      check();
      if (was === null || plays === was) return;  // the change reached the right patch, or none
      if (target === guard.SYSTEM_TARGET) await this.pedal.set_tempo(was, check);
      else await this.pedal.set_param(target, param, was, check);
      check();
    } catch (e) {
      if (!(e instanceof ProtocolError || isValueError(e) || e instanceof PatchError) || !others().length) throw e;
      throw unsure();
    }
    throw new CommandError("usage", `The pedal switched to patch ${num(now)} just as a change was sent. ` +
      `Patch ${num(now)} got the change, and it was put back.`);
  }

  // PedalWorker._op_set_param
  async _op_set_param(effect, param, value, effect_id, slot) {
    effect = this._int(effect, "effect", 0, 5);
    param = this._int(param, "param", 0, 20);
    value = this._int(value, "value", 0, 1 << 14);
    effect_id = this._int(effect_id, "effect_id", 0, (1 << 29) - 1);
    await this._live_change(slot, effect, param, value, (check) => this.pedal.set_param(effect, param, value, check),
      () => this._check_param(effect, param, value, effect_id));
    return null;
  }

  // PedalWorker._check_param
  async _check_param(effect, param, value, effect_id) {
    const patch = new Patch(await this.pedal.current_patch());  // fresh: the pedal may have moved on
    const fx = patch.effects.find((e) => e.index === effect) ?? null;
    if (fx === null || fx.id !== effect_id) throw patchChanged();
    const d = lookup(fx.id);
    if (param === 0) {
      if (value !== 0 && value !== 1) throw new UsageError("on/off must be 0 or 1.");
    } else {
      if (!d.known) throw new UsageError("This effect isn't in the effect map; its parameters are read-only.");
      const i = param - 2;
      if (!(i >= 0 && i < d.params.length) || d.params[i].name.startsWith("Hidden")) throw new UsageError(`${d.name} has no parameter #${param}.`);
      if (value > d.params[i].max) throw new UsageError(`${d.name} ${d.params[i].name} must be 0-${d.params[i].max}.`);
    }
  }

  // PedalWorker._op_set_tempo
  async _op_set_tempo(bpm, slot) {
    bpm = this._int(bpm, "tempo", 40, 250);
    await this._live_change(slot, guard.SYSTEM_TARGET, 0x02, bpm, (check) => this.pedal.set_tempo(bpm, check));
    return null;
  }

  // PedalWorker._op_tuner
  async _op_tuner(on) {
    if (typeof on !== "boolean") throw new UsageError("on must be true or false.");
    await this.pedal.tuner(on);
    return null;
  }

  // browser-only operations ----------------------------------------------------------------------------
  // the AC3 "Allow writes on untested firmware" switch: granted for one firmware string (ADR-B4), or null to
  // turn it off. It changes nothing for settings (settings stay on the proven firmware only).
  _op_allow_untested(firmware) {
    if (firmware !== null && typeof firmware !== "string") throw new UsageError("firmware must be text or null.");
    if (firmware !== null) {
      this._require_supported();
      if (firmware !== this._ident.firmware) throw new UsageError("The pedal's firmware changed; review it again.");
    }
    this.allow_untested = firmware ?? false;
    const msg = this._state_msg();
    this._emit(msg);
    return msg;
  }

  // spec AC16: the interrupted-job banner's actions, each an existing one: check re-reads the job's slots;
  // rerun plans the full restore again (plan_restore); restore plans "Restore previous contents" for one
  // slot from its pre-write backup, else the switch-away safety copy (Python's `res.backup or safety_id`),
  // through plan_write with all its checks
  async _op_job_resume(action, slot = null) {
    const job = this._interrupted[0] ?? null;
    if (job === null) throw new UsageError("There is no interrupted job.");
    if (action === "check") {
      const out = [];
      for (const s of job.slots ?? []) {
        let entry;
        try {
          entry = library_entry(s, await this.pedal.read_slot(s));
        } catch (e) {
          if (!(e instanceof ProtocolError) || !this.pedal.port_present()) throw e;
          entry = library_entry(s, null, e);
        }
        this._library[s] = entry;
        out.push(entry);
      }
      this._emit(this._state_msg());
      return { slots: out };
    }
    if (action === "rerun") {
      if (!job.full_backup) throw new UsageError("Only an interrupted full restore can be run again.");
      return this._op_plan_restore(await this._id(join(this.backup_root, job.full_backup)));
    }
    if (action === "restore") {
      slot = this._int(slot, "slot", 0, SLOTS - 1);
      if (!(job.slots ?? []).includes(slot)) throw new UsageError(`Patch ${num(slot)} isn't part of the interrupted job.`);
      const id = (job.backups ?? []).find((b) => b.slot === slot)?.id ?? job.preswitch ?? null;
      const m = id === null ? null : /^(.+)\/(slot-\d{2})$/.exec(id);
      const path = m ? join(this.backup_root, m[1], `${m[2]}.bin`) : null;
      if (path === null || !this._fs.is_file(path)) throw new UsageError(`No backup of patch ${num(slot)} is stored; nothing can be restored.`);
      return this._op_plan_write(slot, await this._remember(path));
    }
    throw new UsageError(`Unknown action ${pyr(action)}.`);
  }

  // backups listing ------------------------------------------------------------------------------------
  // PedalWorker._id: sha256 of the path relative to the backup folder
  async _id(path) {
    const rel = relative_to(this._fs.resolve(path), this.backup_root);
    return (await ops.deps.sha256hex(utf8(rel))).slice(0, 16);
  }

  // PedalWorker._inside
  _inside(path) {
    try {
      relative_to(this._fs.resolve(path), this.backup_root);
    } catch {
      return false;
    }
    return true;
  }

  // PedalWorker._scan. In the browser's store, an HX One backup folder is skipped (design ADR-H6).
  async _scan() {
    const fs = this._fs, full = new Map(), files = new Map();
    if (!fs.is_dir(this.backup_root)) return [full, files];
    const zoom = (p) => typeof fs.folderOf !== "function" || deviceOf(fs.folderOf(p) ?? "") === "ms50g";
    for (const m of rglob(fs, this.backup_root, "manifest.json")) {
      if (this._inside(m) && zoom(m) && fs.resolve(parent(m)) !== this.backup_root) full.set(await this._id(parent(m)), fs.resolve(parent(m)));
    }
    for (const f of rglob(fs, this.backup_root, /^slot-.*\.bin$/s)) {  // all of them: directory order isn't age order
      if (this._inside(f) && zoom(f) && fs.is_file(fs.resolve(f))) files.set(await this._id(f), fs.resolve(f));
    }
    for (const [k, v] of files) this._known_files.set(k, v);
    return [full, files];
  }

  // PedalWorker._remember: an id for a backup this session just made, resolvable without a rescan
  async _remember(path) {
    if (path === null || path === undefined || !this._inside(path)) return null;
    const bid = await this._id(path);
    this._known_files.set(bid, this._fs.resolve(path));
    return bid;
  }

  // PedalWorker._trust_key_exists
  _trust_key_exists() {
    try {
      return Boolean(ops.deps.key_exists());
    } catch (e) {
      if (isOSError(e)) return false;
      throw e;
    }
  }

  // PedalWorker._last_backup: cached (state pushes happen on every knob step); recomputed on connect and after a backup
  _last_backup() { return this._last_backup_cache; }

  // PedalWorker._update_last_backup
  _update_last_backup() {
    const fs = this._fs;
    if (typeof fs.last_backup === "function") {  // the browser: the newest `created` it took (spec AC10)
      this._last_backup_cache = fs.last_backup();
      return;
    }
    try {
      const times = [];
      for (const m of rglob(fs, this.backup_root, "manifest.json")) {
        try {
          times.push(fs.stat(parent(m)).mtime);
        } catch (e) {
          if (!isOSError(e)) throw e;
        }
      }
      this._last_backup_cache = times.length ? iso_minutes(Math.max(...times)) : null;
    } catch (e) {
      if (!isOSError(e)) throw e;
      this._last_backup_cache = null;
    }
  }

  // PedalWorker._op_list_backups
  async _op_list_backups() {
    const fs = this._fs;
    const [full, files] = await this._scan();
    const have_key = this._trust_key_exists();
    const out_full = [];
    for (const [bid, d] of full) {
      const d_mtime = _mtime(fs, d);
      if (d_mtime === null) continue;  // removed since the scan
      const entry = { id: bid, dir: relative_to(d, this.backup_root), mtime: d_mtime, tag: "fully checked" };
      try {
        const m = JSON.parse(fs.read_text(join(d, "manifest.json")));
        if (!(m !== null && typeof m === "object" && !Array.isArray(m))) throw new TypeError("manifest.json is not a JSON object");
        entry.created = "created" in m ? m.created : null;
        if (have_key && this._ident !== null && await F.manifest_trusted(m, this._ident)) entry.tag = "signed by this install";
      } catch (e) {
        if (!(isOSError(e) || e instanceof SyntaxError || e instanceof TypeError || isValueError(e) || e instanceof OpError)) throw e;
        entry.error = e.message;
      }
      out_full.push(entry);
    }
    const out_files = [];
    const stamped = [];
    for (const [fid, f] of files) { const t = _mtime(fs, f); if (t !== null) stamped.push([fid, f, t]); }
    stamped.sort((a, b) => b[2] - a[2]);
    for (const [fid, f, f_mtime] of stamped.slice(0, K.MAX_LISTED_FILES)) {
      const entry = { id: fid, path: relative_to(f, this.backup_root), mtime: f_mtime, tag: "fully checked", name: "?" };
      try {
        const data = fs.read(f);
        entry.name = ops.slot_label(data);
        if (have_key && this._ident !== null && await F.pedal_origin(f, data, this._ident)) entry.tag = "from this pedal";
      } catch (e) {
        if (!(isOSError(e) || e instanceof OpError)) throw e;
        entry.error = e.message;
      }
      out_files.push(entry);
    }
    out_full.sort((a, b) => b.mtime - a.mtime);
    return { full: out_full, files: out_files };
  }

  // PedalWorker._resolve
  async _resolve(kind, bid) {
    if (typeof bid !== "string") throw new UsageError("Bad backup id.");
    let p = kind === "file" ? (this._known_files.get(bid) ?? null) : null;
    if (p !== null && !(this._fs.is_file(p) && this._inside(p) && (await this._id(p)) === bid)) p = null;
    if (p === null) {
      const [full, files] = await this._scan();
      p = (kind === "full" ? full : files).get(bid) ?? null;
    }
    if (p === null || !this._inside(p)) throw new UsageError("That backup is no longer there; refresh the list.");
    return p;
  }

  // writes -------------------------------------------------------------------------------------------------
  // PedalWorker._new_plan
  _new_plan(kind, inputs) {
    inputs = { ...inputs, conn: this._conn };
    const now = this._clock();
    this._plans = new Map([...this._plans].filter(([, v]) => now - v.created < K.PLAN_TTL_S));
    const pid = this._token_urlsafe(16);
    this._plans.set(pid, new _Stored(kind, now, inputs));
    return pid;
  }

  // PedalWorker._take_plan
  _take_plan(kind, plan_id) {
    const st = typeof plan_id === "string" ? (this._plans.get(plan_id) ?? null) : null;
    if (st === null || st.kind !== kind || (st.inputs.conn ?? null) !== this._conn) {
      throw new UsageError("This preview has expired or was already used; review it again.");
    }
    this._plans.delete(plan_id);
    if (this._clock() - st.created >= K.PLAN_TTL_S) throw new UsageError("This preview has expired or was already used; review it again.");
    return st;
  }

  // PedalWorker._prepare
  _prepare(inp) {
    return F.prepare_write(this.pedal, inp.slot, { data: inp.data ?? null, source_path: inp.source ?? null,
      rename_to: inp.rename_to ?? null, backup_root: this.backup_root, allow_untested_firmware: this.allow_untested,
      trusted_unknown_ids: inp.trusted ?? [] });
  }

  // PedalWorker._op_plan_write
  async _op_plan_write(slot, backup_file_id = null, upload_b64 = null, rename_to = null) {
    slot = this._int(slot, "slot", 0, SLOTS - 1);
    if ([backup_file_id, upload_b64, rename_to].filter((x) => x !== null).length !== 1) {
      throw new UsageError("Choose one: a backup file, an uploaded file, or a new name.");
    }
    const inp = { slot };
    if (backup_file_id !== null) {
      const path = await this._resolve("file", backup_file_id);
      inp.data = this._fs.read(path); inp.source = path;  // pinned now: the run writes these bytes
      if ((await this.pedal.location()) === slot) {  // restoring the playing patch (docs/chain AC9, AC13b)
        const rec = typeof backup_file_id === "string" ? (this._records.get(backup_file_id) ?? null) : null;
        if (rec === null || !rec.switch_away || rec.slot !== slot) throw new UsageError(`Patch ${num(slot)} is playing. Switch to another patch first.`);
        return this._plan_switch("switch_restore", slot, inp.data, rec.written, [rec.observed_buffer], [], path, null,
          [rec.written, rec.observed_stored]);
      }
    } else if (upload_b64 !== null) {
      if (typeof upload_b64 !== "string" || upload_b64.length > K.MAX_UPLOAD * 2) throw new UsageError("That file is too large to be a patch.");
      let data;
      try {
        data = b64decode_strict(upload_b64);
      } catch (e) {
        if (!(e instanceof ValueError)) throw e;
        throw new UsageError("The uploaded file couldn't be read.");
      }
      if (data.length > K.MAX_UPLOAD) throw new UsageError("That file is too large to be a patch.");
      inp.data = data;  // no source path: unknown origin, fully validated (ADR-10)
    } else {
      if (typeof rename_to !== "string") throw new UsageError("The new name must be text.");
      inp.rename_to = rename_to;
    }
    const plan = await this._prepare(inp);
    if (plan.noop) return { plan_id: null, noop: true, message: plan.message };
    inp.current = plan.current;
    return { plan_id: this._new_plan("write", inp), noop: false, message: plan.message,
      slot: plan.slot, old_name: plan.old_name, new_name: plan.new_name };
  }

  // PedalWorker._op_run_write
  async _op_run_write(plan_id) {
    const inp = this._take_plan("write", plan_id).inputs;
    this._log(`${this._hms()} confirmed write slot ${num(inp.slot)}`);
    const sid = inp.session ?? null;
    if (sid !== null) {  // an editor save: the source must still be what was opened (AC17)
      const s = this._sessions.get(sid) ?? null;
      if (s === null) throw new UsageError("This editor session has ended. Reopen the patch.");
      await this._check_source(s);
    }
    const plan = await this._prepare(inp);  // every check again, with the bytes pinned at preview time
    const before = inp.current, now = plan.current;
    if ((before === null) !== (now === null) || (before !== null && now !== null && !ops.same_content(before, now))) {
      throw new UsageError(`Slot ${num(plan.slot)} changed since the preview; nothing was written. Review it again.`);
    }
    let res;
    this._job_begin("write");
    try {
      res = await F.run_plan(this.pedal, plan, this.backup_root, { allow_untested_firmware: this.allow_untested,
        sleep: this._sleep, log: (l) => this._log(l) });
    } finally {
      await this._after_write();
    }
    const bid = await this._remember(res.backup);
    const out = { code: res.code, message: res.message, warnings: res.warnings, slot: plan.slot,
      backup: res.backup ? String(res.backup) : null, backup_file_id: bid };
    if (res.code === 0 && res.uploaded) {
      if (bid) this._records.set(bid, new WriteRecord(plan.slot, plan.data, plan.data, plan.data, false));
      if (sid !== null && this._sessions.has(sid)) {  // the editor follows what was written
        const s = this._sessions.get(sid);
        s.snapshot = plan.data; s.slot = plan.slot; s.version = s.version + 1;
        out.editor = this._editor_payload(sid);
      }
    }
    this._log(`${this._hms()} [slot ${num(plan.slot)}] exit ${res.code}: ${res.message}`);
    await this._keep(out, { op: "write", ...out });
    this._last_result = { op: "write", ...out };
    this._emit(this._state_msg());
    return out;
  }

  // PedalWorker._after_write
  async _after_write() {
    try {
      await this._read_library();
      await this._refresh();
    } catch (e) {  // the write's own result is what matters
      this._emit({ type: "warning", text: `Couldn't re-read the pedal after the write: ${e?.message ?? e}` });
    }
  }

  // PedalWorker._op_plan_restore
  async _op_plan_restore(backup_id) {
    const d = await this._resolve("full", backup_id);
    const rp = await F.prepare_restore(this.pedal, d, this.allow_untested);
    const view = await F.plan_view(rp);
    const res = {
      dir: relative_to(d, this.backup_root),
      plan: rp.plan.map(([slot, a, b]) => ({ slot, from: a, to: b })),
      skipped: rp.skipped.map(([slot, a, b]) => ({ slot, from: a, to: b })),
      trusted: rp.trusted, why_untrusted: rp.why_untrusted, plan_id: null,
    };
    if (rp.plan.length) {
      F.backup_ready(this.backup_root);
      res.plan_id = this._new_plan("restore", { dir: d, view });
    }
    return res;
  }

  // PedalWorker._op_run_restore
  async _op_run_restore(plan_id) {
    const inp = this._take_plan("restore", plan_id).inputs;
    let r;
    this._job_begin("restore", { full_backup: this._fs.folderOf?.(join(inp.dir, "manifest.json")) ?? null });
    try {
      r = await F.restore(this.pedal, inp.dir, this.backup_root, { sleep: this._sleep, allow_untested_firmware: this.allow_untested,
        backup_dir_arg: this.backup_root, expect_plan: inp.view, log: (l) => this._log(l) });
    } finally {
      await this._after_write();
    }
    const out = { code: r.code, message: r.message, warnings: r.warnings,
      results: r.results.map((x) => ({ code: x.code, message: x.message })) };
    this._log(`[restore] exit ${r.code}: ${r.message}`);
    await this._keep(out, { op: "restore", ...out });
    this._last_result = { op: "restore", ...out };
    this._emit(this._state_msg());
    return out;
  }

  // PedalWorker._op_backup
  async _op_backup() {
    const d = join(this.backup_root, `full-${_now_iso()}`);
    await F.backup(this.pedal, d);
    this._update_last_backup();
    await this._read_library();
    this._emit(this._state_msg());
    return { dir: relative_to(d, this.backup_root) };
  }

  // idle: events, debounce, heartbeat -----------------------------------------------------------------------
  // PedalWorker._handle_events: apply pedal messages in arrival order. Setting notices and acknowledgements
  // update the settings (on the proven firmware only) and never mark the patch dirty; every other message
  // keeps the existing behaviour (ADR-13 debounce, AUTO SAVE stored dumps).
  _handle_events(evs, now = null, { emit = true } = {}) {
    const tracked = this._settings_tracked();
    let changed = false;
    for (const e of evs) {
      if (tracked) {
        const hit = psettings.parse_notice(e);
        if (hit !== null) {
          changed = changed || this._settings[hit[0].key] !== hit[1];
          this._settings[hit[0].key] = hit[1];
          continue;
        }
        const st = psettings.notice_sid(e);
        if (st !== null) {  // a known setting with a value we can't trust: unknown again
          changed = changed || this._settings[st.key] !== null;
          this._settings[st.key] = null;
          continue;
        }
      }
      this._dirty_at = now === null ? this._clock() : now;
      if (startsWith(e, STORED_DUMP)) this._stored_seen = true;
    }
    if (changed && emit) this._emit(this._state_msg());
  }

  // PedalWorker._idle
  async _idle() {
    if (this.pedal === null || this.status !== "connected") return;
    const now = this._clock();
    const warned = this._reread_failed;  // one warning, not one per retry
    try {
      this._handle_events(this.pedal.poll_events(), now);
      if (this._dirty_at !== null && now - this._dirty_at >= K.DEBOUNCE_S) {
        this._dirty_at = null;
        await this._refresh();
      }
      if (now >= this._next_heartbeat) {
        this._next_heartbeat = now + K.HEARTBEAT_S;
        if (!this.pedal.port_present()) this._lost("port gone");
      }
    } catch (e) {
      if (isOSError(e) || e instanceof DeviceNotFound) {
        this._lost(e.message);
      } else if (e instanceof ProtocolError) {
        if (this.pedal !== null && !this.pedal.port_present()) this._lost(e.message);
        else if (!warned) this._emit({ type: "warning", text: `Couldn't re-read the pedal: ${e.message}` });
      } else {  // the worker must never die
        try { this._out(e?.stack ?? String(e)); } catch { /* best effort */ }
        if (!warned) this._emit({ type: "warning", text: `Internal error while polling: ${e?.message ?? e}` });
      }
    }
  }
}

// worker._now_iso: unique even for two backups in one second
function _now_iso() { return strftime_ts(ops.deps.now()); }

// worker._mtime: a file's mtime, or null if it was removed (or became unreadable) after the scan
function _mtime(fs, p) {
  try {
    return fs.stat(p).mtime;
  } catch (e) {
    if (isOSError(e)) return null;
    throw e;
  }
}

// an imported backup's record: its kind is what its content showed (zip.js checkImport)
function backupRecordFor(id, b) {
  const rec = backupRecord(id, b.files, { created_in_this_browser: false });
  if (b.kind !== null) rec.kind = b.kind;
  return rec;
}

export const createEngine = (opts) => new PedalWorker(opts);
