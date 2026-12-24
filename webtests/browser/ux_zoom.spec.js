// docs/ux AC5-AC13a, ADR-X1 to ADR-X3: the MS-50G+'s pedalboard without an edit mode. What the pedal plays (its edit buffer)
// and what it has stored are read from the simulator, never from the page.
import { test, expect, connected, inPage, dlg, button, result, done, STATUS } from "./walk.js";

const pedal = (page) => inPage(page, () => { const s = window.__midi.sim, hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); return { current: s.current, plays: hex(s.playing()), stored: hex(s.slots[s.current]), writes: s.writes.length, edited: s.buffer !== null }; });
const live = (page) => inPage(page, () => window.__midi.received.filter((m) => /^f052006e642000(?!640[^2])/.test(m)).length);
const bar = (page, id) => page.locator(`#bar-${id}`);
const state = (page) => page.locator("#bar .state");
const row = (page, n) => page.locator(`.row[data-slot="${n}"] .play`);
const play = async (page, n) => { await row(page, n).click(); await expect(page.locator("#main .head .num")).toHaveText(String(n + 1).padStart(2, "0")); await expect(state(page)).not.toHaveText("Switching…"); };
const knob = (page, i = 0) => page.locator('.ped .ctl [role="slider"]').nth(i);
const pedMenu = async (page, i, item) => { await page.locator(`.ped[data-effect="${i}"] .ped-more`).click(); await page.getByRole("menuitem", { name: item, exact: true }).click(); };
const effects = (page) => page.locator(".ped h2").allTextContents();
const HEARD = "You're hearing your edits", DRAFT = "Save to hear your edits", SAVED = "Saved on the pedal";
const six = 2;  // a patch with six effects, and 1 with five

test("AC6, AC7, AC9, AC12: a turn is heard at once and marked; undo and redo send it back and forth, one gesture a step", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  const start = await pedal(page);
  await expect(state(page)).toHaveText(SAVED);
  await expect(bar(page, "undo")).toBeDisabled();
  await knob(page).focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowUp");
  await expect(state(page)).toHaveText(HEARD);
  await expect.poll(async () => (await pedal(page)).plays).not.toBe(start.plays);
  await expect(page.locator(".ped .ctl.changed")).toHaveCount(1);
  await expect(knob(page)).toHaveAccessibleDescription(/changed/i);
  await page.locator(".ped .onoff").nth(1).click();
  await page.locator("#tempo").focus();
  await page.keyboard.press("ArrowUp");
  await expect(page.locator("#tempo")).toHaveClass(/changed/);
  await page.locator("#main h1").click();
  for (const _ of [1, 2, 3]) { await page.keyboard.press("Control+z"); await expect(state(page)).not.toHaveText("Switching…"); }
  await expect(bar(page, "undo")).toBeDisabled();
  await expect.poll(async () => (await pedal(page)).plays).toBe(start.stored);
  await expect(page.locator(".ped .ctl.changed")).toHaveCount(0);
  await bar(page, "redo").click();
  await expect(page.locator(".ped .ctl.changed")).toHaveCount(1);
  expect((await pedal(page)).writes).toBe(0);
});

test("AC5: a value is typed, refused out of range, and goes back to its default", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  const c = page.locator(".ped .ctl").filter({ has: page.getByRole("slider") }).first(), k = c.getByRole("slider");
  const max = Number(await k.getAttribute("aria-valuemax")), min = Number(await k.getAttribute("aria-valuemin"));
  await k.press("Home");
  await expect(k).toHaveAttribute("aria-valuenow", String(min));
  await k.press("Enter");
  await c.locator("input").fill("99999");
  await c.locator("input").press("Enter");
  await expect(c.getByRole("alert")).not.toBeEmpty();
  await c.locator("input").press("Escape");
  await k.press("End");
  await expect(k).toHaveAttribute("aria-valuenow", String(max));
  await k.press("Delete");
  const def = await k.getAttribute("aria-valuenow");
  await k.press("End");
  await k.dblclick();
  await expect(k).toHaveAttribute("aria-valuenow", def);
});

