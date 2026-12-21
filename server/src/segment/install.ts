/**
 * server/src/segment/install.ts
 *
 * The consent-gated installer of the local segmentation runtime (phase 2 of ML segmentation; ae_segment_setup
 * wires it to a tool). Everything it downloads is pinned in manifest.ts and checked; everything it writes is inside
 * one folder, the root (<data dir>/seg unless the segment root setting says otherwise):
 *
 *   uv/uv(.exe)   uv, downloaded with Node https and checked against the release's sha256, unpacked by the system tar
 *   py/           Python 3.12.16 (`uv python install --no-bin --no-registry`: no registry key, no ~/.local/bin link)
 *   venv/         the venv (`uv venv`), packages from the platform's lock file (`uv pip install --require-hashes`)
 *   cache/        uv's cache: same drive as the venv, so the venv's files are hardlinks into it; pruned at the end
 *   hf/           HF_HOME: the SAM 2.1 weights at the pinned commit, each file's size and hash checked here
 *   torch/, cuda/ TORCH_HOME and CUDA_CACHE_PATH while the helper runs (as the worker sets them)
 *   tmp/          TEMP/TMPDIR (and HOME on macOS and Linux) of every program it runs; deleted at the end
 *   logs/install.log, state.json, .chroma-seg (marks the folder as made by this installer)
 *
 * uv runs with an environment built from scratch: its folders (cache, Pythons, bin, tools, credentials) inside the
 * root, no config files, managed Pythons only, PATH only the system folders, and none of the caller's UV_*, PIP_*,
 * VIRTUAL_ENV or PYTHON* variables (proxy and certificate variables pass through). Every program is started by
 * absolute path; PATH is never searched.
 *
 * A cancel kills the running program's whole process tree (Windows: taskkill /T /F; macOS and Linux: its process
 * group). state.json then says "partial", and the next install starts clean: uv, py, venv and tmp go; the uv cache
 * and the weights stay, because uv checks every cached file against the lock's hashes and this module checks every
 * weight file against the manifest. Remove works only in a folder holding .chroma-seg and deletes only the entries
 * this installer and the helper create, never following a link, so nothing outside the root is touched; an entry it
 * does not know is kept and reported.
 *
 * API: planInstall (preflight and the consent summary, writes nothing), startInstall / install (the steps of
 * STEPS, one install per root), cancelInstall, killInstallsSync (the panel's shutdown: on Windows uv and Python
 * outlive Node), removeRuntime, installStatus. Every outside effect goes through InstallDeps (spawn, download, fs,
 * kill, clock, model check), so the tests need no network. The venv's Python and the helper's folders and
 * environment come from paths.ts, as the worker's do.
 * Node 17 APIs only: no fetch, no fs.statfs (free space comes from PowerShell or df), no AbortSignal.timeout.
 */

import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  CUDA12_MIN_DRIVER_MAJOR,
  CUDA_BUILDS,
  DEFAULT_MODEL,
  MODELS,
  MODEL_NAMES,
  PACKAGE_VERSIONS,
  SAM3_ACCESS_STEPS,
  SAM3_BYTES,
  SAM3_FILES,
  SAM3_LICENSE,
  SAM3_MIRROR_REPO,
  SAM3_MIRROR_REVISION,
  SAM3_PAGE_URL,
  SAM3_PANEL_STEPS,
  SAM3_REPO,
  SAM3_REVISION,
  PYTHON_VERSION,
  UV_ASSETS,
  UV_CACHE_ARCHIVE_PREFIX_CHARS,
  UV_VERSION,
  WIN_MAX_PATH_CHARS,
  estimateSizes,
  lockFor,
  platformKey,
  requiredFreeBytes,
  unsupportedReason,
  type Backend,
  type Device,
  type LockSpec,
  type ModelFile,
  type ModelName,
  type ModelSpec,
  type PlatformKey,
  type SetupModelName,
  type SizeEstimate,
} from "./manifest.js";
import { beginCrossProcessUse, otherProcessUses, rootUses } from "./activity.js";
import { GPU_UUID, gpuPinEnv, helperDirs, helperEnv, managedPython } from "./paths.js";

// ---------- types ----------

/** "code" is CorridorKey's own step (ck-install.ts: its source archives); SAM's STEPS do not have it. */
export type StepName = "preflight" | "uv" | "python" | "venv" | "packages" | "code" | "weights" | "selftest" | "prune";
export const STEPS: StepName[] = ["preflight", "uv", "python", "venv", "packages", "weights", "selftest", "prune"];

/** Share of the whole install each step stands for, in percent (packages and weights are the downloads). */
const STEP_WEIGHT: Record<StepName, number> = { preflight: 1, uv: 2, python: 3, venv: 1, packages: 60, code: 0, weights: 23, selftest: 8, prune: 2 };

export type InstallErrorCode =
  | "unsupported_platform"
  | "root_invalid"
  | "root_not_empty"
  | "root_not_ours"
  | "bad_request"
  | "helper_missing"
  | "lock_missing"
  | "lock_mismatch"
  | "disk_space"
  | "long_paths"
  | "install_running"
  | "download_failed"
  | "sha_mismatch"
  | "size_mismatch"
  | "extract_failed"
  | "uv_failed"
  | "python_failed"
  | "venv_failed"
  | "packages_failed"
  | "fetch_failed"
  | "hf_login_missing"
  | "hf_access_missing"
  | "sam3_revision_unset"
  | "sam3_device_unsupported"
  | "weights_mismatch"
  | "selftest_failed"
  // CorridorKey (ck-install.ts)
  | "no_gpu"
  | "gpu_too_old"
  | "gpu_too_small"
  | "fleet_instance"
  | "folder_moving"
  | "license_not_accepted"
  | "pins_unset"
  | "in_use"
  | "timeout"
  | "cancelled"
  | "internal";

export class InstallError extends Error {
  readonly code: InstallErrorCode;
  step: StepName | null;
  constructor(code: InstallErrorCode, message: string, step: StepName | null = null) {
    super(message);
    this.name = "InstallError";
    this.code = code;
    this.step = step;
  }
}

/** A cancel flag that also tells whoever is waiting (a download, a running program). */
export class CancelSignal {
  private flag = false;
  private readonly handlers = new Set<() => void>();
  /** The programs running under this signal now (runProgram adds and removes them): the shutdown kills them at once. */
  readonly children = new Set<childProcess.ChildProcess>();
  get cancelled(): boolean {
    return this.flag;
  }
  onCancel(fn: () => void): () => void {
    if (this.flag) {
      fn();
      return () => undefined;
    }
    this.handlers.add(fn);
    return () => this.handlers.delete(fn);
  }
  cancel(): void {
    if (this.flag) return;
    this.flag = true;
    for (const fn of Array.from(this.handlers)) {
      try {
        fn();
      } catch {
        // a handler's failure must not stop the others
      }
    }
    this.handlers.clear();
  }
}

export type SpawnLike = (command: string, args: readonly string[], options: childProcess.SpawnOptions) => childProcess.ChildProcess;
export type SpawnSyncLike = (command: string, args: readonly string[], options: childProcess.SpawnSyncOptions) => { status: number | null };

export interface DownloadRequest {
  url: string;
  /** Final path. The bytes go to `<dest>.part` and are renamed only when the sha256 matches. */
  dest: string;
  sha256: string;
  /** Expected size: a server that announces another size is refused before the body. */
  bytes?: number;
  onProgress?: (done: number, total: number | null) => void;
  cancel?: CancelSignal;
  /** Milliseconds: to connect (per request), without a byte, in all. */
  timeouts?: Partial<DownloadTimeouts>;
}

export interface DownloadTimeouts {
  connectMs: number;
  idleMs: number;
  totalMs: number;
}

export interface DownloadResult {
  bytes: number;
  sha256: string;
  /** The URL the bytes came from, after redirects. */
  url: string;
}

export type DownloadFn = (req: DownloadRequest) => Promise<DownloadResult>;

/** The filesystem calls this module makes. Defaults: node:fs. */
export interface FsOps {
  existsSync(p: string): boolean;
  mkdir(p: string): Promise<void>;
  readFile(p: string): Promise<Buffer>;
  writeFile(p: string, data: string | Buffer): Promise<void>;
  appendFile(p: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  lstat(p: string): Promise<fs.Stats>;
  /** Follows links (a weight file in huggingface_hub's cache is a link to its blob on macOS and Linux). */
  stat(p: string): Promise<fs.Stats>;
  readdir(p: string): Promise<string[]>;
  unlink(p: string): Promise<void>;
  rmdir(p: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;
  createReadStream(p: string, opts?: { highWaterMark?: number }): NodeJS.ReadableStream;
  createWriteStream(p: string): fs.WriteStream;
}

export const nodeFs: FsOps = {
  existsSync: (p) => fs.existsSync(p),
  mkdir: async (p) => {
    try {
      await fs.promises.mkdir(p, { recursive: true });
    } catch (err) {
      // On Windows a recursive mkdir of a drive's top folder (`D:\`) fails with EPERM although the folder is there
      // (Node's own behaviour; seen on PRISM on 2026-12-21 when a same-drive Move's target was D:\<name>). A folder
      // that is there is what was asked for.
      const st = await fs.promises.stat(p).catch(() => null);
      if (st?.isDirectory()) return;
      throw err;
    }
  },
  readFile: (p) => fs.promises.readFile(p),
  writeFile: (p, d) => fs.promises.writeFile(p, d),
  appendFile: (p, d) => fs.promises.appendFile(p, d),
  rename: (a, b) => fs.promises.rename(a, b),
  lstat: (p) => fs.promises.lstat(p),
  stat: (p) => fs.promises.stat(p),
  readdir: (p) => fs.promises.readdir(p),
  unlink: (p) => fs.promises.unlink(p),
  rmdir: (p) => fs.promises.rmdir(p),
  chmod: (p, m) => fs.promises.chmod(p, m),
  createReadStream: (p, opts) => fs.createReadStream(p, opts),
  createWriteStream: (p) => fs.createWriteStream(p),
};

export interface InstallDeps {
  platform: NodeJS.Platform;
  arch: string;
  /** Read only: system folders, proxy and certificate variables. Never copied whole into a child. */
  env: NodeJS.ProcessEnv;
  spawn: SpawnLike;
  /**
   * taskkill at the panel's shutdown, which cannot wait (killTreeSync). Absent when `spawn` is a stand-in without one:
   * its programs are not real processes, and a real taskkill would reach whatever has their pid.
   */
  spawnSync?: SpawnSyncLike;
  download: DownloadFn;
  fs: FsOps;
  /** POSIX process-group kill: kill(-pid, signal). */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  now: () => number;
  homedir: () => string;
  /** Checks a model's files in HF_HOME (default checkModel with this fs; sizes, and with hash the hashes). */
  checkModel: (hfHome: string, name: ModelName, hash: boolean) => Promise<ModelCheck>;
  /** Asks the helper (python -I chroma_segment.py hf_access) about the Hugging Face login and access to facebook/sam3. Tests pass a stand-in. */
  hfAccess?: (deps: InstallDeps, layout: RootLayout, helperScript: string | null) => Promise<HfAccess>;
  /** The commit of facebook/sam3 to fetch; default SAM3_REVISION (tests set one). */
  sam3Revision?: string | null;
  /** The files that commit must hold, with sizes and hashes; default SAM3_FILES for SAM3_REVISION (see sam3Pin). */
  sam3Files?: ModelFile[] | null;
  /** The public copy tried first; default SAM3_MIRROR_REPO at SAM3_MIRROR_REVISION. */
  sam3Mirror?: { repo: string; revision: string };
}

export function defaultDeps(): InstallDeps {
  return {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    spawn: childProcess.spawn as SpawnLike,
    spawnSync: childProcess.spawnSync as SpawnSyncLike,
    download: (req) => httpsDownload(req),
    fs: nodeFs,
    kill: (pid, signal) => process.kill(pid, signal),
    now: () => Date.now(),
    homedir: () => os.homedir(),
    checkModel: (hfHome, name, hash) => checkModel(hfHome, name, nodeFs, process.platform, hash),
  };
}

export function withDeps(partial?: Partial<InstallDeps>): InstallDeps {
  const d: InstallDeps = { ...defaultDeps(), ...(partial ?? {}) };
  if (!partial?.checkModel) d.checkModel = (hfHome, name, hash) => checkModel(hfHome, name, d.fs, d.platform, hash);
  if (partial?.spawn && !partial.spawnSync) d.spawnSync = undefined;
  return d;
}

export interface GpuInfo {
  name: string;
  memory_mb: number | null;
  /** "8.6"; null when this nvidia-smi cannot tell (drivers older than about 510). */
  compute_capability: string | null;
  driver: string | null;
  /** nvidia-smi's "GPU-…" UUID, which the helper is pinned to (paths.ts gpuPinEnv). Absent in state.json written before 0.12. */
  uuid?: string;
}

export interface StepTimeouts {
  probeMs: number;
  downloadConnectMs: number;
  downloadIdleMs: number;
  downloadTotalMs: number;
  extractMs: number;
  uvMs: number;
  pythonMs: number;
  venvMs: number;
  packagesMs: number;
  fetchMs: number;
  selftestMs: number;
  pruneMs: number;
  /** After a kill, how long a program has to go before the next signal (POSIX) or before giving up waiting. */
  killGraceMs: number;
}

export const DEFAULT_TIMEOUTS: StepTimeouts = {
  probeMs: 20_000,
  downloadConnectMs: 30_000,
  downloadIdleMs: 60_000,
  downloadTotalMs: 15 * 60_000,
  extractMs: 2 * 60_000,
  uvMs: 60_000,
  pythonMs: 15 * 60_000,
  venvMs: 5 * 60_000,
  // 2.6 to 4 GB of wheels on a slow line; uv's own HTTP timeouts catch a stalled transfer long before this.
  packagesMs: 3 * 60 * 60_000,
  fetchMs: 2 * 60 * 60_000,
  // Cold CUDA start took 31 s on the spike; the CPU is slower still.
  selftestMs: 20 * 60_000,
  pruneMs: 10 * 60_000,
  killGraceMs: 3_000,
};

// ---------- layout ----------

export interface RootLayout {
  root: string;
  uvDir: string;
  uvExe: string;
  pyDir: string;
  venv: string;
  venvPython: string;
  sitePackages: string;
  cacheDir: string;
  hfHome: string;
  torchHome: string;
  cudaCache: string;
  tmp: string;
  binDir: string;
  logs: string;
  log: string;
  state: string;
  marker: string;
}

/** Entries the install itself rebuilds: a clean start deletes them (cache/ and hf/ stay: both are checked by hash). */
export const INSTALL_ENTRIES = ["uv", "uv.partial", "py", "venv", "bin", "tmp", "state.json", "state.json.tmp"] as const;
/** What `remove` with scope "managed" deletes: the runtime, but not the weights, the jobs and the logs. */
export const MANAGED_ENTRIES = [...INSTALL_ENTRIES, "cache"] as const;
/**
 * Every entry this installer or the helper (worker, ae_segment) creates in the root. "ck" is CorridorKey's (ck-install.ts):
 * its code, venv, weights and state. It shares uv/, py/ and cache/ with SAM, so those are kept while ck/ exists (see
 * sharedWithCk).
 */
export const KNOWN_ENTRIES = [...MANAGED_ENTRIES, "hf", "torch", "cuda", "jobs", "logs", "ck", ".in-use", ".chroma-seg"] as const;

/** What SAM's install, Remove and status leave alone while CorridorKey (ck/) is in the root: the runtime both use. */
export const CK_SHARED_ENTRIES = ["uv", "py", "cache", "ck", ".chroma-seg", "logs"] as const;

/**
 * Hook ck-install.ts sets when it loads: whether a CorridorKey install is running in a root. A hook, not an import, so
 * install.ts and ck-install.ts do not import each other. Null while ck-install.ts is not loaded: no such install exists.
 */
let ckInstallProbe: ((root: string, platform: NodeJS.Platform) => boolean) | null = null;
export function setCkInstallProbe(fn: ((root: string, platform: NodeJS.Platform) => boolean) | null): void {
  ckInstallProbe = fn;
}
const CK_RUNNING_MESSAGE = (root: string): string => `A CorridorKey install into ${root} is running: it shares this folder's Python and package cache, so wait for it to end (or cancel it in the panel) and try again. Nothing was changed.`;

/** True when `<root>/ck` exists: CorridorKey is installed (or part-installed) in the root, and shares uv, Python and the cache with SAM. */
export function sharedWithCk(root: string, deps: Pick<InstallDeps, "fs" | "platform">): boolean {
  try {
    return deps.fs.existsSync(pathApi(deps.platform).join(root, "ck"));
  } catch {
    return false;
  }
}

/** The root's folders. The venv's Python and the helper's caches come from paths.ts, where the worker finds them. */
export function rootLayout(root: string, platform: NodeJS.Platform, overrides: { cacheDir?: string; hfHome?: string } = {}): RootLayout {
  const p = platform === "win32" ? path.win32 : path.posix;
  const venv = p.join(root, "venv");
  const helper = helperDirs(root, platform, overrides.hfHome);
  return {
    root,
    uvDir: p.join(root, "uv"),
    uvExe: p.join(root, "uv", platform === "win32" ? "uv.exe" : "uv"),
    pyDir: p.join(root, "py"),
    venv,
    venvPython: managedPython(root, platform),
    sitePackages: platform === "win32" ? p.join(venv, "Lib", "site-packages") : p.join(venv, "lib", "python3.12", "site-packages"),
    cacheDir: overrides.cacheDir ?? p.join(root, "cache"),
    hfHome: helper.hfHome,
    torchHome: helper.torchHome,
    cudaCache: helper.cudaCache,
    tmp: p.join(root, "tmp"),
    binDir: p.join(root, "bin"),
    logs: p.join(root, "logs"),
    log: p.join(root, "logs", "install.log"),
    state: p.join(root, "state.json"),
    marker: p.join(root, ".chroma-seg"),
  };
}

// ---------- small helpers ----------

export function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** True when `child` is strictly inside `parent` (case-insensitively on Windows). */
export function isInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const p = pathApi(platform);
  const rel = p.relative(p.resolve(parent), p.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !p.isAbsolute(rel);
}

/** A variable from env, by its name in any case on Windows (process.env is case-insensitive there; a copy is not). */
export function envGet(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const k of Object.keys(env)) if (k.toLowerCase() === lower) return env[k];
  return undefined;
}

function systemRoot(deps: InstallDeps): string {
  return envGet(deps.env, "SystemRoot", deps.platform) || envGet(deps.env, "windir", deps.platform) || "C:\\Windows";
}

function firstExisting(deps: InstallDeps, candidates: string[]): string | null {
  for (const c of candidates) {
    try {
      if (deps.fs.existsSync(c)) return c;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** System programs by absolute path; PATH is never searched. */
export function systemTool(deps: InstallDeps, name: "tar" | "taskkill" | "reg" | "powershell" | "df"): string | null {
  if (deps.platform === "win32") {
    const sys32 = path.win32.join(systemRoot(deps), "System32");
    if (name === "tar") return firstExisting(deps, [path.win32.join(sys32, "tar.exe")]);
    if (name === "taskkill") return firstExisting(deps, [path.win32.join(sys32, "taskkill.exe")]);
    if (name === "reg") return firstExisting(deps, [path.win32.join(sys32, "reg.exe")]);
    if (name === "powershell") return firstExisting(deps, [path.win32.join(sys32, "WindowsPowerShell", "v1.0", "powershell.exe")]);
    return null;
  }
  if (name === "tar") return firstExisting(deps, ["/usr/bin/tar", "/bin/tar"]);
  if (name === "df") return firstExisting(deps, ["/bin/df", "/usr/bin/df"]);
  return null;
}

export function nvidiaSmiCandidates(deps: InstallDeps): string[] {
  if (deps.platform === "win32") {
    const programFiles = envGet(deps.env, "ProgramW6432", deps.platform) || envGet(deps.env, "ProgramFiles", deps.platform) || "C:\\Program Files";
    return [
      path.win32.join(systemRoot(deps), "System32", "nvidia-smi.exe"),
      path.win32.join(programFiles, "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"),
    ];
  }
  if (deps.platform === "linux") return ["/usr/bin/nvidia-smi", "/usr/local/bin/nvidia-smi", "/usr/lib/wsl/lib/nvidia-smi"];
  return [];
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function gb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

// ---------- running programs ----------

export interface RunOptions {
  env: Record<string, string>;
  cwd?: string;
  timeoutMs: number;
  cancel?: CancelSignal;
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  /** Kept lines of each stream (the last ones). */
  keepLines?: number;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string[];
  stderr: string[];
  timedOut: boolean;
  cancelled: boolean;
}

/** Kills a process and everything it started: taskkill /T /F on Windows, the process group elsewhere. */
export async function killTree(child: childProcess.ChildProcess, deps: InstallDeps, graceMs = DEFAULT_TIMEOUTS.killGraceMs): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (deps.platform === "win32") {
    const taskkill = systemTool(deps, "taskkill");
    if (taskkill) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        try {
          const k = deps.spawn(taskkill, ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
          k.on("error", finish);
          k.on("exit", finish);
          setTimeout(finish, Math.max(graceMs, 1000) * 3);
        } catch {
          finish();
        }
      });
      return;
    }
    try {
      child.kill();
    } catch {
      // gone already
    }
    return;
  }
  // Started detached: its pid is its process group.
  try {
    deps.kill(-pid, "SIGTERM");
  } catch {
    return; // ESRCH: the group is gone
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const t = setTimeout(() => {
      try {
        deps.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
      resolve();
    }, graceMs);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/**
 * killTree without waiting, for the panel's shutdown (Node may exit right after): taskkill /T /F run to its end on
 * Windows, SIGKILL to the process group elsewhere. Nothing when deps has no spawnSync on Windows (a stand-in spawn).
 */
export function killTreeSync(pid: number, deps: Pick<InstallDeps, "platform" | "spawnSync" | "kill" | "env" | "fs">): void {
  if (deps.platform === "win32") {
    const taskkill = systemTool(deps as InstallDeps, "taskkill");
    if (!taskkill || !deps.spawnSync) return;
    try {
      deps.spawnSync(taskkill, ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    } catch {
      // gone already, or taskkill could not run: nothing more to do at shutdown
    }
    return;
  }
  try {
    deps.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: the group is gone
  }
}

/** Runs a program by absolute path, line by line, with a timeout and a cancel that take its whole process tree down. */
export function runProgram(deps: InstallDeps, file: string, args: string[], opts: RunOptions, graceMs = DEFAULT_TIMEOUTS.killGraceMs): Promise<RunResult> {
  const keep = opts.keepLines ?? 200;
  return new Promise<RunResult>((resolve, reject) => {
    if (opts.cancel?.cancelled) {
      resolve({ code: null, signal: null, stdout: [], stderr: [], timedOut: false, cancelled: true });
      return;
    }
    let child: childProcess.ChildProcess;
    try {
      child = deps.spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        // POSIX: its own process group, so a cancel reaches everything it starts.
        detached: deps.platform !== "win32",
      });
    } catch (e) {
      reject(e);
      return;
    }
    const tracked = opts.cancel?.children;
    tracked?.add(child);
    const out: { stdout: string[]; stderr: string[] } = { stdout: [], stderr: [] };
    const partial: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;

    const pushLine = (stream: "stdout" | "stderr", line: string) => {
      const list = out[stream];
      list.push(line);
      if (list.length > keep) list.shift();
      try {
        opts.onLine?.(line, stream);
      } catch {
        // a callback's failure is not the program's
      }
    };
    // A character split between two chunks must not turn into two broken ones.
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer | string) => {
      const text = partial[stream] + (Buffer.isBuffer(chunk) ? decoders[stream].write(chunk) : chunk);
      const lines = text.split(/\r\n|\n|\r/);
      partial[stream] = lines.pop() ?? "";
      for (const l of lines) if (l.length > 0) pushLine(stream, l);
    };
    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unCancel();
      tracked?.delete(child);
      for (const s of ["stdout", "stderr"] as const) {
        if (partial[s].length > 0) pushLine(s, partial[s]);
        partial[s] = "";
      }
      resolve({ code: exited?.code ?? null, signal: exited?.signal ?? null, stdout: out.stdout, stderr: out.stderr, timedOut, cancelled });
    };
    // After a kill, the result comes when the program is gone, or a while later if it never reports that.
    const killAndSettle = () => {
      void killTree(child, deps, graceMs);
      setTimeout(finish, graceMs * 4);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killAndSettle();
    }, opts.timeoutMs);
    const unCancel = opts.cancel ? opts.cancel.onCancel(() => {
      cancelled = true;
      killAndSettle();
    }) : () => undefined;

    child.on("error", (e) => {
      tracked?.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unCancel();
      reject(e);
    });
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      tracked?.delete(child);
      // Output may still be in the pipes: wait for close, but not forever (a grandchild can hold them open).
      setTimeout(finish, graceMs);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (!exited) exited = { code, signal };
      finish();
    });
  });
}

