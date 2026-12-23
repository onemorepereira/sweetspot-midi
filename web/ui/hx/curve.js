// The small drawing of a FLUX ramp's curve (docs/hxone-ui U10; flux.js shows it). Pure: no DOM
// (webtests/hx_knob.test.js).
import { FLUX_PARAMS } from "./format.js";

export const W = 152, H = 76;  // the drawing's size, in pixels
const PAD = 6, POINTS = 24, LINEAR = 5;

// how far the ramp has come (0 to 1) at time t (0 to 1): Slow starts slowly, Fast quickly. The pedal draws its curves
// without a scale, so how much each step bends is only Sweetspot's picture of it
export const ramp = (code, t) => { const bend = 1 + 0.4 * Math.abs(code - LINEAR); return t ** (code <= LINEAR ? bend : 1 / bend); };
// the curve as an SVG path: rising for On, falling for Off; nothing for a code that isn't known
export function curvePath(code, falling) {
  const { min, max } = FLUX_PARAMS.on_curve;
  if (!(code >= min && code <= max)) return "";
  const at = (i) => {
    const t = i / POINTS, up = ramp(code, t);
    return `${(PAD + t * (W - 2 * PAD)).toFixed(2)} ${(PAD + (falling ? up : 1 - up) * (H - 2 * PAD)).toFixed(2)}`;
  };
  return `M${Array.from({ length: POINTS + 1 }, (_, i) => at(i)).join("L")}`;
}
