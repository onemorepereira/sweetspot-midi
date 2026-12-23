// docs/hxone-ui design R1, R2, R19-R22, R32, R34 (spec U5, U6): HX One values in the pedal's units.
// The Python reference (src/sweetspot/hxone/format.py) wrote tests/vectors/hx_format.json (tools/gen_vectors.py
// --hx-format); web/ui/hx/format.js must show and read every value as it does, and the JS model loader must read
// the same ui_name, ui_unit and hidden flag for every parameter as the Python one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { vectors } from "./helpers.js";
import { shippedModels } from "./hx_store.js";
import { Models } from "../web/hxone/models.js";
import { format, parse, qualifiedNames, expText, UI_UNITS, FLUX_PARAMS, fluxText } from "../web/ui/hx/format.js";

const V = vectors("hx_format");
const P = V.params;

test("format: every value shows as Python shows it", () => {
  assert.ok(V.format.length > 200);
  for (const c of V.format) assert.equal(format(c.v, P[c.p]), c.text, `${P[c.p].key} ${c.v}`);
});

test("parse: every typed text gives Python's value or its error", () => {
  assert.ok(V.parse.length > 2000);
  for (const c of V.parse) {
    const got = parse(c.text, P[c.p], { requireUnit: c.require_unit });
    const where = `${P[c.p].key} ${JSON.stringify(c.text)} requireUnit=${c.require_unit}`;
    if ("error" in c) assert.deepEqual(got, { ok: false, error: c.error }, where);
    else assert.deepEqual(got, { ok: true, value: c.value }, where);
  }
});

test("the vectors cover every ui_unit, and the must-deny inputs are refused", () => {
  assert.deepEqual(new Set(P.map((p) => p.ui_unit)), new Set(UI_UNITS));
  const deny = ["", "NaN", "Infinity", "1e400", "abc", "3 furlongs"];
  for (const text of deny) {
    const cases = V.parse.filter((c) => c.text === text);
    assert.ok(cases.length > 0 && cases.every((c) => "error" in c), text);
  }
  const by = (key, text, req = false) => V.parse.find((c) => P[c.p].key === key && c.text === text && c.require_unit === req);
  assert.ok("error" in by("Deluxe Phaser/Stages", "2.5"));  // a non-integer for an int
  assert.ok("error" in by("Spin Cycle/SyncSelect1", "abc"));  // an unknown label
  assert.ok("error" in by("Spin Cycle/Mix", "150%"));  // out of range
  assert.equal(by("Spin Cycle/Mix", "50", true).error, "Mix: say 50% (percent) or 0.5x (fraction)");  // R32
  assert.equal(by("Dynamic Hall/Predelay", "150", true).error, "Predelay: say 150ms or 1.5s");
});

test("the known wrong cases: Predelay 0.15 is 150 ms, Decay 45.1 is 45.1 s, and they read back", () => {
  const predelay = P.find((p) => p.key === "Dynamic Hall/Predelay"), decay = P.find((p) => p.key === "Dynamic Hall/Decay");
  assert.equal(format(0.15, predelay), "150 ms");
  assert.equal(format(45.1, decay), "45.1 s");
  assert.deepEqual(parse("150", predelay), { ok: true, value: 0.15 });
  assert.deepEqual(parse("150 ms", predelay), { ok: true, value: 0.15 });
  assert.deepEqual(parse("45.1 s", decay), { ok: true, value: 45.1 });
  assert.deepEqual(parse("0.3s", predelay), { ok: false, error: "Predelay must be 0 ms to 200 ms." });
  assert.equal(expText(predelay, 0, 0.15), "Predelay 0 ms → 150 ms");
});

test("names outside their group are qualified as Python qualifies them (R22)", () => {
  const q = V.qualified;
  assert.deepEqual(qualifiedNames(q.names, q.keys, q.groups), q.shown);
  assert.equal(q.shown[0], "Osc 1 Wave");
});

test("loader parity: the JS Param reads the same ui_name, ui_unit and hidden flag as the Python one, for every parameter", () => {
  const m = new Models(shippedModels());
  const rows = m.names.flatMap((name) => m.variants(name).flatMap((v) => v.params.map((p) => [v.model, v.variant, p.key, p.ui_name, p.ui_unit, p.hidden])));
  assert.equal(rows.length, V.loader.params);
  assert.equal(createHash("sha256").update(JSON.stringify(rows)).digest("hex"), V.loader.sha256);
});

test("the FLUX ramps show as Python shows them, and a value outside the known range shows raw (U10)", () => {
  const F = vectors("hx_flux");
  assert.deepEqual(Object.fromEntries(Object.entries(FLUX_PARAMS).map(([f, p]) => [f, p.default])), F.defaults);
  assert.ok(F.texts.length > 130);
  for (const [f, v, text] of F.texts) assert.equal(fluxText(v, FLUX_PARAMS[f]), text, `${f} ${v}`);
  const said = (f, v) => fluxText(v, FLUX_PARAMS[f]);
  assert.deepEqual([said("on_beat", 24), said("on_beat", 28), said("on_beat", 36), said("off_curve", 3), said("on_curve", 5), said("off_ms", 1000)],
    ["8 Beats", "4 Beats", "1/8", "Slow 2", "Linear", "1.0 s"]);
  assert.deepEqual([said("on_beat", 47), said("off_curve", 11), said("on_ms", 9000)], ["raw 47", "raw 11", "raw 9000"]);
});
