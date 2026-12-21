// The CorridorKey installer's world, faked on top of fake-seg-machine.ts: the archives and model files are tiny stand-ins
// with real sha256s (so the manifest is a small one with the same shape), tar unpacks stand-in folders, and the
// helper's selftest and probe answer from a script. No network, no Python, no GPU. Used by ck-install, ck-panel and
// ck-move-env tests.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { CkManifest } from "../../src/segment/ck-manifest.js";
import { InstallError, type DownloadRequest, type InstallDeps } from "../../src/segment/install.js";
import { fakeMachine, type Call, type MachineOptions, type Script } from "./fake-seg-machine.js";

export const sha256 = (text: string | Buffer): string => crypto.createHash("sha256").update(text).digest("hex");

/** A CUDA machine whatever the host is (a Mac has none). */
export const CK_PLATFORM: NodeJS.Platform = process.platform === "darwin" ? "linux" : process.platform;
export const GPU_UUID_A = "GPU-11111111-2222-3333-4444-555555555555";
export const RTX_30: string = `NVIDIA GeForce RTX 3080 Ti, 12288, 8.6, 610.88, ${GPU_UUID_A}`;
export const RTX_20 = "NVIDIA GeForce RTX 2080, 8192, 7.5, 610.88, GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
export const RTX_SMALL = "NVIDIA GeForce RTX 3050, 3072, 8.6, 610.88, GPU-99999999-8888-7777-6666-555555555555";
/** 6 GB: above upstream's 4 GB, under the 8 GB floor. */
export const RTX_6GB = "NVIDIA GeForce RTX 3050, 6144, 8.6, 610.88, GPU-66666666-8888-7777-6666-555555555555";
/** 8 GB as nvidia-smi reports it (8192 MiB): the smallest card offered. */
export const RTX_8GB = "NVIDIA GeForce RTX 3070, 8192, 8.6, 610.88, GPU-88888888-8888-7777-6666-555555555555";

export const CODE_URL = "https://example.test/CorridorKey.tar.gz";
export const UTILS_URL = "https://example.test/utils3d.tar.gz";

/** URL to stand-in content. */
export const CONTENT: Record<string, string> = {
  [CODE_URL]: "code archive",
  [UTILS_URL]: "utils3d archive",
  "https://example.test/ck.safetensors": "corridorkey weights, a bit longer",
  "https://example.test/stats.safetensors": "stats",
  "https://example.test/radio/config.json": "{}",
  "https://example.test/radio/model.safetensors": "radio weights ".repeat(5),
  "https://example.test/moge.pt": "moge",
  "https://example.test/rvm.npz": "rvm",
};

export function testManifest(): CkManifest {
  const arch = (url: string) => ({ repo: "x/y", commit: "a".repeat(40), url, bytes: Buffer.byteLength(CONTENT[url]), sha256: sha256(CONTENT[url]), strip: 1 });
  const file = (source: CkManifest["files"][number]["source"], dest: string, url: string) => ({ source, dest, url, bytes: Buffer.byteLength(CONTENT[url]), sha256: sha256(CONTENT[url]) });
  return {
    code: arch(CODE_URL),
    utils3d: { ...arch(UTILS_URL), package_dir: "utils3d" },
    files: [
      file("corridorkey", "corridorkey/corridorkey_v2.safetensors", "https://example.test/ck.safetensors"),
      file("corridorkey", "corridorkey/foundation_stats.safetensors", "https://example.test/stats.safetensors"),
      file("cradio", "cradio/C-RADIOv4-SO400M/config.json", "https://example.test/radio/config.json"),
      file("cradio", "cradio/C-RADIOv4-SO400M/model.safetensors", "https://example.test/radio/model.safetensors"),
      file("moge", "moge/model.pt", "https://example.test/moge.pt"),
      file("rvm", "rvm/pretrain_rvm_small16_256_204031069.npz", "https://example.test/rvm.npz"),
    ],
  };
}

export interface CkMachineOptions extends MachineOptions {
  /** The helper's selftest answer (its last stdout line); default a pass. A Script replaces it whole (hang, exit code). */
  selftest?: Script;
  selftestAnswer?: Record<string, unknown>;
  probeAnswer?: Record<string, unknown>;
  freeze?: string[];
  /** URLs whose download fails with this error. */
  failDownload?: Record<string, InstallError>;
  /** A URL's download writes this many bytes less than it should (the size check catches it). */
  shortDownload?: string;
  /** Called at each download of a CorridorKey file (a test reads the root's activity here). */
  onDownload?: (req: DownloadRequest) => void;
}

