/**
 * server/src/segment/ck-install.ts
 *
 * The CorridorKey 2.0 install: a second install in the AI models folder (segRoot) beside SAM's. It shares SAM's uv, Python
 * and uv cache (torch is hard-linked from that cache, so the second venv costs little), and keeps its own files under
 * <root>/ck:
 *
 *   ck/code/      the GitHub archive of CorridorKey2.0 at the pinned commit
 *   ck/lib/       utils3d (the package folder of its pinned archive; chroma_key.py puts ck/lib on sys.path)
 *   ck/venv/      its own venv (torch 2.11.0+cu128, transformers 4.x, numpy 1.x: not SAM's versions)
 *   ck/models/    corridorkey/, cradio/, moge/, rvm/ (ck-manifest.ts CK_FILES)
 *   ck/hf/        HF_HOME for transformers' remote-code module cache (every run is offline)
 *   ck/state.json what was installed, with every file's hash and the self-test's answer
 *   logs/ck-install.log
 *
 * Steps: preflight, uv and Python when missing (install.ts ensureUv / ensurePython: a working shared uv or Python is
 * never replaced), venv, packages (the hash-pinned lock), code (both archives), weights (Node downloads, each file's
 * sha256 and size checked; a file already there with the right hash is kept), self-test (chroma_key.py selftest, on the
 * GPU chosen here and pinned by its UUID) and prune. A cancel kills the running program's tree; state.json then says
 * "partial" and the next install starts clean for ck/ only, keeping the weights that check out. Nothing outside the root
 * is written and nothing of SAM's (venv/, hf/, state.json) is touched.
 *
 * One install per root at a time. It holds beginRootUse(root, "CorridorKey install") for its whole run (so a move waits
 * and refuses), refuses while a move runs (moveRefusal) or SAM's install runs in the root, and SAM's install refuses
 * while this one runs (install.ts asks runningCkInstall through the probe set below).
 *
 * A self-test that fails does not fail the install: everything is downloaded and checked, so state.json says
 * "complete" with selftest.ok false, and the panel shows "installed, not usable" with the reason. Run Install again to
 * test again. Anything that needs CorridorKey to work reads ckUsable(), not just the status.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { instanceId } from "../instance.js";
import { beginRootUse, moveRefusal, otherProcessUses, rootUses } from "./activity.js";
import {
  CK_GPU_REQUIREMENTS,
  CK_LICENSES,
  CK_MANIFEST,
  ckLayout,
  ckLockFor,
  ckPendingPins,
  ckSizes,
  ckUnsupportedReason,
  locateCkScript,
  type CkLayout,
  type CkLockSpec,
  type CkManifest,
  type CkSizes,
} from "./ck-manifest.js";
import {
  CancelSignal,
  DEFAULT_TIMEOUTS,
  InstallError,
  baseEnv,
  ensurePython,
  ensureUv,
  freeBytes,
  gb,
  hashFile,
  iso,
  lastJson,
  lexists,
  killTreeSync,
  longPathNeed,
  longPathsEnabled,
  nodeFs,
  openLog,
  pathApi,
  probeGpus,
  rankGpus,
  readState,
  removeRuntime,
  removeTree,
  renameRetry,
  rootLayout,
  rootProblem,
  runProgram,
  runStep,
  runningInstall,
  setCkInstallProbe,
  stepPackages,
  stepProgress,
  systemTool,
  unknownEntries,
  uvEnv,
  withDeps,
  writeJsonAtomic,
  type GpuInfo,
  type InstallDeps,
  type InstallErrorCode,
  type InstallProgress,
  type LongPathCheck,
  type RootLayout,
  type SharedCtx,
  type StepName,
  type StepTimeouts,
} from "./install.js";
import { PYTHON_VERSION, PYTHON_DISK_BYTES, PYTHON_DOWNLOAD_BYTES, UV_ASSETS, WIN_MAX_PATH_CHARS, MIN_FREE_BYTES } from "./manifest.js";
import { gpuPinEnv } from "./paths.js";

// ---------- steps ----------

export const CK_STEPS: StepName[] = ["preflight", "uv", "python", "venv", "packages", "code", "weights", "selftest", "prune"];
const CK_WEIGHT: Record<StepName, number> = { preflight: 1, uv: 2, python: 3, venv: 1, packages: 45, code: 1, weights: 38, selftest: 7, prune: 2 };

// ---------- state ----------

export interface CkSelftest {
  ok: boolean;
  iou: number | null;
  seconds: number | null;
  vram_peak_gb: number | null;
  message: string | null;
  at: string;
}

export interface CkState {
  schema: 1;
  /** "complete" once everything is downloaded and checked and the self-test has run (passed or not: see selftest.ok). */
  status: "partial" | "complete";
  phase: "running" | "failed" | "cancelled" | "stopped" | "complete";
  started_at: string;
  updated_at: string;
  completed_at?: string;
  gpu: GpuInfo | null;
  lock: { file: string; sha256: string } | null;
  code: { commit: string; sha256: string } | null;
  utils3d?: { commit: string; sha256: string };
  /** Below <ck>/models, as CkFile.dest. */
  files: Array<{ path: string; sha256: string; bytes: number }>;
  selftest: CkSelftest | null;
  error: { code: InstallErrorCode; step: StepName | null; message: string } | null;
  license: { accepted_at: string } | null;
}

export async function readCkState(root: string, platform: NodeJS.Platform = process.platform, fsx = nodeFs): Promise<CkState | null> {
  try {
    const j = JSON.parse((await fsx.readFile(ckLayout(root, platform, null).state)).toString("utf8")) as CkState;
    return j && j.schema === 1 ? j : null;
  } catch {
    return null;
  }
}

// ---------- the layouts a CorridorKey install hands to the shared steps ----------

/** The root's layout with the venv, the state file and the log moved to CorridorKey's own (uv, py, cache, tmp stay shared). */
export function ckRootLayout(root: string, platform: NodeJS.Platform, ck: CkLayout): RootLayout {
  const p = pathApi(platform);
  return {
    ...rootLayout(root, platform),
    venv: ck.venv,
    venvPython: ck.venvPython,
    sitePackages: platform === "win32" ? p.join(ck.venv, "Lib", "site-packages") : p.join(ck.venv, "lib", "python3.12", "site-packages"),
    log: ck.log,
    state: ck.state,
  };
}

