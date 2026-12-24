// docs/hxone-ui spec U1-U5 and U7 (design R4, R5, R7, R8, R14, R19, R25, R28, R31): the HX One's layout A on
// the JS HX One simulator behind the fake Web MIDI layer, on page.clock (Firefox and Chromium).
import { test, expect, inPage, hxStatus, byNumber, ctl, guessed, tabTo, ownOrigin, tab, EXP, CONTROLS } from "./walk.js";

test.use({ midi: { names: [], hx: { name: "HX One MIDI 1 24:0", current: 10 } } });

const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"]`);
const name = (page) => page.getByLabel("Preset name");
const bar = (page, label) => page.locator("#bar").getByRole("button", { name: label });
const readout = (page, label) => ctl(page, label).locator(".readout");
const dial = (page, label) => ctl(page, label).getByRole("slider");
const selects = (page) => inPage(page, () => window.__hx.selects);
const reads = (page) => inPage(page, () => window.__hx.received.filter((h) => /^f000010c25054d01..00000b000c/.test(h)).length);

async function connected(page) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 10000 });
  await expect(name(page)).toHaveValue("Adriatic Delay");
}

test("U3: the rail by keyboard alone: search, arrows that wrap and open, Enter on a row that selects on the pedal", async ({ page }) => {
  await connected(page);
  // by kind: paint, count, and the pedal's preset marked in the open group
  await expect(page.locator("#rows .row")).toHaveCount(128);
  await page.getByRole("radio", { name: "By kind" }).click();
  await expect(page.locator(".rgroup.cat-delay summary")).toHaveText(/Delay\s*26/);
  await expect(page.locator(".rgroup[open]")).toHaveCount(1);
  await expect(row(page, 10).locator(".hx-cur")).toHaveCount(1);
  // / searches, by preset name or model; Escape clears
  await page.keyboard.press("/");
  await expect(page.locator("#rail-search")).toBeFocused();
  await page.keyboard.type("wah");
  await expect(row(page, 15)).toBeVisible();
  await expect(row(page, 10)).toHaveCount(0);
  await expect(page.locator("#rows .rname", { hasText: "Wah" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#rows .row")).toHaveCount(128);
  // Tab reaches the list at the open preset; ↓ and ↑ move in the order shown and open what they land on
  await page.keyboard.press("Tab");
  await expect(page.getByRole("radio", { name: "By kind" })).toBeFocused();
  await tabTo(page, "#rows .play");
  await expect(row(page, 10).locator(".play")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(row(page, 11).locator(".play")).toBeFocused();
  await expect(name(page)).toHaveValue("Transistor Tape");
  await expect(page.locator(".plate .ctl").first()).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(name(page)).toHaveValue("Simple Delay");  // 017: the next delay, not the next number
  expect(await selects(page)).toEqual([]);  // arrows never switch the pedal (R31)
  await page.keyboard.press("Enter");
  await expect(page.locator("#status-text")).toHaveText(hxStatus("017"));
  expect(await selects(page)).toEqual([17]);
  await expect(row(page, 17).locator(".hx-cur")).toHaveCount(1);
  // by number, the ends wrap
  await tabTo(page, "#list-tabs [aria-checked=true]", { back: true });
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("radio", { name: "All", exact: true })).toBeFocused();
  await page.keyboard.press("/");
  await page.keyboard.type("000");
  await page.keyboard.press("Enter");  // opens the match in the editor; the pedal stays where it is (R36)
  await expect(name(page)).toHaveValue("Glow Plug");
  expect(await selects(page)).toEqual([17]);
  await expect(page.locator("#status-text")).toHaveText(hxStatus("017"));
  await page.keyboard.press("Escape");
  await tabTo(page, "#rows .play");
  await expect(row(page, 0).locator(".play")).toBeFocused();
  await page.keyboard.press("Enter");  // the list selects it
  await expect(page.locator("#status-text")).toHaveText(hxStatus("000"));
  await page.keyboard.press("ArrowUp");
  await expect(row(page, 127).locator(".play")).toBeFocused();
  await expect(name(page)).toHaveValue("Spin Cycle");
  await page.keyboard.press("ArrowDown");
  await expect(row(page, 0).locator(".play")).toBeFocused();
  expect(await selects(page)).toEqual([17, 0]);
  ownOrigin(page);
});

test("R28: running through the rail reads only the preset it rests on", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await row(page, 10).locator(".play").focus();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  const before = await reads(page);
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowDown");
  expect(await reads(page)).toBe(before);
  await page.clock.resume();
  await expect(page.locator(".plate .ctl").first()).toBeVisible();
  await expect(name(page)).toHaveValue("UK Wah 846");
  expect(await reads(page)).toBe(before + 1);
});

test("U4: the model browser: opens on the model's category, searches, arrows and Enter pick, Esc closes, then the safe write", async ({ page }) => {
  await connected(page);
  const change = page.getByRole("button", { name: "Change model" });
  await change.focus();
  await page.keyboard.press("Enter");
  const mb = page.locator("#model-browser");
  await expect(mb.getByLabel("Search models")).toBeFocused();
  await expect(mb.locator(".cats [aria-current=true]")).toHaveText(/Delay\s*26/);
  await expect(mb.locator("[aria-selected=true] .nm")).toHaveText("Adriatic DelayCurrent");
  await expect(mb.getByRole("button", { name: "The current model" })).toBeDisabled();
  // Esc closes and gives the focus back
  await page.keyboard.press("Escape");
  await expect(mb).toHaveCount(0);
  await expect(change).toBeFocused();
  await page.keyboard.press("Enter");
  // by the original's name; the arrows move, across categories
  await page.keyboard.type("roland");
  await expect(mb.locator(".mcard .bo").first()).toHaveText(/Roland/);
  for (const t of await mb.locator(".mcard").allTextContents()) expect(t).toMatch(/roland/i);
  const first = await mb.locator("[aria-selected=true]").getAttribute("data-model");
  await page.keyboard.press("ArrowDown");
  expect(await mb.locator("[aria-selected=true]").getAttribute("data-model")).not.toBe(first);
  // Tab stays inside, through the categories
  await mb.getByLabel("Search models").fill("");
  await tabTo(page, ".cats .cat-wah");
  await page.keyboard.press("Enter");
  await expect(mb.locator(".models h3").first()).toHaveText("Wah");
  await mb.getByLabel("Search models").fill("cosmos");
  await mb.getByLabel("Search models").focus();
  await expect(mb.locator(".detail h3")).toHaveText("Cosmos Echo");
  await expect(mb.locator(".detail .bo")).toHaveText("Based on Roland RE-201 Space Echo");
  await expect(mb.locator(".detail dd")).toHaveText(["Delay", "16, on 6 pages", "Stereo, Mono"]);
  await page.keyboard.press("Enter");
  // the confirmation, then the safe write (010 is the pedal's current preset: asked too)
  const dlg = page.locator("#dlg");
  await expect(dlg.locator("p").first()).toHaveText("Change 010 to Cosmos Echo? Its parameters and FLUX settings go to their defaults; the name is kept.");
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
  await dlg.getByRole("button", { name: "Change model" }).click();
  await dlg.getByRole("button", { name: "Write anyway" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Changed 010 to Cosmos Echo, checked", { timeout: 10000 });
  await expect(page.locator(".silk")).toHaveText("Cosmos Echo");
  expect(await inPage(page, () => window.__hx.writes)).toEqual([10]);
});

test("U5: a knob: drag, Shift-drag, wheel, keys, double-click to reset, and a typed value, refused out of range", async ({ page }) => {
  await connected(page);
  const d = dial(page, "Scale");
  await expect(readout(page, "Scale")).toHaveText("75%");
  const box = await d.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 50, { steps: 5 });  // 50 px down: a quarter of the range
  await expect(readout(page, "Scale")).toHaveText("50%");
  await page.mouse.up();
  await page.mouse.move(x, y);
  await page.keyboard.down("Shift");
  await page.mouse.down();
  await page.mouse.move(x, y - 100, { steps: 4 });  // Shift: ten times finer
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect(readout(page, "Scale")).toHaveText("55%");
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 100);
  await expect(readout(page, "Scale")).toHaveText("54%");
  await d.focus();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(readout(page, "Scale")).toHaveText("56%");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");  // never past the end
  await expect(readout(page, "Scale")).toHaveText("100%");
  await expect(d).toHaveAttribute("aria-valuetext", "100%");
  await d.dblclick();
  await expect(readout(page, "Scale")).toHaveText("75%");  // the model's default, and the saved value: no longer edited
  await expect(ctl(page, "Scale")).not.toHaveClass(/changed/);
  // typed, in the unit shown; out of range: the message, and the old value stays
  await readout(page, "Time").click();
  const field = ctl(page, "Time").locator("input");
  await field.fill("250");
  await field.press("Enter");
  await expect(readout(page, "Time")).toHaveText("250 ms");
  await readout(page, "Time").click();
  await field.fill("9 s");
  await field.press("Enter");
  await expect(ctl(page, "Time").getByRole("alert")).toHaveText("Time must be 20 ms to 1.8 s.");
  await field.press("Escape");
  await expect(readout(page, "Time")).toHaveText("250 ms");
  // the other kinds: a segmented control, a switch and a stepper
  await ctl(page, "BBD size").getByRole("radio", { name: "1024" }).click();
  await expect(ctl(page, "BBD size").getByRole("radio", { name: "1024" })).toBeChecked();
  await ctl(page, "Tempo sync").getByRole("radio", { name: "Off" }).click();
  await expect(ctl(page, "Tempo sync").getByRole("radio", { name: "Off" })).toBeChecked();
  await ctl(page, "Sync").getByRole("button", { name: "Next Sync" }).click();
  await expect(ctl(page, "Sync").locator(".list-value")).toHaveText("1/4 Triplet");
});

test("U5: a typed value is taken on leaving the field; as shown, it changes nothing; refused, it stays and isn't saved", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await inPage(page, () => { const b = window.__hx.presets[11]; new DataView(b.buffer, b.byteOffset).setFloat32(28, 0.3337, true); });
  await row(page, 11).locator(".play").click();
  await expect(name(page)).toHaveValue("Transistor Tape");
  const time = ctl(page, "Time"), field = time.locator("input"), state = page.locator(".state");
  await expect(readout(page, "Time")).toHaveText("334 ms");
  const exact = await dial(page, "Time").getAttribute("aria-valuenow");
  // Enter, or leaving, with the text as shown: the exact value stays, and nothing is edited
  await readout(page, "Time").click();
  await page.keyboard.press("Enter");
  await readout(page, "Time").click();
  await dial(page, "Mix").focus();
  await expect(field).toHaveCount(0);
  await expect(dial(page, "Time")).toHaveAttribute("aria-valuenow", exact);
  await expect(state).toHaveText("Saved on the pedal");
  // Escape cancels; leaving takes the value
  await readout(page, "Time").click();
  await field.fill("250");
  await page.keyboard.press("Escape");
  await expect(readout(page, "Time")).toHaveText("334 ms");
  await readout(page, "Time").click();
  await field.fill("250");
  await page.keyboard.press("Tab");
  await expect(readout(page, "Time")).toHaveText("250 ms");
  await expect(state).toHaveText("Save to hear your edits");
  // left with a value out of range: the error, and the old value
  await readout(page, "Time").click();
  await field.fill("99 s");
  await bar(page, "Save to 011").click();
  await expect(time.getByRole("alert")).toHaveText(/^Time must be /);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("99 s");
  await expect(dial(page, "Time")).toHaveAttribute("aria-valuenow", "0.25");
  await page.clock.runFor(2000);
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
  await expect(time.getByRole("alert")).toHaveText(/^Time must be /);
  await field.fill("300");
  await bar(page, "Save to 011").click();
  await expect(page.locator(".toast").last()).toHaveText("Saved 011, checked", { timeout: 10000 });
  expect(await inPage(page, () => { const b = window.__hx.presets[11]; return new DataView(b.buffer, b.byteOffset).getFloat32(28, true); })).toBeCloseTo(0.3, 6);
});

test("U5: modified arrows are the browser's, and a trackpad's small wheel events add up to steps", async ({ page }) => {
  await connected(page);
  await dial(page, "Scale").focus();
  for (const mod of ["Control", "Alt", "Meta"]) {
    await dial(page, "Scale").dispatchEvent("keydown", { key: "ArrowUp", ctrlKey: mod === "Control", altKey: mod === "Alt", metaKey: mod === "Meta", bubbles: true, cancelable: true });
    await ctl(page, "BBD size").getByRole("radio", { checked: true }).dispatchEvent("keydown", { key: "ArrowRight", ctrlKey: mod === "Control", altKey: mod === "Alt", metaKey: mod === "Meta", bubbles: true, cancelable: true });
  }
  await expect(readout(page, "Scale")).toHaveText("75%");
  await expect(ctl(page, "BBD size").getByRole("radio", { name: "4096" })).toBeChecked();
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await dial(page, "Scale").evaluate((d) => { for (let i = 0; i < 60; i++) d.dispatchEvent(new WheelEvent("wheel", { deltaY: 4, bubbles: true, cancelable: true })); });
  await expect(readout(page, "Scale")).toHaveText("73%");  // 240 px: two steps
});

test("R7: turning one knob, another, and the first again are three undo entries", async ({ page }) => {
  await connected(page);
  const both = async () => [await readout(page, "Scale").textContent(), await readout(page, "Mix").textContent()];
  const start = await both();
  await dial(page, "Scale").press("ArrowDown");
  const one = await both();
  await dial(page, "Mix").press("ArrowDown");
  const two = await both();
  await dial(page, "Scale").press("ArrowDown");
  await dial(page, "Scale").press("ArrowDown");
  await expect(readout(page, "Scale")).toHaveText("72%");
  for (const want of [two, one, start]) {
    await bar(page, "Undo").click();
    expect(await both()).toEqual(want);
  }
  await expect(bar(page, "Undo")).toBeDisabled();
});

test("the page's keys leave text fields alone: / and Ctrl+Z in the name, a typed value and the search", async ({ page }) => {
  await connected(page);
  await dial(page, "Scale").press("ArrowDown");
  await expect(readout(page, "Scale")).toHaveText("74%");
  await name(page).focus();
  await page.keyboard.press("End");
  await page.keyboard.type("/x");
  await expect(name(page)).toHaveValue("Adriatic Delay/x".slice(0, 16));
  await readout(page, "Time").click();
  await ctl(page, "Time").locator("input").fill("12/");
  await page.keyboard.press("Control+z");
  await expect(ctl(page, "Time").locator("input")).toBeFocused();
  await page.keyboard.press("Escape");
  await page.locator("#rail-search").focus();
  await page.keyboard.type("de/");
  await expect(page.locator("#rail-search")).toHaveValue("de/");
  await page.keyboard.press("Control+z");
  await expect(readout(page, "Scale")).toHaveText("74%");
  await expect(name(page)).toHaveValue("Adriatic Delay/x");
  await dial(page, "Scale").focus();
  await page.keyboard.press("Control+z");  // outside a field: the page's own undo
  await expect(name(page)).not.toHaveValue("Adriatic Delay/x");
});

test("a save says overwrite only once the owner has confirmed it", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await row(page, 11).locator(".play").click();
  await expect(name(page)).toHaveValue("Transistor Tape");
  await name(page).fill("Mine");
  const change = (t) => inPage(page, (s) => { window.__hx.presets[11][1412] = s.charCodeAt(0); }, t);
  await change("X");
  const dlg = page.locator("#dlg");
  await bar(page, "Save to 011").click();
  await expect(dlg.locator("h3")).toHaveText("Changed on the pedal");
  await page.keyboard.press("Escape");  // no answer: nothing is written, and the next save asks again
  await expect(dlg).not.toBeVisible();
  await bar(page, "Save to 011").click();
  await expect(dlg.locator("h3")).toHaveText("Changed on the pedal");
  expect(await inPage(page, () => window.__hx.writes)).toEqual([]);
  await dlg.getByRole("button", { name: "Overwrite" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Saved 011, checked", { timeout: 10000 });
  // the answer was for that save only
  await name(page).fill("Mine 2");
  await change("Y");
  await bar(page, "Save to 011").click();
  await expect(dlg.locator("h3")).toHaveText("Changed on the pedal");
  expect(await inPage(page, () => window.__hx.writes)).toEqual([11]);
});

test("a labelled switch's Expression/FLUX row shows the labels its control does", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  const n = await inPage(page, () => {  // the first preset of Ubiquitous Vibe, its Mode switch assigned to the pedal
    const i = window.__hx.presets.findIndex((b) => String.fromCharCode(...b.subarray(1412, 1427)) === "Ubiquitous Vibe");
    const b = window.__hx.presets[i], v = new DataView(b.buffer, b.byteOffset);
    let k = 0;
    while (b[24 + 8 * k] !== 1) k += 1;
    [1, 1, 0, 1, 1].forEach((x, j) => v.setUint32(512 + 20 * k + 4 * j, x, true));
    return i;
  });
  await row(page, n).locator(".play").click();
  await expect(name(page)).toHaveValue("Ubiquitous Vibe");
  await expect(ctl(page, "Mode").getByRole("radio")).toHaveText(["Chorus", "Vibrato"]);
  await tab(page, EXP);
  await expect(page.locator(".hx-xp-row").filter({ hasText: "Mode" }).locator(".hx-pv")).toHaveText(["Chorus", "Vibrato"]);
});

test("U13: the three models the owner confirmed on the pedal have no note; 4 OSC Generator shows the pedal's 21 controls", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  // 051's hidden RiseTimeSwitch (parameter 22) stored On, and assigned to Expression/FLUX
  await inPage(page, () => { const b = window.__hx.presets[51]; b[24 + 8 * 21 + 4] = 1; b[512 + 20 * 21] = 1; });
  const before = await inPage(page, () => Array.from(window.__hx.presets[51]));
  for (const [n, model] of [[0, "Kinky Boost"], [7, "ADT"], [51, "4 OSC Generator"]]) {
    await row(page, n).locator(".play").click();
    await expect(page.locator(".silk")).toHaveText(model);
    await expect(page.locator(".plate [data-param]").first()).toBeVisible();
    await expect(page.locator(".plate .guess")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Name this model…" })).toHaveCount(0);
  }
  await expect(page.locator(".face-note")).toHaveText("4 OSC Generator, 21 controls");
  await expect(page.locator(".plate .ctl[data-param]")).toHaveCount(21);
  await expect(page.locator(".plate")).not.toContainText("Rise time");
  await expect(page.locator(".group")).toHaveCount(3);
  await tab(page, EXP);
  await expect(page.locator(".hx-xp-row").first()).toBeVisible();
  await expect(page.locator('.hx-xp-row[data-param="21"]')).toHaveCount(0);  // its assignment is kept, not shown
  await page.locator(".xp-add").click();
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  expect(await page.getByRole("menuitem").allTextContents()).not.toContain("Rise time switch");
  await page.keyboard.press("Escape");
  await tab(page, CONTROLS);
  // a save keeps both; the byte of the parameter edited is the only one to change
  await ctl(page, "Level").last().getByRole("slider").press("Home");
  await bar(page, "Save to 051").click();
  await expect(page.locator(".toast").last()).toHaveText("Saved 051, checked", { timeout: 10000 });
  const after = await inPage(page, () => Array.from(window.__hx.presets[51]));
  const changed = after.flatMap((b, i) => (b === before[i] ? [] : [i]));
  expect(changed.length).toBeGreaterThan(0);
  expect(changed.every((i) => i >= 24 + 8 * 20 + 4 && i < 24 + 8 * 21)).toBe(true);
});

test("R33: a guessed model says so until the owner names it; a sure one doesn't", async ({ page }) => {
  await guessed(page, { "488/389": "low", "2021/373": "medium", "1567/630": "medium" });
  await connected(page);
  await byNumber(page);
  const note = page.locator(".plate .guess"), naming = page.getByRole("button", { name: "Name this model…" });
  for (const [n, model] of [[0, "Kinky Boost"], [51, "4 OSC Generator"], [7, "ADT"]]) {
    await row(page, n).locator(".play").click();
    await expect(page.locator(".silk")).toHaveText(model);
    await expect(note).toHaveText("Model guessed. Check it against the pedal.");
    await expect(naming).toBeVisible();
  }
  const first = page.locator(".plate .ctl").getByRole("slider").first();
  await first.press("ArrowUp");
  await naming.click();
  const dlg = page.locator("#dlg");
  await expect(dlg.getByLabel("First id")).toHaveValue("1567");
  await expect(dlg.getByLabel("Model", { exact: true })).toHaveValue("ADT");
  await dlg.getByRole("button", { name: "Name it" }).click();
  await expect(note).toHaveCount(0);
  await expect(naming).toHaveCount(0);
  await expect(page.locator(".silk")).toHaveText("ADT");
  await expect(page.locator(".state")).toHaveText("Save to hear your edits");  // the same model: the edit still fits
  // high confidence: no note. A wrong one is corrected from Settings, and wins over the seed
  await row(page, 2).locator(".play").click();
  await expect(page.locator(".silk")).toHaveText("Dark Dove Fuzz");
  await expect(note).toHaveCount(0);
  await first.press("ArrowUp");
  await page.locator("#btn-settings").click();
  await page.getByRole("button", { name: "Name a model…" }).click();
  await dlg.getByLabel("First id").fill("2258");
  await dlg.getByLabel("Second id").fill("749");
  await dlg.getByLabel("Model", { exact: true }).selectOption("Hedgehog D9");
  await dlg.getByRole("button", { name: "Name it" }).click();
  await expect(page.locator(".silk")).toHaveText("Hedgehog D9");
  await expect(page.locator(".toast.bad")).toHaveText("Preset 002's model was named again. Your unsaved edits to it were dropped.");
  await expect(row(page, 2).locator(".hx-dirty")).toHaveCount(0);
  await page.reload();  // kept in this browser
  await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 10000 });
  await byNumber(page);
  await row(page, 2).locator(".play").click();
  await expect(page.locator(".silk")).toHaveText("Hedgehog D9");
  await row(page, 7).locator(".play").click();
  await expect(page.locator(".silk")).toHaveText("ADT");
  await expect(note).toHaveCount(0);
});

