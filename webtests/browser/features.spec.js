// Spec AC9 walkthroughs (web AC3-AC11, chain AC1-AC14, settings): each feature through the UI, against
// the fake Web MIDI layer and the JS pedal simulator; plus AC10/AC12 backups, the latch (ADR-B4) and AC16.
import { test, expect, connected, button, inPage, dlg, menu, result, done, ownOrigin, STATUS } from "./walk.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/slot-27.bin", import.meta.url));
// a slot's bytes as hex, from the simulator
const slotHex = (page, slot) => inPage(page, (s) => Array.from(window.__midi.sim.slots[s], (x) => x.toString(16).padStart(2, "0")).join(""), slot);
const rowName = (page, slot) => page.locator(`.row[data-slot="${slot}"] .nm`);
const sent = (page) => inPage(page, () => window.__midi.received);

test("live control: a knob, on/off, tempo and the tuner reach the pedal", async ({ page }) => {
  await connected(page);
  const card = page.locator(".ped").first();
  const knob = card.getByRole("slider").first();
  await knob.focus();
  await knob.press("ArrowUp");
  await expect.poll(async () => (await sent(page)).some((m) => m.startsWith("f052006e64200000"))).toBe(true);  // 64 20 00 <fx 0> ...
  await card.locator(".onoff").click();
  await expect.poll(async () => (await sent(page)).some((m) => /^f052006e6420000000/.test(m))).toBe(true);    // param 0: on/off
  await page.locator("#tempo").focus();
  await page.keyboard.press("ArrowUp");
  await expect.poll(async () => (await sent(page)).some((m) => m.startsWith("f052006e6420006402"))).toBe(true);
  await page.locator("#btn-tuner").click();
  await expect.poll(() => inPage(page, () => window.__midi.sim.tuner_on)).toBe(true);
  ownOrigin(page);
});

test("K3: the effect picker filters by the HX One's kinds, and one goes into the patch", async ({ page }) => {
  await connected(page);
  await page.locator('.row[data-slot="4"] .play').click();
  await page.locator(".board .add").click();
  const kinds = page.getByRole("radiogroup", { name: "Category" }).getByRole("radio");
  await expect(kinds).toHaveText(["All106", "Distortion18", "Dynamics8", "EQ3", "Modulation20", "Delay13", "Reverb8", "Pitch and synth5", "Filter5", "Looper1", "Amp22", "Special effects3"]);
  await expect(page.locator(".fx b").first()).toHaveText("EP Drive");  // all of them, by kind in the same order
  await expect(page.locator(".fx b").last()).toHaveText("BPM");
  for (const [kind, names] of [["EQ", ["Gt GEQ 7", "ParaEQ", "Aco.Sim"]], ["Pitch and synth", ["Octaver", "PolyOct", "HPS", "PolyShift", "Sitar Sim"]], ["Looper", ["LoopRoll"]]]) {
    await kinds.filter({ hasText: kind }).click();
    await expect(page.locator(".fx")).toHaveCount(names.length);
    expect(await page.locator(".fx").evaluateAll((l) => l.map((x) => x.dataset.effect))).toEqual(names);
  }
  if (process.env.SHOTS) {
    await kinds.first().click();
    await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}.png` });
    await kinds.filter({ hasText: "Looper" }).click();
  }
  await page.locator(".fx").first().dblclick();
  await expect(page.locator(".ped").last()).toHaveClass(/cat-looper/);
  await expect(page.locator("#bar .state")).toHaveText("Save to hear your edits");
  ownOrigin(page);
});

test("select: playing another patch", async ({ page }) => {
  await connected(page);
  await page.locator('.row[data-slot="4"] .play').click();
  await expect.poll(() => inPage(page, () => window.__midi.sim.current)).toBe(4);
  await expect(page.locator('.row[data-slot="4"]')).toHaveClass(/\bsel\b/);
  await expect(page.locator("#main .head .num")).toHaveText("05");
});

test("a setting: ECO MODE from the settings drawer", async ({ page }) => {
  await connected(page);
  await page.locator("#btn-settings").click();
  const drawer = page.locator("#settings-drawer");
  const on = drawer.getByRole("radiogroup", { name: "ECO MODE" }).getByRole("radio", { name: "ON" });
  await on.click();
  await expect(on).toHaveAttribute("aria-checked", "true");
  await expect.poll(async () => (await sent(page)).some((m) => /^f052006e642000640.0100000000f7$/.test(m) || /^f052006e64200064..01/.test(m))).toBe(true);
});

test("a full backup, its export, delete, import (and 'Already stored'), trusted again in this browser", async ({ page }, info) => {
  await connected(page);
  await page.locator("#btn-backups").click();
  const drawer = page.locator("#backups-drawer");
  await expect(drawer).toContainText("No backups in this browser yet. Exported backups can be imported.");
  await expect(button(drawer, "Download everything")).toBeDisabled();
  await expect(drawer).toContainText("Re-imports are trusted only while this browser keeps its backups.");
  const [auto] = await Promise.all([page.waitForEvent("download"), button(drawer, "Take a full backup").click()]);  // a file comes with it
  const row = drawer.locator(".bk-row").first();
  await expect(row).toContainText(/· 100 patches · signed by this install/, { timeout: 20000 });
  await expect(page.locator(".toast").last()).toHaveText(`Backed up 100 slots. Sent ${auto.suggestedFilename()} to your browser's downloads. Not there? Use Export in Backups.`);
  await expect(drawer.locator(".bk-status")).toHaveText("Every backup here was sent to your downloads or came from a file.");
  const [dl] = await Promise.all([page.waitForEvent("download"), button(row, "Export").click()]);
  expect(dl.suggestedFilename()).toMatch(/^full-\d{8}-\d{6}-\d{6}\.zip$|^full-.*\.zip$/);
  const zip = info.outputPath(dl.suggestedFilename());
  await dl.saveAs(zip);
  await button(row, "Delete").click();
  await button(dlg(page), "Delete").click();
  await expect(drawer).toContainText("No backups in this browser yet.");
  await drawer.locator("#bk-import-file").setInputFiles(zip);
  await expect(drawer.locator(".banner")).toContainText(/^Imported \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(100 patches\)/);
  await expect(drawer.locator(".bk-row").first()).toContainText("signed by this install");  // this browser's key verifies it
  await drawer.locator("#bk-import-file").setInputFiles(zip);
  await expect(drawer.locator(".banner")).toContainText("Already stored");
  ownOrigin(page);
});

