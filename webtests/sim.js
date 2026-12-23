// A byte-level MS-50G+ simulator in JS: a port of tests/sim.py's Sim (the replies and the fault flags the
// browser tests need). It runs in Node (the latch tests) and in the browser (the Playwright walkthroughs,
// behind webtests/fake_midi.js). Test-only: never served by the app.
import { HEADER as Z, CMD_SLOT_DUMP, build_current_upload, build_slot_upload, parse_patch_dump, concat, startsWith, equal } from "../web/core/codec.js";
import { Patch, PatchError } from "../web/core/patch.js";
import { EDTB_WIDTHS } from "../web/core/effects.js";

const ACK = concat(Z, Uint8Array.of(0x00, 0x00, 0xF7));
const NAK = concat(Z, Uint8Array.of(0x00, 0x0a, 0xF7));
export const MODEL_CODES = { "MS-50G+": 0x23, "MS-60B+": 0x2E, "MS-70CDR+": 0x2F };
const u8 = (...xs) => Uint8Array.from(xs.flat());
const hexb = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const v5 = (v) => u8(v & 0x7F, (v >>> 7) & 0x7F, (v >>> 14) & 0x7F, (v >>> 21) & 0x7F, (v >>> 28) & 0x0F);

// tests/fake.py stock_slots(): the four fixture patches in turn, renamed "Patch NN"
export const stockSlots = (pool) => Array.from({ length: 100 }, (_, i) => new Patch(pool[i % 4]).renamed(`Patch ${String(i).padStart(2, "0")}`).raw);

export class Sim {
  constructor({ slots, model = "MS-50G+", firmware = "1.40" }) {
    this.slots = slots.map((s) => Uint8Array.from(s));
    this.model = model; this.firmware = firmware;
    this.code = MODEL_CODES[model] ?? 0x7E;
    this.current = 0;
    this.buffer = null;
    this.writes = [];
    this.tuner_on = null;
    this.settings = {};
    this.write_ack = true;
    this.sent = [];        // host -> pedal, in order (hex)
    this.onreply = () => {};  // (Uint8Array) the pedal sends a message
    this.before = null;    // (raw) -> "drop" | undefined: a test hook run before the pedal answers
    this._bank = 0;
    this.autosave_ms = null;  // AUTO SAVE: store live edits this long after the last one, and when another patch is chosen
    this._timer = null;
  }

  // AUTO SAVE stores without a word: what the real pedal announces is unverified (docs/ux ADR-X2)
  store() {
    clearTimeout(this._timer);
    this._timer = null;
    if (this.buffer !== null) this.slots[this.current] = this.buffer;
  }

  playing() { return this.buffer ?? this.slots[this.current]; }
  reply(...msgs) { for (const m of msgs) this.onreply(m); }
  inject(raw) { this.onreply(Uint8Array.from(raw)); }

  receive(raw) {
    raw = Uint8Array.from(raw);
    this.sent.push(Array.from(raw, (x) => x.toString(16).padStart(2, "0")).join(""));
    if (this.before && this.before(raw) === "drop") return;
    if (equal(raw, hexb("F07E7F0601F7"))) {
      const fw = Array.from(this.firmware.padEnd(4, " ").slice(0, 4), (c) => c.charCodeAt(0));
      return this.reply(u8(0xF0, 0x7E, 0x00, 0x06, 0x02, 0x52, 0x6E, 0x00, this.code, 0x00, fw, 0xF7));
    }
    if (raw[0] === 0xB0 && raw[1] === 0x20) { this._bank = raw[2]; return; }
    if (raw[0] === 0xB0) return;
    if (raw[0] === 0xC0) return this._select(this._bank * 10 + raw[1]);
    const cmd = raw.subarray(Z.length);
    if (equal(raw, concat(Z, u8(0x44, 0xF7)))) return this.reply(concat(Z, u8(0x43, 0x64, 0x00, 0x50, 0x06, 0x64, 0x00, 0x0A, 0x00, 0x02), new Uint8Array(16), u8(0xF7)));
    if (equal(raw, concat(Z, u8(0x33, 0xF7)))) {
      const bank = Math.floor(this.current / 10), prog = this.current % 10;
      return this.reply(u8(0xB0, 0, 0), u8(0xB0, 0x20, bank), u8(0xC0, prog));
    }
    if (equal(raw, concat(Z, u8(0x50, 0xF7)))) return this.reply(ACK);
    if (equal(raw, concat(Z, u8(0x64, 0x13, 0xF7)))) return this.reply(build_current_upload(this.playing()));
    if (equal(raw, concat(Z, u8(0x64, 0x0b, 0xF7))) || equal(raw, concat(Z, u8(0x64, 0x0c, 0xF7)))) { this.tuner_on = raw[Z.length + 1] === 0x0b; return; }
    if (cmd[0] === 0x46) return this.reply(build_slot_upload(cmd[3] * 10 + cmd[5], this.slots[cmd[3] * 10 + cmd[5]]));
    if (startsWith(cmd, CMD_SLOT_DUMP)) {
      const { slot, data } = parse_patch_dump(raw);
      this.writes.push(slot);
      this.slots[slot] = data;
      return this.reply(this.write_ack ? ACK : NAK);
    }
    if (cmd[0] === 0x64 && cmd[1] === 0x20 && cmd[2] === 0x00) return this._live(cmd);
  }