/**
 * The environment chroma_key.py runs with (DESIGN section 5): a clean base, every cache inside the root, offline, and the
 * run pinned to one card by UUID (the person's own CUDA_VISIBLE_DEVICES wins, as for SAM's helper).
 */
export function ckRunEnv(deps: Pick<InstallDeps, "platform" | "env" | "homedir">, layout: RootLayout, ck: CkLayout, gpuUuid: string | null): Record<string, string> {
  const env = baseEnv(deps as InstallDeps, layout);
  Object.assign(env, {
    HF_HOME: ck.hf,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
    TORCH_HOME: layout.torchHome,
    CUDA_CACHE_PATH: layout.cudaCache,
    PYTHONNOUSERSITE: "1",
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
  });
  const own = Object.keys(deps.env).find((k) => (deps.platform === "win32" ? k.toUpperCase() : k) === "CUDA_VISIBLE_DEVICES" && (deps.env[k] ?? "") !== "");
  if (own) {
    env.CUDA_VISIBLE_DEVICES = deps.env[own] as string;
    const order = Object.keys(deps.env).find((k) => (deps.platform === "win32" ? k.toUpperCase() : k) === "CUDA_DEVICE_ORDER");
    if (order && deps.env[order]) env.CUDA_DEVICE_ORDER = deps.env[order] as string;
  } else Object.assign(env, gpuPinEnv(gpuUuid, {}, deps.platform));
  return env;
}

// ---------- GPUs ----------

/** The cards CorridorKey can run on: compute capability 8.0 or newer and 8000 MiB or more (CK_GPU_REQUIREMENTS). */
export function ckEligibleGpus(gpus: GpuInfo[]): GpuInfo[] {
  return rankGpus(gpus.filter((g) => g.compute_capability !== null && Number(g.compute_capability) >= CK_GPU_REQUIREMENTS.min_compute_capability && (g.memory_mb ?? 0) >= CK_GPU_REQUIREMENTS.min_memory_mib));
}

/** Why no card qualifies, or null when one does. */
export function ckGpuRefusal(gpus: GpuInfo[]): { code: InstallErrorCode; message: string } | null {
  if (gpus.length === 0) {
    return { code: "no_gpu", message: "CorridorKey needs an NVIDIA GPU, and none was found (nvidia-smi lists none, or the NVIDIA driver is missing). Nothing was installed." };
  }
  const names = gpus.map((g) => `${g.name}${g.memory_mb ? ` (${Math.round(g.memory_mb / 1024)} GB)` : ""}`).join(", ");
  const newEnough = gpus.filter((g) => g.compute_capability !== null && Number(g.compute_capability) >= CK_GPU_REQUIREMENTS.min_compute_capability);
  if (newEnough.length === 0) {
    const unknown = gpus.some((g) => g.compute_capability === null);
    return {
      code: "gpu_too_old",
      message: `CorridorKey needs an NVIDIA RTX 30-series or newer (compute capability ${CK_GPU_REQUIREMENTS.min_compute_capability.toFixed(1)} or higher); this computer has ${names}.${unknown ? " nvidia-smi does not report this card's compute capability: updating the NVIDIA driver may fix that." : ""} Nothing was installed.`,
    };
  }
  if (!newEnough.some((g) => (g.memory_mb ?? 0) >= CK_GPU_REQUIREMENTS.min_memory_mib)) {
    return { code: "gpu_too_small", message: `CorridorKey needs a GPU with at least ${CK_GPU_REQUIREMENTS.min_memory_mib / 1000} GB of memory; this computer has ${names}. Nothing was installed.` };
  }
  return null;
}

// ---------- plan ----------

export interface CkInstallOptions {
  /** chroma_key.py; default: located under panel/tools. Null: not found. */
  helper?: string | null;
  /** Where the lock files are; default: beside chroma_key.py. */
  lockDir?: string;
  deps?: Partial<InstallDeps>;
  timeouts?: Partial<StepTimeouts>;
  /** The pins; default CK_MANIFEST (tests pass small ones). */
  manifest?: CkManifest;
  /** The person ticked the licences. Required to install; the panel's status asks for a plan without it (requireLicense false). */
  licenseAccepted?: boolean;
  /** When they accepted (ISO), recorded in state.json; default now. */
  acceptedAt?: string;
  requireLicense?: boolean;
  /** The install's own preflight: it is the CorridorKey install that is "running", so only SAM's and a move count. */
  selfRunning?: boolean;
  /** Even when state.json says complete: delete ck/'s code, venv and state (not the weights) and install again. */
  reinstall?: boolean;
  /** Stop after this step and leave state.json partial (diagnostics). */
  stopAfter?: StepName;
  onProgress?: (p: InstallProgress) => void;
}

export interface CkPlan {
  ok: boolean;
  refusal?: { code: InstallErrorCode; message: string };
  root: string;
  lock: { file: string; path: string } | null;
  /** The card the self-test and the first runs use (the best that qualifies), and every card nvidia-smi lists. */
  gpu: GpuInfo | null;
  gpus: GpuInfo[];
  eligible: GpuInfo[];
  sizes: CkSizes | null;
  free_bytes: number | null;
  required_free_bytes: number | null;
  long_paths: LongPathCheck | null;
  notes: string[];
  summary: string;
  /** SAM's runtime is installed in this root. */
  sam_installed: boolean;
  /** uv and Python are already in the root (SAM's or an earlier CorridorKey install's): they are reused. */
  runtime_shared: boolean;
}

const refusePlan = (plan: CkPlan, code: InstallErrorCode, message: string): CkPlan => ({ ...plan, ok: false, refusal: { code, message }, summary: message });

/** True when SAM's runtime is complete in the root (its state.json). */
export async function samInstalled(root: string, deps: Pick<InstallDeps, "fs" | "platform">): Promise<boolean> {
  const st = await readState(rootLayout(root, deps.platform).state, deps.fs);
  return st?.status === "complete";
}

/**
 * What a CorridorKey install would do here and whether it may: platform, fleet, a move or install running, pins, the
 * licence, the GPU, lock file, long paths, disk, and what the folder holds. Writes nothing.
 */
