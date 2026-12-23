// Spec AC7/AC8, web flow: every indexed test_web_worker / test_web_editor / test_web_settings transcript
// replayed against web/engine/engine.js (design ADR-B3). The transcript drives the engine as the recorder
// drove PedalWorker: `op` submits a command (a `queued` one from inside a running job), `tick` runs the idle
// poll once, `call` is a test's own pedal or worker-logic call, and the inputs (pedal state, files, faults)
// are applied where they were recorded. Sends, pushes, waits and results must match Python's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT, bytes, hex } from "./helpers.js";
import { transcript, norm, Replay, Mismatch, envFor, applyStore, deepText, deepLoose, pyError, TMP, scenarios } from "./replay.js";
import { Pedal, PortGone, ProtocolError, DeviceNotFound, PedalBusy } from "../web/engine/transport.js";
import * as ops from "../web/engine/ops.js";
import { createEngine, K, S } from "../web/engine/engine.js";
import { PatchError } from "../web/core/patch.js";
import { ValueError } from "../web/core/errors.js";

const files = scenarios("engine.test.js");
const STATE_MAP = JSON.parse(readFileSync(`${ROOT}webtests/state_map.json`, "utf8"));
const EFFECTS_TABLE = JSON.parse(readFileSync(`${ROOT}src/sweetspot/data/effects_ms50gp.json`, "utf8"));
const CLASSES = { UsageError: ops.UsageError, OpError: ops.OpError, ProtocolError, PatchError, ValueError, DeviceNotFound, PedalBusy };
const MIDO_PORTS = ["Midi Through Port-0 14:0"];  // the recorder's fixed mido port list

// Python outputs: when the cursor reaches one while JS is doing something else, the two runs differ
const OUTPUTS = ["push", "result", "send", "sleep", "factory", "start", "send_error", "reply", "yield"];
const ACTIONS = ["worker_new", "op", "tick", "call", "handle_events"];

// ---- the exemptions the spec allows (webtests/state_map.json) --------------------------------------
function exempt(v) {
  if (Array.isArray(v)) return v.map(exempt);
  if (!v || typeof v !== "object") return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!(k in STATE_MAP.fields)) out[k] = exempt(x);  // a listed field may be on one side only
  return out;
}
const cmp = (v) => deepLoose(exempt(v));

// a recorded settings.Setting
const setting = (v) => Object.freeze({ key: v.key, sid: v.sid, label: v.label, max: v.max, announced: v.announced,
  labels: v.labels ? Object.freeze([...v.labels]) : null, sendable: v.sendable });

