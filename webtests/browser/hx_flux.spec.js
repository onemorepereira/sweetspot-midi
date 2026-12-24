// docs/hxone-ui spec U10, U11 (design "FLUX ramp settings"): the FLUX ramps in the Expression/FLUX panel, as the
// owner read them on the pedal, edited as ordinary drafts and saved byte for byte, on the JS HX One simulator and
// page.clock (Firefox and Chromium).
import { test, expect, inPage, hxStatus, byNumber, ctl, ownOrigin, tabTo, tab, EXP, CONTROLS } from "./walk.js";

const HX = { name: "HX One MIDI 1 24:0", current: 10 };
test.use({ midi: { names: [], hx: HX } });

const AT = { on_ms: 428, on_curve: 436, on_sync: 444, on_beat: 452, off_ms: 460, off_curve: 468, off_sync: 476, off_beat: 484 };
const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"]`);
const name = (page) => page.getByLabel("Preset name");
const bar = (page, label) => page.locator("#bar").getByRole("button", { name: label });
const state = (page) => page.locator(".state");
const toast = (page) => page.locator(".toast").last();
const dlg = (page) => page.locator("#dlg");
const side = (page, s) => page.getByRole("group", { name: `FLUX ${s}`, exact: true });
const flux = (page, field) => page.locator(`[data-flux="${field}"]`);
const unit = (page, s) => side(page, s).getByRole("radiogroup", { name: `${s === "on" ? "On" : "Off"} time unit` });
const dial = (page, s) => flux(page, `${s}_ms`).getByRole("slider");
const body = (page, n) => inPage(page, (k) => Array.from(window.__hx.presets[k]), n);
const poke = (page, n, words) => inPage(page, ([k, w]) => { const b = window.__hx.presets[k], v = new DataView(b.buffer, b.byteOffset); for (const [off, x] of w) v.setUint32(off, x, true); }, [n, words]);
const words = (values) => Object.entries(values).map(([f, v]) => [AT[f], v]);
// a body with these FLUX settings, and nothing else changed
function withFlux(bytes, values) {
  const out = Uint8Array.from(bytes), v = new DataView(out.buffer);
  for (const [off, x] of words(values)) v.setUint32(off, x, true);
  return Array.from(out);
}
// what a side shows: [unit, time, curve]
async function shows(page, s) {
  const time = side(page, s).locator(".fx-time:not(.hidden)");
  return [await unit(page, s).getByRole("radio", { checked: true }).textContent(),
    await time.locator(".readout, .list-value").textContent(), await flux(page, `${s}_curve`).locator(".list-value").textContent()];
}
// the drawn curve's points, the y axis pointing up
const points = (page, s) => side(page, s).locator(".fx-line path").evaluate((p) => p.getAttribute("d").slice(1).split("L").map((q) => q.split(" ").map(Number)).map(([x, y]) => [x, -y]));

async function connected(page) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 10000 });
  await byNumber(page);
}
async function open(page, n, shown) {
  await row(page, n).locator(".play").click();
  await expect(name(page)).toHaveValue(shown);
  await tab(page, EXP);
  await expect(side(page, "off")).toBeVisible();
}

test("U10: 009, 051 and 069 show what the owner read on the pedal, the Off curve drawn falling", async ({ page }) => {
  await connected(page);
  for (const [n, title, on, off] of [
    [9, "Heliosphere", ["Beats", "1/8", "Linear"], ["Beats", "4 Beats", "Linear"]],
    [51, "Drone Garden", ["Beats", "8 Beats", "Linear"], ["Beats", "8 Beats", "Linear"]],
    [69, "12-String", ["Beats", "4 Beats", "Slow 1"], ["Beats", "4 Beats", "Slow 2"]],
    [125, "Particle Verb", ["ms", "0 ms", "Linear"], ["ms", "0 ms", "Linear"]],
  ]) {
    await open(page, n, title);
    expect(await shows(page, "on"), title).toEqual(on);
    expect(await shows(page, "off"), title).toEqual(off);
    for (const [s, code, dir] of [["on", on[2], 1], ["off", off[2], -1]]) {
      const p = await points(page, s), mid = p[p.length / 2 | 0], line = (p[0][1] + p.at(-1)[1]) / 2;
      for (let i = 1; i < p.length; i++) expect(Math.sign(p[i][1] - p[i - 1][1]), `${title} ${s}`).toBe(dir);
      if (code === "Linear") expect(mid[1]).toBeCloseTo(line, 1);
      else expect((mid[1] - line) * dir, `${title} ${s}: slow at first`).toBeLessThan(-0.5);
    }
  }
  await expect(state(page)).toHaveText("Saved on the pedal");
  ownOrigin(page);
});

