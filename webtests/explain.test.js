// docs/ux AC4, AC19, AC20: every visible control on both pedals has a full name and an explanation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { explain, startingPoints } from "../web/ui/explain.js";
import { choices } from "../web/ui/choices.js";
import { EFFECTS, controlName, modelledOn, typedLabel, valueText } from "../web/ui/names.js";
import { category_of } from "../web/core/chain.js";

const json = (p) => JSON.parse(readFileSync(`${ROOT}${p}`, "utf8"));
const ZOOM = json("src/sweetspot/data/effects_ms50gp.json"), HX = json("src/sweetspot/data/hxone_models.json");
const key = (c) => c.toLowerCase().split("/")[0];

test("every visible MS-50G+ control and HX One control is explained", () => {
  const gaps = [];
  let n = 0;
  for (const [id, e] of Object.entries(ZOOM)) {
    for (const p of e.params) if (!p.name.startsWith("Hidden")) { n++; if (!explain("ms50g", { kind: key(category_of(parseInt(id, 16))), model: e.name, name: p.name })?.what) gaps.push(`${e.name}/${p.name}`); }
  }
  for (const [model, m] of Object.entries(HX.models)) {
    for (const v of m.variants) for (const p of v.params) if (!p.hidden) { n++; if (!explain("hxone", { kind: m.category, model, name: p.ui_name })?.what) gaps.push(`${model}/${p.ui_name}`); }
  }
  assert.ok(n > 2000, String(n));
  assert.deepEqual([...new Set(gaps)], []);
});

// a sentence that would fit any control says nothing: only what really is a plain on/off or a numbered choice may have one
test("no control's explanation is only a general remark, unless each of its positions is told", () => {
  const vague = /^(Switches between versions|Swaps the basic flavour|Which way it travels|How it moves: a smooth sway)/, bad = [];
  const check = (pedal, kind, model, name, labels) => { const e = explain(pedal, { kind, model, name }); if (labels && labels.some((l) => !/^\s*\d+$/.test(l)) && e && vague.test(e.what) && !choices(model, name, labels).length) bad.push(`${model}/${name} {${labels.join("|")}}`); };
  for (const [id, e] of Object.entries(ZOOM)) for (const p of e.params) check("ms50g", key(category_of(parseInt(id, 16))), e.name, p.name, p.values);
  for (const [model, m] of Object.entries(HX.models)) for (const v of m.variants) for (const p of v.params) if (!p.hidden) check("hxone", m.category, model, p.ui_name, p.labels);
  assert.deepEqual([...new Set(bad)], []);
});

test("what each choice does is told for the labels the pedals really have", async () => {
  const says = (model, name, labels) => choices(model, name, labels).map((c) => c.label);
  assert.deepEqual(says("Barberpole", "Mode", ["Up", "Down", "Stereo"]), ["Up", "Down", "Stereo"]);
  assert.deepEqual(says("RectiDual", "Mode", ["VNTG", "MDRN"]), ["VNTG", "MDRN"]);
  assert.deepEqual(says("Any", "Mode", ["Foo", "Bar"]), []);
  // every "model/control" in the table exists, with those labels
  const src = readFileSync(`${ROOT}web/ui/choices.js`, "utf8"), known = new Set();
  for (const e of Object.values(ZOOM)) for (const p of e.params) known.add(`${e.name}/${p.name}`);
  for (const [model, m] of Object.entries(HX.models)) for (const v of m.variants) for (const p of v.params) known.add(`${model}/${p.ui_name}`);
  assert.deepEqual([...src.matchAll(/"([^"/]+\/[^":]+)": (?:[{A-Z])/g)].map((x) => x[1]).filter((k) => k !== "ON/OFF" && !known.has(k)), []);
});

test("a name the page doesn't know has no explanation, not a wrong one", () => {
  assert.equal(explain("ms50g", { kind: "delay", model: "New", name: "Xyz" }), null);
  assert.equal(explain("hxone", { kind: "delay", model: "New", name: "Xyz" }), null);
});

test("controls whose name misleads are explained by what they do on that effect (Zoom's effect list)", () => {
  const z = (model, name, kind = "distortion") => explain("ms50g", { kind, model, name });
  assert.equal(z("Plus DIST", "Comp").concept, "clipping");
  assert.equal(z("TB MK1.5", "ATTCK").concept, "gain");
  assert.equal(z("NYC Muff", "SUSTN").concept, "gain");
  assert.equal(z("GrayComp", "SUSTN", "dynamics").concept, "sustain");
  assert.equal(controlName("Plus DIST", "Comp"), "Clipping");
});

test("full names: every MS-50G+ effect has one, and units read and type both ways", () => {
  assert.deepEqual(Object.values(ZOOM).map((e) => e.name).filter((n) => !EFFECTS[n]), []);
  assert.deepEqual(Object.keys(EFFECTS).filter((n) => !Object.values(ZOOM).some((e) => e.name === n)), []);
  assert.equal(modelledOn("TS Drive"), "Ibanez TS808");
  assert.equal(valueText("Delay", "Time", "420"), "420 ms");
  assert.equal(valueText("Gt GEQ 7", "100Hz", "-3.5"), "-3.5 dB");
  assert.equal(valueText("RoomREV", "Decay", "12"), "12");
  const time = Object.values(ZOOM).find((e) => e.name === "Delay").params[0].values;
  assert.equal(time[typedLabel("Delay", "Time", time, "420 ms")].trim(), "420");
  assert.equal(time[typedLabel("Delay", "Time", time, "420")].trim(), "420");
  assert.equal(typedLabel("Delay", "Time", time, "9999"), null);
});

test("a name on the page never repeats inside one MS-50G+ effect", () => {
  for (const e of Object.values(ZOOM)) {
    const names = e.params.filter((p) => !p.name.startsWith("Hidden")).map((p) => controlName(e.name, p.name));
    assert.equal(new Set(names).size, names.length, `${e.name}: ${names}`);
  }
});

test("a starting point moves only what the effect has, and needs at least two controls", () => {
  const c = [{ key: "a", concept: "feedback", min: 0, max: 100 }, { key: "b", concept: "mix", min: 0, max: 1 }, { key: "c", concept: "tone", min: 0, max: 1 }];
  assert.deepEqual(startingPoints("delay", c)[0].set, [{ key: "a", value: 8 }, { key: "b", value: 0.35 }]);
  assert.deepEqual(startingPoints("delay", c.slice(2)), []);
  assert.deepEqual(startingPoints("looper", c), []);
});
