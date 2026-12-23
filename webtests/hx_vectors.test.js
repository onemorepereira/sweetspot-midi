// docs/hxone spec AC6, AC8, AC21; design C4, C5, task 12: the JS port decides as the Python reference does.
// - the guard corpus (tests/vectors/hx_guard.json, tools/gen_vectors.py --hx): the same decision on every message;
// - the C5 MAC reference vector (tests/test_hx_safety.py test_mac_reference_vector);
// - the owner's .hx1b: read, rebuilt byte for byte, every record valid (AC8), every name shown as text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { ROOT, bytes, hex, vectors } from "./helpers.js";
import { MemFolders, shippedModels, testTrust, RECORD_KEY } from "./hx_store.js";
import { Trust } from "../web/engine/trust.js";
import * as guard from "../web/hxone/guard.js";
import "../web/hxone/ops.js";  // registers the write capability
import * as codec from "../web/hxone/codec.js";
import * as hx1b from "../web/hxone/hx1b.js";
import * as record from "../web/hxone/record.js";
import * as safety from "../web/hxone/safety.js";
import { Models } from "../web/hxone/models.js";
import { UnsafeMessage as ZoomUnsafe } from "../web/core/errors.js";

const HX1B = readFileSync(`${ROOT}tests/fixtures/hxone/HX One.hx1b`);
const sha = async (b) => hex(new Uint8Array(await webcrypto.subtle.digest("SHA-256", b)));

test("guard: the JS decision equals Python's on every corpus message (AC6, at least 300)", () => {
  const V = vectors("hx_guard");
  assert.ok(V.cases.length >= 300);
  const wrong = Object.freeze({});
  try {
    for (const c of V.cases) {
      guard.setChannel(c.channel);
      const cap = c.cap === "write" ? guard._tokenForTests() : c.cap === "wrong" ? wrong : null;
      let ok = true;
      try { guard.check(bytes(c.msg), cap); } catch (e) {
        ok = false;
        assert.ok(e instanceof guard.UnsafeMessage && e instanceof ZoomUnsafe, `${c.class} ${c.msg}: ${e}`);
      }
      assert.equal(ok, c.allowed, `${c.class} ${c.msg} (cap ${c.cap}, channel ${c.channel})`);
    }
  } finally {
    guard.setChannel(1);
  }
});

test("guard: only a plain Uint8Array; the write capability can't be registered twice", () => {
  assert.throws(() => guard.check([0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7]), guard.UnsafeMessage);
  assert.doesNotThrow(() => guard.check(Uint8Array.of(0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7)));
  assert.throws(() => guard.registerWrite(), /already registered/);
  assert.throws(() => guard.setChannel(17));
  guard.setChannel(5);
  try {
    assert.doesNotThrow(() => guard.check(Uint8Array.of(0xB4, 3, 64)));
    assert.throws(() => guard.check(Uint8Array.of(0xB0, 3, 64)), /channel 1 is not allowed/);
  } finally {
    guard.setChannel(1);
  }
});

test("safety: the C5 MAC reference vector (tests/test_hx_safety.py)", async () => {
  const when = { ms: Date.UTC(2026, 11, 20, 17, 40, 5), offset: -300 };
  const meta = safety.makeMeta("safety", { firmware: "3.8.3.0.0", slots: [0], globals: false, invalid: { 0: "caf\u00e9" }, taken: when });
  assert.equal(meta.taken, "2026-12-20T12:40:05-05:00");
  const trust = await Trust.fromRawKey(RECORD_KEY);
  const tag = await safety.mac(meta, [["slot-000.body", new Uint8Array(1440)]], trust);
  assert.equal(tag, "f553ce9db428b325f40c2832c9e77e9b0a35f4910994e059753d190f7b70e574");
});

