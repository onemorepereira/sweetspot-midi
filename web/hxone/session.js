// Port of src/sweetspot/hxone/session.py: a session with the HX One over the Line 6 protocol (spec AC1, AC3-AC5;
// design ADR-H3, task 7). HxSession(wire) sends through a transport.js Wire built with the HX One guard, so every
// message passes hxone/guard.check first, and runs its own receive loop on the wire's clock (wire.now(),
// await wire.pause()):
// - ch 1 carries jobs, one request at a time. The next ch 1 message after a request must be its reply, exactly
//   as the spec table says; anything else, or a timeout, throws (BadReply, PedalTimeout) and the session sends
//   nothing more. Timeouts: 2 s to a reply's first message, 2 s between chunks, 30 s for the globals write's ack.
// - ch 0 is handled apart: ping replies, state replies and notifications update `state`; any other ch 0 message
//   is ignored and logged. None of it touches a ch 1 job.
// - Sequence counters: one per channel, from 0, wrapping after 127. The pedal has its own, which goes on across connects.
// - Another program's replies (R38): every program hears all the pedal says, and a record reply doesn't name its record.
//   So each record read ends with a ping on ch 1: the pedal answers in order, and if anything but the ping's reply comes
//   next, one reply too many came, the record may be another program's, and the read fails ("crossed"). A gap in the
//   pedal's ch 1 counter fails any request too ("sequence").
// The browser engine (engine.js) adds the 2 s state-query poll (live state and keep-alive) and the job queue.

import * as codec from "./codec.js";
import * as guard from "./guard.js";
import * as record from "./record.js";
import { UnsafeMessage, ValueError } from "../core/errors.js";
import { fixed, g, hex } from "./pyfmt.js";

export const TESTED_FIRMWARE = "3.8.3.0.0";
const LINE6 = [0x00, 0x01, 0x0C], FAMILY = [0x25, 0x00], MEMBER = [0x05, 0x00];
const RECORD_COUNT = 0x81;  // 128 presets + the globals
const REPLY = [0x00, 0x0B], NAME_REPLY = [0x02, 0x00], STATE_REPLY = [0x01, 0x03], NOTIFICATION = [0x01, 0x07];
const W = codec.toWords;
const OTHER_PROGRAM = "Is another program using the HX One? Close it and retry.";
const HEADER = codec.header();
const eqArr = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const pyList = (xs) => `[${xs.join(", ")}]`;

export class HxError extends Error { constructor(m) { super(m); this.name = "HxError"; } }
// No reply (or no next chunk) in time.
export class PedalTimeout extends HxError { constructor(m) { super(m); this.name = "PedalTimeout"; } }
// A ch 1 message that isn't the expected reply (spec AC5); kind names what was wrong.
export class BadReply extends HxError { constructor(kind, m) { super(m); this.name = "BadReply"; this.kind = kind; } }
// The Identity Reply names another device (spec AC1).
export class NotHxOne extends HxError { constructor(m) { super(m); this.name = "NotHxOne"; } }
// The MIDI port went away.
export class PortGone extends HxError { constructor(m) { super(m); this.name = "PortGone"; } }

// session.firmware_display: "3.8.3.0.0" -> "3.83"; "3.10.2.0.0" -> "3.10.2"; null -> "unknown" (spec AC1)
export function firmwareDisplay(firmware) {
  if (firmware === null || firmware === undefined) return "unknown";
  const parts = firmware.split(".");
  if (parts.length < 3) return firmware;
  const [a, b, c] = parts;
  return b.length === 1 && c.length === 1 ? `${a}.${b}${c}` : `${a}.${b}.${c}`;
}

export class Identity {
  constructor(firmware, version) { this.firmware = firmware; this.version = version; Object.freeze(this); }
  get display() { return firmwareDisplay(this.firmware); }
  get tested() { return this.firmware === TESTED_FIRMWARE; }
}