export async function planCkInstall(root: string, opts: CkInstallOptions = {}): Promise<CkPlan> {
  const deps = withDeps(opts.deps);
  const t = { ...DEFAULT_TIMEOUTS, ...(opts.timeouts ?? {}) };
  const p = pathApi(deps.platform);
  const manifest = opts.manifest ?? CK_MANIFEST;
  const notes: string[] = [];
  const plan: CkPlan = { ok: false, root, lock: null, gpu: null, gpus: [], eligible: [], sizes: null, free_bytes: null, required_free_bytes: null, long_paths: null, notes, summary: "", sam_installed: false, runtime_shared: false };

  const unsupported = ckUnsupportedReason(deps.platform, deps.arch);
  if (unsupported) return refusePlan(plan, "unsupported_platform", unsupported);
  if (instanceId(deps.env) !== null) return refusePlan(plan, "fleet_instance", "This is a hidden instance of a Chroma AE fleet. Install CorridorKey from your own After Effects. Nothing was installed.");
  const rp = rootProblem(root, deps);
  if (rp) return refusePlan(plan, "root_invalid", rp);
  const moving = moveRefusal(root, deps.platform);
  if (moving) return refusePlan(plan, "folder_moving", `${moving} CorridorKey was not installed.`);
  if (!opts.selfRunning && runningCkInstall(root, deps.platform)) return refusePlan(plan, "install_running", "A CorridorKey install into this folder is already running.");
  if (runningInstall(root, deps.platform)?.state === "running") return refusePlan(plan, "install_running", `A SAM install into ${root} is running; it shares this folder's Python and cache. Wait for it to end, then install CorridorKey. Nothing was installed.`);
  const otherInstall = otherProcessUses(root, deps.platform).filter((u) => /install/i.test(u));
  if (otherInstall.length) return refusePlan(plan, "install_running", `An install into ${root} is running (${otherInstall.join(", ")}); it shares this folder's Python and cache. Wait for it to end. Nothing was installed.`);
  const pending = ckPendingPins(manifest);
  if (pending.length) return refusePlan(plan, "pins_unset", `This build of the extension does not pin everything CorridorKey needs yet (${pending.slice(0, 4).join(", ")}${pending.length > 4 ? ", ..." : ""}). Nothing was installed.`);
  if (opts.requireLicense !== false && opts.licenseAccepted !== true) {
    return refusePlan(plan, "license_not_accepted", `Install needs CorridorKey's licence and the ${CK_LICENSES.length - 1} model licences accepted first: tick the box in the panel. Nothing was downloaded.`);
  }

  const probe = await probeGpus(deps, t.probeMs);
  if (probe.error) notes.push(`nvidia-smi failed: ${probe.error}`);
  plan.gpus = probe.gpus;
  plan.eligible = ckEligibleGpus(probe.gpus);
  plan.gpu = plan.eligible[0] ?? null;
  const gpuProblem = ckGpuRefusal(probe.gpus);
  if (gpuProblem) return refusePlan(plan, gpuProblem.code, gpuProblem.message);
  if (probe.gpus.length > 1) notes.push(`${probe.gpus.length} NVIDIA GPUs; the self-test runs on ${plan.gpu?.name}. Each key job takes the fastest free card that qualifies.`);

  const lock = ckLockFor(deps.platform, deps.arch) as CkLockSpec;
  const layout = rootLayout(root, deps.platform);
  const ck = ckLayout(root, deps.platform, opts.helper !== undefined ? opts.helper : locateCkScript());
  const lockDir = opts.lockDir ?? (ck.script ? p.dirname(ck.script) : null);
  // A lock folder given as an option is on the machine that runs this: join it with that machine's path rules.
  const lockPath = lockDir ? (opts.lockDir ? nodePath.join(opts.lockDir, lock.file) : p.join(lockDir, lock.file)) : null;
  plan.lock = lockPath ? { file: lock.file, path: lockPath } : null;

  plan.sam_installed = await samInstalled(root, deps);
  plan.runtime_shared = deps.fs.existsSync(layout.uvExe) && deps.fs.existsSync(layout.pyDir);
  const samState = await readState(layout.state, deps.fs);
  const torchShared = !!samState && samState.status === "complete" && samState.backend === "cu128";
  const key = deps.platform === "win32" ? "win-x64" : "linux-x64";
  plan.sizes = ckSizes(lock, { runtimeThere: plan.runtime_shared, torchShared, uvBytes: UV_ASSETS[key].bytes, uvDisk: UV_ASSETS[key].disk_bytes, pythonBytes: PYTHON_DOWNLOAD_BYTES[key], pythonDisk: PYTHON_DISK_BYTES[key] }, manifest);
  plan.required_free_bytes = Math.max(MIN_FREE_BYTES, Math.ceil(plan.sizes.disk_bytes * 1.25));

  if (deps.platform === "win32") {
    const shared = ckRootLayout(root, deps.platform, ck);
    const need = longPathNeed(shared, lock);
    const enabled = need.needed ? await longPathsEnabled(deps, t.probeMs) : null;
    plan.long_paths = { deepest_chars: need.deepest, limit_chars: WIN_MAX_PATH_CHARS, needed: need.needed, enabled };
    if (need.needed && enabled !== true) {
      return refusePlan(
        plan,
        "long_paths",
        `The AI models folder ${root} is too deep for Windows' path limit: torch's deepest file would be ${need.deepest} characters there, over ${WIN_MAX_PATH_CHARS}, and long paths are ${enabled === false ? "off" : "not known to be on"}. ` +
          `Use a shorter folder such as C:\\chroma-seg (Move the folder in the panel), or have an administrator set LongPathsEnabled to 1, then install again. Nothing was installed.`
      );
    }
  }

  plan.free_bytes = await freeBytes(root, deps, t.probeMs);
  if (plan.free_bytes === null) notes.push(`Free space on ${root}'s drive could not be read; the install needs about ${gb(plan.required_free_bytes)}.`);
  else if (plan.free_bytes < plan.required_free_bytes) {
    return refusePlan(plan, "disk_space", `CorridorKey needs ${gb(plan.required_free_bytes)} free on ${root}'s drive and ${gb(plan.free_bytes)} is free. Free some space, or Move the AI models folder to another drive. Nothing was installed.`);
  }

  if (!lockPath || !deps.fs.existsSync(lockPath)) return refusePlan(plan, "lock_missing", `The lock file ${lock.file} is not in ${lockDir ?? "panel/tools/corridorkey"}: this install of the extension is incomplete. Nothing was installed.`);

  let names: string[] = [];
  try {
    names = await deps.fs.readdir(root);
  } catch {
    names = [];
  }
  if (names.length > 0 && !deps.fs.existsSync(layout.marker)) {
    const unknown = await unknownEntries(root, deps.fs);
    if (unknown.length > 0) {
      return refusePlan(plan, "root_not_empty", `${root} already holds files this installer did not make (${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ", ..." : ""}). Choose an empty or new folder for the AI models. Nothing was installed.`);
    }
    return refusePlan(plan, "root_not_ours", `${root} was not made by the AI models installer (no .chroma-seg in it), so CorridorKey was not installed there. Nothing was changed.`);
  }
  if (opts.helper !== undefined ? !opts.helper || !deps.fs.existsSync(opts.helper) : !ck.script || !deps.fs.existsSync(ck.script)) {
    return refusePlan(plan, "helper_missing", "The CorridorKey helper (panel/tools/corridorkey/chroma_key.py) is not in this install of the extension. Nothing was installed.");
  }

  plan.ok = true;
  const s = plan.sizes;
  plan.summary =
    `Downloads about ${gb(s.download_bytes)} (${plan.runtime_shared ? "" : `uv and Python ${PYTHON_VERSION}, `}PyTorch ${lock.torch}${torchShared ? " (already downloaded for SAM)" : ""}, CorridorKey's code and its four models) ` +
    `and uses about ${gb(s.disk_bytes)} in ${root}. Every file is pinned and hash-checked; nothing is uploaded; Remove deletes it.`;
  return plan;
}

