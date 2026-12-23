// "Download everything" and its way back, for both pedals' Backups drawers: backups, favourites, set lists and learned
// models in one zip (engine/zip.js), and the line that says what isn't in a file yet. The browser's storage can be
// cleared at any time; a file in the owner's downloads can't.
//
// The meta row "downloads": {v: 1, all: when everything was last downloaded (ms) or null, settings: favourites, set lists
// and models have been in a file, files: {backup id: bytes}}. A backup counts as kept in a file only while its stored
// size is what it was when it was sent to the downloads or came out of a file, so one that grew since is counted again.
// The page can't know that a download arrived: "sent" is all this ever says.
import { sizeOf, deviceOf } from "../engine/store.js";
import { Models } from "../hxone/models.js";
import { mergeDocs } from "./prefs.js";
import { download } from "./download.js";

const ROW = "downloads";
const SLOTS = { "ui:ms50g": 100, "ui:hxone": 128 };  // prefs.js's documents and how many slots each pedal has
const NAMES = { ms50g: "MS-50G+", hxone: "HX One" };

let app = null, call = null, shipped = null;
let prefs = new Map();  // key -> the open page's live prefs
let hx = null;          // the HX One's {engine, models}, once its page is open
let tail = Promise.resolve();

// call: the MS-50G+ engine's, which has the store's operations on both pages. A failure shows with either page's errText
export function initArchive(c) {
  app = c.app; shipped = c.models_data; prefs = new Map(); hx = null; tail = Promise.resolve();
  call = (op, args) => c.call(op, args).catch((e) => { const m = e?.error ?? e?.message ?? String(e); throw Object.assign(new Error(m), { error: m }); });
}
export const usePrefs = (key, p) => { prefs.set(key, p); };
export const useModels = (h) => { hx = h; };

const db = () => app.storage.store;

// ---------------------------------------------------------------- what is in a file already
async function readRow() {
  const r = await db().get_meta(ROW);
  const ok = r && r.v === 1 && r.files && typeof r.files === "object";
  return ok ? { v: 1, all: Number.isFinite(r.all) ? r.all : null, settings: r.settings === true, files: { ...r.files } } : { v: 1, all: null, settings: false, files: {} };
}

// items: [{id, size}] now in a file. all: everything was just downloaded, so these are the only ones. A row that can't be
// written only leaves the reminder standing: the file is on its way all the same
export function noted(items, { all = null, settings = false } = {}) {
  tail = tail.then(async () => {
    const r = await readRow();
    if (all !== null) { r.all = all; r.files = {}; r.settings = false; }
    for (const { id, size } of items) if (size !== null) r.files[id] = size;  // null: only a part of it was in the file
    r.settings ||= settings;
    await db().put_meta(ROW, r);
  }).catch((e) => console.warn(`the downloads weren't noted: ${e?.message ?? e}`));
  return tail;
}
// a stored backup, with the size it has now
export async function notedStored(id) {
  const rec = await db().get_backup(id);
  if (rec) await noted([{ id, size: sizeOf(rec.files) }]);
}

export async function status() {
  if (db().status !== "ok") return null;
  await tail;
  const recs = await db().all_backups(), row = await readRow();
  const open = recs.filter((r) => row.files[r.id] !== sizeOf(r.files));
  let settings = false;
  for (const key of Object.keys(SLOTS)) { const d = await db().get_meta(key); settings ||= Boolean(d?.favourites?.length || d?.sets?.length); }
  settings ||= Object.keys((await db().get_hx("learned"))?.pairs ?? {}).length > 0;
  const hxone = open.filter((r) => deviceOf(r.id) === "hxone").length;
  return { count: recs.length, open: { ms50g: open.length - hxone, hxone }, all: row.all, settings, settingsKept: row.settings };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function dayText(then, now) {
  const day = (t) => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000; };
  const n = day(now) - day(then);
  return n <= 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
}

// the drawer's line for a status(); device: the pedal whose drawer it is. "" if there is nothing to keep
export function statusText(st, device, now = Date.now()) {
  if (!st || (!st.count && !st.settings)) return "";
  const n = st.open.ms50g + st.open.hxone, other = device === "hxone" ? "ms50g" : "hxone", m = st.open[other];
  const theirs = !m ? "" : n === 1 ? `, from the ${NAMES[other]}` : m === n ? `, all from the ${NAMES[other]}` : `, ${m} of them from the ${NAMES[other]}`;
  const without = st.settings && !st.settingsKept;
  if (st.all !== null) {
    return `Last downloaded ${dayText(st.all, now)}. ${n ? `${plural(n, "backup is", "backups are")} newer${theirs}.` : "No backups are newer."}${without ? " Favourites, set lists and learned models aren't in it." : ""}`;
  }
  if (n) return `${plural(n, "backup is", "backups are")} only in this browser${theirs}.`;
  return [st.count ? "Every backup here was sent to your downloads or came from a file." : "",
    without ? "Favourites, set lists and learned models are only in this browser." : ""].filter(Boolean).join(" ");
}

// ---------------------------------------------------------------- out
// -> what to tell the owner
export async function downloadEverything() {
  for (const p of prefs.values()) await p.done();
  const lost = [...prefs.values()].some((p) => !p.kept);  // on the page only: the zip is made from what is stored
  const r = await call("everything_export");
  for (const z of r.zips) download(z);
  await noted(r.packed, { all: Date.now(), settings: r.settings && !lost });
  const but = lost ? " Your latest favourites and set lists aren't in it: this browser couldn't store them." : "";
  return r.zips.length === 1 ? `Sent ${r.zips[0].filename} to your browser's downloads.${but}`
    : `Sent ${r.zips.length} files to your browser's downloads. Check that all of them arrived: your browser may ask first.${but}`;
}

