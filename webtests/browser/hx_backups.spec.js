// docs/hxone design §Experience: Copy to… / Swap…, the Backups drawer (full backup, import, export,
// restore with the settings, and Stop during a restore), with the design's copy. page.clock runs the ~17 s
// settings write.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { test, expect, inPage, hxStatus, byNumber, more } from "./walk.js";

test.use({ midi: { names: [], hx: { name: "HX One MIDI 1" } } });
const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"]`);
const drawer = (page) => page.locator("#backups-drawer");
const dlg = (page) => page.locator("#dlg");

async function connected(page) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 10000 });
  await byNumber(page);
}


// Restoring the pedal's current preset always asks first: the job's own fresh state query makes the unsaved flag
// unknown (the HX One never reports edits made on it: spec AC4, amended). Nothing is written before the answer.
async function answerUnsaved(page) {
  const ask = dlg(page).getByRole("button", { name: "Write anyway" });
  await expect(ask).toBeVisible({ timeout: 10000 });
  await expect(dlg(page).locator("p")).toHaveText(/^Preset 000 is the pedal's current preset, and Sweetspot can't tell whether it has unsaved edits/);
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
  await ask.click();
}

test("AC11: Swap… shows the pair and swaps; Copy to… copies the whole preset, name included", async ({ page }) => {
  await connected(page);
  await row(page, 15).locator(".play").click();
  await expect(page.getByLabel("Preset name")).toHaveValue("UK Wah 846");
  await more(page, "Swap…");
  await expect(dlg(page).locator(".hx-preview")).toHaveText("015 UK Wah 846 ⇄ 016 Asheville Pattrn");
  await dlg(page).getByRole("button", { name: "Swap", exact: true }).click();
  await expect(page.locator(".toast")).toHaveText("Wrote 015–016, checked.", { timeout: 10000 });
  await expect(row(page, 15).locator(".nm")).toHaveText("Asheville Pattrn");
  await expect(row(page, 16).locator(".nm")).toHaveText("UK Wah 846");
  await expect(page.getByLabel("Preset name")).toHaveValue("Asheville Pattrn");
  await more(page, "Copy to…");
  await dlg(page).getByLabel("Copy to slot").selectOption("20");
  await expect(dlg(page).locator(".hx-preview")).toHaveText("015 Asheville Pattrn → 020 Arbitrator Fuzz");
  await dlg(page).getByRole("button", { name: "Copy", exact: true }).click();
  await expect(row(page, 20).locator(".nm")).toHaveText("Asheville Pattrn", { timeout: 10000 });
  expect(await inPage(page, () => window.__hx.writes)).toEqual([15, 16, 20]);
});

