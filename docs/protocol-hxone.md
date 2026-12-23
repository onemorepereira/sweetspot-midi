# Line 6 HX One protocol

Seen on one HX One with firmware 3.83, by recording the MIDI messages between the pedal and Line 6's own Librarian, and then by using the pedal. No Line 6 software was taken apart. Numbers in `code` are hexadecimal.

## Messages

`F0 00 01 0C 25 05 4D` ch seq chunk fA fB payload `F7`

- **ch** is 0 or 1. The two channels count separately.
- **seq** is the sender's own counter, 0–127. A reply doesn't repeat it.
- **chunk** is the number of the piece in a longer transfer; **fA fB** are flags.
- **Packing:** the payload is filled with zeros to a multiple of 7 bytes. Each 7 bytes become 8; the first holds the top bits of the others, bit 6 for the first.
- Unpacked, short payloads are little-endian 32-bit words, written here as `C 4 7F`.

| Purpose | ch | Flags | Send | Reply (flags, payload) |
|---|---|---|---|---|
| Ping | 0, 1 | `00 07` | `1 0 0` | `00 0B`, `1 4 3530000` |
| Number of records | 1 | `00 07` | `5 0 0` | `00 0B`, `1 4 81`: 128 presets and the settings |
| Current preset | 0 | `00 07`, then `00 03` | `D 4 0`, then `1E` | `01 03`, `1 C 0 2 N` |
| Read a name | 1 | `00 0B` | `6 4 N` | `02 00`, `1 19 0 11`, 16 bytes, a zero |
| Read a record | 1 | `00 0B` | `C 4 N`, N = `80` for the settings | chunks, see below |
| Load a preset | 1 | `00 0B` | `E 4 N` | `00 0B`, `1 4 0` |
| Write a preset | 1 | `01 0B`, `0D 01` (six), `0A 06` | `D 5A7 N 59F` and body bytes 0–11; then bytes 12–1438, 210 at a time | `00 0B`, `1 4 0`, once, at the end |
| Write the settings | 1 | `00 0F`, `0D 01`, `04 08` | `D 123 80 11B 0`; then bytes 0–282 | the same |

**Reading a record:** each chunk but the last has flags `0F 0F` and carries 256 bytes and 3 of filler. The last one has `0A 0B` for a preset, `02 07` for the settings. Put together: a header of 12 bytes (1, the body's length + 4, 0), the body, filler. The reply doesn't say which record it is, and every program on the port sees it. Sweetspot sends a ping after each read, and drops the read if anything else comes first.

**Writing:** all chunks of one write share the seq after the announcement's. The last byte of the body, always 0, isn't sent.

**What the pedal tells by itself:** `2 10 2 N 3 d 0` with flags `01 07`, about 40 ms after another preset is loaded and after the settings are written; d is 1 when the preset has unsaved changes. Turning a knob on the pedal isn't reported.

**Control Changes** are in the [owner's manual](https://line6.com/support/manuals/). Sweetspot uses six, on the pedal's MIDI channel: 1 (the ON switch), 2 (FLUX), 3 (expression), 4 (0 bypass, 127 engage), 5 (view: 0 home, 1 preset list, 2 tuner) and 93 (tap tempo). The manual also has CCs that change a parameter by its place; Sweetspot doesn't use them, and saves the preset instead.

## A preset: 1,440 bytes, little-endian

| Offset | What |
|---|---|
| 0 | 0, 1, 0 as 32-bit numbers, the same in every preset |
| 16 | two u32: the pair of numbers that names the effect model |
| 24 | the parameters, 8 bytes each: type (3 float, 2 integer, 1 switch, 0 end), 3 of padding, value. At most 45 |
| 384 | settings of the preset, stored like the parameters |
| 428–487 | FLUX, below |
| 512 | Expression and FLUX range, 20 bytes per parameter: 1 if assigned, type, Min, type, Max. Min above Max turns the sweep around |
| 1412 | the name: 16 ASCII characters, padded with zeros |

Values are stored in the unit you see: Hz, seconds, dB; a percentage is 0–1.

| FLUX | On | Off | Range |
|---|---|---|---|
| Time in ms | 428 | 460 | 0–8000 |
| Curve | 436 | 468 | 0–10 |
| Unit: 0 ms, 1 beats | 444 | 476 | |
| Length in beats | 452 | 484 | 0–46 |

**The model numbers** follow no order that is known. `tools/hx_pairs.json` has the pairs read from one pedal; for a model that isn't in it, Sweetspot shows the parameters by place and lets the user name it. Changing the model means writing the new pair, the new model's parameters and cleared assignments.

## The `.hx1b` backup file

187,313 bytes: 128 times the text `F19BinaryPresetHeader` and a preset, then the same text and the settings (284 bytes).
