/**
 * server/src/segment/ck-run.ts
 *
 * CorridorKey (panel/tools/corridorkey/chroma_key.py) seen from the server. A key run is a background job: one
 * process per shot, started when the GPU queue gives it a card, pinned to that card, ended by its own answer or by a
 * cancel that kills the whole process tree. The installer runs the helper's `probe` and `selftest` through the
 * one-shot helpers at the end of this file.
 *
 * - Spawn: the venv's absolute Python, `-I -u`, the helper's absolute path, no shell, windowsHide, never PATH. The
 *   environment is install.ts baseEnv (system variables and proxy settings only; TEMP inside the root) plus the
 *   helper's own: offline Hugging Face, HF_HOME inside ck/, TORCH_HOME and CUDA_CACHE_PATH inside the root, no user
 *   site, and the card's UUID in CUDA_VISIBLE_DEVICES with CUDA_DEVICE_ORDER=PCI_BUS_ID (paths.ts gpuPinEnv). The
 *   person's own CUDA_VISIBLE_DEVICES is not passed on: the queue chose the card by nvidia-smi's list.
 * - Protocol: JSON lines on stdout. Events (phase, progress) go to onEvent; the last line carrying `ok` is the answer.
 *   A process that ends without an answer fails the job with the end of its stderr, which also goes to
 *   `<root>/logs/ck-<job>.log` (rotated at 3 MB, so a long run cannot fill the disk).
 * - Cancel: queued, the job just leaves the line; running, the process tree is killed (install.ts killTree: taskkill
 *   /T /F on Windows, the process group elsewhere), the helper's scratch folders inside --temp are deleted, and the card
 *   goes back to the queue. The output folder is the caller's: a cancelled run leaves its partial frames there.
 * - The panel's shutdown kills a running helper at once (worker.ts onSegmentShutdown).
 */

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { locateToolScript } from "../tools/ext/dialogs.js";
import { baseEnv, defaultDeps, killTree, killTreeSync, rootLayout, runProgram, type CancelSignal, type InstallDeps } from "./install.js";
import type { GpuLease, GpuQueue, GpuTicket } from "./gpu-queue.js";
import { gpuPinEnv, helperDirs, logsDir } from "./paths.js";
import { onSegmentShutdown } from "./worker.js";

/** The helper, under panel/tools (locateToolScript takes the sub-path). */
export const CK_SCRIPT = path.join("corridorkey", "chroma_key.py");

/** The folders the helper makes inside --temp, and so the ones a killed run leaves behind there. */
export const CK_TEMP_PARTS = ["hint", "up", "up-out"] as const;

const STDERR_TAIL = 4000;
const LOG_MAX_BYTES = 3 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 300_000;
const SELFTEST_TIMEOUT_MS = 20 * 60_000;

const pathFor = (platform: NodeJS.Platform): path.PlatformPath => (platform === "win32" ? path.win32 : path.posix);

// ---------- the runtime ----------

export type CkMissing = "python" | "script" | "code" | "models";

export interface CkRuntimeOk {
  ok: true;
  python: string;
  script: string;
  /** `<root>/ck` */
  ck: string;
  root: string;
  /** The arguments before the script: ["-I", "-u"]. */
  pythonArgs: string[];
}

export interface CkRuntimeMissing {
  ok: false;
  missing: CkMissing[];
  python: string;
  script: string | null;
  ck: string;
  root: string;
  message: string;
}

export type CkRuntime = CkRuntimeOk | CkRuntimeMissing;

export interface CkRuntimeOptions {
  /** The helper script; default locateToolScript(CK_SCRIPT). Tests pass their own (or null for "not found"). */
  script?: string | null;
  exists?: (p: string) => boolean;
}

/** `<root>/ck`'s venv Python, whether or not it exists. */
export function ckPython(root: string, platform: NodeJS.Platform = process.platform): string {
  const p = pathFor(platform);
  return platform === "win32" ? p.join(root, "ck", "venv", "Scripts", "python.exe") : p.join(root, "ck", "venv", "bin", "python");
}

/**
 * What it takes to run the helper: the venv's Python, the script, and the code and model folders of the install. `ok`
 * when all are there; otherwise what is missing (the install's state.json is the caller's business: ckRuntime looks
 * at the files, which is what a run needs).
 */