test("AC7, AC8, AC10: full backup, import and export of .hx1b, and a restore with the settings", async ({ page }) => {
  await connected(page);
  await page.getByRole("button", { name: "Backups" }).click();
  await expect(drawer(page)).toContainText("No HX One backups in this browser yet.");
  const [auto] = await Promise.all([page.waitForEvent("download"), drawer(page).getByRole("button", { name: "Take a full backup" }).click()]);  // a file comes with it
  expect(auto.suggestedFilename()).toMatch(/^hxone-\d{8}-\d{6}\.hx1b$/);
  await expect(page.locator(".toast").last()).toHaveText(`Backed up 128 presets + settings. Sent ${auto.suggestedFilename()} to your browser's downloads. Not there? Use Export in Backups.`);
  await expect(drawer(page).locator(".bk-row .bk-line").first()).toHaveText(/^HX One · \d{4}-\d\d-\d\d \d\d:\d\d · 128 presets \+ settings · from this pedal \(fw 3\.83\)$/, { timeout: 10000 });
  await expect(drawer(page).getByRole("button", { name: "Close the backups" })).toBeFocused();  // the button was off meanwhile: the focus stays in the drawer
  // the .hx1b export is the owner's Librarian file, byte for byte (spec AC7)
  const [dl] = await Promise.all([page.waitForEvent("download"), drawer(page).getByRole("button", { name: "Export", exact: true }).click()]);
  expect(createHash("sha256").update(readFileSync(await dl.path())).digest("hex")).toBe(createHash("sha256").update(readFileSync("tests/fixtures/hxone/HX One.hx1b")).digest("hex"));
  // an import is "from a file"
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), drawer(page).getByRole("button", { name: "Import…" }).click()]);
  await chooser.setFiles("tests/fixtures/hxone/HX One.hx1b");
  await expect(drawer(page).locator(".banner .t")).toHaveText("Imported HX One.hx1b (128 presets + settings).");
  await expect(drawer(page).locator(".bk-row .bk-line", { hasText: "from a file" })).toHaveCount(1);
  // a crafted file is refused
  const [c2] = await Promise.all([page.waitForEvent("filechooser"), drawer(page).getByRole("button", { name: "Import…" }).click()]);
  await c2.setFiles({ name: "bad.hx1b", mimeType: "application/octet-stream", buffer: Buffer.alloc(1000) });
  await expect(drawer(page).locator(".banner .t")).toHaveText("bad.hx1b isn't an HX One backup: an .hx1b file is 187,313 bytes; this one is 1,000");
  // restore everything from the full backup, the settings included
  const full = drawer(page).locator(".bk-row", { hasText: "from this pedal" });
  await full.getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByText("All 128").click();
  await dlg(page).getByText("Settings (globals)").click();
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await expect(dlg(page).locator("p").first()).toHaveText("Restore all 128 presets and the settings to HX One? Your current presets are backed up first.");
  await dlg(page).getByRole("button", { name: "Restore all 128 presets and the settings", exact: true }).click();
  await answerUnsaved(page);
  await expect(page.locator(".bar-job")).toHaveText("Writing settings. The pedal pauses for about 17 s.", { timeout: 20000 });
  await page.clock.runFor(18_000);
  await expect(page.locator(".toast").last()).toHaveText("Restored 000–127 and the settings, checked", { timeout: 10000 });
  const writes = await inPage(page, () => window.__hx.writes);
  expect(writes.length).toBe(129);
  expect(writes.at(-1)).toBe(128);
  await expect(drawer(page).locator(".bk-row .bk-line").first()).toHaveText(/^HX One · before writing 000–127 and the settings · /);
});

test("AC10: Stop during a restore stops after the current preset's read-back and says what was written", async ({ page }) => {
  await connected(page);
  await page.getByRole("button", { name: "Backups" }).click();
  await drawer(page).getByRole("button", { name: "Take a full backup" }).click();
  const full = drawer(page).locator(".bk-row", { hasText: "from this pedal" });
  await expect(full).toHaveCount(1, { timeout: 10000 });
  await full.getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByText("All 128").click();
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByRole("button", { name: "Restore all 128 presets", exact: true }).click();
  await answerUnsaved(page);
  await expect(page.locator(".bar-job")).toHaveText(/^Restoring \d{3}…$/, { timeout: 10000 });
  await page.locator("#bar-stop").click();
  // "Stopping after preset NNN…" is shown only until the current read-back ends, which can be instant under load;
  // the result below is what Stop guarantees. The transient text isn't asserted (race); the Stopped dialog is.
  await expect(dlg(page).locator("h3")).toHaveText("Stopped", { timeout: 10000 });
  const text = await dlg(page).locator("p").textContent();
  const m = /^Restored (?:000–)?(\d{3})\. (\d{3})–127 unchanged\.$/.exec(text);  // stopped after the first: "Restored 000."
  expect(m, text).not.toBeNull();
  expect(Number(m[2])).toBe(Number(m[1]) + 1);
  expect(await inPage(page, () => window.__hx.writes.length)).toBe(Number(m[1]) + 1);
});

