// Port of src/sweetspot/hxone/ops.py: backup, the safe write job, restore, copy, swap, edit, rename, setExpression,
// select (spec AC7-AC11, AC14, AC16, AC17; design "Flow of a write job", C7).
//
// Every write goes through writeJob, the only holder of the write capability (WRITE): the guard refuses any
// write message sent without it (design ADR-H3; webtests/static.test.js). The gates are here, so no front end can
// skip them:
// - G1 firmware: untested firmware is refused unless opts.allow_untested;
// - G2 validation: records failing spec AC8 are skipped and listed; if none remain, the job is refused;
// - G3 globals: only from a trusted backup with the pedal's firmware, unless opts.globals_from_file;
// - G4 unsaved edits: writing the current preset (from a fresh state query) when the pedal has (or may have) unsaved
//   edits needs opts.discard_pedal_edits, asked once, before anything is sent;
// - B: one safety backup of every record in the job, read and stored first; if it can't be stored, nothing is written.
// A cancel before the first write stops the job with nothing written.
// Then per record, in slot order: (editor saves) the stale check, write, ack, read back, compare, cancel check.
// Last, however the writing ended, the pedal's current preset is reloaded if this job wrote it (reload, R35).
// Outcome codes: 0 all written and verified; 4 refused or failed before any write began; 5 any failure after a write
// began (not only the pedal's: a garbled message, a learned model that can't be stored), so the pedal's state is unknown (the safety backup id is given).
//
// Data fields keep Python's names (opts, results, meta.json: the replays compare them); functions are camelCase.
// `store` is the backup store safety.js describes.

import { ValueError } from "../core/errors.js";
import * as guard from "./guard.js";
import * as hx1b from "./hx1b.js";
import * as record from "./record.js";
import * as safety from "./safety.js";
import { GLOBALS_BODY, GLOBALS_SLOT, PRESET_BODY, equal } from "./codec.js";
import { TESTED_FIRMWARE, HxError, firmwareDisplay } from "./session.js";
import { capitalize, repr } from "./pyfmt.js";

const WRITE = guard.registerWrite();  // the write capability: used only in writeJob (webtests/static.test.js)

export const GLOBALS = "globals";

// ops.UsageError: a request that can't be carried out as asked; nothing was sent
export class UsageError extends ValueError { constructor(m) { super(m); this.name = "UsageError"; } }
// ops.Cancelled: a read-only job (backup) stopped by the cancel flag; nothing was stored
export class Cancelled extends Error { constructor(m) { super(m); this.name = "Cancelled"; } }

// the job's cancel flag (Python's threading.Event)
export class CancelFlag {
  constructor(set = false) { this._set = Boolean(set); }
  set() { this._set = true; }
  clear() { this._set = false; }
  is_set() { return this._set; }
}

// ops.Source: where a record's body comes from (C7)
export const Source = (kind, trusted, firmware, base = null) => Object.freeze({ kind, trusted, firmware, base });

// ops.Opts: the owner's confirmations (browser dialogs) and the cancel flag
export const Opts = ({ allow_untested = false, discard_pedal_edits = false, globals_from_file = false, overwrite = false, cancel = new CancelFlag() } = {}) =>
  ({ allow_untested, discard_pedal_edits, globals_from_file, overwrite, cancel });

// ops.JobResult
export const JobResult = (code, outcome, message, more = {}) => ({
  code, outcome, message, written: [], skipped: [], needs: null, backup_id: null, backup_path: null, slot: null, not_reloaded: null, ...more,
});
export const cancelled = (r) => r.outcome === "cancelled";

export const num = (slot) => (slot === GLOBALS ? "settings" : String(slot).padStart(3, "0"));

function recordNo(slot) {
  if (slot === GLOBALS) return GLOBALS_SLOT;
  if (!Number.isInteger(slot) || slot < 0 || slot > 127) throw new UsageError(`preset slots are 000-127, not ${repr(slot)}`);
  return slot;
}
const slotOf = (n) => (n === GLOBALS_SLOT ? GLOBALS : n);

// ops._span: "000–043 and the settings", "003, 007", "nothing"
function span(slots) {
  const presets = slots.filter((s) => s !== GLOBALS).sort((a, b) => a - b);
  const parts = [];
  if (presets.length > 1 && presets.every((s, i) => s === presets[0] + i)) parts.push(`${num(presets[0])}–${num(presets[presets.length - 1])}`);
  else if (presets.length) parts.push(presets.map(num).join(", "));
  if (slots.includes(GLOBALS)) parts.push("the settings");
  return parts.join(" and ") || "nothing";
}

