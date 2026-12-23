"""Generate docs/browser/messages.json: every owner-visible message template of the Python web app
(docs/browser design ADR-B3, "Messages"), so results can be compared by template id.

It walks ops.py, web/editor.py and web/worker.py, and turns each message string (a str or f-string
passed to an error, a result, a warning or a log) into a template: literal text is kept, each `{...}`
expression becomes a parameter. The id is `<module>.<function>.<n>`. `python_regex` matches the
rendered Python text; `browser_text` starts equal to the template and may be overridden by hand in
docs/browser/messages_overrides.json (CLI flags, commands and paths: spec AC9 substitutions).

Usage: uv run python tools/gen_messages.py [--check]
"""

from __future__ import annotations

import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCES = {"ops": "src/sweetspot/ops.py", "editor": "src/sweetspot/web/editor.py", "worker": "src/sweetspot/web/worker.py",
           # lower layers whose errors surface inside the web app's messages
           "device": "src/sweetspot/device.py", "wire": "src/sweetspot/wire.py", "patch": "src/sweetspot/patch.py", "chain": "src/sweetspot/chain.py",
           "codec": "src/sweetspot/codec.py", "guard": "src/sweetspot/guard.py", "settings": "src/sweetspot/settings.py"}
OUT = ROOT / "docs/browser/messages.json"
OVERRIDES = ROOT / "docs/browser/messages_overrides.json"
# calls whose first string argument (or message keyword) is owner-visible text
CALLS = {"UsageError", "OpError", "CommandError", "WriteResult", "RestoreResult", "ProtocolError", "append", "_log", "_emit",
         "PatchError", "OutOfRange", "UnsafeMessage", "DumpFormatError", "CrcError", "SettingMismatch", "DeviceNotFound",
         "PedalBusy", "ValueError", "super"}
MIN_LITERAL = 8  # ignore short fragments (keys, single words)


def template_of(node: ast.AST) -> tuple[str, list[str]] | None:
    """A str / f-string / concatenation of them -> ('text with {0} {1}', [expr source, ...])."""
    parts: list[str] = []
    params: list[str] = []
    depth = [False]

    def walk(n: ast.AST) -> bool:
        if isinstance(n, ast.Constant) and isinstance(n.value, str):
            parts.append(n.value.replace("{", "{{").replace("}", "}}"))
            return True
        if isinstance(n, ast.JoinedStr):
            for v in n.values:
                if isinstance(v, ast.Constant):
                    parts.append(str(v.value).replace("{", "{{").replace("}", "}}"))
                elif isinstance(v, ast.FormattedValue):
                    parts.append("{" + str(len(params)) + "}")
                    params.append(ast.unparse(v.value))
            return True
        if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Add):
            return walk(n.left) and walk(n.right)
        if depth[0] and isinstance(n, (ast.Call, ast.Name, ast.Attribute, ast.Subscript)):
            parts.append("{" + str(len(params)) + "}")  # a computed piece of a concatenation ("…: " + "; ".join(x))
            params.append(ast.unparse(n))
            return True
        return False

    depth = [isinstance(node, ast.BinOp)]
    if not walk(node):
        return None
    text = "".join(parts)
    literal = re.sub(r"\{\d+\}", "", text).replace("{{", "{").replace("}}", "}")
    if len(literal.strip()) < MIN_LITERAL:
        return None
    return text, params


def regex_of(text: str) -> str:
    out, i = "^", 0
    for m in re.finditer(r"\{(\d+)\}", text):
        out += re.escape(text[i:m.start()].replace("{{", "{").replace("}}", "}")) + "(.*?)"
        i = m.end()
    return out + re.escape(text[i:].replace("{{", "{").replace("}}", "}")) + "$"


