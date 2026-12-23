"""Check that every message text in the recorded transcripts parses into the template table
(docs/browser/messages.json), nested messages included (docs/browser design ADR-B3).

A text parses as a template if the template's literal pieces can be placed in it, in order, so that every
parameter between them is either a message that itself parses (recursively) or a plain value (a name, a
path, a number: no untemplated sentence). All placements are tried. Results, warnings, errors, log lines
and state pushes are checked. Prints the unparsed texts; exit 1 if any.

Usage: uv run python tools/check_messages.py [-v]
"""

from __future__ import annotations

import functools
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATES = json.loads((ROOT / "docs/browser/messages.json").read_text())
TR = ROOT / "tests" / "transcripts"
BLOBS = json.loads((TR / "_blobs.json").read_text()) if (TR / "_blobs.json").exists() else {}
# Texts the tests inject as faults (exception texts they raise themselves): plain values, not app messages.
EXTERNAL = [r"\[Errno \d+\] [A-Za-z ]+(: '[^']*')?", r"port write failed", r"bad MIDI data",
            r"Another Sweetspot command \(pid \d+\) is using the pedal\.",
            # texts the tests' fault injections raise (tests/sim.py select_fails, read faults in test_web_editor.py)
            r"Pedal did not answer select \d+ within 2s\.", r"Pedal did not answer read slot \d+ \(46\) within 2s\.",
            r"Pedal did not answer", r"ALSA: device unplugged", r"no ZOOM MS Plus port", r"MIDI port is gone", r"bug",
            r"corrupt reply to read slot \d+: CRC mismatch",  # tests/fake.py, test_web_editor.py fault text
            r"(bad|refused) for a test",
            # Python's own error texts inside app messages (json, call signatures, OS errors)
            r"Expecting [^:]*: line \d+ column \d+ \(char \d+\)", r"\S+\(\) got an unexpected keyword argument '\w+'",
            r"No such file or directory|Permission denied|No space left on device|Is a directory|Not a directory"]


def pieces(template: str) -> list[str]:
    return [p.replace("{{", "{").replace("}}", "}") for p in re.split(r"\{\d+\}", template)]


TPL = [(t["id"], pieces(t["template"]), re.compile(t["python_regex"], re.DOTALL)) for t in TEMPLATES]
TPL.sort(key=lambda x: -sum(len(p) for p in x[1]))  # most specific first
PARAMS = {t["id"]: t.get("params", []) for t in TEMPLATES}
# What the source fills a parameter with decides how it may nest (text alone is ambiguous: a log line
# wrapping a result parses the same as a result whose first word is a log line):
# - a parameter filled with a message or error holds a template or an external text, never a plain value;
# - a log line (a template stamped with the time) is never inside another message.
AMBIGUOUS: dict[str, set] = {}  # texts with two different best parses: the checker fails on them
MESSAGE_PARAMS = {"e", "msg", "message", "r.message", "res.message", "why", "restore_hint", "str(e)", "hint", "again"}
EMPTY_OK = {"restore_hint"}  # message parameters that may be empty (an error message never is)
# Parameters the source fills only from certain templates (expression -> allowed id prefixes).
NESTS = {"'; '.join(bad)": ("ops.prepare_restore.slot",),
         "restore_hint": ("ops.safe_write.",), "''.join((f'": ("ops._restore.",)}
# A pass-through branch (the message is the error's own text) applies only to a whole message whose text
# is external: when the error's text is the app's, the message's id is that template's.
PASSTHROUGH = {t["id"] for t in TEMPLATES if t.get("passthrough")}
LOG_LINES = {t["id"] for t in TEMPLATES if any("strftime" in p for p in t.get("params", []))}


def plain(v: str) -> bool:
    """A parameter value, not app text: a name, path, number, id or list of them (at most four words, no
    clause separators, no sentence ending). App text in a parameter must parse as a template."""
    if not v.strip() or re.fullmatch(r"[0-9a-f]{2}( [0-9a-f]{2})*", v):  # empty, or bytes in hex
        return True
    if re.search(r": |[.!?]$|[.!?] ", v):
        return False
    return len(v.split()) <= 4