test("a write (rename), then 'Restore previous contents' from its result", async ({ page }) => {
  await connected(page);
  const before = await slotHex(page, 5);
  await menu(page, 5, "Rename “Patch 05”…");
  const input = dlg(page).getByRole("textbox");
  await input.fill("Renamed Five");
  const go = button(dlg(page), "Rename slot 06");
  await expect(go).toBeEnabled();
  await go.click();
  await result(page, "Slot 06 written — verified");
  await expect(dlg(page)).toContainText(/Backup: \d{8}-\d{6}-\d{6}-web/);
  await expect(rowName(page, 5)).toHaveText("Renamed Five");
  await button(dlg(page), "Restore previous contents").click();
  await expect(dlg(page)).toContainText("Review");
  await button(dlg(page), "Write to slot 06").click();
  await result(page, "Slot 06 written — verified");
  await done(page);
  expect(await slotHex(page, 5)).toBe(before);
  await expect(rowName(page, 5)).toHaveText("Patch 05");
});

test("before-writes rows: 'Restore previous contents' from the drawer; Delete names what it loses, Cancel keeps it", async ({ page }) => {
  await connected(page);
  const before = await slotHex(page, 5);
  await menu(page, 5, "Erase…");
  await button(dlg(page), "Erase patch 06").click();
  await result(page, "Slot 06 written — verified");
  await done(page);
  await expect(rowName(page, 5)).toHaveText("Empty");
  await page.locator("#btn-backups").click();
  const drawer = page.locator("#backups-drawer");
  const row = drawer.locator(".bk-row", { hasText: "· patch 06" });
  await expect(drawer).toContainText("BEFORE WRITES");
  await button(row, "Delete").click();
  await expect(dlg(page)).toContainText("Restore previous contents for patch 06");
  await button(dlg(page), "Cancel").click();
  await expect(row).toHaveCount(1);
  await button(row, "Restore previous contents").click();
  await button(dlg(page), "Write to slot 06").click();
  await result(page, "Slot 06 written — verified");
  await done(page);
  expect(await slotHex(page, 5)).toBe(before);
});