// ---------- jobs ----------

export interface CkInstallOutcome {
  ok: boolean;
  root: string;
  status: "complete" | "partial";
  error?: { code: InstallErrorCode; step: StepName | null; message: string };
  already_installed?: boolean;
  stopped_after?: StepName;
  selftest?: CkSelftest | null;
  notes: string[];
  seconds: number;
  log: string;
}

export interface CkInstallJob {
  id: string;
  root: string;
  promise: Promise<CkInstallOutcome>;
  progress(): InstallProgress;
  cancel(): void;
  /** The panel's shutdown: kills the running program's tree at once (killTreeSync), then cancels. */
  killNow(): void;
}

const jobs = new Map<string, CkInstallJob>();

function keyOf(root: string, platform: NodeJS.Platform): string {
  const r = pathApi(platform).resolve(root);
  return platform === "win32" || platform === "darwin" ? r.toLowerCase() : r;
}

/** The CorridorKey install running in a root, if any. */
export function runningCkInstall(root: string, platform: NodeJS.Platform = process.platform): InstallProgress | null {
  const j = jobs.get(keyOf(root, platform));
  const p = j?.progress();
  return p && p.state === "running" ? p : null;
}

/** The latest job for a root, running or ended (the panel shows how the last one ended). */
export function latestCkInstall(root: string, platform: NodeJS.Platform = process.platform): CkInstallJob | null {
  return jobs.get(keyOf(root, platform)) ?? null;
}

// SAM's install (install.ts) refuses while this one runs; the hook avoids the two modules importing each other.
setCkInstallProbe((root, platform) => runningCkInstall(root, platform) !== null);

/**
 * Starts the install in the background. Throws InstallError install_running (this or SAM's install runs in the root)
 * and folder_moving; every other refusal ends the job at once with ok false (its message is the plan's).
 */