export function ckRuntime(root: string, platform: NodeJS.Platform = process.platform, o: CkRuntimeOptions = {}): CkRuntime {
  const exists = o.exists ?? fs.existsSync;
  const p = pathFor(platform);
  const ck = p.join(root, "ck");
  const python = ckPython(root, platform);
  const script = o.script !== undefined ? o.script : locateToolScript(CK_SCRIPT);
  const missing: CkMissing[] = [];
  if (!exists(python)) missing.push("python");
  if (!script || !exists(script)) missing.push("script");
  if (!exists(p.join(ck, "code", "corridorkey"))) missing.push("code");
  if (!exists(p.join(ck, "models"))) missing.push("models");
  if (missing.length === 0) return { ok: true, python, script: script as string, ck, root, pythonArgs: ["-I", "-u"] };
  const names: Record<CkMissing, string> = { python: "its Python", script: "the helper script", code: "its code", models: "its model files" };
  return { ok: false, missing, python, script, ck, root, message: `CorridorKey is not installed in ${root}: ${missing.map((m) => names[m]).join(", ")} ${missing.length === 1 ? "is" : "are"} missing.` };
}

// ---------- the environment ----------

/**
 * The helper's environment: a clean base, the offline and cache variables, the card. `gpuUuid` null starts it
 * unpinned (tests, or a machine whose nvidia-smi lists no UUIDs).
 */
export function ckEnv(root: string, gpuUuid: string | null, deps: InstallDeps): Record<string, string> {
  const layout = rootLayout(root, deps.platform);
  const dirs = helperDirs(root, deps.platform);
  const p = pathFor(deps.platform);
  return {
    ...baseEnv(deps, layout),
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    HF_HOME: p.join(root, "ck", "hf"),
    TORCH_HOME: dirs.torchHome,
    CUDA_CACHE_PATH: dirs.cudaCache,
    PYTHONNOUSERSITE: "1",
    PYTHONIOENCODING: "utf-8",
    ...gpuPinEnv(gpuUuid, {}, deps.platform),
  };
}

function withDeps(partial?: Partial<InstallDeps>): InstallDeps {
  const d: InstallDeps = { ...defaultDeps(), ...(partial ?? {}) };
  if (partial?.spawn && !partial.spawnSync) d.spawnSync = undefined;
  return d;
}

// ---------- the job ----------

export type CkFormat = "exr" | "png16";
export type CkOutputKind = "cutout" | "matte";

export interface CkKeyRequest {
  /** The segmentation folder (segRoot): the install is `<root>/ck`, logs go to `<root>/logs`. */
  root: string;
  jobId: string;
  /** A folder of frames (exr, png or jpg). */
  input: string;
  /** The helper writes `<output>/cutout` and `<output>/matte` here. */
  output: string;
  format: CkFormat;
  /** The input frames are scene-linear. */
  linear?: boolean;
  /** Default both. */
  outputs?: CkOutputKind[];
  /** 0..1, default 0.5. */
  despill?: number;
  hintFirst?: string | null;
  hintDir?: string | null;
  hintQuality?: number;
  fps?: number;
  /** Scratch folder; the helper deletes what it made there, and a cancel deletes what a killed helper left. */
  temp: string;
  reserveGb?: number;
  overshoot?: number;
  lowVram?: "auto" | "on" | "off";
  review?: string | null;
  stats?: string | null;
  name?: string | null;
  /** A card's UUID or part of its name: this job runs on that card or waits for it. */
  prefer?: string | null;
  /** Kill the helper when it has not finished after this long (default none: a long shot takes long). */
  timeoutMs?: number;
}

/** One output sequence the helper wrote. */
export interface CkOutput {
  dir: string;
  first: number;
  count: number;
  ext: string;
  /** printf-style, `<name>_cutout_%05d.exr`. */
  pattern: string;
}

export type CkErrorCode =
  | "bad_input"
  | "cuda_missing"
  | "gpu_too_old"
  | "weights_missing"
  | "import_failed"
  | "out_of_memory"
  | "cancelled"
  | "failed"
  // from the runner and the queue
  | "runtime_missing"
  | "no_gpu"
  | "gpu_not_found"
  | "spawn_failed"
  | "timeout";

export interface CkGpu {
  uuid: string;
  name: string;
}

export interface CkKeyOk {
  ok: true;
  name: string;
  format: CkFormat;
  frames: number;
  width: number;
  height: number;
  outputs: Partial<Record<CkOutputKind, CkOutput>>;
  chunk: number;
  stride: number;
  low_vram: boolean;
  budget_gb: number;
  estimate_gb: number;
  vram_peak_gb: number;
  load_seconds: number;
  seconds: number;
  review_path: string | null;
  stats_path: string | null;
  device: string;
  notes: string[];
  /** The card the queue gave the job. */
  gpu: CkGpu | null;
}

