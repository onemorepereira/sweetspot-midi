// Design ADR-B4, the browser-only transport behaviour (no Python reference; hand-written, reviewed like
// code): the Web MIDI adapter (web/engine/midi.js), the stale-reply rule, the disconnect latch, the
// heartbeat, and the automatic reconnect as a queued job. The pedal is the JS byte simulator
// (webtests/sim.js) behind a fake Web MIDI layer (webtests/fake_midi.js); the wiring is the app's own
// (web/engine/browser.js).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import { ROOT } from "./helpers.js";
import { Sim, stockSlots } from "./sim.js";
import { installFakeMidi } from "./fake_midi.js";
import { Midi, takeLock, midiPermission, baseName, OPEN_TIMEOUT_MS } from "../web/engine/midi.js";
import { startEngine } from "../web/engine/browser.js";
import { Pedal, PedalBusy, ProtocolError } from "../web/engine/transport.js";
import { K } from "../web/engine/engine.js";
import { Patch } from "../web/core/patch.js";

// every engine a test starts is stopped after it (its idle timer would keep Node running)
const started = [];
afterEach(() => { for (const e of started.splice(0)) e.stop(); });

const EFFECTS = JSON.parse(readFileSync(`${ROOT}src/sweetspot/data/effects_ms50gp.json`, "utf8"));
const POOL = ["slot-01.bin", "slot-27.bin", "slot-42.bin", "slot-85.bin"].map((n) => new Uint8Array(readFileSync(`${ROOT}tests/fixtures/${n}`)));
const IDENTITY = "f07e7f0601f7";
const b64 = (u8) => Buffer.from(u8).toString("base64");

// virtual time on top of real time: every transport wait moves it 10 ms, so a 5 s deadline costs no real wait
function vclock() {
  let v = 0;
  return { clock: () => v + performance.now() / 1000, wait: async () => { v += 0.01; await new Promise((r) => setImmediate(r)); }, skip: (s) => { v += s; } };
}

async function app({ firmware = "1.40", names, sleep = async () => {}, open = "ok", permission = "granted", plugged = true } = {}) {
  const vc = vclock();
  const nav = {};
  const sim = new Sim({ slots: stockSlots(POOL), firmware });
  const ctl = installFakeMidi(nav, { sim, names, open, permission, plugged, now: () => vc.clock() * 1000 });
  const pushes = [];
  const a = await startEngine({ nav, idb: new IDBFactory(), effects_table: EFFECTS, push: (m) => pushes.push(m), clock: vc.clock,
    wait: vc.wait, sleep, out: () => {} });
  started.push(a.engine);
  return { ...a, ctl, sim, nav, pushes, vc };
}