def collect() -> list[dict]:
    found: list[dict] = []
    for mod, rel in SOURCES.items():
        tree = ast.parse((ROOT / rel).read_text())
        owner = {}  # function node -> "Class.method" (two classes' __init__ must not share ids)
        for c in [n for n in ast.walk(tree) if isinstance(n, ast.ClassDef)]:
            for f in c.body:
                if isinstance(f, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    owner[f] = f"{c.name}.{f.name}"
        for fn in [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]:
            qual = owner.get(fn, fn.name)
            n_in_fn = 0
            # message parts assigned first and wrapped later (msg = f"…"; raise OpError(f"…: {msg}"))
            for asg in [x for x in ast.walk(fn) if isinstance(x, ast.Assign)]:
                names = [t.id for t in asg.targets if isinstance(t, ast.Name)]
                if not any(k in nm for nm in names for k in ("msg", "hint", "why", "note", "text", "warn", "what")):
                    continue
                t = template_of(asg.value)
                if t is None:
                    continue
                text, params = t
                found.append({"id": f"{mod}.{qual}.{n_in_fn}", "source": f"{rel}:{asg.lineno}", "template": text,
                              "params": params, "python_regex": regex_of(text)})
                n_in_fn += 1
            # every other f-string or sentence-like string in the function (summaries, log lines, parts)
            seen_lines = {f["source"] for f in found}
            docstr = ast.get_docstring(fn, clean=False)
            for node in ast.walk(fn):
                if not isinstance(node, (ast.JoinedStr, ast.Constant)) or f"{rel}:{node.lineno}" in seen_lines:
                    continue
                if isinstance(node, ast.Constant) and (not isinstance(node.value, str) or node.value == docstr
                                                       or " " not in node.value or len(node.value) < 12):
                    continue
                t = template_of(node)
                if t is None:
                    continue
                text, params = t
                found.append({"id": f"{mod}.{qual}.{n_in_fn}", "source": f"{rel}:{node.lineno}", "template": text,
                              "params": params, "python_regex": regex_of(text)})
                seen_lines.add(f"{rel}:{node.lineno}")
                n_in_fn += 1
            for call in [c for c in ast.walk(fn) if isinstance(c, ast.Call)]:
                name = call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")
                if name not in CALLS:
                    continue
                args = list(call.args) + [k.value for k in call.keywords if k.arg in ("message", "text", "line")]
                for a in args:
                    if isinstance(a, ast.Dict):  # _emit({"type": "warning", "text": ...})
                        for k, v in zip(a.keys, a.values, strict=False):
                            if isinstance(k, ast.Constant) and k.value in ("text", "line"):
                                args.append(v)
                        continue
                    t = template_of(a)
                    if t is None:
                        continue
                    text, params = t
                    found.append({"id": f"{mod}.{qual}.{n_in_fn}", "source": f"{rel}:{a.lineno}", "template": text,
                                  "params": params, "python_regex": regex_of(text)})
                    n_in_fn += 1
    return found


OS_ERRORS = ["Permission denied", "No such file or directory", "No space left on device", "Is a directory",
             "Not a directory", "Read-only file system", "File exists", "Operation not permitted", "Directory not empty",
             "Too many open files", "Input/output error", "Disk quota exceeded"]
# Templates whose literal text is too short for the scan, given by hand with a narrow regex.
EXTRA = [  # the restore command with its optional --backup-dir part (a conditional concatenation, ops._restore)
         {"id": "ops._restore.again_backup_dir", "source": "src/sweetspot/ops.py (_restore: `again` with --backup-dir)",
          "template": "sweetspot restore {0} --yes --backup-dir {1}", "params": ["shlex.quote(str(Path(directory).resolve()))",
                                                                          "shlex.quote(backup_dir_arg)"],
          "python_regex": r"^sweetspot restore (\S+) --yes --backup-dir (\S+)$"},
         {"id": "ops._restore.again_untested", "source": "src/sweetspot/ops.py (_restore: `again` with --allow-untested-firmware)",
          "template": "sweetspot restore {0} --yes --allow-untested-firmware",
          "params": ["shlex.quote(str(Path(directory).resolve()))"],
          "python_regex": r"^sweetspot restore (\S+) --yes --allow-untested-firmware$"},
         {"id": "ops._restore.again_untested_backup_dir",
          "source": "src/sweetspot/ops.py (_restore: `again` with both flags)",
          "template": "sweetspot restore {0} --yes --allow-untested-firmware --backup-dir {1}",
          "params": ["shlex.quote(str(Path(directory).resolve()))", "shlex.quote(backup_dir_arg)"],
          "python_regex": r"^sweetspot restore (\S+) --yes --allow-untested-firmware --backup-dir (\S+)$"},
         # branches that pass an error's own text through (spec AC7: an id, the error text as parameter)
         {"id": "worker._dispatch.error_text", "source": "src/sweetspot/web/worker.py (_dispatch: str(e) for usage, op, busy, "
          "protocol; an OSError with no file)", "template": "{0}", "params": ["str(e)"], "python_regex": r"^(.+)$",
          "passthrough": True},
         {"id": "ops.restore.slot_error", "source": "src/sweetspot/ops.py (restore: an error before a slot's upload)",
          "template": "{0}: {1}", "params": ["type(e).__name__", "e"], "python_regex": r"^([A-Za-z]+(?:Error|Exception)): (.+)$"},
         {"id": "ops.prepare_restore.slot", "source": "src/sweetspot/ops.py (prepare_restore, untrusted slot list)",
          "template": "slot {0}: {1}", "params": ["num(slot)", "str(e).split('. Re-run with')[0]"],
          "python_regex": r"^slot (\d{2}): (.*)$"},
         {"id": "worker._dispatch.oserror", "source": "src/sweetspot/web/worker.py (_dispatch, OSError branch)",
          "template": "{0}: {1}", "params": ["e.strerror or e", "e.filename or ''"],
          "python_regex": "^(" + "|".join(OS_ERRORS) + r"): (.*)$"}]


def main() -> int:
    raw = collect() + EXTRA
    ids = [m["id"] for m in raw]
    dup = sorted({i for i in ids if ids.count(i) > 1 and len({(m["source"], m["template"]) for m in raw if m["id"] == i}) > 1})
    if dup:
        print("template ids used for different messages:", dup[:10])
        return 1
    by_text: dict[tuple, dict] = {}
    for m in raw:  # one id per text: the same text at several source lines is one message
        if " " not in m["template"] and not m.get("passthrough"):
            continue  # error kinds and file names ("notfound", "slot-{0}.bin"), not messages
        key = (m["template"], m["python_regex"])  # same text and shape: one message
        if key in by_text:
            srcs = by_text[key].setdefault("also", [])
            if m["source"] != by_text[key]["source"] and m["source"] not in srcs:
                srcs.append(m["source"])
        else:
            by_text[key] = m
    msgs = list(by_text.values())
    overrides = json.loads(OVERRIDES.read_text()) if OVERRIDES.exists() else {}
    for m in msgs:
        m["browser_text"] = overrides.get(m["id"], m["template"])
    unknown = sorted(set(overrides) - {m["id"] for m in msgs})
    if unknown:
        print("overrides for templates that no longer exist:", ", ".join(unknown))
        return 1
    text = json.dumps(msgs, indent=1, ensure_ascii=False) + "\n"
    if "--check" in sys.argv:
        if not OUT.exists() or OUT.read_text() != text:
            print("stale docs/browser/messages.json (run tools/gen_messages.py)")
            return 1
        return 0
    OUT.write_text(text)
    print(f"wrote {OUT.relative_to(ROOT)}: {len(msgs)} templates")
    return 0


if __name__ == "__main__":
    sys.exit(main())
