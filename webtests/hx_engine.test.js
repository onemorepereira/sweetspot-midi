// docs/hxone design ADR-H10, task 13: web/hxone/engine.js has no Python reference (the CLI has no
// keep-alive), so it is tested here alone, on a fake clock, against the JS HX One simulator (webtests/hx_sim.js)
// behind transport.js's real Wire: the queue, the 2 s state-query poll (live state and keep-alive, spec AC4 amended)
// that pauses during jobs, three unanswered queries, and recovery after a failed job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { MemFolders, shippedModels, testTrust } from "./hx_store.js";
import { SimHx } from "./hx_sim.js";
import { Wire } from "../web/engine/transport.js";
import * as guard from "../web/hxone/guard.js";
import * as codec from "../web/hxone/codec.js";
import { Models } from "../web/hxone/models.js";
import * as record from "../web/hxone/record.js";
import { createHxEngine, TEXT } from "../web/hxone/engine.js";

const HX1B = new Uint8Array(readFileSync(`${ROOT}tests/fixtures/hxone/HX One.hx1b`));

// timers on a fake clock: advance() runs what is due, in time order, letting promises settle between timers
class FakeTimers {
  constructor() { this.now = 0; this._t = []; this._id = 0; }
  setTimeout(fn, ms = 0) { const id = ++this._id; this._t.push({ id, at: this.now + Math.max(0, ms), fn }); return id; }
  clearTimeout(id) { this._t = this._t.filter((t) => t.id !== id); }
  async _settle() { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); }
  async advance(ms) {
    const end = this.now + ms;
    for (;;) {
      await this._settle();
      this._t.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this._t[0];
      if (!next || next.at > end) break;
      this._t.shift();
      this.now = next.at;
      next.fn();
    }
    this.now = end;
    await this._settle();
  }
  // advance until the promise settles (or max ms pass)
  async until(promise, max = 120_000) {
    let done = false, value, error;
    promise.then((v) => { done = true; value = v; }, (e) => { done = true; error = e; });
    for (let t = 0; t < max && !done; t += 10) await this.advance(10);
    assert.ok(done, "the operation never finished");
    if (error) throw error;
    return value;
  }
}

async function setup({ sim: simOpts = {} } = {}) {
  guard.setChannel(1);
  const timers = new FakeTimers();
  const sim = new SimHx(HX1B, simOpts);
  const q = [];
  let present = true, closed = false;
  sim.onreply = (data, delay) => timers.setTimeout(() => { if (present) q.push({ data, timeStamp: timers.now / 1000 }); }, delay);
  const port = { output: { send: (raw) => sim.receive(raw) }, pending: () => q.splice(0), present: () => present, close() { closed = true; } };
  const open = async () => {
    const wire = new Wire(port, guard, { clock: () => timers.now / 1000, idle: () => new Promise((r) => timers.setTimeout(r, 2)) });
    return { wire, close() { port.close(); }, present: () => present };
  };
  const trust = await testTrust();
  const store = new MemFolders({ trust, now: () => ({ ms: Date.UTC(2026, 11, 20) + timers.now, offset: 0 }) });
  store.list = async () => [...store.folders.keys()];
  store.remove = async (n) => { store.folders.delete(n); };
  const pushed = [];
  let bumps = 0;
  const meta = { get: async () => undefined, put: async () => {}, bump_refusals: async () => ++bumps };
  const engine = createHxEngine({ open, store, models: Models.load(shippedModels()), meta, push: (m) => pushed.push(m),
    clock: () => timers.now / 1000, timers, hms: () => "12:00:00" });
  await engine.load();
  return { timers, sim, engine, pushed, store, unplug: () => { present = false; }, replug: () => { present = true; }, closed: () => closed };
}

// the preset scan queued after connect (docs/hxone-ui design R18, R28): advance until it has read every slot
async function scanned(timers, engine, max = 60_000) {
  for (let t = 0; t < max; t += 10) {
    if (engine.state.presets && engine.state.presets.every((p) => p !== null) && !engine.state.busy_with) return engine.state.presets;
    await timers.advance(10);
  }
  throw new Error("the preset scan never finished");
}
const isRecordRead = (h) => /^f000010c25054d01..00000b000c/.test(h);

const ch0 = (sim, cmd) => sim.received.filter((h) => { const m = codec.parse(Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16))); return m && m.ch === 0 && codec.words(m.payload)[0] === cmd; }).length;
const queries = (sim) => ch0(sim, 0xD);  // the state query's first half (D 4 0); its 1E follows at once
const pings0 = (sim) => ch0(sim, 1);

