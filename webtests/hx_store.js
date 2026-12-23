// Test helpers for the HX One port (not served): an in-memory backup store with safety.js's interface, the shipped
// model data, and the recorder's fixed signing key.
import { readFileSync } from "node:fs";
import { ROOT } from "./helpers.js";
import { Trust } from "../web/engine/trust.js";

export const RECORD_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);  // tests/recorder.py RECORD_KEY
export const shippedModels = () => JSON.parse(readFileSync(`${ROOT}src/sweetspot/data/hxone_models.json`, "utf8"));

// a backup store held in memory: folder name -> [[file, bytes]]
export class MemFolders {
  constructor({ root = "", trust, now, broken = null } = {}) {
    this.root = root; this.trust = trust; this._now = now; this.broken = broken;  // broken: the error text every write throws
    this.folders = new Map();
  }
  now() { return this._now(); }
  pathOf(name) { return this.root ? (name ? `${this.root}/${name}` : this.root) : name; }
  async exists(name) { return this.folders.has(name); }
  async writeFolder(name, files) {
    if (this.broken !== null) throw new Error(this.broken);
    if (this.folders.has(name)) throw new Error(`[Errno 17] File exists: '${this.pathOf(name)}'`);
    this.folders.set(name, files.map(([n, b]) => [n, Uint8Array.from(b)]));
  }
  async readFolder(name) { return this.folders.get(name) ?? null; }
}

export const testTrust = () => Trust.fromRawKey(RECORD_KEY);
