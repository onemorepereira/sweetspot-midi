// docs/hxone-ui spec U15: every preset the app loads on the pedal is in the Log with its cause, a change it didn't
// ask for is too, and no key loads a preset the owner didn't mean to (Firefox and Chromium). U3 as amended (design R36):
// Enter in the search only opens a preset in the editor. R37: no select waits behind a write, a backup or a restore.
import { test, expect, inPage, hxStatus, byNumber, freeze } from "./walk.js";

test.use({ midi: { names: [], hx: { name: "HX One MIDI 1 24:0", current: 11 } } });

const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"]`);
const play = (page, n) => row(page, n).locator(".play");
const name = (page) => page.getByLabel("Preset name");
const dlg = (page) => page.locator("#dlg");
const toasts = (page) => page.locator(".toast");
const selects = (page) => inPage(page, () => window.__hx.selects);
const status = (page, n) => expect(page.locator("#status-text")).toHaveText(hxStatus(n), { timeout: 10000 });
// the log's lines about the pedal's preset, without their times
async function log(page) {
  await page.locator("#btn-log").click();
  const text = await page.locator("#log-drawer .logbox").textContent();
  await page.locator("#btn-log").click();
  const lines = text.split("\n");
  for (const l of lines) expect(l).toMatch(/^\d\d:\d\d:\d\d /);
  return lines.map((l) => l.slice(9));
}
const ON = "connected: the pedal is on 011 Transistor Tape";
// Enter held down: one press, then the key's repeats
async function holdEnter(page) {
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
}

async function connected(page) {
  await page.clock.install();
  await page.goto("/app.html");
  await status(page, "011");
  await expect(name(page)).toHaveValue("Transistor Tape");
}

test("U15: Enter in the list and Select on pedal are logged with their cause; Enter also says it loaded", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await play(page, 20).click();
  await expect(name(page)).toHaveValue("Arbitrator Fuzz");
  await play(page, 20).press("Enter");
  await expect(toasts(page)).toHaveText(["Loaded 020 Arbitrator Fuzz on the pedal"]);
  await status(page, "020");
  await play(page, 9).click();
  await expect(name(page)).toHaveValue("Heliosphere");
  await page.getByRole("button", { name: "Select on pedal" }).click();
  await status(page, "009");
  await expect(toasts(page).filter({ hasText: "009" })).toHaveCount(0);  // the button and the status line say it
  await page.clock.runFor(10_000);
  expect(await selects(page)).toEqual([20, 9]);
  expect(await log(page)).toEqual([ON, "select 020 Arbitrator Fuzz: Enter in the list", "select 009 Heliosphere: Select on pedal"]);
});

test("U15: the reload after a save, and a preset the pedal goes to by itself, are logged; polling adds nothing", async ({ page }) => {
  await connected(page);
  await name(page).fill("Mine");
  await page.locator("#bar").getByRole("button", { name: "Save to 011" }).click();
  await dlg(page).getByRole("button", { name: "Save anyway" }).click();
  await expect(toasts(page).last()).toHaveText("Saved 011, checked", { timeout: 10000 });
  await inPage(page, () => window.__hx.ownerSelect(126));
  await page.clock.runFor(30_000);
  await status(page, "126");
  expect(await selects(page)).toEqual([11]);
  expect(await log(page)).toEqual([ON, "select 011 Mine: reload after a write",
    "the pedal went from 011 Mine to 126 Talking Robot, and Sweetspot didn't ask for it: by hand, by itself or by another program"]);
});

test("U15: a select the pedal doesn't answer shows its error, not \"Loaded\"", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await inPage(page, () => { window.__hx.dropSelect = true; });
  await play(page, 12).click();
  await expect(name(page)).toHaveValue("Dynamic Bloom");
  await play(page, 12).press("Enter");
  await page.clock.runFor(2500);
  await expect(page.locator(".toast.bad")).toHaveText("HX One did not answer select 012 within 2s.");
  await expect(toasts(page).filter({ hasText: "Loaded" })).toHaveCount(0);
  expect((await log(page))[1]).toBe("select 012 Dynamic Bloom: Enter in the list. It failed: HX One did not answer select 012 within 2s.");
});