test("AC10: Stop pressed while the restore still waits behind the preset scan: nothing is written", async ({ page }) => {
  await connected(page);
  await page.getByRole("button", { name: "Backups" }).click();
  await drawer(page).getByRole("button", { name: "Take a full backup" }).click();
  await expect(drawer(page).locator(".bk-row")).toHaveCount(1, { timeout: 10000 });
  await inPage(page, () => {  // from the next connect on, the scan's reads get no reply until __go(): its job goes on for seconds
    const hx = window.__hx;
    hx._read = () => {};
    window.__go = () => { delete hx._read; };
    hx.silent = true;
  });
  await page.clock.runFor(10_000);
  await inPage(page, () => { window.__hx.silent = false; });
  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(page.locator("#status-text")).toContainText("Reading presets…", { timeout: 10000 });
  await drawer(page).getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByText("Choose presets…").click();
  await dlg(page).locator('.hx-pick input[value="5"]').check();  // not the current one: nothing to confirm first
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByRole("button", { name: /^Restore 005/ }).click();
  await page.locator("#bar-stop").click();
  await expect(page.locator(".bar-job")).toHaveText("Stopping…");
  await inPage(page, () => window.__go());
  await expect(dlg(page).locator("h3")).toHaveText("Stopped", { timeout: 10000 });
  await expect(dlg(page).locator("p")).toHaveText("Nothing was written.");
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
});

test("news from the pedal that changes nothing in the drawer doesn't replace it: a click on Restore… always lands", async ({ page }) => {
  await connected(page);
  await page.getByRole("button", { name: "Backups" }).click();
  await drawer(page).getByRole("button", { name: "Take a full backup" }).click();
  const restore = drawer(page).getByRole("button", { name: "Restore…" });
  await expect(restore).toBeEnabled({ timeout: 10000 });
  await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 10000 });
  await restore.hover();
  await page.mouse.down();
  await inPage(page, () => window.__hx.ownerSelect(3));  // the pedal moves to another preset while the button is held down
  await expect(page.locator("#status-text")).toHaveText(hxStatus("003"), { timeout: 10000 });
  await page.mouse.up();
  await expect(dlg(page).getByText("Choose presets…")).toBeVisible();
});

// ---- a job that fails partway (docs/hxone spec AC11; UI design R39) ------------------------------------------
const names = (page, slots) => inPage(page, (ns) => ns.map((n) => String.fromCharCode(...window.__hx.presets[n].subarray(1412, 1428)).replace(/\0.*$/, "")), slots);
const failedHead = (page) => dlg(page).locator(".result .head");

async function failedSwap(page) {  // 015 <-> 016: 015 is written, 016's write gets no ack
  await row(page, 15).locator(".play").click();
  await expect(page.getByLabel("Preset name")).toHaveValue("UK Wah 846");
  await inPage(page, () => { window.__hx.dropAck = 16; });
  await more(page, "Swap…");
  await dlg(page).getByRole("button", { name: "Swap", exact: true }).click();
  await expect.poll(() => inPage(page, () => window.__hx.writes)).toEqual([15, 16]);
  await page.clock.runFor(5_000);
  await expect(failedHead(page)).toHaveText("016: the write didn't finish", { timeout: 10000 });
}

test("AC11: a swap whose second write fails names both presets, and Restore previous contents puts both back", async ({ page }) => {
  await connected(page);
  await failedSwap(page);
  const text = dlg(page).locator(".result");
  await expect(text).toContainText("Already overwritten: 015 UK Wah 846.");
  await expect(text).toContainText("Restore previous contents puts back 015 UK Wah 846 and 016 Asheville Pattrn.");
  await inPage(page, () => { window.__hx.dropAck = null; });
  await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 015–016, checked", { timeout: 15000 });
  expect(await names(page, [15, 16])).toEqual(["UK Wah 846", "Asheville Pattrn"]);
  await expect(row(page, 15).locator(".nm")).toHaveText("UK Wah 846");
  await expect(row(page, 16).locator(".nm")).toHaveText("Asheville Pattrn");
  await expect(page.getByLabel("Preset name")).toHaveValue("UK Wah 846");
});

