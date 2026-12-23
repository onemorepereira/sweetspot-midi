// The HX One model browser (docs/hxone-ui spec U4; design §Layout, R17; mockup a-model-browser.html), over
// the page: a category column, the models of the category (or what a search by name or original finds) with their
// picture, and the picked model's details with "Use <model>". It lists the models with metadata and a known id pair
// (spec AC15). Keys: arrows move, Enter uses, Tab goes between the panes, Esc closes. Using a model only calls onUse:
// the caller asks for confirmation and writes.
import { $, el, button, n3 } from "./dom.js";
import { picture, plain, searchIcon } from "./art.js";

export const choosableModels = (models) => models.names.filter((m) => models.pairOf(m) !== null);
const legacy = (meta) => String(meta.section ?? "").includes("Legacy");

export function chooseModel(ctx, { n, model, from, onUse }) {
  const data = ctx.models.data, meta = (m) => data.models[m];
  const list = choosableModels(ctx.models).map((name) => ({ name, cat: meta(name).category, legacy: legacy(meta(name)),
    text: `${name} ${plain(meta(name).based_on)}`.toLowerCase() }));
  const cats = data.categories.filter((c) => list.some((m) => m.cat === c.key));
  let cat = (model && meta(model)?.category) || cats[0].key;
  let query = "";
  let cards = [];         // the cards shown, in order
  let picked = null;      // the picked model's name

  const scrim = el("div", "scrim");
  scrim.id = "model-browser";
  const dlg = el("div", "dialog with-detail");
  dlg.setAttribute("role", "dialog");
  dlg.setAttribute("aria-modal", "true");
  dlg.setAttribute("aria-labelledby", "mb-title");
  const title = el("h2", null, "Change model");
  title.id = "mb-title";
  const search = el("label", "search"), input = el("input");
  input.type = "text"; input.autocomplete = "off";
  input.placeholder = `Search ${list.length} models by name or original`;
  input.setAttribute("aria-label", "Search models");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-controls", "mb-models");
  search.append(searchIcon(), input);
  const hd = el("div", "dialog-head");
  hd.append(title, search, el("span", "spacer"), button("Close", "btn ghost picker-close", () => close()));
  const col = el("ul", "cats");
  col.setAttribute("aria-label", "Categories");
  const models = el("div", "models");
  models.id = "mb-models";
  models.tabIndex = 0;
  models.setAttribute("role", "listbox");
  const detail = el("aside", "detail");
  detail.setAttribute("aria-label", "Selected model");
  const foot = el("div", "dialog-foot");
  for (const [keys, what] of [[["←", "→", "↑", "↓"], "move"], [["Enter"], "choose"], [["Tab"], "categories"], [["Esc"], "close"]]) {
    const s = el("span");
    s.append(...keys.map((k) => el("kbd", null, k)), what);
    foot.append(s);
  }
  dlg.append(hd, col, models, detail, foot);
  scrim.append(dlg);

  const label = (key) => cats.find((c) => c.key === key)?.label ?? key;
  const found = () => { const q = query.trim().toLowerCase(); return q ? list.filter((m) => m.text.includes(q)) : list; };

  function drawCats() {
    const hits = found(), searching = Boolean(query.trim());
    col.replaceChildren(...cats.map((c) => {
      const b = button(null, `cat-${c.key}`, () => { cat = c.key; query = ""; input.value = ""; draw(); });
      b.append(el("span", "mark"), c.label, el("span", "count", String(hits.filter((m) => m.cat === c.key).length)));
      b.dataset.cat = c.key;
      if (!searching && c.key === cat) b.setAttribute("aria-current", "true");
      const li = el("li");
      li.append(b);
      return li;
    }));
  }

  function card(m) {
    const c = el("div", `mcard cat-${m.cat}${m.name === model ? " cur" : ""}`);
    c.setAttribute("role", "option");
    c.setAttribute("aria-selected", "false");
    c.id = `mb-${cards.length}`;
    c.dataset.model = m.name;
    const txt = el("span", "txt"), nm = el("span", "nm");
    nm.append(el("span", null, m.name));
    if (m.name === model) nm.append(el("span", "tag cur", "Current"));
    txt.append(nm, el("span", "bo", plain(meta(m.name).based_on)));
    c.append(picture(meta(m.name), m.cat, { tag: "span", base: "art" }), txt);
    c.addEventListener("click", () => pick(m.name));
    c.addEventListener("dblclick", () => use());
    cards.push(c);
    return c;
  }

  function draw() {
    drawCats();
    const searching = Boolean(query.trim());
    const shown = searching ? found() : list.filter((m) => m.cat === cat);
    cards = [];
    const parts = [];
    for (const c of cats) {
      for (const old of [false, true]) {
        const ms = shown.filter((m) => m.cat === c.key && m.legacy === old);
        if (!ms.length) continue;
        const h = el("h3");
        h.append(old ? `Legacy ${c.label === "EQ" ? "EQ" : c.label.toLowerCase()}` : c.label);
        const grid = el("div", "mgrid");
        grid.append(...ms.map(card));
        parts.push(h, grid);
      }
    }
    models.setAttribute("aria-label", searching ? "Models found" : `${label(cat)} models`);
    if (!parts.length) parts.push(el("p", "models-none", `No model or original matches “${query.trim()}”.`));
    models.replaceChildren(...parts);
    models.scrollTop = 0;
    const keep = cards.find((c) => c.dataset.model === picked) ?? cards.find((c) => c.dataset.model === model) ?? cards[0];
    pick(keep ? keep.dataset.model : null);
  }

  function pick(name) {
    picked = name;
    for (const c of cards) c.setAttribute("aria-selected", String(c.dataset.model === name));
    const at = cards.find((c) => c.dataset.model === name);
    for (const t of [input, models]) { if (at) t.setAttribute("aria-activedescendant", at.id); else t.removeAttribute("aria-activedescendant"); }
    at?.scrollIntoView({ block: "nearest" });
    drawDetail();
  }

  function drawDetail() {
    if (!picked) { detail.className = "detail"; detail.replaceChildren(); return; }
    const m = meta(picked);
    detail.className = `detail cat-${m.category}`;
    const dl = el("dl"), v = m.variants, count = v[0].params.filter((p) => !p.hidden).length, pages = Math.ceil(count / 3);
    for (const [k, t] of [["Category", label(m.category)], ["Controls", `${count}, on ${pages} page${pages === 1 ? "" : "s"}`],
      ["Variants", v.map((x) => x.variant ?? "One").join(", ")]]) dl.append(el("dt", null, k), el("dd", null, t));
    const go = button(picked === model ? "The current model" : `Use ${picked}`, "btn primary", () => use());
    go.disabled = picked === model;
    detail.replaceChildren(picture(m, m.category, { label: `${label(m.category)} artwork` }), el("h3", null, picked), el("p", "bo", `Based on ${plain(m.based_on)}`), dl, go,
      el("p", "note", `The controls reset to this model's defaults. You'll confirm before anything is written to preset ${n3(n)}.`));
  }

  function use() {
    if (!picked || picked === model) return;
    const m = picked;
    close();
    onUse(m);
  }

  // up and down go to the card nearest in the next row, across the headings; left and right to the next card
  function step(key) {
    const i = cards.findIndex((c) => c.dataset.model === picked);
    if (i < 0) return;
    if (key === "ArrowLeft" || key === "ArrowRight") { pick(cards[(i + (key === "ArrowRight" ? 1 : -1) + cards.length) % cards.length].dataset.model); return; }
    const down = key === "ArrowDown", here = cards[i].getBoundingClientRect();
    const rows = cards.map((c) => [c, c.getBoundingClientRect()]).filter(([, r]) => (down ? r.top > here.top + 1 : r.top < here.top - 1));
    if (!rows.length) return;
    const top = down ? Math.min(...rows.map(([, r]) => r.top)) : Math.max(...rows.map(([, r]) => r.top));
    const near = rows.filter(([, r]) => Math.abs(r.top - top) < 2).sort((a, b) => Math.abs(a[1].left - here.left) - Math.abs(b[1].left - here.left));
    pick(near[0][0].dataset.model);
  }

  scrim.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === "Tab") {  // the focus stays in the overlay
      const stops = [...dlg.querySelectorAll("input, button:not(:disabled), [tabindex='0']")];
      const end = e.shiftKey ? stops[0] : stops[stops.length - 1];
      if (document.activeElement === end) { e.preventDefault(); (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus(); }
      return;
    }
    const inList = e.target === input || e.target === models;
    if (inList && e.key === "Enter") { e.preventDefault(); if (!e.repeat) use(); return; }
    const up = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (up && e.target.closest(".cats")) {
      e.preventDefault();
      const bs = [...col.querySelectorAll("button")];
      bs[(bs.indexOf(e.target) + up + bs.length) % bs.length].focus();
      return;
    }
    if (!inList) return;
    const sideways = e.key === "ArrowLeft" || e.key === "ArrowRight";
    if (!up && !sideways) return;
    if (sideways && e.target === input && input.value) return;  // moving the caret in what's typed
    e.preventDefault();
    step(e.key);
  });
  scrim.addEventListener("pointerdown", (e) => { if (e.target === scrim) { e.preventDefault(); close(); } });
  input.addEventListener("input", () => { query = input.value; picked = null; draw(); });

  const app = document.querySelector(".app");
  function close() {
    if (!scrim.isConnected) return;
    scrim.remove();
    app.inert = false;
    (from?.isConnected ? from : $("main").querySelector(".hx-change"))?.focus();
  }
  $("model-browser")?.remove();
  document.body.append(scrim);
  app.inert = true;  // the page behind is out of reach while it's open
  picked = model;
  draw();
  input.focus();
  return { close };
}

// the page left the editor (the pedal went away): the overlay goes too
export function closeModelBrowser() {
  if (!$("model-browser")) return;
  $("model-browser").remove();
  document.querySelector(".app").inert = false;
}
