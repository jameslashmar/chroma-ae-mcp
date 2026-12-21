// The CorridorKey install: refusals, a full fake install (every download hash-checked and placed where the layout says),
// cancel, a failed hash, re-install keeping verified weights, remove with and without SAM, and the shared runtime kept
// by SAM's clean start and remove. Fakes only: no network, no Python, no GPU.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetActivityForTests, rootUses, setMoving } from "../src/segment/activity.js";
import { CK_FILES, CK_LICENSES, CK_MANIFEST, ckLayout, ckPendingPins } from "../src/segment/ck-manifest.js";
import { cancelCkInstall, ckStatus, installCk, planCkInstall, readCkState, removeCk, runningCkInstall, startCkInstall, type CkInstallOptions } from "../src/segment/ck-install.js";
import { InstallError, install, installStatus, planInstall, removeRuntime, rootLayout, startInstall, cancelInstall } from "../src/segment/install.js";
import { waitFor } from "./support/fake-seg-machine.js";
import { CODE_URL, CK_PLATFORM, GPU_UUID_A, RTX_20, RTX_6GB, RTX_8GB, RTX_SMALL, ckMachine, sha256, testManifest, writeLock, CONTENT, type CkMachineOptions } from "./support/fake-ck-install-machine.js";

let tmp: string;
let home: string;
let root: string;
let lockDir: string;
let helper: string;
const manifest = testManifest();
// SAM's real lock folder: its install reads its lock file
const SAM_LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");