test("U10, U11: edit both ramps: the other unit's time is kept, one undo entry a gesture, compare, revert, and a save of exactly those bytes", async ({ page }) => {
  await connected(page);
  await open(page, 9, "Heliosphere");
  const before = await body(page, 9);
  // to ms: the time stored for it shows
  await unit(page, "on").getByRole("radio", { name: "ms" }).click();
  expect(await shows(page, "on")).toEqual(["ms", "1.0 s", "Linear"]);
  await expect(state(page)).toHaveText("Save to hear your edits");
  await expect(row(page, 9).locator(".hx-dirty")).toHaveCount(1);
  await expect(flux(page, "on_sync")).toHaveClass(/changed/);
  // a run of keys: 10 ms each, 1 ms with Shift, 100 ms a page
  await dial(page, "on").focus();
  await page.keyboard.press("ArrowDown");
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "990 ms");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "989 ms");
  await page.keyboard.press("PageDown");
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "889 ms");
  // typed: a unit or bare ms; out of range is refused, never clamped
  const readout = flux(page, "on_ms").locator(".readout"), field = flux(page, "on_ms").locator("input");
  await readout.click();
  await field.fill("9 s");
  await field.press("Enter");
  await expect(flux(page, "on_ms").getByRole("alert")).toHaveText("On time must be 0 ms to 8.0 s.");
  await field.fill("1.2 s");
  await field.press("Enter");
  await expect(readout).toHaveText("1.2 s");
  await side(page, "off").getByRole("button", { name: "Next Off curve" }).click();
  await side(page, "off").getByRole("button", { name: "Previous Off time" }).click();
  expect(await shows(page, "off")).toEqual(["Beats", "5 Beats", "Fast 1"]);
  // undo, a gesture at a time
  const undo = bar(page, "Undo"), redo = bar(page, "Redo");
  const seen = [];
  while (await undo.isEnabled()) { await undo.click(); seen.push([...(await shows(page, "on")), ...(await shows(page, "off"))].join("|")); }
  expect(seen).toEqual([
    "ms|1.2 s|Linear|Beats|4 Beats|Fast 1",
    "ms|1.2 s|Linear|Beats|4 Beats|Linear",
    "ms|889 ms|Linear|Beats|4 Beats|Linear",
    "ms|1.0 s|Linear|Beats|4 Beats|Linear",
    "Beats|1/8|Linear|Beats|4 Beats|Linear",
  ]);
  await expect(state(page)).toHaveText("Saved on the pedal");
  await expect(flux(page, "on_sync")).not.toHaveClass(/changed/);
  while (await redo.isEnabled()) await redo.click();
  expect(await shows(page, "on")).toEqual(["ms", "1.2 s", "Linear"]);
  expect(await shows(page, "off")).toEqual(["Beats", "5 Beats", "Fast 1"]);
  // compare: the saved ramps, read-only
  await bar(page, "Compare with saved").click();
  expect(await shows(page, "on")).toEqual(["Beats", "1/8", "Linear"]);
  await expect(unit(page, "on").getByRole("radio", { name: "ms" })).toBeDisabled();
  await expect(side(page, "off").getByRole("button", { name: "Next Off curve" })).toBeDisabled();
  await page.locator("#bar-compare").click();
  expect(await shows(page, "on")).toEqual(["ms", "1.2 s", "Linear"]);
  // save: one write, with only those bytes changed, backed up first
  await bar(page, "Save to 009").click();
  await expect(toast(page)).toHaveText("Saved 009, checked", { timeout: 10000 });
  expect(await body(page, 9)).toEqual(withFlux(before, { on_sync: 0, on_ms: 1200, off_beat: 27, off_curve: 6 }));
  expect(await inPage(page, () => window.__hx.writes)).toEqual([9]);
  await expect(state(page)).toHaveText("Saved on the pedal");
  await expect(undo).toBeDisabled();
  await expect(flux(page, "on_ms")).not.toHaveClass(/changed/);
  // to beats again: 1/8 was kept. Revert goes back
  await unit(page, "on").getByRole("radio", { name: "Beats" }).click();
  expect(await shows(page, "on")).toEqual(["Beats", "1/8", "Linear"]);
  await bar(page, "Revert").click();
  expect(await shows(page, "on")).toEqual(["ms", "1.2 s", "Linear"]);
  await expect(state(page)).toHaveText("Saved on the pedal");
  // the safety backup holds the preset as it was
  await page.locator("#btn-backups").click();
  await expect(page.locator(".set-drawer")).toContainText("009");
});

