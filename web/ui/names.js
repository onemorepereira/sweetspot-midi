// Full names for what the MS-50G+ abbreviates (docs/ux AC4), and the pedal or amp each effect is modelled on.
// Facts from Zoom's "MS-50G+ Effect Types and Parameters" (E_MS-50Gplus_EffectsList.pdf, 2024). Pure.

// the pedal's name -> [full name, what it is modelled on]
export const EFFECTS = {
  "Comp": ["Compressor", "MXR Dyna Comp"], "RackComp": ["Rack Compressor"], "GrayComp": ["Gray Compressor", "Ross Compressor"],
  "BlackOpt": ["Black Optical Compressor", "Demeter COMP-1 Compulator"], "1176 LMT": ["1176 Limiter", "UREI 1176LN"],
  "ZNR": ["Zoom Noise Reduction"], "NoiseGate": ["Noise Gate"], "SlowATTCK": ["Slow Attack"], "AutoWah": ["Auto Wah"],
  "LowPassFL": ["Low-Pass Filter"], "EG Filter": ["Envelope Filter"], "SeqFLTR": ["Sequence Filter", "Z.Vex Seek-Wah"],
  "StepFLTR": ["Step Filter"], "Gt GEQ 7": ["Graphic EQ"], "ParaEQ": ["Parametric EQ"], "EP Drive": ["EP Drive", "Maestro Echoplex preamp"],
  "RC Drive": ["RC Drive"], "TS Drive": ["TS Drive", "Ibanez TS808"], "GoldDrive": ["Gold Drive"], "SweetDrv": ["Sweet Drive"],
  "Zen O.DRV": ["Zen Overdrive", "Hermida Audio Zendrive"], "DYN Drive": ["Dynamic Drive"], "Plus DIST": ["Plus Distortion", "MXR Distortion+"],
  "DIST One": ["Distortion One", "BOSS DS-1"], "SqueakDST": ["Squeak Distortion", "ProCo RAT"], "RedCrunch": ["Red Crunch"],
  "VioletDST": ["Violet Distortion", "Suhr Riot Reloaded"], "TB MK1.5": ["TB MK1.5 Fuzz"], "OctFuzz": ["Octave Fuzz"],
  "NYC Muff": ["New York Muff", "Electro-Harmonix Big Muff Pi"], "WaveSHPR": ["Wave Shaper"], "Razor DRV": ["Razor Drive"],
  "HG THRTTL": ["HG Throttle", "Mesa Boogie Throttle Box"], "Aco.Sim": ["Acoustic Simulator"], "MS 45os": ["MS 45os", "Marshall JTM 45 Offset"],
  "MS 1959": ["MS 1959", "Marshall 1959 Super Lead 100"], "MS 800": ["MS 800", "Marshall JCM800 2203"], "FD B-MAN": ["FD B-Man", "Fender '59 Bassman"],
  "FD TWIN-R": ["FD Twin-R", "Fender '65 Twin Reverb"], "FD DLX-R": ["FD Deluxe-R", "Fender '65 Deluxe Reverb"],
  "FD MASTER": ["FD Master", "Fender ToneMaster"], "UK 30A": ["UK 30A"], "BG MARK1": ["BG Mark 1", "Mesa Boogie Mark I"],
  "BG MARK3": ["BG Mark 3", "Mesa Boogie Mark III"], "RectiDual": ["Recti Dual", "Mesa Boogie Dual Rectifier"], "XtasyBlue": ["Xtasy Blue", "Bogner Ecstasy"],
  "HW 100": ["HW 100", "Hiwatt Custom 100"], "ORG120": ["ORG 120", "Orange Graphic 120"], "DZ DRIVE": ["DZ Drive", "Diezel Herbert"],
  "MATCH30": ["Match 30", "Matchless DC-30"], "KRAMPUS": ["Krampus"], "REDLOOM": ["Redloom"], "VELVET": ["Velvet"], "MUDDY": ["Muddy"],
  "7 HEAVEN": ["7 Heaven"], "POLLEX": ["Pollex"], "CloneCho": ["Clone Chorus", "Electro-Harmonix Small Clone"], "ChorusOne": ["Chorus One", "BOSS CH-1 Super Chorus"],
  "TriChorus": ["Tri Chorus", "TC Electronic Corona Tri-Chorus"], "AnalogCho": ["Analog Chorus"], "StereoCho": ["Stereo Chorus"], "Detune": ["Detune"],
  "Ba Detune": ["Bass Detune"], "ORG Trem": ["Orange Tremolo"], "Phaser": ["Phaser"], "StonePha": ["Stone Phaser", "Electro-Harmonix Small Stone"],
  "WarpPhase": ["Warp Phaser"], "TheVibe": ["The Vibe"], "VinFLNGR": ["Vintage Flanger", "MXR M-117R"], "Kick FLNG": ["Kick Flanger"],
  "Vibrato": ["Vibrato"], "SwellVibe": ["Swell Vibrato"], "Octaver": ["Octaver"], "PolyOct": ["Polyphonic Octaver"], "HPS": ["Harmony Pitch Shifter"],
  "PolyShift": ["Polyphonic Pitch Shifter"], "GEMINOS": ["Geminos Doubler"], "RingMod": ["Ring Modulator"], "Slicer": ["Slicer"], "AutoPan": ["Auto Pan"],
  "LoopRoll": ["Loop Roll"], "Sitar Sim": ["Sitar Simulator"], "Bomber": ["Bomber"], "LineSel": ["Line Selector"], "BPM": ["BPM"], "Delay": ["Delay"],
  "AnalogDly": ["Analog Delay"], "TapeEcho": ["Tape Echo"], "TapeEcho3": ["Tape Echo 3", "Maestro Echoplex EP-3"], "DualDelay": ["Dual Delay", "Eventide TimeFactor"],
  "SoftEcho": ["Soft Echo"], "SlapBackD": ["Slapback Delay"], "P-P Delay": ["Ping-Pong Delay"], "ReverseDL": ["Reverse Delay"], "ModDelay": ["Mod Delay"],
  "FilterDly": ["Filter Delay"], "Pitch DLY": ["Pitch Delay"], "HoldDelay": ["Hold Delay"], "RoomREV": ["Room Reverb"], "BrghtRoom": ["Bright Room Reverb"],
  "SpringREV": ["Spring Reverb"], "Hall REV": ["Hall Reverb"], "BrghtHall": ["Bright Hall Reverb"], "HD Hall": ["HD Hall"], "AirReverb": ["Air Reverb"],
  "EarlyRef": ["Early Reflections"],
};

