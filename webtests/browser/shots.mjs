// Screenshots of the built HX One UI for the design comparison (docs/hxone-ui design, plan step 5): the app
// as served, on the JS HX One simulator with the owner's backup fixture, at 1440x900 (and one at 1024), into
// docs/hxone-ui/shots-built/. No pedal and no real MIDI port. From the repo root:
//   tools/build_web.sh --no-check && node webtests/browser/shots.mjs
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { install } from "./walk.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const OUT = `${ROOT}docs/hxone-ui/shots-built/`;
const PORT = 8766, URL_ = `http://127.0.0.1:${PORT}/app.html`;
mkdirSync(OUT, { recursive: true });

const server = spawn(process.execPath, [`${ROOT}webtests/browser/server.js`, String(PORT)], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((resolve, reject) => { server.stdout.once("data", resolve); server.once("exit", (c) => reject(new Error(`server.js ended (${c})`))); });
const browser = await chromium.launch();
let problems = 0;

// one page on a simulated HX One; hx: page_fake.js's options, midi: fake_midi.js's
async function shot(name, { current = 10, width = 1440, height = 900, hx = {}, midi = {}, route = null, steps = async () => {}, connects = true } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const bad = (t) => { problems += 1; console.error(`${name}: ${t}`); };
  page.on("console", (m) => { if (m.type() === "error") bad(m.text()); });
  page.on("pageerror", (e) => bad(String(e)));
  await page.addInitScript(install, { persist: true, names: [], hx: { name: "HX One MIDI 1 24:0", current, ...hx }, ...midi });
  if (route) await route(page);
  await page.goto(URL_);
  if (connects) await page.locator("#status-text").filter({ hasText: /The pedal is on \d{3} [^…]*$/ }).waitFor({ timeout: 20_000 });
  await steps(page);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState("networkidle");
  await page.mouse.move(5, height - 5);
  await page.screenshot({ path: `${OUT}${name}.png` });
  await context.close();
  console.log(`${name}.png`);
}

const feedback = (page) => page.locator(".ctl", { hasText: "Feedback" }).locator(".knob");
const edit = async (page) => { await feedback(page).focus(); await page.keyboard.press("PageUp"); };
const unseeded = (page) => page.route("**/data/hxone_models.json", async (r) => {
  const doc = await (await r.fetch()).json();
  for (const key of Object.keys(doc.pair_src ?? {})) { delete doc.pairs[key]; delete doc.pair_variants[key]; }
  doc.pair_src = {};
  await r.fulfill({ json: doc });
});

try {
  await shot("010-adriatic-delay", { steps: edit });
  await shot("010-adriatic-delay-1024", { width: 1024, steps: edit });
  await shot("model-browser", { steps: async (page) => {
    await edit(page);
    await page.locator(".hx-change").click();
    await page.locator('.mcard[data-model="Cosmos Echo"]').click();
    await page.locator("#model-browser .models").evaluate((m) => { m.scrollTop = 0; });
  } });
  await shot("014-3-osc-synth", { current: 14 });
  await shot("015-uk-wah-846", { current: 15 });
  await shot("127-spin-cycle-expression", { current: 127 });
  // the FLUX ramps (U10): as stored, on a narrow screen, and edited
  const toRamps = (page) => page.locator(".xp-flux").scrollIntoViewIfNeeded();
  await shot("009-heliosphere-flux", { current: 9, steps: toRamps });
  await shot("051-theta-waves-flux-1024", { current: 51, width: 1024, steps: toRamps });
  await shot("069-12-string-flux-edited", { current: 69, steps: async (page) => {
    const off = page.getByRole("group", { name: "FLUX off", exact: true });
    await off.getByRole("radio", { name: "ms" }).click();
    await off.getByRole("slider").press("PageUp");
    for (let i = 0; i < 5; i++) await off.getByRole("button", { name: "Next Off curve" }).click();
    await toRamps(page);
  } });
  await shot("compare", { steps: async (page) => { await edit(page); await page.getByRole("button", { name: "Compare with saved" }).click(); } });
  await shot("credits", { steps: async (page) => {
    await page.locator("#btn-settings").click();
    await page.getByRole("button", { name: "Show image credits" }).click();
    await page.locator(".credits li").first().waitFor();
    await page.locator("#settings-drawer").evaluate((d) => { d.scrollTop = d.scrollHeight; });
  } });
  await shot("unknown-model", { current: 60, route: unseeded });
  await shot("rail-by-number", { steps: (page) => page.getByRole("radio", { name: "By number" }).click() });
  await shot("rail-search", { steps: async (page) => { await page.keyboard.press("/"); await page.keyboard.type("fuzz"); } });
  await shot("select-on-pedal", { steps: async (page) => { await page.locator('.row[data-slot="17"] .play').click(); await page.locator(".hx-load").waitFor(); } });
  await shot("state-connecting", { connects: false, steps: async (page) => {
    // the pedal goes silent partway through the names: the connecting screen, with its progress, stands still
    await page.waitForFunction(() => { if (window.__hx && window.__hx.received.length > 60) { window.__hx.silent = true; return true; } return false; }, null, { polling: 1 });
    await page.locator(".hx-connecting p", { hasText: "Reading preset names" }).waitFor();
  } });
  await shot("state-not-found", { connects: false, steps: async (page) => {
    await page.locator("#status-text").filter({ hasText: "The pedal is on" }).waitFor();
    await page.evaluate(() => {
      const { access, devices: [{ pair }] } = window.__midi;
      for (const p of [pair.input, pair.output]) { p.state = "disconnected"; (p.type === "input" ? access.inputs : access.outputs).delete(p.id); access._fire(p); }
    });
    await page.locator(".state-screen h2").waitFor();
    await page.locator(".state-screen button").first().click().catch(() => {});
    await page.locator(".state-screen h2", { hasText: "HX One not found" }).waitFor();
  } });
  await shot("state-choose-port", { connects: false, hx: { second: "HX One MIDI 2 28:0" }, steps: (page) => page.locator(".port").first().waitFor() });
} finally {
  await browser.close();
  server.kill();
}
if (problems) { console.error(`${problems} console errors`); process.exitCode = 1; }