test("safety: a folder round-trips, and any tampering makes it untrusted", async () => {
  const trust = await testTrust();
  const store = new MemFolders({ trust, now: () => ({ ms: Date.UTC(2026, 11, 20), offset: 0 }) });
  const { presets, globals } = hx1b.read(HX1B);
  await safety.write(store, "hxone-safety-x", new Map([[15, presets[15]]]), globals, { firmware: "3.8.3.0.0", taken: store.now() });
  const b = await safety.read(store, "hxone-safety-x");
  assert.equal(b.trusted, true);
  assert.equal(b.source, "pedal");
  assert.equal(b.firmware, "3.8.3.0.0");
  const files = store.folders.get("hxone-safety-x");
  files.find(([n]) => n === "slot-015.body")[1][100] ^= 1;
  assert.equal((await safety.read(store, "hxone-safety-x")).trusted, false);
  files.push(["extra.bin", new Uint8Array(1)]);
  await assert.rejects(safety.read(store, "hxone-safety-x"), safety.BackupError);
});

test("hx1b: a whole pedal's file reads and rebuilds byte for byte; every record passes validation (AC8)", async () => {
  const { presets, globals } = hx1b.read(new Uint8Array(HX1B));
  assert.equal(await sha(hx1b.write(presets, globals)), await sha(HX1B));
  const models = Models.load(shippedModels());
  for (const [n, body] of presets.entries()) assert.deepEqual(record.validate(body, models), [], `preset ${n}`);
  assert.deepEqual(record.validateGlobals(globals), []);
  assert.equal(record.displayName(record.parse(presets[0]).name), "Glow Plug");
  assert.throws(() => hx1b.read(new Uint8Array(HX1B).subarray(1)), /an .hx1b file is 187,313 bytes; this one is 187,312/);
});

test("record: validation refuses each spec AC8 case; build changes only the allowed bytes (AC14)", () => {
  const { presets } = hx1b.read(new Uint8Array(HX1B));
  const models = Models.load(shippedModels());
  const bad = (edit) => { const b = Uint8Array.from(presets[127]); edit(b, new DataView(b.buffer)); return record.validate(b, models); };
  assert.match(bad((b) => { b[24] = 9; })[0], /type byte 9/);
  assert.match(bad((b, dv) => dv.setFloat32(28, NaN, true))[0], /not a finite number/);
  assert.match(bad((b, dv) => dv.setFloat32(28, 1000, true))[0], /parameter 1 is 1000, outside 0 to 15/);
  assert.match(bad((b) => { b[1412] = 1; })[0], /name has bytes/);
  assert.match(bad((b) => { b[1439] = 1; })[0], /last byte/);
  const base = presets[127];
  const parsed = record.parse(base);
  const entries = parsed.entries.map((e) => [...e]);
  entries[0][1] = 1.0;
  const out = record.build(parsed.with({ entries, name: "Mine" }), base);
  const allowed = new Set([...Array(4).keys()].map((i) => 28 + i));
  for (let e = 0; e < 45; e++) for (let k = 1; k < 4; k++) allowed.add(24 + 8 * e + k);
  for (let i = 1412; i < 1428; i++) allowed.add(i);
  for (let i = 0; i < 1440; i++) if (out[i] !== base[i]) assert.ok(allowed.has(i), `byte ${i} changed`);
  assert.equal(record.parse(out).name, "Mine");
  assert.throws(() => record.encodeName("x".repeat(17)));
  assert.equal(record.displayName("a\u0001b\u00e9"), "a?b?");
});