test("connect: the AC3 sequence, then the 128 names; state for the UI", async () => {
  const { timers, sim, engine } = await setup();
  const st = await timers.until(engine.submit("connect"));
  assert.equal(st.status, "connected");
  assert.equal(st.display, "3.83");
  assert.equal(st.tested, true);
  assert.equal(st.current, 0);
  assert.equal(st.unsaved, null);
  assert.equal(st.names.length, 128);
  assert.equal(st.names[0], "Glow Plug");
  assert.equal(sim.received[0], "f07e7f0601f7");
  // connect's own messages: the AC3 sequence and the 128 names (the preset scan is a job of its own: R28)
  assert.equal(sim.received.findIndex(isRecordRead), 6 + 128, "the scan starts after connect's messages");
  engine.stop();
});

test("R18/R28: the preset scan after connect: every slot's pair, model and category, with its progress", async () => {
  const { timers, sim, engine, pushed } = await setup();
  await timers.until(engine.submit("connect"));
  const presets = await scanned(timers, engine);
  assert.equal(sim.received.filter(isRecordRead).length, 128);
  assert.equal(engine.state.status, "connected");
  assert.deepEqual(engine.state.presets[10], { pair: engine.state.presets[10].pair, model: "Adriatic Delay", category: "delay" });
  assert.equal(presets[14].model, "3 OSC Synth");
  assert.equal(presets[14].category, "pitch");
  assert.equal(presets[15].category, "wah");
  assert.equal(presets[0].model, "Kinky Boost");  // a seeded pair (docs/hxone-ui R33)
  assert.ok(presets.every((p) => p.category && Array.isArray(p.pair)));
  const scans = pushed.filter((m) => m.type === "state" && m.progress && m.progress.op === "scan").map((m) => m.progress.n);
  assert.equal(scans[0], 0);
  assert.equal(engine.state.scan, null, "over");
  assert.ok(pushed.filter((m) => m.type === "state" && m.presets?.some((p) => p === null)).every((m) => m.scan !== null), "said to be going on until every slot is read");
  assert.equal(scans.at(-1), 127);
  assert.ok(pushed.some((m) => m.type === "state" && m.busy_with === "scan"));
  engine.stop();
});

test("R18: the scan's reads are the Python reference's record reads, byte for byte (the full-backup transcript)", async () => {
  const doc = JSON.parse(readFileSync(`${ROOT}tests/transcripts/hx/test_hx_scenarios.py_test_full_backup_is_the_owners_file_byte_for_byte.json`, "utf8"));
  const blobs = JSON.parse(readFileSync(`${ROOT}tests/transcripts/hx/_blobs.json`, "utf8"));
  const unblob = (v) => (/^[0-9a-f]*@[0-9a-f]{16}$/.test(v) ? v.split("@")[0] + blobs[v.split("@")[1]] : v);
  const python = doc.wire.filter((e) => e.dir === "send").map((e) => unblob(e.hex));
  // Python: connect (6 messages), then the backup's record reads 0-128, each with its ping. The JS: connect, 128 names (whose 128
  // sequence numbers wrap back to the same one), then the scan's reads 0-127.
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  assert.deepEqual(sim.received.slice(0, 6), python.slice(0, 6));
  const ch1 = (h) => h.startsWith("f000010c25054d01");  // not the poll's state queries
  assert.deepEqual(sim.received.slice(6 + 128).filter(ch1), python.slice(6, 6 + 2 * 128));
  engine.stop();
});

test("R18/R28: the scan yields to the owner's jobs; opening a preset re-reads its slot; a write's read-back updates the slots it wrote", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  while (!(engine.state.progress && engine.state.progress.op === "scan" && engine.state.progress.n >= 3)) await timers.advance(1);
  await timers.until(engine.submit("select", { n: 9 }));
  assert.notEqual(engine.state.scan, null);
  assert.ok(engine.state.presets.some((p) => p === null), "the select ran before the scan finished");
  const presets = await scanned(timers, engine);
  assert.equal(sim.received.filter(isRecordRead).length, 128, "the scan went on where it stopped");
  // a model change made on the pedal itself shows when the preset is opened
  sim.presets[20] = Uint8Array.from(sim.presets[10]);
  assert.equal(presets[20].category, "distortion");
  await timers.until(engine.submit("read", { n: 20 }));
  assert.equal(engine.state.presets[20].model, "Adriatic Delay");
  // Copy 014 (3 OSC Synth) onto 030: the copy's read-back updates 030
  const res = await timers.until(engine.submit("copy", { a: 14, b: 30 }));
  assert.equal(res.code, 0, res.message);
  assert.deepEqual(engine.state.presets[30], engine.state.presets[14]);
  // and the result says what was read back, for the editor to go on from
  assert.deepEqual(Object.keys(res.read_back), ["30"]);
  assert.ok(codec.equal(res.read_back[30].body, sim.presets[30]) && res.read_back[30].problems.length === 0);
  engine.stop();
});

