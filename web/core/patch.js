// Port of src/sweetspot/patch.py: the PTCF patch model. Never rewrites bytes it does not own.
import { EDTB_WIDTHS, lookup } from "./effects.js";
import { ValueError } from "./errors.js";

export const PATCH_SIZE = 848;
export const TARGET_MS50GP = 0x00040000;
export const NAME_LEN = 28;
const _NAME_CHARS = new Set("!%&'+,-.=_ ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789");
// A read-only view (a Set can't be frozen): has() only, like Python's frozenset membership.
export const NAME_CHARS = Object.freeze({ has: (c) => _NAME_CHARS.has(c) });
export const SHORT_NAME = Object.freeze([26, 36]);

export const num = (slot) => String(slot + 1).padStart(2, "0");

export class PatchError extends ValueError { constructor(m) { super(m); this.name = "PatchError"; } }

const u32 = (raw, off) => (raw[off] | (raw[off + 1] << 8) | (raw[off + 2] << 16) | (raw[off + 3] << 24)) >>> 0;
const u16 = (raw, off) => raw[off] | (raw[off + 1] << 8);
export const latin1 = (b) => String.fromCharCode(...b);
// bytes.decode("ascii", "replace")
export const ascii = (b) => Array.from(b, (x) => (x < 0x80 ? String.fromCharCode(x) : "\uFFFD")).join("");
const rstrip = (s, chars) => { let e = s.length; while (e > 0 && chars.includes(s[e - 1])) e--; return s.slice(0, e); };
export const le_bigint = (b) => { let v = 0n; for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]); return v; };

// Python repr() of a str: the quote rule, and escapes for every character str.isprintable() rejects
// (Unicode categories Cc, Cf, Cs, Co, Cn, Zl, Zp and Zs other than the ASCII space). Characters added in a
// newer Unicode version than Python's may print differently; that changes message text only, never a decision.
const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;
export function pyrepr(s) {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += "\\" + q;
    else if (ch === "\n") out += "\\n"; else if (ch === "\r") out += "\\r"; else if (ch === "\t") out += "\\t";
    else if (ch !== " " && NOT_PRINTABLE.test(ch)) {
      out += c < 0x100 ? "\\x" + c.toString(16).padStart(2, "0")
        : c < 0x10000 ? "\\u" + c.toString(16).padStart(4, "0") : "\\U" + c.toString(16).padStart(8, "0");
    } else out += ch;
  }
  return q + out + q;
}

export class Effect {
  constructor(index, enabled, id, params) { this.index = index; this.enabled = enabled; this.id = id; this.params = params; }
  get definition() { return lookup(this.id); }
  get name() { return this.definition.name; }
  values() { return this.definition.params.map((p, i) => [p.name, this.params[i], p.label(this.params[i])]).slice(0, Math.min(this.definition.params.length, this.params.length)); }
}

function decode_edtb(index, entry) {
  const v = le_bigint(entry);
  let pos = 30n;
  const params = [];
  for (const w of EDTB_WIDTHS) { params.push(Number((v >> pos) & ((1n << BigInt(w)) - 1n))); pos += BigInt(w); }
  return new Effect(index, Boolean(v & 1n), Number((v >> 1n) & ((1n << 29n) - 1n)), params);
}

