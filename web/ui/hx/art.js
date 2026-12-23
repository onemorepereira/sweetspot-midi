// Pictures for the HX One UI (docs/hxone-ui spec U1, U2): category glyphs and chips, and the photo or logo of
// the original a model is based on, falling back to its category's glyph when there is none or it doesn't load
// (design R14: an error listener, never an onerror attribute). Images are the app's own files under img/hx/.
import { el } from "./dom.js";
import { svgEl } from "../knob.js";

export const IMG = "img/hx/";

// the manual's "based on" text without its marks: "Klon® Centaur" -> "Klon Centaur"
export const plain = (s) => String(s ?? "").replace(/[®™]/g, "").replace(/\s+/g, " ").trim();

export const glyph = (cat) => el("span", `glyph g-${cat}`);

// meta: a model's entry of the model data, or null. cls: extra classes for the figure.
export function picture(meta, cat, { cls = "", label = "", tag = "figure", base = "window" } = {}) {
  const box = el(tag, [base, cls].filter(Boolean).join(" "));
  const art = () => { box.classList.remove("logo"); box.classList.add("art"); box.replaceChildren(glyph(cat)); if (label) box.setAttribute("aria-label", label); };
  if (!meta || !meta.image) { art(); return box; }
  const img = el("img");
  img.alt = label ? plain(meta.based_on) : "";
  img.loading = "lazy";
  img.addEventListener("error", art);
  img.src = IMG + meta.image;
  if (meta.image.startsWith("logo-")) box.classList.add("logo");
  box.append(img);
  return box;
}

const STROKE = { fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" };
function icon(size, ...children) {
  const s = svgEl("svg", { width: size, height: size, viewBox: "0 0 24 24", ...STROKE });
  s.append(...children);
  return s;
}
export const searchIcon = () => icon(16, svgEl("circle", { cx: 11, cy: 11, r: 7 }), svgEl("path", { d: "m20 20-4-4" }));
