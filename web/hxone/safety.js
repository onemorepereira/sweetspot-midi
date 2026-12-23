// Port of src/sweetspot/hxone/safety.py: HX One backup folders, their meta.json and its MAC (design ADR-H6, C5).
// One-way door: these names and meta.json v1 persist in the owner's backups; later builds keep reading them.
//
//   hxone-<ts>          a full backup: "HX One.hx1b" and meta.json
//   hxone-file-<ts>     an import: the same two files
//   hxone-safety-<ts>   a job backup: slot-NNN.body (1,440 bytes) and/or globals.body (284), and meta.json
//
// The MAC is HMAC-SHA-256 with this browser's key (trust.js macBytes) over "hxone-backup-v1", NUL, the canonical
// JSON of the meta without "mac" (sorted keys, no spaces, UTF-8), NUL, and the SHA-256 digests of the folder's
// other files in name order. A backup is "from this pedal" only if its MAC verifies.
//
// The folders live in an injected store (the browser's backup store, or the tests' in-memory one):
//   store.exists(name) -> Promise<bool>
//   store.writeFolder(name, [[file, Uint8Array]]) -> Promise: the folder appears whole or not at all; refuses a
//                                       name that exists (Python's FileExistsError)
//   store.readFolder(name) -> Promise<[[file, Uint8Array]] | null>
//   store.pathOf(name) -> the folder as the owner sees it (results, messages)
//   store.trust      a trust.js Trust (macBytes, verifyBytes)
//   store.now()      -> {ms, offset}: the local time, as epoch ms and the UTC offset in minutes

import { ValueError } from "../core/errors.js";
import * as hx1b from "./hx1b.js";
import { GLOBALS_BODY, PRESET_BODY, concat } from "./codec.js";
import { dumps, repr } from "./pyfmt.js";

const enc = new TextEncoder();
export const DOMAIN = "hxone-backup-v1";
export const META = "meta.json";
export const HX1B_NAME = "HX One.hx1b";
export const GLOBALS_NAME = "globals.body";
export const KINDS = Object.freeze({ full: "hxone-", file: "hxone-file-", safety: "hxone-safety-" });
const SLOT = /^slot-(\d{3})\.body$/;
const META_KEYS = Object.freeze(["v", "device", "kind", "firmware", "source", "slots", "globals", "taken", "invalid", "mac"]);

export class BackupError extends ValueError { constructor(m) { super(m); this.name = "BackupError"; } }

