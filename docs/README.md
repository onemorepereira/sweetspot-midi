# Documentation

How to install and use Sweetspot MIDI is in the [README](../README.md). This folder is for people who want to change it, or to talk to these pedals themselves.

- [How it is built](architecture.md): the parts, how a write is kept safe, and what the browser stores
- [Zoom MS-50G+ protocol](protocol-ms50gp.md): messages, patch format, settings
- [Line 6 HX One protocol](protocol-hxone.md): messages, preset format, backup file

Neither maker has published these protocols, and neither has any part in this project. What is written here was seen on one pedal of each kind, with the firmware named in each document.

**About references in the code:** comments and tests mention things like "design ADR-H3", "spec AC14" or `docs/hxone/design.md`. Those are the maintainer's working notes from before the project was public, and they aren't published. The comment itself should say enough; if one doesn't, please open an issue.
