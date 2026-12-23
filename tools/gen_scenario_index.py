"""Generate tests/scenario_index.json: every pedal-changing Python test mapped to its recorded transcripts,
or marked "not applicable" with one of the three reasons spec AC7 allows (docs/browser design ADR-B3).

A test is in the index if it is in tests/test_device.py or tests/test_write_integration.py, dispatches
connect or an op in PedalWorker.WRITES or LIVE, calls an ops function that talks to the pedal or checks
trust, calls a Pedal method, injects pedal traffic, or waits for the worker's idle work. The rule is applied to each test's source (AST).
Transcripts are recorded by `pytest --record` (tests/recorder.py) into tests/transcripts/.

The HX One tests (docs/hxone design C9, task 11) are indexed the same way: every test in HX_FILES that
runs on the HX One simulator (a `pedal`, `opened` or `hx` fixture, or `session_on`, `SimHx`, `wire_for`) maps to its
`pytest --record-hx` transcripts in tests/transcripts/hx/, except the CLI's tests (cli-only: the browser has no
CLI). Tests that don't touch the simulator (pure functions) are not pedal-changing.

Usage: uv run python tools/gen_scenario_index.py [--check]
"""

from __future__ import annotations

import ast
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILES = ["test_device.py", "test_web_worker.py", "test_web_editor.py", "test_web_settings.py", "test_ops.py",
         "test_write_integration.py"]
HX_FILES = ["test_hx_scenarios.py", "test_hx_gates.py", "test_hx_session.py", "test_hx_cli.py"]
HX_SIM = {"pedal", "opened", "hx", "session_on", "SimHx", "wire_for"}  # hx: the CLI tests' simulator fixture
OUT = ROOT / "tests" / "scenario_index.json"
TRANSCRIPTS = ROOT / "tests" / "transcripts"
REASONS = {"cli-only", "non-goal", "file-system-only"}

# Tests the browser can't replay, each with an allowed reason (spec AC7).
NOT_APPLICABLE = {
    "test_web_worker.py::test_restore_previous_works_with_thousands_of_backup_files":
        ("file-system-only", "listing thousands of files in a backup folder"),
    "test_web_worker.py::test_list_backups_skips_a_file_removed_mid_scan":
        ("file-system-only", "a file removed during a folder scan"),
    "test_web_worker.py::test_local_file_errors_are_not_reported_as_a_lost_pedal":
        ("file-system-only", "an unreadable backup folder (chmod)"),
    "test_write_integration.py::test_probe_refuses_uploads":
        ("cli-only", "tools/probe.py, a developer command-line tool"),
}


# Outside AC7 by the design's rule (ADR-B3, "Which Python tests the index covers"): dispatch plumbing,
# session and plan ownership, scan counting, and static checks. The browser has its own counterparts.
OUT_OF_SCOPE = {
    "test_web_worker.py::test_cancelled_command_is_never_run", "test_web_worker.py::test_unknown_op_and_stop",
    "test_web_worker.py::test_lock_released_after_stop", "test_web_worker.py::test_busy_pedal",
    "test_web_editor.py::test_sessions_belong_to_their_connection_and_end_on_close_or_disconnect",
    "test_web_editor.py::test_plans_belong_to_their_connection", "test_web_worker.py::test_state_pushes_do_not_rescan_backups",
    "test_web_worker.py::test_web_code_never_reaches_flash_directly",
    "test_web_worker.py::test_worker_uses_only_allowlisted_pedal_methods",
    "test_ops.py::test_real_backups_all_valid_if_present",  # a static check of the owner's local backups/ folder
}


def worker_ops() -> set[str]:
    sys.path.insert(0, str(ROOT / "src"))
    from sweetspot.web.worker import PedalWorker
    return set(PedalWorker.WRITES) | set(PedalWorker.LIVE) | {"connect"}  # spec AC7: connect, library read


PEDAL_OPS_FNS = {"safe_write", "restore", "backup", "prepare_write", "run_plan", "prepare_restore", "plan_restore",
                 "settle_check", "check_target", "refuse_if_selected", "pedal_origin", "manifest_trusted"}


# Pedal methods: a test that calls one directly talks to a pedal (the ones that only change local state too).
PEDAL_METHODS = {"identity", "info", "location", "current_patch", "read_slot", "select", "edit_mode", "set_param",
                 "set_tempo", "set_setting", "tuner", "write_slot", "events", "poll_events"}


def in_scope(fname: str, fn: ast.FunctionDef, ops_names: set[str]) -> bool:
    if fname in ("test_device.py", "test_write_integration.py"):  # transport-level, and the CLI write path
        return True
    if fname.startswith("test_web_") and any(a.arg in ("h", "s") for a in fn.args.args):
        return True  # the `h` and `s` fixtures connect: connect and the library read are scenario steps (AC7)
    for n in ast.walk(fn):
        if isinstance(n, ast.Constant) and isinstance(n.value, str) and n.value in ops_names:
            return True
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id == "ops" and n.attr in PEDAL_OPS_FNS:
            return True
        # pedal traffic the test injects, or idle work it waits for (debounce, heartbeat): ADR-B3 timing rules
        if isinstance(n, ast.Assign) and any(isinstance(t, ast.Attribute) and t.attr == "events" for t in n.targets):
            return True
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and (
                (n.func.attr == "sleep" and ast.unparse(n.func.value) == "time") or n.func.attr == "_handle_events"
                or (n.func.attr == "append" and ast.unparse(n.func.value).endswith(".events"))):
            return True
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr in PEDAL_METHODS \
                and "pedal" in ast.unparse(n.func.value).lower():
            return True
    return False


