// A byte-level HX One simulator in JS: the parts of tests/sim_hx.py the browser tests need (the engine tests in
// Node and the Playwright walkthroughs behind webtests/fake_midi.js). Equality with Python is proven by the
// transcript replays (hx_replay.test.js); this one only has to answer as the pedal does. Test-only: never served.
//
// It answers the Identity Request (with the image-info message), ping, count, the state query, read name, read
// record, select, and the preset and globals writes (one ack after the last chunk), with sim_hx.py's timings:
// count 142 ms, a write's ack 40 ms (the globals' `globalsAckMs`, 16,929 ms as captured), and a notification
// 40 ms after a select and after the globals write's ack. onreply(data, delayMs) delivers a message; the caller
// schedules it.
// As the owner's pedal does (discovery "Live state on the real pedal", 2026-12-20): nothing is pushed unasked. A
// preset change or an edit made on the pedal (ownerSelect, ownerEdit) only changes the state the state query
// reports; `librarianPush` (off by default) makes them push a notification, as the Librarian has seen.
// `loaded` is what the pedal plays and shows: a copy of the current preset taken when it is selected. A write to the
// current slot refreshes it except for the FLUX settings (416-487), which wait for a select of that slot
// (docs/hxone-ui design "First FLUX write on the pedal", 2026-12-21).
// Knobs: firmware, current, unsaved; silent (answers nothing: the pedal stopped answering), dropAck (a record
// number), dropState and dropSelect (true: those requests aren't answered; a dropped select does nothing), identity (the Identity Reply's bytes, e.g. another device's), librarianPush.
import * as codec from "../web/hxone/codec.js";
import * as hx1b from "../web/hxone/hx1b.js";

const W = codec.toWords;
const IDENTITY = [0xF0, 0x7E, 0x00, 0x06, 0x02, 0x00, 0x01, 0x0C, 0x25, 0x00, 0x05, 0x00];
const flagsEq = (m, f) => m.fa === f[0] && m.fb === f[1];

export class SimHx {
  constructor(hx1bBytes, { firmware = "3.8.3.0.0", current = 0, unsaved = false, globalsAckMs = 16929 } = {}) {
    const { presets, globals } = hx1b.read(hx1bBytes);
    this.presets = presets.map((p) => Uint8Array.from(p));
    this.globals = Uint8Array.from(globals);
    this.firmware = firmware; this.current = current; this.unsaved = unsaved; this.globalsAckMs = globalsAckMs;
    const [maj, a, b] = firmware.split(".").map(Number);
    this.identity = Uint8Array.of(...IDENTITY, 0, 0, ((a * 10 + b) & 0x7F) || 0, (maj & 0x7F) || 0, 0xF7);
    this.silent = false;
    this.dropAck = null;
    this.dropState = false;
    this.dropSelect = false;
    this.loaded = Uint8Array.from(this.presets[current]);
    this.librarianPush = false;
    this.seq = [0, 0];
    this.nameBuf = new Uint8Array(17);
    this.received = [];   // every message from the host (hex), in order
    this.writes = [];     // record numbers written
    this.ccs = [];        // [num, value, channel]
    this.selects = [];
    this.onreply = () => {};
    this._write = null;
  }

  _send(ch, chunk, fa, fb, payload, delay = 0) {
    const seq = this.seq[ch];
    this.seq[ch] = (seq + 1) % 128;
    this.onreply(codec.frame(ch, seq, chunk, fa, fb, payload), delay);
  }

  _state() { return W(2, 0x10, 2, this.current, 3, this.unsaved ? 1 : 0, 0); }
  notify(delay = 0) { this._send(0, 0, 0x01, 0x07, this._state(), delay); }

  // what the owner does on the pedal: the real pedal tells Sweetspot nothing (only the state query sees it)
  ownerEdit() { this.unsaved = true; if (this.librarianPush) this.notify(); }
  ownerSelect(n) { this._load(n); if (this.librarianPush) this.notify(); }

  _load(n) { this.current = n; this.unsaved = false; this.loaded = Uint8Array.from(this.presets[n]); }

