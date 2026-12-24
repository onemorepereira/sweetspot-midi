// docs/hxone spec AC2 (design ADR-H2): with the HX One and the MS-50G+ both connected, the connect panel
// asks which one; the pick is remembered per browser; one device at a time; the header switches to the other.
import { test, expect, inPage, hxStatus, STATUS } from "./walk.js";

const BOTH = { names: ["ZOOM MS Plus Series MIDI 1 32:0"], hx: { name: "HX One MIDI 1 24:0" } };
const HX_PILL = hxStatus("000");
const sent = (page) => inPage(page, () => ({ ms: window.__midi.sim.sent.length, hx: window.__hx.received.length }));

test.describe("both pedals connected", () => {
  test.use({ midi: BOTH });

  test("AC2: the owner picks one; the pick is remembered; the header switches to the other", async ({ page }) => {
    await page.goto("/app.html");
    const screen = page.locator(".state-screen");
    await expect(screen.locator("h2")).toHaveText("Choose a pedal");
    await expect(screen.locator("p")).toHaveText("Two pedals are connected. Which one?");
    await expect(screen.getByRole("button")).toHaveText(["HX One", "ZOOM MS-50G+"]);
    expect(await sent(page)).toEqual({ ms: 0, hx: 0 });  // nothing is sent before the pick
    await screen.getByRole("button", { name: "HX One", exact: true }).click();
    await expect(page.locator("#status-text")).toHaveText(HX_PILL, { timeout: 10000 });
    expect((await sent(page)).ms).toBe(0);  // one device at a time
    const sw = page.locator("#btn-device");
    await expect(sw).toHaveAccessibleName("Switch to ZOOM MS-50G+");
    // remembered for this browser: the next load goes straight to the HX One
    await page.reload();
    await expect(page.locator("#status-text")).toHaveText(HX_PILL, { timeout: 10000 });
    await expect(page.locator(".state-screen h2")).toHaveCount(0);
    expect((await sent(page)).ms).toBe(0);
    // the header's switch: the MS-50G+, remembered in turn
    await page.locator("#btn-device").click();
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
    expect((await sent(page)).hx).toBe(0);
    await expect(page.locator("#btn-device")).toHaveAccessibleName("Switch to HX One");
    await page.reload();
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
    expect((await sent(page)).hx).toBe(0);
  });

  test("AC2: picking the MS-50G+ drives the MS-50G+ UI as before", async ({ page }) => {
    await page.goto("/app.html");
    await page.locator(".state-screen").getByRole("button", { name: "ZOOM MS-50G+" }).click();
    await expect(page.locator("#status-text")).toHaveText(STATUS, { timeout: 5000 });
    await expect(page.locator("#rows .row")).toHaveCount(100);
    expect((await sent(page)).hx).toBe(0);
  });
});

test.describe("the HX One alone", () => {
  test.use({ midi: { names: [], hx: { name: "HX One MIDI 1" } } });

  test("AC2: it connects at once, with no choice and no switch", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#status-text")).toHaveText(HX_PILL, { timeout: 10000 });
    await expect(page.locator("#btn-device")).toHaveCount(0);
    await expect(page.locator("#btn-tempo, #tempo")).toBeHidden();
    await expect(page.locator("#btn-load")).toBeHidden();
    // AC3's connect sequence went out first: Identity Request, ping ch 0, ping ch 1, count, state query
    const first = await inPage(page, () => window.__hx.received.slice(0, 6));
    expect(first[0]).toBe("f07e7f0601f7");
    expect(first.length).toBe(6);
  });

  test("AC6: the stored refusal count shows in the Log button and drawer, HX One's included", async ({ page }) => {
    await page.goto("/app.html");
    await expect(page.locator("#status-text")).toHaveText(HX_PILL, { timeout: 10000 });
    await page.evaluate(() => new Promise((resolve, reject) => {
      const r = indexedDB.open("sweetspot");
      r.onsuccess = () => {
        const tx = r.result.transaction("meta", "readwrite");
        tx.objectStore("meta").put({ key: "refusals_total", value: 3 });
        tx.oncomplete = () => { r.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    }));
    await page.reload();
    await expect(page.locator("#status-text")).toHaveText(HX_PILL, { timeout: 10000 });
    await expect(page.locator("#btn-log")).toHaveText("Log (3 refused)");
    await page.locator("#btn-log").click();
    await expect(page.locator("#log-drawer .sub")).toHaveText(/^Refused: 3\./);
  });
});
