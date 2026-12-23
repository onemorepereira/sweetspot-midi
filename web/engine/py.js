// Small Python behaviours the ported code's output depends on: json.dumps formatting, shlex.quote, and
// the datetime formats used in backup names. Kept exact so files and messages match the Python app.

// json.dumps(obj) / json.dumps(obj, indent=n): ensure_ascii, insertion order, Python's separators
export function dumps(v, indent = null, level = 0) {
  const pad = (k) => (indent === null ? "" : "\n" + " ".repeat(indent * k));
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("not JSON-serialisable");
    return Number.isInteger(v) ? String(v) : pyfloat(v);
  }
  if (typeof v === "string") return quote(v);
  const sep = indent === null ? ", " : ",";
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    return "[" + v.map((x) => pad(level + 1) + dumps(x, indent, level + 1)).join(sep) + pad(level) + "]";
  }
  const keys = Object.keys(v);
  if (!keys.length) return "{}";
  return "{" + keys.map((k) => pad(level + 1) + quote(k) + ": " + dumps(v[k], indent, level + 1)).join(sep) + pad(level) + "}";
}

function quote(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (c < 0x20 || c > 0x7e) {
      if (c > 0xffff) { const h = Math.floor((c - 0x10000) / 0x400) + 0xd800, l = ((c - 0x10000) % 0x400) + 0xdc00; out += `\\u${h.toString(16)}\\u${l.toString(16)}`; }
      else out += `\\u${c.toString(16).padStart(4, "0")}`;
    } else out += ch;
  }
  return out + '"';
}

const pyfloat = (x) => { const s = String(x); return s.includes(".") || s.includes("e") ? s : s + ".0"; };

// shlex.quote
export function shquote(s) {
  if (s === "") return "''";
  if (!/[^\w@%+=:,./-]/.test(s)) return s;
  return "'" + s.replaceAll("'", "'\"'\"'") + "'";
}

// A datetime as the ported code formats it: {y, mo, d, h, mi, s, us} (naive, or UTC for isoformat)
const p2 = (n) => String(n).padStart(2, "0");
export const strftime_ts = (t) => `${t.y}${p2(t.mo)}${p2(t.d)}-${p2(t.h)}${p2(t.mi)}${p2(t.s)}-${String(t.us).padStart(6, "0")}`;
export const isoformat_utc = (t) => `${t.y}-${p2(t.mo)}-${p2(t.d)}T${p2(t.h)}:${p2(t.mi)}:${p2(t.s)}${t.us ? "." + String(t.us).padStart(6, "0") : ""}+00:00`;
export function from_date(date, us = null) {  // a JS Date (UTC fields) -> the datetime shape above
  return { y: date.getUTCFullYear(), mo: date.getUTCMonth() + 1, d: date.getUTCDate(), h: date.getUTCHours(),
    mi: date.getUTCMinutes(), s: date.getUTCSeconds(), us: us ?? date.getUTCMilliseconds() * 1000 };
}

// f"{x:g}" for the small, short values the code formats (timeouts, waits)
export const g = (x) => String(Number(x));
