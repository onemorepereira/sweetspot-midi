// The page's wiring (design ADR-B1, ADR-B4): the store, Web MIDI (midi.js), the transport and the engine.
// The UI calls start() once, then connects when connect.js has the lock and MIDI access.
//
// startEngine({nav, idb, effects_table, push, holder}) -> {engine, midi, storage, choose(name)}
// Tests may replace the clock, the transport's wait between polls, the settle sleep and the timers.

import { createEngine } from "./engine.js";
import { openBrowserStorage } from "./store.js";
import { Midi, ChoosePort, midiPermission } from "./midi.js";
import { Pedal, DeviceNotFound, Wire } from "./transport.js";
import { set_table } from "../core/effects.js";
import { backupRecord, deviceOf } from "./store.js";
import * as hxGuard from "../hxone/guard.js";
import { createHxEngine } from "../hxone/engine.js";
import { Models } from "../hxone/models.js";
import { localNow } from "../hxone/safety.js";

const perfClock = () => performance.now() / 1000;

// a wait measured by elapsed time (spec AC8): a throttled timer that fires early or late is checked again
export function elapsedSleep(clock = perfClock, timers = globalThis) {
  return async (s) => {
    const end = clock() + s;
    for (let left = s; left > 0; left = end - clock()) await new Promise((r) => timers.setTimeout(r, Math.max(1, left * 1000)));
  };
}

export async function startEngine({ nav = globalThis.navigator, idb = globalThis.indexedDB, effects_table, push = () => {},
  holder = true, clock = perfClock, wait = (port) => port.next(10), sleep = null, timers = globalThis,
  now = () => clock() * 1000, out = (line) => console.info(line) } = {}) {
  try {
    set_table(effects_table);
  } catch (e) {
    if (!/already loaded/.test(e?.message ?? "")) throw e;
  }
  let engine = null;
  let device = "ms50g";  // the device this page drives (docs/hxone ADR-H2): one at a time
  const listeners = new Set();
  const storage = await openBrowserStorage({ idb, onchange: () => engine?.store_changed() });
  const midi = new Midi({ nav, timers, now, onchange: (ev) => {
    if (device === "ms50g") engine?.port_changed();
    for (const f of listeners) { try { f(ev); } catch { /* a listener */ } }
  } });

  // spec AC3: the port picked among several, remembered for this browser by its name without ALSA's suffix
  let choice = null;
  if (storage.store.status === "ok") {
    try { choice = (await storage.store.get_meta("port_choice")) ?? null; } catch { choice = null; }
  }

  const factory = async () => {
    const found = midi.matching();
    if (!found.length) throw new DeviceNotFound("no ZOOM MS Plus port");
    const pair = midi.choose(choice);
    if (!pair) throw new ChoosePort(found.map((p) => p.base));
    const port = await midi.open(pair);
    return new Pedal({ port, clock, idle: () => wait(port) });
  };

  engine = createEngine({ factory, backup_root: storage.root, storage, push, clock, sleep: sleep ?? elapsedSleep(clock, timers), out,
    midi_ports: () => midi.inputNames(), effects_table, timers, holder,
    auto_reconnect: () => device === "ms50g" && midi.access !== null && midi.matching().length > 0 });
  await engine.load();
  engine.start();

  const meta = storage.store.status === "ok" ? storage.store : null;
  return {
    engine, midi, storage,
    // ADR-H2: which device this page drives, the remembered pick between two, and port-change listeners
    get device() { return device; },
    setDevice(d) { device = d; },
    async deviceChoice() { try { return meta ? ((await meta.get_meta("device_choice")) ?? null) : null; } catch { return null; } },
    async rememberDevice(d) { if (meta) { try { await meta.put_meta("device_choice", d); } catch { /* kept for this page only */ } } },
    // the page's own preferences (web/ui/prefs.js), null when this browser stores nothing
    prefs: meta ? { get: (k) => meta.get_meta(k), put: (k, v) => meta.put_meta(k, v) } : null,
    onPorts(f) { listeners.add(f); return () => listeners.delete(f); },
    startHx: (o) => startHxEngine({ storage, midi, clock, wait, timers, ...o, onPorts: (f) => listeners.add(f) }),
    permission: () => midiPermission(nav),
    // the owner picked a port in the AC3 list: remember it, then connect
    async choose(name) {
      choice = name;
      if (storage.store.status === "ok") {
        try { await storage.store.put_meta("port_choice", name); } catch { /* kept for this page only */ }
      }
      return engine.submit("connect");
    },
  };
}

// The HX One's backups in the browser's backup store (docs/hxone ADR-H6): one stored record per C5
// folder, named hxone-…, written with `add` (never overwritten). The interface is web/hxone/safety.js's.
export function hxStore(storage) {
  const st = storage.store, ok = () => st.status === "ok";
  return {
    trust: storage.trust, now: localNow, pathOf: (name) => name,
    async exists(name) { return ok() && Boolean(await st.get_backup(name)); },
    async writeFolder(name, files) {
      if (!ok()) throw new Error(st.reason ?? "no backup store in this browser");
      st.ready();
      await st.add_backup(backupRecord(name, files), name);
    },
    async readFolder(name) { const r = ok() ? await st.get_backup(name) : null; return r ? r.files : null; },
    async list() { return ok() ? (await st.all_backups()).filter((r) => deviceOf(r.id) === "hxone").map((r) => r.id) : []; },
    async remove(name) { await st.delete_backup(name); },
  };
}

// The HX One's engine on this page's storage and Web MIDI (ADR-H2): its port pair is found by "HX One"; among
// several, the remembered pick (meta "port_choice_hxone"). The learned model pairs live in the store's
// hxone_models (ADR-H8).
export async function startHxEngine({ storage, midi, models_data, push = () => {}, clock = perfClock, wait = (port) => port.next(10),
  timers = globalThis, onPorts = () => {} }) {
  const st = storage.store, ok = st.status === "ok";
  let learned = null;
  if (ok) { try { learned = (await st.get_hx("learned")) ?? null; } catch { learned = null; } }
  const log = (line) => push({ type: "log", line });
  const models = Models.load(models_data, learned, { log, save: (doc) => { if (ok) st.put_hx("learned", doc).catch((e) => log(`couldn't keep the learned models: ${e?.message ?? e}`)); } });
  for (const d of models.dropped) log(`learned models: dropped ${d}`);
  let choice = null;
  if (ok) { try { choice = (await st.get_meta("port_choice_hxone")) ?? null; } catch { choice = null; } }
  const open = async () => {
    const found = midi.matching("hxone");
    if (!found.length) throw new DeviceNotFound("no HX One port");
    const pair = midi.choose(choice, "hxone");
    if (!pair) throw new ChoosePort(found.map((p) => p.base));
    const port = await midi.open(pair);
    const wire = new Wire(port, hxGuard, { clock, idle: () => wait(port) });
    return { wire, close: () => port.close(), present: () => port.present() };
  };
  const meta = ok ? { get: (k) => st.get_meta(k), put: (k, v) => st.put_meta(k, v), bump_refusals: () => st.bump_refusals() } : null;
  const engine = await createHxEngine({ open, store: hxStore(storage), models, meta, push, clock, timers }).load();
  onPorts(() => engine.port_changed(midi.matching("hxone").length > 0));
  return {
    engine, models,
    async choose(name) {
      choice = name;
      if (ok) { try { await st.put_meta("port_choice_hxone", name); } catch { /* kept for this page only */ } }
      return engine.submit("connect");
    },
  };
}