test("U10: the ms knob is usable at small values: Shift-drag moves 1 ms a pixel, a plain drag covers the range", async ({ page }) => {
  await connected(page);
  await open(page, 125, "Particle Verb");
  await dial(page, "on").scrollIntoViewIfNeeded();
  const box = await dial(page, "on").boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  const drag = async (dy) => { await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y + dy, { steps: 4 }); await page.mouse.up(); };
  await page.keyboard.down("Shift");
  await drag(-25);
  await page.keyboard.up("Shift");
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "25 ms");
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -100);
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "35 ms");
  await drag(-200);
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "8.0 s");
  await dial(page, "on").dblclick();  // what a model change sets
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "1.0 s");
});

test("U11: ramps edited while a save runs stay, on top of what was saved, and undo stops at the saved state", async ({ page }) => {
  await connected(page);
  await open(page, 69, "12-String");
  const before = await body(page, 69);
  await side(page, "on").getByRole("button", { name: "Next On curve" }).click();  // Linear
  await inPage(page, () => {  // the write's ack waits
    const hx = window.__hx, send = hx.onreply;
    window.__held = [];
    hx.onreply = (d, t = 0) => { if (t === 40) window.__held.push([d, t]); else send(d, t); };
    window.__release = () => { hx.onreply = send; for (const h of window.__held.splice(0)) send(...h); };
  });
  await bar(page, "Save to 069").click();
  await expect.poll(() => inPage(page, () => window.__held.length)).toBeGreaterThan(0);
  await side(page, "off").getByRole("button", { name: "Previous Off curve" }).click();  // Slow 3
  await unit(page, "off").getByRole("radio", { name: "ms" }).click();
  await inPage(page, () => window.__release());
  await expect(toast(page)).toHaveText("Saved 069, checked", { timeout: 10000 });
  expect(await body(page, 69)).toEqual(withFlux(before, { on_curve: 5 }));
  expect(await shows(page, "on")).toEqual(["Beats", "4 Beats", "Linear"]);
  expect(await shows(page, "off")).toEqual(["ms", "1.01 s", "Slow 3"]);
  await expect(state(page)).toHaveText("Save to hear your edits");
  await expect(flux(page, "on_curve")).not.toHaveClass(/changed/);
  await expect(flux(page, "off_curve")).toHaveClass(/changed/);
  await bar(page, "Undo").click();
  await bar(page, "Undo").click();
  expect(await shows(page, "off")).toEqual(["Beats", "4 Beats", "Slow 2"]);
  expect(await shows(page, "on")).toEqual(["Beats", "4 Beats", "Linear"]);
  await expect(bar(page, "Undo")).toBeDisabled();
  await expect(state(page)).toHaveText("Saved on the pedal");
  await bar(page, "Redo").click();
  await bar(page, "Redo").click();
  await bar(page, "Save to 069").click();
  await expect.poll(() => body(page, 69)).toEqual(withFlux(before, { on_curve: 5, off_curve: 2, off_sync: 0 }));
  await expect(dlg(page)).not.toBeVisible();
});

