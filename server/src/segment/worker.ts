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
 * - Liveness: a ping on start, answered within 120 s (a cold CUDA start took 31 s). A worker that exits with requests
 *   in flight is restarted once and they are sent again; a second exit fails them (worker_crashed) with the end of
 *   its stderr. An exit it announced (idle, quit, end of input) does not count as a crash.
 * - Logs: stderr goes to logs/worker.log (rotated at 5 MB); the last few KB are kept for error messages.
 * - The process is killed when the panel's Node exits; its stdin closing makes it exit by itself too.
 */

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { helperSpawnEnv, workerLogPath } from "./paths.js";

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
  hf_home?: string;
  torch?: string;
  transformers?: string;
  python?: string;
}

export class SegmentWorkerError extends Error {
  constructor(
    readonly code: "spawn_failed" | "start_timeout" | "runtime_broken" | "worker_crashed" | "stopped",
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
  spawn?: SpawnLike;
  /** The helper exits after this long with nothing to do. Default 600. */
  idleSeconds?: number;
  /** The first ping must be answered within this. Default 120 s. */
  startTimeoutMs?: number;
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
}

const STDERR_TAIL = 4000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** Every live helper, killed when this Node exits. */
const live = new Set<childProcess.ChildProcess>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const c of live) {
      try {
        c.kill();
      } catch {
        // already gone
      }
    }
  });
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
  private seq = 0;
  private buf = "";
  private stderrTail = "";
  private announcedExit: string | null = null;
  private stopping = false;
  private logBytes = -1;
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

  /** A running, answering helper: spawned and pinged when needed. Rejects with SegmentWorkerError. */
  start(): Promise<ProbeInfo> {
    if (this.running && this.probe && !this.starting) return Promise.resolve(this.probe);
    if (this.starting) return this.starting;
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
  async request(cmd: string, payload: Record<string, unknown> = {}, onEvent?: (m: WorkerMessage) => void, onSent?: (requestId: string) => void): Promise<WorkerMessage> {
    await this.start();
    const id = `w${++this.seq}`;
    return new Promise<WorkerMessage>((resolve, reject) => {
      const line = JSON.stringify({ ...payload, id, cmd });
      const p: Pending = { id, line, onEvent, resolve, reject, retried: false, cancelled: false };
      this.pending.set(id, p);
      this.send(line);
      onSent?.(id);
    });
  }

  /** Runs a segment job: resolves with its final line. `onSent` gets the request id (what `cancel` takes). */
  segment(job: Record<string, unknown>, onEvent?: (m: WorkerMessage) => void, onSent?: (requestId: string) => void): Promise<WorkerMessage> {
    return this.request("segment", job, onEvent, onSent);
  }

  /** Asks the helper to stop a request (it answers it with error "cancelled" at its next frame). False when it is not ours. */
  cancel(requestId: string): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    p.cancelled = true;
    if (this.running) this.send(JSON.stringify({ id: `c${++this.seq}`, cmd: "cancel", target: requestId }));
    return true;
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

  private async launch(): Promise<ProbeInfo> {
    const spawnFn = this.o.spawn ?? childProcess.spawn;
    const args = [...(this.o.pythonArgs ?? ["-I"]), this.helper, "serve", "--idle", String(this.o.idleSeconds ?? 600)];
    const env = helperSpawnEnv(this.o.baseEnv ?? process.env, this.root, this.o.env ?? {});
    this.announcedExit = null;
    this.buf = "";
    let cwd: string | undefined;
    try {
      fs.mkdirSync(this.root, { recursive: true });
      cwd = this.root;
    } catch {
      cwd = undefined;
    }
    let child: childProcess.ChildProcess;
    try {
      child = spawnFn(this.python, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env, cwd });
    } catch (err) {
      throw new SegmentWorkerError("spawn_failed", `The segmentation helper could not be started with ${this.python}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.child = child;
    this.starts++;
    live.add(child);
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
      const p: Pending = { id, line: JSON.stringify({ id, cmd: "ping" }), resolve, reject, retried: true, cancelled: false };
      p.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SegmentWorkerError("start_timeout", `The segmentation helper did not answer within ${Math.round((this.o.startTimeoutMs ?? 120000) / 1000)} s.${this.tailNote()}`));
        this.kill(child);
      }, this.o.startTimeoutMs ?? 120000);
      this.pending.set(id, p);
      this.send(p.line);
    });
    const reply = (await Promise.race([ping, spawnError])) as ProbeInfo;
    if (reply.ok !== true) {
      this.kill(child);
      throw new SegmentWorkerError("runtime_broken", `${reply.message ?? "The helper's Python cannot run it"}${reply.error ? ` (${reply.error})` : ""}.`);
    }
    this.probe = reply;
    return reply;
  }

  private send(line: string): void {
    const c = this.child;
    if (!c || !c.stdin || c.stdin.destroyed) return;
    try {
      c.stdin.write(`${line}\n`);
    } catch {
      // the exit handler takes it from here
    }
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
    this.child = null;
    this.probe = null;
    for (const p of [...this.pending.values()]) {
      this.pending.delete(p.id);
      if (p.timer) clearTimeout(p.timer);
      p.reject(new SegmentWorkerError("spawn_failed", `The segmentation helper could not be started with ${this.python}.`));
    }
  }

  private onExit(child: childProcess.ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    live.delete(child);
    if (this.child !== child) return;
    this.child = null;
    this.probe = null;
    const announced = this.announcedExit;
    const why = announced ? `exited (${announced})` : `exited with ${signal ?? `code ${code}`}`;
    this.o.log?.(announced ? "info" : "warn", `segment helper ${why}`);
    const left = [...this.pending.values()];
    if (!left.length) return;
    // An announced exit (idle, end of input) raced a request: send it again without counting it. A crash sends
    // each request again once; a second crash, or a stop, fails it.
    for (const p of left) {
      this.pending.delete(p.id);
      if (p.timer) clearTimeout(p.timer);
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
      this.start()
        .then(() => {
          this.pending.set(p.id, p);
          this.send(p.line);
        })
        .catch((err: Error) => p.reject(err));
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
