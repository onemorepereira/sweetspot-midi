// Stage view (docs/ux AC21-AC23, ADR-X7): the number and name to read from a distance, previous and next, the set list,
// and big switches. No knob can be changed here. Both pages use it; ctx tells it about the pedal.
import { $, actions, button, closeDialog, el, openDialog } from "./hx/dom.js";
import { buzz, stayAwake } from "./touch.js";

// ctx: {prefs(), items() -> [{n, num, name}] (what it steps through without a set list), item(n), current() -> n | null,
//   select(n) -> Promise<bool>, tiles() -> [{label, kind, on: true | false | null, press}], note() -> text, tuner() -> {on, toggle} | null,
//   opened(on)}
export function createStage(ctx) {
  let box = null, asked = null, at = null, key = null, from = null, said = null, centred = null, pending = 0, seen = null, held = false, lost = null;

  const list = () => { const s = ctx.prefs()?.active; return s ? s.items.map((n) => ctx.item(n)) : ctx.items(); };
  // where we are in the list: the place last stepped to, if its patch is still the one meant
  function place(items) {
    const n = asked ?? ctx.current();
    if (at !== null && items[at]?.n === n) return at;
    const i = items.findIndex((x) => x.n === n);
    at = i < 0 ? null : i;
    return at;
  }
  async function go(i) {
    const it = list()[i];
    if (!it) return;
    at = i; asked = it.n;
    pending += 1;
    render();
    const ok = await ctx.select(it.n).catch(() => false);
    pending -= 1;
    seen = ctx.current();
    buzz(ok ? "done" : "fail");
    if (!ok && asked === it.n) { asked = null; at = null; }
    render();
  }
  function step(dir) {
    const items = list(), i = place(items);
    if (i === null) { go(dir > 0 ? 0 : items.length - 1); return; }
    if (items[i + dir]) go(i + dir);
  }
  // the pedal moved by itself: that is where next and previous go from
  function moved() {
    const n = ctx.current();
    if (asked !== null && !pending && (n === asked || n !== seen)) asked = null;
    if (asked === null) place(list());
  }

  // Esc takes the browser out of full screen without telling the page: it leaves the stage view just the same
  const onFull = () => { if (box && !document.fullscreenElement) close(); };

  const leaveFull = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };

  function open() {
    if (box) return;
    from = document.activeElement;
    asked = at = key = centred = lost = null;
    held = false;
    box = el("section", "stage");
    box.id = "stage";
    box.tabIndex = -1;
    box.setAttribute("aria-label", "Stage view");
    said = el("h1", "sr-only");  // stays through every redraw, so a screen reader says the patch that now plays
    said.setAttribute("aria-live", "polite");
    box.append(said);
    // a button replaced between press and release would lose the click
    box.addEventListener("pointerdown", (e) => { if (e.button === 0 && e.target.closest("button")) held = true; });
    box.addEventListener("keydown", (e) => { if (e.key === " ") held = true; });
    document.body.append(box);
    document.querySelector(".app").inert = true;
    ctx.opened(true);
    render();
    box.focus();
    stayAwake("stage", true);
    document.addEventListener("fullscreenchange", onFull);
    document.documentElement.requestFullscreen?.().then(() => { if (!box) leaveFull(); }, () => {});
  }
  function close() {
    if (!box) return;
    box.remove();
    box = null;
    document.querySelector(".app").inert = false;
    document.removeEventListener("fullscreenchange", onFull);
    stayAwake("stage", false);
    leaveFull();
    ctx.opened(false);
    (from?.isConnected ? from : $("btn-stage"))?.focus();
  }

  // the pedal went away: said in here, and the view goes on when it is back
  function gone(title, text) { if (!box) return; lost = { title, text: text?.trim() ?? "" }; asked = null; render(); }
  function back() { lost = null; render(); }

  function drawLost() {
    const k = JSON.stringify(lost);
    if (k === key) return;
    key = k;
    const top = el("div", "stage-top"), mid = el("div", "stage-now"), leave = button("Leave", "btn", close);
    leave.dataset.f = "leave";
    leave.append(el("span", "wide", " stage view "), el("kbd", null, "Esc"));
    top.append(el("span", "spacer"), leave);
    said.textContent = lost.title;
    const name = el("div", "name xlong", lost.title);
    name.setAttribute("aria-hidden", "true");
    mid.append(name, el("p", "stage-lost", lost.text));
    while (box.lastChild !== said) box.lastChild.remove();
    box.append(top, mid);
    box.focus();
  }

  function render() {
    if (!box || held) return;
    if (lost) { drawLost(); return; }
    moved();
    const p = ctx.prefs(), set = p?.active ?? null, items = list(), i = place(items), n = asked ?? ctx.current();
    const now = n === null ? null : ctx.item(n), tiles = ctx.tiles(), tuner = ctx.tuner();
    const k = JSON.stringify([set, p?.sets.map((s) => [s.id, s.name]), items, i, now, asked !== null, tiles.map((t) => [t.label, t.kind, t.on]), ctx.note(), tuner?.on]);
    if (k === key) return;
    key = k;
    const f = box.contains(document.activeElement) ? document.activeElement.dataset.f ?? null : null;
    const b = (text, cls, id, run) => { const x = button(text, cls, run); x.dataset.f = id; return x; };

    const top = el("div", "stage-top");
    const pick = el("select");
    pick.setAttribute("aria-label", "Set list");
    pick.dataset.f = "set";
    for (const [id, name] of [["", "All"], ...(p?.sets ?? []).map((s) => [s.id, s.name])]) { const o = el("option", null, name); o.value = id; pick.append(o); }
    pick.value = set?.id ?? "";
    pick.addEventListener("change", () => { at = null; p.use(pick.value || null); render(); });
    const where = i === null ? `${items.length} in the list` : `${i + 1} of ${items.length}`;
    top.append(pick, el("span", null, where), b("Set lists…", "btn ghost", "sets", () => editSets(ctx, () => { at = null; render(); })), el("span", "spacer"), el("span", "stage-note", ctx.note()));
    if (tuner) { const t = b("Tuner", "btn", "tuner", tuner.toggle); t.setAttribute("aria-pressed", String(tuner.on)); top.append(t); }
    const leave = b("Leave", "btn", "leave", close);
    leave.append(el("span", "wide", " stage view "), el("kbd", null, "Esc"));
    top.append(leave);

    const mid = el("div", "stage-now"), name = now?.name ?? "";
    const title = el("div", "name" + (name.length > 20 ? " xlong" : name.length > 13 ? " long" : ""), name);
    const text = now ? `${now.num} ${name}` : "No patch";
    if (said.textContent !== text) said.textContent = text;
    const num = el("div", "n", now?.num ?? "");
    num.setAttribute("aria-hidden", "true"); title.setAttribute("aria-hidden", "true");
    const steps = el("div", "stage-step");
    const prev = b("Previous", null, "prev", () => step(-1)), next = items[i === null ? 0 : i + 1];
    prev.disabled = i === 0 || !items.length;
    const nx = b(next ? `Next: ${next.name}` : "End of the list", null, "next", () => step(1));
    nx.disabled = !next;
    steps.append(prev, nx);
    mid.append(num, title, steps);

    const ol = el("ol", "stage-set");
    ol.setAttribute("aria-label", set?.name ?? "All");
    ol.append(...items.map((it, j) => {
      const li = el("li"), x = b(`${it.num} ${it.name}`, null, `i${j}`, () => go(j));
      if (j === i) x.setAttribute("aria-current", "true");
      li.append(x);
      return li;
    }));

    const on = ctx.current(), row = el("div", "stage-tiles");
    row.append(...tiles.map((t, j) => {
      const x = b(t.label, `tile cat-${t.kind}${t.on === null ? " plain" : ""}`, `t${j}`, () => { if (ctx.current() === on) t.press(); });  // not if the pedal changed patch while it was held
      if (t.on !== null) { x.setAttribute("aria-pressed", String(t.on)); x.append(el("small", null, t.on ? "On" : "Off")); }
      return x;
    }));
    const scroll = box.querySelector(".stage-set")?.scrollTop ?? 0;
    while (box.lastChild !== said) box.lastChild.remove();
    box.append(top, mid, ol, row);
    ol.scrollTop = scroll;
    if (i !== centred) { centred = i; const c = ol.querySelector('[aria-current="true"]'); if (c) ol.scrollTop += c.getBoundingClientRect().top - ol.getBoundingClientRect().top - (ol.clientHeight - c.offsetHeight) / 2; }
    if (f !== null) (box.querySelector(`[data-f="${f}"]:not(:disabled)`) ?? box).focus({ preventScroll: true });
  }

  document.addEventListener("keydown", (e) => {
    if (!box || $("dlg").open || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (lost) return;
    if (e.target instanceof Element && e.target.closest("select")) return;
    const dir = { ArrowRight: 1, ArrowDown: 1, PageDown: 1, ArrowLeft: -1, ArrowUp: -1, PageUp: -1 }[e.key];
    if (dir) { e.preventDefault(); if (!e.repeat) step(dir); return; }
    if (/^[1-6]$/.test(e.key) && !e.repeat) { const t = ctx.tiles()[Number(e.key) - 1]; if (t) { e.preventDefault(); t.press(); } }
  });
  for (const up of ["pointerup", "pointercancel", "keyup", "blur"]) window.addEventListener(up, () => { if (held) { held = false; setTimeout(render, 0); } });
  return { open, close, render, gone, back, get isOpen() { return box !== null; } };
}

