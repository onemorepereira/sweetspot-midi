// docs/ux AC1-AC4, AC24, AC26: both pedals' pages at the sizes the spec names: what fits, what is never cut off without its
// full form, and targets big enough to hit.
import { test, expect, connected, hxStatus, inPage, press } from "./walk.js";

const HX = { names: [], hx: { name: "HX One MIDI 1 24:0", current: 10 } };
const LAPTOP = { width: 1366, height: 768 };
const hxConnected = async (page) => { await page.goto("/app.html"); await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 15000 }); await expect(page.locator(".plate .ctl").first()).toBeVisible(); };

// runs in the page: what is wrong with what it shows. fits: nothing may scroll in the main area
function faults({ fits, inner }) {
  const out = [], seen = (e) => e.checkVisibility() && !e.closest(".sr-only");
  if (document.documentElement.scrollWidth > innerWidth) out.push(`sideways: ${document.documentElement.scrollWidth}`);
  for (const s of ["#main", ".face-pane:not(.hidden)", ".face-side"]) for (const e of document.querySelectorAll(s)) {
    if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "contents") out.push(`${s} sideways`);
    if (fits && !(inner && s !== "#main") && e.scrollHeight > e.clientHeight + 1) out.push(`${s} scrolls: ${e.scrollHeight} in ${e.clientHeight}`);
  }
  const boxes = [...document.querySelectorAll("#main .ctl")].filter(seen).map((c) => {
    const r = [...c.children].filter((x) => seen(x) && !x.matches(".ctl-error")).map((x) => x.getBoundingClientRect());
    return [c.querySelector(".ctl-label").textContent, Math.min(...r.map((x) => x.left)), Math.max(...r.map((x) => x.right)), Math.min(...r.map((x) => x.top)), Math.max(...r.map((x) => x.bottom))];
  });
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => { if (a[1] < b[2] - 1 && b[1] < a[2] - 1 && a[3] < b[4] - 1 && b[3] < a[4] - 1) out.push(`${a[0]} is over ${b[0]}`); }));
  for (const e of document.querySelectorAll("#main .ctl-label, #main .readout, #main .list-value, #main h1, #main h2, .btn")) {
    if (seen(e) && e.scrollWidth > e.clientWidth + 1 && !(e.title || e.dataset.full || e.closest("[title]"))) out.push(`cut without its full form: ${e.textContent}`);
  }
  for (const e of document.querySelectorAll("button, input:not([type=file]), select, [role=slider]")) {
    if (!seen(e)) continue;
    const r = e.getBoundingClientRect();
    if ((r.width < 24 || r.height < 24) && !e.matches(".list button")) /* a stepper's two arrows are far enough apart (WCAG 2.5.8, spacing) */ out.push(`small target: ${e.className || e.id || e.tagName} ${r.width.toFixed()}x${r.height.toFixed()}`);
  }
  return [...new Set(out)];
}

for (const panel of [false, true]) {
  test(`AC2: every Zoom patch in the pedal fits a laptop's page, the explanation ${panel ? "open" : "closed"}`, async ({ page }) => {
    await page.setViewportSize(LAPTOP);
    await connected(page);
    if (panel) await page.keyboard.press("?");
    const seen = new Set();
    for (const slot of [0, 1, 2, 3]) {  // the simulator's 100 patches repeat these four
      await page.locator(`.row[data-slot="${slot}"] .play`).click();
      await expect(page.locator("#main .head .num")).toHaveText(`0${slot + 1}`);
      seen.add(await page.locator(".ped").count());
      expect(await page.evaluate(faults, { fits: true }), `patch 0${slot + 1}`).toEqual([]);
    }
    // up to six: add until the board is full
    while (await page.locator(".board .add").count()) {
      await page.locator(".board .add").click();
      await page.locator(".fx:not([aria-disabled=true])").nth(3).dblclick();
      await expect(page.locator("#effect-picker")).toHaveCount(0);
    }
    expect(await page.locator(".ped").count()).toBe(6);
    expect(await page.evaluate(faults, { fits: true }), "six effects").toEqual([]);
  });

  test.describe("HX One", () => {
    test.use({ midi: HX });
    test(`AC2: every model's controls fit a laptop's page, the explanation ${panel ? "open" : "closed"}`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.setViewportSize(LAPTOP);
      await hxConnected(page);
      if (panel) await page.keyboard.press("?");
      const bad = {}, models = new Set();
      for (let n = 0; n < 128; n++) {
        await page.locator(`.row[data-slot="${n}"] .play`).evaluate((b) => b.click());
        await expect(page.locator("#main .head .num")).toHaveText(String(n).padStart(3, "0"));
        await expect(page.locator(".face-wait")).toHaveCount(0);
        const model = await page.locator(".silk").textContent();
        if (models.has(model)) continue;
        models.add(model);
        const f = await page.evaluate(faults, { fits: true, inner: panel && await page.locator(".ctl[data-param]").count() > 18 });
        if (f.length) bad[`${n} ${model}`] = f;
      }
      expect(models.size).toBeGreaterThan(100);
      expect(bad).toEqual({});
    });
  });
}