test("a full restore of two changed slots from a full backup", async ({ page }) => {
  await connected(page);
  await page.locator("#btn-backups").click();
  const drawer = page.locator("#backups-drawer");
  await button(drawer, "Take a full backup").click();
  await expect(drawer.locator(".bk-row").first()).toContainText("100 patches", { timeout: 20000 });
  const want = [await slotHex(page, 3), await slotHex(page, 4)];
  await inPage(page, () => { const s = window.__midi.sim; s.slots[3] = Uint8Array.from(s.slots[1]); s.slots[4] = Uint8Array.from(s.slots[2]); });
  await button(drawer.locator(".bk-row").first(), "Restore…").click();
  await expect(dlg(page)).toContainText("signed by this install");
  await button(dlg(page), "Restore 2 slots").click();
  await result(page, "Restore: verified");
  await done(page);
  expect([await slotHex(page, 3), await slotHex(page, 4)]).toEqual(want);
});

test("a switch-away write: saving the playing patch from the editor", async ({ page }) => {
  await connected(page);
  await page.locator("#main .head").getByRole("button", { name: "Rename" }).click();
  await page.getByLabel("Patch name").fill("Switched");
  await page.getByRole("button", { name: "Save to 01" }).click();
  await expect(dlg(page).locator(".banner")).toContainText("Patch 01 is playing. Sweetspot will switch to patch");
  await button(dlg(page), "Save patch 01").click();
  await result(page, "Slot 01 written — verified");
  await done(page);
  await expect(rowName(page, 0)).toHaveText("Switched");
  expect(await inPage(page, () => window.__midi.sim.current)).toBe(0);  // switched back
});

test("Load .bin from this computer into a slot", async ({ page }) => {
  await connected(page);
  await menu(page, 7, "Load a patch file here…");
  await dlg(page).getByRole("tab", { name: "From this computer" }).click();
  await dlg(page).locator('input[type="file"]').setInputFiles(FIXTURE);
  await expect(dlg(page)).toContainText("slot-27.bin will be checked like any patch file.");
  await expect(dlg(page).getByLabel("Target slot")).toHaveValue("7");
  await button(dlg(page), "Review and write…").click();
  await button(dlg(page), "Write to slot 08").click();
  await result(page, "Slot 08 written — verified");
  await done(page);
  const fixtureHex = readFileSync(FIXTURE).toString("hex");
  expect(await slotHex(page, 7)).toBe(fixtureHex);
});

test("unplugged mid-write: outcome uncertain, the not-found screen, and a reconnect when it returns", async ({ page }) => {
  await connected(page);
  await inPage(page, () => {
    const ctl = window.__midi;
    ctl.sim.before = (raw) => {
      if (raw[4] === 0x45 && raw.length > 100) { ctl.sim.before = null; ctl.unplug(); return "drop"; }
      return undefined;
    };
  });
  await menu(page, 5, "Rename “Patch 05”…");
  await dlg(page).getByRole("textbox").fill("Unplugged");
  await expect(button(dlg(page), "Rename slot 06")).toBeEnabled();
  await button(dlg(page), "Rename slot 06").click();
  await result(page, /Slot 06: outcome uncertain/);
  await done(page);
  await expect(page.locator("#main .state-screen")).toContainText("Plug in the MS-50G+ by USB.");
  await inPage(page, () => window.__midi.replug());
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  const log = await inPage(page, () => window.__midi.log);
  const u = log.indexOf("unplug"), r = log.indexOf("replug");
  expect(log.slice(u + 1, r).filter((x) => x.startsWith("send"))).toEqual([]);   // ADR-B4: nothing while it was gone
  expect(log.slice(r + 1).find((x) => x.startsWith("send"))).toBe("send f07e7f0601f7");  // the reconnect's identity first
});

