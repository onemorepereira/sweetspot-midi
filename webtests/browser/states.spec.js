// Spec AC3 (access and pedal states: the text and the single next action of each), AC12 (the second tab and
// the "Close Sweetspot" notice), against the fake Web MIDI layer.
import { test, expect, connected, button, inPage, install, ownOrigin, STATUS, CONNECT } from "./walk.js";

const isFirefox = (browserName) => browserName === "firefox";
const screenText = (page) => page.locator("#main .state-screen");

test.describe("no Web MIDI", () => {
  test.use({ midi: { noMidi: true } });
  test("the editor says so, with no way to connect", async ({ page }) => {
    await page.goto("/app.html");
    await expect(screenText(page)).toContainText("This browser can't talk to MIDI devices. Use Firefox or Chrome on a computer, or Chrome on Android.");
    await expect(page.locator("#main").getByRole("button")).toHaveCount(0);
    await expect(page.locator("#main").getByRole("link", { name: "What is Sweetspot?" })).toHaveAttribute("href", "./");
    await expect(page.locator("#main .help-link")).toHaveAttribute("href", "help.html#browsers");
  });
});

test.describe("permission not yet given", () => {
  test.use({ midi: { permission: "prompt" } });
  test("'Allow MIDI and connect' asks on the click (a user gesture), then connects", async ({ page }) => {
    await page.goto("/app.html");
    const allow = button(page, "Allow MIDI and connect");
    await expect(allow).toBeVisible();
    expect(await inPage(page, () => window.__midi.requests)).toBe(0);  // nothing asked before the click
    await allow.click();
    await expect(page.locator("#status-text")).toHaveText(STATUS, CONNECT);
    expect(await inPage(page, () => window.__midi.lastOptions)).toEqual({ sysex: true });
    ownOrigin(page);
  });
});

test.describe("permission refused", () => {
  test.use({ midi: { permission: "prompt", grant: "refuse" } });
  test("the browser's own steps, and Reload", async ({ page, browserName }) => {
    await page.goto("/app.html");
    await button(page, "Allow MIDI and connect").click();
    const box = screenText(page);
    await expect(box.locator("h2")).toHaveText("MIDI access was refused");
    await expect(box).toContainText(isFirefox(browserName)
      ? "Reload and accept Firefox's add-on prompt; if it doesn't appear, check Add-ons and Themes for this site's permission add-on."
      : "Reload and allow MIDI devices for this site in Chrome's site settings");
    await expect(page.locator("#main").getByRole("button")).toHaveText(["Reload"]);
  });
});

test.describe("permission refused earlier", () => {
  test.use({ midi: { permission: "denied" } });
  test("the editor says so at once, without asking again", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#main h2")).toHaveText("MIDI access was refused");
    expect(await inPage(page, () => window.__midi.requests)).toBe(0);
  });
});

test.describe("no pedal", () => {
  test.use({ midi: { plugged: false } });
  test("the plug-in text and the ports seen; it connects by itself when the pedal appears", async ({ page }) => {
    await page.goto("/app.html");
    await expect(screenText(page)).toContainText("Plug in your pedal by USB. The MS-50G+ shows up as ZOOM MS Plus, the HX One as HX One.");
    await expect(page.locator("#dev-name")).toHaveText("Sweetspot MIDI");
    await expect(page).toHaveTitle("Sweetspot MIDI editor");
    await expect(screenText(page).locator("code")).toHaveText(["Midi Through Port-0 14:0"]);
    await inPage(page, () => window.__midi.addPedal("ZOOM MS Plus Series MIDI 1 32:0"));
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
    await expect(page.locator("#dev-name")).toHaveText("MS-50G+");
    await expect(page).toHaveTitle("Sweetspot MIDI · MS-50G+");
  });
});

test.describe("port held by another program", () => {
  test.use({ midi: { open: "hang" } });
  test("open() times out after 3 s: the in-use text and Retry", async ({ page }) => {
    await page.goto("/app.html");
    await expect(screenText(page)).toContainText("The pedal is in use by another program. Close Sweetspot, Zoom's software or other MIDI apps, then press Retry.", { timeout: 6000 });
    await expect(screenText(page).getByRole("button")).toHaveText(["Retry"]);
    await inPage(page, () => { window.__midi.openBehavior = "ok"; });
    await button(page, "Retry").click();
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  });
});

