/**
 * server/src/segment/move.ts
 *
 * Moves the AI models folder (segRoot: SAM 2.1, SAM 3, the uv and Python runtime, later CorridorKey's ck/) to another
 * place, and puts the target rules for choosing a folder (Change, when nothing is installed; Move, when something is)
 * in one place. The folder holds some 10 GB the person waited for, so every step is written to be undone, and the
 * setting that points at the folder is switched last:
 *
 *   same volume   write the record, rename the folder, re-point the links that named the old place, rebuild each
 *                 Python environment offline beside the old one (<venv>.move) and swap it in (the old one stays as
 *                 <venv>.old), check it works, switch the setting, delete the .old folders, delete the record.
 *   other volume  count what to copy, check the free space, copy the known entries (never through a link, a hard
 *                 linked file once, every file's size checked), rebuild the environments in the copy, check it
 *                 (with the weights' hashes), switch the setting, delete the old folder's known entries, the marker
 *                 last, delete the record.
 *
 * A failure or a cancel before the setting switches undoes everything: the folder is where it was, the setting is
 * untouched, a partial copy is deleted (only when it carries this move's own marker). After the switch the move rolls
 * forward: what is left of the old folder is deleted, and a failure there is only a note. Nothing outside this
 * folder's known entries is ever deleted; the person's own files in it stay and are reported.
 *
 * A Python environment cannot simply be moved: its pyvenv.cfg holds the absolute path of the Python it was made with.
 * It is rebuilt offline from the moved uv, Python and package cache (the packages are hard-linked from the cache, so
 * it takes seconds and no network): a MoveEnv says how (samMoveEnv for SAM, CorridorKey adds its own).
 *
 * The record `<data dir>/seg-move.json` says where a move got to; recoverMove (called once when the panel starts) reads
 * it after a crash or a quit and either undoes the move or finishes it, by what the setting says. Every outside
 * effect (files, programs, the clock, free space, the helper) is a dependency, so tests need no uv, Python or network.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { instanceId } from "../instance.js";
import type { SettingsStore } from "../settings.js";
import { IN_USE_DIR, carryOwnJobs, folderKey, otherProcessUses, ownJobIds, rootUses, setMoving } from "./activity.js";
import { CK_LOCKS, ckLayout, ckLockFor } from "./ck-manifest.js";
import {
  CancelSignal,
  DEFAULT_TIMEOUTS,
  KNOWN_ENTRIES,
  Limiter,
  checkModel,
  defaultDeps,
  freeBytes,
  isInside,
  killTreeSync,
  longPathNeed,
  longPathsEnabled,
  nodeFs,
  readState,
  removeTree,
  rootLayout,
  rootProblem,
  runProgram,
  runningInstall,
  unknownEntries,
  uvEnv,
  findSam3,
  helperGpu,
  type FsOps,
  type InstallDeps,
  type InstallState,
} from "./install.js";
import { LOCKS, PYTHON_VERSION, type LockSpec, type ModelName } from "./manifest.js";
import { locateHelper, managedPython, segRoot } from "./paths.js";
import { SegmentWorker, onSegmentShutdown, segmentWorkers, type ProbeInfo, type SegmentWorkerOptions } from "./worker.js";

// ---------- names ----------

/** The folder made inside a chosen folder that already holds other files (an install refuses a folder with someone's files). */
export const SAM_SUBFOLDER = "chroma-ae-mcp-seg";
/** The marker an install writes first: only a folder that has it is ours to move or delete. */
const MARKER = ".chroma-seg";
/** Written into a copy's target before the first file, so a half-made copy can be told from anything else. */
export const MOVE_MARKER = ".chroma-seg-move";

/** The folder other After Effects write what they are doing in the AI models folder into: not ours to copy or delete. */
const IN_USE = IN_USE_DIR;
/** A record younger than this, with a live process behind it, is a move running somewhere (the heartbeat is every 30 s). */
const RECORD_LIVE_MS = 2 * 60_000;
/** An install or a job that wrote to the folder this recently may be running in another After Effects. */
const RECENT_MS = 10 * 60_000;
/**
 * Whether something `age` ms old counts as recent. A time a little in the future counts too: on Windows a folder made a
 * moment ago has an mtime up to 1.5 ms ahead of Date.now() (measured on PRISM, 2026-12-21: 1751 of 2000 new folders), so a
 * check that ran within that time missed it (CI, Node 20 and 22). A minute of slack also covers another computer's clock
 * on a shared drive.
 */
const isRecent = (age: number): boolean => age > -60_000 && age < RECENT_MS;

/** Every entry the installers and the helper make in the folder (install.ts KNOWN_ENTRIES, and CorridorKey's ck/). */
/** Not `.in-use`: other After Effects write there, so a move neither copies it nor deletes it (it is deleted only when empty). */
export const MOVE_ENTRIES: readonly string[] = Array.from(new Set<string>([...KNOWN_ENTRIES, "ck"])).filter((n) => n !== IN_USE);
/** Installer scratch: not copied, deleted with the old folder. */
const COPY_SKIP_TOP = ["tmp", "uv.partial", "state.json.tmp"];
/** Entries that say something is installed (the marker, logs, jobs and scratch alone do not). */
const DATA_ENTRIES = ["uv", "py", "cache", "hf", "venv", "ck", "bin", "state.json"];

// ---------- errors ----------

/** The person (or the panel's shutdown) cancelled the move. */
export class MoveCancelled extends Error {
  constructor() {
    super("The move was cancelled.");
    this.name = "MoveCancelled";
  }
}

/** A move that cannot go on, with the code the panel shows. */
export class MoveError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "MoveError";
  }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number): string => new Date(ms).toISOString();
const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

// ---------- dependencies ----------

/** The file calls a move makes beyond install.ts's FsOps. Defaults: node:fs. */
export interface MoveFsOps extends FsOps {
  /** Copies one file in chunks (so a cancel is heard inside a 4 GB file), reporting each chunk. */
  copyFile(from: string, to: string, o: { size: number; chunkBytes: number; onBytes: (n: number) => void; cancel: CancelSignal }): Promise<void>;
  link(existing: string, p: string): Promise<void>;
  symlink(target: string, p: string, type: "dir" | "file" | "junction"): Promise<void>;
  readlink(p: string): Promise<string>;
  utimes(p: string, atimeMs: number, mtimeMs: number): Promise<void>;
  /** lstat with exact 64-bit device and file numbers (a plain number loses them on NTFS). */
  lstatBig(p: string): Promise<fs.BigIntStats>;
  /** Writes a file and fsyncs it before returning (the record and state.json: a rename of an unsynced file can leave it empty after a power cut). `exclusive`: fails with EEXIST when the file is there. */
  writeDurable(p: string, text: string, exclusive: boolean): Promise<void>;
}

export const nodeMoveFs: MoveFsOps = {
  ...nodeFs,
  copyFile: async (from, to, o) => {
    const src = await fs.promises.open(from, "r");
    try {
      const dst = await fs.promises.open(to, "wx");
      try {
        const buf = Buffer.allocUnsafe(Math.max(1, Math.min(o.chunkBytes, Math.max(o.size, 1))));
        for (;;) {
          if (o.cancel.cancelled) throw new MoveCancelled();
          const { bytesRead } = await src.read(buf, 0, buf.length, null);
          if (bytesRead === 0) break;
          let off = 0;
          while (off < bytesRead) {
            const { bytesWritten } = await dst.write(buf, off, bytesRead - off);
            off += bytesWritten;
          }
          o.onBytes(bytesRead);
        }
      } finally {
        await dst.close();
      }
    } finally {
      await src.close();
    }
  },
  link: (a, b) => fs.promises.link(a, b),
  symlink: (t, p, type) => fs.promises.symlink(t, p, type),
  readlink: (p) => fs.promises.readlink(p),
  utimes: (p, a, m) => fs.promises.utimes(p, new Date(a), new Date(m)),
  lstatBig: (p) => fs.promises.lstat(p, { bigint: true }),
  writeDurable: async (p, text, exclusive) => {
    const h = await fs.promises.open(p, exclusive ? "wx" : "w");
    try {
      await h.writeFile(text);
      await h.sync();
    } finally {
      await h.close();
    }
  },
};

/** A running helper, as far as a move needs to know it (segment/worker.ts SegmentWorker). */
export interface MoveWorkerLike {
  readonly root: string;
  readonly busy: boolean;
  stop(): Promise<void>;
}

/** Everything outside this module a move touches, for tests to replace. All optional. */
export interface MoveDeps {
  fs?: Partial<MoveFsOps>;
  pid?: number;
  /** Whether a process lives (process.kill(pid, 0)). */
  pidAlive?: (pid: number) => boolean;
  now?: () => number;
  /** Whether two folders are on one volume (then the folder is renamed, not copied). Default: the same stat.dev. */
  sameVolume?: (a: string, b: string) => Promise<boolean>;
  /** Free bytes on the volume of a folder; null when unknown. Default: install.ts freeBytes. */
  freeBytes?: (dir: string) => Promise<number | null>;
  /** The running helpers. Default segmentWorkers(). */
  workers?: () => MoveWorkerLike[];
  /** Called at named points of a move (tests cancel, fail or "crash" there); a throw there is a failure at that point. */
  hook?: (point: string, info: Record<string, unknown>) => void | Promise<void>;
  /** A copy's chunk size (default 8 MiB). */
  chunkBytes?: number;
  /** Tries and delay for a rename that Windows refuses while a scanner or another program holds a file (default 5, 400 ms). */
  renameRetries?: { tries: number; delayMs: number };
  /** How often a long copy refreshes its record, so another After Effects can tell it lives (default 30 s). */
  heartbeatMs?: number;
  /** Files copied at once (default 4). */
  copyConcurrency?: number;
  /** Adds work to the panel's shutdown (default onSegmentShutdown). */
  onShutdown?: (fn: () => void) => () => void;
}

export interface MoveOptions {
  settings: Pick<SettingsStore, "refreshIfChanged" | "get" | "updateSegment">;
  dataDir: string;
  installDeps?: Partial<InstallDeps>;
  deps?: MoveDeps;
  /** The Python environments to rebuild (samMoveEnv, CorridorKey's). */
  envs: MoveEnv[];
  log?: (level: string, message: string) => void;
}

/** The InstallDeps with every default filled (install.ts keeps its own copy of this private). */
function fullDeps(partial?: Partial<InstallDeps>): InstallDeps {
  const d: InstallDeps = { ...defaultDeps(), ...(partial ?? {}) };
  if (!partial?.checkModel) d.checkModel = (hfHome, name, hash) => checkModel(hfHome, name, d.fs, d.platform, hash);
  if (partial?.spawn && !partial.spawnSync) d.spawnSync = undefined;
  return d;
}

interface Eng {
  deps: InstallDeps;
  mfs: MoveFsOps;
  p: path.PlatformPath;
  platform: NodeJS.Platform;
  now: () => number;
  pid: number;
  pidAlive: (pid: number) => boolean;
  chunkBytes: number;
  retries: { tries: number; delayMs: number };
  heartbeatMs: number;
  copyConcurrency: number;
  recordFile: string;
  /** Record writes one after another: the heartbeat and a phase change must not share the temporary file. */
  chain: Promise<void>;
  log: (level: string, message: string) => void;
  hook: (point: string, info?: Record<string, unknown>) => Promise<void>;
  sameVolume: (a: string, b: string) => Promise<boolean>;
  free: (dir: string) => Promise<number | null>;
  workers: () => MoveWorkerLike[];
  onShutdown: (fn: () => void) => () => void;
}