test("record: Expression/FLUX as the Python reference: the S2 write byte for byte, reads as stored, validation (AC17)", () => {
  const { presets } = hx1b.read(new Uint8Array(HX1B));
  const models = Models.load(shippedModels());
  const before = new Uint8Array(readFileSync(`${ROOT}tests/fixtures/hxone/expression/127-before.body`));
  const want = Uint8Array.from(before);
  const wv = new DataView(want.buffer);
  wv.setUint32(512, 1, true); wv.setUint32(516, 3, true); wv.setFloat32(520, 0.5, true); wv.setUint32(524, 3, true); wv.setFloat32(528, 5.0, true);
  const after = record.setExpression(before, 0, true, 0.5, 5.0, models);
  assert.equal(hex(after), hex(want));
  assert.deepEqual([...after.keys()].filter((i) => after[i] !== before[i]), [512, 523, 530, 531]);
  assert.deepEqual(record.validate(after, models), []);
  assert.equal(hex(record.setExpression(after, 0, false, null, null, models)), hex(before));
  assert.deepEqual(record.expression(presets[15])[0], record.Assign(0, true, 0, 1));
  assert.deepEqual(record.expression(record.parse(presets[96]))[2], record.Assign(2, true, 0, 1));  // a switch with int types
  assert.throws(() => record.setExpression(before, 7, true, 0, 1, models), /switch/);
  assert.throws(() => record.setExpression(before, 6, true, 1.5, 9, models), /whole numbers/);
  const bad = (edit) => { const b = Uint8Array.from(before); edit(new DataView(b.buffer)); return record.validate(b, models); };
  assert.deepEqual(bad((dv) => dv.setUint32(512, 2, true)), ["parameter 1's expression flag is 2"]);
  assert.deepEqual(bad((dv) => dv.setUint32(524, 2, true)), ["parameter 1's expression entry has types 3/2, not 3"]);
  assert.deepEqual(bad((dv) => { dv.setUint32(512, 1, true); dv.setFloat32(528, 16, true); }), ["parameter 1's expression Max is 16, outside 0 to 15"]);
  assert.deepEqual(bad((dv) => { dv.setUint32(512, 1, true); dv.setFloat32(520, NaN, true); }), ["parameter 1's expression Min is nan, outside 0 to 15"]);
  assert.deepEqual(bad((dv) => { dv.setFloat32(520, -99, true); }), []);  // unassigned: not range-checked
});

test("record: the FLUX ramps as the Python reference: read, set, and every input it refuses (docs/hxone-ui U10, U11)", () => {
  const V = vectors("hx_flux");
  const { presets } = hx1b.read(new Uint8Array(HX1B));
  const models = Models.load(shippedModels());
  assert.deepEqual(record.FLUX_FIELDS, V.fields);
  assert.deepEqual(record.FLUX_TYPES, V.types);
  presets.forEach((body, n) => {
    const now = record.flux(body);
    assert.deepEqual(Object.values(now), V.presets[n], `preset ${n}`);
    assert.equal(record.fluxEditable(body), true, `preset ${n}`);
    assert.equal(hex(record.setFlux(body, now)), hex(body), `preset ${n}`);
    for (const [f, [off, top]] of Object.entries(record.FLUX_FIELDS)) {
      const v = now[f] === top ? 0 : top, out = record.setFlux(body, new Map([[f, v]]));
      assert.ok([...out.keys()].every((i) => out[i] === body[i] || (i >= off && i < off + 4)), `preset ${n} ${f}`);
      assert.deepEqual(record.flux(record.parse(out)), { ...now, [f]: v });
      assert.deepEqual(record.validate(out, models), []);
    }
  });
  assert.deepEqual(record.MODEL_CHANGE_SETTINGS, V.model_change.settings);
  for (const c of V.model_change.cases) {
    const base = Uint8Array.from(presets[c.slot]), dv = new DataView(base.buffer);
    for (const [off, v] of c.patch) dv.setUint32(off, v, true);
    const pair = models.pairOf(c.model), out = record.changeModel(base, pair, models.variantFor(pair));
    assert.equal(hex(out.subarray(384, 512)), c.settings, `${c.slot} to ${c.model}`);
  }
  assert.ok(V.set.filter((c) => "error" in c).length > 80);
  for (const c of V.set) {
    const base = Uint8Array.from(presets[c.slot]), dv = new DataView(base.buffer), before = hex(base);
    for (const [off, v] of c.patch) dv.setUint32(off, v, true);
    if ("error" in c) {
      assert.throws(() => record.setFlux(base, c.changes), { message: c.error }, c.case);
      continue;
    }
    const want = Uint8Array.from(base);
    for (const [i, b] of c.changed) want[i] = b;
    assert.equal(hex(record.setFlux(base, Object.entries(c.changes))), hex(want), c.case);
    if (c.patch.length) assert.deepEqual(record.validate(base, models), [], `${c.case}: an odd stored value is no reason to refuse the preset`);
    else assert.equal(hex(base), before, "the base isn't written to");
  }
  for (const bad of [NaN, Infinity, -Infinity, "4", undefined, 4n]) assert.throws(() => record.setFlux(presets[9], { on_curve: bad }), /On curve must be a whole number from 0 to 10/);
  assert.throws(() => record.setFlux(presets[9].subarray(1), { on_curve: 1 }), /1440/);
});

