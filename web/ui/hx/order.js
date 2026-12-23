// The HX One rail's order and filter (docs/hxone-ui spec U3; design R5, R18): pure, no DOM
// (webtests/hx_history.test.js). names: the 128 names; presets: the engine's state.presets (null: not read yet).
import { displayName } from "../../hxone/record.js";

const n3 = (n) => String(n).padStart(3, "0");
export const UNREAD = "unread";

// the category of slot n: "unread" until the preset scan has read it
export const slotCategory = (presets, n) => presets?.[n]?.category ?? UNREAD;

// the slots a search leaves: by preset name, number ("010"), model, or more words of the model (words(model): what it is
// based on, its kind); an empty search leaves them all
export function matching(names, presets, query, words = () => "") {
  const q = query.trim().toLowerCase();
  const all = names.map((_, n) => n);
  if (!q) return all;
  return all.filter((n) => displayName(names[n]).toLowerCase().includes(q) || n3(n).startsWith(q) 
    || (presets?.[n]?.model && `${presets[n].model} ${words(presets[n].model)}`.toLowerCase().includes(q)));
}

// the groups shown, in order: [{key, slots}] by category, or one group by number
export function grouped(slots, presets, mode, order) {
  if (mode === "number") return [{ key: null, slots }];
  const by = new Map([...order, UNREAD].map((k) => [k, []]));
  for (const n of slots) (by.get(slotCategory(presets, n)) ?? by.get("unknown")).push(n);
  return [...by].filter(([, s]) => s.length).map(([key, s]) => ({ key, slots: s }));
}

// the slot dir steps from n in the order shown, wrapping; n not shown: the first or the last
export function step(order, n, dir) {
  if (!order.length) return null;
  const i = order.indexOf(n);
  if (i < 0) return dir > 0 ? order[0] : order[order.length - 1];
  return order[(i + dir + order.length) % order.length];
}