test("R28: a failed read leaves that slot unknown, the app connected, and the rest of the scan going", async () => {
  const { timers, sim, engine } = await setup();
  const read = sim._read.bind(sim);
  sim._read = (n) => (n === 7 ? undefined : read(n));  // slot 7 never answers (the session times out)
  await timers.until(engine.submit("connect"));
  const presets = await scanned(timers, engine);
  assert.deepEqual(presets[7], { pair: null, model: null, category: "unknown" });
  assert.notEqual(presets[8].pair, null, "the scan went on after the failed read");
  assert.ok(presets.filter((p) => p.category === "unknown").length < 20);
  assert.equal(engine.state.status, "connected");
  sim._read = read;
  await timers.until(engine.submit("read", { n: 7 }));  // retried when it is opened
  assert.notEqual(engine.state.presets[7].pair, null);
  engine.stop();
});

test("AC4 (amended): the state query every 2 s while idle, and no ping; three unanswered in a row: not answering", async () => {
  const { timers, sim, engine, closed } = await setup();
  await timers.until(engine.submit("connect"));
  const base = queries(sim), pings = pings0(sim);
  await timers.advance(20_000);
  assert.equal(queries(sim) - base, 10, "one state query per 2 s");
  assert.equal(pings0(sim), pings, "the poll replaced the keep-alive ping");
  assert.equal(engine.state.status, "connected");
  sim.silent = true;
  await timers.advance(6_000);  // three queries go unanswered
  assert.equal(engine.state.status, "connected");
  await timers.advance(2_000);  // the third miss is counted at the next tick
  assert.equal(engine.state.status, "not_answering");
  assert.equal(engine.state.message, TEXT.not_answering);
  assert.ok(closed());
  const sent = sim.received.length;
  await timers.advance(30_000);
  assert.equal(sim.received.length, sent, "nothing more is sent");
  sim.silent = false;
  const st = await timers.until(engine.submit("connect"));
  assert.equal(st.status, "connected");
  engine.stop();
});

test("AC4: two missed replies then an answer: the count starts again", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await timers.advance(2_000);  // the first query
  sim.silent = true;
  await timers.advance(4_000);  // two go unanswered
  sim.silent = false;
  await timers.advance(2_000);  // the next is answered
  sim.silent = true;
  await timers.advance(4_000);  // two more unanswered: still under three in a row
  assert.equal(engine.state.status, "connected");
  sim.silent = false;
  engine.stop();
});

test("AC4: the poll pauses during a job and never holds it up; the job's own timeouts apply (the globals write's ~17 s ack)", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  // the scan pauses the poll too: left waiting, it would go on after the restore and could take the next tick
  await scanned(timers, engine);
  const ref = await timers.until(engine.submit("backup"));
  const before = queries(sim);
  const job = engine.submit("restore", { id: ref.id, slots: [], globals_: true });
  await timers.advance(100);
  assert.equal(engine.state.busy_with, "restore");
  let during = null;
  const res = await timers.until(job.then((r) => { during = queries(sim); return r; }));
  assert.equal(res.code, 0, res.message);
  assert.deepEqual(res.written, ["globals"]);
  assert.equal(during, before, "no polled state query during the 17 s job");
  assert.equal(engine.state.status, "connected");
  const after = queries(sim);
  await timers.advance(2_000);
  assert.equal(queries(sim), after + 1, "polling resumes after the job");
  engine.stop();
});

test("AC4: a job submitted while a polled query's reply is still unhandled runs at once", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  const q = queries(sim);
  while (queries(sim) === q) await timers.advance(10);  // a polled query has just gone out
  const start = timers.now;
  await timers.until(engine.submit("select", { n: 7 }));
  assert.ok(timers.now - start < 200, `the select took ${timers.now - start} ms`);
  assert.deepEqual(sim.selects, [7]);
  assert.equal(engine.state.current, 7);
  engine.stop();
});

test("AC4 (amended): the current preset follows a change made on the pedal within one poll; nothing is pushed", async () => {
  const { timers, sim, engine, pushed } = await setup();
  await timers.until(engine.submit("connect"));
  const n = pushed.length;
  sim.ownerSelect(9);
  sim.ownerEdit();
  await timers.advance(300);
  assert.equal(engine.state.current, 0, "the pedal tells nothing until asked");
  await timers.advance(2_000);
  assert.equal(engine.state.current, 9);
  assert.equal(engine.state.unsaved, null, "an edit on the pedal is never known");
  assert.ok(pushed.slice(n).some((m) => m.type === "state" && m.current === 9));
  engine.stop();
});