test("AC10, AC11: compare plays what's saved, locked, and the edits come back; A/B switches two versions", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await expect.poll(async () => { const p = await pedal(page); return p.plays !== p.stored; }).toBe(true);
  const mine = (await pedal(page)).plays;
  await bar(page, "compare").click();
  await expect(state(page)).toHaveText("Playing the saved version. Your edits are kept.");
  await expect.poll(async () => { const p = await pedal(page); return p.plays === p.stored; }).toBe(true);
  await expect(knob(page)).toHaveAttribute("aria-disabled", "true");
  await bar(page, "compare").click();
  await expect.poll(async () => (await pedal(page)).plays).toBe(mine);
  // B starts as a copy of A
  const ab = page.getByRole("radiogroup", { name: "Two versions to switch between" });
  await ab.getByRole("radio", { name: "B" }).click();
  await expect(ab.getByRole("radio", { name: "B" })).toBeChecked();
  expect((await pedal(page)).plays).toBe(mine);
  await knob(page, 1).press(await knob(page, 1).getAttribute("aria-valuenow") === await knob(page, 1).getAttribute("aria-valuemax") ? "Home" : "End");
  await expect.poll(async () => (await pedal(page)).plays).not.toBe(mine);
  const other = (await pedal(page)).plays;
  await ab.getByRole("radio", { name: "A" }).click();
  await expect.poll(async () => (await pedal(page)).plays).toBe(mine);
  await ab.getByRole("radio", { name: "B" }).click();
  await expect.poll(async () => (await pedal(page)).plays).toBe(other);
});

test("AC12: Save on the playing patch stores what is heard, after a backup, and says so only once it is read back", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await expect.poll(async () => { const p = await pedal(page); return p.plays !== p.stored; }).toBe(true);
  const mine = (await pedal(page)).plays;
  await bar(page, "save").click();
  await button(dlg(page), "Save patch 02").click();
  await result(page, "Slot 02 written — verified");
  await done(page);
  await expect(state(page)).toHaveText(SAVED);
  const now = await pedal(page);
  // the same sound: the same bytes but for what a save itself sets (nothing in the effects)
  expect(now.current).toBe(1);
  expect(now.stored).toBe(mine);
});

test("AC12, AC10: when AUTO SAVE stored the change, the bar says so and Compare goes to the patch as it was opened", async ({ page }) => {
  await connected(page);
  await inPage(page, () => { window.__midi.sim.autosave_ms = 1000; });
  await play(page, 1);
  const start = (await pedal(page)).stored;
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await expect(state(page)).toHaveText("The pedal saved your changes", { timeout: 20_000 });
  expect((await pedal(page)).stored).not.toBe(start);
  await inPage(page, () => { window.__midi.sim.autosave_ms = null; });
  await expect(bar(page, "compare")).toHaveText("Compare with original");
  await bar(page, "compare").click();
  await expect.poll(async () => (await pedal(page)).plays).toBe(start);
  await bar(page, "compare").click();
  await expect.poll(async () => (await pedal(page)).plays).not.toBe(start);
});

test("AC8, AC9: add, change, move, reset and remove on the board: a draft, nothing sent until Save, every step undone", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  const names = await effects(page), sent = await live(page);
  await page.locator(".board .add").click();
  await page.locator("#effect-picker input").fill("tape echo 3");
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor")).toBeVisible();
  await expect(state(page)).toHaveText(DRAFT);
  const added = await effects(page);
  expect(added.length).toBe(names.length + 1);
  await pedMenu(page, 1, "Move left");
  expect(await effects(page)).toEqual([added[1], added[0], ...added.slice(2)]);
  await pedMenu(page, 0, "Remove");
  expect((await effects(page)).length).toBe(names.length);
  await knob(page).press("End");
  await page.getByLabel("Patch name").fill("My board");
  while (await bar(page, "undo").isEnabled()) await bar(page, "undo").click();
  expect(await effects(page)).toEqual(names);
  while (await bar(page, "redo").isEnabled()) await bar(page, "redo").click();
  await expect(page.getByLabel("Patch name")).toHaveValue("My board");
  const want = await effects(page);
  expect(await live(page)).toBe(sent);  // not one message to the pedal so far
  expect((await pedal(page)).writes).toBe(0);
  await bar(page, "save").click();
  await button(dlg(page), "Save patch 02").click();
  await result(page, "Slot 02 written — verified");
  await done(page);
  await expect(page.locator(".editor")).toHaveCount(0);
  await expect(page.locator("#main h1")).toHaveText("My board");
  expect(await effects(page)).toEqual(want);
  await expect(state(page)).toHaveText(SAVED);
});

