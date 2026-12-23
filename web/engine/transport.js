// Port of src/sweetspot/device.py (Wire, Pedal): the only place a message reaches the pedal. Every outgoing
// message passes the injected guard's check() first (spec AC6, design ADR-B4, ADR-H3).
//
// The physical port is injected, so the same code runs on Web MIDI and on the test fakes:
//   port.output                the MIDIOutput: its send is called in one place in web/, right after
//                              guard.check (spec AC6; webtests/static.test.js)
//   port.pending()             -> [{data: Uint8Array, timeStamp}] received since the last call, in order;
//                              timeStamp on the clock() scale (seconds)
//   port.present()             -> bool: the pedal's port is still there (heartbeat, statechange)
//   port.close()
// clock() -> seconds (performance.now()/1000 in the browser); idle() -> a promise that yields briefly.
// Requests wait asynchronously; the engine runs one job at a time (ADR-B5), so nothing interleaves.

import { HEADER as Z, CMD_CURRENT_DUMP, build_slot_upload, parse_patch_dump, concat, startsWith, equal, hex } from "../core/codec.js";
import * as guard from "../core/guard.js";
import { ValueError, UnsafeMessage } from "../core/errors.js";
import { Patch } from "../core/patch.js";

export const PORT_HINT = "ZOOM MS Plus";
export const MODELS = Object.freeze({ 0x23: "MS-50G+" });

export class DeviceNotFound extends Error { constructor(m) { super(m); this.name = "DeviceNotFound"; } }
export class ProtocolError extends Error { constructor(m) { super(m); this.name = "ProtocolError"; } }
export class PedalBusy extends Error { constructor(m) { super(m); this.name = "PedalBusy"; } }
// device.SettingMismatch(ProtocolError)
export class SettingMismatch extends ProtocolError {
  constructor(sid, sent, got) {
    super(`Pedal acknowledged setting ${hex2(sid)} with ${got === null ? "None" : got}, not ${sent}.`);
    this.name = "SettingMismatch"; this.sid = sid; this.sent = sent; this.got = got;
  }
}
// The JS counterpart of Python's OSError from a vanished MIDI port (ADR-B4): every flow catches it where
// Python catches OSError. Its text is the simulator's, so messages compare exactly.
export class PortGone extends Error { constructor(m = "MIDI port is gone") { super(m); this.name = "PortGone"; this.pyname = "OSError"; } }

const hex2 = (n) => "0x" + n.toString(16).padStart(2, "0");  // Python f"{n:#04x}"
const g = (x) => String(Number(x));                          // Python f"{x:g}" for the timeouts used here
const d2 = (n) => String(n).padStart(2, "0");
const bytes = (...xs) => Uint8Array.from(xs.flat());
const fromHex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));

const LOADED = concat(Z, bytes(0x64, 0x26));

// device.v5 / from_v5
export function v5(value) {
  if (!(Number.isInteger(value) && value >= 0 && value < 2 ** 32)) throw new ValueError(`value ${value} out of range`);
  return Uint8Array.of(value & 0x7F, (value >>> 7) & 0x7F, (value >>> 14) & 0x7F, (value >>> 21) & 0x7F, (value >>> 28) & 0x0F);
}
export const from_v5 = (b) => Array.from(b.subarray(0, 5)).reduce((s, x, i) => s + (x & 0x7F) * 2 ** (7 * i), 0);

export class Identity {
  constructor(model, model_code, firmware) { this.model = model; this.model_code = model_code; this.firmware = firmware; Object.freeze(this); }
}
export class Info {
  constructor(patches, patch_size, per_bank) { this.patches = patches; this.patch_size = patch_size; this.per_bank = per_bank; Object.freeze(this); }
}

// The generic port path (design ADR-H3): the one place in web/ that sends to a MIDI output. The guard is
// injected: every outgoing message passes guard.check(raw, cap) first, then the output's send (spec AC6).
// cap is a capability token for guards that need one; the Zoom guard ignores it.
export class Wire {
  constructor(port, guard, { clock, idle, timeout = 2.0 }) {
    this._port = port;
    this._guard = guard;
    this.timeout = timeout; this._clock = clock; this._idle = idle;
    this._backlog = [];   // [{data, timeStamp}]
    this._held = null;    // set while events are held: stale traffic kept for poll_events
    this._latched = false;
    this.loads = 0;       // patch-load notices (64 26) received, whoever read them (docs/ux ADR-X2)
    this._t0 = -Infinity;   // when the running request was sent: replies stamped earlier are stale (ADR-B4)
    this.on_refusal = null; // (raw, error) for every message the guard refuses (AC15)
  }

