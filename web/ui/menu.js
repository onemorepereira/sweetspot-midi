// The one pop-up menu of the page (a row's or a pedal's ⋯, More). It lives outside what it belongs to, so a redraw of the
// list or the board doesn't take it away.
import { button, el } from "./hx/dom.js";

let open = null;  // {box, anchor(), items(), list: what it shows now}
let held = false;  // pressed: an item replaced between press and release would lose the click

// anchor(): the button it belongs to, found again after a redraw (null once it is gone). items(): [{text, run, disabled,
// danger, checked, hint, code}], null for a line between
export function openMenu(anchor, items) {
  if (open && open.anchor() === anchor()) { closeMenu(); return; }
  closeMenu();
  const box = el("div", "menu");
  box.setAttribute("role", "menu");
  open = { box, anchor, items };
  fill();
  document.body.append(box);
  place();
  anchor()?.setAttribute("aria-expanded", "true");
  box.addEventListener("keydown", onKey);
  box.tabIndex = -1;
  (box.querySelector("button:not(:disabled)") ?? box).focus({ preventScroll: true });
}

function fill() {
  open.list = open.items();
  open.box.replaceChildren(...open.list.map((it, i) => {
    if (it === null) return el("hr");
    if (it.hint) return el("div", "hint", it.hint);
    if (it.code) return el("code", null, it.code);
    const b = button(it.text, it.danger ? "danger-item" : null, () => {
      const a = open?.anchor(), { run } = open?.list[i] ?? it;
      closeMenu();
      a?.focus({ preventScroll: true });  // a dialog that opens then gives the focus back to it
      run();
    });
    b.setAttribute("role", it.checked === undefined ? "menuitem" : "menuitemcheckbox");
    if (it.checked !== undefined) b.setAttribute("aria-checked", String(it.checked));
    b.disabled = Boolean(it.disabled);
    return b;
  }));
}

function place() {
  const a = open.anchor();
  if (!a) { closeMenu(); return; }
  const r = a.getBoundingClientRect(), m = open.box.getBoundingClientRect();
  const left = Math.min(Math.max(8, r.right - m.width), innerWidth - m.width - 8);
  const below = r.bottom + 4 + m.height <= innerHeight - 8;
  open.box.style.left = `${Math.max(8, left)}px`;
  open.box.style.top = `${Math.max(8, below ? r.bottom + 4 : r.top - m.height - 4)}px`;
}

const look = (items) => JSON.stringify(items.map((it) => it && [it.text, Boolean(it.disabled), it.danger, it.checked, it.hint, it.code]));
// what it offers may have changed: drawn again, the focus where it was
export function refreshMenu() {
  if (!open) return;
  if (!open.anchor()) { closeMenu(); return; }
  if (held) return;
  const now = open.items();
  if (look(now) === look(open.list)) { open.list = now; open.anchor()?.setAttribute("aria-expanded", "true"); return; }
  const at = [...open.box.querySelectorAll("button")].indexOf(document.activeElement);
  const before = open.box.textContent;
  fill();
  if (open.box.textContent !== before) place();
  open.anchor()?.setAttribute("aria-expanded", "true");
  if (at >= 0) { const b = open.box.querySelectorAll("button")[at]; (b && !b.disabled ? b : open.box.querySelector("button:not(:disabled)"))?.focus({ preventScroll: true }); }
}

export function closeMenu() {
  if (!open) return;
  open.anchor()?.setAttribute("aria-expanded", "false");
  open.box.remove();
  open = null;
}
// the main area is about to be drawn again: a menu of something in it goes, one of the list stays
export function closeMenuIn(selector) { if (open?.anchor()?.closest(selector) !== null) closeMenu(); }

function onKey(e) {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); const a = open.anchor(); closeMenu(); a?.focus(); return; }
  if (e.key === "Tab") { closeMenu(); return; }
  const dir = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!dir) return;
  e.preventDefault();
  const all = [...open.box.querySelectorAll("button:not(:disabled)")];
  all[(all.indexOf(document.activeElement) + dir + all.length) % all.length]?.focus();
}
document.addEventListener("pointerdown", (e) => { if (open && !open.box.contains(e.target) && !open.anchor()?.contains(e.target)) closeMenu(); }, true);
document.addEventListener("pointerdown", (e) => { held = Boolean(open?.box.contains(e.target)); });
for (const up of ["pointerup", "pointercancel"]) window.addEventListener(up, () => { if (held) { held = false; setTimeout(refreshMenu, 0); } });
window.addEventListener("resize", closeMenu);
document.addEventListener("scroll", (e) => { if (open && !open.box.contains(e.target)) closeMenu(); }, true);