// ---- reading
// ops.read: read record n and learn its model pair if it names one (spec AC16)
export async function read(session, n) {
  const got = await session.readRecord(n);
  if (n < GLOBALS_SLOT && session.models) session.models.learn(got.body);
  return got;
}

// ops._unique: two backups in the same second take the next free second in the name
async function unique(store, kind, when) {
  for (let k = 0; k < 120; k++) {
    const name = safety.folderName(kind, safety.addSeconds(when, k));
    if (!(await store.exists(name))) return name;
  }
  throw new Error(`no free ${kind} backup name in ${store.pathOf("")}`);
}

const ref = (store, name, invalid) => ({ path: store.pathOf(name), id: name, invalid });

// ops.backup: read records 0-128 and store them as one full backup hxone-<ts> "from this pedal" (spec AC7)
export async function backup(session, store, cancel = null, { progress = null } = {}) {
  const presets = [];
  const invalid = {};
  for (let n = 0; n <= GLOBALS_SLOT; n++) {
    if (cancel !== null && cancel.is_set()) throw new Cancelled(`Stopped before record ${String(n).padStart(3, "0")}; no backup stored.`);
    if (progress) progress(n);
    const got = await read(session, n);
    if (got.problems.length) invalid[n === GLOBALS_SLOT ? "globals" : String(n)] = got.problems.join("; ");
    presets.push(got.body);
  }
  const when = store.now();
  const name = await unique(store, "full", when);
  await safety.writeHx1b(store, name, "full", hx1b.write(presets.slice(0, GLOBALS_SLOT), presets[GLOBALS_SLOT]),
    { firmware: session.firmware, invalid, taken: when });
  return ref(store, name, invalid);
}

// ops.import_file: store an .hx1b file as hxone-file-<ts> (spec AC8); never "from this pedal"
export async function importFile(data, store, models) {
  const { presets, globals } = hx1b.read(data);
  const invalid = {};
  presets.forEach((body, n) => { const p = record.validate(body, models); if (p.length) invalid[String(n)] = p.join("; "); });
  const gp = record.validateGlobals(globals);
  if (gp.length) invalid.globals = gp.join("; ");
  const when = store.now();
  const name = await unique(store, "file", when);
  await safety.writeHx1b(store, name, "file", data, { firmware: null, invalid, taken: when });
  return ref(store, name, invalid);
}

// ops.source_of: trusted only if this browser signed it (C5)
export function sourceOf(b) {
  if (b.meta.kind === "file" || !b.trusted) return Source("file", false, null);
  return Source("backup", true, b.firmware);
}

// ---- the write job
const refused = (message, { needs = null, skipped = [], outcome = null } = {}) =>
  JobResult(4, outcome ?? (needs ? "needs" : "refused"), message, { skipped: [...skipped], needs });

const stopped = (more) => JobResult(0, "cancelled", "Stopped before anything was written. Nothing changed.", more);  // ops._cancelled

// ops._reload: R35 (docs/hxone-ui design). A write leaves the loaded preset's FLUX settings as they were until it
// is selected, so if the pedal is on a preset this job wrote and verified, select it. A fresh query says which one it is
// on now. A failure here doesn't change the job's outcome: it is told apart, in not_reloaded.
async function reload(session, res) {
  const presets = res.written.filter((s) => s !== GLOBALS);
  if (!presets.length) return res;
  try {
    const { current } = await session.queryState();
    if (presets.includes(current)) await session.select(current);
    return res;
  } catch (e) {  // whatever went wrong, the records are written and checked
    session._note(new Uint8Array(0), `the reload after a write failed: ${e?.message ?? e}`);
  }
  const known = session.state.current;  // as last reported: the query itself may be what failed
  const single = res.outcome === "ok" && res.written.length === 1;
  if (presets.includes(known)) return { ...res, not_reloaded: `Select ${single ? "it" : num(known)} on the pedal to hear the change.` };
  if (res.code !== 0) return res;  // the write itself failed, on a preset the pedal wasn't on: nothing to add to that
  return { ...res, not_reloaded: `If the pedal is on ${single ? "it" : "one of the presets written"}, select it again to hear the change.` };
}

