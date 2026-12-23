// Send-triggered replay of the Python transcripts (tests/transcripts/, recorded by pytest --record; design
// ADR-B3). A cursor walks the transcript's events: every send the JS code makes must equal the next recorded
// send, whose recorded replies are then delivered; pedal traffic the test injected is delivered where it was
// recorded; results are compared after the same normalisation the recorder applies.
import { readFileSync } from "node:fs";
import { ROOT, bytes, hex } from "./helpers.js";

const BLOBS = JSON.parse(readFileSync(`${ROOT}tests/transcripts/_blobs.json`, "utf8"));

export function expand(v) {
  if (typeof v === "string" && v.startsWith("@") && BLOBS[v.slice(1)] !== undefined) return BLOBS[v.slice(1)];
  if (Array.isArray(v)) return v.map(expand);
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "$blob") return expand(JSON.parse(BLOBS[v.$blob.slice(1)]));
    return Object.fromEntries(keys.map((k) => [k, expand(v[k])]));
  }
  return v;
}

export const transcript = (file) => expand(JSON.parse(readFileSync(`${ROOT}tests/transcripts/${file}`, "utf8")).events);

// Which test file replays the transcripts of which Python module. A module with indexed transcripts must be here
// (index.test.js), so that none is recorded and then never replayed.
export const REPLAYS = {
  "transport.test.js": ["test_device.py"],
  "ops.test.js": ["test_ops.py", "test_write_integration.py"],
  "engine.test.js": ["test_web_worker.py", "test_web_editor.py", "test_web_settings.py"],
  "hx_replay.test.js": ["test_hx_scenarios.py", "test_hx_gates.py", "test_hx_session.py"],
};
export const INDEX = JSON.parse(readFileSync(`${ROOT}tests/scenario_index.json`, "utf8"));
export function scenarios(testFile) {
  return Object.entries(INDEX).filter(([k, v]) => REPLAYS[testFile].includes(k.split("::")[0]) && v.scenarios)
    .flatMap(([, v]) => v.scenarios).sort();
}

// tests/recorder.py Recording.norm, for JS values
export function norm(v) {
  if (v instanceof Uint8Array) return { hex: hex(v) };
  if (v instanceof Error) return { error: v.pyname ?? v.name, message: v.message, kind: v.kind ?? null };
  if (v === undefined || v === null) return null;
  if (Array.isArray(v)) return v.map(norm);
  if (typeof v === "object") {
    const out = v.constructor && v.constructor !== Object ? { $: v.constructor.name } : {};
    for (const [k, x] of Object.entries(v)) out[k] = k === "mtime" ? "<mtime>" : norm(x);
    return out;
  }
  return v;
}

export class Mismatch extends Error {}

// The transcript cursor plus a fake pedal port (transport.js's injected port).
export class Replay {
  constructor(events, { onInput = () => {} } = {}) {
    this.ev = events; this.i = 0; this.t = 0;
    this.limit = events.reduce((m, e) => Math.max(m, e.t ?? 0), 0) / 1000 + 120;  // virtual seconds: Python's run, plus slack
    this.inbox = [];          // messages delivered to the port, not yet taken by pending()
    this.isPresent = true;
    this.onInput = onInput;   // input events the cursor passes (pedal_state, store, patch, ...)
    this.port = {
      output: { send: (raw) => this.send(raw) },
      pending: () => this.inbox.splice(0),
      present: () => this.isPresent,
      close: () => {},
    };
  }

  clock = () => this.t;
  idle = async () => {
    this.t += 0.002;
    if (this.t > this.limit) throw this.fail(`still waiting 120 virtual seconds after Python's run ended: the JS code waits for something Python's run never needed (${this.where()})`);
  };

  // A mismatch, remembered as the first one: the ported code may catch it (the engine never dies), so the
  // test reports the first one rather than whatever the code turned it into.
  fail(msg) {
    const m = new Mismatch(msg);
    this.failed ??= m;
    return m;
  }

  // A wait in the ported code: Python recorded it as a `sleep` event; the same wait must come next.
  async sleep(s) {
    const k = this.advanceTo(["sleep", "send", "result", "call", "op", "send_error"]);
    const e = this.ev[k];
    if (k < 0 || e.kind !== "sleep") throw this.fail(`JS waited ${s} s but Python's next event is ${k < 0 ? "the end" : JSON.stringify(e).slice(0, 200)} (${this.where()})`);
    if (Math.abs(e.seconds - s) > 1e-9) throw this.fail(`JS waited ${s} s, Python ${e.seconds} s (${this.where()})`);
    this.i++;
    this.t += s;
    // what the test's sleep hook changed (recorded right after the sleep) is in place when the wait ends
    this.advanceTo(["send", "reply", "result", "push", "sleep", "factory", "start", "send_error", "yield", "call", "tick",
      "handle_events", "worker_new", "op", "fault_call"]);
  }