const CONTROLS = {
  "+1oct": "Octave up", ATTCK: "Attack", BAL: "Balance", BRGHT: "Bright", Bass1: "Bass 1", Cent: "Detune", Comp: "Compression", DETCT: "Listen to",
  DlyMx: "Delay mix", Dry: "Dry level", DryMx: "Dry mix", Duty: "Length", "EFX LVL": "Effect level", FLTR: "Filter", FREQ: "Frequency",
  FREQ1: "Frequency 1", FREQ2: "Frequency 2", Gain1: "Gain 1", Gain2: "Gain 2", Hi: "High", "Hi-DMP": "High damp", HiDMP: "High damp", IN1: "Input 1",
  IN2: "Input 2", Lo: "Low", LoCut: "Low cut", LoDMP: "Low damp", MID: "Middle", MOD: "Modulation", MdCut: "Mid cut", MidCut: "Mid cut", OCT1: "1 octave down",
  OCT2: "2 octaves down", "ON/OFF": "Footswitch", "OUT LVL": "Output level", "P-P": "Ping-pong", PRESENC: "Presence", PTTRN: "Pattern", "Pre DLY": "Pre-delay",
  Q: "Width (Q)", REL: "Release", "REP A": "Repeat A", "REP B": "Repeat B", RESO: "Resonance", Reflect: "Reflections", "Reset-F": "Reset speed",
  STRUCT: "Structure", SUSTN: "Sustain", Sense: "Sensitivity", SubDv: "Note length", THRSH: "Threshold", TRBL1: "Treble 1", TRGGR: "Trigger",
  TimeA: "Time A", TimeB: "Time B", "Tone Cut": "Tone cut", Tone2: "Tone 2", VOL: "Volume", Vol: "Volume",
};
const BY_EFFECT = { "Plus DIST": { Comp: "Clipping" }, "DIST One": { Comp: "Clipping" } };