// session.State: current preset; unsaved is null (unknown) except right after a notification (our own select, the
// globals write): the pedal never pushes edits made on it to Sweetspot, and every state reply makes it unknown again
export const State = (current = null, unsaved = null) => Object.freeze({ current, unsaved });

// session.Record: problems non-empty means invalid (spec AC8), never writable
export class Record {
  constructor(n, body, problems = []) { this.n = n; this.body = body; this.problems = Object.freeze([...problems]); Object.freeze(this); }
  get invalid() { return this.problems.length > 0; }
}

export class HxSession {
  constructor(wire, { models = null, channel = 1, timeout = 2.0, globalsTimeout = 30.0 } = {}) {
    this.wire = wire;
    this.models = models;
    this.channel = channel;
    this.timeout = timeout; this.globalsTimeout = globalsTimeout;
    this.firmware = null;
    this.identity = null;
    this.state = State();
    this.log = [];          // ignored or stale messages (time, first 16 bytes, why)
    this.on_state = null;   // (state) on every change
    this._seq = [0, 0];
    this._ch1 = [];
    this._pedalSeq = null;  // the pedal's own counter on its last ch 1 message; null: not known yet
    this._other = [];       // non-Line 6 traffic (Identity Reply, image info) until connect takes it
    this._pingReplies = 0;
    this._stateReplies = 0;
    this._failed = null;
    this.writeBegan = false;  // the last writeRecord sent something: from then on its record's state is unknown
  }

  // ---- plumbing
  _note(raw, why) {
    const line = `${fixed(this.wire.now(), 3)} ${hex(raw.subarray(0, 16), " ")} ${why}`;
    this.log.push(line);
  }

  _nextSeq(ch) {
    const seq = this._seq[ch];
    this._seq[ch] = (seq + 1) % 128;
    return seq;
  }

  _checkAlive() {
    if (this._failed !== null) throw new BadReply("aborted", `The session stopped after an error (${this._failed}); reconnect.`);
  }

  _fail(e) { this._failed = e.message; return e; }

  get failed() { return this._failed !== null; }

  _send(raw, cap = null) {
    try {
      this.wire._send(raw, cap);
    } catch (e) {
      if (e instanceof UnsafeMessage) throw e;
      throw this._fail(new PortGone(`The HX One's MIDI port is gone (${e?.message ?? e}). Reconnect it and retry.`));
    }
  }

  _pump() {
    let got;
    try { got = this.wire.drain(); } catch (e) { throw this._fail(new PortGone(`The HX One's MIDI port is gone (${e?.message ?? e}).`)); }
    for (const raw of got) {
      if (!codec.startsWith(raw, HEADER)) { this._other.push(raw); continue; }
      const m = codec.parse(raw);
      const ch = raw.length > 7 ? raw[7] : null;
      if (m === null) {
        if (ch === 1) this._ch1.push(raw);  // malformed: the job that reads it aborts
        else this._note(raw, "malformed Line 6 message ignored");
      } else if (m.ch === 0) this._onCh0(raw, m);
      else if (m.ch === 1) this._ch1.push(raw);
      else this._note(raw, `message on ch ${m.ch} ignored`);
    }
  }

  _onCh0(raw, m) {
    const f = m.flags, p = m.payload, w = codec.words(p);
    if (m.chunk === 0 && eqArr(f, REPLY) && p.length === 14 && w[0] === 1 && w[1] === 4) { this._pingReplies += 1; return; }
    if (m.chunk === 0 && eqArr(f, STATE_REPLY) && p.length === 21 && eqArr(w.slice(0, 4), [1, 0xC, 0, 2]) && w[4] <= 127) {
      this.state = State(w[4], null);  // the preset only; the owner may have edited it on the pedal since any notification
      this._stateReplies += 1;
      this._changed();
      return;
    }
    if (m.chunk === 0 && eqArr(f, NOTIFICATION) && p.length === 28 && eqArr(w.slice(0, 3), [2, 0x10, 2]) && w[3] <= 127
        && w[4] === 3 && (w[5] === 0 || w[5] === 1) && w[6] === 0) {
      this.state = State(w[3], Boolean(w[5]));
      this._changed();
      return;
    }
    this._note(raw, "ch 0 message ignored");
  }