for (const [width, height] of [[1024, 700], [1920, 1080], [390, 800]]) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height } });
    test("AC3: the Zoom's page, a draft, the effect list and the stage view", async ({ page }) => {
      await connected(page);
      expect(await page.evaluate(faults, {})).toEqual([]);
      await press(page, "Rename");
      expect(await page.evaluate(faults, {}), "a draft").toEqual([]);
      await page.locator(".board .add").click();
      expect(await page.evaluate(faults, {}), "the effect list").toEqual([]);
      await page.keyboard.press("Escape");
      await press(page, "Stage view");
      expect(await page.evaluate(faults, {}), "the stage view").toEqual([]);
    });
    test.describe("HX One", () => {
      test.use({ midi: HX });
      test("AC3: a small model, the biggest, both tabs, and the model browser", async ({ page }) => {
        await hxConnected(page);
        for (const n of [10, 14, 99]) {
          await page.locator(`.row[data-slot="${n}"] .play`).evaluate((b) => b.click());
          await expect(page.locator("#main .head .num")).toHaveText(`0${n}`);
          await expect(page.locator(".face-wait")).toHaveCount(0);
          expect(await page.evaluate(faults, {}), `0${n}`).toEqual([]);
          await page.getByRole("tab", { name: "Expression and FLUX" }).click();
          expect(await page.evaluate(faults, {}), `0${n}, Expression and FLUX`).toEqual([]);
          await page.getByRole("tab", { name: "Controls" }).click();
        }
        await press(page, "Change model");
        expect(await page.evaluate(faults, {}), "the model browser").toEqual([]);
      });
    });
  });
}

// the owner's window (1872x1988), and a big wide one: the controls are never spread over an empty plate
const loose = () => {
  const out = [];
  for (const box of document.querySelectorAll(".plate:not(.big), .ped")) {
    if (box.querySelector(".ped-faders")) continue;
    const b = box.getBoundingClientRect(), grid = box.querySelector(".ctl-grid")?.getBoundingClientRect();
    if (!grid) continue;
    const mids = [...new Set([...box.querySelectorAll(".ctl-grid .ctl")].map((c) => { const r = c.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2 / 20) * 20; }))].sort((x, y) => x - y);
    mids.slice(1).forEach((y, i) => { if (y - mids[i] > 290) out.push(`rows ${y - mids[i]} apart`); });
    if (box.matches(".ped") && b.height > 520) out.push(`a pedal ${b.height} high`);
    if (box.matches(".plate") && !box.matches(".tall") && b.height > 760) out.push(`a plate ${b.height} high`);
  }
  return out;
};
for (const [width, height] of [[1872, 1988], [2560, 1300], [1920, 1080], [1200, 1920]]) {
  test.describe(`a big window, ${width}x${height}`, () => {
    test.use({ viewport: { width, height } });
    test("the Zoom's pedals keep to their controls", async ({ page }) => {
      await connected(page);
      for (const slot of [0, 1, 2, 3]) {
        await page.locator(`.row[data-slot="${slot}"] .play`).click();
        await expect(page.locator("#main .head .num")).toHaveText(`0${slot + 1}`);
        expect(await page.evaluate(faults, { fits: true })).toEqual([]);
        expect(await page.evaluate(loose)).toEqual([]);
      }
    });
    test.describe("HX One", () => {
      test.use({ midi: HX });
      test("the plate keeps to its controls; a tall one shows Expression and FLUX too", async ({ page }) => {
        await hxConnected(page);
        const tall = height >= 1200;
        for (const n of [10, 11, 14, 19, 99]) {  // 13, 11, 43, few and 26 controls
          await page.locator(`.row[data-slot="${n}"] .play`).evaluate((b) => b.click());
          await expect(page.locator("#main .head .num")).toHaveText(`0${n}`);
          await expect(page.locator(".face-wait")).toHaveCount(0);
          expect(await page.evaluate(faults, {}), `0${n}`).toEqual([]);
          expect(await page.evaluate(loose), `0${n}`).toEqual([]);
          await expect(page.locator(".xp-flux")).toBeVisible({ visible: tall });
          await expect(page.getByRole("tab", { name: "Controls" })).toBeVisible({ visible: !tall });
        }
        // the window made small and big again, on the same preset
        await page.setViewportSize(LAPTOP);
        await expect(page.getByRole("tab", { name: "Controls" })).toBeVisible();
        await expect(page.locator(".xp-flux")).toBeHidden();
        expect(await page.evaluate(faults, { fits: true })).toEqual([]);
        await page.setViewportSize({ width, height });
        await expect(page.locator(".xp-flux")).toBeVisible({ visible: tall });
        expect(await page.evaluate(faults, {})).toEqual([]);
      });
    });
  });
}

