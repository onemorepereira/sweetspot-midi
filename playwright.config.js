// Playwright walkthroughs (spec AC9, AC13): headless Firefox and Chromium against a local static server of
// web/ with the production headers (webtests/browser/server.js). Run with `npm run walkthroughs`.
import { defineConfig } from "@playwright/test";

const PORT = 8765;
export default defineConfig({
  testDir: "webtests/browser",
  testMatch: "*.spec.js",
  timeout: 60_000,
  fullyParallel: false,
  workers: 2,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, bypassCSP: false, trace: "retain-on-failure" },
  projects: [
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "chromium", use: { browserName: "chromium" } },
  ],
  // UPSTREAM=http://127.0.0.1:18080 runs the walkthroughs against a running image (B6); see server.js
  webServer: { command: `tools/build_web.sh --no-check && node webtests/browser/server.js ${PORT}`, url: `http://127.0.0.1:${PORT}/`, reuseExistingServer: false },
});
