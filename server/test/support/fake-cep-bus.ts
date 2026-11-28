/**
 * A fake CEP event bus and a fake product, for testing the product-automation protocol
 * (`src/products/transport.ts` and everything above it) without After Effects.
 *
 * `FakeCepBus` implements `CepBridge` (listExtensions, openExtension, dispatchEvent, addEventListener).
 * What chroma-ae dispatches is recorded in `bus.dispatched` and handed to the products attached to
 * the bus; what a product emits reaches chroma-ae's listeners. Delivery is asynchronous like CEP:
 * every delivery is one `setTimeout(0)` macrotask, so with vitest fake timers use
 * `await vi.advanceTimersByTimeAsync(n)`. Event data is a JSON string, unless the bus was made
 * with `{ objectData: true }`, which delivers the parsed object (some CEP builds do).
 *
 * `FakeProduct` plays a product such as Gulp: it answers pings with a pong and requests per action
 * with a configurable behaviour (see `ActionBehavior`).
 *
 * Example:
 *
 *   const bus = new FakeCepBus({ extensions: [{ id: "london.chroma.gulp.panel", name: "Gulp" }] });
 *   const gulp = new FakeProduct(bus, {
 *     product: "gulp",
 *     panelExtensionId: "london.chroma.gulp.panel",
 *     actions: {
 *       scan_folder: { result: { files: 3 }, wrote: false },
 *       import_shot: { progress: [{ pct: 50 }], wrote: true, undoSteps: 3 }
 *     }
 *   });
 *   const transport = new ProductTransport(bus.asBus(), { timing: { ackTimeoutMs: 50 } });
 *   const r = await transport.call({ id: "c1", product: "gulp", action: "scan_folder", args: {},
 *     timeoutMs: 5000, panelExtensionId: "london.chroma.gulp.panel" });
 *   // r.kind === "response"; gulp.requests holds what it received; bus.dispatched everything sent.
 *   gulp.dispose();   // clears its timers; call it in afterEach
 */
import type { CepBridge, CepExtensionInfo } from "../../src/tools/common.js";
import { AUTOMATION_EVENTS, type AutomationBus } from "../../src/products/transport.js";

export interface DispatchedEvent {
  type: string;
  /** The JSON string exactly as dispatched. */
  data: string;
  /** JSON.parse of `data`, or null when it did not parse. */
  parsed: Record<string, unknown> | null;
}

export class FakeCepBus implements CepBridge {
  extensions: CepExtensionInfo[];
  /** Everything chroma-ae dispatched, in order. */
  dispatched: DispatchedEvent[] = [];
  /** Ids passed to openExtension, in order. */
  opened: string[] = [];
  /** Deliver event data as a parsed object instead of a JSON string. */
  objectData: boolean;
  /** Called when chroma-ae opens an extension (after it is logged). */
  onOpen?: (id: string) => void;
  /** Set to make dispatchEvent throw (then it is cleared by setting null). */
  dispatchError: Error | null = null;
  /** Set to make addEventListener throw. */
  listenError: Error | null = null;
  /** Counts of active listeners per type, for leak checks. */
  readonly listeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly products: Array<(type: string, data: string) => void> = [];
  private readonly openHooks: Array<(id: string) => void> = [];
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(opts: { extensions?: CepExtensionInfo[]; objectData?: boolean; onOpen?: (id: string) => void } = {}) {
    this.extensions = opts.extensions ?? [];
    this.objectData = opts.objectData ?? false;
    this.onOpen = opts.onOpen;
  }

  // ---- CepBridge -------------------------------------------------------------------------------

  listExtensions(): CepExtensionInfo[] {
    return this.extensions.map((e) => ({ ...e }));
  }

  /** Logs the id; true when the extension is installed. */
  openExtension(id: string): boolean {
    this.opened.push(id);
    const known = this.extensions.some((e) => e.id === id);
    for (const hook of this.openHooks) hook(id);
    if (this.onOpen) this.onOpen(id);
    return known;
  }

  dispatchEvent(type: string, data: string): boolean {
    if (this.dispatchError) throw this.dispatchError;
    let parsed: Record<string, unknown> | null = null;
    try {
      const p = JSON.parse(data);
      if (p && typeof p === "object" && !Array.isArray(p)) parsed = p as Record<string, unknown>;
    } catch {
      /* parsed stays null */
    }
    this.dispatched.push({ type, data, parsed });
    for (const deliver of this.products) this.later(() => deliver(type, data));
    return true;
  }