export class Patch {
  constructor(raw) {
    if (!(raw instanceof Uint8Array)) throw new PatchError("patch bytes must be a Uint8Array");
    if (raw.length !== PATCH_SIZE) throw new PatchError(`patch must be ${PATCH_SIZE} bytes, got ${raw.length}`);
    if (latin1(raw.subarray(0, 4)) !== "PTCF") throw new PatchError("not a PTCF patch");
    const length = u32(raw, 4), version = u32(raw, 8), nfx = u32(raw, 12), target = u32(raw, 16);
    if (version !== 2 || target !== TARGET_MS50GP) throw new PatchError(`not an MS-50G+ patch (version ${version}, target 0x${target.toString(16).toUpperCase().padStart(8, "0")})`);
    if (!(nfx >= 1 && nfx <= 6) || !(length >= 40 && length <= PATCH_SIZE)) throw new PatchError(`corrupt header (effects ${nfx}, length ${length})`);
    this.raw = Uint8Array.from(raw);
    this.length = length;
    this.header_effect_ids = Array.from({ length: nfx }, (_, i) => u32(raw, 36 + 4 * i));
    this.chunks = new Map();  // id -> [data offset, data length]
    this.chunk_order = [];
    let off = 36 + 4 * nfx;
    while (off < length) {
      if (off + 8 > length) throw new PatchError(`truncated chunk header at offset ${off}`);
      const cid = latin1(raw.subarray(off, off + 4));
      const clen = u32(raw, off + 4);
      if (off + 8 + clen > length) throw new PatchError(`chunk ${pyrepr_bytes(raw.subarray(off, off + 4))} overruns patch length`);
      this.chunks.set(cid, [off + 8, clen]);
      this.chunk_order.push(cid);
      off += 8 + clen;
    }
    for (const need of ["EDTB", "PRM2", "NAME"]) if (!this.chunks.has(need)) throw new PatchError(`missing ${need} chunk`);
    if (this.chunks.get("NAME")[1] !== 32) throw new PatchError("unexpected NAME chunk size");
  }

  chunk(cid) { const [off, n] = this.chunks.get(cid); return this.raw.subarray(off, off + n); }
  get name() { return rstrip(ascii(this.chunk("NAME").subarray(0, NAME_LEN)), " \0"); }
  get description() { return this.chunks.has("TXE1") ? rstrip(ascii(this.chunk("TXE1")), "\0") : ""; }
  get tempo() {
    const prm = this.chunk("PRM2");
    if (prm.length < 32) throw new PatchError("PRM2 chunk too short for tempo");
    return u16(prm, 30) >> 4;
  }
  get effects() {
    if (!this._effects) {
      const edtb = this.chunk("EDTB");
      this._effects = Array.from({ length: Math.floor(edtb.length / 24) }, (_, i) => decode_edtb(i, edtb.subarray(i * 24, i * 24 + 24)));
    }
    return this._effects;
  }
  get content() { return this.raw.subarray(0, this.length); }

  renamed(name) {
    const bad = [...new Set([...name].filter((c) => !NAME_CHARS.has(c)))].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
    const len = [...name].length;
    if (!(len >= 1 && len <= NAME_LEN) || bad.length || !name.trim()) {
      const extra = bad.length ? ` (not allowed: ${pyrepr(bad.join(""))})` : "";
      throw new PatchError(`Name must be 1-${NAME_LEN} characters (not all spaces) from A-Z a-z 0-9 space ! % & ' + , - . = _${extra}`);
    }
    const text = Uint8Array.from(name.padEnd(NAME_LEN, " "), (c) => c.charCodeAt(0));
    const buf = Uint8Array.from(this.raw);
    const [off] = this.chunks.get("NAME");
    buf.set(text, off);
    buf.set(text.subarray(0, 10), SHORT_NAME[0]);
    return new Patch(buf);
  }
}

// repr() of a bytes value (b'...'), as Python formats chunk ids in messages
export function pyrepr_bytes(b) {
  const q = b.includes(0x27) && !b.includes(0x22) ? '"' : "'";
  let out = "";
  for (const x of b) {
    if (x === 0x5C) out += "\\\\"; else if (x === q.charCodeAt(0)) out += "\\" + q;
    else if (x === 0x09) out += "\\t"; else if (x === 0x0A) out += "\\n"; else if (x === 0x0D) out += "\\r";
    else if (x < 0x20 || x >= 0x7F) out += "\\x" + x.toString(16).padStart(2, "0");
    else out += String.fromCharCode(x);
  }
  return "b" + q + out + q;
}
