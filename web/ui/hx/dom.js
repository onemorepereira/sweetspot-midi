// Small DOM helpers for the HX One UI (docs/hxone design §Experience). Text only, through textContent:
// preset names and every pedal-supplied string are untrusted (spec AC5).
import { buzz } from "../touch.js";

export const $ = (id) => document.getElementById(id);

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

export function button(text, cls, onClick) {
  const b = el("button", cls, text);
  b.type = "button";
  if (onClick) b.addEventListener("click", (e) => { if (!isOff(b)) onClick(e); });
  return b;
}
// off without `disabled`: that would drop the keyboard's focus while a click is being carried out
export const setOff = (b, off) => { if (off) b.setAttribute("aria-disabled", "true"); else b.removeAttribute("aria-disabled"); };
export const isOff = (b) => b.getAttribute("aria-disabled") === "true";

export const actions = (...btns) => { const a = el("div", "actions"); a.append(...btns.filter(Boolean)); return a; };

export function toast(text, bad = false, ms = bad ? 8000 : 4000) {
  const t = el("div", "toast" + (bad ? " bad" : ""), text);
  $("toasts").append(t);
  if (bad) buzz("fail");
  setTimeout(() => t.remove(), ms);
}

// the page's one dialog (#dlg). locked: Escape doesn't close it (a job is running)
let locked = false;
export function openDialog(...children) {
  const d = $("dlg");
  $("dlg-body").replaceChildren(...children);
  if (!d.open) d.showModal();
  const f = $("dlg-body").querySelector("[autofocus], input, select, button.primary, button");
  if (f) f.focus();
}
export function lockDialog(on) { locked = on; }
export function closeDialog() { if (!locked) $("dlg").close(); }
$("dlg").addEventListener("cancel", (e) => { if (locked) e.preventDefault(); });

// a file the owner picks (an <input type=file>); resolves with {name, bytes} or null
export function pickFile(accept) {
  return new Promise((resolve) => {
    const inp = el("input");
    inp.type = "file"; inp.accept = accept; inp.className = "hidden";
    inp.addEventListener("change", async () => {
      const f = inp.files && inp.files[0];
      inp.remove();
      resolve(f ? { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) } : null);
    });
    document.body.append(inp);
    inp.click();
  });
}

// what the top bar shows of a connected pedal: "Connected · firmware 3.83"
export const connectedShort = (firmware) => [el("span", "conn", "Connected · "), `firmware ${firmware}`];

// a whole-page state's way to its answer in help.html, in a new tab so the pedal and any edits stay as they are
export function helpLink(anchor) {
  const a = el("a", "help-link", "Help with this");
  a.href = `help.html#${anchor}`; a.target = "_blank"; a.rel = "noopener";
  return a;
}

// the job the owner waits on: the preset scan (docs/hxone-ui design R28) runs in the background and yields
// to every other job, and so does the reading again after a failed write (R42); a session that recovers (R41) is short: no control waits
const BACKGROUND = ["scan", "reread", "recover"];
export const busyWith = (st) => (st && st.busy_with && !BACKGROUND.includes(st.busy_with) ? st.busy_with : null);

export const n3 = (n) => String(n).padStart(3, "0");

// "000–043 and the settings" (ops._span)
export function span(slots) {
  const presets = slots.filter((s) => s !== "globals").sort((a, b) => a - b);
  const parts = [];
  if (presets.length > 1 && presets.every((s, i) => s === presets[0] + i)) parts.push(`${n3(presets[0])}–${n3(presets[presets.length - 1])}`);
  else if (presets.length) parts.push(presets.map(n3).join(", "));
  if (slots.includes("globals")) parts.push("the settings");
  return parts.join(" and ") || "nothing";
}