export function startCkInstall(root: string, opts: CkInstallOptions = {}): CkInstallJob {
  const deps = withDeps(opts.deps);
  const key = keyOf(root, deps.platform);
  if (runningCkInstall(root, deps.platform)) throw new InstallError("install_running", `A CorridorKey install into ${root} is already running.`);
  if (runningInstall(root, deps.platform)?.state === "running") throw new InstallError("install_running", `A SAM install into ${root} is running; it shares this folder's Python and cache. Wait for it to end. Nothing was installed.`);
  const moving = moveRefusal(root, deps.platform);
  if (moving) throw new InstallError("folder_moving", `${moving} CorridorKey was not installed.`);
  const otherInstall = otherProcessUses(root, deps.platform).filter((u) => /install/i.test(u));
  if (otherInstall.length) throw new InstallError("install_running", `An install into ${root} is running (${otherInstall.join(", ")}); it shares this folder's Python and cache. Wait for it to end. Nothing was installed.`);

  const release = beginRootUse(root, "CorridorKey install", deps.platform);
  const id = `ck-install-${deps.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const cancel = new CancelSignal();
  const startedMs = deps.now();
  const progress: InstallProgress = {
    id,
    root,
    state: "running",
    step: "preflight",
    step_index: 1,
    steps_total: CK_STEPS.length,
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
  const job: CkInstallJob = {
    id,
    root,
    promise: Promise.resolve(null as unknown as CkInstallOutcome),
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
  const failed = (e: unknown): CkInstallOutcome => ({
    ok: false,
    root,
    status: "partial",
    error: { code: e instanceof InstallError ? e.code : "internal", step: e instanceof InstallError ? e.step : progress.step, message: e instanceof Error ? e.message : String(e) },
    notes: [],
    seconds: Math.round((deps.now() - startedMs) / 100) / 10,
    log: ckLayout(root, deps.platform, null).log,
  });
  job.promise = runCkInstall(root, opts, deps, cancel, report, startedMs)
    .catch(failed)
    .then((outcome) => {
      report({
        state: outcome.ok ? "done" : outcome.error?.code === "cancelled" ? "cancelled" : "failed",
        percent: outcome.ok && !outcome.stopped_after ? 100 : progress.percent,
        message: outcome.ok ? (outcome.stopped_after ? `Stopped after ${outcome.stopped_after}` : "Installed") : outcome.error?.message ?? "Failed",
        error: outcome.error ? { code: outcome.error.code, message: outcome.error.message } : undefined,
      });
      return outcome;
    })
    .finally(release);
  return job;
}

/** Installs and waits for the end. */
export function installCk(root: string, opts: CkInstallOptions = {}): Promise<CkInstallOutcome> {
  return startCkInstall(root, opts).promise;
}

/** Cancels the running install into root: kills the running program's tree, leaves state.json partial. */
export async function cancelCkInstall(root: string, opts: { platform?: NodeJS.Platform; waitMs?: number } = {}): Promise<{ cancelled: boolean; progress: InstallProgress | null }> {
  const platform = opts.platform ?? process.platform;
  const job = jobs.get(keyOf(root, platform));
  if (!job || job.progress().state !== "running") return { cancelled: false, progress: job ? job.progress() : null };
  job.cancel();
  await Promise.race([job.promise, new Promise((r) => setTimeout(r, opts.waitMs ?? 30_000).unref?.())]);
  return { cancelled: true, progress: job.progress() };
}

/** The panel is shutting down: kills every running CorridorKey install's program tree at once. Returns how many it stopped. */
export function killCkInstallsSync(): number {
  let n = 0;
  for (const job of Array.from(jobs.values())) {
    if (job.progress().state !== "running") continue;
    job.killNow();
    n++;
  }
  return n;
}

// ---------- the install ----------

const sha256Text = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

/** ck/'s entries a fresh install deletes: everything but the weights (checked by hash, kept). */
const CK_CLEAN = ["venv", "code", "code.partial", "lib", "lib.partial", "hf", "state.json", "state.json.tmp"];

async function runCkInstall(root: string, opts: CkInstallOptions, deps: InstallDeps, cancel: CancelSignal, report: (patch: Partial<InstallProgress>) => void, startedMs: number): Promise<CkInstallOutcome> {
  const t: StepTimeouts = { ...DEFAULT_TIMEOUTS, ...(opts.timeouts ?? {}) };
  const p = pathApi(deps.platform);
  const manifest = opts.manifest ?? CK_MANIFEST;
  const script = opts.helper !== undefined ? opts.helper : locateCkScript();
  const ck = ckLayout(root, deps.platform, script);
  const layout = ckRootLayout(root, deps.platform, ck);
  const notes: string[] = [];
  const outcome = (o: Partial<CkInstallOutcome> & Pick<CkInstallOutcome, "ok" | "status">): CkInstallOutcome => ({
    root,
    notes,
    seconds: Math.round((deps.now() - startedMs) / 100) / 10,
    log: ck.log,
    ...o,
  });

  report({ step: "preflight", step_index: 1, message: "Checking this machine" });
  const plan = await planCkInstall(root, { ...opts, deps, selfRunning: true });
  notes.push(...plan.notes);
  const lockSpec = ckLockFor(deps.platform, deps.arch);
  if (plan.refusal || !plan.lock || !lockSpec) {
    const r = plan.refusal ?? { code: "internal" as InstallErrorCode, message: "No plan" };
    return outcome({ ok: false, status: "partial", error: { code: r.code, step: "preflight", message: r.message } });
  }
  if (cancel.cancelled) return outcome({ ok: false, status: "partial", error: { code: "cancelled", step: "preflight", message: "Cancelled before the install started" } });

  const lockText = (await deps.fs.readFile(plan.lock.path)).toString("utf8");
  if (!new RegExp(`^torch==${lockSpec.torch.replace(/[.+]/g, "\\$&")} `, "m").test(lockText)) {
    return outcome({ ok: false, status: "partial", error: { code: "lock_mismatch", step: "preflight", message: `${plan.lock.file} does not pin torch ${lockSpec.torch} as the manifest says: regenerate it (scripts/compile-corridorkey-locks.sh).` } });
  }
  const lockSha = sha256Text(lockText);

  const prior = await readCkState(root, deps.platform, deps.fs);
  const filesOk = async (): Promise<boolean> => {
    for (const f of manifest.files) {
      try {
        if ((await deps.fs.stat(p.join(ck.models, ...f.dest.split("/")))).size !== f.bytes) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  const priorComplete = !!prior && prior.status === "complete" && !opts.reinstall && prior.lock?.sha256 === lockSha && prior.code?.commit === manifest.code.commit &&
    deps.fs.existsSync(ck.venvPython) && deps.fs.existsSync(p.join(ck.code, "corridorkey")) && deps.fs.existsSync(p.join(ck.lib, manifest.utils3d.package_dir)) && (await filesOk());
  if (priorComplete && prior?.selftest?.ok) return outcome({ ok: true, status: "complete", already_installed: true, selftest: prior.selftest });

  await deps.fs.mkdir(layout.root);
  if (!deps.fs.existsSync(layout.marker)) await deps.fs.writeFile(layout.marker, JSON.stringify({ made_by: "chroma-ae-mcp segmentation installer", at: iso(deps.now()) }) + "\n");
  await deps.fs.mkdir(ck.dir);
  const { log, flush } = await openLog(deps, layout);
  log(`chroma-ae-mcp CorridorKey install ${iso(startedMs)}\nroot ${root}\nplan ${JSON.stringify({ lock: plan.lock.file, gpu: plan.gpu, shared_runtime: plan.runtime_shared, notes: plan.notes })}\n`);

  const state: CkState = priorComplete && prior
    ? { ...prior, phase: "running", updated_at: iso(startedMs), error: null }
    : {
        schema: 1,
        status: "partial",
        phase: "running",
        started_at: iso(startedMs),
        updated_at: iso(startedMs),
        gpu: plan.gpu,
        lock: { file: plan.lock.file, sha256: lockSha },
        code: null,
        files: [],
        selftest: null,
        error: null,
        license: { accepted_at: opts.acceptedAt ?? iso(deps.now()) },
      };
  const ctx: SharedCtx & { state: CkState } = { deps, layout, t, cancel, log, report, steps: CK_STEPS, weights: CK_WEIGHT, state };
  const save = async () => {
    state.updated_at = iso(deps.now());
    await deps.fs.mkdir(ck.dir);
    await writeJsonAtomic(ck.state, state, deps.fs);
  };

  let current: StepName = "preflight";
  const begin = async (step: StepName) => {
    if (cancel.cancelled) throw new InstallError("cancelled", `Cancelled before ${step}`, step);
    current = step;
    await save();
    stepProgress(ctx, step, 0);
    log(`\n== ${step} ${iso(deps.now())}\n`);
  };
  const end = async (step: StepName) => {
    await save();
    stepProgress(ctx, step, 1);
  };
  const stopHere = async (step: StepName): Promise<CkInstallOutcome | null> => {
    if (opts.stopAfter !== step) return null;
    state.phase = "stopped";
    await save();
    log(`stopped after ${step} as asked\n`);
    await flush();
    return outcome({ ok: true, status: "partial", stopped_after: step });
  };
  const gpuUuid = plan.gpu?.uuid ?? null;

  try {
    if (!priorComplete) {
      // A clean start for ck/ only: SAM's entries, the shared uv, Python and cache, and the verified weights stay.
      const removed: string[] = [];
      for (const name of CK_CLEAN) {
        const target = p.join(ck.dir, name);
        if (name === "state.json" || name === "state.json.tmp") continue; // rewritten by save() below
        if (!(await lexists(deps.fs, target))) continue;
        await removeTree(target, root, deps);
        removed.push(`ck/${name}`);
      }
      if (await lexists(deps.fs, layout.tmp)) {
        await removeTree(layout.tmp, root, deps);
        removed.push("tmp");
      }
      if (removed.length) log(`clean start: removed ${removed.join(", ")} (kept ck/models: every file is checked by hash)\n`);
      await deps.fs.mkdir(layout.tmp);
      if (deps.platform !== "win32") await deps.fs.mkdir(p.join(layout.tmp, "home"));
      state.phase = "running";
      await save();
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
      await runStep(ctx, "venv", "venv_failed", layout.uvExe, ["venv", ck.venv, "--python", PYTHON_VERSION, "--no-project"], uvEnv(deps, layout), t.venvMs);
      if (!deps.fs.existsSync(ck.venvPython)) throw new InstallError("venv_failed", `uv venv did not make ${ck.venvPython}`, "venv");
      await end("venv");
      if ((stop = await stopHere("venv"))) return stop;

      await begin("packages");
      await stepPackages(ctx, lockSpec, plan.lock.path, "CorridorKey's packages");
      await end("packages");
      if ((stop = await stopHere("packages"))) return stop;

      await begin("code");
      await stepCode(ctx, ck, manifest);
      await end("code");
      if ((stop = await stopHere("code"))) return stop;

      await begin("weights");
      await stepCkWeights(ctx, ck, manifest);
      await end("weights");
      if ((stop = await stopHere("weights"))) return stop;
    }

    await begin("selftest");
    if (!script) throw new InstallError("helper_missing", "The CorridorKey helper is not in this install of the extension.", "selftest");
    state.selftest = await stepCkSelftest(ctx, ck, script, gpuUuid, notes);
    await end("selftest");
    let stop = await stopHere("selftest");
    if (stop) return stop;

    await begin("prune");
    try {
      await runStep(ctx, "prune", "uv_failed", layout.uvExe, ["cache", "prune"], uvEnv(deps, layout), t.pruneMs);
    } catch (e) {
      // The cache is shared and pruning only saves space: not a reason to fail an install that has worked.
      if ((e instanceof InstallError && e.code === "cancelled") || cancel.cancelled) throw e;
      log(`uv cache prune failed (${e instanceof Error ? e.message : String(e)}); left as it is\n`);
    }
    await removeTree(layout.tmp, root, deps).catch((e: Error) => log(`could not delete tmp: ${e.message}\n`));
    await end("prune");

    state.status = "complete";
    state.phase = "complete";
    state.completed_at = iso(deps.now());
    state.error = null;
    await save();
    log(`complete ${state.completed_at}${state.selftest?.ok ? "" : " (self-test did not pass)"}\n`);
    await flush();
    return outcome({ ok: true, status: "complete", selftest: state.selftest });
  } catch (e) {
    const err = e instanceof InstallError ? e : new InstallError("internal", e instanceof Error ? e.message : String(e), current);
    if (!err.step) err.step = current;
    const cancelled = err.code === "cancelled" || cancel.cancelled;
    // Re-running only the self-test of a finished install leaves it finished.
    state.status = priorComplete ? "complete" : "partial";
    state.phase = priorComplete ? "complete" : cancelled ? "cancelled" : "failed";
    state.error = { code: cancelled ? "cancelled" : err.code, step: err.step, message: err.message };
    try {
      await save();
    } catch {
      // the root may be gone
    }
    log(`\n${cancelled ? "CANCELLED" : "FAILED"} in ${err.step}: ${err.code}: ${err.message}\n`);
    await flush();
    return outcome({ ok: false, status: state.status, error: state.error });
  } finally {
    await flush();
  }
}

/**
 * Downloads one source archive (checked against its sha256 and size by the download), unpacks it with the system tar,
 * and strips the top folder. Returns the folder holding the unpacked files (a `.partial` next to the destination).
 */
async function fetchArchive(ctx: SharedCtx, a: { url: string; sha256: string; bytes: number; strip: number }, partial: string, name: string, share: [number, number]): Promise<void> {
  const { deps, layout } = ctx;
  const p = pathApi(deps.platform);
  const dlDir = p.join(layout.tmp, "downloads");
  await deps.fs.mkdir(dlDir);
  const archive = p.join(dlDir, `${name}.tar.gz`);
  stepProgress(ctx, "code", share[0], `Downloading ${name}`);
  ctx.log(`download ${a.url} -> ${archive} (sha256 ${a.sha256}, ${a.bytes} bytes)\n`);
  const res = await deps.download({
    url: a.url,
    dest: archive,
    sha256: a.sha256,
    bytes: a.bytes,
    cancel: ctx.cancel,
    timeouts: { connectMs: ctx.t.downloadConnectMs, idleMs: ctx.t.downloadIdleMs, totalMs: ctx.t.downloadTotalMs },
  });
  ctx.log(`  ${res.bytes} bytes from ${res.url}, sha256 ok\n`);
  const tar = systemTool(deps, "tar");
  if (!tar) throw new InstallError("extract_failed", "No system tar (Windows: %SystemRoot%\\System32\\tar.exe; Linux: /usr/bin/tar).", "code");
  if (await lexists(deps.fs, partial)) await removeTree(partial, layout.root, deps);
  await deps.fs.mkdir(partial);
  await runStep(ctx, "code", "extract_failed", tar, ["-x", "-z", "-f", archive, "-C", partial, "--strip-components", String(a.strip)], baseEnv(deps, layout), ctx.t.extractMs);
  await deps.fs.unlink(archive).catch(() => undefined);
}

/** CorridorKey's code into ck/code and utils3d's package folder into ck/lib/utils3d, each unpacked beside its place and renamed in. */
async function stepCode(ctx: SharedCtx & { state: CkState }, ck: CkLayout, manifest: CkManifest): Promise<void> {
  const { deps, layout } = ctx;
  const p = pathApi(deps.platform);
  await deps.fs.mkdir(ck.dir);
  const codePartial = `${ck.code}.partial`;
  await fetchArchive(ctx, manifest.code, codePartial, "CorridorKey code", [0, 0.5]);
  if (!deps.fs.existsSync(p.join(codePartial, "corridorkey"))) throw new InstallError("extract_failed", "CorridorKey's archive did not hold its corridorkey folder.", "code");
  await renameRetry(deps.fs, codePartial, ck.code);
  ctx.state.code = { commit: manifest.code.commit, sha256: manifest.code.sha256 };

  const libPartial = `${ck.lib}.partial`;
  await fetchArchive(ctx, manifest.utils3d, libPartial, "utils3d", [0.5, 1]);
  const pkg = p.join(libPartial, manifest.utils3d.package_dir);
  if (!deps.fs.existsSync(pkg)) throw new InstallError("extract_failed", `utils3d's archive did not hold its ${manifest.utils3d.package_dir} folder.`, "code");
  await deps.fs.mkdir(ck.lib);
  await renameRetry(deps.fs, pkg, p.join(ck.lib, manifest.utils3d.package_dir));
  await removeTree(libPartial, layout.root, deps);
  ctx.state.utils3d = { commit: manifest.utils3d.commit, sha256: manifest.utils3d.sha256 };
  ctx.log(`code: ${ck.code}, utils3d: ${p.join(ck.lib, manifest.utils3d.package_dir)}\n`);
}

