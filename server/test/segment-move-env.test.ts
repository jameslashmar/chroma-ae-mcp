// samMoveEnv: lock versus freeze, the uv command lines of the offline rebuild, and what verify checks. A fake uv
// records its command lines; no Python, no network.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CancelSignal, type InstallDeps } from "../src/segment/install.js";
import { LOCKS } from "../src/segment/manifest.js";
import { samMoveEnv } from "../src/segment/move.js";
import { fakeSystem, machineFs, parentEnv, systemPaths } from "./support/fake-seg-machine.js";

const platform = process.platform === "darwin" ? "linux" : process.platform;
const spec = platform === "win32" ? LOCKS["win-cu128"] : LOCKS["linux-cu128"];
let tmp: string;
let root: string;
let target: string;
let lockDir: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-moveenv-"));
  root = path.join(tmp, "old");
  target = path.join(tmp, "new");
  lockDir = path.join(tmp, "locks");
  fs.mkdirSync(lockDir);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const exe = platform === "win32" ? "uv.exe" : "uv";
const py = (r: string) => (platform === "win32" ? path.join(r, "venv", "Scripts", "python.exe") : path.join(r, "venv", "bin", "python"));
function put(f: string, t = "x") {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, t);
}
function install(r: string, lockText: string, o: { sha?: string; noCache?: boolean; cachePath?: string } = {}) {
  put(path.join(r, ".chroma-seg"));
  put(py(r));
  put(path.join(r, "uv", exe));
  if (!o.noCache) put(path.join(r, "cache", "a"));
  fs.writeFileSync(path.join(lockDir, spec.file), lockText);
  const sha = o.sha ?? crypto.createHash("sha256").update(lockText).digest("hex");
  put(
    path.join(r, "state.json"),
    JSON.stringify({ schema: 1, status: "complete", device: "cuda", models: { large: {} }, lock: { file: spec.file, sha256: sha }, paths: { python: py(r), uv: path.join(r, "uv", exe), cache: o.cachePath ?? path.join(r, "cache"), hf_home: path.join(r, "hf") } })
  );
}

function machine(freeze: string[] = ["numpy==2.1.0", "torch==2.11.0+cu128"]) {
  const sys = fakeSystem((base, args) => {
    if (base !== "uv") return undefined;
    if (args[0] === "pip" && args[1] === "freeze") return { stdout: freeze };
    if (args[0] === "venv") return { effect: () => put(path.join(args[1], "pyvenv.cfg")) };
    return {};
  });
  const deps: Partial<InstallDeps> = { platform, arch: "x64", env: parentEnv(platform), spawn: sys.spawn, kill: sys.kill, fs: machineFs(systemPaths(platform, true)), homedir: () => tmp };
  return { sys, deps };
}

