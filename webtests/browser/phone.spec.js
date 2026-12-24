// The page on a phone (docs/ux/phone.md): real finger events, so Chromium only, as on the phones that can use the site.
import { test, expect, connected, inPage, dlg, button, result, done, CONNECT } from "./walk.js";

test.skip(({ browserName }) => browserName !== "chromium", "touch events come from Chromium's own input");
test.use({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });

// a finger: down at (x, y), through the points, up; hold: how long before it moves
async function finger(page, from, points, { hold = 0, up = true, during } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const at = (x, y) => [{ x, y, id: 1 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(...from) });
  if (hold) await page.waitForTimeout(hold);
  let [x0, y0] = from;
  for (const [x, y] of points) {
    for (let i = 1; i <= 8; i++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(x0 + ((x - x0) * i) / 8, y0 + ((y - y0) * i) / 8) }); await page.waitForTimeout(16); }
    [x0, y0] = [x, y];
  }
  await during?.();
  if (up) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
const middle = async (loc) => { const b = await loc.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
const buzzes = (page) => page.evaluate(() => window.__buzz.splice(0));
const knob = (page, name) => page.locator("#main .ctl").filter({ has: page.locator(".ctl-label", { hasText: name }) }).first();
const now = async (loc) => Number(await loc.locator(".knob").getAttribute("aria-valuenow"));
async function open(page, slot = null) {
  await page.addInitScript(() => { window.__buzz = []; navigator.vibrate = (p) => { window.__buzz.push(p); return true; }; });
  await connected(page);
  const dismiss = page.getByRole("button", { name: "Dismiss" });
  if (await dismiss.isVisible()) await dismiss.tap();
  if (slot === null) return;
  await page.locator("#btn-list").tap();
  await page.locator(`.row[data-slot="${slot}"] .play`).tap();
  await expect(page.locator(".head .num")).toHaveText(String(slot + 1).padStart(2, "0"), CONNECT);
}

test("scrolling with the finger on a knob or a pedal's top scrolls, and changes nothing", async ({ page }) => {
  await open(page, 41);
  const before = await page.locator("#main .knob").evaluateAll((all) => all.map((k) => k.getAttribute("aria-valuenow")));
  const [x, y] = await middle(page.locator("#main .ped").nth(2).locator(".knob").first());
  await finger(page, [x, y], [[x + 5, y - 260]]);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(100);
  await page.waitForTimeout(400);
  const was = await page.evaluate(() => scrollY), top = await middle(page.locator("#main .ped").nth(4).locator(".ped-title"));
  await finger(page, top, [[top[0], top[1] + 120]]);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(was);
  expect(await page.locator("#main .knob").evaluateAll((all) => all.map((k) => k.getAttribute("aria-valuenow")))).toEqual(before);
  await expect(page.locator("#explain")).toHaveCount(0);
  await expect(page.locator("#bar-save")).toBeDisabled();
});

test("sliding sideways turns the knob, shows the value above the finger, and ticks at the end", async ({ page }) => {
  await open(page);
  const k = knob(page, "Tone"), v = await now(k), [x, y] = await middle(k.locator(".knob"));
  await buzzes(page);
  await finger(page, [x, y], [[x + 60, y + 4]], { during: async () => { await expect(k).toHaveClass(/turning/); expect(await k.getAttribute("data-now")).toBe(String(await now(k))); } });
  expect(await now(k)).toBeGreaterThan(v + 10);
  await expect(page.locator("#explain")).toHaveCount(0);  // the end of a slide is no tap
  await finger(page, [x, y], [[x + 240, y]]);
  expect(await now(k)).toBe(100);
  expect(await buzzes(page)).toContain(12);
  await expect(page.locator("#bar-save")).toBeEnabled();
  await expect(async () => {  // Chrome can take a tap soon after a fast slide for the end of a flick: tap again, as one would
    await page.waitForTimeout(350);
    if (await now(k) === 100) await page.locator("#bar-undo").tap();
    await expect.poll(() => now(k), { timeout: 1000 }).toBeLessThan(100);
  }).toPass({ timeout: 10000 });
  expect(await now(k)).toBeGreaterThan(v);  // one slide is one step
});

test("a tap opens the big slider: it moves from where the value is, − and + step, a value can be typed, Back closes it", async ({ page }) => {
  await open(page);
  const k = knob(page, "Tone"), v = await now(k);
  await k.locator(".knob").tap();
  const sheet = page.locator("#explain");
  await expect(sheet.getByRole("heading", { name: "Tone" })).toBeVisible();
  await expect(sheet).toContainText("Dark or bright");
  const [kb, sb] = [await k.boundingBox(), await sheet.boundingBox()];
  expect(kb.y + kb.height).toBeLessThanOrEqual(sb.y + 1);
  const track = sheet.locator(".turn-track"), t = await track.boundingBox();
  await finger(page, [t.x + 4, t.y + 20], []);  // touched at its low end: no jump
  expect(await now(k)).toBe(v);
  await finger(page, [t.x + 20, t.y + 20], [[t.x + 60, t.y + 22]]);
  expect(await now(k)).toBeGreaterThan(v + 5);
  const at = await now(k);
  await page.waitForTimeout(350);
  await sheet.getByRole("button", { name: "Tone up" }).tap();
  await expect.poll(() => now(k)).toBe(at + 1);
  await finger(page, await middle(sheet.getByRole("button", { name: "Tone down" })), [], { hold: 900 });
  expect(await now(k)).toBeLessThan(at - 2);
  await sheet.locator(".turn-value").tap();
  await page.locator(".turn-input").fill("999");
  await page.keyboard.press("Enter");
  await expect(sheet.getByRole("alert")).toContainText("Type a value");
  await page.locator(".turn-input").fill("33");
  await page.keyboard.press("Enter");
  await expect(sheet.locator(".turn-value")).toHaveText("33");
  expect(await now(k)).toBe(33);
  await sheet.getByRole("button", { name: "Back to normal" }).tap();
  await knob(page, "Sustain").locator(".knob").tap();  // another knob: the same sheet
  await expect(sheet.getByRole("heading", { name: "Sustain" })).toBeVisible();
  if (await page.evaluate(() => "CloseWatcher" in window)) await page.keyboard.press("Escape"); else await sheet.locator('[data-f="x"]').tap();
  await expect(sheet).toHaveCount(0);
});

test("a pedal held until it buzzes moves with the finger", async ({ page }) => {
  await open(page, 41);
  const names = () => page.locator("#main .ped-title h2").allTextContents(), before = await names();
  await buzzes(page);
  const from = await middle(page.locator("#main .ped").nth(0).locator(".ped-title")), to = await page.locator("#main .ped").nth(1).boundingBox();
  await finger(page, from, [[from[0], to.y + to.height - 20]], { hold: 550 });
  await expect.poll(names).toEqual([before[1], before[0], ...before.slice(2)]);
  expect(await buzzes(page)).toEqual([12, 12]);
  await page.locator("#main .ped-more").first().tap();
  await expect(page.getByRole("menuitem", { name: "Move down" })).toBeVisible();
});

test("a saved patch buzzes once it is checked, a change of patch when the pedal has it; the screen stays on meanwhile", async ({ page }) => {
  await page.addInitScript(() => { window.__wake = []; Object.defineProperty(navigator, "wakeLock", { value: { request: async () => { window.__wake.push("on"); return { release: async () => { window.__wake.push("off"); } }; } } }); });
  await open(page);
  await buzzes(page);
  await page.getByRole("button", { name: "Next", exact: true }).tap();
  await expect(page.locator(".head .num")).toHaveText("02", CONNECT);
  await expect.poll(() => buzzes(page)).toEqual([45]);
  await page.locator("#main .onoff").first().tap();
  await page.locator("#bar-save").tap();
  await button(dlg(page), "Save patch 02").tap();
  await result(page, /written — verified/);
  expect((await buzzes(page)).at(-1)).toBe(45);
  await expect.poll(() => page.evaluate(() => window.__wake)).toEqual(["on", "off"]);
  await done(page);
});

test("Buzz off in Settings stays off after a reload", async ({ page }) => {
  await open(page);
  const settings = async () => { await page.locator("#btn-menu").tap(); await page.getByRole("menuitem", { name: "Settings" }).tap(); };
  await settings();
  await page.locator('[data-f="buzz:OFF"]').tap();
  await expect(page.locator('[data-f="buzz:OFF"]')).toHaveAttribute("aria-checked", "true");
  await page.waitForTimeout(200);
  await page.reload();
  await expect(page.locator("#main .ped").first()).toBeVisible(CONNECT);
  await buzzes(page);
  await page.locator("#main .onoff").first().tap();
  expect(await buzzes(page)).toEqual([]);
});

// Another app in front: the phone can stop the page's code. The debugger stops it for certain (Page.setWebLifecycleState doesn't,
// headless); the simulated pedal lives in the page and stops too, so this is about our time limits, not the pedal's
test("a save goes on to its end when the page stands still for 8 seconds in the middle", async ({ page }) => {
  await open(page);
  await page.locator("#main .onoff").first().tap();
  await page.locator("#bar-save").tap();
  await button(dlg(page), "Save patch 01").tap();
  await page.evaluate(() => { window.__ticks = 0; setInterval(() => { window.__ticks += 1; }, 100); });
  await page.waitForTimeout(400);
  await expect(dlg(page).locator(".result .head")).toContainText("Saving patch 01");
  const cdp = await page.context().newCDPSession(page), was = await page.evaluate(() => window.__ticks);
  await cdp.send("Debugger.enable");
  const paused = cdp.send("Debugger.pause");
  await new Promise((r) => { setTimeout(r, 8000); });
  await paused;
  await cdp.send("Debugger.resume");
  expect(await page.evaluate(() => window.__ticks) - was).toBeLessThan(20);  // it did stand still
  await result(page, /written — verified/, { timeout: 40_000 });
  expect(await inPage(page, () => window.__midi.sim.writes.length)).toBe(1);
});

for (const [w, h] of [[360, 640], [393, 760], [760, 360]]) {
  test(`${w}x${h}: one row at the top and at the bottom, nothing cut off, targets for a fingertip`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await open(page, 41);
    const m = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const small = [...document.querySelectorAll("header.top button, #bar button, #main .head button, .ped-more, .onoff, .knob")].filter((b) => b.offsetParent)
        .map((b) => [b.id || b.className || b.textContent, b.getBoundingClientRect()]).filter(([, r]) => r.height < 38 || r.width < 38).map(([n]) => n);
      return { top: box("header.top").height, bar: box("#bar").height, barEnd: box("#bar").bottom, wide: document.documentElement.scrollWidth, small };
    });
    expect(m.top).toBeLessThanOrEqual(60);
    expect(m.bar).toBeLessThanOrEqual(62);
    expect(Math.round(m.barEnd)).toBe(h);
    expect(m.wide).toBe(w);
    expect(m.small).toEqual([]);
    await page.locator("#btn-menu").tap();
    await page.getByRole("menuitem", { name: "Stage view" }).tap();
    for (const name of ["previous", "next", "leave"]) {
      const b = await page.locator(`#stage [data-f="${name}"], #stage .stage-step button`).nth(name === "next" ? 1 : 0).boundingBox();
      expect(b.x >= 0 && b.x + b.width <= w && b.y + b.height <= h, name).toBe(true);
    }
    await page.locator('#stage [data-f="leave"]').tap();
    await expect(page.locator("#stage")).toHaveCount(0);
  });
}

