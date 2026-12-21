// CorridorKey's part of moving the AI models folder: rebuild its venv offline from the moved cache, and check it.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetActivityForTests } from "../src/segment/activity.js";
import { ckLayout } from "../src/segment/ck-manifest.js";
import { installCk } from "../src/segment/ck-install.js";
import { ckMoveEnv } from "../src/segment/ck-move-env.js";
import { CancelSignal } from "../src/segment/install.js";
import { CK_PLATFORM, ckMachine, testManifest, writeLock, type CkMachineOptions } from "./support/fake-ck-install-machine.js";

let tmp: string;
let home: string;
let root: string;
let lockDir: string;
let helper: string;

beforeEach(() => {
  resetActivityForTests();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ck-move-"));
  home = path.join(tmp, "home");
  root = path.join(tmp, "seg");
  lockDir = path.join(tmp, "locks");
  helper = path.join(lockDir, "chroma_key.py");
  fs.mkdirSync(home, { recursive: true });
  writeLock(lockDir);
  fs.writeFileSync(helper, "# fake helper\n");
});
afterEach(() => {
  resetActivityForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function installed(o: CkMachineOptions = {}) {
  const m = ckMachine(home, o);
  const out = await installCk(root, { deps: m.deps, helper, lockDir, manifest: testManifest(), licenseAccepted: true, timeouts: { killGraceMs: 50 } });
  expect(out.ok, JSON.stringify(out.error)).toBe(true);
  return m;
}
const ctx = () => ({ cancel: new CancelSignal(), log: (_s: string) => undefined });

describe("ckMoveEnv", () => {
  it("is present only when the venv's Python is", async () => {
    const m = await installed();
    const env = ckMoveEnv({ lockDir, helper, deps: m.deps });
    expect(env).toMatchObject({ name: "CorridorKey", venv: ["ck", "venv"] });
    expect(env.present(root)).toBe(true);
    expect(env.present(path.join(tmp, "nowhere"))).toBe(false);
  });

  it("plans a rebuild from the lock when its hash is the install's, and rebuilds offline with the same index options", async () => {
    const m = await installed();
    const env = ckMoveEnv({ lockDir, helper, deps: m.deps });
    const prep = await env.prepare(root);
    expect(prep).toMatchObject({ ok: true, plan: { kind: "lock" } });
    const before = m.sys.calls.length;
    await env.rebuild(root, (prep as { plan: unknown }).plan, ctx());
    const calls = m.sys.calls.slice(before).filter((c) => c.base === "uv");
    const venv = calls.find((c) => c.args[0] === "venv")!;
    expect(venv.args).toEqual(expect.arrayContaining(["--offline", "--python", "3.12.16"]));
    expect(venv.args[1]).toBe(`${ckLayout(root, CK_PLATFORM).venv}.move`);
    const pip = calls.find((c) => c.args[0] === "pip")!;
    expect(pip.args).toEqual(expect.arrayContaining(["--offline", "--require-hashes", "--no-build", "--strict", "--index-strategy", "unsafe-best-match", "--extra-index-url", "https://download.pytorch.org/whl/cu128"]));
    expect(pip.env.UV_OFFLINE).toBe("1");
    expect(pip.env.UV_CACHE_DIR).toBe(path.join(root, "cache"));
    expect(pip.env.UV_PYTHON_INSTALL_DIR).toBe(path.join(root, "py"));
  });

  it("falls back to the old venv's own pinned versions when the lock changed, and refuses when neither works", async () => {
    const m = await installed();
    fs.appendFileSync(path.join(lockDir, fs.readdirSync(lockDir).find((f) => f.startsWith("req-ck-"))!), "# changed\n");
    const env = ckMoveEnv({ lockDir, helper, deps: m.deps });
    const prep = await env.prepare(root);
    expect(prep).toMatchObject({ ok: true, plan: { kind: "freeze", freeze: "torch==2.11.0+cu128\nnumpy==1.26.4\n" } });
    const before = m.sys.calls.length;
    await env.rebuild(root, (prep as { plan: unknown }).plan, ctx());
    const pip = m.sys.calls.slice(before).find((c) => c.base === "uv" && c.args[0] === "pip")!;
    expect(pip.args).toEqual(expect.arrayContaining(["--offline", "--no-deps"]));
    expect(pip.args).not.toContain("--require-hashes");

    const dead = await installed({ freeze: [] });
    fs.appendFileSync(path.join(lockDir, fs.readdirSync(lockDir).find((f) => f.startsWith("req-ck-"))!), "# changed again\n");
    expect(await ckMoveEnv({ lockDir, helper, deps: dead.deps }).prepare(root)).toMatchObject({ ok: false, code: "ck_not_rebuildable" });
  });

  it("refuses an unfinished install", async () => {
    const m = ckMachine(home);
    fs.mkdirSync(path.join(root, "ck"), { recursive: true });
    fs.writeFileSync(ckLayout(root, CK_PLATFORM).state, JSON.stringify({ schema: 1, status: "partial" }));
    expect(await ckMoveEnv({ lockDir, helper, deps: m.deps }).prepare(root)).toMatchObject({ ok: false, code: "ck_unfinished" });
  });

  it("verifies with the helper's probe, and after a copy hashes every model file", async () => {
    const m = await installed();
    const env = ckMoveEnv({ lockDir, helper, deps: m.deps });
    expect(await env.verify(root, { copied: false, cancel: new CancelSignal() })).toMatchObject({ ok: true });
    const probe = m.helperCalls.filter((c) => c.cmd === "probe");
    expect(probe).toHaveLength(1);
    expect(probe[0].args).toEqual(["-I", "-u", helper, "probe", "--ck", ckLayout(root, CK_PLATFORM).dir]);
    expect(await env.verify(root, { copied: true, cancel: new CancelSignal() })).toMatchObject({ ok: true, message: expect.stringMatching(/hashes/) });
    const file = path.join(ckLayout(root, CK_PLATFORM).models, "moge", "model.pt");
    fs.writeFileSync(file, "moge");
    expect(await env.verify(root, { copied: true, cancel: new CancelSignal() })).toMatchObject({ ok: true });
    fs.writeFileSync(file, "MOGE");
    expect(await env.verify(root, { copied: true, cancel: new CancelSignal() })).toMatchObject({ ok: false, message: expect.stringMatching(/moge\/model\.pt.*sha256/) });
    expect(await env.verify(root, { copied: false, cancel: new CancelSignal() })).toMatchObject({ ok: true });
  });

  it("fails the check when the helper does not start or reports missing weights", async () => {
    const m = await installed();
    const bad = ckMachine(home, { probeAnswer: { weights_ok: false } });
    expect(await ckMoveEnv({ lockDir, helper, deps: bad.deps }).verify(root, { copied: false, cancel: new CancelSignal() })).toMatchObject({ ok: false, message: expect.stringMatching(/missing/) });
    const broken = ckMachine(home, { override: (base, args) => (base === "python" && args.includes("probe") ? { stdout: [JSON.stringify({ ok: false, error: "import_failed", message: "No module named torch" })], code: 1 } : undefined) });
    expect(await ckMoveEnv({ lockDir, helper, deps: broken.deps }).verify(root, { copied: false, cancel: new CancelSignal() })).toMatchObject({ ok: false, message: expect.stringMatching(/No module named torch/) });
    expect(m).toBeDefined();
  });
});