// ---------- download ----------

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

export interface HttpsDownloadDeps {
  request: typeof https.request;
  fs: FsOps;
}

/**
 * Downloads one https URL to `<dest>.part`, following up to 5 redirects (https only), hashing as it goes. A wrong
 * sha256 deletes the partial file and fails with sha_mismatch; only a matching file is renamed to dest. Timeouts: per
 * request to connect and between bytes, and one for the whole download; each destroys the request.
 */
export function httpsDownload(req: DownloadRequest, deps: Partial<HttpsDownloadDeps> = {}): Promise<DownloadResult> {
  const request = deps.request ?? https.request;
  const fsx = deps.fs ?? nodeFs;
  const t: DownloadTimeouts = {
    connectMs: req.timeouts?.connectMs ?? DEFAULT_TIMEOUTS.downloadConnectMs,
    idleMs: req.timeouts?.idleMs ?? DEFAULT_TIMEOUTS.downloadIdleMs,
    totalMs: req.timeouts?.totalMs ?? DEFAULT_TIMEOUTS.downloadTotalMs,
  };
  const part = `${req.dest}.part`;
  const expected = req.sha256.toLowerCase();

  return new Promise<DownloadResult>((resolve, reject) => {
    let settled = false;
    let current: { destroy: (e?: Error) => void } | null = null;
    let sink: fs.WriteStream | null = null;
    const totalTimer = setTimeout(() => fail(new InstallError("timeout", `Download of ${req.url} took longer than ${Math.round(t.totalMs / 1000)} s`)), t.totalMs);
    const unCancel = req.cancel ? req.cancel.onCancel(() => fail(new InstallError("cancelled", "Cancelled during the download"))) : () => undefined;

    const cleanup = async () => {
      clearTimeout(totalTimer);
      unCancel();
      if (sink) {
        const s = sink;
        sink = null;
        await new Promise<void>((r) => {
          if (s.destroyed || s.writableFinished) return r();
          s.once("close", () => r());
          s.destroy();
        });
      }
      try {
        await fsx.unlink(part);
      } catch {
        // never written
      }
    };
    function fail(e: Error) {
      if (settled) return;
      settled = true;
      try {
        current?.destroy(e);
      } catch {
        // already gone
      }
      void cleanup().then(() => reject(e));
    }

    const get = (url: string, redirects: number) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        fail(new InstallError("download_failed", `Not a URL: ${url}`));
        return;
      }
      if (parsed.protocol !== "https:") {
        fail(new InstallError("download_failed", `Refused a download over ${parsed.protocol.replace(":", "")}: ${url} (https only)`));
        return;
      }
      let connectTimer: NodeJS.Timeout | null = null;
      let idleTimer: NodeJS.Timeout | null = null;
      const clearTimers = () => {
        if (connectTimer) clearTimeout(connectTimer);
        if (idleTimer) clearTimeout(idleTimer);
        connectTimer = idleTimer = null;
      };
      const armIdle = (r: { destroy: (e?: Error) => void }) => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => r.destroy(new InstallError("timeout", `No data from ${parsed.host} for ${Math.round(t.idleMs / 1000)} s`)), t.idleMs);
      };
      // The address goes in as a string, not as the URL object: in the panel (CEP's mixed context) `URL` is the page's
      // class, which Node's https.request does not know, so it took the URL for the options and the options for the
      // listener ("The listener argument must be of type function") and no install could download anything there.
      const r = request(parsed.toString(), { method: "GET", headers: { "User-Agent": "chroma-ae-mcp-installer", Accept: "*/*" } }, (res) => {
        clearTimers();
        const status = res.statusCode ?? 0;
        if (REDIRECTS.has(status)) {
          res.resume();
          const loc = res.headers.location;
          if (!loc) return fail(new InstallError("download_failed", `HTTP ${status} without a Location from ${parsed.host}`));
          if (redirects >= MAX_REDIRECTS) return fail(new InstallError("download_failed", `More than ${MAX_REDIRECTS} redirects from ${req.url}`));
          return get(new URL(loc, parsed).toString(), redirects + 1);
        }
        if (status !== 200) {
          res.resume();
          return fail(new InstallError("download_failed", `HTTP ${status} from ${parsed.host} for ${req.url}`));
        }
        const announced = Number(res.headers["content-length"]);
        const total = Number.isFinite(announced) && announced > 0 ? announced : null;
        if (req.bytes !== undefined && total !== null && total !== req.bytes) {
          res.resume();
          return fail(new InstallError("size_mismatch", `${req.url} is ${total} bytes, the manifest says ${req.bytes}`));
        }
        const hash = crypto.createHash("sha256");
        let done = 0;
        let lastReport = 0;
        sink = fsx.createWriteStream(part);
        sink.on("error", (e) => fail(new InstallError("download_failed", `Cannot write ${part}: ${e.message}`)));
        armIdle(r);
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          armIdle(r);
          hash.update(chunk);
          done += chunk.length;
          if (sink && !sink.write(chunk)) {
            res.pause();
            sink.once("drain", () => res.resume());
          }
          const now = Date.now();
          if (req.onProgress && now - lastReport >= 250) {
            lastReport = now;
            req.onProgress(done, total ?? req.bytes ?? null);
          }
        });
        res.on("error", (e) => fail(new InstallError("download_failed", `Download of ${req.url} broke off: ${e.message}`)));
        res.on("end", () => {
          clearTimers();
          if (settled) return;
          const s = sink;
          if (!s) return;
          s.end(() => {
            if (settled) return;
            const got = hash.digest("hex");
            if (total !== null && done !== total) return fail(new InstallError("download_failed", `${req.url} ended after ${done} of ${total} bytes`));
            if (got !== expected) return fail(new InstallError("sha_mismatch", `sha256 of ${req.url} is ${got}, the manifest says ${expected}: the file was deleted`));
            sink = null;
            fsx.rename(part, req.dest).then(
              () => {
                if (settled) return;
                settled = true;
                clearTimeout(totalTimer);
                unCancel();
                req.onProgress?.(done, done);
                resolve({ bytes: done, sha256: got, url });
              },
              (e: Error) => fail(new InstallError("download_failed", `Cannot rename ${part}: ${e.message}`))
            );
          });
        });
      });
      current = r;
      connectTimer = setTimeout(() => r.destroy(new InstallError("timeout", `No answer from ${parsed.host} in ${Math.round(t.connectMs / 1000)} s`)), t.connectMs);
      r.on("error", (e: Error) => {
        clearTimers();
        fail(e instanceof InstallError ? e : new InstallError("download_failed", `Download of ${url} failed: ${e.message}`));
      });
      r.end();
    };
    get(req.url, 0);
  });
}

// ---------- probes ----------

/**
 * `nvidia-smi --query-gpu=name,memory.total,compute_cap,driver_version,uuid --format=csv,noheader,nounits`, one GPU a
 * line. The UUID at the end is optional, so the same parser reads output without it.
 */
export function parseNvidiaSmi(text: string, withComputeCap = true): GpuInfo[] {
  const out: GpuInfo[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(",").map((s) => s.trim());
    const uuid = parts.length > 1 && GPU_UUID.test(parts[parts.length - 1]) ? parts.pop() : undefined;
    const tail = withComputeCap ? 3 : 2;
    if (parts.length < tail + 1) continue;
    const fields = parts.slice(-tail);
    const name = parts.slice(0, parts.length - tail).join(", ");
    const mem = Number(fields[0]);
    const cc = withComputeCap && /^\d+\.\d+$/.test(fields[1]) ? fields[1] : null;
    const driver = fields[tail - 1];
    const gpu: GpuInfo = { name, memory_mb: Number.isFinite(mem) ? mem : null, compute_capability: cc, driver: /^\d+(\.\d+)*$/.test(driver) ? driver : null };
    if (uuid) gpu.uuid = uuid;
    out.push(gpu);
  }
  return out;
}

export interface GpuProbe {
  nvidia_smi: string | null;
  gpus: GpuInfo[];
  error?: string;
}