test("U11: an undo while the save runs is kept as an edit back to the old ramp", async ({ page }) => {
  await connected(page);
  await open(page, 69, "12-String");
  const before = await body(page, 69);
  await side(page, "on").getByRole("button", { name: "Next On curve" }).click();
  await bar(page, "Save to 069").evaluate((b) => b.click());
  await bar(page, "Undo").evaluate((b) => b.click());
  await expect(toast(page)).toHaveText("Saved 069, checked", { timeout: 10000 });
  expect(await body(page, 69)).toEqual(withFlux(before, { on_curve: 5 }));
  expect(await shows(page, "on")).toEqual(["Beats", "4 Beats", "Slow 1"]);
  await expect(state(page)).toHaveText("Save to hear your edits");
  await bar(page, "Save to 069").click();
  await expect.poll(() => body(page, 69)).toEqual(before);
});

test("U10: stored values outside the known range show raw, are kept by a save, and change only when the owner changes them", async ({ page }) => {
  await connected(page);
  await poke(page, 9, words({ on_sync: 0, on_ms: 9000, on_curve: 11, off_sync: 2, off_beat: 60 }));
  const before = await body(page, 9);
  await open(page, 9, "Heliosphere");
  expect(await shows(page, "on")).toEqual(["ms", "raw 9000", "raw 11"]);
  await expect(dial(page, "on")).toHaveAttribute("aria-valuetext", "raw 9000");
  await expect(side(page, "on").locator(".fx-line path")).toHaveAttribute("d", "");
  await expect(side(page, "off").locator(".fx-odd")).toHaveText("raw 2");
  await expect(unit(page, "off").getByRole("radio", { checked: true })).toHaveCount(0);
  // opened and left as shown, or clicked: nothing changes
  await flux(page, "on_ms").locator(".readout").click();
  await page.keyboard.press("Enter");
  await dial(page, "on").click();
  await expect(state(page)).toHaveText("Saved on the pedal");
  // another edit saves them as they are
  await side(page, "off").getByRole("button", { name: "Next Off curve" }).click();
  await bar(page, "Save to 009").click();
  await expect(toast(page)).toHaveText("Saved 009, checked", { timeout: 10000 });
  expect(await body(page, 9)).toEqual(withFlux(before, { off_curve: 6 }));
  // and the owner can put them right: Tab reaches the unit though none is picked
  await tabTo(page, '[data-flux="off_sync"] [role="radio"]');
  await page.keyboard.press("ArrowRight");
  await expect(unit(page, "off").getByRole("radio", { checked: true })).toHaveCount(1);
  await unit(page, "off").getByRole("radio", { name: "Beats" }).click();
  expect((await shows(page, "off")).slice(0, 2)).toEqual(["Beats", "raw 60"]);
  await side(page, "off").getByRole("button", { name: "Previous Off time" }).click();
  expect((await shows(page, "off"))[1]).toBe("1/64 Triplet");
});

test("U10: read-only for an unknown model, and for settings laid out otherwise, whose other edits still save", async ({ page }) => {
  await connected(page);
  await open(page, 93, "Dhyana Drive");
  expect(await shows(page, "on")).toEqual(["ms", "0 ms", "Slow 1"]);
  for (const s of ["on", "off"]) {
    await expect(dial(page, s)).toHaveAttribute("aria-disabled", "true");
    for (const b of await side(page, s).locator("button").all()) await expect(b).toBeDisabled();
  }
  await expect(page.locator(".fx-note")).toHaveCount(0);
  await poke(page, 9, [[440, 2]]);  // the entry before On's unit isn't a switch
  const before = await body(page, 9);
  await open(page, 9, "Heliosphere");
  await expect(page.locator(".fx-note")).toHaveText("The FLUX settings aren't laid out as Sweetspot knows them. Shown read-only.");
  for (const b of await side(page, "on").locator("button").all()) await expect(b).toBeDisabled();
  await tab(page, CONTROLS);
  await ctl(page, "Mix").getByRole("slider").press("End");
  await bar(page, "Save to 009").click();
  await expect(toast(page)).toHaveText("Saved 009, checked", { timeout: 10000 });
  expect((await body(page, 9)).slice(384, 512)).toEqual(before.slice(384, 512));
});

