// Port of src/sweetspot/settings.py: the pedal settings proven on firmware 1.40 (docs/settings).
import { startsWith } from "./codec.js";
const HEADER = Object.freeze([0xF0, 0x52, 0x00, 0x6E]);

export const PROVEN_FIRMWARE = "1.40";
export const TUNER_TYPES = Object.freeze(["CHROMATIC", "GUITAR", "OPEN A", "OPEN D", "OPEN E", "OPEN G", "DADGAD"]);
const S = (key, sid, label, max, announced, labels = null, sendable = true) => ({ key, sid, label, max, announced, labels, sendable });
export const SETTINGS = Object.freeze([
  S("tuner_pitch", 0x0C, "Reference pitch", 20, true),
  S("tuner_type", 0x0D, "Tuner type", 6, true, TUNER_TYPES),
  S("tuner_flat", 0x0E, "Flat tuning", 3, true, ["none", "b1", "b2", "b3"]),
  S("tuner_output", 0x10, "While tuning", 1, true, ["BYPASS", "MUTE"]),
  S("preselect", 0x1F, "PRESELECT", 1, true, ["OFF", "ON"]),
  S("contrast", 0x14, "Contrast", 12, true),
  S("eco", 0x1E, "ECO MODE", 1, true, ["OFF", "ON"]),
  S("auto_save", 0x0F, "AUTO SAVE", 1, false, ["OFF", "ON"]),
].map((s) => { if (s.labels) Object.freeze(s.labels); return Object.freeze(s); }));
const _BY_SID = new Map(SETTINGS.map((s) => [s.sid, s]));
const _BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));
// Read-only views (a Map can't be frozen): get/has only.
export const BY_SID = Object.freeze({ get: (k) => _BY_SID.get(k), has: (k) => _BY_SID.has(k) });
export const BY_KEY = Object.freeze({ get: (k) => _BY_KEY.get(k), has: (k) => _BY_KEY.has(k) });

export function display(s, v) {
  if (s.key === "tuner_pitch") return `${430 + v} Hz`;
  if (s.key === "contrast") return String(v + 1);
  return s.labels && v >= 0 && v < s.labels.length ? s.labels[v] : String(v);
}

function shape(raw) {
  if (raw.length !== HEADER.length + 11 || !startsWith(raw, HEADER) || raw[raw.length - 1] !== 0xF7) return null;
  const cmd = raw.subarray(HEADER.length);
  if (cmd[0] !== 0x64 || cmd[1] !== 0x20 || !(cmd[2] === 0x00 || cmd[2] === 0x01) || cmd[3] !== 0x64) return null;
  return _BY_SID.get(cmd[4]) ?? null;
}
export const notice_sid = (raw) => shape(raw);

export function parse_notice(raw) {
  const s = shape(raw);
  const cmd = raw.subarray(HEADER.length);
  if (s === null || cmd[6] || cmd[7] || cmd[8] || cmd[9]) return null;
  const v = cmd[5];
  return v >= 0 && v <= s.max ? [s, v] : null;
}