test("AC4 (amended): our own select reports the preset clean until the next poll makes it unknown", async () => {
  const { timers, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await timers.advance(2_100);
  await timers.until(engine.submit("select", { n: 4 }));
  await timers.advance(100);  // the select's notification (40 ms)
  assert.deepEqual([engine.state.current, engine.state.unsaved], [4, false]);
  await timers.advance(2_300);  // a poll, and the pump that handles its reply
  assert.deepEqual([engine.state.current, engine.state.unsaved], [4, null]);
  engine.stop();
});

test("the queue runs jobs one at a time, in order", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  const order = [];
  const a = engine.submit("select", { n: 5 }).then(() => order.push(5));
  const b = engine.submit("select", { n: 6 }).then(() => order.push(6));
  const c = engine.submit("read", { n: 6 }).then((r) => { order.push("read"); return r; });
  const r = await timers.until(Promise.all([a, b, c]).then((x) => x[2]));
  assert.deepEqual(order, [5, 6, "read"]);
  assert.deepEqual(sim.selects, [5, 6]);
  assert.equal(r.body.length, 1440);
  assert.equal(engine.state.current, 6);
  engine.stop();
});

test("a failed write leaves the session spent; the next job starts a fresh one; the safety backup is kept", async () => {
  const { timers, sim, engine, store } = await setup();
  await timers.until(engine.submit("connect"));
  sim.dropAck = 30;
  const res = await timers.until(engine.submit("copy", { a: 1, b: 30 }));
  assert.equal(res.code, 5);
  assert.ok(store.folders.has(res.backup_id));
  sim.dropAck = null;
  await timers.until(engine.submit("select", { n: 3 }));
  assert.equal(engine.state.current, 3);
  const back = await timers.until(engine.submit("restore", { id: res.backup_id }));
  assert.equal(back.code, 0, back.message);
  assert.deepEqual(back.written, [30]);
  engine.stop();
});

test("R38: another program's read answered before ours: opening the preset fails, and nothing of it is kept", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  const presets = await scanned(timers, engine);
  const name = engine.state.names[20], read = sim._read.bind(sim);
  sim._read = (n) => { sim._read = read; read(5); read(n); };
  await assert.rejects(timers.until(engine.submit("read", { n: 20 })), /another program/);
  assert.deepEqual([engine.state.names[20], engine.state.presets[20]], [name, presets[20]]);
  const r = await timers.until(engine.submit("read", { n: 20 }));
  assert.ok(codec.equal(r.body, sim.presets[20]));
  engine.stop();
});

test("R41: after a failed job the session recovers by itself: polling goes on and the current preset follows the pedal", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  sim.dropAck = 30;
  assert.equal((await timers.until(engine.submit("copy", { a: 1, b: 30 }))).code, 5);
  sim.ownerSelect(77);
  await timers.advance(4_300);
  assert.deepEqual([engine.state.status, engine.state.current, engine.state.busy_with], ["connected", 77, null]);
  const q = queries(sim);
  await timers.advance(4_000);
  assert.equal(queries(sim) - q, 2, "polling every 2 s again");
  engine.stop();
});

test("R41: the pedal silent after a failed job: three tries, then not answering; one that is answered starts the count again", async () => {
  for (const back of [false, true]) {
    const { timers, sim, engine } = await setup();
    await timers.until(engine.submit("connect"));
    await scanned(timers, engine);
    sim.silent = true;
    await assert.rejects(timers.until(engine.submit("read", { n: 1 })), /did not answer/);
    const tries = () => sim.received.filter((h) => h === "f07e7f0601f7").length - 1;
    for (let t = 0; t < 20_000 && tries() < 2; t += 100) await timers.advance(100);
    assert.equal(tries(), 2);
    await timers.advance(1_900);
    assert.equal(engine.state.status, "connected", "two tries unanswered");
    if (back) {
      sim.silent = false;
      await timers.advance(4_000);
      sim.silent = true;
      await timers.advance(2_000);
      await assert.rejects(timers.until(engine.submit("read", { n: 1 })), /did not answer/);  // a new failure, a new count
      const before = tries();
      for (let t = 0; t < 20_000 && tries() < before + 2; t += 100) await timers.advance(100);
      await timers.advance(1_900);
      assert.equal(engine.state.status, "connected", "two tries unanswered again, not three");
    } else {
      await timers.advance(6_000);
      assert.deepEqual([engine.state.status, engine.state.message], ["not_answering", TEXT.not_answering]);
      assert.equal(tries(), 3);
    }
    engine.stop();
  }
});

test("AC9: any failure after a write was sent is state unknown, with the safety backup; one before it is thrown", async () => {
  for (const when of ["after", "before"]) {
    const { timers, sim, engine, store } = await setup();
    await timers.until(engine.submit("connect"));
    await scanned(timers, engine);
    const learn = engine.models.learn.bind(engine.models);
    engine.models.learn = (b) => { if (when === "before" || sim.writes.length) throw new Error("the browser's storage is full."); return learn(b); };
    const job = timers.until(engine.submit("copy", { a: 10, b: 20 }));
    if (when === "before") {
      await assert.rejects(job, /storage is full/);
      assert.deepEqual(sim.writes, []);
    } else {
      const res = await job;
      assert.deepEqual([res.code, res.outcome, res.slot, sim.writes], [5, "failed", 20, [20]]);
      assert.match(res.message, /storage is full\. Its state is unknown/);
      assert.ok(store.folders.has(res.backup_id));
    }
    engine.stop();
  }
});