test("R39: when putting them back fails too, the offer is still the contents from before the swap", async ({ page }) => {
  await connected(page);
  await failedSwap(page);
  const first = await dlg(page).locator(".result .body2", { hasText: "Backup: " }).textContent();
  await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();  // 016 still gets no ack
  await expect.poll(() => inPage(page, () => window.__hx.writes)).toEqual([15, 16, 15, 16]);
  await page.clock.runFor(5_000);
  await expect(failedHead(page)).toHaveText("016: the write didn't finish", { timeout: 10000 });
  await expect(dlg(page).locator(".result")).toContainText("Restore previous contents puts back 015 UK Wah 846 and 016 Asheville Pattrn.");
  await expect(dlg(page).locator(".result .body2", { hasText: "Backup: " })).toHaveText(first);
  await inPage(page, () => { window.__hx.dropAck = null; });
  await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 015–016, checked", { timeout: 15000 });
  expect(await names(page, [15, 16])).toEqual(["UK Wah 846", "Asheville Pattrn"]);
});

test("R39: stopping the put-back says what is still changed on the pedal, and offers it again", async ({ page }) => {
  await connected(page);
  await failedSwap(page);
  await inPage(page, () => {  // the put-back's safety backup waits until released
    const hx = window.__hx, send = hx.onreply;
    hx.dropAck = null;
    window.__held = [];
    hx.onreply = (d, t = 0) => { if (d.length > 200 || window.__held.length) window.__held.push([d, t]); else send(d, t); };
    window.__go = () => { hx.onreply = send; for (const h of window.__held.splice(0)) send(...h); };
  });
  await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();
  await expect.poll(() => inPage(page, () => window.__held.length)).toBeGreaterThan(0);
  await page.locator("#bar-stop").click();
  await inPage(page, () => window.__go());
  await expect(dlg(page).locator("h3")).toHaveText("Stopped", { timeout: 10000 });
  await expect(dlg(page).locator("p").first()).toHaveText("Nothing was put back.");
  await expect(dlg(page).locator("p").nth(1)).toHaveText(/^Still to put back: 015 UK Wah 846 and 016 Asheville Pattrn, from hxone-safety-.* in Backups\.$/);
  await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 015–016, checked", { timeout: 15000 });
  expect(await names(page, [15, 16])).toEqual(["UK Wah 846", "Asheville Pattrn"]);
});

test("R39: a restore that fails partway offers to put back every preset it wrote", async ({ page }) => {
  await connected(page);
  await page.getByRole("button", { name: "Backups" }).click();
  await drawer(page).getByRole("button", { name: "Take a full backup" }).click();
  await expect(drawer(page).locator(".bk-row")).toHaveCount(1, { timeout: 10000 });
  await inPage(page, () => { const p = window.__hx.presets; for (const n of [20, 21, 22, 23, 24]) p[n] = Uint8Array.from(p[n + 40]); window.__hx.dropAck = 24; });
  const mine = await names(page, [20, 21, 22, 23, 24]);
  await drawer(page).getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByText("Choose presets…").click();
  for (const n of [20, 21, 22, 23, 24, 25]) await dlg(page).locator(`input[value="${n}"]`).check();
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByRole("button", { name: "Restore 6 of the 128 presets" }).click();
  await expect.poll(() => inPage(page, () => window.__hx.writes.length), { timeout: 15000 }).toBe(5);
  await page.clock.runFor(5_000);
  await expect(failedHead(page)).toHaveText("024: the write didn't finish", { timeout: 10000 });
  await expect(dlg(page).locator(".result")).toContainText("Already overwritten: 4 presets (020–023).");
  await expect(dlg(page).locator(".result")).toContainText("Restore previous contents puts back 5 presets (020–024).");
  await inPage(page, () => { window.__hx.dropAck = null; });
  await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 020–024, checked", { timeout: 15000 });
  expect(await names(page, [20, 21, 22, 23, 24])).toEqual(mine);
});

