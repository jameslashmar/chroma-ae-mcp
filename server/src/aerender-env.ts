import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Windows: aerender's engine loads every auto-starting CEP extension and exits during its start when there are 6 or
 * more. The extensions are found through %CommonProgramFiles%, its (x86) and W6432 twins, and %APPDATA% (which
 * follows %USERPROFILE%). aerender is therefore started with those variables pointing at "mirrors": folders whose
 * children are directory junctions to the real children, except the path down to Adobe\CEP\extensions, which is made
 * of real folders, the last one empty. Everything else (preferences, fonts, licences) is the real thing through the
 * junctions. Nothing outside the mirror folder is changed.
 *
 * The mirror exists only while a render runs: teardownAerenderMirror removes it when the last aerender job ends.
 * Build and teardown are both synchronous, so they never interleave in this process: a job that starts while a
 * teardown would run waits for it and then gets a complete mirror.
 *
 * A mirror is never deleted recursively: a junction is removed only with a non-recursive rmdir after lstat showed
 * it is a link, so no removal can reach the real files behind it.
 */

export const PLAIN_ENV_VAR = "CHROMA_AE_MCP_AERENDER_PLAIN_ENV";
export const MIRROR_DIR_NAME = "aerender-mirror";
const CEP_CHAIN = ["Adobe", "CEP", "extensions"];
const SMALL_FILE_BYTES = 1_000_000;
const SKIPPED_MAX = 20;

export type IsolationResult =
  | { isolated: true; env: NodeJS.ProcessEnv; mirror_dir: string; skipped_files: string[]; changes: { linked: number; unlinked: number; copied: number } }
  | { isolated: false; reason: string };

export interface PrepareOptions {
  /** The server's data folder; the mirrors live in <dataDir>/aerender-mirror. */
  dataDir: string;
  /**
   * The shared data folder that holds dataDir (a fleet instance's or a second port's runtime folder sits in its instances\
   * or ports\ folder). The profile mirror leaves it out whole: leaving out only dataDir would link the sibling runtime
   * folders, and with two of them rendering each mirror would lead into the other and back. Ignored unless it holds dataDir.
   */
  stateDir?: string;
  /** The environment aerender would inherit (default process.env). */
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** The function the aerender tools call; tests replace it so no test touches this machine's folders. */
export const aerenderEnvDeps: { prepare: (o: PrepareOptions) => IsolationResult; teardown: (o: { dataDir: string }) => TeardownResult } = {
  prepare: (o) => prepareAerenderEnv(o),
  teardown: (o) => teardownAerenderMirror(o.dataDir),
};

export interface TeardownResult {
  /** Items the teardown found that the build did not make (something written during a render), or could not remove. They are left as they are. */
  left: string[];
}

const MANIFEST_NAME = "built-files.json";

export function plainEnvRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PLAIN_ENV_VAR] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  const v = key === undefined ? undefined : env[key];
  return v && v.trim() !== "" ? v : undefined;
}

/** Sets a variable on a plain copy of an environment, replacing an existing key of any letter case. */
function setEnv(env: NodeJS.ProcessEnv, name: string, value: string): void {
  for (const k of Object.keys(env)) if (k.toLowerCase() === name.toLowerCase()) delete env[k];
  env[name] = value;
}

