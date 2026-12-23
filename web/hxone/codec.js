// Port of src/sweetspot/hxone/codec.py: Line 6 framing for the HX One (docs/hxone spec "Notation and
// protocol facts"). Every Line 6 message is F0 00 01 0C 25 05 4D ch seq chunk fA fB <payload> F7. The payload is
// padded with zeros to a multiple of 7 bytes and packed 7-to-8: each group starts with a byte holding the top
// bits of the next 7, bit 6 for the first. Unpacked control payloads are little-endian uint32 words.

import { ValueError } from "../core/errors.js";
import { hex } from "./pyfmt.js";

const _HEADER = Object.freeze([0xF0, 0x00, 0x01, 0x0C, 0x25, 0x05, 0x4D]);
const _IMAGE_INFO = Object.freeze([0xF0, 0x00, 0x01, 0x0C, 0x25, 0x05, 0x06, 0x02]);
// fresh copies, so no caller can change the module's own constants
export const header = () => Uint8Array.from(_HEADER);
export const imageInfoHeader = () => Uint8Array.from(_IMAGE_INFO);

export const PRESET_BODY = 1440;  // bytes in a preset body (.hx1b record after its header)
export const GLOBALS_BODY = 284;  // bytes in the globals body
export const GLOBALS_SLOT = 128;  // record number of the globals
export const WRITE_CHUNK = 210;   // unpacked body bytes per write chunk
export const READ_CHUNK = 256;    // data bytes per non-last read chunk (each also carries 3 filler bytes)
export const READ_FILLER = 3;

// Write messages, as captured in the Librarian's full Restore (discovery.md, "Full Restore, captured").
export const PRESET_ANNOUNCE = Object.freeze([0x01, 0x0B]);
export const PRESET_CHUNK = Object.freeze([0x0D, 0x01]);
export const PRESET_LAST = Object.freeze([0x0A, 0x06]);
export const GLOBALS_ANNOUNCE = Object.freeze([0x00, 0x0F]);
export const GLOBALS_CHUNK = Object.freeze([0x0D, 0x01]);
export const GLOBALS_LAST = Object.freeze([0x04, 0x08]);
// Read replies: non-last chunks, and the last chunk of a preset or of the globals.
export const READ_MORE = Object.freeze([0x0F, 0x0F]);
export const READ_LAST_PRESET = Object.freeze([0x0A, 0x0B]);
export const READ_LAST_GLOBALS = Object.freeze([0x02, 0x07]);
const RECORD_MAGIC = Object.freeze([0x01, 0x00, 0x00, 0x00]);

export const flagsEq = (a, b) => a[0] === b[0] && a[1] === b[1];

// codec.RecordError: a record reply that doesn't assemble
export class RecordError extends ValueError { constructor(m) { super(m); this.name = "RecordError"; } }

