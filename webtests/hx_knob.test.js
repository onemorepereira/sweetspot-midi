// docs/hxone-ui spec U5; design R7, R19, R34: the knob's and controls' logic, without a DOM (the DOM
// behaviour is covered by the walkthroughs): drag, wheel and key steps stay within range, Shift is fine, reset goes
// to the default, one undo entry per gesture, and the control chosen for each kind of parameter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { shippedModels } from "./hx_store.js";
import { Models } from "../web/hxone/models.js";
import { dragValue, stepValue, keyStep, Gestures, angle, arc, origin, stepped, clampTo, DRAG_PX, GAP_MS, WheelTravel, wheelPx } from "../web/ui/knob.js";
import { H, curvePath, ramp } from "../web/ui/hx/curve.js";
import { FLUX_PARAMS } from "../web/ui/hx/format.js";
import { controlKind, stepperNext, segmentNext } from "../web/ui/controls.js";

const m = new Models(shippedModels());
const param = (model, key) => m.variants(model)[0].params.find((p) => p.key === key);
const speed = param("Spin Cycle", "Speed");            // float 0..15 Hz
const predelay = param("Dynamic Hall", "Predelay");    // float 0..0.2 s
const stages = param("Deluxe Phaser", "Stages");       // int 2..16
const octave = param("3 OSC Synth", "OctaveVoice1");   // int -3..2
const pan = param("3 OSC Synth", "PanVoice1");
const level = param("Spin Cycle", "Level");             // dB -60..6

test("drag: the full range over DRAG_PX pixels, up is more, Shift is ten times finer, clamped", () => {
  assert.equal(dragValue(speed, 0, -DRAG_PX), 15);
  assert.equal(dragValue(speed, 0, -DRAG_PX / 2), 7.5);
  assert.equal(dragValue(speed, 7.5, -DRAG_PX / 2, true), 8.25);
  assert.equal(dragValue(speed, 7.5, 10 * DRAG_PX), 0);    // far past the end: the end
  assert.equal(dragValue(speed, 7.5, -10 * DRAG_PX), 15);
  assert.equal(dragValue(stages, 2, -DRAG_PX / 3), 7);       // ints round
  assert.ok(Number.isInteger(dragValue(octave, 0, -17)));
});

test("wheel and keys: 1/100 of the range per step (Shift 1/1000), pages of 1/10, Home and End, never out of range", () => {
  assert.equal(stepValue(speed, 1, 1), 1.15);
  assert.equal(stepValue(speed, 1, -1, { fine: true }), 0.985);
  assert.equal(stepValue(speed, 1, 1, { size: "page" }), 2.5);
  assert.equal(stepValue(speed, 14.9, 1, { size: "page" }), 15);
  assert.equal(stepValue(speed, 0.05, -1), 0);
  assert.equal(stepValue(speed, 3, 1, { size: "end" }), 15);
  assert.equal(stepValue(speed, 3, -1, { size: "end" }), 0);
  assert.equal(stepValue(predelay, 0.15, 1), 0.152);
  assert.equal(stepValue(stages, 5, 1), 6);
  assert.equal(stepValue(stages, 5, 1, { size: "page" }), 6);  // (16 - 2) / 10 rounds to 1
  assert.equal(stepValue(stages, 16, 1), 16);
  assert.equal(stepValue(octave, -3, -1), -3);
  let v = 0;
  for (let i = 0; i < 1000; i++) v = stepValue(level, v, 1, { fine: i % 2 === 0 });
  assert.equal(v, 6);  // clamped by construction, however many steps
  assert.deepEqual(keyStep("ArrowUp"), { dir: 1, size: "arrow", fine: false });
  assert.deepEqual(keyStep("ArrowLeft", true), { dir: -1, size: "arrow", fine: true });
  assert.deepEqual(keyStep("PageDown", true), { dir: -1, size: "page", fine: false });
  assert.deepEqual(keyStep("End"), { dir: 1, size: "end", fine: false });
  assert.equal(keyStep("a"), null);
});

