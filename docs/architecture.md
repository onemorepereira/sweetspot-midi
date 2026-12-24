# How Sweetspot is built

## Two implementations, one behaviour

| | Where | Runs |
|---|---|---|
| Python: library, command line, local app | `src/sweetspot/`, HX One in `src/sweetspot/hxone/` | on the computer, through python-rtmidi |
| JavaScript: the website | `web/` | in the browser, through Web MIDI, with no server behind it |

The Python code is the reference. The JavaScript in `web/core`, `web/engine` and `web/hxone` is written by hand to do the same. Two kinds of generated files hold them together:

- **Vectors** (`tests/vectors/`): inputs and results of the Python functions, such as decoding, checking and building a patch. `npm test` runs the JavaScript ones on the same inputs.
- **Transcripts** (`tests/transcripts/`): whole Python runs against a simulated pedal, message by message. The JavaScript engine must send the same messages and tell the user the same things.

So a change of behaviour goes into Python first. Then the files are generated again (README, Development), and the JavaScript is changed until its tests pass.

```mermaid
flowchart LR
  CLI[Command line] --> OPS
  APP[Local app] --> OPS
  OPS["Safe write (ops)"] --> GUARD[Allowlist]
  SITE[Website] --> JSOPS["Safe write (JavaScript)"] --> JSGUARD[Allowlist]
  GUARD --> PEDAL[Pedal]
  JSGUARD --> PEDAL
```

## Keeping the pedal safe

1. **An allowlist on the only way out.** Every message is compared with exact shapes: `guard.py` and `web/core/guard.js` for Zoom, `hxone/guard.py` and `web/hxone/guard.js` for Line 6. Anything else is refused. The website has one single place that sends, and a test counts it.
2. **A write is: back up, send, read back, compare.** The backup is on disk (or in the browser's storage) before the first byte is sent. If the comparison fails, the user is told how to put the old contents back.
3. **The HX One's write messages need a token** that only the safe-write module holds, so no other code can send them, even by mistake.
4. **Patches from outside are checked** against the structure of real ones. Bytes that this install read from a pedal are signed with a local key, and are written back exactly as they were.
5. **Only one program at a time.** Python uses a lock file; the website uses the browser's Web Locks.
6. **Firmware that hasn't been tried** is read only, unless the user says otherwise.

## The Zoom's playing patch

With AUTO SAVE on, the pedal keeps a live copy of the playing patch and stores it when it likes, over whatever was just written. So Sweetspot never writes the playing patch in place: the apps switch to another patch, write, check, and switch back; the command line refuses. The slot is read once more after 5.5 seconds.

## The website

- Plain JavaScript modules: no framework, no build step, no dependencies at run time. `tools/build_web.sh` only copies three data files into `web/data/`.
- The editor is `app.html`, which loads `ui/app.js`. `web/ui/zoom` and `web/ui/hx` hold each pedal's screens; the rest of `web/ui` is shared.
- The website is plain HTML without scripts: `index.html`, a page for each pedal (`zoom-ms-50g-plus.html`, `line-6-hx-one.html`) and `help.html`. They never touch a pedal, so they can stay open beside the editor. Header and footer are repeated in each: change them together. A new page needs a line in `sitemap.xml` and the same head tags; a test checks. The app links to the ids in `help.html`; keep them.
- The page works under a strict Content-Security-Policy (`deploy/nginx.conf`): scripts and styles only from the site itself, none inline, and connections only to itself. Names from a pedal or a file are always set as text, never as HTML.
- Backups, favourites, set lists, learned models and the signing key live in the browser's IndexedDB. They never leave the computer unless the user exports them. The key can't be exported at all.
- "Download everything" (`web/ui/archive.js`) is a zip with one folder per backup, as stored, and `sweetspot-settings/settings.json` (v1: favourites, set lists, learned models). People keep these files, so later versions must go on reading them. `web/engine/zip.js` treats every zip as untrusted: names, sizes and checksums are checked before anything is stored, an import only adds, and a backup counts as this browser's own only if its signature verifies.
- Web MIDI needs a secure page: `https://`, or `localhost`.

## Data

| File | Made by |
|---|---|
| `src/sweetspot/data/effects_ms50gp.json` | taken from zoom-explorer (see `THIRD_PARTY.md`) |
| `src/sweetspot/data/hxone_models.json`, `web/hx-paints.css` | `tools/gen_hx_models.py`, from `third_party/helixgen-core`, `tools/hx_ui_map.json` and `tools/hx_pairs.json` |
| `docs/browser/messages.json` | `tools/gen_messages.py`: the texts that both implementations show |
| the test patches | `tools/gen_test_patches.py` |
| `tests/vectors/` | `tools/gen_vectors.py` |

Tests fail when a generated file is out of date.

## Hosting the website

Any static web server will do, as long as it sends the headers in `deploy/nginx.conf`. `tools/image.sh web` builds a small nginx container that has them. Serve it from a host name of its own: browsers give the MIDI permission to a whole site, and Firefox extends it to names below it. The public site is https://sweetspotmidi.com; the website's pages, `robots.txt` and `sitemap.xml` name it, so search engines treat other copies as copies of it.
