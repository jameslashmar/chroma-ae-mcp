/**
 * The CEP-event protocol between chroma-ae and other Chroma products (Gulp first), bundle side.
 *
 * chroma-ae sends a `request`, the product answers `ack`, any number of `progress` events and one
 * `response`; a `ping` / `pong` pair says whether a product's panel is up and ready. Every event
 * carries a JSON string `{ v: 1, id, ... }`. See the product-actions design for the contract.
 *
 * The transport is pure logic over an {@link AutomationBus}: no CEP, no Node APIs besides timers, so
 * tests drive it with the fake bus in `test/support/fake-cep-bus.ts`. `call()` and `ping()` never
 * throw; a failure resolves as `not_ready` / an empty list. Nothing is ever aborted on the product
 * side (the protocol has no cancel); a call that gives up just stops waiting and keeps watching
 * for late events for a while.
 */

export const AUTOMATION_EVENTS = {
  ping: "london.chroma.automation.ping",
  pong: "london.chroma.automation.pong",
  request: "london.chroma.automation.request",
  ack: "london.chroma.automation.ack",
  progress: "london.chroma.automation.progress",
  response: "london.chroma.automation.response"
} as const;
export const PROTOCOL_VERSION = 1;
export const EVENT_DATA_MAX_CHARS = 4 * 1024 * 1024;

export interface AutomationBus {
  /** Sends one APPLICATION-scope CEP event. May throw. */
  dispatch(type: string, data: string): void;
  /** Listens for an event type; the handler gets `event.data` as CEP delivers it. Returns the remover. */
  listen(type: string, handler: (data: unknown) => void): () => void;
  openExtension?(id: string): Promise<boolean> | boolean;
}

export interface TransportTiming {
  /** How long to wait for an ack before opening the product's panel (2000). */
  ackTimeoutMs: number;
  /** How long to ping after opening the panel, waiting for a ready pong (15000). */
  openWaitMs: number;
  pingIntervalMs: number; // 500
  /** A progress event moves the deadline to at least now + this (60000). */
  progressGraceMs: number;
  /** The hard cap after the ack is min(2 x timeout, this) (1_800_000), and never less than timeout + deadlineGraceMs. */
  hardCapMaxMs: number;
  /**
   * How long past `deadline_ms` chroma-ae keeps waiting before it calls a timeout (10000). A product gives up
   * cleanly before its deadline (Gulp: 5 s before) and answers `cancelled`; the grace lets that answer arrive
   * first, so the call ends `not_applied` rather than `unknown`.
   */
  deadlineGraceMs: number;
  /** How long late events of a timed-out / not-ready call are still reported (600000). */
  lateWatchMs: number;
  /** Default wait for `ping()` (1500). */
  pingTimeoutMs: number;
}

export const DEFAULT_TIMING: TransportTiming = {
  ackTimeoutMs: 2000,
  openWaitMs: 15000,
  pingIntervalMs: 500,
  progressGraceMs: 60000,
  hardCapMaxMs: 1_800_000,
  deadlineGraceMs: 10_000,
  lateWatchMs: 600_000,
  pingTimeoutMs: 1500
};

export interface PongInfo {
  product: string;
  version: string | null;
  licensed: boolean | null;
  ready: boolean | null;
  busy: boolean | null;
}
export interface ProductError {
  code: string;
  message: string;
  next_steps: string[];
}
export interface ProductResponse {
  ok: boolean;
  wrote: boolean | null;
  /** Kept for an error response too, when the product sent one. */
  result?: unknown;
  error?: ProductError;
  /** The response's `undo_steps`, else `result.undo_steps`: a non-negative integer. */
  undo_steps?: number;
  /** Strings from the response's `warnings` and `result.warnings` (Gulp: lines from its log), deduplicated, at most 50 of 500 characters. */
  warnings?: string[];
}
export interface ProgressInfo {
  pct?: number;
  note?: string;
  at: number;
}
export interface LateEvent {
  id: string;
  type: "ack" | "progress" | "response";
  data: Record<string, unknown>;
  after: "timeout" | "not_ready";
}
export interface CallRequest {
  id: string;
  product: string;
  action: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  panelExtensionId: string;
  onProgress?: (p: ProgressInfo) => void;
  /** An ack / progress / response that arrives after the call resolved as timeout or not_ready. */
  onLate?: (e: LateEvent) => void;
}
export interface CallTrace {
  /** We asked After Effects to open the product's panel. */
  opened: boolean;
  /** We sent the request a second time (same id). */
  retried: boolean;
  acked: boolean;
  progressEvents: number;
  lastProgress?: ProgressInfo;
  /** Milliseconds from the first dispatch to the result. */
  ms: number;
}
export type CallResult =
  | ({ kind: "response"; response: ProductResponse } & CallTrace)
  | ({ kind: "rejected"; error: ProductError } & CallTrace)
  | ({ kind: "not_ready"; reason: string; pong: PongInfo | null } & CallTrace)
  | ({ kind: "timeout"; waitedMs: number } & CallTrace);

