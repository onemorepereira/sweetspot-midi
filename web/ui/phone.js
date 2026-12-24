// The page on a phone (docs/ux/phone.md): what the top bar leaves out is in its Menu, a tap on a control opens its
// explanation with the big slider, and the phone's Back closes what is open before it leaves the page. Both pages use it.
import { $, button, el } from "./hx/dom.js";
import { closeMenu, openMenu } from "./menu.js";
import { showList } from "./drawer.js";
import { justSlid } from "./knob.js";
import { PHONE, buzz, byThumb, canBuzz, isFinger, isPhone, wantBuzz } from "./touch.js";

const shown = (b) => b && !b.classList.contains("hidden");
// the bar has no room for it here: "HX One · firmware 3.83"
const firmware = () => { const v = $("status").dataset.firmware; return v ? [{ hint: `${$("dev-name").textContent} · firmware ${v}` }] : []; };
$("btn-menu").addEventListener("click", () => openMenu(() => $("btn-menu"), () => [...firmware(), ...["btn-stage", "btn-tuner", "btn-backups", "btn-settings", "btn-log", "btn-about", "btn-help", "btn-device"].map($).filter(shown)
  .map((b) => ({ text: b.id === "btn-device" ? `Switch to ${b.textContent}` : b.textContent, disabled: b.disabled, run: () => $(b.id)?.click(),
    ...(b.id === "btn-tuner" ? { checked: b.getAttribute("aria-pressed") === "true" } : {}) }))]));

// buttons of the title row a phone has no room for, as items of its More menu
export function folded() {
  return [...document.querySelectorAll("#main .head .btn:not(.hidden, .step-patch)")].filter((b) => getComputedStyle(b).display === "none")
    .map((b) => ({ text: b.textContent, disabled: b.disabled, run: () => b.click() }));
}
// the arrows beside the name: list() is [n] in order, go(n)
export function stepButtons(n, list, go) {
  const make = (sign, label, dir) => {
    const to = () => { const all = list(); return dir < 0 ? all.filter((x) => x < n).at(-1) : all.find((x) => x > n); };
    const b = button(sign, "btn ghost step-patch", () => { const t = to(); if (t !== undefined) go(t); });
    b.setAttribute("aria-label", label);
    b.dataset.f = `step${dir}`;
    b.disabled = to() === undefined;
    return b;
  };
  return [make("‹", "Previous", -1), make("›", "Next", 1)];
}

// a tap on a knob, its value or a control's name: open(root). Switches and lists work by themselves
export function onTap(open) {
  document.addEventListener("click", (e) => {
    if (!isFinger(e) || !byThumb() || !(e.target instanceof Element)) return;
    const root = e.target.closest("#main .ctl, #tempo");
    if (!root || e.target.closest(".seg, .list, input")) return;
    e.preventDefault();
    e.stopPropagation();
    if (!justSlid()) open(root);
  }, true);
}

// ---- the phone's Back (CloseWatcher; a dialog has its own). The last opened goes first
const LAYERS = [
  [".menu", closeMenu],
  ["#effect-picker, #model-browser", (n) => n.querySelector(".picker-close")?.click()],
  ["#stage", (n) => n.querySelector('[data-f="leave"]')?.click()],
  [".set-drawer", (n) => n.querySelector(".set-x")?.click()],
  ["#rail.open", () => showList(false)],
  ["#explain", (n) => n.querySelector('[data-f="x"]')?.click()],
];
const topmost = () => { for (const [sel, close] of LAYERS) { const n = document.querySelector(sel); if (n) return () => close(n); } return null; };
let watcher = null;
function watch() {
  const open = isPhone() && topmost();
  if (open && !watcher) {
    watcher = new globalThis.CloseWatcher();
    watcher.onclose = () => { watcher = null; topmost()?.(); watch(); };
  } else if (!open && watcher) { const w = watcher; watcher = null; w.onclose = null; w.destroy(); }
}
if (globalThis.CloseWatcher) {
  const seen = new MutationObserver(watch);
  for (const n of [document.body, $("body")]) seen.observe(n, { childList: true });
  seen.observe($("rail"), { attributes: true, attributeFilter: ["class"] });
  matchMedia(PHONE).addEventListener("change", watch);
}

// ---- whether it buzzes: kept for this browser, the same for both pedals
let store = null, on = true;
export async function openBuzz(s) {
  store = s;
  try { on = (await s?.get("ui:phone"))?.buzz !== false; } catch { on = true; }  // can't be read: as it is at first
  wantBuzz(on);
}
// its row in both settings drawers; nothing where the browser can't buzz
export function buzzRow(onfail) {
  if (!canBuzz()) return [];
  const row = el("div", "set-row"), left = el("div", "set-label"), name = el("div", null, "Buzz"), g = el("div", "set-seg");
  name.id = "set-l-buzz";
  left.append(name, el("div", "set-hint", "A short buzz when a knob reaches its normal setting or an end, and when the pedal has done what you asked"));
  g.setAttribute("role", "radiogroup");
  g.setAttribute("aria-labelledby", name.id);
  const both = [["OFF", false], ["ON", true]].map(([text, v]) => {
    const b = button(text, null, () => {
      on = v; wantBuzz(v); show(); buzz("done");
      Promise.resolve(store?.put("ui:phone", { v: 1, buzz: v })).catch(onfail);
    });
    b.setAttribute("role", "radio");
    b.dataset.f = b.dataset.key = `buzz:${text}`;
    return [b, v];
  });
  const show = () => { for (const [b, v] of both) b.setAttribute("aria-checked", String(v === on)); };
  show();
  g.append(...both.map(([b]) => b));
  row.append(left, g);
  return [el("h3", "set-sec", "THIS PHONE"), row];
}
