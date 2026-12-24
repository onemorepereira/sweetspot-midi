// The connect flow and its states (spec AC3, AC12; design "States"): Web MIDI missing, the permission,
// Firefox's add-on prompt, refused, a second tab, and the port picker. The pedal states the engine reports
// (not found, busy, connected) are drawn by app.js. Text only through textContent.

import { el, helpLink } from "./hx/dom.js";

let ctx = null;
let phase = "start";   // start | second_tab | no_midi | ask | asking | refused | device | engine
let requested = false;
let shown = null;      // the phase on screen, so a state push doesn't redraw it (and move focus)

// spec AC3's per-browser copy. The app does no browser sniffing for behaviour (spec, AC4 failure policy);
// only the refusal steps name the browser's own settings, so they need to know which browser it is.
const isFirefox = () => /\bFirefox\//.test(globalThis.navigator?.userAgent ?? "");

export const TEXT = {
  ask: "Plug the pedal in by USB and close other programs that use it. Your browser then asks if this site may use MIDI: that is how it talks to the pedal.",
  ask_firefox: "Firefox does this with a small permission add-on. Accept it once.",
  no_midi: "This browser can't talk to MIDI devices. Use Firefox or Chrome on a computer, or Chrome on Android. Safari can't, and neither can the usual browsers on an iPhone or iPad.",
  refused_firefox: "Reload and accept Firefox's add-on prompt; if it doesn't appear, check Add-ons and Themes for this site's permission add-on.",
  refused_chrome: "Reload and allow MIDI devices for this site in Chrome's site settings (the icon left of the address).",
  addon_pending: "Firefox is asking to install a permission add-on for MIDI. Accept it to continue.",
  second_tab: "Sweetspot is open in another tab. Go back to that tab, or close it and reload this one.",
  choose: "More than one MIDI port looks like the MS-50G+. Pick the pedal's port; this browser remembers it.",
  device: "Two pedals are connected. Which one?",  // docs/hxone design §Experience
};

export function initConnect(c) {
  ctx = c;
  if (!c.holder) { phase = "second_tab"; return show(); }
  if (!c.app.midi.supported) { phase = "no_midi"; return show(); }
  c.app.permission().then((p) => {
    // spec AC9 / ADR-B4: with the grant already given, connect at once (no gesture needed)
    if (p === "granted") return request();
    phase = p === "denied" ? "refused" : "ask";  // spec AC3: an earlier refusal shows the refused state at once
    return show();
  });
}

async function request() {
  if (requested) return;
  requested = true;
  phase = "asking";
  show();
  try {
    await ctx.app.midi.request();
  } catch {
    requested = false;
    phase = "refused";
    return show();
  }
  // docs/hxone ADR-H2: the pedal to drive; with two and none remembered, the owner picks
  const device = ctx.pickDevice ? await ctx.pickDevice() : "ms50g";
  if (device === null) { phase = "device"; return show(); }
  return go(device);
}

async function go(device, remember = false) {
  if (ctx.useDevice) await ctx.useDevice(device, remember);
  if (device === "hxone") { phase = "hxone"; return; }
  phase = "engine";
  ctx.setStatus("wait", "Connecting to pedal…");
  ctx.call("connect").catch(() => {});  // its outcome arrives as state
}

// the website's front page: what this is, for someone who landed here first. In a new tab, like Help
function aboutLink() {
  const a = el("a", null, "What is Sweetspot?");
  a.href = "./"; a.target = "_blank"; a.rel = "noopener";
  return a;
}

// before any pedal: ask for the permission, or say why that can't work
function before() {
  const { button, stateScreen } = ctx, reload = () => button("Reload", "btn primary", () => location.reload());
  if (phase === "no_midi") return stateScreen({ title: "No MIDI in this browser", text: TEXT.no_midi, extra: [aboutLink()], help: "browsers" });
  if (phase === "refused") return stateScreen({ title: "MIDI access was refused", text: isFirefox() ? TEXT.refused_firefox : TEXT.refused_chrome, actions: [reload(), aboutLink()], help: "refused" });
  stateScreen({ title: "Connect your pedal", text: TEXT.ask, extra: isFirefox() ? [el("p", null, TEXT.ask_firefox)] : [], actions: [button("Allow MIDI and connect", "btn primary", () => request()), aboutLink()], help: "start" });
  return ctx.setStatus("idle", "");  // nothing is wrong
}

function show() {
  const { button, stateScreen } = ctx;
  shown = phase;
  const first = phase === "ask" || phase === "refused" || phase === "no_midi";
  document.body.classList.toggle("welcome", first);
  if (first) return before();
  if (phase === "second_tab") {
    return stateScreen({ title: "Open in another tab", text: TEXT.second_tab, help: "second-tab", actions: [
      button("Reload", "btn primary", () => location.reload()),
      button("Backups", "btn", () => ctx.openBackups()),
      aboutLink(),
    ] });
  }
  if (phase === "asking") {
    stateScreen({ title: "Allow MIDI", text: isFirefox() ? TEXT.addon_pending : "Waiting for the browser's permission prompt…", kind: "wait", help: "refused" });
    const h = document.querySelector("#main .state-screen h2");  // the button just pressed is gone
    h.tabIndex = -1;
    h.focus();
    return undefined;
  }
  if (phase === "device") {
    return stateScreen({ title: "Choose a pedal", text: TEXT.device, kind: "wait", actions: [
      button("HX One", "btn primary", () => go("hxone", true)),
      button("ZOOM MS-50G+", "btn", () => go("ms50g", true)),
    ] });
  }
  return undefined;
}

// app.js asks first: true while this module's own state is on screen (the engine has nothing to show yet)
export function connectRender(st) {
  if (!ctx) return true;  // a push before the connect flow started: nothing to draw yet
  if (phase !== "engine") { if (shown !== phase) show(); return true; }
  if (st.status === "starting") { ctx.setStatus("wait", "Connecting to pedal…"); return true; }
  return false;
}

// spec AC3: several matching ports -> a list of radio buttons and Connect
export function connectScreen(kind, st) {
  const { el, button, stateScreen } = ctx;
  if (kind !== "choose") return;
  const group = el("div", "ports");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "MIDI ports");
  const name = "port-choice";
  st.ports_seen.forEach((p, i) => {
    const lab = el("label", "port");
    const r = el("input");
    r.type = "radio"; r.name = name; r.value = p;
    if (i === 0) r.checked = true;
    lab.append(r, el("span", null, p));
    group.append(lab);
  });
  const go = button("Connect", "btn primary", () => {
    const picked = group.querySelector("input:checked");
    if (picked) ctx.app.choose(picked.value).catch(() => {});
  });
  stateScreen({ title: "Choose the pedal's port", text: TEXT.choose, extra: [group], actions: [go] });
}
