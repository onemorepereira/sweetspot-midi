// The MS-50G+ screens when something else happens at the same moment: another patch starts playing while a knob or the
// tempo moves (docs/web ADR-22), the pedal is unplugged, a button is clicked twice, a field changes its mind.
import { test, expect, connected, button, inPage, press, dlg, menu, result, done, hxStatus, STATUS } from "./walk.js";

const LIVE = /^f052006e642000(?!640[^2])/;  // a knob, an on/off or the tempo (not a setting)
const live = (page) => inPage(page, () => window.__midi.received).then((m) => m.filter((x) => LIVE.test(x)));
const kicker = (page) => page.locator("#main .head .num");
// each message takes a while to reach the pedal, as on USB
const slow = (page, ms = 8) => inPage(page, (t) => { const s = window.__midi.sim, r = s.receive.bind(s); s.receive = (raw) => { setTimeout(() => r(raw), t); }; }, ms);
const wheel = (page, sel, n = 4, dx = 0, dy = 100) => inPage(page, ([s, k, x, y]) => {
  for (let i = 0; i < k; i++) document.querySelector(s).dispatchEvent(new WheelEvent("wheel", { deltaX: x, deltaY: y, bubbles: true, cancelable: true }));
}, [sel, n, dx, dy]);
const KNOB = '.ped[data-effect="0"] .knob[role="slider"]';
const settled = (page) => page.waitForTimeout(700);  // longer than the re-read after a pedal event

for (const [what, sel] of [["a knob", KNOB], ["the tempo", "#tempo"]]) {
  test(`${what} turned right after another patch was picked changes neither patch`, async ({ page }) => {
    await connected(page);
    await page.locator('.row[data-slot="4"] .play').click();
    await expect(kicker(page)).toHaveText("05");
    await slow(page);
    // At each moment, what counts is the patch the page shows when the control turns: the old one, and nothing may be
    // sent; the new one, and it is an ordinary change to it. A slow computer only gets there at another moment.
    const tries = await inPage(page, async (s) => {
      const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
      const play = (slot) => document.querySelector(`.row[data-slot="${slot}"] .play`).click();
      const shown = () => document.querySelector("#main .head .num").textContent;
      const until = async (text) => { while (shown() !== text) await wait(10); await wait(500); };
      const out = [], { sim } = window.__midi;
      for (const slot of [8, 6]) {  // 8 has the same effects as 4; 6 has others
        for (const gap of [0, 10, 20, 40]) {
          play(4);
          await until("05");
          const seen = window.__midi.received.length;
          play(slot);
          if (gap) await wait(gap);
          const at = shown();
          for (let n = 0; n < 4; n++) document.querySelector(s).dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true }));
          await until(`0${slot + 1}`);
          const old = at === "05";
          out.push({ slot, gap, old, sent: old ? window.__midi.received.slice(seen) : [], changed: old && sim.buffer !== null });
        }
      }
      return out;
    }, sel);
    for (const t of tries) expect([t.sent.filter((m) => LIVE.test(m)), t.changed], JSON.stringify([t.slot, t.gap])).toEqual([[], false]);
    expect(tries.filter((t) => t.gap === 0 && t.old).length).toBe(2);  // with no gap, the old patch is always showing
  });
}

test("a knob held while the pedal's footswitch changes the patch never changes the new one", async ({ page }) => {
  await connected(page);
  await page.locator('.row[data-slot="4"] .play').click();
  await expect(kicker(page)).toHaveText("05");
  await slow(page, 4);
  await inPage(page, async (sel) => {
    const k = document.querySelector(sel);
    k.setPointerCapture = () => {};
    const at = (type, y) => k.dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, clientY: y, bubbles: true }));
    at("pointerdown", 400);
    for (let i = 1; i <= 30; i++) {
      await new Promise((r) => { setTimeout(r, 8); });
      at("pointermove", 400 + i * 3);
      if (i === 13) window.__midi.sim._select(8);
    }
    at("pointerup", 500);
  }, KNOB);
  await expect(kicker(page)).toHaveText("09");
  await settled(page);
  const same = await inPage(page, () => { const s = window.__midi.sim; return s.current === 8 && [...s.playing()].join() === [...s.slots[8]].join(); });
  expect(same).toBe(true);
});

test("the page follows the footswitch even if the pedal misses the first re-read", async ({ page }) => {
  await connected(page);
  await page.locator('.row[data-slot="4"] .play').click();
  await expect(kicker(page)).toHaveText("05");
  await settled(page);
  await inPage(page, () => {
    const s = window.__midi.sim, receive = s.receive.bind(s);
    let missed = false;
    s.receive = (raw) => { if (!missed && raw[4] === 0x64 && raw[5] === 0x13) missed = true; else receive(raw); };  // the patch's content
    s._select(8);
  });
  await expect(page.locator("#toasts")).toContainText("Couldn't re-read the pedal");
  await expect(kicker(page)).toHaveText("09");
  await expect(page.locator("#main .head h1")).toHaveText("Patch 08");
});

