// Trust: this browser's HMAC key and the MACs over manifests and origin records (design ADR-B7; port of
// ops.py _key, key_ready and _mac, ops.py:360-430). The key is a non-extractable Web Crypto HMAC-SHA-256
// key, created on the first backup or write (the first mac() call, as Python's _key() creates the key file
// on first use), never on load, and kept in IndexedDB `meta` as a structured clone (store.js).
//
// It provides ops.js's deps: key_exists() (sync), key_ready() (sync, throws OpError), mac(...parts) and
// verify(hex, ...parts), both async. verify() uses crypto.subtle.verify, which compares in constant time.
//
//   new Trust({ meta, ready })   meta: { get(key) -> value | undefined, add(key, value) } (store.js);
//                                ready(): throws OpError when the store can't keep a key (writes off)
//   Trust.fromRawKey(raw)        a fixed key (test vectors only), imported as non-extractable

import { OpError } from "../core/validate.js";

const ALG = { name: "HMAC", hash: "SHA-256" };
const KEY_NAME = "hmac_key";
const enc = new TextEncoder();
const toHex = (buf) => Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, "0")).join("");
const HEX64 = /^[0-9a-f]{64}$/;
const NO_STORE = "This browser won't let Sweetspot store backups, so writes are off. Allow site data for this page to enable them.";  // hmac.compare_digest against hexdigest(): only exact lowercase hex can match

function fromHex(s) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

// ops._mac's message: "\n".join(parts), UTF-8 (a non-string part is Python's TypeError)
function message(parts) {
  for (const p of parts) if (typeof p !== "string") throw new TypeError("sequence item: expected str instance");
  return enc.encode(parts.join("\n"));
}

function joinBytes(parts) {
  for (const p of parts) if (!(p instanceof Uint8Array)) throw new TypeError("macBytes takes Uint8Array parts");
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}

export class Trust {
  constructor({ meta = null, ready = () => {}, subtle = globalThis.crypto.subtle } = {}) {
    this._meta = meta;
    this._ready = ready;
    this._subtle = subtle;
    this._key = null;
    this._creating = null;  // one key, even if two MACs are asked for at once
  }

  static async fromRawKey(raw, opts = {}) {
    const t = new Trust(opts);
    t._key = await t._subtle.importKey("raw", raw, ALG, false, ["sign", "verify"]);
    return t;
  }

  // the key kept in the store, if any (never creates one)
  async load() {
    if (this._meta === null) return this;
    const k = await this._meta.get(KEY_NAME);
    this._key = k ?? null;
    return this;
  }

  // ops._key_path().exists()
  key_exists() { return this._key !== null; }

  // ops.key_ready: an existing key is usable; a missing one must be creatable (the store is open)
  // (in the browser, also that the store is open: every write needs it, spec AC10)
  key_ready() {
    if (this._meta === null && this._key !== null) return;  // a fixed test key
    this._ready();  // the store's own refusal (none, incompatible, updated)
    if (this._meta === null) throw new OpError(NO_STORE);
  }

  // ops._key: create on first use. `add`, not `put`: if another tab created one first, use that one, as
  // Python's O_EXCL create falls back to reading the existing file.
  async _ensure() {
    if (this._key !== null) return this._key;
    this._creating ??= (async () => {
      this.key_ready();
      const k = await this._subtle.generateKey(ALG, false, ["sign", "verify"]);
      try {
        await this._meta.add(KEY_NAME, k);
        this._key = k;
      } catch (e) {
        const other = await this._meta.get(KEY_NAME).catch(() => undefined);
        if (!other) throw e;
        this._key = other;
      }
      return this._key;
    })().finally(() => { this._creating = null; });
    return this._creating;
  }

  // ops._mac
  async mac(...parts) {
    const data = message(parts);
    return toHex(await this._subtle.sign("HMAC", await this._ensure(), data));
  }

  // hmac.compare_digest(mac, _mac(*parts)), in constant time; never creates a key
  async verify(mac, ...parts) {
    if (this._key === null || typeof mac !== "string" || !HEX64.test(mac)) return false;
    return this._subtle.verify("HMAC", this._key, fromHex(mac), message(parts));
  }

  // HMAC-SHA-256 over the concatenated byte strings (docs/hxone design C5: the HX One backup MAC is
  // hmac.new(key, part1 + part2 + …) in Python). Creates the key on first use, as mac() does.
  async macBytes(...parts) {
    return toHex(await this._subtle.sign("HMAC", await this._ensure(), joinBytes(parts)));
  }

  // hmac.compare_digest(tag, macBytes(...)), in constant time; never creates a key
  async verifyBytes(tag, ...parts) {
    if (this._key === null || typeof tag !== "string" || !HEX64.test(tag)) return false;
    return this._subtle.verify("HMAC", this._key, fromHex(tag), joinBytes(parts));
  }

  // ops.js's deps
  deps() {
    return {
      key_exists: () => this.key_exists(),
      key_ready: () => this.key_ready(),
      mac: (...p) => this.mac(...p),
      verify: (m, ...p) => this.verify(m, ...p),
    };
  }
}
