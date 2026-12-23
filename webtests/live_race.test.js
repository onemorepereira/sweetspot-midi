// docs/web ADR-22: a live change reaches only the patch it was made on, whatever the pedal's own footswitch does
// meanwhile. The browser engine on the JS pedal simulator; slots 4 and 8 have the same effects (sim.js stockSlots).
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
const starts = (hex) => (raw) => Array.from(raw, (x) => x.toString(16).padStart(2, "0")).join("").startsWith(hex);
const isRead = starts("f052006e6413"), isKnob = starts("f052006e6420000002"), isTempo = starts("f052006e6420006402");

async function setup(t) {
  const nav = {}, sim = new Sim({ slots: stockSlots(POOL) });
  installFakeMidi(nav, { sim, now: () => performance.now() });
  const app = await startEngine({ nav, idb: new IDBFactory(), effects_table: TABLE, push: () => {}, out: () => {} });
  t.after(() => app.engine.stop?.());
  await app.midi.request();
  await app.engine.submit("connect");
  await app.engine.submit("select", { slot: 4 });
  const live = [];  // the live changes the pedal got
  const receive = sim.receive.bind(sim);
  sim.receive = (raw) => { if (isKnob(raw) || isTempo(raw)) live.push(sim.current); receive(raw); };
  // step on the footswitch once, to slot 8, just before or after the pedal handles a message
  const stomp = (match, when) => {
    const inner = sim.receive;
    let done = false;
    sim.receive = (raw) => {
      const hit = !done && match(raw);
      if (hit) done = true;
      if (hit && when === "before") sim._select(8);
      inner(raw);
      if (hit && when === "after") sim._select(8);
    };
  };
  const p = new Patch(sim.slots[4]), fx = p.effects[0];
  assert.equal(new Patch(sim.slots[8]).effects[0].id, fx.id);
  const changes = {
    knob: [isKnob, () => app.engine.submit("set_param", { effect: 0, param: 2, value: fx.params[0] ^ 1, effect_id: fx.id, slot: 4 })],
    tempo: [isTempo, () => app.engine.submit("set_tempo", { bpm: p.tempo + 7, slot: 4 })],
  };
  return { app, sim, live, stomp, changes };
}

for (const kind of ["knob", "tempo"]) {
  test(`${kind}: made on a patch that is no longer playing: refused, nothing sent`, async (t) => {
    const { app, live, changes } = await setup(t);
    await app.engine.submit("select", { slot: 8 });
    await assert.rejects(changes[kind][1](), /changed on the pedal/);
    assert.deepEqual(live, []);
  });

  test(`${kind}: the patch changes during the checks: refused, nothing sent`, async (t) => {
    const { sim, live, stomp, changes } = await setup(t);
    stomp(isRead, "after");
    await assert.rejects(changes[kind][1](), /changed on the pedal/);
    assert.deepEqual([live, sim.current, sim.buffer], [[], 8, null]);
  });

  test(`${kind}: the change arrives after the patch changed: put back, and said`, async (t) => {
    const { sim, live, stomp, changes } = await setup(t);
    stomp(changes[kind][0], "before");
    await assert.rejects(changes[kind][1](), /switched to patch 09.*it was put back/);
    assert.equal(live.length, 2);
    assert.deepEqual(sim.playing(), sim.slots[8]);
  });

  test(`${kind}: the patch changes after the change arrived: the new patch is left alone`, async (t) => {
    const { sim, live, stomp, changes } = await setup(t);
    stomp(changes[kind][0], "after");
    await changes[kind][1]();
    assert.deepEqual([live, sim.current, sim.buffer], [[4], 8, null]);
  });
}
