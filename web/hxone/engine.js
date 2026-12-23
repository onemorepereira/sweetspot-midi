// The HX One's browser engine (docs/hxone design ADR-H2, ADR-H10, task 13). JS only: the CLI has no
// keep-alive (spec AC21), so there is no Python reference; webtests/hx_engine.test.js tests it on a fake clock.
// - One FIFO of pedal jobs (ADR-B5): every owner action that talks to the pedal runs as one job, in order.
// - Live state by polling (spec AC4, amended 2026-12-20): the HX One never pushes a preset change or an edit made
//   on it to Sweetspot, so the state query (`D 4 0`, `1E` on ch 0) goes out every 2 s while no job runs; its reply
//   sets the current preset. It is also the keep-alive (spec AC3, amended: it replaced the 5 s ping, since a state
//   reply proves the pedal answers just as a ping reply does). The poll pauses during a job, whose own timeouts
//   apply; it never waits, so it never holds up a job. Three state queries in a row without a reply: "pedal not
//   answering", the port is closed and the UI offers Reconnect.
// - After a failed job the session is spent (spec AC5). The next poll starts a fresh one ("recover", a background job as
//   the scan is), so the state goes on following the pedal (docs/hxone-ui design R41). Three fresh sessions in a
//   row that fail end the same way as three unanswered queries.
// - An idle pump (every 250 ms while no job runs) handles what arrives on ch 0 (the state replies) and notices a
//   vanished port.
// - The state for the UI, pushed on every change as {type: "state", ...}. Log lines and guard refusals are
//   pushed as {type: "log"} and {type: "refusal"}; each refusal is counted in the store (spec AC6).
// - The preset scan (docs/hxone-ui design R18, R28): a job of its own, queued right after connect (whose
//   messages don't change), reads the 128 records and keeps state.presets[n] = {pair, model, category}, with the
//   progress {op: "scan", n, of: 128}; state.scan is the slot it has reached, null once it is over. It yields to the owner's jobs: with another job waiting, it queues the rest
//   of itself behind it. A failed or invalid read leaves that slot's category "unknown" and the app connected. A read
//   job (opening a preset) and every write job's read-back update the slots they touch.
// - Store-only operations (the backup list, export, delete, import, the learned models) don't touch the pedal
//   and don't wait for its queue; they are serialized among themselves.
// - The log has every preset switch (docs/hxone-ui spec U15): each select the app sends, with its cause (the
//   UI's, or "reload after a write"), and each change a state reply reports that the app didn't ask for.
// - No select waits behind a write, a backup or a restore (docs/hxone-ui design R37): submitting one while
//   such a job runs or is queued rejects it ("job_running"), and nothing goes to the pedal.
//
// createHxEngine({open, store, models, meta, push, clock, timers})
//   open()     -> {wire, close(), present()}: the HX One's port pair, opened, with a transport.js Wire using the
//                 HX One guard. Throws DeviceNotFound / PedalBusy / ChoosePort as midi.js does.
//   store      the HX backup store (safety.js's interface) plus list() -> [name], remove(name)
//   models     a models.js Models (its save callback keeps the learned pairs)
//   meta       {get(key), put(key, value), bump_refusals()} (store.js), or null

import * as ops from "./ops.js";
import * as hx1b from "./hx1b.js";
import * as record from "./record.js";
import * as safety from "./safety.js";
import { HxError, HxSession, NotHxOne, PedalTimeout, PortGone, firmwareDisplay } from "./session.js";
import { UnsafeMessage } from "../core/errors.js";
import { hex } from "./pyfmt.js";

