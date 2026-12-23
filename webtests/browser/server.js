// A static server of web/ for the Playwright walkthroughs (spec AC9, AC13), with the production response
// headers read from deploy/nginx.conf, so the walkthroughs run under the production CSP. Test-only paths:
//   /__test__/...      webtests/ (the fake Web MIDI and the pedal simulator)
//   /web/...           web/ again (the simulator's own imports of the core modules, as ../web/core/...)
//   /__fixtures__/...  tests/fixtures/ (the simulator's patches)
// With UPSTREAM=http://host:port, the app's own paths are proxied to that server (the built image, B6) with
// its headers untouched; only the test-only paths above come from disk.
// Usage: [UPSTREAM=...] node webtests/browser/server.js [port]
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { join, normalize, extname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PORT = Number(process.argv[2] ?? process.env.PORT ?? 8765);

// the server-level add_header lines of deploy/nginx.conf (the same headers the image sends)
export function nginxHeaders(conf = readFileSync(join(ROOT, "deploy/nginx.conf"), "utf8")) {
  const out = {};
  for (const m of conf.matchAll(/^\s*add_header\s+(\S+)\s+"([^"]*)"\s+always;/gm)) out[m[1]] = m[2];
  return out;
}
const HEADERS = nginxHeaders();
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".css": "text/css",
  ".woff2": "font/woff2", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".bin": "application/octet-stream", ".txt": "text/plain; charset=utf-8", "": "text/plain; charset=utf-8" };
const MOUNTS = [["/__test__/", "webtests/"], ["/__fixtures__/", "tests/fixtures/"], ["/web/", "web/"], ["/", "web/"]];

const UPSTREAM = process.env.UPSTREAM;
const TEST_ONLY = ["/__test__/", "/__fixtures__/", "/web/"];

async function proxy(req, res) {
  try {
    const up = await fetch(new URL(req.url, UPSTREAM), { method: req.method, redirect: "manual" });
    const headers = {};
    up.headers.forEach((v, k) => { headers[k] = v; });
    delete headers["content-encoding"]; delete headers["content-length"]; delete headers["transfer-encoding"];
    res.writeHead(up.status, headers);
    res.end(Buffer.from(await up.arrayBuffer()));
  } catch (e) {
    console.error(`upstream ${UPSTREAM} failed for ${req.url}: ${e.message}`);
    res.writeHead(502); res.end("upstream failed");
  }
}

export const requests = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  requests.push(url.pathname);
  if (UPSTREAM && !TEST_ONLY.some((p) => url.pathname.startsWith(p))) { proxy(req, res); return; }
  for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
  let path = decodeURIComponent(url.pathname);
  if (path.endsWith("/")) path += "index.html";
  const [prefix, dir] = MOUNTS.find(([p]) => path.startsWith(p));
  const base = join(ROOT, dir);
  const file = normalize(join(base, path.slice(prefix.length)));
  if (!file.startsWith(base)) { res.writeHead(403); res.end(); return; }
  try {
    if (!statSync(file).isFile()) throw new Error("not a file");
    res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
    res.writeHead(200);
    res.end(readFileSync(file));
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
server.listen(PORT, "127.0.0.1", () => console.log(`serving ${UPSTREAM ? `${UPSTREAM} (proxied)` : "web/"} on http://localhost:${PORT}/`));