// the drawers' line and button. ui: {el, button, toast, errText}; st: the last status(); changed(): show it again
let busy = false;
export function everything(ui, st, device, changed) {
  const text = statusText(st, device);
  const b = ui.button("Download everything", "btn", async () => {
    if (busy) return;
    busy = true;
    try { ui.toast(await downloadEverything(), false, 8000); } catch (e) { ui.toast(ui.errText(e), true); } finally { busy = false; }
    changed();
  });
  b.dataset.key = "everything";
  b.disabled = !st || (!st.count && !st.settings);
  const box = ui.el("div", "bk-all");
  if (text) box.append(ui.el("p", "bk-status", text));
  box.append(b);
  return box;
}

// ---------------------------------------------------------------- in
// a refusal to touch what is here: importing again wouldn't help
const keep = (text) => Object.assign(new Error(text), { final: true });

async function mergePrefs(key, theirs) {
  if (theirs.v !== 1) throw keep("those in the file can't be read by this version");
  const mine = await db().get_meta(key);
  if (mine !== undefined && mine?.v !== 1) throw keep("the ones in this browser can't be read by this version, and are left as they are");
  const live = prefs.get(key);
  if (live) return live.merge(theirs);
  const r = mergeDocs(mine, theirs, SLOTS[key]);
  if (r.favourites || r.sets) await db().put_meta(key, r.doc);
  return r;
}

// The models' own save only logs a failure, so this stores them itself, always: what counts is what is stored, not what the
// page has learned. -> {added, left: how many of the file's weren't taken}
async function mergeModels(theirs) {
  const isDoc = (d) => d?.v === 1 && d.pairs !== null && typeof d.pairs === "object";
  if (!isDoc(theirs)) throw keep("those in the file can't be read by this version");
  const mine = (await db().get_hx("learned")) ?? { v: 1, pairs: {}, pair_variants: {} };
  const models = hx ? hx.models : Models.load(shipped);
  const learn = async (doc) => { if (hx) await hx.engine.submit("models_import", { doc }); else models.import_(doc); };
  const missing = (doc) => Object.entries(doc.pairs).filter(([k, model]) => models.variantFor(k.split("/").map(Number))?.model !== model).length;
  if (isDoc(mine)) await learn(mine);
  if (!isDoc(mine) || missing(mine)) throw keep("some in this browser can't be read by this version, and are left as they are");
  await learn(theirs);
  const doc = models.export(), added = Object.keys(doc.pairs).filter((k) => !Object.hasOwn(mine.pairs, k) && Object.hasOwn(theirs.pairs, k)).length;
  await db().put_hx("learned", doc);
  return { added, left: missing(theirs) };
}

const list = (parts) => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]);
const sentence = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);

// a zip the owner picked -> {text, bad} for the drawer. The backups go in first, all or none; then favourites and set
// lists, then models. If one of those fails, importing the file again adds just what is missing
export async function importZip(file, name) {
  const own = (await status())?.settings;  // favourites of this browser's own aren't in the file being read
  const r = await call("backup_import", { file, name });
  const added = r.results.filter((x) => x.status === "imported"), had = r.results.length - added.length;
  const out = [];
  if (r.results.length === 1 && added.length) out.push(sentence(added[0].message));
  else if (added.length) out.push(`Imported ${plural(added.length, "backup")}${had ? `, ${had} ${had === 1 ? "was" : "were"} already stored` : ""}.`);
  let favourites = 0, sets = 0, left = 0, models = 0, unknown = 0, bad = r.left_out.length > 0;
  const failed = (what, e) => { bad = true; out.push(`${what} weren't added: ${sentence(e?.message ?? String(e))}${e?.final ? "" : " Import it again."}`); };
  if (r.settings) {
    for (const [key, pedal] of [["ui:ms50g", "ms50g"], ["ui:hxone", "hxone"]]) {
      const theirs = r.settings.prefs?.[key];
      if (!theirs) continue;
      try {
        const m = await mergePrefs(key, theirs);
        favourites += m.favourites; sets += m.sets; left += m.left;
      } catch (e) { failed(`The ${NAMES[pedal]}'s favourites and set lists`, e); }
    }
    try { if (r.settings.learned) ({ added: models, left: unknown } = await mergeModels(r.settings.learned)); } catch (e) { failed("Learned models", e); }
  }
  if (unknown) bad = true;
  await noted(r.results, { settings: !own && !bad && favourites + sets + models > 0 });
  const parts = [favourites && plural(favourites, "favourite"), sets && plural(sets, "set list"), models && plural(models, "learned model")].filter(Boolean);
  if (parts.length) out.push(`Added ${list(parts)}.`);
  if (left) out.push(`Left out ${plural(left, "set list")}: 50 is the most.`);
  if (unknown) out.push(`Left out ${plural(unknown, "learned model")}: this version doesn't know ${unknown === 1 ? "it" : "them"}, or another is in ${unknown === 1 ? "its" : "their"} place.`);
  if (!out.length) out.push("Already stored.");
  for (const x of r.left_out) out.push(`Left out ${x.folder}: ${sentence(x.reason)}`);
  return { text: out.join(" "), bad };
}