export const QUERY_MS = 2000, PUMP_MS = 250, MISSES = 3;
export const TEXT = Object.freeze({
  connecting: "Connecting to HX One…",
  not_hxone: "This device isn't an HX One (Line 6 family 25, member 05 expected).",
  not_answering: "HX One stopped answering. Check the USB cable (it's touchy at the pedal end) and reconnect.",
  lost: "The HX One was disconnected. Plug it back in; Sweetspot reconnects by itself.",
  not_found: "Plug in the HX One by USB. It appears as a MIDI device named like HX One.",
  busy: "The HX One is in use by another program. Close the HX One Librarian or other MIDI apps, then press Retry.",
});
const STORE_OPS = new Set(["backups_list", "backup_export", "backup_delete", "import", "models_export", "models_import", "name_pair", "state"]);
const BACKGROUND = new Set(["scan", "reread", "recover"]);  // the owner waits for none of these
const WRITE_OPS = new Set(["save", "change_model", "copy", "swap", "restore"]);
// a select is refused, not queued, while one of these runs or waits (docs/hxone-ui design R37): it would
// otherwise switch the pedal when the job ends, up to minutes after the key was pressed
export const NO_SELECT_DURING = Object.freeze(new Set([...WRITE_OPS, "backup"]));
const CHANNEL_KEY = "hxone_channel";

const pad2 = (n) => String(n).padStart(2, "0");
const hms = () => { const d = new Date(); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };

export class EngineError extends Error {
  constructor(kind, message, more = {}) { super(message); this.name = "EngineError"; this.kind = kind; Object.assign(this, more); }
}

// every select the app sends goes through here, whoever asks for it: a job of the owner's, or ops.js's reload
class EngineSession extends HxSession {
  constructor(wire, opts, selecting) { super(wire, opts); this._selecting = selecting; this.stateQueries = 0; }
  sendStateQuery() { this.stateQueries += 1; super.sendStateQuery(); }
  select(n) { return this._selecting(n, () => super.select(n)); }
}

export function createHxEngine(opts) { return new HxEngine(opts); }

export class HxEngine {
  constructor({ open, store, models, meta = null, push = () => {}, clock = () => performance.now() / 1000, timers = globalThis,
    queryMs = QUERY_MS, pumpMs = PUMP_MS, misses = MISSES, hms: clockText = hms }) {
    this._open = open; this.store = store; this.models = models; this._meta = meta; this._push = push;
    this._clock = clock; this._timers = timers; this._queryMs = queryMs; this._pumpMs = pumpMs; this._maxMisses = misses;
    this._hms = clockText;
    this.port = null;       // {wire, close, present}
    this.session = null;
    this._q = [];
    this._running = false;
    this._storeChain = Promise.resolve();
    this._queryTimer = null; this._pumpTimer = null;
    this._querySent = null;  // the state-reply count when the last polled state query went out; null: none pending
    this._missed = 0;
    this._unrecovered = 0;  // fresh sessions in a row that failed
    this._parked = [];  // background reads that found no session: queued again once there is one (R42)
    this._cancel = null;    // the running job's cancel flag
    this._restoring = null; // the backup a running restore reads (Delete refuses it)
    this._bodies = new Map();  // pair key -> the latest body read this session that uses it (naming a model, ADR-H8)
    this.state = {
      device: "hxone", status: "starting", message: null, firmware: null, display: null, tested: false, untested_allowed: false,
      current: null, unsaved: null, names: null, presets: null, scan: null, busy_with: null, progress: null, channel: 1, refusals_total: 0,
    };
    this._types = Array(128).fill(null);  // the parameter types of each slot's last read (the model check)
    // U15, where the pedal is as far as the log goes: the preset last selected by the app or told by a state reply
    this._known = null;
    this._cause = null;     // why the running job selects a preset
    this._failedSelect = null;  // a select that got no good answer: the pedal may have taken it all the same
    this._late = false;     // a state reply was still due when the app selected a preset: it may tell the one before
    this._replies = 0;      // the session's state replies seen so far
    this._held = null;      // a write job's log lines, [time, line], until the names it wrote are read back
    this._gen = 0;  // the connection: a scan queued for an older one does nothing
  }

