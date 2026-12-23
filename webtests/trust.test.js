// Spec AC5/AC11, design ADR-B7: trust.js's MACs and ops.js's trust verdicts equal Python's
// (tests/vectors/trust.json, made by tools/gen_vectors.py with the fixed key bytes(range(32))). The key is
// imported as non-extractable, as the browser's own key is created.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytes, hex, vectors } from "./helpers.js";
import { Trust } from "../web/engine/trust.js";
import { MemFS } from "../web/engine/memfs.js";
import * as ops from "../web/engine/ops.js";
import { Identity } from "../web/engine/transport.js";
import { webcrypto } from "node:crypto";

const V = vectors("trust");
const sha256hex = async (b) => hex(new Uint8Array(await webcrypto.subtle.digest("SHA-256", b)));

test("trust: the imported test key is non-extractable", async () => {
  const t = await Trust.fromRawKey(bytes(V.key));
  assert.equal(t._key.extractable, false);
  await assert.rejects(webcrypto.subtle.exportKey("raw", t._key));
});

test("trust: mac() equals Python's _mac for every vector", async () => {
  const t = await Trust.fromRawKey(bytes(V.key));
  for (const c of V.macs) {
    assert.equal(await t.mac(...c.parts), c.mac, JSON.stringify(c.parts));
    assert.equal(await t.verify(c.mac, ...c.parts), true);
    assert.equal(await t.verify(c.mac.toUpperCase(), ...c.parts), false, "only Python's exact hex digest matches");
    assert.equal(await t.verify(c.mac.slice(0, 62), ...c.parts), false);
  }
});

async function withTrust(fs, fn) {
  const t = await Trust.fromRawKey(bytes(V.key));
  const saved = { ...ops.deps };
  Object.assign(ops.deps, { fs, sha256hex, ...t.deps() });
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(ops.deps)) delete ops.deps[k];
    Object.assign(ops.deps, saved);
  }
}

test("trust: manifest_trusted verdicts equal Python's", async () => {
  await withTrust(new MemFS(), async () => {
    for (const c of V.manifest) {
      const ident = new Identity(c.ident.model, 0x23, c.ident.firmware);
      assert.equal(await ops.F.manifest_trusted(c.manifest, ident), c.trusted, c.name);
    }
  });
});

test("trust: pedal_origin verdicts equal Python's (origin records and manifests)", async () => {
  const fs = new MemFS();
  await withTrust(fs, async () => {
    for (const [i, c] of V.origin.entries()) {
      const d = `/v/case-${String(i).padStart(2, "0")}`;
      fs.mkdir(d, { parents: true });
      for (const [n, h] of Object.entries(c.files)) fs.write(`${d}/${n}`, bytes(h));
      const ident = new Identity(c.ident.model, 0x23, c.ident.firmware);
      assert.equal(await ops.F.pedal_origin(`${d}/${c.file}`, bytes(c.data), ident), c.trusted, c.name);
    }
  });
});

test("trust: a different key verifies nothing Python signed", async () => {
  const other = new Trust({ meta: { get: async () => undefined, add: async () => {} } });
  for (const c of V.macs) assert.equal(await other.verify(c.mac, ...c.parts), false, "no key yet: nothing verifies");
  assert.equal(other.key_exists(), false, "verify never creates a key");
  await other.mac("x");  // the first MAC creates this browser's own key
  assert.equal(other.key_exists(), true);
  for (const c of V.macs) assert.equal(await other.verify(c.mac, ...c.parts), false);
});