  addEventListener(type: string, handler: (data: unknown) => void): () => void {
    if (this.listenError) throw this.listenError;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  // ---- test helpers ----------------------------------------------------------------------------

  /** The CepBridge as the transport's AutomationBus: dispatchEvent returning false or throwing makes dispatch throw. */
  asBus(): AutomationBus {
    return {
      dispatch: (type, data) => {
        if (!this.dispatchEvent(type, data)) throw new Error("dispatchEvent failed");
      },
      listen: (type, handler) => this.addEventListener(type, handler),
      openExtension: (id) => this.openExtension(id)
    };
  }

  /** Same, but without openExtension (an older panel service). */
  asBusWithoutOpen(): AutomationBus {
    const { dispatch, listen } = this.asBus();
    return { dispatch, listen };
  }

  /**
   * Delivers an event to chroma-ae's listeners as a product would, one macrotask later.
   * A string is delivered as is (use it for garbage); anything else as JSON text, or as an object when `objectData`.
   */
  emit(type: string, data: unknown): void {
    this.later(() => {
      const payload: unknown =
        typeof data === "string" ? data : this.objectData ? JSON.parse(JSON.stringify(data)) : JSON.stringify(data);
      const set = this.listeners.get(type);
      if (!set) return;
      for (const h of Array.from(set)) h(payload);
    });
  }

  /** Dispatched events of one type (parsed objects). */
  sent(type: string): Array<Record<string, unknown>> {
    return this.dispatched.filter((d) => d.type === type && d.parsed).map((d) => d.parsed as Record<string, unknown>);
  }

  /** Number of active listeners across all types. */
  listenerCount(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  /** Clears pending deliveries. */
  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** @internal used by FakeProduct */
  attachProduct(onDispatch: (type: string, data: string) => void, onOpen: (id: string) => void): void {
    this.products.push(onDispatch);
    this.openHooks.push(onOpen);
  }

  private later(fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, 0);
    this.timers.add(t);
  }
}

export interface ActionBehavior {
  /**
   * accept (default): ack accepted:true. reject: ack accepted:false with `error`, no response.
   * silent: never acks (and never responds).
   */
  ack?: "accept" | "reject" | "silent";
  /** The first N deliveries of each request id are ignored completely (the product "was not listening"). */
  silentRequests?: number;
  /** Delay before the ack (a late ack). Default 0. */
  ackDelayMs?: number;
  /** Progress events after the ack; `afterMs` is the gap before each one (default 10). */
  progress?: Array<{ pct?: number; note?: string; afterMs?: number; raw?: Record<string, unknown> }>;
  /** ok (default): response ok:true. error: ok:false with `error`. never: no response after the ack. */
  respond?: "ok" | "error" | "never";
  /** Delay between the last progress (or the ack) and the response: use a large value for a late response. */
  responseDelayMs?: number;
  /** The response's result; with respond "error" it is sent too (only when given). */
  result?: unknown;
  error?: { code: string; message: string; next_steps?: string[] };
  /** The `wrote` flag of the response. Default false. "omit" leaves it out. */
  wrote?: boolean | "omit";
  undoSteps?: number;
}

export interface FakeProductOptions {
  product: string;
  panelExtensionId: string;
  version?: string;
  /** Pong fields, mutable later through `product.pong`. Defaults: licensed, ready, not busy. */
  pong?: { licensed?: boolean; ready?: boolean; busy?: boolean; version?: string };
  /** Behaviour per action name. An action not listed accepts and answers ok with `{}`. */
  actions?: Record<string, ActionBehavior>;
  /**
   * "up" (default) answers at once. "closed": silent until `bus.openExtension(panelExtensionId)` is
   * called, then comes up after `openDelayMs`.
   */
  panel?: "up" | "closed";
  openDelayMs?: number;
  /** Delay before each pong. Default 0. */
  pongDelayMs?: number;
  /**
   * Before every real answer, emit events that must be ignored: wrong id, wrong product, v:2,
   * unparseable text. Default false.
   */
  noise?: boolean;
}

export class FakeProduct {
  readonly product: string;
  /** Mutable: change `ready`, `licensed`, `busy`, `version` between calls. */
  pong: { licensed: boolean; ready: boolean; busy: boolean; version: string };
  /** Every request this product received while up (including repeats), as parsed. */
  requests: Array<Record<string, unknown>> = [];
  /** Number of pings answered. */
  pongsSent = 0;
  private up: boolean;
  private opening = false;
  private disposed = false;
  private readonly seen = new Map<string, number>();
  private readonly finished = new Map<string, Record<string, unknown>>();
  private readonly rejected = new Map<string, Record<string, unknown>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly bus: FakeCepBus, private readonly opts: FakeProductOptions) {
    this.product = opts.product;
    this.pong = {
      licensed: opts.pong?.licensed ?? true,
      ready: opts.pong?.ready ?? true,
      busy: opts.pong?.busy ?? false,
      version: opts.pong?.version ?? opts.version ?? "1.0.0"
    };
    this.up = (opts.panel ?? "up") === "up";
    bus.attachProduct(
      (type, data) => this.onDispatch(type, data),
      (id) => this.onOpen(id)
    );
  }

  /** True while the panel answers. */
  get isUp(): boolean {
    return this.up;
  }

  /** Brings the panel up or takes it down immediately. */
  setUp(up: boolean): void {
    this.up = up;
  }