test("a click on a patch counts even if the pedal reports something during it", async ({ page }) => {
  await connected(page);
  await settled(page);
  const at = await page.locator('.row[data-slot="4"] .play').boundingBox();
  await page.mouse.move(at.x + 40, at.y + at.height / 2);
  await page.mouse.down();
  await inPage(page, () => window.__midi.sim._select(window.__midi.sim.current));  // same patch: nothing to redraw
  await settled(page);
  await page.mouse.up();
  await expect(kicker(page)).toHaveText("05");
});

test("a sideways scroll moves no knob and no tempo", async ({ page }) => {
  await connected(page);
  await wheel(page, KNOB, 3, 100, 0);
  await wheel(page, "#tempo", 3, 100, 0);
  await settled(page);
  expect(await live(page)).toEqual([]);
});

test("AC1: unplugged with the editor open, the draft stays on screen and says so; Discard it leads back", async ({ page }) => {
  await connected(page);
  await button(page, "Rename").click();
  const name = page.getByLabel("Patch name");
  await name.fill("My long draft");
  await inPage(page, () => window.__midi.unplug());
  await expect(page.locator("#status-text")).toHaveText("Pedal not found");
  await expect(page.locator("#banners")).toContainText("Plug in the MS-50G+ by USB.");
  await expect(page.locator(".editor .banner")).toContainText("The pedal was disconnected. Your draft is kept on this page until it's back.");
  await expect(name).toHaveValue("My long draft");
  await expect(name).toBeDisabled();
  await expect(page.locator("#bar")).not.toBeVisible();
  await inPage(page, () => window.__midi.replug());
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  await expect(page.locator("#banners")).not.toContainText("Plug in");
  await expect(name).toHaveValue("My long draft");
  await expect(page.locator(".editor .banner")).toContainText("The pedal is back. Your draft is still here.");
  await button(page, "Discard it").click();
  await expect(kicker(page)).toHaveText("01");
  await expect(page.locator("#btn-settings")).toBeEnabled();
});

test("the tuner button is off again after the pedal comes back", async ({ page }) => {
  await connected(page);
  const tuner = page.locator("#btn-tuner");
  await tuner.click();
  await expect(tuner).toHaveAttribute("aria-pressed", "true");
  await inPage(page, () => { window.__midi.unplug(); window.__midi.replug(); });
  await expect(tuner).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  await inPage(page, () => { window.__midi.sim.tuner_on = null; });
  await tuner.click();
  await expect.poll(() => inPage(page, () => window.__midi.sim.tuner_on)).toBe(true);
});

test("Rename: emptying the field, or a character the pedal doesn't take, also drops the name being checked", async ({ page }) => {
  await connected(page);
  await menu(page, 5, "Rename “Patch 05”…");
  const field = dlg(page).getByRole("textbox"), go = button(dlg(page), "Rename slot 06");
  for (const bad of ["", "No/good"]) {
    await field.fill("Wrong Name");
    await field.fill(bad);
    await page.waitForTimeout(500);  // the check starts 250 ms after the last change
    await expect(go).toBeDisabled();
  }
  await field.fill("Right Name");
  await expect(go).toBeEnabled();
});

test("a double click on Erase erases once and reports it", async ({ page }) => {
  await connected(page);
  await menu(page, 6, "Erase…");
  await button(dlg(page), "Erase patch 07").dblclick();
  await result(page, "Slot 07 written — verified");
  expect(await inPage(page, () => window.__midi.sim.writes)).toEqual([6]);
  await done(page);
});

test("Cancel stops an Erase that is still waiting for the pedal", async ({ page }) => {
  await connected(page);
  await slow(page, 150);
  await menu(page, 6, "Erase…");
  await button(dlg(page), "Erase patch 07").click();
  await button(dlg(page), "Cancel").click();
  await page.waitForTimeout(2500);
  expect(await inPage(page, () => window.__midi.sim.writes)).toEqual([]);
  await expect(dlg(page)).not.toBeVisible();
});

