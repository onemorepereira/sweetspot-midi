// The first page, help.html, and the top bar: what someone sees who has never been here, and where every stuck screen leads.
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

test.describe("never been here", () => {
  test.use({ midi: { permission: "prompt" } });

  test("says what it is, names no pedal at the top, reports no trouble, and asks for nothing", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#main h1")).toHaveText("Edit your guitar pedal from your browser");
    for (const text of ["Zoom MS-50G+, firmware 1.10 or 1.40", "Line 6 HX One, firmware 3.83", "Chrome on an Android phone", "Use it at your own risk", "Take a full backup", "stay in this browser", "not made or approved by Zoom, Line 6 or Yamaha"]) await expect(page.locator("#main")).toContainText(text);
    await expect(page.locator("#dev-name")).toHaveText("Sweetspot MIDI");
    await expect(page).toHaveTitle("Sweetspot MIDI: edit your Zoom MS-50G+ or Line 6 HX One in the browser");
    await expect(page.locator("#status-led")).toBeHidden();
    await expect(page.locator("#btn-log")).toBeHidden();
    await expect(page.locator("#btn-help")).toBeVisible();
    await expect(page.locator("#btn-backups")).toBeVisible();
    for (const img of await page.locator("#main img").all()) { await img.scrollIntoViewIfNeeded(); await expect.poll(() => img.evaluate((i) => i.naturalWidth)).toBeGreaterThan(0); }
    expect(await inPage(page, () => window.__midi.requests)).toBe(0);
    ownOrigin(page);
  });

  test("by keyboard alone: connect, and the top bar is the pedal's from then on", async ({ page }) => {
    await page.goto("/");
    await button(page, "Connect my pedal").first().focus();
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

  for (const width of [390, 920, 1440]) test(`nothing is cut off at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/");
    await expect(page.locator("#main h1")).toBeVisible();
    expect(await fits(page)).toEqual([0, 0]);
    expect(await barFits(page)).toBe(0);
    await expect(page.locator("#btn-help")).toBeVisible();
    await page.goto("/help.html");
    expect(await fits(page)).toEqual([0, 0]);
  });
});

test("the page's own copy of the first page doesn't flash up before the app has decided what to show", async ({ page }) => {
  await page.route("**/ui/app.js", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator("#welcome")).toBeAttached();
  await expect(page.locator("#welcome")).toBeHidden();
});

test.describe("without JavaScript, as some search engines read it", () => {
  test.use({ javaScriptEnabled: false });
  test("the first page is there, says why it can't connect, and has no dead buttons", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#main h1")).toHaveText("Edit your guitar pedal from your browser");
    await expect(page.locator("#main h1")).toBeVisible();
    await expect(page.locator("#main .no-midi")).toContainText("JavaScript is off");
    for (const b of await page.locator("button").all()) await expect(b).toBeHidden();
    await expect(page.locator("#btn-help")).toBeVisible();
  });
});

test.describe("the HX One", () => {
  test.use({ midi: HX });
  test("unplugged: still named, and leads to its own answer", async ({ page }) => {
    await page.goto("/");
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
    await page.goto("/");
    await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 15000 });
    await expect(page.locator("#status-short")).toHaveText("Connected · firmware 3.83");
    await expect(page.locator("#dev-name")).toHaveText("HX One");
    await expect(page).toHaveTitle("Sweetspot MIDI · HX One");
  });
  test("on a phone the Menu has the firmware and Help", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 15000 });
    await page.locator("#btn-menu").click();
    await expect(page.locator(".menu .hint").first()).toHaveText("HX One · firmware 3.83");
    await opensHelp(page, page.getByRole("menuitem", { name: "Help" }), "");
  });
});

for (const width of [920, 1100, 1280, 1440, 1570]) test.describe(`both pedals, ${width} px`, () => {
  test.use({ midi: { names: ["ZOOM MS Plus Series MIDI 1 32:0"], hx: { name: "HX One MIDI 1 24:0" } } });
  test("the top bar has room for everything", async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/");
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
  test("backups can be imported from the first page", async ({ page }) => {
    await page.goto("/");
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
      await page.goto("/");
      const help = await opensHelp(page, page.locator(`#main .help-link[href$="${anchor}"]`), anchor);
      await expect(help.locator(anchor)).toBeInViewport();
    });
  });
}
