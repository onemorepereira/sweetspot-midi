// What a control does, in plain words (docs/ux ADR-X5, AC18-AC20). Hand-written. The MS-50G+ facts follow Zoom's
// "Effect Types and Parameters"; the rest is general guitar knowledge and never a measurement. Pure.
// explain(pedal, {kind, model, name}) -> {what, low, high, care, figure, tip} | null; what each choice does: choices.js
//   kind: "delay", "amp"...; model: the pedal's own name for the effect or model; name: the pedal's own control name

// concept: [what you hear, low, high, what to watch for, figure, something to try]
const C = {
  gain: ["How dirty it gets. More makes notes fatter, fuzzier and longer.", "Almost clean, grit only when you dig in", "Thick and saturated, notes sing on and on", "More gain also means more hiss, and less punch.", "grow", "Turn it up until it feels good, then back a little: you'll cut through a band better."],
  volume: ["How loud it is with the effect on.", "Quieter than your plain guitar", "Louder than your plain guitar", null, null, "Switch the effect on and off, and set this so both are equally loud. Or a little louder, for solos."],
  tone: ["Dark or bright, like the tone knob on your guitar.", "Warm and muffled", "Bright and cutting", null, "tilt", "Darker for a bright amp or single coils, brighter if you get lost in the band."],
  bass: ["How much low end: the thump and weight.", "Thin and tight", "Big and boomy", "Sounds great alone, but fights the bass player in a band.", null, "Turn it down if fast riffs turn to mush."],
  mid: ["The middle of the sound, where the guitar really lives.", "Scooped: big alone, lost in a band", "Honky and forward: heard over everyone", null, null, "Can't hear yourself with the band? Turn this up, not the volume."],
  treble: ["How much bite and sparkle: the pick and the strings.", "Smooth, dull", "Sharp, bright, maybe harsh", null, null, "Turn it down if it hurts your ears at stage volume."],
  presence: ["The air at the very top, above treble. Makes you sound closer.", "Tucked back, softer", "Right in your face", null, null, "A little up helps chords ring clearly."],
  mix: ["How much of the effect you hear against your plain guitar.", "Mostly your plain guitar", "Mostly effect, your guitar disappears behind it", null, "mix", "Turn it up until you clearly hear the effect, then back off a little."],
  balance: ["How much of the effect you hear against your plain guitar.", "Mostly your plain guitar", "Mostly effect", null, "mix", "Turn it up until you clearly hear the effect, then back off a little."],
  dry: ["How loud your plain guitar is next to the effect.", "Only the effect", "Your guitar loud and clear beside it"],
  wet: ["How loud the effect is. Your plain guitar stays as it is.", "Barely there", "Up front"],
  feedback: ["How many times it repeats. Each pass is fed in again to make the next.", "One repeat and done", "Repeats pile up and hang around", "Near the top some never stop and get louder. Turn it down fast if it runs away.", "echo", "Low for rhythm playing, higher for solos and spacey parts."],
  time: ["How long you wait for the echo.", "Short: a slap, or a thicker sound", "Long: a clear second note, like a canyon", null, "gap", "About 100 ms is rockabilly slap. 300 to 500 ms suits solos."],
  predelay: ["A tiny wait before the effect starts, so your note comes first.", "The effect sticks to the note", "You hear the note, then the room", null, "gap", "Turn it up if reverb makes your playing blurry."],
  decay: ["How long the reverb hangs in the air after you stop.", "A small room: gone at once", "A cathedral: goes on and on", "Long tails turn fast playing to soup.", "echo", "Short for rhythm, long for slow, open chords."],
  size: ["How big the room feels.", "A bathroom", "A cathedral"],
  damping: ["How fast the brightness dies in the tail, like curtains in a room."],
  hidamp: ["Takes the brightness off the tail, like curtains and carpet in a room.", "Bright, tiled room", "Dark, cosy room", null, null, "Turn it up if the reverb hisses or splashes."],
  lodamp: ["Takes the rumble off the tail, so it doesn't get muddy.", "Full, heavy tail", "Light tail that stays out of the way", null, null, "Turn it up with a band or with distortion."],
  depth: ["How far it swings: how obvious the movement is.", "You feel it more than hear it", "Seasick, impossible to miss", null, "wave", "Fast speed wants little of this, slow speed can take a lot."],
  rate: ["How fast it swings.", "Slow and dreamy, like breathing", "Fast and nervous, like a helicopter", null, "wave", "Tap your foot to the song and match it."],
  resonance: ["Adds a whistle to the sweep, so it sounds more like a voice or a jet.", "Smooth, polite", "Sharp, whistling", "High settings can jump out in volume."],
  manual: ["Where in the sound the sweep sits.", "Down low: fuller, slower-feeling", "Up high: thinner, more metallic"],
  sens: ["How easily your picking sets it off.", "You have to dig in", "The lightest touch does it", null, null, "Play as you normally do and turn it until hard notes react and soft ones don't."],
  threshold: ["How loud you must play before it does anything.", "Works on nearly everything you play", "Works only on your loudest notes", null, "line"],
  gatethresh: ["How loud a sound must be to get through. Anything quieter is hum, and is shut out.", "Lets almost everything through, hum too", "Shuts out more, and may cut your quiet notes", null, "line", "Stop playing, turn it up until the hum goes, then stop there."],
  ratio: ["How hard loud notes are pushed down.", "Gently evened out", "Squashed flat: everything the same loudness"],
  comp: ["How much loud and quiet notes are evened out.", "Natural: hard notes loud, soft notes soft", "Every note equally loud, with long ring", "It brings up hum and hiss too.", null, "A lot for country and funk, a little for everything else."],
  sustain: ["How long your notes keep ringing.", "They die away as usual", "They sing on and on", "It brings up hum and hiss too.", "echo"],
  attack: ["How fast it grabs a note.", "At once: smooth, no pick click", "Late: the pick pops through first", null, null, "Turn it up if your playing has lost its punch."],
  release: ["How fast it lets go again.", "Snappy, you may hear it pump", "Slow and smooth"],
  lowcut: ["Throws away everything below this point: rumble and boom.", "Keeps all the low end", "Thin, like a small radio", null, null, "Around 80 to 120 Hz clears mud without anyone missing it."],
  highcut: ["Throws away everything above this point: hiss and harshness.", "Dark, like through a blanket", "Bright, all the sparkle left", null, null, "Turn it down until the fizz is gone, then stop."],
  freq: ["Picks which part of the sound gets changed.", "The low, thick part", "The high, thin part", null, null, "Exaggerate the effect first, sweep this until you hit the spot, then back off."],
  q: ["How wide a slice of the sound gets changed.", "A broad, gentle hill", "A narrow spike: only one spot"],
  band: ["Turns this slice of the sound up or down.", "Less of it", "More of it", "In the middle it does nothing.", null, "Cutting what you don't like usually sounds better than boosting what you do."],
  level: ["How loud this part is.", "Quiet", "Loud"],
  pan: ["Where it sits between your left and right speaker.", "Left", "Right", "You only hear it in stereo."],
  spread: ["How wide it sounds between the speakers.", "Straight ahead, narrow", "All around you", "You only hear it in stereo."],
  pitch: ["Moves the note up or down.", "Lower", "Higher", null, null, "12 semitones is an octave, 7 is a power chord, 5 is a fourth."],
  cents: ["Puts a copy very slightly out of tune, like two guitars that aren't quite the same.", "A touch flat", "A touch sharp", "Too much just sounds out of tune.", null, "5 to 15 thickens a clean sound nicely."],
  octdown: ["Adds a note one or two octaves below, like a bass player shadowing you.", "None", "Heavy and huge", null, null, "Play single notes: chords confuse it."],
  noise: ["The hiss and dirt of old gear.", "Clean", "Hissy and worn"],
  wow: ["Pitch that drifts, like a worn cassette.", "Steady", "Drunk", null, "wave"],
  headroom: ["How hard you can hit it before it gets dirty.", "Breaks up early: warm and gritty", "Stays clean however hard you play"],
  saturation: ["The warm squash of recording tape turned up loud.", "Clean", "Fat, soft, a bit dirty", null, "grow"],
  scale: ["Where this echo lands inside the main time, as a share of it.", "Early", "Right at the end", null, "gap", "75% against the main echo gives a dotted, U2-like bounce."],
  diffusion: ["Whether you hear separate echoes or one smooth cloud.", "Separate, clattery", "Smooth, foggy"],
  duck: ["Pulls the effect down while you play and lets it swell when you stop.", "The effect is always there", "The effect only fills the gaps", null, null, "Great for solos with lots of delay that still sound clear."],
  swell: ["Fades each note in, like rolling up your volume knob.", "Notes start as normal", "Notes creep in like a violin", null, "wave"],
  glide: ["How slowly one note slides to the next.", "Jumps straight there", "Slides, like a finger along the string"],
  duty: ["The width of the synth's buzz.", "Thin and nasal, like a reed", "Full and hollow, like an old video game"],
  drift: ["How sloppy and human it is.", "Tight as a machine", "Loose, a little different every time"],
  bias: ["How the lamp inside glows, which changes the throb's shape and colour.", null, null, null, null, "There's no right setting: sweep it slowly on a held chord."],
  blend: ["Mixes two sounds together, usually clean and dirty.", "Mostly the first", "Mostly the second", null, "mix"],
  shape: ["How it moves: a smooth sway or a hard switch.", "Smooth, rounded", "Abrupt, choppy", null, "wave"],
  steps: ["How many beats the pattern has before it starts over.", "Short, hypnotic", "Long, hard to predict", null, null, "4, 8 and 16 fit a normal song. 3, 5 and 7 roll across the beat."],
  steplevel: ["How much happens on this one beat of the pattern.", "Little or nothing", "A lot", null, null, "Make neighbours very different for a stronger rhythm."],
  bits: ["How rough and digital it sounds. Lower is older and crunchier.", "Broken video game", "Clean and modern"],
  bright: ["Extra sparkle on top.", "Plain", "Glassy"],
  subtract: ["Takes this part of the sound away. Turning it UP means LESS of it.", "Nothing taken away", "A lot taken away"],
  intensity: ["How strong the effect is.", "Just a hint", "Full on", null, "wave"],
  gateclose: ["How fast the gate shuts after you stop.", "Slams shut: tight metal stops", "Fades out: notes end naturally", null, null, "Turn it up if the ends of your notes get chopped."],
  gateshut: ["How quiet you must get before the gate shuts again.", "Stays open longer", "Shuts sooner", null, "line", "Keep it a little below Open threshold, or the gate stutters."],
  fall: ["How fast the sound dies away after the start.", "A short pluck", "A long, ringing note", null, "echo"],
  cutoff: ["Where the filter sits: the lower, the darker.", "Dark, muffled, like under water", "Bright and open"],
  synthwave: ["Picks the synth's raw sound, from soft and round to bright and buzzy.", null, null, null, null, "Hold one note and step through them."],
  modulation: ["Makes the tail or echoes sway in pitch, like a chorus.", "Still", "Lush, swirling", null, "wave"],
  // choices and switches
  boost: ["A kick of extra level, for solos or to push your amp."], clipping: ["Which kind of distortion you get: soft, hard, open or squashed. It also changes how loud it is.", null, null, null, null, "Play the same riff in each position, and match the level before you judge."],
  voice: ["Swaps the basic flavour of the sound, like changing to another amp or pedal.", null, null, null, null, "Set your other knobs first, then flip through on the same riff."], sync: ["The length as a note: 1/4 is one per beat, 1/8 two per beat. Dotted is longer, triplet shorter.", null, null, "It only counts while Tempo sync is on.", null, "1/8 dotted with one or two repeats is the famous U2 bounce."],
  temposync: ["Whether it keeps time with the song."], mode: ["Switches between versions of this effect.", null, null, null, null, "Flip through them on the same riff and pick by ear."],
  wave: ["How it moves: a smooth sway or a hard chop.", null, null, null, "wave"], direction: ["Which way it travels."], onoff: ["Switches this part in or out.", null, null, null, null, "Flip it while a chord rings and listen for what goes missing."],
  footswitch: ["What your foot does."], tail: ["What happens to the ringing sound when you switch the effect off."],
  key: ["The key of the song, so the added notes fit.", null, null, "In the wrong key the harmony sounds sour.", null, "Ask the singer, or find the note the song feels finished on."], musicalscale: ["Which harmony note is added to yours.", null, null, null, null, "A 3rd is the twin-guitar sound. A 5th is a power chord. An 8th is an octave."], pattern: ["Picks the rhythm it plays.", null, null, null, null, "Hold one chord and step through them."],
  slope: ["How sharply it cuts at the edge."], vowel: ["The mouth shape the filter makes here. It talks from one vowel to the other."], polarity: ["Turns the wave upside down. Alone you hear nothing; mixed with another signal it goes thin or wide."],
  dryswitch: ["Whether your plain guitar comes through next to the effect."], input: ["Which jack of the amp you're plugged into. Each has its own brightness and gain."],
  tracking: ["The choice between quick and clean: how fast it follows your playing."], voltage: ["How much power the pedal runs on."],
  tape: ["How fast the tape runs. Slow is dark and wobbly, fast is clear."], heads: ["Which echoes of the old tape machine you hear. Together they make a rhythm."],
};

