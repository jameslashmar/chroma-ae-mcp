/**
 * server/src/segment/activity.ts
 *
 * What is using the AI models folder (segRoot: SAM, the runtime, CorridorKey) right now, and whether that folder is
 * being moved. A move (move.ts) waits for every use to end and refuses while one runs; ae_segment, ae_key and the
 * installs refuse to start in a folder that is being moved. In memory: this one After Effects' own work. Each use
 * also leaves a small file in `<root>/.in-use/`, so another After Effects on the same computer (another version, a
 * fleet instance) sharing the folder sees it too (otherProcessUses).
 *
 *   const done = beginRootUse(root, "ae_key job key_abc");  ...  done();
 *   rootUses(root)          -> ["ae_key job key_abc"]
 *   setMoving({ from, to }) / movingFolder() / moveRefusal(root)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface Use {
  key: string;
  what: string;
  since: number;
}

const uses = new Map<number, Use>();
let seq = 0;
let moving: { from: string; to: string } | null = null;

/** A folder's key: resolved, and without case on Windows and macOS (their file systems ignore it). */
export function folderKey(root: string, platform: NodeJS.Platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const r = p.resolve(root).replace(/[\\/]+$/, "");
  return platform === "win32" || platform === "darwin" ? r.toLowerCase() : r;
}

/** The folder inside the AI models folder that holds one small file per live use, for other processes to read. */
export const IN_USE_DIR = ".in-use";
/** A use's file is rewritten this often; a reader ignores one not rewritten for STALE_MS. */
export const HEARTBEAT_MS = 30_000;
export const STALE_MS = 2 * 60_000;
/** A file this old is deleted by whoever finds it, whatever its pid says. */
export const DEAD_MS = 60 * 60_000;

/** The record in `<root>/.in-use/<pid>-<seq>.json`. */
export interface InUseEntry {
  pid: number;
  what: string;
  /** When the use began, ms since the epoch. */
  since: number;
  /** When the file was last rewritten, ms since the epoch. */
  at: number;
  host: string;
}

interface CrossUse {
  file: string;
  entry: InUseEntry;
}

const crossUses = new Map<number, CrossUse>();
let heartbeat: ReturnType<typeof setInterval> | null = null;
let exitHooked = false;

/** Writes a use's file. Never throws: a read-only or missing folder must not break the job that asked. */
function writeEntry(file: string, entry: InUseEntry, create: boolean): void {
  try {
    const dir = path.dirname(file);
    if (create) fs.mkdirSync(path.dirname(dir), { recursive: true });
    // Not recursive: a folder that has gone (a Remove, a Move) is not made again by a heartbeat.
    try {
      fs.mkdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return;
    }
    fs.writeFileSync(file, JSON.stringify(entry));
  } catch {
    // best effort only
  }
}

function removeEntry(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone, or the folder is read-only
  }
}

/** Rewrites every live use's `at` (the heartbeat's work; tests call it with a fake clock). */
export function refreshCrossProcessUses(now: number = Date.now()): void {
  for (const u of crossUses.values()) {
    u.entry.at = now;
    // A file taken away (a Remove) is not written again: the use ends on its own, or the folder is gone.
    if (!fs.existsSync(u.file)) continue;
    writeEntry(u.file, u.entry, false);
  }
}

function syncHeartbeat(): void {
  if (crossUses.size > 0 && !heartbeat) {
    heartbeat = setInterval(() => refreshCrossProcessUses(), HEARTBEAT_MS);
    heartbeat.unref();
  } else if (crossUses.size === 0 && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => {
    for (const u of crossUses.values()) removeEntry(u.file);
  });
}

/**
 * Records a use for OTHER processes only (a file in `<root>/.in-use/`), not in this process's own registry. For work
 * that must stop a Move or Remove elsewhere but not this process's own (an idle SAM helper: move.ts stops this
 * process's helpers itself). Returns the function that ends it. Never throws. `create` makes the folder when it is
 * missing (an install, before it makes anything else).
 */
export function beginCrossProcessUse(root: string, what: string, platform: NodeJS.Platform = process.platform, create = false): () => void {
  void platform;
  const id = ++seq;
  const now = Date.now();
  const file = path.join(root, IN_USE_DIR, `${process.pid}-${id}.json`);
  const entry: InUseEntry = { pid: process.pid, what, since: now, at: now, host: os.hostname() };
  crossUses.set(id, { file, entry });
  hookExit();
  syncHeartbeat();
  writeEntry(file, entry, create);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    crossUses.delete(id);
    syncHeartbeat();
    removeEntry(file);
  };
}

/**
 * Marks `root` as in use by `what` (one plain phrase, shown to the person) until the returned function is called. The
 * use is also written to `<root>/.in-use/` for other processes (beginCrossProcessUse).
 */
export function beginRootUse(root: string, what: string, platform: NodeJS.Platform = process.platform): () => void {
  const id = ++seq;
  uses.set(id, { key: folderKey(root, platform), what, since: Date.now() });
  const endCross = beginCrossProcessUse(root, what, platform);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    uses.delete(id);
    endCross();
    rememberJobIds(folderKey(root, platform), what);
  };
}

