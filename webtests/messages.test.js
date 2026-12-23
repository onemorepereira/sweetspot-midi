// Spec AC7 "Owner-visible text" and AC9's substitutions: the UI renders every engine message by template id
// with its browser text (web/ui/messages.js, docs/browser/messages.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { loadMessages, render, fill, idOf, backupNames } from "../web/ui/messages.js";

const TABLE = JSON.parse(readFileSync(`${ROOT}docs/browser/messages.json`, "utf8"));
const OVERRIDES = JSON.parse(readFileSync(`${ROOT}docs/browser/messages_overrides.json`, "utf8"));
loadMessages(TABLE);

// Texts that mention the Python CLI on purpose: what only the CLI can do (spec AC11, non-goals)
const CLI_OK = new Set(["ops.validate_patch.1", "ops.safe_write.16", "ops.prepare_write.8"]);

test("every template has a browser text, and every override names a template", () => {
  for (const t of TABLE) assert.equal(typeof t.browser_text, "string", t.id);
  const ids = new Set(TABLE.map((t) => t.id));
  for (const id of Object.keys(OVERRIDES)) assert.ok(ids.has(id), `override for a missing template ${id}`);
  for (const t of TABLE) assert.equal(t.browser_text, OVERRIDES[t.id] ?? t.template, `${t.id}: messages.json is current`);
});

test("no browser text names a CLI command, flag, environment variable or Sweetspot's own folders", () => {
  const bad = /\bsweetspot (write|restore|select|list|monitor|backup|ui)\b|--(yes|backup-dir|allow-untested-firmware)\b|SWEETSPOT_|chmod|uv run|terminal|Ctrl-C/;
  for (const t of TABLE) {
    if (CLI_OK.has(t.id)) continue;
    assert.doesNotMatch(t.browser_text, bad, `${t.id}: ${t.browser_text}`);
  }
});

test("every template parses back: a text made from it renders as its browser text", () => {
  const fails = [];
  for (const t of TABLE) {
    const n = (t.template.match(/\{\d+\}/g) ?? []).length;
    const params = Array.from({ length: n }, (_, i) => `v${i}q`);
    const text = fill(t.template, params);
    const want = fill(t.browser_text, params);
    const got = render(text);
    if (got !== want && !(t.browser_text === t.template && got === text)) fails.push(`${t.id}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
  }
  assert.deepEqual(fails, []);
});

test("nested: a write's restore hint inside a result becomes the in-app action, with the backup's name", () => {
  const py = "Could not confirm slot 86 (ProtocolError: Pedal did not answer read patch 86 (46) within 2s. Close other MIDI apps using the pedal and retry.). "
    + "Its previous contents are in /backups/20261219-150203-000001-web/slot-85.bin. Power-cycle the pedal if it is unresponsive, then restore with: "
    + "sweetspot write /backups/20261219-150203-000001-web/slot-85.bin 86 --yes --backup-dir /";
  assert.equal(render(py), "Could not confirm slot 86 (ProtocolError: Pedal did not answer read patch 86 (46) within 2s. Close other MIDI apps using the pedal and retry.). "
    + "Its previous contents are in backup 20261219-150203-000001-web. Power-cycle the pedal if it is unresponsive, then use “Restore previous contents”.");
  assert.ok(idOf(py), "it has a template id");
});

test("nested: a full restore's 'Run `sweetspot restore …` again' becomes 'Run the restore again'", () => {
  const py = "Slot 06 verified, but 5.5 s later it holds different data (a late AUTO SAVE?). "
    + "Run `sweetspot restore /backups/full-20261219-150203 --yes --backup-dir /backups` again to finish.";
  assert.equal(render(py), "Slot 06 verified, but 5.5 s later it holds different data (a late AUTO SAVE?). Run the restore again to finish.");
});

test("untested firmware refusal names the in-app switch", () => {
  assert.equal(render("Refusing to write: firmware 1.30 is untested (tested: 1.10, 1.40). Re-run with --allow-untested-firmware to proceed."),
    "Refusing to write: firmware 1.30 is untested (tested: 1.10, 1.40). Turn on “Allow writes on untested firmware” to proceed.");
});

test("backup paths become backup names; other text is left alone", () => {
  assert.equal(backupNames("in /backups/full-20261219-150203/slot-05.bin."), "in full-20261219-150203.");
  assert.equal(render("Some browser error: quota exceeded"), "Some browser error: quota exceeded");
  assert.equal(render(null), null);
});
