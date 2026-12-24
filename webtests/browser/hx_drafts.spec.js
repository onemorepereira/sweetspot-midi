// docs/hxone-ui spec U7 ("never lose work"), design R7, R25 and the as-built notes "Review fixes": what happens
// to unsaved edits while something else is going on: a save or a model change in progress, another preset opened, a
// change on the pedal, Copy, Swap, a restore, Compare. On the JS HX One simulator (Firefox and Chromium).
import { test, expect, inPage, hxStatus, byNumber, ctl, STATUS, more } from "./walk.js";

const HX = { name: "HX One MIDI 1 24:0", current: 10 };
test.use({ midi: { names: [], hx: HX } });

const row = (page, n) => page.locator(`#rows .row[data-slot="${n}"]`);
const name = (page) => page.getByLabel("Preset name");
const bar = (page, label) => page.locator("#bar").getByRole("button", { name: label });
const readout = (page, label) => ctl(page, label).locator(".readout");
const dial = (page, label) => ctl(page, label).getByRole("slider");
const dlg = (page) => page.locator("#dlg");
const toast = (page) => page.locator(".toast").last();
const dirty = (page, n) => row(page, n).locator(".hx-dirty");
const writes = (page) => inPage(page, () => window.__hx.writes);
const onPedal = (page, n) => inPage(page, (k) => String.fromCharCode(...window.__hx.presets[k].subarray(1412, 1428)).replace(/\0.*$/, ""), n);
const rename = (page, n, to) => inPage(page, ([k, t]) => { const b = window.__hx.presets[k]; b.fill(0, 1412, 1428); b.set([...t].map((c) => c.charCodeAt(0)), 1412); }, [n, to]);

async function connected(page, status = hxStatus("010")) {
  await page.clock.install();
  await page.goto("/app.html");
  await expect(page.locator("#status-text")).toHaveText(status, { timeout: 10000 });
  await byNumber(page);
}
async function open(page, n, shown) {
  await row(page, n).locator(".play").click();
  await expect(name(page)).toHaveValue(shown);
  await expect(name(page)).toBeEnabled();
}
// the pedal's answers wait from here on (what: "acks", a write's; "records", preset reads) until release()
async function hold(page, what) {
  await inPage(page, (w) => {
    const hx = window.__hx, send = hx.onreply;
    window.__held = [];
    hx.onreply = (d, t = 0) => {
      const isRecord = d.length > 200;  // a record's chunks; nothing else is that long
      if (w === "acks" ? t === 40 : isRecord || window.__held.length) window.__held.push([d, t]); else send(d, t);
    };
    window.__release = () => { hx.onreply = send; for (const h of window.__held.splice(0)) send(...h); };
  }, what);
}
const held = (page) => expect.poll(() => inPage(page, () => window.__held.length)).toBeGreaterThan(0);
const release = (page) => inPage(page, () => window.__release());

test("edits made while a save runs stay, on top of what was saved, and undo stops at the saved state", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  const time = await readout(page, "Time").textContent();
  await name(page).fill("First");
  await hold(page, "acks");
  await bar(page, "Save to 011").click();
  await held(page);
  await expect(bar(page, "Revert")).toBeDisabled();  // nothing to go back to until the save is over
  await name(page).fill("Second");
  await dial(page, "Time").press("End");
  const typed = await readout(page, "Time").textContent();
  expect(typed).not.toBe(time);
  await dial(page, "Time").focus();
  await release(page);
  await expect(toast(page)).toHaveText("Saved 011, checked", { timeout: 10000 });
  expect(await onPedal(page, 11)).toBe("First");
  await expect(name(page)).toHaveValue("Second");
  await expect(readout(page, "Time")).toHaveText(typed);
  await expect(dial(page, "Time")).toBeFocused();  // the controls stay under the owner's hands
  await expect(page.locator(".state")).toHaveText("Save to hear your edits");
  await expect(dirty(page, 11)).toHaveCount(1);
  // the saved state is the new floor: two steps back, no further
  await bar(page, "Undo").click();
  await expect(readout(page, "Time")).toHaveText(time);
  await expect(name(page)).toHaveValue("Second");
  await bar(page, "Undo").click();
  await expect(name(page)).toHaveValue("First");
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await expect(bar(page, "Undo")).toBeDisabled();
  await bar(page, "Redo").click();
  await bar(page, "Redo").click();
  await expect(readout(page, "Time")).toHaveText(typed);
  // and they save, with no warning
  await bar(page, "Save to 011").click();
  await expect.poll(() => onPedal(page, 11)).toBe("Second");
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await expect(dlg(page)).not.toBeVisible();
  expect(await writes(page)).toEqual([11, 11]);
});

