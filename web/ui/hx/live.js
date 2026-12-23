// The HX One's live controls (docs/ux AC14; approved r2-hx.png): On/Off, Bypass, FLUX, Tap and Exp on the plate, the
// tuner in the top bar, and what the pedal's screen shows (More). They only send control changes. The pedal reports none of
// this back, so only Bypass and the tuner, which are set and not toggled, show what this page last sent.
import { button, el } from "./dom.js";

const EXPFS4 = "Works when the pedal's Pedal Jack setting is ExpFS4";
export const HOME = 0, PRESETS = 1, TUNER = 2;

// send({num, value}) is a control change; changed() is told when what's sent differs. Returns {press, buttons(), exp(), view,
// show(view), bypassed}: buttons() and exp() are the same elements every time, so drawing the plate again keeps their state
export function createLiveControls(send, changed) {
  const sent = { bypass: false, view: HOME };
  const press = {
    power: () => send({ num: 1, value: 127 }),
    bypass() { sent.bypass = !sent.bypass; bypass.setAttribute("aria-pressed", String(sent.bypass)); send({ num: 4, value: sent.bypass ? 0 : 127 }); changed(); },
    flux: () => send({ num: 2, value: 127 }),
    tap: () => send({ num: 93, value: 127 }),
  };
  const make = (text, title, run) => { const b = button(text, "plate-btn", run); b.title = title; return b; };
  const bypass = make("Bypass", "Bypass or engage the pedal (CC4)", press.bypass);
  bypass.setAttribute("aria-pressed", "false");
  const all = [make("On/Off", "Turn the effect on or off (CC1)", press.power), bypass, make("FLUX", "Press or release FLUX (CC2)", press.flux), make("Tap", "Tap the tempo (CC93)", press.tap)];
  const input = el("input"), exp = el("label", "exp");
  input.type = "range"; input.min = "0"; input.max = "127"; input.step = "1"; input.value = "64";
  input.setAttribute("aria-description", EXPFS4);
  input.addEventListener("input", () => send({ num: 3, value: Number(input.value) }));
  exp.title = EXPFS4;
  exp.append("Exp", input);
  return { press, buttons: () => all, exp: () => exp,
    get view() { return sent.view; }, get bypassed() { return sent.bypass; },
    show(view) { sent.view = view; send({ num: 5, value: view }); changed(); } };
}