// ops.write_job: write records safely (spec AC9, design C7). records: [[slot, body, Source]]
export async function writeJob(session, records, opts, store, { progress = null } = {}) {
  const jobs = [...records].map(([slot, body, src]) => [recordNo(slot), Uint8Array.from(body), src]).sort((a, b) => a[0] - b[0]);
  if (new Set(jobs.map(([n]) => n)).size !== jobs.length) throw new UsageError("a record appears twice in one job");
  if (!jobs.length) throw new UsageError("nothing to write");
  if (opts.cancel.is_set()) return stopped();  // and again before each step up to the first write
  const say = (step, slot) => { if (progress) progress(step, slot); };
  // G1: firmware (spec AC1)
  if (session.firmware !== TESTED_FIRMWARE && !opts.allow_untested) {
    return refused(`Firmware ${firmwareDisplay(session.firmware)} hasn't been tested with Sweetspot; writes are off.`, { needs: "allow_untested" });
  }
  // G2: validation (spec AC8); failing records are skipped and listed
  const keep = [], skipped = [];
  for (const [n, body, src] of jobs) {
    const problems = n === GLOBALS_SLOT ? record.validateGlobals(body) : record.validate(body, session.models);
    if (problems.length) skipped.push([slotOf(n), problems.join("; ")]);
    else keep.push([n, body, src]);
  }
  if (!keep.length) {
    return refused("Nothing written: every record failed Sweetspot's checks (" + skipped.map(([s, why]) => `${num(s)}: ${why}`).join("; ") + ").", { skipped });
  }
  // G3: the globals only from a trusted backup with the pedal's firmware (spec AC8)
  for (const [n, , src] of keep) {
    if (n === GLOBALS_SLOT && !(src.trusted && src.firmware !== null && src.firmware === session.firmware) && !opts.globals_from_file) {
      return refused("The settings come from a backup that isn't from this pedal with its firmware "
        + `(${firmwareDisplay(session.firmware)}); writing them is a risk.`, { needs: "globals_from_file", skipped });
    }
  }
  // G4: unsaved edits on the pedal's current preset, asked once before anything is sent (spec AC9). A fresh
  // state query first: the owner may have changed preset on the pedal, which never tells us (spec AC4, amended)
  if (!opts.discard_pedal_edits && keep.some(([n]) => n !== GLOBALS_SLOT)) {
    try {
      await session.queryState();
    } catch (e) {
      if (!(e instanceof HxError)) throw e;
      return refused(`Nothing written: the state query failed: ${e.message}`, { skipped, outcome: "failed" });
    }
  }
  if (opts.cancel.is_set()) return stopped({ skipped });
  const state = session.state;
  if (state.current !== null && keep.some(([n]) => n === state.current) && state.unsaved !== false && !opts.discard_pedal_edits) {
    const why = state.unsaved
      ? `Preset ${num(state.current)} has unsaved edits on the pedal. Saving from sweetspot discards them.`
      : `Preset ${num(state.current)} is the pedal's current preset, and Sweetspot can't tell whether it `
        + "has unsaved edits (the pedal doesn't report them). Writing it discards any.";
    return refused(why, { needs: "discard_pedal_edits", skipped });
  }
  // B: one safety backup of every record in the job
  const before = new Map();
  try {
    for (const [n] of keep) {
      say("backup", slotOf(n));
      before.set(n, await read(session, n));
      if (opts.cancel.is_set()) return stopped({ skipped });
    }
  } catch (e) {
    if (!(e instanceof HxError)) throw e;
    return refused(`Nothing written: reading the records to back up failed: ${e.message}`, { skipped, outcome: "failed" });
  }
  const when = store.now();
  let name;
  try {
    name = await unique(store, "safety", when);
    const slots = new Map([...before].filter(([n]) => n !== GLOBALS_SLOT).map(([n, r]) => [n, r.body]));
    const invalid = Object.fromEntries([...before].filter(([, r]) => r.problems.length).map(([n, r]) => [n === GLOBALS_SLOT ? "globals" : String(n), r.problems.join("; ")]));
    await safety.write(store, name, slots, before.has(GLOBALS_SLOT) ? before.get(GLOBALS_SLOT).body : null,
      { firmware: session.firmware, invalid, taken: when });
  } catch (e) {
    return refused(`Nothing written: the safety backup couldn't be stored (${e?.message ?? e}).`, { skipped });
  }
  const done = JobResult(0, "ok", "", { skipped, backup_id: name, backup_path: store.pathOf(name) });
  if (opts.cancel.is_set()) return stopped({ skipped, backup_id: name, backup_path: store.pathOf(name) });
  // S: the stale check for editor saves (spec AC14), against step B's fresh read, before any write
  for (const [n, , src] of keep) {
    if (src.kind === "editor" && src.base !== null && !equal(before.get(n).body, src.base) && !opts.overwrite) {
      return { ...done, code: 4, outcome: "stale", needs: "overwrite", message: `Preset ${num(n)} changed on the pedal since you opened it.` };
    }
  }
  // per record, in slot order: write, ack, read back, compare, cancel
  for (let i = 0; i < keep.length; i++) {
    const [n, body] = keep[i];
    const slot = slotOf(n);
    let after;
    try {
      say("write", slot);
      await session.writeRecord(n, body, WRITE);
      say("check", slot);
      after = await read(session, n);
    } catch (e) {  // whatever failed (spec AC21): once a write is sent, its state is unknown
      if (!(e instanceof HxError) && !session.writeBegan && !done.written.length) throw e;  // a bug, before anything was sent
      return reload(session, { ...done, code: 5, outcome: "failed", slot, written: [...done.written],
        message: `${capitalize(num(slot))}: ${e?.message ?? e} Its state is unknown; its previous contents are in ${name}.` });
    }
    const size = (n < GLOBALS_SLOT ? PRESET_BODY : GLOBALS_BODY) - 1;
    if (!equal(after.body.subarray(0, size), body.subarray(0, size))) {
      return reload(session, { ...done, code: 5, outcome: "mismatch", slot, written: [...done.written],
        message: `${capitalize(num(slot))} doesn't match what was written. Its previous contents are in ${name}.` });
    }
    done.written.push(slot);
    if (opts.cancel.is_set() && i < keep.length - 1) {
      const rest = keep.slice(i + 1).map(([m]) => slotOf(m));
      return reload(session, { ...done, outcome: "cancelled", message: `Stopped after ${num(slot)}. Written: ${span(done.written)}. Unchanged: ${span(rest)}.` });
    }
  }
  done.message = `Wrote ${span(done.written)}, checked.`;
  return reload(session, done);
}

