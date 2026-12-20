/**
 * server/src/segment/worker.ts
 *
 * The resident segmentation helper (panel/tools/segment/chroma_segment.py serve), seen from the server: started on
 * first use, answered by JSON lines (requests carry ids; progress events and a final line come back per request),
 * kept loaded between runs and stopped by the helper itself when idle.
 *
 * - Spawn: the absolute Python, `-I` (isolated: no user site, no PYTHON* variables, no script folder on sys.path),
 *   windowsHide, pipes; the environment of the panel without the variables that would move the model cache, plus
 *   the helper's own (paths.ts helperSpawnEnv: caches in segRoot, offline). Never through a shell, never PATH.
 * - Liveness: a ping on start, answered within 120 s (a cold CUDA start took 31 s), or 600 s for the first start of a
 *   session and the first after an install (`import torch` with antivirus scanning about 4 GB of DLLs took longer than
 *   120 s); a helper that exits before it answers cannot run (runtime_broken). A worker that exits with requests in flight is restarted once and they are
 *   sent again (a cancel meanwhile ends them instead); a second exit fails them (worker_crashed) with the end of its
 *   stderr. An exit it announced (idle, quit, end of input) does not count as a crash.
 * - A request can carry a deadline (`timeoutMs`): a hung CUDA call never answers and cancel is cooperative, so on
 *   expiry the helper is killed and the request fails as worker_timeout, never sent again.
 * - The probe (the models present) is the helper's answer to its first ping, and the helper keeps it for its life:
 *   once the model cache changes (an install, a fetch by hand) or invalidate() is called, the next start restarts an
 *   idle helper so that its probe is new.
 * - Housekeeping: each start deletes the frames of runs cut short earlier (paths.ts sweepJobFrames).
 * - Logs: stderr goes to logs/worker.log (rotated at 5 MB); the last few KB are kept for error messages.
 * - The process is killed when the panel's Node exits or the panel service stops (shutdownSegment, which also runs
 *   the onSegmentShutdown hooks: a running install is killed there); its stdin closing makes it exit by itself too.
 */

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { beginCrossProcessUse } from "./activity.js";
import { gpuPinEnv, helperDirs, helperSpawnEnv, sweepJobFrames, workerLogPath } from "./paths.js";

export type SpawnLike = (command: string, args: readonly string[], options: childProcess.SpawnOptions) => childProcess.ChildProcess;

/** A line the helper sends: an event of a request ({id, event, ...}), its final answer ({id, ok, ...}), or {event: "exit"}. */
export interface WorkerMessage {
  id?: string;
  ok?: boolean;
  event?: string;
  error?: string;
  message?: string;
  [k: string]: unknown;
}

/** What `ping` answers: the helper's probe (paths and versions, device, the models in the cache). */
export interface ProbeInfo extends WorkerMessage {
  ok: boolean;
  device?: string;
  gpu?: string | null;
  vram_gb?: number | null;
  default_model?: string;
  models?: Record<string, boolean>;
  /** SAM 3: the weights are in the cache, this machine can run them (usable), and why not (device_code, reason). slow: on the CPU. */
  sam3?: { present?: boolean; usable?: boolean; slow?: boolean; device_ok?: boolean; device_code?: string | null; reason?: string | null; classes?: boolean; cached_revision?: string | null; page?: string };
  hf_home?: string;
  torch?: string;
  transformers?: string;
  python?: string;
}

export class SegmentWorkerError extends Error {
  constructor(
    readonly code: "spawn_failed" | "start_timeout" | "runtime_broken" | "worker_crashed" | "worker_timeout" | "stopped",
    message: string
  ) {
    super(message);
    this.name = "SegmentWorkerError";
  }
}

