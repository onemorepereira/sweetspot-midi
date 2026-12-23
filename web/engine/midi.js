// The Web MIDI port adapter (design ADR-B4): it gives transport.js its injected port interface
//   {output, pending(), present(), close()}
// and handles what is browser-only: the AC12 Web Lock, the MIDI permission, finding the pedal's ports,
// opening them against a 3 s timer, and the disconnect latch on statechange.
//
// It never sends: transport.js calls the MIDIOutput's send in one place, right after guard.check (spec AC6).
// Only this file and transport.js may name the MIDI output objects or request MIDI access
// (webtests/static.test.js).

import { DeviceNotFound, PedalBusy } from "./transport.js";

export const LOCK_NAME = "sweetspot-pedal";
export const OPEN_TIMEOUT_MS = 3000;   // spike S4: open() hangs while another program holds the port
export const MATCH = "ZOOM MS";        // spec assumption S5: ports named like "ZOOM MS Plus"
// the devices the app knows, by the text their port names contain (docs/hxone design ADR-H2)
export const MATCHERS = Object.freeze({ hxone: "HX One", ms50g: MATCH });
export const DEVICE_LABELS = Object.freeze({ hxone: "HX One", ms50g: "ZOOM MS-50G+" });

// A port's name without ALSA's trailing "client:port" ("… MIDI 1 32:0" -> "… MIDI 1"), which can change on
// replug (spec AC3, "More than one matching MIDI port").
// several matching ports and none remembered: the owner picks one (AC3); the engine's state "choose"
// ports: the names to pick from; devices (ADR-H2): the device label of each, when the pick is between devices
export class ChoosePort extends Error {
  constructor(ports, devices = null) {
    super("several MIDI ports match the pedal"); this.name = "ChoosePort"; this.ports = ports;
    this.devices = devices ?? ports.map(() => null);
  }
}

export const baseName = (name) => String(name ?? "").replace(/\s+\d+:\d+$/, "");

// AC12: the Web Lock, held for the page's life. Resolves true when this tab holds it, false when another
// tab of the app does. Without Web Locks (B0 found them in both browsers) the tab acts as the holder.
export function takeLock(nav = globalThis.navigator) {
  if (!nav?.locks?.request) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    nav.locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock === null ? undefined : new Promise(() => {});  // never released while the page lives
    }).catch(reject);
  });
}

// "granted" | "prompt" | "denied", or "unknown" when the browser can't say (then the app asks on a click)
export async function midiPermission(nav = globalThis.navigator) {
  try {
    const st = await nav.permissions.query({ name: "midi", sysex: true });
    return ["granted", "prompt", "denied"].includes(st.state) ? st.state : "unknown";
  } catch {
    return "unknown";
  }
}

export class Midi {
  // onchange(): a port appeared, vanished or changed state (the engine queues a port check, ADR-B4)
  constructor({ nav = globalThis.navigator, timers = globalThis, now = () => performance.now(), onchange = () => {} } = {}) {
    this.nav = nav; this.timers = timers; this.now = now; this.onchange = onchange;
    this.access = null;
    this._ports = new Set();  // open WebMidiPort adapters
  }

  get supported() { return typeof this.nav?.requestMIDIAccess === "function"; }

  // requestMIDIAccess with SysEx; rejects when refused (or when Firefox's add-on was declined)
  async request() {
    const access = await this.nav.requestMIDIAccess({ sysex: true });
    this.access = access;
    access.onstatechange = (ev) => this._statechange(ev);
    return access;
  }

  _statechange(ev) {
    const p = ev?.port;
    if (p) for (const port of this._ports) port._statechange(p);
    try { this.onchange(ev); } catch { /* a listener */ }
  }

  // every input port name the browser lists (Python's ports_seen)
  inputNames() { return this.access ? [...this.access.inputs.values()].map((p) => p.name) : []; }