  async load() {
    if (this._meta) {
      try {
        const ch = await this._meta.get(CHANNEL_KEY);
        if (Number.isInteger(ch) && ch >= 1 && ch <= 16) this.state.channel = ch;
        this.state.refusals_total = (await this._meta.get("refusals_total")) ?? 0;
      } catch { /* defaults */ }
    }
    return this;
  }

  // ---- state ---------------------------------------------------------------------------------------------
  _set(changes) {
    Object.assign(this.state, changes);
    this._emit({ type: "state", ...this.state, names: this.state.names ? [...this.state.names] : null,
      presets: this.state.presets ? this.state.presets.map((p) => (p ? { ...p, pair: p.pair ? [...p.pair] : null } : null)) : null });
  }
  _emit(msg) { try { this._push(msg); } catch { /* a listener */ } }
  // line: a text, or a function that gives it, so a held line has the names as they are once it is shown
  _log(line, time = this._hms()) {
    if (this._held) this._held.push([time, line]);
    else this._emit({ type: "log", line: `${time} ${typeof line === "function" ? line() : line}` });
  }
  _releaseLog() {
    const lines = this._held ?? [];
    this._held = null;
    for (const [time, line] of lines) this._log(line, time);
  }
  _title(n) {
    const name = this.state.names?.[n];
    return `${String(n).padStart(3, "0")}${name ? ` ${record.displayName(name)}` : ""}`;
  }

  _refused(raw, e) {
    this._emit({ type: "refusal", time: this._hms(), bytes: hex(raw.subarray(0, 16), " "), reason: e?.message ?? String(e) });
    this.state.refusals_total += 1;
    const bump = this._meta?.bump_refusals ? this._meta.bump_refusals() : Promise.resolve(this.state.refusals_total);
    Promise.resolve(bump).then((n) => { if (Number.isInteger(n)) this.state.refusals_total = n; this._set({}); },
      (err) => this._emit({ type: "warning", text: `Couldn't store the refusal count: ${err?.message ?? err}` }));
  }

  _onState = (st) => {
    if (st.current !== this.state.current || st.unsaved !== this.state.unsaved) this._set({ current: st.current, unsaved: st.unsaved });
    // only a reply tells where the pedal is now; a notification may be an earlier select's, arriving late
    if (this.session.stateReplies === this._replies) return;
    this._replies = this.session.stateReplies;
    this._located(st.current);
  };

  // ---- the log of preset switches (U15) ----------------------------------------------------------------------
  // a state reply says the pedal is on n
  _located(n) {
    const late = this._late, was = this._known, failed = this._failedSelect;
    this._late = false;
    if (late && n !== was) return;  // sent before the last select, or a change by hand: the next reply tells which
    this._known = n;
    this._failedSelect = null;
    if (was === null || n === was) return;
    if (n === failed) this._log(() => `the pedal is on ${this._title(n)} now: the select before it did go through`);
    else this._log(() => `the pedal went from ${this._title(was)} to ${this._title(n)}, and Sweetspot didn't ask for it: by hand, by itself or by another program`);
  }

  _selecting = async (n, send) => {
    const cause = this._cause;
    try {
      await send();
    } catch (e) {
      if (e instanceof HxError) this._failedSelect = n;
      this._log(() => `select ${this._title(n)}: ${cause}. It failed: ${e?.message ?? e}`);
      throw e;
    }
    this._known = n;
    this._failedSelect = null;
    this._late = this.session.stateQueries > this.session.stateReplies;
    this._log(() => `select ${this._title(n)}: ${cause}`);
  };

  // ---- the queue -----------------------------------------------------------------------------------------
  submit(op, args = {}) {
    if (op === "cancel") {  // the running job, and those the owner still waits for (behind the preset scan)
      this._cancel?.set();
      for (const j of this._q) j.cancel.set();
      return Promise.resolve(null);
    }
    if (op === "state") return Promise.resolve({ ...this.state });
    if (op === "select" && (NO_SELECT_DURING.has(this.state.busy_with) || this._q.some((j) => NO_SELECT_DURING.has(j.op)))) {
      return Promise.reject(new EngineError("job_running", "Not selected: a write, backup or restore is running."));
    }
    if (STORE_OPS.has(op)) {
      const run = this._storeChain.then(() => this._storeOp(op, args));
      this._storeChain = run.catch(() => {});
      return run;
    }
    return new Promise((resolve, reject) => {
      this._q.push({ op, args, resolve, reject, cancel: new ops.CancelFlag() });
      this._pump();
    });
  }