export interface CkKeyFailed {
  ok: false;
  error: CkErrorCode;
  message: string;
  gpu: CkGpu | null;
}

export type CkKeyResult = CkKeyOk | CkKeyFailed;

/** What onEvent hears: the job's place in line, its card, then the helper's phase and progress events. */
export type CkEvent =
  | { event: "queued"; position: number }
  | { event: "gpu"; uuid: string; name: string }
  | { event: "phase"; phase: string }
  | { event: "progress"; phase: string; done: number; total: number };

export interface CkRunOptions {
  queue: GpuQueue;
  onEvent?: (e: CkEvent) => void;
  deps?: Partial<InstallDeps>;
  /** The service log. */
  log?: (level: string, msg: string) => void;
  /** Replaces ckRuntime(req.root) (tests run a .mjs helper with Node). */
  runtime?: CkRuntimeOk;
  /** Added to the helper's environment (tests: FAKE_CK_*). */
  env?: Record<string, string>;
  /** Null: no log file. Default `<root>/logs/ck-<job>.log`. */
  logPath?: string | null;
  logMaxBytes?: number;
  /** How long a killed process may take to report its exit before the job is settled anyway. Default 5 s. */
  killGraceMs?: number;
}

export interface CkJob {
  promise: Promise<CkKeyResult>;
  /** Leaves the line, or kills the run. The promise then resolves with error "cancelled". */
  cancel(): void;
  /** The card, once the queue gave one. */
  gpu(): CkGpu | null;
  /** 0 running (or over), 1 next in line, and so on. */
  position(): number;
}

/** The helper's command line for a key run. */
export function ckKeyArgs(ck: string, req: CkKeyRequest): string[] {
  const a = ["key", "--ck", ck, "--input", req.input, "--output", req.output, "--format", req.format, "--temp", req.temp];
  if (req.linear) a.push("--linear");
  a.push("--outputs", (req.outputs?.length ? req.outputs : ["cutout", "matte"]).join(","));
  if (req.despill !== undefined) a.push("--despill", String(req.despill));
  if (req.hintFirst) a.push("--hint-first", req.hintFirst);
  if (req.hintDir) a.push("--hint-dir", req.hintDir);
  if (req.hintQuality !== undefined) a.push("--hint-quality", String(req.hintQuality));
  if (req.fps !== undefined) a.push("--fps", String(req.fps));
  if (req.reserveGb !== undefined) a.push("--reserve-gb", String(req.reserveGb));
  if (req.overshoot !== undefined) a.push("--overshoot", String(req.overshoot));
  if (req.lowVram) a.push("--low-vram", req.lowVram);
  if (req.review) a.push("--review", req.review);
  if (req.stats) a.push("--stats", req.stats);
  if (req.name) a.push("--name", req.name);
  return a;
}

interface Answer {
  ok?: boolean;
  error?: string;
  message?: string;
  event?: string;
  [k: string]: unknown;
}

/** A stderr log with a size limit: the file is rotated to `.1` past `max`, and the end is kept for error messages. */
class StderrLog {
  private bytes = -1;
  tail = "";
  constructor(
    private readonly file: string | null,
    private readonly max: number
  ) {}

  write(text: string): void {
    this.tail = (this.tail + text).slice(-STDERR_TAIL);
    if (!this.file) return;
    try {
      if (this.bytes < 0) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        try {
          this.bytes = fs.statSync(this.file).size;
        } catch {
          this.bytes = 0;
        }
      }
      if (this.bytes + text.length > this.max && this.bytes > 0) {
        fs.renameSync(this.file, `${this.file}.1`);
        this.bytes = 0;
      }
      fs.appendFileSync(this.file, text);
      this.bytes += Buffer.byteLength(text);
    } catch {
      // the log is for people; failing to write it must not stop the job
    }
  }

  /** The last few lines, for a message, and where the whole log is (KEYING.md says a `failed` answer names it). */
  note(): string {
    const t = this.tail.trim().split(/\r?\n/).slice(-6).join(" | ").slice(-800);
    if (!t) return "";
    return ` Its last output: ${t}${this.file && this.bytes > 0 ? ` The full log is ${this.file}.` : ""}`;
  }
}