// ---------------------------------------------------------------- set lists: make, name, order, delete
export function editSets(ctx, done = () => {}) {
  const p = ctx.prefs();
  let id = p.active?.id ?? p.sets[0]?.id ?? null, focus = null;
  // closed means kept: a page closed right after it loses nothing
  const finish = () => button("Done", "btn primary", async () => { await p.done(); closeDialog(); done(); });
  function draw() {
    const s = p.sets.find((x) => x.id === id) ?? null;
    const pick = el("select");
    pick.setAttribute("aria-label", "Set list to edit");
    pick.append(...p.sets.map((x) => { const o = el("option", null, x.name); o.value = x.id; return o; }));
    if (s) pick.value = s.id;
    pick.addEventListener("change", () => { id = pick.value; draw(); });
    const add = button("New set list", "btn", () => { id = p.addSet(`Set list ${p.sets.length + 1}`)?.id ?? id; focus = "name"; draw(); });
    const head = el("div", "meta");
    head.append(...(p.sets.length ? [pick] : [el("span", null, "No set lists yet.")]), add);
    const parts = [el("h3", null, "Set lists"), head];
    if (s) {
      const name = el("input");
      name.type = "text"; name.maxLength = 40; name.value = s.name; name.dataset.f = "name";
      name.addEventListener("change", () => {  // not drawn again: that would take the button being clicked away
        p.renameSet(s.id, name.value);
        name.value = s.name;
        if (pick.selectedOptions[0]) pick.selectedOptions[0].textContent = s.name;
      });
      const lab = el("label", null, "Name");
      lab.append(name);
      const list = el("div", "list");
      list.append(...s.items.map((n, i) => {
        const it = ctx.item(n), row = el("div", "pick"), title = `${it.num} ${it.name}`;
        const small = (text, label, f, run, off) => { const b = button(text, "btn small ghost", () => { focus = f; run(); draw(); }); b.setAttribute("aria-label", label); b.dataset.f = f; b.disabled = Boolean(off); return b; };
        row.append(el("span", "two", title),
          small("↑", `Move ${title} up`, i > 1 ? `u${i - 1}` : "d0", () => p.moveItem(s.id, i, -1), i === 0),
          small("↓", `Move ${title} down`, i + 2 < s.items.length ? `d${i + 1}` : `u${i + 1}`, () => p.moveItem(s.id, i, 1), i === s.items.length - 1),
          small("✕", `Remove ${title}`, "add", () => p.removeItem(s.id, i)));
        row.children[1].dataset.f = `u${i}`; row.children[2].dataset.f = `d${i}`;
        return row;
      }));
      const more = el("select");
      more.setAttribute("aria-label", "Add to the set list");
      more.dataset.f = "add";
      const none = el("option", null, "Add to the set list…"); none.value = "";
      more.append(none, ...ctx.items().map((it) => { const o = el("option", null, `${it.num} ${it.name}`); o.value = String(it.n); return o; }));
      more.addEventListener("change", () => { if (more.value) { p.addItem(s.id, Number(more.value)); focus = "add"; draw(); } });
      parts.push(lab, list, more);
      parts.push(actions(button("Delete this set list", "btn", () => { p.removeSet(s.id); id = p.sets[0]?.id ?? null; draw(); }), finish()));
    } else parts.push(actions(finish()));
    parts.splice(parts.length - 1, 0, el("p", "sub", p.kept ? "Set lists and favourites stay in this browser." : "This browser can't store them: they last until you close the page."));
    openDialog(...parts);
    if (focus) { $("dlg-body").querySelector(`[data-f="${focus}"]`)?.focus(); focus = null; }
  }
  draw();
}