  get busy() { return this._running || this._q.length > 0; }

  async _pump() {
    if (this._running) return;
    this._running = true;
    try {
      while (this._q.length) {
        const { op, args, resolve, reject, cancel } = this._q.shift();
        this._cancel = cancel;
        this._set({ busy_with: op, progress: null });
        try {
          resolve(await this._dispatch(op, args));
        } catch (e) {
          reject(e);
        } finally {
          this._cancel = null; this._restoring = null;
          this._querySent = null; this._missed = 0;  // the poll paused during the job: the count starts again
          this._set({ busy_with: null, progress: null });
        }
      }
    } finally {
      this._running = false;
    }
  }

  // ---- timers: the state-query poll and the idle pump ---------------------------------------------------------
  _startTimers() {
    this._stopTimers();
    this._missed = 0; this._querySent = null;
    const query = () => { this._queryTimer = this._timers.setTimeout(query, this._queryMs); this._queryTick(); };
    const pump = () => { this._pumpTimer = this._timers.setTimeout(pump, this._pumpMs); this._pumpTick(); };
    this._queryTimer = this._timers.setTimeout(query, this._queryMs);
    this._pumpTimer = this._timers.setTimeout(pump, this._pumpMs);
  }
  _stopTimers() {
    if (this._queryTimer !== null) this._timers.clearTimeout(this._queryTimer);
    if (this._pumpTimer !== null) this._timers.clearTimeout(this._pumpTimer);
    this._queryTimer = this._pumpTimer = null;
  }

  _usable() { return this.state.status === "connected" && this.session !== null && !this.busy; }

  _pumpTick() {
    if (!this._usable()) return;
    if (!this.port.wire.port_present()) { this._gone(); return; }
    try { this.session.poll(); } catch (e) { if (e instanceof PortGone) this._gone(); }
  }

  // spec AC4 (amended): the state query every 2 s while no job runs; three in a row unanswered: not answering
  _queryTick() {
    if (!this._usable()) { this._querySent = null; return; }
    if (this.session.failed) { this.submit("recover").catch(() => {}); return; }  // a failure is logged and counted there
    try {
      this.session.poll();
      if (this._querySent !== null) {
        if (this.session.stateReplies > this._querySent) this._missed = 0;
        else this._missed += 1;
      }
      if (this._missed >= this._maxMisses) { this._notAnswering(); return; }
      this._querySent = this.session.stateReplies;
      this.session.sendStateQuery();
    } catch (e) {
      if (e instanceof PortGone) this._gone();
      else this._log(`state query failed: ${e?.message ?? e}`);
    }
  }

  _close() {
    this._stopTimers();
    try { this.port?.close(); } catch { /* already gone */ }
    this.port = null; this.session = null;
  }

  _notAnswering(why = "HX One didn't answer three state queries in a row") {
    this._log(`${why}: disconnected`);
    this._close();
    this._set({ status: "not_answering", message: TEXT.not_answering });
  }

  _gone() {
    this._close();
    this._set({ status: "lost", message: TEXT.lost });
  }

  // a MIDI port appeared or vanished (midi.js onchange): reconnect after a loss, notice a loss while idle
  port_changed(present) {
    if (this.state.status === "connected" && this.port && !this.busy && !this.port.wire.port_present()) this._gone();
    else if ((this.state.status === "lost" || this.state.status === "not_found") && present && !this.busy) this.submit("connect").catch(() => {});
  }

  stop() { this._close(); }

