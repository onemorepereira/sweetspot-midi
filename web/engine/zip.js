// A minimal zip for backup export and import (design ADR-B8, spec AC10, AC11). No dependency.
//
//   writeZip(entries)                 [[path, Uint8Array]] -> a zip of stored (method 0) entries, CRC-32
//                                     from codec.js
//   readZip(bytes, limits)            the end-of-central-directory record, then the central and local
//                                     headers; method 0, or method 8 through DecompressionStream
//                                     ("deflate-raw"), inflated with a cap. Every name is checked against
//                                     the whitelist before it is used; files are kept in a Map.
//   exportFolders / exportAll         spec AC10's layouts: one folder per backup; "Download everything" in zips
//                                     of at most 40 MB and 4,000 entries, with unique folder names (-2, -3, ...)
//   checkImport(bytes, fns)           content decides (AC10): each folder (or the files at the root) is a
//                                     full backup, checked with ops._load_backup's rules and messages, or a
//                                     pre-write backup (slot-NN.bin, each with an optional .origin.json).
//                                     An hxone-… folder is an HX One backup, checked by the caller's load_hx
//                                     (safety.js); sweetspot-settings holds favourites, set lists and models
//
// Every refusal is ZipRefused. Its message is the spec's "This zip isn't a Sweetspot backup." unless Python
// has its own text (a damaged full backup); `reason` says which rule refused it.

import { crc32 } from "../core/codec.js";
import { MemFS, join } from "./memfs.js";
import { TEXT, deviceOf } from "./store.js";

export const LIMITS = {
  one: { bytes: 4 * 1024 * 1024, entries: 400 },        // one backup
  all: { bytes: 40 * 1024 * 1024, entries: 4000, unpacked: 80 * 1024 * 1024 },      // a "Download everything" zip
};
export const CAP = { bin: 64 * 1024, body: 64 * 1024, json: 256 * 1024, hx1b: 256 * 1024 };  // inflated size per entry, by extension
const capOf = (name) => CAP[name.split(".").pop()];
// One-way door: people keep these zips, so later versions go on reading this folder's v1 file
export const SETTINGS = Object.freeze({ folder: "sweetspot-settings", file: "settings.json" });

export class ZipRefused extends Error {
  constructor(reason, message = TEXT.not_backup) { super(message); this.name = "ZipRefused"; this.reason = reason; }
}
const refuse = (reason, message) => { throw new ZipRefused(reason, message); };

const enc = new TextEncoder();
const NAME = /^(manifest\.json|slot-\d{2}\.bin|slot-\d{2}\.origin\.json)$/;
const HX_NAME = /^(meta\.json|HX One\.hx1b|slot-\d{3}\.body|globals\.body)$/;
const nameOk = (folder, name) => (folder === SETTINGS.folder ? name === SETTINGS.file : (deviceOf(folder) === "hxone" ? HX_NAME : NAME).test(name));
const ignored = (path) => path.split("/")[0] === "__MACOSX" || path.split("/").pop() === ".DS_Store";