/** Maps the helper's final line to a typed result. */
export function mapAnswer(a: Answer, gpu: CkGpu | null): CkKeyResult {
  if (a.ok === true) {
    const num = (k: string): number => (typeof a[k] === "number" ? (a[k] as number) : 0);
    return {
      ok: true,
      name: String(a.name ?? ""),
      format: a.format === "exr" ? "exr" : "png16",
      frames: num("frames"),
      width: num("width"),
      height: num("height"),
      outputs: (a.outputs && typeof a.outputs === "object" ? a.outputs : {}) as Partial<Record<CkOutputKind, CkOutput>>,
      chunk: num("chunk"),
      stride: num("stride"),
      low_vram: a.low_vram === true,
      budget_gb: num("budget_gb"),
      estimate_gb: num("estimate_gb"),
      vram_peak_gb: num("vram_peak_gb"),
      load_seconds: num("load_seconds"),
      seconds: num("seconds"),
      review_path: typeof a.review_path === "string" ? a.review_path : null,
      stats_path: typeof a.stats_path === "string" ? a.stats_path : null,
      device: String(a.device ?? ""),
      notes: Array.isArray(a.notes) ? a.notes.map(String) : [],
      gpu,
    };
  }
  return { ok: false, error: (typeof a.error === "string" ? a.error : "failed") as CkErrorCode, message: String(a.message ?? "CorridorKey failed."), gpu };
}

/** Deletes the helper's scratch folders in `temp` (what a killed helper could not delete itself). */
function sweepTemp(temp: string): void {
  for (const part of CK_TEMP_PARTS) {
    try {
      fs.rmSync(path.join(temp, part), { recursive: true, force: true });
    } catch {
      // the next job's temp is its own
    }
  }
}

/**
 * Starts a key run: waits for a card, spawns the helper on it, resolves with its answer. Never rejects: every failure is
 * a CkKeyFailed (the queue's no_gpu and gpu_not_found, spawn_failed, a process that ended with no answer as `failed`).
 */