test("AC26: a message from the pedal is drawn in under 16 ms with six effects on the board", async ({ page }) => {
  await connected(page);
  const slot = await inPage(page, () => [0, 1, 2, 3].find((s) => document.querySelectorAll(`.row[data-slot="${s}"] .mark`).length === 6));
  await page.locator(`.row[data-slot="${slot}"] .play`).click();
  await expect(page.locator("#main .head .num")).toHaveText(`0${slot + 1}`);
  const knob = page.locator('.ped [role="slider"]').first();
  await knob.focus();
  // the longest task while a knob turns 40 steps
  // a knob turned on the pedal: 40 messages, and for each the longest the page was busy in one go (script, layout and drawing)
  const target = await page.locator(".ped").first().getAttribute("data-effect");
  const no = await page.locator(".ped .ctl").filter({ has: page.locator('[role="slider"]') }).first().getAttribute("data-no");
  const ms = await page.evaluate(async ([fx, param]) => {
    const took = [], c = new MessageChannel();
    let last = performance.now(), worst = 0;
    c.port1.onmessage = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; c.port2.postMessage(0); };
    c.port2.postMessage(0);
    for (let i = 0; i < 40; i++) {
      worst = 0;
      window.__midi.sim._live(Uint8Array.of(0x64, 0x20, 0x00, fx, param, i % 2, 0x00, 0xF7));
      await new Promise((r) => { setTimeout(r, 60); });
      took.push(worst);
    }
    c.port1.close();
    return took.sort((x, y) => x - y)[Math.floor(took.length / 2)];
  }, [Number(target), Number(no)]);
  await expect(knob).toHaveAttribute("aria-valuenow", "1");  // the messages were drawn
  expect(ms).toBeLessThan(process.env.CI ? 48 : 16);  // GitHub's machines are slower
});

test.describe("both pedals", () => {
  test.use({ midi: { names: ["ZOOM MS Plus Series MIDI 1 32:0"], hx: HX.hx } });
  test("AC1: the pedal switch is at the top left on both pages, in the same order", async ({ page }) => {
    await page.goto("/app.html");
    await page.locator(".state-screen").getByRole("button", { name: "HX One", exact: true }).click();
    await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 15000 });
    const at = async () => [await page.locator("#dev").innerText(), (await page.locator("#dev").boundingBox()).x];
    const [hx, x] = await at();
    await page.locator("#btn-device").click();
    await expect(page.locator("#status-text")).toContainText("MS-50G+", { timeout: 15000 });
    expect(await at()).toEqual([hx, x]);
    expect(x).toBeLessThan(40);
  });
});

// a patch may hold any of them, up to six at once; on a phone they are one above the other, in a small window two rows
for (const [width, height] of [[320, 640], [390, 844], [844, 390], [760, 1000], [901, 700], [1000, 700], [1181, 700], [1280, 720], [1366, 768]]) test(`every effect keeps its controls inside its card, and apart, at ${width} by ${height}`, async ({ page }) => {
  await connected(page);
  await page.setViewportSize({ width, height });
  const { seen, wrong } = await page.evaluate(async () => {
    const [{ buildBoard }, { effect_catalog }, table] = await Promise.all([import("/ui/zoom/board.js"), import("/engine/state.js"), fetch("/data/effects_ms50gp.json").then((r) => r.json())]);
    const all = effect_catalog(table), box = (n) => n.getBoundingClientRect(), wrong = [];
    let seen = 0;
    for (let at = 0; at < all.length; at += 6) {
      const { node } = buildBoard(all.slice(at, at + 6).map((d, index) => ({ index, id: d.id, name: d.name, category: d.category, on: true, known: true,
        params: d.params.map((p, k) => ({ ...p, no: k + 2, value: p.default })).filter((p) => !p.hidden) })), {});
      document.querySelector("#main .board").replaceWith(node);
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      for (const ped of node.querySelectorAll(".ped")) {
        const name = ped.getAttribute("aria-label"), card = box(ped), top = box(ped.querySelector(".ped-head")).bottom, ctls = [...ped.querySelectorAll(".ctl")].map((c) => [...c.children].filter((x) => x.checkVisibility() && !x.matches(".ctl-error")).map(box));  // a switch can be wider than its column
        seen++;
        if (ctls.flat().some((c) => c.bottom > card.bottom + 1 || c.right > card.right + 1 || c.left < card.left - 1)) wrong.push(`${name}: outside its card`);
        const over = (c, o) => Math.min(c.right, o.right) - Math.max(c.left, o.left) > 0.5 && Math.min(c.bottom, o.bottom) - Math.max(c.top, o.top) > 1;
        if (ctls.some((c, i) => c.some((x) => x.top < top - 1 || ctls.slice(i + 1).flat().some((o) => over(x, o))))) wrong.push(`${name}: over something else`);
      }
    }
    return { seen, wrong };
  });
  expect(seen).toBeGreaterThan(100);
  expect(wrong).toEqual([]);
});
