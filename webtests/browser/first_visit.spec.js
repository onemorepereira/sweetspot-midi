// The website, the way from it to the editor and back, and the top bar: what someone sees who has never been here, and where every stuck screen leads.
import { test, expect, connected, button, inPage, ownOrigin, hxStatus, STATUS, CONNECT } from "./walk.js";

const fits = (page) => page.evaluate(() => [document.documentElement, document.getElementById("main") ?? document.body].map((n) => n.scrollWidth - n.clientWidth));
const HX = { names: [], hx: { name: "HX One MIDI 1" } };
const barFits = (page) => page.evaluate(() => { const t = document.querySelector("header.top"); return t.scrollWidth - t.clientWidth; });
async function opensHelp(page, link, anchor) {
  const [help] = await Promise.all([page.context().waitForEvent("page"), link.click()]);
  await expect(help).toHaveURL(new RegExp(`/help\\.html${anchor}$`));
  await expect(help.locator("h1")).toHaveText("Help");
  return help;
}

const SITE = ["/", "/zoom-ms-50g-plus.html", "/line-6-hx-one.html", "/help.html"];
const TITLE = "A free editor for the Zoom MS-50G+ and Line 6 HX One";

test.describe("never been here", () => {
  test.use({ midi: { permission: "prompt" } });

  test("the front page says what it is, who it is for and what it doesn't do, and asks for nothing", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("h1")).toHaveText(TITLE);
    for (const text of ["Nothing to install", "own one of these two pedals", "edit other pedals", "update firmware", "Windows or Mac", "hasn't been tried yet", "Use it at your own risk", "Take a full backup", "stay in your browser", "not made or approved by Zoom, Line 6 or Yamaha"]) await expect(page.locator("main")).toContainText(text);
    for (const path of SITE) {
      await page.goto(path);
      for (const img of await page.locator("main img").all()) { await img.scrollIntoViewIfNeeded(); await expect.poll(() => img.evaluate((i) => i.naturalWidth)).toBeGreaterThan(0); }
      ownOrigin(page);
    }
    expect(await inPage(page, () => window.__midi === undefined)).toBe(true);
  });

  test("by keyboard alone: from the front page to a connected pedal", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Connect my pedal" }).first().focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/app\.html$/);
    await expect(page.locator("#main h2")).toHaveText("Connect your pedal");
    await expect(page.locator("#dev-name")).toHaveText("Sweetspot MIDI");
    await expect(page.locator("#status-led")).toBeHidden();
    await expect(page.locator("#btn-log")).toBeHidden();
    for (const id of ["#btn-backups", "#btn-about", "#btn-help"]) await expect(page.locator(id)).toBeVisible();
    await expect(button(page, "Allow MIDI and connect")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#status-text")).toHaveText(STATUS, CONNECT);
    await expect(page.locator("body")).not.toHaveClass(/welcome/);
    await expect(page.locator("#status-short")).toHaveText("Connected · firmware 1.40");
    await expect(page.locator("#btn-log")).toBeVisible();
    await inPage(page, () => window.__midi.unplug());
    await expect(page.locator("#main .state-screen")).toContainText("Plug in the MS-50G+ by USB.");
    await expect(page.locator("#dev-name")).toHaveText("MS-50G+");
    await expect(page).toHaveTitle("Sweetspot MIDI · MS-50G+");
  });

  for (const width of [320, 360, 390, 768, 920, 1440]) test(`nothing is cut off at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    for (const path of SITE) {
      await page.goto(path);
      expect(await fits(page), path).toEqual([0, 0]);
      expect(await barFits(page), path).toBe(0);
      await expect(page.getByRole("link", { name: "Open the editor" })).toBeVisible();
    }
    await page.goto("/app.html");
    await expect(button(page, "Allow MIDI and connect")).toBeVisible();
    expect(await fits(page)).toEqual([0, 0]);
    expect(await barFits(page)).toBe(0);
  });
});

test("About, with a pedal connected: the website opens beside the editor, says what it always says, and nothing is lost", async ({ page, context }) => {
  await connected(page);
  await button(page, "Rename").click();
  await page.getByLabel("Patch name").fill("My draft");
  const [site] = await Promise.all([context.waitForEvent("page"), page.locator("#btn-about").click()]);
  await expect(site.locator("h1")).toHaveText(TITLE);
  await site.reload();
  await expect(site.locator("h1")).toHaveText(TITLE);
  await expect(page.getByLabel("Patch name")).toHaveValue("My draft");
  await expect(page.locator("#status-text")).toHaveText(STATUS);
});

for (const [what, midi] of [["refused", { permission: "denied" }], ["no Web MIDI", { noMidi: true }]]) test.describe(`${what}, on a small phone`, () => {
  test.use({ midi });
  test("nothing is cut off", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 700 });
    await page.goto("/app.html");
    await expect(page.locator("#main .help-link")).toBeVisible();
    expect(await fits(page)).toEqual([0, 0]);
    expect(await barFits(page)).toBe(0);
  });
});

test.describe("without JavaScript, as some search engines read it", () => {
  test.use({ javaScriptEnabled: false });
  test("the website is all there; the editor says why it can't start, and has no dead buttons", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("h1")).toBeVisible();
    await page.goto("/app.html");
    await expect(page.locator("#main .state-screen")).toContainText("JavaScript is off");
    for (const b of await page.locator("button").all()) await expect(b).toBeHidden();
    await expect(page.locator("#btn-help")).toBeVisible();
  });
});

test.describe("the HX One", () => {
  test.use({ midi: HX });
  test("unplugged: still named, and leads to its own answer", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 15000 });
    await inPage(page, () => {
      const { access } = window.__midi;
      for (const ports of [access.inputs, access.outputs]) for (const p of [...ports.values()].filter((x) => x.name.startsWith("HX One"))) {
        p.state = "disconnected"; p.connection = "pending"; ports.delete(p.id); access._fire(p);
      }
    });
    await expect(page.locator("#main .state-screen h2")).toHaveText("HX One disconnected");
    await expect(page.locator("#dev-name")).toHaveText("HX One");
    await opensHelp(page, page.locator("#main .help-link"), "#stopped");
  });
  test("is named, with its firmware, in the bar and the title", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 15000 });
    await expect(page.locator("#status-short")).toHaveText("Connected · firmware 3.83");
    await expect(page.locator("#dev-name")).toHaveText("HX One");
    await expect(page).toHaveTitle("Sweetspot MIDI · HX One");
  });
  test("on a phone the Menu has the firmware and Help", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/app.html");
    await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 15000 });
    await page.locator("#btn-menu").click();
    await expect(page.locator(".menu .hint").first()).toHaveText("HX One · firmware 3.83");
    await expect(page.getByRole("menuitem", { name: "About" })).toBeVisible();
    await opensHelp(page, page.getByRole("menuitem", { name: "Help" }), "");
  });
});

for (const width of [905, 1005, 1100, 1280, 1440, 1645]) test.describe(`both pedals, ${width} px`, () => {
  test.use({ midi: { names: ["ZOOM MS Plus Series MIDI 1 32:0"], hx: { name: "HX One MIDI 1 24:0" } } });
  test("the top bar has room for everything", async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/app.html");
    await expect(page.locator("#dev-name")).toHaveText("Sweetspot MIDI");  // two pedals, none picked
    await expect(page.locator("#btn-device")).toHaveCount(0);
    await button(page.locator(".state-screen"), "ZOOM MS-50G+").click();
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
    await expect(page.locator("#btn-device")).toHaveText("HX One");
    expect(await barFits(page)).toBe(0);
    const short = page.locator("#status");
    expect(await short.evaluate((n) => n.scrollWidth - n.clientWidth)).toBe(0);  // the firmware is there in full
    expect(await page.locator("#status-short").innerText()).toContain("firmware 1.40");
    // the notice about other programs covers nothing in the bar
    const over = await page.evaluate(() => {
      const n = document.querySelector("#notice .notice")?.getBoundingClientRect();
      return n ? [...document.querySelectorAll("header.top > :not(.spacer, .hidden)")].filter((b) => { const r = b.getBoundingClientRect(); return r.width && r.left < n.right && r.right > n.left && r.top < n.bottom && r.bottom > n.top; }).map((b) => b.id) : ["no notice"];
    });
    expect(over).toEqual([]);
  });
});

test.describe("no pedal yet", () => {
  test.use({ midi: { permission: "prompt" } });
  test("backups can be imported before any pedal is connected", async ({ page }) => {
    await page.goto("/app.html");
    await page.locator("#btn-backups").click();
    await expect(button(page.locator("#backups-drawer"), "Import…")).toBeEnabled();
  });
});

test("Help opens in a new tab: the pedal stays connected and a draft stays", async ({ page }) => {
  await connected(page);
  await button(page, "Rename").click();
  await page.getByLabel("Patch name").fill("My draft");
  const help = await opensHelp(page, page.locator("#btn-help"), "");
  await expect(help.locator("#auto-save")).toContainText("MENU, then AUTO SAVE");
  await help.close();
  await expect(page.getByLabel("Patch name")).toHaveValue("My draft");
  await expect(page.locator("#status-text")).toHaveText(STATUS);
});

for (const [what, midi, anchor] of [
  ["refused access", { permission: "denied" }, "#refused"], ["no pedal", { plugged: false }, "#not-found"], ["a pedal in use", { open: "hang" }, "#in-use"]]) {
  test.describe(what, () => {
    test.use({ midi });
    test("leads to its own answer", async ({ page }) => {
      await page.goto("/app.html");
      const help = await opensHelp(page, page.locator(`#main .help-link[href$="${anchor}"]`), anchor);
      await expect(help.locator(anchor)).toBeInViewport();
    });
  });
}
