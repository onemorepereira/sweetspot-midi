"""``sweetspot hxone …``: the HX One from the command line (docs/hxone spec AC21, design Experience "CLI", C8).

Each command opens a session (the spec AC3 connect sequence) and closes it when done; there is no keep-alive.
The CLI never prompts: each confirmation the browser asks for is a flag, and without it the CLI refuses and names
it. Exit codes: 0 ok; 2 usage, a missing confirmation flag or not verified; 3 pedal not found or busy (or not an
HX One); 4 nothing changed; 5 the pedal's state is unknown (the safety backup path is printed); 70 guard refusal
(an internal error); 130 cancelled after the last verified record, or interrupted.
"""

from __future__ import annotations

import argparse
import json
import shlex
import signal
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, TextIO

from sweetspot.hxone import guard, ops, record, safety
from sweetspot.hxone.format import (
    FLUX_PARAMS,
    exp_text,
    flux_lines,
    format_value,
    parse,
    parse_flux_time,
    qualified_names,
)
from sweetspot.hxone.hx1b import Hx1bError
from sweetspot.hxone.models import (
    Models,
    ModelsError,
    Variant,
    default_learned_path,
    old_learned_path,
    pair_key,
)
from sweetspot.hxone.session import HxError, HxSession, NotHxOne
from sweetspot.wire import DeviceNotFound, PedalBusy, Wire

PORT_HINT = "HX One"
FLAGS = {"allow_untested": "--allow-untested-firmware", "globals_from_file": "--globals-from-file",
         "discard_pedal_edits": "--discard-pedal-edits", "overwrite": "--overwrite"}
WireFactory = Callable[[str | None], Wire]


class Exit(Exception):
    def __init__(self, code: int, message: str = ""):
        super().__init__(message)
        self.code, self.message = code, message


def default_wire(port: str | None) -> Wire:
    return Wire(port, hint=PORT_HINT, guard=guard)


# ---- arguments ----------------------------------------------------------------------------------------
def _slot(text: str) -> int:
    try:
        n = int(text, 10)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not a preset number (000-127)") from None
    if not 0 <= n <= 127:
        raise argparse.ArgumentTypeError("presets are 000-127, as on the pedal's screen")
    return n


def _slots(text: str) -> list[int]:
    """"3,5-9" -> [3, 5, 6, 7, 8, 9]; "none" -> [] (with --globals: the settings only)."""
    if text.strip().lower() == "none":
        return []
    out: list[int] = []
    for part in text.split(","):
        a, sep, b = part.strip().partition("-")
        lo = _slot(a)
        hi = _slot(b) if sep else lo
        if hi < lo:
            raise argparse.ArgumentTypeError(f"{part!r}: the range runs backwards")
        out.extend(range(lo, hi + 1))
    return sorted(set(out))


