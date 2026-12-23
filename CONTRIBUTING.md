# Contributing

Thank you for helping. Sweetspot writes to real pedals, so some rules are strict.

## Rules that don't bend

1. **Tests never touch a real pedal.** They run against the simulated ones in `tests/` and `webtests/`. The few checks that need a pedal run only when you ask for them.
2. **Nothing new is sent to a pedal without evidence.** Every message must match an allowlist (`guard.py`, and `guard.js` for the website). To add a message, say in the pull request where it comes from: the maker's manual, a recording of the maker's own software, or a published project. Don't try out unknown messages to see what happens: some erase a bank or freeze the pedal.
3. **No firmware.** Sweetspot doesn't update, read out or unpack firmware, and doesn't take code or data from a maker's program by taking the program apart.
4. **Only material you may share.** No makers' factory patches, logos, product photos or manuals. Pictures need an open licence and an entry in `web/img/hx/SOURCES.json`; anything else from others needs a line in `THIRD_PARTY.md`. A test checks both.
5. **Nothing private.** No serial numbers, home addresses, or patches with someone's name in them.

## Set up

You need Python 3.12 or newer, [uv](https://docs.astral.sh/uv/), and Node 22 or newer. On Linux, `python-rtmidi` may have to be compiled: `sudo apt install build-essential libasound2-dev`.

```sh
uv sync
uv run pytest -q                       # Python; it also runs the JavaScript tests, so do npm ci first
npm ci
npm test                               # the website's logic
npx playwright install firefox chromium
npm run walkthroughs                   # the website in two browsers, about 8 minutes
uv run ruff check src tests tools && uv run mypy src
```

## How the code fits together

- `src/sweetspot/` is the reference: the protocol, the safe write, the command line and the local app. `src/sweetspot/hxone/` is the HX One.
- `web/` is the website. `web/engine`, `web/core` and `web/hxone` do the same as the Python code, by hand. Their tests replay recorded runs of the Python code, message by message, so **a change of behaviour goes into Python first, then into JavaScript**. The README's Development section says how to record again.
- `docs/` holds what each part must do and why it is built that way.

There is no plug-in system for more pedals yet. If you want to add one, open an issue first.

## Pull requests

- One subject each, with a test that fails without your change.
- Titles follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `fix(web): keep the search text after a save`.
- Say which pedal and firmware you tried it on, or that you only used the simulated one. Both are fine.

By contributing you agree that your work is published under this project's licence, GPL-3.0-or-later.
