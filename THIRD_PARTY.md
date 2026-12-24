# Third-party material

Sweetspot MIDI itself is under the [GNU General Public License, version 3 or later](LICENSE). These parts come from others and keep their own licences.

| What | Where | From | Author | Licence | Full text |
|---|---|---|---|---|---|
| MS-50G+ effect table (shortened) | `src/sweetspot/data/effects_ms50gp.json` | [thammer/zoom-explorer](https://github.com/thammer/zoom-explorer) at `697d7c4c` | Thomas Hammer | MIT | `src/sweetspot/data/THIRD_PARTY_LICENSE.zoom-explorer`, `web/THIRD_PARTY_LICENSE.zoom-explorer` |
| Message packing, checksum and the patch's slot fields, reimplemented after its source | `src/sweetspot/codec.py`, `src/sweetspot/chain.py`, `web/core/codec.js`, `web/core/chain.js` | the same | Thomas Hammer | MIT | the same |
| HX One names, ranges and defaults | `third_party/helixgen-core/`, and the values made from it in `src/sweetspot/data/hxone_models.json` | [helixgen-core](https://github.com/sheax0r/helixgen-core) at `5327324b` | Mike Shea | MIT | `third_party/helixgen-core/5327324b2cdad8e9e99557250a7eb20a64852067/LICENSE` |
| Inter | `web/fonts/inter-*.woff2`, `src/sweetspot/web/static/fonts/inter-*.woff2` | [rsms/inter](https://github.com/rsms/inter) | The Inter Project Authors | OFL-1.1 | `web/fonts/inter-LICENSE.txt` |
| JetBrains Mono | `web/fonts/jetbrains-mono-*.woff2`, `src/sweetspot/web/static/fonts/jetbrains-mono-*.woff2` | [JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono) | The JetBrains Mono Project Authors | OFL-1.1 | `web/fonts/jetbrains-mono-LICENSE.txt` |
| Space Grotesk | `web/fonts/space-grotesk-*.woff2`, `src/sweetspot/web/static/fonts/space-grotesk-*.woff2` | [floriankarsten/space-grotesk](https://github.com/floriankarsten/space-grotesk) | The Space Grotesk Project Authors | OFL-1.1 | `web/fonts/space-grotesk-LICENSE.txt` |
| Pictures of pedals | `web/img/hx/` | each in `web/img/hx/SOURCES.json`, also shown on the website under Settings, Image credits | each | public domain, CC0, CC BY or CC BY-SA | linked from each entry |

The pictures stand beside the program as separate works. Those under CC BY-SA keep that licence, resized or not. The drawings named `cat-*.svg` and the icon `web/img/icon.svg` are Sweetspot's own, and so are the screenshots in `web/img/welcome/`, taken with a simulated pedal.

The program also uses, without copying them here: [mido](https://github.com/mido/mido) (MIT), [python-rtmidi](https://github.com/SpotlightKid/python-rtmidi) (MIT) and [websockets](https://github.com/python-websockets/websockets) (BSD-3-Clause).

Zoom, Line 6, HX, Helix, Yamaha and the names of other products belong to their owners. They are used here only to say what Sweetspot works with and what an effect is modelled on.
