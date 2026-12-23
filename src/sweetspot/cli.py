"""Sweetspot command line (design: Experience)."""

from __future__ import annotations

import argparse
import sys
from collections.abc import Callable
from pathlib import Path

from . import codec, ops
from .device import DeviceNotFound, Pedal, PedalBusy, ProtocolError
from .events import describe
from .guard import UnsafeMessage
from .hxone import cli as hxone_cli
from .patch import Patch, PatchError

AUTOSAVE_NOTE = "note: if the pedal's AUTO SAVE is on, this change is stored in the patch."


class Exit(Exception):
    def __init__(self, code: int, message: str = ""):
        super().__init__(message)
        self.code, self.message = code, message


def fmt_patch(p: Patch, header: str) -> str:
    lines = [f"{header}{p.name}   Tempo: {p.tempo}"]
    for e in p.effects:
        vals = " ".join(f"{n}={label}" for n, _, label in e.values() if not n.startswith("Hidden"))
        lines.append(f"[{e.index + 1}] {'ON ' if e.enabled else 'OFF'} {e.name:<10} {vals}")
    return "\n".join(lines)


def _load_file(path: str) -> Patch:
    try:
        return Patch(Path(path).read_bytes())
    except OSError as e:
        raise Exit(2, f"cannot read {path}: {e.strerror}") from None


def _need_yes(args, what: str) -> None:
    if not args.yes:
        raise Exit(2, f"{what}. Re-run with --yes.")


def _report(res, out) -> int:
    """Print a write result. Output errors (e.g. a closed pipe) must not change the exit code:
    the code says what happened to the pedal."""
    try:
        for w in res.warnings:
            print(f"warning: {w}", file=sys.stderr)
        print(res.message, file=out if res.code == 0 else sys.stderr)
    except (OSError, UnicodeEncodeError):  # e.g. a non-UTF-8 terminal and an odd patch name
        pass
    return res.code


def _fx(pedal, slot: int):
    patch = Patch(pedal.current_patch())
    if not 1 <= slot <= len(patch.effects):
        raise Exit(2, f"effect slot must be 1-{len(patch.effects)} for this patch")
    return patch.effects[slot - 1]