  // A function the test replaced (a monkeypatch or a pedal method): replay what it did in Python. If the
  // app's sends happen before its recorded fault_call, it passed through to the real code; a function in
  // `passOnReturn` passes through whenever it returned (it has effects but no sends, e.g. a file write).
  fault(label, real, { passOnReturn = false, classes = {}, decode = (v) => v, sync = false } = {}) {
    this.consumed ??= new Set();
    const replayed = (...args) => {
      let j = this.i, sends = false;
      for (; j < this.ev.length; j++) {
        const e = this.ev[j];
        if (e.kind === "fault_call" && (e.target === label || e.method === label) && !this.consumed.has(j)) break;
        if (e.kind === "send") sends = true;
        if (e.kind === "result" || (e.kind === "op" && !e.queued)) { j = this.ev.length; break; }
      }
      if (j >= this.ev.length) throw this.fail(`JS called ${label} but Python recorded no such call (${this.where()})`);
      this.consumed.add(j);
      const e = this.ev[j];
      if ("raised" in e) {
        if (sends) return sync ? (real(...args), Promise.reject(pyError(e.raised, classes)))
          : Promise.resolve(real(...args)).then(() => { throw pyError(e.raised, classes); });
        if (sync) throw pyError(e.raised, classes);
        return Promise.reject(pyError(e.raised, classes));
      }
      if (sends || passOnReturn) return real(...args);
      return sync ? decode(e.returned) : Promise.resolve(decode(e.returned));
    };
    return replayed;
  }

  deliver(msgHex) { this.inbox.push({ data: bytes(msgHex), timeStamp: this.t }); }

  where() { return `event ${this.i} of ${this.ev.length}`; }

  // Apply input events up to the next event of one of `kinds`; return its index (or -1 at the end).
  advanceTo(kinds) {
    while (this.i < this.ev.length) {
      const e = this.ev[this.i];
      if (kinds.includes(e.kind) && !(e.kind === "op" && e.queued)) return this.i;  // a queued op is an input made inside a job
      this.i++;
      if (e.kind === "unsolicited") this.deliver(e.msg);
      else if (e.kind === "pedal_state" && e.changes && "present" in e.changes) { this.isPresent = e.changes.present; this.onInput(e); }
      else this.onInput(e);
    }
    return -1;
  }

  send(raw) {
    const k = this.advanceTo(["send", "result", "call", "op", "send_error"]);
    const e = this.ev[k];
    if (k >= 0 && this.isPresent && e.kind === "send_error" && e.msg === hex(raw)) {  // Python's port raised on this very message
      this.i++;
      throw pyError(e.raised);
    }
    if (k < 0 || e.kind !== "send") throw this.fail(`JS sent ${hex(raw)} but Python's next event is ${k < 0 ? "the end" : JSON.stringify(e).slice(0, 200)} (${this.where()})`);
    if (e.msg !== hex(raw)) throw this.fail(`send #${e.index}: JS ${hex(raw)}, Python ${e.msg} (${this.where()})`);
    this.i++;
    while (this.i < this.ev.length && this.ev[this.i].kind === "reply" && this.ev[this.i].to === e.index) {
      this.deliver(this.ev[this.i].msg);
      this.i++;
    }
    // traffic recorded at the same instant arrived with the replies: the code may look at it before its next send
    while (this.i < this.ev.length && this.ev[this.i].kind === "unsolicited" && this.ev[this.i].t === e.t) {
      this.deliver(this.ev[this.i].msg);
      this.i++;
    }
  }
}

// ---- the engine's environment, as the recorder fixed it (tests/recorder.py) -------------------------
import { MemFS, OSError, join } from "../web/engine/memfs.js";
import { webcrypto } from "node:crypto";

export const TMP = "/r/tmp";            // the test's tmp_path; "<tmp>" in transcripts
export const BASE = "/r";               // pytest's base folder; "<pytest>"
const RECORD_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const keyP = webcrypto.subtle.importKey("raw", RECORD_KEY, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const HEX64 = /^[0-9a-f]{64}$/;
const hexOf = (buf) => Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, "0")).join("");