test("repeated steps don't drift into float noise, and clampTo holds the range", () => {
  let v = 0;
  for (let i = 0; i < 20; i++) v = stepValue(predelay, v, 1);
  assert.equal(v, 0.04);
  assert.equal(clampTo(speed, -1), 0);
  assert.equal(clampTo(speed, 99), 15);
});

test("wheel: one step per 100 px, however many events it takes; a pause or a turn back starts over", () => {
  const w = new WheelTravel();
  assert.equal(w.add(100, 0), 1);
  assert.equal(w.add(-120, 10), -1);
  assert.equal(w.add(-80, 20), -1);  // the 20 px left over count
  const t = new WheelTravel();
  let steps = 0;
  for (let i = 0; i < 60; i++) steps += t.add(4, i * 8);  // a trackpad: 240 px in small deltas
  assert.equal(steps, 2);
  assert.equal(t.add(-70, 500), 0);  // the 40 px down don't count against the way up
  assert.equal(t.add(-30, 510), -1);
  assert.equal(t.add(90, 1000), 0);
  assert.equal(t.add(90, 1000 + GAP_MS), 0);  // a pause: forgotten
  assert.equal(t.add(350, 1010 + GAP_MS), 4);
  let asked = false;  // Firefox: lines if the mode is read before the delta, else pixels
  const notch = { get deltaMode() { asked = true; return 1; }, get deltaY() { return asked ? 3 : 48; } };
  assert.equal(new WheelTravel().add(wheelPx(notch), 0), 1);
  assert.deepEqual([[100, 0], [3, 1], [-1, 2]].map(([deltaY, deltaMode]) => Math.round(wheelPx({ deltaY, deltaMode }))), [100, 100, -100]);
});

test("undo gestures (R7): a drag is one entry; wheel or key runs with gaps under 600 ms are one; reset and typing are one each", () => {
  const g = new Gestures();
  g.start("drag");
  assert.deepEqual([g.begin("drag", 0), g.begin("drag", 5000), g.begin("drag", 9000)], [true, false, false]);
  g.stop();
  g.start("drag");
  assert.equal(g.begin("drag", 9100), true);  // a second drag: its own entry
  g.stop();
  assert.equal(g.begin("wheel", 10000), true);
  assert.equal(g.begin("wheel", 10000 + GAP_MS - 1), false);
  assert.equal(g.begin("wheel", 10000 + 2 * GAP_MS - 2), false);
  assert.equal(g.begin("wheel", 10000 + 3 * GAP_MS), true);   // a pause of 600 ms or more: a new entry
  assert.equal(g.begin("key", 10000 + 3 * GAP_MS + 10), true);  // another kind: a new entry
  assert.equal(g.begin("key", 10000 + 3 * GAP_MS + 20), false);
  assert.equal(g.begin("reset", 20000), true);
  assert.equal(g.begin("reset", 20001), true);
  assert.equal(g.begin("type", 20002), true);
  assert.equal(g.begin("type", 20003), true);
});

test("geometry: 270 degrees from -135, bipolar arcs from the centre, ticks for small int ranges", () => {
  assert.equal(angle(speed, 0), -135);
  assert.equal(angle(speed, 15), 135);
  assert.equal(angle(speed, 7.5), 0);
  assert.equal(origin(pan), 0);
  assert.equal(origin(param("3 OSC Synth", "PitchVoice1")), 0);  // -12..12 st
  assert.equal(origin(level), -135);  // dB: from the left end
  assert.equal(origin(speed), -135);
  assert.ok(stepped(octave) && stepped(stages) === false);
  assert.match(arc(32, 29, -135, 135), /^M11\.49 52\.51A29 29 0 1 1 52\.51 52\.51$/);
  assert.match(arc(32, 29, 10, 10), /A29 29 0 0 1/);  // a zero-length arc still draws a dot
});

