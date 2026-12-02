/**
 * server/src/segment/paths.ts
 *
 * Where the segmentation helper and its files are, and which Python runs it (ae_segment).
 *
 * <segRoot> = the `segment.root` setting, else `<data dir>/seg`:
 *   venv/                 the managed venv (a later version installs it): Scripts/python.exe | bin/python
 *   hf/                   HF_HOME, the model weights
 *   torch/, cuda/         TORCH_HOME and CUDA_CACHE_PATH
 *   jobs/<job id>/        frames/ rendered for one run (deleted after the write), stats.json, review.png
 *   logs/worker.log       the helper's stderr, rotated at 5 MB
 *
 * The Python, in this order: the `segment.python` setting (an absolute path), the managed venv, else nothing. PATH is
 * never searched: After Effects started from Finder has launchd's PATH, and a stray Python on it would be a guess.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultDataDir } from "../quarantine.js";
import type { SegmentSettings } from "../settings.js";
import { locateToolScript } from "../tools/ext/dialogs.js";

/** The helper, under panel/tools (locateToolScript takes the sub-path). */
export const HELPER_SCRIPT = path.join("segment", "chroma_segment.py");

/** The Python packages the helper needs, as people install them. */
export const HELPER_DEPS = "torch, transformers>=5.25,<6, numpy and pillow";

export function segRoot(settings: Pick<SegmentSettings, "root"> | null | undefined, dataDir: string = defaultDataDir()): string {
  return settings?.root ? settings.root : path.join(dataDir, "seg");
}

/** The managed venv's python, whether or not it exists. */
export function managedPython(root: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.join(root, "venv", "Scripts", "python.exe") : path.join(root, "venv", "bin", "python");
}

export function locateHelper(startDir?: string): string | null {
  return locateToolScript(HELPER_SCRIPT, startDir);
}

export const jobsDir = (root: string): string => path.join(root, "jobs");
export const jobDir = (root: string, jobId: string): string => path.join(jobsDir(root), jobId);
export const logsDir = (root: string): string => path.join(root, "logs");
export const workerLogPath = (root: string): string => path.join(logsDir(root), "worker.log");

/** The helper's own environment variables: its caches inside segRoot, runs offline, nothing reported back. */
export function helperEnv(root: string): Record<string, string> {
  return {
    HF_HOME: path.join(root, "hf"),
    TORCH_HOME: path.join(root, "torch"),
    CUDA_CACHE_PATH: path.join(root, "cuda"),
    // -I ignores PYTHON* variables; the helper sets UTF-8 and line buffering itself. Kept for a Python run without -I.
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    // A run never touches the network: weights come from HF_HOME or the run fails with model_missing.
    HF_HUB_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
    PYTORCH_ENABLE_MPS_FALLBACK: "1",
  };
}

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
  return {
    ok: false,
    error: "segment_runtime_missing",
    missing,
    root,
    message:
      `Segmentation needs a local Python with ${HELPER_DEPS} (SAM 2.1 runs on this machine; nothing is uploaded): ${missing.join("; ")}. ` +
      `Point the setting "segment": { "python": "<absolute path to python.exe or bin/python>" }${where} at a Python that has them (a venv works; ae_segment reads the file again on its next call), ` +
      `and put the weights in ${path.join(root, "hf")} (or point segment.root at a folder whose hf/ holds them). A later version installs all of this with ae_segment_setup.`,
  };
}

/** A run's frames, numbered from 0 in render order: f_00000.png ... */
export const frameName = (i: number): string => `f_${String(i).padStart(5, "0")}.png`;

/**
 * Keeps the newest `keep` job folders (their stats.json and review.png) and deletes the rest, never `except`.
 * Only folders named like our job ids are touched.
 */
export function pruneJobs(root: string, keep: number, except: string[] = []): string[] {
  const dir = jobsDir(root);
  const removed: string[] = [];
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^seg_[A-Za-z0-9_-]{1,80}$/.test(e.name) && !except.includes(e.name))
      .map((e) => ({ name: e.name, t: fs.statSync(path.join(dir, e.name)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of entries.slice(keep)) {
      fs.rmSync(path.join(dir, old.name), { recursive: true, force: true });
      removed.push(old.name);
    }
  } catch {
    // housekeeping only
  }
  return removed;
}
