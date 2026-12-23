// Port of src/sweetspot/ops.py: backup, safe_write, restore, plans (design ADR-B2). Line-for-line where the
// result can differ; each function names its Python source. Pedal calls are async (transport.js).
//
// Everything outside the pure checks comes from `deps` (createEngine / the replay sets it):
//   fs            a MemFS-like file tree (memfs.js; in the browser store.js's StoreFS, whose async
//                 commit(path) stores a backup durably in IndexedDB)
//   now()         -> {y, mo, d, h, mi, s, us} local time (timestamped folder names)
//   now_utc()     -> the same in UTC (manifest "created")
//   pid()         -> the process id Python puts in folder names (the browser: "web", spec AC10)
//   sleep(s)      the settle and retry waits
//   sha256hex(b)  async; key_exists(); key_ready() (throws OpError); mac(...parts) and verify(hex, ...parts)
//                 async (trust.js, ADR-B7)
//   job           optional (the browser engine): job.step(slot, backup) records the AC16 job before each
//                 upload; absent in the Python replays, which have no job record
// Calls between the module's own functions go through `F`, so a test can replace one (ADR-B3 faults), as
// Python's tests monkeypatch ops.X.

import { Patch, PatchError, num } from "../core/patch.js";
import { ProtocolError } from "./transport.js";
import { SUPPORTED_MODEL, TESTED_FIRMWARES, SLOTS, OpError, UsageError, structural_problems, validate_patch,
  same_content, slot_label } from "../core/validate.js";
import { OSError, FileExistsError, FileNotFoundError, join, parent, basename, with_suffix } from "./memfs.js";
import { dumps, shquote, strftime_ts, isoformat_utc, g } from "./py.js";

export { SUPPORTED_MODEL, TESTED_FIRMWARES, SLOTS, OpError, UsageError, structural_problems, validate_patch, same_content, slot_label };
export const SETTLE_S = 5.5;
export const PARTIAL_RESTORE = 6;

export const deps = {};

// ops.WriteResult / RestoreResult (dataclasses; the replay compares them field by field)
export class WriteResult {
  constructor(code, message, backup, warnings = [], uploaded = true) {
    this.code = code; this.message = message; this.backup = backup; this.warnings = warnings; this.uploaded = uploaded;
  }
}
export class RestoreResult {
  constructor(code, message, results, warnings = []) { this.code = code; this.message = message; this.results = results; this.warnings = warnings; }
}

const d2 = (n) => String(n).padStart(2, "0");
const isOSError = (e) => e instanceof OSError || e?.pyname === "OSError";
const pyname = (e) => e.pyname ?? e.name;
const parses = (b) => { try { new Patch(b); return true; } catch (e) { if (e instanceof PatchError) return false; throw e; } };

