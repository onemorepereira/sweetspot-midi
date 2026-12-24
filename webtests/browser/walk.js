// Shared setup for the Playwright walkthroughs (spec AC9, AC13): the app as served (web/, production
// headers), with a fake Web MIDI layer and the JS pedal simulator installed before the app runs (an init
// script, so the page's own CSP stays the production one).
import { test as base, expect } from "@playwright/test";

// runs in the page before any of its scripts. cfg: {permission, grant, open, names, plugged, firmware,
// model, persist, noMidi}
export function install(cfg) {
  if (cfg.persist !== null && navigator.storage) {  // persist() answered without a browser prompt
    navigator.storage.persist = async () => cfg.persist;
    navigator.storage.persisted = async () => false;
  }
  if (cfg.noMidi) {
    Object.defineProperty(navigator, "requestMIDIAccess", { configurable: true, value: undefined });
    return;
  }
  let ready = null;
  const load = () => (ready ??= import("/__test__/browser/page_fake.js").then((m) => m.setup(cfg)));
  window.__fakeReady = load;
  Object.defineProperty(navigator, "requestMIDIAccess", { configurable: true, value: async (o) => (await load()).target.requestMIDIAccess(o) });
  const realQuery = navigator.permissions ? navigator.permissions.query.bind(navigator.permissions) : null;
  Object.defineProperty(navigator, "permissions", { configurable: true, value: {
    query: async (d) => (d && d.name === "midi" ? (await load()).target.permissions.query(d) : realQuery(d)),
  } });
}

// Stops the page's clock where it is. Playwright pauses only at a time ahead, and refuses if a slow machine is already
// past it, but by then it has stopped the clock: the second try can't be late.
export async function freeze(page) {
  const at = () => page.evaluate(() => Date.now() + 1);
  try { await page.clock.pauseAt(await at()); } catch (e) {
    if (!/fast-forward to the past/.test(e.message)) throw e;
    await page.clock.pauseAt(await at());
  }
}

export const test = base.extend({
  midi: [{}, { option: true }],
  page: async ({ page, midi }, use) => {
    page.consoleErrors = [];
    page.requests = [];
    page.on("console", (m) => { if (m.type() === "error") page.consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => page.consoleErrors.push(String(e)));
    page.on("request", (r) => page.requests.push(r.url()));
    page.midiConfig = { persist: true, ...midi };
    await page.addInitScript(install, page.midiConfig);
    await use(page);
    // spec AC2: every walkthrough runs under the production CSP without a violation
    expect(page.consoleErrors.filter((e) => /Content.Security.Policy|Refused to (load|execute|apply|connect)/i.test(e))).toEqual([]);
  },
});
export { expect };

// run fn(arg) in the page; it reaches the fake MIDI controller as window.__midi (sim, unplug, replug, ...)
export const inPage = (page, fn, arg = null) => page.evaluate(fn, arg);

export const STATUS = /MS-50G\+ · firmware 1\.40 · Connected/;
export const CONNECT = { timeout: process.env.CI ? 15_000 : 3000 };  // spec AC9: within 3 s; GitHub's machine is slower than a user's
export async function connected(page, url = "/app.html") {
  await page.goto(url);
  await expect(page.locator("#status-text")).toHaveText(STATUS, CONNECT);
}

export const dlg = (page) => page.locator("#dlg");
export const button = (scope, name) => scope.getByRole("button", { name, exact: true });

// open a library row's ⋯ menu and pick an item
export async function menu(page, slot, item) {
  const entry = page.getByRole("menuitem", { name: item });
  await expect(async () => {  // a redraw of the list takes the open menu with it; on a slow computer one can come now
    if (!(await entry.isVisible())) await page.locator(`.row[data-slot="${slot}"] .more`).click();
    await entry.click({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
}

// wait for a write's result dialog, check its head, and close it with Done
export async function result(page, head, { timeout = 30000 } = {}) {
  const box = dlg(page).locator(".result .head");
  await expect(box).toHaveText(head, { timeout });
}
export async function done(page) {
  await button(dlg(page), "Done").click();
  await expect(dlg(page)).not.toBeVisible();
}

// the app's own requests only: nothing outside the origin (spec AC2's walkthrough check)
export function ownOrigin(page) {
  const origin = new URL(page.url()).origin;
  const foreign = page.requests.filter((u) => !u.startsWith(origin) && !u.startsWith("blob:") && !u.startsWith("data:"));
  expect(foreign).toEqual([]);
  expect(page.consoleErrors.filter((e) => /Content.Security.Policy|CSP/i.test(e))).toEqual([]);
}

// keyboard only: press Tab (or Shift+Tab) until the focused element matches the selector
export async function tabTo(page, selector, { back = false, max = 400 } = {}) {
  for (let i = 0; i < max; i++) {
    if (await page.evaluate((sel) => !!document.activeElement && document.activeElement.matches(sel), selector)) return;
    await page.keyboard.press(back ? "Shift+Tab" : "Tab");
  }
  throw new Error(`Tab never reached ${selector}`);
}

// ---- the HX One UI (docs/hxone-ui, layout A) ------------------------------------------------------------
// the status line once connected and the preset scan is over: "Connected, firmware 3.83. The pedal is on 010 Adriatic Delay"
export const hxStatus = (n) => new RegExp(`^Connected, firmware 3\\.83\\. The pedal is on ${n} [^…]+$`);
// every preset row in one list (the default)
export const byNumber = (page) => page.getByRole("radio", { name: "All", exact: true }).click();
// the faceplate's tabs
export const tab = (page, name) => page.getByRole("tab", { name, exact: true }).click();
export const EXP = "Expression and FLUX", CONTROLS = "Controls";
// a parameter's control on the faceplate, by its label
export const ctl = (page, name) => page.locator(".plate .ctl").filter({ has: page.locator(".ctl-label").filter({ hasText: new RegExp(`^${name}(Exp)?$`) }) });

// an item of the open preset's More menu: "Copy to…", "Swap…", …
export async function more(page, item) {
  await page.locator("#main .head-more").click();
  await page.getByRole("menuitem", { name: item }).click();
}

// the shipped HX One model data with some seeded pairs as guesses still to be checked (none is left in the data itself),
// for the "Model guessed" note: levels is {"<id16>/<id20>": "low" | "medium"}
export async function guessed(page, levels) {
  await page.route("**/data/hxone_models.json", async (route) => {
    const doc = await (await route.fetch()).json();
    Object.assign(doc.pair_confidence, levels);
    await route.fulfill({ json: doc });
  });
}

// the shipped HX One model data without the pairs seeded by hand (docs/hxone-ui R33), for the walkthroughs
// of presets whose model Sweetspot doesn't know yet (learning a pair, naming one by hand, Param 1…n)
export async function unseeded(page) {
  await page.route("**/data/hxone_models.json", async (route) => {
    const doc = await (await route.fetch()).json();
    for (const key of Object.keys(doc.pair_src ?? {})) { delete doc.pairs[key]; delete doc.pair_variants[key]; }
    doc.pair_src = {};
    await route.fulfill({ json: doc });
  });
}

// a button of the page, or on a phone, where it is folded away, its item in the title row's More menu or the top bar's Menu
export async function press(page, name) {
  const b = page.locator("header.top button, #main .head button, #main .plate button").filter({ hasText: new RegExp(`^${name}$`) }).first();
  await b.waitFor({ state: "attached" });
  if (await b.isVisible()) return b.click();
  await page.locator(await b.evaluate((x) => Boolean(x.closest("header"))) ? "#btn-menu" : "#main .head-more").click();
  return page.getByRole("menuitem", { name, exact: true }).click();
}
