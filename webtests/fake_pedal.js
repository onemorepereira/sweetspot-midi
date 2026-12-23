// A method-level fake MS-50G+ for the store, job-record and interchange tests (a JS counterpart of
// tests/fake.py's FakePedal). The byte-level replays use transport.js against Python's transcripts; these
// tests are about what the engine stores, and when, so a fake at the Pedal-method level is enough.
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { Patch } from "../web/core/patch.js";
import { Identity, Info } from "../web/engine/transport.js";

// tests/fake.py stock_slots(): the four fixture patches, renamed "Patch NN"
export function stockSlots() {
  const pool = ["slot-01.bin", "slot-27.bin", "slot-42.bin", "slot-85.bin"].map((n) => new Uint8Array(readFileSync(`${ROOT}tests/fixtures/${n}`)));
  return Array.from({ length: 100 }, (_, i) => new Patch(pool[i % 4]).renamed(`Patch ${String(i).padStart(2, "0")}`).raw);
}

export class FakePedal {
  constructor({ model = "MS-50G+", firmware = "1.10", log = [] } = {}) {
    this.slots = stockSlots();
    this.ident = new Identity(model, model === "MS-50G+" ? 0x23 : 0x99, firmware);
    this.current = 0;
    this.writes = [];
    this.log = log;           // a shared timeline: "write_slot NN", "select NN", plus what tests add
    this.before = {};         // method -> async hook run before the method acts (may throw or wait)
  }
  async _hook(m, ...a) { this.log.push(`${m} ${a.join(" ")}`.trim()); if (this.before[m]) await this.before[m](...a); }
  close() {}
  port_present() { return true; }
  hold_events() {}
  poll_events() { return []; }
  async edit_mode() {}
  async identity() { return this.ident; }
  async info() { return new Info(100, 848, 10); }
  async location() { return this.current; }
  async current_patch() { return this.slots[this.current]; }
  async read_slot(slot) { return this.slots[slot]; }
  async write_slot(slot, data) {
    await this._hook("write_slot", slot);
    this.writes.push(slot);
    this.slots[slot] = Uint8Array.from(data);
    return true;
  }
  async select(slot) { await this._hook("select", slot); this.current = slot; }
  patch_changes() { return []; }
  async set_tempo(bpm) { await this._hook("set_tempo", bpm); }
  async set_param() {}
  async tuner() {}
}