export interface SegmentWorkerOptions {
  python: string;
  helper: string;
  /** segRoot: the helper's caches and the log go there. */
  root: string;
  /** Before the helper's path. Default ["-I"]; tests running a .mjs helper with Node pass []. */
  pythonArgs?: string[];
  /** Added to the environment after the helper's own (tests). */
  env?: Record<string, string>;
  /** The environment the helper's is added to; default process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * The UUID of the GPU to start the helper on (paths.ts gpuPinEnv), asked before each start. Default none: the helper
   * starts unpinned (tests). The tool passes install.ts helperGpu with the install's choice.
   */
  pickGpu?: () => Promise<string | null>;
  spawn?: SpawnLike;
  /** The helper exits after this long with nothing to do. Default 600. */
  idleSeconds?: number;
  /** The first ping must be answered within this. Default 120 s. */
  startTimeoutMs?: number;
  /** The same for the first start of this worker (and the first after an install: invalidate()). Default 600 s, or startTimeoutMs when that is given. */
  firstStartTimeoutMs?: number;
  /** stop(): how long a quit may take before the process is killed. Default 5 s. */
  stopGraceMs?: number;
  /** Null: no log file. Default logs/worker.log under root. */
  logPath?: string | null;
  logMaxBytes?: number;
  /** The service log, for one line per start and exit. */
  log?: (level: string, msg: string) => void;
}

interface Pending {
  id: string;
  line: string;
  onEvent?: (m: WorkerMessage) => void;
  resolve: (m: WorkerMessage) => void;
  reject: (e: Error) => void;
  /** Sent again once after a crash. */
  retried: boolean;
  cancelled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** The request's own deadline (RequestOptions.timeoutMs); armed when sent, again when sent after a restart. */
  timeoutMs?: number;
  deadline?: ReturnType<typeof setTimeout>;
  /** The helper reported it waiting behind another job: its deadline is off until its first later event. */
  waiting?: boolean;
  /** The start's ping: never sent again, and an exit before its answer means the runtime cannot run. */
  ping?: boolean;
  /** A segment request's frames_dir: the frames sweep spares its job folder. */
  framesDir?: string;
}

/** What `request` takes besides the command. */
export interface RequestOptions {
  /** Fails the request as worker_timeout, and kills the helper, when no final line came within this. */
  timeoutMs?: number;
}

const STDERR_TAIL = 4000;
/** The first ping of a session may wait this long: `import torch` while antivirus scans the install. */
const FIRST_START_TIMEOUT_MS = 600_000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** Every live helper process, killed when this Node exits or the panel shuts down. */
const live = new Set<childProcess.ChildProcess>();
/** The workers whose helper is running (segmentWorkers). */
const liveWorkers = new Set<SegmentWorker>();
/** Synchronous work for the panel's shutdown (onSegmentShutdown). */
const shutdownHooks = new Set<() => void>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => shutdownSegment());
}

/**
 * Adds synchronous work to the panel's shutdown: the process exit, and the panel service's stop (a page unload, where
 * Node may live on). ae_segment_setup kills a running install here: on Windows uv and Python outlive Node otherwise.
 * Returns the function that removes it.
 */
export function onSegmentShutdown(fn: () => void): () => void {
  shutdownHooks.add(fn);
  installExitHook();
  return () => {
    shutdownHooks.delete(fn);
  };
}

/**
 * The panel is shutting down: runs the onSegmentShutdown hooks and kills every live helper, without restarting it or
 * sending its requests again (they fail as stopped). Synchronous, and safe to call more than once.
 */
export function shutdownSegment(): void {
  for (const fn of [...shutdownHooks]) {
    try {
      fn();
    } catch {
      // the other hooks and the helpers still go
    }
  }
  for (const w of [...liveWorkers]) w.halt();
  for (const c of [...live]) {
    try {
      c.kill();
    } catch {
      // already gone
    }
  }
}

/** The workers whose helper is running now (ae_segment_setup stops them before a remove and refreshes them after an install). */
export function segmentWorkers(): SegmentWorker[] {
  return [...liveWorkers];
}

