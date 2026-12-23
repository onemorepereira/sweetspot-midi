// Spec AC7/AC8, transport level: every tests/test_device.py transcript replayed against web/engine/transport.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytes } from "./helpers.js";
import { transcript, norm, Replay, Mismatch, scenarios } from "./replay.js";
import { Pedal } from "../web/engine/transport.js";

// Python-only mechanisms with browser counterparts tested elsewhere (design ADR-B4, AC12).
const PYTHON_ONLY = {
  "test_device.py_test_exclusive_lock.json": "the OS lock file; the browser uses a Web Lock (AC12 tab tests)",
  "test_device.py_test_port_present_follows_the_os_port_list.json": "the OS port list (mido); the browser watches the MIDIAccess port state",
};

const files = scenarios("transport.test.js");

const arg = (a) => (a && typeof a === "object" && "hex" in a ? bytes(a.hex) : a);

async function run(file) {
  const r = new Replay(transcript(file));
  let pedal = null, gen = null;
  for (;;) {
    const k = r.advanceTo(["call", "yield"]);
    if (k < 0) break;
    const e = r.ev[k];
    r.i++;
    if (e.kind === "yield") {
      const got = await gen.next();
      assert.equal(Buffer.from(got.value).toString("hex"), e.msg, `${file}: yielded message`);
      continue;
    }
    const name = e.fn.slice("pedal.".length);
    if (name === "events") { gen = pedal.events(); continue; }
    if (name === "events.close") { await gen.return(); gen = null; continue; }
    let got;
    try {
      if (name === "open") got = (pedal = new Pedal({ port: r.port, clock: r.clock, idle: r.idle })) && null;
      else got = await pedal[name](...e.args.map(arg), ...Object.values(e.kwargs ?? {}).map(arg));
    } catch (err) {
      if (err instanceof Mismatch) throw err;
      got = err;
    }
    const rk = r.advanceTo(["result", "send", "call"]);
    const res = r.ev[rk];
    if (rk < 0 || res.kind !== "result") throw new Mismatch(`${file}: after ${e.fn}, Python's next event is ${JSON.stringify(res).slice(0, 200)}`);
    r.i++;
    const want = "error" in res ? res.error : res.value;
    assert.deepEqual(norm(got), want, `${file}: ${e.fn}(${JSON.stringify(e.args)})`);
  }
}

for (const f of files) {
  test(`transport replay: ${f}`, { skip: PYTHON_ONLY[f] }, () => run(f));
}
