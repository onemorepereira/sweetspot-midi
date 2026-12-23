// The list in a narrow window: a drawer over the page, opened by List in the top bar. One for both pedals.
import { $ } from "./hx/dom.js";
import { isFinger, isPhone } from "./touch.js";

export function showList(on) {
  on = on && isPhone();
  $("rail").classList.toggle("open", on);
  $("btn-list").setAttribute("aria-expanded", String(on));
}
const open = () => $("rail").classList.contains("open");
$("btn-list").addEventListener("click", (e) => { showList(!open()); if (open() && !isFinger(e)) $("rail-search").focus(); });  // by touch that would open the keyboard
document.addEventListener("pointerdown", (e) => { if (open() && !e.target.closest("#rail, #btn-list, .menu")) showList(false); });
$("rail").addEventListener("keydown", (e) => { if (e.key === "Escape" && open()) { showList(false); $("btn-list").focus(); } });