/**
 * Every model file: one already in place with the right size and sha256 is kept (a retry after a cancel, or a reinstall,
 * does not download 5 GB again); any other is deleted and downloaded with its sha256 and size checked, by Node, into
 * `<file>.part` and renamed only when they match. The sha256s are recorded in state.json.
 */
async function stepCkWeights(ctx: SharedCtx & { state: CkState }, ck: CkLayout, manifest: CkManifest): Promise<void> {
  const { deps } = ctx;
  const p = pathApi(deps.platform);
  const total = manifest.files.reduce((s, f) => s + f.bytes, 0);
  let before = 0;
  ctx.state.files = [];
  for (const f of manifest.files) {
    if (ctx.cancel.cancelled) throw new InstallError("cancelled", "Cancelled during weights", "weights");
    const dest = p.join(ck.models, ...f.dest.split("/"));
    let keep = false;
    try {
      const st = await deps.fs.stat(dest);
      if (st.size === f.bytes) keep = (await hashFile(dest, deps.fs, "sha256", st.size)) === f.sha256;
    } catch {
      keep = false;
    }
    if (keep) {
      ctx.log(`weights ${f.dest}: already there, size and sha256 ok, kept\n`);
    } else {
      await deps.fs.unlink(dest).catch(() => undefined);
      await deps.fs.mkdir(p.dirname(dest));
      stepProgress(ctx, "weights", before / total, `Downloading ${f.dest} (${(f.bytes / 1e6).toFixed(f.bytes > 1e6 ? 0 : 2)} MB)`);
      ctx.log(`download ${f.url} -> ${dest} (sha256 ${f.sha256}, ${f.bytes} bytes)\n`);
      const res = await deps.download({
        url: f.url,
        dest,
        sha256: f.sha256,
        bytes: f.bytes,
        cancel: ctx.cancel,
        timeouts: { connectMs: ctx.t.downloadConnectMs, idleMs: ctx.t.downloadIdleMs, totalMs: Math.max(ctx.t.downloadTotalMs, 60 * 60_000) },
        onProgress: (done) => {
          const all = (before + done) / total;
          ctx.report({ download_percent: Math.floor(Math.min(1, all) * 100) });
          stepProgress(ctx, "weights", all, `Downloading ${f.dest}`);
        },
      });
      ctx.log(`  ${res.bytes} bytes from ${res.url}\n`);
      const size = (await deps.fs.stat(dest)).size;
      if (size !== f.bytes) {
        await deps.fs.unlink(dest).catch(() => undefined);
        throw new InstallError("size_mismatch", `${f.dest} is ${size} bytes after the download, the manifest says ${f.bytes}: the file was deleted.`, "weights");
      }
      if (res.sha256 !== f.sha256) {
        await deps.fs.unlink(dest).catch(() => undefined);
        throw new InstallError("sha_mismatch", `sha256 of ${f.dest} is ${res.sha256}, the manifest says ${f.sha256}: the file was deleted.`, "weights");
      }
    }
    ctx.state.files.push({ path: f.dest, sha256: f.sha256, bytes: f.bytes });
    before += f.bytes;
    stepProgress(ctx, "weights", before / total, `${f.dest} checked`);
  }
}