/**
 * What the model cache holds: per repo, its main ref and its snapshots' file names. A change (weights fetched or
 * deleted) makes a running helper's probe stale. A few directory reads; the weights themselves are never read.
 */
export function modelCacheStamp(hubCache: string): string {
  let repos: string[];
  try {
    repos = fs.readdirSync(hubCache).filter((n) => n.startsWith("models--")).sort();
  } catch {
    return "";
  }
  const parts: string[] = [];
  for (const repo of repos.slice(0, 50)) {
    const dir = path.join(hubCache, repo);
    let ref = "";
    try {
      ref = fs.readFileSync(path.join(dir, "refs", "main"), "utf8").trim();
    } catch {
      // no ref yet
    }
    let snaps: string[] = [];
    try {
      snaps = fs.readdirSync(path.join(dir, "snapshots")).sort();
    } catch {
      // no snapshot yet
    }
    const files = snaps.slice(0, 20).map((s) => {
      try {
        return `${s}:${fs.readdirSync(path.join(dir, "snapshots", s)).sort().join(",")}`;
      } catch {
        return s;
      }
    });
    parts.push(`${repo}@${ref}[${files.join(";")}]`);
  }
  return parts.join("|");
}

export class SegmentWorker {
  readonly python: string;
  readonly helper: string;
  readonly root: string;
  private readonly o: SegmentWorkerOptions;
  private child: childProcess.ChildProcess | null = null;
  private starting: Promise<ProbeInfo> | null = null;
  private probe: ProbeInfo | null = null;
  private readonly pending = new Map<string, Pending>();
  /** Requests of a helper that exited, waiting for its restart to be sent again; cancel() still finds them. */
  private readonly resending = new Map<string, Pending>();
  private seq = 0;
  private buf = "";
  private stderrTail = "";
  private announcedExit: string | null = null;
  private stopping = false;
  private logBytes = -1;
  /** The model cache when the running helper was started (modelCacheStamp); its probe is stale once this changes. */
  private probeStamp: string | null = null;
  private invalidated = false;
  /** Ends this helper's record in the folder's .in-use (other After Effects see a helper running from it). */
  private endCrossUse: (() => void) | null = null;
  /** The helper has answered a ping at least once: later starts are warm (files scanned, in the disk cache). */
  private answeredOnce = false;
  /** Spawns so far (tests and the result's notes). */
  starts = 0;

  constructor(o: SegmentWorkerOptions) {
    this.o = o;
    this.python = o.python;
    this.helper = o.helper;
    this.root = o.root;
  }

