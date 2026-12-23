// Port of src/sweetspot/guard.py: the allowlist for every message sent to the pedal (design ADR-2).
// Anything that isn't an exact known-safe shape is refused. JS addition (design ADR-B4): only a plain
// Uint8Array is accepted (not a subclass or a look-alike), so values like -1, 1.5 or 256 can't slip through.
// Scope (design ADR-B4, spec threat model): the guard protects against data and logic mistakes, including
// other modules changing exported values. It does not defend against hostile code running in the page,
// such as patched built-ins: that code could call the MIDI output directly.
import { parse_patch_dump, hex, startsWith, equal } from "./codec.js";
import { latin1 } from "./patch.js";
import { UnsafeMessage } from "./errors.js";
import { SETTINGS } from "./settings.js";

export const PATCH_SIZE = 848, BANKS = 10, PER_BANK = 10, FX_SLOTS = 6, MAX_PARAM = 0x14, SYSTEM_TARGET = 0x64;
// Private, frozen copies: nothing outside this module can widen the allowlist at runtime.
const TEMPO_PARAM = 0x02;
const SETTINGS_ALLOWED = Object.freeze(Object.fromEntries(SETTINGS.filter((s) => s.sendable).map((s) => [s.sid, s.max])));
export const allowed_settings = () => ({ ...SETTINGS_ALLOWED });

// The guard's own constants (never codec's exported, mutable views).
const Z = Object.freeze([0xF0, 0x52, 0x00, 0x6E]);
const CMD_SLOT_DUMP = Object.freeze([0x45, 0x00, 0x00]);
const FIXED = Object.freeze([
  Uint8Array.of(0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7),
  Uint8Array.of(...Z, 0x44, 0xF7), Uint8Array.of(...Z, 0x33, 0xF7), Uint8Array.of(...Z, 0x50, 0xF7),
  Uint8Array.of(...Z, 0x64, 0x13, 0xF7), Uint8Array.of(...Z, 0x64, 0x0B, 0xF7), Uint8Array.of(...Z, 0x64, 0x0C, 0xF7),
]);

// Defined in errors.js (design ADR-H3) so every device guard's error is one; re-exported for existing imports.
export { UnsafeMessage };

const u14 = (lo, hi) => lo | (hi << 7);

function check_upload(msg) {
  let dump;
  try { dump = parse_patch_dump(msg, PER_BANK); } catch (e) { throw new UnsafeMessage(`malformed patch upload: ${e.message}`); }
  if (dump.data.length !== PATCH_SIZE || latin1(dump.data.subarray(0, 4)) !== "PTCF") throw new UnsafeMessage("patch upload must be exactly 848 bytes of PTCF data");
  if (dump.slot !== null) {
    const body = msg.subarray(Z.length + 3);
    const bank = u14(body[0], body[1]), prog = u14(body[2], body[3]);
    if (bank >= BANKS || prog >= PER_BANK) throw new UnsafeMessage(`slot out of range (bank ${bank}, program ${prog})`);
  }
}

export function check(msg) {
  if (!(msg instanceof Uint8Array) || Object.getPrototypeOf(msg) !== Uint8Array.prototype) throw new UnsafeMessage("message must be a Uint8Array");
  if (!msg.length) throw new UnsafeMessage("empty message");
  const status = msg[0];
  if (status !== 0xF0) {
    if (msg.length === 3 && status === 0xB0 && msg[1] === 0x00 && msg[2] === 0x00) return;
    if (msg.length === 3 && status === 0xB0 && msg[1] === 0x20 && msg[2] < BANKS) return;
    if (msg.length === 2 && status === 0xC0 && msg[1] < PER_BANK) return;
    throw new UnsafeMessage(`channel message not allowed: ${hex(msg)}`);
  }
  for (let i = 0; i < FIXED.length; i++) if (equal(FIXED[i], msg)) return;
  let high = false;
  for (let i = 1; i < msg.length - 1; i++) if (msg[i] > 0x7F) high = true;
  if (!startsWith(msg, Z) || msg[msg.length - 1] !== 0xF7 || high)
    throw new UnsafeMessage(`not an allowed Zoom message: ${hex(msg.subarray(0, 8))}`);
  const cmd = msg.subarray(Z.length);
  if (cmd[0] === 0x46 && cmd.length === 8 && cmd[1] === 0 && cmd[2] === 0) {
    if (u14(cmd[3], cmd[4]) < BANKS && u14(cmd[5], cmd[6]) < PER_BANK) return;
  } else if (cmd[0] === 0x64 && cmd[1] === 0x20 && cmd[2] === 0x00 && cmd.length === 11) {
    const target = cmd[3], param = cmd[4];
    const value_ok = cmd[7] === 0 && cmd[8] === 0 && cmd[9] === 0;
    if (value_ok && target < FX_SLOTS && param <= MAX_PARAM && param !== 1) return;
    if (value_ok && target === SYSTEM_TARGET && param === TEMPO_PARAM) return;
    if (target === SYSTEM_TARGET && Object.hasOwn(SETTINGS_ALLOWED, param) && cmd[6] === 0 && cmd[7] === 0 && cmd[8] === 0 && cmd[9] === 0
        && cmd[5] <= SETTINGS_ALLOWED[param]) return;
  } else if (startsWith(cmd, CMD_SLOT_DUMP) && cmd.length > 100) {
    check_upload(msg);
    return;
  }
  throw new UnsafeMessage(`Zoom command not on allowlist: ${hex(cmd.subarray(0, 6))}`);
}