export function startCkKey(req: CkKeyRequest, o: CkRunOptions): CkJob {
  const deps = withDeps(o.deps);
  const runtime = o.runtime ?? ckRuntime(req.root, deps.platform);
  let ticket: GpuTicket | null = null;
  let lease: GpuLease | null = null;
  let child: childProcess.ChildProcess | null = null;
  let cancelled = false;
  let finished = false;
  let killing: Promise<void> | null = null;
  /** Ends the job as cancelled once the helper's tree is killed, even if its `close` never fires. Set when the child is running. */
  let settleCancelled: (() => void) | null = null;
  const emit = (e: CkEvent): void => {
    try {
      o.onEvent?.(e);
    } catch {
      // a listener's failure is its own
    }
  };
  const gpu = (): CkGpu | null => (lease ? { uuid: lease.uuid, name: lease.name } : null);
  const fail = (error: CkErrorCode, message: string): CkKeyFailed => ({ ok: false, error, message, gpu: gpu() });

  const promise = (async (): Promise<CkKeyResult> => {
    if (!runtime.ok) return fail("runtime_missing", runtime.message);
    ticket = o.queue.request(req.jobId, { prefer: req.prefer ?? null });
    // Where it stands once the queue has looked at the cards (a free card makes it 0 at once).
    const place = await ticket.placed;
    if (place !== null && place > 0) emit({ event: "queued", position: place });
    try {
      lease = await ticket.promise;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (cancelled || code === "cancelled") return fail("cancelled", "The key job was cancelled before it started.");
      if (code === "no_gpu" || code === "gpu_not_found") return fail(code, (e as Error).message);
      return fail("failed", e instanceof Error ? e.message : String(e));
    }
    emit({ event: "gpu", uuid: lease.uuid, name: lease.name });
    // cancel() during the instant between the lease and here
    if (cancelled) {
      lease.release();
      return fail("cancelled", "The key job was cancelled before it started.");
    }

    const log = new StderrLog(o.logPath === undefined ? path.join(logsDir(req.root), `ck-${req.jobId}.log`) : o.logPath, o.logMaxBytes ?? LOG_MAX_BYTES);
    const env = { ...ckEnv(req.root, lease.uuid, deps), ...(o.env ?? {}) };
    const args = [...runtime.pythonArgs, runtime.script, ...ckKeyArgs(runtime.ck, req)];
    try {
      fs.mkdirSync(req.temp, { recursive: true });
      fs.mkdirSync(env.TEMP ?? env.TMPDIR ?? req.temp, { recursive: true });
    } catch {
      // the helper reports an unusable folder itself
    }
    return new Promise<CkKeyResult>((resolve) => {
      let answer: Answer | null = null;
      let buf = "";
      let settled = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      settleCancelled = () => {
        if (!settled) settle(fail("cancelled", "The key job was cancelled."));
      };
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let unhook: () => void = () => undefined;
      const settle = (r: CkKeyResult): void => {
        if (settled) return;
        settled = true;
        finished = true;
        if (timer) clearTimeout(timer);
        unhook();
        // After a kill, a hard kill's leftovers; after a clean end the helper has done it.
        if (cancelled || !r.ok) sweepTemp(req.temp);
        const l = lease;
        const g = gpu();
        resolve(r.ok ? r : { ...r, gpu: r.gpu ?? g });
        l?.release();
      };
      const onLine = (raw: string): void => {
        const line = raw.replace(/\r$/, "").trim();
        if (!line) return;
        let m: Answer;
        try {
          m = JSON.parse(line) as Answer;
        } catch {
          log.write(`[stdout, not JSON] ${line.slice(0, 500)}\n`);
          return;
        }
        if (!m || typeof m !== "object") return;
        if (m.event === "phase" && typeof m.phase === "string") emit({ event: "phase", phase: m.phase });
        else if (m.event === "progress" && typeof m.phase === "string") emit({ event: "progress", phase: m.phase, done: Number(m.done ?? 0), total: Number(m.total ?? 0) });
        else if (typeof m.ok === "boolean") answer = m;
      };

      try {
        child = deps.spawn(runtime.python, args, {
          cwd: req.root,
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          // POSIX: its own process group, so that killTree reaches everything it starts.
          detached: deps.platform !== "win32",
        });
      } catch (e) {
        settle(fail("spawn_failed", `CorridorKey could not be started with ${runtime.python}: ${e instanceof Error ? e.message : String(e)}`));
        return;
      }
      const c = child;
      o.log?.("info", `ck key ${req.jobId} started on ${lease?.name ?? "?"} (pid ${c.pid ?? "?"})`);
      unhook = onSegmentShutdown(() => {
        if (typeof c.pid === "number") killTreeSync(c.pid, deps);
      });
      c.stdout?.on("data", (chunk: Buffer | string) => {
        buf += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          onLine(raw);
        }
      });
      c.stderr?.on("data", (chunk: Buffer | string) => log.write(typeof chunk === "string" ? chunk : stderrDecoder.write(chunk)));
      c.once("error", (err) => settle(fail("spawn_failed", `CorridorKey could not be started with ${runtime.python}: ${err.message}`)));
      c.once("close", (code, signal) => {
        if (buf.trim()) onLine(buf);
        buf = "";
        const a = answer as Answer | null;
        if (cancelled) {
          settle(fail("cancelled", "The key job was cancelled."));
        } else if (timedOut) {
          settle(fail("timeout", `CorridorKey did not finish within ${Math.round((req.timeoutMs ?? 0) / 60000)} min and was stopped.${log.note()}`));
        } else if (a) {
          settle(mapAnswer(a, gpu()));
        } else {
          settle(fail("failed", `CorridorKey stopped without an answer (${signal ?? `exit code ${code}`}).${log.note()}`));
        }
      });
      if (req.timeoutMs && req.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          o.log?.("warn", `ck key ${req.jobId} timed out after ${req.timeoutMs} ms: killing it`);
          killing = killTree(c, deps, o.killGraceMs ?? 5000);
          void killing.then(() => settle(fail("timeout", `CorridorKey did not finish within ${Math.round((req.timeoutMs ?? 0) / 60000)} min and was stopped.${log.note()}`)));
        }, req.timeoutMs);
      }
    });
  })();

  return {
    promise,
    cancel: () => {
      if (cancelled || finished) return;
      cancelled = true;
      if (child && child.exitCode === null && child.signalCode === null) {
        killing = killTree(child, deps, o.killGraceMs ?? 5000);
        // Like the timeout: if `close` never comes (a grandchild holds the pipes), the job must still end and give the card back.
        void killing.then(() => settleCancelled?.());
      } else if (!child) {
        ticket?.cancel();
      }
    },
    gpu,
    position: () => {
      if (finished) return 0;
      const p = ticket?.position();
      return p === null || p === undefined ? 0 : p;
    },
  };
}