  _changed() { if (this.on_state) this.on_state(this.state); }

  async _wait(ready, timeout, what, { job = true } = {}) {
    const deadline = this.wire.now() + timeout;
    for (;;) {
      this._pump();
      if (ready()) return;
      if (this.wire.now() >= deadline) {
        const e = new PedalTimeout(`HX One did not answer ${what} within ${g(timeout)}s.`);
        throw job ? this._fail(e) : e;
      }
      if (!this.wire.port_present()) throw this._fail(new PortGone("The HX One's MIDI port is gone."));
      await this.wire.pause();
    }
  }

  async _nextCh1(timeout, what) {
    await this._wait(() => this._ch1.length > 0, timeout, what);
    const raw = this._ch1.shift();
    const m = codec.parse(raw);
    if (m === null) throw this._fail(new BadReply("packing", `malformed reply to ${what}: ${hex(raw.subarray(0, 16), " ")}`));
    const last = this._pedalSeq;
    this._pedalSeq = m.seq;
    if (last !== null && m.seq !== (last + 1) % 128) {
      throw this._fail(new BadReply("sequence", `${what}: the pedal's message counter went from ${last} to ${m.seq}, so messages were missed. ${OTHER_PROGRAM}`));
    }
    return m;
  }

  _dropStale(before) {
    while (this._ch1.length) {
      const raw = this._ch1.shift();
      this._pedalSeq = codec.parse(raw)?.seq ?? null;
      this._note(raw, `stale ch 1 message dropped before a ${before}`);
    }
  }

  // fail unless the reply just taken was the only one: see "Another program's replies" above
  async _onlyReply(what) {
    this._pump();
    if (!this._ch1.length) {
      this._send(codec.frame(1, this._nextSeq(1), 0, 0x00, 0x07, W(1, 0, 0)));
      const m = await this._nextCh1(this.timeout, `the ping after ${what}`);
      if (m.chunk === 0 && eqArr(m.flags, REPLY) && m.payload.length === 14 && eqArr(codec.words(m.payload).slice(0, 2), [1, 4])) return;
    }
    throw this._fail(new BadReply("crossed", `${what}: more came from the pedal than was asked for, so this may be another preset's data. ${OTHER_PROGRAM}`));
  }

  // one request; stale ch 1 traffic can't answer it: it is logged and dropped first
  _request(ch, flags, ...ws) {
    this._checkAlive();
    this._pump();
    this._dropStale("request");
    this._send(codec.frame(ch, this._nextSeq(ch), 0, ...flags, W(...ws)));
  }

  _expect(m, flags, words, length, what) {
    if (m.chunk !== 0) throw this._fail(new BadReply("chunk_order", `reply to ${what} starts at chunk ${m.chunk}`));
    if (!eqArr(m.flags, flags)) throw this._fail(new BadReply("flags", `reply to ${what} has flags ${h2(m.fa)}/${h2(m.fb)}`));
    const w = codec.words(m.payload);
    if (words !== null && !eqArr(w.slice(0, 1), words.slice(0, 1))) throw this._fail(new BadReply("command", `reply to ${what} has command ${pyList(w.slice(0, 1))}`));
    if (m.payload.length !== length || (words !== null && !eqArr(w.slice(1, 2), words.slice(1, 2)))) {
      throw this._fail(new BadReply("length", `reply to ${what} has the wrong length`));
    }
    if (words !== null && !eqArr(w.slice(2, words.length), words.slice(2))) {
      throw this._fail(new BadReply("value", `reply to ${what} is [${w.slice(0, words.length).map((x) => `'0x${x.toString(16)}'`).join(", ")}]`));
    }
  }