// Recording.text: what the recorder normalises in every string
export function normText(s) {
  s = s.replaceAll(TMP, "<tmp>").replaceAll(BASE, "<pytest>");
  s = s.replace(/\d{8}-\d{6}-\d{6}-\d+/g, "<ts>");
  s = s.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}:\d{2})?/g, "<iso>");
  s = s.replace(/full-\d{8}-\d{6}/g, "full-<ts>");
  s = s.replace(/\b\d{2}:\d{2}:\d{2}\b/g, "<time>");
  s = s.replace(/pre-switch-\d{8}-\d{6}(-\d+)?/g, "pre-switch-<ts>");
  return s;
}
// External texts inside app messages (Python's or the browser's own library wording), compared as present
// but not word for word (design ADR-B3: exception and OS texts are plain parameters, compared loosely).
const LOOSE = [[/( is not valid JSON: ).*$/, "$1<json error>"]];
export const loose = (s) => LOOSE.reduce((x, [re, to]) => x.replace(re, to), s);
export const deepLoose = (v) => (typeof v === "string" ? loose(v) : Array.isArray(v) ? v.map(deepLoose)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepLoose(x)])) : v);

export const deepText = (v) => (typeof v === "string" ? normText(v) : Array.isArray(v) ? v.map(deepText)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepText(x)])) : v);

// a transcript path back to the JS tree
export const jsPath = (s) => s.replaceAll("<tmp>", TMP).replaceAll("<pytest>", BASE);

// deps for ops.js (and later the engine) on the replay's clock
export function envFor(r) {
  const fs = new MemFS({ clock: r.clock });
  fs.mkdir(TMP, { parents: true });
  let calls = 0;
  const now = () => {  // VDatetime.now: base + virtual clock + 1 µs per call
    calls += 1;
    const total = Math.round(r.t * 1e6) + calls;
    const date = new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + Math.floor(total / 1000));
    return { y: date.getUTCFullYear(), mo: date.getUTCMonth() + 1, d: date.getUTCDate(), h: date.getUTCHours(),
      mi: date.getUTCMinutes(), s: date.getUTCSeconds(), us: total % 1_000_000 };
  };
  let tokens = 0;  // secrets.token_hex / token_urlsafe as the recorder fixed them: one counter for both
  return {
    fs, now, now_utc: now, pid: () => 4242,
    token_hex: (n = 32) => (++tokens).toString(16).padStart(2 * n, "0"),
    token_urlsafe: (n = 32) => `tok${String(++tokens).padStart(Math.max(4, n), "0")}`,
    sleep: (s) => r.sleep(s),
    sha256hex: async (b) => hexOf(await webcrypto.subtle.digest("SHA-256", b)),
    mac: async (...parts) => hexOf(await webcrypto.subtle.sign("HMAC", await keyP, new TextEncoder().encode(parts.join("\n")))),
    verify: async (m, ...parts) => typeof m === "string" && HEX64.test(m)
      && webcrypto.subtle.verify("HMAC", await keyP, Uint8Array.from(m.match(/../g), (x) => parseInt(x, 16)), new TextEncoder().encode(parts.join("\n"))),
    key_exists: () => true,
    key_ready: () => {},
  };
}

// Apply a recorded `store` event to the JS tree (files the test wrote, changed or deleted)
export function applyStore(fs, e) {
  for (const rel of e.delete ?? []) fs.rmtree(join(TMP, rel));
  const entries = Object.entries(e.put ?? {}).sort(([a], [b]) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  for (const [rel, v] of entries) {
    const p = join(TMP, rel);
    if (v.dir) { fs.mkdir(p, { parents: true, exist_ok: true }); fs.chmod(p, parseInt(v.mode.replace("0o", ""), 8)); }
    else if ("symlink" in v) { fs.mkdir(join(p, ".."), { parents: true, exist_ok: true }); fs.symlink(jsPath(v.symlink), p); }
    else if ("hex" in v) {
      fs.mkdir(join(p, ".."), { parents: true, exist_ok: true });
      const n = fs.lnode(p);
      if (n) n.mode = 0o644;
      fs.write(p, bytes(v.hex));
      fs.chmod(p, parseInt(v.mode.replace("0o", ""), 8));
    }
  }
}

// A recorded error -> a JS error of the same Python type and text
export function pyError(err, classes) {
  if (err.error === "OSError" || err.error.endsWith("Error") && classes[err.error] === undefined && /^\[Errno (\d+)\] /.test(err.message)) {
    const m = /^\[Errno (\d+)\] ([^:]+)(?:: (.*))?$/.exec(err.message);
    if (m) { const e = new OSError(Number(m[1]), m[2], m[3] ?? null); e.name = err.error; return e; }
    const e = new Error(err.message); e.name = "OSError"; e.pyname = "OSError"; return e;
  }
  const C = classes[err.error];
  if (C) return new C(err.message);
  const e = new Error(err.message); e.name = err.error; return e;
}