function engine(o: { dataDir: string; installDeps?: Partial<InstallDeps>; deps?: MoveDeps; log?: MoveOptions["log"] }): Eng {
  const deps = fullDeps(o.installDeps);
  const d = o.deps ?? {};
  const mfs: MoveFsOps = { ...nodeMoveFs, ...(deps.fs ?? {}), ...(d.fs ?? {}) } as MoveFsOps;
  deps.fs = mfs;
  const p = pathApi(deps.platform);
  const hostStatDev = async (x: string): Promise<number | null> => {
    let probe = x;
    while (!(await mfs.stat(probe).then(() => true, () => false))) {
      const up = p.dirname(probe);
      if (up === probe) return null;
      probe = up;
    }
    return (await mfs.stat(probe)).dev;
  };
  return {
    deps,
    mfs,
    p,
    platform: deps.platform,
    now: d.now ?? deps.now,
    pid: d.pid ?? process.pid,
    pidAlive:
      d.pidAlive ??
      ((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (e) {
          return errCode(e) === "EPERM";
        }
      }),
    chunkBytes: d.chunkBytes ?? 8 << 20,
    retries: d.renameRetries ?? { tries: 5, delayMs: 400 },
    heartbeatMs: d.heartbeatMs ?? 30_000,
    copyConcurrency: Math.max(1, d.copyConcurrency ?? 4),
    recordFile: path.join(o.dataDir, "seg-move.json"),
    chain: Promise.resolve(),
    log: o.log ?? (() => undefined),
    hook: async (point, info = {}) => {
      await d.hook?.(point, info);
    },
    sameVolume:
      d.sameVolume ??
      (async (a, b) => {
        const [x, y] = await Promise.all([hostStatDev(a), hostStatDev(b)]);
        return x !== null && y !== null && x === y;
      }),
    free: d.freeBytes ?? ((dir) => freeBytes(dir, deps)),
    workers: d.workers ?? (() => segmentWorkers()),
    onShutdown: d.onShutdown ?? onSegmentShutdown,
  };
}

// ---------- environments to rebuild ----------

export interface MoveEnvContext {
  cancel: CancelSignal;
  log(line: string): void;
}

/**
 * A Python environment that does not survive its folder moving (pyvenv.cfg holds the absolute path of its Python), and
 * how to make it again at the new place without the network.
 */
export interface MoveEnv {
  /** "SAM runtime", "CorridorKey": shown in messages. */
  name: string;
  /** Path segments under the root: ["venv"], ["ck", "venv"]. The move neither copies nor trusts that folder. */
  venv: string[];
  /** Whether this environment is installed in `root` (so it has to be rebuilt). */
  present(root: string): boolean;
  /** Before anything moves, while the old environment still works: how to rebuild it offline, or why it cannot be. */
  prepare(root: string): Promise<{ ok: true; plan: unknown; notes?: string[] } | { ok: false; code: string; message: string }>;
  /** False when this install has no environment of its own to rebuild (SAM with the segment.python setting): nothing is rebuilt, swapped or looked for, and only verify runs. Default true. */
  needsRebuild?(plan: unknown): boolean;
  /** Builds a fresh environment at `<target>/<venv>.move`, offline, from <target>'s uv, Python and cache. Throws on failure. */
  rebuild(target: string, plan: unknown, ctx: MoveEnvContext): Promise<void>;
  /** After the swap, before the setting switches: the environment works at `target` (copied: also hash-check the weights). */
  verify(target: string, o: { copied: boolean; cancel: CancelSignal; plan?: unknown }): Promise<{ ok: boolean; message: string }>;
}

/** `<root>/<venv segments>`. */
export const venvPathOf = (root: string, venv: string[], platform: NodeJS.Platform = process.platform): string => pathApi(platform).join(root, ...venv);

/** isInside without case where the file system has none (Windows, macOS): `folderKey` already ignores case there. */
const isInsideCI = (child: string, parent: string, platform: NodeJS.Platform): boolean =>
  platform === "win32" || platform === "darwin" ? isInside(child.toLowerCase(), parent.toLowerCase(), platform) : isInside(child, parent, platform);

const withinOrEqual = (child: string, parent: string, platform: NodeJS.Platform): boolean => folderKey(child, platform) === folderKey(parent, platform) || isInsideCI(child, parent, platform);

/** What SAM's environment needs to be rebuilt (the plan prepare returns). */
interface SamPlan {
  kind: "none" | "lock" | "freeze";
  spec?: LockSpec;
  lockPath?: string;
  /** `uv pip freeze` of the old environment: exact name==version lines. */
  freeze?: string[];
  /** The uv cache when it is not in the folder (state.json paths.cache): left where it is. */
  cacheDir: string | null;
  /** The weights' folder when it is not in the folder (paths.hf_home): left where it is. */
  hfOutside: string | null;
}

export interface SamMoveEnvOptions {
  lockDir?: string;
  helper?: string | null;
  deps?: Partial<InstallDeps>;
  /** The GPU the helper starts on. Default: install.ts helperGpu with state.json's gpu. */
  pickGpu?: (state: InstallState | null) => Promise<string | null>;
  /** Makes the helper that checks the moved environment (tests pass a stand-in; default a real SegmentWorker). */
  worker?: (o: SegmentWorkerOptions) => { start(): Promise<ProbeInfo>; stop(): Promise<void> };
  /** How long the helper's first answer may take (default the worker's). */
  startTimeoutMs?: number;
}

/**
 * SAM's runtime. prepare reads state.json: when the lock file in the helper's folder is still the one the install used
 * (its sha256 is state.lock.sha256) the environment is rebuilt from it with `--require-hashes`; when it changed (a newer
 * extension) the exact versions the old environment has now (`uv pip freeze`) are installed instead, without
 * dependencies. Both pass the same index arguments as the install, because uv's cache is keyed by index URL. With no
 * managed environment (the segment.python setting) there is nothing to rebuild and only the weights move.
 */
export function samMoveEnv(o: SamMoveEnvOptions = {}): MoveEnv {
  const d = (): InstallDeps => fullDeps(o.deps);
  const helperPath = (): string | null => (o.helper !== undefined ? o.helper : locateHelper());
  const venvOf = (root: string, platform: NodeJS.Platform) => venvPathOf(root, ["venv"], platform);

  async function sha256(file: string, fsx: FsOps): Promise<string> {
    return crypto.createHash("sha256").update(await fsx.readFile(file)).digest("hex");
  }

  /** Runs uv for a move: its output goes to the log, a cancel kills it, a non-zero exit is an error with its last lines. */
  async function uv(deps: InstallDeps, exe: string, args: string[], env: Record<string, string>, timeoutMs: number, ctx: { cancel: CancelSignal; log(l: string): void }): Promise<string[]> {
    const r = await runProgram(deps, exe, args, { env, timeoutMs, cancel: ctx.cancel, onLine: (l) => ctx.log(l) });
    if (r.cancelled) throw new MoveCancelled();
    if (r.timedOut) throw new Error(`uv ${args.slice(0, 2).join(" ")} took longer than ${Math.round(timeoutMs / 1000)} s and was stopped`);
    if (r.code !== 0) throw new Error(`uv ${args.slice(0, 2).join(" ")} exited with ${r.code}: ${[...r.stderr, ...r.stdout].slice(-4).join(" | ")}`);
    return r.stdout;
  }

  const indexArgs = (spec: LockSpec): string[] => ["--index-url", spec.index_url, ...spec.extra_index_urls.flatMap((u) => ["--extra-index-url", u]), "--index-strategy", spec.index_strategy];

  return {
    name: "SAM runtime",
    venv: ["venv"],
    present: (root) => d().fs.existsSync(pathApi(d().platform).join(root, "state.json")),
    needsRebuild: (plan) => (plan as SamPlan).kind !== "none",
    async prepare(root) {
      const deps = d();
      const p = pathApi(deps.platform);
      const layout = rootLayout(root, deps.platform);
      const state = await readState(layout.state, deps.fs);
      const outside = (given: string | undefined, own: string): string | null => {
        if (!given || withinOrEqual(given, root, deps.platform) || folderKey(given, deps.platform) === folderKey(own, deps.platform)) return null;
        return deps.fs.existsSync(given) ? given : null;
      };
      const cacheDir = outside(state?.paths?.cache, layout.cacheDir);
      const hfOutside = outside(state?.paths?.hf_home, layout.hfHome);
      const notes = hfOutside ? [`The weights in ${hfOutside} stay where they are.`] : [];
      if (cacheDir) notes.push(`The uv cache in ${cacheDir} stays where it is.`);
      if (!deps.fs.existsSync(layout.venvPython)) {
        const plan: SamPlan = { kind: "none", cacheDir, hfOutside };
        return { ok: true, plan, notes };
      }
      const refuse = (why: string) => ({ ok: false as const, code: "env_not_rebuildable", message: `${why} The Python environment could not be rebuilt without the network after a move: Remove and Install SAM again, then move it. Nothing was moved.` });
      if (!state?.lock) return refuse(`${layout.state} does not say which package lock the install used.`);
      if (!deps.fs.existsSync(layout.uvExe)) return refuse(`uv is missing from ${layout.uvDir}.`);
      const spec = Object.values(LOCKS).find((l) => l.file === state.lock?.file);
      if (!spec) return refuse(`The install's lock file (${state.lock.file}) is not one this version knows.`);
      const cache = cacheDir ?? layout.cacheDir;
      const entries = await deps.fs.readdir(cache).catch(() => [] as string[]);
      if (entries.length === 0) return refuse(`The uv cache (${cache}) is empty, so the packages are not on this computer outside the environment.`);
      const helper = helperPath();
      const lockDir = o.lockDir ?? (helper ? path.dirname(helper) : null);
      const lockPath = lockDir ? path.join(lockDir, spec.file) : null;
      if (lockPath && deps.fs.existsSync(lockPath) && (await sha256(lockPath, deps.fs)) === state.lock.sha256) {
        const plan: SamPlan = { kind: "lock", spec, lockPath, cacheDir, hfOutside };
        return { ok: true, plan, notes };
      }
      // The lock file in this extension is not the one the install used: take the versions the environment has now.
      try {
        const env = { ...uvEnv(deps, rootLayout(root, deps.platform, { cacheDir: cacheDir ?? undefined })), UV_OFFLINE: "1" };
        const lines = await uv(deps, layout.uvExe, ["pip", "freeze", "--python", layout.venvPython], env, DEFAULT_TIMEOUTS.uvMs, { cancel: new CancelSignal(), log: () => undefined });
        const pins = lines.map((l) => l.trim()).filter((l) => l.length > 0);
        if (pins.length === 0 || pins.some((l) => !/^[A-Za-z0-9_.-]+==[^\s;]+$/.test(l))) return refuse("The environment's packages could not be listed as exact versions.");
        const plan: SamPlan = { kind: "freeze", spec, freeze: pins, cacheDir, hfOutside };
        return { ok: true, plan, notes };
      } catch (e) {
        return refuse(`The lock file changed since the install and the environment's packages could not be listed (${errText(e)}).`);
      }
    },
    async rebuild(target, rawPlan, ctx) {
      const plan = rawPlan as SamPlan;
      if (plan.kind === "none") return;
      const deps = d();
      const p = pathApi(deps.platform);
      const layout = rootLayout(target, deps.platform, { cacheDir: plan.cacheDir ?? undefined });
      const env = { ...uvEnv(deps, layout), UV_OFFLINE: "1" };
      await deps.fs.mkdir(layout.tmp);
      const mv = `${venvOf(target, deps.platform)}.move`;
      const py = deps.platform === "win32" ? p.join(mv, "Scripts", "python.exe") : p.join(mv, "bin", "python");
      const spec = plan.spec as LockSpec;
      ctx.log(`uv venv ${mv}`);
      await uv(deps, layout.uvExe, ["venv", mv, "--python", PYTHON_VERSION, "--no-project", "--offline"], env, DEFAULT_TIMEOUTS.venvMs, ctx);
      if (plan.kind === "lock") {
        ctx.log(`uv pip install from ${plan.lockPath}`);
        await uv(deps, layout.uvExe, ["pip", "install", "--offline", "--python", py, "--require-hashes", "--no-build", "--strict", "-r", plan.lockPath as string, ...indexArgs(spec)], env, DEFAULT_TIMEOUTS.packagesMs, ctx);
      } else {
        const file = p.join(layout.tmp, "move-freeze.txt");
        await deps.fs.writeFile(file, `${(plan.freeze ?? []).join("\n")}\n`);
        ctx.log(`uv pip install ${plan.freeze?.length ?? 0} pinned packages`);
        await uv(deps, layout.uvExe, ["pip", "install", "--offline", "--python", py, "--no-deps", "-r", file, ...indexArgs(spec)], env, DEFAULT_TIMEOUTS.packagesMs, ctx);
      }
    },
    async verify(target, v) {
      const deps = d();
      const plan = (v.plan ?? { kind: "none", cacheDir: null, hfOutside: null }) as SamPlan;
      const layout = rootLayout(target, deps.platform, { cacheDir: plan.cacheDir ?? undefined, hfHome: plan.hfOutside ?? undefined });
      const state = await readState(layout.state, deps.fs);
      if (!state) return { ok: false, message: `state.json is missing or unreadable in ${target}.` };
      const models = Object.keys(state.models ?? {}) as ModelName[];
      const problems: string[] = [];
      const python = managedPython(target, deps.platform);
      // The helper starts and answers a ping: torch imports, the device is the install's, the weights are found.
      if (deps.fs.existsSync(python) && state.status === "complete") {
        const helper = helperPath();
        if (!helper) problems.push("the segmentation helper script is not in this install of the extension");
        else {
          const pickGpu = async () => (o.pickGpu ? o.pickGpu(state) : helperGpu(state.gpu ?? null, deps));
          const make = o.worker ?? ((x: SegmentWorkerOptions) => new SegmentWorker(x));
          const w = make({ python, helper, root: target, pickGpu, startTimeoutMs: o.startTimeoutMs, firstStartTimeoutMs: o.startTimeoutMs, ...(plan.hfOutside ? { env: { HF_HOME: plan.hfOutside, HF_HUB_CACHE: deps.platform === "win32" ? `${plan.hfOutside}\\hub` : `${plan.hfOutside}/hub` } } : {}) });
          const off = v.cancel.onCancel(() => void w.stop());
          try {
            const ping = await w.start();
            if (!ping.ok) problems.push("the helper started but reports it cannot run");
            for (const m of models) if (ping.models?.[m] !== true) problems.push(`the helper does not find the ${m} weights`);
            if (state.device === "cuda" && ping.device !== "cuda") problems.push(`the helper runs on ${ping.device ?? "no device"} but the install was for CUDA`);
          } catch (e) {
            if (v.cancel.cancelled) throw new MoveCancelled();
            problems.push(`the helper did not start (${errText(e)})`);
          } finally {
            off();
            await w.stop().catch(() => undefined);
          }
          if (v.cancel.cancelled) throw new MoveCancelled();
        }
      }
      // The weights: sizes always; hashes after a copy (the files were written by this move), not for a folder the
      // move did not touch.
      const hash = v.copied && !plan.hfOutside;
      for (const m of models) {
        if (v.cancel.cancelled) throw new MoveCancelled();
        const c = await deps.checkModel(layout.hfHome, m, hash);
        if (!c.ok) problems.push(`the ${m} weights do not check out (${c.problems.slice(0, 2).join("; ") || "missing"})`);
      }
      if (state.sam3) {
        if (v.cancel.cancelled) throw new MoveCancelled();
        const s3 = await findSam3(layout.hfHome, deps, hash);
        if (!s3.ok) problems.push(`SAM 3's weights do not check out (${s3.problems.slice(0, 2).join("; ") || "missing"})`);
      }
      return problems.length === 0 ? { ok: true, message: "ok" } : { ok: false, message: problems.join("; ") };
    },
  };
}

