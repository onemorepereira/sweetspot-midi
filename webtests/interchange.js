// The browser side of the interchange tests (spec AC10/AC11/AC17), run by tests/test_web_interchange.py.
// Not a node --test file: a command the Python test calls, printing JSON.
//
//   node webtests/interchange.js export <outdir>
//       a browser (fake-indexeddb, its own key) takes a full backup and a pre-write backup of a fake
//       pedal, and writes their exports as <outdir>/full.zip and <outdir>/prewrite.zip
//   node webtests/interchange.js import <zip> [<zip> ...]
//       each zip goes into a fresh browser that has a key of its own; prints what was imported, the files'
//       sha256, and whether the browser trusts them against an MS-50G+ on firmware 1.10
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import "./helpers.js";  // the effect table
import * as ops from "../web/engine/ops.js";
import { makeEngine, newIdb, writeSlot } from "./store_env.js";
import { FakePedal, stockSlots } from "./fake_pedal.js";

const sha = async (b) => Buffer.from(await crypto.subtle.digest("SHA-256", b)).toString("hex");
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

async function exportBoth(outdir) {
  const pedal = new FakePedal();
  const { engine, storage } = await makeEngine({ pedal });
  await engine.submit("connect");
  const { dir } = await engine.submit("backup");
  writeFileSync(join(outdir, "full.zip"), await bytesOf((await engine.submit("backup_export", { id: dir })).blob));
  const res = await writeSlot(engine, pedal, 5, "From The Browser");
  if (res.code !== 0) throw new Error(res.message);
  const pre = storage.fs.folderOf(engine._known_files.get(res.backup_file_id));
  writeFileSync(join(outdir, "prewrite.zip"), await bytesOf((await engine.submit("backup_export", { id: pre })).blob));
  return { full_dir: dir, prewrite_dir: pre, prewrite_slot: 5 };
}

async function importOne(file) {
  const pedal = new FakePedal();
  const { engine, storage } = await makeEngine({ idb: newIdb(), pedal });
  await engine.submit("connect");
  await storage.trust.mac("this browser's own key");
  const imp = await engine.submit("backup_import", { file: new Uint8Array(readFileSync(file)), name: file.split("/").pop() });
  const out = { results: imp.results, backups: [] };
  for (const b of (await engine.submit("backups_list")).backups) {
    const files = {};
    const trusted = {};
    for (const [n, data] of storage.fs.files(b.id)) {
      files[n] = await sha(data);
      if (n.endsWith(".bin")) trusted[n] = await ops.F.pedal_origin(`${storage.root}/${b.id}/${n}`, data, pedal.ident);
    }
    const entry = { id: b.id, kind: b.kind, tag: b.tag, files, trusted };
    if (b.kind === "full") {
      pedal.slots[3] = stockSlots()[9];  // something to restore
      const full = (await engine.submit("list_backups")).full.find((f) => f.dir === b.id);
      const plan = await engine.submit("plan_restore", { backup_id: full.id });
      entry.restore = { trusted: plan.trusted, why_untrusted: plan.why_untrusted, slots: plan.plan.map((p) => p.slot) };
    }
    out.backups.push(entry);
  }
  return out;
}

const [cmd, ...args] = process.argv.slice(2);
let result;
if (cmd === "export") result = await exportBoth(args[0]);
else if (cmd === "import") {  // one at a time: ops.js's deps are per page, as one engine per tab uses them
  result = [];
  for (const z of args) result.push(await importOne(z));
}
else throw new Error("usage: interchange.js export <outdir> | import <zip>...");
process.stdout.write(JSON.stringify(result));