/** Job ids (seg_..., key_...) named in uses this process has ended, per folder key: its own finished jobs. */
const endedJobs = new Map<string, Set<string>>();
const JOB_ID = /\b(?:seg|key)_[A-Za-z0-9_-]{1,80}/g;

function rememberJobIds(key: string, what: string): void {
  const ids = what.match(JOB_ID);
  if (!ids) return;
  let set = endedJobs.get(key);
  if (!set) endedJobs.set(key, (set = new Set()));
  for (const id of ids) set.add(id);
  // a long session: keep the newest few hundred
  while (set.size > 500) set.delete(set.values().next().value as string);
}

/**
 * move.ts, once a move has switched the setting: the jobs this process ran in `from` are its own in `to` too (their job
 * folders moved with the folder). Without this, a job run a few minutes before the move looked like another After
 * Effects' and refused the next move for ten minutes (PRISM, 2026-12-21).
 */
export function carryOwnJobs(from: string, to: string, platform: NodeJS.Platform = process.platform): void {
  const ids = endedJobs.get(folderKey(from, platform));
  if (!ids) return;
  rememberJobIds(folderKey(to, platform), [...ids].join(" "));
}

/**
 * The job ids (seg_..., key_...) this After Effects has run in `root`, running or finished: their job folders are its
 * own, so move.ts does not take a recently changed one for another After Effects' job.
 */
export function ownJobIds(root: string, platform: NodeJS.Platform = process.platform): string[] {
  const k = folderKey(root, platform);
  const ids = new Set(endedJobs.get(k) ?? []);
  for (const u of uses.values()) if (u.key === k) for (const id of u.what.match(JOB_ID) ?? []) ids.add(id);
  return [...ids];
}

/** What is using `root` now, oldest first. */
export function rootUses(root: string, platform: NodeJS.Platform = process.platform): string[] {
  const k = folderKey(root, platform);
  return [...uses.values()].filter((u) => u.key === k).sort((a, b) => a.since - b.since).map((u) => u.what);
}

export interface OtherUseDeps {
  now?: () => number;
  /** Whether a process exists (default: process.kill(pid, 0); EPERM means it does). */
  pidAlive?: (pid: number) => boolean;
  /** This process's pid and host (tests). */
  pid?: number;
  host?: string;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * What OTHER processes (another After Effects, a fleet instance) are doing in `root` now: one plain phrase each
 * ("ae_key job key_abc in another After Effects (pid 1234)"), for the person. Reads `<root>/.in-use/*.json`. Ignores
 * this process's own entries, entries from another computer, entries whose process is gone, and entries not
 * refreshed for two minutes (a crash, or a pid reused after a reboot); deletes the clearly dead ones (a dead pid, or
 * untouched for an hour). Empty when nothing is known, and when the folder cannot be read.
 */
export function otherProcessUses(root: string, platform: NodeJS.Platform = process.platform, deps: OtherUseDeps = {}): string[] {
  void platform;
  const now = (deps.now ?? Date.now)();
  const alive = deps.pidAlive ?? defaultPidAlive;
  const me = deps.pid ?? process.pid;
  const host = deps.host ?? os.hostname();
  const dir = path.join(root, IN_USE_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const found: { since: number; text: string }[] = [];
  for (const name of names) {
    if (!/^\d+-\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    let e: Partial<InUseEntry>;
    try {
      e = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<InUseEntry>;
    } catch {
      continue;
    }
    if (!e || typeof e.pid !== "number" || typeof e.what !== "string" || typeof e.at !== "number") continue;
    if (e.host !== host) continue;
    if (e.pid === me) continue;
    const isAlive = alive(e.pid);
    if (!isAlive || now - e.at > DEAD_MS) {
      removeEntry(file);
      continue;
    }
    if (now - e.at > STALE_MS) continue;
    found.push({ since: typeof e.since === "number" ? e.since : e.at, text: `${e.what} in another After Effects (pid ${e.pid})` });
  }
  return found.sort((a, b) => a.since - b.since).map((f) => f.text);
}

/** move.ts: the folder being moved (null when no move runs). */
export function setMoving(m: { from: string; to: string } | null): void {
  moving = m ? { from: m.from, to: m.to } : null;
}

export function movingFolder(): { from: string; to: string } | null {
  return moving ? { ...moving } : null;
}

/** Why nothing may start in `root` now (a move from or to it is running), or null. */
export function moveRefusal(root: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!moving) return null;
  const k = folderKey(root, platform);
  if (k !== folderKey(moving.from, platform) && k !== folderKey(moving.to, platform)) return null;
  return `The AI models folder is being moved from ${moving.from} to ${moving.to} (the panel's settings menu shows the progress). Wait for the move to end, then try again.`;
}

/** Tests only: forget every use and any move. */
export function resetActivityForTests(): void {
  uses.clear();
  endedJobs.clear();
  crossUses.clear();
  syncHeartbeat();
  moving = null;
}