test("a double click on Save while the presets are being read saves once and asks nothing", async ({ page }) => {
  await page.goto("/app.html");
  await page.waitForFunction(() => window.__hx);
  // a pedal slow enough that the scan is still running at the click: the save queues behind a read
  await inPage(page, () => { const hx = window.__hx, send = hx.onreply; hx.onreply = (d, t = 0) => send(d, t + 30); });
  await expect(page.locator("#status-text")).toHaveText(/Reading presets/, { timeout: 30000 });
  await expect(name(page)).toBeEnabled({ timeout: 10000 });
  await byNumber(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("First");
  await expect(page.locator("#status-text")).toHaveText(/Reading presets/);
  await bar(page, "Save to 011").evaluate((b) => { b.click(); b.click(); });
  await expect(page.locator(".toast").filter({ hasText: "Saved 011, checked" })).toBeVisible({ timeout: 10000 });
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await page.waitForTimeout(1000);  // a second save would ask by now
  expect(await page.locator("#dlg").evaluate((d) => d.open)).toBe(false);
  expect(await onPedal(page, 11)).toBe("First");
  expect(await writes(page)).toEqual([11]);
});

test("an undo while a save runs is an edit too: the older values stay, and can be saved", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("First");
  await hold(page, "acks");
  await bar(page, "Save to 011").click();
  await held(page);
  await bar(page, "Undo").click();
  await row(page, 12).locator(".play").click();  // and the owner moves on
  await release(page);
  await expect(toast(page)).toHaveText("Saved 011, checked", { timeout: 10000 });
  await expect(name(page)).toHaveValue("Dynamic Bloom");
  await expect(dirty(page, 11)).toHaveCount(1);
  await open(page, 11, "Transistor Tape");
  await bar(page, "Redo").click();
  await expect(name(page)).toHaveValue("First");
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await bar(page, "Undo").click();
  await bar(page, "Save to 011").click();
  await expect.poll(() => onPedal(page, 11)).toBe("Transistor Tape");
});

test("a model change locks the faceplate until it is over", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await dial(page, "Time").press("ArrowUp");
  await page.getByRole("button", { name: "Change model" }).click();
  await page.getByLabel("Search models").fill("Cosmos Echo");
  await page.keyboard.press("Enter");
  await hold(page, "acks");
  await dlg(page).getByRole("button", { name: "Change model" }).click();
  await held(page);
  await expect(name(page)).toBeDisabled();
  await expect(dial(page, "Time")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("button", { name: "Change model" })).toBeDisabled();
  for (const b of ["Save to 011", "Undo", "Revert"]) await expect(bar(page, b)).toBeDisabled();
  await release(page);
  await expect(toast(page)).toHaveText("Changed 011 to Cosmos Echo, checked", { timeout: 10000 });
  await expect(page.locator(".silk")).toHaveText("Cosmos Echo");
  await expect(name(page)).toBeEnabled();
  await expect(dirty(page, 11)).toHaveCount(0);
  // called off at the warning (Escape is Cancel): unlocked again, with the draft as it was
  await dial(page, "Mix").press("ArrowUp");
  await page.getByRole("button", { name: "Change model" }).click();
  await page.getByLabel("Search models").fill("Simple Delay");
  await page.keyboard.press("Enter");
  await rename(page, 11, "Elsewhere");
  await dlg(page).getByRole("button", { name: "Change model" }).click();
  await expect(dlg(page).locator("h3")).toHaveText("Changed on the pedal");
  await expect(name(page)).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(name(page)).toBeEnabled();
  await expect(page.locator(".silk")).toHaveText("Cosmos Echo");
  await expect(dirty(page, 11)).toHaveCount(1);
  await expect(bar(page, "Revert")).toBeEnabled();
  expect(await writes(page)).toEqual([11]);
});