test("ADR-X3: saving with A/B on keeps the version that wasn't saved", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  const ab = page.getByRole("radiogroup", { name: "Two versions to switch between" });
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await expect.poll(async () => { const p = await pedal(page); return p.plays !== p.stored; }).toBe(true);
  const a = (await pedal(page)).plays;
  await ab.getByRole("radio", { name: "B" }).click();
  await expect(ab.getByRole("radio", { name: "B" })).toBeChecked();
  await knob(page).press("Home");
  await expect.poll(async () => (await pedal(page)).plays).not.toBe(a);
  await bar(page, "save").click();
  await expect(dlg(page)).toContainText("Saves version B. Version A stays on this page, not saved.");
  await button(dlg(page), "Save patch 02").click();
  await result(page, "Slot 02 written — verified");
  await done(page);
  await ab.getByRole("radio", { name: "A" }).click();
  await expect.poll(async () => (await pedal(page)).plays).toBe(a);
  await expect(state(page)).toHaveText(HEARD);
});

test("AC24: Undo, Compare, Revert and A/B keep the keyboard's focus, so the same key goes back", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect.poll(async () => { const p = await pedal(page); return p.plays !== p.stored; }).toBe(true);
  const mine = (await pedal(page)).plays;
  await bar(page, "compare").focus();
  await page.keyboard.press("Enter");
  await expect(state(page)).toHaveText("Playing the saved version. Your edits are kept.");
  await expect(bar(page, "compare")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await pedal(page)).plays).toBe(mine);
  await expect(state(page)).toHaveText(HEARD);
  for (const id of ["undo", "redo", "revert"]) {
    await bar(page, id).focus();
    await page.keyboard.press("Enter");
    await expect(state(page)).not.toHaveText("Switching…");
    await expect(bar(page, id)).toBeFocused();
  }
  const ab = page.getByRole("radiogroup", { name: "Two versions to switch between" });
  await ab.getByRole("radio", { name: "A" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(ab.getByRole("radio", { name: "B" })).toBeFocused();
});

test("AC8: Reset puts an effect's controls at their defaults, as one step", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  const values = () => page.locator('.ped[data-effect="1"] .ctl [role="slider"]').evaluateAll((l) => l.map((k) => k.getAttribute("aria-valuenow")));
  const was = await values();
  await pedMenu(page, 1, "Reset to defaults");
  await expect.poll(values).not.toEqual(was);
  await bar(page, "undo").click();
  await expect.poll(values).toEqual(was);
  await expect(bar(page, "undo")).toBeDisabled();
});

test("a value that can't be taken holds up the save", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page, 1).press("End");
  const c = page.locator(".ped .ctl").filter({ has: page.getByRole("slider") }).first();
  await c.getByRole("slider").press("Enter");
  await c.locator("input").fill("99999");
  await bar(page, "save").click();
  await expect(c.getByRole("alert")).not.toBeEmpty();
  await expect(c.locator("input")).toBeFocused();
  await expect(dlg(page)).not.toBeVisible();
});

test("Save pressed while another patch is opened to edit saves nothing, and the draft works", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await inPage(page, () => { const s = window.__midi.sim, r = s.receive.bind(s); s.receive = (raw) => { setTimeout(() => r(raw), 40); }; });
  await page.locator('.row[data-slot="5"] .more').click();
  // both clicks in one go: a moment later the draft is open, with nothing to save, and Save is rightly off
  const wasOn = await page.getByRole("menuitem", { name: "Edit patch without playing it…" }).evaluate((item) => {
    const save = document.querySelector("#bar-save");
    item.click();
    const on = !save.disabled;
    save.click();
    return on;
  });
  expect(wasOn).toBe(true);
  await expect(page.locator(".editor")).toBeVisible();
  await expect(dlg(page)).not.toBeVisible();
  await expect(page.locator("#main .head .num")).toHaveText("06");
  await knob(page).press("Home");
  await expect(state(page)).toHaveText(DRAFT);
});

test("AC8: a pedal is dragged to another place, and six is the most", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await connected(page);
  await play(page, six);
  await expect(page.locator(".board .add")).toHaveCount(0);
  const before = await effects(page);
  const from = await page.locator(".ped h2").first().boundingBox(), to = await page.locator(".ped").nth(2).boundingBox();
  await page.mouse.move(from.x + 5, from.y + 5);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 20, to.y + 60, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => effects(page)).toEqual([before[1], before[2], before[0], ...before.slice(3)]);  // the patch is read first
});