// p.name as the pedal shows it -> written in full
export const controlName = (effect, name) => BY_EFFECT[effect]?.[name] ?? CONTROLS[name] ?? name.replace(/^([\d.]+)(k?Hz)$/, "$1 $2");
export const effectName = (name) => EFFECTS[name]?.[0] ?? name;
export const modelledOn = (name) => EFFECTS[name]?.[1] ?? null;

// Zoom gives the delays' Time in ms (a note name when synced to the tempo) and the graphic EQ and ParaEQ gain in dB
const MS = new Set(["Delay", "AnalogDly", "TapeEcho", "TapeEcho3", "DualDelay", "SoftEcho", "SlapBackD", "P-P Delay", "ReverseDL", "ModDelay", "FilterDly", "Pitch DLY", "HoldDelay"]);
const ONOFF = { ON: "On", OFF: "Off", SLOW: "Slow", FAST: "Fast", LO: "Low", HI: "High", NORMAL: "Normal", BRIGHT: "Bright", VIBRATO: "Vibrato", BRILL: "Brilliant",
  DOWN: "Down", UP: "Up", COMBO: "Combo", STACK: "Stack", VNTG: "Vintage", MDRN: "Modern", GO: "Go", BACK: "Back", VIBRT: "Vibrato", CHORS: "Chorus", SHORT: "Short",
  LONG: "Long", "BPM SYNC": "Tempo", TIME: "Time", LATCH: "Latch", UnLATCH: "Hold", INPUT: "Playing", "FOOT SW": "Footswitch", MONO: "Mono", "P-P": "Ping-pong",
  GTRIN: "Guitar in", EFXIN: "Effect in", TRI: "Triangle", TUBE: "Tube", SQR: "Square", "4 STG": "4 stages", "8 STG": "8 stages", "INV 4": "Inverted 4", "INV 8": "Inverted 8" };
// a value's label as the pedal has it -> with its unit, for reading only (typing takes both forms)
export function valueText(effect, name, label) {
  const t = String(label).trim();
  if (/^Time[AB]?$/.test(name) && MS.has(effect) && /^\d+$/.test(t)) return `${t} ms`;
  if (/^[+-]?\d+(\.\d+)?$/.test(t)) {
    if (/^\d.*Hz$/.test(name) || (effect === "ParaEQ" && name === "Gain")) return `${Number(t) > 0 ? "+" : ""}${Number(t)} dB`;
    if (effect === "PolyShift" || name === "Pitch") return `${Number(t) > 0 ? "+" : ""}${Number(t)} st`;
    return t;
  }
  const hz = /^(\d+(?:\.\d+)?)(k?Hz)$/.exec(t);
  return hz ? `${hz[1]} ${hz[2]}` : ONOFF[t] ?? t;
}
// what was typed ("420 ms", "+3 dB", "On") -> the pedal's own label for it, where the full text is one of them
export function typedLabel(effect, name, labels, text) {
  const want = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (labels) {
    const i = labels.findIndex((l) => valueText(effect, name, l).toLowerCase() === want || String(l).trim().toLowerCase() === want);
    if (i >= 0) return i;
    const n = /^([+-]?\d+(?:\.\d+)?)\s*(ms|db|st|hz)?$/.exec(want);
    if (n) { const j = labels.findIndex((l) => /^\s*[+-]?\d/.test(l) && !/[a-z]/i.test(l) && Number(l) === Number(n[1])); if (j >= 0) return j; }
  }
  return null;
}