test.describe("HX One", () => {
  test.use({ midi: { names: [], hx: { name: "HX One MIDI 1 24:0", current: 10 } } });
  test("the arrows change presets; a tap opens the slider, also for a control without an explanation; the folded buttons are in More", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator(".plate .knob").first()).toBeVisible(CONNECT);
    await expect(page.locator("#status-text")).toHaveText(/The pedal is on 010 [^…]+$/, { timeout: 20_000 });
    await page.getByRole("button", { name: "Next", exact: true }).tap();
    await expect(page.locator(".head .num")).toHaveText("011");
    await expect(page.locator(".plate .knob").first()).toBeVisible(CONNECT);
    const [grid, live] = [await page.locator(".plate .ctl-grid:visible").last().boundingBox(), await page.locator(".play-now").boundingBox()];
    expect(live.y).toBeGreaterThanOrEqual(grid.y + grid.height);
    await page.evaluate(() => scrollTo(0, 99999));
    const [plate, foot] = [await page.locator(".plate").boundingBox(), await page.locator("#bar").boundingBox()];
    const exp = await page.locator(".play-now").boundingBox();
    expect(plate.y + plate.height).toBeGreaterThanOrEqual(exp.y + exp.height);
    expect(Math.round(foot.y + foot.height)).toBe(760);
    const all = page.locator(".plate .ctl:has(.knob):visible"), n = await all.count();
    for (let i = 0; i < n; i++) {
      await all.nth(i).locator(".knob").scrollIntoViewIfNeeded();
      await all.nth(i).locator(".knob").tap();
      await expect(page.locator("#explain h2")).toHaveText((await all.nth(i).locator(".ctl-label").textContent()).replace(/Exp$/, ""));
      await expect(page.locator("#explain .turn-track")).toBeVisible();
      await page.locator('#explain [data-f="x"]').tap();
    }
    await page.locator("#main .head-more").tap();
    for (const name of ["Rename", "Change model", "Explain", "Revert"]) await expect(page.getByRole("menuitem", { name })).toBeVisible();
    await page.getByRole("menuitem", { name: /Favourite/ }).tap();
    await page.locator("#btn-list").tap();
    await page.getByRole("radio", { name: "Favourites" }).or(page.getByRole("tab", { name: "Favourites" })).or(page.getByRole("button", { name: "Favourites" })).first().tap();
    await expect(page.locator(".row")).toHaveCount(1);
  });
});