beforeEach(() => {
  resetActivityForTests();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ck-install-"));
  home = path.join(tmp, "home");
  root = path.join(tmp, "data", "seg");
  lockDir = path.join(tmp, "locks");
  helper = path.join(lockDir, "chroma_key.py");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.dirname(root), { recursive: true });
  writeLock(lockDir);
  fs.writeFileSync(helper, "# fake helper\n");
});
afterEach(() => {
  resetActivityForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setup(o: CkMachineOptions = {}) {
  const m = ckMachine(home, o);
  const opts: CkInstallOptions = { deps: m.deps, helper, lockDir, manifest, licenseAccepted: true, timeouts: { killGraceMs: 50 } };
  return { m, opts };
}
const ck = () => ckLayout(root, CK_PLATFORM, helper);
const uvDownloads = (m: ReturnType<typeof setup>["m"]) => m.base.downloads;

describe("the pins", () => {
  const pending = ckPendingPins(CK_MANIFEST);
  // Agent P's pins are in: this lists any that are not. A new pin left as a placeholder shows up here.
  (pending.length ? it.todo : it)(`every pin is set${pending.length ? `: ${pending.join(", ")}` : ""}`, () => {
    expect(ckPendingPins(CK_MANIFEST)).toEqual([]);
  });
  it("lists the weights where the layout puts them, and four licences with CorridorKey first", () => {
    expect(CK_FILES.length).toBeGreaterThan(30);
    expect(CK_FILES.map((f) => f.dest)).toEqual(expect.arrayContaining(["corridorkey/corridorkey_v2.safetensors", "moge/model.pt", "rvm/pretrain_rvm_small16_256_204031069.npz"]));
    expect(CK_FILES.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && f.bytes > 0 && f.url.startsWith("https://"))).toBe(true);
    expect(CK_LICENSES.map((l) => l.name)[0]).toMatch(/Corridor Key/);
    expect(CK_LICENSES).toHaveLength(4);
  });
});

describe("plan refusals (nothing is written)", () => {
  async function refused(o: CkMachineOptions, extra: Partial<CkInstallOptions> = {}, prep?: () => void) {
    const { opts } = setup(o);
    prep?.();
    const plan = await planCkInstall(root, { ...opts, ...extra });
    expect(plan.ok).toBe(false);
    return plan.refusal as { code: string; message: string };
  }

  it("a Mac has no NVIDIA GPU", async () => {
    const r = await refused({ platform: "darwin", gpu: null });
    expect(r.code).toBe("unsupported_platform");
    expect(r.message).toMatch(/Macs/);
    expect(fs.existsSync(root)).toBe(false);
  });
  it("no NVIDIA GPU", async () => expect((await refused({ gpu: null })).code).toBe("no_gpu"));
  it("a GPU older than compute capability 8.0", async () => {
    const r = await refused({ gpu: RTX_20 });
    expect(r.code).toBe("gpu_too_old");
    expect(r.message).toMatch(/RTX 3\d-series|RTX 30-series/);
  });
  it("a GPU with under 8000 MiB (3 GB)", async () => expect((await refused({ gpu: RTX_SMALL })).code).toBe("gpu_too_small"));
  it("a 6 GB GPU (over upstream's 4 GB, under the 8 GB floor), with a message that says 8 GB", async () => {
    const r = await refused({ gpu: RTX_6GB });
    expect(r.code).toBe("gpu_too_small");
    expect(r.message).toMatch(/at least 8 GB/);
  });
  it("not an 8 GB GPU (8192 MiB): it is offered", async () => {
    const { opts } = setup({ gpu: RTX_8GB });
    const plan = await planCkInstall(root, opts);
    expect((plan as { refusal?: { code: string } }).refusal?.code).not.toBe("gpu_too_small");
  });
  it("a fleet instance", async () => {
    const { opts } = setup();
    const env = { ...(opts.deps?.env ?? {}), CHROMA_AE_MCP_INSTANCE: "7", CHROMA_AE_MCP_PORT: "7" };
    const plan = await planCkInstall(root, { ...opts, deps: { ...opts.deps, env } });
    expect(plan.refusal?.code).toBe("fleet_instance");
  });
  it("too little disk", async () => {
    const r = await refused({ freeBytes: 2e9 });
    expect(r.code).toBe("disk_space");
    expect(r.message).toMatch(/free/);
  });
  it.skipIf(CK_PLATFORM !== "win32")("a folder too deep for Windows paths with long paths off", async () => {
    const deep = path.join(tmp, "x".repeat(60), "y".repeat(60));
    const { opts } = setup({ longPaths: false });
    const plan = await planCkInstall(deep, opts);
    expect(plan.refusal?.code).toBe("long_paths");
  });
  it("a folder that is not ours: unknown files, and known entries without the marker", async () => {
    let r = await refused({}, {}, () => (fs.mkdirSync(root, { recursive: true }), fs.writeFileSync(path.join(root, "holiday.jpg"), "x")));
    expect(r.code).toBe("root_not_empty");
    fs.rmSync(root, { recursive: true, force: true });
    r = await refused({}, {}, () => (fs.mkdirSync(path.join(root, "cache"), { recursive: true })));
    expect(r.code).toBe("root_not_ours");
    expect(fs.existsSync(path.join(root, ".chroma-seg"))).toBe(false);
  });
  it("the licence not accepted", async () => {
    const r = await refused({}, { licenseAccepted: false });
    expect(r.code).toBe("license_not_accepted");
  });
  it("pins not set", async () => {
    const bad = { ...manifest, code: { ...manifest.code, sha256: "PIN_TODO" } };
    expect((await refused({}, { manifest: bad })).code).toBe("pins_unset");
  });
  it("the lock file or the helper missing", async () => {
    expect((await refused({}, { lockDir: path.join(tmp, "nowhere") })).code).toBe("lock_missing");
    expect((await refused({}, { helper: path.join(tmp, "none.py") })).code).toBe("helper_missing");
  });
  it("a move running", async () => {
    const r = await refused({}, {}, () => setMoving({ from: root, to: path.join(tmp, "elsewhere") }));
    expect(r.code).toBe("folder_moving");
    const { opts } = setup();
    expect(() => startCkInstall(root, opts)).toThrow(/being moved/);
    expect(rootUses(root)).toEqual([]);
  });
  it("a CorridorKey install or a SAM install already running in the folder", async () => {
    const { m, opts } = setup({ selftest: { hang: true } });
    const job = startCkInstall(root, opts);
    await waitFor(() => m.helperCalls.some((c) => c.cmd === "selftest"));
    expect(runningCkInstall(root, CK_PLATFORM)).not.toBeNull();
    expect(() => startCkInstall(root, opts)).toThrow(InstallError);
    expect((await planCkInstall(root, opts)).refusal?.code).toBe("install_running");
    await cancelCkInstall(root, { platform: CK_PLATFORM });
    await job.promise;

    // SAM's install running in the same folder (its Python step hangs; the uv left by the cancelled install is reused)
    fs.writeFileSync(path.join(lockDir, "chroma_segment.py"), "# fake sam helper\n");
    const sam = ckMachine(home, { override: (base, args) => (base === "uv" && args[0] === "python" ? { hang: true } : undefined) });
    const job2 = startInstall(root, path.join(lockDir, "chroma_segment.py"), { deps: sam.deps, lockDir: SAM_LOCK_DIR, timeouts: { killGraceMs: 50 } });
    await waitFor(() => sam.sys.calls.some((c) => c.base === "uv" && c.args[0] === "python"), 3000).catch(async () => {
      throw new Error(`SAM install did not reach its Python step: ${JSON.stringify(job2.progress())} ${JSON.stringify(await job2.promise)}`);
    });
    expect((await planCkInstall(root, opts)).refusal?.message).toMatch(/SAM install/);
    expect(() => startCkInstall(root, opts)).toThrow(/SAM install/);
    await cancelInstall(root, { platform: CK_PLATFORM });
    await job2.promise;
  });
});

describe("a full install", () => {
  it("runs the steps in order, hash-checks every download and puts each file where the layout says", async () => {
    const { m, opts } = setup({
      onDownload: () => {
        usesDuring.push(rootUses(root, CK_PLATFORM));
      },
    });
    const usesDuring: string[][] = [];
    const out = await installCk(root, { ...opts, acceptedAt: "2026-12-20T10:00:00.000Z" });
    expect(out.error, JSON.stringify(out.error)).toBeUndefined();
    expect(out).toMatchObject({ ok: true, status: "complete", selftest: { ok: true, iou: 0.97 } });

    // programs, in order
    const seq = m.sys.calls.map((c) => `${c.base}${c.base === "uv" || c.base === "python" || c.base === "tar" ? " " + c.args.filter((a) => !a.startsWith("-") || a === "--version" || a === "selftest").slice(0, 2).join(" ") : ""}`);
    const wanted = ["uv --version", "uv python", "uv venv", "uv pip", "tar", "tar", "cache"];
    let at = 0;
    for (const s of seq) if (at < wanted.length && s.includes(wanted[at].split(" ")[1] ?? wanted[at])) at++;
    expect(at).toBe(wanted.length);
    const pip = m.sys.calls.find((c) => c.base === "uv" && c.args[0] === "pip")!;
    expect(pip.args).toEqual(expect.arrayContaining(["--require-hashes", "--no-build", "--strict", "--index-strategy", "unsafe-best-match", "--extra-index-url", "https://download.pytorch.org/whl/cu128"]));
    expect(pip.args[pip.args.indexOf("--python") + 1]).toBe(ck().venvPython);
    expect(pip.args[pip.args.indexOf("-r") + 1]).toBe(path.join(lockDir, path.basename(pip.args[pip.args.indexOf("-r") + 1])));
    const venv = m.sys.calls.find((c) => c.base === "uv" && c.args[0] === "venv")!;
    expect(venv.args[1]).toBe(ck().venv);
    expect(venv.args).toEqual(expect.arrayContaining(["--python", "3.12.16", "--no-project"]));

    // every CorridorKey download has its sha256 and size, goes under the layout, and holds the root's activity
    expect(m.requests.map((r) => r.url).sort()).toEqual([...manifest.files.map((f) => f.url), manifest.code.url, manifest.utils3d.url].sort());
    for (const r of m.requests) {
      expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(r.bytes).toBe(Buffer.byteLength(CONTENT[r.url]));
      expect(r.sha256).toBe(sha256(CONTENT[r.url]));
      expect(r.cancel).toBeDefined();
    }
    for (const f of manifest.files) expect(fs.readFileSync(path.join(ck().models, ...f.dest.split("/")), "utf8")).toBe(CONTENT[f.url]);
    expect(m.requests.filter((r) => r.dest.startsWith(ck().models))).toHaveLength(manifest.files.length);
    expect(usesDuring.length).toBe(m.requests.length);
    expect(usesDuring.every((u) => u.includes("CorridorKey install"))).toBe(true);
    expect(rootUses(root, CK_PLATFORM)).toEqual([]);

    // code, utils3d, no leftovers
    expect(fs.existsSync(path.join(ck().code, "corridorkey", "runtime.py"))).toBe(true);
    expect(fs.existsSync(path.join(ck().lib, "utils3d", "__init__.py"))).toBe(true);
    expect(fs.existsSync(`${ck().code}.partial`)).toBe(false);
    expect(fs.existsSync(`${ck().lib}.partial`)).toBe(false);
    expect(fs.existsSync(rootLayout(root, CK_PLATFORM).tmp)).toBe(false);

    // the self-test: the helper in the ck venv, pinned to the chosen card, offline
    const st = m.helperCalls.find((c) => c.cmd === "selftest")!;
    expect(st.call.cmd).toBe(ck().venvPython);
    expect(st.args).toEqual(["-I", "-u", helper, "selftest", "--ck", ck().dir]);
    expect(st.call.env).toMatchObject({ CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: GPU_UUID_A, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HOME: ck().hf, PYTHONNOUSERSITE: "1" });
    expect(st.call.env.PYTHONPATH).toBeUndefined();
    expect(st.call.env.UV_INDEX_URL).toBeUndefined();
    expect(st.call.env.HF_TOKEN).toBeUndefined();

    // state.json
    const state = (await readCkState(root, CK_PLATFORM))!;
    expect(state).toMatchObject({ schema: 1, status: "complete", phase: "complete", license: { accepted_at: "2026-12-20T10:00:00.000Z" }, code: { commit: manifest.code.commit, sha256: manifest.code.sha256 }, error: null });
    expect(state.gpu?.uuid).toBe(GPU_UUID_A);
    expect(state.lock?.file).toMatch(/^req-ck-/);
    expect(state.lock?.sha256).toBe(sha256(fs.readFileSync(path.join(lockDir, state.lock!.file))));
    expect(state.files).toHaveLength(manifest.files.length);
    expect(state.files[0]).toEqual({ path: manifest.files[0].dest, sha256: manifest.files[0].sha256, bytes: manifest.files[0].bytes });
    expect(state.selftest).toMatchObject({ ok: true, iou: 0.97, seconds: 12.5, vram_peak_gb: 9.1 });
    // SAM's own files were not made
    expect(fs.existsSync(rootLayout(root, CK_PLATFORM).state)).toBe(false);
    expect(fs.existsSync(rootLayout(root, CK_PLATFORM).venv)).toBe(false);
    expect(fs.existsSync(path.join(root, ".chroma-seg"))).toBe(true);
    expect(await ckStatus(root, { deps: m.deps })).toMatchObject({ state: "complete", installed: true, usable: true });
    // SAM sees nothing of its own
    expect((await installStatus(root, null, { deps: m.deps, probe: false })).state).toBe("not_installed");

    // a second install changes nothing
    const calls = m.sys.calls.length;
    const downloaded = m.requests.length;
    expect(await installCk(root, opts)).toMatchObject({ ok: true, already_installed: true });
    // only the preflight's probes (nvidia-smi, free space, registry) ran: no uv, tar or Python, no download
    expect(m.sys.calls.slice(calls).every((c) => ["nvidia-smi", "powershell", "df", "reg"].includes(c.base))).toBe(true);
    expect(m.requests.length).toBe(downloaded);
  });

  it("a failed self-test leaves it installed but not usable, and Install again tests again", async () => {
    const { m, opts } = setup({ selftest: { stdout: [JSON.stringify({ ok: false, error: "cuda_missing", message: "CUDA is not available" })], code: 1 } });
    const out = await installCk(root, opts);
    expect(out).toMatchObject({ ok: true, status: "complete", selftest: { ok: false } });
    expect(out.notes.join(" ")).toMatch(/self-test did not pass/);
    const st = await ckStatus(root, { deps: m.deps });
    expect(st).toMatchObject({ installed: true, usable: false });
    expect(st.selftest?.message).toMatch(/cuda_missing.*CUDA is not available/);
    // the cause is fixed: only the self-test runs again
    const fixed = ckMachine(home, {});
    const before = m.requests.length;
    const again = await installCk(root, { ...opts, deps: fixed.deps });
    expect(again).toMatchObject({ ok: true, selftest: { ok: true } });
    expect(fixed.requests).toHaveLength(0);
    expect(m.requests.length).toBe(before);
    expect(fixed.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip")).toBe(false);
    expect((await ckStatus(root, { deps: fixed.deps })).usable).toBe(true);
  });
});

describe("cancel, failures and re-install", () => {
  it("a cancel kills the running program, leaves state partial, and the next install keeps the verified weights", async () => {
    const { m, opts } = setup({ selftest: { hang: true } });
    const job = startCkInstall(root, opts);
    await waitFor(() => m.helperCalls.some((c) => c.cmd === "selftest"));
    await cancelCkInstall(root, { platform: CK_PLATFORM });
    const out = await job.promise;
    expect(out).toMatchObject({ ok: false, status: "partial", error: { code: "cancelled" } });
    expect(job.progress().state).toBe("cancelled");
    expect(m.sys.kills.length + m.sys.calls.filter((c) => c.base === "taskkill").length).toBeGreaterThan(0);
    const state = (await readCkState(root, CK_PLATFORM))!;
    expect(state).toMatchObject({ status: "partial", phase: "cancelled" });
    expect(rootUses(root, CK_PLATFORM)).toEqual([]);
    expect(await ckStatus(root, { deps: m.deps })).toMatchObject({ state: "partial", installed: false, usable: false });
    for (const f of manifest.files) expect(fs.existsSync(path.join(ck().models, ...f.dest.split("/")))).toBe(true);

    // next install: ck/'s venv and code start clean, the weights are hashed and kept, only the archives download
    const second = setup();
    const again = await installCk(root, second.opts);
    expect(again).toMatchObject({ ok: true, status: "complete" });
    expect(second.m.requests.map((r) => r.url).sort()).toEqual([manifest.code.url, manifest.utils3d.url].sort());
    expect(second.m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "venv")).toBe(true);
  });

  it("a weight file that is changed on disk is downloaded again, a good one is not", async () => {
    const first = setup();
    await installCk(root, first.opts);
    const bad = path.join(ck().models, ...manifest.files[1].dest.split("/"));
    fs.writeFileSync(bad, "tampered");
    const second = setup();
    expect(await installCk(root, { ...second.opts, reinstall: true })).toMatchObject({ ok: true });
    expect(second.m.requests.map((r) => r.url)).toContain(manifest.files[1].url);
    expect(second.m.requests.map((r) => r.url)).not.toContain(manifest.files[0].url);
    expect(fs.readFileSync(bad, "utf8")).toBe(CONTENT[manifest.files[1].url]);
  });

  it("a hash that does not match fails the install in weights, names the error, and downloads nothing after it", async () => {
    const url = manifest.files[2].url;
    const { m, opts } = setup({ failDownload: { [url]: new InstallError("sha_mismatch", `sha256 of ${url} is 00, the manifest says 11: the file was deleted`) } });
    const out = await installCk(root, opts);
    expect(out).toMatchObject({ ok: false, status: "partial", error: { code: "sha_mismatch", step: "weights" } });
    expect(m.requests.map((r) => r.url)).not.toContain(manifest.files[3].url);
    expect(m.helperCalls).toHaveLength(0);
    expect(fs.existsSync(path.join(ck().models, ...manifest.files[2].dest.split("/")))).toBe(false);
    expect((await readCkState(root, CK_PLATFORM))).toMatchObject({ status: "partial", phase: "failed", error: { code: "sha_mismatch" } });
  });

  it("a file that arrives with the wrong size is deleted and refused", async () => {
    const url = manifest.files[0].url;
    const { opts } = setup({ shortDownload: url });
    const out = await installCk(root, opts);
    expect(out).toMatchObject({ ok: false, error: { code: "size_mismatch", step: "weights" } });
    expect(fs.existsSync(path.join(ck().models, ...manifest.files[0].dest.split("/")))).toBe(false);
  });

  it("the licence is refused at the install level too (nothing downloaded)", async () => {
    const { m, opts } = setup();
    const out = await installCk(root, { ...opts, licenseAccepted: false });
    expect(out).toMatchObject({ ok: false, error: { code: "license_not_accepted" } });
    expect(m.requests).toEqual([]);
    expect(m.sys.calls.filter((c) => c.base === "uv")).toEqual([]);
  });
});

describe("the runtime shared with SAM", () => {

  async function installSam(m: ReturnType<typeof setup>["m"]) {
    fs.writeFileSync(path.join(lockDir, "chroma_segment.py"), "# fake sam helper\n");
    const out = await install(root, path.join(lockDir, "chroma_segment.py"), { deps: { ...m.deps, sam3Revision: null }, lockDir: SAM_LOCK_DIR, timeouts: { killGraceMs: 50 } });
    expect(out.ok, JSON.stringify(out.error)).toBe(true);
  }

  it("with SAM installed first, CorridorKey reuses its uv and Python and downloads neither; Remove keeps them", async () => {
    const a = setup();
    await installSam(a.m);
    const uvDownloadsBefore = uvDownloads(a.m).length;
    const uvExe = rootLayout(root, CK_PLATFORM).uvExe;
    fs.writeFileSync(`${uvExe}.marker`, "mine");
    const b = setup();
    // the shared uv is the fake one: its --version answers right, so it is kept
    const out = await installCk(root, { ...b.opts, deps: { ...b.opts.deps, fs: a.m.deps.fs } });
    expect(out.ok, JSON.stringify(out.error)).toBe(true);
    expect(b.m.base.downloads).toEqual([]);
    expect(fs.existsSync(`${uvExe}.marker`)).toBe(true);
    expect(uvDownloads(a.m).length).toBe(uvDownloadsBefore);
    expect(b.m.sys.calls.filter((c) => c.base === "tar").length).toBe(2); // code and utils3d only
    const plan = await planCkInstall(root, { ...b.opts });
    expect(plan.runtime_shared).toBe(true);
    expect(plan.sam_installed).toBe(true);

    fs.mkdirSync(path.join(root, "cache"), { recursive: true });
    const rm = await removeCk(root, { deps: b.m.deps });
    expect(rm).toMatchObject({ ok: true, runtime_removed: false });
    expect(rm.note).toMatch(/SAM is still installed/);
    expect(fs.existsSync(ck().dir)).toBe(false);
    for (const keep of ["uv", "py", "cache", "venv", "state.json", ".chroma-seg"]) expect(fs.existsSync(path.join(root, keep)), keep).toBe(true);
    expect((await installStatus(root, null, { deps: b.m.deps, probe: false })).state).toBe("complete");
  });

  it("with CorridorKey first, SAM's install and Remove keep uv, Python, the cache and ck/", async () => {
    const a = setup();
    await installCk(root, a.opts);
    const layout = rootLayout(root, CK_PLATFORM);
    fs.writeFileSync(path.join(layout.uvDir, "marker"), "mine");
    fs.mkdirSync(path.join(layout.cacheDir, "c"), { recursive: true });
    expect((await installStatus(root, null, { deps: a.m.deps, probe: false })).state).toBe("not_installed");

    const sam = setup();
    await installSam(sam.m);
    // SAM's clean start did not delete the shared uv and py (its marker file survives), and nothing of uv was downloaded
    expect(fs.existsSync(path.join(layout.uvDir, "marker"))).toBe(true);
    expect(sam.m.base.downloads).toEqual([]);
    expect(fs.existsSync(ck().venvPython)).toBe(true);

    const out = await removeRuntime(root, { deps: sam.m.deps });
    expect(out.ok).toBe(true);
    expect(out.note).toMatch(/CorridorKey is installed/);
    for (const keep of ["uv", "py", "cache", "ck", ".chroma-seg", "logs"]) expect(fs.existsSync(path.join(root, keep)), keep).toBe(true);
    for (const gone of ["venv", "state.json", "hf"]) expect(fs.existsSync(path.join(root, gone)), gone).toBe(false);
    expect(out.root_removed).toBe(false);
    expect((await ckStatus(root, { deps: sam.m.deps })).usable).toBe(true);
    // scope managed keeps them too
    const managed = await removeRuntime(root, { scope: "managed", deps: sam.m.deps });
    expect(managed.ok).toBe(true);
    for (const keep of ["uv", "py", "cache", "ck"]) expect(fs.existsSync(path.join(root, keep)), keep).toBe(true);
  });

  it("SAM's install, plan and Remove refuse while CorridorKey's install runs", async () => {
    const { m, opts } = setup({ selftest: { hang: true } });
    const job = startCkInstall(root, opts);
    await waitFor(() => m.helperCalls.some((c) => c.cmd === "selftest"));
    const sam = ckMachine(home);
    expect(() => startInstall(root, helper, { deps: sam.deps, lockDir })).toThrow(/CorridorKey install/);
    expect((await planInstall(root, helper, { deps: sam.deps, lockDir })).refusal).toMatchObject({ code: "install_running" });
    expect(await removeRuntime(root, { deps: sam.deps })).toMatchObject({ ok: false, error: { code: "install_running" } });
    expect(await removeCk(root, { deps: m.deps })).toMatchObject({ ok: false, error: { code: "install_running" } });
    await cancelCkInstall(root, { platform: CK_PLATFORM });
    await job.promise;
  });
});

describe("remove", () => {
  it("without SAM, CorridorKey's Remove takes the shared runtime too, the marker last, and the folder", async () => {
    const { m, opts } = setup();
    await installCk(root, opts);
    expect(fs.existsSync(path.join(root, "uv"))).toBe(true);
    const out = await removeCk(root, { deps: m.deps });
    expect(out).toMatchObject({ ok: true, runtime_removed: true });
    expect(out.removed).toContain("ck");
    expect(out.removed[out.removed.length - 1]).toBe(".chroma-seg");
    expect(fs.existsSync(root)).toBe(false);
  });

  it("keeps a file that is not the installer's, and refuses a folder that is not ours", async () => {
    const { m, opts } = setup();
    await installCk(root, opts);
    fs.writeFileSync(path.join(root, "mine.txt"), "x");
    const out = await removeCk(root, { deps: m.deps });
    expect(out.ok).toBe(true);
    expect(fs.existsSync(path.join(root, "mine.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "ck"))).toBe(false);

    const stranger = path.join(tmp, "stranger");
    fs.mkdirSync(path.join(stranger, "ck"), { recursive: true });
    expect(await removeCk(stranger, { deps: m.deps })).toMatchObject({ ok: false, error: { code: "root_not_ours" } });
    expect(fs.existsSync(path.join(stranger, "ck"))).toBe(true);
  });

  it("is refused while an ae_key job or a move is on", async () => {
    const { m, opts } = setup();
    await installCk(root, opts);
    const { beginRootUse } = await import("../src/segment/activity.js");
    const done = beginRootUse(root, "ae_key job key_1", CK_PLATFORM);
    expect(await removeCk(root, { deps: m.deps })).toMatchObject({ ok: false, error: { code: "in_use" } });
    done();
    setMoving({ from: root, to: path.join(tmp, "z") });
    expect(await removeCk(root, { deps: m.deps })).toMatchObject({ ok: false, error: { code: "folder_moving" } });
    expect(fs.existsSync(ck().dir)).toBe(true);
  });
});