// ---- writer ---------------------------------------------------------------------------------------------
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: (Math.max(d.getFullYear() - 1980, 0) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export function zipSize(entries) {
  return entries.reduce((s, [p, b]) => s + 30 + 46 + 2 * enc.encode(p).length + b.length, 22);
}

export function writeZip(entries, { date = new Date() } = {}) {
  const { time, date: dd } = dosTime(date);
  const out = new Uint8Array(zipSize(entries));
  const dv = new DataView(out.buffer);
  let o = 0;
  const central = [];
  for (const [path, data] of entries) {
    const name = enc.encode(path), crc = crc32(data), flags = /[^\x20-\x7e]/.test(path) ? 0x0800 : 0;
    central.push({ name, crc, size: data.length, offset: o, flags });
    dv.setUint32(o, 0x04034b50, true); dv.setUint16(o + 4, 20, true); dv.setUint16(o + 6, flags, true);
    dv.setUint16(o + 8, 0, true); dv.setUint16(o + 10, time, true); dv.setUint16(o + 12, dd, true);
    dv.setUint32(o + 14, crc, true); dv.setUint32(o + 18, data.length, true); dv.setUint32(o + 22, data.length, true);
    dv.setUint16(o + 26, name.length, true); dv.setUint16(o + 28, 0, true);
    out.set(name, o + 30); out.set(data, o + 30 + name.length);
    o += 30 + name.length + data.length;
  }
  const cd = o;
  for (const c of central) {
    dv.setUint32(o, 0x02014b50, true); dv.setUint16(o + 4, 20, true); dv.setUint16(o + 6, 20, true);
    dv.setUint16(o + 8, c.flags, true); dv.setUint16(o + 10, 0, true); dv.setUint16(o + 12, time, true);
    dv.setUint16(o + 14, dd, true); dv.setUint32(o + 16, c.crc, true); dv.setUint32(o + 20, c.size, true);
    dv.setUint32(o + 24, c.size, true); dv.setUint16(o + 28, c.name.length, true);
    // extra, comment, disk, internal and external attributes: 0
    dv.setUint32(o + 42, c.offset, true);
    out.set(c.name, o + 46);
    o += 46 + c.name.length;
  }
  dv.setUint32(o, 0x06054b50, true);
  dv.setUint16(o + 8, central.length, true); dv.setUint16(o + 10, central.length, true);
  dv.setUint32(o + 12, o - cd, true); dv.setUint32(o + 16, cd, true);
  return out;
}

// spec AC10's export layout: one folder per backup, its files inside
export const exportFolders = (backups) => backups.flatMap(({ folder, files }) => files.map(([n, b]) => [`${folder}/${n}`, b]));

// unique folder names for "Download everything": a repeated name gets -2, -3, ... (ADR-B8)
export function uniqueFolders(names) {
  const used = new Set(), out = [];
  for (const n of names) {
    let name = n;
    for (let k = 2; used.has(name); k++) name = `${n}-${k}`;
    used.add(name); out.push(name);
  }
  return out;
}

// "Download everything": backups [{folder, files}] split into zips of at most LIMITS.all, each importable
export function exportAll(backups, { date = new Date(), limits = LIMITS.all } = {}) {
  const names = uniqueFolders(backups.map((b) => b.folder));
  const groups = [];
  let cur = [], size = 22, count = 0;
  for (const [i, b] of backups.entries()) {
    const entries = exportFolders([{ folder: names[i], files: b.files }]);
    const s = zipSize(entries) - 22;
    if (s + 22 > limits.bytes || entries.length > limits.entries) refuse("backup-too-large");
    if (cur.length && (size + s > limits.bytes || count + entries.length > limits.entries)) {
      groups.push(cur); cur = []; size = 22; count = 0;
    }
    cur.push(...entries); size += s; count += entries.length;
  }
  if (cur.length) groups.push(cur);
  return groups.map((g) => writeZip(g, { date }));
}

// ---- reader ---------------------------------------------------------------------------------------------
// path checks, before a name is used for anything (ADR-B8)
function checkName(path) {
  if (!path.length || path.includes("\\") || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) refuse("bad-path");
  const isDir = path.endsWith("/");
  const parts = (isDir ? path.slice(0, -1) : path).split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) refuse("bad-path");
  if (ignored(path)) return { ignored: true };
  if (parts.length > (isDir ? 1 : 2)) refuse("too-deep");
  if (isDir) return { dir: true };
  const folder = parts.length === 2 ? parts[0] : null, name = parts[parts.length - 1];
  if (!nameOk(folder, name)) refuse("unknown-file");
  return { folder, name };
}

function findEocd(dv, n) {
  for (let i = n - 22; i >= Math.max(0, n - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === 0x06054b50 && i + 22 + dv.getUint16(i + 20, true) === n) return i;
  }
  return -1;
}

// streamed inflation that stops past `limit` bytes
async function inflate(comp, limit) {
  const ds = new DecompressionStream("deflate-raw");
  const w = ds.writable.getWriter();
  w.write(comp).catch(() => {});
  w.close().catch(() => {});
  const r = ds.readable.getReader(), chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      total += value.length;
      if (total > limit) { r.cancel().catch(() => {}); refuse("inflate-cap"); }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof ZipRefused) throw e;
    refuse("bad-deflate");
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// -> {entries: [{folder, name, data}], count}; limits: the most bytes and entries this zip may have
export async function readZip(bytes, limits = LIMITS.all) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  const n = bytes.length;
  if (n > limits.bytes) refuse("too-large");
  if (n < 22) refuse("no-eocd");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, n);
  const e = findEocd(dv, n);
  if (e < 0) refuse("no-eocd");
  if (e >= 20 && dv.getUint32(e - 20, true) === 0x07064b50) refuse("zip64");
  const disk = dv.getUint16(e + 4, true), cdDisk = dv.getUint16(e + 6, true), here = dv.getUint16(e + 8, true);
  const total = dv.getUint16(e + 10, true), cdSize = dv.getUint32(e + 12, true), cdOff = dv.getUint32(e + 16, true);
  if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) refuse("zip64");
  if (disk !== 0 || cdDisk !== 0 || here !== total) refuse("multi-disk");
  if (total > limits.entries) refuse("too-many-entries");
  if (cdOff + cdSize > e) refuse("bad-central-directory");
  const seen = new Set(), heads = [];
  let o = cdOff, unpacked = 0;
  const names = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < total; i++) {
    if (o + 46 > cdOff + cdSize || dv.getUint32(o, true) !== 0x02014b50) refuse("bad-central-directory");
    const flags = dv.getUint16(o + 8, true), method = dv.getUint16(o + 10, true), crc = dv.getUint32(o + 16, true);
    const csize = dv.getUint32(o + 20, true), usize = dv.getUint32(o + 24, true);
    const nl = dv.getUint16(o + 28, true), xl = dv.getUint16(o + 30, true), cl = dv.getUint16(o + 32, true);
    const local = dv.getUint32(o + 42, true);
    if (o + 46 + nl + xl + cl > cdOff + cdSize) refuse("bad-central-directory");
    let path;
    try {
      path = names.decode(bytes.subarray(o + 46, o + 46 + nl));
    } catch {
      refuse("bad-path");
    }
    for (let x = o + 46 + nl; x + 4 <= o + 46 + nl + xl; x += 4 + dv.getUint16(x + 2, true)) {
      if (dv.getUint16(x, true) === 0x0001) refuse("zip64");
    }
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) refuse("zip64");
    o += 46 + nl + xl + cl;
    const c = checkName(path);
    if (seen.has(path)) refuse("duplicate");
    seen.add(path);
    if (c.ignored || c.dir) continue;
    if (flags & 0x0001) refuse("encrypted");
    if (method !== 0 && method !== 8) refuse("method");
    if (usize > capOf(c.name)) refuse("entry-too-large");
    unpacked += usize;
    if (unpacked > (limits.unpacked ?? LIMITS.all.unpacked)) refuse("too-large");
    heads.push({ ...c, path, method, crc, csize, usize, local });
  }
  const out = [];
  for (const h of heads) {
    const l = h.local;
    if (l + 30 > cdOff || dv.getUint32(l, true) !== 0x04034b50) refuse("bad-local-header");
    const start = l + 30 + dv.getUint16(l + 26, true) + dv.getUint16(l + 28, true);
    if (start + h.csize > cdOff) refuse("bad-local-header");
    const comp = bytes.subarray(start, start + h.csize);
    let data;
    if (h.method === 0) {
      if (h.csize !== h.usize) refuse("size-mismatch");
      data = comp.slice();
    } else {
      data = await inflate(comp, Math.min(h.usize, capOf(h.name)));
    }
    if (data.length !== h.usize) refuse("size-mismatch");
    if (crc32(data) !== h.crc) refuse("crc");
    out.push({ folder: h.folder, name: h.name, data });
  }
  return { entries: out, count: total };
}