export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};
export function equal(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
export function startsWith(a, prefix) {
  if (a.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (a[i] !== prefix[i]) return false;
  return true;
}

// codec.Msg
export class Msg {
  constructor(ch, seq, chunk, fa, fb, payload) {
    this.ch = ch; this.seq = seq; this.chunk = chunk; this.fa = fa; this.fb = fb; this.payload = payload;
    Object.freeze(this);
  }
  get flags() { return [this.fa, this.fb]; }
}

// codec.pack7: 8-bit -> 7-bit, each group of up to 7 bytes becomes a top-bits byte (bit 6 = first) + the low 7 bits
export function pack7(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 7) {
    const group = data.subarray(i, i + 7);
    let hi = 0;
    group.forEach((b, j) => { if (b & 0x80) hi |= 0x40 >> j; });
    out.push(hi, ...Array.from(group, (b) => b & 0x7F));
  }
  return Uint8Array.from(out);
}

export function unpack7(packed) {
  const out = [];
  for (let i = 0; i < packed.length; i += 8) {
    const group = packed.subarray(i, i + 8);
    for (let j = 1; j < group.length; j++) out.push(group[j] | ((group[0] & (0x40 >> (j - 1))) ? 0x80 : 0));
  }
  return Uint8Array.from(out);
}

// codec.frame: one Line 6 message; the payload is zero-padded to a multiple of 7 bytes, then packed
export function frame(ch, seq, chunk, fa, fb, payload) {
  for (const [name, v] of [["ch", ch], ["seq", seq], ["chunk", chunk], ["fa", fa], ["fb", fb]]) {
    if (!(Number.isInteger(v) && v >= 0 && v <= 0x7F)) throw new ValueError(`${name} ${v} is not a 7-bit value`);
  }
  const padded = concat(payload, new Uint8Array((7 - (payload.length % 7)) % 7));
  return concat(Uint8Array.from(_HEADER), Uint8Array.of(ch, seq, chunk, fa, fb), pack7(padded), Uint8Array.of(0xF7));
}

// codec.parse: the fields of a Line 6 4D message, or null for anything else
export function parse(raw) {
  if (raw.length < 13 || !startsWith(raw, _HEADER) || raw[raw.length - 1] !== 0xF7) return null;
  const packed = raw.subarray(12, raw.length - 1);
  for (let i = 7; i < raw.length - 1; i++) if (raw[i] & 0x80) return null;
  if (packed.length % 8) return null;
  return new Msg(raw[7], raw[8], raw[9], raw[10], raw[11], unpack7(packed));
}

// codec.words: the payload as little-endian uint32 words (a trailing partial word is ignored)
export function words(payload) {
  const n = Math.floor(payload.length / 4), dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const out = [];
  for (let i = 0; i < n; i++) out.push(dv.getUint32(4 * i, true));
  return out;
}

export function toWords(...values) {
  const out = new Uint8Array(4 * values.length), dv = new DataView(out.buffer);
  values.forEach((v, i) => dv.setUint32(4 * i, v, true));
  return out;
}

// codec.write_messages: the spec table's write messages for one record (announcement, then the chunks).
// seqs is [announcement seq, chunk seq]. A preset sends body bytes 0-1438, the globals 0-282.
export function writeMessages(kind, slot, body, seqs) {
  const [sAnnounce, sChunks] = seqs;
  let first, data, middle, last;
  if (kind === "preset") {
    if (!(slot >= 0 && slot <= 127) || body.length !== PRESET_BODY) throw new ValueError("a preset write takes slot 0-127 and a 1,440-byte body");
    const sent = PRESET_BODY - 1;
    first = frame(1, sAnnounce, 0, ...PRESET_ANNOUNCE, concat(toWords(0xD, sent + 8, slot, sent), body.subarray(0, 12)));
    [data, middle, last] = [body.subarray(12, sent), PRESET_CHUNK, PRESET_LAST];
  } else if (kind === "globals") {
    if (slot !== GLOBALS_SLOT || body.length !== GLOBALS_BODY) throw new ValueError("a globals write takes slot 128 and a 284-byte body");
    const sent = GLOBALS_BODY - 1;
    first = frame(1, sAnnounce, 0, ...GLOBALS_ANNOUNCE, toWords(0xD, sent + 8, slot, sent, 0));
    [data, middle, last] = [body.subarray(0, sent), GLOBALS_CHUNK, GLOBALS_LAST];
  } else {
    throw new ValueError(`unknown write kind '${kind}'`);
  }
  const parts = [];
  for (let i = 0; i < data.length; i += WRITE_CHUNK) parts.push(data.subarray(i, i + WRITE_CHUNK));
  return [first, ...parts.map((part, i) => frame(1, sChunks, i, ...(i === parts.length - 1 ? last : middle), part))];
}

const h2 = (n) => n.toString(16).toUpperCase().padStart(2, "0");

// codec.join_record: the body carried by the chunks of one read-record reply, checked
export function joinRecord(msgs) {
  if (!msgs.length) throw new RecordError("no chunks");
  const parts = [];
  const lastFlags = msgs[msgs.length - 1].flags;
  msgs.forEach((m, i) => {
    if (m.chunk !== i) throw new RecordError(`chunk ${m.chunk} where ${i} was expected`);
    if (i < msgs.length - 1) {
      if (!flagsEq(m.flags, READ_MORE) || m.payload.length !== READ_CHUNK + READ_FILLER) {
        throw new RecordError(`chunk ${i} is not a full middle chunk (flags ${h2(m.fa)}/${h2(m.fb)})`);
      }
      parts.push(m.payload.subarray(0, READ_CHUNK));
    } else {
      if (!flagsEq(m.flags, READ_LAST_PRESET) && !flagsEq(m.flags, READ_LAST_GLOBALS)) {
        throw new RecordError(`last chunk ${i} has flags ${h2(m.fa)}/${h2(m.fb)}`);
      }
      parts.push(m.payload);
    }
  });
  const data = concat(...parts);
  if (data.length < 12 || !startsWith(data, RECORD_MAGIC) || data.subarray(8, 12).some((b) => b !== 0)) throw new RecordError("bad record header");
  const length = new DataView(data.buffer, data.byteOffset).getUint32(4, true);
  const size = length - 4;
  const expected = flagsEq(lastFlags, READ_LAST_PRESET) ? PRESET_BODY : GLOBALS_BODY;
  if (size !== expected || 12 + size > data.length) throw new RecordError(`record header length ${length} doesn't match its body`);
  return data.slice(12, 12 + size);
}

// codec.ImageInfo: (L6ImageType, L6ImageVersion) per image slot; firmware is the main image's version
export class ImageInfo {
  constructor(images) { this.images = images; Object.freeze(this); }
  get firmware() { return this.images.find(([kind]) => kind === "main")?.[1] ?? null; }
}

// codec.image_info: the unrequested F0 00 01 0C 25 05 06 02 message after the Identity Reply, or null
export function imageInfo(raw) {
  if (!startsWith(raw, _IMAGE_INFO) || raw[raw.length - 1] !== 0xF7) return null;
  for (let i = 1; i < raw.length - 1; i++) if (raw[i] & 0x80) return null;
  const text = String.fromCharCode(...raw.subarray(_IMAGE_INFO.length, raw.length - 1));
  const fields = text.split("\x00");
  if (fields[fields.length - 1] !== "") return null;
  const images = [];
  let kind = null;
  for (const f of fields.slice(0, -1)) {
    const at = f.indexOf(":");
    if (at < 0) return null;
    const key = f.slice(0, at), value = f.slice(at + 1);
    if (key === "L6ImageType" && kind === null) kind = value;
    else if (key === "L6ImageVersion" && kind !== null) { images.push([kind, value]); kind = null; }
    else return null;
  }
  if (kind !== null || !images.length) return null;
  return new ImageInfo(Object.freeze(images.map((x) => Object.freeze(x))));
}

export { hex };