// ---------- target rules ----------

export interface TargetRequest {
  /** What the person picked. */
  folder: string;
  /** Change: nothing is installed, the folder is only chosen. Move: something is installed and will be moved there. */
  mode: "change" | "move";
  currentRoot: string;
  dataDir: string;
  /** Use the folder itself, never a subfolder of it (Use the default). */
  exact?: boolean;
  /** Move: the install's lock, for the Windows long-path check. */
  lock?: LockSpec | null;
  deps?: Partial<InstallDeps>;
}

export type TargetResult =
  | { ok: true; target: string; /** What segment.root becomes: null when the target is the default folder. */ setting: string | null; /** The target already holds a folder an install made (Change adopts it). */ adopt: boolean }
  | { ok: false; kind: string; message: string };

/**
 * Where a folder the person picked puts the AI models: shared by Change and Move.
 * An absolute path. An empty or missing folder is used as it is. A folder that holds another AI models folder
 * (.chroma-seg) is adopted by Change and refused by Move. Any other folder (a drive, the home folder, a folder of the
 * person's files) gets `chroma-ae-mcp-seg` inside it, which for a Move must be missing or empty. Never the drive's top
 * folder, the home folder or above, or a network share (install.ts rootProblem). A Move also never goes into the
 * current folder, onto it, or around it. On Windows the new place must fit torch's deepest path (or long paths must
 * be on). The default folder (<data dir>/seg) becomes the setting null.
 * Every refusal says nothing was changed.
 */
export async function resolveTarget(r: TargetRequest): Promise<TargetResult> {
  const deps = fullDeps(r.deps);
  const p = pathApi(deps.platform);
  const fsx = deps.fs;
  const move = r.mode === "move";
  const want = r.folder;
  const suffix = move ? "Nothing was moved." : "Nothing was changed.";
  if (typeof want !== "string" || !p.isAbsolute(want.trim())) return { ok: false, kind: "invalid_request", message: `Choose a folder by its full path, not "${want}". ${suffix}` };
  const picked = p.resolve(want.trim());
  const rp = { platform: deps.platform, homedir: deps.homedir };
  const listing = async (dir: string): Promise<string[] | null> => {
    try {
      return await fsx.readdir(dir);
    } catch {
      return null;
    }
  };
  const names = await listing(picked);
  const hasMarker = fsx.existsSync(p.join(picked, MARKER));
  if (move && hasMarker) return { ok: false, kind: "target_has_models", message: `${picked} already holds an AI models folder (it has a .chroma-seg marker). Pick an empty folder, or remove that one first. ${suffix}` };
  const usable = rootProblem(picked, rp) === null && (r.exact === true || names === null || names.length === 0 || (!move && hasMarker));
  const chosen = usable ? picked : r.exact ? picked : p.join(picked, SAM_SUBFOLDER);
  const problem = rootProblem(chosen, rp);
  if (problem) return { ok: false, kind: "root_invalid", message: `${problem} ${suffix}` };
  const adopt = !move && fsx.existsSync(p.join(chosen, MARKER));
  if (move) {
    const cur = p.resolve(r.currentRoot);
    if (folderKey(chosen, deps.platform) === folderKey(cur, deps.platform)) return { ok: false, kind: "target_is_current", message: `The AI models are in ${cur} already. Pick another folder. ${suffix}` };
    if (isInsideCI(chosen, cur, deps.platform)) return { ok: false, kind: "target_inside_current", message: `${chosen} is inside the folder being moved (${cur}). Pick a folder outside it. ${suffix}` };
    if (isInsideCI(cur, chosen, deps.platform)) return { ok: false, kind: "target_contains_current", message: `The folder being moved (${cur}) is inside ${chosen}. Pick a folder that does not contain it. ${suffix}` };
    // Through a junction or a link the paths can differ and still be the same place.
    const real = async (x: string): Promise<string | null> => {
      let probe = x;
      const tail: string[] = [];
      for (;;) {
        try {
          return p.join(await fs.promises.realpath(probe), ...tail.reverse());
        } catch {
          const up = p.dirname(probe);
          if (up === probe) return null;
          tail.push(p.basename(probe));
          probe = up;
        }
      }
    };
    const [rc, rt] = await Promise.all([real(cur), real(chosen)]);
    if (rc && rt && (withinOrEqual(rt, rc, deps.platform) || withinOrEqual(rc, rt, deps.platform))) return { ok: false, kind: "target_inside_current", message: `${chosen} and the current folder (${cur}) are the same place, or one holds the other, through a link. Pick another folder. ${suffix}` };
    if (fsx.existsSync(p.join(chosen, MARKER))) return { ok: false, kind: "target_has_models", message: `${chosen} already holds an AI models folder (it has a .chroma-seg marker). Pick another folder. ${suffix}` };
    const inside = await listing(chosen);
    if (inside !== null && inside.length > 0) return { ok: false, kind: "target_not_empty", message: `${chosen} is not empty (${inside.slice(0, 4).join(", ")}${inside.length > 4 ? ", ..." : ""}). Pick an empty folder: nothing in it was touched. ${suffix}` };
    if (deps.platform === "win32") {
      // SAM's deepest path, and CorridorKey's when ck/ is installed: its venv sits one folder deeper (ck\\venv), so it can
      // be the one that does not fit.
      const needs: Array<{ what: string; deepest: number; needed: boolean }> = [];
      if (r.lock) needs.push({ what: "torch's deepest file", ...longPathNeed(rootLayout(chosen, deps.platform), r.lock) });
      if (fsx.existsSync(p.join(cur, "ck"))) {
        const spec = ckLockFor(deps.platform, deps.arch) ?? CK_LOCKS["win-cu128"];
        const sitePackages = p.join(ckLayout(chosen, deps.platform, null).venv, "Lib", "site-packages");
        needs.push({ what: "CorridorKey's deepest file", ...longPathNeed({ sitePackages, cacheDir: rootLayout(chosen, deps.platform).cacheDir }, spec) });
      }
      const over = needs.filter((n) => n.needed).sort((x, y) => y.deepest - x.deepest)[0];
      if (over) {
        const enabled = await longPathsEnabled(deps);
        if (enabled !== true) {
          return {
            ok: false,
            kind: "long_paths",
            message:
              `${chosen} is too deep for Windows' path limit: ${over.what} would be ${over.deepest} characters there, over 259, and long paths are ${enabled === false ? "off" : "not known to be on"} (HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem LongPathsEnabled). ` +
              `Pick a shorter folder such as C:\\chroma-seg. ${suffix}`,
          };
        }
      }
    }
  }
  const isDefault = p.resolve(chosen) === p.resolve(r.dataDir, "seg") || folderKey(chosen, deps.platform) === folderKey(p.join(r.dataDir, "seg"), deps.platform);
  return { ok: true, target: chosen, setting: isDefault ? null : chosen, adopt };
}

