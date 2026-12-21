/**
 * server/src/segment/paths.ts
 *
 * Where the segmentation helper and its files are, and which Python runs it (ae_segment).
 *
 * <segRoot> = the `segment.root` setting, else `<data dir>/seg`:
 *   venv/                 the managed venv (ae_segment_setup installs it): Scripts/python.exe | bin/python
 *   hf/                   HF_HOME, the model weights (hf/hub is HF_HUB_CACHE)
 *   torch/, cuda/         TORCH_HOME and CUDA_CACHE_PATH
 *   jobs/<job id>/        frames/ rendered for one run (deleted after the write), stats.json, review.png
 *   logs/worker.log       the helper's stderr, rotated at 5 MB
 * The installer's own entries (uv/, py/, cache/, state.json, ...) are in install.ts; it takes the venv's Python and the
 * helper's folders and environment from here, so the worker and the installer agree on them.
 *
 * The Python, in this order: the `segment.python` setting (an absolute path), the managed venv, else nothing. PATH is
 * never searched: After Effects started from Finder has launchd's PATH, and a stray Python on it would be a guess.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultDataDir } from "../quarantine.js";
import { instanceId } from "../instance.js";
import { rootUses } from "./activity.js";
import type { SegmentSettings } from "../settings.js";
import { locateToolScript } from "../tools/ext/dialogs.js";

/** The helper, under panel/tools (locateToolScript takes the sub-path). */
export const HELPER_SCRIPT = path.join("segment", "chroma_segment.py");

/** The Python packages the helper needs, as people install them. */
export const HELPER_DEPS = "torch, transformers>=5.25,<6, numpy and pillow";

/** That platform's path functions (a Windows path stays one in a test run on macOS, and the other way round). */
const pathFor = (platform: NodeJS.Platform): path.PlatformPath => (platform === "win32" ? path.win32 : path.posix);

export function segRoot(settings: Pick<SegmentSettings, "root"> | null | undefined, dataDir: string = defaultDataDir()): string {
  return settings?.root ? settings.root : path.join(dataDir, "seg");
}

/** The managed venv's python, whether or not it exists (the installer makes it there). */
export function managedPython(root: string, platform: NodeJS.Platform = process.platform): string {
  const p = pathFor(platform);
  return platform === "win32" ? p.join(root, "venv", "Scripts", "python.exe") : p.join(root, "venv", "bin", "python");
}

export function locateHelper(startDir?: string): string | null {
  return locateToolScript(HELPER_SCRIPT, startDir);
}

/**
 * In a fleet instance (instance.ts) several After Effects share this root, so each keeps its jobs in
 * `jobs/inst-<id>/` (not named like a job id, so no other After Effects' pruneJobs or sweepJobFrames touches it) and its
 * worker log in `logs/worker-<id>.log` (no rotation race on one file). Without an instance: `jobs/` and `worker.log`.
 */
export const jobsDir = (root: string, env: NodeJS.ProcessEnv = process.env): string => {
  const id = instanceId(env);
  return id ? path.join(root, "jobs", `inst-${id}`) : path.join(root, "jobs");
};
export const jobDir = (root: string, jobId: string, env: NodeJS.ProcessEnv = process.env): string => path.join(jobsDir(root, env), jobId);
export const logsDir = (root: string): string => path.join(root, "logs");
export const workerLogPath = (root: string, env: NodeJS.ProcessEnv = process.env): string => {
  const id = instanceId(env);
  return path.join(logsDir(root), id ? `worker-${id}.log` : "worker.log");
};

/** The helper's cache folders inside segRoot. `hfHome` moves the weights elsewhere (the installer's option). */
export function helperDirs(root: string, platform: NodeJS.Platform = process.platform, hfHome?: string): { hfHome: string; hubCache: string; torchHome: string; cudaCache: string } {
  const p = pathFor(platform);
  const hf = hfHome ?? p.join(root, "hf");
  return { hfHome: hf, hubCache: p.join(hf, "hub"), torchHome: p.join(root, "torch"), cudaCache: p.join(root, "cuda") };
}