const until = async (cond, what, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const lastState = (pushes) => pushes.filter((m) => m.type === "state").at(-1);

async function connected(a) {
  await a.midi.request();
  await a.engine.submit("connect");
  assert.equal(a.engine.status, "connected");
}

// a write of a renamed copy of slot 1 into slot 5 (plan_write -> run_write), as the UI makes it
async function write(a, slot = 5) {
  try {
    const plan = await a.engine.submit("plan_write", { slot, upload_b64: b64(new Patch(a.sim.slots[1]).renamed("Latch Test").raw) });
    return { v: await a.engine.submit("run_write", { plan_id: plan.plan_id }) };
  } catch (e) {
    return { e };
  }
}

// ADR-B4: after the unplug, nothing reaches the output until the reconnect's identity request
function assertNothingAfterUnplug(ctl) {
  const i = ctl.log.indexOf("unplug"), j = ctl.log.indexOf("replug");
  assert.ok(i >= 0 && j > i, "the test unplugged and replugged");
  const between = ctl.log.slice(i + 1, j).filter((x) => x.startsWith("send "));
  assert.deepEqual(between, [], "no byte is sent while the pedal is gone");
  const after = ctl.log.slice(j + 1).filter((x) => x.startsWith("send "));
  assert.equal(after[0], `send ${IDENTITY}`, "the first byte after the replug is the reconnect's identity request");
}

// ---- the adapter ----------------------------------------------------------------------------------------------
test("adapter: messages become Uint8Array, queued in order with their timeStamp in seconds", { timeout: 20000 }, async () => {
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  const ctl = installFakeMidi(nav, { sim, now: () => 1234.5 });
  const midi = new Midi({ nav });
  await midi.request();
  assert.deepEqual(ctl.lastOptions, { sysex: true }, "SysEx is requested");
  const port = await midi.open(midi.choose());
  ctl.pedalPorts[0].input._message([0xF0, 0x01, 0xF7], 1000);
  ctl.pedalPorts[0].input._message(Uint8Array.of(0xF0, 0x02, 0xF7), 1001);
  const got = port.pending();
  assert.ok(got.every((m) => m.data instanceof Uint8Array && Object.getPrototypeOf(m.data) === Uint8Array.prototype));
  assert.deepEqual(got.map((m) => [Array.from(m.data), m.timeStamp]), [[[0xF0, 1, 0xF7], 1], [[0xF0, 2, 0xF7], 1.001]]);
  assert.deepEqual(port.pending(), [], "taken once");
});

test("adapter: present() follows the access maps and port state; a disconnect latches it for good", { timeout: 20000 }, async () => {
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  const ctl = installFakeMidi(nav, { sim });
  const midi = new Midi({ nav });
  await midi.request();
  const port = await midi.open(midi.choose());
  assert.equal(port.present(), true);
  ctl.unplug();
  assert.equal(port.present(), false);
  ctl.replug();
  assert.equal(ctl.pedalPorts[0].output.connection, "open", "the browser reopened the pending port by itself");
  assert.equal(port.present(), false, "still latched: only a fresh open (a full reconnect) gets a usable port");
  const again = await midi.open(midi.choose());
  assert.equal(again.present(), true);
});

test("adapter: a pending connection latches too (W3C: an open port that disconnects goes pending)", { timeout: 20000 }, async () => {
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  const ctl = installFakeMidi(nav, { sim });
  const midi = new Midi({ nav });
  await midi.request();
  const port = await midi.open(midi.choose());
  const out = ctl.pedalPorts[0].output;
  out.connection = "pending";
  ctl.access._fire(out);
  assert.equal(port.present(), false);
});

test("adapter: open() timing out after 3 s, rejecting, or leaving the port closed means busy", { timeout: 20000 }, async () => {
  for (const how of ["hang", "reject"]) {
    const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
    installFakeMidi(nav, { sim, open: how });
    let delay = null;
    const timers = { setTimeout: (f, ms) => { delay = ms; return setTimeout(f, 1); }, clearTimeout };
    const midi = new Midi({ nav, timers });
    await midi.request();
    await assert.rejects(midi.open(midi.choose()), PedalBusy, how);
    assert.equal(delay, OPEN_TIMEOUT_MS);
  }
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  const ctl = installFakeMidi(nav, { sim });
  for (const p of [ctl.pedalPorts[0].input, ctl.pedalPorts[0].output]) p.open = async () => p;  // resolves, stays closed
  const midi = new Midi({ nav });
  await midi.request();
  await assert.rejects(midi.open(midi.choose()), PedalBusy);
});

test("adapter: port names lose ALSA's client:port; several ports need a choice, remembered by base name", { timeout: 20000 }, async () => {
  assert.equal(baseName("ZOOM MS Plus Series:ZOOM MS Plus Series MIDI 1 32:0"), "ZOOM MS Plus Series:ZOOM MS Plus Series MIDI 1");
  assert.equal(baseName("ZOOM MS Plus Series"), "ZOOM MS Plus Series");
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  installFakeMidi(nav, { sim, names: ["ZOOM MS Plus A 32:0", "ZOOM MS Plus B 36:0"] });
  const midi = new Midi({ nav });
  await midi.request();
  assert.equal(midi.choose(null), null);
  assert.equal(midi.choose("ZOOM MS Plus B").name, "ZOOM MS Plus B 36:0");
  assert.equal(midi.choose("ZOOM MS Plus C"), null, "a remembered name that matches no port shows the picker again");
  assert.deepEqual(midi.inputNames(), ["Midi Through Port-0 14:0", "ZOOM MS Plus A 32:0", "ZOOM MS Plus B 36:0"]);
});

test("AC12 Web Lock: the first tab holds it, a second gets nothing", { timeout: 20000 }, async () => {
  const held = new Set();
  const locks = { request: async (name, opts, cb) => { assert.equal(opts.ifAvailable, true); if (held.has(name)) return cb(null); held.add(name); return cb({ name }); } };
  assert.equal(await takeLock({ locks }), true);
  assert.equal(await takeLock({ locks }), false);
  assert.deepEqual([...held], ["sweetspot-pedal"]);
});

test("permissions.query decides whether to connect without a gesture", { timeout: 20000 }, async () => {
  for (const p of ["granted", "prompt", "denied"]) {
    const nav = {};
    installFakeMidi(nav, { sim: new Sim({ slots: stockSlots(POOL) }), permission: p });
    assert.equal(await midiPermission(nav), p);
  }
  assert.equal(await midiPermission({}), "unknown");
  assert.equal(await midiPermission({ permissions: { query: async () => { throw new TypeError("midi"); } } }), "unknown");
});

// ---- the transport's reply timestamps (AC8, ADR-B4) ----------------------------------------------------------------
test("a reply stamped before the request was sent is stale, even when handled after the send", { timeout: 20000 }, async () => {
  let t = 10;
  const queue = [];
  const sent = [];
  const port = { output: { send: (raw) => sent.push(raw) }, pending: () => queue.splice(0), present: () => true, close() {} };
  const pedal = new Pedal({ port, clock: () => t, idle: async () => { t += 0.05; } });
  pedal.hold_events();
  // the identity reply of an earlier request (stamped at 9.9) is handled only after this send at t=10
  const old = Uint8Array.from([0xF0, 0x7E, 0x00, 0x06, 0x02, 0x52, 0x6E, 0x00, 0x23, 0x00, 0x31, 0x2E, 0x31, 0x30, 0xF7]);
  const p = pedal.identity();
  queue.push({ data: old, timeStamp: 9.9 });
  await assert.rejects(p, ProtocolError, "the stale reply doesn't satisfy the request");
  assert.equal(sent.length, 1);
  assert.deepEqual(pedal.poll_events().map((x) => x.length), [15], "it was set aside, as _set_aside_stale does");
});

test("AC8 a reply stamped in time but handled late is accepted", { timeout: 20000 }, async () => {
  let t = 0;
  const queue = [];
  const port = { output: { send: () => { queue.length = 0; } }, pending: () => queue.splice(0), present: () => true, close() {} };
  const pedal = new Pedal({ port, clock: () => t, idle: async () => { t += 5; } });  // a throttled timer: 5 s per poll
  const p = pedal.identity();
  queue.push({ data: Uint8Array.from([0xF0, 0x7E, 0x00, 0x06, 0x02, 0x52, 0x6E, 0x00, 0x23, 0x00, 0x31, 0x2E, 0x34, 0x30, 0xF7]), timeStamp: 0.003 });
  t = 3;  // handled 3 s after the send, past the 2 s timeout
  assert.equal((await p).firmware, "1.40");
});

// ---- connect, the picker, busy ----------------------------------------------------------------------------------
test("connect: the app's wiring finds the pedal, opens it and reads it", { timeout: 20000 }, async () => {
  const a = await app();
  await connected(a);
  assert.equal(a.ctl.received[0], IDENTITY, "identity first");
  const st = lastState(a.pushes);
  assert.equal(st.model, "MS-50G+");
  assert.equal(st.firmware, "1.40");
  assert.equal(st.library.length, 100);
});

test("connect: several matching ports -> state 'choose' with their names; the pick is remembered across reloads", { timeout: 20000 }, async () => {
  const idb = new IDBFactory();
  const run = async () => {
    const vc = vclock(), nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
    const ctl = installFakeMidi(nav, { sim, names: ["ZOOM MS Plus A 32:0", "ZOOM MS Plus B 36:0"], now: () => vc.clock() * 1000 });
    const pushes = [];
    const a = await startEngine({ nav, idb, effects_table: EFFECTS, push: (m) => pushes.push(m), clock: vc.clock, wait: vc.wait, out: () => {} });
    started.push(a.engine);
    await a.midi.request();
    return { ...a, ctl, pushes };
  };
  const a = await run();
  await assert.rejects(a.engine.submit("connect"), (e) => e.kind === "choose");
  assert.equal(a.engine.status, "choose");
  assert.deepEqual(lastState(a.pushes).ports_seen, ["ZOOM MS Plus A", "ZOOM MS Plus B"]);
  await a.choose("ZOOM MS Plus B");
  assert.equal(a.engine.status, "connected");
  a.engine.stop();
  const b = await run();
  await b.engine.submit("connect");
  assert.equal(b.engine.status, "connected", "the remembered name picks the port without asking");
  b.engine.stop();
});

test("connect: a port that can't be opened is 'busy' (Retry), and nothing was sent", { timeout: 20000 }, async () => {
  const a = await app({ open: "reject" });
  await a.midi.request();
  await assert.rejects(a.engine.submit("connect"), (e) => e.kind === "busy");
  assert.equal(lastState(a.pushes).status, "busy");
  assert.deepEqual(a.ctl.attempts, []);
});

test("AC3 no pedal: not_found lists the ports seen, and a pedal appearing connects by itself", { timeout: 20000 }, async () => {
  const a = await app({ plugged: false });
  await a.midi.request();
  await assert.rejects(a.engine.submit("connect"), (e) => e.kind === "notfound");
  assert.deepEqual(lastState(a.pushes).ports_seen, ["Midi Through Port-0 14:0"]);
  a.ctl.addPedal("ZOOM MS Plus Series MIDI 1 32:0");
  await until(() => a.engine.status === "connected", "the automatic reconnect");
  a.engine.stop();
});

test("untested firmware: the switch is granted for one firmware string and lost when the firmware differs", { timeout: 20000 }, async () => {
  const a = await app({ firmware: "1.30" });
  await connected(a);
  assert.equal(lastState(a.pushes).allow_untested_firmware, false);
  const w0 = await write(a);
  assert.equal(w0.e?.kind, "op", "writes are off on untested firmware");
  await a.engine.submit("allow_untested", { firmware: "1.30" });
  assert.equal(lastState(a.pushes).allow_untested_firmware, true);
  assert.equal(lastState(a.pushes).settings_writable, false, "settings stay off");
  const w1 = await write(a);
  assert.equal(w1.v?.code, 0, "allowed now");
  a.sim.firmware = "1.31";  // a swap without a reconnect event: check_target re-reads identity
  const w2 = await write(a, 6);
  assert.equal(w2.e?.kind, "op");
  await a.engine.submit("connect");
  assert.equal(lastState(a.pushes).untested_allowed, null, "a reconnect with a different firmware resets the switch");
  a.engine.stop();
});

// ---- the latch (ADR-B4): unplug and replug during an upload, a read-back and a settle wait ------------------------
test("latch: unplugged during an upload -> outcome uncertain, nothing sent until the reconnect's identity", { timeout: 20000 }, async () => {
  const a = await app();
  await connected(a);
  a.sim.before = (raw) => {
    if (raw[4] === 0x45 && raw.length > 100) { a.sim.before = null; a.ctl.unplug(); return "drop"; }
    return undefined;
  };
  const r = await write(a);
  assert.equal(r.v?.code ?? r.e?.kind, r.v ? 5 : "notfound", JSON.stringify(r));
  await until(() => a.engine.status === "not_found", "the lost connection");
  assert.equal(await a.storage.store.get_job(), undefined, "the job ended: its record is cleared");
  a.ctl.replug();
  await until(() => a.engine.status === "connected", "the reconnect");
  assertNothingAfterUnplug(a.ctl);
  a.engine.stop();
});

test("latch: unplugged during the read-back -> outcome uncertain, nothing sent until the reconnect's identity", { timeout: 20000 }, async () => {
  const a = await app();
  await connected(a);
  a.sim.before = (raw) => {
    if (a.sim.writes.length && raw[4] === 0x46) { a.sim.before = null; a.ctl.unplug(); return "drop"; }
    return undefined;
  };
  const r = await write(a);
  assert.ok(r.v?.code === 5 || r.e?.kind === "notfound", JSON.stringify(r));
  await until(() => a.engine.status === "not_found", "the lost connection");
  a.ctl.replug();
  await until(() => a.engine.status === "connected", "the reconnect");
  assertNothingAfterUnplug(a.ctl);
  a.engine.stop();
});

test("latch: unplugged and replugged during the settle wait -> the re-check sends nothing; reconnect starts with identity", { timeout: 20000 }, async () => {
  let ctl = null;
  const a = await app({ sleep: async (s) => { if (s >= 5) { ctl.unplug(); ctl.replug(); } } });
  ctl = a.ctl;
  await connected(a);
  const r = await write(a);
  assert.ok(r.v?.code === 5 || r.e?.kind === "notfound", `a quick replug can't let the job go on: ${JSON.stringify(r)}`);
  const reconnected = () => a.ctl.log.slice(a.ctl.log.indexOf("replug")).includes(`send ${IDENTITY}`);
  await until(() => reconnected() && a.engine.status === "connected", "the reconnect");
  assertNothingAfterUnplug(a.ctl);
  a.engine.stop();
});

test("heartbeat: without any statechange event, an idle check notices the unplug and the return", { timeout: 20000 }, async () => {
  const a = await app();
  await connected(a);
  const saved = K.HEARTBEAT_S;
  K.HEARTBEAT_S = 0.05;
  try {
    a.midi.onchange = () => {};  // a browser that reports no hotplug events
    a.ctl.unplug();
    await until(() => a.engine.status === "not_found", "the heartbeat's lost connection");
    a.ctl.replug();
    await until(() => a.engine.status === "connected", "the heartbeat's reconnect");
    assertNothingAfterUnplug(a.ctl);
  } finally {
    K.HEARTBEAT_S = saved;
    a.engine.stop();
  }
});

test("a statechange during a job only queues a port check: the job ends first, then the connection is dropped", { timeout: 20000 }, async () => {
  const a = await app();
  await connected(a);
  let during = null;
  a.sim.before = (raw) => {
    if (raw[4] === 0x45 && raw.length > 100) { a.sim.before = null; a.ctl.unplug(); during = a.engine.status; return "drop"; }
    return undefined;
  };
  await write(a);
  assert.equal(during, "connected", "the statechange didn't drop the connection in the middle of the job");
  await until(() => a.engine.status === "not_found", "the queued port check");
  a.engine.stop();
});

test("AC15: a message the guard refuses is pushed to the log panel (time, first bytes, reason) and counted in the store", { timeout: 20000 }, async () => {
  const a = await app();
  await connected(a);
  assert.throws(() => a.engine.pedal.send(Uint8Array.of(0xF0, 0x52, 0x00, 0x6E, 0x01, 0xF7)), (e) => e.name === "UnsafeMessage");
  const r = a.pushes.find((m) => m.type === "refusal");
  assert.ok(r, "a refusal push");
  assert.equal(r.bytes, "f0 52 00 6e 01 f7");
  assert.match(r.time, /^\d{2}:\d{2}:\d{2}$/);
  assert.equal(r.reason, "Zoom command not on allowlist: 01 f7");
  await until(() => lastState(a.pushes).refusals_total === 1, "the stored count");
  assert.equal(await a.storage.store.get_meta("refusals_total"), 1);
  assert.deepEqual(a.ctl.attempts.filter((x) => x === "f052006e01f7"), [], "nothing refused reached the output");
});