def run(args, pedal_factory: Callable[..., Pedal], out) -> int:
    cmd = args.cmd
    if cmd == "show":
        print(fmt_patch(_load_file(args.file), ""), file=out)
        return 0
    if cmd == "ui":
        return _run_ui(args, pedal_factory, out)

    with pedal_factory(port=args.port) as pedal:
        if cmd == "info":
            i, n = pedal.identity(), pedal.info()
            print(f"Model: {i.model}  Firmware: {i.firmware}  Patches: {n.patches} "
                  f"({n.per_bank} per bank)  Patch size: {n.patch_size} B", file=out)
        elif cmd == "current":
            slot = pedal.location()
            bank, prog = divmod(slot, 10)
            print(fmt_patch(Patch(pedal.current_patch()), f"Patch {ops.num(slot)} (bank {bank}, program {prog}): "),
                  file=out)
        elif cmd == "list":
            for s in range(ops.SLOTS):
                print(f"{ops.num(s)}  {Patch(pedal.read_slot(s)).name}", file=out)
        elif cmd == "backup":
            m = ops.backup(pedal, Path(args.dir))
            print(f"Backed up {len(m['slots'])} slots to {args.dir}", file=out)
        elif cmd == "select":
            if not 1 <= args.n <= ops.SLOTS:
                raise Exit(2, "patch number must be 01-100, as on the pedal's screen")
            args.n -= 1  # the pedal shows 01-100; slots are 0-99 internally
            pedal.select(args.n)
            print(f"Selected {ops.num(args.n)}: {Patch(pedal.read_slot(args.n)).name}", file=out)
        elif cmd == "effect":
            fx = _fx(pedal, args.slot)
            print(AUTOSAVE_NOTE, file=sys.stderr)
            pedal.set_param(fx.index, 0, 1 if args.state == "on" else 0)
            print(f"Slot {args.slot} {fx.name}: {args.state.upper()}", file=out)
        elif cmd == "param":
            fx = _fx(pedal, args.slot)
            defs = fx.definition.params
            names = ", ".join(p.name for p in defs)
            if args.param.isdigit():
                idx = int(args.param) - 1
                if not 0 <= idx < len(defs):
                    raise Exit(2, f"{fx.name} has parameters 1-{len(defs)}: {names}")
            else:
                matches = [i for i, p in enumerate(defs) if p.name.lower() == args.param.lower()]
                if not matches:
                    raise Exit(2, f"{fx.name} has no parameter {args.param!r}. Valid: {names}")
                idx = matches[0]
            pdef = defs[idx]
            try:
                value = pdef.parse(args.value)
            except ValueError as e:
                raise Exit(2, str(e)) from None
            if not 0 <= value <= pdef.max:
                raise Exit(2, f"{pdef.name} must be 0..{pdef.max}")
            print(AUTOSAVE_NOTE, file=sys.stderr)
            pedal.set_param(fx.index, idx + 2, value)
            print(f"Slot {args.slot} {fx.name} {pdef.name} = {pdef.label(value)}", file=out)
        elif cmd == "tempo":
            if not 40 <= args.bpm <= 250:
                raise Exit(2, "tempo must be 40-250 BPM")
            print(AUTOSAVE_NOTE, file=sys.stderr)
            pedal.set_tempo(args.bpm)
            print(f"Tempo = {args.bpm}", file=out)
        elif cmd == "tuner":
            pedal.tuner(args.state == "on")
            print(f"Tuner {args.state}", file=out)
        elif cmd == "monitor":
            pedal.edit_mode()
            cache: dict[str, Patch | None] = {"p": None}

            def current():
                if cache["p"] is None:
                    cache["p"] = Patch(pedal.current_patch())
                return cache["p"]

            slot_names = [Patch(pedal.read_slot(s)).name for s in range(ops.SLOTS)]  # before listening
            print("Listening (Ctrl-C to stop)…", file=out, flush=True)
            try:
                for raw in pedal.events():
                    if raw[:7] in (b"\xf0\x52\x00\x6e\x64\x26\x00",) or raw[0] == 0xC0 \
                            or raw[4:7] == b"\x64\x12\x01":
                        cache["p"] = None  # patch changed: re-read lazily
                    try:
                        line = describe(raw, current, lambda s: slot_names[s])
                        if line.startswith("stored slot"):  # auto-save: refresh that name
                            stored = codec.parse_patch_dump(raw)  # its slot, not the displayed number
                            if stored.slot is not None:
                                slot_names[stored.slot] = Patch(stored.data).name
                    except (ProtocolError, ValueError, IndexError, PatchError) as e:
                        line = f"raw {raw.hex(' ')}  (not decoded: {e})"  # keep monitoring
                    print(line, file=out, flush=True)
            except KeyboardInterrupt:
                return 0
        elif cmd in ("write", "rename", "restore"):
            fw = args.allow_untested_firmware
            if cmd == "restore":
                rp = ops.prepare_restore(pedal, Path(args.dir), fw)  # same decisions as --yes (incl. key)
                if not rp.plan and not rp.skipped:
                    print("Nothing to restore: every slot already matches the backup.", file=out)
                    return 0
                if not rp.plan:
                    s0 = rp.skipped[0][0]
                    raise Exit(2, f"Only slot {ops.num(s0)} differs, and it is the patch selected on the "
                                  f"pedal; nothing was written. Switch to another patch (e.g. `sweetspot select "
                                  f"{ops.num((s0 + 1) % ops.SLOTS)}`), wait 5 s for AUTO SAVE, then run restore again.")
                ops.backup_ready(Path(args.backup_dir))
                listing = ", ".join(f'{ops.num(s)} "{a}"→"{b}"' for s, a, b in rp.plan)
                note = "".join(f"; slot {ops.num(s)} differs but is the selected patch, so it will be skipped"
                               for s, _, _ in rp.skipped)
                origin = "" if rp.trusted else f" (backup {rp.why_untrusted}: patches were fully checked)"
                _need_yes(args, f"Would restore {len(rp.plan)} slot{'s' if len(rp.plan) != 1 else ''}: {listing or 'none'}{note}{origin}")
                res = ops.restore(pedal, Path(args.dir), Path(args.backup_dir), allow_untested_firmware=fw,
                                  backup_dir_arg=args.backup_dir, log=lambda m: print(m, file=sys.stderr))
                # a stopped restore embeds the failing slot's message in res.message: don't print it twice
                shown = res.results[:-1] if res.message.startswith("Stopped") else res.results
                for r in shown:
                    _report(r, out)
                return _report(ops.WriteResult(res.code, res.message, None, res.warnings), out)
            if not 1 <= args.slot <= ops.SLOTS:
                raise Exit(2, "patch number must be 01-100, as on the pedal's screen")
            args.slot -= 1  # the pedal shows 01-100; slots are 0-99 internally
            unreadable = getattr(args, "overwrite_unreadable", False)
            unknown = getattr(args, "allow_unknown_effects", False)
            if cmd == "write":
                new = _load_file(args.file)
                plan = ops.prepare_write(pedal, args.slot, data=new.raw, source_path=Path(args.file),
                                         backup_root=Path(args.backup_dir), allow_untested_firmware=fw,
                                         allow_unknown_effects=unknown, overwrite_unreadable=unreadable)
            else:
                plan = ops.prepare_write(pedal, args.slot, rename_to=args.name,
                                         backup_root=Path(args.backup_dir), allow_untested_firmware=fw)
            if plan.noop:
                print(plan.message, file=out)
                return 0
            _need_yes(args, plan.message)
            return _report(ops.run_plan(pedal, plan, Path(args.backup_dir), allow_untested_firmware=fw,
                                        log=lambda m: print(m, file=sys.stderr)), out)
    return 0


