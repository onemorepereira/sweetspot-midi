// Port of src/sweetspot/hxone/hx1b.py: the HX One Librarian's .hx1b backup file (spec "Notation and protocol facts").
// 128 records of "F19BinaryPresetHeader" + a 1,440-byte preset body, then one record of the same header + the
// 284-byte globals body: 187,313 bytes in all.

import { ValueError } from "../core/errors.js";
import { GLOBALS_BODY, PRESET_BODY, concat } from "./codec.js";
import { commas } from "./pyfmt.js";

const HEADER_TEXT = "F19BinaryPresetHeader";
const RECORD_HEADER = Object.freeze(Array.from(HEADER_TEXT, (c) => c.charCodeAt(0)));
export const PRESETS = 128;
export const SIZE = PRESETS * (RECORD_HEADER.length + PRESET_BODY) + RECORD_HEADER.length + GLOBALS_BODY;  // 187,313

export class Hx1bError extends ValueError { constructor(m) { super(m); this.name = "Hx1bError"; } }

// hx1b.read -> {presets: [128 bodies], globals}; refuses any file that isn't exactly the layout
export function read(data) {
  if (data.length !== SIZE) throw new Hx1bError(`an .hx1b file is ${commas(SIZE)} bytes; this one is ${commas(data.length)}`);
  const records = [];
  let pos = 0;
  for (let n = 0; n <= PRESETS; n++) {
    for (let i = 0; i < RECORD_HEADER.length; i++) {
      if (data[pos + i] !== RECORD_HEADER[i]) throw new Hx1bError(`record ${n} doesn't start with ${HEADER_TEXT}`);
    }
    pos += RECORD_HEADER.length;
    const size = n < PRESETS ? PRESET_BODY : GLOBALS_BODY;
    records.push(data.slice(pos, pos + size));
    pos += size;
  }
  return { presets: records.slice(0, PRESETS), globals: records[PRESETS] };
}

export function write(presets, globalsBody) {
  if (presets.length !== PRESETS || presets.some((p) => p.length !== PRESET_BODY)) throw new Hx1bError(`an .hx1b file holds ${PRESETS} preset bodies of ${PRESET_BODY} bytes`);
  if (globalsBody.length !== GLOBALS_BODY) throw new Hx1bError(`the globals body is ${GLOBALS_BODY} bytes`);
  const head = Uint8Array.from(RECORD_HEADER);
  return concat(...presets.flatMap((p) => [head, p]), head, globalsBody);
}
