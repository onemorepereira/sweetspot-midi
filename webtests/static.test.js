// Spec AC6 "One path to the pedal" and design ADR-B4's static checks over the served files (web/**/*.js),
// plus what the production CSP needs from index.html (spec AC2) and the fork's removals (ADR-B1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT } from "./helpers.js";

const WEB = join(ROOT, "web");
function walk(dir) {
  const out = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (n !== "data") out.push(...walk(p)); } else out.push(p);
  }
  return out;
}
const FILES = walk(WEB);
const JS = FILES.filter((f) => f.endsWith(".js")).map((f) => ({ name: relative(WEB, f), text: readFileSync(f, "utf8") }));
const hits = (re) => JS.flatMap(({ name, text }) => text.split("\n").map((line, i) => [name, i + 1, line]).filter(([, , line]) => re.test(line)));
const ADAPTERS = new Set(["engine/transport.js", "engine/midi.js"]);

test("served JS exists (the scan sees the app)", () => {
  for (const f of ["engine/transport.js", "engine/midi.js", "ui/app.js", "ui/connect.js", "ui/backups.js"]) assert.ok(JS.some((j) => j.name === f), f);
});

test("AC6: exactly one `.send(` in web/, in transport.js, right after the guard's check on the same message", () => {
  const sends = hits(/\.send\s*\(/);
  assert.deepEqual(sends.map(([n, l, s]) => `${n}:${l}: ${s.trim()}`).length, 1, sends.map(([n, l, s]) => `${n}:${l}: ${s.trim()}`).join("\n"));
  const [name, line, src] = sends[0];
  assert.equal(name, "engine/transport.js");
  assert.match(src, /this\._port\.output\.send\(raw\);/);
  // the function it sits in (design C3): the injected guard's check(raw, cap) first, and nothing else that sends in between
  const lines = JS.find((j) => j.name === name).text.split("\n");
  const start = lines.slice(0, line).map((s, i) => [s, i]).filter(([s]) => /^\s{2}_send\(raw, cap = null\) \{/.test(s)).pop();
  assert.ok(start, "the send is inside Wire._send(raw, cap = null)");
  const body = lines.slice(start[1], line);
  const check = body.findIndex((s) => /^\s*this\._guard\.check\(raw, cap\);/.test(s));
  assert.ok(check >= 0, "this._guard.check(raw, cap) comes first in _send");
  assert.ok(!body.slice(check + 1).some((s) => /\braw\s*=(?!=)/.test(s)), "raw isn't reassigned between the check and the send");
});

test("AC6: no other route to send: no bound, applied or looked-up send, no Reflect.apply", () => {
  assert.deepEqual(hits(/\bsend\s*\.\s*(bind|call|apply)\b|\[\s*["'`]send["'`]\s*\]|Reflect\s*\.\s*apply/).map(([n, l]) => `${n}:${l}`), []);
});

test("AC6/ADR-B4: outputs, MIDIOutput and requestMIDIAccess are named only in transport.js and midi.js", () => {
  const bad = hits(/\boutputs\b|MIDIOutput|requestMIDIAccess/).filter(([n]) => !ADAPTERS.has(n));
  assert.deepEqual(bad.map(([n, l, s]) => `${n}:${l}: ${s.trim()}`), []);
});

test("ADR-B4: no innerHTML (or other HTML parsing sinks) anywhere in web/", () => {
  assert.deepEqual(hits(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment/).map(([n, l]) => `${n}:${l}`), []);
});

test("ADR-B1: the fork has no WebSocket, token or session code", () => {
  assert.deepEqual(hits(/WebSocket|sessionStorage|#t=|\bhello\b/).filter(([, , s]) => !/^\s*\/\//.test(s)).map(([n, l]) => `${n}:${l}`), []);
});

test("docs/hxone-ui: no inline style or handler attribute set from JS (the CSP blocks them)", () => {
  assert.deepEqual(hits(/setAttribute\(\s*["'`](style|on[a-z]+)["'`]/).map(([n, l]) => `${n}:${l}`), []);
});

test("AC2: index.html works under the production CSP: no inline script, style or handler; same-origin only", () => {
  const html = readFileSync(join(WEB, "index.html"), "utf8");
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(m[1], /\bsrc="[^":]+"/, "scripts are files from this origin");
    assert.equal(m[2].trim(), "", "no inline script");
  }
  assert.doesNotMatch(html, /<style\b|\sstyle=|\son[a-z]+=|javascript:/i);
  assert.doesNotMatch(html, /(src|href)="(https?:)?\/\//i, "nothing from another origin");
});

test("AC2: the app's JS fetches only its own data files", () => {
  const fetches = hits(/\bfetch\(/).map(([n, , s]) => `${n}: ${s.trim()}`);
  assert.equal(fetches.length, 2, fetches.join("\n"));
  // the image credits, read when the owner opens them (docs/hxone-ui design ADR-U3, R9)
  assert.equal(fetches[1], 'ui/hx/settings.js: const r = await fetch("img/hx/SOURCES.json");');
  // the one fetch site loads a fixed list of the app's own data files (docs/hxone ADR-H7 adds the HX One's)
  const m = /^ui\/app\.js: .*\[((?:"data\/[a-z0-9_]+\.json"(?:, )?)+)\]\.map\(\(u\) => fetch\(u\)/.exec(fetches[0]);
  assert.ok(m, fetches[0]);
  const urls = m[1].split(", ").map((u) => JSON.parse(u));
  const ALLOWED = ["data/effects_ms50gp.json", "data/messages.json", "data/hxone_models.json"];
  assert.ok(urls.every((u) => ALLOWED.includes(u)), urls.join(", "));
  assert.deepEqual(urls.slice(0, 2), ALLOWED.slice(0, 2));
  // the only absolute URL is the SVG namespace (a name, never fetched), in the knob both pedals share
  const abs = hits(/https?:\/\//).filter(([, , s]) => !/^\s*\/\//.test(s));
  assert.deepEqual(abs.map(([n, , s]) => `${n}: ${s.trim()}`).sort(), [
    'ui/knob.js: const SVG = "http://www.w3.org/2000/svg";',
  ]);
});

// docs/hxone design ADR-H3, C4: the HX One write capability. Only hxone/ops.js registers it and holds it;
// the token is used only inside writeJob; only ops.js calls session.writeRecord, which takes cap as a required
// argument; the test-only token accessor is never called in web/.
const HXOPS = "hxone/ops.js";
const code = (s) => s.replace(/\/\/.*$/, "");
const codeHits = (re) => hits(re).filter(([, , s]) => re.test(code(s)));

test("ADR-H3/C4: the HX One port exists, and its modules are scanned", () => {
  for (const f of ["codec", "record", "hx1b", "safety", "guard", "models", "session", "ops"]) assert.ok(JS.some((j) => j.name === `hxone/${f}.js`), f);
});

test("ADR-H3/C4: only hxone/ops.js registers the write capability, once, at import", () => {
  const calls = codeHits(/\bregisterWrite\s*\(/).filter(([n, , s]) => !(n === "hxone/guard.js" && /export function registerWrite\(/.test(s)));
  assert.deepEqual(calls.map(([n, , s]) => `${n}: ${s.trim()}`), ["hxone/ops.js: const WRITE = guard.registerWrite();  // the write capability: used only in writeJob (webtests/static.test.js)"]);
});

test("ADR-H3/C4: the token is used only inside writeJob, and only ops.js calls writeRecord", () => {
  const text = JS.find((j) => j.name === HXOPS).text.split("\n");
  const uses = text.map((s, i) => [code(s), i]).filter(([s]) => /\bWRITE\b/.test(s));
  const start = text.findIndex((s) => /^export async function writeJob\(/.test(s));
  const end = text.findIndex((s, i) => i > start && /^}/.test(s));
  assert.ok(start >= 0 && end > start);
  assert.equal(uses.length, 2, uses.map(([s]) => s).join("\n"));
  assert.match(uses[0][0], /^const WRITE = guard\.registerWrite\(\);/);
  assert.ok(uses[1][1] > start && uses[1][1] < end, "the token's one use is in writeJob");
  assert.match(uses[1][0], /await session\.writeRecord\(n, body, WRITE\);/);
  assert.deepEqual(codeHits(/\bWRITE\b/).filter(([n]) => n !== HXOPS).map(([n, l]) => `${n}:${l}`), []);
  const callers = codeHits(/\.writeRecord\s*\(/).map(([n]) => n);
  assert.deepEqual([...new Set(callers)], [HXOPS]);
  const def = JS.find((j) => j.name === "hxone/session.js").text;
  assert.match(def, /\n {2}async writeRecord\(n, body, cap\) \{/, "cap is a required argument");
  assert.deepEqual(codeHits(/_tokenForTests\s*\(/).filter(([n, , s]) => !(n === "hxone/guard.js" && /export function _tokenForTests\(/.test(s))).map(([n, l]) => `${n}:${l}`), []);
});

test("ADR-H3: the HX One session sends only through the Wire (no send of its own)", () => {
  const sess = JS.find((j) => j.name === "hxone/session.js").text;
  assert.match(sess, /this\.wire\._send\(raw, cap\);/);
  assert.deepEqual(hits(/\bWire\b/).filter(([n, , s]) => n.startsWith("hxone/") && /new Wire|extends Wire/.test(s)).map(([n, l]) => `${n}:${l}`), []);
});
