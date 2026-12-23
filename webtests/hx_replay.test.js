// docs/hxone design C9, ADR-H10, task 12: every recorded HX One transcript (tests/transcripts/hx/, made by
// pytest --record-hx from the Python reference on tests/sim_hx.py) replayed against the JS port, web/hxone/.
// The JS sends the same bytes in the same order, given the recorded replies at their recorded virtual times, and
// reaches the same results (values, errors, session state and log, learned pairs) and the same store files.
//
// Each session runs on transport.js's real Wire with the HX One guard; only the port is fake. Each wire has its own
// virtual clock (seconds); the Wire's idle step adds 2 ms, as the Python simulator's clock does. A recorded "recv"
// is delivered once the JS clock has reached the time Python drained it, in the same step, and never before the
// send it followed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { ROOT, bytes, hex } from "./helpers.js";
import { MemFolders, shippedModels, testTrust } from "./hx_store.js";
import { Wire } from "../web/engine/transport.js";
import * as guard from "../web/hxone/guard.js";
import * as ops from "../web/hxone/ops.js";
import { HxSession } from "../web/hxone/session.js";
import { Models } from "../web/hxone/models.js";

const DIR = `${ROOT}tests/transcripts/hx/`;
const BLOBS = JSON.parse(readFileSync(`${DIR}_blobs.json`, "utf8"));
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".json") && f !== "_blobs.json").sort();
const BASE_MS = Date.UTC(2026, 11, 20);  // the recorder's virtual datetime starts at 2026-12-20T00:00:00 UTC

// blob references: "@<hash>" is a stored value; a wire message keeps 9 bytes inline before its "@<hash>"
function unblob(v) {
  if (typeof v === "string" && /^[0-9a-f]*@[0-9a-f]{16}$/.test(v)) { const [head, h] = v.split("@"); return head + BLOBS[h]; }
  if (Array.isArray(v)) return v.map(unblob);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unblob(x)]));
  return v;
}

class ReplayPort {
  constructor(name, entries, clock, onCancel) {
    this.name = name; this.entries = entries; this.clock = clock; this.onCancel = onCancel; this.i = 0;
    this.step = -1;  // the step running: what Python received in a later step isn't delivered yet
    this.output = { send: (raw) => this._sent(raw) };
  }
  _cancels() {
    while (this.i < this.entries.length && this.entries[this.i].dir === "cancel") { this.i += 1; this.onCancel(); }
  }
  _sent(raw) {
    this._cancels();
    const e = this.entries[this.i];
    assert.ok(e, `${this.name}: JS sent ${hex(raw)} after the recorded wire ended`);
    assert.equal(e.dir, "send", `${this.name}: JS sent ${hex(raw).slice(0, 40)} where the recording has a ${e.dir} (#${this.i}, t ${e.t})`);
    assert.equal(hex(raw), e.hex, `${this.name}: send #${this.i} differs (t ${e.t})`);
    this.i += 1;
    if (e.error) throw new Error(e.error);
  }
  refused(raw) {
    this._cancels();
    const e = this.entries[this.i];
    assert.ok(e && e.dir === "refused", `${this.name}: JS's guard refused ${hex(raw).slice(0, 40)}, Python's didn't (#${this.i})`);
    assert.equal(hex(raw), e.hex);
    this.i += 1;
  }
  pending() {
    const out = [];
    for (;;) {
      this._cancels();
      const e = this.entries[this.i];
      if (!e || e.dir !== "recv" || e.s > this.clock.t || e.step > this.step) break;
      out.push({ data: bytes(e.hex), timeStamp: this.clock.t });
      this.i += 1;
    }
    return out;
  }
  present() { return true; }
  close() {}
  done() { this._cancels(); return this.i === this.entries.length; }
}