test("U7: undo and redo by gesture, compare, revert, and save, which starts over", async ({ page }) => {
  await connected(page);
  const mod = "Control";
  await expect(bar(page, "Undo")).toBeDisabled();
  await expect(bar(page, "Undo")).toHaveAttribute("title", "Nothing to undo");
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await dial(page, "Scale").focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowDown");  // one run of keys: one entry
  await expect(readout(page, "Scale")).toHaveText("70%");
  await expect(page.locator(".state")).toHaveText("Save to hear your edits");
  await ctl(page, "BBD size").getByRole("radio", { name: "8192" }).click();
  await page.keyboard.press(`${mod}+z`);
  await expect(ctl(page, "BBD size").getByRole("radio", { name: "4096" })).toBeChecked();
  await page.keyboard.press(`${mod}+z`);
  await expect(readout(page, "Scale")).toHaveText("75%");
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await expect(bar(page, "Undo")).toBeDisabled();
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(readout(page, "Scale")).toHaveText("70%");
  await bar(page, "Redo").click();
  await expect(ctl(page, "BBD size").getByRole("radio", { name: "8192" })).toBeChecked();
  await expect(bar(page, "Redo")).toBeDisabled();
  // the name and an Expression/FLUX assignment are entries too (R25)
  await name(page).fill("My Delay");
  await bar(page, "Undo").click();
  await expect(name(page)).toHaveValue("Adriatic Delay");
  await tab(page, EXP);
  await page.locator(".xp-add").click();
  await page.getByRole("menuitem", { name: "Time", exact: true }).click();
  await tab(page, CONTROLS);
  await expect(ctl(page, "Time").locator(".exp-tag")).toHaveText("Exp");
  await bar(page, "Undo").click();
  await expect(ctl(page, "Time").locator(".exp-tag")).toHaveCount(0);
  // compare: the saved values, read-only; the edits are kept
  await bar(page, "Compare with saved").click();
  await expect(page.locator(".state")).toHaveText("Showing the saved version. Your edits are kept.");
  await expect(readout(page, "Scale")).toHaveText("75%");
  await expect(dial(page, "Scale")).toHaveAttribute("aria-disabled", "true");
  await expect(row(page, 10).locator(".hx-dirty")).toHaveCount(1);
  await page.locator("#bar-compare").click();
  await expect(page.locator(".state")).toHaveText("Save to hear your edits");
  await expect(readout(page, "Scale")).toHaveText("70%");
  // another preset has its own history; coming back finds the edits
  await row(page, 11).locator(".play").click();
  await expect(name(page)).toHaveValue("Transistor Tape");
  await expect(bar(page, "Undo")).toBeDisabled();
  await row(page, 10).locator(".play").click();
  await expect(readout(page, "Scale")).toHaveText("70%");
  await expect(bar(page, "Undo")).toBeEnabled();
  // save: the safe write; the history starts over
  await bar(page, "Save to 010").click();
  await page.locator("#dlg").getByRole("button", { name: "Save anyway" }).click();
  await expect(page.locator(".toast").last()).toHaveText("Saved 010, checked", { timeout: 10000 });
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await expect(bar(page, "Undo")).toBeDisabled();
  await expect(readout(page, "Scale")).toHaveText("70%");
  // revert is a step of its own: undo brings the edits back
  await dial(page, "Scale").press("ArrowUp");
  await expect(readout(page, "Scale")).toHaveText("71%");
  await bar(page, "Revert").click();
  await expect(readout(page, "Scale")).toHaveText("70%");
  await expect(bar(page, "Compare with saved")).toBeDisabled();
  await bar(page, "Undo").click();
  await expect(readout(page, "Scale")).toHaveText("71%");
});