  // a device's port pairs: an output and an input of the same name, both connected (device: a MATCHERS key;
  // the MS-50G+ by default, as before ADR-H2)
  matching(device = "ms50g") {
    if (!this.access) return [];
    const text = MATCHERS[device];
    const ins = [...this.access.inputs.values()].filter((p) => p.state === "connected");
    const out = [];
    for (const o of this.access.outputs.values()) {
      if (o.state !== "connected" || !String(o.name).includes(text)) continue;
      const i = ins.find((x) => x.name === o.name);
      if (i) out.push({ name: o.name, base: baseName(o.name), device, label: DEVICE_LABELS[device], input: i, output: o });
    }
    return out;
  }

  // the devices with at least one port pair present, in MATCHERS order
  devices() { return Object.keys(MATCHERS).filter((d) => this.matching(d).length > 0); }

  // the pair to open: the only one, or the remembered one among several (null: the owner picks)
  choose(remembered = null, device = "ms50g") {
    const m = this.matching(device);
    if (m.length === 1) return m[0];
    return m.find((p) => p.base === remembered) ?? null;
  }

  // open a pair against the 3 s timer: a timeout, a rejection or a port still closed means busy (AC3)
  async open(pair) {
    if (!pair) throw new DeviceNotFound("no ZOOM MS Plus port");
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = this.timers.setTimeout(() => reject(new PedalBusy("open timed out")), OPEN_TIMEOUT_MS);
    });
    try {
      await Promise.race([Promise.all([pair.input.open(), pair.output.open()]), timeout]);
    } catch (e) {
      if (e instanceof PedalBusy) throw e;
      throw new PedalBusy(`could not open MIDI port ${pair.name}: ${e?.message ?? e}`);
    } finally {
      this.timers.clearTimeout(timer);
    }
    if (pair.input.connection !== "open" || pair.output.connection !== "open") throw new PedalBusy(`MIDI port ${pair.name} stayed closed`);
    const port = new WebMidiPort(this, pair);
    this._ports.add(port);
    return port;
  }

  _forget(port) { this._ports.delete(port); }

  // the heartbeat's check while connected (ADR-B4): the port is still listed and connected
  listed(pair) {
    if (!this.access) return false;
    const o = this.access.outputs.get(pair.output.id), i = this.access.inputs.get(pair.input.id);
    return Boolean(o && i && o.state === "connected" && i.state === "connected");
  }
}

// transport.js's injected port, over one input/output pair
class WebMidiPort {
  constructor(midi, pair) {
    this._midi = midi; this._pair = pair;
    this.output = pair.output;
    this.name = pair.name;
    this._q = [];
    this._waiters = [];
    this._gone = false;   // the latch: set once the pair disconnects, never cleared (a reconnect opens anew)
    this._onmessage = (ev) => {
      const now = midi.now();
      const ts = Number.isFinite(ev.timeStamp) && ev.timeStamp > 0 && ev.timeStamp <= now + 1000 ? ev.timeStamp : now;  // spec AC8 fallback
      this._q.push({ data: new Uint8Array(ev.data), timeStamp: ts / 1000 });
      for (const w of this._waiters.splice(0)) w();
    };
    pair.input.addEventListener("midimessage", this._onmessage);
  }

  _statechange(p) {
    const mine = p.id === this._pair.input.id || p.id === this._pair.output.id || p === this._pair.input || p === this._pair.output;
    if (mine && (p.state === "disconnected" || p.connection === "pending")) this._gone = true;
  }

  pending() { return this._q.splice(0); }

  // the transport's idle(): until the next message arrives, or ms pass (whichever is first). A message
  // still wakes a hidden tab's wait at once (spike S3), so throttled timers don't delay replies.
  next(ms) {
    if (this._q.length) return Promise.resolve();
    return new Promise((resolve) => {
      let t = null;
      const done = () => { this._midi.timers.clearTimeout(t); resolve(); };
      this._waiters.push(done);
      t = this._midi.timers.setTimeout(() => { this._waiters = this._waiters.filter((w) => w !== done); resolve(); }, ms);
    });
  }

  present() {
    if (!this._gone && !this._midi.listed(this._pair)) this._gone = true;
    return !this._gone;
  }

  close() {
    this._gone = true;
    this._pair.input.removeEventListener("midimessage", this._onmessage);
    this._midi._forget(this);
    for (const p of [this._pair.input, this._pair.output]) {
      try { Promise.resolve(p.close()).catch(() => {}); } catch { /* a vanished port */ }
    }
  }
}