test("Changed on the pedal, Reload: drops the draft of the preset being saved, not the open one's", async ({ page }) => {
  await connected(page);
  await open(page, 30, "Dynamic Hall");
  await name(page).fill("Precious 30");
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Mine 11");
  await rename(page, 11, "Pedal 11");
  await hold(page, "records");
  await bar(page, "Save to 011").click();
  await held(page);
  await row(page, 30).locator(".play").click();
  await release(page);
  await expect(dlg(page).locator("h3")).toHaveText("Changed on the pedal");
  await dlg(page).getByRole("button", { name: "Reload" }).click();
  await expect(dirty(page, 11)).toHaveCount(0);
  await expect(dirty(page, 30)).toHaveCount(1);
  await expect(name(page)).toHaveValue("Precious 30");
  await open(page, 11, "Pedal 11");
  expect(await writes(page)).toEqual([]);
  // with the preset still open, Reload shows the pedal's contents
  await name(page).fill("Mine again");
  await rename(page, 11, "Pedal again");
  await bar(page, "Save to 011").click();
  await dlg(page).getByRole("button", { name: "Reload" }).click();
  await expect(name(page)).toHaveValue("Pedal again");
  await expect(dirty(page, 11)).toHaveCount(0);
});

test("Restore previous contents: the failed preset's draft goes, the open one's stays", async ({ page }) => {
  await connected(page);
  await open(page, 30, "Dynamic Hall");
  await name(page).fill("Precious 30");
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Mine 11");
  await inPage(page, () => { window.__hx.dropAck = 11; });
  await bar(page, "Save to 011").click();
  await expect.poll(() => writes(page)).toEqual([11]);
  await row(page, 30).locator(".play").click();
  await page.clock.runFor(30_000);  // the ack never comes
  await expect(dlg(page).locator(".result .head")).toHaveText("011: the write didn't finish", { timeout: 10000 });
  await expect(dlg(page).locator(".result")).toContainText("Restoring also drops your unsaved edits to 011.");
  await inPage(page, () => { window.__hx.dropAck = null; });
  await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();
  await expect(toast(page)).toHaveText("Restored 011, checked", { timeout: 10000 });
  expect(await onPedal(page, 11)).toBe("Transistor Tape");
  await expect(dirty(page, 11)).toHaveCount(0);
  await expect(dirty(page, 30)).toHaveCount(1);
  await expect(name(page)).toHaveValue("Precious 30");
});

test("a put-back offered again still says it drops the edits, and names one backup", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Mine 11");
  await inPage(page, () => { window.__hx.dropAck = 11; });
  await bar(page, "Save to 011").click();
  const text = [];
  for (const n of [1, 2]) {
    await expect.poll(() => writes(page)).toHaveLength(n);
    await page.clock.runFor(5_000);
    await expect(dlg(page).locator(".result .head")).toHaveText("011: the write didn't finish", { timeout: 10000 });
    await expect(dlg(page).locator(".result")).toContainText("Restoring also drops your unsaved edits to 011.");
    text.push(await dlg(page).locator(".result").innerText());
    if (n === 1) await dlg(page).getByRole("button", { name: "Restore previous contents" }).click();
  }
  const backups = (t) => new Set(t.match(/hxone-[\w-]+/g));
  expect(backups(text[0]).size).toBe(1);
  expect(backups(text[1])).toEqual(backups(text[0]));
});

