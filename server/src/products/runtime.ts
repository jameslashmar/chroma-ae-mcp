/**
 * The per-bridge product runtime: a cached discovery of the installed products plus the CEP-event
 * transport to talk to them. One runtime per `ctx.cep` object; tools and the skill handlers reach it
 * through `productRuntime(ctx)`.
 */
import type { CepBridge, ToolContext } from "../tools/common.js";
import { discoverProducts, discoveryFingerprint, type DiscoverOptions, type Discovery } from "./discovery.js";
import { DEFAULT_TIMING, ProductTransport, type TransportTiming } from "./transport.js";

export const DEFAULT_RECHECK_MS = 2000;
export const NOT_READY_MAX = 50;

export interface ProductRuntimeOptions {
  log?: (level: string, msg: string) => void;
  timing?: Partial<TransportTiming>;
  /** How often (ms) a discover() call may recompute the cheap fingerprint. Default 2000. */
  recheckMs?: number;
  /** Passed to discoverProducts (tests use small values). */
  builtinSkillNames?: string[];
  maxSkills?: number;
  /** Clock, for tests. Default Date.now. */
  now?: () => number;
}

export interface ActiveProductCall {
  label: string;
  product: string;
  action: string;
  opId: string;
  startedAt: number;
}

export class ProductRuntime {
  /** Set by the tools while a product action holds the write queue. */
  active: ActiveProductCall | null = null;

  private readonly cep: CepBridge;
  private readonly opts: ProductRuntimeOptions;
  private readonly recheckMs: number;
  private readonly now: () => number;
  private cached: Discovery | null = null;
  private checkedAt = 0;
  private dirty = false;
  private busy: Promise<Discovery> | null = null;
  /** True while `busy` is certain to run a full scan (forced or invalidated at its start). */
  private busyScans = false;
  private tx: ProductTransport | null | undefined;
  /** A write's identity -> the request id of a call that ended not_ready, for lateWatchMs (at most NOT_READY_MAX). */
  private readonly notReady = new Map<string, { requestId: string; until: number }>();

