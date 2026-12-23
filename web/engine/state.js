// Port of src/sweetspot/web/state.py: pedal data -> JSON-safe objects for the page (design: `state` payload).
import { EMPTY_CONTENT, category_of } from "../core/chain.js";
import { equal } from "../core/codec.js";
import { EMPTY_ID, lookup } from "../core/effects.js";
import { Patch, PatchError } from "../core/patch.js";

// state.library_entry
export function library_entry(slot, raw, error = null) {
  if (raw === null) {
    return { slot, name: "(unreadable)", state: "unreadable", empty: false, error: error ? error.message : "" };
  }
  let p;
  try {
    p = new Patch(raw);
  } catch (e) {
    if (!(e instanceof PatchError)) throw e;
    return { slot, name: "(corrupt data)", state: "corrupt", empty: false, error: e.message };
  }
  // Empty means the factory Empty content, not the name (spec AC13a)
  return { slot, name: p.name, state: "ok", empty: equal(p.content, EMPTY_CONTENT), chain: chain_of(patch_json(raw)) };
}

// What a stored patch holds, for the list's colour marks, search by effect, and "what's saved" (docs/ux ADR-X2):
// {tempo, fx: [[index, id, category, on, [value of each visible parameter]]]}. Only in the browser (state_map.json).
function chain_of(patch) {
  if (patch.error) return null;
  return { tempo: patch.tempo, fx: patch.effects.map((e) => [e.index, e.id, e.category, e.enabled ? 1 : 0, e.params.map((q) => q.value)]) };
}

// state.patch_json
export function patch_json(raw) {
  try {
    const p = new Patch(raw);
    const effects = [];
    for (const e of p.effects) {
      if (e.id === EMPTY_ID) continue;
      const d = e.definition;
      const params = [];
      const n = Math.min(d.params.length, e.params.length);  // zip(strict=False)
      for (let i = 0; i < n; i++) {
        const pdef = d.params[i], value = e.params[i];
        if (pdef.name.startsWith("Hidden")) continue;
        params.push({ no: i + 2, name: pdef.name, value, max: pdef.max, label: pdef.label(value),
          labels: pdef.labels ? [...pdef.labels] : null, known: d.known });
      }
      effects.push({ index: e.index, id: e.id, name: e.name, known: d.known, category: category_of(e.id),
        enabled: e.enabled, params });
    }
    return { name: p.name, tempo: p.tempo, effects };
  } catch (e) {
    if (!(e instanceof PatchError)) throw e;
    return { error: `Can't show this patch: ${e.message}` };
  }
}

// state.effect_catalog (cached). `table` is data/effects_ms50gp.json, as effects.set_table was given it.
let CATALOG = null;
export function effect_catalog(table) {
  if (CATALOG !== null) return CATALOG;
  const out = [];
  for (const key of Object.keys(table)) {
    const eid = parseInt(key, 16);
    const d = lookup(eid);
    out.push({ id: eid, name: d.name, category: category_of(eid),
      params: d.params.map((p) => ({ name: p.name, max: p.max, default: p.default || 0,
        labels: p.labels ? [...p.labels] : null, hidden: p.name.startsWith("Hidden") })) });
  }
  CATALOG = out;
  return out;
}

// state.chain_names
export function chain_names(raw) {
  try {
    return new Patch(raw).effects.filter((e) => e.id !== EMPTY_ID).map((e) => e.name);
  } catch (e) {
    if (!(e instanceof PatchError)) throw e;
    return [];
  }
}