test("AC16: closing the page mid-write asks first; the next load shows the banner and its actions", async ({ page }) => {
  await connected(page);
  await inPage(page, () => { window.__midi.sim.before = (raw) => (raw[4] === 0x45 && raw.length > 100 ? "drop" : undefined); });  // the upload gets no answer
  await menu(page, 5, "Rename “Patch 05”…");
  await dlg(page).getByRole("textbox").fill("Interrupted");
  await expect(button(dlg(page), "Rename slot 06")).toBeEnabled();
  await button(dlg(page), "Rename slot 06").click();
  await expect.poll(async () => (await sent(page)).some((m) => m.startsWith("f052006e450000"))).toBe(true);
  // beforeunload asks while the job runs
  expect(await page.evaluate(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })).toBe(true);
  page.on("dialog", (d) => d.accept());
  await page.evaluate(() => location.reload());
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  const banner = page.locator("#banners .interrupted");
  await expect(banner).toContainText("A write to patch(es) 06 was interrupted when the page closed; its outcome is uncertain.");
  await expect(banner.getByRole("button")).toHaveText(["Check", "Restore previous contents of patch 06", "Dismiss"]);
  await button(banner, "Check").click();
  await expect(dlg(page)).toContainText("06 “Patch 05”");
  await button(dlg(page), "Close").click();
  await inPage(page, () => { const s = window.__midi.sim; s.slots[5] = Uint8Array.from(s.slots[1]); });  // what the pedal may hold now
  await button(banner, "Restore previous contents of patch 06").click();
  await button(dlg(page), "Write to slot 06").click();
  await result(page, "Slot 06 written — verified");
  await done(page);
  await expect(rowName(page, 5)).toHaveText("Patch 05");
  await button(page.locator("#banners .interrupted"), "Dismiss").click();
  await expect(page.locator("#banners .interrupted")).toHaveCount(0);
  await page.reload();
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  await expect(page.locator("#banners .interrupted")).toHaveCount(0);
});

test.describe("persist() refused", () => {
  test.use({ midi: { persist: false } });
  test("AC10: the drawer warns, and every pre-write dialog says so; writes still go ahead", async ({ page }) => {
    await connected(page);
    await page.locator("#btn-backups").click();
    const drawer = page.locator("#backups-drawer");
    await expect(drawer.locator(".bk-warn")).toContainText("This browser may clear stored backups.");
    await button(drawer, "Close backups").click();
    await menu(page, 5, "Erase…");
    await expect(dlg(page)).toContainText("This browser may clear stored backups.");
    await button(dlg(page), "Erase patch 06").click();
    await result(page, "Slot 06 written — verified");
  });
});

test("Download everything: the line says what is only here, the file brings a deleted backup back, and a file that isn't ours is refused", async ({ page }, info) => {
  await connected(page);
  await menu(page, 5, "Erase…");
  await button(dlg(page), "Erase patch 06").click();
  await result(page, "Slot 06 written — verified");
  await done(page);
  await page.locator("#btn-backups").click();
  const drawer = page.locator("#backups-drawer"), line = drawer.locator(".bk-status"), all = button(drawer, "Download everything");
  await expect(line).toHaveText("1 backup is only in this browser.");
  const [dl] = await Promise.all([page.waitForEvent("download"), all.click()]);
  expect(dl.suggestedFilename()).toMatch(/^sweetspot-everything-\d{8}-\d{6}\.zip$/);
  await expect(page.locator(".toast").last()).toHaveText(`Sent ${dl.suggestedFilename()} to your browser's downloads.`);
  await expect(line).toHaveText("Last downloaded today. No backups are newer.");
  await expect(all).toBeFocused();
  const zip = info.outputPath(dl.suggestedFilename());
  await dl.saveAs(zip);
  await button(drawer.locator(".bk-row"), "Delete").click();
  await button(dlg(page), "Delete").click();
  await expect(drawer).toContainText("No backups in this browser yet.");
  await drawer.locator("#bk-import-file").setInputFiles(zip);
  await expect(drawer.locator(".banner")).toContainText(/^Imported \d{4}-\d\d-\d\d \d\d:\d\d \(1 patch\)\./);
  await expect(drawer.locator(".bk-row")).toHaveCount(1);
  await drawer.locator("#bk-import-file").setInputFiles({ name: "holiday.zip", mimeType: "application/zip", buffer: Buffer.from("PK, but no zip") });
  await expect(drawer.locator(".banner.bad")).toContainText("This zip isn't a Sweetspot backup.");
  await expect(drawer.locator(".bk-row")).toHaveCount(1);
  ownOrigin(page);
});
