// docs/ux AC16-AC20: finding patches, favourites and set lists kept in this browser, tips, explanations and starting points.
import { test, expect, connected, hxStatus, inPage, ctl, dlg, button } from "./walk.js";

const HX = { names: [], hx: { name: "HX One MIDI 1 24:0", current: 10 } };
const hxConnected = async (page) => { await page.goto("/app.html"); await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 15000 }); await expect(page.locator(".plate .ctl").first()).toBeVisible(); };
const slots = (page) => page.locator("#rows .row").evaluateAll((l) => l.map((r) => Number(r.dataset.slot)));

test("AC16: the Zoom's list: a colour for each effect, search by name, effect, original and kind, and by kind", async ({ page }) => {
  await connected(page);
  await expect(page.locator('.row[data-slot="0"] .mark')).toHaveCount(await page.locator(".ped").count());
  const effect = await page.locator(".ped h2").first().textContent(), title = await page.locator(".ped h2").first().getAttribute("title");
  const kind = await page.locator(".ped .ped-title p").first().textContent();
  const like = /Modelled on (.+)$/.exec(title)?.[1];
  for (const q of [effect, kind, ...(like ? [like] : [])]) {
    await page.keyboard.press("/");
    await expect(page.locator("#rail-search")).toBeFocused();
    await page.keyboard.type(q);
    expect((await slots(page))[0], q).toBe(0);
    await page.keyboard.press("Escape");
    await expect(page.locator("#rows .row")).toHaveCount(100);
    await page.locator("#main h1").click();
  }
  await page.locator("#rail-search").fill("Patch 42");
  expect(await slots(page)).toEqual([42]);
  await page.locator("#rail-search").press("Enter");
  await expect(page.locator("#main .head .num")).toHaveText("43");
  await page.locator("#rail-search").fill("nothing like this");
  await expect(page.locator(".rail-none")).toHaveText("Nothing matches “nothing like this”.");
  await page.locator("#rail-search").fill("");
  await page.getByRole("radio", { name: "By kind" }).click();
  await expect(page.locator(".rgroup").first()).toBeVisible();
});