def monkeypatches(fn: ast.FunctionDef) -> list[str]:
    """What the test patches (monkeypatch.setattr/setitem targets, and direct attribute assignment on the
    worker or ops), so the replay knows which non-byte faults to inject."""
    out = []
    for n in ast.walk(fn):
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr in ("setattr", "setitem") \
                and isinstance(n.func.value, ast.Name) and n.func.value.id in ("monkeypatch", "m"):
            out.append(ast.unparse(n.args[0]) + (("." + n.args[1].value) if len(n.args) > 1 and isinstance(n.args[1], ast.Constant)
                                                 and isinstance(n.args[1].value, str) and n.func.attr == "setattr"
                                                 and not isinstance(n.args[0], ast.Constant) else ""))
        # direct assignment of a function to a pedal or worker method (h.pedal.select = boom)
        if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Attribute) \
                and isinstance(n.value, (ast.Name, ast.Lambda)) and n.targets[0].attr in PEDAL_METHODS | {"write_slot"}:
            out.append(ast.unparse(n.targets[0]))
    return sorted(set(out))


def build() -> dict:
    ops_names = worker_ops()
    have = sorted(p.name for p in TRANSCRIPTS.glob("*.json") if p.name != "_blobs.json")
    index: dict[str, dict] = {}
    for fname in FILES:
        tree = ast.parse((ROOT / "tests" / fname).read_text())
        for fn in tree.body:
            if not (isinstance(fn, ast.FunctionDef) and fn.name.startswith("test_")):
                continue
            key = f"{fname}::{fn.name}"
            if key in OUT_OF_SCOPE or not in_scope(fname, fn, ops_names):
                continue
            stem = f"{fname}_{fn.name}"
            # exact name, or a parametrised case (stem + "_" + params + "_.json"; pytest ids end in "]")
            files = [h for h in have if h == f"{stem}.json" or (h.startswith(f"{stem}_") and h.endswith("_.json"))]
            if key in NOT_APPLICABLE:
                reason, why = NOT_APPLICABLE[key]
                index[key] = {"na": reason, "why": why}
            else:
                index[key] = {"scenarios": files}
                patches = monkeypatches(fn)
                if patches:
                    index[key]["faults"] = patches  # the JS replay injects the same faults (design ADR-B3)
    hx_have = sorted(p.name for p in (TRANSCRIPTS / "hx").glob("*.json") if p.name != "_blobs.json")
    for fname in HX_FILES:
        tree = ast.parse((ROOT / "tests" / fname).read_text())
        for fn in tree.body:
            if not (isinstance(fn, ast.FunctionDef) and fn.name.startswith("test_")):
                continue
            names = {a.arg for a in fn.args.args} | {n.id for n in ast.walk(fn) if isinstance(n, ast.Name)}
            if not names & HX_SIM:
                continue
            key = f"{fname}::{fn.name}"
            if fname == "test_hx_cli.py":
                index[key] = {"na": "cli-only", "why": "the sweetspot hxone command line; the browser has no CLI"}
                continue
            stem = f"{fname}_{fn.name}"
            index[key] = {"scenarios": [f"hx/{h}" for h in hx_have
                                        if h == f"{stem}.json" or (h.startswith(f"{stem}_") and h.endswith("_.json"))]}
    return index


def problems(index: dict) -> list[str]:
    out = []
    for key, v in index.items():
        if "na" in v:
            if v["na"] not in REASONS:
                out.append(f"{key}: n/a reason {v['na']!r} is not one of {sorted(REASONS)}")
        elif not v["scenarios"]:
            out.append(f"{key}: pedal-changing test with no transcript (run pytest --record) and no n/a reason")
        else:
            for f in v["scenarios"]:
                if f.startswith("hx/"):
                    if not json.loads((TRANSCRIPTS / f).read_text())["results"]:
                        out.append(f"{key}: transcript {f} records no step result")
                    continue
                ev = json.loads((TRANSCRIPTS / f).read_text())["events"]
                results = any(e["kind"] == "result" for e in ev)
                if not results:  # sends alone check nothing the test checked
                    out.append(f"{key}: transcript {f} records no call or operation result")
    out += [f"{k}: n/a entry for a test that isn't pedal-changing" for k in NOT_APPLICABLE if k not in index]
    defined = {f"{f}::{fn.name}" for f in FILES + HX_FILES for fn in ast.parse((ROOT / "tests" / f).read_text()).body
               if isinstance(fn, ast.FunctionDef)}
    out += [f"{k}: out-of-scope entry for a test that no longer exists" for k in OUT_OF_SCOPE if k not in defined]
    return out


def main() -> int:
    index = build()
    probs = problems(index)
    if probs:
        print("\n".join(probs))
        return 1
    text = json.dumps(index, indent=1, sort_keys=True) + "\n"
    if "--check" in sys.argv:
        if not OUT.exists() or OUT.read_text() != text:
            print("stale tests/scenario_index.json (run tools/gen_scenario_index.py)")
            return 1
        return 0
    OUT.write_text(text)
    n_sc = sum(len(v.get("scenarios", [])) for v in index.values())
    print(f"wrote tests/scenario_index.json: {len(index)} pedal-changing tests, {n_sc} transcripts, "
          f"{sum('na' in v for v in index.values())} not applicable")
    return 0


if __name__ == "__main__":
    sys.exit(main())