  close() { this._port.close(); }

  // ---- low level ---------------------------------------------------------------------------
  // web/ holds exactly one call of send on an output: the MIDIOutput's, here, right after the guard's check (spec AC6).
  _send(raw, cap = null) {
    try {
      this._guard.check(raw, cap);  // first, as in Python: an unsafe message is refused whatever the port's state
    } catch (e) {
      if (this.on_refusal && e instanceof UnsafeMessage) { e.counted = true; try { this.on_refusal(raw, e); } catch { /* a listener */ } }
      throw e;
    }
    if (this._latched || !this._port.present()) { this._latched = true; throw new PortGone(); }
    this._port.output.send(raw);
  }

  // ADR-B4: once the port has disappeared, the transport stays closed until a fresh connect.
  latch() { this._latched = true; }

  _drain() {
    for (const m of this._port.pending()) {
      if (startsWith(m.data, LOADED)) this.loads += 1;
      // ADR-B4: a message stamped before the running request was sent is stale even if it is handled after
      // the send; it is set aside as _set_aside_stale does
      if (m.timeStamp < this._t0) { if (this._held !== null) this._held.push(m); }
      else this._backlog.push(m);
    }
  }

  async receive(match, what) {
    const deadline = this._clock() + this.timeout;
    for (;;) {
      this._drain();
      const i = this._backlog.findIndex((m) => match(m.data) && m.timeStamp <= deadline);
      if (i >= 0) return this._backlog.splice(i, 1)[0].data;
      if (this._clock() >= deadline) {
        throw new ProtocolError(`Pedal did not answer ${what} within ${g(this.timeout)}s. Close other MIDI apps using the pedal and retry.`);
      }
      await this._idle();
    }
  }

  async request(raw, prefix, what) {
    this._set_aside_stale();  // stale traffic must not satisfy this request
    this._send(raw);
    return this.receive((r) => startsWith(r, prefix), what);
  }

  drain() {
    this._drain();
    const out = this._backlog.map((m) => m.data);
    this._backlog = [];
    return out;
  }

  _set_aside_stale() {
    this._drain();
    if (this._held !== null) this._held.push(...this._backlog);
    this._backlog = [];
    this._t0 = this._clock();  // the next send's time: anything stamped earlier is stale
  }

  hold_events() { if (this._held === null) this._held = []; }

  poll_events() {
    this._drain();
    const out = [...(this._held ?? []), ...this._backlog].map((m) => m.data);
    if (this._held !== null) this._held = [];
    this._backlog = [];
    return out;
  }

  port_present() { return !this._latched && this._port.present(); }

  // wire.Wire.now / pause: the injected clock, and one idle step, for callers that run their own receive loop
  // (web/hxone/session.js; design C1, C2 as built). The Zoom Pedal doesn't use them.
  now() { return this._clock(); }
  pause() { return this._idle(); }

  // device.Pedal.events: every incoming message; requests made meanwhile don't swallow them
  async *events() {
    this._held = [];
    try {
      for (;;) {
        this._drain();
        while (this._held.length || this._backlog.length) yield (this._held.length ? this._held : this._backlog).shift().data;
        await this._idle();
      }
    } finally {
      this._held = null;
    }
  }
}

// The Zoom guard ignores the capability: Zoom bytes and behaviour are as before the Wire split (ADR-H3).
const ZOOM_GUARD = Object.freeze({ check: (raw, _cap) => guard.check(raw) });

export class Pedal extends Wire {
  // device.Pedal.__init__ (ports injected; the lock is the engine's Web Lock, taken before opening)
  constructor({ port, clock, idle, timeout = 2.0 }) {
    super(port, ZOOM_GUARD, { clock, idle, timeout });
    this._edit_mode = false;
  }

  // device.Pedal.send. Inside this class it is called as _send (Wire), so web/ holds exactly one call of send on an
  // output: the MIDIOutput's, right after the guard's check (spec AC6).
  send(raw) { this._send(raw); }