test("controls (U5): switches toggle, up to 4 labels are segmented, more are a stepper, the rest are knobs", () => {
  const sync = param("Spin Cycle", "SyncSelect1"), tempo = param("Spin Cycle", "TempoSync1");
  const bbd = param("Adriatic Delay", "BBD Size");
  assert.equal(controlKind(tempo), "toggle");
  assert.equal(controlKind(speed), "knob");
  assert.equal(controlKind(stages), "knob");
  assert.equal(controlKind(sync), "stepper");
  assert.ok(bbd.labels.length <= 4);
  assert.equal(controlKind(bbd), "segmented");
  const kinds = new Set(m.names.flatMap((n) => m.variants(n).flatMap((v) => v.params.map(controlKind))));
  assert.deepEqual(kinds, new Set(["toggle", "segmented", "stepper", "knob"]));
  assert.equal(stepperNext(sync, sync.min, -1), sync.min);  // the stepper stops at its ends
  assert.equal(stepperNext(sync, sync.max, 1), sync.max);
  assert.equal(stepperNext(sync, 5, 1), 6);
  assert.equal(segmentNext(bbd, bbd.max, 1), bbd.min);       // radio groups wrap
  assert.equal(segmentNext(bbd, bbd.min, -1), bbd.max);
});

test("the knob and controls build their DOM without innerHTML, and the SVG with createElementNS", () => {
  for (const f of ["knob.js", "controls.js"]) {
    const src = readFileSync(`${ROOT}web/ui/${f}`, "utf8");
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, f);
  }
  assert.match(readFileSync(`${ROOT}web/ui/knob.js`, "utf8"), /createElementNS\(SVG,/);
});

test("U10: the FLUX ramps' 0 to 8000 ms go in steps of 10 ms, 1 ms with Shift; other ints as before", () => {
  const ms = FLUX_PARAMS.on_ms;
  assert.deepEqual([stepValue(ms, 990, 1), stepValue(ms, 990, 1, { fine: true }), stepValue(ms, 990, -1, { size: "page" })], [1000, 991, 890]);
  assert.deepEqual([stepValue(ms, 5, -1), stepValue(ms, 7995, 1), stepValue(ms, 40, 1, { size: "end" })], [0, 8000, 8000]);
  assert.deepEqual([dragValue(ms, 100, -30, true), dragValue(ms, 100, 30, true), dragValue(ms, 0, -DRAG_PX)], [130, 70, 8000]);
  assert.deepEqual([controlKind(ms), controlKind(FLUX_PARAMS.on_beat), controlKind(FLUX_PARAMS.off_curve), controlKind(FLUX_PARAMS.on_sync)],
    ["knob", "stepper", "stepper", "segmented"]);
});

test("U10: the drawn curve: On rises and Off falls, corner to corner; Slow is behind the line and Fast ahead, more so by number", () => {
  const ys = (code, falling) => curvePath(code, falling).slice(1).split("L").map((p) => H - Number(p.split(" ")[1]));
  for (let code = 0; code <= 10; code++) {
    const on = ys(code, false), off = ys(code, true);
    assert.deepEqual([on[0], on.at(-1), off[0], off.at(-1)], [6, H - 6, H - 6, 6], `code ${code}`);
    on.forEach((y, i) => { if (i) assert.ok(y >= on[i - 1] && off[i] <= off[i - 1], `code ${code}`); assert.ok(Math.abs(y + off[i] - H) < 0.011, "one is the other upside down"); });
  }
  const half = Array.from({ length: 11 }, (_, c) => ramp(c, 0.5));
  assert.equal(half[5], 0.5);
  half.forEach((y, i) => { if (i) assert.ok(y > half[i - 1], "Slow 5 to Fast 5 in order"); });
  assert.deepEqual([curvePath(11, false), curvePath(-1, true)], ["", ""]);
});