test("AC10: Stop takes effect while the restore waits behind the preset scan, and while its presets are backed up", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  const ref = await timers.until(engine.submit("backup"));
  await timers.until(engine.submit("connect"));
  await timers.advance(4);
  assert.equal(engine.state.busy_with, "scan");
  const queued = engine.submit("restore", { id: ref.id, opts: DISCARD });
  engine.submit("cancel");
  const r = await timers.until(queued);
  assert.deepEqual([r.code, r.outcome, r.written, sim.writes], [0, "cancelled", [], []]);
  // while it backs up the presets it would write
  const running = engine.submit("restore", { id: ref.id, opts: DISCARD });
  while (!(engine.state.progress?.step === "backup" && engine.state.progress.slot === 9)) await timers.advance(1);
  engine.submit("cancel");
  const r2 = await timers.until(running);
  assert.deepEqual([r2.outcome, r2.written, sim.writes], ["cancelled", [], []]);
  // the next one isn't stopped by it
  assert.equal((await timers.until(engine.submit("restore", { id: ref.id, slots: [5], opts: DISCARD }))).outcome, "ok");
  engine.stop();
});

test("R42: the rail's names follow the pedal: after a job that failed partway, and when a preset renamed on the pedal is read", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  const ref = await timers.until(engine.submit("backup"));
  const nameOf = (n) => record.parse(sim.presets[n]).name;
  const shows = (n) => [engine.state.names[n], engine.state.presets[n].model];
  const before = [5, 6, 7].map(shows);
  for (const n of [5, 6, 7]) sim.presets[n] = Uint8Array.from(sim.presets[14]);  // renamed, and another model, on the pedal
  await timers.until(engine.submit("read", { n: 7 }));
  assert.deepEqual(shows(7), [nameOf(14), "3 OSC Synth"], "opened");
  await timers.until(engine.submit("read", { n: 5 }));
  await timers.until(engine.submit("read", { n: 6 }));
  sim.dropAck = 7;  // 005 and 006 are written and checked; 007 is written, but its ack never comes
  const res = await timers.until(engine.submit("restore", { id: ref.id, slots: [5, 6, 7], opts: DISCARD }));
  assert.deepEqual([res.code, res.written, res.slot], [5, [5, 6], 7]);
  sim.dropAck = null;
  await timers.advance(6_000);
  assert.deepEqual([5, 6, 7].map(shows), before);
  engine.stop();
});

test("R42: a pedal silent for a while after a failed write: the presets left unread are read once it answers, and the scan ends", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  while (engine.state.scan !== 40) await timers.advance(1);  // the scan waits behind the copy
  const job = engine.submit("copy", { a: 1, b: 30, opts: DISCARD });
  while (!sim.writes.length) await timers.advance(1);
  sim.silent = true;
  assert.equal((await timers.until(job)).code, 5);
  await timers.advance(2_500);  // the first fresh session gets no answer
  assert.equal(engine.state.status, "connected");
  sim.silent = false;
  await timers.advance(60_000);
  assert.deepEqual([engine.state.status, engine.state.scan, engine.state.busy_with], ["connected", null, null]);
  assert.equal(engine.state.presets.filter((p) => p === null).length, 0, "every preset read");
  assert.equal(engine.state.names[30], record.parse(sim.presets[30]).name);
  engine.stop();
});

test("a backup in use by a restore can't be deleted; once the restore is over it can", async () => {
  const { timers, sim, engine, store } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  const { id } = await timers.until(engine.submit("backup"));
  const job = engine.submit("restore", { id, slots: [5, 6], opts: DISCARD });
  for (let t = 0; t < 10_000 && !sim.writes.length; t++) await timers.advance(1);
  assert.deepEqual(sim.writes, [5], "the restore is halfway");
  await assert.rejects(engine.submit("backup_delete", { id }), /in use by the running job/);
  assert.ok(store.folders.has(id));
  assert.equal((await timers.until(job)).outcome, "ok");
  await engine.submit("backup_delete", { id });
  assert.ok(!store.folders.has(id));
  engine.stop();
});

test("AC6: a refused message is pushed to the log and counted; nothing is sent", async () => {
  const { timers, sim, engine, pushed } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  const n = sim.received.length;
  await assert.rejects(timers.until(engine.submit("cc", { num: 72, value: 0 })), (e) => e.kind === "internal");
  await timers.advance(10);
  assert.equal(sim.received.length, n);
  const r = pushed.find((m) => m.type === "refusal");
  assert.ok(r && /CC72/.test(r.reason));
  assert.equal(engine.state.refusals_total, 1);
  await timers.until(engine.submit("cc", { num: 4, value: 0 }));
  assert.deepEqual(sim.ccs.at(-1), [4, 0, 1]);
  await timers.until(engine.submit("set_channel", { n: 3 }));
  await timers.until(engine.submit("cc", { num: 2, value: 127 }));
  assert.deepEqual(sim.ccs.at(-1), [2, 127, 3]);
  engine.stop();
});

