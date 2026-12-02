import type { ChildProcess, SpawnOptions } from "node:child_process";
import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import type * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CancelSignal,
  DEFAULT_TIMEOUTS,
  InstallError,
  Limiter,
  type DownloadFn,
  type FsOps,
  type GpuInfo,
  type InstallDeps,
  type InstallProgress,
  type InstallState,
  baseEnv,
  cancelInstall,
  checkFiles,
  chooseBuild,
  diskUsage,
  httpsDownload,
  install,
  installStatus,
  killInstallsSync,
  killTree,
  killTreeSync,
  longPathNeed,
  nodeFs,
  parseDfAvailableBytes,
  parseNvidiaSmi,
  planInstall,
  removeRuntime,
  removeTree,
  rootLayout,
  rootProblem,
  runProgram,
  startInstall,
  uvEnv,
} from "../src/segment/install.js";
import { LOCKS, MODELS, type ModelName } from "../src/segment/manifest.js";

const LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");
const HOST = process.platform;
const HOST_ARCH = HOST === "darwin" ? "arm64" : "x64";
const P = HOST === "win32" ? path.win32 : path.posix;

// ---------- fake programs ----------

interface Script {
  stdout?: string[];
  stderr?: string[];
  code?: number;
  /** Never exits by itself (a cancel or a timeout has to end it). */
  hang?: boolean;
  effect?: () => void | Promise<void>;
}