export interface CkMachine {
  deps: Partial<InstallDeps>;
  sys: ReturnType<typeof fakeMachine>["sys"];
  /** Every download request (url, dest, sha256, bytes), in order. */
  requests: DownloadRequest[];
  /** Calls to the helper (chroma_key.py): its command and the call. */
  helperCalls: Array<{ cmd: string; args: string[]; call: Call }>;
  base: ReturnType<typeof fakeMachine>;
}

export function ckMachine(home: string, o: CkMachineOptions = {}): CkMachine {
  const requests: DownloadRequest[] = [];
  const helperCalls: CkMachine["helperCalls"] = [];
  const platform = o.platform ?? CK_PLATFORM;
  const p = platform === "win32" ? path.win32 : path.posix;
  const base = fakeMachine(home, {
    platform,
    gpu: RTX_30,
    ...o,
    override: (cmdBase, args, call) => {
      const own = o.override?.(cmdBase, args, call);
      if (own) return own;
      if (cmdBase === "tar") {
        const archive = args[args.indexOf("-f") + 1] ?? "";
        const dir = args[args.indexOf("-C") + 1];
        if (/CorridorKey code\.tar\.gz$/.test(archive)) return { effect: () => (fs.mkdirSync(p.join(dir, "corridorkey"), { recursive: true }), fs.writeFileSync(p.join(dir, "corridorkey", "runtime.py"), "# code")) };
        if (/utils3d\.tar\.gz$/.test(archive)) return { effect: () => (fs.mkdirSync(p.join(dir, "utils3d"), { recursive: true }), fs.writeFileSync(p.join(dir, "utils3d", "__init__.py"), "# utils3d")) };
        return undefined;
      }
      if (cmdBase === "uv" && args[0] === "pip" && args[1] === "freeze") return { stdout: o.freeze ?? ["torch==2.11.0+cu128", "numpy==1.26.4"] };
      if (cmdBase === "python" && args.some((a) => /chroma_key\.py$/.test(a))) {
        const cmd = args[args.findIndex((a) => /chroma_key\.py$/.test(a)) + 1];
        helperCalls.push({ cmd, args: [...args], call });
        if (cmd === "selftest") {
          return (
            o.selftest ?? {
              stdout: [JSON.stringify({ event: "phase", phase: "load" }), JSON.stringify({ event: "progress", phase: "key", done: 4, total: 8 }), JSON.stringify({ ok: true, iou: 0.97, seconds: 12.5, vram_peak_gb: 9.1, device: "cuda", ...(o.selftestAnswer ?? {}) })],
            }
          );
        }
        if (cmd === "probe") return { stdout: [JSON.stringify({ ok: true, weights_ok: true, device: "cuda", ...(o.probeAnswer ?? {}) })] };
      }
      return undefined;
    },
  });
  const inner = base.deps.download as NonNullable<InstallDeps["download"]>;
  const download: InstallDeps["download"] = async (req) => {
    const content = CONTENT[req.url];
    if (content === undefined) return inner(req);
    requests.push({ ...req });
    o.onDownload?.(req);
    const failure = o.failDownload?.[req.url];
    if (failure) throw failure;
    fs.mkdirSync(path.dirname(req.dest), { recursive: true });
    const bytes = Buffer.from(content);
    fs.writeFileSync(req.dest, o.shortDownload === req.url ? bytes.subarray(0, bytes.length - 1) : bytes);
    req.onProgress?.(bytes.length, bytes.length);
    return { bytes: bytes.length, sha256: sha256(bytes), url: req.url };
  };
  return { deps: { ...base.deps, download }, sys: base.sys, requests, helperCalls, base };
}

/** A lock file for the platform, with the torch line the installer checks, in a folder of its own. */
export function writeLock(dir: string, platform: NodeJS.Platform = CK_PLATFORM): { file: string; text: string } {
  fs.mkdirSync(dir, { recursive: true });
  const file = platform === "win32" ? "req-ck-win-cu128.txt" : "req-ck-linux-cu128.txt";
  const text = "--index-url https://pypi.org/simple\n--extra-index-url https://download.pytorch.org/whl/cu128\n\ntorch==2.11.0+cu128 \\\n    --hash=sha256:00\n";
  fs.writeFileSync(path.join(dir, file), text);
  return { file, text };
}