describe("samMoveEnv", () => {
  it("with the lock unchanged: rebuilds from it with --offline, the same index arguments, hashes required, and UV_CACHE_DIR in the new folder", async () => {
    install(root, "numpy==1 --hash=sha256:aa\n");
    const m = machine();
    const env = samMoveEnv({ lockDir, helper: path.join(lockDir, "h.py"), deps: m.deps });
    expect(env.present(root)).toBe(true);
    const prep = await env.prepare(root);
    expect(prep).toMatchObject({ ok: true, plan: { kind: "lock" } });
    if (!prep.ok) return;
    await env.rebuild(target, prep.plan, { cancel: new CancelSignal(), log: () => undefined });
    const [venv, pip] = m.sys.calls;
    expect(venv.args).toEqual(["venv", `${path.join(target, "venv")}.move`, "--python", "3.12.16", "--no-project", "--offline"]);
    expect(venv.cmd).toBe(path.join(target, "uv", exe));
    expect(pip.args).toEqual([
      "pip", "install", "--offline", "--python", expect.stringContaining("venv.move"), "--require-hashes", "--no-build", "--strict", "-r", path.join(lockDir, spec.file),
      "--index-url", spec.index_url, ...spec.extra_index_urls.flatMap((u) => ["--extra-index-url", u]), "--index-strategy", spec.index_strategy,
    ]);
    for (const c of [venv, pip]) {
      expect(c.env.UV_CACHE_DIR).toBe(path.join(target, "cache"));
      expect(c.env.UV_OFFLINE).toBe("1");
      expect(c.env.UV_PYTHON_INSTALL_DIR).toBe(path.join(target, "py"));
      expect(c.env.UV_PYTHON_DOWNLOADS).toBe("manual");
    }
  });

  it("with a changed lock file: freezes the old environment and installs exactly those versions without dependencies", async () => {
    install(root, "new lock\n", { sha: "0".repeat(64) });
    const m = machine();
    const env = samMoveEnv({ lockDir, helper: path.join(lockDir, "h.py"), deps: m.deps });
    const prep = await env.prepare(root);
    expect(prep).toMatchObject({ ok: true, plan: { kind: "freeze", freeze: ["numpy==2.1.0", "torch==2.11.0+cu128"] } });
    expect(m.sys.calls[0].args).toEqual(["pip", "freeze", "--python", py(root)]);
    expect(m.sys.calls[0].env.UV_OFFLINE).toBe("1");
    if (!prep.ok) return;
    await env.rebuild(target, prep.plan, { cancel: new CancelSignal(), log: () => undefined });
    const pip = m.sys.calls[2];
    expect(pip.args).toContain("--no-deps");
    expect(pip.args).not.toContain("--require-hashes");
    expect(pip.args).toContain("--offline");
    expect(pip.args.slice(-6)).toEqual(["--index-url", spec.index_url, ...spec.extra_index_urls.flatMap((u) => ["--extra-index-url", u]), "--index-strategy", spec.index_strategy].slice(-6));
    const file = pip.args[pip.args.indexOf("-r") + 1];
    expect(fs.readFileSync(file, "utf8")).toBe("numpy==2.1.0\ntorch==2.11.0+cu128\n");
    expect(file.startsWith(path.join(target, "tmp"))).toBe(true);
  });

  it("refuses (nothing moved) when neither works: an empty cache, no lock info, an unknown lock, packages not pinned", async () => {
    install(root, "x\n", { noCache: true });
    const m = machine();
    const env = samMoveEnv({ lockDir, helper: path.join(lockDir, "h.py"), deps: m.deps });
    expect(await env.prepare(root)).toMatchObject({ ok: false, code: "env_not_rebuildable", message: expect.stringMatching(/cache.*empty.*Nothing was moved/) });
    install(root, "x\n", { sha: "1".repeat(64) });
    const bad = machine(["foo @ file:///x"]);
    expect(await samMoveEnv({ lockDir, helper: path.join(lockDir, "h.py"), deps: bad.deps }).prepare(root)).toMatchObject({ ok: false, code: "env_not_rebuildable" });
    const st = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
    st.lock.file = "req-nothing.txt";
    fs.writeFileSync(path.join(root, "state.json"), JSON.stringify(st));
    expect(await env.prepare(root)).toMatchObject({ ok: false, code: "env_not_rebuildable", message: expect.stringMatching(/not one this version knows/) });
  });

  it("with no managed environment (the segment.python setting) there is nothing to rebuild; weights outside the folder stay", async () => {
    install(root, "x\n");
    fs.rmSync(path.join(root, "venv"), { recursive: true });
    const hf = path.join(tmp, "elsewhere-hf");
    fs.mkdirSync(hf);
    const st = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
    st.paths.hf_home = hf;
    fs.writeFileSync(path.join(root, "state.json"), JSON.stringify(st));
    const m = machine();
    const env = samMoveEnv({ lockDir, deps: m.deps });
    const prep = await env.prepare(root);
    expect(prep).toMatchObject({ ok: true, plan: { kind: "none", hfOutside: hf }, notes: [`The weights in ${hf} stay where they are.`] });
    if (prep.ok) await env.rebuild(target, prep.plan, { cancel: new CancelSignal(), log: () => undefined });
    expect(m.sys.calls).toEqual([]);
  });

  it("a cache outside the folder is used where it is", async () => {
    const cache = path.join(tmp, "shared-cache");
    install(root, "x\n", { cachePath: cache });
    put(path.join(cache, "a"));
    const m = machine();
    const env = samMoveEnv({ lockDir, helper: path.join(lockDir, "h.py"), deps: m.deps });
    const prep = await env.prepare(root);
    if (!prep.ok) throw new Error(prep.message);
    await env.rebuild(target, prep.plan, { cancel: new CancelSignal(), log: () => undefined });
    expect(m.sys.calls[0].env.UV_CACHE_DIR).toBe(cache);
  });

  it("verify: starts the helper at the new place, checks the weights and the device, and hashes the weights only after a copy", async () => {
    install(target, "x\n");
    const hashed: boolean[] = [];
    const m = machine();
    const deps = { ...m.deps, checkModel: async (_h: string, name: never, hash: boolean) => (hashed.push(hash), { model: name, present: true, ok: true, problems: [] }) };
    const stopped: string[] = [];
    const worker = (ping: Record<string, unknown>) => () => ({ start: async () => ping as never, stop: async () => void stopped.push("stop") });
    const good = { ok: true, device: "cuda", models: { large: true } };
    const mk = (ping: Record<string, unknown>) => samMoveEnv({ lockDir, helper: path.join(lockDir, "h.py"), deps, worker: worker(ping), pickGpu: async () => null });
    expect(await mk(good).verify(target, { copied: false, cancel: new CancelSignal() })).toEqual({ ok: true, message: "ok" });
    expect(await mk(good).verify(target, { copied: true, cancel: new CancelSignal() })).toMatchObject({ ok: true });
    expect(hashed).toEqual([false, true]);
    expect(await mk({ ok: true, device: "cpu", models: { large: true } }).verify(target, { copied: false, cancel: new CancelSignal() })).toMatchObject({ ok: false, message: expect.stringMatching(/runs on cpu but the install was for CUDA/) });
    expect(await mk({ ok: true, device: "cuda", models: { large: false } }).verify(target, { copied: false, cancel: new CancelSignal() })).toMatchObject({ ok: false, message: expect.stringMatching(/does not find the large weights/) });
    expect(stopped.length).toBe(4);
  });
});