/**
 * `chroma_key.py selftest --ck <ck>` in the new venv, pinned to the chosen card. Its answer is recorded, passed or not
 * (a failure leaves the install complete but not usable); only a cancel ends the install.
 */
async function stepCkSelftest(ctx: SharedCtx & { state: CkState }, ck: CkLayout, script: string, gpuUuid: string | null, notes: string[]): Promise<CkSelftest> {
  const { deps, layout } = ctx;
  stepProgress(ctx, "selftest", 0, "Self-test: keying a synthetic green screen clip on the GPU (a cold start can take a minute)");
  let answer: Record<string, unknown> | null = null;
  let message: string | null = null;
  try {
    const r = await runStep(
      ctx,
      "selftest",
      "selftest_failed",
      ck.venvPython,
      ["-I", "-u", script, "selftest", "--ck", ck.dir],
      ckRunEnv(deps, layout, ck, gpuUuid),
      ctx.t.selftestMs,
      (line, stream) => {
        if (stream !== "stdout" || !line.startsWith("{")) return;
        try {
          const j = JSON.parse(line) as { event?: string; done?: number; total?: number; phase?: string };
          if (j.event === "progress" && typeof j.done === "number" && typeof j.total === "number" && j.total > 0) stepProgress(ctx, "selftest", j.done / j.total);
          else if (j.event === "phase" && typeof j.phase === "string") stepProgress(ctx, "selftest", 0.1, `Self-test: ${j.phase}`);
        } catch {
          // not a protocol line
        }
      },
      true
    );
    answer = lastJson(r.stdout);
    if (!answer) message = `no result line (exit ${r.code}): ${r.stderr.slice(-3).join(" | ").slice(0, 300)}`;
    else if (answer.ok !== true) message = `${String(answer.error ?? "failed")}: ${String(answer.message ?? "")}`.trim().slice(0, 400);
  } catch (e) {
    if ((e instanceof InstallError && e.code === "cancelled") || ctx.cancel.cancelled) throw e;
    message = (e instanceof Error ? e.message : String(e)).slice(0, 400);
  }
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const result: CkSelftest = { ok: answer?.ok === true, iou: num(answer?.iou), seconds: num(answer?.seconds), vram_peak_gb: num(answer?.vram_peak_gb), message, at: iso(deps.now()) };
  if (!result.ok) notes.push(`CorridorKey was downloaded and checked but its self-test did not pass (${message ?? "no reason given"}), so ae_key will not use it. Press Install again to test again.`);
  stepProgress(ctx, "selftest", 1, result.ok ? `Self-test passed${result.iou !== null ? ` (IoU ${result.iou})` : ""}` : "Self-test did not pass");
  return result;
}