def add_parser(sub: Any) -> None:
    """The ``hxone`` subcommand of ``sweetspot`` (cli.parser)."""
    def flags(with_defaults: bool) -> argparse.ArgumentParser:
        """The common flags (C8), accepted before or after the command. Only the ``hxone`` level holds the
        defaults, so a flag given before the command isn't reset by the command's own copy."""
        p = argparse.ArgumentParser(add_help=False)
        dflt = (lambda v: v) if with_defaults else (lambda v: argparse.SUPPRESS)
        p.add_argument("--port", default=argparse.SUPPRESS, help="MIDI port name (default: first 'HX One' port)")
        p.add_argument("--backup-dir", default=dflt("backups"), help="where backups go (default: ./backups)")
        p.add_argument("--allow-untested-firmware", action="store_true", default=dflt(False),
                       help="allow writes on firmware other than 3.83")
        p.add_argument("--globals-from-file", action="store_true", default=dflt(False),
                       help="allow writing the settings from a backup that isn't from this pedal and firmware")
        p.add_argument("--discard-pedal-edits", action="store_true", default=dflt(False),
                       help="allow writing the current preset, discarding unsaved edits on the pedal")
        p.add_argument("--overwrite", action="store_true", default=dflt(False),
                       help="save even if the preset changed on the pedal since it was read")
        return p

    common = flags(False)
    hx = sub.add_parser("hxone", help="the Line 6 HX One (backup, restore, edit, select)", parents=[flags(True)])
    cmds = hx.add_subparsers(dest="hx_cmd", required=True)

    def cmd(name: str, help_: str) -> argparse.ArgumentParser:
        p: argparse.ArgumentParser = cmds.add_parser(name, help=help_, parents=[common])
        return p

    cmd("info", "model, firmware, current preset, unsaved flag")
    cmd("list", "the 128 preset names, * on the current one")
    p = cmd("backup", "read every preset and the settings into DIR/hxone-<time>/")
    p.add_argument("dir", nargs="?", help="default: --backup-dir")
    p = cmd("export", "write a full backup's .hx1b file")
    p.add_argument("backup")
    p.add_argument("file")
    p = cmd("import", "check an .hx1b file and store it as a backup")
    p.add_argument("file")
    p = cmd("restore", "write presets (and the settings) from a backup, each backed up and checked")
    p.add_argument("backup")
    which = p.add_mutually_exclusive_group()
    which.add_argument("--slots", type=_slots, help="e.g. 3,5-9, or none (default: every preset in the backup)")
    which.add_argument("--all", action="store_true", help="every preset in the backup")
    p.add_argument("--globals", action="store_true", help="also the settings (globals)")
    p.add_argument("--to", type=_slot, help="write the one preset given by --slots to this slot")
    p = cmd("select", "load preset N on the pedal")
    p.add_argument("n", type=_slot)
    p = cmd("show", "preset N's model and parameters")
    p.add_argument("n", type=_slot)
    p = cmd("set", "edit parameters of preset N, then save it (safe write)")
    p.add_argument("n", type=_slot)
    p.add_argument("changes", nargs="+", metavar="PARAM=VALUE")
    p = cmd("rename", "rename preset N (safe write)")
    p.add_argument("n", type=_slot)
    p.add_argument("name")
    p = cmd("exp", "assign preset N's parameter to Expression/FLUX with --min/--max, or unassign it with --off")
    p.add_argument("n", type=_slot)
    p.add_argument("param", metavar="PARAM", help="the parameter's name or number")
    p.add_argument("--min", dest="exp_min", metavar="A", help="the value at heel/FLUX start (may exceed --max)")
    p.add_argument("--max", dest="exp_max", metavar="B", help="the value at toe/FLUX end")
    p.add_argument("--off", action="store_true", help="unassign the parameter")
    p = cmd("flux", "set preset N's FLUX ramps: how long, and along which curve, FLUX takes to turn on and off")
    p.add_argument("n", type=_slot)
    for side in ("on", "off"):
        p.add_argument(f"--{side}-time", metavar="TIME", help="500ms or 1.2s (0-8 s), or in beats: 1/8, '1/4 Triplet', '4 beats'")
        p.add_argument(f"--{side}-curve", metavar="CURVE", help="'Slow 5' to 'Slow 1', Linear, 'Fast 1' to 'Fast 5'")
    p = cmd("model", "change preset N's model: its parameters and FLUX settings go to their defaults; the name is kept")
    p.add_argument("n", type=_slot)
    p.add_argument("model", help="a model name with metadata and a known id pair (as `show` prints it)")
    for name, help_ in (("copy", "copy slot A onto slot B"), ("swap", "swap slots A and B")):
        p = cmd(name, help_)
        p.add_argument("a", type=_slot)
        p.add_argument("b", type=_slot)
    p = cmd("learn", "name a model id pair by hand, checked against a stored preset that uses it")
    p.add_argument("id16", type=int)
    p.add_argument("id20", type=int)
    p.add_argument("model")
    p = cmd("models", "export or import the learned model pairs")
    p.add_argument("action", choices=["export", "import"])
    p.add_argument("file")


# ---- names and values (docs/hxone-ui design R3, R22, R32; formatting in hxone/format.py) ------------
def shown_names(variant: Variant, models: Models) -> list[str]:
    """Each parameter's name as shown outside its group: group-qualified when the model repeats it (R22)."""
    groups = models.data["models"].get(variant.model, {}).get("groups", [])
    return qualified_names([p.ui_name for p in variant.params], [p.key for p in variant.params], groups)