test("U15: a double click in the list selects once, like Enter; one click only opens", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  expect(await selects(page)).toEqual([]);
  await play(page, 20).click();
  await expect(name(page)).toHaveValue("Arbitrator Fuzz");
  expect(await selects(page)).toEqual([]);
  await play(page, 12).dblclick();
  await expect(name(page)).toHaveValue("Dynamic Bloom");
  await expect(toasts(page)).toHaveText(["Loaded 012 Dynamic Bloom on the pedal"]);
  await status(page, "012");
  expect(await selects(page)).toEqual([12]);
  expect((await log(page)).at(-1)).toBe("select 012 Dynamic Bloom: Double click in the list");
});

test.describe("a narrow window", () => {
  test.use({ viewport: { width: 390, height: 800 } });
  test("U15: a double click in the list over the page selects, and its second click changes no control under it", async ({ page }) => {
    await connected(page);
    await page.locator("#btn-list").click();
    await byNumber(page);
    await play(page, 12).dblclick();
    await expect(toasts(page)).toHaveText(["Loaded 012 Dynamic Bloom on the pedal"]);
    await page.clock.runFor(400);
    await expect(page.locator("#rail")).not.toHaveClass(/open/);
    await expect(page.locator(".hx-dirty")).toHaveCount(0);
    await page.locator("#btn-list").click();
    await play(page, 13).click();  // one click opens it and the list goes away
    await page.clock.runFor(400);
    await expect(page.locator("#rail")).not.toHaveClass(/open/);
    await status(page, "012");
  });
});

test("U15: Enter held down in the list selects once", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await play(page, 20).click();
  await expect(name(page)).toHaveValue("Arbitrator Fuzz");
  await play(page, 20).focus();
  await holdEnter(page);
  await status(page, "020");
  await page.clock.runFor(1000);
  expect(await selects(page)).toEqual([20]);
});

test("U15: Enter held on a dialog's button doesn't go on to the search behind it", async ({ page }) => {
  await connected(page);
  await page.keyboard.press("/");
  await page.keyboard.type("talking");
  // a write ends while the owner is in the search: its message takes the focus, and gives it back when it closes
  await inPage(page, () => {
    const d = document.getElementById("dlg"), b = document.createElement("button");
    b.textContent = "Close";
    b.addEventListener("click", () => d.close());
    document.getElementById("dlg-body").replaceChildren(b);
    d.showModal();
    b.focus();
  });
  await holdEnter(page);
  await expect(dlg(page)).not.toBeVisible();
  await expect(page.locator("#rail-search")).toBeFocused();
  await page.clock.runFor(1000);
  await expect(name(page)).toHaveValue("Transistor Tape");  // the search's Enter would have opened 126 Talking Robot
  expect(await selects(page)).toEqual([]);
});

test("U15: Enter in the search that ends an input method's word, or with a modifier, does nothing", async ({ page }) => {
  await connected(page);
  await page.keyboard.press("/");
  await page.keyboard.type("talking");
  for (const more of [{ isComposing: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    await page.locator("#rail-search").dispatchEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...more });
  }
  await page.clock.runFor(1000);
  await expect(name(page)).toHaveValue("Transistor Tape");  // a plain Enter would have opened 126 Talking Robot
  expect(await selects(page)).toEqual([]);
});

test("U15: a right click on the list doesn't freeze it: the search still shows what Enter opens", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await play(page, 11).dispatchEvent("pointerdown", { button: 2, bubbles: true });  // its pointerup goes to the menu
  await page.keyboard.press("/");
  await page.keyboard.type("talking");
  await expect(page.locator("#rows .row")).toHaveCount(1);
  await expect(row(page, 126)).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(name(page)).toHaveValue("Talking Robot");
  expect(await selects(page)).toEqual([]);
});

