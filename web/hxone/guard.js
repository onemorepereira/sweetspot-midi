// Port of src/sweetspot/hxone/guard.py: default-deny allowlist for every message sent to the HX One (spec AC6,
// design ADR-H3, ADR-H4, C4). check(raw, cap = null) allows only:
// - the Identity Request F0 7E 7F 06 01 F7;
// - the spec table's ping, count, state query, read name, read record and select messages, exactly as framed,
//   with any seq 0-127;
// - the spec table's write messages, and only when cap is the token registered by web/hxone/ops.js;
// - CC1 and CC2 = 127, CC3 0-127, CC4 0 or 127, CC5 0-2 and CC93 = 127, on the channel set with setChannel.
// Everything else throws UnsafeMessage, whose text holds the reason and the first 16 bytes. As the Zoom guard
// (ADR-B4), only a plain Uint8Array is accepted. The constants are private and frozen.

import { UnsafeMessage as ZoomUnsafe } from "../core/errors.js";
import * as codec from "./codec.js";
import { hex } from "./pyfmt.js";

const IDENTITY_REQUEST = Object.freeze([0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7]);
export const identityRequest = () => Uint8Array.from(IDENTITY_REQUEST);

const HEADER = Object.freeze([0xF0, 0x00, 0x01, 0x0C, 0x25, 0x05, 0x4D]);
const PING = Object.freeze([0x1, 0, 0]), COUNT = Object.freeze([0x5, 0, 0]), STATE = Object.freeze([0xD, 4, 0]);
const STATE_TYPE = 0x1E;
const NAME = 0x6, RECORD = 0xC, SELECT = 0xE;
const MAX_N = Object.freeze({ [NAME]: 127, [RECORD]: 128, [SELECT]: 127 });
const PRESET_SENT = 1439, GLOBALS_SENT = 283, WRITE_CHUNK = 210, PRESET_CHUNKS = 7;
const PRESET_HEAD = Object.freeze([0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);  // body bytes 0-11, the same in every preset
const PRESET_LAST_LEN = PRESET_SENT - 12 - 6 * WRITE_CHUNK;  // 167
const GLOBALS_LAST_LEN = GLOBALS_SENT - WRITE_CHUNK;  // 73
const GLOBALS_ANNOUNCE = Object.freeze([0xD, GLOBALS_SENT + 8, 128, GLOBALS_SENT, 0]);
const CCS = Object.freeze({
  1: Object.freeze([127]), 2: Object.freeze([127]), 4: Object.freeze([0, 127]), 5: Object.freeze([0, 1, 2]), 93: Object.freeze([127]),
});
const ccAllowed = (num, value) => (num === 3 ? value >= 0 && value <= 127 : Object.hasOwn(CCS, num) && CCS[num].includes(value));

let _channel = 1;    // the app's MIDI channel setting, 1-16
let _token = null;   // the write capability, registered once by web/hxone/ops.js

// hxone.guard.UnsafeMessage: extends the Zoom guard's, so the transport's refusal hook covers both (ADR-H3)
export class UnsafeMessage extends ZoomUnsafe { constructor(m) { super(m); this.name = "UnsafeMessage"; } }

// guard.register_write: create the write capability. Called once, by web/hxone/ops.js at import; a second call throws.
export function registerWrite() {
  if (_token !== null) throw new Error("the HX One write capability is already registered");
  _token = Object.freeze(Object.create(null));
  return _token;
}

// the registered token, for tests only, as the Python guard's test accessor (a static test keeps callers under webtests/)
export function _tokenForTests() {
  if (_token === null) throw new Error("import web/hxone/ops.js first: it registers the write capability");
  return _token;
}

// guard.set_channel: the MIDI channel (1-16) the CCs are allowed on (set on connect and on every change)
export function setChannel(n) {
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new RangeError("the MIDI channel is 1-16");
  _channel = n;
}
export const channel = () => _channel;

const refuse = (raw, reason) => new UnsafeMessage(`${reason}: ${hex(raw.subarray(0, 16), " ")}`);
const eqArr = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const flags = (m) => [m.fa, m.fb];

function writeShape(m) {
  if (m.ch !== 1) return null;
  const f = flags(m), p = m.payload;
  if (m.chunk === 0 && eqArr(f, codec.PRESET_ANNOUNCE) && p.length === 28) {
    const w = codec.words(p.subarray(0, 16));
    if (w[0] === 0xD && w[1] === PRESET_SENT + 8 && w[3] === PRESET_SENT && w[2] <= 127 && eqArr(Array.from(p.subarray(16)), PRESET_HEAD)) return "preset announcement";
    return null;
  }
  if (m.chunk === 0 && eqArr(f, codec.GLOBALS_ANNOUNCE) && p.length === 21 && eqArr(codec.words(p.subarray(0, 20)), GLOBALS_ANNOUNCE) && p[20] === 0) {
    return "globals announcement";
  }
  if (eqArr(f, codec.PRESET_CHUNK) && m.chunk <= PRESET_CHUNKS - 2 && p.length === WRITE_CHUNK) return "write chunk";
  if (eqArr(f, codec.PRESET_LAST) && m.chunk === PRESET_CHUNKS - 1 && p.length === PRESET_LAST_LEN + 1 && p[p.length - 1] === 0) return "preset last chunk";
  if (eqArr(f, codec.GLOBALS_LAST) && m.chunk === 1 && p.length === GLOBALS_LAST_LEN + 4 && p.subarray(p.length - 4).every((b) => b === 0)) return "globals last chunk";
  return null;
}

function requestOk(m) {
  if (m.chunk !== 0) return false;
  const f = flags(m), p = m.payload;
  if (eqArr(f, [0x00, 0x03])) return m.ch === 0 && p.length === 7 && eqArr(Array.from(p), [STATE_TYPE, 0, 0, 0, 0, 0, 0]);
  if (p.length !== 14 || p[12] !== 0 || p[13] !== 0) return false;
  const w = codec.words(p);
  if (eqArr(f, [0x00, 0x07])) return (eqArr(w, PING) && (m.ch === 0 || m.ch === 1)) || (eqArr(w, COUNT) && m.ch === 1) || (eqArr(w, STATE) && m.ch === 0);
  if (eqArr(f, [0x00, 0x0B]) && m.ch === 1 && Object.hasOwn(MAX_N, w[0]) && w[1] === 4) return w[2] <= MAX_N[w[0]];
  return false;
}

// guard.check: throw UnsafeMessage unless raw is on the allowlist (spec AC6). Write shapes need cap, the token.
export function check(raw, cap = null) {
  if (!(raw instanceof Uint8Array) || Object.getPrototypeOf(raw) !== Uint8Array.prototype) throw new UnsafeMessage("not a byte message (Uint8Array)");
  if (!raw.length) throw new UnsafeMessage("empty message");
  const status = raw[0];
  if (status !== 0xF0) {
    if (raw.length === 3 && status === (0xB0 | (_channel - 1)) && ccAllowed(raw[1], raw[2])) return;
    if (raw.length === 3 && (status & 0xF0) === 0xB0) throw refuse(raw, `CC${raw[1]} = ${raw[2]} on channel ${(status & 0x0F) + 1} is not allowed`);
    throw refuse(raw, "channel and system messages other than the listed CCs are not allowed");
  }
  if (eqArr(Array.from(raw), IDENTITY_REQUEST)) return;
  if (!eqArr(Array.from(raw.subarray(0, HEADER.length)), HEADER)) throw refuse(raw, "not an allowed HX One message");
  const m = codec.parse(raw);
  if (m === null || !codec.equal(codec.frame(m.ch, m.seq, m.chunk, m.fa, m.fb, m.payload), raw)) throw refuse(raw, "malformed Line 6 message");
  if (requestOk(m)) return;
  const shape = writeShape(m);
  if (shape !== null) {
    if (cap !== null && cap !== undefined && cap === _token) return;
    throw refuse(raw, `${shape} without the write capability`);
  }
  throw refuse(raw, "Line 6 command not on the allowlist");
}