// ---------- one-shot calls for the installer and the Move ----------

export type CkOneShot = { ok: true; [k: string]: unknown } | { ok: false; error: string; message: string; [k: string]: unknown };

export interface CkOneShotOptions {
  deps?: Partial<InstallDeps>;
  timeoutMs?: number;
  cancel?: CancelSignal;
  /** Replaces ckRuntime(root) (tests). */
  runtime?: CkRuntimeOk;
  /** Added to the environment (tests). */
  env?: Record<string, string>;
  onEvent?: (e: CkEvent) => void;
  /** Lines of the helper's stderr, as they come (the installer logs them). */
  onStderr?: (line: string) => void;
}

/** The last stdout line that is a JSON object with `ok`; events go to onEvent. */
export function lastAnswer(lines: string[], onEvent?: (e: CkEvent) => void): Answer | null {
  let found: Answer | null = null;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t.startsWith("{")) continue;
    try {
      const m = JSON.parse(t) as Answer;
      if (m && typeof m === "object") {
        if (m.event === "phase" && typeof m.phase === "string") onEvent?.({ event: "phase", phase: m.phase });
        else if (m.event === "progress" && typeof m.phase === "string") onEvent?.({ event: "progress", phase: m.phase, done: Number(m.done ?? 0), total: Number(m.total ?? 0) });
        else if (typeof m.ok === "boolean") found = m;
      }
    } catch {
      // a line of something else
    }
  }
  return found;
}

async function oneShot(root: string, command: string[], gpuUuid: string | null, defaultTimeout: number, o: CkOneShotOptions): Promise<CkOneShot> {
  const deps = withDeps(o.deps);
  const runtime = o.runtime ?? ckRuntime(root, deps.platform);
  if (!runtime.ok) return { ok: false, error: "runtime_missing", message: runtime.message, missing: runtime.missing };
  const env = { ...ckEnv(root, gpuUuid, deps), ...(o.env ?? {}) };
  try {
    fs.mkdirSync(env.TEMP ?? env.TMPDIR ?? root, { recursive: true });
  } catch {
    // the helper reports it
  }
  let r;
  try {
    r = await runProgram(deps, runtime.python, [...runtime.pythonArgs, runtime.script, command[0], "--ck", runtime.ck, ...command.slice(1)], {
      env,
      cwd: root,
      timeoutMs: o.timeoutMs ?? defaultTimeout,
      cancel: o.cancel,
      keepLines: 400,
      onLine: (line, stream) => {
        if (stream === "stderr") o.onStderr?.(line);
      },
    });
  } catch (e) {
    return { ok: false, error: "spawn_failed", message: `CorridorKey could not be started with ${runtime.python}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const a = lastAnswer(r.stdout, o.onEvent);
  if (r.cancelled) return { ok: false, error: "cancelled", message: "cancelled" };
  if (r.timedOut) return { ok: false, error: "timeout", message: `CorridorKey's ${command[0]} did not finish within ${Math.round((o.timeoutMs ?? defaultTimeout) / 1000)} s and was stopped.` };
  if (a) return (a.ok === true ? a : { ...a, ok: false, error: String(a.error ?? "failed"), message: String(a.message ?? "failed") }) as CkOneShot;
  const tail = r.stderr.slice(-6).join(" | ").slice(-800);
  return { ok: false, error: "failed", message: `CorridorKey's ${command[0]} stopped without an answer (${r.signal ?? `exit code ${r.code}`}).${tail ? ` Its last output: ${tail}` : ""}` };
}

/** `probe`: python, torch, the card, the model files present. Loads no model. */
export function runCkProbe(root: string, o: CkOneShotOptions & { gpuUuid?: string | null } = {}): Promise<CkOneShot> {
  return oneShot(root, ["probe"], o.gpuUuid ?? null, PROBE_TIMEOUT_MS, o);
}

/** `selftest` on one card (pinned by its UUID): keys a synthetic clip and checks the matte. */
export function runCkSelftest(root: string, gpuUuid: string | null, o: CkOneShotOptions & { secondsLimit?: number; reserveGb?: number } = {}): Promise<CkOneShot> {
  const cmd = ["selftest"];
  if (o.secondsLimit !== undefined) cmd.push("--seconds-limit", String(o.secondsLimit));
  if (o.reserveGb !== undefined) cmd.push("--reserve-gb", String(o.reserveGb));
  return oneShot(root, cmd, gpuUuid, SELFTEST_TIMEOUT_MS, o);
}