  /** Request ids this product received, de-duplicated, in order. */
  get requestIds(): string[] {
    return Array.from(this.seen.keys());
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private after(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.disposed) fn();
    }, Math.max(0, ms));
    this.timers.add(t);
  }

  private onOpen(id: string): void {
    if (id !== this.opts.panelExtensionId || this.up || this.opening) return;
    this.opening = true;
    this.after(this.opts.openDelayMs ?? 0, () => {
      this.up = true;
      this.opening = false;
    });
  }

  private onDispatch(type: string, data: string): void {
    if (this.disposed || !this.up) return;
    let d: Record<string, unknown>;
    try {
      const p = JSON.parse(data);
      if (!p || typeof p !== "object" || Array.isArray(p)) return;
      d = p as Record<string, unknown>;
    } catch {
      return;
    }
    if (type === AUTOMATION_EVENTS.ping) {
      this.after(this.opts.pongDelayMs ?? 0, () => {
        if (!this.up) return;
        this.pongsSent += 1;
        this.bus.emit(AUTOMATION_EVENTS.pong, { v: 1, id: d.id, product: this.product, ...this.pong });
      });
      return;
    }
    if (type === AUTOMATION_EVENTS.request && d.product === this.product) this.onRequest(d);
  }

  private emit(type: string, body: Record<string, unknown>): void {
    this.bus.emit(type, body);
  }

  private emitNoise(id: string): void {
    const ack = AUTOMATION_EVENTS.ack;
    const resp = AUTOMATION_EVENTS.response;
    this.emit(ack, { v: 1, id: id + "-other", product: this.product, accepted: true });
    this.emit(ack, { v: 1, id, product: "someone_else", accepted: false, error: { code: "wrong", message: "noise" } });
    this.emit(ack, { v: 2, id, product: this.product, accepted: false, error: { code: "wrong", message: "noise" } });
    this.emit(resp, { v: 1, id: id + "-other", product: this.product, ok: true, result: "noise", wrote: true });
    this.emit(resp, { v: 1, id, product: "someone_else", ok: true, result: "noise", wrote: true });
    this.emit(resp, { v: 2, id, product: this.product, ok: true, result: "noise", wrote: true });
    this.emit(AUTOMATION_EVENTS.progress, { v: 1, id: id + "-other", pct: 99 });
    this.bus.emit(resp, "this is not json {");
  }

  private onRequest(req: Record<string, unknown>): void {
    const id = typeof req.id === "string" ? req.id : "";
    const action = typeof req.action === "string" ? req.action : "";
    const beh: ActionBehavior = this.opts.actions?.[action] ?? {};
    const count = (this.seen.get(id) ?? 0) + 1;
    this.seen.set(id, count);
    this.requests.push(req);
    if (count <= (beh.silentRequests ?? 0)) return;

    // A repeated id: re-ack, and the stored response when that id already finished.
    if (count > 1 && (this.finished.has(id) || this.rejected.has(id) || this.inFlight.has(id))) {
      const rej = this.rejected.get(id);
      if (rej) {
        this.emit(AUTOMATION_EVENTS.ack, rej);
        return;
      }
      this.emit(AUTOMATION_EVENTS.ack, { v: 1, id, product: this.product, accepted: true });
      const stored = this.finished.get(id);
      if (stored) this.emit(AUTOMATION_EVENTS.response, stored);
      return;
    }

    if ((beh.ack ?? "accept") === "silent") return;
    if (this.opts.noise) this.emitNoise(id);

    if (beh.ack === "reject") {
      const body = {
        v: 1,
        id,
        product: this.product,
        accepted: false,
        error: beh.error ?? { code: "not_ready", message: "Rejected by the fake product.", next_steps: [] }
      };
      this.rejected.set(id, body);
      this.after(beh.ackDelayMs ?? 0, () => this.emit(AUTOMATION_EVENTS.ack, body));
      return;
    }

    this.inFlight.add(id);
    let at = beh.ackDelayMs ?? 0;
    this.after(at, () => this.emit(AUTOMATION_EVENTS.ack, { v: 1, id, product: this.product, accepted: true }));
    for (const p of beh.progress ?? []) {
      at += p.afterMs ?? 10;
      this.after(at, () => {
        const body: Record<string, unknown> = { v: 1, id };
        if (p.pct !== undefined) body.pct = p.pct;
        if (p.note !== undefined) body.note = p.note;
        this.emit(AUTOMATION_EVENTS.progress, { ...body, ...(p.raw ?? {}) });
      });
    }
    if ((beh.respond ?? "ok") === "never") return;
    at += beh.responseDelayMs ?? 0;
    this.after(at, () => {
      const body: Record<string, unknown> = { v: 1, id, product: this.product };
      if (beh.respond === "error") {
        body.ok = false;
        body.error = beh.error ?? { code: "failed", message: "The fake product failed.", next_steps: ["Try again."] };
        if (beh.result !== undefined) body.result = beh.result; // a product may send its warnings with an error
      } else {
        body.ok = true;
        body.result = beh.result ?? {};
      }
      if (beh.wrote !== "omit") body.wrote = beh.wrote ?? false;
      if (beh.undoSteps !== undefined) body.undo_steps = beh.undoSteps;
      this.inFlight.delete(id);
      this.finished.set(id, body);
      this.emit(AUTOMATION_EVENTS.response, body);
    });
  }

  private readonly inFlight = new Set<string>();
}