async function run(file) {
  const r = new Replay(transcript(file));
  const env = envFor(r);
  r.port.close = () => { r.inbox.length = 0; };  // SimPedal.close: what the pedal sent to a closed port is gone
  const realF = { ...ops.F }, realK = { ...K }, realS = { ...S }, realDeps = { ...ops.deps };
  let engine = null;
  const pedalFaults = new Set();   // Pedal methods the test replaced (they stay replaced across reconnects)
  let selectFails = new Set();     // the simulator's select_fails knob
  const queued = [];               // ops submitted from inside a job: [{op, p}]

  const settle = (p) => p.then((v) => ({ v }), (e) => ({ e }));
  const where = (k) => (k < 0 ? "the end" : JSON.stringify(r.ev[k]).slice(0, 300));

  // the next recorded output must be of `kind`
  function expect(kind, what) {
    const k = r.advanceTo([...OUTPUTS, ...ACTIONS]);
    if (k < 0 || r.ev[k].kind !== kind) throw r.fail(`${what}, but Python's next event is ${where(k)} (${r.where()})`);
    r.i++;
    return r.ev[k];
  }

  function compare(got, want, what) {
    try {
      assert.deepEqual(cmp(deepText(norm(got))), cmp(want), what);
    } catch (err) {
      r.failed ??= err;
      throw err;
    }
  }

  // a recorded `result` for what JS returned ({v} or {e})
  function expectResult(got, what) {
    if (r.failed) throw r.failed;
    const res = expect("result", `JS finished ${what}`);
    compare("e" in got ? got.e : got.v, "error" in res ? res.error : res.value, `${file}: ${what}`);
  }

  function push(msg) {
    const e = expect("push", `JS pushed ${JSON.stringify(msg).slice(0, 200)}`);
    compare(msg, e.value, `${file}: push at event ${r.i - 1}`);
  }

  // a send on a gone port: Python's simulator raised OSError and recorded a send_error
  function wrapPedal(p) {
    const realSend = p._send.bind(p);  // every Pedal send goes through _send (transport.js)
    p._send = (raw) => {
      try {
        return realSend(raw);
      } catch (err) {
        if (err instanceof PortGone) {
          const e = expect("send_error", `JS's send of ${hex(raw)} failed (port gone)`);
          if (e.msg !== hex(raw)) throw r.fail(`send_error: JS ${hex(raw)}, Python ${e.msg} (${r.where()})`);
        }
        throw err;
      }
    };
    const realSelect = p.select.bind(p);
    p.select = (slot) => (selectFails.has(slot) ? r.fault("select", realSelect, { classes: CLASSES })(slot) : realSelect(slot));
    for (const m of pedalFaults) faultPedal(p, m);
    return p;
  }
  function faultPedal(p, m) {
    const real = p[m].bind(p);
    p[m] = r.fault(m, real, { classes: CLASSES, decode: (v) => (v && typeof v === "object" && "hex" in v ? bytes(v.hex) : v) });
  }

  r.onInput = (e) => {
    switch (e.kind) {
      case "store": applyStore(env.fs, e); return;
      case "pedal_state":  // its other changes reach JS through the recorded replies
        if (e.changes?.select_fails) selectFails = new Set(e.changes.select_fails);
        return;
      case "patch": {
        const t = e.target;
        if (t === "sweetspot.ops.time.sleep") return;  // conftest's no_real_sleep: the worker passes its own sleep
        if (t.startsWith("SimPedal.")) return;       // a pedal method: its fault_set event follows
        if (t === "sweetspot.ops.save_pedal_copy" || t === "sweetspot.ops.prepare_write") {
          const name = t.slice("sweetspot.ops.".length);
          ops.F[name] = r.fault(t, realF[name], { classes: CLASSES, passOnReturn: name === "save_pedal_copy" });
          return;
        }
        if (t === "sweetspot.web.worker.HEARTBEAT_S") { K.HEARTBEAT_S = e.value; return; }
        if (t === "sweetspot.settings.SETTINGS") { S.SETTINGS = e.value.map(setting); return; }
        throw r.fail(`no JS counterpart for the test's patch of ${t} (${r.where()})`);
      }
      case "patch_item":
        if (e.table === "sweetspot.settings.BY_KEY") { S.BY_KEY = new Map(S.BY_KEY); S.BY_KEY.set(e.key, setting(e.value)); return; }
        if (e.table === "os.environ" && e.key === "SWEETSPOT_ORIGIN_KEY") {  // a key path that doesn't exist yet
          ops.deps.key_exists = () => false;
          return;
        }
        throw r.fail(`no JS counterpart for the test's patch of ${e.table}[${e.key}] (${r.where()})`);
      case "fault_set":
        pedalFaults.add(e.method);
        if (engine?.pedal) faultPedal(engine.pedal, e.method);
        return;
      case "fault_call":
        if (!r.consumed?.has(r.i - 1)) throw r.fail(`Python called the test's ${e.target ?? e.method}, JS didn't (${r.where()})`);
        return;
      case "worker_state":
        engine[e.name] = e.value;
        return;
      case "op":  // queued: submitted from a hook while a job runs; it must wait for that job
        queued.push({ op: e.op, p: settle(engine.submit(e.op, e.args, e.conn)) });
        return;
      default:
        throw r.fail(`Python's ${e.kind} event ${JSON.stringify(e).slice(0, 200)} has no JS counterpart (${r.where()})`);
    }
  };

  try {
    for (;;) {
      const k = r.advanceTo([...ACTIONS, ...OUTPUTS]);
      if (k < 0) break;
      const e = r.ev[k];
      if (!ACTIONS.includes(e.kind)) throw r.fail(`Python's ${where(k)} wasn't matched by JS (${r.where()})`);
      r.i++;
      r.t = Math.max(r.t, e.t / 1000);  // the fake clock jumps to the next step
      if (e.kind === "worker_new") {
        engine = createEngine({ factory: () => {
          const f = expect("factory", "JS opened the pedal");
          if ("raised" in f) throw pyError(f.raised, CLASSES);
          return wrapPedal(new Pedal({ port: r.port, clock: r.clock, idle: r.idle }));
        }, backup_root: `${TMP}/backups`, port: e.args.port ?? null, allow_untested_firmware: e.args.allow_untested_firmware ?? false,
        push, clock: r.clock, sleep: env.sleep, out: () => {}, deps: env, token_hex: env.token_hex, token_urlsafe: env.token_urlsafe,
        midi_ports: () => MIDO_PORTS, effects_table: EFFECTS_TABLE });
      } else if (e.kind === "op") {
        const got = await settle(engine.submit(e.op, e.args, e.conn));
        expectResult(got, `op ${e.op}`);
        while (queued.length) {  // what queued during the job runs next, back to back
          const q = queued.shift();
          const s = expect("start", `JS started the queued ${q.op}`);
          if (s.op !== q.op) throw r.fail(`queued op: JS ${q.op}, Python ${s.op}`);
          expectResult(await q.p, `queued op ${q.op}`);
        }
      } else if (e.kind === "tick") {
        await engine.run_idle();
        if (r.failed) throw r.failed;
      } else if (e.kind === "handle_events") {
        engine._handle_events(e.msgs.map(bytes));
        if (r.failed) throw r.failed;
      } else if (e.kind === "call") {
        let got;
        if (e.fn.startsWith("pedal.")) {
          got = await settle(Promise.resolve().then(() => engine.pedal[e.fn.slice(6)](...e.args)));
        } else if (e.fn === "worker._choose_mm") {
          engine._library = structuredClone(e.library);  // the test edits rows in place: the recorded library is the input
          try { got = { v: engine._choose_mm(...e.args) }; } catch (err) { got = { e: err }; }
        } else {
          throw r.fail(`no JS counterpart for the test's call ${e.fn}`);
        }
        if (got.e instanceof Mismatch) throw got.e;
        expectResult(got, e.fn);
      }
    }
    if (r.failed) throw r.failed;
    assert.equal(queued.length, 0, `${file}: queued ops never started`);
  } finally {
    Object.assign(ops.F, realF);
    Object.assign(K, realK);
    Object.assign(S, realS);
    for (const key of Object.keys(ops.deps)) delete ops.deps[key];
    Object.assign(ops.deps, realDeps);
  }
}

for (const f of files) test(`engine replay: ${f}`, () => run(f));
