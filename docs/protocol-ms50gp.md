# Zoom MS-50G+ protocol

Seen on one MS-50G+ with firmware 1.10 and 1.40. The groundwork is [zoom-explorer](https://github.com/thammer/zoom-explorer)'s; what is marked *seen* was also checked on the pedal by this project.

**Careful:** some messages erase memory or freeze the pedal. They are named at the end so that nobody finds them by accident. Sweetspot can't send them.

## Messages

Every message is `F0 52 00 6E … F7`. The table shows only the part in between. `(2)` is a 14-bit number in two 7-bit bytes, low byte first. `(5)` is five 7-bit groups, low group first.

| Purpose | Send | Reply |
|---|---|---|
| Identity (a standard MIDI message) | `F0 7E 7F 06 01 F7` | `F0 7E 00 06 02 52 6E 00 23 00`, firmware in 4 ASCII characters, `F7` |
| Device info | `44` | `43`, patches(2), patch length(2), …, patches per bank(2), … |
| Which patch is playing | `33` | CC 0, CC 32 (bank) and Program Change |
| The playing patch | `64 13` | `64 12 01` length(2) data checksum(5) |
| Read a slot | `46 00 00` bank(2) program(2) | `45 00 00` bank(2) program(2) length(2) data checksum(5); `00 0A` is an error |
| Write a slot | `45 00 00` bank(2) program(2) length(2) data checksum(5) | `00 00` is OK |
| Change a value live | `64 20 00` effect parameter value(5) | `64 20 01 …`, only if the value changed and edit mode is on |
| Tempo | `64 20 00 64 02` value(5) | the same message back, only if it changed |
| Edit mode on | `50` | `00 00`. Without it, changes work but nothing is echoed |
| Tuner on, off | `64 0B`, `64 0C` | none |
| Play a patch | CC 0 = 0, CC 32 = bank, Program Change, on channel 1 | `64 26 …`, then the tempo and the new place |

Slots are 10 banks of 10, counted from 0. The screen counts from 1, so slot 85 is the pedal's patch 86. In a live change, effect is 0–5; parameter 0 is on/off and 2 is the first knob.

The pedal also reports by itself: `64 20 00 …` when a knob is turned, `64 26 00 00` bank(2) program(2) when the patch changes, `64 12 01 …` when the chain changes, and `45 00 00 …` when AUTO SAVE stores a patch.

**Packing:** 7 bytes become 8. The first holds the top bits of the other seven, bit 6 for the first. **Checksum:** CRC-32 of the unpacked data without the final inversion, as five 7-bit groups, low group first.

## Pedal settings

`64 20 00 64` id value(5) sets one; the pedal sends the same when one is changed on it, except for AUTO SAVE. *Seen* on 1.40.

| id | Setting | Values |
|---|---|---|
| `0C` | Reference pitch | 0–20: 430–450 Hz |
| `0D` | Tuner type | chromatic, guitar, open A, D, E, G, DADGAD |
| `0E` | Flat tuning | none, ♭1, ♭2, ♭3 |
| `0F` | AUTO SAVE | off, on |
| `10` | While tuning | bypass, mute |
| `14` | Contrast | 0–12: shown as 1–13 |
| `1E` | ECO MODE | off, on |
| `1F` | PRESELECT | off, on |

## A patch

848 bytes, little-endian.

| Offset | What |
|---|---|
| 0 | `PTCF` |
| 4 | u32: length in use |
| 8 | u32: version, always 2 |
| 12 | u32: number of effects, 1–6 |
| 16 | u32: target, `0x00040000`. The MS-70CDR+ and MS-60B+ use the same layout, so this doesn't tell them all apart |
| 20 | six zero bytes |
| 26 | the first 10 characters of the name |
| 36 | u32 effect id, one per effect |

Then the chunks, each an id of 4 characters, a u32 length and its data, in this order: `TXJ1`, `TXE1` (comments), `EDTB`, `PRM2`, `NAME`.

- **Bytes after the length in use are leftovers** from earlier patches, not zeros. Leave them out of any comparison.
- **`EDTB`:** 24 bytes per effect, read as one large number. Bit 0: on. Bits 1–29: effect id. From bit 30: 19 values, 12, 12, 12, 12, 12, 8, 8, 8, 12, 8, 8, 8, 12, 8, 8, 8, 1, 1 and 1 bits wide.
- **`PRM2`:** 32 bytes. The last two hold the tempo, shifted left by 4. Others depend on the order of the effects: which one is being edited, and which slots hold an amp, a tempo effect or a LineSel (`src/sweetspot/chain.py`). The rest is unknown; keep it as it is.
- **`NAME`:** 28 characters padded with spaces, then 4 zero bytes. The pedal takes letters, digits, space and `! % & ' + , - . = _`.
- **An empty patch** has one effect with id 0.
- **Limits:** six effects, one amp, one LineSel, one BPM effect.

## Messages never to send

| Message | What it does |
|---|---|
| `01` | firmware update mode |
| `64 47` | erases a bank |
| `60 …` | the pedal's file system |
| `64 20 00 64 6E`, `64 20 00 64 09` | delete or move an effect in the chain. A wrong place freezes the pedal; build the whole patch instead |