const norm = (p: string): string => path.resolve(p).replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "").toLowerCase();
const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** True when `inner` is `outer` or lies below it. */
function isInside(inner: string, outer: string): boolean {
  const i = norm(inner);
  const o = norm(outer);
  return i === o || i.startsWith(o + path.sep);
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** Creates a folder and the missing ones above it, one level at a time. */
function ensureDir(p: string): void {
  const st = lstatOrNull(p);
  if (st) {
    if (!st.isDirectory()) throw new Error(`${p} exists and is not a real folder`);
    return;
  }
  ensureDir(path.dirname(p));
  fs.mkdirSync(p);
}

interface Walk {
  mirrorRoot: string;
  /** The folder holding the mirror that the plain levels leave out whole (the shared data folder, else the data folder). */
  leaveOut: string;
  /** Files the build copied: mirror path -> "size:mtimeMs" as they were after the copy. */
  made: Record<string, string>;
  skipped: string[];
  linked: number;
  unlinked: number;
  copied: number;
}

/** Removes a junction (never anything else, never what it points to). */
function removeLink(w: Walk, p: string): void {
  const st = lstatOrNull(p);
  if (!st) return;
  if (!st.isSymbolicLink()) throw new Error(`${p} is not a link; not removed`);
  fs.rmdirSync(p);
  w.unlinked++;
}

function linkTarget(p: string): string | null {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

/** Whether a real child is something a junction can point at (a folder, or a link to a folder). */
function isFolderLike(e: fs.Dirent, real: string): boolean {
  if (e.isDirectory()) return true;
  if (!e.isSymbolicLink()) return false;
  try {
    return fs.statSync(real).isDirectory();
  } catch {
    return false;
  }
}

function syncFile(w: Walk, real: string, mirror: string): void {
  try {
    const st = fs.statSync(real);
    if (st.size > SMALL_FILE_BYTES) {
      if (w.skipped.length < SKIPPED_MAX) w.skipped.push(`${real} (${st.size} bytes, over 1 MB, not copied)`);
      return;
    }
    const have = lstatOrNull(mirror);
    if (have && have.isFile() && have.size === st.size && Math.abs(have.mtimeMs - st.mtimeMs) < 2000) {
      w.made[mirror] = `${have.size}:${have.mtimeMs}`;
      return;
    }
    if (have && !have.isFile()) return;
    fs.copyFileSync(real, mirror);
    fs.utimesSync(mirror, st.atime, st.mtime);
    const now = fs.lstatSync(mirror);
    w.made[mirror] = `${now.size}:${now.mtimeMs}`;
    w.copied++;
  } catch (err) {
    if (w.skipped.length < SKIPPED_MAX) w.skipped.push(`${real} (not copied: ${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * Makes `mirror` a real folder whose children follow `real`: junctions to real folders and small files copied. The child
 * named chain[0] is again a real folder (recursively) and the last chain element is empty. chain === null is a plain level:
 * only the folders that hold the mirror itself are not linked as they are (no cycle): the shared data folder (w.leaveOut) is
 * left out whole and the folders above it are real folders again. Junctions that no longer match their real child are removed.
 */
function mirrorLevel(w: Walk, real: string, mirror: string, chain: string[] | null, files: boolean): void {
  ensureDir(mirror);
  const realKids = new Map<string, fs.Dirent>();
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(real, { withFileTypes: true });
  } catch {
    entries = []; // no such real folder: the mirror holds only the chain
  }
  for (const e of entries) realKids.set(e.name.toLowerCase(), e);
  const last = chain !== null && chain.length === 0;

  // Stale junctions first: a link whose real child is gone, is not the same any more, or sits where a real folder is needed.
  // In the last folder of the chain (the empty one) every link goes.
  for (const e of fs.readdirSync(mirror, { withFileTypes: true })) {
    const mp = path.join(mirror, e.name);
    const st = lstatOrNull(mp);
    if (!st || !st.isSymbolicLink()) continue;
    const rk = realKids.get(e.name.toLowerCase());
    const target = linkTarget(mp);
    const wanted = rk ? path.join(real, rk.name) : null;
    const needsFolder = chain !== null && chain.length > 0 && sameName(chain[0], e.name);
    if (last || !rk || needsFolder || target === null || wanted === null || norm(target) !== norm(wanted) || isInside(w.mirrorRoot, wanted)) removeLink(w, mp);
  }
  if (last) return; // the empty extensions folder: nothing is linked into it

  let chainSeen = false;
  for (const e of entries) {
    const rp = path.join(real, e.name);
    const mp = path.join(mirror, e.name);
    if (chain !== null && chain.length > 0 && sameName(e.name, chain[0])) {
      chainSeen = true;
      mirrorLevel(w, rp, mp, chain.slice(1), true);
      continue;
    }
    if (isInside(w.mirrorRoot, rp)) {
      if (!isInside(rp, w.leaveOut) && isFolderLike(e, rp)) mirrorLevel(w, rp, mp, null, true);
      continue;
    }
    if (isFolderLike(e, rp)) {
      if (lstatOrNull(mp)) continue; // a junction that matches (kept above) or a folder the render made
      fs.symlinkSync(rp, mp, "junction");
      w.linked++;
    } else if (e.isFile() && files) {
      syncFile(w, rp, mp);
    }
  }
  if (chain !== null && chain.length > 0 && !chainSeen) mirrorLevel(w, path.join(real, chain[0]), path.join(mirror, chain[0]), chain.slice(1), true);
}

/** The folders on the way down to the empty one must be real folders and the last must hold nothing. */
function verifyChain(mirror: string, chain: string[]): void {
  let p = mirror;
  for (const part of chain) {
    p = path.join(p, part);
    const st = lstatOrNull(p);
    if (!st || !st.isDirectory()) throw new Error(`${p} is not a real folder`);
  }
  if (fs.readdirSync(p).length > 0) throw new Error(`${p} is not empty`);
}

/**
 * Builds or refreshes the mirrors and returns the environment aerender is started with. Never throws: a problem
 * returns { isolated: false, reason } and aerender then starts with the plain environment.
 */
export function prepareAerenderEnv(o: PrepareOptions): IsolationResult {
  const platform = o.platform ?? process.platform;
  if (platform !== "win32") return { isolated: false, reason: "not Windows: aerender is started as before" };
  const base = o.baseEnv ?? process.env;
  if (plainEnvRequested(base)) return { isolated: false, reason: `${PLAIN_ENV_VAR} is set: aerender is started with the plain environment` };
  try {
    const root = path.resolve(o.dataDir, MIRROR_DIR_NAME);
    const profile = getEnv(base, "USERPROFILE");
    const appData = getEnv(base, "APPDATA");
    if (!profile || !appData) return { isolated: false, reason: "USERPROFILE or APPDATA is not set" };
    const rel = path.relative(profile, appData);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return { isolated: false, reason: "APPDATA is not below USERPROFILE (a redirected profile)" };
    const commonNames = ["CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432"];
    const commons = commonNames.map((n) => ({ name: n, real: getEnv(base, n) })).filter((c): c is { name: string; real: string } => c.real !== undefined);
    if (commons.length === 0) return { isolated: false, reason: "CommonProgramFiles is not set" };

    const leaveOut = o.stateDir !== undefined && isInside(o.dataDir, o.stateDir) ? path.resolve(o.stateDir) : path.resolve(o.dataDir);
    const w: Walk = { mirrorRoot: root, leaveOut, made: {}, skipped: [], linked: 0, unlinked: 0, copied: 0 };
    ensureDir(root);
    const env: NodeJS.ProcessEnv = { ...base };
    const dirs = new Map<string, string>(); // real common folder -> its mirror
    for (const c of commons) {
      let mirror = dirs.get(norm(c.real));
      if (!mirror) {
        mirror = path.join(root, `common-${dirs.size + 1}`);
        dirs.set(norm(c.real), mirror);
        mirrorLevel(w, c.real, mirror, CEP_CHAIN, true);
        verifyChain(mirror, CEP_CHAIN);
      }
      setEnv(env, c.name, mirror);
    }
    const profileMirror = path.join(root, "profile");
    const profileChain = [...rel.split(/[\\/]+/).filter((s) => s !== ""), ...CEP_CHAIN];
    mirrorLevel(w, profile, profileMirror, profileChain, false);
    verifyChain(profileMirror, profileChain);
    fs.writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify(w.made));
    setEnv(env, "USERPROFILE", profileMirror);
    setEnv(env, "APPDATA", path.join(profileMirror, rel));
    return { isolated: true, env, mirror_dir: root, skipped_files: w.skipped, changes: { linked: w.linked, unlinked: w.unlinked, copied: w.copied } };
  } catch (err) {
    return { isolated: false, reason: `could not set up the mirror: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Removes the mirror: junctions with a non-recursive rmdir after lstat, the files the build copied (only when they are
 * still as the build left them), then the emptied real folders bottom-up with a non-recursive rmdir. Never enters a link.
 * Anything else (a file or folder After Effects wrote there) is left and listed. Never throws, never forces.
 */
export function teardownAerenderMirror(dataDir: string): TeardownResult {
  const left: string[] = [];
  // Another remover (the service, or the fleet after its After Effects exited) may take entries away at the same time:
  // an entry that is gone is not a problem and does not keep its folder from being emptied.
  const gone = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
  try {
    const root = path.resolve(dataDir, MIRROR_DIR_NAME);
    if (!lstatOrNull(root)) return { left };
    let made: Record<string, string> = {};
    try {
      made = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_NAME), "utf8")) as Record<string, string>;
    } catch {
      made = {};
    }
    const manifest = path.join(root, MANIFEST_NAME);
    // Returns true when the folder is empty afterwards.
    const clear = (dir: string): boolean => {
      let kids: fs.Dirent[];
      try {
        kids = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        if (gone(err)) return true;
        left.push(`${dir} (unreadable: ${err instanceof Error ? err.message : String(err)})`);
        return false;
      }
      let empty = true;
      for (const k of kids) {
        const p = path.join(dir, k.name);
        try {
          const st = fs.lstatSync(p);
          if (st.isSymbolicLink()) {
            fs.rmdirSync(p);
          } else if (st.isDirectory()) {
            if (clear(p)) fs.rmdirSync(p);
            else empty = false;
          } else if (st.isFile() && p !== manifest && made[p] === `${st.size}:${st.mtimeMs}`) {
            fs.unlinkSync(p);
          } else if (p !== manifest) {
            left.push(p);
            empty = false;
          } else {
            empty = false; // the list goes last
          }
        } catch (err) {
          if (gone(err)) continue;
          left.push(`${p} (${err instanceof Error ? err.message : String(err)})`);
          empty = false;
        }
      }
      return empty;
    };
    const rootEmpty = clear(root);
    if (left.length === 0) {
      if (!rootEmpty) fs.unlinkSync(manifest); // only the list was left
      fs.rmdirSync(root);
    }
  } catch (err) {
    if (!gone(err)) left.push(`${dataDir} (teardown failed: ${err instanceof Error ? err.message : String(err)})`);
  }
  return { left };
}
