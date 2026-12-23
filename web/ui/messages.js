// Owner-visible text by template id (spec AC7 "Owner-visible text", design ADR-B1).
//
// The engine produces Python's text, word for word (the replays compare it). The UI shows each message's
// browser text instead: the text is parsed into its template and parameters, innermost first, and the
// template's `browser_text` (docs/browser/messages.json, built by tools/gen_messages.py from
// messages_overrides.json) is filled with the rendered parameters. Backup paths become backup names.
//
// This is a small port of tools/check_messages.py's parser: templates are tried most specific first, as
// there, by their `python_regex`. Filling a template with the parameters it was parsed into gives back the
// same text, so a text parsed into the "wrong" template of two that fit still renders the same unless one
// of them has a browser text of its own; those name CLI flags, commands or paths, and are specific enough
// not to fit by accident (webtests/messages.test.js renders every template). A text that fits no template
// (an OS or browser error, say) is shown as it is, with its backup paths named.

let TABLE = [];
const ROOT = "/backups/";
const MAX_DEPTH = 6;

// the parsed table: [{id, re, browser, weight}], most specific (longest literal text) first
export function loadMessages(list) {
  TABLE = list.map((t) => ({
    id: t.id,
    re: new RegExp(t.python_regex, "s"),
    browser: t.browser_text,
    weight: t.template.replace(/\{\d+\}/g, "").length,
  })).filter((t) => t.weight > 0).sort((a, b) => b.weight - a.weight);
  return TABLE.length;
}

export const loaded = () => TABLE.length > 0;

// "{0} and {1}" with params; "{{" and "}}" are literal braces (Python's str.format escapes)
export function fill(template, params) {
  return template.replace(/\{\{|\}\}|\{(\d+)\}/g, (m, i) => (m === "{{" ? "{" : m === "}}" ? "}" : String(params[Number(i)] ?? "")));
}

// a backup path in the engine's store tree -> the backup's name (spec AC9: a backup path means its name)
export function backupNames(text) {
  return text.replace(/'?\/backups\/([^\s/'"]*[^\s/'".,;:)])(?:\/[^\s'"]*[^\s'".,;:)])?'?/g, (m, id) => id);
}

function parse(text, depth) {
  for (const t of TABLE) {
    const m = t.re.exec(text);
    if (!m) continue;
    return { id: t.id, browser: t.browser, params: m.slice(1).map((p) => (p === undefined ? "" : p)) };
  }
  return null;
}

// the browser text of an engine message (a string; anything else is returned as it is)
export function render(text, depth = 0) {
  if (typeof text !== "string" || !text) return text;
  if (depth >= MAX_DEPTH || !TABLE.length) return backupNames(text);
  const hit = parse(text, depth);
  if (!hit) return backupNames(text);
  return fill(hit.browser, hit.params.map((p) => (p.length > 2 ? render(p, depth + 1) : p)));
}

// the template id of a message (tests and the log panel)
export function idOf(text) { return typeof text === "string" ? parse(text, 0)?.id ?? null : null; }

export { ROOT as BACKUP_ROOT };