// the MS-50G+'s own names, where a general rule would be wrong: "effect/control" first, then "kind/control", then the control
const OWN = (what, low = null, high = null, care = null, figure = null, tip = null) => [what, low, high, care, figure, tip];
const ZOOM_MODEL = {
  "Comp/ATTCK": OWN("Slow lets the pick attack through. Fast catches it."),
  "Plus DIST/Comp": "clipping", "DIST One/Comp": "clipping", "TB MK1.5/ATTCK": "gain", "NYC Muff/SUSTN": "gain", "OctFuzz/Boost": "gain", "SqueakDST/FLTR": "tone",
  "SweetDrv/Tone": "treble", "SweetDrv/Focus": "mid", "Zen O.DRV/Voice": "treble", "WaveSHPR/Shape": OWN("The character of the distortion.", "Smoother", "More folded and synthetic"),
  "Razor DRV/Edge": OWN("The tone of the distortion itself.", "Softer", "Sharper"), "1176 LMT/Input": OWN("How hard the signal is pushed into the limiter: this sets the amount of limiting.", "Light touch", "Heavy squash"),
  "1176 LMT/Output": "volume", "SlowATTCK/Time": "swell", "SlowATTCK/Curve": OWN("The shape of the fade-in.", "Even", "More curved"),
  "ZNR/Depth": OWN("How far the noise is turned down when you stop.", "A little", "Almost silent"), "NoiseGate/Depth": OWN("How far the sound is turned down when you stop.", "A little", "Almost silent"),
  "ZNR/Decay": "release", "NoiseGate/Decay": "release", "ZNR/THRSH": "gatethresh", "NoiseGate/THRSH": "gatethresh", "Slicer/THRSH": OWN("How loud you must play before the slicing starts.", "Light touch", "Hard picking"),
  "LowPassFL/FREQ": OWN("The lowest point of the filter.", "Darker rest position", "Brighter rest position"),
  "LowPassFL/Sense": OWN("How the filter follows your picking. The middle hardly moves; FST and SLW are fast and slow."),
  "EG Filter/FREQ1": OWN("The filter's position with the footswitch off.", "Dark", "Bright"), "EG Filter/FREQ2": OWN("The filter's position with the footswitch on.", "Dark", "Bright"),
  "StepFLTR/Shape": OWN("How each step rises and falls.", "Softer steps", "Harder steps"), "MATCH30/Cut": "subtract", "UK 30A/Tone Cut": "subtract",
  "ORG120/Color": "voice", "FD MASTER/Fat": OWN("Adds body to the amp's voice."), "XtasyBlue/STRUCT": OWN("Chooses the amp's voice and gain range."), "MS 800/Input": OWN("Low is the quieter input, High the hotter one."),
  "FD TWIN-R/BRGHT": OWN("Adds sparkle at the top. You notice it most with the gain low."), "Aco.Sim/Top": OWN("The string sound of an acoustic guitar.", "Softer strings", "Crisp strings"),
  "Aco.Sim/Body": OWN("The resonance of an acoustic guitar's body.", "Small body", "Big, boomy body"), "CloneCho/Depth": OWN("Two amounts of movement: 1 is mild, 2 is deep."),
  "Phaser/Color": OWN("How many stages the phaser has, and whether its effect is inverted. More stages sound richer."), "StonePha/Color": "voice",
  "TheVibe/Mode": OWN("Vibrato bends the pitch alone. Chorus blends it with your dry sound."), "SwellVibe/Rise": OWN("How long after picking the vibrato begins.", "Straight away", "Late, on held notes"),
  "Kick FLNG/Reset-F": OWN("Where the sweep starts again from.", "Lower", "Higher"), "GEMINOS/Tight": OWN("How closely the doubled guitars follow you.", "Loose, human", "Tight"),
  "GEMINOS/Mode": OWN("Mono or stereo (MN, ST), and how many extra guitars."), "RingMod/FREQ": OWN("The pitch that clashes with your note.", "Growl, tremolo", "Bells, metal", "Small moves change the sound a lot."),
  "AutoPan/Clip": OWN("How sharply the sound jumps between sides.", "Smooth sway", "Hard jumps"), "LoopRoll/Time": OWN("The length of the piece that repeats.", "A stutter", "A short loop"),
  "LoopRoll/Duty": OWN("How much of each repeat you hear.", "Short, chopped", "The whole piece"), "Sitar Sim/Bend": OWN("How far each note bends.", "Straight", "Deep bend"),
  "Sitar Sim/Buzz": OWN("The buzz of the sitar's bridge.", "Clean", "Buzzy"), "Sitar Sim/+1oct": OWN("How loud the added upper octave is.", "None", "Bright, shimmering"),
  "Bomber/Decay": OWN("How long the explosion lasts.", "A bang", "A long rumble"), "Bomber/TRGGR": OWN("What sets it off: your playing or the footswitch."),
  "LineSel/EFX LVL": OWN("The level sent on to the next effect.", "Quieter", "Louder"), "LineSel/OUT LVL": OWN("The level sent straight to the output.", "Quieter", "Louder"),
  "DualDelay/DlyMx": OWN("The balance between delay A and delay B.", "Mostly A", "Mostly B", null, "mix"), "DualDelay/Depth": OWN("How much the echoes waver. MN is mono, ST is stereo."),
  "SoftEcho/MOD": OWN("On: the echoes waver gently. Off: they stay still."), "SlapBackD/SubDv": OWN("The echo's note length when Time is on Sync. P-P puts a quarter note left and a dotted eighth right."),
  "Pitch DLY/Pitch": OWN("How far the echoes are shifted, in semitones.", "Down", "Up"), "HoldDelay/P-P": OWN("Mono keeps echoes in the middle. Ping-pong sends them left and right."),
  "HPS/Scale": OWN("The harmony's distance from your note: 3 is a third up, -3 a third down, m is minor."), "HPS/Key": "key", "PolyShift/Shift": "pitch",
  "PolyOct/Lo": "octdown", "PolyOct/Hi": OWN("How loud the added upper octave is.", "None", "Bright, organ-like"), "OctFuzz/Color": "voice", "TB MK1.5/Color": "voice",
  "EarlyRef/Shape": OWN("How the reflections rise and fall.", "Fade away", "Build up, like reverse"), "AirReverb/Reflect": OWN("How much sound bounces off the walls.", "Open air", "Hard walls"),
  "ORG Trem/Depth": OWN("How far the volume drops on each beat.", "Gentle sway", "Choppy", null, "wave"), "WarpPhase/Mode": OWN("Which way the phaser seems to travel."), "AutoWah/Mode": OWN("Whether the wah opens or closes when you pick."),
  "RectiDual/Mode": OWN("Vintage is rounder. Modern is tighter and more aggressive."), "DYN Drive/Mode": OWN("Combo is open. Stack is bigger and heavier."),
};
const ZOOM = {
  "+1oct": "level", ATTCK: "attack", BAL: "balance", Bass: "bass", Bass1: "bass", Boost: "boost", Cent: "cents", Color: "voice", Comp: "comp", DETCT: OWN("Where it listens for noise: at the guitar input, or at this effect's place in the chain."),
  Decay: "decay", Deep: OWN("Extra weight at the very bottom.", "Tight", "Deep, thumping"), Depth: "depth", Dry: "dry", DryMx: "dry", FREQ: "freq", Gain: "gain", Gain1: "gain", Gain2: "gain", Hi: "treble", "Hi-DMP": "hidamp",
  HiDMP: "hidamp", IN1: OWN("The gain of the amp's first input.", "Off or clean", "More drive"), IN2: OWN("The gain of the amp's second input.", "Off or clean", "More drive"), Input: "input", Lo: "bass", LoCut: "lowcut", LoDMP: "lodamp",
  MID: "mid", MdCut: "subtract", MidCut: "subtract", Mix: "mix", Mode: "mode", OCT1: "octdown", OCT2: "octdown", "ON/OFF": "footswitch", PRESENC: "presence", PTTRN: "pattern", "Pre DLY": "predelay", Presence: "presence", Q: "q", REL: "release",
  "REP A": "feedback", "REP B": "feedback", RESO: "resonance", Rate: "rate", Ratio: "ratio", Repeat: "feedback", SUSTN: "sustain", Sense: "sens", Size: "size", Speed: "rate", Step: "steps", THRSH: "threshold", TRBL1: "treble", Tail: "tail",
  Time: "time", TimeA: "time", TimeB: "time", Tone: "tone", Tone2: "tone", Treble: "treble", Type: OWN("The kind of filter: high-pass (HPF) thins, low-pass (LPF) darkens, band-pass (BPF) keeps the middle. 4 is steeper than 2."), VOL: "volume", Vol: "volume",
  Voice: "voice", Wave: "wave", Wet: "wet", Width: "spread",
};
const ZOOM_KIND = {
  "delay/Mode": OWN("Short and Long set the range of Time. Tempo makes the echoes follow the patch's tempo."),
};