  // ---- pedal jobs ------------------------------------------------------------------------------------------
  async _dispatch(op, args) {
    if (op === "connect") return this._connect();
    if (this.state.status !== "connected") throw new EngineError("notfound", "Not connected to the HX One.");
    try {
      await this._ensureSession();
    } catch (e) {
      if ((op === "scan" || op === "reread") && this.state.status === "connected") this._parked.push({ op, args });
      throw e;
    }
    this._cause = WRITE_OPS.has(op) ? "reload after a write" : args.cause ?? "no cause given";
    if (WRITE_OPS.has(op)) this._held = [];
    try {
      return await this._job(op, args);
    } catch (e) {
      throw this._mapError(e);
    } finally {
      this._releaseLog();
      if (this.port && !this.port.wire.port_present()) this._gone();
    }
  }

  _mapError(e) {
    if (e instanceof EngineError) return e;
    if (e instanceof UnsafeMessage) return new EngineError("internal", `Sweetspot refused to send a message (a bug): ${e.message}`);
    if (e instanceof ops.UsageError) return new EngineError("usage", e.message);
    if (e instanceof HxError) return new EngineError("pedal", e.message);
    return new EngineError("internal", e?.message ?? String(e));
  }

  // after a failure the session is spent (spec AC5: nothing more is sent): the next job starts a fresh one
  async _ensureSession() {
    if (this.session && !this.session.failed) return;
    this._log("starting a fresh session after the last error");
    try {
      await this._session();
    } catch (e) {
      if (!(e instanceof HxError)) throw e;  // another device or no port: told already
      this._unrecovered += 1;
      this._log(`no fresh session: ${e.message}`);
      if (this._unrecovered >= this._maxMisses) {
        if (e instanceof PedalTimeout) this._notAnswering("HX One didn't answer three fresh sessions in a row");
        else { this._close(); this._set({ status: "error", message: e.message }); }
      }
      throw e;
    }
  }

  async _session() {
    const session = new EngineSession(this.port.wire, { models: this.models, channel: this.state.channel }, this._selecting);
    this._replies = 0;
    this._late = false;
    session.on_state = this._onState;
    this.session = session;
    let identity;
    try {
      identity = await session.connect();
    } catch (e) {
      if (e instanceof NotHxOne) { this._close(); this._set({ status: "not_hxone", message: TEXT.not_hxone }); throw new EngineError("not_hxone", TEXT.not_hxone); }
      if (e instanceof PortGone) { this._gone(); throw new EngineError("lost", TEXT.lost); }
      throw e;
    }
    this._unrecovered = 0;
    for (const { op, args } of this._parked.splice(0)) this.submit(op, args).catch(() => {});  // it logs its own failures
    const allowed = this.state.untested_allowed && this.state.firmware === identity.firmware;
    this._set({ firmware: identity.firmware, display: identity.display, tested: identity.tested, untested_allowed: allowed,
      current: session.state.current, unsaved: session.state.unsaved });
    return identity;
  }

  async _connect() {
    this._close();
    this._gen += 1;
    this._parked = [];
    this._types.fill(null);
    const last = this._known, lastTitle = last === null ? "" : this._title(last);  // its name, before the names go
    this._known = null;
    this._failedSelect = null;
    this._set({ status: "connecting", message: TEXT.connecting, names: null, presets: null, scan: null });
    try {
      this.port = await this._open();
    } catch (e) {
      const kind = e?.name === "ChoosePort" ? "choose" : e?.name === "PedalBusy" ? "busy" : "not_found";
      this._set({ status: kind, message: kind === "choose" ? null : TEXT[kind], ports: e?.ports ?? [] });
      throw new EngineError(kind, e?.message ?? String(e));
    }
    this.port.wire.on_refusal = (raw, err) => this._refused(raw, err);
    try {
      await this._session();
      const names = [];
      for (let n = 0; n < 128; n++) {
        this._set({ progress: { op: "names", n, of: 128 } });
        names.push(await this.session.readName(n));
      }
      this._set({ status: "connected", message: null, names, presets: Array(128).fill(null), scan: 0 });
      const { current } = this.state;
      this._log(`connected: the pedal is on ${this._title(current)}${last !== null && last !== current ? ` (${lastTitle} when last seen)` : ""}`);
    } catch (e) {
      if (e instanceof EngineError) throw e;
      if (e instanceof HxError && !(e instanceof NotHxOne)) {
        this._close();
        const timeout = e instanceof PedalTimeout || e.kind === "aborted";
        this._set({ status: timeout ? "not_answering" : "error", message: timeout ? TEXT.not_answering : e.message });
        throw new EngineError("pedal", e.message);
      }
      throw this._mapError(e);
    }
    this._startTimers();
    this.submit("scan", { gen: this._gen, slots: [...Array(128).keys()] }).catch(() => {});  // R28: its own job, after connect's
    return { ...this.state };
  }