test("record: model change as the Python reference: every pedal sample byte for byte, but the name and 1432 (AC15)", () => {
  const { presets } = hx1b.read(new Uint8Array(HX1B));
  const models = Models.load(shippedModels());
  assert.equal(models.verified.model_change, true);
  const fix = (f) => new Uint8Array(readFileSync(`${ROOT}tests/fixtures/hxone/model_change/${f}.body`));
  const samples = [["127", "Comet Trails"], ["101", "Shimmer"], ["114", "Nonlinear"], ["111", "Trinity Chorus"], ["014", "Boctaver"]];
  for (const [tag, model] of samples) {
    const before = fix(`${tag}-before`), after = fix(`${tag}-after`);
    const pair = record.pairOf(after);
    assert.deepEqual(models.pairOf(model), pair, tag);
    const built = record.changeModel(before, pair, models.variantFor(pair));
    const differ = [...built.keys()].filter((i) => built[i] !== after[i] && !(i >= 1412 && i < 1428) && i !== 1432
      && !(i >= 24 && i < 384 && [1, 2, 3].includes((i - 24) % 8)));
    assert.deepEqual(differ, [], tag);
    assert.equal(hex(built.subarray(1412)), hex(before.subarray(1412)), tag);
    assert.deepEqual(record.validate(built, models), [], tag);
  }
  const [b127, a127] = [fix("127-before"), fix("127-after")];
  assert.equal(hex(record.changeModel(b127, record.pairOf(a127), models.variantFor(record.pairOf(a127)))), hex(a127));
  // a shrinking list on a body with an assignment: zeros after the new list and its entries, settings words set
  const base = record.setExpression(presets[14], 0, true, null, null, models);
  const out = record.changeModel(base, models.pairOf("Boctaver"), models.variantFor(models.pairOf("Boctaver")));
  const dv = new DataView(out.buffer);
  assert.deepEqual([428, 436, 444, 452, 460, 468, 476, 484].map((o) => dv.getInt32(o, true)), [1000, 5, 0, 33, 1000, 5, 0, 33]);
  assert.ok(out.subarray(48, 384).every((x) => x === 0) && out.subarray(572, 1412).every((x) => x === 0));
  assert.ok(record.expression(out).every((a) => !a.assigned));
  assert.throws(() => record.changeModel(new Uint8Array(10), [1, 2], models.variantFor(models.pairOf("Boctaver"))), /1440/);
});

test("models: learn, conflict, wrong types and a crafted import (AC16)", () => {
  const data = shippedModels();
  const { presets } = hx1b.read(new Uint8Array(HX1B));
  const pair = record.parse(presets[91]).pair;  // Comet Trails
  const key = `${pair[0]}/${pair[1]}`;
  const d = { ...data, pairs: { ...data.pairs }, pair_variants: { ...data.pair_variants } };
  delete d.pairs[key]; delete d.pair_variants[key];
  const saved = [];
  const m = Models.load(d, null, { save: (doc) => saved.push(doc) });
  assert.equal(m.variantFor(pair), null);
  assert.equal(m.learn(presets[91]), true);
  assert.equal(m.variantFor(pair).model, "Comet Trails");
  assert.deepEqual(saved.at(-1).pairs, { [key]: "Comet Trails" });
  assert.equal(m.learn(presets[91]), false);  // already known
  const crafted = { v: 1, pairs: { "1/2": "Comet Trails", "x/y": "Vital Dist", "3/4": "No Such Model", [key]: "Vital Dist" } };
  const m2 = Models.load(d);
  const dropped = m2.import_(crafted);
  assert.equal(dropped.length, 3, dropped.join("\n"));
  assert.equal(m2.variantFor([1, 2]).model, "Comet Trails");
  assert.throws(() => m2.namePair([5, 6], "Comet Trails", presets[91]), /that preset uses pair/);
  assert.equal(Models.load(d, { v: 2 }).dropped.length, 1);
});