// ---------- the record ----------

export type MovePhase = "renaming" | "renamed" | "copying" | "rebuilt" | "verified" | "switched";

/** `<data dir>/seg-move.json`: how far a move got, so the next start can undo it or finish it. */
export interface MoveRecord {
  schema: 1;
  id: string;
  pid: number;
  from: string;
  to: string;
  mode: "rename" | "copy";
  phase: MovePhase;
  /** The target folder did not exist and the move made it. */
  created_target: boolean;
  /** The highest folder above the target the move made (removed again, when empty, by an undo), else null. */
  created_parent: string | null;
  /** The target existed as an empty folder (a rename needs it gone for a moment; an undo makes it again). */
  target_existed: boolean;
  setting_before: string | null;
  started_at: string;
  updated_at: string;
  envs: Array<{ venv: string[] }>;
}

type RecordRead = { rec: MoveRecord } | { corrupt: string; raw: string } | null;

async function readRecord(eng: Eng): Promise<RecordRead> {
  let text: string;
  try {
    text = (await eng.mfs.readFile(eng.recordFile)).toString("utf8");
  } catch (e) {
    return errCode(e) === "ENOENT" ? null : { corrupt: errText(e), raw: "" };
  }
  try {
    const j = JSON.parse(text) as MoveRecord;
    if (j && j.schema === 1 && typeof j.from === "string" && typeof j.to === "string" && (j.mode === "rename" || j.mode === "copy")) return { rec: j };
    return { corrupt: "it is not a move record", raw: text };
  } catch (e) {
    return { corrupt: errText(e), raw: text };
  }
}

/**
 * Whether the record is a move running right now: another process that lives and wrote it in the last two minutes (the
 * heartbeat is every 30 s, so a live move is never older; a pid alone proves nothing, Windows hands pids out again), or
 * a move of this process that is running. Anything else is a move that stopped, to be undone or finished.
 */
function recordIsLive(eng: Eng, rec: MoveRecord): boolean {
  if (rec.pid === eng.pid) return current?.id === rec.id;
  return eng.pidAlive(rec.pid) && eng.now() - Date.parse(rec.updated_at) < RECORD_LIVE_MS;
}

/**
 * What to tell the person about a record that cannot be read: it names the two folders when enough of it survives, and
 * says where the AI models folder is by its .chroma-seg marker and what the setting points at. Reads only; nothing moves.
 */
async function unreadableText(eng: Eng, root: string, r: { corrupt: string; raw: string }): Promise<string> {
  const named = (key: string): string | null => {
    const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(r.raw);
    if (!m) return null;
    try {
      const v = JSON.parse(m[1]) as unknown;
      return typeof v === "string" && v ? v : null;
    } catch {
      return null;
    }
  };
  const places: string[] = [];
  for (const x of [root, named("from"), named("to")]) if (x && !places.some((y) => folderKey(y, eng.platform) === folderKey(x, eng.platform))) places.push(x);
  const marked: string[] = [];
  for (const x of places) if (await lexists(eng.mfs, eng.p.join(x, MARKER))) marked.push(x);
  const where =
    marked.length === 0
      ? `No folder with the .chroma-seg marker was found at ${places.join(" or ")}.`
      : marked.length === 1
        ? `The AI models folder is ${marked[0]} (it has the .chroma-seg marker).`
        : `Both ${marked.join(" and ")} have the .chroma-seg marker: look at which one holds the models.`;
  return `${eng.recordFile} is there but cannot be read (${r.corrupt}), so a move that did not finish cannot be told from none. The setting points at ${root}. ${where} Nothing was moved or deleted: once you have checked the folders, delete that file by hand.`;
}

async function renameRetry(eng: Eng, from: string, to: string, tries = eng.retries.tries, delayMs = eng.retries.delayMs): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await eng.mfs.rename(from, to);
      return;
    } catch (e) {
      const c = errCode(e);
      if (i >= tries || (c !== "EPERM" && c !== "EACCES" && c !== "EBUSY")) throw e;
      await sleep(delayMs * i);
    }
  }
}

function saveRecord(eng: Eng, rec: MoveRecord): Promise<void> {
  const write = async (): Promise<void> => {
    rec.updated_at = iso(eng.now());
    const tmp = `${eng.recordFile}.tmp`;
    await eng.mfs.mkdir(path.dirname(eng.recordFile));
    await eng.mfs.writeDurable(tmp, JSON.stringify(rec, null, 1), false);
    await renameRetry(eng, tmp, eng.recordFile, 8, 50);
  };
  const p = eng.chain.then(write, write);
  eng.chain = p.catch(() => undefined);
  return p;
}

/**
 * Writes the first record, failing when there is one already: two moves that both passed the checks cannot both go on,
 * and the second must not overwrite (and later delete) the first's record. Called before anything is changed.
 */
async function createRecord(eng: Eng, rec: MoveRecord): Promise<void> {
  rec.updated_at = iso(eng.now());
  await eng.mfs.mkdir(path.dirname(eng.recordFile));
  try {
    await eng.mfs.writeDurable(eng.recordFile, JSON.stringify(rec, null, 1), true);
  } catch (e) {
    if (errCode(e) !== "EEXIST") throw e;
    const other = await readRecord(eng);
    const who = other && "rec" in other ? `a move to ${other.rec.to} (process ${other.rec.pid})` : "another move";
    throw new MoveError("move_running", `${who} wrote its record at the same moment, so this one stopped before changing anything. Wait for it to end, then try again. Nothing was moved.`);
  }
}

/** Stops the heartbeat and waits for its last write, then deletes the record (a late heartbeat must not bring it back). */
async function dropRecord(eng: Eng, run?: Run): Promise<void> {
  if (run?.beat) {
    clearInterval(run.beat);
    run.beat = null;
  }
  await eng.chain;
  await eng.mfs.unlink(eng.recordFile).catch(() => undefined);
}

/** Refreshes the record every 30 s until the move ends (execute's finally) or the record is dropped, so another After Effects sees it live. */
function startBeat(run: Run, rec: MoveRecord): void {
  const { eng } = run;
  run.beat = setInterval(() => {
    void saveRecord(eng, rec).catch(() => undefined);
  }, eng.heartbeatMs);
  run.beat.unref?.();
}

// ---------- files ----------

