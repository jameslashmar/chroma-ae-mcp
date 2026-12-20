// A small AI models folder on real temp folders, a fake Python environment that "rebuilds" without uv, and helpers to
// compare folders byte for byte. Used by segment-move.test.ts and seg-folder-panel.test.ts: no uv, no Python, no network.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CancelSignal } from "../../src/segment/install.js";
import { resetActivityForTests } from "../../src/segment/activity.js";
import { resetMoveForTests, type MoveEnv, type MoveOptions } from "../../src/segment/move.js";
import { SettingsStore } from "../../src/settings.js";

export interface World {
  tmp: string;
  dataDir: string;
  /** The default folder <data dir>/seg. */
  root: string;
  settings: SettingsStore;
  cleanup(): void;
}

export function world(tag = "move"): World {
  resetActivityForTests();
  resetMoveForTests();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-${tag}-`));
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const settings = new SettingsStore(path.join(dataDir, "settings.json"));
  return {
    tmp,
    dataDir,
    root: path.join(dataDir, "seg"),
    settings,
    cleanup: () => {
      resetActivityForTests();
      resetMoveForTests();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

const put = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/**
 * An installed folder: the marker, state.json, uv, a Python with a junction to it (absolute, as uv makes), the uv cache
 * with a hard-linked pair, weights, a venv (not to be copied), scratch, jobs and logs, and a file of the person's own.
 */
export function makeInstalled(root: string, o: { unknown?: boolean; ck?: boolean } = {}): void {
  put(path.join(root, ".chroma-seg"), "chroma-seg\n");
  put(
    path.join(root, "state.json"),
    JSON.stringify({ schema: 1, status: "complete", phase: "complete", models: { large: { repo: "x", revision: "r", bytes: 4, verified_at: "t" } }, paths: { python: path.join(root, "venv", "Scripts", "python.exe"), uv: path.join(root, "uv", "uv.exe"), cache: path.join(root, "cache"), hf_home: path.join(root, "hf") } })
  );
  put(path.join(root, "uv", "uv.exe"), "fake uv");
  put(path.join(root, "py", "cpython-3.12.16", "python.exe"), "fake python");
  put(path.join(root, "py", "cpython-3.12.16", "Lib", "os.py"), "# os\n");
  if (!fs.existsSync(path.join(root, "py", "cpython-3.12"))) fs.symlinkSync(path.join(root, "py", "cpython-3.12.16"), path.join(root, "py", "cpython-3.12"), "junction");
  put(path.join(root, "cache", "archive", "a.bin"), crypto.randomBytes(300_000));
  fs.linkSync(path.join(root, "cache", "archive", "a.bin"), path.join(root, "cache", "archive", "a-linked.bin"));
  put(path.join(root, "cache", "wheels", "w.txt"), "wheel metadata");
  put(path.join(root, "hf", "hub", "models--x", "snapshots", "r", "model.bin"), crypto.randomBytes(120_000));
  put(path.join(root, "venv", "pyvenv.cfg"), `home = ${path.join(root, "py", "cpython-3.12.16")}\n`);
  put(path.join(root, "venv", "Lib", "site.txt"), "old venv file");
  put(path.join(root, "tmp", "junk.txt"), "scratch");
  put(path.join(root, "jobs", "seg_1", "stats.json"), "{}");
  put(path.join(root, "logs", "install.log"), "log");
  // A job folder changed in the last ten minutes reads as a job running in another After Effects: these are old.
  const old = new Date(Date.now() - 3 * 3600_000);
  fs.utimesSync(path.join(root, "jobs", "seg_1"), old, old);
  if (o.unknown) put(path.join(root, "notes.txt"), "the person's own file");
  if (o.ck) makeCk(root);
}

export function makeCk(root: string): void {
  {
    put(path.join(root, "ck", "state.json"), JSON.stringify({ schema: 1, status: "complete" }));
    put(path.join(root, "ck", "venv", "pyvenv.cfg"), "ck venv");
    put(path.join(root, "ck", "models", "m.bin"), "ck weights");
  }
}

/** Every file (size and hash) and link (its text) under a folder, keyed by relative path: two equal snapshots are byte-identical folders. */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    const abs = path.join(dir, rel);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) out[rel] = `L:${fs.readlinkSync(abs)}`;
    else if (st.isDirectory()) {
      out[rel] = "D";
      for (const n of fs.readdirSync(abs)) walk(path.join(rel, n));
    } else out[rel] = `F:${st.size}:${crypto.createHash("sha1").update(fs.readFileSync(abs)).digest("hex")}`;
  };
  walk("");
  return out;
}

/** A snapshot with the folder's own path taken out of link texts, to compare a folder with its copy elsewhere. */
export function relative(snap: Record<string, string>, dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(snap)) out[k] = v.split(dir).join("<root>");
  return out;
}

export interface FakeEnvOptions {
  /** rebuild throws. */
  failRebuild?: boolean;
  /** verify answers not ok. */
  failVerify?: boolean;
  /** Called by rebuild (tests cancel or watch there). */
  onRebuild?: (target: string) => void | Promise<void>;
  /** prepare refuses with this. */
  refuse?: { code: string; message: string };
  calls?: string[];
}

/**
 * A Python environment that needs no uv: "rebuilding" writes <venv>.move/pyvenv.cfg with the new folder's own Python
 * path, and "verifying" checks that file names the folder it is in (the old environment's names the old folder).
 */
export function fakeEnv(o: FakeEnvOptions = {}): MoveEnv {
  const calls = o.calls ?? [];
  return {
    name: "Fake runtime",
    venv: ["venv"],
    present: (root) => fs.existsSync(path.join(root, "venv")),
    async prepare() {
      calls.push("prepare");
      return o.refuse ? { ok: false, code: o.refuse.code, message: o.refuse.message } : { ok: true, plan: { fake: true }, notes: [] };
    },
    async rebuild(target, _plan, ctx: { cancel: CancelSignal; log(s: string): void }) {
      calls.push(`rebuild ${target}`);
      await o.onRebuild?.(target);
      if (o.failRebuild) throw new Error("uv pip install exited with 2");
      put(path.join(target, "venv.move", "pyvenv.cfg"), `home = ${path.join(target, "py", "cpython-3.12.16")}\nrebuilt = yes\n`);
      put(path.join(target, "venv.move", "Lib", "site.txt"), "new venv file");
      ctx.log("built");
    },
    async verify(target, v) {
      calls.push(`verify ${target} copied=${v.copied}`);
      if (o.failVerify) return { ok: false, message: "the helper did not answer" };
      const cfg = fs.readFileSync(path.join(target, "venv", "pyvenv.cfg"), "utf8");
      return cfg.includes(target) ? { ok: true, message: "ok" } : { ok: false, message: `its Python is not in ${target}` };
    },
  };
}

export function moveOptions(w: World, env: MoveEnv | MoveEnv[], deps: MoveOptions["deps"] = {}, extra: Partial<MoveOptions> = {}): MoveOptions {
  return {
    settings: w.settings,
    dataDir: w.dataDir,
    envs: Array.isArray(env) ? env : [env],
    // The folders are real; the volume check and the free space are the test's to decide.
    deps: { renameRetries: { tries: 2, delayMs: 5 }, freeBytes: async () => 500e9, ...deps },
    ...extra,
  };
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