export interface HelperEnvOptions {
  platform?: NodeJS.Platform;
  /** The weights' folder when it is not <root>/hf. */
  hfHome?: string;
  /** Only the installer's fetch goes online; every other run of the helper is offline. */
  online?: boolean;
}

/**
 * The helper's own environment variables, for the worker and for the installer's fetch and self-test: its caches
 * inside segRoot, offline except for a fetch, nothing reported back. HF_HUB_CACHE is set as well as HF_HOME because
 * huggingface_hub takes HF_HUB_CACHE first: one inherited from the panel's environment would look for the weights
 * outside segRoot (and see HELPER_ENV_DROP for the older names).
 */
export function helperEnv(root: string, o: HelperEnvOptions = {}): Record<string, string> {
  const dirs = helperDirs(root, o.platform, o.hfHome);
  const env: Record<string, string> = {
    HF_HOME: dirs.hfHome,
    HF_HUB_CACHE: dirs.hubCache,
    TORCH_HOME: dirs.torchHome,
    CUDA_CACHE_PATH: dirs.cudaCache,
    // -I ignores PYTHON* variables; the helper sets UTF-8 and line buffering itself. Kept for a Python run without -I.
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONNOUSERSITE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
    PYTORCH_ENABLE_MPS_FALLBACK: "1",
  };
  // A run never touches the network: weights come from HF_HUB_CACHE or the run fails with model_missing.
  if (!o.online) env.HF_HUB_OFFLINE = "1";
  return env;
}

/**
 * Variables of the parent's environment that would send the helper's model cache elsewhere (huggingface_hub and
 * transformers read them before HF_HOME): removed before the helper starts. HF_HUB_CACHE is not here: helperEnv
 * sets it.
 */
export const HELPER_ENV_DROP = [
  "HUGGINGFACE_HUB_CACHE",
  "HF_ASSETS_CACHE",
  "HF_XET_CACHE",
  "TRANSFORMERS_CACHE",
  "PYTORCH_TRANSFORMERS_CACHE",
  "PYTORCH_PRETRAINED_BERT_CACHE",
] as const;

/**
 * The environment the worker starts the helper with: the parent's, without HELPER_ENV_DROP (by name in any case on
 * Windows, where a copy of process.env keeps the names' own case), then the helper's own, then `extra`.
 */
export function helperSpawnEnv(base: NodeJS.ProcessEnv, root: string, extra: Record<string, string> = {}, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const own = helperEnv(root, { platform });
  const drop = new Set<string>([...HELPER_ENV_DROP, ...Object.keys(own)].map((k) => (platform === "win32" ? k.toUpperCase() : k)));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (!drop.has(platform === "win32" ? k.toUpperCase() : k)) env[k] = v;
  }
  return { ...env, ...own, ...extra };
}

/**
 * The variables that start the helper on one GPU: nvidia-smi's UUID for it in CUDA_VISIBLE_DEVICES. Left to itself,
 * CUDA numbers the GPUs fastest first, not in nvidia-smi's order, so on a machine with two cards the helper can run
 * on another card than the one the install chose (2026-12-20: PRISM's SAM jobs ran on its RTX 4090, not the 5090).
 * Empty when there is no UUID, or when the person's own environment already sets CUDA_VISIBLE_DEVICES: theirs wins.
 */
export function gpuPinEnv(uuid: string | null | undefined, base: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (!uuid || !GPU_UUID.test(uuid)) return {};
  const own = Object.keys(base).some((k) => (platform === "win32" ? k.toUpperCase() : k) === "CUDA_VISIBLE_DEVICES" && (base[k] ?? "") !== "");
  return own ? {} : { CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: uuid };
}