class FakeChild extends EventEmitter {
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

interface Call {
  cmd: string;
  base: string;
  args: string[];
  opts: SpawnOptions;
  env: Record<string, string>;
  pid: number;
}

/** Programs by base name (lower case, no .exe); taskkill and kill end the fake process they name. */
function fakeSystem(handler: (base: string, args: string[], call: Call) => Script | undefined) {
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

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------- a machine ----------

const SYSROOT = "C:\\FakeWindows";
const RTX = "NVIDIA GeForce RTX 3080 Ti, 12288, 8.6, 610.88";

function systemPaths(platform: NodeJS.Platform, gpu: boolean): string[] {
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
function machineFs(extra: string[]): FsOps {
  const virtual = new Set(extra);
  return { ...nodeFs, existsSync: (p: string) => virtual.has(p) || fs.existsSync(p) };
}

function parentEnv(platform: NodeJS.Platform): NodeJS.ProcessEnv {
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

interface Machine {
  deps: Partial<InstallDeps>;
  sys: ReturnType<typeof fakeSystem>;
  downloads: string[];
  fetched: ModelName[];
}

interface MachineOptions {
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

function fakeMachine(home: string, o: MachineOptions = {}): Machine {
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

let tmp: string;
let home: string;
let root: string;
let helper: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-seg-install-"));
  home = path.join(tmp, "home");
  root = path.join(tmp, "seg");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(tmp, "helper"));
  helper = path.join(tmp, "helper", "chroma_segment.py");
  fs.writeFileSync(helper, "# fake helper\n");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function readStateFile(): InstallState {
  return JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")) as InstallState;
}

const hostLock = HOST === "win32" ? LOCKS["win-cu128"] : HOST === "linux" ? LOCKS["linux-cu128"] : LOCKS["mac-arm64"];
const fastTimeouts = { killGraceMs: 50 };

// ---------- download ----------

interface FakeResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Headers, then nothing. */
  stall?: boolean;
}

function fakeHttps(respond: (url: URL, n: number) => FakeResponse) {
  const urls: string[] = [];
  const request = ((url: URL, _opts: unknown, cb: (res: unknown) => void) => {
    urls.push(url.toString());
    const n = urls.length;
    const req = new EventEmitter() as EventEmitter & { end: () => unknown; destroy: (e?: Error) => unknown };
    let destroyed = false;
    let res: (PassThrough & { statusCode?: number; headers?: Record<string, string> }) | null = null;
    req.destroy = (e?: Error) => {
      if (destroyed) return req;
      destroyed = true;
      res?.destroy();
      if (e) setImmediate(() => req.emit("error", e));
      return req;
    };
    req.end = () => {
      setImmediate(() => {
        if (destroyed) return;
        const r = respond(url, n);
        res = new PassThrough();
        res.statusCode = r.status;
        res.headers = r.headers ?? {};
        cb(res);
        if (r.stall) return;
        res.end(r.body ?? "");
      });
      return req;
    };
    return req;
  }) as unknown as typeof https.request;
  return { request, urls };
}

const sha = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex");

describe("httpsDownload", () => {
  it("follows a redirect to another host and keeps the file only when the sha256 matches", async () => {
    const body = "the uv archive";
    const net = fakeHttps((url) =>
      url.host === "github.com" ? { status: 302, headers: { location: "https://release-assets.example/uv.zip?sig=1" } } : { status: 200, headers: { "content-length": String(body.length) }, body }
    );
    const dest = path.join(tmp, "uv.zip");
    const seen: number[] = [];
    const r = await httpsDownload({ url: "https://github.com/astral-sh/uv/releases/download/x/uv.zip", dest, sha256: sha(body), bytes: body.length, onProgress: (d) => seen.push(d) }, { request: net.request });
    expect(net.urls).toEqual(["https://github.com/astral-sh/uv/releases/download/x/uv.zip", "https://release-assets.example/uv.zip?sig=1"]);
    expect(r).toEqual({ bytes: body.length, sha256: sha(body), url: "https://release-assets.example/uv.zip?sig=1" });
    expect(fs.readFileSync(dest, "utf8")).toBe(body);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(seen[seen.length - 1]).toBe(body.length);
  });

  it("refuses a wrong sha256 and deletes the partial file", async () => {
    const net = fakeHttps(() => ({ status: 200, body: "tampered bytes" }));
    const dest = path.join(tmp, "uv.zip");
    const err = await httpsDownload({ url: "https://example.com/uv.zip", dest, sha256: sha("the real bytes") }, { request: net.request }).catch((e: InstallError) => e);
    expect(err).toBeInstanceOf(InstallError);
    expect((err as InstallError).code).toBe("sha_mismatch");
    expect((err as InstallError).message).toContain(sha("tampered bytes"));
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  it("stops after five redirects, and never follows one to plain http", async () => {
    const loop = fakeHttps((_u, n) => ({ status: 301, headers: { location: `https://example.com/hop${n}` } }));
    const e1 = await httpsDownload({ url: "https://example.com/start", dest: path.join(tmp, "a"), sha256: sha("x") }, { request: loop.request }).catch((e: InstallError) => e);
    expect((e1 as InstallError).code).toBe("download_failed");
    expect((e1 as InstallError).message).toMatch(/More than 5 redirects/);
    expect(loop.urls).toHaveLength(6);

    const downgrade = fakeHttps(() => ({ status: 302, headers: { location: "http://example.com/uv.zip" } }));
    const e2 = await httpsDownload({ url: "https://example.com/uv.zip", dest: path.join(tmp, "b"), sha256: sha("x") }, { request: downgrade.request }).catch((e: InstallError) => e);
    expect((e2 as InstallError).message).toMatch(/https only/);
    expect(downgrade.urls).toHaveLength(1);
  });

  it("refuses a size the manifest does not expect before reading the body, and an HTTP error", async () => {
    const big = fakeHttps(() => ({ status: 200, headers: { "content-length": "999" }, body: "x".repeat(999) }));
    const e1 = await httpsDownload({ url: "https://example.com/uv.zip", dest: path.join(tmp, "c"), sha256: sha("x"), bytes: 10 }, { request: big.request }).catch((e: InstallError) => e);
    expect((e1 as InstallError).code).toBe("size_mismatch");
    expect(fs.existsSync(path.join(tmp, "c.part"))).toBe(false);
    const missing = fakeHttps(() => ({ status: 404 }));
    const e2 = await httpsDownload({ url: "https://example.com/gone", dest: path.join(tmp, "d"), sha256: sha("x") }, { request: missing.request }).catch((e: InstallError) => e);
    expect((e2 as InstallError).message).toMatch(/HTTP 404/);
  });

  it("times out when no byte comes, and when no answer comes, deleting the partial file", async () => {
    const stall = fakeHttps(() => ({ status: 200, stall: true }));
    const dest = path.join(tmp, "e");
    const e1 = await httpsDownload({ url: "https://example.com/slow", dest, sha256: sha("x"), timeouts: { idleMs: 40 } }, { request: stall.request }).catch((e: InstallError) => e);
    expect((e1 as InstallError).code).toBe("timeout");
    expect((e1 as InstallError).message).toMatch(/No data/);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);

    const silent = { request: ((() => {
      const req = new EventEmitter() as EventEmitter & { end: () => unknown; destroy: (e?: Error) => unknown };
      req.end = () => req;
      req.destroy = (e?: Error) => (e && setImmediate(() => req.emit("error", e)), req);
      return req;
    }) as unknown as typeof https.request) };
    const e2 = await httpsDownload({ url: "https://example.com/none", dest, sha256: sha("x"), timeouts: { connectMs: 40 } }, silent).catch((e: InstallError) => e);
    expect((e2 as InstallError).code).toBe("timeout");
    expect((e2 as InstallError).message).toMatch(/No answer/);
  });

  it("a cancel stops the download and deletes the partial file", async () => {
    const stall = fakeHttps(() => ({ status: 200, stall: true }));
    const dest = path.join(tmp, "f");
    const cancel = new CancelSignal();
    const p = httpsDownload({ url: "https://example.com/big", dest, sha256: sha("x"), cancel }, { request: stall.request });
    await waitFor(() => fs.existsSync(`${dest}.part`));
    cancel.cancel();
    const e = await p.catch((err: InstallError) => err);
    expect((e as InstallError).code).toBe("cancelled");
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });
});

// ---------- choosing the build ----------

const gpu = (name: string, cc: string | null, driver: string | null, mem = 8192): GpuInfo => ({ name, memory_mb: mem, compute_capability: cc, driver });

describe("chooseBuild", () => {
  it("Windows with an RTX 3080 Ti gets the CUDA 12.8 lock; Linux with an A100 too", () => {
    const w = chooseBuild({ platform: "win32", arch: "x64", gpus: [gpu("NVIDIA GeForce RTX 3080 Ti", "8.6", "610.88", 12288)] });
    expect([w.device, w.backend, w.lock?.file]).toEqual(["cuda", "cu128", "req-win-cu128.txt"]);
    expect(w.notes).toEqual([]);
    const l = chooseBuild({ platform: "linux", arch: "x64", gpus: [gpu("NVIDIA A100", "8.0", "575.51.03")] });
    expect([l.device, l.backend, l.lock?.file]).toEqual(["cuda", "cu128", "req-linux-cu128.txt"]);
  });

  it("a Pascal or Maxwell GPU gets the CUDA 12.6 build of the same torch; older ones the CPU", () => {
    const pascal = chooseBuild({ platform: "win32", arch: "x64", gpus: [gpu("NVIDIA GeForce GTX 1080", "6.1", "566.36")] });
    expect([pascal.device, pascal.backend, pascal.lock?.file, pascal.lock?.torch]).toEqual(["cuda", "cu126", "req-win-cu126.txt", "2.11.0+cu126"]);
    expect(pascal.notes.join(" ")).toMatch(/starts at 7\.5/);
    const maxwell = chooseBuild({ platform: "linux", arch: "x64", gpus: [gpu("NVIDIA GeForce GTX 970", "5.2", "560.35.03")] });
    expect(maxwell.lock?.file).toBe("req-linux-cu126.txt");
    const kepler = chooseBuild({ platform: "win32", arch: "x64", gpus: [gpu("NVIDIA GeForce GTX 780", "3.5", "531.14")] });
    expect([kepler.device, kepler.lock?.file]).toEqual(["cpu", "req-win-cpu.txt"]);
    expect(kepler.notes.join(" ")).toMatch(/older than any PyTorch CUDA build/);
  });

  it("an NVIDIA driver older than 525 gets the CPU build and is told to update; an older-than-GA driver a note", () => {
    const old = chooseBuild({ platform: "win32", arch: "x64", gpus: [gpu("NVIDIA GeForce RTX 2060", "7.5", "512.15")] });
    expect([old.device, old.lock?.file]).toEqual(["cpu", "req-win-cpu.txt"]);
    expect(old.notes.join(" ")).toMatch(/Update the NVIDIA driver/);
    const compat = chooseBuild({ platform: "win32", arch: "x64", gpus: [gpu("NVIDIA GeForce RTX 2060", "7.5", "528.24")] });
    expect(compat.backend).toBe("cu128");
    expect(compat.notes.join(" ")).toMatch(/minor-version compatibility/);
  });

  it("no NVIDIA GPU, or the CPU asked for: the CPU lock; several GPUs: the most capable", () => {
    expect(chooseBuild({ platform: "win32", arch: "x64", gpus: [] }).lock?.file).toBe("req-win-cpu.txt");
    expect(chooseBuild({ platform: "linux", arch: "x64", gpus: [] }).lock?.file).toBe("req-linux-cpu.txt");
    const asked = chooseBuild({ platform: "win32", arch: "x64", gpus: [gpu("RTX 4090", "8.9", "610.88")], device: "cpu" });
    expect([asked.device, asked.lock?.file]).toEqual(["cpu", "req-win-cpu.txt"]);
    const two = chooseBuild({ platform: "win32", arch: "x64", gpus: [gpu("GTX 1060", "6.1", "610.88"), gpu("RTX 4070", "8.9", "610.88")] });
    expect([two.gpu?.name, two.backend]).toEqual(["RTX 4070", "cu128"]);
    const unknownCc = chooseBuild({ platform: "linux", arch: "x64", gpus: [gpu("Some GPU", null, "530.30.02")] });
    expect(unknownCc.backend).toBe("cu126");
  });

  it("Apple silicon gets the MPS lock; Intel Macs and Windows on ARM are refused", () => {
    const mac = chooseBuild({ platform: "darwin", arch: "arm64", gpus: [] });
    expect([mac.device, mac.lock?.file]).toEqual(["mps", "req-mac-arm64.txt"]);
    const intel = chooseBuild({ platform: "darwin", arch: "x64", gpus: [] });
    expect(intel.supported).toBe(false);
    expect(intel.reason).toMatch(/Intel Macs/);
    expect(chooseBuild({ platform: "win32", arch: "arm64", gpus: [] }).supported).toBe(false);
  });

  it("reads nvidia-smi's CSV, old drivers without compute_cap included", () => {
    expect(parseNvidiaSmi("NVIDIA GeForce RTX 3080 Ti, 12288, 8.6, 610.88\r\nTesla T4, 15360, 7.5, 535.104.05\n")).toEqual([
      { name: "NVIDIA GeForce RTX 3080 Ti", memory_mb: 12288, compute_capability: "8.6", driver: "610.88" },
      { name: "Tesla T4", memory_mb: 15360, compute_capability: "7.5", driver: "535.104.05" },
    ]);
    expect(parseNvidiaSmi("Quadro K2200, 4096, 471.41", false)).toEqual([{ name: "Quadro K2200", memory_mb: 4096, compute_capability: null, driver: "471.41" }]);
    expect(parseDfAvailableBytes("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100 40 60 40% /\n")).toBe(60 * 1024);
  });
});

// ---------- preflight ----------

describe("planInstall", () => {
  it("refuses a Windows root too deep for 260-character paths when long paths are off, and says what to do", async () => {
    const deep = `C:\\${"a".repeat(60)}\\${"b".repeat(60)}\\seg`;
    const m = fakeMachine(home, { platform: "win32", longPaths: false });
    const plan = await planInstall(deep, "C:\\ext\\tools\\segment\\chroma_segment.py", { deps: m.deps, lockDir: LOCK_DIR });
    expect(plan.ok).toBe(false);
    expect(plan.refusal?.code).toBe("long_paths");
    expect(plan.refusal?.message).toMatch(/LongPathsEnabled/);
    expect(plan.refusal?.message).toMatch(/segment root setting/);
    expect(plan.long_paths).toMatchObject({ needed: true, enabled: false, limit_chars: 259 });
    // The deepest path is the uv cache's copy of torch's deepest header: cache folder + archive-v0\<16 chars>\ + 119.
    expect(plan.long_paths?.deepest_chars).toBe(`${deep}\\cache`.length + 29 + 119);
    expect(m.sys.calls.map((c) => c.base)).toEqual(["nvidia-smi", "reg"]);

    const on = fakeMachine(home, { platform: "win32", longPaths: true });
    const ok = await planInstall(deep, "C:\\ext\\chroma_segment.py", { deps: { ...on.deps, fs: machineFs([...systemPaths("win32", true), "C:\\ext\\chroma_segment.py"]) }, lockDir: LOCK_DIR });
    expect(ok.refusal).toBeUndefined();
    expect(ok.ok).toBe(true);
  });

  it("a short root needs no long paths, so the registry is not read", async () => {
    const m = fakeMachine(home, { platform: "win32", longPaths: false });
    const plan = await planInstall("C:\\Users\\ann\\AppData\\Local\\chroma-ae-mcp\\seg", "C:\\x\\chroma_segment.py", { deps: m.deps, lockDir: LOCK_DIR });
    expect(plan.long_paths?.needed).toBe(false);
    expect(m.sys.calls.some((c) => c.base === "reg")).toBe(false);
  });

  it("refuses when the drive has less free space than the install needs (8 GB at least)", async () => {
    const m = fakeMachine(home, { platform: "win32", freeBytes: 5e9 });
    const plan = await planInstall("C:\\seg", null, { deps: m.deps, lockDir: LOCK_DIR });
    expect(plan.refusal?.code).toBe("disk_space");
    expect(plan.refusal?.message).toMatch(/needs 8\.0 GB free/);
    expect(plan.refusal?.message).toMatch(/5\.0 GB is free/);
    const ps = m.sys.calls.find((c) => c.base === "powershell");
    expect(ps?.cmd).toBe(`${SYSROOT}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`);
    expect(ps?.args.join(" ")).toContain("(Get-PSDrive -Name C).Free");

    const linux = fakeMachine(home, { platform: "linux", freeBytes: 9e9 });
    const lp = await planInstall("/data/seg", null, { deps: linux.deps, lockDir: LOCK_DIR });
    // Linux CUDA 12.8 unpacks to about 8 GB: it needs more than the 8 GB floor.
    expect(lp.refusal?.code).toBe("disk_space");
    expect(linux.sys.calls.find((c) => c.base === "df")?.args[0]).toBe("-Pk");
  });

  it("summarises size, build and folder for the consent question", async () => {
    const m = fakeMachine(home, { platform: "win32" });
    const fsx = machineFs([...systemPaths("win32", true), "C:\\ext\\chroma_segment.py"]);
    const plan = await planInstall("C:\\seg", "C:\\ext\\chroma_segment.py", { deps: { ...m.deps, fs: fsx }, lockDir: LOCK_DIR });
    expect(plan.ok).toBe(true);
    expect(plan.lock?.file).toBe("req-win-cu128.txt");
    expect(plan.models).toEqual(["large"]);
    expect(plan.summary).toMatch(/^Downloads about 3\.8 GB \(uv 0\.13\.12, Python 3\.12\.16, PyTorch 2\.11\.0\+cu128 for NVIDIA GeForce RTX 3080 Ti/);
    expect(plan.summary).toMatch(/in C:\\seg\./);
  });

  it("refuses an unsupported platform, a missing lock, a missing helper and a folder with someone's files", async () => {
    const intel = fakeMachine(home, { platform: "darwin", arch: "x64" });
    expect((await planInstall("/Users/a/seg", null, { deps: intel.deps })).refusal?.code).toBe("unsupported_platform");

    const m = fakeMachine(home);
    expect((await planInstall(root, helper, { deps: m.deps, lockDir: path.join(tmp, "nowhere") })).refusal?.code).toBe("lock_missing");
    expect((await planInstall(root, path.join(tmp, "missing.py"), { deps: m.deps, lockDir: LOCK_DIR })).refusal?.code).toBe("helper_missing");
    expect((await planInstall(root, null, { deps: m.deps, lockDir: LOCK_DIR, requireHelper: false })).ok).toBe(true);

    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "my-notes.txt"), "mine");
    const busy = await planInstall(root, helper, { deps: m.deps, lockDir: LOCK_DIR });
    expect(busy.refusal?.code).toBe("root_not_empty");
    expect(busy.refusal?.message).toContain("my-notes.txt");
  });

  it("refuses roots that are not a folder of their own", () => {
    const d = { platform: "win32" as const, homedir: () => "C:\\Users\\ann" };
    expect(rootProblem("seg", d)).toMatch(/absolute/);
    expect(rootProblem("C:\\", d)).toMatch(/top folder/);
    expect(rootProblem("C:\\Users", d)).toMatch(/home folder/);
    expect(rootProblem("C:\\Users\\ann", d)).toMatch(/home folder/);
    expect(rootProblem("\\\\server\\share\\seg", d)).toMatch(/network share/);
    expect(rootProblem("C:\\Users\\ann\\AppData\\Local\\chroma-ae-mcp\\seg", d)).toBeNull();
    expect(rootProblem("/", { platform: "linux", homedir: () => "/home/ann" })).toMatch(/top folder/);
  });
});

// ---------- environments ----------

describe("isolated environments", () => {
  it("uv gets its folders inside the root, no config, managed Pythons only, and none of the caller's PATH, UV_*, PIP_* or venv", () => {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      const r = platform === "win32" ? "C:\\seg" : "/data/seg";
      const deps = { platform, arch: "x64", env: parentEnv(platform), spawn: fakeSystem(() => undefined).spawn, download: async () => ({ bytes: 0, sha256: "", url: "" }), fs: nodeFs, kill: () => undefined, now: () => 0, homedir: () => "/home/x", checkModel: async () => ({ model: "tiny" as const, present: false, ok: false, problems: [] }) };
      const layout = rootLayout(r, platform);
      const env = uvEnv(deps, layout);
      const inside = (v: string) => v.startsWith(r);
      expect(env.UV_NO_CONFIG).toBe("1");
      expect(env.UV_PYTHON_PREFERENCE).toBe("only-managed");
      expect(env.UV_NO_MODIFY_PATH).toBe("1");
      expect(env.UV_PYTHON_DOWNLOADS).toBe("manual");
      expect(env.UV_PYTHON_INSTALL_REGISTRY).toBe("0");
      expect(env.UV_PYTHON_INSTALL_BIN).toBe("0");
      for (const k of ["UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR", "UV_PYTHON_BIN_DIR", "UV_TOOL_DIR", "UV_TOOL_BIN_DIR", "UV_CREDENTIALS_DIR"]) expect(inside(env[k]), `${platform} ${k}=${env[k]}`).toBe(true);
      for (const k of ["VIRTUAL_ENV", "CONDA_PREFIX", "UV_INDEX_URL", "PIP_INDEX_URL", "PYTHONPATH", "HF_TOKEN"]) expect(env[k], k).toBeUndefined();
      expect(env.PATH).toBe(platform === "win32" ? `${SYSROOT}\\System32;${SYSROOT};${SYSROOT}\\System32\\Wbem` : "/usr/bin:/bin:/usr/sbin:/sbin");
      expect(env.HTTPS_PROXY).toBe("http://proxy.example:3128");
      if (platform === "win32") expect([env.TEMP, env.TMP]).toEqual([layout.tmp, layout.tmp]);
      else expect([env.TMPDIR, env.HOME].every(inside)).toBe(true);
      expect(env.UV_LINK_MODE).toBe(platform === "darwin" ? undefined : "hardlink");
    }
  });

  it("reads Windows variables in any case without letting the caller's Path through", () => {
    const deps = { platform: "win32" as const, env: { systemroot: "D:\\Win", Path: "C:\\Junk", https_proxy: "http://p:1" } as NodeJS.ProcessEnv } as unknown as InstallDeps;
    const env = baseEnv(deps, null);
    expect(env.SystemRoot).toBe("D:\\Win");
    expect(env.PATH).toBe("D:\\Win\\System32;D:\\Win;D:\\Win\\System32\\Wbem");
    expect(Object.keys(env).filter((k) => k.toLowerCase() === "path")).toEqual(["PATH"]);
  });
});

// ---------- install ----------

describe("install (fake programs, real folders)", () => {
  it("runs every step in order with absolute programs and isolated uv, and leaves state.json complete", async () => {
    const m = fakeMachine(home);
    const progress: InstallProgress[] = [];
    const out = await install(root, helper, { deps: m.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts, onProgress: (p) => progress.push(p) });
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ ok: true, status: "complete", lock: hostLock.file, models: [HOST === "darwin" ? "base-plus" : "large"] });

    const steps = m.sys.calls.map((c) => (c.base === "uv" || c.base === "python" ? `${c.base} ${c.base === "python" ? c.args[3] : c.args[0]}` : c.base));
    const expected = ["tar", "uv --version", "uv python", "uv venv", "uv pip", "python fetch", "python selftest", "uv cache"];
    expect(steps.filter((s) => !["nvidia-smi", "powershell", "df", "reg"].includes(s))).toEqual(expected);
    for (const c of m.sys.calls) expect(P.isAbsolute(c.cmd), c.cmd).toBe(true);
    expect(m.downloads).toEqual([`https://github.com/astral-sh/uv/releases/download/0.13.12/uv-${HOST === "win32" ? "x86_64-pc-windows-msvc.zip" : HOST === "darwin" ? "aarch64-apple-darwin.tar.gz" : "x86_64-unknown-linux-gnu.tar.gz"}`]);

    const layout = rootLayout(root, HOST);
    const uvCalls = m.sys.calls.filter((c) => c.base === "uv");
    for (const c of uvCalls) {
      expect(c.cmd).toBe(layout.uvExe);
      expect(c.opts.cwd).toBe(root);
      expect(c.env.UV_NO_CONFIG).toBe("1");
      expect(c.env.UV_PYTHON_PREFERENCE).toBe("only-managed");
      expect(c.env.UV_NO_MODIFY_PATH).toBe("1");
      expect(c.env.UV_CACHE_DIR).toBe(layout.cacheDir);
      expect(c.env.UV_PYTHON_INSTALL_DIR).toBe(layout.pyDir);
      expect(c.env.UV_PYTHON_BIN_DIR).toBe(layout.binDir);
      expect(c.env.VIRTUAL_ENV).toBeUndefined();
      expect(c.env.UV_INDEX_URL).toBeUndefined();
      expect(c.env.PATH).not.toMatch(/Junk|junk/);
    }
    expect(uvCalls.find((c) => c.args[0] === "python")?.args).toEqual(["python", "install", "3.12.16", "--no-bin", "--no-registry"]);
    expect(uvCalls.find((c) => c.args[0] === "venv")?.args).toEqual(["venv", layout.venv, "--python", "3.12.16", "--no-project"]);
    const pip = uvCalls.find((c) => c.args[0] === "pip")?.args ?? [];
    expect(pip.slice(0, 2)).toEqual(["pip", "install"]);
    expect(pip).toEqual(expect.arrayContaining(["--require-hashes", "--no-build", "--strict"]));
    expect(pip[pip.indexOf("--python") + 1]).toBe(layout.venvPython);
    expect(pip[pip.indexOf("-r") + 1]).toBe(path.join(LOCK_DIR, hostLock.file));
    expect(pip[pip.indexOf("--index-url") + 1]).toBe("https://pypi.org/simple");
    if (hostLock.extra_index_urls.length) {
      expect(pip[pip.indexOf("--extra-index-url") + 1]).toBe(hostLock.extra_index_urls[0]);
      expect(pip[pip.indexOf("--index-strategy") + 1]).toBe("unsafe-best-match");
    }

    const py = m.sys.calls.filter((c) => c.base === "python");
    const model = out.models?.[0] as ModelName;
    expect(py[0].args).toEqual(["-I", "-u", helper, "fetch", "--model", model, "--revision", MODELS[model].revision]);
    expect(py[0].env.HF_HOME).toBe(layout.hfHome);
    expect(py[0].env.HF_HUB_OFFLINE).toBeUndefined();
    expect(py[0].env.HF_TOKEN).toBeUndefined();
    expect(py[1].args).toEqual(["-I", "-u", helper, "selftest", "--model", model, "--device", hostLock.device]);
    expect(py[1].env.HF_HUB_OFFLINE).toBe("1");

    const state = readStateFile();
    expect(state).toMatchObject({ status: "complete", phase: "complete", lock: { file: hostLock.file }, versions: { uv: "0.13.12", python: "3.12.16", torch: hostLock.torch, transformers: "5.25.0" } });
    expect(state.lock?.sha256).toBe(sha(fs.readFileSync(path.join(LOCK_DIR, hostLock.file))));
    expect(state.models[model]?.revision).toBe(MODELS[model].revision);
    expect(state.selftest).toMatchObject({ ok: true, iou: 0.97, device: hostLock.device });
    for (const s of ["uv", "python", "venv", "packages", "weights", "selftest", "prune"] as const) expect(state.steps[s]?.state, s).toBe("done");
    // The weights' main ref points at the pinned commit, so an offline load without a revision finds them.
    const ref = path.join(layout.hfHome, "hub", `models--${MODELS[model].repo.replace("/", "--")}`, "refs", "main");
    expect(fs.readFileSync(ref, "utf8")).toBe(MODELS[model].revision);
    expect(fs.existsSync(layout.tmp)).toBe(false);
    expect(fs.existsSync(path.join(root, ".chroma-seg"))).toBe(true);
    expect(fs.readFileSync(layout.log, "utf8")).toMatch(/== packages/);
    expect(progress[progress.length - 1]).toMatchObject({ state: "done", percent: 100 });
    for (let i = 1; i < progress.length; i++) expect(progress[i].percent).toBeGreaterThanOrEqual(progress[i - 1].percent);

    const status = await installStatus(root, helper, { deps: m.deps, lockDir: LOCK_DIR });
    expect(status).toMatchObject({ state: "complete", installed: true, python: { source: "managed", path: layout.venvPython }, plan: null });
  });

  it("a cancel mid-step kills the program's process tree and leaves state.json partial; the next install starts clean", async () => {
    const m = fakeMachine(home, { pip: { stderr: ["Resolved 45 packages in 559ms", "Downloading torch (2.6GiB)"], hang: true } });
    const job = startInstall(root, helper, { deps: m.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    await waitFor(() => m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    await waitFor(() => job.progress().message.startsWith("Downloading torch"));
    const pipPid = m.sys.calls.find((c) => c.base === "uv" && c.args[0] === "pip")?.pid as number;
    const res = await cancelInstall(root, { platform: HOST });
    expect(res.cancelled).toBe(true);
    const out = await job.promise;
    expect(out).toMatchObject({ ok: false, status: "partial", error: { code: "cancelled", step: "packages" } });
    if (HOST === "win32") {
      const tk = m.sys.calls.find((c) => c.base === "taskkill");
      expect(tk?.cmd).toBe(`${SYSROOT}\\System32\\taskkill.exe`);
      expect(tk?.args).toEqual(["/T", "/F", "/PID", String(pipPid)]);
    } else {
      expect(m.sys.kills[0]).toEqual({ pid: -pipPid, signal: "SIGTERM" });
      expect(m.sys.calls.find((c) => c.pid === pipPid)?.opts.detached).toBe(true);
    }
    const state = readStateFile();
    expect(state).toMatchObject({ status: "partial", phase: "cancelled", error: { code: "cancelled", step: "packages" } });
    expect(state.steps.packages?.state).toBe("cancelled");
    expect(job.progress().state).toBe("cancelled");
    expect((await installStatus(root, helper, { deps: m.deps, probe: false })).state).toBe("partial");

    // What a cancelled run leaves: the uv cache and the weights stay, everything else is rebuilt.
    fs.mkdirSync(path.join(root, "cache"), { recursive: true });
    fs.writeFileSync(path.join(root, "cache", "torch.whl.unpacked"), "kept");
    fs.writeFileSync(path.join(root, "venv", "half-installed.py"), "junk");
    const again = fakeMachine(home);
    const out2 = await install(root, helper, { deps: again.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out2).toMatchObject({ ok: true, status: "complete" });
    expect(fs.existsSync(path.join(root, "venv", "half-installed.py"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "cache", "torch.whl.unpacked"), "utf8")).toBe("kept");
    expect(fs.readFileSync(path.join(root, "logs", "install.log"), "utf8")).toMatch(/clean start: removed uv, py, venv/);
    expect(fs.existsSync(path.join(root, "logs", "install.log.1"))).toBe(true);
  });

  it("at the panel's shutdown, killInstallsSync kills the running program's tree at once and cancels the install", async () => {
    const m = fakeMachine(home, { pip: { stderr: ["Resolved 45 packages in 559ms"], hang: true } });
    // taskkill run to its end (spawnSync): here it ends the fake process it names, as the fake taskkill does.
    const syncCalls: Array<{ cmd: string; args: string[] }> = [];
    const spawnSync = (cmd: string, args: readonly string[]) => {
      syncCalls.push({ cmd, args: [...args] });
      m.sys.byPid.get(Number(args[args.indexOf("/PID") + 1]))?.finish(1, null);
      return { status: 0 };
    };
    const job = startInstall(root, helper, { deps: { ...m.deps, spawnSync }, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    await waitFor(() => m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    const pipPid = m.sys.calls.find((c) => c.base === "uv" && c.args[0] === "pip")?.pid as number;
    expect(killInstallsSync()).toBe(1);
    if (HOST === "win32") expect(syncCalls[0]).toEqual({ cmd: `${SYSROOT}\\System32\\taskkill.exe`, args: ["/T", "/F", "/PID", String(pipPid)] });
    else expect(m.sys.kills[0]).toEqual({ pid: -pipPid, signal: "SIGKILL" });
    const out = await job.promise;
    expect(out).toMatchObject({ ok: false, status: "partial", error: { code: "cancelled", step: "packages" } });
    expect(readStateFile()).toMatchObject({ status: "partial", phase: "cancelled" });
    expect(killInstallsSync()).toBe(0);
  });

  it("killTreeSync runs taskkill /T /F to its end on Windows, nothing without a spawnSync, and SIGKILLs a POSIX group", () => {
    const m = fakeMachine(home, { platform: "win32" });
    const calls: string[][] = [];
    killTreeSync(4321, { ...(m.deps as InstallDeps), spawnSync: (cmd, args) => (calls.push([cmd, ...args]), { status: 0 }) });
    expect(calls).toEqual([[`${SYSROOT}\\System32\\taskkill.exe`, "/T", "/F", "/PID", "4321"]]);
    // A stand-in spawn comes without a spawnSync: its pids are not real processes.
    expect(() => killTreeSync(4321, { ...(m.deps as InstallDeps), spawnSync: undefined })).not.toThrow();
    expect(m.sys.calls).toEqual([]);
    const posix = fakeMachine(home, { platform: "linux" });
    expect(() => killTreeSync(77, posix.deps as InstallDeps)).not.toThrow();
    expect(posix.sys.kills).toEqual([{ pid: -77, signal: "SIGKILL" }]);
  });

  it("starts clean from a partial state left by an interrupted run, keeping the cache and the weights", async () => {
    fs.mkdirSync(path.join(root, "venv", "Lib"), { recursive: true });
    for (const d of ["uv", "py", "cache", "hf", "jobs"]) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, ".chroma-seg"), "{}");
    fs.writeFileSync(path.join(root, "venv", "Lib", "broken.py"), "x");
    fs.writeFileSync(path.join(root, "uv", "old-uv"), "x");
    fs.writeFileSync(path.join(root, "py", "old-python"), "x");
    fs.writeFileSync(path.join(root, "cache", "keep"), "cache");
    fs.writeFileSync(path.join(root, "hf", "keep"), "weights");
    fs.writeFileSync(path.join(root, "jobs", "keep"), "job");
    fs.writeFileSync(path.join(root, "state.json"), JSON.stringify({ schema: 1, status: "partial", phase: "running", steps: {}, models: {} }));
    const m = fakeMachine(home);
    const before = await installStatus(root, helper, { deps: m.deps, probe: false });
    expect(before).toMatchObject({ state: "partial", interrupted: true, installed: false });

    const out = await install(root, helper, { deps: m.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out.ok).toBe(true);
    for (const gone of ["venv/Lib/broken.py", "uv/old-uv", "py/old-python"]) expect(fs.existsSync(path.join(root, gone)), gone).toBe(false);
    for (const kept of ["cache/keep", "hf/keep", "jobs/keep"]) expect(fs.existsSync(path.join(root, kept)), kept).toBe(true);
    expect(readStateFile().status).toBe("complete");
  });

  it("a finished install only fetches a model it lacks, and otherwise changes nothing", async () => {
    const m = fakeMachine(home, { platform: HOST });
    await install(root, helper, { deps: m.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    const first = m.sys.calls.length;
    const out = await install(root, helper, { deps: m.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts, models: [HOST === "darwin" ? "base-plus" : "large", "tiny"] });
    expect(out).toMatchObject({ ok: true, status: "complete" });
    const later = m.sys.calls.slice(first);
    expect(later.filter((c) => c.base === "uv" || c.base === "tar")).toEqual([]);
    expect(later.filter((c) => c.base === "python").map((c) => c.args[3] + " " + c.args[5])).toEqual(["fetch tiny"]);
    expect(Object.keys(readStateFile().models).sort()).toEqual([HOST === "darwin" ? "base-plus" : "large", "tiny"].sort());

    const n = m.sys.calls.length;
    const same = await install(root, helper, { deps: m.deps, lockDir: LOCK_DIR, models: ["tiny"] });
    expect(same).toMatchObject({ ok: true, already_installed: true });
    expect(m.sys.calls.slice(n).filter((c) => !["nvidia-smi", "powershell", "df", "reg"].includes(c.base))).toEqual([]);
  });

  it("a failing step stops the install with the program's last lines, and state.json keeps the error", async () => {
    const m = fakeMachine(home, { pip: { stderr: ["Resolved 45 packages", "error: Hash mismatch for `torch==2.11.0`"], code: 2 } });
    const out = await install(root, helper, { deps: m.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out).toMatchObject({ ok: false, status: "partial", error: { code: "packages_failed", step: "packages" } });
    expect(out.error?.message).toMatch(/exit 2.*Hash mismatch/);
    expect(readStateFile()).toMatchObject({ status: "partial", phase: "failed", error: { code: "packages_failed" } });
    expect(m.sys.calls.some((c) => c.base === "python")).toBe(false);
  });

  it("the self-test must pass, on the device the install is for", async () => {
    const bad = fakeMachine(home, { selftest: { stdout: [JSON.stringify({ ok: false, iou: 0.42, model: "large", device: "cuda" })], code: 1 } });
    const out = await install(root, helper, { deps: bad.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(out).toMatchObject({ ok: false, status: "partial", error: { code: "selftest_failed", step: "selftest" } });
    if (hostLock.device === "cuda") {
      const cpu = fakeMachine(home, { selftest: { stdout: [JSON.stringify({ ok: true, iou: 0.95, model: "large", device: "cpu" })] } });
      const out2 = await install(root, helper, { deps: cpu.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
      expect(out2.error?.message).toMatch(/ran on cpu, not cuda/);
    }
  });

  it("stopAfter ends a run early without needing the helper; one install per root at a time", async () => {
    const m = fakeMachine(home);
    const out = await install(root, null, { deps: m.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts, stopAfter: "packages" });
    expect(out).toMatchObject({ ok: true, status: "partial", stopped_after: "packages" });
    expect(m.sys.calls.some((c) => c.base === "python")).toBe(false);
    expect(readStateFile()).toMatchObject({ status: "partial", phase: "stopped" });

    const slow = fakeMachine(home, { pip: { hang: true } });
    const job = startInstall(root, helper, { deps: slow.deps, lockDir: LOCK_DIR, timeouts: fastTimeouts });
    expect(() => startInstall(root, helper, { deps: slow.deps, lockDir: LOCK_DIR })).toThrow(/already running/);
    const removing = await removeRuntime(root, { deps: slow.deps });
    expect(removing.error?.code).toBe("install_running");
    job.cancel();
    await job.promise;
  });

  it("refuses a lock file that does not pin the manifest's torch", async () => {
    const lockDir = path.join(tmp, "locks");
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, hostLock.file), "torch==2.9.0 \\\n    --hash=sha256:00\n");
    const m = fakeMachine(home);
    const out = await install(root, helper, { deps: m.deps, lockDir, timeouts: fastTimeouts });
    expect(out.error?.code).toBe("lock_mismatch");
    expect(fs.existsSync(root)).toBe(false);
  });
});

// ---------- processes ----------

describe("running programs", () => {
  it("kills a Windows process tree with taskkill /T /F, and a POSIX process group with SIGTERM then SIGKILL", async () => {
    const sys = fakeSystem(() => ({ hang: true }));
    const deps = { platform: "win32", env: { SystemRoot: SYSROOT }, spawn: sys.spawn, kill: sys.kill, fs: machineFs(systemPaths("win32", false)) } as unknown as InstallDeps;
    const child = deps.spawn("C:\\x\\uv.exe", [], {});
    await killTree(child, deps, 20);
    expect(sys.calls[1].cmd).toBe(`${SYSROOT}\\System32\\taskkill.exe`);
    expect(sys.calls[1].args).toEqual(["/T", "/F", "/PID", String(child.pid)]);
    expect(child.exitCode).toBe(1);

    const stubborn = fakeSystem(() => ({ hang: true }));
    const signals: string[] = [];
    const posix = {
      platform: "linux",
      env: {},
      spawn: stubborn.spawn,
      kill: (pid: number, s: NodeJS.Signals) => {
        signals.push(`${pid} ${s}`);
        if (s === "SIGKILL") stubborn.byPid.get(-pid)?.finish(null, s);
      },
      fs: nodeFs,
    } as unknown as InstallDeps;
    const c2 = posix.spawn("/x/uv", [], {});
    await killTree(c2, posix, 20);
    expect(signals).toEqual([`${-(c2.pid as number)} SIGTERM`, `${-(c2.pid as number)} SIGKILL`]);
  });

  it("a program past its timeout is killed and reported as timed out", async () => {
    const sys = fakeSystem(() => ({ stdout: ["working"], hang: true }));
    const deps = { platform: "linux", env: {}, spawn: sys.spawn, kill: sys.kill, fs: nodeFs } as unknown as InstallDeps;
    const r = await runProgram(deps, "/x/uv", ["pip"], { env: {}, timeoutMs: 30 }, 20);
    expect(r).toMatchObject({ timedOut: true, cancelled: false, code: null, signal: "SIGTERM", stdout: ["working"] });
    expect(sys.kills[0].pid).toBeLessThan(0);
  });

  it("the default timeouts leave room for a slow line and a cold CUDA start", () => {
    expect(DEFAULT_TIMEOUTS.packagesMs).toBeGreaterThanOrEqual(60 * 60_000);
    expect(DEFAULT_TIMEOUTS.selftestMs).toBeGreaterThanOrEqual(5 * 60_000);
  });
});

// ---------- weights ----------

describe("checkFiles", () => {
  it("checks sizes, the weights' sha256 and the JSON files' git blob ids", async () => {
    const dir = path.join(tmp, "snap");
    fs.mkdirSync(dir);
    const weights = Buffer.from("not really safetensors");
    const config = Buffer.from('{"model_type":"sam2_video"}');
    fs.writeFileSync(path.join(dir, "model.safetensors"), weights);
    fs.writeFileSync(path.join(dir, "config.json"), config);
    const gitOid = crypto.createHash("sha1").update(`blob ${config.length}\0`).update(config).digest("hex");
    const files = [
      { path: "model.safetensors", bytes: weights.length, sha256: sha(weights) },
      { path: "config.json", bytes: config.length, git_oid: gitOid },
    ];
    expect(await checkFiles(dir, files, nodeFs, HOST, true)).toEqual({ present: true, ok: true, problems: [] });
    fs.writeFileSync(path.join(dir, "config.json"), '{"model_type":"sam2_videX"}');
    const bad = await checkFiles(dir, files, nodeFs, HOST, true);
    expect(bad.ok).toBe(false);
    expect(bad.problems[0]).toMatch(/config\.json git blob/);
    const missing = await checkFiles(dir, [...files, { path: "processor_config.json", bytes: 95 }], nodeFs, HOST, false);
    expect(missing).toMatchObject({ present: false, ok: false });
  });
});

// ---------- remove ----------

function makeLink(target: string, link: string): void {
  fs.symlinkSync(target, link, HOST === "win32" ? "junction" : "dir");
}

describe("removeRuntime", () => {
  it("deletes only what the installer makes, never through a link or a hardlink, and keeps someone's files", async () => {
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "precious.txt"), "do not delete");
    fs.writeFileSync(path.join(outside, "linked.bin"), "shared bytes");
    for (const d of ["venv/Lib", "cache/archive-v0", "hf/hub", "py", "uv", "logs", "jobs/j1"]) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, ".chroma-seg"), "{}");
    fs.writeFileSync(path.join(root, "state.json"), "{}");
    fs.writeFileSync(path.join(root, "venv", "Lib", "a.py"), "a");
    makeLink(outside, path.join(root, "venv", "Lib", "escape"));
    makeLink(outside, path.join(root, "py", "cpython-3.12-link"));
    fs.linkSync(path.join(outside, "linked.bin"), path.join(root, "cache", "archive-v0", "hard.bin"));
    fs.writeFileSync(path.join(root, "my-notes.txt"), "mine");

    const m = fakeMachine(home);
    const out = await removeRuntime(root, { deps: m.deps });
    expect(out.error).toBeUndefined();
    expect(out.ok).toBe(true);
    expect(fs.readFileSync(path.join(outside, "precious.txt"), "utf8")).toBe("do not delete");
    expect(fs.readFileSync(path.join(outside, "linked.bin"), "utf8")).toBe("shared bytes");
    expect(out.counts.links).toBe(2);
    expect(out.kept).toEqual(["my-notes.txt"]);
    expect(out.root_removed).toBe(false);
    expect(fs.readdirSync(root)).toEqual(["my-notes.txt"]);
    expect(out.removed).toEqual(expect.arrayContaining(["venv", "cache", "hf", "py", "uv", "logs", "jobs", "state.json", ".chroma-seg"]));

    fs.unlinkSync(path.join(root, "my-notes.txt"));
    fs.writeFileSync(path.join(root, ".chroma-seg"), "{}");
    const again = await removeRuntime(root, { deps: m.deps });
    expect(again.root_removed).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
    expect((await removeRuntime(root, { deps: m.deps })).ok).toBe(true);
  });

  it("deletes nothing in a folder the installer did not make", async () => {
    fs.mkdirSync(path.join(root, "venv"), { recursive: true });
    fs.writeFileSync(path.join(root, "venv", "theirs.txt"), "theirs");
    const out = await removeRuntime(root, { deps: fakeMachine(home).deps });
    expect(out).toMatchObject({ ok: false, error: { code: "root_not_ours" }, removed: [] });
    expect(fs.existsSync(path.join(root, "venv", "theirs.txt"))).toBe(true);
  });

  it("scope managed keeps the weights, the jobs and the logs (a segment python setting still uses them)", async () => {
    for (const d of ["venv", "cache", "py", "uv", "hf", "jobs", "logs", "torch"]) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, ".chroma-seg"), "{}");
    const out = await removeRuntime(root, { scope: "managed", deps: fakeMachine(home).deps });
    expect(out.ok).toBe(true);
    expect(fs.readdirSync(root).sort()).toEqual([".chroma-seg", "hf", "jobs", "logs", "torch"]);
  });

  it("refuses a drive root, a relative path, the home folder and a root that is a link", async () => {
    const d = fakeMachine(home).deps;
    expect((await removeRuntime(HOST === "win32" ? "C:\\" : "/", { deps: d })).error?.code).toBe("root_invalid");
    expect((await removeRuntime("seg", { deps: d })).error?.code).toBe("root_invalid");
    expect((await removeRuntime(home, { deps: d })).error?.code).toBe("root_invalid");
    const real = path.join(tmp, "real");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, ".chroma-seg"), "{}");
    makeLink(real, root);
    expect((await removeRuntime(root, { deps: d })).error?.code).toBe("root_invalid");
    expect(fs.existsSync(path.join(real, ".chroma-seg"))).toBe(true);
  });

  it("removeTree refuses a path outside the root", async () => {
    await expect(removeTree(path.join(tmp, "outside"), root, { fs: nodeFs, platform: HOST })).rejects.toThrow(/not inside/);
    await expect(removeTree(root, root, { fs: nodeFs, platform: HOST })).rejects.toThrow(/not inside/);
  });
});

describe("longPathNeed", () => {
  it("is the deeper of the venv's and the cache's copy of the deepest file", () => {
    const layout = rootLayout("C:\\Users\\ann\\AppData\\Local\\chroma-ae-mcp\\seg", "win32");
    const need = longPathNeed(layout, LOCKS["win-cu128"]);
    expect(need.deepest).toBe("C:\\Users\\ann\\AppData\\Local\\chroma-ae-mcp\\seg\\cache".length + 29 + 119);
    expect(need.needed).toBe(false);
    const shared = rootLayout("C:\\seg", "win32", { cacheDir: `C:\\${"c".repeat(150)}` });
    expect(longPathNeed(shared, LOCKS["win-cu128"]).needed).toBe(true);
  });
});

describe("walking the root", () => {
  it("diskUsage counts a hardlinked file once and never follows a link", async () => {
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "big.bin"), Buffer.alloc(5000));
    fs.mkdirSync(path.join(root, "venv", "deep", "er"), { recursive: true });
    fs.mkdirSync(path.join(root, "cache"), { recursive: true });
    fs.writeFileSync(path.join(root, "cache", "torch.dll"), Buffer.alloc(1000));
    fs.linkSync(path.join(root, "cache", "torch.dll"), path.join(root, "venv", "deep", "er", "torch.dll"));
    fs.writeFileSync(path.join(root, "venv", "a.py"), Buffer.alloc(10));
    makeLink(outside, path.join(root, "venv", "escape"));
    expect(await diskUsage(root)).toBe(1010);
  });

  it("Limiter never runs more calls at once than it allows, and runs them all", async () => {
    const lim = new Limiter(3);
    let active = 0;
    let peak = 0;
    const done = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        lim.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 2));
          active--;
          return i;
        })
      )
    );
    expect(done).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(peak).toBe(3);
    await expect(lim.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await lim.run(async () => "still runs")).toBe("still runs");
  });
});