async function lexists(mfs: FsOps, p: string): Promise<boolean> {
  try {
    await mfs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

interface TreeNode {
  /** Relative to the walked folder, with that platform's separators. */
  rel: string;
  kind: "dir" | "file" | "link";
  size: number;
  mode: number;
  atimeMs: number;
  mtimeMs: number;
  nlink: number;
  /** A link's text as readlink gives it. */
  target?: string;
  /** dev:ino of a file with more than one hard link (exact). */
  key?: string;
  /** A later hard link of the file at this path: made with link(), not copied. */
  master?: string;
}

/**
 * Lists a tree with lstat: never follows a link, reads each link's text, notes hard-linked files by their exact
 * dev:ino. `tops` are the entries of `base` to walk; `skip` says which relative paths to leave out. Concurrent, as
 * removeTree is: a venv's 20,000 files take minutes one call at a time on Windows.
 */
async function walkTree(eng: Eng, base: string, tops: string[], skip: (rel: string) => boolean, keys = true): Promise<TreeNode[]> {
  const out: TreeNode[] = [];
  const limiter = new Limiter(32);
  const { mfs, p } = eng;
  async function visit(rel: string): Promise<void> {
    if (skip(rel)) return;
    const abs = p.join(base, rel);
    let st: fs.Stats;
    try {
      st = await limiter.run(() => mfs.lstat(abs));
    } catch (e) {
      if (errCode(e) === "ENOENT") return;
      throw e;
    }
    const node: TreeNode = { rel, kind: "file", size: st.size, mode: st.mode, atimeMs: st.atimeMs, mtimeMs: st.mtimeMs, nlink: st.nlink };
    if (st.isSymbolicLink()) {
      node.kind = "link";
      node.target = await limiter.run(() => mfs.readlink(abs));
      out.push(node);
      return;
    }
    if (st.isDirectory()) {
      node.kind = "dir";
      out.push(node);
      const names = await limiter.run(() => mfs.readdir(abs));
      await Promise.all(names.map((n) => visit(p.join(rel, n))));
      return;
    }
    if (keys && st.nlink > 1) {
      const big = await limiter.run(() => mfs.lstatBig(abs));
      node.key = `${big.dev}:${big.ino}`;
    }
    out.push(node);
  }
  await Promise.all(tops.map((t) => visit(t)));
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  // A hard-linked file is copied once; its other names are linked to that copy.
  const first = new Map<string, TreeNode>();
  for (const n of out) {
    if (n.kind !== "file" || !n.key) continue;
    const m = first.get(n.key);
    if (!m) first.set(n.key, n);
    else if (m.size === n.size) n.master = m.rel;
  }
  return out;
}

const stripLinkPrefix = (t: string): string => t.replace(/^\\\\\?\\/, "").replace(/^\\\?\?\\/, "");

/** A link's new text when the folder moves: an absolute target inside `from` follows it into `to`, anything else stays. */
function repointText(eng: Eng, text: string, from: string, to: string): string | null {
  const clean = stripLinkPrefix(text);
  if (!eng.p.isAbsolute(clean) || !withinOrEqual(clean, from, eng.platform)) return null;
  return eng.p.join(to, eng.p.relative(from, clean));
}

async function replaceLink(eng: Eng, linkAbs: string, newTarget: string): Promise<void> {
  const { mfs } = eng;
  const old = await mfs.readlink(linkAbs);
  const isDir = (await mfs.stat(newTarget).catch(() => null))?.isDirectory() === true;
  const type: "dir" | "file" | "junction" = isDir ? (eng.platform === "win32" ? "junction" : "dir") : "file";
  try {
    await mfs.unlink(linkAbs);
  } catch {
    await mfs.rmdir(linkAbs);
  }
  try {
    await mfs.symlink(newTarget, linkAbs, type);
  } catch (e) {
    // Put the link back as it was rather than leave a hole.
    await mfs.symlink(old, linkAbs, isDir && eng.platform === "win32" ? "junction" : isDir ? "dir" : "file").catch(() => undefined);
    throw e;
  }
}

/**
 * Makes the links under `base` that name `oldBase` name `newBase` instead (uv's py/cpython-3.12-... junction has an
 * absolute target). Only the known entries are walked, and not the environments (they are rebuilt).
 */
async function repointTree(eng: Eng, base: string, oldBase: string, newBase: string, venvs: string[][]): Promise<number> {
  const names = await eng.mfs.readdir(base);
  const tops = names.filter((n) => MOVE_ENTRIES.includes(n));
  const skipSet = new Set(venvs.map((v) => folderKey(eng.p.join(...v), eng.platform)));
  const nodes = await walkTree(eng, base, tops, (rel) => skipSet.has(folderKey(rel, eng.platform)), false);
  let n = 0;
  for (const node of nodes) {
    if (node.kind !== "link" || node.target === undefined) continue;
    const next = repointText(eng, node.target, oldBase, newBase);
    if (next === null) continue;
    await replaceLink(eng, eng.p.join(base, node.rel), next);
    n++;
  }
  return n;
}

/** Rewrites state.json's paths (python, uv, cache, hf_home) that name the old folder. Best effort: they are informational. */
async function rewriteStatePaths(eng: Eng, root: string, oldRoot: string): Promise<void> {
  const file = eng.p.join(root, "state.json");
  try {
    const state = await readState(file, eng.mfs);
    if (!state?.paths) return;
    let changed = false;
    for (const k of ["python", "uv", "cache", "hf_home"] as const) {
      const v = state.paths[k];
      if (typeof v === "string" && withinOrEqual(v, oldRoot, eng.platform)) {
        state.paths[k] = eng.p.join(root, eng.p.relative(oldRoot, v));
        changed = true;
      }
    }
    if (!changed) return;
    const tmp = `${file}.tmp`;
    await eng.mfs.writeDurable(tmp, JSON.stringify(state, null, 1), false);
    await renameRetry(eng, tmp, file, 8, 50);
  } catch (e) {
    eng.log("warn", `Could not update the paths in ${file}: ${errText(e)}`);
  }
}

/**
 * Removes `names` (known entries) of `dir`, the marker last, then `dir` itself when it is empty (not with `keepDir`: a
 * folder the person made and chose stays, it may be a junction or have permissions). Stops at the first failure. An
 * empty `.in-use` folder (what other After Effects write their work into) goes too; one with entries in it stays.
 */
async function removeKnown(eng: Eng, dir: string, names: readonly string[], keepDir = false): Promise<{ removed: string[]; kept: string[]; error: string | null }> {
  const removed: string[] = [];
  let error: string | null = null;
  const order = [...names.filter((n) => n !== MARKER && n !== MOVE_MARKER), ...names.filter((n) => n === MARKER), ...names.filter((n) => n === MOVE_MARKER)];
  for (const name of order) {
    const target = eng.p.join(dir, name);
    if (!(await lexists(eng.mfs, target))) continue;
    try {
      await removeTree(target, dir, { fs: eng.mfs, platform: eng.platform });
      removed.push(name);
    } catch (e) {
      error = `${name}: ${errText(e)}`;
      break;
    }
  }
  if (!error) await eng.mfs.rmdir(eng.p.join(dir, IN_USE)).catch(() => undefined);
  const kept = await eng.mfs.readdir(dir).catch(() => [] as string[]);
  if (!error && !keepDir && kept.length === 0) {
    await eng.mfs.rmdir(dir).catch((e) => {
      error = `${dir}: ${errText(e)}`;
    });
  }
  return { removed, kept, error };
}

/** Removes empty folders from `from` up to and including `top` (stops at the first that is not empty or not ours to remove). */
async function removeEmptyChain(eng: Eng, from: string, top: string | null): Promise<void> {
  if (!top) return;
  let dir = from;
  for (let i = 0; i < 64; i++) {
    if (!withinOrEqual(dir, top, eng.platform)) return;
    const names = await eng.mfs.readdir(dir).catch(() => null);
    if (names === null || names.length > 0) return;
    await eng.mfs.rmdir(dir).catch(() => undefined);
    if (folderKey(dir, eng.platform) === folderKey(top, eng.platform)) return;
    dir = eng.p.dirname(dir);
  }
}

/** The highest folder above (and not including) `p` that does not exist yet, or null. */
async function highestMissingAbove(eng: Eng, target: string): Promise<string | null> {
  let missing: string | null = null;
  let dir = eng.p.dirname(target);
  for (let i = 0; i < 64; i++) {
    if (await lexists(eng.mfs, dir)) break;
    missing = dir;
    const up = eng.p.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return missing;
}

// ---------- progress ----------

export type MoveState = "running" | "done" | "failed" | "cancelled";

export interface MoveProgress {
  id: string;
  state: MoveState;
  phase: string;
  mode: "rename" | "copy";
  from: string;
  to: string;
  bytes_done: number;
  bytes_total: number;
  message: string;
  error: string | null;
  notes: string[];
}

interface Run {
  id: string;
  eng: Eng;
  o: MoveOptions;
  from: string;
  to: string;
  setting: string | null;
  settingBefore: string | null;
  mode: "rename" | "copy";
  envs: Array<{ env: MoveEnv; plan: unknown }>;
  cancel: CancelSignal;
  progress: MoveProgress;
  rec: MoveRecord | null;
  /** Past this the move rolls forward and a cancel is refused. */
  switched: boolean;
  beat: ReturnType<typeof setInterval> | null;
}

let current: Run | null = null;
let last: MoveProgress | null = null;
let shutdownHooked = false;

const snapshot = (p: MoveProgress): MoveProgress => ({ ...p, notes: [...p.notes] });

/** The move running now, or null. */
export function runningMove(): MoveProgress | null {
  return current ? snapshot(current.progress) : null;
}

/** The running move, else the last one of this panel (how it ended), else null. */
export function lastMove(): MoveProgress | null {
  return current ? snapshot(current.progress) : last ? snapshot(last) : null;
}

/** Forgets how the last move ended (a new Change or Move starts from a clean line). */
export function clearLastMove(): void {
  last = null;
}

/** Tests only. */
export function resetMoveForTests(): void {
  current = null;
  last = null;
  recovering = null;
  recoveredMessage = null;
}

function say(run: Run, phase: string, message: string): void {
  run.progress.phase = phase;
  run.progress.message = message;
}

async function checkpoint(run: Run, point: string, info: Record<string, unknown> = {}): Promise<void> {
  await run.eng.hook(point, info);
  if (run.cancel.cancelled && !run.switched) throw new MoveCancelled();
}

// ---------- what blocks a move ----------

export interface MoveBlock {
  code: string;
  message: string;
}

/** The synchronous part: this panel's own state. */
function blockInMemory(eng: Eng, root: string): MoveBlock | null {
  if (instanceId() !== null) return { code: "fleet_instance", message: "This is a hidden instance of a Chroma AE fleet, and the AI models folder is shared by every After Effects on this machine. Move it from your own After Effects. Nothing was moved." };
  if (current) return { code: "move_running", message: `A move of the AI models folder is already running (${current.progress.from} to ${current.progress.to}). Wait for it to end. Nothing was moved.` };
  if (runningInstall(root, eng.platform)?.state === "running") return { code: "install_running", message: "A segmentation install is running in that folder. Wait for it to end or cancel it, then move the folder. Nothing was moved." };
  const uses = rootUses(root, eng.platform);
  if (uses.length > 0) return { code: "folder_in_use", message: `The folder is in use by ${uses.join(", ")}. Wait for that to end, then move the folder. Nothing was moved.` };
  if (eng.workers().some((w) => folderKey(w.root, eng.platform) === folderKey(root, eng.platform) && w.busy)) return { code: "segment_running", message: "An ae_segment run is using the model now. Wait for it to end, then move the folder. Nothing was moved." };
  return null;
}

/** Reads the record: another After Effects moving the same folder, or an unreadable record, also blocks. */
async function blockOnRecord(eng: Eng, root: string): Promise<MoveBlock | null> {
  const r = await readRecord(eng);
  if (!r) return null;
  if ("corrupt" in r) return { code: "move_record_unreadable", message: await unreadableText(eng, root, r) };
  if (recordIsLive(eng, r.rec)) return { code: "move_running", message: `Another After Effects (process ${r.rec.pid}) is moving the AI models folder to ${r.rec.to}. Wait for it to end. Nothing was moved.` };
  // A record left by a move that did not finish and was not recovered yet (the panel restarts it) also holds up a new move.
  return { code: "move_unfinished", message: `A move to ${r.rec.to} did not finish and has not been cleaned up yet. Restart After Effects' panel so it can undo or finish it, then move the folder. Nothing was moved.` };
}

/**
 * What another After Effects may be doing in the folder, which this process cannot see in memory: what activity.ts
 * knows of other processes, an install that wrote its state in the last ten minutes, and an ae_segment or ae_key job
 * folder that changed in the last ten minutes (nothing of this process holds one here, startMove has checked). A guess
 * that errs towards waiting: the person can try again in ten minutes.
 */
async function blockOnOtherProcesses(eng: Eng, root: string): Promise<MoveBlock | null> {
  const others = otherProcessUses(root, eng.platform);
  if (others.length > 0) return { code: "folder_in_use", message: `The folder is in use by ${others.join(", ")}. Wait for that to end, then move the folder. Nothing was moved.` };
  const mins = (ms: number): string => `${Math.max(0, Math.round(ms / 60_000))} minute${Math.round(ms / 60_000) === 1 ? "" : "s"}`;
  for (const f of [eng.p.join(root, "state.json"), eng.p.join(root, "ck", "state.json")]) {
    try {
      const j = JSON.parse((await eng.mfs.readFile(f)).toString("utf8")) as { status?: string; updated_at?: string };
      const age = eng.now() - Date.parse(j.updated_at ?? "");
      if (j.status === "partial" && isRecent(age)) return { code: "install_running", message: `An install in ${root} wrote its progress ${mins(age)} ago (${f}): it is probably running in another After Effects. Wait for it to end, then move the folder. Nothing was moved.` };
    } catch {
      /* no state, or not readable: nothing to learn */
    }
  }
  const jobs = eng.p.join(root, "jobs");
  // This After Effects' own jobs (running ones are refused by blockInMemory; finished ones are no reason to wait).
  const own = new Set(ownJobIds(root, eng.platform));
  for (const name of await eng.mfs.readdir(jobs).catch(() => [] as string[])) {
    if (!name.startsWith("seg_") && !name.startsWith("key_")) continue;
    if (own.has(name)) continue;
    let newest = 0;
    for (const sub of ["", "frames", "input"]) {
      const st = await eng.mfs.stat(sub ? eng.p.join(jobs, name, sub) : eng.p.join(jobs, name)).catch(() => null);
      if (st) newest = Math.max(newest, st.mtimeMs);
    }
    const age = eng.now() - newest;
    if (newest > 0 && isRecent(age)) return { code: "folder_in_use", message: `The job folder ${eng.p.join(jobs, name)} changed ${mins(age)} ago: an ae_segment or ae_key job may be running in another After Effects. Wait for it to end (or ten minutes), then move the folder. Nothing was moved.` };
  }
  return null;
}

/** Whether a move could start for the folder now (the panel's "blocked" line), without starting anything. */
export async function moveBlock(o: Pick<MoveOptions, "dataDir" | "installDeps" | "deps" | "log">, root: string): Promise<MoveBlock | null> {
  const eng = engine(o);
  return blockInMemory(eng, root) ?? (await blockOnRecord(eng, root)) ?? (await blockOnOtherProcesses(eng, root));
}

// ---------- starting a move ----------

export type StartResult = { ok: true; id: string; progress: MoveProgress; promise: Promise<MoveProgress> } | { ok: false; kind: string; message: string };

export interface MoveRequest {
  /** The folder the models go to: resolveTarget's answer. */
  target: string;
  /** What segment.root becomes (null: the default folder). */
  setting: string | null;
}

/**
 * Starts moving the current AI models folder to `req.target`. Refuses (nothing changed) when this is a fleet instance,
 * the folder is not one an install made, nothing is installed, an install, an ae_segment or ae_key job, a busy helper
 * or another move uses it, or an environment cannot be rebuilt offline. Idle helpers in the folder are stopped first.
 * Free space, the plan and the rest happen inside the running move, which then fails with "Nothing was moved".
 */
export async function startMove(o: MoveOptions, req: MoveRequest): Promise<StartResult> {
  const eng = engine(o);
  o.settings.refreshIfChanged();
  const seg = o.settings.get().segment;
  const from = eng.p.resolve(segRoot(seg, o.dataDir));
  const to = eng.p.resolve(req.target);
  const refuse = (kind: string, message: string): StartResult => ({ ok: false, kind, message });
  const sync = blockInMemory(eng, from);
  if (sync) return refuse(sync.code, sync.message);
  if (folderKey(from, eng.platform) === folderKey(to, eng.platform) || isInsideCI(to, from, eng.platform) || isInsideCI(from, to, eng.platform)) {
    return refuse("target_invalid", `${to} and the current folder (${from}) are the same place, or one holds the other. Pick another folder. Nothing was moved.`);
  }
  // Reserved from here on: no ae_segment run, install or second move starts while this one prepares.
  const run: Run = {
    id: `mv_${eng.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    eng,
    o,
    from,
    to,
    setting: req.setting,
    settingBefore: seg.root ?? null,
    mode: "copy",
    envs: [],
    cancel: new CancelSignal(),
    progress: { id: "", state: "running", phase: "preparing", mode: "copy", from, to, bytes_done: 0, bytes_total: 0, message: "Checking the folder.", error: null, notes: [] },
    rec: null,
    switched: false,
    beat: null,
  };
  run.progress.id = run.id;
  current = run;
  setMoving({ from, to });
  const release = (): void => {
    if (current === run) current = null;
    setMoving(null);
  };
  try {
    if (!(await lexists(eng.mfs, eng.p.join(from, MARKER)))) {
      release();
      return refuse("root_not_ours", `${from} was not made by the segmentation installer (it has no .chroma-seg marker), so it is not moved. Nothing was moved.`);
    }
    const names = await eng.mfs.readdir(from).catch(() => [] as string[]);
    if (!names.some((n) => DATA_ENTRIES.includes(n))) {
      release();
      return refuse("nothing_installed", `Nothing is installed in ${from}: choose the folder with Change instead. Nothing was moved.`);
    }
    const rec = (await blockOnRecord(eng, from)) ?? (await blockOnOtherProcesses(eng, from));
    if (rec) {
      release();
      return refuse(rec.code, rec.message);
    }
    for (const env of o.envs) {
      if (!env.present(from)) continue;
      const prep = await env.prepare(from);
      if (!prep.ok) {
        release();
        return refuse(prep.code, prep.message);
      }
      run.envs.push({ env, plan: prep.plan });
      if (prep.notes) run.progress.notes.push(...prep.notes);
    }
    // An environment nobody here knows how to rebuild would be copied with its old paths in it: refuse instead.
    if (names.includes("ck") && !run.envs.some((e) => e.env.venv.join("/") === "ck/venv") && (await lexists(eng.mfs, eng.p.join(from, "ck", "venv")))) {
      release();
      return refuse("env_not_rebuildable", `CorridorKey is installed in ${from}, and this version cannot rebuild its Python environment after a move. Nothing was moved.`);
    }
    // Leftovers of an earlier, undone move would be mistaken for this one's: a .move is ours to clear, a .old is not.
    for (const e of run.envs) {
      const v = venvPathOf(from, e.env.venv, eng.platform);
      if (await lexists(eng.mfs, `${v}.old`)) {
        release();
        return refuse("leftover_folder", `${v}.old is in the way (an earlier move left it). Look at it, delete it by hand if it is not needed, then move the folder. Nothing was moved.`);
      }
    }
    // Idle helpers hold the folder's files open: they stop first (a busy one already refused above).
    for (const w of eng.workers().filter((x) => folderKey(x.root, eng.platform) === folderKey(from, eng.platform))) await w.stop();
    if (run.cancel.cancelled) throw new MoveCancelled();
  } catch (e) {
    release();
    if (e instanceof MoveCancelled) return refuse("cancelled", "The move was cancelled before anything was moved.");
    return refuse("move_failed", `The move could not start: ${errText(e)}. Nothing was moved.`);
  }
  if (!shutdownHooked) {
    shutdownHooked = true;
    eng.onShutdown(() => {
      // The panel is closing: stop the move at its next step (an unfinished one is undone by recoverMove at the next start).
      const c = current;
      if (!c) return;
      c.cancel.cancel();
      for (const child of [...c.cancel.children]) if (child.pid !== undefined) killTreeSync(child.pid, c.eng.deps);
    });
  }
  const promise = execute(run);
  return { ok: true, id: run.id, progress: snapshot(run.progress), promise };
}

/** Cancels the running move. Before the setting switches it is undone; after, it only finishes (too late to cancel). */
export function cancelMove(): { cancelled: boolean; message: string } {
  const run = current;
  if (!run) return { cancelled: false, message: "No move is running." };
  if (run.switched) return { cancelled: false, message: "The move is past the point where it can be undone: the folder is already in its new place and the old one is being deleted. It finishes in a moment." };
  run.cancel.cancel();
  return { cancelled: true, message: "Cancelling. The folder and the setting are left as they were." };
}

// ---------- running a move ----------

async function execute(run: Run): Promise<MoveProgress> {
  const eng = run.eng;
  try {
    say(run, "planning", "Checking the free space and what is in the folder.");
    await eng.hook("planning", { from: run.from, to: run.to });
    const nearest = async (): Promise<string> => {
      let probe = run.to;
      while (!(await lexists(eng.mfs, probe))) {
        const up = eng.p.dirname(probe);
        if (up === probe) break;
        probe = up;
      }
      return probe;
    };
    run.mode = (await eng.sameVolume(run.from, await nearest())) ? "rename" : "copy";
    run.progress.mode = run.mode;
    if (run.mode === "rename") {
      const r = await renameMode(run);
      if (r === "exdev") {
        run.mode = "copy";
        run.progress.mode = "copy";
        run.progress.notes.push("The two folders turned out to be on different volumes: the files were copied instead of renamed.");
        await copyMode(run);
      }
    } else await copyMode(run);
    run.progress.state = "done";
    say(run, "done", run.progress.message);
  } catch (e) {
    if (e instanceof MoveCancelled) {
      run.progress.state = "cancelled";
      say(run, "cancelled", "The move was cancelled. The folder and the setting are as they were; nothing was moved.");
    } else {
      run.progress.state = "failed";
      run.progress.error = errText(e);
      say(run, "failed", errText(e));
    }
  } finally {
    if (run.beat) clearInterval(run.beat);
    last = snapshot(run.progress);
    if (current === run) current = null;
    setMoving(null);
    eng.log(run.progress.state === "done" ? "ok" : run.progress.state === "cancelled" ? "warn" : "err", `AI models move ${run.progress.state}: ${run.progress.message}`);
  }
  return snapshot(run.progress);
}

function newRecord(run: Run, mode: "rename" | "copy", extra: Partial<MoveRecord>): MoveRecord {
  return {
    schema: 1,
    id: run.id,
    pid: run.eng.pid,
    from: run.from,
    to: run.to,
    mode,
    phase: mode === "rename" ? "renaming" : "copying",
    created_target: false,
    created_parent: null,
    target_existed: false,
    setting_before: run.settingBefore,
    started_at: iso(run.eng.now()),
    updated_at: iso(run.eng.now()),
    envs: run.envs.map((e) => ({ venv: e.env.venv })),
    ...extra,
  };
}

async function setPhase(run: Run, phase: MovePhase): Promise<void> {
  if (!run.rec) return;
  run.rec.phase = phase;
  await saveRecord(run.eng, run.rec);
}

/** The environments with a Python environment of their own to rebuild (SAM with the segment.python setting has none: only its weights move). */
const rebuilt = (run: Run): Array<{ env: MoveEnv; plan: unknown }> => run.envs.filter((e) => e.env.needsRebuild?.(e.plan) !== false);

/** Rebuilds every environment at `run.to` into <venv>.move, one after another. */
async function rebuildAll(run: Run): Promise<void> {
  for (const e of rebuilt(run)) {
    say(run, "rebuilding", `Rebuilding ${e.env.name}'s Python environment from the moved cache (no network).`);
    await checkpoint(run, "rebuild", { env: e.env.name });
    const mv = `${venvPathOf(run.to, e.env.venv, run.eng.platform)}.move`;
    if (await lexists(run.eng.mfs, mv)) await removeTree(mv, run.to, { fs: run.eng.mfs, platform: run.eng.platform });
    try {
      await e.env.rebuild(run.to, e.plan, { cancel: run.cancel, log: (l) => run.eng.log("info", `${e.env.name}: ${l}`) });
    } catch (err) {
      if (err instanceof MoveCancelled || run.cancel.cancelled) throw new MoveCancelled();
      throw new MoveError("rebuild_failed", `${e.env.name}'s Python environment could not be rebuilt at ${run.to}: ${errText(err)}. Nothing was moved.`);
    }
    if (!(await lexists(run.eng.mfs, mv))) throw new MoveError("rebuild_failed", `${e.env.name}'s Python environment was not made at ${mv}. Nothing was moved.`);
  }
}

async function verifyAll(run: Run, copied: boolean): Promise<void> {
  say(run, "verifying", "Checking that the moved folder works.");
  await checkpoint(run, "verify");
  if (!(await lexists(run.eng.mfs, run.eng.p.join(run.to, MARKER)))) throw new MoveError("verify_failed", `The moved folder ${run.to} has no .chroma-seg marker. Nothing was moved.`);
  for (const e of run.envs) {
    let v: { ok: boolean; message: string };
    try {
      v = await e.env.verify(run.to, { copied, cancel: run.cancel, plan: e.plan });
    } catch (err) {
      if (err instanceof MoveCancelled || run.cancel.cancelled) throw new MoveCancelled();
      v = { ok: false, message: errText(err) };
    }
    if (!v.ok) throw new MoveError("verify_failed", `${e.env.name} does not work in the new place: ${v.message}. Nothing was moved.`);
  }
}

/** The setting switches; from here the move only goes forward. */
async function switchSetting(run: Run): Promise<void> {
  say(run, "switching", "Switching the setting to the new folder.");
  await checkpoint(run, "before-switch");
  run.o.settings.updateSegment({ root: run.setting });
  run.switched = true;
  // This After Effects' jobs moved with the folder: still its own there (not another After Effects' recent work).
  carryOwnJobs(run.from, run.to, run.eng.platform);
  try {
    await setPhase(run, "switched");
  } catch (e) {
    run.eng.log("warn", `Move record not updated after the switch: ${errText(e)}`);
  }
  await run.eng.hook("switched").catch(() => undefined);
}

// ----- rename -----

async function renameMode(run: Run): Promise<"done" | "exdev"> {
  const { eng, from, to } = run;
  const { mfs } = eng;
  const p = eng.p;
  const venvs = run.envs.map((e) => e.env.venv);
  // A .move left in the old folder by an undone move is ours and never valid.
  for (const e of run.envs) {
    const mv = `${venvPathOf(from, e.env.venv, eng.platform)}.move`;
    if (await lexists(mfs, mv)) await removeTree(mv, from, { fs: mfs, platform: eng.platform });
  }
  const existed = await lexists(mfs, to);
  if (existed) {
    const inside = await mfs.readdir(to).catch(() => null);
    if (inside === null || inside.length > 0) throw new MoveError("target_not_empty", `${to} is not empty. Nothing was moved.`);
  }
  const rec = newRecord(run, "rename", { target_existed: existed, created_target: !existed, created_parent: existed ? null : await highestMissingAbove(eng, to) });
  // The record first, and exclusively: a failure here changed nothing, so nothing is undone and no record is dropped.
  await createRecord(eng, rec);
  run.rec = rec;
  startBeat(run, rec);
  let renamed = false;
  try {
    say(run, "renaming", "Renaming the folder (same drive: this takes a moment).");
    await checkpoint(run, "renaming");
    // Only a missing parent is made: the parent of D:\<name> is the drive's top folder, which mkdir refuses on Windows.
    if (!(await lexists(mfs, p.dirname(to)))) await mfs.mkdir(p.dirname(to));
    if (existed) await mfs.rmdir(to);
    try {
      await renameRetry(eng, from, to);
    } catch (e) {
      if (errCode(e) === "EXDEV") {
        await rollbackRename(eng, rec).catch(() => undefined);
        await dropRecord(eng, run);
        run.rec = null;
        return "exdev";
      }
      const c = errCode(e);
      if (c === "EPERM" || c === "EACCES" || c === "EBUSY") {
        throw new MoveError("folder_open", "A file in the folder is open (another After Effects, or a virus scanner): close it and try again. Nothing was moved.");
      }
      throw new MoveError("rename_failed", `The folder could not be renamed: ${errText(e)}. Nothing was moved.`);
    }
    renamed = true;
    await setPhase(run, "renamed");
    await checkpoint(run, "renamed");
    say(run, "relinking", "Pointing the links inside the folder at its new place.");
    await repointTree(eng, to, from, to, venvs);
    // Each environment: rebuilt beside the old one, then swapped in; the old one stays as <venv>.old until the end.
    await rebuildAll(run);
    for (const e of rebuilt(run)) {
      const v = venvPathOf(to, e.env.venv, eng.platform);
      await checkpoint(run, "swap", { env: e.env.name });
      await renameRetry(eng, v, `${v}.old`);
      await renameRetry(eng, `${v}.move`, v);
    }
    await setPhase(run, "rebuilt");
    await verifyAll(run, false);
    await setPhase(run, "verified");
    await switchSetting(run);
  } catch (e) {
    if (run.switched) throw e;
    const where = renamed ? "undoing the rename" : "undoing";
    say(run, "rolling back", `Undoing the move (${where}).`);
    const rb = await rollbackRename(eng, rec).then(
      () => null,
      (err) => errText(err)
    );
    if (rb === null) await dropRecord(eng, run);
    if (e instanceof MoveCancelled) {
      if (rb !== null) throw new MoveError("rollback_incomplete", rollbackText(rb, from, to));
      throw e;
    }
    const base = e instanceof MoveError ? e.message : `The move failed: ${errText(e)}. Nothing was moved.`;
    throw new MoveError(e instanceof MoveError ? e.code : "move_failed", rb === null ? base : `${base} ${rollbackText(rb, from, to)}`);
  }
  // Past the switch: finish. A failure here is a note, not a failure.
  say(run, "cleaning", "Deleting the old environments.");
  for (const e of rebuilt(run)) {
    const old = `${venvPathOf(to, e.env.venv, eng.platform)}.old`;
    try {
      if (await lexists(mfs, old)) await removeTree(old, to, { fs: mfs, platform: eng.platform });
    } catch (err) {
      run.progress.notes.push(`Could not delete ${old}: ${errText(err)}. It is safe to delete by hand.`);
    }
  }
  await rewriteStatePaths(eng, to, from);
  await dropRecord(eng, run);
  run.progress.message = `The AI models folder was moved to ${to}.`;
  return "done";
}

const rollbackText = (reason: string, from: string, to: string): string =>
  `Undoing it did not finish (${reason}). Nothing is deleted: the folder is in ${from} or ${to}, and the next start of the panel tries again.`;

/**
 * Undoes a rename-mode move that did not switch: wherever the tree is now (at `to` after the rename, at `from` before
 * it), the environments are put back (<venv>.old becomes <venv>, a built <venv>.move goes), then the folder is
 * renamed back, the links point at it again, and the target is as it was (an empty folder made again, folders the
 * move created removed when empty). Safe to run again after a crash in the middle of it.
 */
async function rollbackRename(eng: Eng, rec: MoveRecord): Promise<void> {
  const { mfs, p } = eng;
  // Where the tree is is told by its marker, never by which folder exists: after a crash between the rename and the
  // switch, something (a job folder, a log) may have made `from` again.
  const fromMarked = await lexists(mfs, p.join(rec.from, MARKER));
  const toMarked = await lexists(mfs, p.join(rec.to, MARKER));
  const both = `${rec.from} and ${rec.to}`;
  if (fromMarked && toMarked) throw new Error(`both ${both} hold an AI models folder (each has a .chroma-seg marker), so which one is the move's is not guessed. Nothing was changed; look at them and remove the one that is not needed`);
  if (!fromMarked && !toMarked) throw new Error(`neither ${rec.from} nor ${rec.to} holds the folder (no .chroma-seg marker in either)`);
  const base = toMarked ? rec.to : rec.from;
  if (base === rec.to) {
    // The tree is in `to`. It goes back to `from`, which must be missing or an empty folder something made since.
    const there = await lexists(mfs, rec.from);
    if (there) {
      const names = await mfs.readdir(rec.from).catch(() => null);
      if (names === null || names.length > 0) throw new Error(`the AI models folder is in ${rec.to}, and ${rec.from} was made again and holds ${names ? names.slice(0, 4).join(", ") : "something"}, so it cannot be renamed back. Nothing was changed; move or delete what is in ${rec.from}, then restart the panel`);
      await mfs.rmdir(rec.from);
    }
  }
  for (const e of rec.envs) {
    const v = venvPathOf(base, e.venv, eng.platform);
    const old = `${v}.old`;
    const mv = `${v}.move`;
    if (await lexists(mfs, old)) {
      if (await lexists(mfs, v)) await removeTree(v, base, { fs: mfs, platform: eng.platform });
      await renameRetry(eng, old, v);
    }
    if (await lexists(mfs, mv)) await removeTree(mv, base, { fs: mfs, platform: eng.platform });
  }
  if (base === rec.to) {
    await renameRetry(eng, rec.to, rec.from);
    await repointTree(eng, rec.from, rec.to, rec.from, rec.envs.map((e) => e.venv));
  }
  if (rec.target_existed) await mfs.mkdir(rec.to);
  else await removeEmptyChain(eng, p.dirname(rec.to), rec.created_parent);
}

// ----- copy -----

interface CopyPlan {
  nodes: TreeNode[];
  total: number;
  unknown: string[];
}

async function planCopy(run: Run): Promise<CopyPlan> {
  const { eng, from } = run;
  const names = await eng.mfs.readdir(from);
  const known = names.filter((n) => MOVE_ENTRIES.includes(n) && !COPY_SKIP_TOP.includes(n));
  const unknown = await unknownEntries(from, eng.mfs).then((u) => u.filter((n) => !MOVE_ENTRIES.includes(n) && n !== IN_USE));
  const skip = new Set(run.envs.map((e) => folderKey(eng.p.join(...e.env.venv), eng.platform)));
  const nodes = await walkTree(eng, from, known, (rel) => skip.has(folderKey(rel, eng.platform)));
  let total = 0;
  for (const n of nodes) if (n.kind === "file" && !n.master) total += n.size;
  return { nodes, total, unknown };
}

/** The volume's name for a message: "D:" on Windows, the nearest existing folder elsewhere. */
function volumeOf(eng: Eng, dir: string): string {
  const m = /^([A-Za-z]:)/.exec(dir);
  return eng.platform === "win32" && m ? m[1].toUpperCase() : dir;
}

async function copyMode(run: Run): Promise<void> {
  const { eng, from, to } = run;
  const { mfs, p } = eng;
  const plan = await planCopy(run);
  run.progress.bytes_total = plan.total;
  if (plan.unknown.length > 0) run.progress.notes.push(`These files and folders in ${from} are not the installer's and are not copied or deleted: ${plan.unknown.join(", ")}. They stay where they are.`);
  await checkpoint(run, "planned", { total: plan.total });
  // Free space: the files, and a margin (max of 1 GB and 5 %) for the rebuilt environments and the file system.
  const margin = Math.max(1e9, plan.total * 0.05);
  const need = plan.total + margin;
  let probe = to;
  while (!(await lexists(mfs, probe))) {
    const up = p.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const free = await eng.free(probe);
  if (free === null) run.progress.notes.push(`The free space on ${volumeOf(eng, to)} could not be read; the copy needs about ${gb(need)}.`);
  else if (free < need) throw new MoveError("disk_space", `The move needs ${gb(need)} free on ${volumeOf(eng, to)}, and ${gb(free)} is free. Free some space or pick a folder on another drive. Nothing was moved.`);
  const existed = await lexists(mfs, to);
  if (existed) {
    const inside = await mfs.readdir(to).catch(() => null);
    if (inside === null || inside.length > 0) throw new MoveError("target_not_empty", `${to} is not empty. Nothing was moved.`);
  }
  const rec = newRecord(run, "copy", { target_existed: existed, created_target: !existed, created_parent: existed ? null : await highestMissingAbove(eng, to) });
  // The record first, and exclusively: a failure here changed nothing, so nothing is undone and no record is dropped.
  await createRecord(eng, rec);
  run.rec = rec;
  // The heartbeat goes on to the end of the move (the rebuild and the check can take longer than ten minutes on a slow drive).
  startBeat(run, rec);
  try {
    say(run, "copying", "Copying the AI models folder.");
    await checkpoint(run, "copying");
    await mfs.mkdir(to);
    await mfs.writeFile(p.join(to, MOVE_MARKER), JSON.stringify({ move_id: run.id, from, at: iso(eng.now()) }));
    await copyTree(run, plan);
    await mfs.mkdir(p.join(to, "tmp"));
    await rebuildAll(run);
    for (const e of rebuilt(run)) {
      const v = venvPathOf(to, e.env.venv, eng.platform);
      await renameRetry(eng, `${v}.move`, v);
    }
    await setPhase(run, "rebuilt");
    await verifyAll(run, true);
    await setPhase(run, "verified");
    await switchSetting(run);
  } catch (e) {
    if (run.switched) throw e;
    say(run, "rolling back", "Deleting the partial copy.");
    const rb = await rollbackCopy(eng, rec).then(
      () => null,
      (err) => errText(err)
    );
    if (rb === null) await dropRecord(eng, run);
    const left = `Deleting the partial copy did not finish (${rb}). The old folder ${from} was not touched; delete what is left in ${to} by hand.`;
    if (e instanceof MoveCancelled) {
      if (rb !== null) throw new MoveError("rollback_incomplete", left);
      throw e;
    }
    const base = e instanceof MoveError ? e.message : `The move failed: ${errText(e)}. Nothing was moved: the old folder and the setting are as they were.`;
    throw new MoveError(e instanceof MoveError ? e.code : "move_failed", rb === null ? base : `${base} ${left}`);
  }
  // Past the switch: the old folder's known entries go, the marker last; the person's own files stay.
  say(run, "cleaning", "Deleting the old folder.");
  await rewriteStatePaths(eng, to, from);
  const gone = await removeKnown(eng, from, MOVE_ENTRIES);
  if (gone.error) run.progress.notes.push(`The old folder ${from} could not be deleted completely (${gone.error}). The AI models are in ${to} and work; delete what is left in ${from} by hand.`);
  else if (gone.kept.length > 0) {
    const mine = gone.kept.filter((n) => n !== IN_USE);
    if (mine.length > 0) run.progress.notes.push(`${from} still holds ${mine.join(", ")}: not the installer's, so it was left.`);
    if (gone.kept.includes(IN_USE)) run.progress.notes.push(`${from} still holds ${IN_USE}, where another After Effects wrote what it is doing in the folder: it was not copied and not deleted. Delete it by hand when nothing uses the old folder.`);
  }
  await mfs.unlink(p.join(to, MOVE_MARKER)).catch(() => undefined);
  await dropRecord(eng, run);
  run.progress.message = `The AI models folder was copied to ${to} and the old folder was deleted.`;
}

/** Copies the planned tree: folders, files (4 at a time, each checked), the hard links, the links, the marker last. */
async function copyTree(run: Run, plan: CopyPlan): Promise<void> {
  const { eng, from, to } = run;
  const { mfs, p } = eng;
  const dirs = plan.nodes.filter((n) => n.kind === "dir").sort((a, b) => a.rel.length - b.rel.length);
  for (const d of dirs) await mfs.mkdir(p.join(to, d.rel));
  const files = plan.nodes.filter((n) => n.kind === "file" && !n.master && n.rel !== MARKER);
  const dups = plan.nodes.filter((n) => n.kind === "file" && n.master);
  let next = 0;
  let failure: unknown = null;
  let count = 0;
  const one = async (n: TreeNode): Promise<void> => {
    const src = p.join(from, n.rel);
    const dst = p.join(to, n.rel);
    await mfs.copyFile(src, dst, { size: n.size, chunkBytes: eng.chunkBytes, onBytes: (b) => (run.progress.bytes_done += b), cancel: run.cancel });
    const out = await mfs.lstat(dst);
    if (out.size !== n.size) throw new MoveError("copy_size_mismatch", `${n.rel} is ${out.size} bytes after the copy and was ${n.size}. Nothing was moved.`);
    const again = await mfs.lstat(src);
    if (again.size !== n.size || again.mtimeMs !== n.mtimeMs) throw new MoveError("changed_during_copy", `${n.rel} changed while it was being copied (something is using the folder). Nothing was moved.`);
    await mfs.utimes(dst, n.atimeMs, n.mtimeMs).catch(() => undefined);
    if (eng.platform !== "win32") await mfs.chmod(dst, n.mode & 0o7777).catch(() => undefined);
    count++;
    if (count % 50 === 0) await eng.hook("copy-file", { count, rel: n.rel });
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure !== null) return;
      const i = next++;
      if (i >= files.length) return;
      try {
        if (run.cancel.cancelled) throw new MoveCancelled();
        await one(files[i]);
      } catch (e) {
        failure = failure ?? e;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(eng.copyConcurrency, Math.max(files.length, 1)) }, worker));
  if (failure !== null) throw failure;
  await checkpoint(run, "files-copied", { count });
  // Hard links: the same file under another name, as in the old folder (a copy would take the space twice).
  for (const n of dups) {
    if (run.cancel.cancelled) throw new MoveCancelled();
    const dst = p.join(to, n.rel);
    try {
      await mfs.link(p.join(to, n.master as string), dst);
    } catch (e) {
      eng.log("warn", `Could not hard-link ${n.rel} (${errText(e)}): copying it.`);
      await mfs.copyFile(p.join(from, n.rel), dst, { size: n.size, chunkBytes: eng.chunkBytes, onBytes: (b) => (run.progress.bytes_done += b), cancel: run.cancel });
      if ((await mfs.lstat(dst)).size !== n.size) throw new MoveError("copy_size_mismatch", `${n.rel} is the wrong size after the copy. Nothing was moved.`);
    }
  }
  // Links: relative ones as they are, absolute ones into the old folder follow it, others as they are.
  for (const n of plan.nodes.filter((x) => x.kind === "link")) {
    const text = n.target as string;
    const re = repointText(eng, text, from, to);
    const target = re ?? text;
    const isDir = (await mfs.stat(p.join(from, n.rel)).catch(() => null))?.isDirectory() === true;
    const abs = p.isAbsolute(stripLinkPrefix(text));
    const type: "dir" | "file" | "junction" = isDir ? (eng.platform === "win32" && abs ? "junction" : "dir") : "file";
    await mfs.symlink(target, p.join(to, n.rel), type);
  }
  // Folders keep their times (deepest first, since a file's creation changed its folder's): a job folder that looks
  // new would make the next Move think a job is running.
  for (const d of [...dirs].reverse()) await mfs.utimes(p.join(to, d.rel), d.atimeMs, d.mtimeMs).catch(() => undefined);
  // The marker last: until then the copy does not look like a finished folder.
  const marker = plan.nodes.find((n) => n.kind === "file" && n.rel === MARKER);
  if (marker) {
    await mfs.copyFile(p.join(from, MARKER), p.join(to, MARKER), { size: marker.size, chunkBytes: eng.chunkBytes, onBytes: (b) => (run.progress.bytes_done += b), cancel: run.cancel });
  }
  say(run, "copying", "Copied.");
}

/**
 * Deletes a partial copy: only when its move marker carries this move's id, only the known entries and the marker,
 * then the folder when empty, then the folders the move made above it when empty. The old folder is never touched.
 */
async function rollbackCopy(eng: Eng, rec: MoveRecord): Promise<void> {
  const { mfs, p } = eng;
  if (!(await lexists(mfs, rec.to))) {
    await removeEmptyChain(eng, p.dirname(rec.to), rec.created_parent);
    return;
  }
  const markerFile = p.join(rec.to, MOVE_MARKER);
  let ours = false;
  try {
    ours = (JSON.parse((await mfs.readFile(markerFile)).toString("utf8")) as { move_id?: string }).move_id === rec.id;
  } catch {
    ours = false;
  }
  if (!ours) {
    // No marker of this move: nothing was written yet (a cancel before the first file, a failure before the marker).
    // An empty folder the move made goes; one that was there before stays exactly as it was (a junction, permissions).
    const names = await mfs.readdir(rec.to).catch(() => null);
    if (names !== null && names.length === 0) {
      if (rec.created_target) {
        await mfs.rmdir(rec.to);
        await removeEmptyChain(eng, p.dirname(rec.to), rec.created_parent);
      }
      return;
    }
    throw new Error(`${rec.to} holds ${names ? names.slice(0, 4).join(", ") : "something"} and does not carry this move's marker, so it was not touched`);
  }
  const res = await removeKnown(eng, rec.to, [...MOVE_ENTRIES, MOVE_MARKER], rec.target_existed);
  if (res.error) throw new Error(res.error);
  if (res.kept.length > 0) {
    // Something else is in there (the person put it there since): the folder stays, the marker is gone.
    return;
  }
  if (rec.created_target) await removeEmptyChain(eng, p.dirname(rec.to), rec.created_parent);
}

// ---------- recovery ----------

export interface RecoverOptions {
  dataDir: string;
  settings: Pick<SettingsStore, "refreshIfChanged" | "get">;
  installDeps?: Partial<InstallDeps>;
  deps?: MoveDeps;
  log?: (level: string, message: string) => void;
}

let recovering: Promise<string | null> | null = null;
let recoveredMessage: string | null = null;

/** Waits for recoverMove (called once at the panel's start) to finish, if it ran. */
export async function awaitRecovery(): Promise<void> {
  if (recovering) await recovering.catch(() => undefined);
}

/** The recovery message (what an interrupted move did), once; null after that or when there was nothing to recover. */
export function takeRecovered(): string | null {
  const m = recoveredMessage;
  recoveredMessage = null;
  return m;
}

/**
 * After a crash or a quit in the middle of a move: reads `<data dir>/seg-move.json` and undoes the move (before the
 * setting switched) or finishes it (after). "Switched" is read from the setting itself as well as the record, since the
 * record is written after the switch. A record whose process still lives (another After Effects is moving) is left
 * alone. Resolves with a sentence for the person, or null when there was nothing to do.
 */
export function recoverMove(o: RecoverOptions): Promise<string | null> {
  const p = recoverInner(o).then(
    (m) => {
      recoveredMessage = m;
      return m;
    },
    (e) => {
      o.log?.("err", `AI models move recovery failed: ${errText(e)}`);
      return null;
    }
  );
  recovering = p;
  return p;
}

async function recoverInner(o: RecoverOptions): Promise<string | null> {
  const eng = engine({ dataDir: o.dataDir, installDeps: o.installDeps, deps: o.deps, log: o.log });
  const r = await readRecord(eng);
  if (!r) return null;
  o.settings.refreshIfChanged();
  const now = segRoot(o.settings.get().segment, o.dataDir);
  if ("corrupt" in r) {
    eng.log("err", `${eng.recordFile} cannot be read (${r.corrupt}): left alone.`);
    return unreadableText(eng, now, r);
  }
  const rec = r.rec;
  if (recordIsLive(eng, rec)) {
    eng.log("info", `A move to ${rec.to} is running in process ${rec.pid}: left alone.`);
    return null;
  }
  const switched = rec.phase === "switched" || folderKey(now, eng.platform) === folderKey(rec.to, eng.platform);
  if (switched) {
    // Roll forward: what the move left behind goes.
    const notes: string[] = [];
    if (rec.mode === "rename") {
      for (const e of rec.envs) {
        const v = venvPathOf(rec.to, e.venv, eng.platform);
        for (const x of [`${v}.old`, `${v}.move`]) {
          try {
            if (await lexists(eng.mfs, x)) await removeTree(x, rec.to, { fs: eng.mfs, platform: eng.platform });
          } catch (err) {
            notes.push(`${x}: ${errText(err)}`);
          }
        }
      }
    } else if (await lexists(eng.mfs, eng.p.join(rec.to, MARKER))) {
      const gone = await removeKnown(eng, rec.from, MOVE_ENTRIES);
      if (gone.error) notes.push(gone.error);
      await eng.mfs.unlink(eng.p.join(rec.to, MOVE_MARKER)).catch(() => undefined);
    } else notes.push(`${rec.to} has no .chroma-seg marker, so the old folder ${rec.from} was not deleted`);
    await rewriteStatePaths(eng, rec.to, rec.from);
    if (notes.length === 0) await dropRecord(eng);
    const msg =
      notes.length === 0
        ? `A move of the AI models folder was interrupted at its last step. It is finished: the folder is in ${rec.to}${rec.mode === "copy" ? ` and the old copy in ${rec.from} was deleted` : ""}.`
        : `A move of the AI models folder was interrupted at its last step. The folder is in ${rec.to} and works; clearing up the old one did not finish (${notes.join("; ")}). The panel tries again next time it starts.`;
    eng.log("ok", msg);
    return msg;
  }
  try {
    if (rec.mode === "rename") await rollbackRename(eng, rec);
    else await rollbackCopy(eng, rec);
  } catch (e) {
    const msg = `A move of the AI models folder to ${rec.to} was interrupted and undoing it did not finish (${errText(e)}). Nothing was deleted from ${rec.from}; the panel tries again next time it starts.`;
    eng.log("err", msg);
    return msg;
  }
  await dropRecord(eng);
  const msg = `A move of the AI models folder to ${rec.to} was interrupted. It was undone: the folder is back in ${rec.from} and nothing was lost.`;
  eng.log("warn", msg);
  return msg;
}