test("a save never overwrites a change on the pedal unasked, even after the preset is opened again", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  const time = await readout(page, "Time").textContent();
  await dial(page, "Mix").press("ArrowUp");
  const mix = await readout(page, "Mix").textContent();
  await inPage(page, () => { const b = window.__hx.presets[11]; new DataView(b.buffer, b.byteOffset).setFloat32(28, 0.111, true); });  // Time
  const pedal = await inPage(page, () => Array.from(window.__hx.presets[11]));
  await open(page, 12, "Dynamic Bloom");
  await open(page, 11, "Transistor Tape");
  // the draft, on the contents it was made on: what's shown is what Overwrite would write
  await expect(readout(page, "Mix")).toHaveText(mix);
  await expect(readout(page, "Time")).toHaveText(time);
  await bar(page, "Compare with saved").click();
  await expect(readout(page, "Time")).toHaveText("111 ms");  // the pedal's, as it is now
  await page.locator("#bar-compare").click();
  await bar(page, "Save to 011").click();
  await expect(dlg(page).locator("p")).toHaveText("Preset 011 changed on the pedal since you opened it.");
  expect(await writes(page)).toEqual([]);
  expect(await inPage(page, () => Array.from(window.__hx.presets[11]))).toEqual(pedal);
  await dlg(page).getByRole("button", { name: "Overwrite" }).click();
  await expect(toast(page)).toHaveText("Saved 011, checked", { timeout: 10000 });
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
  await expect(readout(page, "Time")).toHaveText(time);
  // undone to nothing, a draft on old contents still isn't what the pedal has: Revert shows that
  await dial(page, "Mix").press("ArrowUp");
  await rename(page, 11, "Pedal 11");
  await open(page, 12, "Dynamic Bloom");
  await open(page, 11, "Transistor Tape");
  await bar(page, "Undo").click();
  await expect(page.locator(".state")).toHaveText("Save to hear your edits");
  await bar(page, "Revert").click();
  await expect(name(page)).toHaveValue("Pedal 11");
  await expect(page.locator(".state")).toHaveText("Saved on the pedal");
});

test("while comparing, Save is off and says why", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Edited");
  await expect(bar(page, "Save to 011")).toHaveAttribute("title", "");
  await bar(page, "Compare with saved").click();
  await expect(name(page)).toHaveValue("Transistor Tape");
  await expect(bar(page, "Save to 011")).toBeDisabled();
  await expect(bar(page, "Save to 011")).toHaveAttribute("title", "Go back to your edits to save");
  await bar(page, "Compare with saved").click();
  await expect(name(page)).toHaveValue("Edited");
  await expect(bar(page, "Save to 011")).toBeEnabled();
});

test("a Swap that ends after the owner moved on doesn't pull the editor back", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await more(page, "Swap…");
  await dlg(page).getByLabel("Swap with slot").selectOption("20");
  await hold(page, "acks");
  await dlg(page).getByRole("button", { name: "Swap", exact: true }).click();
  await held(page);
  await row(page, 30).locator(".play").click();
  await release(page);
  await expect(toast(page)).toHaveText("Wrote 011, 020, checked.", { timeout: 10000 });
  await expect(name(page)).toHaveValue("Dynamic Hall");
  await expect(page.locator(".head .num")).toHaveText("030");
  await expect(page.locator(".plate .ctl").first()).toBeVisible();
  await page.clock.runFor(2000);
  await expect(page.locator(".head .num")).toHaveText("030");
  await open(page, 11, "Arbitrator Fuzz");  // read again, not what it was
});

