// docs/ux AC21-AC23, ADR-X7: the stage view on both pedals.
import { test, expect, connected, hxStatus, inPage, press, button } from "./walk.js";

const HX = { names: [], hx: { name: "HX One MIDI 1 24:0", current: 10 } };
const big = (page) => page.locator(".stage-now .name");

test("Zoom: a name to read from a distance, keys and buttons to move, the effects as switches, and no knob", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await connected(page);
  await page.locator("#btn-stage").click();
  const stage = page.locator("#stage");
  await expect(big(page)).toHaveText("Patch 00");
  expect(await big(page).evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(72);
  await expect(stage.getByRole("slider")).toHaveCount(0);
  await expect(button(stage, "Previous")).toBeDisabled();
  await button(stage, "Next: Patch 01").click();
  await expect.poll(() => inPage(page, () => window.__midi.sim.current)).toBe(1);
  await page.keyboard.press("PageDown");
  await expect(big(page)).toHaveText("Patch 02");
  const read = page.locator("#main .head .num");  // the patch the pedal is known to play; the view shows the one asked for at once
  await expect(read).toHaveText("03");
  await page.keyboard.press("ArrowLeft");
  await expect(big(page)).toHaveText("Patch 01");
  await expect(stage.getByRole("heading")).toHaveText("02 Patch 01");
  // 1 to 6 switch the effects, of the patch that plays: nothing is taken while the pedal changes over
  await expect(read).toHaveText("02");
  await expect(page.locator("#bar .state")).not.toHaveText("Switching…");
  const tile = page.locator(".stage-tiles button").first(), was = await tile.getAttribute("aria-pressed");
  await page.keyboard.press("1");
  await expect(tile).toHaveAttribute("aria-pressed", was === "true" ? "false" : "true");
  await expect.poll(async () => (await inPage(page, () => window.__midi.received)).some((m) => /^f052006e6420000000/.test(m))).toBe(true);
  // the pedal's own footswitch moves it too
  await inPage(page, () => window.__midi.sim._select(7));
  await expect(big(page)).toHaveText("Patch 07");
  await expect(page.locator('.stage-set [aria-current="true"]')).toHaveText("08 Patch 07");
  await page.keyboard.press("Escape");
  await expect(stage).toHaveCount(0);
  await expect(page.locator("#btn-stage")).toBeFocused();
  await expect(page.locator("#main .head .num")).toHaveText("08");
});

test("a patch isn't changed from the stage view while the pedal is being written, and it says so", async ({ page }) => {
  await connected(page);
  await inPage(page, () => { const s = window.__midi.sim, r = s.receive.bind(s); s.receive = (raw) => { setTimeout(() => r(raw), 60); }; });
  await page.locator("#main .head-more").click();
  await page.getByRole("menuitem", { name: "Back up the whole pedal" }).click();
  await page.locator("#btn-stage").click();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".toast").last()).toHaveText("The pedal is busy. Try again when it's done.");
  await expect(big(page)).toHaveText("Patch 00");
  expect(await inPage(page, () => window.__midi.sim.current)).toBe(0);
});

test("unplugged on stage: it says so in the view, and goes on when the pedal is back", async ({ page }) => {
  await connected(page);
  await page.locator("#btn-stage").click();
  await inPage(page, () => window.__midi.unplug());
  await expect(big(page)).toHaveText("Pedal not found");
  await inPage(page, () => window.__midi.replug());
  await expect(big(page)).toHaveText("Patch 00", { timeout: 15000 });
  await page.keyboard.press("ArrowRight");
  await expect(big(page)).toHaveText("Patch 01");
  await inPage(page, () => window.__midi.unplug());
  await expect(big(page)).toHaveText("Pedal not found");
  await button(page.locator("#stage"), "Leave stage view Esc").click();
  await expect(page.locator(".state-screen h2")).toHaveText("Pedal not found");
});

const slow = (page, ms) => inPage(page, (d) => { const s = window.__midi.sim, r = s.receive.bind(s); s.receive = (raw) => { setTimeout(() => r(raw), d); }; }, ms);

test("slow answers: next and a quick previous ends where it started; so do two quick clicks in the list", async ({ page }) => {
  await connected(page);
  await slow(page, 60);
  await page.locator('.row[data-slot="6"] .play').click();
  await page.locator('.row[data-slot="0"] .play').click();
  await expect.poll(() => inPage(page, () => window.__midi.received.filter((m) => /^c0/.test(m)).length), { timeout: 10000 }).toBe(2);
  await expect(page.locator("#main .head .num")).toHaveText("01");
  await expect(page.locator("#bar .state")).not.toHaveText("Switching…", { timeout: 10000 });
  await expect.poll(() => inPage(page, () => window.__midi.sim.current)).toBe(0);
  await page.locator("#btn-stage").click();
  await expect(big(page)).toHaveText("Patch 00");
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(100);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => inPage(page, () => window.__midi.received.filter((m) => /^c0/.test(m)).length), { timeout: 10000 }).toBe(4);
  await expect(big(page)).toHaveText("Patch 00");
  await expect.poll(() => inPage(page, () => window.__midi.sim.current)).toBe(0);
});