  // ---- connect: the spec AC3 sequence: Identity Request, ping ch 0, ping ch 1, count, state query
  async connect() {
    this._checkAlive();
    this._send(guard.identityRequest());
    const isIdentity = (r) => r[0] === 0xF0 && r[1] === 0x7E && r[3] === 0x06 && r[4] === 0x02;
    await this._wait(() => this._other.some(isIdentity), this.timeout, "the Identity Request");
    const at = this._other.findIndex(isIdentity);
    const reply = this._other.splice(at, 1)[0];
    if (reply.length !== 17 || !eqArr([...reply.subarray(5, 8)], LINE6) || !eqArr([...reply.subarray(8, 10)], FAMILY) || !eqArr([...reply.subarray(10, 12)], MEMBER)) {
      throw this._fail(new NotHxOne("This device isn't an HX One (Line 6 family 25, member 05 expected)."));
    }
    let info = null;
    try {
      await this._wait(() => this._other.some((r) => codec.imageInfo(r) !== null), this.timeout, "image info", { job: false });
    } catch (e) {
      if (!(e instanceof PedalTimeout)) throw e;
      this._note(new Uint8Array(0), "no image-info message: firmware unknown, writes off");
    }
    for (const r of [...this._other]) {
      const got = codec.imageInfo(r);
      if (got !== null && info === null) {
        info = got;
        this._other.splice(this._other.indexOf(r), 1);
      }
    }
    this.firmware = info ? info.firmware : null;
    this.identity = new Identity(this.firmware, reply.slice(12, 16));
    await this.ping(0);
    await this.ping(1);
    await this.count();
    await this.queryState();
    guard.setChannel(this.channel);
    return this.identity;
  }

  // ---- requests
  // ping on ch 0 (answered through the ch 0 handler) or ch 1; returns the reply's value on ch 1
  async ping(ch) {
    if (ch === 0) {
      const before = this._pingReplies;
      this._request(0, [0x00, 0x07], 1, 0, 0);
      await this._wait(() => this._pingReplies > before, this.timeout, "ping (ch 0)");
      return 0;
    }
    this._request(1, [0x00, 0x07], 1, 0, 0);
    const m = await this._nextCh1(this.timeout, "ping (ch 1)");
    this._expect(m, REPLY, [1, 4], 14, "ping (ch 1)");
    return codec.words(m.payload)[2];
  }

  async count() {
    this._request(1, [0x00, 0x07], 5, 0, 0);
    const m = await this._nextCh1(this.timeout, "count");
    this._expect(m, REPLY, [1, 4, RECORD_COUNT], 14, "count");
    return RECORD_COUNT;
  }

  // the state query (D 4 0, 1E on ch 0): its reply gives the pedal's current preset (also one changed on the pedal)
  // and makes the unsaved flag unknown; the flag comes only in notifications (spec AC4, amended)
  async queryState() {
    const before = this._stateReplies;
    this.sendStateQuery();
    await this._wait(() => this._stateReplies > before, this.timeout, "the state query");
    return this.state;
  }

  // JS only (the browser engine's live state and keep-alive, spec AC3/AC4 amended; the Python CLI has none): send
  // the state query without waiting. The ch 0 handler applies its reply and counts it in stateReplies.
  sendStateQuery() {
    this._request(0, [0x00, 0x07], 0xD, 4, 0);
    this._send(codec.frame(0, this._nextSeq(0), 0, 0x00, 0x03, W(0x1E)));
  }
  get stateReplies() { return this._stateReplies; }

  // handle what has arrived (notifications) without sending anything
  poll() {
    this._pump();
    return this.state;
  }

  async readName(n) {
    if (!(Number.isInteger(n) && n >= 0 && n <= 127)) throw new ValueError("presets are 0-127");
    const what = `read name ${pad3(n)}`;
    this._request(1, [0x00, 0x0B], 0x6, 4, n);
    const m = await this._nextCh1(this.timeout, what);
    this._expect(m, NAME_REPLY, [1, 0x19, 0, 0x11], 35, what);
    const name = m.payload.subarray(16, 32);
    const end = name.indexOf(0);
    return String.fromCharCode(...(end < 0 ? name : name.subarray(0, end)));
  }