export async function probeGpus(deps: InstallDeps, timeoutMs = DEFAULT_TIMEOUTS.probeMs): Promise<GpuProbe> {
  const smi = firstExisting(deps, nvidiaSmiCandidates(deps));
  if (!smi) return { nvidia_smi: null, gpus: [] };
  const env = baseEnv(deps, null);
  try {
    const r = await runProgram(deps, smi, ["--query-gpu=name,memory.total,compute_cap,driver_version,uuid", "--format=csv,noheader,nounits"], { env, timeoutMs });
    if (r.code === 0) return { nvidia_smi: smi, gpus: parseNvidiaSmi(r.stdout.join("\n")) };
    // An old nvidia-smi does not know compute_cap.
    const r2 = await runProgram(deps, smi, ["--query-gpu=name,memory.total,driver_version,uuid", "--format=csv,noheader,nounits"], { env, timeoutMs });
    if (r2.code === 0) return { nvidia_smi: smi, gpus: parseNvidiaSmi(r2.stdout.join("\n"), false) };
    return { nvidia_smi: smi, gpus: [], error: (r2.stderr.concat(r2.stdout).join(" ") || `exit ${r2.code}`).slice(0, 300) };
  } catch (e) {
    return { nvidia_smi: smi, gpus: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** `df -Pk` output to free bytes (the Available column of the last line). Same as renderbatch.ts. */
export function parseDfAvailableBytes(text: string): number | null {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /\s(\d+)\s+(\d+)\s+(\d+)\s+\d+%/.exec(lines[i]);
    if (m) return parseInt(m[3], 10) * 1024;
  }
  return null;
}

/** Free bytes on the volume of `dir` (or of its nearest folder that exists): PowerShell's Get-PSDrive on Windows, df elsewhere. */
export async function freeBytes(dir: string, deps: InstallDeps, timeoutMs = DEFAULT_TIMEOUTS.probeMs): Promise<number | null> {
  try {
    if (deps.platform === "win32") {
      const m = /^([A-Za-z]):[\\/]/.exec(dir);
      const ps = systemTool(deps, "powershell");
      if (!m || !ps) return null;
      const r = await runProgram(deps, ps, ["-NoProfile", "-NonInteractive", "-Command", `(Get-PSDrive -Name ${m[1].toUpperCase()}).Free`], { env: baseEnv(deps, null), timeoutMs });
      const text = r.stdout.join("").trim();
      return r.code === 0 && /^\d+$/.test(text) ? Number(text) : null;
    }
    const df = systemTool(deps, "df");
    if (!df) return null;
    let probe = dir;
    while (probe && !deps.fs.existsSync(probe) && path.posix.dirname(probe) !== probe) probe = path.posix.dirname(probe);
    const r = await runProgram(deps, df, ["-Pk", probe], { env: baseEnv(deps, null), timeoutMs });
    return r.code === 0 ? parseDfAvailableBytes(r.stdout.join("\n")) : null;
  } catch {
    return null;
  }
}

/** HKLM\SYSTEM\CurrentControlSet\Control\FileSystem LongPathsEnabled: true, false, or null when it cannot be read. */
export async function longPathsEnabled(deps: InstallDeps, timeoutMs = DEFAULT_TIMEOUTS.probeMs): Promise<boolean | null> {
  if (deps.platform !== "win32") return true;
  const reg = systemTool(deps, "reg");
  if (!reg) return null;
  try {
    const r = await runProgram(deps, reg, ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"], { env: baseEnv(deps, null), timeoutMs });
    const m = /LongPathsEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(r.stdout.join("\n"));
    if (m) return parseInt(m[1], 16) === 1;
    // reg exits 1 when the value does not exist: then it is off.
    return r.code === 1 ? false : null;
  } catch {
    return null;
  }
}

export interface LongPathCheck {
  /** Longest path the install writes: the deeper of the venv's and the uv cache's copy of torch's deepest file. */
  deepest_chars: number;
  limit_chars: number;
  needed: boolean;
  enabled: boolean | null;
}

export function longPathNeed(layout: Pick<RootLayout, "sitePackages" | "cacheDir">, lockSpec: Pick<LockSpec, "deepest_path_chars">): { deepest: number; needed: boolean } {
  const venvDepth = layout.sitePackages.length + 1;
  const cacheDepth = layout.cacheDir.length + UV_CACHE_ARCHIVE_PREFIX_CHARS;
  const deepest = Math.max(venvDepth, cacheDepth) + lockSpec.deepest_path_chars;
  return { deepest, needed: deepest > WIN_MAX_PATH_CHARS };
}

// ---------- choosing the build ----------

export interface PlanInput {
  platform: NodeJS.Platform;
  arch: string;
  gpus: GpuInfo[];
  /** "cpu" installs the CPU build even with a usable GPU (smaller). */
  device?: "auto" | "cpu";
}

export interface BuildChoice {
  supported: boolean;
  reason?: string;
  platform_key: PlatformKey | null;
  device: Device;
  backend: Backend;
  lock: LockSpec | null;
  /** The GPU the choice is for (the most capable NVIDIA one). */
  gpu: GpuInfo | null;
  notes: string[];
}

function driverMajor(driver: string | null): number | null {
  if (!driver) return null;
  const m = /^(\d+)/.exec(driver);
  return m ? Number(m[1]) : null;
}

function compareDriver(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The most capable first: highest compute capability, then most memory. chooseBuild builds for the first. */
export function rankGpus(gpus: GpuInfo[]): GpuInfo[] {
  return gpus.slice().sort((a, b) => Number(b.compute_capability ?? 0) - Number(a.compute_capability ?? 0) || (b.memory_mb ?? 0) - (a.memory_mb ?? 0));
}

/**
 * The UUID of the GPU the helper runs on: the install's (state.json's gpu) while nvidia-smi still lists it, else a card
 * of the same name, else the one chooseBuild would build for now. Null when nvidia-smi lists no GPU with a UUID: the
 * helper then starts unpinned, as before 0.12.
 */
export async function helperGpu(planned: GpuInfo | null, deps: InstallDeps = defaultDeps()): Promise<string | null> {
  const ranked = rankGpus((await probeGpus(deps)).gpus).filter((g) => g.uuid);
  if (planned?.uuid && ranked.some((g) => g.uuid === planned.uuid)) return planned.uuid;
  return (planned ? ranked.find((g) => g.name === planned.name) : undefined)?.uuid ?? ranked[0]?.uuid ?? null;
}

/** Platform, device and lock file for a machine. Pure: the probes are done by the caller. */
export function chooseBuild(input: PlanInput): BuildChoice {
  const reason = unsupportedReason(input.platform, input.arch);
  const key = platformKey(input.platform, input.arch);
  if (reason || !key) return { supported: false, reason: reason ?? "unsupported platform", platform_key: null, device: "cpu", backend: "cpu", lock: null, gpu: null, notes: [] };
  if (key === "mac-arm64") return { supported: true, platform_key: key, device: "mps", backend: "mps", lock: lockFor(key, "mps"), gpu: null, notes: [] };

  const notes: string[] = [];
  const cpu = (note: string, gpu: GpuInfo | null): BuildChoice => {
    notes.push(note);
    return { supported: true, platform_key: key, device: "cpu", backend: "cpu", lock: lockFor(key, "cpu"), gpu, notes };
  };
  const gpu = rankGpus(input.gpus)[0] ?? null;
  if (input.device === "cpu") return cpu("CPU build as asked (no CUDA download); segmentation runs on the processor, slower.", gpu);
  if (!gpu) return cpu("No NVIDIA GPU found (nvidia-smi): the CPU build; segmentation runs on the processor, about 9 s a frame with large.", null);
  const major = driverMajor(gpu.driver);
  if (major === null || major < CUDA12_MIN_DRIVER_MAJOR) {
    return cpu(
      `NVIDIA driver ${gpu.driver ?? "unknown"} on ${gpu.name} is older than ${CUDA12_MIN_DRIVER_MAJOR}, which PyTorch's CUDA 12 builds need: the CPU build. Update the NVIDIA driver and install again to use the GPU.`,
      gpu
    );
  }
  const cc = gpu.compute_capability === null ? null : Number(gpu.compute_capability);
  let backend: "cu128" | "cu126";
  if (cc === null) {
    backend = "cu126";
    notes.push(`nvidia-smi does not report ${gpu.name}'s compute capability: the CUDA 12.6 build, which has the widest range of GPUs.`);
  } else if (cc >= CUDA_BUILDS.cu128.min_compute_capability) {
    backend = "cu128";
    if (cc > CUDA_BUILDS.cu128.max_compute_capability) notes.push(`${gpu.name} (compute capability ${gpu.compute_capability}) is newer than the build's kernels: the self-test will tell whether it runs.`);
  } else if (cc >= CUDA_BUILDS.cu126.min_compute_capability) {
    backend = "cu126";
    notes.push(
      `${gpu.name} has compute capability ${gpu.compute_capability}; PyTorch's CUDA 12.8 build starts at 7.5, so this installs the CUDA 12.6 build of the same torch 2.11.0, which still has kernels for it.`
    );
  } else {
    return cpu(`${gpu.name} has compute capability ${gpu.compute_capability}, older than any PyTorch CUDA build supports (5.0): the CPU build.`, gpu);
  }
  const ga = CUDA_BUILDS[backend].toolkit_driver[input.platform === "win32" ? "win32" : "linux"];
  if (gpu.driver && compareDriver(gpu.driver, ga) < 0) {
    notes.push(`Driver ${gpu.driver} is older than ${ga}, the one CUDA ${backend === "cu128" ? "12.8" : "12.6"} shipped with; it runs through CUDA's minor-version compatibility. If the self-test fails, update the NVIDIA driver.`);
  }
  if (input.gpus.length > 1) notes.push(`${input.gpus.length} NVIDIA GPUs; chose ${gpu.name}, and segmentation runs on it.`);
  return { supported: true, platform_key: key, device: "cuda", backend, lock: lockFor(key, backend), gpu, notes };
}

// ---------- state ----------

export interface Versions {
  uv: string;
  python: string;
  torch: string;
  torchvision: string;
  transformers: string;
  accelerate: string;
  huggingface_hub: string;
  numpy: string;
  pillow: string;
}

export interface SelftestResult {
  ok: boolean;
  iou: number | null;
  model: string | null;
  device: string | null;
  dtype: string | null;
  seconds: number | null;
  at: string;
}

export interface StepRecord {
  state: "running" | "done" | "failed" | "cancelled" | "skipped";
  started_at: string;
  ended_at?: string;
  seconds?: number;
}

export interface InstallState {
  schema: 1;
  /** "complete" only after the self-test passed; anything else is "partial" and the next install starts clean. */
  status: "partial" | "complete";
  phase: "running" | "failed" | "cancelled" | "stopped" | "complete";
  started_at: string;
  updated_at: string;
  completed_at?: string;
  platform: PlatformKey | null;
  device: Device | null;
  backend: Backend | null;
  gpu: GpuInfo | null;
  lock: { file: string; sha256: string } | null;
  versions: Versions | null;
  models: Partial<Record<ModelName, { repo: string; revision: string; bytes: number; verified_at: string }>>;
  /** SAM 3, when fetched: its snapshot, checked against the hub's sizes and hashes, and its own self-test. */
  sam3?: { repo: string; revision: string; source?: Sam3SourceKind; bytes: number; verified_at: string; selftest?: { ok: boolean; iou: number | null; message: string | null; at: string } };
  selftest: SelftestResult | null;
  steps: Partial<Record<StepName, StepRecord>>;
  error: { code: InstallErrorCode; step: StepName | null; message: string } | null;
  paths: { python: string; uv: string; cache: string; hf_home: string };
}

export async function readState(file: string, fsx: FsOps = nodeFs): Promise<InstallState | null> {
  try {
    const j = JSON.parse((await fsx.readFile(file)).toString("utf8")) as InstallState;
    return j && j.schema === 1 ? j : null;
  } catch {
    return null;
  }
}

export async function writeJsonAtomic(file: string, state: unknown, fsx: FsOps): Promise<void> {
  const tmp = `${file}.tmp`;
  await fsx.writeFile(tmp, JSON.stringify(state, null, 1));
  // A status read holds the file open for a moment, which fails a rename on Windows: the panel asks every second.
  await renameRetry(fsx, tmp, file, 8, 50);
}

// ---------- environments ----------

const PASS_WIN = [
  "SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432",
  "PROCESSOR_IDENTIFIER", "OS", "USERPROFILE", "USERNAME", "USERDOMAIN", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles",
  "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "ALLUSERSPROFILE", "PUBLIC", "HOMEDRIVE", "HOMEPATH", "COMPUTERNAME",
];
const PASS_POSIX = ["USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE"];
/** Network settings people need behind a proxy or with their own certificate authority. */
const PASS_NET = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "UV_NATIVE_TLS", "UV_SYSTEM_CERTS", "UV_HTTP_TIMEOUT",
];

/** The environment every child starts from: system variables and network settings only; temp, home and caches inside the root. */
export function baseEnv(deps: InstallDeps, layout: RootLayout | null): Record<string, string> {
  const env: Record<string, string> = {};
  const names = deps.platform === "win32" ? PASS_WIN.concat(PASS_NET) : PASS_POSIX.concat(PASS_NET);
  for (const n of names) {
    const v = envGet(deps.env, n, deps.platform);
    if (v !== undefined && v !== "") env[n] = v;
  }
  if (deps.platform === "win32") {
    const sr = systemRoot(deps);
    env.SystemRoot = sr;
    env.PATH = [path.win32.join(sr, "System32"), sr, path.win32.join(sr, "System32", "Wbem")].join(";");
  } else {
    env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  }
  env.NO_COLOR = "1";
  if (layout) {
    const p = pathApi(deps.platform);
    if (deps.platform === "win32") {
      env.TEMP = layout.tmp;
      env.TMP = layout.tmp;
    } else {
      env.TMPDIR = layout.tmp;
      env.HOME = p.join(layout.tmp, "home");
      env.XDG_CACHE_HOME = p.join(layout.tmp, "xdg", "cache");
      env.XDG_DATA_HOME = p.join(layout.tmp, "xdg", "data");
      env.XDG_CONFIG_HOME = p.join(layout.tmp, "xdg", "config");
      env.XDG_STATE_HOME = p.join(layout.tmp, "xdg", "state");
      env.XDG_BIN_HOME = layout.binDir;
    }
  }
  return env;
}

/** uv's environment: its folders inside the root, no config, managed Pythons only, never the registry or ~/.local/bin. */
export function uvEnv(deps: InstallDeps, layout: RootLayout): Record<string, string> {
  const p = pathApi(deps.platform);
  const env = baseEnv(deps, layout);
  env.UV_CACHE_DIR = layout.cacheDir;
  env.UV_PYTHON_INSTALL_DIR = layout.pyDir;
  env.UV_PYTHON_BIN_DIR = layout.binDir;
  env.UV_TOOL_DIR = p.join(layout.tmp, "uv-tools");
  env.UV_TOOL_BIN_DIR = layout.binDir;
  // uv keeps a credentials store (and its lock file) in %APPDATA%\uv or ~/.local/share/uv otherwise.
  env.UV_CREDENTIALS_DIR = p.join(layout.tmp, "uv-credentials");
  env.UV_NO_CONFIG = "1";
  env.UV_PYTHON_PREFERENCE = "only-managed";
  env.UV_PYTHON_DOWNLOADS = "manual";
  env.UV_NO_MODIFY_PATH = "1";
  env.UV_PYTHON_INSTALL_BIN = "0";
  env.UV_PYTHON_INSTALL_REGISTRY = "0";
  env.UV_NO_ENV_FILE = "1";
  // Hardlinks from the cache (same drive) on Windows and Linux; macOS clones (APFS copy-on-write) by default.
  if (deps.platform !== "darwin") env.UV_LINK_MODE = "hardlink";
  return env;
}

/**
 * The helper's environment for fetch and selftest: a clean base (baseEnv) plus the variables the worker gives it
 * (paths.ts helperEnv, the same folders), online only for fetch.
 */
export function helperRunEnv(deps: InstallDeps, layout: RootLayout, online: boolean, login = false, gpuUuid: string | null = null): Record<string, string> {
  const env = { ...baseEnv(deps, layout), ...helperEnv(layout.root, { platform: deps.platform, hfHome: layout.hfHome, online }) };
  // The same GPU as the worker's helper (gpuPinEnv): the person's CUDA_VISIBLE_DEVICES if they set one, else the install's card.
  const own = envGet(deps.env, "CUDA_VISIBLE_DEVICES", deps.platform);
  if (own) {
    env.CUDA_VISIBLE_DEVICES = own;
    const order = envGet(deps.env, "CUDA_DEVICE_ORDER", deps.platform);
    if (order) env.CUDA_DEVICE_ORDER = order;
  } else Object.assign(env, gpuPinEnv(gpuUuid, {}, deps.platform));
  // The person's Hugging Face login (for the gated SAM 3 repo): its file's path only, see hfTokenPath.
  if (online && login) env.HF_TOKEN_PATH = hfTokenPath(deps);
  return env;
}

// ---------- SAM 3: Hugging Face login and access ----------

export interface HfAccess {
  /** False when the helper could not be asked (no runtime yet): nothing is known. */
  checked: boolean;
  /** True, false, or null when Hugging Face could not be reached. Never the token, never the account's name. */
  logged_in: boolean | null;
  access: boolean | null;
  note?: string;
}

/**
 * Where the person's Hugging Face login lives: the file `hf auth login` writes (HF_TOKEN_PATH, else HF_HOME/token, else
 * ~/.cache/huggingface/token). Only this PATH is handed to the helper, so Hugging Face's own library finds the login;
 * the token itself is never read, copied or stored here. (A token in the HF_TOKEN variable is not passed on.)
 */
export function hfTokenPath(deps: InstallDeps): string {
  const p = pathApi(deps.platform);
  const own = envGet(deps.env, "HF_TOKEN_PATH", deps.platform);
  if (own) return own;
  const home = envGet(deps.env, "HF_HOME", deps.platform);
  return p.join(home || p.join(deps.homedir(), ".cache", "huggingface"), "token");
}

async function realHfAccess(deps: InstallDeps, layout: RootLayout, helperScript: string | null): Promise<HfAccess> {
  if (!helperScript || !deps.fs.existsSync(helperScript) || !deps.fs.existsSync(layout.venvPython)) return { checked: false, logged_in: null, access: null, note: "The runtime is not installed yet, so the Hugging Face login is checked just before SAM 3 is downloaded." };
  try {
    const r = await runProgram(deps, layout.venvPython, ["-I", "-u", helperScript, "hf_access"], { env: helperRunEnv(deps, layout, true, true), timeoutMs: 30_000 });
    const j = lastJson(r.stdout);
    if (!j || j.ok !== true) return { checked: false, logged_in: null, access: null, note: "The Hugging Face check did not answer." };
    const b = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
    return { checked: true, logged_in: b(j.logged_in), access: b(j.access), ...(typeof j.error === "string" ? { note: String(j.message ?? j.error).slice(0, 200) } : {}) };
  } catch (e) {
    return { checked: false, logged_in: null, access: null, note: `The Hugging Face check failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
  }
}

export const HF_LOGIN_MESSAGE =
  "SAM 3 needs a Hugging Face login on this computer, and there is none. Tell the person to log in once with `hf auth login` in a terminal (Hugging Face's own tool asks for a token from huggingface.co/settings/tokens and keeps it itself). This tool never asks for, takes, prints or stores a token. Nothing was downloaded.";
export const HF_ACCESS_MESSAGE =
  `The Hugging Face account that is logged in has no access to ${SAM3_REPO} yet. The person requests access on the model page, ${SAM3_PAGE_URL} (it asks for contact details and agreement to the ${SAM3_LICENSE.name}), and Meta approves each request by hand, which can take time. Nothing was downloaded.`;
export const SAM3_NO_GPU_MESSAGE =
  "SAM 3 is not downloaded here: it needs an NVIDIA GPU, and none that this runtime can use was found (nvidia-smi, the driver). SAM 2.1 still works. Nothing was downloaded.";
export const SAM3_APPLE_MESSAGE =
  "SAM 3 is not downloaded here: it is not run on Apple GPUs (it was never tried there). SAM 2.1 still works. Nothing was downloaded.";
export const SAM3_REVISION_MESSAGE =
  `SAM 3 cannot be installed by this build: it pins no commit of ${SAM3_REPO} to download. Nothing was downloaded. SAM 2.1 still works.`;

/** The first reason SAM 3 cannot be fetched, in the order a person can act on them: login, access, then the build's own pin. */
export async function sam3Refusal(deps: InstallDeps, layout: RootLayout, helperScript: string | null, notes: string[]): Promise<{ code: InstallErrorCode; message: string } | null> {
  const hf = await (deps.hfAccess ?? realHfAccess)(deps, layout, helperScript);
  if (hf.note) notes.push(hf.note);
  if (hf.checked && hf.logged_in === false) return { code: "hf_login_missing", message: HF_LOGIN_MESSAGE };
  if (hf.checked && hf.access === false) return { code: "hf_access_missing", message: HF_ACCESS_MESSAGE };
  const revision = deps.sam3Revision !== undefined ? deps.sam3Revision : SAM3_REVISION;
  if (!revision) return { code: "sam3_revision_unset", message: SAM3_REVISION_MESSAGE };
  return null;
}

// ---------- weights ----------

/** What a complete SAM 3 snapshot holds (the helper's rule): the config, the weights, one tokenizer file, one processor file. */
const SAM3_ONE_OF = [["tokenizer.json", "vocab.json"], ["processor_config.json", "preprocessor_config.json", "video_preprocessor_config.json"]];

export interface Sam3Check {
  present: boolean;
  ok: boolean;
  revision: string | null;
  bytes: number;
  problems: string[];
}

/**
 * The commit of facebook/sam3 an install fetches and the files it must hold there: the manifest's SAM3_REVISION and
 * SAM3_FILES (sizes and hashes), unless the deps name others (tests). Files are null for a revision the manifest does
 * not list: such a snapshot is judged by the helper's rule alone.
 */
export function sam3Pin(deps: Pick<InstallDeps, "sam3Revision" | "sam3Files">): { revision: string | null; files: ModelFile[] | null } {
  const revision = deps.sam3Revision !== undefined ? deps.sam3Revision : SAM3_REVISION;
  if (deps.sam3Files !== undefined) return { revision, files: deps.sam3Files };
  return { revision, files: revision !== null && revision === SAM3_REVISION ? SAM3_FILES : null };
}

/**
 * Whether a complete SAM 3 snapshot is in HF_HOME: the pinned revision's folder, or, with none pinned, any complete one.
 * With `files` (the pin's list) that folder must hold every one at its size, and with `hash` its hash too (checkFiles);
 * without, the helper's rule (the config, the weights, a tokenizer file, a processor file).
 */
export async function checkSam3(hfHome: string, fsx: FsOps, platform: NodeJS.Platform, revision: string | null, files: ModelFile[] | null = null, hash = false, repo: string = SAM3_REPO): Promise<Sam3Check> {
  const p = pathApi(platform);
  const root = p.join(hfHome, "hub", `models--${repo.replace("/", "--")}`, "snapshots");
  if (revision && files) {
    const r = await checkFiles(p.join(root, revision), files, fsx, platform, hash);
    let bytes = 0;
    for (const f of files) {
      try {
        bytes += (await fsx.stat(p.join(root, revision, f.path))).size;
      } catch {
        // missing: counted in the problems
      }
    }
    const present = files.some((f) => !r.problems.includes(`${f.path} missing`));
    return { present, ok: r.ok, revision, bytes, problems: r.problems };
  }
  let revs: string[] = [];
  if (revision) revs = [revision];
  else {
    try {
      revs = await fsx.readdir(root);
    } catch {
      revs = [];
    }
  }
  let best: Sam3Check = { present: false, ok: false, revision: revision, bytes: 0, problems: ["config.json missing"] };
  for (const r of revs) {
    const dir = p.join(root, r);
    const problems: string[] = [];
    let bytes = 0;
    let present = false;
    const size = async (f: string): Promise<number | null> => {
      try {
        return (await fsx.stat(p.join(dir, f))).size;
      } catch {
        return null;
      }
    };
    for (const f of ["config.json", "model.safetensors"]) {
      const sz = await size(f);
      if (sz === null || sz === 0) problems.push(`${f} missing`);
      else {
        present = true;
        bytes += sz;
      }
    }
    for (const group of SAM3_ONE_OF) {
      let any = false;
      for (const f of group) if ((await size(f)) !== null) any = true;
      if (!any) problems.push(`one of ${group.join(", ")} missing`);
    }
    const c: Sam3Check = { present, ok: present && problems.length === 0, revision: r, bytes, problems };
    if (c.ok) return c;
    if (!best.present || c.present) best = c;
  }
  return best;
}

/** "mirror": the public copy (SAM3_MIRROR_REPO); "meta": facebook/sam3 itself. */
export type Sam3SourceKind = "mirror" | "meta";

export interface Sam3Found extends Sam3Check {
  source: Sam3SourceKind | null;
  repo: string | null;
}

export function sam3Mirror(deps: Pick<InstallDeps, "sam3Mirror">): { repo: string; revision: string } {
  return deps.sam3Mirror ?? { repo: SAM3_MIRROR_REPO, revision: SAM3_MIRROR_REVISION };
}

/**
 * SAM 3 in HF_HOME, from either source: each keeps its own folder, and both are held to the same files (sam3Pin).
 * The first that checks out; else the first that holds anything; else a result saying nothing is there.
 */
export async function findSam3(hfHome: string, deps: Pick<InstallDeps, "fs" | "platform" | "sam3Revision" | "sam3Files" | "sam3Mirror">, hash = false): Promise<Sam3Found> {
  const pin = sam3Pin(deps);
  const mirror = sam3Mirror(deps);
  const sources = [
    { source: "mirror" as const, repo: mirror.repo, revision: mirror.revision },
    { source: "meta" as const, repo: SAM3_REPO, revision: pin.revision },
  ];
  let partial: Sam3Found | null = null;
  let last: Sam3Check | null = null;
  for (const s of sources) {
    last = await checkSam3(hfHome, deps.fs, deps.platform, s.revision, pin.files, hash, s.repo);
    if (last.ok) return { ...last, source: s.source, repo: s.repo };
    if (last.present && !partial) partial = { ...last, source: s.source, repo: s.repo };
  }
  return partial ?? { ...(last as Sam3Check), source: null, repo: null };
}

/** The snapshot folder huggingface_hub keeps a revision in: <HF_HOME>/hub/models--org--name/snapshots/<revision>. */
export function snapshotDir(hfHome: string, spec: ModelSpec, platform: NodeJS.Platform): string {
  const p = pathApi(platform);
  return p.join(hfHome, "hub", `models--${spec.repo.replace("/", "--")}`, "snapshots", spec.revision);
}

export async function hashFile(file: string, fsx: FsOps, kind: "sha256" | "git", size: number): Promise<string> {
  const h = crypto.createHash(kind === "sha256" ? "sha256" : "sha1");
  if (kind === "git") h.update(`blob ${size}\0`);
  await new Promise<void>((resolve, reject) => {
    // 4 MB reads hash the 898 MB weights in about 4.5 s; the default 64 KB took 10.5 s (measured).
    const s = fsx.createReadStream(file, { highWaterMark: 4 << 20 });
    s.on("data", (c) => h.update(c));
    s.on("error", reject);
    s.on("end", () => resolve());
  });
  return h.digest("hex");
}

/** The sha256 of a file (read in 4 MB chunks). */
export async function sha256OfFile(file: string, fsx: FsOps = nodeFs): Promise<string> {
  return hashFile(file, fsx, "sha256", (await fsx.stat(file)).size);
}

export interface ModelCheck {
  model: ModelName;
  present: boolean;
  /** Present and every file's size (and, when hashed, its hash) as the manifest says. */
  ok: boolean;
  problems: string[];
}

/** Checks a model's files in HF_HOME: sizes always; with `hash`, the weights' sha256 and the JSON files' git blob ids. */
export async function checkModel(hfHome: string, name: ModelName, fsx: FsOps, platform: NodeJS.Platform, hash: boolean): Promise<ModelCheck> {
  const spec = MODELS[name];
  const r = await checkFiles(snapshotDir(hfHome, spec, platform), spec.files, fsx, platform, hash);
  return { model: name, ...r };
}

/** Checks files in dir against their manifest entries (see checkModel). */
export async function checkFiles(dir: string, files: ModelFile[], fsx: FsOps, platform: NodeJS.Platform, hash: boolean): Promise<Omit<ModelCheck, "model">> {
  const problems: string[] = [];
  let present = true;
  for (const f of files) {
    const file = pathApi(platform).join(dir, f.path);
    let size: number;
    try {
      size = (await fsx.stat(file)).size;
    } catch {
      present = false;
      problems.push(`${f.path} missing`);
      continue;
    }
    if (size !== f.bytes) {
      problems.push(`${f.path} is ${size} bytes, expected ${f.bytes}`);
      continue;
    }
    if (hash) {
      if (f.sha256) {
        const got = await hashFile(file, fsx, "sha256", size);
        if (got !== f.sha256) problems.push(`${f.path} sha256 ${got}, expected ${f.sha256}`);
      } else if (f.git_oid) {
        const got = await hashFile(file, fsx, "git", size);
        if (got !== f.git_oid) problems.push(`${f.path} git blob ${got}, expected ${f.git_oid}`);
      }
    }
  }
  return { present, ok: present && problems.length === 0, problems };
}

/**
 * Points refs/main at the pinned revision, so a helper that loads the repo without a revision, offline, finds this
 * snapshot (fetch with a commit id writes no ref). In a shared HF_HOME outside the root, only a missing ref is written.
 */
async function pinMainRef(layout: RootLayout, spec: Pick<ModelSpec, "repo" | "revision">, deps: InstallDeps): Promise<void> {
  const p = pathApi(deps.platform);
  const refs = p.join(layout.hfHome, "hub", `models--${spec.repo.replace("/", "--")}`, "refs");
  const main = p.join(refs, "main");
  let current: string | null = null;
  try {
    current = (await deps.fs.readFile(main)).toString("utf8").trim();
  } catch {
    current = null;
  }
  if (current === spec.revision) return;
  if (current !== null && !isInside(layout.hfHome, layout.root, deps.platform)) return;
  await deps.fs.mkdir(refs);
  await deps.fs.writeFile(main, spec.revision);
}

// ---------- removing ----------

export interface RemoveCounts {
  files: number;
  dirs: number;
  links: number;
}

/**
 * At most `max` filesystem calls at once. A venv holds about 20,000 files; one call after another took 172 s to add
 * up its size on Windows (each call waits for the virus scanner), so walks run calls side by side.
 */
export class Limiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

const WALK_CONCURRENCY = 32;

/**
 * Deletes `target` (which must be inside `root`): files and empty folders are removed, a symlink or junction is
 * removed itself and never followed, and nothing is touched outside the root. Read-only files are made writable first.
 */
export async function removeTree(
  target: string,
  root: string,
  deps: Pick<InstallDeps, "fs" | "platform">,
  counts: RemoveCounts = { files: 0, dirs: 0, links: 0 },
  limiter: Limiter = new Limiter(WALK_CONCURRENCY)
): Promise<RemoveCounts> {
  if (!isInside(target, root, deps.platform)) throw new InstallError("root_invalid", `Refused to delete ${target}: it is not inside ${root}`);
  const fsx = deps.fs;
  let st: fs.Stats;
  try {
    st = await limiter.run(() => fsx.lstat(target));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return counts;
    throw e;
  }
  if (st.isSymbolicLink()) {
    // Junctions read as symlinks too. unlink removes the link; a directory link on Windows may need rmdir.
    try {
      await limiter.run(() => fsx.unlink(target));
    } catch {
      await limiter.run(() => fsx.rmdir(target));
    }
    counts.links++;
    return counts;
  }
  if (st.isDirectory()) {
    const names = await limiter.run(() => fsx.readdir(target));
    await Promise.all(names.map((name) => removeTree(pathApi(deps.platform).join(target, name), root, deps, counts, limiter)));
    await limiter.run(() => fsx.rmdir(target));
    counts.dirs++;
    return counts;
  }
  try {
    await limiter.run(() => fsx.unlink(target));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw e;
    await limiter.run(async () => {
      await fsx.chmod(target, 0o666);
      await fsx.unlink(target);
    });
  }
  counts.files++;
  return counts;
}

// ---------- root checks ----------

/** Why a folder cannot be the root, or null. */
export function rootProblem(root: string, deps: Pick<InstallDeps, "platform" | "homedir">): string | null {
  const p = pathApi(deps.platform);
  if (!root || !p.isAbsolute(root)) return `The segmentation folder must be an absolute path, not "${root}".`;
  const resolved = p.resolve(root);
  if (p.parse(resolved).root === resolved) return `The segmentation folder cannot be a drive's top folder (${resolved}).`;
  if (deps.platform === "win32" && /^\\\\/.test(resolved)) return `The segmentation folder must be on a local drive, not a network share (${resolved}).`;
  const home = deps.homedir();
  if (home && (p.resolve(home) === resolved || isInside(home, resolved, deps.platform))) return `The segmentation folder cannot be the home folder or a folder above it (${resolved}).`;
  return null;
}

/** Names in the root this installer does not know (a user's files): an install refuses them, a remove keeps them. */
export async function unknownEntries(root: string, fsx: FsOps): Promise<string[]> {
  let names: string[];
  try {
    names = await fsx.readdir(root);
  } catch {
    return [];
  }
  const known = new Set<string>(KNOWN_ENTRIES);
  return names.filter((n) => !known.has(n));
}

// ---------- plan ----------

export interface PlanOptions {
  models?: SetupModelName[];
  device?: "auto" | "cpu";
  cacheDir?: string;
  hfHome?: string;
  /** Default: the helper's folder (panel/tools/segment). */
  lockDir?: string;
  timeouts?: Partial<StepTimeouts>;
  deps?: Partial<InstallDeps>;
  /** Refuse when the helper script is missing (default true; an install stopped before the weights does not need it). */
  requireHelper?: boolean;
}

export interface InstallPlan {
  ok: boolean;
  refusal?: { code: InstallErrorCode; message: string };
  root: string;
  supported: boolean;
  platform_key: PlatformKey | null;
  device: Device;
  backend: Backend;
  lock: { file: string; path: string } | null;
  models: SetupModelName[];
  /** Present when sam3 is among the models: what a person must know and do before it can be downloaded. */
  sam3?: { license: { name: string; url: string }; page: string; bytes: number; steps: string };
  gpu: GpuInfo | null;
  gpus: GpuInfo[];
  sizes: SizeEstimate | null;
  free_bytes: number | null;
  required_free_bytes: number | null;
  long_paths: LongPathCheck | null;
  notes: string[];
  /** One sentence for the consent question: what, how much, where. */
  summary: string;
}

function lockDirOf(helperScript: string | null, opts: { lockDir?: string }, platform: NodeJS.Platform): string | null {
  if (opts.lockDir) return opts.lockDir;
  return helperScript ? pathApi(platform).dirname(helperScript) : null;
}

/** What an install would do on this machine, and whether it may: platform, GPU, lock, sizes, disk, long paths. */
export async function planInstall(root: string, helperScript: string | null, opts: PlanOptions = {}): Promise<InstallPlan> {
  const deps = withDeps(opts.deps);
  const t = { ...DEFAULT_TIMEOUTS, ...(opts.timeouts ?? {}) };
  const p = pathApi(deps.platform);
  const notes: string[] = [];
  const base = (choice: BuildChoice | null): InstallPlan => ({
    ok: false,
    root,
    supported: choice?.supported ?? false,
    platform_key: choice?.platform_key ?? null,
    device: choice?.device ?? "cpu",
    backend: choice?.backend ?? "cpu",
    lock: null,
    models: [],
    gpu: choice?.gpu ?? null,
    gpus: [],
    sizes: null,
    free_bytes: null,
    required_free_bytes: null,
    long_paths: null,
    notes,
    summary: "",
  });
  const refuse = (plan: InstallPlan, code: InstallErrorCode, message: string): InstallPlan => ({ ...plan, ok: false, refusal: { code, message }, summary: message });

  const unsupported = unsupportedReason(deps.platform, deps.arch);
  if (unsupported) return refuse(base(null), "unsupported_platform", unsupported);
  const rp = rootProblem(root, deps);
  if (rp) return refuse(base(null), "root_invalid", rp);
  if (ckInstallProbe?.(root, deps.platform)) return refuse(base(null), "install_running", CK_RUNNING_MESSAGE(root));
  const otherInstall = otherProcessUses(root, deps.platform).filter((u) => /install/i.test(u));
  if (otherInstall.length) return refuse(base(null), "install_running", otherInstallMessage(root, otherInstall));

  const probe = await probeGpus(deps, t.probeMs);
  if (probe.error) notes.push(`nvidia-smi failed: ${probe.error}`);
  const choice = chooseBuild({ platform: deps.platform, arch: deps.arch, gpus: probe.gpus, device: opts.device });
  notes.push(...choice.notes);
  const plan = base(choice);
  plan.gpus = probe.gpus;
  if (!choice.lock) return refuse(plan, "unsupported_platform", choice.reason ?? "No lock file for this platform.");

  const models: SetupModelName[] = (opts.models && opts.models.length ? opts.models : [DEFAULT_MODEL[choice.device]]).filter((m, i, a) => a.indexOf(m) === i);
  const bad = models.filter((m) => m !== "sam3" && !MODEL_NAMES.includes(m));
  if (bad.length) return refuse(plan, "bad_request", `Unknown model(s) ${bad.join(", ")}: one of ${MODEL_NAMES.join(", ")}, sam3.`);
  const wantsSam3 = models.includes("sam3");
  // SAM 3 is installed beside SAM 2.1: SAM 2.1 is the fallback, and the self-test runs on it.
  if (wantsSam3 && !models.some((m) => m !== "sam3")) {
    models.unshift(DEFAULT_MODEL[choice.device]);
    notes.push(`SAM 2.1 ${DEFAULT_MODEL[choice.device]} is installed with SAM 3: it is the fallback for machines and jobs SAM 3 cannot run, and the install's self-test runs on it.`);
  }
  plan.models = models;
  const layout = rootLayout(root, deps.platform, { cacheDir: opts.cacheDir, hfHome: opts.hfHome });
  if (wantsSam3) {
    plan.sam3 = { license: { name: SAM3_LICENSE.name, url: SAM3_LICENSE.url }, page: SAM3_PAGE_URL, bytes: SAM3_BYTES, steps: SAM3_PANEL_STEPS };
    // Weights already here are only checked; a download needs an NVIDIA GPU. The Hugging Face login is not asked for
    // here: only the fallback needs it, and the weights step checks it then.
    const alreadyHere = (await findSam3(layout.hfHome, deps)).ok;
    if (!alreadyHere && choice.device !== "cuda") return refuse(plan, "sam3_device_unsupported", choice.device === "mps" ? SAM3_APPLE_MESSAGE : SAM3_NO_GPU_MESSAGE);
  }
  const lockDir = lockDirOf(helperScript, opts, deps.platform);
  // A lock folder given as an option is a folder on the machine that runs this, so join it with this machine's own
  // path rules: the target platform's (p) turned a POSIX folder into backslashes and lost the lock on macOS.
  const lockPath = lockDir ? (opts.lockDir ? path.join(opts.lockDir, choice.lock.file) : p.join(lockDir, choice.lock.file)) : null;
  plan.lock = lockPath ? { file: choice.lock.file, path: lockPath } : null;
  plan.sizes = estimateSizes(choice.lock, models);
  plan.required_free_bytes = requiredFreeBytes(plan.sizes);

  if (deps.platform === "win32") {
    const need = longPathNeed(layout, choice.lock);
    const enabled = need.needed ? await longPathsEnabled(deps, t.probeMs) : null;
    plan.long_paths = { deepest_chars: need.deepest, limit_chars: WIN_MAX_PATH_CHARS, needed: need.needed, enabled };
    if (need.needed && enabled !== true) {
      return refuse(
        plan,
        "long_paths",
        `The segmentation folder ${root} is too deep for Windows' path limit: torch's deepest file would be ${need.deepest} characters there, over ${WIN_MAX_PATH_CHARS}, and long paths are ${enabled === false ? "off" : "not known to be on"} (HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem LongPathsEnabled). ` +
          `Set the segment root setting to a short folder such as C:\\chroma-seg, or have an administrator set LongPathsEnabled to 1, then install again.`
      );
    }
    const venvDrive = /^([A-Za-z]):/.exec(layout.venv)?.[1]?.toUpperCase();
    const cacheDrive = /^([A-Za-z]):/.exec(layout.cacheDir)?.[1]?.toUpperCase();
    if (venvDrive && cacheDrive && venvDrive !== cacheDrive) notes.push(`The uv cache (${layout.cacheDir}) is on another drive than the venv: uv copies instead of hardlinking, so the packages take their space twice.`);
  }

  plan.free_bytes = await freeBytes(root, deps, t.probeMs);
  if (plan.free_bytes === null) notes.push(`Free space on ${root}'s drive could not be read; the install needs about ${gb(plan.required_free_bytes)}.`);
  else if (plan.free_bytes < plan.required_free_bytes) {
    return refuse(plan, "disk_space", `The install needs ${gb(plan.required_free_bytes)} free on ${root}'s drive and ${gb(plan.free_bytes)} is free. Free some space, or set the segment root setting to a folder on another drive.`);
  }

  if (!lockPath || !deps.fs.existsSync(lockPath)) return refuse(plan, "lock_missing", `The lock file ${choice.lock.file} is not in ${lockDir ?? "panel/tools/segment"}: this install of the extension is incomplete.`);

  const unknown = await unknownEntries(root, deps.fs);
  if (unknown.length > 0 && !deps.fs.existsSync(layout.marker)) {
    return refuse(plan, "root_not_empty", `${root} already holds files this installer did not make (${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ", ..." : ""}). Point the segment root setting at an empty or new folder.`);
  }
  if (opts.requireHelper !== false && (!helperScript || !deps.fs.existsSync(helperScript))) {
    return refuse(plan, "helper_missing", `The segmentation helper (panel/tools/segment/chroma_segment.py) is not in this install of the extension.`);
  }

  const s = plan.sizes;
  const what = choice.device === "cuda" ? `PyTorch ${choice.lock.torch} for ${choice.gpu?.name ?? "the NVIDIA GPU"}` : choice.device === "mps" ? `PyTorch ${choice.lock.torch} (Apple GPU through Metal)` : `PyTorch ${choice.lock.torch} (CPU only)`;
  plan.ok = true;
  const sam2 = models.filter((m) => m !== "sam3");
  plan.summary =
    `Downloads about ${gb(s.download_bytes)} (uv ${UV_VERSION}, Python ${PYTHON_VERSION}, ${what}, transformers ${PACKAGE_VERSIONS.transformers}, SAM 2.1 ${sam2.join(", ")} weights${wantsSam3 ? ` and SAM 3 (about ${gb(SAM3_BYTES)})` : ""}) ` +
    `and uses about ${gb(s.disk_bytes)} in ${root}. Every file is pinned and hash-checked; nothing is uploaded; remove deletes the folder.` +
    (wantsSam3 ? ` SAM 3 is Meta's, under the ${SAM3_LICENSE.name} (${SAM3_LICENSE.url}), not Apache-2.0 like SAM 2.1: use and distribution are allowed under its own terms, with trade-control restrictions. Its weights come from a public, unmodified copy of Meta's files (${sam3Mirror(deps).repo} on Hugging Face), and from ${SAM3_REPO} only if that copy is gone.` : "");
  return plan;
}

// ---------- install ----------

export interface InstallProgress {
  id: string;
  root: string;
  state: "running" | "done" | "failed" | "cancelled";
  step: StepName;
  /** 1-based position of the step in STEPS. */
  step_index: number;
  steps_total: number;
  /** Whole install, 0 to 100. */
  percent: number;
  /** While SAM 3 downloads: its own bytes, 0 to 100. */
  download_percent?: number;
  message: string;
  started_at: string;
  updated_at: string;
  error?: { code: InstallErrorCode; message: string };
}

export interface InstallOptions extends PlanOptions {
  /** Even when state.json says complete: delete the runtime (not the cache or the weights) and install again. */
  reinstall?: boolean;
  /** Stop after this step and leave state.json partial (diagnostics; an end-to-end run before the helper exists). */
  stopAfter?: StepName;
  onProgress?: (p: InstallProgress) => void;
}

export interface InstallOutcome {
  ok: boolean;
  root: string;
  status: "complete" | "partial";
  error?: { code: InstallErrorCode; step: StepName | null; message: string };
  already_installed?: boolean;
  stopped_after?: StepName;
  device?: Device;
  backend?: Backend;
  lock?: string;
  versions?: Versions | null;
  models?: SetupModelName[];
  selftest?: SelftestResult | null;
  notes: string[];
  seconds: number;
  log: string;
}

export interface InstallJob {
  id: string;
  root: string;
  promise: Promise<InstallOutcome>;
  progress(): InstallProgress;
  cancel(): void;
  /** For the panel's shutdown: kills the running program's tree without waiting (killTreeSync), then cancels. */
  killNow(): void;
}

const jobs = new Map<string, InstallJob>();

function rootKey(root: string, platform: NodeJS.Platform): string {
  const r = pathApi(platform).resolve(root);
  return platform === "win32" || platform === "darwin" ? r.toLowerCase() : r;
}

/** The install running for a root, if any. */
export function runningInstall(root: string, platform: NodeJS.Platform = process.platform): InstallProgress | null {
  const j = jobs.get(rootKey(root, platform));
  return j ? j.progress() : null;
}

function otherInstallMessage(root: string, uses: string[]): string {
  return `An install into ${root} is running (${uses.join(", ")}): wait for it to end. Nothing was installed.`;
}

/** Starts an install in the background; one per root at a time. Refusals end the job at once with ok false. */
export function startInstall(root: string, helperScript: string | null, opts: InstallOptions = {}): InstallJob {
  const deps = withDeps(opts.deps);
  const key = rootKey(root, deps.platform);
  const existing = jobs.get(key);
  if (existing && existing.progress().state === "running") throw new InstallError("install_running", `An install into ${root} is already running (job ${existing.id}).`);
  if (ckInstallProbe?.(root, deps.platform)) throw new InstallError("install_running", CK_RUNNING_MESSAGE(root));
  const otherInstall = otherProcessUses(root, deps.platform).filter((u) => /install/i.test(u));
  if (otherInstall.length) throw new InstallError("install_running", otherInstallMessage(root, otherInstall));

  const id = `seg-install-${deps.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const cancel = new CancelSignal();
  const startedMs = deps.now();
  const progress: InstallProgress = {
    id,
    root,
    state: "running",
    step: "preflight",
    step_index: 1,
    steps_total: STEPS.length,
    percent: 0,
    message: "Checking this machine",
    started_at: iso(startedMs),
    updated_at: iso(startedMs),
  };
  const report = (patch: Partial<InstallProgress>) => {
    Object.assign(progress, patch, { updated_at: iso(deps.now()) });
    try {
      opts.onProgress?.({ ...progress });
    } catch {
      // the caller's problem
    }
  };
  const job: InstallJob = {
    id,
    root,
    promise: Promise.resolve(null as unknown as InstallOutcome),
    progress: () => ({ ...progress }),
    cancel: () => cancel.cancel(),
    killNow: () => {
      for (const child of Array.from(cancel.children)) {
        if (child.pid !== undefined) killTreeSync(child.pid, deps);
      }
      cancel.cancel();
    },
  };
  jobs.set(key, job);
  // Other After Effects see this install in the folder's .in-use (file only: this process knows it from `jobs`). A folder not made yet is not made for it: the record starts once it exists.
  const endCrossUse = beginCrossProcessUse(root, "SAM install", deps.platform);
  // runInstall reports a step's failure as an outcome; anything thrown outside its steps (the root cannot be made, the
  // lock file cannot be read) ends the job the same way, so it never stays "running" and the promise never rejects.
  const failed = (e: unknown): InstallOutcome => ({
    ok: false,
    root,
    status: "partial",
    error: { code: e instanceof InstallError ? e.code : "internal", step: e instanceof InstallError ? e.step : progress.step, message: e instanceof Error ? e.message : String(e) },
    notes: [],
    seconds: Math.round((deps.now() - startedMs) / 100) / 10,
    log: rootLayout(root, deps.platform, { cacheDir: opts.cacheDir, hfHome: opts.hfHome }).log,
  });
  job.promise = runInstall(root, helperScript, opts, deps, cancel, report, startedMs).catch(failed).then((outcome) => {
    endCrossUse();
    report({
      state: outcome.ok ? "done" : outcome.error?.code === "cancelled" ? "cancelled" : "failed",
      percent: outcome.ok && !outcome.stopped_after ? 100 : progress.percent,
      message: outcome.ok ? (outcome.stopped_after ? `Stopped after ${outcome.stopped_after}` : "Installed") : outcome.error?.message ?? "Failed",
      error: outcome.error ? { code: outcome.error.code, message: outcome.error.message } : undefined,
    });
    return outcome;
  });
  return job;
}

/** Installs and waits for the end. */
export function install(root: string, helperScript: string | null, opts: InstallOptions = {}): Promise<InstallOutcome> {
  return startInstall(root, helperScript, opts).promise;
}

/**
 * The panel is shutting down: kills every running install's program tree at once and cancels it (on Windows uv and
 * Python would outlive Node). Synchronous, for worker.ts onSegmentShutdown. Returns how many installs it stopped.
 */
export function killInstallsSync(): number {
  let n = 0;
  for (const job of Array.from(jobs.values())) {
    if (job.progress().state !== "running") continue;
    job.killNow();
    n++;
  }
  return n;
}

/** Cancels the running install into root: kills the running program's tree, leaves state.json partial. */
export async function cancelInstall(root: string, opts: { platform?: NodeJS.Platform; waitMs?: number } = {}): Promise<{ cancelled: boolean; progress: InstallProgress | null }> {
  const platform = opts.platform ?? process.platform;
  const job = jobs.get(rootKey(root, platform));
  if (!job || job.progress().state !== "running") return { cancelled: false, progress: job ? job.progress() : null };
  job.cancel();
  await Promise.race([job.promise, new Promise((r) => setTimeout(r, opts.waitMs ?? 30_000).unref?.())]);
  return { cancelled: true, progress: job.progress() };
}

/**
 * What the steps both installs share (uv, Python, the venv's packages, running a program) need: SAM's runInstall and
 * CorridorKey's (ck-install.ts) each build one. `steps` and `weights` are the install's own list and shares.
 */
export interface SharedCtx {
  deps: InstallDeps;
  layout: RootLayout;
  t: StepTimeouts;
  cancel: CancelSignal;
  log: (text: string) => void;
  report: (patch: Partial<InstallProgress>) => void;
  steps?: StepName[];
  weights?: Record<StepName, number>;
}

interface Ctx extends SharedCtx {
  state: InstallState;
  flushLog: () => Promise<void>;
  notes: string[];
}

function stepBase(ctx: SharedCtx, step: StepName): number {
  const steps = ctx.steps ?? STEPS;
  const weights = ctx.weights ?? STEP_WEIGHT;
  let s = 0;
  for (const n of steps) {
    if (n === step) break;
    s += weights[n];
  }
  return s;
}

export function stepProgress(ctx: SharedCtx, step: StepName, fraction: number, message?: string): void {
  const f = Math.min(1, Math.max(0, fraction));
  const steps = ctx.steps ?? STEPS;
  const weights = ctx.weights ?? STEP_WEIGHT;
  const patch: Partial<InstallProgress> = { step, step_index: steps.indexOf(step) + 1, percent: Math.round((stepBase(ctx, step) + weights[step] * f) * 10) / 10 };
  if (message) patch.message = message;
  if (step !== "weights") patch.download_percent = undefined;
  ctx.report(patch);
}

async function saveState(ctx: Ctx): Promise<void> {
  ctx.state.updated_at = iso(ctx.deps.now());
  await writeJsonAtomic(ctx.layout.state, ctx.state, ctx.deps.fs);
}

export function exitError(step: StepName, code: InstallErrorCode, r: RunResult): InstallError {
  const tail = r.stderr.concat(r.stdout).slice(-6).join(" | ").slice(0, 900);
  return new InstallError(code, `${step} failed (exit ${r.code}): ${tail || "no output"}`, step);
}

/**
 * Runs a program for a step; a non-zero exit is an InstallError with the program's last lines. With returnOnExit the
 * result comes back whatever the exit code (cancel and timeout still throw), for a caller that reads the program's own
 * answer: the helper exits 1 when it answers with ok:false.
 */
export async function runStep(ctx: SharedCtx, step: StepName, code: InstallErrorCode, file: string, args: string[], env: Record<string, string>, timeoutMs: number, onLine?: (line: string, stream: "stdout" | "stderr") => void, returnOnExit = false): Promise<RunResult> {
  ctx.log(`$ ${[file, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}\n`);
  ctx.log(`  env: ${Object.keys(env).filter((k) => /^(UV_|HF_|TORCH_|CUDA_|PYTORCH_|TEMP|TMP|HOME|XDG_|PATH$)/.test(k)).map((k) => `${k}=${env[k]}`).join(" ")}\n`);
  const r = await runProgram(ctx.deps, file, args, {
    env,
    cwd: ctx.layout.root,
    timeoutMs,
    cancel: ctx.cancel,
    onLine: (line, stream) => {
      ctx.log(`  ${stream === "stderr" ? "!" : ">"} ${line}\n`);
      onLine?.(line, stream);
    },
  }, ctx.t.killGraceMs);
  ctx.log(`  exit ${r.code}${r.signal ? ` (${r.signal})` : ""}${r.timedOut ? " (timed out)" : ""}${r.cancelled ? " (cancelled)" : ""}\n`);
  if (r.cancelled || ctx.cancel.cancelled) throw new InstallError("cancelled", `Cancelled during ${step}`, step);
  if (r.timedOut) throw new InstallError("timeout", `${step} took longer than ${Math.round(timeoutMs / 1000)} s and was stopped`, step);
  if (r.code !== 0 && !returnOnExit) throw exitError(step, code, r);
  return r;
}

/** A folder just unpacked can be held open for a moment by a virus scanner on Windows: rename tries a few times. */
export async function renameRetry(fsx: FsOps, from: string, to: string, tries = 5, delayMs = 400): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await fsx.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= tries || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw e;
      await new Promise((r) => setTimeout(r, delayMs * i));
    }
  }
}

/** Whether a path exists as anything, a dangling link included. */
export async function lexists(fsx: FsOps, p: string): Promise<boolean> {
  try {
    await fsx.lstat(p);
    return true;
  } catch {
    return false;
  }
}

export function lastJson(lines: string[]): Record<string, unknown> | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith("{")) continue;
    try {
      const j = JSON.parse(l) as unknown;
      if (j && typeof j === "object" && "ok" in (j as Record<string, unknown>)) return j as Record<string, unknown>;
    } catch {
      // not a protocol line
    }
  }
  return null;
}

/**
 * Clean start: deletes what the install rebuilds (uv, py, venv, bin, tmp, state), keeps the cache and the weights.
 * While CorridorKey is in the root (ck/ exists) uv and py are not deleted: its venv runs on that Python, and
 * ensureUv / ensurePython reuse them when they work.
 */
async function cleanStart(ctx: Ctx): Promise<string[]> {
  const removed: string[] = [];
  const keepShared = sharedWithCk(ctx.layout.root, ctx.deps);
  for (const name of INSTALL_ENTRIES) {
    if (keepShared && (name === "uv" || name === "py")) continue;
    const target = pathApi(ctx.deps.platform).join(ctx.layout.root, name);
    if (!(await lexists(ctx.deps.fs, target))) continue;
    await removeTree(target, ctx.layout.root, ctx.deps);
    removed.push(name);
  }
  return removed;
}

/**
 * uv in the root: left as it is when it is already there and answers `--version` with the pinned version (the other
 * install in this root, SAM or CorridorKey, may have made it and its venv's tools depend on it); otherwise downloaded,
 * checked against the release's sha256 and unpacked. A uv that is there but does not work is replaced.
 */
export async function ensureUv(ctx: SharedCtx, platform: PlatformKey): Promise<void> {
  const { deps, layout } = ctx;
  if (deps.fs.existsSync(layout.uvExe)) {
    try {
      const v = await runProgram(deps, layout.uvExe, ["--version"], { env: uvEnv(deps, layout), timeoutMs: ctx.t.uvMs, cancel: ctx.cancel }, ctx.t.killGraceMs);
      const text = v.stdout.join(" ").trim();
      if (v.code === 0 && new RegExp(`^uv ${UV_VERSION.replace(/\./g, "\\.")}\\b`).test(text)) {
        ctx.log(`uv: already in ${layout.uvDir} (${text}), kept\n`);
        stepProgress(ctx, "uv", 1, `uv ${UV_VERSION} is already installed`);
        return;
      }
      ctx.log(`uv: ${layout.uvExe} says "${text}" (exit ${v.code}), replacing it\n`);
    } catch (e) {
      ctx.log(`uv: ${layout.uvExe} did not run (${e instanceof Error ? e.message : String(e)}), replacing it\n`);
    }
    if (ctx.cancel.cancelled) throw new InstallError("cancelled", "Cancelled during uv", "uv");
    await removeTree(layout.uvDir, layout.root, deps);
  }
  await stepUv(ctx, platform);
}

/** Python in the root: `uv python install` does nothing when that Python is already there, so a shared one is kept as it is. */
export async function ensurePython(ctx: SharedCtx): Promise<void> {
  stepProgress(ctx, "python", 0, `Installing Python ${PYTHON_VERSION}`);
  await runStep(ctx, "python", "python_failed", ctx.layout.uvExe, ["python", "install", PYTHON_VERSION, "--no-bin", "--no-registry"], uvEnv(ctx.deps, ctx.layout), ctx.t.pythonMs);
}

async function stepUv(ctx: SharedCtx, platform: PlatformKey): Promise<void> {
  const { deps, layout } = ctx;
  const p = pathApi(deps.platform);
  const asset = UV_ASSETS[platform];
  const dlDir = p.join(layout.tmp, "downloads");
  await deps.fs.mkdir(dlDir);
  const archive = p.join(dlDir, p.basename(new URL(asset.url).pathname));
  stepProgress(ctx, "uv", 0, `Downloading uv ${UV_VERSION} (${(asset.bytes / 1e6).toFixed(0)} MB)`);
  ctx.log(`download ${asset.url} -> ${archive} (sha256 ${asset.sha256})\n`);
  const res = await deps.download({
    url: asset.url,
    dest: archive,
    sha256: asset.sha256,
    bytes: asset.bytes,
    cancel: ctx.cancel,
    timeouts: { connectMs: ctx.t.downloadConnectMs, idleMs: ctx.t.downloadIdleMs, totalMs: ctx.t.downloadTotalMs },
    onProgress: (done, total) => stepProgress(ctx, "uv", total ? (0.7 * done) / total : 0),
  });
  ctx.log(`  ${res.bytes} bytes from ${res.url}, sha256 ok\n`);
  const tar = systemTool(deps, "tar");
  if (!tar) throw new InstallError("extract_failed", "No system tar (Windows: %SystemRoot%\\System32\\tar.exe; macOS and Linux: /usr/bin/tar).", "uv");
  const partial = p.join(layout.root, "uv.partial");
  if (deps.fs.existsSync(partial)) await removeTree(partial, layout.root, deps);
  await deps.fs.mkdir(partial);
  const args = asset.archive === "zip" ? ["-x", "-f", archive, "-C", partial] : ["-x", "-z", "-f", archive, "-C", partial, "--strip-components", String(asset.strip)];
  await runStep(ctx, "uv", "extract_failed", tar, args, baseEnv(deps, layout), ctx.t.extractMs);
  const exe = p.join(partial, asset.exe);
  if (!deps.fs.existsSync(exe)) throw new InstallError("extract_failed", `uv's archive did not hold ${asset.exe}`, "uv");
  if (deps.platform !== "win32") await deps.fs.chmod(exe, 0o755);
  await renameRetry(deps.fs, partial, layout.uvDir);
  await deps.fs.unlink(archive).catch(() => undefined);
  const v = await runStep(ctx, "uv", "uv_failed", layout.uvExe, ["--version"], uvEnv(deps, layout), ctx.t.uvMs);
  const line = v.stdout.join(" ").trim();
  if (!new RegExp(`^uv ${UV_VERSION.replace(/\./g, "\\.")}\\b`).test(line)) throw new InstallError("uv_failed", `uv says "${line}", expected uv ${UV_VERSION}`, "uv");
}

export async function stepPackages(ctx: SharedCtx, lockSpec: Pick<LockSpec, "index_url" | "extra_index_urls" | "index_strategy" | "torch" | "download_bytes">, lockPath: string, what = "transformers"): Promise<void> {
  const { deps, layout } = ctx;
  const args = [
    "pip", "install",
    "--python", layout.venvPython,
    "--require-hashes",
    "--no-build",
    "--strict",
    "-r", lockPath,
    "--index-url", lockSpec.index_url,
    ...lockSpec.extra_index_urls.flatMap((u) => ["--extra-index-url", u]),
    "--index-strategy", lockSpec.index_strategy,
  ];
  let announced = 0;
  let downloaded = 0;
  stepProgress(ctx, "packages", 0, `Installing PyTorch ${lockSpec.torch} and ${what} (${gb(lockSpec.download_bytes)} to download)`);
  await runStep(ctx, "packages", "packages_failed", layout.uvExe, args, uvEnv(deps, layout), ctx.t.packagesMs, (line) => {
    const l = line.trim();
    if (/^Resolved \d+ packages?/.test(l)) stepProgress(ctx, "packages", 0.03, l);
    else if (/^Downloading \S+/.test(l)) {
      announced++;
      stepProgress(ctx, "packages", 0.03 + (0.87 * downloaded) / Math.max(announced, 1), l);
    } else if (/^Downloaded \S+/.test(l)) {
      downloaded++;
      stepProgress(ctx, "packages", 0.03 + (0.87 * downloaded) / Math.max(announced, 1), l);
    } else if (/^Prepared \d+ packages?/.test(l)) stepProgress(ctx, "packages", 0.9, l);
    else if (/^Installed \d+ packages?/.test(l)) stepProgress(ctx, "packages", 1, l);
  });
}

/**
 * Deletes a model's downloaded folder (blobs, snapshots, refs) after its hashes failed: the helper's model_cached()
 * only checks that the files exist, so a later run would load the unverified file. Only inside the install root; a
 * shared HF_HOME outside it is left alone and the log says so.
 */
async function discardWeights(ctx: Ctx, spec: ModelSpec): Promise<void> {
  const { deps, layout } = ctx;
  const dir = pathApi(deps.platform).join(layout.hfHome, "hub", `models--${spec.repo.replace("/", "--")}`);
  if (!isInside(dir, layout.root, deps.platform)) {
    ctx.log(`weights ${spec.repo}: failed its hashes but lives outside ${layout.root} (${dir}); left in place, delete it by hand
`);
    return;
  }
  try {
    await removeTree(dir, layout.root, deps);
    ctx.log(`weights ${spec.repo}: failed its hashes, deleted ${dir}
`);
  } catch (e) {
    ctx.log(`weights ${spec.repo}: failed its hashes and could not be deleted (${e instanceof Error ? e.message : String(e)}): delete ${dir} by hand
`);
  }
}

/** One run of the helper's SAM 3 fetch from one source. The answer is its last line. */
async function fetchSam3(ctx: Ctx, helperScript: string, source: Sam3SourceKind, revision: string, before: number, total: number): Promise<Record<string, unknown> | null> {
  const { deps, layout } = ctx;
  // The public copy needs no login, so the helper is not told where one is.
  const env = helperRunEnv(deps, layout, true, source === "meta");
  const r = await runStep(ctx, "weights", "fetch_failed", layout.venvPython, ["-I", "-u", helperScript, "fetch", "--model", "sam3", "--source", source, "--revision", revision], env, ctx.t.fetchMs, (line, stream) => {
    if (stream !== "stdout" || !line.startsWith("{")) return;
    try {
      const j = JSON.parse(line) as { event?: string; done?: number; total?: number; unit?: string };
      // Bytes only: a bar that counts files would make the figure jump.
      if (j.event !== "progress" || typeof j.done !== "number" || (j.unit !== undefined && j.unit !== "B")) return;
      const of = j.unit === "B" ? SAM3_BYTES : j.total;
      if (typeof of !== "number" || of <= 0) return;
      const fraction = Math.min(1, j.done / of);
      ctx.report({ download_percent: Math.floor(fraction * 100) });
      stepProgress(ctx, "weights", (before + SAM3_BYTES * fraction) / total);
    } catch {
      // not a protocol line
    }
  }, true);
  // The helper exits 1 with an {"ok": false, "error": ...} line; that answer is what the caller acts on.
  const answer = lastJson(r.stdout);
  if (r.code !== 0 && !(answer && answer.ok === false && typeof answer.error === "string")) throw exitError("weights", "fetch_failed", r);
  return answer;
}

/**
 * SAM 3's weights: what is already there is checked against the manifest (sizes and hashes) and kept when it matches.
 * Otherwise the public copy is fetched at its pinned commit. Only when that copy is gone (not when the network fails)
 * does it go to facebook/sam3, behind the login and access checks. sam3.pt is in neither list of files. The helper
 * checks a download against the hub's own sizes and hashes, and this checks it against the manifest's.
 */
async function stepSam3Weights(ctx: Ctx, helperScript: string, before: number, total: number): Promise<void> {
  const { deps, layout } = ctx;
  const { revision: metaRevision, files } = sam3Pin(deps);
  let check = await findSam3(layout.hfHome, deps, true);
  if (check.ok) {
    ctx.log(`weights sam3: already in ${layout.hfHome} from ${check.repo} at ${check.revision}${files ? ", sizes and hashes ok" : ""}\n`);
  } else {
    const mirror = sam3Mirror(deps);
    let source: Sam3SourceKind = "mirror";
    let repo = mirror.repo;
    let revision = mirror.revision;
    stepProgress(ctx, "weights", before / total, `Downloading SAM 3 (about ${(SAM3_BYTES / 1e6).toFixed(0)} MB)`);
    ctx.log(`weights sam3: from the public copy ${repo} at ${revision}, without a login\n`);
    let final = await fetchSam3(ctx, helperScript, source, revision, before, total);
    if (final && final.ok === false && final.error === "mirror_gone") {
      ctx.log(`weights sam3: the public copy is gone (${String(final.message ?? "")}); trying ${SAM3_REPO}\n`);
      const why = await sam3Refusal(deps, layout, helperScript, ctx.notes);
      if (why || !metaRevision) throw new InstallError(why?.code ?? "sam3_revision_unset", `The public copy of SAM 3 (${mirror.repo}) is gone. ${why?.message ?? SAM3_REVISION_MESSAGE}`, "weights");
      source = "meta";
      repo = SAM3_REPO;
      revision = metaRevision;
      final = await fetchSam3(ctx, helperScript, source, revision, before, total);
    }
    if (final && final.ok === false) {
      const code = String(final.error ?? "");
      if (code === "hf_login_missing" || code === "hf_access_missing" || code === "sam3_revision_unset") {
        throw new InstallError(code, code === "hf_login_missing" ? HF_LOGIN_MESSAGE : code === "hf_access_missing" ? HF_ACCESS_MESSAGE : SAM3_REVISION_MESSAGE, "weights");
      }
      throw new InstallError("fetch_failed", `The download of SAM 3 from ${repo} failed: ${code} ${String(final.message ?? "")}`.trim(), "weights");
    }
    const problems = Array.isArray(final?.problems) ? (final!.problems as unknown[]).map(String) : [];
    // verified null: the helper could not ask the hub at all (network, rate limit). That says nothing against the
    // files, so with this build's pinned hashes they are checked against those below instead of being thrown away.
    const hubUnasked = !!final && final.verified === null && problems.length === 0;
    if (hubUnasked && files) {
      ctx.log(`weights sam3: Hugging Face could not be asked for its sizes and hashes (${String(final!.hub_error ?? "no reason given")}); checking against the manifest's instead\n`);
    } else if (!final || final.verified !== true || problems.length > 0) {
      await discardWeights(ctx, { repo } as ModelSpec);
      const why = hubUnasked ? `Hugging Face could not be asked (${String(final!.hub_error ?? "no reason given")}) and this build pins no hashes to check against` : problems.join("; ") || "no verification came back";
      throw new InstallError("weights_mismatch", `SAM 3 from ${repo} at ${revision} could not be checked against Hugging Face's sizes and hashes: ${why}`, "weights");
    }
    const got = await checkSam3(layout.hfHome, deps.fs, deps.platform, revision, files, true, repo);
    if (!got.ok) {
      await discardWeights(ctx, { repo } as ModelSpec);
      throw new InstallError("weights_mismatch", `SAM 3 from ${repo} at ${revision} ${files ? "does not match the manifest" : "is not complete"} in ${layout.hfHome}: ${got.problems.join("; ")}`, "weights");
    }
    check = { ...got, source, repo };
  }
  const repo = check.repo as string;
  const revision = check.revision as string;
  await pinMainRef(layout, { repo, revision }, deps);
  ctx.state.sam3 = { repo, revision, source: check.source as Sam3SourceKind, bytes: check.bytes, verified_at: iso(deps.now()), ...(ctx.state.sam3?.selftest ? { selftest: ctx.state.sam3.selftest } : {}) };
  await saveState(ctx);
  stepProgress(ctx, "weights", (before + SAM3_BYTES) / total, "SAM 3 checked");
}

async function stepWeights(ctx: Ctx, helperScript: string, models: SetupModelName[]): Promise<void> {
  const { deps, layout } = ctx;
  const bytesOf = (m: SetupModelName): number => (m === "sam3" ? SAM3_BYTES : MODELS[m].bytes);
  const total = models.reduce((s, m) => s + bytesOf(m), 0);
  let before = 0;
  for (const m of models) {
    if (m === "sam3") {
      await stepSam3Weights(ctx, helperScript, before, total);
      before += SAM3_BYTES;
      continue;
    }
    const spec = MODELS[m];
    const existing = await deps.checkModel(layout.hfHome, m, true);
    if (!existing.ok) {
      stepProgress(ctx, "weights", before / total, `Downloading SAM 2.1 ${m} (${(spec.bytes / 1e6).toFixed(0)} MB)`);
      const r = await runStep(ctx, "weights", "fetch_failed", layout.venvPython, ["-I", "-u", helperScript, "fetch", "--model", m, "--revision", spec.revision], helperRunEnv(deps, layout, true), ctx.t.fetchMs, (line, stream) => {
        if (stream !== "stdout" || !line.startsWith("{")) return;
        try {
          const j = JSON.parse(line) as { event?: string; done?: number; total?: number };
          if (j.event === "progress" && typeof j.done === "number" && typeof j.total === "number" && j.total > 0) {
            stepProgress(ctx, "weights", (before + (spec.bytes * Math.min(j.done, j.total)) / j.total) / total);
          }
        } catch {
          // not a protocol line
        }
      });
      const final = lastJson(r.stdout);
      if (final && final.ok === false) throw new InstallError("fetch_failed", `fetch ${m}: ${String(final.error ?? "")} ${String(final.message ?? "")}`.trim(), "weights");
    } else {
      ctx.log(`weights ${m}: already in ${layout.hfHome} at ${spec.revision}, hashes ok\n`);
    }
    const check = existing.ok ? existing : await deps.checkModel(layout.hfHome, m, true);
    if (!check.ok) {
      await discardWeights(ctx, spec);
      throw new InstallError("weights_mismatch", `SAM 2.1 ${m} at ${spec.revision} does not match the manifest: ${check.problems.join("; ")}`, "weights");
    }
    await pinMainRef(layout, spec, deps);
    ctx.state.models[m] = { repo: spec.repo, revision: spec.revision, bytes: spec.bytes, verified_at: iso(deps.now()) };
    await saveState(ctx);
    before += spec.bytes;
    stepProgress(ctx, "weights", before / total, `SAM 2.1 ${m} checked`);
  }
}

async function stepSelftest(ctx: Ctx, helperScript: string, model: ModelName, device: Device): Promise<SelftestResult> {
  const { deps, layout } = ctx;
  stepProgress(ctx, "selftest", 0, `Self-test: SAM 2.1 ${model} on ${device} (a cold start can take a minute)`);
  let r: RunResult;
  try {
    const gpu = device === "cuda" ? await helperGpu(ctx.state.gpu ?? null, deps) : null;
    r = await runStep(ctx, "selftest", "selftest_failed", layout.venvPython, ["-I", "-u", helperScript, "selftest", "--model", model, "--device", device], helperRunEnv(deps, layout, false, false, gpu), ctx.t.selftestMs);
  } catch (e) {
    if (e instanceof InstallError && e.code === "selftest_failed" && device === "cuda") {
      e.message += ". If this is a CUDA error, update the NVIDIA driver, or install the CPU build (device cpu).";
    }
    throw e;
  }
  const j = lastJson(r.stdout);
  const res: SelftestResult = {
    ok: j?.ok === true,
    iou: typeof j?.iou === "number" ? (j.iou as number) : null,
    model: typeof j?.model === "string" ? (j.model as string) : null,
    device: typeof j?.device === "string" ? (j.device as string) : null,
    dtype: typeof j?.dtype === "string" ? (j.dtype as string) : null,
    seconds: typeof j?.seconds === "number" ? (j.seconds as number) : null,
    at: iso(deps.now()),
  };
  if (!res.ok || res.iou === null || res.iou < 0.9) throw new InstallError("selftest_failed", `Self-test failed: ${j ? JSON.stringify(j).slice(0, 400) : "no result line"}`, "selftest");
  if (res.device && res.device !== device) throw new InstallError("selftest_failed", `Self-test ran on ${res.device}, not ${device}: the ${device} build cannot use this machine's GPU.`, "selftest");
  stepProgress(ctx, "selftest", 1, `Self-test passed (IoU ${res.iou})`);
  return res;
}

/**
 * SAM 3's own self-test (the synthetic clip's red disc from a box and from the phrase "red circle", both iou >= 0.9 on
 * every frame, and the kernel stand-in; 0.988 and 0.993 measured with the real weights): its outcome is kept in the
 * state and does not fail the install, as SAM 2.1 still works. A failure is recorded and said, and ae_segment does not
 * choose SAM 3 on its own while it stands.
 */
async function stepSam3Selftest(ctx: Ctx, helperScript: string, device: Device): Promise<void> {
  const { deps, layout } = ctx;
  if (!ctx.state.sam3) return;
  stepProgress(ctx, "selftest", 0.5, `Self-test: SAM 3 on ${device}`);
  let message: string | null = null;
  let ok = false;
  let iou: number | null = null;
  try {
    const gpu = device === "cuda" ? await helperGpu(ctx.state.gpu ?? null, deps) : null;
    const r = await runStep(ctx, "selftest", "selftest_failed", layout.venvPython, ["-I", "-u", helperScript, "selftest", "--model", "sam3", "--device", device], helperRunEnv(deps, layout, false, false, gpu), ctx.t.selftestMs);
    const j = lastJson(r.stdout);
    ok = j?.ok === true;
    iou = typeof j?.iou === "number" ? (j.iou as number) : null;
    if (!ok) message = j ? JSON.stringify(j).slice(0, 300) : "no result line";
  } catch (e) {
    // A cancel is not a self-test result: it ends the install as cancelled, like a cancel in any other step.
    if ((e instanceof InstallError && e.code === "cancelled") || ctx.cancel.cancelled) throw e;
    message = e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
  }
  ctx.state.sam3.selftest = { ok, iou, message, at: iso(deps.now()) };
  if (!ok) ctx.notes.push(`SAM 3 was downloaded but its self-test failed (${message}); ae_segment will not pick it on its own until a self-test passes. SAM 2.1 is unaffected.`);
  await saveState(ctx);
}

export async function openLog(deps: InstallDeps, layout: RootLayout): Promise<{ log: (s: string) => void; flush: () => Promise<void> }> {
  await deps.fs.mkdir(layout.logs);
  const old = `${layout.log}.1`;
  if (deps.fs.existsSync(layout.log)) {
    await deps.fs.unlink(old).catch(() => undefined);
    await deps.fs.rename(layout.log, old).catch(() => undefined);
  }
  await deps.fs.writeFile(layout.log, "");
  let buffer = "";
  let chain: Promise<void> = Promise.resolve();
  const flush = () => {
    if (!buffer) return chain;
    const text = buffer;
    buffer = "";
    chain = chain.then(() => deps.fs.appendFile(layout.log, text)).catch(() => undefined);
    return chain;
  };
  const timer = setInterval(() => void flush(), 1000);
  timer.unref?.();
  return {
    log: (s: string) => {
      buffer += s;
      if (buffer.length > 64 * 1024) void flush();
    },
    flush: async () => {
      await flush();
      clearInterval(timer);
    },
  };
}

function versionsFor(lockSpec: LockSpec): Versions {
  return {
    uv: UV_VERSION,
    python: PYTHON_VERSION,
    torch: lockSpec.torch,
    torchvision: lockSpec.torchvision,
    transformers: PACKAGE_VERSIONS.transformers,
    accelerate: PACKAGE_VERSIONS.accelerate,
    huggingface_hub: PACKAGE_VERSIONS["huggingface-hub"],
    numpy: PACKAGE_VERSIONS.numpy,
    pillow: PACKAGE_VERSIONS.pillow,
  };
}

async function runInstall(
  root: string,
  helperScript: string | null,
  opts: InstallOptions,
  deps: InstallDeps,
  cancel: CancelSignal,
  report: (patch: Partial<InstallProgress>) => void,
  startedMs: number
): Promise<InstallOutcome> {
  const t: StepTimeouts = { ...DEFAULT_TIMEOUTS, ...(opts.timeouts ?? {}) };
  const layout = rootLayout(root, deps.platform, { cacheDir: opts.cacheDir, hfHome: opts.hfHome });
  const notes: string[] = [];
  const outcome = (o: Partial<InstallOutcome> & Pick<InstallOutcome, "ok" | "status">): InstallOutcome => ({
    root,
    notes,
    seconds: Math.round((deps.now() - startedMs) / 100) / 10,
    log: layout.log,
    ...o,
  });

  // Preflight: nothing is written before it passes.
  report({ step: "preflight", step_index: 1, message: "Checking this machine" });
  const lateStepsNeeded = !opts.stopAfter || STEPS.indexOf(opts.stopAfter) >= STEPS.indexOf("weights");
  const plan = await planInstall(root, helperScript, { ...opts, deps, requireHelper: lateStepsNeeded });
  notes.push(...plan.notes);
  const lockSpec = plan.platform_key ? lockFor(plan.platform_key, plan.backend) : null;
  if (plan.refusal || !plan.lock || !lockSpec) {
    const r = plan.refusal ?? { code: "internal" as InstallErrorCode, message: "No plan" };
    return outcome({ ok: false, status: "partial", error: { code: r.code, step: "preflight", message: r.message } });
  }
  if (cancel.cancelled) return outcome({ ok: false, status: "partial", error: { code: "cancelled", step: "preflight", message: "Cancelled before the install started" } });

  const lockText = (await deps.fs.readFile(plan.lock.path)).toString("utf8");
  if (!new RegExp(`^torch==${lockSpec.torch.replace(/[.+]/g, "\\$&")} `, "m").test(lockText)) {
    return outcome({ ok: false, status: "partial", error: { code: "lock_mismatch", step: "preflight", message: `${plan.lock.file} does not pin torch ${lockSpec.torch} as the manifest says: regenerate it (scripts/compile-segment-locks.sh).` } });
  }
  const lockSha = crypto.createHash("sha256").update(lockText).digest("hex");

  // A finished install with the same lock only fetches the models it lacks; with all of them it changes nothing.
  const prior = await readState(layout.state, deps.fs);
  const priorComplete = prior?.status === "complete" && deps.fs.existsSync(layout.venvPython) && deps.fs.existsSync(layout.uvExe);
  const addOnly = !!prior && priorComplete && !opts.reinstall && prior.lock?.file === plan.lock.file;
  const missingOf = async (list: SetupModelName[]): Promise<SetupModelName[]> => {
    const out: SetupModelName[] = [];
    for (const m of list) {
      const ok = m === "sam3" ? (await findSam3(layout.hfHome, deps)).ok : (await deps.checkModel(layout.hfHome, m, false)).ok;
      if (!ok) out.push(m);
    }
    return out;
  };
  if (addOnly && prior) {
    const missing = await missingOf(plan.models);
    if (missing.length === 0) {
      return outcome({ ok: true, status: "complete", already_installed: true, device: prior.device ?? undefined, backend: prior.backend ?? undefined, lock: prior.lock?.file, versions: prior.versions, models: plan.models, selftest: prior.selftest });
    }
  }

  await deps.fs.mkdir(layout.root);
  if (!deps.fs.existsSync(layout.marker)) await deps.fs.writeFile(layout.marker, JSON.stringify({ made_by: "chroma-ae-mcp segmentation installer", at: iso(deps.now()) }) + "\n");
  const { log, flush } = await openLog(deps, layout);
  log(`chroma-ae-mcp segmentation runtime install ${iso(startedMs)}\nroot ${root}\nplan ${JSON.stringify({ device: plan.device, backend: plan.backend, lock: plan.lock.file, models: plan.models, gpu: plan.gpu, notes: plan.notes })}\n`);
  const state: InstallState = addOnly && prior
    ? { ...prior, phase: "running", updated_at: iso(deps.now()), error: null }
    : {
        schema: 1,
        status: "partial",
        phase: "running",
        started_at: iso(startedMs),
        updated_at: iso(startedMs),
        platform: plan.platform_key,
        device: plan.device,
        backend: plan.backend,
        gpu: plan.gpu,
        lock: { file: plan.lock.file, sha256: lockSha },
        versions: null,
        models: {},
        selftest: null,
        steps: {},
        error: null,
        paths: { python: layout.venvPython, uv: layout.uvExe, cache: layout.cacheDir, hf_home: layout.hfHome },
      };
  const ctx: Ctx = { deps, layout, t, cancel, state, log, flushLog: flush, report, notes };

  let current: StepName = "preflight";
  const begin = async (step: StepName) => {
    if (cancel.cancelled) throw new InstallError("cancelled", `Cancelled before ${step}`, step);
    current = step;
    state.steps[step] = { state: "running", started_at: iso(deps.now()) };
    await saveState(ctx);
    stepProgress(ctx, step, 0);
    log(`\n== ${step} ${iso(deps.now())}\n`);
  };
  const end = async (step: StepName, how: StepRecord["state"] = "done") => {
    const rec = state.steps[step];
    if (rec) {
      rec.state = how;
      rec.ended_at = iso(deps.now());
      rec.seconds = Math.round((Date.parse(rec.ended_at) - Date.parse(rec.started_at)) / 100) / 10;
    }
    await saveState(ctx);
    stepProgress(ctx, step, 1);
  };
  const stopHere = async (step: StepName): Promise<InstallOutcome | null> => {
    if (opts.stopAfter !== step) return null;
    state.phase = "stopped";
    await saveState(ctx);
    log(`stopped after ${step} as asked\n`);
    await flush();
    return outcome({ ok: true, status: "partial", stopped_after: step, device: plan.device, backend: plan.backend, lock: plan.lock?.file, versions: state.versions, models: plan.models });
  };

  try {
    if (addOnly) {
      if (!helperScript) throw new InstallError("helper_missing", "The segmentation helper is not in this install of the extension.", "weights");
      const missing = await missingOf(plan.models);
      await begin("weights");
      await stepWeights(ctx, helperScript, missing);
      await end("weights");
      if (missing.includes("sam3")) await stepSam3Selftest(ctx, helperScript, plan.device);
      state.phase = "complete";
      state.status = "complete";
      await saveState(ctx);
      await flush();
      return outcome({ ok: true, status: "complete", device: state.device ?? undefined, backend: state.backend ?? undefined, lock: state.lock?.file, versions: state.versions, models: plan.models, selftest: state.selftest });
    }

    const removed = await cleanStart(ctx);
    if (removed.length) log(`clean start: removed ${removed.join(", ")} (kept cache/ and hf/: both are checked by hash)\n`);
    await deps.fs.mkdir(layout.tmp);
    if (deps.platform !== "win32") await deps.fs.mkdir(pathApi(deps.platform).join(layout.tmp, "home"));
    state.steps.preflight = { state: "done", started_at: iso(startedMs), ended_at: iso(deps.now()) };
    await saveState(ctx);
    stepProgress(ctx, "preflight", 1, plan.summary);
    let stop = await stopHere("preflight");
    if (stop) return stop;

    await begin("uv");
    await ensureUv(ctx, lockSpec.platform);
    await end("uv");
    if ((stop = await stopHere("uv"))) return stop;

    await begin("python");
    await ensurePython(ctx);
    await end("python");
    if ((stop = await stopHere("python"))) return stop;

    await begin("venv");
    await runStep(ctx, "venv", "venv_failed", layout.uvExe, ["venv", layout.venv, "--python", PYTHON_VERSION, "--no-project"], uvEnv(deps, layout), t.venvMs);
    if (!deps.fs.existsSync(layout.venvPython)) throw new InstallError("venv_failed", `uv venv did not make ${layout.venvPython}`, "venv");
    await end("venv");
    if ((stop = await stopHere("venv"))) return stop;

    await begin("packages");
    await stepPackages(ctx, lockSpec, plan.lock.path);
    state.versions = versionsFor(lockSpec);
    await end("packages");
    if ((stop = await stopHere("packages"))) return stop;

    if (!helperScript) throw new InstallError("helper_missing", "The segmentation helper is not in this install of the extension.", "weights");
    await begin("weights");
    await stepWeights(ctx, helperScript, plan.models);
    await end("weights");
    if ((stop = await stopHere("weights"))) return stop;

    await begin("selftest");
    const sam2Models = plan.models.filter((m): m is ModelName => m !== "sam3");
    const testModel = sam2Models.includes(DEFAULT_MODEL[plan.device]) ? DEFAULT_MODEL[plan.device] : sam2Models[0];
    state.selftest = await stepSelftest(ctx, helperScript, testModel, plan.device);
    if (plan.models.includes("sam3")) await stepSam3Selftest(ctx, helperScript, plan.device);
    await end("selftest");
    if ((stop = await stopHere("selftest"))) return stop;

    await begin("prune");
    await runStep(ctx, "prune", "uv_failed", layout.uvExe, ["cache", "prune"], uvEnv(deps, layout), t.pruneMs);
    await removeTree(layout.tmp, layout.root, deps).catch((e: Error) => log(`could not delete tmp: ${e.message}\n`));
    await end("prune");

    state.status = "complete";
    state.phase = "complete";
    state.completed_at = iso(deps.now());
    await saveState(ctx);
    log(`complete ${state.completed_at}\n`);
    await flush();
    return outcome({ ok: true, status: "complete", device: plan.device, backend: plan.backend, lock: plan.lock.file, versions: state.versions, models: plan.models, selftest: state.selftest });
  } catch (e) {
    const err = e instanceof InstallError ? e : new InstallError("internal", e instanceof Error ? e.message : String(e), current);
    if (!err.step) err.step = current;
    const cancelled = err.code === "cancelled" || cancel.cancelled;
    const rec = state.steps[current];
    if (rec && rec.state === "running") {
      rec.state = cancelled ? "cancelled" : "failed";
      rec.ended_at = iso(deps.now());
    }
    // Adding a model to a finished install leaves the install as it was: still complete, with the error noted.
    state.status = addOnly ? "complete" : "partial";
    state.phase = addOnly ? "complete" : cancelled ? "cancelled" : "failed";
    state.error = { code: cancelled ? "cancelled" : err.code, step: err.step, message: err.message };
    try {
      await saveState(ctx);
    } catch {
      // the root may be gone
    }
    log(`\n${cancelled ? "CANCELLED" : "FAILED"} in ${err.step}: ${err.code}: ${err.message}\n`);
    await flush();
    return outcome({ ok: false, status: state.status, error: state.error, device: plan.device, backend: plan.backend, lock: plan.lock.file, versions: state.versions, models: plan.models });
  } finally {
    await flush();
  }
}

// ---------- status ----------

export interface StatusOptions extends PlanOptions {
  /** The segment python setting: when set, that Python runs the helper, not the managed venv. */
  segmentPython?: string | null;
  /** Probe the GPU, the disk and the plan for an install (default true; false answers from files only). */
  probe?: boolean;
  /** Add up the root's size (slow on a full install: about 20,000 files). */
  measureDisk?: boolean;
}

export interface InstallStatus {
  root: string;
  state: "not_installed" | "installing" | "partial" | "complete";
  installed: boolean;
  python: { source: "setting" | "managed" | null; path: string | null; exists: boolean };
  helper: { path: string | null; exists: boolean };
  versions: Versions | null;
  device: Device | null;
  backend: Backend | null;
  gpu: GpuInfo | null;
  models: Record<ModelName, { present: boolean; bytes: number; revision: string }>;
  /** SAM 3: licence, whether its weights are here and where they came from, and how a person installs it. */
  sam3: {
    repo: string;
    license: { name: string; url: string };
    page: string;
    present: boolean;
    usable: boolean;
    bytes: number;
    revision: string | null;
    pinned_revision: string | null;
    /** Where the installed weights came from; null when not installed. */
    source: { kind: Sam3SourceKind; repo: string; revision: string } | null;
    selftest: { ok: boolean; iou: number | null; message: string | null; at: string } | null;
    steps: string;
  };
  selftest: SelftestResult | null;
  last_error: InstallState["error"];
  interrupted: boolean;
  disk_bytes: number | null;
  supported: boolean;
  reason?: string;
  /** What an install would do: when not complete and probe is on. */
  plan: InstallPlan | null;
  job: InstallProgress | null;
  state_file: string;
  log: string;
}

/** Sums file sizes under dir, each hardlinked file once; never follows links. */
export async function diskUsage(dir: string, fsx: FsOps = nodeFs): Promise<number> {
  const seen = new Set<string>();
  const limiter = new Limiter(WALK_CONCURRENCY);
  let total = 0;
  const walk = async (p: string): Promise<void> => {
    let st: fs.Stats;
    try {
      st = await limiter.run(() => fsx.lstat(p));
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = await limiter.run(() => fsx.readdir(p));
      } catch {
        return;
      }
      await Promise.all(names.map((n) => walk(path.join(p, n))));
      return;
    }
    if (st.nlink > 1 && st.ino) {
      const k = `${st.dev}:${st.ino}`;
      if (seen.has(k)) return;
      seen.add(k);
    }
    total += st.size;
  };
  await walk(dir);
  return total;
}

export async function installStatus(root: string, helperScript: string | null, opts: StatusOptions = {}): Promise<InstallStatus> {
  const deps = withDeps(opts.deps);
  const layout = rootLayout(root, deps.platform, { cacheDir: opts.cacheDir, hfHome: opts.hfHome });
  const state = await readState(layout.state, deps.fs);
  const job = runningInstall(root, deps.platform);
  const running = job?.state === "running";
  const venvExists = deps.fs.existsSync(layout.venvPython);
  const complete = state?.status === "complete" && venvExists;
  // uv, py and bin are CorridorKey's too while ck/ is there: they alone are not a part-installed SAM.
  const ckHere = sharedWithCk(root, deps);
  const anyEntry = INSTALL_ENTRIES.some((n) => !(ckHere && (n === "uv" || n === "py" || n === "bin" || n === "tmp")) && deps.fs.existsSync(pathApi(deps.platform).join(root, n)));
  const models = {} as InstallStatus["models"];
  for (const m of MODEL_NAMES) {
    const c = await deps.checkModel(layout.hfHome, m, false);
    models[m] = { present: c.ok, bytes: MODELS[m].bytes, revision: MODELS[m].revision };
  }
  const { revision: pinned } = sam3Pin(deps);
  const s3 = await findSam3(layout.hfHome, deps);
  const sam3 = {
    repo: SAM3_REPO,
    license: { name: SAM3_LICENSE.name, url: SAM3_LICENSE.url },
    page: SAM3_PAGE_URL,
    present: s3.ok,
    usable: s3.ok && state?.sam3?.selftest?.ok !== false,
    bytes: s3.bytes,
    revision: s3.ok ? s3.revision : null,
    pinned_revision: pinned,
    source: s3.ok && s3.source ? { kind: s3.source, repo: s3.repo as string, revision: s3.revision as string } : null,
    selftest: state?.sam3?.selftest ?? null,
    steps: SAM3_PANEL_STEPS,
  };
  const setting = opts.segmentPython || null;
  const python = setting
    ? { source: "setting" as const, path: setting, exists: deps.fs.existsSync(setting) }
    : venvExists
      ? { source: "managed" as const, path: layout.venvPython, exists: true }
      : { source: null, path: null, exists: false };
  const unsupported = unsupportedReason(deps.platform, deps.arch);
  const status: InstallStatus = {
    root,
    state: running ? "installing" : complete ? "complete" : state || anyEntry ? "partial" : "not_installed",
    installed: complete && !running,
    python,
    helper: { path: helperScript, exists: !!helperScript && deps.fs.existsSync(helperScript) },
    versions: state?.versions ?? null,
    device: state?.device ?? null,
    backend: state?.backend ?? null,
    gpu: state?.gpu ?? null,
    models,
    sam3,
    selftest: state?.selftest ?? null,
    last_error: state?.error ?? null,
    interrupted: !running && state?.phase === "running",
    disk_bytes: opts.measureDisk && deps.fs.existsSync(root) ? await diskUsage(root, deps.fs) : null,
    supported: unsupported === null,
    reason: unsupported ?? undefined,
    plan: null,
    job,
    state_file: layout.state,
    log: layout.log,
  };
  if (opts.probe !== false && !complete && !running && unsupported === null) {
    status.plan = await planInstall(root, helperScript, { ...opts, deps });
    status.gpu = status.gpu ?? status.plan.gpu;
  }
  return status;
}

// ---------- remove ----------

export interface RemoveOptions {
  /** "all" (default): the whole runtime with weights, jobs and logs. "managed": uv, Python, venv and cache only (for a segment python setting). */
  scope?: "all" | "managed";
  deps?: Partial<InstallDeps>;
}

export interface RemoveOutcome {
  ok: boolean;
  root: string;
  removed: string[];
  /** Entries left in the root: the user's own, or (scope managed) the weights, jobs and logs. */
  kept: string[];
  root_removed: boolean;
  counts: RemoveCounts;
  /** Said to the person when something was kept on purpose (CorridorKey shares the runtime). */
  note?: string;
  error?: { code: InstallErrorCode; message: string };
}

/** Deletes the runtime: only the entries this installer and the helper make, never through a link, never outside root. */
export async function removeRuntime(root: string, opts: RemoveOptions = {}): Promise<RemoveOutcome> {
  const deps = withDeps(opts.deps);
  const counts: RemoveCounts = { files: 0, dirs: 0, links: 0 };
  const result: RemoveOutcome = { ok: false, root, removed: [], kept: [], root_removed: false, counts };
  const problem = rootProblem(root, deps);
  if (problem) return { ...result, error: { code: "root_invalid", message: problem } };
  const job = runningInstall(root, deps.platform);
  if (job?.state === "running") return { ...result, error: { code: "install_running", message: `An install into ${root} is running (job ${job.id}): cancel it first.` } };
  if (ckInstallProbe?.(root, deps.platform)) return { ...result, error: { code: "install_running", message: CK_RUNNING_MESSAGE(root) } };
  // A job (ae_segment, ae_key) or the other install is working in the folder: its frames, caches or venv would go from
  // under it. Say what, and delete nothing.
  // Another After Effects on this computer shares the folder: its jobs, installs and helper count too.
  const uses = [...rootUses(root, deps.platform), ...otherProcessUses(root, deps.platform)];
  if (uses.length) return { ...result, error: { code: "in_use", message: `The AI models folder is in use (${uses.join(", ")}): wait for that to end, then remove. Nothing was deleted.` } };
  let st: fs.Stats;
  try {
    st = await deps.fs.lstat(root);
  } catch {
    return { ...result, ok: true };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ...result, error: { code: "root_invalid", message: `${root} is a link or a file, not the segmentation folder: nothing deleted.` } };
  const p = pathApi(deps.platform);
  // Only a folder this installer made (it writes .chroma-seg first): a segment root pointed at someone's own folder
  // may hold a venv or a cache of theirs.
  if (!(await lexists(deps.fs, p.join(root, ".chroma-seg")))) {
    const present = await deps.fs.readdir(root).catch(() => [] as string[]);
    return { ...result, kept: present, error: { code: "root_not_ours", message: `${root} was not made by the segmentation installer (no .chroma-seg in it): nothing deleted.` } };
  }
  const scope = opts.scope ?? "all";
  // CorridorKey shares the runtime: its venv is hard-linked into cache/ and runs on py/, so those stay while ck/ is there.
  const keepForCk = sharedWithCk(root, deps);
  const names: readonly string[] = scope === "managed" ? MANAGED_ENTRIES : KNOWN_ENTRIES;
  for (const name of names) {
    // The marker goes last, so a remove that fails half-way leaves the folder recognisable.
    if (name === ".chroma-seg") continue;
    if (keepForCk && (CK_SHARED_ENTRIES as readonly string[]).includes(name)) continue;
    const target = p.join(root, name);
    if (!(await lexists(deps.fs, target))) continue;
    await removeTree(target, root, deps, counts);
    result.removed.push(name);
  }
  if (keepForCk) {
    result.note = "CorridorKey is installed in this folder and shares uv, Python and the package cache with SAM, so those (and the logs) were kept; SAM's own runtime, weights and jobs were removed. Removing CorridorKey in its own panel row removes them with it.";
  }
  if (scope === "all" && !keepForCk) {
    const marker = p.join(root, ".chroma-seg");
    if (deps.fs.existsSync(marker)) {
      await removeTree(marker, root, deps, counts);
      result.removed.push(".chroma-seg");
    }
  }
  result.kept = await deps.fs.readdir(root).catch(() => []);
  if (scope === "all" && !keepForCk && result.kept.length === 0) {
    await deps.fs.rmdir(root);
    result.root_removed = true;
  }
  result.ok = true;
  return result;
}

/**
 * Deletes SAM 3 alone (the panel's Remove button): both sources' folders and their lock folders in <root>/hf, and SAM 3's
 * entry in state.json. The runtime and SAM 2.1 stay.
 */
export async function removeSam3(root: string, opts: { deps?: Partial<InstallDeps> } = {}): Promise<{ ok: boolean; removed: string[]; error?: { code: InstallErrorCode; message: string } }> {
  const deps = withDeps(opts.deps);
  const fail = (code: InstallErrorCode, message: string) => ({ ok: false, removed: [] as string[], error: { code, message } });
  const problem = rootProblem(root, deps);
  if (problem) return fail("root_invalid", problem);
  if (runningInstall(root, deps.platform)?.state === "running") return fail("install_running", "A segmentation install is running: cancel it first.");
  const layout = rootLayout(root, deps.platform);
  if (!(await lexists(deps.fs, layout.marker))) return fail("root_not_ours", `${root} was not made by the segmentation installer (no .chroma-seg in it): nothing deleted.`);
  const p = pathApi(deps.platform);
  const hub = p.join(layout.hfHome, "hub");
  const removed: string[] = [];
  for (const repo of [sam3Mirror(deps).repo, SAM3_REPO]) {
    const name = `models--${repo.replace("/", "--")}`;
    for (const target of [p.join(hub, name), p.join(hub, ".locks", name)]) {
      if (!(await lexists(deps.fs, target))) continue;
      await removeTree(target, root, deps);
      removed.push(p.relative(root, target));
    }
  }
  const state = await readState(layout.state, deps.fs);
  if (state?.sam3) {
    delete state.sam3;
    state.updated_at = iso(deps.now());
    await writeJsonAtomic(layout.state, state, deps.fs);
  }
  return { ok: true, removed };
}