// ---- import: content decides (spec AC10) ------------------------------------------------------------------
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// What the zip holds: {found: [{folder, kind, files, presets}], settings, left_out: [{folder, reason}]}, each backup
// checked. `load_backup(dir, fs)` is ops.F._load_backup; `load_hx(folder, files)` checks an HX One backup, gives its
// number of presets and throws ZipRefused; `label` names the backup in Python's messages when its files are at the root.
// A zip with one thing in it is refused if that is bad. From one with several, the bad ones are left out and named.
export async function checkImport(bytes, { load_backup, load_hx, label = "backup" }) {
  const { entries, count } = await readZip(bytes, LIMITS.all);
  const atRoot = entries.filter((x) => x.folder === null), inFolders = entries.filter((x) => x.folder !== null);
  if (atRoot.length && inFolders.length) refuse("mixed-layout");
  const groups = new Map();
  for (const x of entries) {
    const key = x.folder ?? "";
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(x.name, x.data);
  }
  if (!groups.size) refuse("empty");
  if (groups.size === 1 && ((bytes.length ?? bytes.byteLength) > LIMITS.one.bytes || count > LIMITS.one.entries)) refuse("too-large");
  const found = [], left_out = [];
  let settings = null, first = null;
  for (const [folder, map] of groups) {
    const files = [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    try {
      if (folder === SETTINGS.folder) settings = parseSettings(map.get(SETTINGS.file));
      else if (deviceOf(folder) === "hxone") found.push({ folder, kind: null, files, presets: await load_hx(folder, files) });
      else found.push({ folder: folder || null, kind: await classify(folder || label, map, load_backup), files });
    } catch (e) {
      if (!(e instanceof ZipRefused)) throw e;
      first ??= e;
      left_out.push({ folder, reason: e.message });
    }
  }
  if (first && !found.length && settings === null) throw first;
  return { found, settings, left_out };
}

// what is in it is judged where it is used (prefs.js clean(), models.js): here only that it is a v1 file
function parseSettings(bytes) {
  let doc = null;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    refuse("settings", TEXT.bad_settings);
  }
  if (doc === null || typeof doc !== "object" || doc.v !== 1) refuse("settings", TEXT.bad_settings);
  return doc;
}

async function classify(name, files, load_backup) {
  if (files.has("manifest.json")) {
    // ops._load_backup's rules and Python's message (spec AC11), on a tree holding just these files
    const fs = new MemFS(), dir = join("/", name);
    fs.mkdir(dir, { parents: true });
    for (const [n, b] of files) fs.write(join(dir, n), b);
    try {
      await load_backup(dir, fs);
    } catch (e) {
      if (e?.name === "UsageError") refuse("full-backup", e.message.replaceAll(dir, name));
      throw e;
    }
    return "full";
  }
  const bins = [...files.keys()].filter((n) => n.endsWith(".bin"));
  if (!bins.length) refuse("no-slots");
  for (const n of files.keys()) if (n.endsWith(".origin.json") && !files.has(n.replace(/\.origin\.json$/, ".bin"))) refuse("orphan-origin");
  return name.startsWith("pre-switch-") ? "preswitch" : "prewrite";
}

// a stored backup holding every one of these files, byte for byte ("Already stored")
export const alreadyStored = (files, stored) => stored.find((r) => files.every(([n, b]) => r.files.some(([m, c]) => m === n && sameBytes(b, c)))) ?? null;