// ---------- status ----------

export interface CkStatus {
  root: string;
  state: "not_installed" | "installing" | "partial" | "complete";
  /** Complete, with its venv in place, and no install running. */
  installed: boolean;
  /** Installed and the self-test passed: the only state ae_key runs in. */
  usable: boolean;
  selftest: CkSelftest | null;
  last_error: CkState["error"];
  gpu: GpuInfo | null;
  accepted_at: string | null;
  job: InstallProgress | null;
  state_file: string;
}

export async function ckStatus(root: string, opts: { deps?: Partial<InstallDeps>; helper?: string | null } = {}): Promise<CkStatus> {
  const deps = withDeps(opts.deps);
  const ck = ckLayout(root, deps.platform, opts.helper ?? null);
  const st = await readCkState(root, deps.platform, deps.fs);
  const job = runningCkInstall(root, deps.platform);
  const complete = st?.status === "complete" && deps.fs.existsSync(ck.venvPython);
  const anything = deps.fs.existsSync(ck.dir);
  return {
    root,
    state: job ? "installing" : complete ? "complete" : st || anything ? "partial" : "not_installed",
    installed: complete && !job,
    usable: complete && !job && st?.selftest?.ok === true,
    selftest: st?.selftest ?? null,
    last_error: st?.error ?? null,
    gpu: st?.gpu ?? null,
    accepted_at: st?.license?.accepted_at ?? null,
    job,
    state_file: ck.state,
  };
}

/** True when CorridorKey is installed and its self-test passed (the check ae_key makes, with the runtime files). */
export async function ckUsable(root: string, opts: { deps?: Partial<InstallDeps> } = {}): Promise<boolean> {
  return (await ckStatus(root, opts)).usable;
}

// ---------- remove ----------

export interface CkRemoveOutcome {
  ok: boolean;
  root: string;
  removed: string[];
  /** Whether the shared runtime (uv, Python, cache, logs, the marker) went too: only when SAM is not installed. */
  runtime_removed: boolean;
  /** What stayed because SAM still uses it, in a sentence for the person. */
  note?: string;
  error?: { code: InstallErrorCode; message: string };
}

/**
 * Deletes CorridorKey: ck/ and its logs. When SAM is not in the folder (no state.json, venv or weights of SAM's) the
 * shared runtime goes with it, through removeRuntime (the marker last, then the folder when empty); when SAM is there,
 * uv, Python and the cache stay, and the outcome says so. Only through removeTree, never through a link, never outside
 * the root, and only in a folder holding .chroma-seg.
 */
export async function removeCk(root: string, opts: { deps?: Partial<InstallDeps> } = {}): Promise<CkRemoveOutcome> {
  const deps = withDeps(opts.deps);
  const p = pathApi(deps.platform);
  const result: CkRemoveOutcome = { ok: false, root, removed: [], runtime_removed: false };
  const fail = (code: InstallErrorCode, message: string): CkRemoveOutcome => ({ ...result, error: { code, message } });
  const problem = rootProblem(root, deps);
  if (problem) return fail("root_invalid", problem);
  if (runningCkInstall(root, deps.platform)) return fail("install_running", "A CorridorKey install is running: cancel it first. Nothing was deleted.");
  if (runningInstall(root, deps.platform)?.state === "running") return fail("install_running", "A SAM install is running in this folder: cancel it first. Nothing was deleted.");
  const moving = moveRefusal(root, deps.platform);
  if (moving) return fail("folder_moving", `${moving} Nothing was deleted.`);
  let st: fs.Stats;
  try {
    st = await deps.fs.lstat(root);
  } catch {
    return { ...result, ok: true };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return fail("root_invalid", `${root} is a link or a file, not the AI models folder: nothing deleted.`);
  const layout = rootLayout(root, deps.platform);
  if (!(await lexists(deps.fs, layout.marker))) return fail("root_not_ours", `${root} was not made by the AI models installer (no .chroma-seg in it): nothing deleted.`);

  // Before anything goes. Without SAM the shared runtime goes too, so any use of the folder counts (here or in another
  // After Effects); with SAM staying, only CorridorKey's own uses do.
  const samThere = (await lexists(deps.fs, layout.state)) || (await lexists(deps.fs, layout.venv)) || (await lexists(deps.fs, layout.hfHome));
  const mine = rootUses(root, deps.platform);
  const others = otherProcessUses(root, deps.platform);
  const busy = samThere ? [...mine, ...others].filter((u) => /ae_key|CorridorKey/i.test(u)) : [...mine, ...others];
  if (busy.length) return fail("in_use", `${samThere ? "CorridorKey" : "The AI models folder"} is in use (${busy.join(", ")}): wait for that to end, then remove ${samThere ? "it" : "it all"}. Nothing was deleted.`);

  const ck = ckLayout(root, deps.platform, null);
  if (await lexists(deps.fs, ck.dir)) {
    await removeTree(ck.dir, root, deps);
    result.removed.push("ck");
  }
  const logNames = await deps.fs.readdir(layout.logs).catch(() => [] as string[]);
  for (const n of logNames.filter((x) => /^ck-.*\.log(\.\d+)?$/.test(x))) {
    await removeTree(p.join(layout.logs, n), root, deps);
    result.removed.push(`logs/${n}`);
  }
  if (samThere) {
    result.note = "SAM is still installed in this folder and uses uv, Python and the package cache, so those stayed. Only CorridorKey was removed.";
    result.ok = true;
    return result;
  }
  const rt = await removeRuntime(root, { deps: opts.deps });
  if (!rt.ok) return { ...result, error: rt.error ?? { code: "internal", message: "The shared runtime could not be removed." } };
  result.removed.push(...rt.removed);
  result.runtime_removed = true;
  result.ok = true;
  return result;
}