const MAX_LATE_IDS = 200;
const MAX_WARNINGS = 50;
const WARNING_MAX_CHARS = 500;
const MAX_ID_CHARS = 128;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

type TimerHandle = ReturnType<typeof setTimeout>;
type Parsed = Record<string, unknown>;

function isPlainObject(v: unknown): v is Parsed {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function unrefTimer(t: unknown): void {
  const u = (t as { unref?: () => void } | null)?.unref;
  if (typeof u === "function") (t as { unref: () => void }).unref();
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** event.data (string or already-parsed object) -> a v1 object with a usable id, else null. */
function parseEvent(data: unknown): Parsed | null {
  let obj: unknown = data;
  if (typeof data === "string") {
    if (data.length > EVENT_DATA_MAX_CHARS) return null;
    try {
      obj = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(obj)) return null;
  if (obj.v !== PROTOCOL_VERSION) return null;
  if (typeof obj.id !== "string" || obj.id.length === 0 || obj.id.length > MAX_ID_CHARS) return null;
  return obj;
}

function normaliseError(raw: unknown, fallbackCode: string): ProductError {
  const e = isPlainObject(raw) ? raw : {};
  const code = typeof e.code === "string" && CODE_RE.test(e.code) ? e.code : fallbackCode;
  const message =
    typeof e.message === "string" && e.message.length > 0 ? e.message.slice(0, 2000) : "The product reported an error.";
  const steps: string[] = [];
  if (Array.isArray(e.next_steps)) {
    for (const s of e.next_steps) {
      if (typeof s === "string") {
        steps.push(s.slice(0, 500));
        if (steps.length >= 10) break;
      }
    }
  }
  return { code, message, next_steps: steps };
}

function isUndoSteps(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** Warning lines from the response and its result: strings only, deduplicated, capped. */
function warningsOf(d: Parsed): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const take = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const w of list) {
      if (out.length >= MAX_WARNINGS) return;
      if (typeof w !== "string" || w.length === 0) continue;
      const line = w.slice(0, WARNING_MAX_CHARS);
      if (seen.has(line)) continue;
      seen.add(line);
      out.push(line);
    }
  };
  take(d.warnings);
  if (isPlainObject(d.result)) take(d.result.warnings);
  return out;
}

function normaliseResponse(d: Parsed): ProductResponse {
  const wrote = typeof d.wrote === "boolean" ? d.wrote : null;
  if (typeof d.ok !== "boolean") {
    return {
      ok: false,
      wrote: null,
      error: {
        code: "bad_response",
        message: "The product sent a response without a boolean ok.",
        next_steps: []
      }
    };
  }
  const out: ProductResponse = { ok: d.ok, wrote };
  if ("result" in d) out.result = d.result;
  if (!d.ok) out.error = normaliseError(d.error, "failed");
  if (isUndoSteps(d.undo_steps)) out.undo_steps = d.undo_steps;
  else if (isPlainObject(d.result) && isUndoSteps(d.result.undo_steps)) out.undo_steps = d.result.undo_steps;
  const warnings = warningsOf(d);
  if (warnings.length > 0) out.warnings = warnings;
  return out;
}

function normalisePong(d: Parsed): PongInfo | null {
  if (typeof d.product !== "string" || d.product.length === 0 || d.product.length > 64) return null;
  const b = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  return {
    product: d.product,
    version: typeof d.version === "string" ? d.version.slice(0, 40) : null,
    licensed: b(d.licensed),
    ready: b(d.ready),
    busy: b(d.busy)
  };
}

interface LateEntry {
  product: string;
  after: "timeout" | "not_ready";
  onLate?: (e: LateEvent) => void;
  timer: TimerHandle;
}

interface PingWatcher {
  onPong: (p: PongInfo) => void;
}

let idCounter = 0;
function newPingId(): string {
  idCounter = (idCounter + 1) % 1_000_000_000;
  return "ping-" + Date.now().toString(36) + "-" + idCounter.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

/** The state of one in-flight call; owned by {@link ProductTransport.call}. */
interface PendingCall {
  req: CallRequest;
  /** Settles the call. First caller wins. */
  settle: (r: CallResult) => void;
  /** Handlers for events carrying this call's id. */
  onAck: (d: Parsed) => void;
  onProgress: (d: Parsed) => void;
  onResponse: (d: Parsed) => void;
  /** What dispose() settles this call with: `timeout` (unknown for a write) once the request was sent, else `not_ready`. */
  onDispose: () => CallResult;
}

export class ProductTransport {
  private readonly bus: AutomationBus;
  private readonly timing: TransportTiming;
  private readonly log: (level: string, msg: string) => void;
  private readonly now: () => number;
  private subs: Array<() => void> = [];
  private readonly pending = new Map<string, PendingCall>();
  private readonly late = new Map<string, LateEntry>();
  private readonly pingWatchers = new Map<string, PingWatcher>();
  private readonly pingTimers = new Set<TimerHandle>();
  private readonly pingFinishers = new Set<() => void>();
  private disposed = false;

  constructor(
    bus: AutomationBus,
    opts: { timing?: Partial<TransportTiming>; log?: (level: string, msg: string) => void; now?: () => number } = {}
  ) {
    this.bus = bus;
    this.timing = { ...DEFAULT_TIMING, ...(opts.timing ?? {}) };
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? (() => Date.now());
  }

  // ---- subscription ----------------------------------------------------------------------------

  /** Subscribes once to pong / ack / progress / response. Returns an error text, or null when ready. */
  private ensureSubscribed(): string | null {
    if (this.disposed) return "the transport was disposed";
    if (this.subs.length > 0) return null;
    const subs: Array<() => void> = [];
    try {
      const add = (type: string, fn: (d: Parsed) => void): void => {
        subs.push(
          this.bus.listen(type, (raw) => {
            try {
              const d = parseEvent(raw);
              if (d) fn(d);
            } catch (e) {
              this.log("warn", `Ignored a bad ${type} event: ${errMsg(e)}`);
            }
          })
        );
      };
      add(AUTOMATION_EVENTS.pong, (d) => this.handlePong(d));
      add(AUTOMATION_EVENTS.ack, (d) => this.handleCallEvent("ack", d));
      add(AUTOMATION_EVENTS.progress, (d) => this.handleCallEvent("progress", d));
      add(AUTOMATION_EVENTS.response, (d) => this.handleCallEvent("response", d));
    } catch (e) {
      for (const off of subs) {
        try {
          off();
        } catch {
          /* ignore */
        }
      }
      return `could not listen for product events: ${errMsg(e)}`;
    }
    this.subs = subs;
    return null;
  }

  private handlePong(d: Parsed): void {
    const w = this.pingWatchers.get(d.id as string);
    if (!w) return;
    const pong = normalisePong(d);
    if (pong) w.onPong(pong);
  }

  private handleCallEvent(type: "ack" | "progress" | "response", d: Parsed): void {
    const id = d.id as string;
    const call = this.pending.get(id);
    if (call) {
      if (type !== "progress" && typeof d.product === "string" && d.product !== call.req.product) return;
      if (type === "ack") call.onAck(d);
      else if (type === "progress") call.onProgress(d);
      else call.onResponse(d);
      return;
    }
    const entry = this.late.get(id);
    if (!entry) return;
    if (type !== "progress" && typeof d.product === "string" && d.product !== entry.product) return;
    this.log("warn", `Late ${type} for ${id} after ${entry.after}`);
    if (entry.onLate) {
      try {
        entry.onLate({ id, type, data: d, after: entry.after });
      } catch (e) {
        this.log("warn", `onLate threw: ${errMsg(e)}`);
      }
    }
  }

  private watchLate(id: string, product: string, after: "timeout" | "not_ready", onLate?: (e: LateEvent) => void): void {
    const old = this.late.get(id);
    if (old) clearTimeout(old.timer);
    this.late.delete(id);
    while (this.late.size >= MAX_LATE_IDS) {
      const oldest = this.late.keys().next();
      if (oldest.done) break;
      const e = this.late.get(oldest.value);
      if (e) clearTimeout(e.timer);
      this.late.delete(oldest.value);
    }
    const timer = setTimeout(() => {
      this.late.delete(id);
    }, this.timing.lateWatchMs);
    unrefTimer(timer);
    this.late.set(id, { product, after, onLate, timer });
  }

  // ---- ping ------------------------------------------------------------------------------------

  async ping(opts: { timeoutMs?: number; products?: string[] } = {}): Promise<PongInfo[]> {
    try {
      if (this.ensureSubscribed() !== null) return [];
      const timeoutMs = opts.timeoutMs ?? this.timing.pingTimeoutMs;
      const wanted = opts.products && opts.products.length > 0 ? opts.products : null;
      const id = newPingId();
      const pongs = new Map<string, PongInfo>();
      return await new Promise<PongInfo[]>((resolve) => {
        let done = false;
        let timer: TimerHandle | null = null;
        const finish = (): void => {
          if (done) return;
          done = true;
          this.pingWatchers.delete(id);
          this.pingFinishers.delete(finish);
          if (timer) {
            clearTimeout(timer);
            this.pingTimers.delete(timer);
          }
          resolve(Array.from(pongs.values()));
        };
        this.pingFinishers.add(finish);
        this.pingWatchers.set(id, {
          onPong: (p) => {
            pongs.set(p.product, p);
            if (wanted && wanted.every((n) => pongs.has(n))) finish();
          }
        });
        timer = setTimeout(finish, timeoutMs);
        unrefTimer(timer);
        this.pingTimers.add(timer);
        try {
          this.bus.dispatch(AUTOMATION_EVENTS.ping, JSON.stringify({ v: PROTOCOL_VERSION, id }));
        } catch (e) {
          this.log("warn", `Ping dispatch failed: ${errMsg(e)}`);
          pongs.clear();
          finish();
        }
      });
    } catch (e) {
      this.log("warn", `ping failed: ${errMsg(e)}`);
      return [];
    }
  }

  // ---- call ------------------------------------------------------------------------------------

  call(req: CallRequest): Promise<CallResult> {
    try {
      return this.callInner(req);
    } catch (e) {
      return Promise.resolve({
        kind: "not_ready",
        reason: `internal transport error: ${errMsg(e)}`,
        pong: null,
        opened: false,
        retried: false,
        acked: false,
        progressEvents: 0,
        ms: 0
      });
    }
  }

  private callInner(req: CallRequest): Promise<CallResult> {
    const t = this.timing;
    const startedAt = this.now();
    const trace = {
      opened: false,
      retried: false,
      acked: false,
      progressEvents: 0,
      lastProgress: undefined as ProgressInfo | undefined
    };
    const base = (): CallTrace => {
      const b: CallTrace = {
        opened: trace.opened,
        retried: trace.retried,
        acked: trace.acked,
        progressEvents: trace.progressEvents,
        ms: Math.max(0, this.now() - startedAt)
      };
      if (trace.lastProgress) b.lastProgress = trace.lastProgress;
      return b;
    };
    const notReady = (reason: string, pong: PongInfo | null): CallResult => ({
      kind: "not_ready",
      reason,
      pong,
      ...base()
    });

    const subErr = this.ensureSubscribed();
    if (subErr !== null) return Promise.resolve(notReady(subErr, null));
    if (this.pending.has(req.id)) {
      return Promise.resolve(notReady(`request id ${req.id} is already in flight`, null));
    }
    // This call owns the id now (a retry of a call that ended not_ready reuses it): a duplicate ack that arrives
    // after this call has settled must not be routed to the old call's onLate.
    const stale = this.late.get(req.id);
    if (stale) {
      clearTimeout(stale.timer);
      this.late.delete(req.id);
    }

    return new Promise<CallResult>((resolve) => {
      let done = false;
      let lastPong: PongInfo | null = null;
      let ackedAt = 0;
      let deadlineAt = 0;
      let hardCapAt = 0;
      const stageTimers = new Set<TimerHandle>();
      const pingIds = new Set<string>();
      let deadlineTimer: TimerHandle | null = null;
      let resendWaiting = false;
      let requestSent = false;

      const clearStage = (): void => {
        for (const h of stageTimers) {
          clearTimeout(h);
          clearInterval(h);
        }
        stageTimers.clear();
      };
      const clearAll = (): void => {
        clearStage();
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        for (const pid of pingIds) this.pingWatchers.delete(pid);
        pingIds.clear();
      };
      const settle = (r: CallResult): void => {
        if (done) return;
        done = true;
        clearAll();
        this.pending.delete(req.id);
        if (r.kind === "timeout" || r.kind === "not_ready") {
          this.watchLate(req.id, req.product, r.kind, req.onLate);
        }
        resolve(r);
      };
      const stageTimeout = (fn: () => void, ms: number): TimerHandle => {
        const h = setTimeout(() => {
          stageTimers.delete(h);
          if (!done) fn();
        }, ms);
        unrefTimer(h);
        stageTimers.add(h);
        return h;
      };

      const sendRequest = (): string | null => {
        try {
          this.bus.dispatch(
            AUTOMATION_EVENTS.request,
            JSON.stringify({
              v: PROTOCOL_VERSION,
              id: req.id,
              product: req.product,
              action: req.action,
              args: req.args,
              deadline_ms: req.timeoutMs
            })
          );
          requestSent = true;
          return null;
        } catch (e) {
          return errMsg(e);
        }
      };

      const armDeadline = (): void => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        const wait = Math.max(0, deadlineAt - this.now());
        deadlineTimer = setTimeout(() => {
          deadlineTimer = null;
          settle({ kind: "timeout", waitedMs: Math.max(0, this.now() - ackedAt), ...base() });
        }, wait);
        unrefTimer(deadlineTimer);
      };

      /** The first ack (or a progress / response standing in for it): leave the no-ack stages. */
      const markAcked = (): void => {
        if (trace.acked) return;
        trace.acked = true;
        clearStage();
        ackedAt = this.now();
        // deadline_ms (= timeoutMs) plus a grace, so a product that gives up cleanly just before its deadline is heard.
        const plain = req.timeoutMs + t.deadlineGraceMs;
        hardCapAt = ackedAt + Math.max(Math.min(2 * req.timeoutMs, t.hardCapMaxMs), plain);
        deadlineAt = Math.min(ackedAt + plain, hardCapAt);
      };

      const call: PendingCall = {
        req,
        settle,
        onDispose: () =>
          requestSent
            ? { kind: "timeout", waitedMs: 0, ...base() }
            : notReady("the transport was disposed", null),
        onAck: (d) => {
          if (trace.acked) return; // first ack wins
          if (d.accepted === false) {
            trace.acked = true;
            settle({ kind: "rejected", error: normaliseError(d.error, "rejected"), ...base() });
            return;
          }
          if (d.accepted !== true) return;
          markAcked();
          armDeadline();
        },
        onProgress: (d) => {
          if (!trace.acked) {
            markAcked();
            armDeadline();
          }
          const p: ProgressInfo = { at: this.now() };
          if (typeof d.pct === "number" && Number.isFinite(d.pct) && d.pct >= 0 && d.pct <= 100) p.pct = d.pct;
          if (typeof d.note === "string") p.note = d.note.slice(0, 200);
          trace.progressEvents += 1;
          trace.lastProgress = p;
          deadlineAt = Math.min(hardCapAt, Math.max(deadlineAt, p.at + t.progressGraceMs));
          armDeadline();
          if (req.onProgress) {
            try {
              req.onProgress(p);
            } catch (e) {
              this.log("warn", `onProgress threw: ${errMsg(e)}`);
            }
          }
        },
        onResponse: (d) => {
          trace.acked = true; // a response before any ack counts as the ack
          settle({ kind: "response", response: normaliseResponse(d), ...base() });
        }
      };
      this.pending.set(req.id, call);

      const reasonFor = (): string => {
        const opened = trace.opened ? ` (asked After Effects to open ${req.panelExtensionId})` : "";
        const p = lastPong;
        if (!p) {
          return `No ack from "${req.product}" and no answer to ${trace.opened ? "pings" : "a ping"}${opened}: its panel is not running or does not support automation. The request was sent again and still got no ack.`;
        }
        const why: string[] = [];
        if (p.licensed === false) why.push("licensed:false");
        if (p.ready === false) why.push("ready:false");
        if (p.busy === true) why.push("busy:true");
        if (why.length > 0) {
          return `"${req.product}" answered a ping but reported ${why.join(", ")}${opened}; no ack after the request was sent again.`;
        }
        return `"${req.product}" answered a ping${opened} but never acknowledged the request, even after it was sent again.`;
      };

      // Stage 3: the request was sent again; wait for the ack once more, then give up.
      const waitAfterResend = (): void => {
        resendWaiting = true;
        stageTimeout(() => settle(notReady(reasonFor(), lastPong)), t.ackTimeoutMs);
      };

      const resend = (): void => {
        if (done || trace.acked || resendWaiting) return;
        clearStage();
        trace.retried = true;
        const err = sendRequest();
        if (err !== null) {
          settle(notReady(`could not send the request again: ${err}`, lastPong));
          return;
        }
        waitAfterResend();
      };

      // Stage 2: open the panel (once), ping until the product is ready or the open wait ends.
      const openAndWait = (): void => {
        if (typeof this.bus.openExtension === "function") {
          trace.opened = true;
          try {
            const r = this.bus.openExtension(req.panelExtensionId);
            if (r && typeof (r as Promise<boolean>).then === "function") {
              (r as Promise<boolean>).then(
                (ok) => {
                  if (ok === false) this.log("warn", `openExtension(${req.panelExtensionId}) returned false`);
                },
                (e: unknown) => this.log("warn", `openExtension(${req.panelExtensionId}) failed: ${errMsg(e)}`)
              );
            } else if (r === false) {
              this.log("warn", `openExtension(${req.panelExtensionId}) returned false`);
            }
          } catch (e) {
            this.log("warn", `openExtension(${req.panelExtensionId}) threw: ${errMsg(e)}`);
          }
        }
        const sendPing = (): void => {
          if (done || trace.acked) return;
          const pid = newPingId();
          pingIds.add(pid);
          this.pingWatchers.set(pid, {
            onPong: (p) => {
              if (p.product !== req.product || done || trace.acked || resendWaiting) return;
              lastPong = p;
              if (p.ready === true) resend();
            }
          });
          try {
            this.bus.dispatch(AUTOMATION_EVENTS.ping, JSON.stringify({ v: PROTOCOL_VERSION, id: pid }));
          } catch (e) {
            this.log("warn", `Ping dispatch failed: ${errMsg(e)}`);
          }
        };
        sendPing();
        const iv = setInterval(sendPing, t.pingIntervalMs);
        unrefTimer(iv);
        stageTimers.add(iv);
        stageTimeout(resend, t.openWaitMs);
      };

      // Stage 1: send the request, give the product ackTimeoutMs.
      const err = sendRequest();
      if (err !== null) {
        settle(notReady(`could not send the request: ${err}`, null));
        return;
      }
      stageTimeout(openAndWait, t.ackTimeoutMs);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.subs) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    this.subs = [];
    for (const call of Array.from(this.pending.values())) {
      // A request that was sent may be running: unknown, not "nothing ran".
      call.settle(call.onDispose());
    }
    for (const fin of Array.from(this.pingFinishers)) fin();
    for (const h of this.pingTimers) clearTimeout(h);
    this.pingTimers.clear();
    for (const e of this.late.values()) clearTimeout(e.timer);
    this.late.clear();
    this.pingWatchers.clear();
  }
}
