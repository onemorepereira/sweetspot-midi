// Loaded in the page by the walkthroughs' init script (webtests/browser/walk.js): the JS pedal simulator
// behind a fake Web MIDI layer. Test-only: served by webtests/browser/server.js under /__test__/.
import { Sim, stockSlots } from "../sim.js";
import { installFakeMidi } from "../fake_midi.js";
import { set_table } from "../../web/core/effects.js";
import { SimHx } from "../hx_sim.js";

const POOL = ["slot-01.bin", "slot-27.bin", "slot-42.bin", "slot-85.bin"];

export async function setup(cfg) {
  const [pool, table] = await Promise.all([
    Promise.all(POOL.map((n) => fetch(`/__fixtures__/${n}`).then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b)))),
    fetch("/data/effects_ms50gp.json").then((r) => r.json()),
  ]);
  set_table(table);
  const sim = new Sim({ slots: stockSlots(pool), firmware: cfg.firmware ?? "1.40", model: cfg.model ?? "MS-50G+" });
  const target = {};
  const ctl = installFakeMidi(target, { sim, permission: cfg.permission ?? "granted", grant: cfg.grant ?? "allow", open: cfg.open ?? "ok",
    names: cfg.names ?? ["ZOOM MS Plus Series MIDI 1 32:0"], plugged: cfg.plugged ?? true, defer: (f) => setTimeout(f, 0) });
  // the walkthroughs drive the pedal from here: window.__midi.unplug(), .replug(), .sim.slots ...
  window.__midi = ctl;
  // docs/hxone: an HX One on its own port (cfg.hx: {name, firmware, current, unsaved, edit(sim)}),
  // driven from window.__hx (ownerEdit(), ownerSelect(n), .presets, .ccs, .selects, .writes ...)
  if (cfg.hx) {
    const data = new Uint8Array(await fetch("/__fixtures__/hxone/HX%20One.hx1b").then((r) => r.arrayBuffer()));
    const hx = new SimHx(data, { firmware: cfg.hx.firmware ?? "3.8.3.0.0", current: cfg.hx.current ?? 0, unsaved: cfg.hx.unsaved ?? false,
      globalsAckMs: cfg.hx.globalsAckMs ?? 16929 });
    for (const [n, name] of Object.entries(cfg.hx.names ?? {})) {  // rename presets (bytes, so tests can put in non-printables)
      const b = hx.presets[Number(n)];
      b.fill(0, 1412, 1428);
      b.set(Uint8Array.from(name, (c) => c.charCodeAt(0)).subarray(0, 16), 1412);
    }
    window.__hx = hx;
    ctl.addDevice(cfg.hx.name ?? "HX One MIDI 1", hx);
    if (cfg.hx.second) ctl.addDevice(cfg.hx.second, new SimHx(data));  // another HX One port: the port picker (AC3)
  }
  return { ctl, target };
}