test("an unplug while idle is noticed by the poll: lost, and a reconnect when the port is back", async () => {
  const { timers, engine, unplug, replug } = await setup();
  await timers.until(engine.submit("connect"));
  unplug();
  await timers.advance(500);
  assert.equal(engine.state.status, "lost");
  assert.equal(engine.state.message, TEXT.lost);
  replug();
  engine.port_changed(true);
  await timers.advance(3000);
  assert.equal(engine.state.status, "connected");
  engine.stop();
});

test("store operations work without a pedal: import, list, export, learned models", async () => {
  const { timers, engine } = await setup();
  const ref = await timers.until(engine.submit("import", { data: HX1B }));
  assert.match(ref.id, /^hxone-file-/);
  const list = await timers.until(engine.submit("backups_list"));
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, "file");
  assert.equal(list[0].trusted, false);
  assert.equal(list[0].names[0], "Glow Plug");
  const ex = await timers.until(engine.submit("backup_export", { id: ref.id }));
  assert.equal(ex.kind, "hx1b");
  assert.equal(ex.bytes.length, 187313);
  assert.deepEqual(await timers.until(engine.submit("models_export")), { v: 1, pairs: {}, pair_variants: {} });
  await assert.rejects(timers.until(engine.submit("name_pair", { pair: [1, 2], model: "Comet Trails" })), /Read a preset that uses this model first/);
  await timers.until(engine.submit("backup_delete", { id: ref.id }));
  assert.equal((await timers.until(engine.submit("backups_list"))).length, 0);
});

// ---- R35 (docs/hxone-ui design): the pedal's current preset is reloaded after a write ----------------------
const DISCARD = { discard_pedal_edits: true };
const FLUX_EDIT = { on_ms: 2500, on_sync: 0, on_curve: 8 };
const saveFlux = (engine, sim, n, opts = DISCARD) => engine.submit("save", { n, base: sim.presets[n], flux: FLUX_EDIT, opts });
// run fn once record n's write has reached the pedal
function onWrite(sim, n, fn) {
  const chunk = sim._chunk.bind(sim);
  sim._chunk = (m) => { const before = sim.writes.length; chunk(m); if (sim.writes.length > before && sim.writes.at(-1) === n) fn(); };
}

test("R35: a save of the current preset asks first, then reloads it; the poll goes on and makes unsaved unknown again", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  assert.equal((await timers.until(saveFlux(engine, sim, 0, {}))).needs, "discard_pedal_edits");
  assert.deepEqual([sim.writes, sim.selects], [[], []]);
  for (const _ of [1, 2]) {  // two saves in a row
    const res = await timers.until(saveFlux(engine, sim, 0));
    assert.deepEqual([res.code, res.not_reloaded], [0, null]);
    assert.ok(codec.equal(sim.loaded, sim.presets[0]));
    assert.deepEqual([engine.state.current, engine.state.unsaved], [0, false]);
  }
  assert.deepEqual([sim.writes, sim.selects], [[0, 0], [0, 0]]);
  const q = queries(sim);
  await timers.advance(4_000);
  assert.equal(queries(sim) - q, 2, "polling every 2 s again");
  await timers.advance(300);
  assert.deepEqual([engine.state.status, engine.state.current, engine.state.unsaved], ["connected", 0, null]);
  assert.deepEqual(sim.selects, [0, 0]);
  engine.stop();
});

test("R35: another preset picked on the pedal during the job stays", async () => {
  const { timers, sim, engine } = await setup();
  await timers.until(engine.submit("connect"));
  await scanned(timers, engine);
  onWrite(sim, 0, () => sim.ownerSelect(50));
  const res = await timers.until(saveFlux(engine, sim, 0));
  assert.deepEqual([res.code, res.not_reloaded, sim.selects, sim.current, engine.state.current], [0, null, [], 50, 50]);
  engine.stop();
});