test("U7, R8: the live controls stay in view; every tap sends CC93, with no bpm shown", async ({ page }) => {
  await connected(page);
  await row(page, 10).locator(".play").focus();
  const tap = page.locator(".play-now").getByRole("button", { name: "Tap" });
  await expect(tap).toHaveText("Tap");
  await expect(tap).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#bar").getByRole("button", { name: "Save to 010" })).toBeInViewport({ ratio: 1 });
  for (let i = 0; i < 4; i++) { await tap.click(); await page.clock.runFor(500); }
  await page.locator(".play-now").getByRole("button", { name: "On/Off" }).click();
  await expect.poll(() => inPage(page, () => window.__hx.ccs.map((c) => c.join(",")))).toEqual(["93,127,1", "93,127,1", "93,127,1", "93,127,1", "1,127,1"]);
});

test("U1, U2: a big model shows every control in its named groups, on a laptop without scrolling; a photo that doesn't load becomes the category's art", async ({ page }) => {
  await page.route("**/img/hx/boss-dm2w.webp", (r) => r.fulfill({ status: 404, body: "" }));
  await connected(page);
  await expect(page.locator(".plate")).toHaveClass(/cat-delay/);
  await expect(page.locator(".window.art .g-delay")).toBeVisible();
  await expect(page.locator(".silk-sub")).toHaveText("Based on BOSS DM-2 w/ Adrian Mod");
  await byNumber(page);
  await row(page, 14).locator(".play").click();
  await expect(page.locator(".plate .ctl[data-param]")).toHaveCount(43);  // read: while it is, the plate shows the model alone
  await expect(page.locator(".face-note")).toHaveText("Line 6 original, 43 controls");
  await expect(page.locator(".group")).toHaveCount(7);
  await page.setViewportSize({ width: 1366, height: 768 });
  for (const c of await page.locator(".plate .ctl[data-param]").all()) await expect(c).toBeInViewport({ ratio: 1 });
});

