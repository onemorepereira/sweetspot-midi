// A fake Web MIDI layer over the JS pedal simulator (webtests/sim.js), for the Node latch tests and the
// Playwright walkthroughs (installed in the page as navigator.requestMIDIAccess). Test-only: never served
// by the app.
//
// installFakeMidi(nav, {sim, ...}) -> a controller the test drives:
//   permission    what navigator.permissions.query({name: "midi"}) says: "granted" | "prompt" | "denied"
//   grant         what requestMIDIAccess does: "allow" | "refuse"
//   open          what port.open() does: "ok" | "hang" | "reject"
//   names         the pedal's port name(s); extra: other MIDI ports the browser lists
//   plugged       whether the pedal is there at the start
//   ctl.unplug(), ctl.replug(), ctl.addPedal(name): hotplug, with statechange events
//   ctl.addDevice(name, sim): another device on its own port pair and simulator (the HX One, webtests/hx_sim.js,
//                 whose onreply(data, delayMs) is delivered after that delay); sim may be null for no MS-50G+

export class FakePort extends EventTarget {
  constructor(ctl, { id, name, type }) {
    super();
    this._ctl = ctl;
    this.id = id; this.name = name; this.type = type; this.manufacturer = "ZOOM Corporation"; this.version = "1";
    this.state = "connected";
    this.connection = "closed";
    this.onstatechange = null;
    this.onmidimessage = null;
  }

  open() {
    const how = this._ctl.openBehavior;
    if (how === "hang") return new Promise(() => {});
    if (how === "reject") return Promise.reject(new DOMException("port in use", "InvalidAccessError"));
    if (this.state === "connected") this.connection = "open";
    return Promise.resolve(this);
  }

  close() { this.connection = "closed"; return Promise.resolve(this); }

  // MIDIOutput.send: the pedal simulator receives it (only output ports)
  send(data) {
    if (this.type !== "output") throw new TypeError("not an output");
    const hex = Array.from(data, (x) => x.toString(16).padStart(2, "0")).join("");
    this._ctl.attempts.push(hex);  // every call, even one that fails
    this._ctl.log.push(`send ${hex}`);
    if (this.state !== "connected") throw new DOMException("port disconnected", "InvalidStateError");
    if (this._ctl.isPedal(this)) this._ctl._toPedal(Uint8Array.from(data));
    else this._ctl.devices.find((d) => d.pair.output === this)?.sim.receive(Uint8Array.from(data));
  }

  _message(data, timeStamp) {
    const ev = new Event("midimessage");
    Object.defineProperty(ev, "data", { value: data });
    Object.defineProperty(ev, "timeStamp", { value: timeStamp });
    this.dispatchEvent(ev);
    if (typeof this.onmidimessage === "function") this.onmidimessage(ev);
  }
}

class FakeAccess extends EventTarget {
  constructor() { super(); this.inputs = new Map(); this.outputs = new Map(); this.sysexEnabled = true; this.onstatechange = null; }
  _fire(port) {
    const ev = new Event("statechange");
    Object.defineProperty(ev, "port", { value: port });
    this.dispatchEvent(ev);
    if (typeof this.onstatechange === "function") this.onstatechange(ev);
    if (typeof port.onstatechange === "function") port.onstatechange(ev);
  }
}

export function installFakeMidi(nav, { sim, permission = "granted", grant = "allow", open = "ok", names = ["ZOOM MS Plus Series MIDI 1 32:0"],
  extra = ["Midi Through Port-0 14:0"], plugged = true, now = () => performance.now(), defer = (f) => queueMicrotask(f) } = {}) {
  const access = new FakeAccess();
  let n = 0;
  const ctl = {
    sim, access, permission, grant, openBehavior: open, pedalPorts: [], devices: [], received: [], attempts: [], requests: 0,
    log: [],   // a timeline: "send <hex>", "unplug", "replug"
    isPedal: (p) => ctl.pedalPorts.some((x) => x.output === p),
    _toPedal(raw) {
      const hex = Array.from(raw, (x) => x.toString(16).padStart(2, "0")).join("");
      ctl.received.push(hex);
      sim.receive(raw);
    },
    addPedal(name) {
      const pair = { input: new FakePort(ctl, { id: `in-${++n}`, name, type: "input" }), output: new FakePort(ctl, { id: `out-${n}`, name, type: "output" }) };
      ctl.pedalPorts.push(pair);
      access.inputs.set(pair.input.id, pair.input);
      access.outputs.set(pair.output.id, pair.output);
      access._fire(pair.output);
      access._fire(pair.input);
      return pair;
    },
    addDevice(name, dsim, { manufacturer = "Line 6" } = {}) {
      const pair = { input: new FakePort(ctl, { id: `in-${++n}`, name, type: "input" }), output: new FakePort(ctl, { id: `out-${n}`, name, type: "output" }) };
      pair.input.manufacturer = pair.output.manufacturer = manufacturer;
      ctl.devices.push({ name, sim: dsim, pair });
      access.inputs.set(pair.input.id, pair.input);
      access.outputs.set(pair.output.id, pair.output);
      dsim.onreply = (msg, delay = 0) => {
        const data = Uint8Array.from(msg);
        setTimeout(() => { if (pair.input.state === "connected" && pair.input.connection === "open") pair.input._message(data, now()); }, delay);
      };
      access._fire(pair.output);
      access._fire(pair.input);
      return pair;
    },
    // the pedal disappears: its open ports go "pending" (W3C Web MIDI), and leave the access maps
    unplug() {
      ctl.log.push("unplug");
      for (const pair of ctl.pedalPorts) {
        for (const p of [pair.input, pair.output]) {
          p.state = "disconnected";
          if (p.connection === "open") p.connection = "pending";
          (p.type === "input" ? access.inputs : access.outputs).delete(p.id);
          access._fire(p);
        }
      }
    },
    // the same pedal returns: pending ports reopen by themselves
    replug() {
      ctl.log.push("replug");
      for (const pair of ctl.pedalPorts) {
        for (const p of [pair.input, pair.output]) {
          p.state = "connected";
          if (p.connection === "pending") p.connection = "open";
          (p.type === "input" ? access.inputs : access.outputs).set(p.id, p);
          access._fire(p);
        }
      }
    },
  };
  for (const name of extra) {
    const p = new FakePort(ctl, { id: `x-${++n}`, name, type: "input" });
    access.inputs.set(p.id, p);
  }
  if (plugged) for (const name of names) ctl.addPedal(name);
  // the pedal's replies arrive on every open input of the pedal, stamped when they arrive
  if (sim) sim.onreply = (msg) => {
    const data = Uint8Array.from(msg);
    defer(() => {
      for (const pair of ctl.pedalPorts) if (pair.input.state === "connected" && pair.input.connection === "open") pair.input._message(data, now());
    });
  };
  const realQuery = nav.permissions?.query?.bind(nav.permissions);
  const permissions = {
    query: async (d) => {
      if (d?.name === "midi") return { state: ctl.permission, name: "midi", onchange: null };
      if (realQuery) return realQuery(d);
      throw new TypeError("unsupported");
    },
  };
  const define = (k, v) => Object.defineProperty(nav, k, { value: v, configurable: true, writable: true });
  define("permissions", permissions);
  define("requestMIDIAccess", async (opts) => {
    ctl.requests += 1;
    ctl.lastOptions = opts;
    if (ctl.grant === "refuse") {
      ctl.permission = "denied";
      throw new DOMException("refused", "NotAllowedError");
    }
    ctl.permission = "granted";
    return access;
  });
  return ctl;
}