for (const knob of ["dropState", "dropSelect"]) {
  test(`R35: a reload that fails (${knob}) leaves the save a success, and what it wrote is still read back`, async () => {
    const { timers, sim, engine } = await setup();
    await timers.until(engine.submit("connect"));
    await scanned(timers, engine);
    onWrite(sim, 0, () => { sim[knob] = true; });
    const job = engine.submit("save", { n: 0, base: sim.presets[0], name: "New", flux: FLUX_EDIT, opts: DISCARD });
    while (!sim.writes.length) await timers.advance(1);
    await timers.advance(1_000);
    sim[knob] = false;  // the pedal answers again, after the request that got no reply
    const res = await timers.until(job);
    assert.deepEqual([res.code, res.outcome, res.message, res.not_reloaded],
      [0, "ok", "Wrote 000, checked.", "Select it on the pedal to hear the change."]);
    assert.ok(codec.equal(res.read_back[0].body, sim.presets[0]));
    assert.equal(engine.state.names[0], "New");
    assert.equal(engine.state.status, "connected");
    assert.deepEqual(sim.selects, []);
    engine.stop();
  });
}

test("R35: the pedal goes silent, or is unplugged, right after the read-back: the save is still a success", async () => {
  for (const how of ["silent", "unplugged"]) {
    const { timers, sim, engine, unplug } = await setup();
    await timers.until(engine.submit("connect"));
    await scanned(timers, engine);
    const receive = sim.receive.bind(sim);
    let back = false;  // the read-back is over with the ping that follows it (R38)
    sim.receive = (raw) => {
      receive(raw);
      if (back) { if (how === "silent") sim.silent = true; else timers.setTimeout(unplug, 1); }
      back = sim.writes.length > 0 && isRecordRead(codec.hex(Uint8Array.from(raw)));
    };
    const res = await timers.until(saveFlux(engine, sim, 0));
    assert.deepEqual([res.code, res.not_reloaded, res.read_back], [0, "Select it on the pedal to hear the change.", {}], how);
    engine.stop();
  }
});

// ---- U15 (docs/hxone-ui spec): every preset switch is in the log, with its cause ----------------------------
const logs = (pushed) => pushed.filter((m) => m.type === "log").map((m) => m.line);
// run fn and give the log lines it added
async function logged(pushed, fn) { const n = logs(pushed).length; await fn(); return logs(pushed).slice(n); }
async function ready(opts) {
  const got = await setup(opts);
  await got.timers.until(got.engine.submit("connect"));
  await scanned(got.timers, got.engine);
  await got.timers.advance(2_300);
  return got;
}

test("U15: a select is logged once, with its time, number, name and cause, and is never taken for the pedal's own", async () => {
  const { timers, sim, engine, pushed } = await ready();
  assert.deepEqual(logs(pushed), ["12:00:00 connected: the pedal is on 000 Glow Plug"]);
  assert.deepEqual(await logged(pushed, async () => {
    await timers.until(engine.submit("select", { n: 126, cause: "Enter in the list" }));
    await timers.advance(20_000);  // ten polls say 126: nothing more
  }), ["12:00:00 select 126 Talking Robot: Enter in the list"]);
  // two in a row: the first one's late notification isn't a change made on the pedal
  assert.deepEqual(await logged(pushed, async () => {
    await timers.until(Promise.all([engine.submit("select", { n: 5, cause: "Enter in the list" }), engine.submit("select", { n: 6, cause: "Select on pedal" })]));
    await timers.advance(6_000);
  }), ["12:00:00 select 005 Script Mod Phase: Enter in the list", "12:00:00 select 006 Trinity Chorus: Select on pedal"]);
  assert.deepEqual(sim.selects, [126, 5, 6]);
  engine.stop();
});

test("U15: a change the app didn't ask for is logged once, as such; polling an unchanged preset logs nothing", async () => {
  const { timers, sim, engine, pushed } = await ready();
  assert.deepEqual(await logged(pushed, () => timers.advance(60_000)), []);
  assert.deepEqual(await logged(pushed, async () => { sim.ownerSelect(126); await timers.advance(60_000); }),
    ["12:00:00 the pedal went from 000 Glow Plug to 126 Talking Robot, and Sweetspot didn't ask for it: by hand, by itself or by another program"]);
  assert.deepEqual(sim.selects, []);
  engine.stop();
});

test("U15: a state reply still on its way when the app selects a preset isn't a change; one made by hand after it is", async () => {
  const { timers, sim, engine, pushed } = await ready();
  const send = sim.onreply;
  const q = queries(sim);
  let late = null;
  sim.onreply = (d, t) => { if (late === null && codec.parse(d)?.ch === 0) late = d; else send(d, t); };
  while (queries(sim) === q) await timers.advance(10);
  await timers.advance(20);
  assert.ok(late, "a polled reply is held back");
  assert.deepEqual(await logged(pushed, async () => {
    await timers.until(engine.submit("select", { n: 9, cause: "Enter in the list" }));
    send(late, 0);  // it says 000, from before the select
    await timers.advance(6_000);
  }), ["12:00:00 select 009 Heliosphere: Enter in the list"]);
  assert.equal(engine.state.current, 9);
  assert.equal((await logged(pushed, async () => { sim.ownerSelect(3); await timers.advance(4_300); })).length, 1);
  engine.stop();
});