test("a pre-save backup goes out as a zip and comes back from it, trusted; Download everything works here too", async ({ page }, info) => {
  await connected(page);
  await more(page, "Copy to…");
  await dlg(page).getByLabel("Copy to slot").selectOption("20");
  await dlg(page).getByRole("button", { name: "Copy", exact: true }).click();
  await expect(page.locator(".toast").last()).toHaveText("Wrote 020, checked.", { timeout: 10000 });
  await page.getByRole("button", { name: "Backups" }).click();
  const rows = drawer(page).locator(".bk-row"), line = drawer(page).locator(".bk-status");
  await expect(line).toHaveText("1 backup is only in this browser.");
  const text = await rows.locator(".bk-line").first().textContent();
  expect(text).toMatch(/^HX One · before saving 020 · \d{4}-\d\d-\d\d \d\d:\d\d$/);
  const [dl] = await Promise.all([page.waitForEvent("download"), rows.getByRole("button", { name: "Export", exact: true }).click()]);
  expect(dl.suggestedFilename()).toMatch(/^hxone-safety-\d{8}-\d{6}\.zip$/);
  const zip = info.outputPath(dl.suggestedFilename());
  await dl.saveAs(zip);
  await expect(line).toHaveText("Every backup here was sent to your downloads or came from a file.");
  await rows.getByRole("button", { name: "Delete" }).click();
  await dlg(page).getByRole("button", { name: "Delete" }).click();
  await expect(rows).toHaveCount(0);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), drawer(page).getByRole("button", { name: "Import…" }).click()]);
  await chooser.setFiles(zip);
  await expect(drawer(page).locator(".banner .t")).toHaveText(/^Imported \d{4}-\d\d-\d\d \d\d:\d\d \(HX One, 1 preset\)\.$/);
  await expect(rows.locator(".bk-line").first()).toHaveText(text);  // no "from a file": this browser's key verifies it
  await rows.getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByRole("button", { name: /^Restore 020/ }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 020, checked", { timeout: 15000 });
  expect(await names(page, [20])).toEqual(["Arbitrator Fuzz"]);
  const [everything] = await Promise.all([page.waitForEvent("download"), drawer(page).getByRole("button", { name: "Download everything" }).click()]);
  expect(everything.suggestedFilename()).toMatch(/^sweetspot-everything-\d{8}-\d{6}\.zip$/);
  await expect(line).toHaveText("Last downloaded today. No backups are newer.");
  // and it is read back in this drawer
  const both = info.outputPath(everything.suggestedFilename());
  await everything.saveAs(both);
  await expect(rows).toHaveCount(2);  // the copy's, and the restore's own
  await rows.first().getByRole("button", { name: "Delete" }).click();
  await dlg(page).getByRole("button", { name: "Delete" }).click();
  await expect(rows).toHaveCount(1);
  const [c2] = await Promise.all([page.waitForEvent("filechooser"), drawer(page).getByRole("button", { name: "Import…" }).click()]);
  await c2.setFiles(both);
  await expect(drawer(page).locator(".banner .t")).toHaveText("Imported 1 backup, 1 was already stored.");
  await expect(rows).toHaveCount(2);
  await drawer(page).getByRole("button", { name: "Dismiss" }).press("Enter");
  await expect(drawer(page).getByRole("button", { name: "Close the backups" })).toBeFocused();
});

test.describe("persist() refused", () => {
  test.use({ midi: { names: [], hx: { name: "HX One MIDI 1" }, persist: false } });
  test("the drawer and the dialogs before a write warn, as on the MS-50G+'s page", async ({ page }) => {
    await connected(page);
    await page.getByRole("button", { name: "Backups" }).click();
    await expect(drawer(page).locator(".bk-warn")).toContainText("This browser may clear stored backups.");
    await drawer(page).getByRole("button", { name: "Close the backups" }).click();
    await more(page, "Copy to…");
    await expect(dlg(page)).toContainText("This browser may clear stored backups.");
  });
  test("the first write asks the browser too, without the drawer: the next dialog knows the answer", async ({ page }) => {
    await connected(page);
    await more(page, "Copy to…");
    await expect(dlg(page)).not.toContainText("This browser may clear stored backups.");
    await dlg(page).getByLabel("Copy to slot").selectOption("20");
    await dlg(page).getByRole("button", { name: "Copy", exact: true }).click();
    await expect(page.locator(".toast").last()).toHaveText("Wrote 020, checked.", { timeout: 10000 });
    await more(page, "Copy to…");
    await expect(dlg(page)).toContainText("This browser may clear stored backups.");
  });
});
