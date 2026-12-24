# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). There are no numbered releases yet.

## Unreleased

First public version.

- **Zoom MS-50G+** (firmware 1.10 and 1.40): play, edit, create, copy, rename and erase patches, change the pedal's settings, back up and restore.
- **Line 6 HX One** (firmware 3.83): browse, edit, copy, swap, back up and restore presets, change models, Expression and FLUX, and read and write `.hx1b` files.
- A website that talks to the pedal from the browser, a command line, and a local app for the MS-50G+.

### Added

- **Website:** a full backup also goes to your downloads as a file. "Download everything" in Backups puts both pedals' backups, favourites, set lists and learned models in a zip, and Import… reads it back in any browser. The drawer says what isn't in a file yet.
- **Website, HX One:** an exported pre-save backup can be imported again, and the browser is asked to keep the stored backups, as on the MS-50G+'s page.

- **Website:** a first page that says what Sweetspot does, what you need and what the risks are, before the browser asks for anything, and a [help page](web/help.html) with guides, common questions and an answer for every screen where you can get stuck.
- **Website:** the pedal's firmware version is in the top bar, and in the Menu on a phone.

- **Website:** it is public at [sweetspotmidi.com](https://sweetspotmidi.com), with an icon, titles that name the pedals, a picture for shared links and a sitemap. The first page can be read without JavaScript.
- **Website:** a page for each pedal, with what the editor can and can't do for it.

### Changed

- **Website:** no pedal is named until one is found.
- **Website:** the website and the editor have an address each. `/` always shows what Sweetspot is and never touches a pedal; the editor is `/app.html`, with an About link back. Backups, favourites and the MIDI permission stay as they were. A bookmark of `/` now needs one more click.
- **Website:** the front page says who it is for, what it doesn't do and where it has been tried.

### Fixed

- **Website, on a phone:** an MS-50G+ effect with many controls, such as an amp or the Graphic EQ, no longer runs under the next one.
- **Website, in a small window:** the controls of Tape Echo 3 and Hold Delay on the MS-50G+ no longer overlap.
- **Line 6 HX One:** in the Backups drawer, a click was lost when the pedal reported something at that moment.