test("U10: by keyboard alone, with names a screen reader can say", async ({ page }) => {
  await connected(page);
  await open(page, 9, "Heliosphere");
  await tabTo(page, '[data-flux="on_sync"] [aria-checked="true"]');
  await page.keyboard.press("ArrowLeft");  // to ms
  await expect(unit(page, "on").getByRole("radio", { name: "ms" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(side(page, "on").getByRole("slider", { name: "On time" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(side(page, "on").getByRole("slider", { name: "On time" })).toHaveAttribute("aria-valuetext", "1.01 s");
  await tabTo(page, '[aria-label="Next On curve"]');
  await page.keyboard.press("Enter");
  await expect(side(page, "on").getByRole("group", { name: "On curve" })).toContainText("Fast 1");
  await expect(page.locator('[aria-label="Next On curve"]')).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect(side(page, "on").getByRole("group", { name: "On curve" })).toContainText("Linear");
  await expect(page.locator('[aria-label="Next On curve"]')).toBeFocused();
});

test("U10: a time being typed goes when its unit does; one that can't be taken holds up the save", async ({ page }) => {
  await connected(page);
  await open(page, 125, "Particle Verb");
  const field = flux(page, "on_ms").locator("input");
  await flux(page, "on_ms").locator(".readout").click();
  await field.fill("99 s");
  await flux(page, "off_curve").getByRole("button", { name: "Next Off curve" }).click();
  await bar(page, "Save to 125").click();
  await expect(field).toBeFocused();
  await expect(flux(page, "on_ms").getByRole("alert")).toHaveText("On time must be 0 ms to 8.0 s.");
  await page.clock.runFor(2000);
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
  await unit(page, "on").getByRole("radio", { name: "Beats" }).click();
  await bar(page, "Save to 125").click();
  await expect(toast(page)).toHaveText("Saved 125, checked", { timeout: 10000 });
  await unit(page, "on").getByRole("radio", { name: "ms" }).click();
  await expect(field).toHaveCount(0);
  expect((await shows(page, "on"))[1]).toBe("0 ms");
});

for (const width of [1024, 1440]) {
  test(`U10: at ${width} px the ramps fit their plate, large, small and of an unknown model`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await connected(page);
    for (const [n, title] of [[51, "Drone Garden"], [9, "Heliosphere"], [69, "12-String"], [0, "Glow Plug"], [93, "Dhyana Drive"]]) {
      await open(page, n, title);
      for (const u of n === 93 ? [null] : ["ms", "Beats"]) {
        if (u) for (const s of ["on", "off"]) await unit(page, s).getByRole("radio", { name: u }).click();
        const bad = await page.evaluate(() => {
          const out = [], m = document.querySelector(".main"), r = (e) => e.getBoundingClientRect();
          if (m.scrollWidth > m.clientWidth) out.push(`the page scrolls sideways: ${m.scrollWidth} > ${m.clientWidth}`);
          if (document.documentElement.scrollWidth > innerWidth) out.push("the window scrolls sideways");
          const panel = r(document.querySelector(".face-exp")), plate = r(document.querySelector(".plate"));
          if (panel.right > plate.right) out.push("the panel leaves the plate");
          for (const g of document.querySelectorAll(".fx-ramp")) {
            const box = r(g), kids = [...g.querySelectorAll(".seg, .knob, .readout, .list")].filter((e) => r(e).width);
            if (box.right > panel.right + 0.5) out.push("a ramp leaves the panel");
            for (const k of kids) if (r(k).right > box.right + 0.5 || r(k).left < box.left - 0.5 || r(k).bottom > box.bottom + 0.5) out.push(`${k.className} leaves its ramp`);
            kids.forEach((a, i) => kids.slice(i + 1).forEach((b) => {
              const p = r(a), q = r(b);
              if (p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - 1 && q.top < p.bottom - 1) out.push(`${a.className} is over ${b.className}`);
            }));
            for (const t of g.querySelectorAll(".list-value, .readout")) if (t.scrollWidth > t.clientWidth) out.push(`${t.textContent} is cut`);
          }
          return out;
        });
        expect(bad, `${title}, ${u}`).toEqual([]);
      }
    }
  });
}
