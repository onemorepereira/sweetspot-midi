// The timing and limit constants no transcript pins down (the tests that use the heartbeat patch it shorter):
// the JS values must equal Python's source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { K } from "../web/engine/engine.js";
import * as ops from "../web/engine/ops.js";
import * as editor from "../web/engine/editor.js";

const py = (file, name) => {
  const m = new RegExp(`^${name}\\s*=\\s*([0-9.]+)`, "m").exec(readFileSync(`${ROOT}src/sweetspot/${file}`, "utf8"));
  assert.ok(m, `${name} not found in ${file}`);
  return Number(m[1]);
};

test("worker constants equal worker.py", () => {
  for (const name of ["IDLE_S", "DEBOUNCE_S", "RETRY_S", "HEARTBEAT_S", "PLAN_TTL_S", "MAX_UPLOAD", "MAX_LISTED_FILES"]) {
    assert.equal(K[name], py("web/worker.py", name), name);
  }
});

test("ops constants equal ops.py", () => {
  for (const name of ["SETTLE_S", "PARTIAL_RESTORE", "SLOTS"]) assert.equal(ops[name], py("ops.py", name), name);
});

test("editor constants equal editor.py", () => {
  for (const name of ["MAX_SESSIONS_PER_CONN", "PLAN_TTL_S"]) {
    const v = editor[name] ?? editor.E?.[name];
    assert.notEqual(v, undefined, `editor.js exports ${name}`);
    assert.equal(v, py("web/editor.py", name), name);
  }
});