test("Save as, left open while the pedal was away, saves nothing and says why", async ({ page }) => {
  await connected(page);
  await button(page, "Rename").click();
  await page.getByLabel("Patch name").fill("My draft");
  await button(page, "Save as…").click();
  await inPage(page, () => { window.__midi.unplug(); window.__midi.replug(); });
  await expect(page.locator(".editor .banner")).toBeVisible();
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  await button(dlg(page), "Review…").click();
  await expect(dlg(page)).not.toBeVisible();
  await expect(page.locator(".toast").last()).toContainText("so nothing was saved");
});

test("Load .bin: after a file that is too large, the one picked before no longer counts", async ({ page }) => {
  await connected(page);
  await menu(page, 7, "Load a patch file here…");
  await dlg(page).getByRole("tab", { name: "From this computer" }).click();
  const input = dlg(page).locator('input[type="file"]');
  await input.setInputFiles("tests/fixtures/slot-27.bin");
  await expect(dlg(page)).toContainText("slot-27.bin will be checked like any patch file.");
  await input.setInputFiles({ name: "big.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(5000) });
  await expect(dlg(page)).toContainText("That file is too large to be a patch.");
  await button(dlg(page), "Review and write…").click();
  await expect(dlg(page)).toContainText("Choose a patch first.");
});

test.describe("untested firmware", () => {
  test.use({ midi: { firmware: "1.30" } });
  test("keyboard focus stays on a banner's button when the pedal changes patch", async ({ page }) => {
    await connected0(page);
    await page.locator(".switch-btn").focus();
    await inPage(page, () => window.__midi.sim._select(3));
    await expect(kicker(page)).toHaveText("04");
    await expect(page.locator(".switch-btn")).toBeFocused();
  });
});
const connected0 = async (page) => { await page.goto("/app.html"); await expect(page.locator("#status-text")).toContainText("Connected"); };

test.describe("with an HX One plugged in too", () => {
  test.use({ midi: { names: ["ZOOM MS Plus Series MIDI 1 32:0"], hx: { name: "HX One MIDI 1 24:0" } } });
  const zoom = async (page) => {
    await page.goto("/app.html");
    await page.locator(".state-screen").getByRole("button", { name: "ZOOM MS-50G+" }).click();
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  };

  test("unplugging the MS-50G+ keeps this page on it, and offers the HX One", async ({ page }) => {
    await zoom(page);
    // a browser may deliver the two ports' events one by one
    await inPage(page, async () => {
      const { access, pedalPorts: [pair] } = window.__midi;
      for (const p of [pair.input, pair.output]) {
        p.state = "disconnected"; p.connection = "pending";
        (p.type === "input" ? access.inputs : access.outputs).delete(p.id);
        access._fire(p);
        await new Promise((r) => { setTimeout(r, 30); });
      }
    });
    await expect(page.locator("#main .state-screen h2")).toHaveText("Pedal not found");
    await page.waitForTimeout(500);
    await expect(page.locator("#main .state-screen h2")).toHaveText("Pedal not found");
    expect(await inPage(page, () => window.__hx.received.length)).toBe(0);
    await page.locator("#btn-device").click();  // "Switch to HX One"
    await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 10000 });
  });

  test("Switch to HX One asks about an unsaved draft; Keep editing stays", async ({ page }) => {
    await zoom(page);
    await button(page, "Rename").click();
    await page.getByLabel("Patch name").fill("My draft");
    for (const no of [() => button(dlg(page), "Keep editing").click(), () => page.keyboard.press("Escape")]) {
      await page.locator("#btn-device").click();
      await expect(dlg(page).locator("p")).toHaveText("Your unsaved changes to patch 01 will be lost.");
      await no();
      await expect(dlg(page)).not.toBeVisible();
      await expect(page.getByLabel("Patch name")).toHaveValue("My draft");
    }
    await page.locator("#btn-device").click();
    await button(dlg(page), "Switch and lose the changes").click();
    await expect(page.locator("#status-text")).toHaveText(hxStatus("000"), { timeout: 10000 });
  });
});

for (const width of [360, 375]) {
  test.describe(`${width} px wide`, () => {
    test.use({ viewport: { width, height: 740 } });
    test("the editor and its effect list fit", async ({ page }) => {
      await connected(page);
      await press(page, "Rename");
      await expect(page.locator(".editor")).toBeVisible();
      const wide = () => inPage(page, () => {
        const w = document.documentElement.clientWidth;
        return [...document.querySelectorAll(".editor, .editor *, #effect-picker, #effect-picker *, #bar *")].filter((e) => !e.closest(".cats")).filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > w + 1 || r.left < -1); })
          .map((e) => e.className || e.tagName).slice(0, 5);
      });
      expect(await wide()).toEqual([]);
      await page.locator(".board .add").click();
      await expect(page.locator("#effect-picker")).toBeVisible();
      expect(await wide()).toEqual([]);
    });
  });
}
