// docs/hxone spec AC13 (view a preset), AC14 (edit and save), AC15 (change model), AC17 (Expression/FLUX), AC5
// (names as text): the HX One UI, layout A (docs/hxone-ui),
// on the JS HX One simulator behind the fake Web MIDI layer, on page.clock (Firefox and Chromium).
import { readFileSync } from "node:fs";
import { test, expect, inPage, unseeded, hxStatus, byNumber, tab, EXP } from "./walk.js";

const HX = { names: [], hx: { name: "HX One MIDI 1 24:0", current: 127, names: { 3: "Bad\u0001Name" } } };
test.use({ midi: HX });

async function connected(page) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("127"), { timeout: 10000 });
  await byNumber(page);
}
const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"]`);

test("AC13: a preset with metadata: model, pages of three, names, values and units; the model is a picker", async ({ page }) => {
  await connected(page);
  await expect(page.locator("#rows .row")).toHaveCount(128);
  await expect(row(page, 127).locator(".hx-cur")).toHaveText("●");
  const ed = page.locator(".hx-editor");
  await expect(ed.getByLabel("Preset name")).toHaveValue("Spin Cycle");
  await expect(ed.locator(".silk")).toHaveText("Spin Cycle");
  await expect(ed.getByRole("button", { name: "Change model" })).toBeEnabled();  // model change is verified (spike S1)
  await expect(ed.getByRole("tab")).toHaveText(["Controls", "Expression and FLUX"]);
  const params = ed.locator(".plate .ctl[data-param]");
  await expect(params.locator(".ctl-label")).toHaveText(["Speed", "Frequency", "Q", "Volume sensitivityExp", "Mix", "Level", "Sync", "Tempo sync"]);
  await expect(params.nth(0).locator(".readout")).toHaveText("0.40 Hz");
  await expect(params.nth(1).locator(".readout")).toHaveText("50%");
  await expect(params.nth(5).locator(".readout")).toHaveText("0.0 dB");
  await expect(params.nth(6).locator(".list-value")).toHaveText("1/1");  // a labelled int: its label
  await expect(params.nth(7).getByRole("radio", { checked: true })).toHaveText("Off");
  await expect(ed.locator(".hx-xp-row .hx-pn")).toHaveText(["Volume sensitivity"]);
});

test("AC13: a model without metadata shows Param 1…n raw, read-only, with Name this model…", async ({ page }) => {
  await unseeded(page);  // 060's pair unknown, as before it was seeded (docs/hxone-ui R33)
  await connected(page);
  await row(page, 60).locator(".play").click();
  const ed = page.locator(".hx-editor");
  await expect(ed.getByLabel("Preset name")).toHaveValue("Candy Stripe");
  await expect(ed.locator(".silk-sub")).toHaveText("Model not in Sweetspot's data (id 1355/457). Parameters shown by position, read-only.");
  await expect(ed.getByRole("button", { name: "Name this model…" })).toBeVisible();
  await expect(ed.locator(".plate .ctl[data-param] .ctl-label")).toHaveText(["Param 1", "Param 2", "Param 3", "Param 4", "Param 5", "Param 6", "Param 7"]);
  await expect(ed.locator(".plate .ctl[data-param] :is(input, button, [role=slider])")).toHaveCount(0);  // the FLUX ramps: hx_flux.spec.js
  await expect(ed.getByLabel("Preset name")).toBeDisabled();
});

test("AC5: names are text; bytes outside 0x20-0x7E show as ?", async ({ page }) => {
  await connected(page);
  await expect(row(page, 3).locator(".nm")).toHaveText("Bad?Name");
  await expect(row(page, 15).locator(".nm")).toHaveText("UK Wah 846");
});

test("AC14: edit a value and the name, ✎ until saved, Save is a safe write: backup, write, check", async ({ page }) => {
  await connected(page);
  await row(page, 15).locator(".play").click();
  const ed = page.locator(".hx-editor");
  await expect(ed.getByLabel("Preset name")).toHaveValue("UK Wah 846");
  const save = page.getByRole("button", { name: "Save to 015" });
  await expect(save).toBeDisabled();
  await ed.getByLabel("Preset name").fill("My Wah");
  const slider = ed.locator(".plate .ctl").first().getByRole("slider");
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect(row(page, 15).locator(".hx-dirty")).toHaveText("✎");
  await expect(save).toBeEnabled();
  await save.click();
  // the current preset is 127, so no question; the write is backed up, written and read back
  await expect(page.locator(".toast")).toHaveText("Saved 015, checked", { timeout: 10000 });
  await expect(row(page, 15).locator(".nm")).toHaveText("My Wah");
  await expect(row(page, 15).locator(".hx-dirty")).toHaveCount(0);
  const written = await inPage(page, () => ({ writes: window.__hx.writes, name: String.fromCharCode(...window.__hx.presets[15].subarray(1412, 1418)) }));
  expect(written).toEqual({ writes: [15], name: "My Wah" });
  await page.getByRole("button", { name: "Backups" }).click();
  await expect(page.locator("#backups-drawer .bk-row .bk-line").first()).toHaveText(/^HX One · before saving 015 · \d{4}-\d\d-\d\d \d\d:\d\d$/);
});