test("AC1 of ADR-X1: a knob turned just before an effect is added is in the draft", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await inPage(page, () => { const s = window.__midi.sim, r = s.receive.bind(s); s.receive = (raw) => { setTimeout(() => r(raw), 25); }; });
  await knob(page).focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  const now = await knob(page).getAttribute("aria-valuenow");
  await pedMenu(page, 1, "Move left");
  await expect(page.locator(".editor")).toBeVisible();
  await expect(page.locator('.ped[data-effect="1"] .ctl [role="slider"]').first()).toHaveAttribute("aria-valuenow", now);
});

test("AC13: edits left on a patch are offered on the way back; Dismiss drops them", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await expect.poll(async () => { const p = await pedal(page); return p.plays !== p.stored; }).toBe(true);
  const mine = (await pedal(page)).plays;
  await play(page, six);
  await play(page, 1);
  const p = await pedal(page);
  expect(p.plays).toBe(p.stored);  // the pedal had dropped them
  const back = page.locator(".back");
  await expect(back).toContainText("You changed this patch earlier and didn't save it.");
  // closing the page now would lose them: it asks
  expect(await page.evaluate(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })).toBe(true);
  await button(back, "Bring back your edits").click();
  await expect.poll(async () => (await pedal(page)).plays).toBe(mine);
  await expect(back).toHaveCount(0);
  await play(page, six);
  await play(page, 1);
  await button(page.locator(".back"), "Dismiss").click();
  await expect(page.locator(".back")).toHaveCount(0);
  await expect(state(page)).toHaveText(SAVED);
});

test("AC13: a draft survives an unplug: Continue, then Save", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  const was = await effects(page), want = [was[1], was[0], ...was.slice(2)];
  await pedMenu(page, 1, "Move left");
  await expect.poll(() => effects(page)).toEqual(want);  // the draft opens first
  await inPage(page, () => window.__midi.unplug());
  await expect(page.locator(".editor .banner")).toContainText("Your draft is kept on this page until it's back.");
  await page.keyboard.press("Control+z");  // off while the pedal is away
  expect(await effects(page)).toEqual(want);
  await inPage(page, () => window.__midi.replug());
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  await button(page, "Continue with my draft").click();
  expect(await effects(page)).toEqual(want);
  await bar(page, "save").click();
  await button(dlg(page), "Save patch 02").click();
  await result(page, "Slot 02 written — verified");
  await done(page);
  expect(await effects(page)).toEqual(want);
});

test("AC8: playing another patch asks about the draft first; another patch is edited without being played", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await pedMenu(page, 1, "Move left");
  await row(page, 5).click();
  await expect(dlg(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".editor")).toBeVisible();
  expect((await pedal(page)).current).toBe(1);
  await bar(page, "close").click();
  await button(dlg(page), "Discard").click();
  await page.locator('.row[data-slot="5"] .more').click();
  await page.getByRole("menuitem", { name: "Edit patch without playing it…" }).click();
  await expect(page.locator("#main .head .num")).toHaveText("06");
  await expect(page.locator(".editor")).toBeVisible();
  expect((await pedal(page)).current).toBe(1);
  await bar(page, "close").click();
  await expect(page.locator("#main .head .num")).toHaveText("02");
});

test("AC13a: Tap sets the tempo of the last taps", async ({ page }) => {
  await connected(page);
  await page.locator("#btn-tap").evaluate(async (b) => { for (let i = 0; i < 5; i++) { b.click(); await new Promise((r) => { setTimeout(r, 400); }); } });
  const bpm = Number(await page.locator("#tempo").getAttribute("aria-valuenow"));
  expect(bpm).toBeGreaterThan(130);
  expect(bpm).toBeLessThan(155);
  await expect.poll(async () => (await pedal(page)).edited).toBe(true);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 800 } });
  test("what the bar has no room for is in More; List opens the patches", async ({ page }) => {
    await connected(page);
    await page.locator("#btn-list").click();
    await expect(page.locator("#rail-search")).toBeFocused();
    await play(page, 1);
    await expect(page.locator("#rail")).not.toBeInViewport();
    const start = await pedal(page), more = async (item) => { await page.locator("#main .head-more").click(); await page.getByRole("menuitem", { name: item, exact: true }).click(); };
    await knob(page).press("End");
    await expect.poll(async () => (await pedal(page)).plays).not.toBe(start.plays);
    const mine = (await pedal(page)).plays;
    await bar(page, "undo").click();
    await expect.poll(async () => (await pedal(page)).plays).toBe(start.plays);
    await more("Redo");
    await expect.poll(async () => (await pedal(page)).plays).toBe(mine);
    await more("Revert");
    await expect.poll(async () => (await pedal(page)).plays).toBe(start.plays);
  });
});

