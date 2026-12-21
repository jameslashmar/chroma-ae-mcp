/**
 * server/src/segment/gpu-queue.ts
 *
 * One job per graphics card. CorridorKey keeps a card busy for minutes and wants most of its memory (a 1920x1012 shot
 * peaked at 28.5 GB), so two jobs on one card would either fail or crawl, and on a machine with two cards the second
 * card would sit idle. This queue gives each job a whole card, in the order the jobs arrived, and the fastest free
 * card that qualifies (install.ts rankGpus: the highest compute capability, then the most memory).
 *
 * - Eligible card: nvidia-smi lists it with a UUID, at least MIN_CARD_MEMORY_MIB of memory and compute capability
 *   MIN_CARD_CC or more (CorridorKey's bf16 stage needs Ampere: RTX 30-series and newer).
 * - FIFO: a waiting job is served as soon as a card it may use is free; a job that asked for a card that is busy
 *   (`prefer`: a UUID or part of the card's name) does not hold up the jobs behind it for the others.
 * - Across processes: every lease is a lock file `<data dir>/gpu-locks/<uuid>.json` ({pid, job, at}) created with the
 *   exclusive flag, so two After Effects (a fleet) never put two jobs on one card. The holder rewrites the lock's `at`
 *   every refreshMs (30 s) while it holds it. A lock is stale, and is taken over, when its process is gone or its `at`
 *   is older than staleAfterMs (2 min): a pid alone is not enough, because after a crash or a reboot another program can
 *   have the same pid and would keep the card "busy" for ever. A takeover re-reads the lock first (it deletes only the
 *   content it judged stale) and checks again after creating its own (a second process may have done the same at the
 *   same moment; the loser backs off and deletes nothing). Locks of other processes cannot call us back, so a queue
 *   with waiting jobs looks again every pollMs.
 * - Everything the tests need is injectable: the probe (default nvidia-smi through install.ts probeGpus), the liveness
 *   check, the clock, the pid and the poll interval.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultDataDir } from "../quarantine.js";
import { CK_GPU_REQUIREMENTS } from "./ck-manifest.js";
import { defaultDeps, probeGpus, rankGpus, type GpuInfo } from "./install.js";

/** The smallest card CorridorKey is run on (MiB, as nvidia-smi reports it). */
export const MIN_CARD_MEMORY_MIB = CK_GPU_REQUIREMENTS.min_memory_mib;
/** The oldest architecture it is run on: bf16 autocast in its second stage needs compute capability 8.0 (Ampere). */
export const MIN_CARD_CC = 8.0;

/** A lock not refreshed for this long is stale even when its pid is alive (a reused pid). */
export const LOCK_STALE_AFTER_MS = 120_000;
/** How often the holder of a lock rewrites its `at`. */
export const LOCK_REFRESH_MS = 30_000;
/** How long after creating a lock we wait before checking that it is still ours. */
export const LOCK_VERIFY_MS = 50;

export type GpuQueueErrorCode = "no_gpu" | "gpu_not_found" | "cancelled";

export class GpuQueueError extends Error {
  constructor(
    readonly code: GpuQueueErrorCode,
    message: string
  ) {
    super(message);
    this.name = "GpuQueueError";
  }
}

/** A card that may run a job. */
export interface Card {
  uuid: string;
  name: string;
  memory_mb: number;
  compute_capability: string;
}

/** What `cards()` says about one eligible card. */
export interface CardState extends Card {
  state: "free" | "busy";
  /** The job holding it. */
  job: string | null;
  /** "this": a job of this process; "other": another After Effects (a lock file of a live process). */
  holder: "this" | "other" | null;
  pid: number | null;
  /** Jobs of this process waiting that could use it. */
  waiting: number;
}

export interface GpuLease {
  readonly uuid: string;
  readonly name: string;
  /** Gives the card back. Safe to call more than once. */
  release(): void;
}

export interface GpuTicket {
  readonly jobId: string;
  /** Resolves with the lease when a card is free; rejects with GpuQueueError (no_gpu, gpu_not_found, cancelled). */
  readonly promise: Promise<GpuLease>;
  /**
   * Resolves once the queue has looked at the cards for this job: with its place in line (0 when it was given a card, 1
   * for the next in line...), or null when it is over (failed, cancelled). Reading position() before that would say 1
   * for a job about to get a free card.
   */
  readonly placed: Promise<number | null>;
  /** Leaves the line, or gives the card back. */
  cancel(): void;
  /** 0 when it holds a card, 1 for the next in line, and so on; null once it is over. */
  position(): number | null;
}