def placements(text: str, lits: list[str]):
    """Every way to split `text` as lits[0] p0 lits[1] p1 ... lits[-1]; yields the parameter lists."""
    first, last = lits[0], lits[-1]
    if not text.startswith(first) or not text.endswith(last) or len(text) < len(first) + len(last) - (len(lits) == 1) * len(last):
        return
    if len(lits) == 1:
        if text == first:
            yield []
        return
    body_end = len(text) - len(last)

    def rec(pos, k, acc):
        if k == len(lits) - 1:
            if pos <= body_end:
                yield [*acc, text[pos:body_end]]
            return
        lit = lits[k]
        if not lit:  # two parameters side by side ("{2}{3}"): try every split point
            for i in range(pos, body_end + 1):
                yield from rec(i, k + 1, [*acc, text[pos:i]])
            return
        start = pos
        while True:
            i = text.find(lit, start, body_end)
            if i < 0:
                return
            yield from rec(i + len(lit), k + 1, [*acc, text[pos:i]])
            start = i + 1
    yield from rec(len(first), 1, [])


def plain_value_ok(v: str, expr: str, is_msg: bool, joined: bool, external: bool) -> bool:
    """May parameter `expr` hold the unparsed value `v`?"""
    if joined:  # a list of sentences: none, or each one a template
        return v == ""
    if is_msg:  # a message or error: an external text, or empty where the source allows it
        return external if v else expr in EMPTY_OK
    return plain(v) or external


def _names() -> tuple[set[str], set[str]]:
    """Effect and parameter names from the effect table: parameters the source fills with them hold one."""
    sys.path.insert(0, str(ROOT / "src"))
    from sweetspot import effects
    t = effects._table()
    return ({e["name"] for e in t.values()} | {"(empty)"},  # effects.lookup's name for an unused slot
            {p["name"] for e in t.values() for p in e["params"]})


EFFECT_NAMES, PARAM_NAMES = _names()
NAMED = {"effect": EFFECT_NAMES, "d.name": EFFECT_NAMES, "fx.name": EFFECT_NAMES,
         "param": PARAM_NAMES, "pd.name": PARAM_NAMES}


def parse_join(v: str, sep: str, allowed):
    """A parameter the source fills with sep.join(items): every way to group the pieces into items, each
    item a template (of an allowed kind) or a plain value. -> (cost, ("join", [trees]), ambiguous) or None."""
    parts = v.split(sep)
    found = []
    for mask in range(1 << (len(parts) - 1)):  # which separators are item boundaries
        items, cur = [], parts[0]
        for k, nxt in enumerate(parts[1:]):
            if mask >> k & 1:
                items.append(cur)
                cur = nxt
            else:
                cur += sep + nxt
        items.append(cur)
        cost, trees, amb = 0, [], False
        for it in items:
            sub = best(it) if len(it) >= 8 else None
            if sub is not None and (not allowed or sub[1][0].startswith(allowed)):
                cost += sub[0]
                trees.append(sub[1])
                amb = amb or it in AMBIGUOUS
            elif plain(it) and not allowed:
                cost += len(it)
                trees.append(("=", it))
            else:
                break
        else:
            found.append((cost, ("join", trees), amb))
    if not found:
        return None
    low = min(c for c, _, _ in found)
    tops = {json.dumps(t) for c, t, _ in found if c == low}
    c, t, a = next(x for x in found if x[0] == low)
    return c, t, a or len(tops) > 1