test("AC17: Zoom favourites and a set list survive a reload and say where they are kept", async ({ page }) => {
  await connected(page);
  await page.getByRole("button", { name: "Favourite", exact: true }).click();
  await expect(page.getByRole("button", { name: "Favourite", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.locator("#main .head-more").click();
  await page.getByRole("menuitem", { name: "Set lists…" }).click();
  await button(dlg(page), "New set list").click();
  await dlg(page).getByLabel("Name").fill("Friday");
  await button(dlg(page), "New set list").click();  // the first click counts, though it also ends the typing
  await expect(dlg(page).getByLabel("Set list to edit").locator("option")).toHaveText(["Friday", "Set list 2"]);
  await button(dlg(page), "Delete this set list").press("Enter");
  for (const n of ["7", "2", "4"]) await dlg(page).getByLabel("Add to the set list").selectOption(n);
  await button(dlg(page), "Move 05 Patch 04 up").press("Enter");
  await expect(button(dlg(page), "Move 05 Patch 04 up")).toBeFocused();
  await button(dlg(page), "Remove 08 Patch 07").click();
  await expect(dlg(page).locator(".pick .two")).toHaveText(["05 Patch 04", "03 Patch 02"]);
  await expect(dlg(page)).toContainText("Set lists and favourites stay in this browser.");
  await button(dlg(page), "Done").click();
  await expect(dlg(page)).toBeHidden();  // closed means kept
  await page.reload();
  await expect(page.locator("#status-short")).toHaveText("Connected · firmware 1.40", { timeout: 15000 });
  await page.getByRole("radio", { name: "Favourites" }).click();
  expect(await slots(page)).toEqual([0]);
  await page.locator("#btn-stage").click();
  await page.getByLabel("Set list").selectOption({ label: "Friday" });
  await expect(page.locator(".stage-set button")).toHaveText(["05 Patch 04", "03 Patch 02"]);
});

test("AC18, AC20: the Zoom's tip and explanation, and a starting point heard at once as one undo step", async ({ page }) => {
  await connected(page);
  let found = null;
  for (const knob of await page.locator('.ped .ctl [role="slider"]').all()) {
    await knob.focus();
    await expect(page.locator(".tip")).not.toBeEmpty();
    if (!(await page.locator("#explain").count())) { await page.keyboard.press("?"); await expect(page.locator("#explain")).toBeVisible(); await knob.focus(); }
    await expect(page.locator("#explain p").nth(1)).not.toBeEmpty();
    if (await page.locator(".starts button:enabled").count()) { found = knob; break; }
  }
  expect(await page.locator("#rail").evaluate((r) => r.offsetWidth)).toBeLessThan(80);  // the list is numbers now
  expect(found, "a control with starting points").not.toBeNull();
  const values = () => page.locator('.ped .ctl [role="slider"]').evaluateAll((l) => l.map((k) => k.getAttribute("aria-valuenow")));
  const before = await values(), sent = (await inPage(page, () => window.__midi.received)).length;
  for (const b of await page.locator(".starts button").all()) { await b.click(); await page.waitForTimeout(300); if ((await values()).join() !== before.join()) break; }
  expect(await values()).not.toEqual(before);
  expect((await inPage(page, () => window.__midi.received)).length).toBeGreaterThan(sent);
  await page.locator("#bar-undo").click();
  await expect.poll(values).toEqual(before);
});

test.describe("HX One", () => {
  test.use({ midi: HX });
  test("AC16, AC17: search by the original and by kind; a favourite after a reload", async ({ page }) => {
    await hxConnected(page);
    for (const [q, want] of [["DM-2", 10], ["Adriatic", 10], ["wah", 15]]) {
      await page.locator("#rail-search").fill(q);
      expect(await slots(page), q).toContain(want);
      expect((await slots(page)).length, q).toBeLessThan(40);
    }
    await page.locator("#rail-search").fill("");
    await page.getByRole("button", { name: "Favourite", exact: true }).click();
    await page.reload();
    await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 15000 });
    await page.getByRole("radio", { name: "Favourites" }).click();
    expect(await slots(page)).toEqual([10]);
  });

  test("AC18, AC20: the explanation follows the control; a starting point is one undo step, off while comparing", async ({ page }) => {
    await hxConnected(page);
    const time = ctl(page, "Time").getByRole("slider");
    await time.focus();
    await expect(page.locator(".tip")).toContainText("Time 360 ms.");
    await page.locator("#bar-explain").click();
    const panel = page.locator("#explain");
    await expect(panel.locator("h2")).toHaveText("Time");
    await ctl(page, "Feedback").getByRole("slider").focus();
    await expect(panel.locator("h2")).toHaveText("Feedback");
    await expect(panel.locator(".lowhigh > div")).toHaveCount(2);
    const read = () => page.locator(".plate .ctl .readout").allTextContents(), before = await read();
    await panel.getByRole("button", { name: /^Slapback/ }).click();
    const after = await read();
    expect(after).not.toEqual(before);
    await expect(ctl(page, "Time").locator(".readout")).toHaveText(/ms$/);
    await expect(page.locator(".state")).toHaveText("Save to hear your edits");
    expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
    await page.locator("#bar-undo").click();
    expect(await read()).toEqual(before);
    await page.locator("#bar-redo").click();
    await page.locator("#bar-compare").click();
    for (const b of await panel.locator(".starts button").all()) await expect(b).toBeDisabled();
    await page.locator("#bar-compare").click();
    expect(await read()).toEqual(after);
    // it stays open on the next visit; closing it is remembered too
    page.on("dialog", (d) => d.accept());
    await page.reload();
    await expect(panel).toBeVisible({ timeout: 15000 });
    await button(panel, "Close the explanation").click();
    await expect(page.locator("#bar-explain")).toBeFocused();
  });

  test("AC15: Revert is one undo step that keeps the focus; there is no A/B", async ({ page }) => {
    await hxConnected(page);
    await expect(page.getByRole("radiogroup", { name: "Two versions to switch between" })).toHaveCount(0);
    const read = () => page.locator(".plate .ctl .readout").allTextContents(), saved = await read();
    await ctl(page, "Time").getByRole("slider").press("End");
    await ctl(page, "Feedback").getByRole("slider").press("Home");
    const mine = await read();
    await page.locator("#bar-revert").focus();
    await page.keyboard.press("Enter");
    expect(await read()).toEqual(saved);
    await expect(page.locator("#bar-revert")).toBeFocused();
    await page.locator("#bar-undo").click();
    expect(await read()).toEqual(mine);
  });

  test("Revert while comparing goes back to controls that can be changed", async ({ page }) => {
    await hxConnected(page);
    const time = ctl(page, "Time").getByRole("slider");
    await time.press("End");
    await page.locator("#bar-compare").click();
    await expect(time).toHaveAttribute("aria-disabled", "true");
    await page.locator("#bar-revert").click();
    await expect(page.locator(".state")).toHaveText("Saved on the pedal");
    await expect(time).not.toHaveAttribute("aria-disabled", "true");
    await time.press("Home");
    await expect(page.locator(".state")).toHaveText("Save to hear your edits");
  });
});

// the owner, 2026-12-22: the mouse resting on a control says what it does, not only its name
const card = (page) => page.locator(".hover-card");
test("AC18: the mouse resting on a Zoom control says what it does; using it takes the card away", async ({ page }) => {
  await connected(page);
  const knob = page.locator('.ped .ctl:has([role="slider"])').first();
  await knob.hover();
  await expect(card(page).locator("h3")).toHaveText(await knob.locator(".ctl-label").getAttribute("data-full"));
  expect((await card(page).locator("p").first().textContent()).length).toBeGreaterThan(20);
  const r = await card(page).boundingBox(), v = page.viewportSize();
  expect(r.x >= 0 && r.y >= 0 && r.x + r.width <= v.width && r.y + r.height <= v.height).toBe(true);
  await page.mouse.down();
  await expect(card(page)).toHaveCount(0);
  await page.mouse.up();
  await page.mouse.move(2, 2);
  await knob.hover();
  await expect(card(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(card(page)).toHaveCount(0);
});
test.describe("HX One", () => {
  test.use({ midi: { names: [], hx: { name: "HX One MIDI 1 24:0", current: 60 } } });
  test("AC18: every position of Barberpole's Mode is told, on the card and in the panel", async ({ page }) => {
    await page.goto("/app.html");
    const mode = page.locator(".plate .ctl").filter({ has: page.locator('.ctl-label[data-full="Mode"]') });
    await mode.hover({ timeout: 15000 });
    await expect(card(page).locator("dt")).toHaveText(["Up", "Down", "Stereo"]);
    await expect(card(page).locator("dd").first()).toContainText("climbs");
    await mode.getByRole("radio", { name: "Stereo" }).focus();
    await expect(card(page)).toHaveCount(1);
    await page.keyboard.press("?");
    await expect(page.locator("#explain dt")).toHaveText(["Up", "Down", "Stereo"]);
    await expect(page.locator(".ctl [title], .ctl[title]")).toHaveCount(0);  // no second, smaller tooltip over it
  });
});
