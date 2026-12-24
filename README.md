# Sweetspot MIDI

**Use it now: [sweetspotmidi.com](https://sweetspotmidi.com).** Nothing to install, no account.

Edit, back up and control the sounds of your guitar pedals over USB, without their makers' software: on a website that talks to the pedal from your browser, or from the command line.

| Pedal | Tested with firmware | What you can do |
|---|---|---|
| **Zoom MS-50G+** | 1.10 and 1.40 | play, edit, create, copy, rename and erase patches; pedal settings; backups |
| **Line 6 HX One** | 3.83 | browse, edit, copy, swap and load presets; change models; Expression and FLUX; backups and `.hx1b` files |

**The website works in** Firefox and Chrome on a computer, and in Chrome on Android. It can't work on an iPhone or iPad, in Safari, or in Firefox for Android: they have no Web MIDI. Used with real pedals so far on Linux and on an Android phone; Windows and macOS haven't been tried.

> **Writing to a pedal is at your own risk.** Sweetspot backs up what it replaces and checks what it wrote, but the protocols aren't published by the makers: they were worked out from recorded messages and checked on one pedal of each kind. Take a full backup first.
>
> This is an independent project. It isn't made, approved or supported by Zoom, Line 6 or Yamaha.

| | MS-50G+ | HX One |
|---|---|---|
| **Website** | yes | yes |
| **Command line** | `sweetspot …` | `sweetspot hxone …` |
| **Local app** (`sweetspot ui`) | yes | no |
| **Python library** | `sweetspot` | internal (`sweetspot.hxone`) |

Licence: [GPL-3.0-or-later](LICENSE). Want to help? [CONTRIBUTING.md](CONTRIBUTING.md). Found a security problem? [SECURITY.md](SECURITY.md).

## Website

Open [sweetspotmidi.com](https://sweetspotmidi.com), or start it on your own computer, with nothing to install but Python 3:

```sh
tools/build_web.sh --no-check
python3 -m http.server --directory web --bind 127.0.0.1 8000
```

and open http://localhost:8000, or http://localhost:8000/app.html for the editor itself. (Opening `app.html` as a file doesn't work.) To put it on a server, see [Hosting the website](docs/architecture.md#hosting-the-website); other devices need `https://`.

1. Connect the pedal by USB. Close other programs that use it.
2. Press **Connect my pedal**, then **Allow MIDI and connect**. Firefox asks you to install a small permission add-on for the site.
3. With both pedals connected, pick one. **Switch to …** at the top changes pedal.

**Help** at the top of the page has a guide for each pedal and what to do when something goes wrong.

For the MS-50G+ it does what the local app does (below), with effects grouped by kind. For the HX One you can:

- browse the 128 presets by kind or number, search them, and load one on the pedal (loading drops unsaved changes made on the pedal, without asking);
- change parameters, name, effect model, Expression/FLUX range and FLUX ramps, then save;
- copy, swap, back up and restore presets, and export or import `.hx1b` files (the Librarian's format);
- use the live controls: ON, bypass, FLUX, expression, tuner and tap tempo.

**Backups, favourites and set lists live in that browser**, on that computer, and a browser can clear its data. A full backup also goes to your downloads as a file. **Download everything**, in Backups, puts all of it in a zip, for both pedals, and Import… reads it back in any browser. Use one program per pedal at a time.

## Install the command line and the local app

You need [uv](https://docs.astral.sh/uv/), which brings the right Python with it. On Linux it may have to compile the MIDI library: `sudo apt install build-essential libasound2-dev` on Debian and Ubuntu.

```sh
uv sync
uv run sweetspot info
# Model: MS-50G+  Firmware: 1.40  Patches: 100 (10 per bank)  Patch size: 848 B
```

Connect the pedal with a USB **data** cable. `amidi -l` should list `ZOOM MS Plus Series` or `HX One`. Close any other app that is using the pedal's MIDI port.

## Local app (MS-50G+)

```sh
uv run sweetspot ui
```

It starts a small server on `127.0.0.1` and opens your default browser on it. From there you can:

- play patches and see the whole library;
- turn knobs and switch effects on and off live;
- change the tempo and use the tuner;
- rename a patch, load a `.bin` file into a slot, take a full backup, or restore one;
- edit a patch: add, change, delete and reorder effects and set their values, then save (Edit patch); create a New patch in an Empty slot, Copy a patch to another slot, or Erase one.

Saving, loading, renaming, erasing and restoring take a backup first and are read back to check them. **Turning a knob, switching an effect or changing the tempo doesn't:** with the pedal's AUTO SAVE on (it is by default), the pedal stores that change by itself within seconds. Turn AUTO SAVE off to try things out.

**Pedal settings** (AUTO SAVE, tuner, contrast and others) can be changed too, on firmware 1.40. They aren't part of a backup.

Press Ctrl-C in the terminal to stop the app. While it runs, the app holds the pedal, so other `sweetspot` commands report it as busy.

| Option | Meaning |
|---|---|
| `--no-browser` | print the link instead of opening a browser (the link works once; reloading keeps the session) |
| `--backup-dir DIR` | where backups go (default `backups`) |
| `--port-number N` | the local web port (default: any free port) |
| `sweetspot --port NAME ui` | the MIDI port, if the pedal isn't found by name; the not-found screen lists the names it sees |

Linux is tested with the real pedal. Windows and macOS use the same code (Python 3.12) but haven't been tried on a real pedal yet.

## Commands: MS-50G+

Patch numbers are `01`–`100`, as on the pedal's screen. Effect `SLOT` is `1`–`6`, left to right as on the pedal. Internally, and in backup file names (`slot-00.bin` … `slot-99.bin`), patches are numbered 0–99, so `slot-85.bin` holds the pedal's patch 86.

### Inspect (reads only)
| Command | What it does |
|---|---|
| `sweetspot info` | Model, firmware, patch count |
| `sweetspot current` | Decodes the patch being played: effects, on/off, named parameter values, tempo |
| `sweetspot list` | All 100 patch names (about 0.7 s) |
| `sweetspot show FILE.bin` | Decodes a saved patch file, offline |
| `sweetspot backup DIR` | Saves all 100 patches plus `manifest.json` (with checksums) to a **new** directory |
| `sweetspot monitor` | Prints a line for each knob, footswitch and patch change made on the pedal (Ctrl-C to stop) |

### Control (live)
| Command | Example |
|---|---|
| `sweetspot select N` | `sweetspot select 37` |
| `sweetspot effect SLOT on\|off` | `sweetspot effect 2 off` |
| `sweetspot param SLOT NAME\|INDEX VALUE` | `sweetspot param 1 Gain 70`, `sweetspot param 3 Mode FAST` |
| `sweetspot tempo BPM` | `sweetspot tempo 132` (40–250) |
| `sweetspot tuner on\|off` | |

Parameter values are **what the pedal displays**. For example, Delay `Time 500` means the 500 ms shown on the screen.

> **AUTO SAVE warning:** the pedal's AUTO SAVE setting is **on by default**. With it on, the pedal stores live changes (`effect`, `param`, `tempo`) into the patch within a few seconds. Turn AUTO SAVE off on the pedal (MENU → AUTO SAVE) if you want live changes to be temporary.

### Configure (writes the pedal's memory)
| Command | What it does |
|---|---|
| `sweetspot write FILE.bin SLOT --yes` | Puts a patch file into a slot |
| `sweetspot rename SLOT "NAME" --yes` | Renames a stored patch (up to 28 characters: `A–Z a–z 0–9`, space, `! % & ' + , - . = _`) |
| `sweetspot restore DIR --yes` | Writes back every slot that differs from a backup |

Without `--yes`, each of these is a **dry run**. It prints what would be overwritten and exits 2. With `--yes`, every write:
1. Saves the slot's current contents to a new `backups/<timestamp>-<pid>/slot-NN.bin` (printed **before** writing).
2. Uploads the patch.
3. Reads the slot back and compares it.

| Exit | Meaning |
|---|---|
| 0 | Written and verified |
| 2 | Usage error, dry run, or unsupported input |
| 3 | Pedal not found, or another `sweetspot` is using it |
| 4 | Pedal error, or nothing changed |
| 5 | The slot holds unexpected data: **restore it with the command printed**, e.g. `sweetspot write /…/backups/…/slot-07.bin 08 --yes --backup-dir /…/backups` (the file name keeps the internal number: `slot-07.bin` is patch 08) |
| 6 | `restore` stopped partway (if a slot is left in an unknown state, exit 5 wins): the listed slots were restored, the rest were not. Fix the cause and run `restore` again (it skips slots that already match) |
| 130 | Interrupted (Ctrl-C). If a write was in progress, check the slot; its backup path was printed |
| 70 | Internal error: a message the safety allowlist refused. Please report it |

A patch file from anywhere other than this pedal is checked against the structure of real MS-50G+ patches before it is written; a malformed file is refused, with no override. Patches that came from this pedal (backups, renames) are written back exactly as read. **The patch currently selected on the pedal is never written**: its live copy still holds the old patch, and AUTO SAVE could store that back. Switch to another patch first and wait about 5 s. Backups taken by your install are signed with a key kept in `$XDG_CONFIG_HOME/sweetspot/origin.key` (normally `~/.config/sweetspot/origin.key`; set `SWEETSPOT_ORIGIN_KEY` to put it elsewhere, e.g. if that directory isn't writable) (a `slot-NN.origin.json` beside each per-write backup, or the full backup's manifest). Those are written back exactly as they were, so they can be restored as long as you keep the key and the pedal's firmware doesn't change. Backups from anywhere else, including folders someone shares with you, are checked like any patch file. **Keep the key file with your backups**: without it (new machine, reinstall, `sudo`), your old backups are checked like any file too. `restore` never writes the selected patch: it restores the rest and tells you how to finish. Each write then waits 5.5 s and re-reads the slot, in case AUTO SAVE stores an old copy late. A slot holding corrupt data is backed up as-is and can be overwritten. A slot the pedal refuses to read can only be replaced with `write --overwrite-unreadable` (no backup is possible; `restore` has no such option). This holds with PRESELECT on too: the pedal reports the patch that is sounding, not the one waiting to be confirmed (checked on firmware 1.10).

Writes are refused on firmware other than 1.10 and 1.40 (the versions tested on a real pedal) unless you pass `--allow-untested-firmware`. Patches with effects this pedal doesn't have are refused unless you pass `--allow-unknown-effects`.

**Take a full `sweetspot backup` before you start configuring.**

## Commands: HX One

Presets are `000`–`127`, as on the pedal. A model or parameter with spaces goes in quotes.

| Command | What it does |
|---|---|
| `sweetspot hxone info` / `list` | firmware and current preset / the 128 names |
| `sweetspot hxone backup [DIR]` | saves every preset and the settings (a few seconds) |
| `sweetspot hxone export BACKUP FILE` / `import FILE` | writes or stores an `.hx1b` file |
| `sweetspot hxone show N` | the model, its parameters, and the Expression/FLUX settings |
| `sweetspot hxone select N` | loads preset N on the pedal; unsaved changes made there are lost |
| `sweetspot hxone set N PARAM=VALUE…` | changes parameters: `sweetspot hxone set 127 "Speed=0.5 Hz" Mix=80%` |
| `sweetspot hxone rename N NAME` | renames a preset |
| `sweetspot hxone model N MODEL` | changes the effect: its parameters go to their defaults, the name stays |
| `sweetspot hxone exp N PARAM --min A --max B` (or `--off`) | the range Expression and FLUX sweep |
| `sweetspot hxone flux N --on-time 500ms --on-curve "Fast 2"` | how FLUX turns on and off: times in ms, s or beats |
| `sweetspot hxone copy A B` / `swap A B` | copies A onto B / exchanges them |
| `sweetspot hxone restore BACKUP --slots 3,5-9` | writes presets back; `--all`, `--globals` (the settings), `--to N` |
| `sweetspot hxone learn ID16 ID20 MODEL`, `models export\|import FILE` | names a model Sweetspot doesn't know |

> **These write at once.** Unlike the MS-50G+ commands there is no `--yes` and no dry run. Without `--slots`, `restore` writes **every** preset in the backup.

- Every write backs up the preset first, reads it back and compares it. If a write fails partway, the command prints how to put it back. If you stop it with Ctrl-C, it prints where the backup is.
- Times and percentages need their unit: `500ms`, `1.2s`, `80%`.
- **Unsaved edits on the pedal:** writing the preset the pedal is on needs `--discard-pedal-edits`. The pedal can't tell Sweetspot whether you changed something.
- Firmware other than 3.83 needs `--allow-untested-firmware` for writes. Settings from another pedal or firmware need `--globals-from-file`.
- **Exit codes:** 0 done; 2 usage, or a missing flag (it's named); 3 pedal not found or busy; 4 nothing changed; 5 a write may be unfinished, follow what's printed; 70 a message the allowlist refused; 130 interrupted.

## Safety

- Every message sent to the pedal must match an **allowlist** of exact message shapes, one list per pedal (`src/sweetspot/guard.py`, `src/sweetspot/hxone/guard.py`, and the same in `web/`). Known destructive commands can't be sent from this tool: firmware-update mode, bank delete, the effect-file API, and effect delete/move (which can freeze the pedal). On the HX One, only messages the Librarian or the manual uses are allowed, and never firmware ones.
- Only one `sweetspot` process can use the pedal at a time (a lock file in `$XDG_RUNTIME_DIR`).
- This tool never updates firmware. To do that, use the maker's official updater.

## Library

**This example changes the pedal.** It changes a knob of patch 43 live (AUTO SAVE may store it), then overwrites patch 86, after a backup.

```python
from sweetspot import Pedal, Patch, ops

with Pedal() as pedal:
    patch = Patch(pedal.read_slot(42))
    print(patch.name, patch.tempo)
    for fx in patch.effects:
        print(fx.index + 1, fx.name, fx.enabled, [(n, label) for n, _, label in fx.values()])
    pedal.select(42)
    pedal.set_param(fx_slot=0, param_no=2, value=70)   # wire numbering: 0-based slot, knob 1 = param 2
    # Writing goes through ops.safe_write (back up → upload → read back → compare):
    # slot 85 is the pedal's patch 86
    res = ops.safe_write(pedal, 85, patch.renamed("Copy of 42").raw, ops.timestamped_dir("backups"))
    print(res.code, res.message)
```

Unlike the CLI, `Pedal.set_param` does not check values against the effect's range; `Pedal.write_slot` writes flash with no backup or verification (low level, don't use it directly). `ops.safe_write`'s `from_pedal=True` and `checked=True` skip validation and the model check; they are for bytes the library itself read from this pedal. The library uses **0-based wire numbering** (`fx_slot` 0–5, and `param_no` 0 = on/off, 2 = first knob). The CLI uses 1-based effect slots and knob indexes. The library API is 0.x, so it may still change.

## Development

```sh
uv run pytest -q          # offline, on simulated pedals; run npm ci first
uv run ruff check src tests tools
uv run mypy src
uv run python tools/probe.py "F0 52 00 6E 44 F7"   # send one allowlisted message to the MS-50G+, print replies

npm ci && npx playwright install firefox chromium    # once, for the website's tests
npm test                                             # the JavaScript engine, against the Python one's recordings
npm run walkthroughs                                 # the website in both browsers, with simulated pedals
```

GitHub runs all of these on every pull request and on `main` (`.github/workflows/test.yml`).

The Python code is the reference. `web/engine` and `web/hxone` are hand ports of it, and their tests replay recorded Python runs message by message. After changing Python behaviour, record and generate again:

```sh
uv run pytest --record -p no:randomly tests/test_web_worker.py   # MS-50G+, one file at a time
uv run pytest --record-hx -p no:randomly tests/test_hx_scenarios.py tests/test_hx_gates.py tests/test_hx_session.py
uv run python tools/gen_messages.py && uv run python tools/gen_scenario_index.py
uv run python tools/gen_vectors.py                               # MS-50G+
for v in --hx --hx-format --hx-flux; do uv run python tools/gen_vectors.py $v; done   # HX One
```

Two MS-50G+ tests fail while recording and pass in normal runs: `test_cancelled_command_is_never_run` and `test_sessions_belong_to_their_connection_and_end_on_close_or_disconnect`.

How it all fits together, and both protocols: [`docs/`](docs/README.md).

## Known limitations

- Tested only on one MS-50G+ (firmware 1.10 and 1.40) and one HX One (3.83). Other MS Plus pedals share the protocol but aren't supported.
- The HX One doesn't tell Sweetspot about knobs turned on the pedal, so the website asks it for its current preset every 2 seconds and never shows unsaved edits made on the pedal.
- Effects are added, removed and reordered by editing then saving the whole patch (`sweetspot ui`, Edit patch); there are no live chain commands. No editing of patch comments. No reordering of patches.
- `monitor` decodes only the message types it knows. Anything else is printed as raw hex.
- RtMidi's input buffer is about 1 KB (python-rtmidi issue #233). Patch dumps are about 990 bytes, so they fit.

## Credits

- [zoom-explorer](https://github.com/thammer/zoom-explorer) by Thomas Hammer (MIT): the groundwork on Zoom's protocol, and the MS-50G+ effect table.
- [helixgen-core](https://github.com/sheax0r/helixgen-core) by Mike Shea (MIT): names and ranges of the HX One's models.
- The photographers of the pedal pictures, on Wikimedia Commons: `web/img/hx/SOURCES.json`, and on the website under Settings.

Everything from others, with its licence: [THIRD_PARTY.md](THIRD_PARTY.md). Product names belong to their owners and are used only to say what Sweetspot works with.