test("models: the owner's name wins over a seeded pair, and is kept (docs/hxone-ui R33)", () => {
  const { presets } = hx1b.read(new Uint8Array(HX1B));
  const dove = [2258, 749], pole = [1355, 457];  // presets 002 and 060
  const saved = [];
  const m = Models.load(shippedModels(), null, { save: (doc) => saved.push(doc) });
  assert.deepEqual([dove, [488, 389], [1567, 630], [2021, 373], [1843, 445]].map((p) => m.seedConfidence(p)), ["high", "confirmed", "confirmed", "confirmed", null]);
  const guessed = shippedModels();  // a copy with two of them as they were before the owner checked (U13)
  const data = { ...guessed, pair_confidence: { ...guessed.pair_confidence, "488/389": "low", "1567/630": "medium" } };
  assert.deepEqual([[488, 389], [1567, 630]].map((p) => new Models(data).seedConfidence(p)), ["low", "medium"]);
  const tilted = record.build(record.parse(presets[2]).with({ name: "Tilt" }), presets[2]);  // a preset named after a model
  assert.equal(m.learn(tilted), false);
  assert.throws(() => m.namePair(dove, "Kinky Comp", presets[2]), /types don't match/);
  assert.equal(m.variantFor(dove).model, "Dark Dove Fuzz");
  assert.equal(m.namePair(dove, "Ratatouille Dist", presets[2]).model, "Ratatouille Dist");  // 804/622's seed
  assert.equal(m.variantFor(dove).model, "Ratatouille Dist");
  assert.equal(m.variantFor([804, 622]), null);
  assert.deepEqual([m.seedConfidence(dove), m.pairOf("Dark Dove Fuzz"), m.pairOf("Ratatouille Dist")], [null, null, dove]);
  assert.throws(() => m.namePair(dove, "Tilt", presets[2]), /already/);
  assert.throws(() => m.namePair([80, 282], "Tilt", presets[15]), /already/);
  m.namePair(pole, "Barberpole", presets[60]);  // the seeded model itself: confirmed
  assert.equal(m.seedConfidence(pole), null);
  assert.deepEqual(saved.at(-1).pairs, { "1355/457": "Barberpole", "2258/749": "Ratatouille Dist" });
  const again = Models.load(shippedModels(), saved.at(-1)), other = Models.load(shippedModels());
  assert.deepEqual(other.import_(m.export()), []);
  for (const x of [again, other]) {
    assert.deepEqual([x.dropped, x.export()], [[], m.export()]);
    assert.equal(x.variantFor(dove).model, "Ratatouille Dist");
    assert.equal(x.variantFor([804, 622]), null);
  }
});

test("codec: every message of the captures re-frames byte for byte", () => {
  for (const name of ["sync-and-backup", "paste127", "speed127", "model127", "restore"]) {
    const text = readFileSync(`${ROOT}tests/fixtures/hxone/captures/${name}.txt`, "utf8");
    let n = 0;
    for (const line of text.split("\n")) {
      const m = /^\s*([\d.]+)\s+dev\d+\s+(PC -> pedal|pedal -> PC)\s+(\d+)\s+(.*)/.exec(line);
      if (!m) continue;
      const raw = bytes(m[4].replaceAll(" ", ""));
      const msg = codec.parse(raw);
      if (msg === null) continue;
      assert.equal(hex(codec.frame(msg.ch, msg.seq, msg.chunk, msg.fa, msg.fb, msg.payload)), hex(raw), `${name}: ${m[1]}`);
      n += 1;
    }
    assert.ok(n > 0, name);
  }
});