  // record n (0-127 a preset, 128 the globals), checked (spec AC8): failures are in problems
  async readRecord(n) {
    if (!(Number.isInteger(n) && n >= 0 && n <= 128)) throw new ValueError("records are 0-128");
    const what = n < 128 ? `read record ${pad3(n)}` : "read settings";
    const last = n < 128 ? codec.READ_LAST_PRESET : codec.READ_LAST_GLOBALS;
    const size = 12 + (n < 128 ? codec.PRESET_BODY : codec.GLOBALS_BODY);
    const most = Math.ceil(size / codec.READ_CHUNK);
    this._request(1, [0x00, 0x0B], 0xC, 4, n);
    const chunks = [];
    for (;;) {
      const m = await this._nextCh1(this.timeout, chunks.length ? `${what} (chunk ${chunks.length})` : what);
      if (m.chunk !== chunks.length) throw this._fail(new BadReply("chunk_order", `${what}: chunk ${m.chunk} where ${chunks.length} was expected`));
      if (eqArr(m.flags, codec.READ_MORE) && chunks.length < most - 1) {
        if (m.payload.length !== codec.READ_CHUNK + codec.READ_FILLER) throw this._fail(new BadReply("length", `${what}: chunk ${m.chunk} has the wrong length`));
        chunks.push(m);
        continue;
      }
      if (!eqArr(m.flags, last) || chunks.length !== most - 1) throw this._fail(new BadReply("flags", `${what}: chunk ${m.chunk} has flags ${h2(m.fa)}/${h2(m.fb)}`));
      chunks.push(m);
      break;
    }
    let body;
    try {
      body = codec.joinRecord(chunks);
    } catch (e) {
      if (e instanceof codec.RecordError) throw this._fail(new BadReply("header", `${what}: ${e.message}`));
      throw e;
    }
    await this._onlyReply(what);
    const problems = n < 128 ? record.validate(body, this.models) : record.validateGlobals(body);
    return new Record(n, body, problems);
  }

  async select(n) {
    if (!(Number.isInteger(n) && n >= 0 && n <= 127)) throw new ValueError("presets are 0-127");
    const what = `select ${pad3(n)}`;
    this._request(1, [0x00, 0x0B], 0xE, 4, n);
    this._expect(await this._nextCh1(this.timeout, what), REPLY, [1, 4, 0], 14, what);
    this.state = State(n, false);  // the pedal reports the selected preset clean (model127 capture)
    this._changed();
  }

  // write record n with the spec table's write messages, then wait for the single ack. Low level: no backup, gate
  // or read-back; only hxone/ops.js writeJob calls this, and the guard refuses the messages without cap.
  async writeRecord(n, body, cap) {
    const kind = n < 128 ? "preset" : "globals";
    const what = n < 128 ? `write ${pad3(n)}` : "write settings";
    this.writeBegan = false;
    this._checkAlive();
    this._pump();
    this._dropStale("write");
    const seqs = [this._seq[1], (this._seq[1] + 1) % 128];
    const msgs = codec.writeMessages(kind, n, body, seqs);
    this._seq[1] = (seqs[1] + 1) % 128;
    for (const raw of msgs) { this._send(raw, cap); this.writeBegan = true; }
    const timeout = n === 128 ? this.globalsTimeout : this.timeout;
    this._expect(await this._nextCh1(timeout, what), REPLY, [1, 4, 0], 14, what);
  }

  // a Control Change on the app's MIDI channel (spec AC6, AC18); the guard allows only the listed ones
  cc(num, value) {
    this._send(Uint8Array.of(0xB0 | (this.channel - 1), num & 0xFF, value & 0xFF));
  }

  setChannel(n) {
    guard.setChannel(n);
    this.channel = n;
  }
}

const pad3 = (n) => String(n).padStart(3, "0");
const h2 = (n) => n.toString(16).toUpperCase().padStart(2, "0");