// ---- jobs
// ops.restore: from any C5 backup folder (spec AC10). from: {store, id}; slots default: every preset it holds
export async function restore(session, from, opts, store, { slots = null, globals_ = false, to = null, progress = null } = {}) {
  let b;
  try {
    b = await safety.read(from.store, from.id);
  } catch (e) {
    if (e instanceof safety.BackupError) throw new UsageError(e.message);
    throw e;
  }
  const src = sourceOf(b);
  const chosen = slots === null ? [...b.slots.keys()].sort((x, y) => x - y) : [...new Set(slots)].sort((x, y) => x - y);
  const missing = chosen.filter((s) => !b.slots.has(s));
  if (missing.length) throw new UsageError(`the backup has no preset ${missing.map(num).join(", ")}`);
  if (globals_ && b.globalsBody === null) throw new UsageError("the backup has no settings (globals) record");
  if (to !== null) {
    if (chosen.length !== 1 || globals_) throw new UsageError("--to takes exactly one preset");
    recordNo(to);
  }
  const records = chosen.map((s) => [to !== null ? to : s, b.slots.get(s), src]);
  if (globals_ && b.globalsBody !== null) records.push([GLOBALS, b.globalsBody, src]);
  if (!records.length) throw new UsageError("nothing to restore");
  return writeJob(session, records, opts, store, { progress });
}

const pedalSource = (session) => Source("backup", true, session.firmware);

// ops.copy: slot A's whole body, name included, onto slot B (spec AC11)
export async function copy(session, a, b, opts, store) {
  recordNo(a); recordNo(b);
  if (a === b) throw new UsageError("copy needs two different slots");
  const body = (await read(session, a)).body;
  return writeJob(session, [[b, body, pedalSource(session)]], opts, store);
}

// ops.swap: exchange slots A and B: one safety backup of both, then two safe writes (spec AC11)
export async function swap(session, a, b, opts, store) {
  recordNo(a); recordNo(b);
  if (a === b) throw new UsageError("swap needs two different slots");
  const bodyA = (await read(session, a)).body, bodyB = (await read(session, b)).body;
  const src = pedalSource(session);
  return writeJob(session, [[a, bodyB, src], [b, bodyA, src]], opts, store);
}

