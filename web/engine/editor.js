// Port of src/sweetspot/web/editor.py (EditorMixin): the patch editor's worker commands (docs/chain
// design: Worker; ADR-15..18). Mixed into PedalWorker (engine.js), so everything here runs as a job on the
// engine's one queue. The page sends structured drafts, never bytes; the engine keeps a snapshot of each
// opened patch and builds every save from it with chain.js, then writes through ops.prepare_write / run_plan.
// Calls to ops go through ops.F, so a test can replace one (as Python's tests monkeypatch ops.X).

import * as ops from "./ops.js";
import * as chain from "../core/chain.js";
import { OSError, join, parent, basename } from "./memfs.js";
import { ProtocolError } from "./transport.js";
import { EMPTY_ID, lookup } from "../core/effects.js";
import { Patch, PatchError, num } from "../core/patch.js";
import * as state from "./state.js";

const { F, UsageError, OpError, SLOTS } = ops;

export const MAX_SESSIONS_PER_CONN = 8;
export const PLAN_TTL_S = 600.0;  // the same as the worker's plans

const isOSError = (e) => e instanceof OSError || e?.pyname === "OSError" || e?.name === "OSError";
const pyname = (e) => e?.pyname ?? e?.name ?? "Error";
const str = (v) => (v === null || v === undefined ? "None" : String(v));  // f"{v}"
const pmod = (a, n) => ((a % n) + n) % n;  // Python's % for a negative left side

// editor.EditorSession
export class EditorSession {
  constructor(slot, snapshot, conn, version = 1) { this.slot = slot; this.snapshot = snapshot; this.conn = conn; this.version = version; }
}

// editor.WriteRecord (frozen): a verified (or post-check-failed switch-away) write, for "Restore previous contents"
export class WriteRecord {
  constructor(slot, written, observed_buffer, observed_stored, switch_away) {
    Object.assign(this, { slot, written, observed_buffer, observed_stored, switch_away });
    Object.freeze(this);
  }
}

// editor.SwitchPlan
export class SwitchPlan {
  constructor(kind, nn, built, snapshot, also_buffer, stored_at_preview, also_stored, mm, mm_content, mm_empty, trusted,
    source_path, session, conn, created) {
    Object.assign(this, { kind, nn, built, snapshot, also_buffer, stored_at_preview, also_stored, mm, mm_content, mm_empty,
      trusted, source_path, session, conn, created });
  }
}

// editor._unknown_ids
function _unknown_ids(raw) {
  let p;
  try {
    p = new Patch(raw);
  } catch (e) {
    if (e instanceof PatchError) return [];
    throw e;
  }
  return [...new Set(p.effects.filter((e) => e.id !== EMPTY_ID && !lookup(e.id).known).map((e) => e.id))].sort((a, b) => a - b);
}

// editor._same
const _same = (a, b) => ops.same_content(a, b);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array);
const sameKeys = (o, keys) => { const k = Object.keys(o); return k.length === keys.length && keys.every((x) => k.includes(x)); };

