"""Static checks for the HX One write capability (docs/hxone design ADR-H3, contract C4):

- only ``hxone/ops.py`` calls ``register_write`` (at import time);
- the token's name, ``_WRITE``, appears only in its assignment and inside ``ops.write_job``;
- ``session.write_record`` takes ``cap`` as a required argument, and no module but ``ops`` calls it;
- ``_token_for_tests`` is called only under tests/.
"""

import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / "src" / "sweetspot"
SRC = {p.relative_to(PKG).as_posix(): p.read_text(encoding="utf-8") for p in sorted(PKG.rglob("*.py"))}
TESTS = {p.name: p.read_text(encoding="utf-8") for p in sorted((ROOT / "tests").glob("*.py"))}
TOOLS = {p.relative_to(ROOT).as_posix(): p.read_text(encoding="utf-8") for p in sorted((ROOT / "tools").rglob("*.py"))}


def callers(sources: dict[str, str], name: str) -> set[str]:
    rx = re.compile(rf"\b{name}\s*\(")
    defn = re.compile(rf"^\s*def {name}\s*\(")
    return {f for f, text in sources.items()
            for line in text.splitlines() if rx.search(line) and not defn.match(line)}


def test_the_scan_sees_the_modules():
    assert {"hxone/guard.py", "hxone/ops.py", "hxone/session.py"} <= set(SRC)


def test_register_write_only_in_hxone_ops_at_import():
    assert callers(SRC, "register_write") == {"hxone/ops.py"}
    assert callers(TOOLS, "register_write") == set()
    assert callers(TESTS, "register_write") <= {"test_hx_guard.py"}  # it checks a second call raises
    tree = ast.parse(SRC["hxone/ops.py"])
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and getattr(n.func, "attr", None) == "register_write"]
    top = [n for n in tree.body if isinstance(n, ast.Assign) and n.value in calls]
    assert len(calls) == 1 and len(top) == 1 and [t.id for t in top[0].targets] == ["_WRITE"]  # type: ignore[attr-defined]


def test_the_token_name_appears_only_in_write_job():
    tree = ast.parse(SRC["hxone/ops.py"])
    uses = []
    for fn in [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef))]:
        uses += [fn.name for n in ast.walk(fn) if isinstance(n, ast.Name) and n.id == "_WRITE"]
    assert uses and set(uses) == {"write_job"}
    every = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == "_WRITE"]
    assert len(every) == len(uses) + 1  # plus the module-level assignment
    elsewhere = {f for f, text in SRC.items() if f != "hxone/ops.py" and re.search(r"\b_WRITE\b", text)}
    assert elsewhere == set()
    others = {**{f: t for f, t in TESTS.items() if f != "test_hx_static.py"}, **TOOLS}
    assert {f for f, t in others.items() if re.search(r"\b_WRITE\b", t)} == set()


def test_write_record_takes_cap_as_a_required_argument():
    tree = ast.parse(SRC["hxone/session.py"])
    (fn,) = [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "write_record"]
    names = [a.arg for a in fn.args.args]
    assert names == ["self", "n", "body", "cap"]
    assert fn.args.defaults == [] and fn.args.kwonlyargs == []


def test_only_ops_calls_write_record():
    assert callers(SRC, "write_record") == {"hxone/ops.py"}
    assert callers(TOOLS, "write_record") == set()


def test_token_for_tests_only_under_tests():
    assert callers(SRC, "_token_for_tests") == set()
    assert callers(TOOLS, "_token_for_tests") == set()
    web = [p for p in (ROOT / "web").rglob("*.js") if "_token_for_tests" in p.read_text(encoding="utf-8")]
    assert web == []
