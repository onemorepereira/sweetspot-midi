// docs/hxone spec AC16 (learn models; design ADR-H8): a pair learned from a preset named after a model,
// a pair named by hand (checked against a preset that uses it), the Learned models list, export and import, and
// the pairs kept in this browser across reloads.
import { readFileSync } from "node:fs";
import { test, expect, unseeded, hxStatus, byNumber } from "./walk.js";

test.use({ midi: { names: [], hx: { name: "HX One MIDI 1", names: { 66: "Ping Pong" } } } });
const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"] .play`);

async function connected(page) {
  await unseeded(page);  // presets 060, 066 and 126 with their pairs unknown, as before they were seeded
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 10000 });
  await byNumber(page);
}

test("AC16: learned on read, named by hand (types checked), listed, exported, imported, and kept", async ({ page }) => {
  await connected(page);
  const drawer = page.locator("#settings-drawer");
  await page.locator("#btn-settings").click();
  await expect(drawer.locator(".hx-learned")).toHaveText("No models learned yet. Sweetspot learns a model when it reads a preset named after it.");
  await drawer.press("Escape");
  // a preset named after a model, with an unknown pair: learned when it is read
  await row(page, 66).click();
  await expect(page.locator(".hx-editor .silk")).toHaveText("Ping Pong");
  // an unknown pair, named by hand: a wrong model is refused (its types differ), the right one is taken
  await row(page, 60).click();
  await expect(page.getByLabel("Preset name")).toHaveValue("Candy Stripe");
  await page.getByRole("button", { name: "Name this model…" }).click();
  const dlg = page.locator("#dlg");
  await expect(dlg.getByLabel("First id")).toHaveValue("1355");
  await expect(dlg.getByLabel("Second id")).toHaveValue("457");
  await dlg.getByLabel("Model").selectOption("Kinky Boost");
  await dlg.getByRole("button", { name: "Name it" }).click();
  await expect(dlg.locator(".warn")).toHaveText("the preset's parameter types don't match 'Kinky Boost'");
  await dlg.getByLabel("Model").selectOption("Barberpole");
  await dlg.getByRole("button", { name: "Name it" }).click();
  await expect(dlg).not.toBeVisible();
  await expect(page.locator(".hx-editor .silk")).toHaveText("Barberpole");
  await expect(page.locator(".plate .ctl").getByRole("slider").first()).toBeVisible();
  // listed, and exported as hxone-models.json
  await page.locator("#btn-settings").click();
  await expect(drawer.locator(".hx-learned .bk-line")).toHaveText(["1355/457 → Barberpole", "1781/91 → Ping Pong"]);
  const [dl] = await Promise.all([page.waitForEvent("download"), drawer.getByRole("button", { name: "Export…" }).click()]);
  expect(dl.suggestedFilename()).toBe("hxone-models.json");
  const doc = JSON.parse(readFileSync(await dl.path(), "utf8"));
  expect(doc.v).toBe(1);
  expect(doc.pairs).toEqual({ "1355/457": "Barberpole", "1781/91": "Ping Pong" });
  // kept in this browser: a reload still knows them
  await page.reload();
  await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 10000 });
  await page.locator("#btn-settings").click();
  await expect(drawer.locator(".hx-learned .bk-line")).toHaveCount(2);
  // a crafted import: the bad entries are skipped with their reasons, the good one is added
  const crafted = { v: 1, pairs: { "2459/452": "V Tron", "1/2": "No Such Model", "x/y": "Vital Dist", "1355/457": "Barberpole" } };
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), drawer.getByRole("button", { name: "Import…" }).click()]);
  await chooser.setFiles({ name: "hxone-models.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(crafted)) });
  await expect(page.locator("#dlg h3")).toHaveText("Learned models imported");
  await expect(page.locator("#dlg p").first()).toHaveText("Skipped 3:");
  await page.locator("#dlg").getByRole("button", { name: "Close" }).click();
  await expect(drawer.locator(".hx-learned .bk-line")).toHaveText(["1355/457 → Barberpole", "1781/91 → Ping Pong", "2459/452 → V Tron"]);
});