// ops._with_expression: entry index -> [assigned, Min, Max] (null keeps the stored value), as [[i, e]] or a Map
function withExpression(n, body, expression, models) {
  for (const [i, [assigned, lo, hi]] of expression instanceof Map ? expression : new Map(expression ?? [])) {
    try {
      body = record.setExpression(body, i, Boolean(assigned), lo ?? null, hi ?? null, models);
    } catch (e) {
      if (e instanceof ValueError) throw new UsageError(`preset ${num(n)}: ${e.message}`);
      throw e;
    }
  }
  return body;
}

// ops.edit: save parameter edits (0-based entry index -> value, as [[i, v]] or a Map) on top of base (spec AC14);
// `name` (optional) renames, `expression` (optional, as setExpression's changes) sets Expression/FLUX entries and `flux`
// (optional, record.FLUX_FIELDS field -> value: an object, a Map or pairs) the FLUX ramps, in the same save (spec AC17;
// docs/hxone-ui U11). Without a parameter edit or a name, only the bytes of those are written.
export async function edit(session, n, changes, base, opts, store, { name = null, expression = null, flux = null } = {}) {
  const parsed = record.parse(base);
  const entries = parsed.entries.map((e) => [...e]);
  const edits = changes instanceof Map ? changes : new Map(changes);
  for (const [i, value] of edits) {
    if (!(Number.isInteger(i) && i >= 0 && i < entries.length)) throw new UsageError(`preset ${num(n)} has parameters 1-${entries.length}`);
    entries[i] = [entries[i][0], value];
  }
  let body;
  try {
    if (name !== null) record.encodeName(name);
    body = edits.size || name !== null ? record.build(parsed.with({ entries, ...(name !== null ? { name } : {}) }), base) : Uint8Array.from(base);
    const ramps = flux === null ? [] : Symbol.iterator in flux ? [...flux] : Object.entries(flux);
    if (ramps.length) body = record.setFlux(body, ramps);
  } catch (e) {
    if (e instanceof ValueError) throw new UsageError(e.message);
    throw e;
  }
  body = withExpression(n, body, expression, session.models);
  return writeJob(session, [[n, body, Source("editor", false, null, base)]], opts, store);
}

// ops.set_expression: assign or unassign parameters to Expression/FLUX (entry index -> [assigned, Min, Max]) on top
// of base (spec AC17, spike S2): only those entries' flag, Min and Max differ from it
export async function setExpression(session, n, changes, base, opts, store) {
  const all = changes instanceof Map ? changes : new Map(changes ?? []);
  if (!all.size) throw new UsageError("no expression change given");
  const body = withExpression(n, Uint8Array.from(base), all, session.models);
  return writeJob(session, [[n, body, Source("editor", false, null, base)]], opts, store);
}

// ops.change_model: change preset n to `model` on top of base, as the pedal does (spec AC15, record.changeModel): its
// parameters go to the model's defaults; the name is kept. Only models with metadata and a known id pair.
export async function changeModel(session, n, model, base, opts, store) {
  const models = session.models;
  if (!models || !models.verified.model_change) throw new UsageError("model change is not verified on a pedal yet");
  const pair = models.pairOf(model);
  const variant = pair !== null ? models.variantFor(pair) : null;
  if (!variant) throw new UsageError(`${repr(model)} can't be chosen: it needs metadata and a known id pair`);
  let body;
  try {
    body = record.changeModel(base, pair, variant);
  } catch (e) {
    if (e instanceof ValueError) throw new UsageError(`preset ${num(n)}: ${e.message}`);
    throw e;
  }
  return writeJob(session, [[n, body, Source("editor", false, null, base)]], opts, store);
}

// ops.rename: rename preset n (1-16 characters, space to '~'), on top of base (spec AC14)
export async function rename(session, n, name, base, opts, store) {
  let body;
  try {
    record.encodeName(name);
    body = record.build(record.parse(base).with({ name }), base);
  } catch (e) {
    if (e instanceof ValueError) throw new UsageError(e.message);
    throw e;
  }
  return writeJob(session, [[n, body, Source("editor", false, null, base)]], opts, store);
}

export async function select(session, n) {
  recordNo(n);
  await session.select(n);
}