  _opts(o = {}) {
    return ops.Opts({ discard_pedal_edits: Boolean(o.discard_pedal_edits), globals_from_file: Boolean(o.globals_from_file),
      overwrite: Boolean(o.overwrite), allow_untested: Boolean(this.state.untested_allowed), cancel: this._cancel });
  }

  _progress = (step, slot) => this._set({ progress: { op: this.state.busy_with, step, slot } });

  // names of slots a job wrote (the rail shows them)
  async _refreshNames(slots) {
    const names = [...(this.state.names ?? Array(128).fill(""))];
    for (const s of slots) if (Number.isInteger(s)) names[s] = await this.session.readName(s);
    this._set({ names });
  }

  _remember(body) {
    try { this._bodies.set(record.parse(body).pair.join("/"), body); } catch { /* not a preset body */ }
  }

  // res.read_back: slot -> {body, problems}, each written preset as read back, so the editor can carry on from it
  async _afterWrite(res) {
    // R18: the slots a write touched, read back for the rail, their names too (R42)
    const slots = [...(res.written ?? []), ...(res.code === 5 ? [res.slot] : [])].filter((s) => Number.isInteger(s));
    if (!slots.length) return res;
    res = { ...res, read_back: {} };
    // written and verified, but the reload after it (R35) spent the session: a fresh one for the reads below
    if (res.code === 0 && this.session.failed) await this._ensureSession().catch((e) => this._log(`no fresh session after the write: ${e?.message ?? e}`));
    while (slots.length && this.session && !this.session.failed) {
      try {
        const got = await this.session.readRecord(slots[0]);
        this._setPreset(slots[0], got.body, got.problems);
        res.read_back[slots[0]] = { body: got.body, problems: [...got.problems] };
        slots.shift();
      } catch (e) {
        this._log(`preset ${slots[0]} not read again after the write: ${e?.message ?? e}`);
        if (e instanceof PortGone) return res;
        break;
      }
    }
    // the session is spent (a failed write spends it): the rest is read again in the background, once there is a new one
    if (slots.length && this.session) this.submit("reread", { gen: this._gen, slots }).catch(() => {});
    return res;
  }

  // ---- the preset scan (R18, R28) -----------------------------------------------------------------------------
  // a slot's model and category from a body read from the pedal (null body: the read failed)
  _setPreset(n, body, problems = []) {
    let pair = null, types = null;
    if (body !== null && !problems.length) {
      try {
        const p = record.parse(body);
        pair = [...p.pair]; types = p.entries.map(([k]) => k);
        if (this.state.names && this.state.names[n] !== p.name) {  // R42
          const names = [...this.state.names];
          names[n] = p.name;
          this._set({ names });
        }
      } catch { pair = null; }
    }
    this._types[n] = types;
    const presets = [...(this.state.presets ?? Array(128).fill(null))];
    presets[n] = this._entry(pair, types);
    this._set({ presets });
  }