// the HX One's names: exact first, then patterns
const HX = {
  Drive: "gain", Distortion: "gain", Fuzz: "gain", Bass: "bass", Mid: "mid", Treble: "treble", Presence: "presence", Tone: "tone", Tilt: "tone", Level: "volume", Output: "volume", Volume: "volume", Master: "volume",
  Mix: "mix", Blend: "blend", Feedback: "feedback", Regeneration: "feedback", Time: "time", Predelay: "predelay", Decay: "decay", Depth: "depth", Rate: "rate", Speed: "rate", Resonance: "resonance", Res: "resonance", Peak: "resonance",
  Manual: "manual", Sensitivity: "sens", Threshold: "threshold", Ratio: "ratio", Knee: OWN("How gradually compression sets in.", "Abrupt", "Smooth"), Attack: "attack", Release: "release", Sustain: "sustain", Damping: OWN("The point above which the tail fades faster.", "Dark tail", "Bright tail"),
  Spread: "spread", Width: "spread", Separation: "spread", Pan: "pan", Balance: "balance", Offset: "manual", Headroom: "headroom", Noise: "noise", "BBD size": OWN("The size of the delay chip. Smaller chips sound darker and rougher at long times."),
  Diffusion: "diffusion", Scale: "scale", Q: "q", Freq: "freq", Frequency: "freq", Interval: "pitch", Pitch: "pitch", Detune: "cents", Cents: "cents", Shape: "shape", Wave: "wave", Position: OWN("Where the pedal is in its travel.", "Heel down", "Toe down"),
  Intensity: "intensity", Modulation: "modulation", Mod: "modulation", Motion: "modulation", "Fine tune": "pitch", Octave: OWN("Which octave it plays in.", "Lower", "Higher"), Glide: "glide", Swell: "swell", Ducking: "duck", Saturation: "saturation",
  Steps: "steps", Fill: OWN("How many of the steps sound.", "Few", "Many"), Rotate: OWN("Which step the pattern starts on."), Pattern: "pattern", Taper: OWN("How the volume follows the pedal: even, or matched to how we hear."), Curve: OWN("How the volume follows the pedal: even, or matched to how we hear."),
  Sync: "sync", "Tempo sync": "temposync", Trails: "tail", Transport: OWN("Off slows the tape to a stop. On brings it back up to speed."), Freeze: OWN("Holds the sound that is ringing now."), Boost: "boost", Bright: "bright", Voice: "voice", Mode: "mode", Type: "mode",
  Version: "voice", Stage: OWN("How many stages the phaser has. More sounds richer."), Stages: OWN("How many stages the phaser has. More sounds richer."), Voices: OWN("How many copies are added. More is thicker."), Doubles: OWN("How many extra guitars are added."), Direction: "direction",
  Clipping: "clipping", Voltage: "voltage", Tracking: "tracking", Key: "key", Note: OWN("Which note it plays."), Shift: "musicalscale", Operation: OWN("What the pedal's bypass does: mute everything, mute the dry sound, or neither."), Source: OWN("Which input feeds the doubles."),
  Harmonic: OWN("Odd is hollow, even is fuller."), Detector: OWN("Whether the bands react separately or together."), "Tape speed": "tape", "Sample rate": "bits", "Bit depth": "bits", Sub: "octdown", "-1 octave": "octdown", "-2 octave": "octdown", Normal: "dry",
  Gate: "gatethresh", "Gate range": OWN("Authentic follows the original pedal's range. Extended reaches further."), Contour: OWN("How far the middle is scooped or pushed.", "Less", "More"), Focus: OWN("Tightens the sound around the middle.", "Wide", "Narrow"), Grit: "gain", Compress: "comp", Comp: "comp", Amount: "comp", "Peak reduction": "comp",
  Emphasis: OWN("Makes the compressor react more to high notes.", "Even", "Tames bright peaks"), Smart: OWN("Blends in a second, cleaner path to keep the low end.", "Less", "More"), Spectrum: "tone", Asymmetry: OWN("How unevenly the wave is clipped.", "Even", "Uneven, richer"), Color: "voice", Condition: OWN("How unstable the reverb is, from calm to wild."),
  Crossfeed: OWN("How much each side's echo feeds the other.", "Separate", "Woven together"), Flutter: "wow", "Wow/Flutter": "wow", Wobble: "wow", Slop: "drift", Stability: OWN("How steady the circuit is.", "Sputtering", "Steady"), Splice: OWN("How much you hear the tape's join pass by.", "None", "Clear bump"), Texture: OWN("How worn the tape is.", "Smooth", "Rough"),
  "Room size": "size", "Spring count": OWN("How many springs. More is denser."), Dwell: OWN("How hard the reverb is driven.", "Light", "Splashy"), Drip: OWN("How much the springs splash."), "Early reflections": OWN("How much of the first bounces you hear.", "Few", "Many"), Shimmer: OWN("Extra sparkle on top.", "None", "Glassy"), Shuffle: OWN("How often pieces are played out of order.", "In order", "Scrambled"),
  Reverse: OWN("How often pieces play backwards.", "Never", "Often"), Smoothing: OWN("How softly the pieces join.", "Clicks", "Smooth"), Boomerang: OWN("The pattern runs back again instead of starting over."), Ramp: OWN("How it changes from one speed to the other."), "Ramp time": OWN("How long the change between slow and fast takes.", "Quick", "Slow"), Range: "freq", Rise: "swell",
  "Rise time": "swell", "Rise time switch": OWN("On: the effect fades in when switched on."), "Rise/fall": OWN("On: the pitch slides up when pressed and back when released."), Warp: OWN("How uneven the throb is.", "Even", "Lopsided"), "Lamp bias": "bias", Lag: "release", LFO: OWN("How much the slow wave moves the effect.", "Still", "Strong movement"), Envelope: "sens", Phasing: "depth", Recycle: "onoff", Retrigger: OWN("Starts the effect again."), Enable: "onoff",
  Reference: OWN("Which note it follows when you play several."), Phase: OWN("Shifts one side's timing against the other. Changes how wide it feels."), Stereo: OWN("True keeps left and right apart. Classic works like the original."), Oscillator: "onoff", Thick: "onoff", First: OWN("The time of the first echo.", "Short", "Long"), Last: OWN("The time of the last echo.", "Short", "Long"), Delay: "time",
  Start: "vowel", End: "vowel", Auto: OWN("How it moves by itself."), Body: OWN("The resonance of a guitar's body.", "Small", "Big"), Top: OWN("The crispness of the strings.", "Soft", "Crisp"), AM: "onoff", "AM/FM": "blend", Enhance: "resonance", Grunt: OWN("How much low end goes into the distortion."), Fuzzing: "gain", Root: "level", Space: OWN("The sense of room around the sound.", "Close", "Far"), Filter: "tone",
  "Auto EQ": OWN("How much the echoes' tone adjusts itself.", "None", "Strong"), "Head switch": "heads", "Heads 1-2": "heads", "Heads 3-4": "heads", "Control select": OWN("What moves the flanger: a slow wave, your picking, or your hand."), "Pluck type": OWN("How the strings are plucked."), "Q trim": "q", "LR in swap": OWN("Swaps left and right."), "Pitch blend": "blend", "FX level": "wet", "Wet level": "wet", Cutoff: "freq",
  "Filter preset": OWN("A ready-made filter setting."), "Filter type": OWN("The kind of filter."), "FM 3 to 1": OWN("How much oscillator 3 bends oscillator 1.", "Pure", "Metallic"), "Filter gain": "band", "Delay div": OWN("How finely the delay is cut into pieces.", "Long pieces", "Tiny pieces"), "Slice fdbk": "feedback", "Seq drift": "drift", "Rotor drift": "drift", "Rand depth": "drift", "Rand speed": "rate", "Freeze LFO": OWN("Stops the sweep where it is."),
  "Feedback type": OWN("The interval the feedback note jumps to."), "Dynamic type": OWN("Ducking lowers the echoes while you play. Gating cuts them when you stop."), "Dry through": "dryswitch", "Dry kill": "dryswitch", "Late dry": "dry", "Peak type": "voice", "Curve type": "shape", "Volume trim": "volume", "Volume sensitivity": OWN("How much your playing level changes the filter.", "Little", "Much"),
  "Fast speed": "rate", "Slow speed": "rate", "Horn depth": "depth", "Speaker blend": OWN("The balance between the horn and the drum.", "Mostly drum", "Mostly horn", null, "mix"), "Step time": "time", "Hold time": OWN("How long the gate stays open after you stop.", "Closes at once", "Waits"), Center: "level", "Chorus rate": "rate", "CV decay": "release", "CV dynamics": "sens", "CV tracking": "direction", "Envelope lag": "release", "Max delay": "manual",
  "Envelope depth": OWN("How far each note opens the filter.", "Closes it", "Opens it wide"), "Return time": OWN("How long the pitch takes to come back.", "Instant", "Slow slide"), "Shift time": OWN("How long the pitch takes to get there.", "Instant", "Slow slide"), "Return curve": OWN("How the slide speeds up on the way back."), "Shift curve": OWN("How the slide speeds up on the way there."),
  "Pull diode": "clipping", "Push diode": "clipping", "R polarity": "polarity", "Deck 2 pol": "polarity", "Low cut": "lowcut", "High cut": "highcut", "Bass cut": "subtract", "Treble cut": "subtract", "HP filter": "lowcut", "LP filter": "highcut", "Low boost": "onoff", Attackness: "attack", "Fc low": "lowcut", "Fc high": "highcut", Xover: OWN("The point that splits the low part from the high part.", "Lower", "Higher"),
  "Min freq": OWN("The lowest point it reaches.", "Lower", "Higher"), "Max freq": OWN("The highest point it reaches.", "Lower", "Higher"), "Start freq": OWN("Where the sweep starts.", "Lower", "Higher"), "Freq depth": "depth", "Filter Q": "q", "FM duty": "duty", "Duty cycle": "duty", "Release offset": OWN("How far below the start level it lets go.", "Close", "Far"),
};
const PATTERNS = [
  [/^[\d.]+ k?Hz$/, "band"], [/^Switch \d$/, "onoff"], [/^Level \d$/, "steplevel"], [/^Step \d$/, "steplevel"], [/(enable|boost)$/i, "onoff"], [/slope$/, "slope"], [/^Tempo sync/, "temposync"], [/^Sync/, "sync"],
  [/threshold$|thresh$/i, "threshold"], [/\bkey$/, "key"], [/^(Clipping|Gain mod)/, "clipping"], [/^(LFO manual|LFO preset|LFO on)$/, "onoff"], [/(wave|LFO|Osc \d) ?shape$/i, "wave"], [/^FM shape$|^Shape/, "shape"], [/^FM amount$/, "intensity"],
  [/\bpan( [AB])?$/i, "pan"], [/^Mod mode$/, "mode"], [/(level|vol)$/i, "level"], [/^Tap \d scale$|scale$/i, "scale"], [/(shift)$/, "musicalscale"], [/(feedback|Feedback [AB])$/i, "feedback"], [/^Feedback gain$/, "gain"], [/(^| )(rate|speed)$/i, "rate"], [/(^| )depth( \d)?$|^Motion range$/i, "depth"], [/mix$/i, "mix"],
  [/^(Delay|Time) ?[\dAB]$|time$/, "time"], [/decay$/, "decay"], [/^(Sample|Bit)/, "bits"], [/^(Lo|Hi|Low|High|Mid|Notch|Low shelf|High shelf|Hi mid|Lo mid)( shelf)?( gain)?$/, "band"], [/^(Gain \d|.*gain)$/i, "gain"], [/\bQ$/, "q"], [/(freq)$/i, "freq"], [/octave$/, "pitch"], [/oct$/, "onoff"],
  [/pitch|^Interval|^Pitch/i, "pitch"], [/^Cents/, "cents"], [/^Saturate/, "saturation"], [/^Presence/, "presence"], [/tone( \d)?$/i, "tone"], [/^Wow/, "wow"], [/^Dyn attack$/, "attack"], [/^Dyn release$/, "release"], [/^Tap\dPan$/, "pan"], [/^Envelope input$/, "sens"], [/^Fuzz type$/, "voice"],
];
const HX_KIND = {
  "dynamics/Decay": "gateclose", "dynamics/Threshold": "threshold", "dynamics/Open threshold": "gatethresh", "distortion/Open threshold": "gatethresh", "distortion/Decay": "gateclose",
  "dynamics/Close threshold": "gateshut", "distortion/Close threshold": "gateshut", "pitch/Decay": "fall", "filter/Decay": "release", "delay/Decay": "fall", "pitch/Attack": "swell", "delay/Attack": "swell",
  "volume/Gain": "band", "pitch/Pitch": "pitch", "pitch/Freq": "cutoff", "pitch/Frequency": "cutoff", "filter/Frequency": "cutoff", "wah/Frequency": "cutoff", "pitch/Shape": "wave", "pitch/Wave": "synthwave", "filter/Drive": "gain",
  "reverb/Shape": OWN("How the reverb rises and falls after the note, instead of just fading."), "filter/Range": OWN("Whether it quacks low or high."), "reverb/Intensity": OWN("How much of the special ingredient is in the tail.", "Plain reverb", "Full on"),
  "distortion/Attack": OWN("The bite at the front of each note."), "distortion/Noise": "noise", "volume/Position": OWN("The volume, as a pedal's position.", "Heel down, quiet", "Toe down, full"), "wah/Position": OWN("Where the wah is in its sweep.", "Heel down, dark", "Toe down, bright"),
  "wah/Level": "volume", "filter/Pattern": "pattern", "reverb/Scale": OWN("How fast this part of the tail fades compared with the rest.", "Shorter", "Longer"), "eq/Body": OWN("The resonance of an acoustic guitar's body.", "Small body", "Big body"),
  "dynamics/Low gain": "band", "distortion/Filter": OWN("Rolls off the highs.", null, null), "delay/Scale": "scale", "reverb/Time": "decay",
};
const HX_MODEL = {
  "Barberpole/Mode": OWN("Which way the endless swoosh travels. It's the barber's-pole trick: it seems to move forever and never gets there."), "Barberpole/Speed": OWN("How fast the endless swoosh climbs or falls.", "A slow, creeping rise", "A fast spin", null, "wave"),
  "Barberpole/Feedback": "resonance", "Pillars/Mode": OWN("Three kinds of overdrive in one pedal. They differ a lot in loudness, so set Level again after you switch."), "Teemah!/Clipping": OWN("Three kinds of overdrive: they differ in how squashed and how loud they are.", null, null, null, null, "Play the same riff in each position and trust your ears."),
  "Compulsive Drive/Version": OWN("Which version of the original pedal it copies: V2 or V4. The difference is small."), "Compulsive Drive/Peak type": OWN("The little switch on the original: fuller, or louder and brighter."), "Wringer Fuzz/Fuzz type": OWN("Two different fuzzes in one pedal.", null, null, null, null, "Try both with the same settings: one usually suits your guitar better."),
  "Horizon Drive/Attack": OWN("How tight it is: higher positions cut more lows before the distortion.", "Fat and loose", "Tight and percussive, for fast metal riffs"), "Thrifter Fuzz/Thick": OWN("Adds body to the fuzz."), "Clawthorn Drive/Low boost": OWN("Extra low end: useful for bass and drop tunings."),
  "Clawthorn Drive/Fuzz": OWN("Switches the fuzz half of the pedal in."), "Clawthorn Drive/Fuzz oct": OWN("Adds a screaming note an octave above to the fuzz."), "Obsidian 7000/Distortion": OWN("Switches the dirt in. Off leaves only the EQ working."), "Obsidian 7000/Grunt": OWN("How much of the low end goes into the distortion."), "Obsidian 7000/Attack": OWN("How much of the high end goes into the distortion."),
  "Obsidian 7000/Blend": OWN("Your clean sound against the distorted one.", "Clean", "All dirt", null, "mix", "Around half keeps the punch of the clean sound under the dirt."), "Vital Dist/Octave": OWN("How much of a note an octave above is mixed in.", "None", "Ripping, synth-like"),
  "Industrial Fuzz/Oscillator": OWN("Lets the fuzz squeal by itself when you stop playing. It's meant to misbehave."), "Horizon Gate/Mode": OWN("Tunes the gate for the instrument you're playing."), "LA Studio Comp/Type": OWN("How firm it is."), "Acoustic Sim/Mode": OWN("Which acoustic guitar your electric pretends to be."), "Stereo Imager/Mode": OWN("What you've plugged in: one cable, or two."),
  "60s Bias Trem/Mode": OWN("Whether the volume throbs or the pitch wobbles."), "Multi Pass/Mode": OWN("Two ways the six echoes repeat.", null, null, null, null, "Turn Feedback up and flip between them."), "Trinity Chorus/Mode": OWN("Mono, or spread over three places: left, middle and right."), "Trinity Chorus/LFO preset": OWN("Switches in a ready-made movement."), "Trinity Chorus/LFO manual": OWN("Switches in the movement you set with Rate and the depth knobs."),
  "Dynamix Flanger/Recycle": OWN("Feeds the flanger back into itself: more jet, more metal."), "Dynamix Flanger/Phasing": OWN("Swaps between two flavours of whoosh."), "Dynamix Flanger/Speed": OWN("How fast it sweeps. It only does something when Control select is on LFO.", "A slow jet", "A fast warble", null, "wave"),
  "AM Ring Mod/AM": OWN("Keeps some of your own note in the clang, so it's easier to play in tune."), "Pebble Phaser/Color": OWN("The one switch on the original: softer or deeper."), "Poly Sustain/Attack": "swell", "Feedbacker/Attack": OWN("How long the howl takes to build up, as if you'd walked up to your amp.", "Straight away", "Slowly grows"), "Feedbacker/Release": OWN("How long the howl takes to die.", "Cuts off", "Lingers"),
  "Feedbacker/Feedback gain": OWN("How strong the howl is.", "In the background", "Screaming"), "Feedbacker/Feedback type": OWN("Which note howls back at you."), "Feedbacker/Silence thresh": OWN("How quiet it must get before the howl gives up.", "Holds on to the end", "Gives up early", null, "line"), "Feedbacker/Onset thresh": OWN("How hard you must pick for it to count as a new note.", "Every touch", "Only hard picks", null, "line"), "Feedbacker/Offset thresh": OWN("How far a note must fade before it counts as over.", "Later", "Sooner", null, "line"),
  "Particle Verb/Condition": OWN("How dangerous the reverb is."), "Shimmer/Type": OWN("Two flavours of the angelic high tail."), "Cosmos Echo/Mode": OWN("Which of the three playback heads you hear. More heads make a rhythm, not just an echo."), "Asheville Pattrn/Envelope": OWN("How the pattern's steps join up.", "Soft: they melt together", "Short: they tick and pulse"), "Asheville Pattrn/Voice": OWN("Which range of notes the eight filters work on."),
  "Slow Filter/Mode": OWN("Whether each note opens up or closes down."), "V Tron/Mode": OWN("How it moves between the two vowels."), "Mutant Filter/Mode": OWN("What the quack is made of."), "Mutant Filter/Drive": OWN("Which way it moves when you pick."), "Autofilter/Mode": OWN("What the filter keeps."), "Frequency Shift/Mode": OWN("Which way the sound is pushed out of tune."), "Frequency Shift/Freq": OWN("How far every part of the sound is moved. It isn't a pitch shifter: chords turn into bells and robots.", "A slow phasing throb", "Clangy, robotic"),
  "Voice Box/Auto": OWN("Picks how it talks by itself.", null, null, null, null, "Hold a chord and step through 1 to 4."), "V Tron/Speed": OWN("How fast it says its vowels.", "A slow yawn", "Quick chatter"), "Voice Box/Speed": OWN("How fast it says its vowels.", "A slow yawn", "Quick chatter"),
  "3 OSC Synth/Envelope": OWN("How strongly your picking drives this envelope.", "Steady", "Follows your picking"), "3 OSC Synth/Decay": OWN("How long the sound takes to fall to its sustain level.", "Quick pluck", "Slow fall"),
  "3 OSC Synth/Sustain": OWN("The level held while the note rings.", "Fades to nothing", "Stays up"), "3 OSC Synth/Attack": OWN("How long the sound takes to come in.", "At once", "Fades in"),
};

