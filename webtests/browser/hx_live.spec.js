// docs/hxone spec AC4 (live state by polling the state query, and three unanswered queries; amended
// 2026-12-20) and AC18 (switch and live controls), on the JS HX One behind the fake Web MIDI layer, with page.clock
// driving time.
import { test, expect, inPage, hxStatus, byNumber, freeze } from "./walk.js";

test.use({ midi: { names: [], hx: { name: "HX One MIDI 1 24:0" } } });
const pill = (page) => page.locator("#status-text");
const ccs = (page) => inPage(page, () => window.__hx.ccs.map((c) => c.join(",")));

async function connected(page) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(pill(page)).toHaveText(hxStatus("000"), { timeout: 10000 });
  await byNumber(page);
}

test("AC4 (amended): the current preset follows a change made on the pedal by polling; no edited-on-pedal marker", async ({ page }) => {
  await connected(page);
  await expect(page.locator('#rows .row[data-slot="0"] .hx-cur')).toHaveText("●");
  await inPage(page, () => { window.__hx.ownerEdit(); window.__hx.ownerSelect(9); });  // the pedal pushes nothing
  await page.clock.runFor(2500);  // one poll of the state query
  await expect(pill(page)).toHaveText(hxStatus("009"));
  await expect(page.locator('#rows .row[data-slot="9"] .hx-cur')).toHaveText("●");
  await expect(page.locator('#rows .row[data-slot="0"] .hx-cur')).toHaveCount(0);
  await inPage(page, () => window.__hx.ownerEdit());
  await page.clock.runFor(2500);
  await expect(pill(page)).toHaveText(hxStatus("009"));
});

test("AC4 (amended): the state query every 2 s is the keep-alive; three unanswered in a row: stopped answering, Reconnect", async ({ page }) => {
  await connected(page);
  const queries = () => inPage(page, () => window.__hx.received.filter((h) => h.startsWith("f000010c25054d00") && h.slice(22, 24) === "07" && h.slice(26, 28) === "0d").length);
  await freeze(page);  // real time passing here must not add a poll
  const before = await queries();
  await page.clock.runFor(10_000);
  expect(await queries()).toBe(before + 5);
  await inPage(page, () => { window.__hx.silent = true; });
  await page.clock.runFor(10_000);
  await expect(page.locator(".state-screen h2")).toHaveText("HX One stopped answering");
  await expect(page.locator(".state-screen p")).toHaveText("HX One stopped answering. Check the USB cable (it's touchy at the pedal end) and reconnect.");
  await inPage(page, () => { window.__hx.silent = false; });
  await page.clock.resume();
  await page.locator(".state-screen").getByRole("button", { name: "Reconnect" }).click();
  await expect(pill(page)).toHaveText(hxStatus("000"), { timeout: 10000 });
  await byNumber(page);
});

test("AC18: select, effect on/off, bypass, FLUX, view, tuner, tap and expression, on the MIDI channel setting", async ({ page }) => {
  await connected(page);
  await page.locator('#rows .row[data-slot="42"] .play').click();
  await expect(page.locator(".hx-editor .head .num")).toHaveText("042");
  await page.getByRole("button", { name: "Select on pedal" }).click();
  await expect(pill(page)).toHaveText(hxStatus("042"));
  expect(await inPage(page, () => window.__hx.selects)).toEqual([42]);
  const live = page.locator(".play-now");
  const show = async (view) => { await page.locator(".head-more").click(); await page.getByRole("menuitemcheckbox", { name: view }).or(page.getByRole("menuitem", { name: view })).click(); };
  await live.getByRole("button", { name: "On/Off" }).click();
  await live.getByRole("button", { name: "Bypass" }).click();
  await live.getByRole("button", { name: "FLUX" }).click();
  await show("Preset list");
  await page.locator("#btn-tuner").click();  // the tuner is a view (R4)
  await expect(page.locator("#btn-tuner")).toHaveAttribute("aria-pressed", "true");
  await live.getByRole("button", { name: "Tap" }).click();
  const exp = live.getByLabel("Exp");
  await expect(exp).toHaveAttribute("aria-description", "Works when the pedal's Pedal Jack setting is ExpFS4");
  await expect(live.locator(".exp")).toHaveAttribute("title", "Works when the pedal's Pedal Jack setting is ExpFS4");
  await exp.fill("100");
  await expect.poll(() => ccs(page)).toEqual(["1,127,1", "4,0,1", "2,127,1", "5,1,1", "5,2,1", "93,127,1", "3,100,1"]);
  // the MIDI channel setting (⚙ Settings): the CCs go out on it
  await page.locator("#btn-settings").click();
  await page.locator("#settings-drawer").getByLabel("MIDI channel").selectOption("5");
  await page.locator("#settings-drawer").press("Escape");
  await live.getByRole("button", { name: "Tap" }).click();
  await expect.poll(async () => (await ccs(page)).at(-1)).toBe("93,127,5");
});
