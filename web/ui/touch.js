// What a finger needs that a mouse doesn't (docs/ux/phone.md): whether this is a phone, buzzes, and a screen that stays on.
export const PHONE = "(max-width: 900px), (max-height: 500px)";  // the same in the stylesheets
export const isPhone = () => matchMedia(PHONE).matches;
export const byThumb = () => isPhone() || matchMedia("(pointer: coarse)").matches;  // a phone or a tablet: the big slider; a laptop's touch screen has a mouse too
export const isFinger = (e) => e.pointerType === "touch" || e.pointerType === "pen";

// ---- buzzes: only while the page is used by touch, only in browsers that can (Chrome on Android), never needed to know what happened
const BUZZ = { tick: 12, done: 45, fail: [60, 90, 60] };  // milliseconds; how strong is up to the phone
let finger = false, wanted = true;
globalThis.document?.addEventListener("pointerdown", (e) => { finger = isFinger(e); }, true);
export const canBuzz = () => typeof globalThis.navigator?.vibrate === "function" && matchMedia("(any-pointer: coarse)").matches;
export const wantBuzz = (on) => { wanted = on; };
export function buzz(kind) { if (finger && wanted && canBuzz()) navigator.vibrate(BUZZ[kind]); }

// a value on its way from a to b: felt where it gets to an end, or to the setting it normally has
export function feel(p, a, b) {
  const d = p.default, normal = typeof d === "number" && a !== d && (a < d) !== (b < d) || b === d;
  if (a !== b && (b === p.min || b === p.max || normal)) buzz("tick");
}

// ---- the screen stays on while `why` needs it: stage view, a save, a restore. The browser lets go when the page is hidden
const needs = new Set();
let lock = null, asking = false;
async function hold() {
  if (asking || lock || !needs.size || document.visibilityState !== "visible") return;
  asking = true;
  try {
    const got = await navigator.wakeLock?.request("screen");
    lock = got ?? null;
    got?.addEventListener?.("release", () => { if (lock === got) lock = null; });
  } catch { lock = null; }  // not allowed: everything still works
  asking = false;
  if (!needs.size) letGo();  // over before it was granted
}
function letGo() { const was = lock; lock = null; was?.release().catch(() => {}); }
export function stayAwake(why, on) {
  if (on) { needs.add(why); hold(); } else { needs.delete(why); if (!needs.size) letGo(); }
}
globalThis.document?.addEventListener("visibilitychange", hold);