test("Copy and Swap onto a preset keep its draft; read again with another model, the draft is dropped with a message", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Draft 11");
  await more(page, "Swap…");
  await dlg(page).getByLabel("Swap with slot").selectOption("20");
  await dlg(page).getByRole("button", { name: "Swap", exact: true }).click();
  await expect(toast(page)).toHaveText("Wrote 011, 020, checked.", { timeout: 10000 });
  expect(await onPedal(page, 11)).toBe("Arbitrator Fuzz");
  await expect(name(page)).toHaveValue("Draft 11");
  await expect(page.locator(".silk")).toHaveText("Transistor Tape");
  await expect(dirty(page, 11)).toHaveCount(1);
  await expect(bar(page, "Undo")).toBeDisabled();  // R25: its undo entries are over
  // Compare shows what the pedal has now; Save would overwrite it, so it asks
  await bar(page, "Compare with saved").click();
  await expect(name(page)).toHaveValue("Arbitrator Fuzz");
  await expect(page.locator(".silk")).toHaveText("Arbitrator Fuzz");
  await page.locator("#bar-compare").click();
  await bar(page, "Save to 011").click();
  await expect(dlg(page).locator("h3")).toHaveText("Changed on the pedal");
  await page.keyboard.press("Escape");
  await expect(bar(page, "Revert")).toBeEnabled();
  // opened again: its values don't fit the model the pedal has there now
  await open(page, 12, "Dynamic Bloom");
  await open(page, 11, "Arbitrator Fuzz");
  await expect(page.locator(".toast.bad")).toHaveText("Preset 011 has another model on the pedal now. Your unsaved edits to it were dropped.");
  await expect(dirty(page, 11)).toHaveCount(0);
  expect(await writes(page)).toEqual([11, 20]);
});

test("Save, Undo and Revert are off while another preset is being read", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Draft 11");
  await open(page, 12, "Dynamic Bloom");
  await name(page).fill("Draft 12");  // both have edits: the bar must act on neither until 011 is in
  await row(page, 12).locator(".play").focus();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));  // the rail rests on 011, but its read hasn't started (R28)
  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".face-wait")).toHaveText("Reading preset 011…");
  await expect(page.locator(".state")).toHaveText("Save to hear your edits");
  for (const b of ["Save to 011", "Undo", "Revert"]) await expect(bar(page, b)).toBeDisabled();
  await hold(page, "records");
  await page.clock.resume();
  await held(page);
  for (const b of ["Save to 011", "Undo", "Revert"]) await expect(bar(page, b)).toBeDisabled();  // nor while it's read
  await release(page);
  await expect(name(page)).toHaveValue("Draft 11");
  for (const b of ["Save to 011", "Undo", "Revert"]) await expect(bar(page, b)).toBeEnabled();
});

test.describe("untested firmware", () => {
  test.use({ midi: { names: [], hx: { ...HX, firmware: "3.9.0.0.0" } } });
  test("Save stays off until writes are allowed", async ({ page }) => {
    await connected(page, /^Connected, firmware 3\.90\. The pedal is on 010 [^…]+$/);
    await open(page, 11, "Transistor Tape");
    await name(page).fill("Edited");
    await expect(page.locator(".state")).toHaveText("Save to hear your edits");
    await expect(bar(page, "Save to 011")).toBeDisabled();
    await page.getByRole("button", { name: "Allow writes on untested firmware" }).click();
    await dlg(page).getByRole("button", { name: "Allow", exact: true }).click();
    await expect(bar(page, "Save to 011")).toBeEnabled();
  });
});

// ---- the keyboard focus, when a pressed button goes away -------------------------------------------------------------
test("the keyboard focus stays by the preset when Compare or Select on pedal goes away", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Mine 11");
  await bar(page, "Compare with saved").click();
  await bar(page, "Compare with saved").press("Enter");
  await expect(name(page)).toHaveValue("Mine 11");
  await expect(bar(page, "Compare with saved")).toBeFocused();
  await page.getByRole("button", { name: "Select on pedal" }).press("Enter");
  await expect(page.locator("#status-text")).toContainText("011", { timeout: 10000 });
  await expect(page.locator("#main .head")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(name(page)).toBeFocused();
});