export interface GpuQueueOptions {
  /** The lock files go to `<dataDir>/gpu-locks`. Default: the panel's data folder. */
  dataDir?: string;
  /** The cards nvidia-smi lists. Default install.ts probeGpus. */
  probe?: () => Promise<GpuInfo[]>;
  /** Is this process alive? Default `process.kill(pid, 0)`. */
  pidAlive?: (pid: number) => boolean;
  /** The pid written into locks (tests stand in for another process with another pid). Default process.pid. */
  pid?: number;
  now?: () => number;
  /** How often waiting jobs look at cards held by other processes. Default 2000 ms. */
  pollMs?: number;
  /** How long a probe is trusted. Default 60 s. */
  probeTtlMs?: number;
  /** A lock whose `at` is older than this is stale even if its pid is alive. Default LOCK_STALE_AFTER_MS. */
  staleAfterMs?: number;
  /** How often a held lock's `at` is refreshed. Default LOCK_REFRESH_MS. */
  refreshMs?: number;
  /** How long to wait before checking a new lock is still ours. Default LOCK_VERIFY_MS. */
  verifyMs?: number;
}

interface Waiting {
  jobId: string;
  prefer: string | null;
  resolve: (l: GpuLease) => void;
  reject: (e: Error) => void;
  state: "waiting" | "leased" | "over";
  lease: GpuLease | null;
  placed: (n: number | null) => void;
}

interface LockFile {
  pid: number;
  job: string;
  at: string;
}

/** True when the process exists. EPERM means it exists but is not ours: still alive. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The cards CorridorKey may use, fastest first. */
export function eligibleCards(gpus: GpuInfo[]): Card[] {
  const ok = gpus.filter((g) => g.uuid && (g.memory_mb ?? 0) >= MIN_CARD_MEMORY_MIB && Number(g.compute_capability ?? 0) >= MIN_CARD_CC);
  return rankGpus(ok).map((g) => ({ uuid: g.uuid as string, name: g.name, memory_mb: g.memory_mb as number, compute_capability: g.compute_capability as string }));
}

/** Does `prefer` (a UUID, or part of a name, in any case) name this card? */
export function cardMatches(card: Card, prefer: string): boolean {
  const p = prefer.trim().toLowerCase();
  return p !== "" && (card.uuid.toLowerCase() === p || card.name.toLowerCase().includes(p));
}

/** Live leases of this process, given back when it exits. */
const liveLockFiles = new Set<string>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const f of liveLockFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        // gone already
      }
    }
  });
}

export class GpuQueue {
  private readonly o: GpuQueueOptions;
  private readonly lockDir: string;
  private readonly pid: number;
  private readonly waiting: Waiting[] = [];
  private readonly leases = new Map<string, { jobId: string; file: string; refresh: ReturnType<typeof setInterval> | null }>();
  private inventory: { at: number; cards: Card[] } | null = null;
  private pumping = false;
  private again = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(o: GpuQueueOptions = {}) {
    this.o = o;
    this.lockDir = path.join(o.dataDir ?? defaultDataDir(), "gpu-locks");
    this.pid = o.pid ?? process.pid;
  }

  /** Joins the line. `prefer`: a card's UUID or part of its name (a job that wants that card and no other). */
  request(jobId: string, opts: { prefer?: string | null } = {}): GpuTicket {
    let resolve!: (l: GpuLease) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<GpuLease>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A caller that cancels and does not wait for the promise must not cause an unhandled rejection.
    promise.catch(() => undefined);
    let placed!: (n: number | null) => void;
    const placedPromise = new Promise<number | null>((res) => {
      placed = res;
    });
    const w: Waiting = { jobId, prefer: opts.prefer?.trim() ? opts.prefer.trim() : null, resolve, reject, state: "waiting", lease: null, placed };
    this.waiting.push(w);
    void this.pump();
    return {
      jobId,
      promise,
      placed: placedPromise,
      cancel: () => this.cancel(w),
      position: () => this.positionOf(w),
    };
  }

  /** 0 for a job holding a card, 1 for the next in line, null for a job this queue does not know. */
  position(jobId: string): number | null {
    const w = this.waiting.find((x) => x.jobId === jobId);
    if (w) return this.positionOf(w);
    return [...this.leases.values()].some((l) => l.jobId === jobId) ? 0 : null;
  }