const p2 = (n) => String(n).padStart(2, "0");
// the local date and time fields of a {ms, offset} stamp (whole seconds, as Python's strftime and
// isoformat(timespec="seconds") show them)
export function fields(when) {
  const d = new Date(Math.floor(when.ms) + when.offset * 60000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
}
export const addSeconds = (when, k) => ({ ms: when.ms + k * 1000, offset: when.offset });
// datetime.isoformat(timespec="seconds") of an aware local time
export function isoSeconds(when) {
  const f = fields(when), o = Math.abs(when.offset);
  return `${f.y}-${p2(f.mo)}-${p2(f.d)}T${p2(f.h)}:${p2(f.mi)}:${p2(f.s)}${when.offset < 0 ? "-" : "+"}${p2(Math.floor(o / 60))}:${p2(o % 60)}`;
}
// the browser's local time now
export const localNow = () => ({ ms: Date.now(), offset: -new Date().getTimezoneOffset() });

export function folderName(kind, when) {
  const f = fields(when);
  return `${KINDS[kind]}${f.y}${p2(f.mo)}${p2(f.d)}-${p2(f.h)}${p2(f.mi)}${p2(f.s)}`;
}
export const slotName = (slot) => `slot-${String(slot).padStart(3, "0")}.body`;

// safety.canonical: sorted keys, no spaces, UTF-8, without "mac"
export function canonical(meta) {
  const body = Object.fromEntries(Object.entries(meta).filter(([k]) => k !== "mac"));
  return enc.encode(dumps(body, { sortKeys: true, compact: true, ensureAscii: false }));
}

async function digests(files) {
  const names = files.map(([n]) => n).sort();
  const map = new Map(files);
  const out = [];
  for (const n of names) out.push(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", map.get(n))));
  return concat(...out);
}

const parts = async (meta, files) => [enc.encode(DOMAIN), Uint8Array.of(0), canonical(meta), Uint8Array.of(0), await digests(files)];

// safety.mac (creates this browser's key on first use)
export async function mac(meta, files, trust) { return trust.macBytes(...(await parts(meta, files))); }

// safety.verify: true if the meta's MAC verifies with this browser's key; never creates the key
export async function verify(meta, files, trust) {
  if (typeof meta.mac !== "string" || !trust.key_exists()) return false;
  return trust.verifyBytes(meta.mac, ...(await parts(meta, files)));
}

// safety.make_meta
export function makeMeta(kind, { firmware, slots, globals, invalid = null, taken }) {
  if (!Object.hasOwn(KINDS, kind)) throw new ValueError(`unknown backup kind ${repr(kind)}`);
  return { v: 1, device: "hxone", kind, firmware, source: kind === "file" ? "file" : "pedal", slots: [...slots].sort((a, b) => a - b),
    globals, taken: isoSeconds(taken), invalid: { ...(invalid ?? {}) }, mac: null };
}

// safety.write_folder: the folder with its files and meta.json, signed unless it is an import. Returns the meta.
export async function writeFolder(store, name, files, meta) {
  meta = { ...meta };
  meta.mac = meta.kind === "file" ? null : await mac(meta, files, store.trust);
  await store.writeFolder(name, [...files, [META, enc.encode(dumps(meta, { indent: 1 }))]]);
  return meta;
}

// safety.write: a safety backup (hxone-safety-<ts>) of the records a job is about to write. slots: Map slot -> body
export async function write(store, name, slots, globalsBody, { firmware, invalid = null, taken }) {
  if (!slots.size && globalsBody === null) throw new ValueError("a safety backup holds at least one record");
  const files = [];
  for (const [slot, body] of slots) {
    if (!(slot >= 0 && slot <= 127) || body.length !== PRESET_BODY) throw new ValueError(`slot ${slot}: a preset body is 1,440 bytes, for slots 0-127`);
    files.push([slotName(slot), Uint8Array.from(body)]);
  }
  if (globalsBody !== null) {
    if (globalsBody.length !== GLOBALS_BODY) throw new ValueError("the globals body is 284 bytes");
    files.push([GLOBALS_NAME, Uint8Array.from(globalsBody)]);
  }
  const meta = makeMeta("safety", { firmware, slots: [...slots.keys()], globals: globalsBody !== null, invalid, taken });
  return writeFolder(store, name, files, meta);
}

// safety.write_hx1b: a full backup (kind "full", read from the pedal) or an import (kind "file")
export async function writeHx1b(store, name, kind, data, { firmware, invalid = null, taken }) {
  if (kind !== "full" && kind !== "file") throw new ValueError("an .hx1b folder is a full backup or an import");
  hx1b.read(data);  // refuses anything that isn't the layout (spec AC8)
  const meta = makeMeta(kind, { firmware: kind === "full" ? firmware : null, slots: [...Array(hx1b.PRESETS).keys()], globals: true, invalid, taken });
  return writeFolder(store, name, [[HX1B_NAME, data]], meta);
}

const isDict = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

function checkMeta(meta) {
  const ok = isDict(meta) && Object.keys(meta).length === META_KEYS.length && META_KEYS.every((k) => Object.hasOwn(meta, k))
    && meta.v === 1 && meta.device === "hxone" && Object.hasOwn(KINDS, meta.kind) && ["pedal", "file"].includes(meta.source)
    && (meta.firmware === null || typeof meta.firmware === "string")
    && Array.isArray(meta.slots) && meta.slots.every((s) => Number.isInteger(s) && s >= 0 && s <= 127)
    && meta.slots.every((s, i) => i === 0 || s > meta.slots[i - 1]) && typeof meta.globals === "boolean"
    && typeof meta.taken === "string" && isDict(meta.invalid) && Object.values(meta.invalid).every((v) => typeof v === "string")
    && (meta.mac === null || typeof meta.mac === "string");
  if (!ok) throw new BackupError("meta.json isn't an HX One backup description (v1)");
  return meta;
}

// safety.Backup
export class Backup {
  constructor(name, path, meta, slots, globalsBody, trusted) {
    this.name = name; this.path = path; this.meta = meta; this.slots = slots; this.globalsBody = globalsBody; this.trusted = trusted;
    Object.freeze(this);
  }
  // "pedal" only for a trusted backup that says so; anything else is a file of unknown origin
  get source() { return this.trusted && this.meta.source === "pedal" ? "pedal" : "file"; }
  get firmware() { return this.trusted ? this.meta.firmware : null; }
}

// safety.read: any C5 backup folder: its records, checked against its meta.json, and whether this browser signed it
export async function read(store, name) {
  const path = store.pathOf(name);
  const all = await store.readFolder(name);
  const metaFile = all?.find(([n]) => n === META);
  let meta;
  try {
    if (!metaFile) throw new Error("no such file");
    meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(metaFile[1]));
  } catch (e) {
    if (e instanceof BackupError) throw e;
    throw new BackupError(`${path}: no readable meta.json (${e?.message ?? e})`);
  }
  checkMeta(meta);
  const files = all.filter(([n]) => n !== META).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const slots = new Map();
  let globalsBody = null;
  if (meta.kind === "safety") {
    for (const [n, data] of files) {
      const m = SLOT.exec(n);
      if (m && Number(m[1]) <= 127 && data.length === PRESET_BODY) slots.set(Number(m[1]), data);
      else if (n === GLOBALS_NAME && data.length === GLOBALS_BODY) globalsBody = data;
      else throw new BackupError(`${path}: unexpected file ${repr(n)} in a safety backup`);
    }
  } else {
    if (files.length !== 1 || files[0][0] !== HX1B_NAME) throw new BackupError(`${path}: a full backup or import holds only ${repr(HX1B_NAME)} and ${repr(META)}`);
    let got;
    try { got = hx1b.read(files[0][1]); } catch (e) { if (e instanceof hx1b.Hx1bError) throw new BackupError(`${path}: ${e.message}`); throw e; }
    got.presets.forEach((b, i) => slots.set(i, b));
    globalsBody = got.globals;
  }
  const have = [...slots.keys()].sort((a, b) => a - b);
  if (have.length !== meta.slots.length || have.some((s, i) => s !== meta.slots[i]) || (globalsBody !== null) !== meta.globals) {
    throw new BackupError(`${path}: its files don't match meta.json`);
  }
  return new Backup(name, path, meta, slots, globalsBody, await verify(meta, files, store.trust));
}
