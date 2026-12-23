// What a control does, on a card beside it while the mouse rests on it (docs/ux AC18): the panel's explanation without
// opening the panel. Mouse only: the keyboard and touch have the line in the bottom bar and the panel (?). It never takes a
// click, and goes away as soon as the control is used.
import { el } from "./hx/dom.js";
import { explanation } from "./panel.js";

const REST_MS = 350, AGAIN_MS = 60;   // the first card waits for the mouse to rest; going from one control to the next doesn't
const KEEP_MS = 400, GAP = 8, EDGE = 8;

// aboutOf(root): what panel.js's about is for the control `root`, or null
export function createHover(aboutOf) {
  let over = null, card = null, timer = null, left = -Infinity;
  const watch = new MutationObserver(() => { if (!over?.isConnected) hide(); });
  function hide() {
    clearTimeout(timer);
    over = null;
    if (!card) return;
    card.remove();
    card = null;
    left = performance.now();
    watch.disconnect();
  }
  function show() {
    const a = over?.isConnected ? aboutOf(over) : null;
    if (!a) return;
    card = el("div", `hover-card cat-${a.kind}`);
    card.setAttribute("aria-hidden", "true");  // the control's own name and the panel say it to a screen reader
    card.append(el("h3", null, a.title), ...explanation(a));
    document.body.append(card);
    // under the control, or above it where there's no room; never past the window's edges
    const r = over.getBoundingClientRect(), w = card.offsetWidth, h = card.offsetHeight;
    const below = r.bottom + GAP, fits = below + h <= innerHeight - EDGE;
    card.style.left = `${Math.max(EDGE, Math.min(innerWidth - w - EDGE, r.left + r.width / 2 - w / 2))}px`;
    card.style.top = `${Math.max(EDGE, fits ? below : r.top - GAP - h)}px`;
    watch.observe(document.getElementById("main"), { childList: true, subtree: true });
  }
  document.addEventListener("pointerover", (e) => {
    if (e.pointerType !== "mouse" || e.buttons) return;
    const at = e.target instanceof Element ? e.target.closest("#main .ctl") : null;
    if (at === over) return;
    hide();
    over = at;
    if (at) timer = setTimeout(show, performance.now() - left < KEEP_MS ? AGAIN_MS : REST_MS);
  });
  // used, or the page moves under it: gone until the mouse comes back to a control
  const used = () => { const at = over; hide(); over = at; };
  for (const on of ["pointerdown", "wheel", "keydown", "scroll"]) document.addEventListener(on, used, { capture: true, passive: true });
  document.documentElement.addEventListener("pointerleave", hide);
}