def _find_param(variant: Variant, name: str, models: Models) -> int:
    """A parameter by its number, or by its name (shown, qualified, or the source's) when that is unique (R3)."""
    shown = shown_names(variant, models)
    visible = [i for i, p in enumerate(variant.params) if not p.hidden]  # a hidden one keeps its number, unused (U13)
    if name.isdigit():
        i = int(name) - 1
        if i in visible:
            return i
    else:
        want = name.casefold()
        hits = [i for i, p in enumerate(variant.params) if not p.hidden and
                want in (shown[i].casefold(), p.ui_name.casefold(), p.name.casefold(), p.key.casefold())]
        if len(hits) == 1:
            return hits[0]
        if hits:
            raise Exit(2, f"{name} is {', '.join(str(i + 1) for i in hits)}: use the number")
    raise Exit(2, f"{variant.model} has no parameter {name!r}. Valid: "
                  + ", ".join(f"{i + 1} {shown[i]}" for i in visible))


def _flux_text(body: bytes, parsed: record.Parsed) -> list[str]:
    note = [] if record.flux_editable(body) else [
        "The FLUX settings aren't laid out as Sweetspot knows them. These readings may be wrong; they can't be changed."]
    return note + flux_lines(record.flux(parsed))


def show_text(n: int, rec: Any, models: Models) -> list[str]:
    parsed = record.parse(rec.body)
    lines = [f"{n:03d}  {record.display_name(parsed.name)}"]
    if rec.problems:
        lines.append("This preset didn't pass Sweetspot's checks: " + "; ".join(rec.problems)
                     + ". Shown raw; it can't be saved or restored.")
    variant = models.variant_for(parsed.pair)
    types_ok = variant is not None and variant.types == tuple(k for k, _ in parsed.entries)
    if variant is None or not types_ok:
        lines.append(f"Model not in Sweetspot's data (id {parsed.pair[0]}/{parsed.pair[1]}). "
                     "Parameters shown by position, read-only.")
        lines += [f"  Param {i + 1:<2} {v:g}" if isinstance(v, float) else f"  Param {i + 1:<2} {v}"
                  for i, (_, v) in enumerate(parsed.entries)]
        if models.verified.get("expression"):
            raw = [f"Param {a.param_index + 1} {a.min:g} → {a.max:g}" for a in record.expression(parsed) if a.assigned]
            lines.append("Exp/FLUX: " + ("; ".join(raw) if raw else "none"))
        return lines + _flux_text(rec.body, parsed)
    kind = f" ({variant.variant})" if variant.variant else ""
    lines.append(f"Model: {variant.model}{kind}   id {parsed.pair[0]}/{parsed.pair[1]}")
    names = shown_names(variant, models)
    width = max(len(n) for n in names)
    visible = [i for i, p in enumerate(variant.params) if not p.hidden]
    for at, i in enumerate(visible):
        if at % 3 == 0:
            lines.append(f"  -- Page {at // 3 + 1} --")
        p, (_, v) = variant.params[i], parsed.entries[i]
        lines.append(f"  {i + 1:>2} {names[i]:<{width}}  {format_value(v, p)}")
    if models.verified.get("expression"):
        exp = [exp_text(variant.params[a.param_index], a.min, a.max, names[a.param_index])
               for a in record.expression(parsed) if a.assigned and a.param_index in visible]
        lines.append("Exp/FLUX: " + ("; ".join(exp) if exp else "none"))
    return lines + _flux_text(rec.body, parsed)


# ---- running ---------------------------------------------------------------------------------------------
@contextmanager
def _sigint(cancel: threading.Event) -> Iterator[None]:
    """First Ctrl-C: stop after the current record's read-back. Second: stop at once (KeyboardInterrupt)."""
    if threading.current_thread() is not threading.main_thread():
        yield
        return

    def handler(signum: int, frame: Any) -> None:
        if cancel.is_set():
            raise KeyboardInterrupt
        cancel.set()
        print("Stopping after the current record… (Ctrl-C again to stop at once)", file=sys.stderr, flush=True)

    old = signal.signal(signal.SIGINT, handler)
    try:
        yield
    finally:
        signal.signal(signal.SIGINT, old)


