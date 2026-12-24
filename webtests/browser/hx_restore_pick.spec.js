// Restore… from a full backup, "Choose presets…": only the presets ticked are written (docs/hxone spec AC10).
// Each way through the dialog that ends on one ticked preset; the owner's report of 2026-12-21. And U14
// (docs/hxone-ui spec): nothing is chosen beforehand, and the confirmation names what is written.
import { test, expect, inPage, hxStatus, byNumber } from "./walk.js";

test.use({ midi: { names: [], hx: { name: "HX One MIDI 1", current: 114 } } });
const dlg = (page) => page.locator("#dlg");
const drawer = (page) => page.locator("#backups-drawer");
const writes = (page) => inPage(page, () => window.__hx.writes);

async function openRestore(page, before = async () => {}) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("114"), { timeout: 10000 });
  await byNumber(page);
  await before();
  await page.getByRole("button", { name: "Backups" }).click();
  await drawer(page).getByRole("button", { name: "Take a full backup" }).click();
  await expect(drawer(page).locator(".bk-row")).toHaveCount(1, { timeout: 10000 });
  await drawer(page).locator(".bk-row").getByRole("button", { name: "Restore…" }).click();
}
const only127 = async (page) => {
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await expect(dlg(page).locator("p").first()).toHaveText("Restore 127 Spin Cycle to HX One? Your current presets are backed up first.");
  await dlg(page).getByRole("button", { name: "Restore 127 Spin Cycle", exact: true }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 127, checked", { timeout: 10000 });
  expect(await writes(page)).toEqual([127]);
  expect(await inPage(page, () => window.__hx.current)).toBe(114);
};

test("choose presets, tick 127", async ({ page }) => {
  await openRestore(page);
  await dlg(page).getByText("Choose presets…").click();
  await dlg(page).getByText("127 Spin Cycle").click();
  await expect(dlg(page).getByLabel("To slot")).toHaveValue("127");
  await only127(page);
});

test("choose presets, scroll by wheel, wait while the app polls the pedal, tick the box itself", async ({ page }) => {
  await openRestore(page);
  await dlg(page).getByRole("radio", { name: "Choose presets…" }).click();
  await dlg(page).locator(".hx-pick").hover();
  for (let i = 0; i < 60; i++) await page.mouse.wheel(0, 400);
  await page.clock.runFor(15000);
  await dlg(page).getByRole("checkbox", { name: "127 Spin Cycle" }).click();
  await page.clock.runFor(15000);
  await expect(dlg(page).getByRole("radio", { name: "Choose presets…" })).toBeChecked();
  await only127(page);
});

test("choose, back to all, choose again: the ticks count; the settings stay out", async ({ page }) => {
  await openRestore(page);
  await dlg(page).getByText("Choose presets…").click();
  await dlg(page).getByText("127 Spin Cycle").click();
  await dlg(page).getByText("All 128").click();
  await dlg(page).getByText("Choose presets…").click();
  await expect(dlg(page).getByRole("checkbox", { name: "Settings (globals)" })).not.toBeChecked();
  await only127(page);
});

// ---- U14 --------------------------------------------------------------------------------------------------------
const go = (page) => dlg(page).getByRole("button", { name: "Restore…" });
const radio = (page, name) => dlg(page).getByRole("radio", { name });
const tick = (page, name) => dlg(page).getByRole("checkbox", { name }).click();
const says = (page) => dlg(page).locator("p").first();

test("U14: nothing is chosen at first; Restore… waits for a preset or the settings", async ({ page }) => {
  await openRestore(page);
  await expect(radio(page, "All 128")).not.toBeChecked();
  await expect(radio(page, "Choose presets…")).not.toBeChecked();
  await expect(go(page)).toBeDisabled();
  await expect(dlg(page).locator(".hx-pick")).toBeHidden();
  await expect(dlg(page).getByLabel("To slot")).toBeHidden();
  await dlg(page).press("Enter");  // nor does the keyboard get past it
  await expect(go(page)).toBeDisabled();
  await radio(page, "Choose presets…").click();
  await expect(go(page)).toBeDisabled();
  await tick(page, "127 Spin Cycle");
  await expect(go(page)).toBeEnabled();
  await tick(page, "127 Spin Cycle");
  await expect(go(page)).toBeDisabled();
  await tick(page, "Settings (globals)");
  await expect(go(page)).toBeEnabled();
  await tick(page, "Settings (globals)");
  await expect(go(page)).toBeDisabled();
  await radio(page, "All 128").click();
  await expect(go(page)).toBeEnabled();
  await go(page).click();
  await expect(says(page)).toHaveText("Restore all 128 presets to HX One? Your current presets are backed up first.");
  await expect(dlg(page).getByRole("button", { name: "Restore all 128 presets", exact: true })).toBeVisible();
  await expect(dlg(page).locator(".hx-what")).toHaveCount(0);
  await dlg(page).getByRole("button", { name: "Cancel" }).click();
  expect(await writes(page)).toEqual([]);
});

test("U14: three presets are named and only they are written; the settings alone say so", async ({ page }) => {
  await openRestore(page);
  await radio(page, "Choose presets…").click();
  for (const p of ["002 Night Heron", "010 Adriatic Delay", "127 Spin Cycle"]) await tick(page, p);
  await go(page).click();
  await expect(says(page)).toHaveText("Restore 3 presets: 002 Night Heron, 010 Adriatic Delay, 127 Spin Cycle to HX One? Your current presets are backed up first.");
  await expect(dlg(page).locator(".hx-what")).toHaveCount(0);  // named in the text already
  await dlg(page).getByRole("button", { name: "Restore 3 presets: 002 Night Heron, 010 Adriatic Delay, 127 Spin Cycle", exact: true }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 002, 010, 127, checked", { timeout: 10000 });
  expect(await writes(page)).toEqual([2, 10, 127]);
  await drawer(page).locator(".bk-row", { hasText: "from this pedal" }).getByRole("button", { name: "Restore…" }).click();
  await tick(page, "Settings (globals)");
  await go(page).click();
  await expect(says(page)).toHaveText("Restore the settings to HX One? Your current settings are backed up first.");
  await dlg(page).getByRole("button", { name: "Restore the settings", exact: true }).click();
  await expect(page.locator(".bar-job")).toHaveText("Writing settings. The pedal pauses for about 17 s.", { timeout: 10000 });
  await page.clock.runFor(18_000);
  await expect(page.locator(".toast").last()).toHaveText("Restored the settings, checked", { timeout: 10000 });
  expect(await writes(page)).toEqual([2, 10, 127, 128]);
});

test("U14: a count never reads like a preset number: four presets are counted out of the backup's and listed; three with the settings are named", async ({ page }) => {
  await openRestore(page);
  await radio(page, "Choose presets…").click();
  for (const p of ["002 Night Heron", "010 Adriatic Delay", "114 Hot Springs", "127 Spin Cycle"]) await tick(page, p);
  await go(page).click();
  await expect(says(page)).toHaveText("Restore 4 of the 128 presets to HX One? Your current presets are backed up first.");
  await expect(dlg(page).locator(".hx-what div")).toHaveText(["002 Night Heron", "010 Adriatic Delay", "114 Hot Springs", "127 Spin Cycle"]);
  await expect(dlg(page).getByRole("button", { name: "Restore 4 of the 128 presets", exact: true })).toBeVisible();
  await dlg(page).getByRole("button", { name: "Cancel" }).click();
  await drawer(page).locator(".bk-row").getByRole("button", { name: "Restore…" }).click();
  await radio(page, "Choose presets…").click();
  for (const p of ["010 Adriatic Delay", "114 Hot Springs", "127 Spin Cycle", "Settings (globals)"]) await tick(page, p);
  await go(page).click();
  await expect(says(page)).toHaveText("Restore the settings and 3 presets: 010 Adriatic Delay, 114 Hot Springs, 127 Spin Cycle to HX One? Your current presets are backed up first.");
  await expect(dlg(page).getByRole("button", { name: "Restore the settings and 3 presets: 010 Adriatic Delay, 114 Hot Springs, 127 Spin Cycle", exact: true })).toBeVisible();
  await dlg(page).getByRole("button", { name: "Cancel" }).click();
  expect(await writes(page)).toEqual([]);
});

test("U14: To slot is named, and is only for one preset without the settings; a one-preset safety backup needs no choice", async ({ page }) => {
  await openRestore(page);
  await radio(page, "Choose presets…").click();
  await tick(page, "127 Spin Cycle");
  await dlg(page).getByLabel("To slot").selectOption("5");
  await tick(page, "Settings (globals)");
  await expect(dlg(page).getByLabel("To slot")).toBeHidden();
  await go(page).click();
  await expect(dlg(page).getByRole("button", { name: "Restore 127 Spin Cycle and the settings", exact: true })).toBeVisible();
  await dlg(page).getByRole("button", { name: "Cancel" }).click();
  await drawer(page).locator(".bk-row").getByRole("button", { name: "Restore…" }).click();
  await radio(page, "Choose presets…").click();
  await tick(page, "127 Spin Cycle");
  await dlg(page).getByLabel("To slot").selectOption("5");
  await go(page).click();
  await expect(says(page)).toHaveText("Restore 127 Spin Cycle to slot 005? Your current presets are backed up first.");
  await dlg(page).getByRole("button", { name: "Restore 127 Spin Cycle to slot 005", exact: true }).click();
  await expect(page.locator(".toast").last()).toHaveText("Restored 005, checked", { timeout: 10000 });
  expect(await writes(page)).toEqual([5]);
  // the safety backup of 005: Restore…, then the confirmation
  await drawer(page).locator(".bk-row", { hasText: "before saving 005" }).getByRole("button", { name: "Restore…" }).click();
  await expect(radio(page, "All 1 in this backup")).toBeChecked();
  await go(page).click();
  await dlg(page).getByRole("button", { name: "Restore 005 Script Mod Phase", exact: true }).click();
  await expect.poll(() => writes(page), { timeout: 10000 }).toEqual([5, 5]);
});

test("U14: \"All\" with a preset that didn't pass the checks counts and names what is written, and what isn't", async ({ page }) => {
  await openRestore(page, () => inPage(page, () => { const b = window.__hx.presets[5]; new DataView(b.buffer, b.byteOffset).setFloat32(28, NaN, true); }));
  await expect(drawer(page).locator(".bk-row .warn")).toHaveText("Didn't pass Sweetspot's checks: 005 (can't be restored)");
  await radio(page, "All 128").click();
  await go(page).click();
  await expect(says(page)).toHaveText("Restore 127 of the 128 presets (all but 005 Script Mod Phase) to HX One? Your current presets are backed up first.");
  await expect(dlg(page).locator(".hx-what div")).toHaveCount(127);
  await expect(dlg(page).locator("p").nth(1)).toHaveText("Not restored, as they didn't pass the checks: 005 Script Mod Phase.");
  await expect(dlg(page).getByRole("button", { name: "Restore 127 of the 128 presets (all but 005 Script Mod Phase)", exact: true })).toBeVisible();
});

for (const width of [1024, 1440]) {
  test(`U14: at ${width} px the confirmation of a long list fits, its buttons in view`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await openRestore(page);
    await radio(page, "Choose presets…").click();
    for (const c of await dlg(page).locator(".hx-pick input").all()) if ((await c.inputValue()) !== "0") await c.check();
    await tick(page, "Settings (globals)");
    await go(page).click();
    await expect(dlg(page).locator(".hx-what div")).toHaveCount(127);
    await expect(dlg(page).getByRole("button", { name: "Restore 127 of the 128 presets (all but 000 Glow Plug) and the settings", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(dlg(page).getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
    expect(await dlg(page).evaluate((d) => d.scrollWidth <= d.clientWidth && d.scrollHeight <= d.clientHeight)).toBe(true);
  });
}