  _entry(pair, types) {
    const v = pair && types ? this.models.variantFor(pair) : null;
    const model = v && v.types.join(",") === types.join(",") ? v.model : null;
    const category = (model && this.models.data.models[model]?.category) || "unknown";
    return { pair, model, category };
  }

  // after a model is learned or named: every slot read so far, again against the model table
  _remodel() {
    if (!this.state.presets) return;
    const presets = this.state.presets.map((p, n) => (p ? this._entry(p.pair, this._types[n]) : null));
    this._set({ presets });
  }

  // op: "scan" (every slot, told in state.scan) or "reread" (the slots a failed write left unread, R42)
  async _scan(op, gen, slots) {
    if (gen !== this._gen) return null;
    let waits = false;
    try {
      waits = await this._scanSlots(op, gen, slots);
    } finally {
      if (op === "scan" && !waits && gen === this._gen) this._set({ scan: null });
    }
    return null;
  }

  // true: the rest of the slots wait, behind the owner's job or for a session
  async _scanSlots(op, gen, slots) {
    let failed = 0;
    for (const [i, n] of slots.entries()) {
      if (this._q.some((j) => !BACKGROUND.has(j.op))) {  // the owner's job first; the rest after it
        this._q.push({ op, args: { gen, slots: slots.slice(i) }, resolve: () => {}, reject: () => {}, cancel: new ops.CancelFlag() });
        return true;
      }
      if (op === "scan") this._set({ scan: n, progress: { op, n, of: 128 } });
      try {
        const got = await this.session.readRecord(n);
        this._setPreset(n, got.body, got.problems);
      } catch (e) {
        if (e instanceof PortGone) throw e;
        this._log(`preset ${op}: ${n} not read (${e?.message ?? e})`);
        this._setPreset(n, null);
        failed += 1;
        if (failed > 2) return false;  // the rest stay unread; each is read when it is opened
        if (this.session.failed) {
          try {
            await this._ensureSession();
          } catch (e2) {
            const rest = slots.slice(i + 1);
            if (!rest.length || this.state.status !== "connected") throw e2;
            this._parked.push({ op, args: { gen, slots: rest } });
            return true;
          }
        }
      }
    }
    return false;
  }

  async _job(op, args) {
    const s = this.session;
    switch (op) {
      case "names": await this._refreshNames([...Array(128).keys()]); return this.state.names;
      case "recover": return null;  // _dispatch has started the session
      case "scan": case "reread": return this._scan(op, args.gen, args.slots);
      case "read": {
        const known = this.models.learned().size;
        const r = await ops.read(s, args.n);
        if (args.n < 128) {
          this._remember(r.body);
          this._setPreset(args.n, r.body, r.problems);
          if (this.models.learned().size !== known) this._remodel();
        }
        return { n: r.n, body: r.body, problems: [...r.problems] };
      }
      case "select": await ops.select(s, args.n); return null;
      case "cc": s.cc(args.num, args.value); return null;
      case "set_channel": {
        s.setChannel(args.n);
        this._set({ channel: args.n });
        if (this._meta) await Promise.resolve(this._meta.put(CHANNEL_KEY, args.n)).catch(() => {});
        return null;
      }
      case "allow_untested": this._set({ untested_allowed: Boolean(args.on) && this.state.firmware !== "3.8.3.0.0" }); return null;
      case "backup": {
        const ref = await ops.backup(s, this.store, this._cancel, { progress: (n) => this._set({ progress: { op, n, of: 129 } }) });
        return ref;
      }
      case "save": {
        const base = Uint8Array.from(args.base);
        const changes = new Map((args.changes ?? []).map(([i, v]) => [i, v]));
        return this._afterWrite(await ops.edit(s, args.n, changes, base, this._opts(args.opts), this.store,
          { name: args.name ?? null, expression: args.expression ?? null, flux: args.flux ?? null }));
      }
      case "change_model":
        return this._afterWrite(await ops.changeModel(s, args.n, args.model, Uint8Array.from(args.base), this._opts(args.opts), this.store));
      case "copy": return this._afterWrite(await ops.copy(s, args.a, args.b, this._opts(args.opts), this.store));
      case "swap": return this._afterWrite(await ops.swap(s, args.a, args.b, this._opts(args.opts), this.store));
      case "restore": {
        this._restoring = args.id;
        const res = await ops.restore(s, { store: this.store, id: args.id }, this._opts(args.opts), this.store,
          { slots: args.slots ?? null, globals_: Boolean(args.globals_), to: args.to ?? null, progress: this._progress });
        return this._afterWrite(res);
      }
      default: throw new EngineError("usage", `unknown operation ${op}`);
    }
  }