test("an open menu isn't replaced by news from the pedal that doesn't change it: a click on it always lands", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await page.locator('.ped[data-effect="1"] .ped-more').click();
  const item = page.getByRole("menuitem", { name: "Move left" }), first = await item.elementHandle();
  const was = await page.locator('.ped[data-effect="1"] .ctl [role="slider"]').first().getAttribute("aria-valuenow");
  const no = Number(await page.locator('.ped[data-effect="1"] .ctl').filter({ has: page.getByRole("slider") }).first().getAttribute("data-no"));
  await inPage(page, ([n, v]) => window.__midi.sim._live(Uint8Array.of(0x64, 0x20, 0x00, 1, n, v, 0, 0xF7)), [no, was === "3" ? 4 : 3]);
  await expect(page.locator('.ped[data-effect="1"] .ctl [role="slider"]').first()).not.toHaveAttribute("aria-valuenow", was);
  expect(await first.evaluate((e) => e.isConnected)).toBe(true);
});

test("edits left on a patch stay on offer when a rename of it is refused, and when it is done", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await expect.poll(async () => { const p = await pedal(page); return p.plays !== p.stored; }).toBe(true);
  await play(page, six);
  const rename = async (name) => {
    await page.locator('.row[data-slot="1"] .more').click();
    await page.getByRole("menuitem", { name: /^Rename/ }).click();
    await dlg(page).locator("input").fill(name);
    await dlg(page).locator(".btn.primary").click();
    await expect(dlg(page).locator(".result .head")).toHaveText(/^Slot 02( written|:)/, { timeout: 30000 });
    const said = await dlg(page).locator(".result .head").textContent();
    await done(page);
    return said;
  };
  await inPage(page, () => {  // refused, and nothing stored
    const s = window.__midi.sim;
    s.before = (raw) => { if (raw[4] !== 0x45) return undefined; s.reply(Uint8Array.of(0xF0, 0x52, 0x00, 0x6E, 0x00, 0x0A, 0xF7)); return "drop"; };
  });
  expect(await rename("Other")).not.toContain("verified");
  await inPage(page, () => { window.__midi.sim.before = null; });
  expect(await rename("Another")).toContain("verified");
  await play(page, 1);
  await expect(page.locator(".back")).toContainText("You changed this patch earlier and didn't save it.");
});

test("a held Enter on Compare is one press; a patch that can't be read again is said so", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await bar(page, "compare").focus();
  await page.keyboard.down("Enter");
  for (let i = 0; i < 10; i++) { await page.keyboard.down("Enter"); await page.waitForTimeout(40); }
  await page.keyboard.up("Enter");
  await expect(state(page)).toHaveText("Playing the saved version. Your edits are kept.");
  await page.keyboard.press("Enter");
  await expect(state(page)).toHaveText(HEARD);
  await bar(page, "undo").click();
  await inPage(page, () => { window.__midi.sim.before = (raw) => (raw[4] === 0x46 ? "drop" : undefined); });
  await expect(state(page)).toHaveText("Can't read what's saved", { timeout: 30000 });
  await inPage(page, () => { window.__midi.sim.before = null; });
});

test("a held Enter on Save stops at the review; Done closes the result for good", async ({ page }) => {
  await connected(page);
  await play(page, 1);
  await knob(page).press("End");
  await expect(state(page)).toHaveText(HEARD);
  await inPage(page, () => { const s = window.__midi.sim, r = s.receive.bind(s); s.receive = (raw) => { setTimeout(() => r(raw), 15); }; });
  await bar(page, "save").focus();
  for (let i = 0; i < 25; i++) { await page.keyboard.down("Enter"); await page.waitForTimeout(40); }
  await page.keyboard.up("Enter");
  await expect(button(dlg(page), "Save patch 02")).toBeFocused();
  expect((await pedal(page)).writes).toBe(0);
  await page.keyboard.press("Enter");
  // pressed as soon as it is there, and never back
  await page.evaluate(() => new Promise((resolve) => {
    const look = () => { const b = [...document.querySelectorAll("#dlg button")].find((x) => x.textContent === "Done"); if (b && document.getElementById("dlg").open) { b.click(); resolve(); } else setTimeout(look, 1); };
    look();
  }));
  for (let i = 0; i < 30; i++) { expect(await page.evaluate(() => document.getElementById("dlg").open)).toBe(false); await page.waitForTimeout(100); }
});