def _models() -> Models:
    models = Models.load(default_learned_path(), old_learned_path())
    for d in models.dropped:
        print(f"warning: learned models: dropped {d}", file=sys.stderr)
    return models


def _interrupted(opts: ops.Opts) -> str:
    if opts.backup_path is None:  # no write starts before its safety backup is stored
        return "Interrupted. Nothing was written."
    return ("Interrupted. If a write was in progress, check that slot with `sweetspot hxone show N`.\n"
            f"Safety backup: {opts.backup_path}")


def _put_back(session: HxSession, res: ops.JobResult) -> str:
    """The command that undoes a job that failed after a write was sent: every record it changed, or may have, and
    the flags the restore will ask for."""
    changed = {*res.written, res.slot}
    slots = sorted(s for s in changed if isinstance(s, int))
    runs: list[list[int]] = []
    for s in slots:
        if runs and s == runs[-1][-1] + 1:
            runs[-1].append(s)
        else:
            runs.append([s])
    argv = ["sweetspot", "hxone", "restore", str(res.backup_path)]
    if session.port is not None:
        argv += ["--port", session.port]
    if ops.GLOBALS in changed:
        argv.append("--globals")
    if session.state.current is None or session.state.current in slots:
        argv.append(FLAGS["discard_pedal_edits"])
    if session.firmware != ops.TESTED_FIRMWARE:
        argv.append(FLAGS["allow_untested"])
    argv += ["--slots", ",".join(f"{r[0]}-{r[-1]}" if len(r) > 1 else str(r[0]) for r in runs) or "none"]
    return shlex.join(argv)


def _report(session: HxSession, res: ops.JobResult, out: TextIO) -> int:
    for slot, why in res.skipped:
        print(f"skipped {ops.num(slot)}: {why}", file=sys.stderr)
    if res.needs:
        print(f"{res.message} Re-run with {FLAGS[res.needs]}.", file=sys.stderr)
        return 2
    message = f"{res.message} {res.not_reloaded}" if res.not_reloaded else res.message
    if res.code == 5:
        print(message, file=sys.stderr)
        print(f"Safety backup: {res.backup_path}", file=sys.stderr)
        print(f"To put it back: {_put_back(session, res)}", file=sys.stderr)
        return 5
    if res.code != 0:
        print(res.message, file=sys.stderr)
        return res.code
    print(message, file=out)
    if res.backup_path is not None:
        print(f"Safety backup: {res.backup_path}", file=out)
    return 130 if res.cancelled else 0


def _readable(res: ops.JobResult) -> bool:
    """Whether to read the preset again and show it: written, and the session wasn't spent by a failed reload (R35)."""
    return res.code == 0 and res.not_reloaded is None


def _read_again(session: HxSession, n: int) -> bytes | None:
    """The preset just written and checked, to show it. A failure here doesn't undo that: it is told, no more."""
    try:
        return session.read_record(n).body
    except HxError as e:
        print(f"Preset {n:03d} is written and checked, but it couldn't be read again to show it: {e}", file=sys.stderr)
        return None


def _opts(args: argparse.Namespace) -> ops.Opts:
    return ops.Opts(allow_untested=args.allow_untested_firmware, discard_pedal_edits=args.discard_pedal_edits,
                    globals_from_file=args.globals_from_file, overwrite=args.overwrite)