  _select(slot) {
    if (this._timer !== null) this.store();
    this.buffer = null;
    this.current = slot;
    const bank = Math.floor(slot / 10), prog = slot % 10;
    let tempo = null;
    try { tempo = new Patch(this.slots[slot]).tempo; } catch (e) { if (!(e instanceof PatchError)) throw e; }
    this.reply(concat(Z, u8(0x64, 0x26, 0x00, 0x00, bank & 0x7F, bank >> 7, prog & 0x7F, prog >> 7, 0xF7)));
    if (tempo !== null) this.reply(concat(Z, u8(0x64, 0x20, 0x00, 0x64, 0x02), v5(tempo), u8(0xF7)));
    this.reply(u8(0xB0, 0, 0), u8(0xB0, 0x20, bank), u8(0xC0, prog));
  }

  _live(cmd) {
    if (this.autosave_ms !== null && !(cmd[3] === 0x64 && cmd[4] !== 0x02)) {
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this.store(), this.autosave_ms);
    }
    const target = cmd[3], param = cmd[4], value = cmd[5] | (cmd[6] << 7);
    if (target === 0x64 && param === 0x02) {
      this.buffer = withTempo(this.playing(), value);
      return this.reply(concat(Z, u8(0x64, 0x20, 0x00, 0x64, 0x02), v5(value), u8(0xF7)));
    }
    if (target === 0x64) {
      this.settings[param] = value;
      return this.reply(concat(Z, u8(0x64, 0x20, 0x01, 0x64, param), v5(value), u8(0xF7)));
    }
    this.buffer = withParam(this.playing(), target, param, value);
    return this.reply(concat(Z, u8(0x64, 0x20, 0x01, target, param), v5(value), u8(0xF7)));
  }
}

function withTempo(raw, bpm) {
  const p = new Patch(raw), [off] = p.chunks.get("PRM2"), b = Uint8Array.from(raw);
  const old = b[off + 30] | (b[off + 31] << 8), v = (old & 0xF) | (bpm << 4);
  b[off + 30] = v & 0xFF; b[off + 31] = v >> 8;
  return b;
}

function withParam(raw, target, param, value) {
  const p = new Patch(raw);
  if (target >= p.effects.length) return raw;
  const [off] = p.chunks.get("EDTB"), b = Uint8Array.from(raw), at = off + 24 * target;
  let entry = 0n;
  for (let i = 23; i >= 0; i--) entry = (entry << 8n) | BigInt(b[at + i]);
  if (param === 0) entry = (entry & ~1n) | BigInt(value & 1);
  else if (param >= 2) {
    const pos = BigInt(30 + EDTB_WIDTHS.slice(0, param - 2).reduce((s, w) => s + w, 0)), w = EDTB_WIDTHS[param - 2];
    const mask = (1n << BigInt(w)) - 1n;
    entry = (entry & ~(mask << pos)) | ((BigInt(value) & mask) << pos);
  }
  for (let i = 0; i < 24; i++) { b[at + i] = Number(entry & 0xFFn); entry >>= 8n; }
  return b;
}