  /** The eligible cards, fastest first, with who holds them. Reads the lock files, so it sees other After Effects too. */
  async cards(): Promise<CardState[]> {
    const cards = await this.cardList();
    return cards.map((c) => {
      const mine = this.leases.get(c.uuid);
      const lock = mine ? null : this.readLock(c.uuid);
      const other = lock && this.lockLive(lock) ? lock : null;
      return {
        ...c,
        state: mine || other ? "busy" : "free",
        job: mine ? mine.jobId : (other?.job ?? null),
        holder: mine ? "this" : other ? "other" : null,
        pid: mine ? this.pid : (other?.pid ?? null),
        waiting: this.waiting.filter((w) => w.state === "waiting" && (!w.prefer || cardMatches(c, w.prefer))).length,
      };
    });
  }

  /** Forgets the cached card list, so that the next request asks nvidia-smi again. */
  refresh(): void {
    this.inventory = null;
  }

  // ---------- internals ----------

  private positionOf(w: Waiting): number | null {
    if (w.state === "leased") return 0;
    if (w.state === "over") return null;
    return this.waiting.filter((x) => x.state === "waiting").indexOf(w) + 1;
  }

  private cancel(w: Waiting): void {
    if (w.state === "waiting") {
      w.state = "over";
      this.waiting.splice(this.waiting.indexOf(w), 1);
      w.placed(null);
      w.reject(new GpuQueueError("cancelled", "The job was cancelled while it waited for a graphics card."));
      this.syncTimer();
    } else if (w.state === "leased") {
      w.lease?.release();
    }
  }

  private async cardList(): Promise<Card[]> {
    const now = (this.o.now ?? Date.now)();
    if (this.inventory && now - this.inventory.at < (this.o.probeTtlMs ?? 60_000)) return this.inventory.cards;
    const gpus = this.o.probe ? await this.o.probe() : (await probeGpus(defaultDeps())).gpus;
    this.inventory = { at: now, cards: eligibleCards(gpus) };
    return this.inventory.cards;
  }

  private lockPath(uuid: string): string {
    return path.join(this.lockDir, `${uuid}.json`);
  }

  private readLock(uuid: string): LockFile | null {
    try {
      const v = JSON.parse(fs.readFileSync(this.lockPath(uuid), "utf8")) as Partial<LockFile>;
      if (v && typeof v.pid === "number") return { pid: v.pid, job: String(v.job ?? ""), at: String(v.at ?? "") };
    } catch {
      // absent, or half-written
    }
    return null;
  }

  /** Live: its process exists and it was refreshed lately (a lock with no readable `at` is judged by its pid alone). */
  private lockLive(l: LockFile): boolean {
    if (!(this.o.pidAlive ?? processAlive)(l.pid)) return false;
    const at = Date.parse(l.at);
    if (Number.isFinite(at) && (this.o.now ?? Date.now)() - at > (this.o.staleAfterMs ?? LOCK_STALE_AFTER_MS)) return false;
    return true;
  }

  private sameLock(a: LockFile | null, b: LockFile | null): boolean {
    return !!a && !!b && a.pid === b.pid && a.job === b.job && a.at === b.at;
  }

  /** Takes the card's lock file; false when a live process holds it. A stale lock is taken over. */
  private async tryLock(uuid: string, jobId: string): Promise<boolean> {
    const file = this.lockPath(uuid);
    const mine: LockFile = { pid: this.pid, job: jobId, at: new Date((this.o.now ?? Date.now)()).toISOString() };
    const body = JSON.stringify(mine);
    fs.mkdirSync(this.lockDir, { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(file, body, { flag: "wx" });
        // Two processes may have judged the same lock stale and both created one in turn: look again once the dust settles,
        // and if the file is not ours, someone else owns the card. Delete nothing; the owner's lock is theirs.
        await new Promise((r) => setTimeout(r, this.o.verifyMs ?? LOCK_VERIFY_MS));
        const now = this.readLock(uuid);
        return !!now && now.pid === mine.pid && now.job === mine.job;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
      }
      const held = this.readLock(uuid);
      if (held) {
        if (this.lockLive(held)) return false;
        // Delete only what we judged stale: if it changed since (another process took it over), that lock is live.
        if (!this.sameLock(this.readLock(uuid), held)) return false;
        try {
          fs.unlinkSync(file);
        } catch {
          // someone else took it over first: the next attempt finds out
        }
        continue;
      }
      // Unreadable: another process is writing it right now, or it is garbage. Garbage older than a few seconds is no lock.
      try {
        if (Date.now() - fs.statSync(file).mtimeMs <= 10_000) return false;
        fs.unlinkSync(file);
      } catch {
        // gone meanwhile: try again
      }
    }
    return false;
  }

  /** Rewrites `at`, only while the file still holds our own pid and job (never revives someone else's lock). */
  private refreshLock(uuid: string, jobId: string): void {
    const held = this.readLock(uuid);
    if (!held || held.pid !== this.pid || held.job !== jobId) return;
    try {
      fs.writeFileSync(this.lockPath(uuid), JSON.stringify({ pid: this.pid, job: jobId, at: new Date((this.o.now ?? Date.now)()).toISOString() } satisfies LockFile));
    } catch {
      // the next refresh tries again
    }
  }