test("ADR-U3, R9: the image credits in Settings: each with its author and a link to its licence; private pictures are counted", async ({ page }) => {
  await page.route("**/img/hx/SOURCES.json", async (r) => {
    const res = await r.fetch(), rows = await res.json();
    await r.fulfill({ response: res, json: [...rows, { file: "x.webp", kind: "photo", licence: "none", author: "x", private: true }] });
  });
  await connected(page);
  await page.locator("#btn-settings").click();
  await page.getByRole("button", { name: "Show image credits" }).click();
  const box = page.locator("#settings-drawer");
  await expect(box.locator(".credits li").filter({ hasText: "boss-dm2w.webp" })).toHaveText("boss-dm2w.webpAliceVinnik · CC BY-SA 4.0");
  await expect(box.locator(".credits li").filter({ hasText: "boss-dm2w.webp" }).getByRole("link", { name: "CC BY-SA 4.0" })).toHaveAttribute("href", "https://creativecommons.org/licenses/by-sa/4.0/");
  await expect(box.locator(".set-why").last()).toHaveText("Whoever runs this site added 1 picture that isn't part of Sweetspot. The sources are in img/hx/SOURCES.json.");
  await page.getByRole("button", { name: "Hide image credits" }).click();
  await expect(box.locator(".credits")).toHaveCount(0);
});
