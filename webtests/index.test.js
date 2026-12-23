// Spec AC7: every transcript in tests/scenario_index.json is replayed by exactly one JS test file. Without this, a
// recorded Python module nobody replays looks covered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { INDEX, REPLAYS, scenarios } from "./replay.js";

test("AC7: every indexed transcript is replayed, once", () => {
  const indexed = Object.values(INDEX).flatMap((v) => v.scenarios ?? []).sort();
  assert.deepEqual(Object.keys(REPLAYS).flatMap(scenarios).sort(), indexed);
});

test("AC7: each test file replays its list", () => {
  for (const f of Object.keys(REPLAYS)) {
    const text = readFileSync(`${ROOT}webtests/${f}`, "utf8");
    // the HX One's replays every transcript in its folder, which holds a few more than the index
    assert.ok(text.includes(f === "hx_replay.test.js" ? "const FILES = readdirSync(DIR)" : `scenarios("${f}")`), f);
  }
  const disk = new Set(readdirSync(`${ROOT}tests/transcripts/hx`).map((f) => `hx/${f}`));
  assert.deepEqual(scenarios("hx_replay.test.js").filter((f) => !disk.has(f)), []);
});