def _run_ui(args, pedal_factory: Callable[..., Pedal], out) -> int:
    """Serve the browser app until Ctrl-C (docs/web/design.md)."""
    import asyncio
    import webbrowser

    from .web.server import run_app
    from .web.worker import PedalWorker

    worker = PedalWorker(lambda port=None: pedal_factory(port=port), Path(args.backup_dir),
                         port=args.port, allow_untested_firmware=args.allow_untested_firmware)

    def ready(app) -> None:
        print(f"Sweetspot is running at {app.url()}\n"
              "Keep this terminal open; press Ctrl-C to stop.", file=out, flush=True)
        if not args.no_browser:
            webbrowser.open(app.url())

    try:
        asyncio.run(run_app(worker, port=args.port_number, on_ready=ready))
    except KeyboardInterrupt:
        pass
    except OSError as e:
        worker.stop()
        worker.join()
        raise Exit(2, f"Could not start the server: {e}. Omit --port-number to pick a free port.") from None
    finally:
        if worker.busy_with in ("run_write", "run_restore"):
            print("A write to the pedal is finishing; please wait.", file=sys.stderr, flush=True)
        worker.stop()
        while True:
            try:
                worker.join()
                break
            except KeyboardInterrupt:
                print("A write to the pedal is finishing; please wait.", file=sys.stderr, flush=True)
    print("Sweetspot stopped; the pedal is free.", file=out)
    return 0


def parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="sweetspot", description="Inspect, control and configure a Zoom MS-50G+.")
    ap.add_argument("--port", help="MIDI port name (default: first 'ZOOM MS Plus' port)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("info", help="model, firmware, patch count")
    sub.add_parser("current", help="decode the patch being played")
    sub.add_parser("list", help="list all 100 patch names")
    sp = sub.add_parser("show", help="decode a .bin patch file (offline)")
    sp.add_argument("file")
    sp = sub.add_parser("backup", help="save all patches + manifest to a new directory")
    sp.add_argument("dir")
    sp = sub.add_parser("select", help="switch to patch N (01-100, as on the pedal's screen)")
    sp.add_argument("n", type=int)
    sp = sub.add_parser("effect", help="turn an effect slot on/off (live)")
    sp.add_argument("slot", type=int, help="1-6")
    sp.add_argument("state", choices=["on", "off"])
    sp = sub.add_parser("param", help="set an effect parameter (live)")
    sp.add_argument("slot", type=int, help="1-6")
    sp.add_argument("param", help="parameter name or 1-based index")
    sp.add_argument("value", help="number or value label")
    sp = sub.add_parser("tempo", help="set tempo (live)")
    sp.add_argument("bpm", type=int)
    sp = sub.add_parser("tuner", help="open/close the tuner")
    sp.add_argument("state", choices=["on", "off"])
    sub.add_parser("monitor", help="print changes made on the pedal until Ctrl-C")
    hxone_cli.add_parser(sub)
    sp = sub.add_parser("ui", help="open the browser app (local only) until Ctrl-C")
    sp.add_argument("--port-number", type=int, default=0, help="HTTP port on 127.0.0.1 (default: any free)")
    sp.add_argument("--backup-dir", default="backups", help="where backups go (default: ./backups)")
    sp.add_argument("--no-browser", action="store_true", help="only print the link")
    sp.add_argument("--allow-untested-firmware", action="store_true")
    for name, extra in (("write", ("file", "slot")), ("rename", ("slot", "name")), ("restore", ("dir",))):
        sp = sub.add_parser(name, help={"write": "write a .bin patch to a slot (flash)",
                                        "rename": "rename a stored patch (flash)",
                                        "restore": "write back slots that differ from a backup (flash)"}[name])
        for a in extra:
            sp.add_argument(a, type=int if a == "slot" else str,
                            help="patch number 01-100, as on the pedal's screen" if a == "slot" else None)
        sp.add_argument("--yes", action="store_true", help="actually write (otherwise dry run)")
        sp.add_argument("--backup-dir", default="backups", help="where pre-write backups go")
        sp.add_argument("--allow-untested-firmware", action="store_true")
        if name == "write":
            sp.add_argument("--allow-unknown-effects", action="store_true",
                            help="allow a patch whose effect IDs aren't in the effect map")
        if name == "write":
            sp.add_argument("--overwrite-unreadable", action="store_true",
                            help="write even if the slot can't be read (no backup is possible)")
    return ap


def main(argv: list[str] | None = None, pedal_factory: Callable[..., Pedal] = Pedal, out=None,
         hx_wire: hxone_cli.WireFactory | None = None) -> int:
    out = out or sys.stdout
    args = parser().parse_args(argv)
    if args.cmd == "hxone":  # the HX One has its own commands, errors and exit codes (docs/hxone C8)
        return hxone_cli.run(args, hx_wire, out)
    try:
        return run(args, pedal_factory, out)
    except Exit as e:
        if e.message:
            print(e.message, file=sys.stderr)
        return e.code
    except (ops.UsageError, PatchError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    except (DeviceNotFound, PedalBusy) as e:
        print(f"error: {e}", file=sys.stderr)
        return 3
    except (ProtocolError, ops.OpError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 4
    except KeyboardInterrupt:
        print("Interrupted. If a write was in progress, check that slot with `sweetspot list`; "
              "its backup path was printed above.", file=sys.stderr)
        return 130
    except OSError as e:
        print(f"error: {e}", file=sys.stderr)
        return 4
    except UnsafeMessage as e:
        print(f"internal error (please report): refused unsafe message: {e}", file=sys.stderr)
        return 70


if __name__ == "__main__":
    sys.exit(main())