test("no press is lost while the view is drawn again under it", async ({ page }) => {
  await connected(page);
  await slow(page, 15);
  await page.locator("#btn-stage").click();
  const at = await page.locator('[data-f="next"]').boundingBox();
  for (let i = 0; i < 6; i++) {
    await page.mouse.move(at.x + 40, at.y + 30);
    await page.mouse.down();
    await page.waitForTimeout(90);
    await page.mouse.up();
    await page.waitForTimeout(80);
  }
  await expect(big(page)).toHaveText("Patch 06", { timeout: 10000 });
  await expect.poll(() => inPage(page, () => window.__midi.sim.current), { timeout: 10000 }).toBe(6);
});

test("a switch held while the pedal changes patch does nothing to the new one", async ({ page }) => {
  await connected(page);
  await page.locator('.row[data-slot="1"] .play').click();
  await expect(page.locator("#main .head .num")).toHaveText("02");
  await expect(page.locator("#bar .state")).not.toHaveText("Switching…");
  await page.locator("#btn-stage").click();
  const at = await page.locator(".stage-tiles button").nth(1).boundingBox();
  await page.mouse.move(at.x + 20, at.y + 20);
  await page.mouse.down();
  await inPage(page, () => window.__midi.sim._select(2));
  await page.waitForTimeout(600);
  await page.mouse.up();
  await expect(big(page)).toHaveText("Patch 02");
  await page.waitForTimeout(300);
  expect(await inPage(page, () => window.__midi.sim.buffer)).toBeNull();
});

test("a small window: the view opens at its top, and a message doesn't cover the switches", async ({ page }) => {
  await connected(page);
  await page.locator('.row[data-slot="42"] .play').click();
  await expect(page.locator("#main .head .num")).toHaveText("43");
  await expect(page.locator("#bar .state")).not.toHaveText("Switching…");
  await page.setViewportSize({ width: 683, height: 384 });
  await press(page, "Stage view");
  await expect(big(page)).toHaveText("Patch 42");
  expect(await page.locator("#stage").evaluate((e) => e.scrollTop)).toBe(0);
  await expect(page.locator('.stage-set [aria-current="true"]')).toBeInViewport();
  await page.keyboard.press("Escape");  // full screen can't be resized
  await expect(page.locator("#stage")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.locator("#btn-stage").click();
  await expect(big(page)).toHaveText("Patch 42");
  await page.keyboard.press("1");
  await expect(page.locator(".toast").last()).toBeVisible();
  const toast = await page.locator(".toast").last().boundingBox(), tiles = await page.locator(".stage-tiles").boundingBox();
  expect(toast.y + toast.height).toBeLessThan(tiles.y);
});

test("full screen and staying awake: asked for, given back, also when granted too late", async ({ page }) => {
  await page.addInitScript(() => {
    window.__log = [];
    let full = null, grant = null, awake = null;
    Object.defineProperty(document, "fullscreenElement", { get: () => full });
    Element.prototype.requestFullscreen = function f() { return new Promise((r) => { grant = () => { full = this; window.__log.push("full"); r(); }; }); };
    Document.prototype.exitFullscreen = async () => { full = null; window.__log.push("exit"); };
    Object.defineProperty(navigator, "wakeLock", { value: { request: async () => { await new Promise((r) => { awake = r; }); window.__log.push("awake"); return { release: async () => { window.__log.push("sleep"); } }; } } });
    window.__grant = () => { grant(); setTimeout(() => awake(), 0); };
  });
  await connected(page);
  await page.locator("#btn-stage").click();
  await expect(page.locator("#stage")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.__grant());
  await expect.poll(() => page.evaluate(() => window.__log)).toEqual(["full", "exit", "awake", "sleep"]);
});

test.describe("HX One", () => {
  test.use({ midi: HX });
  test("next preset selects it; the switches only send, and don't claim a state the pedal doesn't report", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 15000 });
    await page.locator("#btn-stage").click();
    await expect(big(page)).toHaveText("Adriatic Delay");
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => inPage(page, () => window.__hx.selects)).toEqual([11]);
    await expect(big(page)).toHaveText("Transistor Tape");
    await expect(page.locator(".stage-tiles button")).toHaveText(["On/Off", "Bypass", "FLUX", "Tap"]);
    await expect(page.locator(".stage-tiles [aria-pressed]")).toHaveCount(0);
    for (const k of ["1", "3", "4"]) await page.keyboard.press(k);
    await expect.poll(() => inPage(page, () => window.__hx.ccs.map((c) => c[0]))).toEqual([1, 2, 93]);
    await page.keyboard.press("Escape");
    await expect(page.locator("#main .head .num")).toHaveText("011");
  });

  test("it stops answering on stage: the view says so", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 15000 });
    await page.locator("#btn-stage").click();
    await expect(big(page)).toHaveText("Adriatic Delay");
    await inPage(page, () => { window.__hx.silent = true; });
    await expect(big(page)).toHaveText("HX One stopped answering", { timeout: 40000 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Reconnect" })).toBeVisible();
  });
});