// Python's values as the recorder normalised them
function norm(v, ctx) {
  if (v === null || v === undefined) return null;
  if (v instanceof Uint8Array) return hex(v);
  if (typeof v !== "object") return v;
  if (v instanceof Error) return { error: v.name, message: v.message, kind: v.kind ?? null };
  if ("outcome" in v && "code" in v) {
    return { code: v.code, outcome: v.outcome, message: v.message, written: [...v.written], skipped: v.skipped.map(([s, w]) => [s, w]),
      needs: v.needs, backup_id: v.backup_id, backup_path: v.backup_path, slot: v.slot,
      ...(v.not_reloaded === null ? {} : { not_reloaded: v.not_reloaded }) };
  }
  if ("invalid" in v && "id" in v && "path" in v) return { path: v.path, id: v.id, invalid: { ...v.invalid } };
  if ("problems" in v && "body" in v) return { n: v.n, body: hex(v.body), problems: [...v.problems] };
  if ("version" in v && "firmware" in v) return { firmware: v.firmware, version: hex(v.version), display: v.display, tested: v.tested };
  if ("current" in v && "unsaved" in v) return { current: v.current, unsaved: v.unsaved };
  throw new Error(`can't normalise ${JSON.stringify(v)} (${ctx})`);
}

const sha256 = async (b) => hex(new Uint8Array(await webcrypto.subtle.digest("SHA-256", b)));