test("AC9: saving the pedal's current preset asks first, even right after an edit on the pedal the app can't see", async ({ page }) => {
  await connected(page);
  await inPage(page, () => window.__hx.ownerEdit());
  await page.clock.runFor(3000);
  await expect(page.locator("#status-text")).toHaveText(hxStatus("127"));  // no "edited on pedal" marker (AC4, amended)
  const ed = page.locator(".hx-editor");
  await ed.getByLabel("Preset name").fill("Spun");
  await page.getByRole("button", { name: "Save to 127" }).click();
  const dlg = page.locator("#dlg");
  await expect(dlg.locator("h3")).toHaveText("The pedal's current preset");
  await expect(dlg.locator("p")).toHaveText("Preset 127 is the pedal's current preset, and Sweetspot can't tell whether it has unsaved edits (the pedal doesn't report them). Writing it discards any.");
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
  await dlg.getByRole("button", { name: "Save anyway" }).click();
  await expect(page.locator(".toast")).toHaveText("Saved 127, checked", { timeout: 10000 });
  expect(await inPage(page, () => window.__hx.writes)).toEqual([127]);
});

test("AC17: Expression/FLUX: assign with Min and Max, unassign, and Save writes values, name and expression in one safe write", async ({ page }) => {
  await connected(page);
  const ed = page.locator(".hx-editor");
  await expect(ed.getByLabel("Preset name")).toHaveValue("Spin Cycle");
  const xp = ed.locator(".xp-assign");
  await tab(page, EXP);
  // the stored assignment: Volume Sensitivity 70 % → 0 % (Min above Max: the sweep is reversed)
  const vol = xp.locator('.hx-xp-row[data-param="3"]');
  await expect(vol.locator(".hx-pn")).toHaveText("Volume sensitivity");
  await expect(ed.locator('.plate .ctl[data-param="3"] .exp-tag')).toHaveText("Exp");  // assigned: the control's badge
  await expect(vol.getByLabel("Volume sensitivity Min")).toHaveValue("70%");
  await expect(vol.getByLabel("Volume sensitivity Max")).toHaveValue("0%");
  // the Assign… list: number parameters not yet assigned (no switch)
  await ed.locator(".xp-add").click();
  await expect(page.getByRole("menuitem")).toHaveText(["Speed", "Frequency", "Q", "Mix", "Level", "Sync"]);
  await page.getByRole("menuitem", { name: "Speed" }).click();
  const speed = xp.locator('.hx-xp-row[data-param="0"]');
  await expect(speed.getByLabel("Speed Min")).toHaveValue("0.00 Hz");
  await expect(speed.getByLabel("Speed Max")).toHaveValue("15.0 Hz");
  const typed = async (label, text) => { const i = speed.getByLabel(label); await i.fill(text); await i.blur(); };
  await typed("Speed Min", "0.5");
  await typed("Speed Max", "5");
  await expect(speed.getByLabel("Speed Min")).toHaveValue("0.50 Hz");
  await expect(speed.getByLabel("Speed Max")).toHaveValue("5.00 Hz");
  await expect(speed).toHaveClass(/changed/);
  // out of range: refused, the value stays
  await typed("Speed Max", "99");
  await expect(speed.getByRole("alert")).toHaveText("Speed Max must be 0.00 Hz to 15.0 Hz.");
  await page.getByRole("button", { name: "Save to 127" }).click();  // held up: nothing is written
  await expect(speed.getByLabel("Speed Max")).toBeFocused();
  await expect(speed.getByLabel("Speed Max")).toHaveValue("99");
  await page.keyboard.press("Escape");
  await expect(speed.getByLabel("Speed Max")).toHaveValue("5.00 Hz");
  await expect(speed.locator(".ctl-error")).toHaveText("");
  await vol.getByRole("button", { name: "Unassign" }).click();
  await expect(xp.locator(".hx-xp-row .hx-pn")).toHaveText(["Speed"]);
  await expect(row(page, 127).locator(".hx-dirty")).toHaveText("✎");
  await ed.getByLabel("Preset name").fill("Spin Swell");
  await page.getByRole("button", { name: "Save to 127" }).click();
  // 127 is the pedal's current preset and its unsaved flag is unknown: asked first (AC9)
  await page.locator("#dlg").getByRole("button", { name: "Save anyway" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Saved 127, checked", { timeout: 10000 });
  const got = await inPage(page, () => {
    const b = window.__hx.presets[127], dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const e = (k) => [dv.getUint32(512 + 20 * k, true), dv.getUint32(516 + 20 * k, true), dv.getFloat32(520 + 20 * k, true), dv.getUint32(524 + 20 * k, true), dv.getFloat32(528 + 20 * k, true)];
    return { writes: window.__hx.writes, speed: e(0), vol: e(3), name: String.fromCharCode(...b.subarray(1412, 1422)) };
  });
  expect(got).toEqual({ writes: [127], speed: [1, 3, 0.5, 3, 5], vol: [0, 3, 0, 3, 1], name: "Spin Swell" });
  // read back from the pedal: the new assignment shows, the draft is gone
  await expect(ed.locator(".hx-xp-row .hx-pn")).toHaveText(["Speed"]);
  await expect(ed.locator('.hx-xp-row[data-param="0"]').getByLabel("Speed Min")).toHaveValue("0.50 Hz");
  await expect(row(page, 127).locator(".hx-dirty")).toHaveCount(0);
});

test("AC17: a switch's assignment shows as stored, read-only; a model without metadata shows assignments by position", async ({ page }) => {
  await unseeded(page);  // 002's pair unknown, as before it was seeded (docs/hxone-ui R33)
  await connected(page);
  await row(page, 61).locator(".play").click();  // Dimension: four switches, all assigned
  const ed = page.locator(".hx-editor");
  await expect(ed.getByLabel("Preset name")).toHaveValue("Dimension");
  await expect(ed.locator(".hx-xp-row .hx-pn")).toHaveText(["Switch 1", "Switch 2", "Switch 3", "Switch 4"]);
  await expect(ed.locator('.hx-xp-row[data-param="0"] .hx-pv')).toHaveText(["ON", "OFF"]);  // the switch's own labels, as on its control
  await expect(ed.locator(".hx-xp-row input, .hx-xp-row button")).toHaveCount(0);
  await row(page, 2).locator(".play").click();  // Night Heron: no metadata
  await expect(ed.getByLabel("Preset name")).toHaveValue("Night Heron");
  await expect(ed.locator(".hx-xp-row .hx-pn")).toHaveText(["Param 1", "Param 2", "Param 3"]);
  await expect(ed.locator('.hx-xp-row[data-param="0"] .hx-pv')).toHaveText(["0.3", "0.9"]);
  await expect(ed.locator(".xp-add, .hx-xp-row input")).toHaveCount(0);
});

test("AC15: change model: the picker lists models with metadata and a pair, asks, and writes the pedal's body", async ({ page }) => {
  await connected(page);
  await row(page, 111).locator(".play").click();
  const ed = page.locator(".hx-editor");
  await expect(ed.getByLabel("Preset name")).toHaveValue("Ampeg Liquifier");
  const model = ed.locator(".silk");
  await expect(model).toHaveText("Ampeg Liquifier");
  // the model browser: every model with metadata and a known id pair, by category (its own walkthrough: hx_ui.spec.js)
  const mb = page.locator("#model-browser");
  const use = async (name) => {
    await ed.getByRole("button", { name: "Change model" }).click();
    await mb.getByLabel("Search models").fill(name);
    await mb.getByRole("button", { name: `Use ${name}` }).click();
  };
  await ed.getByRole("button", { name: "Change model" }).click();
  await mb.getByLabel("Search models").fill("Kinky Comp");  // metadata, but no known id pair
  await expect(mb.getByRole("option")).toHaveCount(0);
  await mb.getByRole("button", { name: "Close" }).click();
  // asked first; Cancel writes nothing and keeps the model
  await use("Trinity Chorus");
  const dlg = page.locator("#dlg");
  await expect(dlg.locator("p").first()).toHaveText("Change 111 to Trinity Chorus? Its parameters and FLUX settings go to their defaults; the name is kept.");
  await dlg.getByRole("button", { name: "Cancel" }).click();
  await expect(model).toHaveText("Ampeg Liquifier");
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
  // a draft is dropped by the change, and the dialog says so
  await ed.getByLabel("Preset name").fill("Draft");
  await use("Trinity Chorus");
  await expect(dlg.locator("p").nth(1)).toHaveText("Your unsaved edits to this preset are dropped.");
  await dlg.getByRole("button", { name: "Change model" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Changed 111 to Trinity Chorus, checked", { timeout: 10000 });
  await expect(model).toHaveText("Trinity Chorus");
  await expect(ed.getByLabel("Preset name")).toHaveValue("Ampeg Liquifier");  // the name is kept
  await expect(ed.locator(".plate .ctl[data-param]")).toHaveCount(14);
  await expect(row(page, 111).locator(".hx-dirty")).toHaveCount(0);
  // the written body is the pedal's own change (spike S1, slot 111) but for the name and 1432 (its save view's)
  const got = await inPage(page, () => ({ writes: window.__hx.writes, body: Array.from(window.__hx.presets[111]) }));
  const pedal = readFileSync(new URL("../../tests/fixtures/hxone/model_change/111-after.body", import.meta.url));
  const differ = got.body.map((b, i) => (b !== pedal[i] ? i : -1)).filter((i) => i >= 0);
  expect(got.writes).toEqual([111]);
  expect(differ).toEqual([...Array.from({ length: 15 }, (_, k) => 1412 + k), 1432]);
});