// editor.EditorMixin: requires the PedalWorker members it uses (pedal, _library, backup_root, _new_plan, ...)
export const EditorMixin = (Base) => class extends Base {
  // ---- helpers ----------------------------------------------------------------------------------------
  // EditorMixin.current_content: the edit buffer if `slot` is playing now, else its stored bytes
  async current_content(slot) {
    return (await this.pedal.location()) === slot ? this.pedal.current_patch() : this.pedal.read_slot(slot);
  }

  // EditorMixin._session
  _session(sid) {
    const s = typeof sid === "string" ? (this._sessions.get(sid) ?? null) : null;
    if (s === null || s.conn !== this._conn) throw new UsageError("This editor session has ended. Reopen the patch.");
    return [sid, s];
  }

  // EditorMixin._new_session
  _new_session(slot, snapshot) {
    const mine = [...this._sessions].filter(([, v]) => v.conn === this._conn).map(([k]) => k);
    for (const k of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_PER_CONN + 1))) this._drop_session(k);  // the oldest go first
    const sid = this._token_hex(16);
    this._sessions.set(sid, new EditorSession(slot, snapshot, this._conn));
    return sid;
  }

  // EditorMixin._drop_session
  _drop_session(sid) {
    this._sessions.delete(sid);
    this._plans = new Map([...this._plans].filter(([, v]) => (v.inputs.session ?? null) !== sid));
    this._switch_plans = new Map([...this._switch_plans].filter(([, v]) => v.session !== sid));
  }

  // EditorMixin.drop_connection_sessions
  drop_connection_sessions(conn) {
    for (const sid of [...this._sessions].filter(([, v]) => v.conn === conn).map(([k]) => k)) this._drop_session(sid);
  }

  // EditorMixin._draft_json
  static _draft_json(d) {
    return { name: d.name, effects: d.effects.map((f) => (f.keep !== null ? { keep: f.keep, on: f.on }
      : { id: f.id, on: f.on, values: [...f.values] })) };
  }

  // EditorMixin._editor_payload: the editor's view of its session: draft and the snapshot's effects
  _editor_payload(sid) {
    const s = this._sessions.get(sid);
    const p = new Patch(s.snapshot);
    const source = chain.is_empty_form(p) ? [] : p.effects.map((e) => ({ index: e.index, id: e.id, name: e.name,
      known: lookup(e.id).known && e.id !== EMPTY_ID, category: chain.category_of(e.id), enabled: e.enabled }));
    return { session: sid, version: s.version, slot: s.slot, source_effects: source,
      draft: this.constructor._draft_json(chain.draft_from_patch(p)) };
  }

  // EditorMixin._open_reply
  async _open_reply(sid, s) {
    const p = new Patch(s.snapshot);
    let mm = null;
    try {
      const m = this._choose_mm(s.slot);
      mm = { slot: m, name: this._library[m].name, empty: Boolean(this._library[m].empty) };
    } catch (e) {
      if (!(e instanceof UsageError)) throw e;
    }
    const playing = (await this.pedal.location()) === s.slot;
    const unstored = playing && !_same(s.snapshot, await this.pedal.read_slot(s.slot));
    // chain: the snapshot's values, tempo included, for the page to check against what it shows (docs/ux ADR-X1)
    return { ...this._editor_payload(sid), playing, unstored, mm, chain: state.library_entry(s.slot, s.snapshot).chain, name: p.name, catalog: state.effect_catalog(this._effects_table) };
  }

  // EditorMixin._parse_draft
  _parse_draft(name, effects) {
    if (typeof name !== "string" || [...name].length > 64) throw new UsageError("The name must be text.");
    if (!Array.isArray(effects) || effects.length > chain.MAX_EFFECTS) throw new UsageError("A patch holds up to 6 effects.");
    const out = [];
    effects.forEach((e, i) => {
      if (!isPlainObject(e)) throw new UsageError(`Effect ${i + 1} is malformed.`);
      const on = e.on;
      if (typeof on !== "boolean") throw new UsageError(`Effect ${i + 1}: on must be true or false.`);
      if (sameKeys(e, ["keep", "on"])) {
        out.push(chain.DraftFx({ keep: this._int(e.keep, `Effect ${i + 1} keep`, 0, chain.MAX_EFFECTS - 1), on }));
      } else if (sameKeys(e, ["id", "on", "values"])) {
        const eid = this._int(e.id, `Effect ${i + 1} id`, 0, (1 << 29) - 1);
        if (eid === EMPTY_ID) throw new UsageError("Send an empty list for an empty chain.");
        const vals = e.values;
        if (!Array.isArray(vals) || vals.length > 19) throw new UsageError(`Effect ${i + 1}: values must be a list.`);
        out.push(chain.DraftFx({ id: eid, on, values: vals.map((v) => this._int(v, `Effect ${i + 1} value`, 0, 4095)) }));
      } else {
        throw new UsageError(`Effect ${i + 1} must be either {id, on, values} or {keep, on}.`);
      }
    });
    return chain.Draft(name, out);
  }

  // EditorMixin._check_source
  async _check_source(s) {
    if (!_same(await this.current_content(s.slot), s.snapshot)) throw new UsageError(`Patch ${num(s.slot)} changed on the pedal since you opened the editor.`);
  }

  // EditorMixin._choose_mm
  _choose_mm(nn, exclude = []) {
    const ex = new Set(exclude);
    const cands = this._library.filter((r) => r.slot !== nn && r.state === "ok" && !ex.has(r.slot));
    const empties = cands.filter((r) => r.empty).map((r) => r.slot);
    if (empties.length) return Math.min(...empties);
    const ok = new Set(cands.map((r) => r.slot));
    for (let k = 1; k < SLOTS; k++) {
      for (const slot of [pmod(nn + k, SLOTS), pmod(nn - k, SLOTS)]) if (ok.has(slot)) return slot;
    }
    throw new UsageError("There is no other patch to switch to while saving.");
  }

  // EditorMixin._pick_mm: choose MM and re-read it now; re-pick once if it no longer matches the library
  async _pick_mm(nn) {
    const tried = new Set();
    for (let n = 0; n < 2; n++) {
      const mm = this._choose_mm(nn, tried);
      const was_empty = Boolean(this._library[mm].empty);
      const raw = await this.pedal.read_slot(mm);
      let p;
      try {
        p = new Patch(raw);
      } catch (e) {
        if (!(e instanceof PatchError)) throw e;
        p = null;
      }
      if (p !== null && (!was_empty || chain.is_empty_content(raw))) return [mm, raw, was_empty];
      this._library[mm] = state.library_entry(mm, raw);
      tried.add(mm);
    }
    throw new UsageError("There is no other patch to switch to while saving.");
  }

  // EditorMixin._refresh_slot
  async _refresh_slot(slot) {
    try {
      this._library[slot] = state.library_entry(slot, await this.pedal.read_slot(slot));
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      this._library[slot] = state.library_entry(slot, null, e);
    }
  }

  // ---- commands ---------------------------------------------------------------------------------------
  // EditorMixin._op_editor_open
  async _op_editor_open(slot) {
    slot = this._int(slot, "slot", 0, SLOTS - 1);
    let raw, p;
    try {
      raw = await this.current_content(slot);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      throw new UsageError(`Patch ${num(slot)} can't be read (${e.message}); it can't be edited.`);
    }
    try {
      p = new Patch(raw);
    } catch (e) {
      if (!(e instanceof PatchError)) throw e;
      throw new UsageError(`Patch ${num(slot)} can't be decoded: it can't be edited. Erase it or load a patch into it.`);
    }
    try {
      chain.draft_from_patch(p);
    } catch (e) {
      if (!(e instanceof chain.OutOfRange)) throw e;
      throw new UsageError(`Patch ${num(slot)} can't be edited: ${e.message}.`);
    }
    const probs = ops.structural_problems(p);
    if (probs.length) throw new UsageError(`Patch ${num(slot)} can't be edited: ${probs[0]}.`);
    const sid = this._new_session(slot, raw);
    return this._open_reply(sid, this._sessions.get(sid));
  }

  // EditorMixin._op_editor_new
  async _op_editor_new(slot, name) {
    slot = this._int(slot, "slot", 0, SLOTS - 1);
    const raw = await this.current_content(slot);
    if (!chain.is_empty_content(raw)) throw new UsageError(`Slot ${num(slot)} isn't Empty; open it with Edit patch instead.`);
    if (typeof name !== "string") throw new UsageError("The name must be text.");
    const probs = chain.rule_problems(new Patch(raw), chain.Draft(name, []));
    if (probs.length) throw new UsageError(probs[0]);
    const sid = this._new_session(slot, raw);
    const out = await this._open_reply(sid, this._sessions.get(sid));
    out.draft.name = name;  // a New patch starts changed: its baseline is the Empty snapshot
    out.new = true;
    return out;
  }

  // EditorMixin._op_editor_close
  _op_editor_close(session) {
    const [sid] = this._session(session);
    this._drop_session(sid);
    return null;
  }

  // EditorMixin._op_editor_plan
  async _op_editor_plan(session, version, target, name, effects) {
    const [sid, s] = this._session(session);
    if (this._int(version, "version", 0, 1 << 30) !== s.version) throw new UsageError("The editor was refreshed. Review the patch and save again.");
    target = this._int(target, "target", 0, SLOTS - 1);
    const d = this._parse_draft(name, effects);
    await this._check_source(s);
    const src = new Patch(s.snapshot);
    const probs = chain.rule_problems(src, d);
    if (probs.length) throw new UsageError(probs[0]);
    const built = chain.build_patch(src, d);
    const trusted = _unknown_ids(s.snapshot);
    const playing = await this.pedal.location();
    // no-op only when the pedal's memory already holds it too (with AUTO SAVE off, the edit buffer can hold
    // live tweaks that were never stored: saving them unchanged must still write)
    if (target === s.slot && _same(built, s.snapshot) && _same(built, await this.pedal.read_slot(target))) {
      return { plan_id: null, noop: true, message: `Patch ${num(target)} has no changes to save.` };
    }
    if (target === s.slot && playing === target) return this._plan_switch("switch", target, built, s.snapshot, [], trusted, null, sid);
    if (target === playing) {
      throw new UsageError(`Patch ${num(target)} is playing. Choose another slot, or switch the pedal to another patch first.`);
    }
    const plan = await F.prepare_write(this.pedal, target, { data: built, backup_root: this.backup_root,
      allow_untested_firmware: this.allow_untested, trusted_unknown_ids: trusted });
    const before_raw = plan.current;
    if (plan.noop) return { plan_id: null, noop: true, message: plan.message };
    const inp = { slot: target, data: built, trusted, current: plan.current, session: sid };
    return { plan_id: this._new_plan("write", inp), noop: false, kind: "write", message: plan.message,
      slot: target, old_name: plan.old_name, new_name: plan.new_name,
      before: before_raw ? state.chain_names(before_raw) : [], after: state.chain_names(built),
      replaces: target === s.slot || this._library[target].empty ? null : plan.old_name };
  }

  // EditorMixin._op_plan_copy
  async _op_plan_copy(source, target) {
    source = this._int(source, "source", 0, SLOTS - 1);
    target = this._int(target, "target", 0, SLOTS - 1);
    if (source === target) throw new UsageError("Choose a different slot to copy to.");
    let raw, p;
    try {
      raw = await this.current_content(source);
      p = new Patch(raw);
    } catch (e) {
      if (e instanceof ProtocolError) throw new UsageError(`Patch ${num(source)} can't be read (${e.message}); it can't be copied.`);
      if (e instanceof PatchError) throw new UsageError(`Patch ${num(source)} can't be decoded; it can't be copied.`);
      throw e;
    }
    try {
      chain.draft_from_patch(p);
    } catch (e) {
      if (!(e instanceof chain.OutOfRange)) throw e;
      throw new UsageError(`Patch ${num(source)} can't be copied: ${e.message}.`);
    }
    const trusted = _unknown_ids(raw);
    const plan = await F.prepare_write(this.pedal, target, { data: raw, backup_root: this.backup_root,
      allow_untested_firmware: this.allow_untested, trusted_unknown_ids: trusted });
    if (plan.noop) return { plan_id: null, noop: true, message: plan.message };
    const inp = { slot: target, data: raw, trusted, current: plan.current };
    const empty = Boolean(this._library[target].empty);
    return { plan_id: this._new_plan("write", inp), noop: false, kind: "write", message: plan.message,
      slot: target, old_name: plan.old_name, new_name: plan.new_name, replaces: empty ? null : plan.old_name };
  }

  // EditorMixin._op_plan_erase
  async _op_plan_erase(slot) {
    slot = this._int(slot, "slot", 0, SLOTS - 1);
    if ((await this.pedal.location()) === slot) throw new UsageError(`Patch ${num(slot)} is playing. Switch to another patch first.`);
    let raw;
    try {
      raw = await this.pedal.read_slot(slot);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      throw new UsageError(`Slot ${num(slot)} is unreadable (${e.message}); it can't be backed up, so it can't be erased.`);
    }
    if (chain.is_empty_content(raw)) return { plan_id: null, noop: true, message: `Slot ${num(slot)} is already Empty.` };
    const data = chain.erase_bytes(raw);
    const plan = await F.prepare_write(this.pedal, slot, { data, backup_root: this.backup_root, allow_untested_firmware: this.allow_untested });
    if (plan.noop) return { plan_id: null, noop: true, message: `Slot ${num(slot)} is already Empty.` };
    const inp = { slot, data, trusted: [], current: plan.current };
    return { plan_id: this._new_plan("write", inp), noop: false, kind: "write",
      message: `Would erase slot ${num(slot)} "${plan.old_name}" (it becomes Empty)`,
      slot, old_name: plan.old_name, new_name: "Empty" };
  }

  // ---- the switch-away write (ADR-17) -----------------------------------------------------------------
  // EditorMixin._plan_switch
  async _plan_switch(kind, nn, built, snapshot, also_buffer, trusted, source_path, sid, also_stored = []) {
    const from_pedal = Boolean(source_path && this._ident && await F.pedal_origin(source_path, built, this._ident));
    ops.validate_patch(built, false, { from_pedal, trusted_unknown_ids: trusted });
    await F.check_target(this.pedal, this.allow_untested);
    F.key_ready();
    F.backup_ready(this.backup_root);
    let stored;
    try {
      stored = await this.pedal.read_slot(nn);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      throw new UsageError(`Slot ${num(nn)} can't be read (${e.message}); its stored copy couldn't be backed up.`);
    }
    const [mm, mm_raw, mm_empty] = await this._pick_mm(nn);
    const plan = new SwitchPlan(kind, nn, built, snapshot, also_buffer, stored, also_stored, mm, mm_raw, mm_empty,
      trusted, source_path, sid, this._conn, this._clock());
    const pid = this._token_urlsafe(16);
    const now = this._clock();
    this._switch_plans = new Map([...this._switch_plans].filter(([, v]) => now - v.created < PLAN_TTL_S));
    this._switch_plans.set(pid, plan);
    const mm_name = this._library[mm].name;
    const meanwhile = mm_empty ? "(Empty)" : `“${mm_name}” will sound meanwhile`;
    const verb = kind === "switch_restore" ? "restore" : "save";
    return { plan_id: pid, noop: false, kind, slot: nn, mm, mm_name, mm_empty, new_name: new Patch(built).name,
      before: state.chain_names(snapshot), after: state.chain_names(built),
      message: `Patch ${num(nn)} is playing. Sweetspot will switch to patch ${num(mm)} ${meanwhile} ` +
        `for a few seconds, ${verb}, then switch back.` };
  }

  // EditorMixin._op_run_switch_write
  async _op_run_switch_write(plan_id) {
    const sp = typeof plan_id === "string" ? (this._switch_plans.get(plan_id) ?? null) : null;
    if (sp === null || sp.conn !== this._conn || this._clock() - sp.created >= PLAN_TTL_S) {
      throw new UsageError("This preview has expired or was already used; review it again.");
    }
    this._switch_plans.delete(plan_id);
    const { nn, mm } = sp;
    this._job?.begin(sp.kind === "switch_restore" ? "switch_restore" : "switch_write");
    const sleep = this._sleep;
    const stamp = this._hms();
    this._log(`${stamp} confirmed ${sp.kind} slot ${num(nn)} (switching to ${num(mm)})`);
    // 1. NN still playing, edit buffer as expected: nothing has changed yet if this fails
    if ((await this.pedal.location()) !== nn) throw new UsageError(`Patch ${num(nn)} is no longer playing; nothing was changed. Save again.`);
    const buf = await this.pedal.current_patch();
    if (![sp.snapshot, ...sp.also_buffer].some((b) => _same(buf, b))) {
      throw new UsageError(`Patch ${num(nn)} changed on the pedal since you opened the editor; nothing was changed.`);
    }
    // 2. MM still what the preview named
    if (!_same(await this.pedal.read_slot(mm), sp.mm_content)) throw new UsageError(`Patch ${num(mm)} changed since the preview; nothing was changed. Save again.`);
    // 3. safety copy of NN's stored bytes, then switch
    const stamped = F.timestamped_dir(this.backup_root);
    let safety;
    try {
      safety = await F.save_pedal_copy(this._ident, nn, sp.stored_at_preview, join(parent(stamped), "pre-switch-" + basename(stamped)));
    } catch (e) {
      if (!(isOSError(e) || e instanceof OpError)) throw e;
      throw new OpError(`Couldn't save a safety copy of patch ${num(nn)} (${e.message}); nothing was changed.`);
    }
    const safety_id = await this._remember(safety);
    // the AC16 job record, before the first command that changes the pedal (the select); a failure
    // refuses the job with job-record-failed (design "Store hooks")
    if (this._job) await this._job.preswitch(nn, safety);
    let started = false;  // run_plan entered: from here a failure may have reached the pedal

    const where = async () => {
      try {
        return await this.pedal.location();
      } catch (e) {
        if (e instanceof ProtocolError) return null;
        throw e;
      }
    };
    const playing_text = (now) => (now !== null ? `Patch ${num(now)} is playing.` : "Playing patch unknown.");

    let res;
    try {
      await this.pedal.select(mm);
      await sleep(ops.SETTLE_S);
      // 4. what AUTO SAVE did to NN
      const stored = await this.pedal.read_slot(nn);
      if (![sp.stored_at_preview, sp.snapshot, ...sp.also_stored].some((b) => _same(stored, b))) {
        return this._switch_result(4, `Patch ${num(nn)} changed on the pedal when Sweetspot switched away; ` +
          `nothing was written. Patch ${num(mm)} is playing. ${num(nn)}'s earlier ` +
          `copy is backed up at ${safety}.`, nn, await where(), null, safety_id, sp, { backup: safety });
      }
      // 5. the selection really moved
      if ((await this.pedal.location()) !== mm) {
        return this._switch_result(4, `The pedal didn't switch to patch ${num(mm)}; nothing was written.`,
          nn, await where(), null, safety_id, sp, { backup: safety });
      }
      // 6. the normal write path (refuse_if_selected passes: NN isn't selected now). source_path gives the
      // same ADR-10 trust as at preview time (a restore of a pedal-origin backup).
      let plan = await F.prepare_write(this.pedal, nn, { data: sp.built, source_path: sp.source_path,
        backup_root: this.backup_root, allow_untested_firmware: this.allow_untested, trusted_unknown_ids: sp.trusted });
      plan = new ops.WritePlan(plan.slot, plan.data, stored, plan.old_name, plan.new_name, plan.from_pedal,
        plan.overwrite_unreadable, plan.allow_unknown_effects, plan.noop, plan.message, plan.trusted_unknown_ids);
      started = true;
      res = await F.run_plan(this.pedal, plan, this.backup_root, { allow_untested_firmware: this.allow_untested,
        sleep: this._sleep, log: (l) => this._log(l) });
    } catch (e) {
      if (e instanceof ProtocolError) {
        if (!this.pedal.port_present()) throw e;  // the existing lost-connection mapping
        const now = await where();
        if (started) {
          return this._switch_result(5, `The pedal didn't answer during the save (${e.message}). Patch ${num(nn)}: ` +
            `outcome uncertain. ${playing_text(now)} Its earlier copy is backed up at ` +
            `${safety}.`, nn, now, safety_id, safety_id, sp, { backup: safety });
        }
        return this._switch_result(4, `The pedal didn't answer (${e.message}); nothing was written. ${playing_text(now)}`,
          nn, now, null, safety_id, sp, { backup: safety });
      }
      if (e instanceof UsageError || e instanceof OpError || e instanceof PatchError || isOSError(e)) {
        // refusals and local errors (disk full): prepare_write and safe_write raise these only before any
        // upload; an OSError from a vanished MIDI port goes to the lost-connection mapping
        if (isOSError(e) && !this.pedal.port_present()) throw e;
        const now = await where();
        return this._switch_result(4, `${e.message} ${playing_text(now)} Patch ${num(nn)} wasn't loaded.`, nn, now, null,
          safety_id, sp, { backup: safety });
      }
      // after switching away, always say what is playing
      const now = await where();
      if (started) {
        return this._switch_result(5, `Internal error during the save (${pyname(e)}: ${e?.message ?? e}). Patch ` +
          `${num(nn)}: outcome uncertain. ${playing_text(now)}`, nn, now, safety_id,
        safety_id, sp, { backup: safety });
      }
      return this._switch_result(4, `Internal error before the save (${pyname(e)}: ${e?.message ?? e}); nothing ` +
        `was written. ${playing_text(now)}`, nn, now, null, safety_id, sp, { backup: safety });
    }
    const bid = (await this._remember(res.backup)) || safety_id;
    if (res.code !== 0) {
      const now = await where();
      return this._switch_result(res.code, `${res.message} ${playing_text(now)} Patch ${num(nn)} wasn't loaded.`,
        nn, now, bid, bid, sp, { backup: res.backup });
    }
    // 7. switch back only after a verified write
    try {
      await this.pedal.select(nn);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      const now = await where();
      this._after_switch_success(sp, nn, bid);
      const who = now !== null ? `patch ${num(now)} is playing` : "playing patch unknown";
      return this._switch_result(0, `Saved and verified, but couldn't switch back: ${who}.`,
        nn, now, bid, bid, sp, { backup: res.backup });
    }
    // 8. post-check: no extra wait (ADR-17)
    let got_stored, got_buf;
    try {
      got_stored = await this.pedal.read_slot(nn);
      got_buf = await this.pedal.current_patch();
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
      if (bid) this._records.set(bid, new WriteRecord(nn, sp.built, sp.built, sp.built, true));
      return this._switch_result(5, `Saved and verified, but the check after switching back failed (${e.message}): ` +
        `outcome uncertain. Check patch ${num(nn)}, or use Restore previous ` +
        "contents.", nn, await where(), bid, bid, sp, { backup: res.backup });
    }
    if (!(_same(got_stored, sp.built) && _same(got_buf, sp.built))) {
      if (bid) this._records.set(bid, new WriteRecord(nn, sp.built, got_buf, got_stored, true));
      return this._switch_result(5, `Patch ${num(nn)} doesn't hold the saved version after switching back. ` +
        "Check it, or use Restore previous contents.", nn, nn, bid, bid, sp, { backup: res.backup });
    }
    // 9. verified
    this._after_switch_success(sp, nn, bid);
    const verb = sp.kind === "switch" ? "Saved" : "Restored";
    return this._switch_result(0, `${verb} patch ${num(nn)} (verified). Backup: ${str(res.backup)}`, nn, nn, bid, bid,
      sp, { backup: res.backup });
  }

  // EditorMixin._after_switch_success
  _after_switch_success(sp, nn, bid) {
    if (bid) this._records.set(bid, new WriteRecord(nn, sp.built, sp.built, sp.built, true));
    if (sp.session && this._sessions.has(sp.session)) {
      const s = this._sessions.get(sp.session);
      s.snapshot = sp.built; s.slot = nn; s.version = s.version + 1;
    }
  }

  // EditorMixin._switch_result
  async _switch_result(code, message, nn, playing, bid, restore_id, sp, { backup = null } = {}) {
    await this._after_write();
    const out = { code, message, warnings: [], slot: nn, playing,
      backup_file_id: restore_id, backup: backup ? String(backup) : null, switch: true };
    if (code === 0 && sp.kind === "switch" && this._sessions.has(sp.session)) out.editor = this._editor_payload(sp.session);
    this._log(`${this._hms()} [slot ${num(nn)}] exit ${code}: ${message}`);
    if (this._keep) await this._keep(out, { op: "write", ...out });
    this._last_result = { op: "write", ...out };
    this._emit(this._state_msg());
    return out;
  }
};