async function replay(file) {
  const doc = unblob(JSON.parse(readFileSync(DIR + file, "utf8")));
  assert.equal(doc.v, 1);
  assert.equal(doc.device, "hxone");
  guard.setChannel(1);
  const trust = await testTrust();
  const data = shippedModels();
  const clocks = new Map();
  const clockOf = (i) => { if (!clocks.has(i)) clocks.set(i, { t: 0 }); return clocks.get(i); };
  let active = null;  // the clock of the running step: the virtual datetime reads it
  const now = () => ({ ms: BASE_MS + Math.round((active ? active.t : 0) * 1e6) / 1000, offset: 0 });
  const stores = new Map();
  const storeFor = (root, broken = false) => {
    if (!stores.has(root)) stores.set(root, new MemFolders({ root, trust, now, broken: broken ? `[Errno 17] File exists: '<tmp>/${root}'` : null }));
    return stores.get(root);
  };
  const cancels = [];  // the cancel flag of the running step's opts
  const ports = [];
  const sessions = doc.sessions.map((s, i) => {
    const clock = clockOf(s.clock);
    const port = new ReplayPort(`${file} wire ${s.wire}`, doc.wire.filter((e) => e.w === s.wire), clock, () => { for (const c of cancels) c.set(); });
    ports.push(port);
    const wire = new Wire(port, guard, { clock: () => clock.t, idle: async () => { clock.t += 0.002; } });
    wire.on_refusal = (raw) => port.refused(raw);
    let models = null;
    if (s.models) {
      const d = { ...data, pairs: { ...data.pairs }, pair_variants: { ...data.pair_variants } };
      for (const k of s.models.without) { delete d.pairs[k]; delete d.pair_variants[k]; }
      models = Models.load(d, Object.keys(s.models.learned).length ? { v: 1, pairs: s.models.learned } : null);
    }
    const session = new HxSession(wire, { models, channel: s.channel, timeout: s.timeout, globalsTimeout: s.globals_timeout });
    session._index = i;
    return session;
  });

  const arg = (v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if ("$session" in v) return sessions[v.$session];
      if ("$models" in v) return v.$models === null ? null : sessions[v.$models].models;
      if ("$cap" in v) return guard._tokenForTests();
      if ("$cancel" in v) { const c = new ops.CancelFlag(v.$cancel); cancels.push(c); return c; }
    }
    return v;
  };
  const opts = (o) => { const c = new ops.CancelFlag(o.cancel); cancels.push(c); return ops.Opts({ ...o, cancel: c }); };
  const source = (s) => ops.Source(s.kind, s.trusted, s.firmware, s.base === null ? null : bytes(s.base));
  const backupRef = (p) => { const at = p.lastIndexOf("/"); return { store: storeFor(p.slice(0, at)), id: p.slice(at + 1) }; };

  for (const [i, step] of doc.steps.entries()) {
    const want = doc.results[i];
    const where = `${file} step ${i} (${step.op})`;
    const s = step.session !== undefined ? sessions[step.session] : null;
    if (step.clock !== undefined && step.clock !== null) {
      const c = clockOf(step.clock);
      assert.ok(c.t <= step.s + 1e-9, `${where}: the JS clock (${c.t}) ran past Python's (${step.s})`);
      c.t = step.s;
      active = c;
    }
    cancels.length = 0;
    for (const p of ports) p.step = i;
    const a = step.args;
    const root = () => storeFor(a.backup_root, step.root_is_a_file === true);
    const run = {
      "session.connect": () => s.connect(),
      "session.ping": () => s.ping(a.ch),
      "session.count": () => s.count(),
      "session.query_state": () => s.queryState(),
      "session.poll": () => s.poll(),
      "session.read_name": () => s.readName(a.n),
      "session.read_record": () => s.readRecord(a.n),
      "session.select": () => s.select(a.n),
      "session.write_record": () => s.writeRecord(a.n, bytes(a.body), arg(a.cap)),
      "session.cc": () => s.cc(a.num, a.value),
      "session.set_channel": () => s.setChannel(a.n),
      backup: () => ops.backup(s, root(), a.cancel === undefined ? null : arg(a.cancel)),
      import_file: () => ops.importFile(bytes(a.data), root(), arg(a.models)),
      write_job: () => ops.writeJob(s, a.records.map(([slot, body, src]) => [slot, bytes(body), source(src)]), opts(a.opts), root()),
      restore: () => ops.restore(s, backupRef(a.backup_path), opts(a.opts), root(),
        { slots: a.slots ?? null, globals_: a.globals_ ?? false, to: a.to ?? null }),
      copy: () => ops.copy(s, a.a, a.b, opts(a.opts), root()),
      swap: () => ops.swap(s, a.a, a.b, opts(a.opts), root()),
      edit: () => ops.edit(s, a.n, a.changes, bytes(a.base), opts(a.opts), root(), { expression: a.expression ?? null, flux: a.flux ?? null }),
      set_expression: () => ops.setExpression(s, a.n, a.changes, bytes(a.base), opts(a.opts), root()),
      change_model: () => ops.changeModel(s, a.n, a.model, bytes(a.base), opts(a.opts), root()),
      rename: () => ops.rename(s, a.n, a.name, bytes(a.base), opts(a.opts), root()),
      select: () => ops.select(s, a.n),
      read: () => ops.read(s, a.n),
    }[step.op];
    assert.ok(run, `${where}: no JS counterpart`);
    let value;
    try { value = norm(await run(), where); } catch (e) {
      if (e instanceof assert.AssertionError) throw e;
      value = norm(e, where);
      if (!want.value || !("error" in want.value)) throw e;
    }
    assert.deepEqual(value, want.value, `${where}: result`);
    if (s) {
      assert.deepEqual(norm(s.state), want.state, `${where}: state`);
      if (want.learned !== undefined) assert.deepEqual(s.models.export().pairs, want.learned, `${where}: learned pairs`);
    }
    active = null;
  }
  for (const [i, s] of sessions.entries()) {
    const logs = doc.results.flatMap((r, k) => (doc.steps[k].session === i ? r.log : []));
    assert.deepEqual(s.log, logs, `${file}: session ${i} log`);
  }
  for (const p of ports) assert.ok(p.done(), `${p.name}: the JS stopped at wire entry ${p.i} of ${p.entries.length}`);
  const files = [];
  for (const st of stores.values()) {
    for (const [name, fs] of st.folders) for (const [f, b] of fs) files.push({ path: `${st.root}/${name}/${f}`, sha256: await sha256(b) });
  }
  const byPath = (x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0);
  assert.deepEqual(files.sort(byPath), [...doc.store].sort(byPath), `${file}: store`);
  return doc;
}

test("every HX One transcript is recorded (C9)", () => {
  assert.ok(FILES.length >= 87, `${FILES.length} transcripts`);
});

for (const file of FILES) {
  test(`hx replay: ${file.replace(/\.json$/, "")}`, async () => { await replay(file); });
}