test.describe("several matching ports", () => {
  test.use({ midi: { names: ["ZOOM MS Plus Series MIDI 1 32:0", "ZOOM MS Plus Series MIDI 1 36:0 (2)"] } });
  test("a list to pick from; the pick is remembered by name without ALSA's client:port", async ({ page }) => {
    await page.goto("/app.html");
    const radios = page.getByRole("radio");
    await expect(radios).toHaveCount(2);
    await page.getByLabel("ZOOM MS Plus Series MIDI 1 36:0 (2)").check();
    await button(page, "Connect").click();
    await expect(page.locator("#status-text")).toHaveText(STATUS);
    await page.reload();
    await expect(page.locator("#status-text")).toHaveText(STATUS, CONNECT);
  });
});

test.describe("another Zoom model", () => {
  test.use({ midi: { model: "MS-60B+" } });
  test("view-only, with Python's banner; only read requests reach it", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#dev-name")).toHaveText("Zoom pedal");
    await expect(page.locator("#banners")).toContainText("This is a unknown Zoom 0x2E; Sweetspot only supports the MS-50G+. Viewing only.");  // Python names only the MS-50G+ (device.MODELS)
    const sent = await inPage(page, () => window.__midi.received);
    expect(sent.every((m) => /^f07e7f0601f7$|^f052006e33f7$|^f052006e6413f7$|^f052006e46/.test(m))).toBe(true);
    await expect(page.locator('[data-f="rename"]')).toBeDisabled();
    await expect(page.locator(".ped .add, .ped [role=slider]:not([aria-disabled=true])")).toHaveCount(0);
  });
});

test.describe("untested firmware", () => {
  test.use({ midi: { firmware: "1.30" } });
  test("writes and settings off; the switch asks, allows writes, and resets on reload", async ({ page }) => {
    await page.goto("/app.html");
    const banners = page.locator("#banners");
    await expect(banners).toContainText("Firmware 1.30 isn't tested with Sweetspot; writes and settings are off.");
    await expect(page.locator('[data-f="rename"]')).toBeDisabled();
    const sw = page.getByRole("switch", { name: "Allow writes on untested firmware" });
    await sw.click();
    await expect(page.locator("#dlg")).toContainText("Allow writes on firmware 1.30? It isn't tested with Sweetspot. Every write is still backed up and verified.");
    await button(page.locator("#dlg"), "Cancel").click();
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await sw.click();
    await button(page.locator("#dlg"), "Allow").click();
    await expect(sw).toHaveAttribute("aria-checked", "true");
    await expect(page.locator('[data-f="rename"]')).toBeEnabled();
    await page.locator("#btn-settings").click();
    await expect(page.locator("#settings-drawer").getByRole("radio").first()).toBeDisabled();  // settings stay off
    await page.reload();
    await expect(page.getByRole("switch", { name: "Allow writes on untested firmware" })).toHaveAttribute("aria-checked", "false");
    await expect(page.locator('[data-f="rename"]')).toBeDisabled();
  });
});

test("AC12: 'Close Sweetspot and other MIDI apps' shows once per connect, non-blocking, with Dismiss", async ({ page }) => {
  await connected(page);
  const notice = page.locator("#notice");
  await expect(notice).toContainText("Close Sweetspot and other MIDI apps that use the pedal");
  await button(notice, "Dismiss").click();
  await expect(notice).toBeEmpty();
  await inPage(page, () => window.__midi.unplug());
  await expect(screenText(page)).toContainText("Plug in the MS-50G+");
  await inPage(page, () => window.__midi.replug());
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  await expect(notice).toContainText("Close Sweetspot and other MIDI apps that use the pedal");
});

test("AC12: a second tab says so, offers Reload and Backups (list and export only), and sends nothing", async ({ page, context }) => {
  await connected(page);
  const second = await context.newPage();
  await second.addInitScript(install, page.midiConfig);
  await second.goto("/app.html");
  const box = second.locator("#main .state-screen");
  await expect(box).toContainText("Sweetspot is open in another tab. Go back to that tab, or close it and reload this one.");
  await expect(box.getByRole("button")).toHaveText(["Reload", "Backups"]);
  await expect(box.locator(".help-link")).toHaveAttribute("href", "help.html#second-tab");
  await expect(box.getByRole("link", { name: "What is Sweetspot?" })).toHaveAttribute("href", "./");
  await button(box, "Backups").click();
  const drawer = second.locator("#backups-drawer");
  await expect(drawer).toContainText("Import and delete work in the tab that has the pedal.");
  await expect(button(drawer, "Import…")).toHaveCount(0);
  await expect(button(drawer, "Delete")).toHaveCount(0);
  expect(await second.evaluate(() => window.__midi === undefined)).toBe(true);  // MIDI never even asked for
});