  // ---- inspect -----------------------------------------------------------------------------
  async identity() {
    const r = await this.request(fromHex("F07E7F0601F7"), fromHex("F07E"), "identity request");
    if (r.length < 15 || r[3] !== 0x06 || r[4] !== 0x02 || r[5] !== 0x52 || r[6] !== 0x6e || r[7] !== 0x00) {
      throw new ProtocolError(`unexpected identity reply ${hex(r)} (not a Zoom MS Plus pedal?)`);
    }
    const code = r[8], fw = r.subarray(10, 14);
    if (!Array.from(fw).every((b) => b >= 0x20 && b < 0x7F)) throw new ProtocolError(`unexpected firmware string in identity reply ${hex(r)}`);
    return new Identity(MODELS[code] ?? `unknown Zoom 0x${code.toString(16).toUpperCase().padStart(2, "0")}`, code, String.fromCharCode(...fw));
  }

  async info() {
    const r = await this.request(concat(Z, bytes(0x44, 0xF7)), concat(Z, bytes(0x43)), "device info (44)");
    const b = r.subarray(Z.length + 1);
    if (b.length < 9) throw new ProtocolError(`short device info reply ${hex(r)}`);
    return new Info(b[0] | (b[1] << 7), b[2] | (b[3] << 7), b[6] | (b[7] << 7));
  }

  async location() {
    this._set_aside_stale();
    this._send(concat(Z, bytes(0x33, 0xF7)));
    let bank = null;
    const deadline = this._clock() + this.timeout;  // overall, so a stream of stray CCs can't keep us here
    for (;;) {  // the reply is CC0, CC32 (bank), PC; a PC before our CC32 is someone else's
      if (this._clock() >= deadline) throw new ProtocolError(`Pedal did not answer current location (33) within ${g(this.timeout)}s.`);
      const r = await this.receive((x) => x[0] === 0xB0 || x[0] === 0xC0, "current location (33)");
      if (r[0] === 0xB0 && r[1] === 0x20) bank = r[2];
      else if (r[0] === 0xC0 && bank !== null) return bank * guard.PER_BANK + r[1];
    }
  }

  static _decode(raw, what) {
    try {
      return parse_patch_dump(raw, guard.PER_BANK);
    } catch (e) {
      if (e instanceof ValueError) throw new ProtocolError(`corrupt reply to ${what}: ${e.message}`);
      throw e;
    }
  }

  async current_patch() {
    const r = await this.request(concat(Z, bytes(0x64, 0x13, 0xF7)), concat(Z, CMD_CURRENT_DUMP), "current patch (64 13)");
    return Pedal._decode(r, "current patch").data;
  }

  async read_slot(slot) {
    const bank = Math.floor(slot / guard.PER_BANK), prog = slot % guard.PER_BANK;
    const req = concat(Z, bytes(0x46, 0, 0, bank, 0, prog, 0, 0xF7));
    const echo = concat(Z, bytes(0x45, 0, 0, bank, 0, prog, 0));
    const err = concat(Z, bytes(0x00, 0x0a));
    this._set_aside_stale();
    this._send(req);
    const r = await this.receive((x) => startsWith(x, echo) || startsWith(x, err), `read patch ${d2(slot + 1)} (46)`);
    if (startsWith(r, err)) throw new ProtocolError(`patch ${d2(slot + 1)} rejected by device`);
    const dump = Pedal._decode(r, `read patch ${d2(slot + 1)}`);
    if (dump.slot !== slot) {
      throw new ProtocolError(`asked for patch ${d2(slot + 1)}, pedal answered with ${dump.slot === null ? "an unnumbered dump" : `patch ${d2(dump.slot + 1)}`}`);
    }
    return dump.data;
  }

  // ---- control (edit buffer) -----------------------------------------------------------------
  select(slot) {
    if (!(Number.isInteger(slot) && slot >= 0 && slot < guard.BANKS * guard.PER_BANK)) throw new ValueError("slot must be 0-99");
    const bank = Math.floor(slot / guard.PER_BANK), prog = slot % guard.PER_BANK;
    for (const raw of [bytes(0xB0, 0, 0), bytes(0xB0, 0x20, bank), bytes(0xC0, prog)]) this._send(raw);
  }

  edit_mode() {
    if (!this._edit_mode) {
      this._send(concat(Z, bytes(0x50, 0xF7)));
      this._edit_mode = true;
    }
  }