test("U15: while the presets are still being read, Enter in the search opens the first one shown, and selects nothing", async ({ page }) => {
  // slot 025 (Courtesan Flange, a modulation) comes before 007 (Flanger on Tape, a delay) once it is read; the rows are
  // drawn every 8th slot, so they don't show that yet
  await page.addInitScript(() => window.__fakeReady().then(() => {
    const hx = window.__hx, read = hx._read.bind(hx);
    hx.waiting = null;
    hx._read = (n) => { if ((n === 25 || n === 26) && !hx.free) hx.waiting = n; else read(n); };
    hx.go = () => { const n = hx.waiting; hx.waiting = null; read(n); };
  }));
  await page.clock.install();
  await page.goto("/app.html");
  await expect.poll(() => inPage(page, () => window.__hx?.waiting), { timeout: 10000 }).toBe(25);
  await freeze(page);  // the read doesn't time out
  await page.keyboard.press("/");
  await page.keyboard.type("flange");
  await expect(page.locator("#rows .row").first()).toHaveAttribute("data-slot", "7");
  await inPage(page, () => window.__hx.go());
  for (let i = 0; i < 20 && (await inPage(page, () => window.__hx.waiting)) !== 26; i++) await page.clock.runFor(20);
  expect(await inPage(page, () => window.__hx.waiting)).toBe(26);
  await expect(page.locator("#rows .row").first()).toHaveAttribute("data-slot", "7");
  await page.keyboard.press("Enter");
  await inPage(page, () => { window.__hx.free = true; window.__hx.go(); });
  await page.clock.resume();
  await expect(name(page)).toHaveValue("Flanger on Tape", { timeout: 10000 });
  await page.clock.runFor(5000);
  expect(await selects(page)).toEqual([]);
  await expect(toasts(page)).toHaveCount(0);
});

// ---- R36: Enter in the search only opens -------------------------------------------------------------------------
test("R36: Enter in the search opens a preset in the editor and never selects it: open preset shown or not, no results, empty, held", async ({ page }) => {
  await connected(page);
  const search = page.locator("#rail-search");
  await page.keyboard.press("/");
  // the open preset among the results, not first: it stays open
  await page.keyboard.type("tape");
  await expect(row(page, 11)).toBeVisible();
  const first = page.locator("#rows .row").first();
  await expect(first).not.toHaveAttribute("data-slot", "11");
  const firstName = await first.locator(".nm").textContent();
  await page.keyboard.press("Enter");
  await page.clock.runFor(1000);
  await expect(name(page)).toHaveValue("Transistor Tape");
  // not among them: the first result opens
  await search.fill("talking");
  await page.keyboard.press("Enter");
  await expect(name(page)).toHaveValue("Talking Robot");
  // no results: nothing
  await search.fill("zzzz");
  await expect(page.locator(".rail-none")).toBeVisible();
  await page.keyboard.press("Enter");
  await page.clock.runFor(1000);
  await expect(name(page)).toHaveValue("Talking Robot");
  // an empty search shows every preset: the open one stays
  await search.fill("");
  await page.keyboard.press("Enter");
  await page.clock.runFor(1000);
  await expect(name(page)).toHaveValue("Talking Robot");
  // held down
  await search.fill("tape");
  await holdEnter(page);
  await expect(name(page)).toHaveValue(firstName);
  await page.clock.runFor(10_000);
  expect(await selects(page)).toEqual([]);
  await status(page, "011");
  await expect(toasts(page).filter({ hasText: "Loaded" })).toHaveCount(0);
  expect(await log(page)).toEqual([ON]);
});

// ---- R37: no select waits behind a job ---------------------------------------------------------------------------
// the preset scan held at slot 26, with 009 Heliosphere open in the editor: Select on pedal is shown and enabled, as
// the scan never disables a control, and a select queues behind the scan's read
async function nineWhileScanning(page) {
  await page.addInitScript(() => window.__fakeReady().then(() => {
    const hx = window.__hx, read = hx._read.bind(hx);
    hx.waiting = null;
    hx._read = (n) => { if ((n === 25 || n === 26) && !hx.free) hx.waiting = n; else read(n); };
    hx.go = () => { const n = hx.waiting; hx.waiting = null; read(n); };
  }));
  await page.clock.install();
  await page.goto("/app.html");
  await expect.poll(() => inPage(page, () => window.__hx?.waiting), { timeout: 10000 }).toBe(25);
  await freeze(page);  // the held reads don't time out
  await byNumber(page);
  await play(page, 9).click();  // its read waits for the scan's
  await inPage(page, () => window.__hx.go());
  for (let i = 0; i < 20 && (await inPage(page, () => window.__hx.waiting)) !== 26; i++) await page.clock.runFor(20);
  expect(await inPage(page, () => window.__hx.waiting)).toBe(26);
  await expect(name(page)).toHaveValue("Heliosphere");
  await expect(page.getByRole("button", { name: "Select on pedal" })).toBeEnabled();
}
const release = async (page) => { await inPage(page, () => { window.__hx.free = true; window.__hx.go(); }); await page.clock.resume(); };