def _offline(args: argparse.Namespace, out: TextIO) -> int | None:
    """Commands that don't open the pedal. None: not one of them."""
    cmd = args.hx_cmd
    if cmd == "exp":
        if not Models.load().verified.get("expression"):
            raise Exit(2, "Expression is not verified on a pedal yet (design spike S2).")
        if args.off and (args.exp_min is not None or args.exp_max is not None):
            raise Exit(2, "--off takes no --min or --max")
        if not args.off and args.exp_min is None and args.exp_max is None:
            raise Exit(2, "give --min and/or --max to assign, or --off to unassign")
        return None
    if cmd == "flux":
        _flux_changes(args)  # a refused value never opens the pedal
        return None
    if cmd == "model":
        if not Models.load().verified.get("model_change"):
            raise Exit(2, "Model change is not verified on a pedal yet (design spike S1).")
        return None
    if cmd == "export":
        try:
            b = safety.read(Path(args.backup))
        except safety.BackupError as e:
            raise Exit(2, str(e)) from None
        if b.meta["kind"] == "safety":
            raise Exit(2, f"{args.backup} is a safety backup of {len(b.slots)} preset(s), not a full backup; "
                          "restore from it with `sweetspot hxone restore`.")
        dest = Path(args.file)
        if dest.exists():
            raise Exit(2, f"{dest} already exists; choose another file name.")
        dest.write_bytes((Path(args.backup) / safety.HX1B_NAME).read_bytes())
        print(f"Exported {args.backup} to {dest}", file=out)
        return 0
    if cmd == "import":
        try:
            data = Path(args.file).read_bytes()
        except OSError as e:
            raise Exit(2, f"cannot read {args.file}: {e.strerror}") from None
        try:
            ref = ops.import_file(data, Path(args.backup_dir), _models())
        except Hx1bError as e:
            raise Exit(4, f"Not imported: {e}.") from None
        for k, why in ref.invalid.items():
            print(f"warning: record {k} didn't pass Sweetspot's checks ({why}); it can't be restored", file=sys.stderr)
        print(f"Imported {args.file} to {ref.path} (from file)", file=out)
        return 0
    if cmd == "learn":
        return _learn(args, out)
    if cmd == "models":
        models = _models()
        if args.action == "export":
            Path(args.file).write_text(json.dumps(models.export(), indent=1) + "\n", encoding="utf-8")
            print(f"Exported {len(models.learned())} learned pair(s) to {args.file}", file=out)
            return 0
        try:
            doc = json.loads(Path(args.file).read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
            raise Exit(2, f"cannot read {args.file}: {e}") from None
        dropped = models.import_(doc)
        for d in dropped:
            print(f"warning: dropped {d}", file=sys.stderr)
        print(f"Imported learned pairs; {len(models.learned())} learned in all.", file=out)
        return 0
    return None


def _stored_bodies(root: Path) -> Iterator[bytes]:
    """Preset bodies in the C5 backups under ``root``, newest first."""
    if not root.is_dir():
        return
    folders = sorted((p for p in root.iterdir() if p.is_dir() and p.name.startswith("hxone-")),
                     key=lambda p: p.name.rsplit("-", 2)[-2:], reverse=True)
    for folder in folders:
        try:
            b = safety.read(folder)
        except safety.BackupError:
            continue
        yield from b.slots.values()


def _learn(args: argparse.Namespace, out: TextIO) -> int:
    models = _models()
    pair = (args.id16, args.id20)
    body = next((b for b in _stored_bodies(Path(args.backup_dir)) if record.parse(b).pair == pair), None)
    if body is None:
        raise Exit(2, f"Read a preset that uses this model first (no backup in {args.backup_dir} has id "
                      f"{pair_key(pair)}; run `sweetspot hxone backup`).")
    try:
        variant = models.name_pair(pair, args.model, body)
    except ModelsError as e:
        raise Exit(2, f"Not learned: {e}.") from None
    kind = f" ({variant.variant})" if variant.variant else ""
    print(f"Learned {pair_key(pair)} = {variant.model}{kind}", file=out)
    return 0


def _pedal(args: argparse.Namespace, session: HxSession, opts: ops.Opts, out: TextIO) -> int:
    cmd = args.hx_cmd
    models = session.models
    assert isinstance(models, Models)
    root = Path(args.backup_dir)
    if cmd == "info":
        ident = session.identity
        assert ident is not None
        note = "" if ident.tested else "  (untested with Sweetspot: reads only, unless --allow-untested-firmware)"
        print(f"HX One  Firmware: {ident.display} ({session.firmware or 'no image info'}){note}", file=out)
        cur = session.query_state().current  # fresh: the owner may have changed preset on the pedal (spec AC4)
        if cur is not None:
            print(f"Current preset: {cur:03d} {record.display_name(session.read_name(cur))}", file=out)
        flag = {None: "unknown (the HX One doesn't report it)", True: "yes", False: "no"}
        print(f"Unsaved edits on the pedal: {flag[session.state.unsaved]}", file=out)
        return 0
    if cmd == "list":
        for n in range(128):
            if opts.cancel.is_set():
                return 130
            mark = "*" if n == session.state.current else " "
            print(f"{mark}{n:03d}  {record.display_name(session.read_name(n))}", file=out)
        return 0
    if cmd == "backup":
        try:
            ref = ops.backup(session, Path(args.dir) if args.dir else root, opts.cancel)
        except ops.Cancelled as e:
            print(str(e), file=sys.stderr)
            return 130
        for k, why in ref.invalid.items():
            print(f"warning: record {k} didn't pass Sweetspot's checks ({why}); stored, marked invalid",
                  file=sys.stderr)
        print(f"Backed up 128 presets and the settings to {ref.path}", file=out)
        return 0
    if cmd == "select":
        ops.select(session, args.n)
        print(f"Selected {args.n:03d} {record.display_name(session.read_name(args.n))}", file=out)
        return 0
    if cmd == "show":
        for line in show_text(args.n, ops.read(session, args.n), models):
            print(line, file=out)
        return 0
    if cmd == "restore":
        slots = None if (args.all or args.slots is None) else args.slots
        return _report(session, ops.restore(session, Path(args.backup), opts, root, slots=slots, globals_=args.globals,
                                   to=args.to), out)
    if cmd == "copy":
        return _report(session, ops.copy(session, args.a, args.b, opts, root), out)
    if cmd == "swap":
        return _report(session, ops.swap(session, args.a, args.b, opts, root), out)
    if cmd == "exp":
        return _exp(args, session, models, opts, root, out)
    if cmd == "flux":
        return _flux(args, session, models, opts, root, out)
    if cmd == "model":
        return _model(args, session, models, opts, root, out)
    if cmd in ("set", "rename"):
        base = _editable(session, args.n)
        if cmd == "rename":
            return _report(session, ops.rename(session, args.n, args.name, base, opts, root), out)
        variant = _known_variant(base, models)
        changes: dict[int, float | int] = {}
        for item in args.changes:
            name, sep, text = item.partition("=")
            if not sep:
                raise Exit(2, f"{item!r}: write PARAM=VALUE")
            i = _find_param(variant, name.strip(), models)
            try:
                changes[i] = parse(text, variant.params[i], require_unit=True, name=shown_names(variant, models)[i])
            except ValueError as e:
                raise Exit(2, str(e)) from None
        return _report(session, ops.edit(session, args.n, changes, base, opts, root), out)
    raise Exit(2, f"unknown command {cmd}")


def _editable(session: HxSession, n: int) -> bytes:
    """Preset n's body, to edit; refused if it didn't pass the checks."""
    base = ops.read(session, n)
    if base.problems:
        raise Exit(4, f"Preset {n:03d} didn't pass Sweetspot's checks ({'; '.join(base.problems)}); it can't be saved.")
    return base.body


def _known_variant(body: bytes, models: Models) -> Variant:
    """The body's model; refused if Sweetspot has no data for it."""
    parsed = record.parse(body)
    variant = models.variant_for(parsed.pair)
    if variant is None or variant.types != tuple(k for k, _ in parsed.entries):
        raise Exit(2, f"Model not in Sweetspot's data (id {pair_key(parsed.pair)}): its parameters are "
                      "read-only. Name it with `sweetspot hxone learn`.")
    return variant


def _flux_changes(args: argparse.Namespace) -> dict[str, int]:
    """The settings the ``flux`` options change (``record.FLUX_FIELDS``)."""
    changes: dict[str, int] = {}
    try:
        for side in ("on", "off"):
            time, curve = getattr(args, f"{side}_time"), getattr(args, f"{side}_curve")
            if time is not None:
                changes.update(parse_flux_time(time, side))
            if curve is not None:
                changes[f"{side}_curve"] = int(parse(curve, FLUX_PARAMS[f"{side}_curve"]))
    except ValueError as e:
        raise Exit(2, str(e)) from None
    if not changes:
        raise Exit(2, "give --on-time, --on-curve, --off-time and/or --off-curve")
    return changes


def _flux(args: argparse.Namespace, session: HxSession, models: Models, opts: ops.Opts, root: Path,
          out: TextIO) -> int:
    """``flux N --on-time T --on-curve C --off-time T --off-curve C`` (docs/hxone-ui U12). What isn't given
    is kept, and so is the stored time in the other unit."""
    base = _editable(session, args.n)
    _known_variant(base, models)
    res = ops.edit(session, args.n, {}, base, opts, root, flux=_flux_changes(args))
    code = _report(session, res, out)
    if _readable(res) and (body := _read_again(session, args.n)) is not None:
        for line in flux_lines(record.flux(body)):
            print(line, file=out)
    return code


def _exp(args: argparse.Namespace, session: HxSession, models: Models, opts: ops.Opts, root: Path,
         out: TextIO) -> int:
    """``exp N PARAM --min A --max B`` / ``--off`` (spec AC17). A bound not given keeps the stored one."""
    base = _editable(session, args.n)
    variant = _known_variant(base, models)
    i = _find_param(variant, args.param.strip(), models)
    p, shown = variant.params[i], shown_names(variant, models)[i]
    if p.type == record.BOOL:
        raise Exit(2, f"{shown} is a switch; only number parameters can be assigned to Expression/FLUX here.")
    if args.off:
        change: ops.Exp = (False, None, None)
    else:
        try:
            lo = None if args.exp_min is None else parse(args.exp_min, p, require_unit=True, name=shown)
            hi = None if args.exp_max is None else parse(args.exp_max, p, require_unit=True, name=shown)
        except ValueError as e:
            raise Exit(2, str(e)) from None
        change = (True, lo, hi)
    res = ops.set_expression(session, args.n, {i: change}, base, opts, root)
    code = _report(session, res, out)
    if _readable(res) and (body := _read_again(session, args.n)) is not None:
        after = record.expression(body)[i]
        print(f"Exp/FLUX: {exp_text(p, after.min, after.max, shown)}" if after.assigned
              else f"Exp/FLUX: {shown} unassigned", file=out)
    return code


def _model(args: argparse.Namespace, session: HxSession, models: Models, opts: ops.Opts, root: Path,
           out: TextIO) -> int:
    """``model N MODEL`` (spec AC15): the model's defaults, the name kept. Only models with metadata and a pair."""
    wanted = args.model.strip()
    name = next((m for m in models.names if m.casefold() == wanted.casefold()), wanted)
    if models.pair_of(name) is None:
        why = "has no metadata" if name not in models.names else "has no known id pair (read a preset that uses it)"
        raise Exit(2, f"Model {wanted!r} {why}; it can't be chosen.")
    base = _editable(session, args.n)
    res = ops.change_model(session, args.n, name, base, opts, root)
    code = _report(session, res, out)
    if _readable(res) and (body := _read_again(session, args.n)) is not None:
        variant = models.variant_for(record.parse(body).pair)
        assert variant is not None
        print(f"Model: {variant.model}, its {sum(not p.hidden for p in variant.params)} parameters at their defaults, the FLUX settings too; name kept.", file=out)
    return code


def run(args: argparse.Namespace, wire_factory: WireFactory | None = None, out: TextIO | None = None) -> int:
    """Run one ``sweetspot hxone`` command; returns the exit code."""
    out = out or sys.stdout
    opts = _opts(args)
    try:
        done = _offline(args, out)
        if done is not None:
            return done
        models = _models()
        with _sigint(opts.cancel), (wire_factory or default_wire)(getattr(args, "port", None)) as wire:
            session = HxSession(wire, models=models)
            session.port = getattr(args, "port", None)
            session.connect()
            return _pedal(args, session, opts, out)
    except Exit as e:
        if e.message:
            print(e.message, file=sys.stderr)
        return e.code
    except guard.UnsafeMessage as e:  # before ValueError, which it subclasses
        print(f"{datetime.now().isoformat(timespec='seconds')} internal error (please report): refused unsafe "
              f"message: {e}", file=sys.stderr)
        return 70
    except (ops.UsageError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    except (DeviceNotFound, PedalBusy, NotHxOne) as e:
        print(f"error: {e}", file=sys.stderr)
        return 3
    except (HxError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 4
    except KeyboardInterrupt:
        print(_interrupted(opts), file=sys.stderr)
        return 130