  /** The same Python, helper and folder: this worker can be reused for that runtime. */
  matches(r: { python: string; helper: string; root: string }): boolean {
    return r.python === this.python && r.helper === this.helper && r.root === this.root;
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  get pid(): number | null {
    return this.running ? (this.child?.pid ?? null) : null;
  }

  /** The last probe (null before the first start). */
  get info(): ProbeInfo | null {
    return this.probe;
  }

  /** The end of the helper's stderr, for messages. */
  get stderr(): string {
    return this.stderrTail;
  }

  /** Requests in flight (a run, or one waiting to be sent again after a restart). */
  get busy(): boolean {
    for (const p of this.pending.values()) if (!p.ping) return true;
    return this.resending.size > 0;
  }

  /** The next start, once nothing is in flight, starts the helper again, so that its probe (the models present) is new. */
  invalidate(): void {
    this.invalidated = true;
  }

  /**
   * A running, answering helper: spawned and pinged when needed. A running one whose probe is stale (the model cache
   * changed, or invalidate()) is started again first, unless it is busy. Rejects with SegmentWorkerError.
   */
  start(): Promise<ProbeInfo> {
    if (this.starting) return this.starting;
    if (this.running && this.probe) {
      if (this.busy || !this.probeIsStale()) return Promise.resolve(this.probe);
      const r = this.restart().finally(() => {
        if (this.starting === r) this.starting = null;
      });
      this.starting = r;
      return r;
    }
    this.stopping = false;
    const p = this.launch().finally(() => {
      if (this.starting === p) this.starting = null;
    });
    this.starting = p;
    return p;
  }

  /**
   * Sends a request and resolves with its final line ({ok, ...}); events of it go to onEvent. A segment request's
   * final line can be ok:false (the helper's error code): that resolves too. Rejects only when the worker cannot run
   * it (SegmentWorkerError).
   */
  async request(cmd: string, payload: Record<string, unknown> = {}, onEvent?: (m: WorkerMessage) => void, onSent?: (requestId: string) => void, opts: RequestOptions = {}): Promise<WorkerMessage> {
    await this.start();
    const id = `w${++this.seq}`;
    return new Promise<WorkerMessage>((resolve, reject) => {
      const line = JSON.stringify({ ...payload, id, cmd });
      const p: Pending = { id, line, onEvent, resolve, reject, retried: false, cancelled: false };
      if (typeof payload.frames_dir === "string") p.framesDir = payload.frames_dir;
      if (typeof opts.timeoutMs === "number" && opts.timeoutMs > 0) p.timeoutMs = opts.timeoutMs;
      this.pending.set(id, p);
      // The helper went away between its start and now (its exit found nothing to resend): fail, never wait for ever.
      if (!this.send(line)) {
        this.pending.delete(id);
        reject(this.stopping ? new SegmentWorkerError("stopped", "The segmentation helper was stopped.") : new SegmentWorkerError("worker_crashed", `The segmentation helper is not running, so the request could not be sent.${this.tailNote()}`));
        return;
      }
      this.armDeadline(p);
      onSent?.(id);
    });
  }

  /** Runs a segment job: resolves with its final line. `onSent` gets the request id (what `cancel` takes). */
  segment(job: Record<string, unknown>, onEvent?: (m: WorkerMessage) => void, onSent?: (requestId: string) => void, opts?: RequestOptions): Promise<WorkerMessage> {
    return this.request("segment", job, onEvent, onSent, opts);
  }

  /**
   * Asks the helper to stop a request (it answers it with error "cancelled" at its next frame). A request waiting to be
   * sent again after a restart is not sent: it ends as cancelled. False when it is not ours.
   */
  cancel(requestId: string): boolean {
    const sent = this.pending.get(requestId);
    const p = sent ?? this.resending.get(requestId);
    if (!p || p.ping) return false;
    p.cancelled = true;
    if (sent && this.running) this.send(JSON.stringify({ id: `c${++this.seq}`, cmd: "cancel", target: requestId }));
    return true;
  }

  /** Kills the helper at once, for the panel's shutdown: what it had in flight fails as stopped, nothing restarts. */
  halt(): void {
    this.stopping = true;
    const c = this.child;
    if (c && this.running) this.kill(c);
  }

  /** Quits the helper (its running job stops at the next frame), then kills it after the grace time. */
  async stop(): Promise<void> {
    this.stopping = true;
    const c = this.child;
    if (!c || !this.running) return;
    const gone = new Promise<void>((r) => c.once("exit", () => r()));
    this.send(JSON.stringify({ cmd: "quit" }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([gone, new Promise<void>((r) => (timer = setTimeout(r, this.o.stopGraceMs ?? 5000)))]);
    if (timer) clearTimeout(timer);
    if (this.running) {
      try {
        c.kill();
      } catch {
        // already gone
      }
      await gone;
    }
  }

  // ---------- the process ----------

  private probeIsStale(): boolean {
    return this.invalidated || (this.probeStamp !== null && modelCacheStamp(helperDirs(this.root).hubCache) !== this.probeStamp);
  }

  /** An idle helper with a stale probe: quit it and start a new one. */
  private async restart(): Promise<ProbeInfo> {
    this.o.log?.("info", "segment helper restarted: its model cache changed since it started");
    await this.stop();
    this.stopping = false;
    return this.launch();
  }

  /** Frames of runs cut short earlier go, in the background; the job folders of requests in flight stay. */
  private sweepFrames(): void {
    const own = [...this.pending.values(), ...this.resending.values()].filter((p) => p.framesDir).map((p) => path.basename(path.dirname(p.framesDir as string)));
    try {
      sweepJobFrames(this.root, own, undefined, Date.now(), (dir) => {
        fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      });
    } catch {
      // housekeeping only
    }
  }

  private async launch(): Promise<ProbeInfo> {
    const spawnFn = this.o.spawn ?? childProcess.spawn;
    const args = [...(this.o.pythonArgs ?? ["-I"]), this.helper, "serve", "--idle", String(this.o.idleSeconds ?? 600)];
    // The first start of a session (or after an install) is cold: Python imports torch while antivirus scans its DLLs.
    const cold = !this.answeredOnce || this.invalidated;
    const startMs = cold ? (this.o.firstStartTimeoutMs ?? this.o.startTimeoutMs ?? FIRST_START_TIMEOUT_MS) : (this.o.startTimeoutMs ?? 120000);
    const base = this.o.baseEnv ?? process.env;
    let pin: Record<string, string> = {};
    if (this.o.pickGpu) {
      try {
        pin = gpuPinEnv(await this.o.pickGpu(), base);
      } catch {
        pin = {};
      }
      // stop() while nvidia-smi was asked: nothing has started, so nothing starts.
      if (this.stopping) throw new SegmentWorkerError("stopped", "The segmentation helper was stopped.");
    }
    const env = helperSpawnEnv(base, this.root, { ...pin, ...(this.o.env ?? {}) });
    this.announcedExit = null;
    this.buf = "";
    // Taken before the helper reads the cache: a change after this point restarts it once more, never too few times.
    this.probeStamp = modelCacheStamp(helperDirs(this.root).hubCache);
    this.invalidated = false;
    let cwd: string | undefined;
    try {
      fs.mkdirSync(this.root, { recursive: true });
      cwd = this.root;
    } catch {
      cwd = undefined;
    }
    this.sweepFrames();
    let child: childProcess.ChildProcess;
    try {
      child = spawnFn(this.python, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env, cwd });
    } catch (err) {
      throw new SegmentWorkerError("spawn_failed", `The segmentation helper could not be started with ${this.python}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.child = child;
    this.starts++;
    // Only for other processes: an idle helper of this one must not block this one's own Move (move.ts stops it first).
    this.endCrossUse?.();
    this.endCrossUse = beginCrossProcessUse(this.root, "SAM helper");
    live.add(child);
    liveWorkers.add(this);
    installExitHook();
    const spawnError = new Promise<never>((_, reject) => {
      child.once("error", (err) => {
        // No process (ENOENT, EACCES): nothing will exit, so forget it here.
        this.onDead(child);
        reject(new SegmentWorkerError("spawn_failed", `The segmentation helper could not be started with ${this.python}: ${err.message}`));
      });
    });
    spawnError.catch(() => undefined);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => this.onStderr(chunk));
    child.stdin?.on("error", () => undefined);
    child.once("exit", (code, signal) => this.onExit(child, code, signal));
    this.o.log?.("info", `segment helper started (pid ${child.pid ?? "?"}, ${this.python})`);
    // The first ping: its answer is the probe.
    const id = `w${++this.seq}`;
    const ping = new Promise<WorkerMessage>((resolve, reject) => {
      const p: Pending = { id, line: JSON.stringify({ id, cmd: "ping" }), resolve, reject, retried: true, cancelled: false, ping: true };
      p.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SegmentWorkerError("start_timeout", `The segmentation helper did not answer within ${Math.round(startMs / 1000)} s.${this.tailNote()}`));
        this.kill(child);
      }, startMs);
      this.pending.set(id, p);
      this.send(p.line);
    });
    const reply = (await Promise.race([ping, spawnError])) as ProbeInfo;
    if (reply.ok !== true) {
      this.kill(child);
      throw new SegmentWorkerError("runtime_broken", `${reply.message ?? "The helper's Python cannot run it"}${reply.error ? ` (${reply.error})` : ""}.`);
    }
    this.probe = reply;
    this.answeredOnce = true;
    return reply;
  }

  /** False when there is no helper to write to (nothing was sent). A write that fails is left to the exit handler. */
  private send(line: string): boolean {
    const c = this.child;
    if (!c || !c.stdin || c.stdin.destroyed) return false;
    try {
      c.stdin.write(`${line}\n`);
    } catch {
      // the exit handler takes it from here
    }
    return true;
  }

  /** Starts the request's deadline (when it has one). On expiry the helper is killed, since a hung call never answers. */
  private armDeadline(p: Pending): void {
    if (p.deadline) clearTimeout(p.deadline);
    if (!p.timeoutMs) return;
    p.deadline = setTimeout(() => {
      p.deadline = undefined;
      if (this.pending.get(p.id) !== p) return;
      // Out of `pending` first: the exit handler must not send it again.
      this.pending.delete(p.id);
      const c = this.child;
      p.reject(new SegmentWorkerError("worker_timeout", `The segmentation helper did not finish the request within ${Math.max(1, Math.round((p.timeoutMs ?? 0) / 60000))} min (a hung GPU call?). It was stopped; the next call starts it again.${this.tailNote()}`));
      this.o.log?.("warn", `segment helper request ${p.id} timed out after ${p.timeoutMs} ms: killing it`);
      if (c) this.kill(c);
    }, p.timeoutMs);
  }

  private kill(c: childProcess.ChildProcess): void {
    try {
      c.kill();
    } catch {
      // already gone
    }
  }

  private onStdout(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const raw = this.buf.slice(0, nl).replace(/\r$/, "").trim();
      this.buf = this.buf.slice(nl + 1);
      if (!raw) continue;
      let m: WorkerMessage;
      try {
        m = JSON.parse(raw) as WorkerMessage;
      } catch {
        this.writeLog(`[stdout, not JSON] ${raw.slice(0, 500)}\n`);
        continue;
      }
      if (!m || typeof m !== "object") continue;
      if (m.id === undefined || m.id === null) {
        if (m.event === "exit") this.announcedExit = String(m.reason ?? "exit");
        continue;
      }
      const p = this.pending.get(String(m.id));
      if (!p) continue;
      if (typeof m.event === "string") {
        // A request waiting behind another job (position > 0) is not hung: its deadline stops until the helper
        // reports it again (the first event after it starts). The running job keeps its own deadline, and an exit
        // of the helper reaches every pending request through onExit.
        if (m.event === "queued" && Number(m.position) > 0) {
          if (p.deadline) clearTimeout(p.deadline);
          p.deadline = undefined;
          p.waiting = true;
        } else if (p.waiting) {
          p.waiting = false;
          this.armDeadline(p);
        }
        try {
          p.onEvent?.(m);
        } catch {
          // a listener's failure is its own
        }
        continue;
      }
      if (typeof m.ok === "boolean") {
        this.pending.delete(p.id);
        if (p.timer) clearTimeout(p.timer);
        if (p.deadline) clearTimeout(p.deadline);
        p.resolve(m);
      }
    }
  }

  private onStderr(chunk: string): void {
    this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL);
    this.writeLog(chunk);
  }

  /** A child that never ran: its requests fail at once. */
  private onDead(child: childProcess.ChildProcess): void {
    live.delete(child);
    if (this.child !== child) return;
    this.endCrossUse?.();
    this.endCrossUse = null;
    liveWorkers.delete(this);
    this.child = null;
    this.probe = null;
    for (const p of [...this.pending.values()]) {
      this.pending.delete(p.id);
      if (p.timer) clearTimeout(p.timer);
      if (p.deadline) clearTimeout(p.deadline);
      p.reject(new SegmentWorkerError("spawn_failed", `The segmentation helper could not be started with ${this.python}.`));
    }
  }

  private onExit(child: childProcess.ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    live.delete(child);
    if (this.child !== child) return;
    this.endCrossUse?.();
    this.endCrossUse = null;
    liveWorkers.delete(this);
    this.child = null;
    this.probe = null;
    const announced = this.announcedExit;
    const why = announced ? `exited (${announced})` : `exited with ${signal ?? `code ${code}`}`;
    // A helper this side stopped (stop(), or halt() at the panel's shutdown or reload) is not a crash: info, not warn.
    this.o.log?.(announced || this.stopping ? "info" : "warn", `segment helper ${this.stopping && !announced ? `stopped (${signal ?? `code ${code}`})` : why}`);
    const left = [...this.pending.values()];
    if (!left.length) return;
    // An announced exit (idle, end of input) raced a request: send it again without counting it. A crash sends
    // each request again once; a second crash, or a stop, fails it. The start's ping is never sent again: a helper
    // that exits before answering it cannot run with this Python (and sending it again would wait on itself).
    for (const p of left) {
      this.pending.delete(p.id);
      if (p.timer) clearTimeout(p.timer);
      if (p.deadline) clearTimeout(p.deadline);
      if (p.ping) {
        p.reject(
          this.stopping
            ? new SegmentWorkerError("stopped", "The segmentation helper was stopped.")
            : new SegmentWorkerError("runtime_broken", `The segmentation helper ${why} before answering its first ping: ${this.python} cannot run it.${this.tailNote()}`)
        );
        continue;
      }
      const again = !this.stopping && !p.cancelled && (announced ? true : !p.retried);
      if (!again) {
        const err = this.stopping
          ? new SegmentWorkerError("stopped", "The segmentation helper was stopped.")
          : new SegmentWorkerError("worker_crashed", `The segmentation helper ${why}${p.retried ? " again after a restart" : ""}.${this.tailNote()}`);
        if (p.cancelled && !this.stopping) p.resolve({ id: p.id, ok: false, error: "cancelled", message: "cancelled (the helper exited)" });
        else p.reject(err);
        continue;
      }
      if (!announced) p.retried = true;
      // Until the new helper answers, the request waits here, where cancel() still finds it.
      this.resending.set(p.id, p);
      this.start()
        .then(() => {
          this.resending.delete(p.id);
          if (p.cancelled) p.resolve({ id: p.id, ok: false, error: "cancelled", message: "cancelled while the helper restarted" });
          else if (this.stopping) p.reject(new SegmentWorkerError("stopped", "The segmentation helper was stopped."));
          else {
            this.pending.set(p.id, p);
            p.waiting = false;
            this.send(p.line);
            this.armDeadline(p);
          }
        })
        .catch((err: Error) => {
          this.resending.delete(p.id);
          p.reject(err);
        });
    }
  }

  private tailNote(): string {
    const t = this.stderrTail.trim().split(/\r?\n/).slice(-6).join(" | ").slice(-800);
    return t ? ` Its last output: ${t}` : "";
  }

  private writeLog(text: string): void {
    const file = this.o.logPath === undefined ? workerLogPath(this.root) : this.o.logPath;
    if (!file) return;
    try {
      if (this.logBytes < 0) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        try {
          this.logBytes = fs.statSync(file).size;
        } catch {
          this.logBytes = 0;
        }
      }
      const max = this.o.logMaxBytes ?? LOG_MAX_BYTES;
      if (this.logBytes + text.length > max && this.logBytes > 0) {
        fs.renameSync(file, `${file}.1`);
        this.logBytes = 0;
      }
      fs.appendFileSync(file, text);
      this.logBytes += Buffer.byteLength(text);
    } catch {
      // the log is for people; a failure to write it must not stop the work
    }
  }
}