  receive(raw) {
    raw = Uint8Array.from(raw);
    this.received.push(codec.hex(raw));
    if (this.silent) return;
    if (codec.equal(raw, Uint8Array.of(0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7))) {
      this.onreply(this.identity, 0);  // the seq counters go on across a connect, as recorded on the pedal
      const text = `L6ImageType:main\0L6ImageVersion:${this.firmware}\0L6ImageType:none\0L6ImageVersion:none\0`;
      this.onreply(codec.concat(codec.imageInfoHeader(), Uint8Array.from(text, (c) => c.charCodeAt(0)), Uint8Array.of(0xF7)), 0);
      return;
    }
    if (raw[0] !== 0xF0) {
      if ((raw[0] & 0xF0) === 0xB0) this.ccs.push([raw[1], raw[2], (raw[0] & 0x0F) + 1]);
      return;
    }
    const m = codec.parse(raw);
    if (m === null) return;
    if (this._write && m.ch === 1 && (flagsEq(m, codec.PRESET_CHUNK) || flagsEq(m, codec.PRESET_LAST) || flagsEq(m, codec.GLOBALS_LAST))) return this._chunk(m);
    this._write = null;
    const w = codec.words(m.payload);
    if (flagsEq(m, [0x00, 0x07]) && w[0] === 1 && w[1] === 0 && w[2] === 0) return this._send(m.ch, 0, 0x00, 0x0B, W(1, 4, 0x3530000));
    if (m.ch === 1 && flagsEq(m, [0x00, 0x07]) && w[0] === 5) return this._send(1, 0, 0x00, 0x0B, W(1, 4, 0x81), 142);
    if (m.ch === 0 && flagsEq(m, [0x00, 0x07]) && w[0] === 0xD) return undefined;
    if (m.ch === 0 && flagsEq(m, [0x00, 0x03]) && w[0] === 0x1E) return this.dropState ? undefined : this._send(0, 0, 0x01, 0x03, W(1, 0xC, 0, 2, this.current));
    if (m.ch === 1 && flagsEq(m, [0x00, 0x0B]) && w[1] === 4) {
      const n = w[2];
      if (w[0] === 0x6 && n <= 127) return this._name(n);
      if (w[0] === 0xC && n <= 128) return this._read(n);
      if (w[0] === 0xE && n <= 127) return this._select(n);
    }
    if (m.ch === 1 && m.chunk === 0 && flagsEq(m, codec.PRESET_ANNOUNCE) && w[0] === 0xD && w[1] === 0x5A7) {
      this._write = { slot: w[2], data: [...m.payload.subarray(16, 28)], next: 0, chunks: 7, last: codec.PRESET_LAST, size: 1439 };
    } else if (m.ch === 1 && m.chunk === 0 && flagsEq(m, codec.GLOBALS_ANNOUNCE) && w[0] === 0xD && w[2] === 0x80) {
      this._write = { slot: 128, data: [], next: 0, chunks: 2, last: codec.GLOBALS_LAST, size: 283 };
    }
    return undefined;
  }

  _name(n) {
    const name = this.presets[n].subarray(1412, 1428);
    const end = name.indexOf(0);
    const copy = end < 0 ? [...name, 0] : [...name.subarray(0, end + 1)];
    this.nameBuf.set(copy);
    this._send(1, 0, 0x02, 0x00, codec.concat(W(1, 0x19, 0, 0x11), this.nameBuf));
  }

  _read(n) {
    const body = n < 128 ? this.presets[n] : this.globals;
    const rec = codec.concat(Uint8Array.of(1, 0, 0, 0), W(body.length + 4), new Uint8Array(4), body);
    const parts = [];
    for (let i = 0; i < rec.length; i += 256) parts.push(rec.subarray(i, i + 256));
    parts.forEach((p, i) => {
      if (i < parts.length - 1) this._send(1, i, ...codec.READ_MORE, codec.concat(p, new Uint8Array(3)));
      else this._send(1, i, ...(n < 128 ? codec.READ_LAST_PRESET : codec.READ_LAST_GLOBALS), p);
    });
  }

  _select(n) {
    if (this.dropSelect) return;
    this.selects.push(n);
    this._load(n);
    this._send(1, 0, 0x00, 0x0B, W(1, 4, 0));
    this.notify(40);
  }

  _chunk(m) {
    const wr = this._write;
    wr.data.push(...m.payload);
    wr.next += 1;
    if (wr.next < wr.chunks) return;
    this._write = null;
    const size = wr.slot < 128 ? 1440 : 284;
    const body = new Uint8Array(size);
    body.set(wr.data.slice(0, wr.size));
    this.writes.push(wr.slot);
    if (wr.slot < 128) {
      this.presets[wr.slot] = body;
      if (wr.slot === this.current) {
        this.unsaved = false;
        const flux = this.loaded.slice(416, 488);
        this.loaded = Uint8Array.from(body);
        this.loaded.set(flux, 416);
      }
    } else this.globals = body;
    if (this.dropAck === wr.slot) return;
    const delay = wr.slot === 128 ? this.globalsAckMs : 40;
    this._send(1, 0, 0x00, 0x0B, W(1, 4, 0), delay);
    if (wr.slot === 128) this.notify(delay + 40);
  }
}
