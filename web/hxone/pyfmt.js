// Python's number and text formatting where the HX One port's messages need it to the character (the replays
// compare messages exactly; docs/hxone design C9): f"{x:g}", f"{x:.3f}", f"{n:,}", repr of a str and
// the hex of bytes. Rounding is Python's: half to even on the double's exact decimal value.

// the exact decimal expansion of a finite double: [sign, digits, point] with value = 0.digits × 10^point
function exact(x) {
  const s = Math.abs(x).toExponential(100);  // exact for the doubles used here (Number.prototype.toExponential)
  const [m, e] = s.split("e");
  const digits = m.replace(".", "").replace(/0+$/, "") || "0";
  return [x < 0 || Object.is(x, -0) ? "-" : "", digits, Number(e) + 1];
}

// round a digit string to `keep` digits, half to even; returns [digits, carried]
function roundDigits(digits, keep) {
  if (keep < 0) return ["", false];
  if (digits.length <= keep) return [digits.padEnd(keep, "0"), false];
  const head = digits.slice(0, keep), rest = digits.slice(keep);
  const first = rest.charCodeAt(0) - 48, tail = /[1-9]/.test(rest.slice(1));
  const last = keep > 0 ? head.charCodeAt(keep - 1) - 48 : 0;
  const up = first > 5 || (first === 5 && (tail || last % 2 === 1));
  if (!up) return [head, false];
  const arr = head.split("").map(Number);
  let i = arr.length - 1;
  while (i >= 0 && arr[i] === 9) { arr[i] = 0; i -= 1; }
  if (i < 0) return [(keep > 0 ? "1" + arr.join("") : "1"), true];
  arr[i] += 1;
  return [arr.join(""), false];
}

// f"{x:.{d}f}"
export function fixed(x, d) {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  const [sign, digits, point] = exact(x);
  const keep = point + d;  // digits before the cut
  let [r, carried] = roundDigits(digits, Math.max(keep, 0));
  let p = point;
  if (keep < 0) { r = ""; carried = false; }
  if (carried) p += 1;
  let int, frac;
  if (p <= 0) { int = "0"; frac = ("0".repeat(-p) + r).slice(0, d).padEnd(d, "0"); }
  else { const all = r.padEnd(p + d, "0"); int = all.slice(0, p) || "0"; frac = all.slice(p, p + d); }
  const out = d > 0 ? `${int}.${frac}` : int;
  return (sign && /[1-9]/.test(out) ? "-" : sign && Object.is(x, -0) ? "-" : "") + out;
}

// f"{x:g}" (precision 6)
export function g(x) {
  if (typeof x === "boolean") x = x ? 1 : 0;
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const [sign, digits, point] = exact(x);
  let [r, carried] = roundDigits(digits, 6);
  const exp = point - 1 + (carried ? 1 : 0);
  if (carried) r = r.slice(0, 6);
  if (exp < -4 || exp >= 6) {
    const m = (r[0] + "." + r.slice(1)).replace(/\.?0+$/, "");
    return `${sign}${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  let s;
  if (exp >= 0) s = r.slice(0, exp + 1) + "." + r.slice(exp + 1);
  else s = "0." + "0".repeat(-exp - 1) + r;
  return sign + s.replace(/\.?0+$/, "").replace(/\.$/, "");
}

// f"{n:,}"
export const commas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// repr() of a Python str (the quoting Python chooses)
export function repr(v) {
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : g(v);
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  const s = String(v);
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += "\\" + q;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7F) out += "\\x" + c.toString(16).padStart(2, "0");
    else out += ch;
  }
  return q + out + q;
}

// bytes.hex(sep)
export const hex = (b, sep = "") => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(sep);
// str.capitalize()
export const capitalize = (s) => (s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : s);

// json.dumps for the JSON values meta.json holds (dicts, lists, str, int, bool, None), formatted exactly as
// Python does: indent = null → separators (", ", ": ") unless `compact`; ensureAscii escapes everything above 0x7F
// as \uXXXX (UTF-16, lowercase hex), as Python's default does. sortKeys sorts every dict's keys.
export function dumps(v, { indent = null, ensureAscii = true, sortKeys = false, compact = false } = {}) {
  const str = (s) => {
    let out = '"';
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i), ch = s[i];
      if (ch === '"') out += '\\"';
      else if (ch === "\\") out += "\\\\";
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (ch === "\b") out += "\\b";
      else if (ch === "\f") out += "\\f";
      else if (c < 0x20 || (ensureAscii && c > 0x7E)) out += "\\u" + c.toString(16).padStart(4, "0");
      else out += ch;
    }
    return out + '"';
  };
  const item = compact ? "," : indent === null ? ", " : ",";
  const kv = compact ? ":" : ": ";
  const walk = (x, depth) => {
    if (x === null || x === undefined) return "null";
    if (x === true) return "true";
    if (x === false) return "false";
    if (typeof x === "number") {
      if (!Number.isInteger(x)) throw new TypeError("dumps: only integers are used here");
      return String(x);
    }
    if (typeof x === "string") return str(x);
    const nl = indent === null ? "" : "\n" + " ".repeat(indent * (depth + 1));
    const close = indent === null ? "" : "\n" + " ".repeat(indent * depth);
    if (Array.isArray(x)) {
      if (!x.length) return "[]";
      return "[" + x.map((e) => nl + walk(e, depth + 1)).join(item) + close + "]";
    }
    let keys = Object.keys(x);
    if (!keys.length) return "{}";
    if (sortKeys) keys = keys.sort();
    return "{" + keys.map((k) => nl + str(k) + kv + walk(x[k], depth + 1)).join(item) + close + "}";
  };
  return walk(v, 0);
}