  // device.Pedal.patch_changes: the slots the pedal announced switching to (64 26) in the messages waiting to be polled,
  // oldest first; consumes nothing
  patch_changes() {
    this._drain();
    const notice = concat(Z, bytes(0x64, 0x26)), n = Z.length;
    return [...(this._held ?? []), ...this._backlog].map((m) => m.data).filter((r) => startsWith(r, notice) && r.length >= n + 9)
      .map((r) => (r[n + 4] | (r[n + 5] << 7)) * guard.PER_BANK + (r[n + 6] | (r[n + 7] << 7)));
  }

  async _buffer_value(target, param_no) { return this.value_in(await this.current_patch(), target, param_no); }

  // device.Pedal.value_in: one live value of a patch, or null if it has no such one
  value_in(raw, target, param_no) {
    const patch = new Patch(raw);
    if (target === guard.SYSTEM_TARGET && param_no === 0x02) return patch.tempo;
    if (target < patch.effects.length) {
      const fx = patch.effects[target];
      if (param_no === 0) return fx.enabled ? 1 : 0;
      if (param_no >= 2 && param_no < 2 + fx.params.length) return fx.params[param_no - 2];
    }
    return null;
  }

  // check runs last before the change is sent (nothing is awaited in between); it throws to stop it
  async _live_set(target, param_no, value, ack, what, check = null) {
    this.edit_mode();
    const current = await this._buffer_value(target, param_no);
    if (check !== null) check();
    if (current === value) return;
    const raw = concat(Z, bytes(0x64, 0x20, 0x00, target, param_no), v5(value), bytes(0xF7));
    try {
      await this.request(raw, ack, what);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      const now = await this._buffer_value(target, param_no);
      if (now !== value) throw new ProtocolError(`Pedal did not apply ${what}: value is ${now === null ? "None" : now}, wanted ${value}.`);
    }
  }

  async set_param(fx_slot, param_no, value, check = null) {
    await this._live_set(fx_slot, param_no, value, concat(Z, bytes(0x64, 0x20, 0x01, fx_slot, param_no)),
      `parameter change (slot ${fx_slot + 1}, param ${param_no})`, check);
  }

  async set_tempo(bpm, check = null) {
    if (!(bpm >= 40 && bpm <= 250)) throw new ValueError("tempo must be 40-250 BPM");
    await this._live_set(guard.SYSTEM_TARGET, 0x02, bpm, concat(Z, bytes(0x64, 0x20, 0x00, 0x64, 0x02)), "tempo change", check);
  }

  async set_setting(sid, value) {
    const raw = concat(Z, bytes(0x64, 0x20, 0x00, 0x64, sid), v5(value), bytes(0xF7));  // the guard checks id and range
    const prefix = concat(Z, bytes(0x64, 0x20, 0x01, 0x64, sid));
    this._set_aside_stale();
    this._send(raw);
    const deadline = this._clock() + this.timeout;
    let ack;
    for (;;) {
      this._drain();
      const i = this._backlog.findIndex((m) => startsWith(m.data, prefix));
      if (i >= 0) {
        ack = this._backlog[i].data;
        if (this._held !== null) { for (let k = 0; k <= i; k++) this._held.push(this._backlog.shift()); }
        else this._backlog.splice(i, 1);
        break;
      }
      if (this._clock() >= deadline) throw new ProtocolError(`Pedal did not answer setting ${hex2(sid)} within ${g(this.timeout)}s.`);
      await this._idle();
    }
    const n = Z.length;
    if (ack.length !== n + 11 || ack[ack.length - 1] !== 0xF7 || ack[n + 6] || ack[n + 7] || ack[n + 8] || ack[n + 9]) {
      throw new SettingMismatch(sid, value, null);
    }
    if (ack[n + 5] !== value) throw new SettingMismatch(sid, value, ack[n + 5]);
  }

  tuner(on) { this._send(concat(Z, on ? bytes(0x64, 0x0b, 0xF7) : bytes(0x64, 0x0c, 0xF7))); }

  // ---- configure (flash) -----------------------------------------------------------------------
  async write_slot(slot, data, timeout = 5.0) {
    const msg = build_slot_upload(slot, data, guard.PER_BANK);
    const saved = this.timeout;
    this.timeout = timeout;
    let r;
    try {
      r = await this.request(msg, concat(Z, bytes(0x00)), `write patch ${d2(slot + 1)} (45)`);
    } catch (e) {
      if (e instanceof ProtocolError) return false;
      throw e;
    } finally {
      this.timeout = saved;
    }
    return equal(r, concat(Z, bytes(0x00, 0x00, 0xF7)));
  }
}