export const F = {
  // ops._durable_write. Async: the store-backed tree (store.js) resolves only once the backup's IndexedDB
  // transaction has completed, the counterpart of Python's fsync, so nothing after it runs before the
  // backup is stored (spec AC10). A failed store raises StoreError, an OSError, where Python's would.
  async _durable_write(path, data, { exclusive = false } = {}) {
    const fs = deps.fs;
    fs.mkdir(parent(path), { parents: true, exist_ok: true });
    try {
      fs.write(path, data, { exclusive });
    } catch (e) {
      if (e instanceof FileExistsError) throw new OpError(`refusing to overwrite existing backup ${path}`);
      throw e;
    }
    if (fs.commit) await fs.commit(path);
  },

  // ops.timestamped_dir
  timestamped_dir(root) { return join(deps.fs.resolve(root), `${strftime_ts(deps.now())}-${deps.pid()}`); },

  // ops.check_target
  async check_target(pedal, allow_untested_firmware = false) {
    const ident = await pedal.identity();
    if (ident.model !== SUPPORTED_MODEL) {
      throw new OpError(`This is a ${ident.model}, firmware ${ident.firmware}. Sweetspot only writes to an ${SUPPORTED_MODEL}.`);
    }
    if (!TESTED_FIRMWARES.includes(ident.firmware)) {
      const msg = `firmware ${ident.firmware} is untested (tested: ${TESTED_FIRMWARES.join(", ")})`;
      // a boolean as in Python, or (browser, ADR-B4) the firmware string the owner allowed: it then counts only
      // for that firmware, so a swap or reconnect to another firmware loses it
      const allowed = allow_untested_firmware === true || (typeof allow_untested_firmware === "string" && allow_untested_firmware === ident.firmware);
      if (!allowed) throw new OpError(`Refusing to write: ${msg}. Re-run with --allow-untested-firmware to proceed.`);
      return [msg];
    }
    return [];
  },

  // ops.safe_write
  async safe_write(pedal, slot, data, backup_dir, { sleep = null, checked = false, allow_untested_firmware = false,
    allow_unknown_effects = false, overwrite_unreadable = false, from_pedal = false, settle = null, expect_old = null,
    warn_playing = true, trusted_unknown_ids = [], log = () => {} } = {}) {
    sleep = sleep ?? deps.sleep;
    settle = settle === null ? SETTLE_S : settle;
    if (!(slot >= 0 && slot < SLOTS)) throw new UsageError("slot must be 0-99");
    const warnings = checked ? [] : await F.check_target(pedal, allow_untested_firmware);
    const ident = await pedal.identity();
    const [patch, w] = validate_patch(data, allow_unknown_effects, { from_pedal, trusted_unknown_ids });
    warnings.push(...w);
    let old;
    try {
      try {
        old = await pedal.read_slot(slot);
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        await sleep(0.5);  // one retry: never skip a backup because of a single bad read
        old = await pedal.read_slot(slot);
      }
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      if (!overwrite_unreadable) {
        throw new OpError(`Could not read slot ${num(slot)} before writing (${e.message}); nothing was written. ` +
          "Power-cycle the pedal and retry. If the slot stays unreadable, --overwrite-unreadable writes it without a backup.");
      }
      old = null;
      warnings.push(`slot ${num(slot)} was unreadable (${e.message}); written without a backup`);
    }
    if (expect_old !== null && old !== null && !same_content(old, expect_old)) {
      throw new OpError(`Slot ${num(slot)} changed since it was read (AUTO SAVE?); nothing was written. Wait 5 s and retry.`);
    }
    const backup = join(backup_dir, `slot-${d2(slot)}.bin`);
    if (old !== null && same_content(old, data)) {
      return new WriteResult(0, `Slot ${num(slot)} already holds "${patch.name}"; nothing written.`, backup, warnings, false);
    }
    await F.refuse_if_selected(pedal, slot);
    F.key_ready();
    F.backup_ready(backup_dir);
    const flags = allow_untested_firmware ? " --allow-untested-firmware" : "";
    let restore_hint;
    if (old !== null) {
      await F.save_pedal_copy(ident, slot, old, backup_dir);
      log(`Backed up slot ${num(slot)} to ${backup}; writing…`);
      if (parses(old)) {
        restore_hint = `Its previous contents are in ${backup}. Power-cycle the pedal if it is ` +
          `unresponsive, then restore with: sweetspot write ${shquote(backup)} ` +
          `${num(slot)} --yes${flags} --backup-dir ${shquote(parent(deps.fs.resolve(backup_dir)))}`;
      } else {
        restore_hint = `It held corrupt data before (saved in ${backup}), so there is no patch to ` +
          `restore: power-cycle the pedal, then write any patch to slot ${num(slot)}.`;
      }
    } else {
      log(`Slot ${num(slot)} is unreadable: writing without a backup…`);
      restore_hint = "It had no readable contents to back up; power-cycle the pedal and write it again.";
    }

    await F.refuse_if_selected(pedal, slot);  // the user may have switched to it since the first check
    if (old !== null) {  // a late AUTO SAVE since the backup read would be overwritten unbacked
      let again;
      try {
        again = await pedal.read_slot(slot);
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        throw new OpError(`Could not re-read slot ${num(slot)} before writing (${e.message}); nothing was written. ` +
          `Its contents are backed up in ${backup}.`);
      }
      if (!same_content(again, old)) {
        throw new OpError(`Slot ${num(slot)} changed while it was being backed up (AUTO SAVE?); nothing was written. Wait 5 s and retry.`);
      }
    }
    if (deps.job) await deps.job.step(slot, old !== null ? backup : null);  // AC16 job record, before the upload
    let res = await F._upload_and_verify(pedal, slot, data, old, patch, old !== null ? backup : null,
      warnings, restore_hint, sleep, log);
    if (res.code === 4 && old !== null) {
      const wait = settle || SETTLE_S;
      await sleep(wait);
      let later;
      try {
        later = await pedal.read_slot(slot);
      } catch (e) {
        return new WriteResult(5, `Slot ${num(slot)}: could not re-read after ${g(wait)} s (${pyname(e)}: ${e.message}). ${restore_hint}`, backup, warnings);
      }
      if (same_content(later, data)) {
        res = new WriteResult(0, `Wrote slot ${num(slot)} "${patch.name}" (verified late). Backup: ${backup}`,
          backup, [...warnings, "the write showed up only after the settle wait"]);
        settle = 0;
      } else if (!same_content(later, old)) {
        return new WriteResult(5, `Slot ${num(slot)} now holds unexpected data. ${restore_hint}`, backup, warnings);
      } else {
        return res;
      }
    }
    if (res.code !== 0) return res;
    let stale;
    try {
      const on_it = (await pedal.location()) === slot;
      stale = on_it && !same_content(await pedal.current_patch(), data);
    } catch (e) {
      return new WriteResult(5, `Slot ${num(slot)} verified, but the pedal's selection could not be checked ` +
        `afterwards (${pyname(e)}: ${e.message}). Re-check with \`sweetspot list\`. ${restore_hint}`, res.backup, res.warnings);
    }
    if (stale) {
      return new WriteResult(5, `Slot ${num(slot)} verified, but the pedal was switched to it during the write and ` +
        "still plays different contents; AUTO SAVE may store them over the write. Switch to " +
        `another patch, then check slot ${num(slot)}. ${restore_hint}`, res.backup, res.warnings);
    }
    if (old !== null && warn_playing) {
      try {
        if (same_content(await pedal.current_patch(), old)) {
          res.warnings.push(`the patch playing on the pedal is identical to slot ${num(slot)}'s previous contents. If it ` +
            `is slot ${num(slot)} (e.g. PRESELECT on), switch patches before editing it, or AUTO SAVE ` +
            "could store the old patch back");
        }
      } catch { /* advisory only; the verified result stands */ }
    }
    if (settle) return F.settle_check(pedal, [[slot, data, restore_hint]], settle, sleep, res);
    return res;
  },

  // ops.settle_check
  async settle_check(pedal, written, wait, sleep, res) {
    await sleep(wait);
    for (const [slot, data, hint] of written) {
      let ok;
      try {
        ok = same_content(await pedal.read_slot(slot), data);
      } catch (e) {
        return new WriteResult(5, `Slot ${num(slot)} verified, but the re-check after ${g(wait)} s failed ` +
          `(${pyname(e)}: ${e.message}). ${hint}`, res.backup, res.warnings);
      }
      if (!ok) {
        return new WriteResult(5, `Slot ${num(slot)} verified, but ${g(wait)} s later it holds different data ` +
          `(a late AUTO SAVE?). ${hint}`, res.backup, res.warnings);
      }
    }
    return res;
  },

  // ops.backup_ready
  backup_ready(root) {
    const fs = deps.fs, p = fs.resolve(root);
    if (fs.exists(p) && !fs.is_dir(p)) throw new OpError(`Backup directory ${p} is not a directory; nothing was written. Use --backup-dir.`);
    let d = p;
    while (!fs.exists(d)) d = parent(d);
    if (!fs.is_dir(d) || !fs.access_w(d)) {
      throw new OpError(`Cannot write backups under ${p} (${d} is not a writable directory); nothing was ` +
        "written. Use --backup-dir to choose another place.");
    }
  },

  // ops.key_ready (trust.js / the replay)
  key_ready() { deps.key_ready(); },

  // ops._manifest_mac / manifest_trusted
  _manifest_mac(model, firmware, slots) { return deps.mac("manifest", model, firmware, ...slots.map((e) => `${e.slot}:${e.sha256}`)); },
  // hmac.compare_digest(mac, _manifest_mac(...)): crypto.subtle.verify (trust.js, ADR-B7)
  _manifest_verify(mac, model, firmware, slots) { return deps.verify(mac, "manifest", model, firmware, ...slots.map((e) => `${e.slot}:${e.sha256}`)); },

  async manifest_trusted(m, ident) {
    try {
      return ident.model === SUPPORTED_MODEL && m.model === SUPPORTED_MODEL && m.firmware === ident.firmware
        && typeof m.mac === "string" && await F._manifest_verify(m.mac, m.model, m.firmware, m.slots);
    } catch {
      return false;  // AttributeError, KeyError, TypeError, ValueError
    }
  },

  // ops.pedal_origin
  async pedal_origin(path, data, ident) {
    if (!deps.key_exists()) return false;
    if (ident.model !== SUPPORTED_MODEL) return false;
    const digest = await deps.sha256hex(data), fs = deps.fs;
    try {
      const rec = JSON.parse(fs.read_text(with_suffix(path, ".origin.json")));
      if (rec && typeof rec === "object" && !Array.isArray(rec) && rec.source === "pedal" && rec.sha256 === digest
        && rec.model === SUPPORTED_MODEL && rec.firmware === ident.firmware && typeof rec.mac === "string"
        && await deps.verify(rec.mac, "origin", SUPPORTED_MODEL, ident.firmware, digest)) return true;
    } catch { /* OSError, ValueError, TypeError */ }
    try {
      const m = JSON.parse(fs.read_text(join(parent(path), "manifest.json")));
      return (await F.manifest_trusted(m, ident)) && m.slots.some((e) => e && typeof e === "object" && Number.isInteger(e.slot)
        && e.sha256 === digest && basename(path) === `slot-${d2(e.slot)}.bin`);
    } catch {
      return false;
    }
  },

  // ops.save_pedal_copy
  async save_pedal_copy(ident, slot, raw, backup_dir) {
    const backup = join(backup_dir, `slot-${d2(slot)}.bin`);
    await F._durable_write(backup, raw, { exclusive: true });
    const digest = await deps.sha256hex(raw);
    await F._durable_write(with_suffix(backup, ".origin.json"), new TextEncoder().encode(dumps(
      { format: 1, source: "pedal", slot, model: ident.model, firmware: ident.firmware,
        sha256: digest, mac: await deps.mac("origin", ident.model, ident.firmware, digest) })), { exclusive: true });
    return backup;
  },

  // ops.refuse_if_selected
  async refuse_if_selected(pedal, slot) {
    let active;
    try {
      active = await pedal.location();
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      throw new OpError(`Could not read which patch is selected (${e.message}); nothing was written. Power-cycle the pedal and retry.`);
    }
    if (active === slot) {
      throw new UsageError(`Slot ${num(slot)} is the patch selected on the pedal; nothing was written. Its live ` +
        "copy would still hold the old patch, and AUTO SAVE could store that over the write. " +
        `Switch to another patch (e.g. \`sweetspot select ${num((slot + 1) % SLOTS)}\`), wait 5 s for AUTO ` +
        "SAVE, then retry.");
    }
  },

  // ops._upload_and_verify
  async _upload_and_verify(pedal, slot, data, old, patch, backup, warnings, restore_hint, sleep, log) {
    let acked, now, first;
    try {
      acked = await pedal.write_slot(slot, data);
      try {
        now = await pedal.read_slot(slot);
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        now = null;
      }
      first = now;
      if (now === null || !same_content(now, data)) {
        await sleep(1.0);  // assumption A-W: flash commit may lag the ack
        now = await pedal.read_slot(slot);
      }
    } catch (e) {
      return new WriteResult(5, `Could not confirm slot ${num(slot)} (${pyname(e)}: ${e.message}). ${restore_hint}`, backup, warnings);
    }
    if (same_content(now, data)) {
      if (!acked) warnings.push("pedal did not acknowledge the write but the slot verified");
      return new WriteResult(0, `Wrote slot ${num(slot)} "${patch.name}" (verified). Backup: ${backup ?? "none"}`, backup, warnings);
    }
    if (old !== null && same_content(now, old) && acked) {
      return new WriteResult(5, `Pedal acknowledged the write, but slot ${num(slot)} still shows its previous ` +
        `contents; its state is uncertain. ${restore_hint}`, backup, warnings);
    }
    if (old === null) return new WriteResult(5, `Slot ${num(slot)} does not hold the new patch after the write. ${restore_hint}`, backup, warnings);
    if (first !== null && !same_content(first, old) && !same_content(first, data)) {
      return new WriteResult(5, `Slot ${num(slot)} showed unexpected data on the first read-back. ${restore_hint}`, backup, warnings);
    }
    if (old !== null && same_content(now, old)) {
      const reads = first !== null && same_content(first, old) ? "two reads 1 s apart" : "the second read";
      return new WriteResult(4, `Pedal did not confirm the write and slot ${num(slot)} still holds its previous ` +
        `contents (${reads}). This slot was not changed.`, backup, warnings);
    }
    return new WriteResult(5, `Slot ${num(slot)} now holds unexpected data. ${restore_hint}`, backup, warnings);
  },

  // ops.backup
  async backup(pedal, directory) {
    const fs = deps.fs, d = directory;
    if (fs.exists(d) && !fs.is_dir(d)) throw new UsageError(`${d} is a file; choose a new directory`);
    if (fs.exists(d) && fs.list(d).length) throw new UsageError(`${d} is not empty; choose a new directory`);
    F.key_ready();
    const ident = await pedal.identity();
    if (ident.model !== SUPPORTED_MODEL) throw new OpError(`This is a ${ident.model}; Sweetspot only backs up an ${SUPPORTED_MODEL}.`);
    fs.mkdir(d, { parents: true, exist_ok: true });
    const entries = [];
    for (let slot = 0; slot < SLOTS; slot++) {
      let data, name;
      try {
        data = await pedal.read_slot(slot);
        name = new Patch(data).name;
      } catch (e) {
        if (!(e instanceof ProtocolError || e instanceof PatchError)) throw e;
        throw new OpError(`Backup incomplete: no manifest written (slot ${num(slot)}: ${e.message})`);
      }
      await F._durable_write(join(d, `slot-${d2(slot)}.bin`), data);
      entries.push({ slot, name, sha256: await deps.sha256hex(data) });
    }
    const manifest = { format: 1, model: ident.model, firmware: ident.firmware, created: isoformat_utc(deps.now_utc()),
      slots: entries, mac: await F._manifest_mac(ident.model, ident.firmware, entries) };
    await F._durable_write(join(d, "manifest.json"), new TextEncoder().encode(dumps(manifest, 1)));
    return manifest;
  },

  async load_backup(directory) { return (await F._load_backup(directory))[1]; },

  // ops._load_backup (`fs`: another tree, for zip.js's import check; the rules and messages are the same)
  async _load_backup(directory, fs = deps.fs) {
    const d = directory;
    let m;
    try {
      m = JSON.parse(fs.read_text(join(d, "manifest.json")));
    } catch (e) {
      if (e instanceof FileNotFoundError) throw new UsageError(`${d} has no manifest.json (incomplete or not a backup)`);
      if (e instanceof SyntaxError) throw new UsageError(`${d}/manifest.json is not valid JSON: ${pyJsonError(e)}`);
      if (e instanceof TypeError) throw new UsageError(`${d}/manifest.json is not UTF-8 text`);
      throw e;
    }
    if (!m || typeof m !== "object" || Array.isArray(m) || m.format !== 1 || m.model !== SUPPORTED_MODEL
      || !Array.isArray(m.slots) || m.slots.length !== SLOTS) throw new UsageError(`${d} is not a complete ${SUPPORTED_MODEL} backup`);
    if (!m.slots.every((e) => e && typeof e === "object" && !Array.isArray(e) && Number.isInteger(e.slot) && typeof e.slot === "number"
      && typeof e.sha256 === "string")) throw new UsageError(`${d}/manifest.json has malformed slot entries`);
    if (!m.slots.every((e, i) => e.slot === i)) throw new UsageError(`${d}/manifest.json slot list must be 0-${SLOTS - 1}, once each, in order`);
    const out = [];
    for (const entry of m.slots) {
      const path = join(d, `slot-${d2(entry.slot)}.bin`);
      let data;
      try {
        data = fs.read(path);
      } catch (e) {
        if (isOSError(e)) throw new UsageError(`cannot read ${path}: ${e.strerror}`);
        throw e;
      }
      if ((await deps.sha256hex(data)) !== entry.sha256) throw new UsageError(`${basename(path)} does not match the manifest checksum`);
      try {
        new Patch(data);
      } catch (e) {
        if (e instanceof PatchError) throw new UsageError(`${basename(path)} is not a valid patch: ${e.message}`);
        throw e;
      }
      out.push(data);
    }
    return [m, out];
  },

  // ops.plan_restore
  async plan_restore(pedal, directory) {
    const wanted = await F.load_backup(directory);
    const plan = [];
    for (let slot = 0; slot < wanted.length; slot++) {
      const now = await pedal.read_slot(slot);
      if (!same_content(now, wanted[slot])) plan.push([slot, parses(now) ? new Patch(now).name : "?", new Patch(wanted[slot]).name]);
    }
    return plan;
  },

  // ops.plan_view
  async plan_view(rp) {
    return [rp.plan, rp.skipped, await Promise.all(rp.plan.map(([slot]) => deps.sha256hex(rp.wanted[slot])))];
  },

  // ops.prepare_restore
  async prepare_restore(pedal, directory, allow_untested_firmware = false) {
    const [manifest, wanted] = await F._load_backup(directory);
    let plan = await F.plan_restore(pedal, directory);
    const ident = await pedal.identity();
    let active;
    try {
      active = await pedal.location();
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      throw new OpError(`Could not read which patch is selected (${e.message}); nothing was written.`);
    }
    const skipped = plan.filter((p) => p[0] === active);
    plan = plan.filter((p) => p[0] !== active);
    if (!plan.length) return new RestorePlan(plan, skipped, false, wanted, "");
    await F.check_target(pedal, allow_untested_firmware);
    F.key_ready();
    const trusted = deps.key_exists() && await F.manifest_trusted(manifest, ident);
    const why = trusted ? "" : (manifest.firmware !== ident.firmware
      ? `taken on firmware ${manifest.firmware === undefined ? "None" : manifest.firmware}, the pedal runs ${ident.firmware}`
      : "not signed by this install");
    if (!trusted) {
      const bad = [];
      for (const [slot] of plan) {
        try {
          validate_patch(wanted[slot]);
        } catch (e) {
          if (!(e instanceof UsageError)) throw e;
          bad.push(`slot ${num(slot)}: ${e.message.split(". Re-run with")[0]}`);
        }
      }
      if (bad.length) throw new UsageError(`Nothing was restored. This backup is ${why}, so its patches are checked like any file, and these fail: ${bad.join("; ")}`);
    }
    return new RestorePlan(plan, skipped, trusted, wanted, why);
  },

  // ops.restore
  async restore(pedal, directory, backup_root, { sleep = null, allow_untested_firmware = false, backup_dir_arg = null,
    expect_plan = null, log = () => {} } = {}) {
    const advice = {};
    const res = await F._restore(pedal, directory, backup_root, { sleep, allow_untested_firmware, backup_dir_arg, log, _advice: advice, _expect: expect_plan });
    const plan = advice.plan ?? [];
    const written = new Set(plan.filter((x, i) => i < res.results.length && res.results[i].uploaded && res.results[i].code !== 4));
    const hit = (advice.playing_like ?? []).filter((x) => written.has(x));
    if (hit.length) {
      res.warnings = [...res.warnings, `the patch playing on the pedal is identical to the previous contents of slot(s) ${hit.map(num).join(", ")}. If it is one ` +
        "of them (e.g. PRESELECT on), switch patches before editing it, or AUTO SAVE could store the old patch back"];
    }
    return res;
  },

  // ops._restore
  async _restore(pedal, directory, backup_root, { sleep = null, allow_untested_firmware = false, backup_dir_arg = null,
    log = () => {}, _advice, _expect = null }) {
    const rp = await F.prepare_restore(pedal, directory, allow_untested_firmware);
    if (_expect !== null && JSON.stringify(await F.plan_view(rp)) !== JSON.stringify(_expect)) {  // tuple equality
      throw new UsageError("The backup or the pedal changed since the preview; nothing was restored. Review the restore again.");
    }
    let warnings = rp.plan.length ? await F.check_target(pedal, allow_untested_firmware) : [];
    if (rp.plan.length) F.backup_ready(backup_root);
    let playing_like = [];
    try {
      const live = rp.plan.length ? await pedal.current_patch() : null;
      for (const [s] of rp.plan) if (live !== null && same_content(await pedal.read_slot(s), live)) playing_like.push(s);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      playing_like = [];
    }
    _advice.playing_like = playing_like;
    _advice.plan = rp.plan.map(([x]) => x);
    const { plan, skipped, trusted, wanted } = rp;
    if (!trusted && plan.length) warnings = [...warnings, `backup ${rp.why_untrusted}: patches were fully checked`];
    const again = `sweetspot restore ${shquote(deps.fs.resolve(directory))} --yes` + (allow_untested_firmware ? " --allow-untested-firmware" : "") +
      (backup_dir_arg ? ` --backup-dir ${shquote(deps.fs.resolve(backup_dir_arg))}` : "");
    const bdir = F.timestamped_dir(backup_root);
    const results = [];
    for (const [slot] of plan) {
      let r;
      try {
        r = await F.safe_write(pedal, slot, wanted[slot], bdir, { sleep, checked: true, settle: 0, warn_playing: false,
          allow_untested_firmware, from_pedal: trusted, log });
      } catch (e) {
        const msg = e instanceof OpError || e instanceof UsageError ? e.message : `${pyname(e)}: ${e.message}`;
        r = new WriteResult(4, msg, null, [], false);
      }
      results.push(r);
      if (r.code) {
        const completed = plan.slice(0, results.length - 1).filter((_, i) => results[i].uploaded).map(([x]) => x);
        const done = completed.map(num).join(", ") || "none";
        const code = r.code === 4 && completed.length ? PARTIAL_RESTORE : r.code;
        const msg = `Stopped at slot ${num(slot)} (completed: ${done}): ${r.message}` + skipped.map(([x]) => ` Slot ${num(x)} was skipped (selected patch).`).join("");
        if (completed.length) {
          const hint = `Run \`${again}\` again.`;
          const chk = await F.settle_check(pedal, completed.map((x) => [x, wanted[x], hint]), SETTLE_S, sleep ?? deps.sleep, r);
          if (chk !== r) return new RestoreResult(5, `${msg} Also: ${chk.message}`, results, warnings);
        }
        return new RestoreResult(code, msg, results, warnings);
      }
    }
    if (plan.length) {
      const hint = `Run \`${again}\` again to finish.`;
      const last = await F.settle_check(pedal, plan.map(([s]) => [s, wanted[s], hint]), SETTLE_S, sleep ?? deps.sleep, results[results.length - 1]);
      if (last.code) return new RestoreResult(5, last.message, results, warnings);
    }
    if (skipped.length) {
      const s0 = skipped[0][0], other = plan.length ? plan[0][0] : (s0 + 1) % SLOTS;
      return new RestoreResult(PARTIAL_RESTORE, `restored ${results.filter((r) => r.uploaded).length}; slot ${num(s0)} was skipped because it ` +
        `is the patch selected on the pedal. Switch to another patch (e.g. \`sweetspot select ${num(other)}\`), wait 5 s ` +
        `for AUTO SAVE, then run \`${again}\` to restore it.`, results, warnings);
    }
    const written = results.filter((r) => r.uploaded).length;
    return new RestoreResult(0, `restored ${written}, unchanged ${SLOTS - written}`, results, warnings);
  },

  // ops.prepare_write
  async prepare_write(pedal, slot, { data = null, source_path = null, rename_to = null, backup_root,
    allow_untested_firmware = false, allow_unknown_effects = false, overwrite_unreadable = false, trusted_unknown_ids = [] } = {}) {
    if ((data === null) === (rename_to === null)) throw new UsageError("give either a patch or a new name");
    if (!(slot >= 0 && slot < SLOTS)) throw new UsageError("slot must be 0-99");
    let current;
    try {
      current = await pedal.read_slot(slot);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      if (!overwrite_unreadable || rename_to !== null) {
        throw new OpError(`Could not read slot ${num(slot)} (${e.message}); nothing was written. ` +
          "Power-cycle the pedal and retry. If it stays unreadable, `write` with --overwrite-unreadable replaces it without a backup.");
      }
      current = null;
    }
    const old = slot_label(current);
    let nw, from_pedal, message;
    if (data !== null) {
      try {
        nw = new Patch(data);
      } catch (e) {
        if (e instanceof PatchError) throw new UsageError(e.message);
        throw e;
      }
      if (current !== null && same_content(current, nw.raw)) {
        return new WritePlan(slot, nw.raw, current, old, nw.name, false, false, allow_unknown_effects, true,
          `Slot ${num(slot)} already holds "${nw.name}"; nothing to do.`, [...trusted_unknown_ids]);
      }
      from_pedal = source_path !== null && await F.pedal_origin(source_path, nw.raw, await pedal.identity());
      if (!from_pedal) validate_patch(nw.raw, allow_unknown_effects, { trusted_unknown_ids });
      const nob = current === null ? " (it is unreadable: no backup is possible)" : "";
      message = `Would overwrite slot ${num(slot)} "${old}" with "${nw.name}"${nob}`;
    } else {
      if (current === null || !parses(current)) throw new UsageError(`Slot ${num(slot)} holds no valid patch to rename; write a patch to it instead.`);
      try {
        nw = new Patch(current).renamed(rename_to);
      } catch (e) {
        if (e instanceof PatchError) throw new UsageError(e.message);
        throw e;
      }
      if (same_content(current, nw.raw)) {
        return new WritePlan(slot, nw.raw, current, old, nw.name, true, false, allow_unknown_effects, true,
          `Slot ${num(slot)} is already named "${nw.name}"; nothing to do.`);
      }
      from_pedal = true;
      message = `Would rename slot ${num(slot)} "${old}" → "${nw.name}"`;
    }
    await F.refuse_if_selected(pedal, slot);
    await F.check_target(pedal, allow_untested_firmware);
    F.key_ready();
    F.backup_ready(backup_root);
    return new WritePlan(slot, nw.raw, current, old, nw.name, from_pedal, overwrite_unreadable && current === null,
      allow_unknown_effects, false, message, [...trusted_unknown_ids]);
  },

  // ops.run_plan
  async run_plan(pedal, plan, backup_root, { allow_untested_firmware = false, sleep = null, log = () => {} } = {}) {
    if (plan.noop) return new WriteResult(0, plan.message, null, [], false);
    return F.safe_write(pedal, plan.slot, plan.data, F.timestamped_dir(backup_root), { sleep, allow_untested_firmware,
      allow_unknown_effects: plan.allow_unknown_effects, overwrite_unreadable: plan.overwrite_unreadable,
      from_pedal: plan.from_pedal, settle: SETTLE_S, expect_old: plan.current, trusted_unknown_ids: plan.trusted_unknown_ids, log });
  },
};

// ops.RestorePlan
export class RestorePlan {
  constructor(plan, skipped, trusted, wanted, why_untrusted = "") {
    this.plan = plan; this.skipped = skipped; this.trusted = trusted; this.wanted = wanted; this.why_untrusted = why_untrusted;
  }
}

// ops.WritePlan (frozen)
export class WritePlan {
  constructor(slot, data, current, old_name, new_name, from_pedal, overwrite_unreadable, allow_unknown_effects, noop, message,
    trusted_unknown_ids = []) {
    Object.assign(this, { slot, data, current, old_name, new_name, from_pedal, overwrite_unreadable, allow_unknown_effects,
      noop, message, trusted_unknown_ids: Object.freeze([...trusted_unknown_ids]) });
    Object.freeze(this);
  }
}

// json.JSONDecodeError's text for the shapes JSON.parse reports (the replay compares it as external text)
function pyJsonError(e) { return e.message; }

export { structural_problems as _structural_problems };
