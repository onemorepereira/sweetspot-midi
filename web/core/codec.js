// Port of src/sweetspot/codec.py: wire encoding for Zoom MS Plus patch transfers.
// Packing and CRC follow thammer/zoom-explorer @697d7c4c (MIT). All byte values are Uint8Array.

import { ValueError } from "./errors.js";
export { ValueError };

// Private constants are what this module uses; the exported ones are copies, so code elsewhere
// changing them can't change parsing or the guard (Python's bytes constants are immutable).
const _HEADER = [0xF0, 0x52, 0x00, 0x6E], _CURRENT = [0x64, 0x12, 0x01], _SLOT = [0x45, 0x00, 0x00];
export const HEADER = Uint8Array.from(_HEADER);
export const CMD_CURRENT_DUMP = Uint8Array.from(_CURRENT);
export const CMD_SLOT_DUMP = Uint8Array.from(_SLOT);

export class CrcError extends ValueError { constructor(m) { super(m); this.name = "CrcError"; } }
export class DumpFormatError extends ValueError { constructor(m) { super(m); this.name = "DumpFormatError"; } }

export const hex = (b, sep = " ") => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(sep);
export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
// Indexed loops.
export function startsWith(a, prefix) {
  if (a.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (a[i] !== prefix[i]) return false;
  return true;
}
export function equal(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// codec.pack7
export function pack7(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 7) {
    const chunk = data.subarray(i, i + 7);
    let hi = 0;
    chunk.forEach((b, k) => { hi |= ((b >> 7) & 1) << (6 - k); });
    out.push(hi);
    for (const b of chunk) out.push(b & 0x7F);
  }
  return Uint8Array.from(out);
}

// codec.unpack7
export function unpack7(packed) {
  const out = [];
  for (let i = 0; i < packed.length; i += 8) {
    const hi = packed[i];
    const group = packed.subarray(i + 1, i + 8);
    group.forEach((b, k) => out.push(b | (((hi >> (6 - k)) & 1) << 7)));
  }
  return Uint8Array.from(out);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

// zlib.crc32 (with the final XOR), also used by zip.js
export function crc32(data) {
  let c = 0xFFFFFFFF;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// codec.crc7: CRC32 (init -1, no final XOR) as five 7-bit groups, LSB first
export function crc7(data) {
  const crc = (~crc32(data)) >>> 0;
  return Uint8Array.of(crc & 0x7F, (crc >>> 7) & 0x7F, (crc >>> 14) & 0x7F, (crc >>> 21) & 0x7F, (crc >>> 28) & 0x0F);
}

function u14(v) {
  if (!(Number.isInteger(v) && v >= 0 && v < (1 << 14))) throw new ValueError(`value ${v} out of 14-bit range`);
  return Uint8Array.of(v & 0x7F, v >> 7);
}

const body = (data) => concat(u14(data.length), pack7(data), crc7(data), Uint8Array.of(0xF7));

// codec.parse_patch_dump -> {data, slot}
export function parse_patch_dump(msg, per_bank = 10) {
  if (!startsWith(msg, _HEADER) || msg[msg.length - 1] !== 0xF7) throw new DumpFormatError("not a Zoom MS Plus SysEx message");
  let rest = msg.subarray(_HEADER.length, msg.length - 1);
  let slot;
  if (startsWith(rest, _CURRENT)) { slot = null; rest = rest.subarray(3); }
  else if (startsWith(rest, _SLOT) && rest.length >= 7) {
    const bank = rest[3] | (rest[4] << 7), prog = rest[5] | (rest[6] << 7);
    slot = bank * per_bank + prog; rest = rest.subarray(7);
  } else throw new DumpFormatError(`not a patch dump (command ${hex(rest.subarray(0, 3))})`);
  if (rest.length < 2 + 5) throw new DumpFormatError(`truncated dump (${msg.length} bytes)`);
  const length = rest[0] | (rest[1] << 7);
  const packed = rest.subarray(2, rest.length - 5), crc = rest.subarray(rest.length - 5);
  const data = unpack7(packed);
  if (data.length !== length) throw new DumpFormatError(`declared length ${length}, decoded ${data.length}`);
  const mine = crc7(data);
  if (!equal(mine, crc)) throw new CrcError(`CRC mismatch: device ${hex(crc)}, computed ${hex(mine)}`);
  return { data, slot };
}

export const build_current_upload = (data) => concat(Uint8Array.from(_HEADER), Uint8Array.from(_CURRENT), body(data));

export function build_slot_upload(slot, data, per_bank = 10) {
  const bank = Math.floor(slot / per_bank), prog = slot % per_bank;
  return concat(Uint8Array.from(_HEADER), Uint8Array.from(_SLOT), u14(bank), u14(prog), body(data));
}
