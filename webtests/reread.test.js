// docs/ux ADR-X2: "saved" is read from the pedal, whether or not it says that AUTO SAVE stored something.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import { ROOT } from "./helpers.js";
import { Sim, stockSlots } from "./sim.js";
import { installFakeMidi } from "./fake_midi.js";
import { startEngine } from "../web/engine/browser.js";
import { Patch } from "../web/core/patch.js";

const TABLE = JSON.parse(readFileSync(`${ROOT}src/sweetspot/data/effects_ms50gp.json`, "utf8"));
const POOL = ["01", "27", "42", "85"].map((n) => new Uint8Array(readFileSync(`${ROOT}tests/fixtures/slot-${n}.bin`)));

test("reread shows what AUTO SAVE stored, sends one slot read and writes nothing", async (t) => {
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  installFakeMidi(nav, { sim, now: () => performance.now() });
  let state = null;
  const app = await startEngine({ nav, idb: new IDBFactory(), effects_table: TABLE, push: (m) => { if (m.type === "state") state = m; }, out: () => {} });
  t.after(() => app.engine.stop?.());
  await app.midi.request();
  await assert.rejects(app.engine.submit("reread", { slot: 4 }), /not connected/);
  await app.engine.submit("connect");
  await app.engine.submit("select", { slot: 4 });
  const was = new Patch(sim.slots[4]).tempo;
  await app.engine.submit("set_tempo", { bpm: was + 7, slot: 4 });
  assert.equal((await app.engine.submit("reread", { slot: 4 })).chain.tempo, was);
  sim.store();
  assert.equal(state.library[4].chain.tempo, was);  // nothing announced it
  const from = sim.sent.length;
  await app.engine.submit("reread", { slot: 4 });
  assert.deepEqual(sim.sent.slice(from), ["f052006e4600000000" + "0400f7"]);
  assert.equal(state.library[4].chain.tempo, was + 7);
  assert.deepEqual(sim.writes, []);
  await assert.rejects(app.engine.submit("reread", { slot: 100 }), /slot/);
});

test("loads counts every patch the pedal loads, also the same one again", async (t) => {
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  installFakeMidi(nav, { sim, now: () => performance.now() });
  const app = await startEngine({ nav, idb: new IDBFactory(), effects_table: TABLE, push: () => {}, out: () => {} });
  t.after(() => app.engine.stop?.());
  await app.midi.request();
  await app.engine.submit("connect");
  const loads = async () => (await app.engine.submit("state")).loads;
  const at = await loads();
  await app.engine.submit("select", { slot: 4 });
  assert.equal(await loads(), at + 1);
  await app.engine.submit("set_tempo", { bpm: 99, slot: 4 });
  assert.equal(await loads(), at + 1);
  await app.engine.submit("select", { slot: 4 });
  assert.equal(await loads(), at + 2);
});

test("a patch load announced while the pedal is being read: loads is null until the re-read it brings", async (t) => {
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) }), states = [];
  installFakeMidi(nav, { sim, now: () => performance.now() });
  const app = await startEngine({ nav, idb: new IDBFactory(), effects_table: TABLE, push: (m) => { if (m.type === "state") states.push(m); }, out: () => {} });
  t.after(() => app.engine.stop?.());
  await app.midi.request();
  await app.engine.submit("connect");
  const pedal = app.engine.pedal, read = pedal.current_patch.bind(pedal);
  pedal.current_patch = async () => { const raw = await read(); pedal.current_patch = read; sim._select(4); return raw; };
  states.length = 0;
  await app.engine.submit("select", { slot: 4 });
  assert.equal(states.at(-1).loads, null);
  for (let i = 0; i < 100 && states.at(-1).loads === null; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(states.at(-1).loads, pedal.loads);
});