@functools.cache
def best(text: str, top: bool = False):
    """-> (cost, tree) for the best parse of `text`, or None. The cost is the number of characters left as
    plain values (lower = more of the text recognised as templates). If two different trees share the best
    cost, or the best tree uses a nested text that is itself ambiguous, `text` goes into AMBIGUOUS and the
    check fails."""
    cands = []  # (cost, tree, uses an ambiguous nested text)
    for tid, lits, rx in TPL:
        if not rx.fullmatch(text):
            continue
        if tid in PASSTHROUGH and not (top and any(re.fullmatch(x, text) for x in EXTERNAL)):
            continue
        exprs = PARAMS.get(tid, [])
        for params in placements(text, lits):
            cost, tree, amb = 0, [], False
            for i, v in enumerate(params):
                expr = exprs[i] if i < len(exprs) else ""
                if expr in NAMED and v not in NAMED[expr] and not (
                        NAMED[expr] is EFFECT_NAMES and re.fullmatch(r"0x[0-9A-F]{8}", v)):  # an unknown effect
                    break  # an effect or parameter name that isn't one
                joined = expr.startswith("''.join") and "f'" in expr  # sentences joined: empty, or templates
                is_msg = expr in MESSAGE_PARAMS or joined
                allowed = next((v_ for k, v_ in NESTS.items() if expr.startswith(k)), None)
                jm = re.fullmatch(r"'([^']+)'\.join\((.*)\)", expr)
                if jm and v:
                    j = parse_join(v, jm.group(1), allowed)
                    if j is None:
                        break
                    cost += j[0]
                    tree.append(j[1])
                    amb = amb or j[2]
                    continue
                sub = best(v) if v and len(v) >= 8 else None
                if sub is not None and (sub[1][0] in LOG_LINES
                                        or (allowed and not sub[1][0].startswith(allowed))):
                    sub = None
                external = any(re.fullmatch(x, v) for x in EXTERNAL)
                if sub is not None and (not plain(v) or sub[0] < len(v) or is_msg):
                    cost += sub[0]
                    tree.append(sub[1])
                    amb = amb or v in AMBIGUOUS
                elif plain_value_ok(v, expr, is_msg, joined, external):
                    cost += len(v)
                    tree.append(("=", v))
                else:
                    break
            else:
                cands.append((cost, (tid, tree), amb))
    if not cands:
        return None
    low = min(c for c, _, _ in cands)
    top_trees = {json.dumps(t) for c, t, _ in cands if c == low}
    chosen = next((c, t, a) for c, t, a in cands if c == low)
    if len(top_trees) > 1 or chosen[2]:
        AMBIGUOUS.setdefault(text, set()).update(top_trees)
    return (chosen[0], chosen[1])


def parse(text: str):
    """-> (template id, [param trees]) or None. A plain parameter is ("=", value)."""
    b = best(text, top=True)
    return b[1] if b else None


def expand(v):
    if isinstance(v, dict) and set(v) == {"$blob"}:
        return expand(json.loads(BLOBS[v["$blob"][1:]]))
    if isinstance(v, str) and v.startswith("@") and v[1:] in BLOBS:
        return BLOBS[v[1:]]
    if isinstance(v, dict):
        return {k: expand(x) for k, x in v.items()}
    if isinstance(v, list):
        return [expand(x) for x in v]
    return v


MESSAGE_KEYS = {"message", "text", "line", "warnings"}


def messages(ev) -> list[str]:
    out = []

    def walk(v, key=None):
        if isinstance(v, dict):
            for k, x in v.items():
                walk(x, k)
        elif isinstance(v, list):
            for x in v:
                walk(x, key)
        elif isinstance(v, str) and len(v) >= 8 and (key in MESSAGE_KEYS or (key == "error" and " " in v)):
            out.append(v)
    walk(expand(ev))
    return out


def main() -> int:
    unparsed: dict[str, list[str]] = {}
    checked: set[str] = set()
    n = 0
    for p in sorted(TR.glob("*.json")):
        if p.name == "_blobs.json":
            continue
        for ev in json.loads(p.read_text())["events"]:
            if ev.get("kind") not in ("result", "push", "fault_call"):
                continue
            for text in messages(ev):
                n += 1
                checked.add(text)
                if parse(text) is None:  # every whole message has an id
                    unparsed.setdefault(text, []).append(p.name)
    for text, files in sorted(unparsed.items(), key=lambda x: -len(x[1])):
        print(f"{len(files):4d}  {text[:200]}")
        if "-v" in sys.argv:
            print("      e.g.", files[0])
    amb = {t: a for t, a in AMBIGUOUS.items() if any(t == x for x in checked)}
    for text, trees in amb.items():
        print(f"ambiguous: {text[:160]}")
        for tr in sorted(trees):
            print("     ", tr[:200])
    print(f"{n} messages checked, {len(unparsed)} distinct unparsed, {len(amb)} ambiguous")
    return 1 if unparsed or amb else 0


if __name__ == "__main__":
    sys.exit(main())