const look = (v) => {
  const c = typeof v === "string" ? C[v] : v;
  return c ? { what: c[0], low: c[1] ?? null, high: c[2] ?? null, care: c[3] ?? null, figure: c[4] ?? null, tip: c[5] ?? null, concept: typeof v === "string" ? v : null } : null;
};
export function explain(pedal, { kind, model, name }) {
  if (pedal === "ms50g") return look(ZOOM_MODEL[`${model}/${name}`] ?? ZOOM_KIND[`${kind}/${name}`] ?? ZOOM[name] ?? (/^[\d.]+k?Hz$/.test(name) ? "band" : null) ?? NONE);
  return look(HX_MODEL[`${model}/${name}`] ?? HX_KIND[`${kind}/${name}`] ?? HX[name] ?? PATTERNS.find(([re]) => re.test(name))?.[1] ?? NONE);
}
const NONE = "";

// Starting points: kind -> [name, what it is, {concept: share of the control's range 0..1, or {ms}}]. Only controls the
// effect has are moved (AC20); times only where the control is in milliseconds.
const STARTS = {
  delay: [["Slapback", "One short echo, rockabilly style", { time: { ms: 110 }, feedback: 0.08, mix: 0.35 }], ["Lead lines", "Longer, a few soft repeats", { time: { ms: 420 }, feedback: 0.34, mix: 0.3 }], ["Endless wash", "Long, with lots of repeats", { time: { ms: 650 }, feedback: 0.72, mix: 0.5 }]],
  reverb: [["Just a room", "Short and close", { decay: 0.2, mix: 0.2 }], ["Ballad", "A soft tail behind the notes", { decay: 0.45, mix: 0.35 }], ["Ambient", "Long and deep", { decay: 0.85, mix: 0.6 }]],
  distortion: [["Edge of breakup", "Clean until you dig in", { gain: 0.2, tone: 0.5 }], ["Rhythm crunch", "Full chords, still clear", { gain: 0.45, tone: 0.5 }], ["Singing lead", "Thick and sustained", { gain: 0.75, tone: 0.45 }]],
  amp: [["Clean", "Headroom for chords", { gain: 0.2, bass: 0.5, mid: 0.5, treble: 0.55 }], ["Classic rock", "Crunch with middle", { gain: 0.55, bass: 0.45, mid: 0.65, treble: 0.55 }], ["Heavy rhythm", "Tight and loud", { gain: 0.75, bass: 0.45, mid: 0.45, treble: 0.6 }]],
  modulation: [["Barely there", "A little movement", { rate: 0.2, depth: 0.25, mix: 0.35 }], ["Slow and wide", "Lush clean chords", { rate: 0.12, depth: 0.65, mix: 0.5 }], ["Fast shimmer", "Quick, obvious wobble", { rate: 0.6, depth: 0.5, mix: 0.5 }]],
  dynamics: [["Gentle", "Evens out clean picking", { comp: 0.3, sens: 0.3, sustain: 0.3 }], ["Funk snap", "Short and lively", { comp: 0.5, sens: 0.6, sustain: 0.4 }], ["Long sustain", "Notes that keep ringing", { comp: 0.8, sens: 0.9, sustain: 0.8 }]],
};
// controls: [{concept, min, max, toMs(v) | null, fromMs(ms) | null, key}] of number controls -> [{name, about, set: [{key, value}]}]
export function startingPoints(kind, controls) {
  return (STARTS[kind] ?? []).map(([name, about, recipe]) => {
    const set = [];
    for (const c of controls) {
      const r = recipe[c.concept];
      if (r === undefined) continue;
      if (typeof r === "object") { const v = c.fromMs ? c.fromMs(r.ms) : null; if (v !== null) set.push({ key: c.key, value: v }); }
      else set.push({ key: c.key, value: c.min + r * (c.max - c.min) });
    }
    return { name, about, set };
  }).filter((s) => s.set.length > 1);
}