// ---- leaving the page (R40) ----------------------------------------------------------------------------------------
// reload as the owner does; what the browser asked, answered with `leave`
async function reloading(page, leave) {
  const asked = [];
  const on = (d) => { asked.push(d.type()); return leave ? d.accept() : d.dismiss(); };
  page.on("dialog", on);
  if (leave) await page.reload();
  else {
    await inPage(page, () => { setTimeout(() => location.reload(), 0); });
    await page.clock.runFor(100);
    await expect.poll(() => asked.length).toBe(1);
  }
  page.off("dialog", on);
  return asked;
}

test("R40: a reload asks while there are unsaved edits, and not when there are none", async ({ page }) => {
  await connected(page);
  await open(page, 11, "Transistor Tape");
  expect(await reloading(page, true)).toEqual([]);
  await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 10000 });
  await byNumber(page);
  await open(page, 11, "Transistor Tape");
  await name(page).fill("Mine 11");
  await open(page, 30, "Dynamic Hall");  // the edits are in another preset than the one shown
  expect(await reloading(page, false)).toEqual(["beforeunload"]);
  await open(page, 11, "Mine 11");
  await bar(page, "Revert").click();
  expect(await reloading(page, true)).toEqual([]);
});

test.describe("both pedals connected", () => {
  test.use({ midi: { names: ["ZOOM MS Plus Series MIDI 1 32:0"], hx: HX } });

  test("R40: the header's switch asks while there are unsaved edits; Cancel stays on this pedal, also for the next load", async ({ page }) => {
    await page.clock.install();
    await page.goto("/app.html");
    await page.locator(".state-screen").getByRole("button", { name: "HX One", exact: true }).click();
    await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 10000 });
    await byNumber(page);
    await open(page, 11, "Transistor Tape");
    await name(page).fill("Mine 11");
    const asked = [];
    page.on("dialog", (d) => { asked.push(d.type()); return d.accept(); });
    const sw = page.locator("#btn-device");
    for (const no of [() => dlg(page).getByRole("button", { name: "Cancel" }).click(), () => page.keyboard.press("Escape")]) {
      await sw.click();
      await expect(dlg(page).locator("p").first()).toHaveText("Your unsaved edits to 011 will be lost.");
      await no();
      await expect(dlg(page)).not.toBeVisible();
      await expect(name(page)).toHaveValue("Mine 11");
    }
    await sw.click();
    await dlg(page).getByRole("button", { name: "Switch and lose the edits" }).click();
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 10000 });
    expect(asked).toEqual([]);  // asked once, not again by the browser
  });

  test("R40: staying after all, when the browser asks about a save in progress, keeps the question for the next reload", async ({ page }) => {
    await page.clock.install();
    await page.goto("/app.html");
    await page.locator(".state-screen").getByRole("button", { name: "HX One", exact: true }).click();
    await expect(page.locator("#status-text")).toHaveText(hxStatus("010"), { timeout: 10000 });
    await byNumber(page);
    await open(page, 30, "Dynamic Hall");
    await name(page).fill("Mine 30");
    await open(page, 11, "Transistor Tape");
    await name(page).fill("Mine 11");
    await hold(page, "acks");
    await bar(page, "Save to 011").click();
    await held(page);
    const asked = [];
    page.on("dialog", (d) => { asked.push(d.type()); return asked.length === 1 ? d.dismiss() : d.accept(); });
    await page.locator("#btn-device").click();
    await dlg(page).getByRole("button", { name: "Switch and lose the edits" }).click();
    await expect.poll(() => asked.length).toBe(1);  // the save is running: the owner stays
    await release(page);
    await expect(toast(page)).toHaveText("Saved 011, checked", { timeout: 10000 });
    await expect(dirty(page, 30)).toHaveCount(1);
    await page.reload();
    expect(asked).toEqual(["beforeunload", "beforeunload"]);
  });
});