test("U15: Enter held on Select on pedal selects once, while its select waits behind the preset scan", async ({ page }) => {
  // each repeat of a held Enter on a button clicks it again in both browsers: without the button's own keydown guard
  // this selects 009 four times
  await nineWhileScanning(page);
  const btn = page.getByRole("button", { name: "Select on pedal" });
  await btn.evaluate((b) => { window.__keys = []; b.addEventListener("keydown", (e) => window.__keys.push(e.repeat), true); });
  await btn.focus();
  await holdEnter(page);
  expect(await inPage(page, () => window.__keys)).toEqual([false, true, true, true]);  // the repeats reached the button
  await release(page);
  await status(page, "009");
  await page.clock.runFor(3000);
  expect(await selects(page)).toEqual([9]);
  expect(await log(page)).toEqual([ON, "select 009 Heliosphere: Select on pedal"]);
});

test("R37: a backup waiting behind the preset scan: Select on pedal is off and Enter in the list is ignored, then and after", async ({ page }) => {
  await nineWhileScanning(page);
  await page.getByRole("button", { name: "Backups" }).click();
  await page.locator("#backups-drawer").getByRole("button", { name: "Take a full backup" }).click();
  await expect(page.getByRole("button", { name: "Select on pedal" })).toBeDisabled();
  await play(page, 20).press("Enter");
  await play(page, 9).press("Enter");
  await release(page);
  await expect(toasts(page).filter({ hasText: "Backed up 128 presets + settings" })).toHaveCount(1, { timeout: 20000 });
  await page.clock.runFor(10_000);
  expect(await selects(page)).toEqual([]);
  await status(page, "011");
  expect(await log(page)).toEqual([ON]);
  await expect(page.getByRole("button", { name: "Select on pedal" })).toBeEnabled();
});

test("R37: Enter in the list during a restore, and after Stop while it ends, is ignored; nothing is selected later", async ({ page }) => {
  await connected(page);
  await byNumber(page);
  await page.getByRole("button", { name: "Backups" }).click();
  const drawer = page.locator("#backups-drawer");
  await drawer.getByRole("button", { name: "Take a full backup" }).click();
  await expect(drawer.locator(".bk-row")).toHaveCount(1, { timeout: 10000 });
  await drawer.locator(".bk-row").getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByRole("radio", { name: "All 128" }).click();
  await dlg(page).getByRole("button", { name: "Restore…" }).click();
  await dlg(page).getByRole("button", { name: "Restore all 128 presets", exact: true }).click();
  await dlg(page).getByRole("button", { name: "Write anyway" }).click();  // 011 is the pedal's current preset
  await expect(page.locator(".bar-job")).toHaveText(/^Restoring \d{3}…$/, { timeout: 10000 });
  await freeze(page);  // the restore holds still while the keys go in
  await play(page, 20).press("Enter");
  await page.locator("#bar-stop").click();
  await play(page, 21).press("Enter");
  await page.clock.resume();
  await expect(dlg(page).locator("h3")).toHaveText("Stopped", { timeout: 10000 });
  const last = Number(/^Restored (?:000–)?(\d{3})\./.exec(await dlg(page).locator("p").first().textContent())[1]);
  await dlg(page).getByRole("button", { name: "Close" }).click();
  await page.clock.runFor(10_000);
  const reload = last >= 11 ? [11] : [];  // R35: the pedal's preset, if the restore wrote it
  expect(await selects(page)).toEqual(reload);
  expect((await log(page)).filter((l) => l.startsWith("select"))).toEqual(reload.map(() => "select 011 Transistor Tape: reload after a write"));
  await status(page, "011");
  // once it is over, Enter selects again
  await play(page, 20).press("Enter");
  await status(page, "020");
  expect(await selects(page)).toEqual([...reload, 20]);
});
