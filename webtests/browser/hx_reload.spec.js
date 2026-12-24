// docs/hxone-ui design R35: a write to the pedal's current preset ends by selecting it again, since the pedal
// keeps playing the old FLUX settings until then. On the JS HX One simulator, whose `loaded` is what the pedal plays
// (Firefox and Chromium).
import { test, expect, inPage, hxStatus, byNumber, ctl, more, tab, EXP } from "./walk.js";

test.use({ midi: { names: [], hx: { name: "HX One MIDI 1 24:0", current: 11 } } });

const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"]`);
const name = (page) => page.getByLabel("Preset name");
const bar = (page, label) => page.locator("#bar").getByRole("button", { name: label });
const dlg = (page) => page.locator("#dlg");
const toast = (page) => page.locator(".toast").last();
const onTime = (page) => page.locator('[data-flux="on_ms"]').getByRole("slider");
const pedal = (page) => inPage(page, () => ({ writes: window.__hx.writes, selects: window.__hx.selects, current: window.__hx.current }));
// the pedal plays what is stored in its current slot
const fresh = (page) => inPage(page, () => { const { loaded, presets, current } = window.__hx; return loaded.every((b, i) => b === presets[current][i]); });
const storedMs = (page, n) => inPage(page, (k) => { const b = window.__hx.presets[k]; return new DataView(b.buffer, b.byteOffset).getUint32(428, true); }, n);
// the next select, or state query, after a write gets no answer; the pedal answers again after it
const drop = (page, knob) => inPage(page, (k) => {
  const hx = window.__hx, chunk = hx._chunk.bind(hx);
  hx._chunk = (m) => { const n = hx.writes.length; chunk(m); if (hx.writes.length > n) { hx[k] = true; setTimeout(() => { hx[k] = false; }, 1500); } };
}, knob);

async function connected(page) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("011"), { timeout: 10000 });
  await byNumber(page);
  await expect(name(page)).toHaveValue("Transistor Tape");
  await expect(name(page)).toBeEnabled();
}
async function saveAnyway(page) {
  await bar(page, "Save to 011").click();
  await dlg(page).getByRole("button", { name: "Save anyway" }).click();
}

test("R35: a saved FLUX time is what the pedal plays, twice in a row; the question still comes first", async ({ page }) => {
  await connected(page);
  await tab(page, EXP);
  for (const [i, key] of ["End", "Home"].entries()) {
    await page.getByRole("group", { name: "FLUX on", exact: true }).getByRole("radio", { name: "ms" }).click();
    await onTime(page).press(key);
    await bar(page, "Save to 011").click();
    await expect(dlg(page).locator("h3")).toHaveText("The pedal's current preset");
    expect((await pedal(page)).selects).toHaveLength(i);
    await dlg(page).getByRole("button", { name: "Save anyway" }).click();
    await expect(page.locator(".state")).toHaveText("Saved on the pedal", { timeout: 10000 });
    expect(await storedMs(page, 11)).toBe(key === "End" ? 8000 : 0);
    expect(await fresh(page)).toBe(true);
    expect((await pedal(page)).selects).toHaveLength(i + 1);
  }
  await expect(toast(page)).toHaveText("Saved 011, checked");
  await page.clock.runFor(4500);  // polling goes on, and selects nothing by itself
  await expect(page.locator("#status-text")).toHaveText(hxStatus("011"));
  expect(await pedal(page)).toEqual({ writes: [11, 11], selects: [11, 11], current: 11 });
});

test("R35: a preset picked on the pedal while the save runs stays the pedal's", async ({ page }) => {
  await connected(page);
  await name(page).fill("First");
  await inPage(page, () => { const hx = window.__hx, chunk = hx._chunk.bind(hx); hx._chunk = (m) => { chunk(m); if (hx.writes.length) hx.ownerSelect(30); }; });
  await saveAnyway(page);
  await expect(toast(page)).toHaveText("Saved 011, checked", { timeout: 10000 });
  await expect(page.locator("#status-text")).toHaveText(hxStatus("030"));
  await expect(name(page)).toHaveValue("First");  // the editor stays where it was
  expect(await pedal(page)).toEqual({ writes: [11], selects: [], current: 30 });
});