/** nvidia-smi's GPU UUID ("GPU-" and hex groups), as CUDA_VISIBLE_DEVICES takes it. */
export const GPU_UUID = /^GPU-[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;

export interface SegmentRuntime {
  python: string;
  helper: string;
  root: string;
  /** "setting": segment.python; "managed": the venv under segRoot. */
  source: "setting" | "managed";
}

export type RuntimeCheck =
  | { ok: true; runtime: SegmentRuntime }
  | { ok: false; error: "segment_runtime_missing"; message: string; missing: string[]; root: string };

export interface RuntimeOptions {
  settings?: SegmentSettings | null;
  /** Where settings.json is, for the message. */
  settingsPath?: string;
  /** Why settings.json could not be read (SettingsStore.loadError): the message leads with it. */
  settingsError?: string | null;
  dataDir?: string;
  /** The helper script; default: located under panel/tools. Null: not found. */
  helper?: string | null;
  exists?: (p: string) => boolean;
  platform?: NodeJS.Platform;
}

/** The Python and helper to run, or what is missing and how to get it. Only looks at files: never runs anything. */
export function resolveRuntime(o: RuntimeOptions = {}): RuntimeCheck {
  const exists = o.exists ?? ((p: string) => fs.existsSync(p));
  const root = segRoot(o.settings, o.dataDir);
  const helper = o.helper !== undefined ? o.helper : locateHelper();
  const missing: string[] = [];
  let python: string | null = null;
  let source: SegmentRuntime["source"] = "managed";
  const setPy = o.settings?.python ?? null;
  if (setPy) {
    if (exists(setPy)) {
      python = setPy;
      source = "setting";
    } else missing.push(`the Python in the segment.python setting (${setPy}) does not exist`);
  } else {
    const managed = managedPython(root, o.platform);
    if (exists(managed)) python = managed;
    else missing.push(`no segment.python setting and no managed Python at ${managed}`);
  }
  if (!helper || !exists(helper)) missing.push(`the helper panel/tools/${HELPER_SCRIPT.split(path.sep).join("/")} is not in this install`);
  if (python && helper && missing.length === 0) return { ok: true, runtime: { python, helper, root, source } };
  const where = o.settingsPath ? ` in ${o.settingsPath}` : " in the server's settings.json";
  const unreadable = o.settingsError
    ? `The settings file${o.settingsPath ? ` ${o.settingsPath}` : ""} could not be read (${o.settingsError}), so the segment settings from before that edit apply: fix the file (a Windows path needs / or \\\\ in JSON). `
    : "";
  return {
    ok: false,
    error: "segment_runtime_missing",
    missing,
    root,
    message:
      `${unreadable}Segmentation needs a local Python with ${HELPER_DEPS} (SAM 2.1 runs on this machine; nothing is uploaded): ${missing.join("; ")}. ` +
      `ae_segment_setup installs one into ${root} (action "status" says what it downloads, how much and where; ask the user in the chat before action "install" with user_confirmed: true). ` +
      `Or point the setting "segment": { "python": "<absolute path to python.exe or bin/python>" }${where} at a Python of the user's that has them (a venv works; ae_segment reads the file again on its next call), ` +
      `with the weights in ${path.join(root, "hf")} (or a segment.root whose hf/ holds them).`,
  };
}

/** A run's frames, numbered from 0 in render order: f_00000.png ... */
export const frameName = (i: number): string => `f_${String(i).padStart(5, "0")}.png`;

/** The folders of a job that hold frames for the helper, and so are swept when a run left them behind. */
const FRAME_FOLDERS = ["frames", "input"] as const;

/** A job folder of ae_segment (seg_...) or ae_key (key_...). */
const JOB_FOLDER = /^(seg|key)_[A-Za-z0-9_-]{1,80}$/;

/**
 * The job ids (seg_..., key_...) this After Effects is running in `root` now, from activity.ts: ae_segment and ae_key
 * hold a use named after the job for as long as it runs. They are never swept or pruned, however long a run takes or
 * waits in the GPU queue (another After Effects' runs are spared by STALE_FRAMES_MS, and ae_key touches its input/).
 */
function liveJobIds(root: string): string[] {
  const ids: string[] = [];
  for (const use of rootUses(root)) for (const m of use.matchAll(/\b(?:seg|key)_[A-Za-z0-9_-]{1,80}/g)) ids.push(m[0]);
  return ids;
}

/**
 * How long a job's frames/ may sit unchanged before it counts as left over. A run deletes its frames as soon as the
 * helper is done with them; frames that stay belong to a run cut short (After Effects quit or crashed, the panel
 * restarted). The wait spares a run that another After Effects on the same segRoot is rendering or segmenting now.
 */
export const STALE_FRAMES_MS = 60 * 60_000;

/**
 * Deletes the frames/ folder of every job folder not in `except` whose frames have not changed for `staleMs`, and
 * returns those jobs' names. stats.json and review.png stay (pruneJobs keeps the newest folders). Only folders named
 * like our job ids are touched. `remove` deletes one frames folder (the worker passes one that does it in the
 * background).
 */
export function sweepJobFrames(
  root: string,
  except: string[] = [],
  staleMs: number = STALE_FRAMES_MS,
  now: number = Date.now(),
  remove: (dir: string) => void = (dir) => fs.rmSync(dir, { recursive: true, force: true })
): string[] {
  const dir = jobsDir(root);
  const swept: string[] = [];
  let names: string[] = [];
  try {
    const spare = [...except, ...liveJobIds(root)];
    names = fs.readdirSync(dir).filter((n) => JOB_FOLDER.test(n) && !spare.includes(n));
  } catch {
    return swept;
  }
  for (const name of names) {
    // ae_segment's rendered frames, and ae_key's input frames (linked or rendered)
    for (const part of FRAME_FOLDERS) {
      const frames = path.join(dir, name, part);
      try {
        const st = fs.lstatSync(frames);
        if (!st.isDirectory() || now - st.mtimeMs < staleMs) continue;
        remove(frames);
        if (!swept.includes(name)) swept.push(name);
      } catch {
        // no frames, or housekeeping that can wait for the next sweep
      }
    }
  }
  return swept;
}

/**
 * Keeps the newest `keep` job folders (their stats.json and review.png) and deletes the rest, never `except`; frames
 * left over in the kept ones go too (sweepJobFrames). A folder changed less than `staleMs` ago may belong to a run
 * another service is doing now: it is spared, but still counts towards `keep` (not in a fleet instance, whose jobs
 * folder is its own). Only folders named like our job ids are touched.
 */
export function pruneJobs(root: string, keep: number, except: string[] = [], staleMs: number = STALE_FRAMES_MS, now: number = Date.now()): string[] {
  const dir = jobsDir(root);
  const removed: string[] = [];
  const live = liveJobIds(root);
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && JOB_FOLDER.test(e.name) && !except.includes(e.name) && !live.includes(e.name))
      .map((e) => ({ name: e.name, t: fs.statSync(path.join(dir, e.name)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of entries.slice(keep)) {
      // A fleet instance has its own jobs folder (jobsDir, inst-<id>): nobody else runs in it, so nothing is spared.
      if (instanceId() === null && now - newestChange(path.join(dir, old.name), old.t) < staleMs) continue;
      fs.rmSync(path.join(dir, old.name), { recursive: true, force: true });
      removed.push(old.name);
    }
  } catch {
    // housekeeping only
  }
  sweepJobFrames(root, except, staleMs, now);
  return removed;
}

/** The newest mtime of a job folder, its files, its frames/ and the frames in it (a run writes there without touching the folder). */
function newestChange(folder: string, own: number): number {
  let newest = own;
  const look = (p: string) => {
    try {
      newest = Math.max(newest, fs.lstatSync(p).mtimeMs);
    } catch {
      // gone meanwhile
    }
  };
  for (const dir of [folder, ...FRAME_FOLDERS.map((n) => path.join(folder, n))]) {
    look(dir);
    try {
      for (const n of fs.readdirSync(dir)) look(path.join(dir, n));
    } catch {
      // missing or unreadable: what was seen stands
    }
  }
  return newest;
}