  constructor(cep: CepBridge, opts: ProductRuntimeOptions = {}) {
    this.cep = cep;
    this.opts = opts;
    this.recheckMs = typeof opts.recheckMs === "number" && opts.recheckMs >= 0 ? opts.recheckMs : DEFAULT_RECHECK_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * The transport to the products, created on first use. Null when the bridge cannot dispatch and
   * listen for CEP events (an older panel service).
   */
  get transport(): ProductTransport | null {
    if (this.tx !== undefined) return this.tx;
    const cep = this.cep;
    if (typeof cep.dispatchEvent !== "function" || typeof cep.addEventListener !== "function") {
      this.tx = null;
      return null;
    }
    this.tx = new ProductTransport(
      {
        dispatch: (type, data) => {
          if (!cep.dispatchEvent!(type, data)) throw new Error("CEP refused the event");
        },
        listen: (type, handler) => cep.addEventListener!(type, handler),
        openExtension: (id) => cep.openExtension(id),
      },
      { timing: this.opts.timing, log: this.opts.log }
    );
    return this.tx;
  }

  /**
   * The request id of an earlier write with this identity that ended `panel_not_ready` less than
   * `lateWatchMs` ago, else undefined. A request may still be delivered late, so a repeat of the write
   * goes out under the same id and the product treats it as the repeat it is.
   */
  notReadyRequestId(identity: string): string | undefined {
    const e = this.notReady.get(identity);
    if (!e) return undefined;
    if (this.now() >= e.until) {
      this.notReady.delete(identity);
      return undefined;
    }
    return e.requestId;
  }

  /** A write ended `panel_not_ready` (or again): remember its request id; refreshes the window. */
  noteNotReady(identity: string, requestId: string): void {
    this.notReady.delete(identity);
    const nowMs = this.now();
    for (const [k, e] of this.notReady) if (nowMs >= e.until) this.notReady.delete(k);
    while (this.notReady.size >= NOT_READY_MAX) {
      const oldest = this.notReady.keys().next();
      if (oldest.done) break;
      this.notReady.delete(oldest.value);
    }
    const watchMs = this.opts.timing?.lateWatchMs ?? DEFAULT_TIMING.lateWatchMs;
    this.notReady.set(identity, { requestId, until: nowMs + watchMs });
  }

  /** A write with this identity ended some other way: the next one gets a fresh id. */
  forgetNotReady(identity: string): void {
    this.notReady.delete(identity);
  }

  /**
   * The products installed now. Cached: at most every `recheckMs` the cheap fingerprint is recomputed
   * and a change rescans; `force` always rescans. Callers that arrive while a scan runs share it.
   * Never rejects: a failure is a Discovery with a note.
   */
  discover(opts: { force?: boolean } = {}): Promise<Discovery> {
    const force = opts.force === true;
    if (this.busy) {
      if (!force || this.busyScans) return this.busy;
      // A forced call waits for the running fingerprint check, then scans for sure.
      return this.busy.then(() => this.discover({ force: true }));
    }
    const mustScan = force || this.dirty || this.cached === null;
    if (!mustScan && this.cached && this.now() - this.checkedAt < this.recheckMs) return Promise.resolve(this.cached);
    this.busyScans = mustScan;
    const run = this.run(mustScan).finally(() => {
      this.busy = null;
      this.busyScans = false;
    });
    this.busy = run;
    return run;
  }

  /**
   * Marks the cache stale: the next discover() rescans. The tools call this when a pong reports a
   * different version than the manifest they hold (the product was updated while AE ran).
   */
  invalidate(): void {
    this.dirty = true;
  }

  /**
   * Convenience for a pong: if `version` is a string that differs from the cached manifest version of
   * `product`, invalidates and returns true.
   */
  noteProductVersion(product: string, version: string | null | undefined): boolean {
    if (typeof version !== "string" || !this.cached) return false;
    const p = this.cached.products.find((x) => x.product === product);
    if (!p || p.version === version) return false;
    this.invalidate();
    return true;
  }

  /** Releases the transport's listeners. */
  dispose(): void {
    try {
      this.tx?.dispose();
    } catch {
      /* nothing to do */
    }
    this.tx = undefined;
    this.notReady.clear();
  }

  private async run(mustScan: boolean): Promise<Discovery> {
    try {
      let scan = mustScan;
      if (!scan && this.cached) {
        const fp = await discoveryFingerprint(this.cep);
        scan = fp !== this.cached.fingerprint;
      }
      if (!scan && this.cached) {
        this.checkedAt = this.now();
        return this.cached;
      }
      // Cleared before the scan: an invalidate() during it still forces the next call to rescan.
      this.dirty = false;
      const scanOpts: DiscoverOptions = { log: this.opts.log };
      if (this.opts.builtinSkillNames) scanOpts.builtinSkillNames = this.opts.builtinSkillNames;
      if (this.opts.maxSkills !== undefined) scanOpts.maxSkills = this.opts.maxSkills;
      const d = await discoverProducts(this.cep, scanOpts);
      this.cached = d;
      this.checkedAt = this.now();
      return d;
    } catch (e) {
      // discoverProducts does not throw; this guards the fingerprint step.
      const d: Discovery = {
        scanned_at: new Date().toISOString(),
        products: [],
        rejected: [],
        skill_problems: [],
        notes: [`Product discovery failed: ${e instanceof Error ? e.message : String(e)}`],
        fingerprint: "error",
      };
      this.cached = d;
      this.checkedAt = this.now();
      return d;
    }
  }
}

const runtimes = new WeakMap<CepBridge, ProductRuntime>();

/** Creates (or replaces) the runtime for this CEP bridge, with options. Tests use it to set short timings before calling tools. */
export function installProductRuntime(cep: CepBridge, opts: ProductRuntimeOptions = {}): ProductRuntime {
  const old = runtimes.get(cep);
  if (old) old.dispose();
  const rt = new ProductRuntime(cep, opts);
  runtimes.set(cep, rt);
  return rt;
}

/** The runtime for `ctx.cep`, created with defaults (log = ctx.log) on first use; null when `ctx.cep` is absent. */
export function productRuntime(ctx: ToolContext): ProductRuntime | null {
  const cep = ctx.cep;
  if (!cep) return null;
  let rt = runtimes.get(cep);
  if (!rt) {
    rt = new ProductRuntime(cep, { log: (level, msg) => ctx.log?.(level, msg) });
    runtimes.set(cep, rt);
  }
  return rt;
}