test("U15: a select that gets no answer is logged; if the pedal took it all the same, the change is told as the app's", async () => {
  for (const took of [false, true]) {
    const { timers, sim, engine, pushed } = await ready();
    const select = sim._select.bind(sim);
    sim._select = (n) => { if (took) sim.ownerSelect(n); };
    const lines = await logged(pushed, async () => {
      await assert.rejects(timers.until(engine.submit("select", { n: 9, cause: "Select on pedal" })));
      sim._select = select;
      await timers.until(engine.submit("read", { n: 1 }));  // the next job's fresh session asks for the state
      await timers.advance(10_000);
    });
    assert.deepEqual(lines, [
      "12:00:00 select 009 Heliosphere: Select on pedal. It failed: HX One did not answer select 009 within 2s.",
      "12:00:00 starting a fresh session after the last error",
      ...(took ? ["12:00:00 the pedal is on 009 Heliosphere now: the select before it did go through"] : []),
    ]);
    engine.stop();
  }
});

test("U15: the reload after a write (R35) is logged with the name just written; a write elsewhere logs no select", async () => {
  const { timers, sim, engine, pushed } = await ready();
  const save = (n, name) => timers.until(engine.submit("save", { n, base: sim.presets[n], name, opts: DISCARD }));
  assert.deepEqual(await logged(pushed, async () => { await save(0, "New"); await timers.advance(4_300); }), ["12:00:00 select 000 New: reload after a write"]);
  assert.deepEqual(await logged(pushed, async () => { await save(20, "Other"); await timers.advance(4_300); }), []);
  // the owner goes to another preset while the save runs: logged as theirs, and not reloaded
  onWrite(sim, 0, () => sim.ownerSelect(50));
  const lines = await logged(pushed, async () => { await save(0, "Newer"); await timers.advance(4_300); });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^12:00:00 the pedal went from 000 Newer to 050 .*, and Sweetspot didn't ask for it/);
  engine.stop();
});

test("U15: a reload that fails is in the log too", async () => {
  const { timers, sim, engine, pushed } = await ready();
  onWrite(sim, 0, () => { sim.dropSelect = true; });
  const lines = await logged(pushed, async () => {
    const res = await timers.until(saveFlux(engine, sim, 0));
    assert.equal(res.code, 0);
  });
  assert.deepEqual(lines, ["12:00:00 select 000 Glow Plug: reload after a write. It failed: HX One did not answer select 000 within 2s.",
    "12:00:00 starting a fresh session after the last error"]);
  engine.stop();
});

test("U15: after a reconnect the log says where the pedal is, and where it was before", async () => {
  const { timers, sim, engine, pushed, unplug, replug } = await ready();
  unplug();
  await timers.advance(500);
  sim.ownerSelect(126);
  replug();
  const lines = await logged(pushed, () => timers.until(engine.submit("connect")));
  assert.deepEqual(lines, ["12:00:00 connected: the pedal is on 126 Talking Robot (000 Glow Plug when last seen)"]);
  engine.stop();
});

test("U15: the cause changes nothing on the wire", async () => {
  const sent = [];
  for (const cause of [undefined, "Enter in the list"]) {
    const { timers, sim, engine } = await ready();
    const n = sim.received.length;
    await timers.until(engine.submit("select", { n: 7, cause }));
    sent.push(sim.received.slice(n));
    engine.stop();
  }
  assert.equal(sent[0].length, 1);
  assert.deepEqual(sent[0], sent[1]);
});

test("R37: a select is refused, not queued, while a write, a backup or a restore runs or waits; other jobs don't stop it", async () => {
  const { timers, sim, engine, pushed } = await ready();
  const refused = (e) => e.kind === "job_running";
  const before = logs(pushed).length;
  // waiting behind a read, then running
  const read = engine.submit("read", { n: 3 });
  const backup = engine.submit("backup");
  assert.equal(engine.state.busy_with, "read");
  await assert.rejects(engine.submit("select", { n: 9, cause: "Enter in the list" }), refused);
  await timers.until(read);
  assert.equal(engine.state.busy_with, "backup");
  await assert.rejects(engine.submit("select", { n: 9, cause: "Select on pedal" }), refused);
  await timers.until(backup);
  const copy = engine.submit("copy", { a: 1, b: 30 });
  await assert.rejects(engine.submit("select", { n: 9, cause: "Enter in the list" }), refused);
  assert.equal((await timers.until(copy)).code, 0);
  await timers.advance(10_000);
  assert.deepEqual(sim.selects, []);
  assert.equal(logs(pushed).length, before);
  // a read waiting doesn't refuse it, and once the jobs are over it goes through
  const again = engine.submit("read", { n: 4 });
  await timers.until(Promise.all([again, engine.submit("select", { n: 9, cause: "Enter in the list" })]));
  assert.deepEqual(sim.selects, [9]);
  engine.stop();
});