  // ---- store-only operations --------------------------------------------------------------------------------
  async _storeOp(op, args) {
    try {
      switch (op) {
        case "backups_list": return this._list();
        case "backup_export": return this._export(args.id);
        case "backup_delete": {
          if (args.id === this._restoring) throw new EngineError("usage", "This backup is in use by the running job.");
          await this.store.remove(args.id);
          return null;
        }
        case "import": return await ops.importFile(Uint8Array.from(args.data), this.store, this.models);
        case "models_export": return this.models.export();
        case "models_import": { const dropped = this.models.import_(args.doc); this._remodel(); return dropped; }
        case "name_pair": { const v = await this._namePair(args.pair, args.model); this._remodel(); return v; }
        default: throw new EngineError("usage", `unknown operation ${op}`);
      }
    } catch (e) {
      if (e instanceof EngineError) throw e;
      if (e instanceof hx1b.Hx1bError || e?.name === "ModelsError") throw new EngineError("usage", e.message);
      throw this._mapError(e);
    }
  }

  // every HX One backup in the store, newest first, with what the drawer shows
  async _list() {
    const out = [];
    for (const name of await this.store.list()) {
      try {
        const b = await safety.read(this.store, name);
        out.push({ id: name, kind: b.meta.kind, taken: b.meta.taken, firmware: b.meta.firmware, display: firmwareDisplay(b.meta.firmware),
          trusted: b.trusted, source: b.source, slots: [...b.slots.keys()].sort((x, y) => x - y), globals: b.globalsBody !== null,
          invalid: { ...b.meta.invalid }, names: Object.fromEntries([...b.slots].map(([n, body]) => [n, record.displayName(record.parse(body).name)])) });
      } catch (e) {
        out.push({ id: name, kind: "damaged", error: e?.message ?? String(e) });
      }
    }
    return out.sort((a, b) => (a.taken ?? "") < (b.taken ?? "") ? 1 : (a.taken ?? "") > (b.taken ?? "") ? -1 : (a.id < b.id ? 1 : -1));
  }

  // a full backup or an import exports as its .hx1b; a safety backup as its files (the UI zips them)
  async _export(id) {
    const files = await this.store.readFolder(id);
    if (!files) throw new EngineError("usage", `No backup ${id}.`);
    const hx = files.find(([n]) => n === safety.HX1B_NAME);
    if (hx) return { kind: "hx1b", name: `${id}.hx1b`, bytes: hx[1] };
    return { kind: "zip", name: `${id}.zip`, folder: id, files };
  }

  // ADR-H8: a body that uses the pair, from the latest read of the pedal in this session, else a stored backup
  async _namePair(pair, model) {
    const key = `${pair[0]}/${pair[1]}`;
    let body = this._bodies.get(key) ?? null;
    if (body === null) {
      for (const name of [...(await this.store.list())].sort().reverse()) {
        try {
          const b = await safety.read(this.store, name);
          for (const v of b.slots.values()) if (record.pairOf(v).join("/") === key) { body = v; break; }
        } catch { /* skip a damaged backup */ }
        if (body) break;
      }
    }
    if (body === null) throw new EngineError("usage", "Read a preset that uses this model first.");
    const v = this.models.namePair(pair, model, body);
    return { model: v.model, variant: v.variant };
  }
}
