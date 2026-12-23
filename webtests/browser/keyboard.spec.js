// Spec AC13: a keyboard-only pass in Firefox (web AC16: keyboard operable). No mouse: focus moves with Tab,
// Shift+Tab and the arrow keys; actions with Enter, Space and Escape. Plus AC15's stored refusal count in
// the log panel.
import { test, expect, connected, inPage, dlg, tabTo, STATUS } from "./walk.js";

test("keyboard only: play, rename with its result, a knob, tempo, the Backups drawer and the log", async ({ page, browserName }) => {
  test.skip(browserName !== "firefox", "the keyboard pass runs in Firefox (spec AC13)");
  await connected(page);
  const key = (k) => page.keyboard.press(k);

  // the library: Tab to the first row, arrows down to row 03, Enter plays it
  await tabTo(page, '.row[data-slot="0"] .play');
  await key("ArrowDown");
  await key("ArrowDown");
  await expect(page.locator('.row[data-slot="2"] .play')).toBeFocused();
  await key("Enter");
  await expect.poll(() => inPage(page, () => window.__midi.sim.current)).toBe(2);

  // its ⋯ menu: Rename is offered for another row; Escape closes a menu and returns focus
  await key("ArrowDown");
  await key("Tab");
  await expect(page.locator('.row[data-slot="3"] .more')).toBeFocused();
  await key("Enter");
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  await key("Escape");
  await expect(page.locator('.row[data-slot="3"] .more')).toBeFocused();
  await key("Enter");
  for (const item of ["Edit patch without playing it…", "Rename “Patch 03”…"]) {
    await key("ArrowDown");
    await expect(page.locator(":focus")).toHaveText(item);
  }
  await key("Enter");
  await expect(dlg(page).getByRole("textbox")).toBeFocused();
  await page.keyboard.press("Control+A");
  await page.keyboard.type("Keys Only");
  await expect(dlg(page).getByRole("button", { name: "Rename slot 04" })).toBeEnabled();
  await tabTo(page, "#dlg button.primary");
  await key("Enter");
  await expect(dlg(page).locator(".result .head")).toHaveText("Slot 04 written — verified", { timeout: 30000 });
  await key("Escape");  // closes the result
  await expect(dlg(page)).not.toBeVisible();
  await expect(page.locator('.row[data-slot="3"] .nm')).toHaveText("Keys Only");

  // a knob on the board and the tempo
  await tabTo(page, '.ped [role="slider"]');
  const before = (await inPage(page, () => window.__midi.received)).length;
  await key("ArrowUp");
  await expect.poll(async () => (await inPage(page, () => window.__midi.received)).length).toBeGreaterThan(before);
  await tabTo(page, "#tempo", { back: true });
  const bpm = Number(await page.locator("#tempo").getAttribute("aria-valuenow"));
  await key("ArrowUp");
  await expect(page.locator("#tempo")).toHaveAttribute("aria-valuenow", String(bpm + 1));
  await expect.poll(async () => (await inPage(page, () => window.__midi.received)).some((m) => m.startsWith("f052006e6420006402"))).toBe(true);

  // the Backups drawer: open with Enter, its first control focused, Escape closes and returns focus
  await tabTo(page, "#btn-backups");
  await key("Enter");
  await expect(page.locator("#backups-drawer")).toBeVisible();
  await expect(page.locator("#backups-drawer .set-x")).toBeFocused();
  await tabTo(page, "#backups-drawer button:not(.set-x)");
  await expect(page.locator(":focus")).toHaveText("Take a full backup");
  await key("Escape");
  await expect(page.locator("#backups-drawer")).toHaveCount(0);
  await expect(page.locator("#btn-backups")).toBeFocused();

  // the log panel
  await tabTo(page, "#btn-log");
  await key("Enter");
  await expect(page.locator("#log-drawer")).toContainText("confirmed write slot 04");
  await key("Escape");
  await expect(page.locator("#btn-log")).toBeFocused();
});

test("AC15: the stored refusal count shows in the log button and panel, across reloads", async ({ page }) => {
  await connected(page);
  await expect(page.locator("#btn-log")).toHaveText("Log");
  // a count kept in IndexedDB (as transport refusals store it), seen by the next load
  await page.evaluate(() => new Promise((resolve, reject) => {
    const r = indexedDB.open("sweetspot");
    r.onsuccess = () => {
      const tx = r.result.transaction("meta", "readwrite");
      tx.objectStore("meta").put({ key: "refusals_total", value: 2 });
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }));
  await page.reload();
  await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
  await expect(page.locator("#btn-log")).toHaveText("Log (2 refused)");
  await page.locator("#btn-log").click();
  await expect(page.locator("#log-drawer")).toContainText("Messages the safety check refused, in all time in this browser: 2.");
});