for (const knob of ["dropSelect", "dropState"]) {
  test(`R35: the reload gets no answer (${knob}): saved all the same, with what to do; an edit made meanwhile survives`, async ({ page }) => {
    await connected(page);
    await name(page).fill("First");
    await drop(page, knob);
    await saveAnyway(page);
    await expect.poll(async () => (await pedal(page)).writes).toEqual([11]);
    await name(page).fill("Second");
    const mix = ctl(page, "Mix");
    await mix.getByRole("slider").press("ArrowUp");
    const typed = await mix.locator(".readout").textContent();
    await expect(toast(page)).toHaveText("Saved 011, checked. Select it on the pedal to hear the change.", { timeout: 15000 });
    await expect(toast(page)).not.toHaveClass(/bad/);
    await expect(dlg(page)).not.toBeVisible();
    await expect(name(page)).toHaveValue("Second");
    await expect(mix.locator(".readout")).toHaveText(typed);
    await expect(row(page, 11).locator(".hx-dirty")).toHaveCount(1);
    // the edit is on top of what was saved, so saving it asks only about the current preset, and reloads it
    await saveAnyway(page);
    await expect(page.locator(".state")).toHaveText("Saved on the pedal", { timeout: 15000 });
    expect((await pedal(page)).writes).toEqual([11, 11]);
  });
}

test("R35: Copy, Swap, a model change and a restore reload it too, and say so when they can't", async ({ page }) => {
  await connected(page);
  const anyway = () => dlg(page).getByRole("button", { name: "Write anyway" }).click();
  await more(page, "Swap…");
  await dlg(page).getByLabel("Swap with slot").selectOption("20");
  await dlg(page).getByRole("button", { name: "Swap", exact: true }).click();
  await anyway();
  await expect(toast(page)).toHaveText("Wrote 011, 020, checked.", { timeout: 10000 });
  expect((await pedal(page)).selects).toEqual([11]);
  expect(await fresh(page)).toBe(true);
  await row(page, 12).locator(".play").click();
  await expect(name(page)).toHaveValue("Dynamic Bloom");
  await more(page, "Copy to…");
  await dlg(page).getByLabel("Copy to slot").selectOption("11");
  await dlg(page).getByRole("button", { name: "Copy", exact: true }).click();
  await anyway();
  await expect(toast(page)).toHaveText("Wrote 011, checked.", { timeout: 10000 });
  expect((await pedal(page)).selects).toEqual([11, 11]);
  expect(await fresh(page)).toBe(true);
  await row(page, 11).locator(".play").click();
  await expect(name(page)).toHaveValue("Dynamic Bloom");
  await drop(page, "dropSelect");
  await page.getByRole("button", { name: "Change model" }).click();
  await page.getByLabel("Search models").fill("Cosmos Echo");
  await page.keyboard.press("Enter");
  await dlg(page).getByRole("button", { name: "Change model" }).click();
  await anyway();
  await expect(toast(page)).toHaveText("Changed 011 to Cosmos Echo, checked. Select it on the pedal to hear the change.", { timeout: 15000 });
  await expect(page.locator(".silk")).toHaveText("Cosmos Echo");
  // the safety backup before the swap: 011 and 020 as they were
  await page.getByRole("button", { name: "Backups" }).click();
  const swapped = page.locator("#backups-drawer .bk-row", { hasText: "before writing 011, 020" });
  await swapped.getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByText("All 2 in this backup").click();
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await expect(dlg(page).locator(".hx-what")).toHaveCount(0);  // the text names them (U14)
  await dlg(page).getByRole("button", { name: "Restore 2 presets: 011 Transistor Tape, 020 Arbitrator Fuzz", exact: true }).click();
  await anyway();
  await expect(toast(page)).toHaveText("Restored 011, 020, checked. Select 011 on the pedal to hear the change.", { timeout: 15000 });
});

test("R35: a later preset of the job fails: the failure is shown, with the written preset to select", async ({ page }) => {
  await connected(page);
  await inPage(page, () => { window.__hx.dropAck = 20; });
  await more(page, "Swap…");
  await dlg(page).getByLabel("Swap with slot").selectOption("20");
  await dlg(page).getByRole("button", { name: "Swap", exact: true }).click();
  await dlg(page).getByRole("button", { name: "Write anyway" }).click();
  await expect(dlg(page).locator(".result .head")).toHaveText("020: the write didn't finish", { timeout: 15000 });
  await expect(dlg(page).locator(".result .body2").nth(2)).toHaveText("Select 011 on the pedal to hear the change.");
  expect((await pedal(page)).selects).toEqual([]);
});
