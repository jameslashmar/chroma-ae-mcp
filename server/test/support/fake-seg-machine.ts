// The segmentation installer's world, faked: programs by base name (uv, tar, nvidia-smi, the helper's fetch and
// selftest...), a download that writes a stand-in file, system folders that "exist". Real folders under a temp root,
// no network, no real process. Used by segment-install.test.ts and the ae_segment_setup tool tests.
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { nodeFs, type DownloadFn, type FsOps, type InstallDeps } from "../../src/segment/install.js";
import type { ModelName } from "../../src/segment/manifest.js";

const HOST = process.platform;

// ---------- fake programs ----------

export interface Script {
  stdout?: string[];
  stderr?: string[];
  code?: number;
  /** Never exits by itself (a cancel or a timeout has to end it). */
  hang?: boolean;
  effect?: () => void | Promise<void>;
}

export class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  constructor(public pid: number) {
    super();
  }
  finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
    setImmediate(() => this.emit("close", code, signal));
  }
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.finish(null, signal);
    return true;
  }
}

export interface Call {
  cmd: string;
  base: string;
  args: string[];
  opts: SpawnOptions;
  env: Record<string, string>;
  pid: number;
}

/** Programs by base name (lower case, no .exe); taskkill and kill end the fake process they name. */
export function fakeSystem(handler: (base: string, args: string[], call: Call) => Script | undefined) {
  const calls: Call[] = [];
  const kills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const byPid = new Map<number, FakeChild>();
  let next = 4100;
  const spawn = (cmd: string, args: readonly string[], opts: SpawnOptions): ChildProcess => {
    const child = new FakeChild(next++);
    byPid.set(child.pid, child);
    const base = path.basename(cmd.replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
    const call: Call = { cmd, base, args: [...args], opts, env: (opts.env ?? {}) as Record<string, string>, pid: child.pid };
    calls.push(call);
    setImmediate(async () => {
      try {
        let script: Script | undefined;
        if (base === "taskkill") {
          const target = byPid.get(Number(args[args.indexOf("/PID") + 1]));
          target?.finish(1, null);
          script = { code: target ? 0 : 128 };
        } else script = handler(base, [...args], call);
        if (script?.effect) await script.effect();
        for (const l of script?.stdout ?? []) child.stdout.write(`${l}\n`);
        for (const l of script?.stderr ?? []) child.stderr.write(`${l}\n`);
        await new Promise((r) => setImmediate(r));
        if (!script?.hang) child.finish(script?.code ?? 0, null);
      } catch (e) {
        child.emit("error", e);
      }
    });
    return child as unknown as ChildProcess;
  };
  const kill = (pid: number, signal: NodeJS.Signals) => {
    kills.push({ pid, signal });
    const c = byPid.get(Math.abs(pid));
    if (!c || c.exitCode !== null || c.signalCode !== null) {
      const e = new Error("kill ESRCH") as NodeJS.ErrnoException;
      e.code = "ESRCH";
      throw e;
    }
    c.finish(null, signal);
  };
  return { spawn, kill, calls, kills, byPid };
}

export async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------- a machine ----------

export const SYSROOT = "C:\\FakeWindows";
export const RTX = "NVIDIA GeForce RTX 3080 Ti, 12288, 8.6, 610.88";

export function systemPaths(platform: NodeJS.Platform, gpu: boolean): string[] {
  if (platform === "win32") {
    const s = `${SYSROOT}\\System32`;
    const list = [`${s}\\tar.exe`, `${s}\\taskkill.exe`, `${s}\\reg.exe`, `${s}\\WindowsPowerShell\\v1.0\\powershell.exe`];
    if (gpu) list.push(`${s}\\nvidia-smi.exe`);
    return list;
  }
  const list = ["/usr/bin/tar", "/bin/df"];
  if (gpu && platform === "linux") list.push("/usr/bin/nvidia-smi");
  return list;
}

/** The real fs on temp folders, plus system programs that "exist" at their fixed paths. */
export function machineFs(extra: string[]): FsOps {
  const virtual = new Set(extra);
  return { ...nodeFs, existsSync: (p: string) => virtual.has(p) || fs.existsSync(p) };
}

export function parentEnv(platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: platform === "win32" ? "C:\\Junk\\bin;C:\\Python39" : "/opt/junk/bin:/usr/local/bin",
    VIRTUAL_ENV: "/somewhere/venv",
    CONDA_PREFIX: "/somewhere/conda",
    UV_INDEX_URL: "https://evil.example/simple",
    UV_CACHE_DIR: "/somewhere/uv-cache",
    PIP_INDEX_URL: "https://evil.example/pip",
    PYTHONPATH: "/somewhere/py",
    HF_TOKEN: "hf_secret",
    HTTPS_PROXY: "http://proxy.example:3128",
  };
  if (platform === "win32") Object.assign(env, { SystemRoot: SYSROOT, ProgramFiles: "C:\\FakePF", USERPROFILE: "C:\\Users\\someone", LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local" });
  else Object.assign(env, { HOME: "/home/someone", USER: "someone" });
  return env;
}

export interface Machine {
  deps: Partial<InstallDeps>;
  sys: ReturnType<typeof fakeSystem>;
  downloads: string[];
  fetched: ModelName[];
}

export interface MachineOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  gpu?: string | null;
  freeBytes?: number;
  longPaths?: boolean;
  pip?: Script;
  selftest?: Script;
  /** Override any program: return a script to replace the default. */
  override?: (base: string, args: string[], call: Call) => Script | undefined;
}

export function fakeMachine(home: string, o: MachineOptions = {}): Machine {
  const platform = o.platform ?? HOST;
  const gpu = o.gpu === undefined ? RTX : o.gpu;
  const downloads: string[] = [];
  const fetched: ModelName[] = [];
  const p = platform === "win32" ? path.win32 : path.posix;
  const sys = fakeSystem((base, args, call) => {
    const own = o.override?.(base, args, call);
    if (own) return own;
    if (base === "nvidia-smi") return gpu ? { stdout: [gpu] } : { code: 9 };
    if (base === "powershell") return { stdout: [String(o.freeBytes ?? 200e9)] };
    if (base === "df") return { stdout: ["Filesystem 1024-blocks Used Available Capacity Mounted on", `/dev/disk1 900000000 100000000 ${Math.floor((o.freeBytes ?? 200e9) / 1024)} 11% /`] };
    if (base === "reg") return o.longPaths === false ? { stdout: ["    LongPathsEnabled    REG_DWORD    0x0"] } : { stdout: ["    LongPathsEnabled    REG_DWORD    0x1"] };
    if (base === "tar") {
      const dir = args[args.indexOf("-C") + 1];
      return { effect: () => fs.writeFileSync(p.join(dir, platform === "win32" ? "uv.exe" : "uv"), "fake uv") };
    }
    if (base === "uv") {
      const env = call.env;
      if (args[0] === "--version") return { stdout: ["uv 0.13.12 (093e301bd 2026-12-01 fake)"] };
      if (args[0] === "python") return { stderr: ["Installed Python 3.12.16 in 2.19s"], effect: () => fs.mkdirSync(env.UV_PYTHON_INSTALL_DIR, { recursive: true }) };
      if (args[0] === "venv") {
        const venv = args[1];
        const py = platform === "win32" ? p.join(venv, "Scripts", "python.exe") : p.join(venv, "bin", "python");
        return { effect: () => (fs.mkdirSync(p.dirname(py), { recursive: true }), fs.writeFileSync(py, "fake python")) };
      }
      if (args[0] === "pip") return o.pip ?? { stderr: ["Resolved 45 packages in 559ms", "Downloading torch (2.6GiB)", " Downloaded torch", "Prepared 45 packages in 46.28s", "Installed 45 packages in 4.37s"] };
      if (args[0] === "cache") return { stderr: ["Pruning cache at: ...", "Removed 3 files"] };
    }
    if (base === "python") {
      const mode = args[3];
      if (mode === "fetch") {
        const m = args[args.indexOf("--model") + 1] as ModelName;
        return {
          stdout: [JSON.stringify({ event: "start", model: m }), JSON.stringify({ event: "progress", phase: "download", done: 3, total: 5 }), JSON.stringify({ ok: true, event: "done", model: m })],
          effect: () => {
            fetched.push(m);
            fs.mkdirSync(call.env.HF_HOME, { recursive: true });
            fs.writeFileSync(p.join(call.env.HF_HOME, `fetched-${m}`), m);
          },
        };
      }
      if (mode === "selftest") {
        const m = args[args.indexOf("--model") + 1];
        const d = args[args.indexOf("--device") + 1];
        return o.selftest ?? { stdout: [JSON.stringify({ ok: true, iou: 0.97, model: m, device: d, dtype: "bfloat16", seconds: 3.2 })] };
      }
    }
    return undefined;
  });
  const download: DownloadFn = async (req) => {
    downloads.push(req.url);
    fs.mkdirSync(path.dirname(req.dest), { recursive: true });
    fs.writeFileSync(req.dest, "fake archive");
    req.onProgress?.(12, 12);
    return { bytes: 12, sha256: req.sha256, url: req.url };
  };
  const deps: Partial<InstallDeps> = {
    platform,
    arch: o.arch ?? (platform === "darwin" ? "arm64" : "x64"),
    env: parentEnv(platform),
    spawn: sys.spawn,
    kill: sys.kill,
    download,
    fs: machineFs(systemPaths(platform, !!gpu)),
    homedir: () => home,
    checkModel: async (hfHome, name) => {
      const ok = fs.existsSync(path.join(hfHome, `fetched-${name}`));
      return { model: name, present: ok, ok, problems: ok ? [] : ["missing"] };
    },
  };
  return { deps, sys, downloads, fetched };
}
