// Spec AC7: every indexed transcript of test_ops (direct ops.* calls) and test_write_integration (the ops.* calls the
// CLI made on a real Pedal, over a byte-level fake port that acks late, not at all, or fails) replayed against
// web/engine/ops.js on web/engine/transport.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytes } from "./helpers.js";
import { transcript, norm, Replay, Mismatch, envFor, applyStore, deepText, deepLoose, jsPath, scenarios } from "./replay.js";
import { Pedal, Identity, ProtocolError } from "../web/engine/transport.js";
import * as ops from "../web/engine/ops.js";
import { PatchError } from "../web/core/patch.js";
import { strftime_ts } from "../web/engine/py.js";

const files = scenarios("ops.test.js");
const CLASSES = { UsageError: ops.UsageError, OpError: ops.OpError, ProtocolError, PatchError };

// a recorded argument back to a JS value
function decode(v, r) {
  if (v === null || typeof v !== "object") {
    if (typeof v !== "string" || v === "<fn>") return v;
    // a timestamped folder the test made (ops.timestamped_dir: one datetime.now() call, as in Python)
    return jsPath(v).replaceAll("<ts>", () => `${strftime_ts(r.env.now())}-${r.env.pid()}`);
  }
  if (Array.isArray(v)) return v.map((x) => decode(x, r));
  if ("hex" in v && Object.keys(v).length === 1) return bytes(v.hex);
  if (v.$ === "Identity") return new Identity(v.model, v.model_code, v.firmware);
  if (v.$ === "WritePlan") {
    const d = (k) => decode(v[k], r);
    return new ops.WritePlan(d("slot"), d("data"), d("current"), d("old_name"), d("new_name"), d("from_pedal"),
      d("overwrite_unreadable"), d("allow_unknown_effects"), d("noop"), v.message, d("trusted_unknown_ids"));
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x, r)]));
}

// JS parameter lists of the ops functions the tests call (Python's pedal argument is recorded as "<Pedal>" or not at all)
const SIG = {
  safe_write: ["P", "a", "a", "a", "kw"], backup: ["P", "a"], restore: ["P", "a", "a", "kw"], prepare_write: ["P", "a", "kw"],
  pedal_origin: ["a", "a", "a"], plan_restore: ["P", "a"], prepare_restore: ["P", "a", "a"], run_plan: ["P", "a", "a", "kw"],
  check_target: ["P", "a"], load_backup: ["a"],
};

async function run(file) {
  const r = new Replay(transcript(file));
  const env = envFor(r);
  r.env = env;
  Object.assign(ops.deps, env);
  const realF = { ...ops.F };
  const pedal = new Pedal({ port: r.port, clock: r.clock, idle: r.idle });
  r.onInput = (e) => {
    if (e.kind === "store") applyStore(env.fs, e);
    else if (e.kind === "patch" && e.target === "sweetspot.ops._durable_write") {
      ops.F._durable_write = r.fault(e.target, realF._durable_write, { passOnReturn: true, classes: CLASSES });
    } else if (e.kind === "fault_set") {
      const real = pedal[e.method].bind(pedal);
      pedal[e.method] = r.fault(e.method, real, { classes: CLASSES, decode: (v) => decode(v, r) });
    }
  };
  try {
    for (;;) {
      const k = r.advanceTo(["call"]);
      if (k < 0) break;
      const e = r.ev[k];
      r.i++;
      let got;
      try {
        if (e.fn.startsWith("pedal.")) got = await pedal[e.fn.slice(6)](...e.args.map((x) => decode(x, r)));
        else {
          const name = e.fn.slice(4), sig = SIG[name], pos = e.args.filter((x) => x !== "<Pedal>").map((x) => decode(x, r));
          assert.ok(sig, `${file}: no signature for ${e.fn}`);
          const kw = Object.fromEntries(Object.entries(e.kwargs).map(([k2, x]) => [k2, x === "<fn>" ? (k2 === "sleep" ? env.sleep : () => {}) : decode(x, r)]));
          const call = [];
          for (const p of sig) call.push(p === "P" ? pedal : p === "kw" ? kw : pos.shift());
          got = await ops.F[name](...call);  // a missing positional is undefined: the JS default applies
        }
      } catch (err) {
        if (err instanceof Mismatch) throw err;
        got = err;
      }
      const rk = r.advanceTo(["result", "send", "call", "sleep"]);
      const res = r.ev[rk];
      if (rk < 0 || res.kind !== "result") throw new Mismatch(`${file}: after ${e.fn}, Python's next event is ${JSON.stringify(res).slice(0, 300)}`);
      r.i++;
      assert.deepEqual(deepLoose(deepText(norm(got))), deepLoose("error" in res ? res.error : res.value), `${file}: ${e.fn}`);
    }
  } finally {
    Object.assign(ops.F, realF);
  }
}

for (const f of files) test(`ops replay: ${f}`, () => run(f));