  private unlock(uuid: string, jobId: string): void {
    const file = this.lockPath(uuid);
    const held = this.readLock(uuid);
    if (held && held.pid === this.pid && held.job === jobId) {
      try {
        fs.unlinkSync(file);
      } catch {
        // gone already
      }
    }
    liveLockFiles.delete(file);
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        await this.serve();
      } while (this.again);
    } finally {
      this.pumping = false;
      this.syncTimer();
    }
  }

  private async serve(): Promise<void> {
    if (!this.waiting.some((w) => w.state === "waiting")) return;
    let cards: Card[];
    try {
      cards = await this.cardList();
    } catch (e) {
      this.failAll(new GpuQueueError("no_gpu", `The graphics cards could not be listed: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    if (cards.length === 0) {
      this.inventory = null;
      this.failAll(new GpuQueueError("no_gpu", `No NVIDIA card with compute capability ${MIN_CARD_CC.toFixed(1)} or newer and at least ${MIN_CARD_MEMORY_MIB} MiB of memory was found.`));
      return;
    }
    // In line order: each job takes the fastest free card it may use.
    for (const w of [...this.waiting]) {
      if (w.state !== "waiting") continue;
      const usable = w.prefer ? cards.filter((c) => cardMatches(c, w.prefer as string)) : cards;
      if (usable.length === 0) {
        this.drop(w);
        w.reject(new GpuQueueError("gpu_not_found", `No eligible graphics card matches "${w.prefer}". The cards are: ${cards.map((c) => c.name).join(", ")}.`));
        continue;
      }
      for (const c of usable) {
        if (this.leases.has(c.uuid)) continue;
        let locked = false;
        try {
          locked = await this.tryLock(c.uuid, w.jobId);
        } catch {
          // an unwritable lock folder: the card counts as busy, and the next poll tries again
        }
        if (!locked) continue;
        // Cancelled while the lock was being checked: give the card back.
        if (w.state !== "waiting") {
          this.unlock(c.uuid, w.jobId);
          break;
        }
        this.grant(w, c);
        break;
      }
    }
    // The jobs still waiting now know their place.
    for (const w of this.waiting) if (w.state === "waiting") w.placed(this.positionOf(w));
  }

  private drop(w: Waiting): void {
    w.state = "over";
    w.placed(null);
    const i = this.waiting.indexOf(w);
    if (i >= 0) this.waiting.splice(i, 1);
  }

  private failAll(e: GpuQueueError): void {
    for (const w of [...this.waiting]) {
      this.drop(w);
      w.reject(e);
    }
  }

  private grant(w: Waiting, c: Card): void {
    const file = this.lockPath(c.uuid);
    // A lease of this process rewrites its lock's `at` so that other processes do not take it for a stale one.
    const refresh = setInterval(() => this.refreshLock(c.uuid, w.jobId), this.o.refreshMs ?? LOCK_REFRESH_MS);
    refresh.unref?.();
    this.leases.set(c.uuid, { jobId: w.jobId, file, refresh });
    liveLockFiles.add(file);
    installExitHook();
    const i = this.waiting.indexOf(w);
    if (i >= 0) this.waiting.splice(i, 1);
    w.state = "leased";
    w.placed(0);
    let released = false;
    const lease: GpuLease = {
      uuid: c.uuid,
      name: c.name,
      release: () => {
        if (released) return;
        released = true;
        w.state = "over";
        const held = this.leases.get(c.uuid);
        if (held?.refresh) clearInterval(held.refresh);
        this.leases.delete(c.uuid);
        this.unlock(c.uuid, w.jobId);
        void this.pump();
      },
    };
    w.lease = lease;
    w.resolve(lease);
  }

  /** Waiting jobs look again every pollMs while any are waiting (a card held by another process cannot tell us it is free). */
  private syncTimer(): void {
    const any = this.waiting.some((w) => w.state === "waiting");
    if (any && !this.timer) {
      this.timer = setInterval(() => void this.pump(), this.o.pollMs ?? 2000);
      this.timer.unref?.();
    } else if (!any && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

let shared: GpuQueue | null = null;

/** The panel's one queue (default probe, the panel's data folder). */
export function gpuQueue(): GpuQueue {
  if (!shared) shared = new GpuQueue();
  return shared;
}

/** Tests: forget the shared queue. */
export function resetGpuQueueForTests(): void {
  shared = null;
}
