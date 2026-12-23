// The MS-50G+'s effect kinds: the HX One's in its order, then the two only the MS-50G+ has (docs/fx-categories).
export const CATS = ["All", "Distortion", "Dynamics", "EQ", "Modulation", "Delay", "Reverb", "Pitch/Synth", "Filter", "Looper", "Amp", "SFX"];
export const kindKey = (cat) => cat.toLowerCase().split("/")[0];  // "Pitch/Synth" -> "pitch": the css classes and glyph files
export const kindName = (cat) => (cat === "Pitch/Synth" ? "Pitch and synth" : cat === "SFX" ? "Special effects" : cat);
