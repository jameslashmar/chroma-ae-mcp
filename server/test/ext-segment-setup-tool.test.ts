import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeRuntime, runningInstall } from "../src/segment/install.js";
import { managedPython } from "../src/segment/paths.js";
import { shutdownSegment } from "../src/segment/worker.js";
import { SettingsStore } from "../src/settings.js";
import { annotationsFor } from "../src/tool-annotations.js";
import { groupOf, SEARCH_HINTS, TOOL_GROUPS } from "../src/toolsets.js";
import type { ToolContext } from "../src/tools/common.js";
import { AeSegmentSetupSchema, createSegmentSetupTools, defaultInstallModels, type SegmentSetupOptions, type SetupWorkerLike } from "../src/tools/ext/segment-setup.js";
import { ALL_TOOLS } from "../src/tools/registry.js";
import { isWriteTool } from "../src/write-tools.js";
import { fakeMachine, waitFor, type MachineOptions } from "./support/fake-seg-machine.js";

const LOCK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "panel", "tools", "segment");
const HOST = process.platform;
// large on every device, the model ae_segment runs
const DEFAULT_MODEL = "large";

type Out = Record<string, any>;

let tmp: string;
let home: string;
let dataDir: string;
let root: string;
let helper: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-seg-setup-"));
  home = path.join(tmp, "home");
  dataDir = path.join(tmp, "data");
  root = path.join(dataDir, "seg");
  fs.mkdirSync(home);
  fs.mkdirSync(dataDir);
  fs.mkdirSync(path.join(tmp, "helper"));
  helper = path.join(tmp, "helper", "chroma_segment.py");
  fs.writeFileSync(helper, "# fake helper\n");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A running helper, as the tool sees it. */
class FakeHelper implements SetupWorkerLike {
  stops = 0;
  invalidated = 0;
  constructor(readonly root: string, public busy = false, private readonly log: string[] = []) {}
  async stop(): Promise<void> {
    this.stops++;
    this.log.push("stop");
  }
  invalidate(): void {
    this.invalidated++;
  }
}

function setup(o: MachineOptions & { tool?: Partial<SegmentSetupOptions>; helpers?: FakeHelper[]; allow?: boolean } = {}) {
  const m = fakeMachine(home, o);
  const hooks: Array<() => void> = [];
  const helpers = o.helpers ?? [];
  const [tool] = createSegmentSetupTools({
    installDeps: m.deps,
    helper,
    lockDir: LOCK_DIR,
    timeouts: { killGraceMs: 50 },
    workers: () => helpers,
    onShutdown: (fn) => {
      hooks.push(fn);
      return () => undefined;
    },
    ...(o.tool ?? {}),
  });
  const settings = new SettingsStore(path.join(dataDir, "settings.json"));
  // The person's switch (the panel's "Allow segmentation install"): on here, so the tests reach the install itself.
  if (o.allow !== false) settings.setSegmentAllowInstall(true);
  const ctx = { dataDir, settings, bridge: {}, queue: {}, quarantine: {} } as unknown as ToolContext;
  const call = async (args: Record<string, unknown>): Promise<Out> => (await tool.handler(AeSegmentSetupSchema.parse(args), ctx)) as Out;
  return { m, tool, ctx, settings, call, hooks, helpers };
}

/** A pip that waits until released: the install sits in its packages step. */
function gatedPip() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  return { release, pip: { effect: () => gate, stderr: ["Resolved 45 packages in 559ms", "Downloading torch (2.6GiB)", " Downloaded torch", "Prepared 45 packages in 46.28s", "Installed 45 packages in 4.37s"] } };
}

const probes = (calls: Array<{ base: string }>) => calls.filter((c) => ["nvidia-smi", "powershell", "df", "reg"].includes(c.base));

describe("ae_segment_setup status", () => {
  it("not installed: what an install would download here, how much and where, and how to ask; writes nothing", async () => {
    const s = setup();
    const out = await s.call({});
    expect(out).toMatchObject({ ok: true, action: "status", state: "not_installed", installed: false, supported: true, folder: root });
    expect(out.ae_segment).toMatchObject({ ready: false });
    expect(out.python).toMatchObject({ source: null, exists: false });
    expect(out.install).toMatchObject({ can_install: true, folder: root, models: [DEFAULT_MODEL] });
    expect(out.install.summary).toMatch(/^Downloads about \d+\.\d GB .* and uses about \d+\.\d GB in /);
    expect(out.install.summary).toContain(root);
    expect(out.install.download_gb).toBeGreaterThan(0.1);
    expect(out.install.parts_mb.weights.download).toBeGreaterThan(100);
    if (HOST !== "darwin") expect(out).toMatchObject({ device: "cuda", gpu: { name: "NVIDIA GeForce RTX 3080 Ti" } });
    expect(out.next[0]).toMatch(/ask the user in the chat \(never in After Effects\)/);
    expect(out.next[0]).toMatch(/user_confirmed: true/);
    expect(out.settings).toMatchObject({ file: path.join(dataDir, "settings.json"), python: null, root: null });
    expect(fs.existsSync(root)).toBe(false);
    expect(s.m.downloads).toEqual([]);
  });

  it("plans the model ae_segment runs: large on every device, or the segment.model setting's size", async () => {
    expect(defaultInstallModels(null)).toEqual(["large"]);
    expect(defaultInstallModels({ model: "tiny" })).toEqual(["tiny"]);
    // a repo id is not something the install fetches: the default size
    expect(defaultInstallModels({ model: "someone/sam2-finetune" })).toEqual(["large"]);
    const cpu = setup({ gpu: null });
    const plain = (await cpu.call({})).install;
    expect(plain).toMatchObject({ models: ["large"] });
    if (HOST !== "darwin") expect(plain).toMatchObject({ device: "cpu" });
    cpu.settings.updateSegment({ model: "base-plus" });
    expect((await cpu.call({})).install).toMatchObject({ models: ["base-plus"] });
    expect((await cpu.call({ action: "install" })).install).toMatchObject({ models: ["base-plus"] });
    expect((await cpu.call({ action: "install", models: ["small"] })).install).toMatchObject({ models: ["small"] });
    expect(cpu.m.downloads).toEqual([]);
  });

  it("probe: false answers from the files only, without running anything", async () => {
    const s = setup();
    const out = await s.call({ probe: false });
    expect(out).toMatchObject({ ok: true, state: "not_installed", install: null, device: null });
    expect(s.m.sys.calls).toEqual([]);
    expect(out.next.join(" ")).toMatch(/probe: false/);
  });

  it("an unsupported machine says why and is not offered the install", async () => {
    const s = setup({ platform: "darwin", arch: "x64", gpu: null });
    const out = await s.call({});
    expect(out).toMatchObject({ ok: true, supported: false, install: null });
    expect(out.reason).toMatch(/Intel Macs are not supported/);
    expect(out.next[0]).toMatch(/Do not offer the install/);
    expect(s.m.downloads).toEqual([]);
  });

  it("respects the segment.root setting", async () => {
    const s = setup();
    const own = path.join(tmp, "elsewhere", "sam");
    s.settings.updateSegment({ root: own });
    const out = await s.call({});
    expect(out.folder).toBe(own);
    expect(out.install.folder).toBe(own);
    expect(out.settings.root).toBe(own);
  });
});

describe("ae_segment_setup install", () => {
  it("refuses while segment.allow_install is off, confirmed or not, with how to turn it on and what it would download", async () => {
    const s = setup({ allow: false });
    for (const args of [{ action: "install" }, { action: "install", user_confirmed: true }, { action: "install", user_confirmed: true, reinstall: true }]) {
      const out = await s.call(args);
      expect(out).toMatchObject({ ok: false, action: "install", state: "refused", error: "install_not_allowed", folder: root });
      expect(out.message).toMatch(/^Nothing was installed: this tool installs only where the person has set segment\.allow_install/);
      // the panel's own button first
      expect(out.message).toContain("settings (gear) menu, SAM, Install");
      expect(out.message).not.toContain("Allow segmentation install");
      expect(out.message).toContain(path.join(dataDir, "settings.json"));
      expect(out.message).toContain('"segment": { "allow_install": true }');
      expect(out.message).toMatch(/Downloads about \d+\.\d GB/);
    }
    expect(s.m.downloads).toEqual([]);
    expect(s.m.sys.calls.filter((c) => c.base === "uv" || c.base === "tar" || c.base === "python")).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
    // status keeps working and says it is off
    const st = await s.call({});
    expect(st.settings.allow_install).toBe(false);
    expect(st.install.can_install).toBe(true);
    expect(st.next[0]).toMatch(/switched off/);
    // a hand edit of the file turns it on: the next call reads it
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ segment: { allow_install: true } }));
    const again = await s.call({ action: "install" });
    expect(again.error).toBe("user_confirmation_required");
  });

  it("remove and the plan do not need the setting", async () => {
    const s = setup({ allow: false });
    expect((await s.call({ action: "remove" })).error).toBe("user_confirmation_required");
    expect((await s.call({ action: "remove", user_confirmed: true })).ok).toBe(true);
  });

  it("no tool can switch it on: the schema has no such argument, and no tool source writes the segment settings", () => {
    expect(Object.keys(AeSegmentSetupSchema.shape)).not.toContain("allow_install");
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "tools");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.ts$/.test(e.name) && /updateSegment|setSegmentAllowInstall/.test(fs.readFileSync(f, "utf8"))) hits.push(f);
      }
    };
    walk(dir);
    expect(hits).toEqual([]);
  });

  it("installs nothing without user_confirmed and gives the summary to ask with", async () => {
    const s = setup();
    const out = await s.call({ action: "install" });
    expect(out).toMatchObject({ ok: false, error: "user_confirmation_required", install: { can_install: true } });
    expect(out.message).toMatch(/^Nothing was installed\. Ask the user in the chat first \(never in After Effects: no dialog, no panel\): Downloads about/);
    expect(s.m.downloads).toEqual([]);
    expect(s.m.sys.calls.filter((c) => c.base === "uv" || c.base === "tar")).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
    // The flag is a literal true: false is not a yes, and not even a valid call.
    await expect(s.call({ action: "install", user_confirmed: false })).rejects.toThrow();
  });

  it("refuses before downloading anything when the preflight says no (disk space, unsupported), confirmed or not", async () => {
    const small = setup({ freeBytes: 1e9 });
    const asked = await small.call({ action: "install" });
    expect(asked).toMatchObject({ ok: false, state: "refused", error: "disk_space", install: { can_install: false, refusal: { code: "disk_space" } } });
    const confirmed = await small.call({ action: "install", user_confirmed: true });
    expect(confirmed).toMatchObject({ ok: false, state: "refused", error: "disk_space", step: "preflight" });
    expect(confirmed.message).toMatch(/Nothing was downloaded or written\.$/);
    expect(small.m.downloads).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);

    const intel = setup({ platform: "darwin", arch: "x64", gpu: null });
    const out = await intel.call({ action: "install", user_confirmed: true });
    expect(out).toMatchObject({ ok: false, state: "refused", error: "unsupported_platform" });
    expect(intel.m.downloads).toEqual([]);
  });

  it("runs as a background job: running with its step and percentage, the same job while it runs, then installed", async () => {
    const gate = gatedPip();
    const ae = new FakeHelper(root);
    const s = setup({ pip: gate.pip, helpers: [ae] });
    const first = await s.call({ action: "install", user_confirmed: true, wait_s: 0 });
    expect(first).toMatchObject({ ok: true, action: "install", state: "running", folder: root });
    const jobId = first.job_id as string;
    expect(jobId).toMatch(/^seg-install-/);
    expect(first.message).toContain(`job_id: "${jobId}"`);
    expect(s.hooks).toHaveLength(1);

    await waitFor(() => s.m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    const mid = await s.call({ action: "install", job_id: jobId, wait_s: 0.1 });
    expect(mid).toMatchObject({ state: "running", progress: { job_id: jobId, step: "packages", step_index: 5, steps_total: 8, state: "running" } });
    expect(mid.progress.percent).toBeGreaterThan(0);
    // Idempotent: install again while it runs gives the same job, confirmed or not, and starts nothing.
    const again = await s.call({ action: "install", wait_s: 0 });
    expect(again).toMatchObject({ state: "running", job_id: jobId, already_running: true });
    const status = await s.call({ probe: false });
    expect(status).toMatchObject({ state: "installing", job: { job_id: jobId, step: "packages" } });
    expect(status.next[0]).toMatch(/An install is running/);

    gate.release();
    const done = await s.call({ action: "install", job_id: jobId, wait_s: 20 });
    expect(done).toMatchObject({ ok: true, state: "installed", job_id: jobId, folder: root, models: [DEFAULT_MODEL], selftest: { ok: true } });
    expect(done.versions).toMatchObject({ python: "3.12.16", transformers: "5.25.0" });
    expect(s.m.downloads).toHaveLength(1);
    // A helper that was running took its probe before the weights were there: it starts again on the next run.
    expect(ae.invalidated).toBe(1);

    const after = await s.call({});
    expect(after).toMatchObject({ state: "complete", installed: true, install: null, python: { source: "managed", path: managedPython(root) } });
    expect(after.ae_segment).toEqual({ ready: true, python: managedPython(root), source: "managed" });
    expect(after.models[DEFAULT_MODEL]).toMatchObject({ present: true });
    expect(after.next[0]).toMatch(/ae_segment runs with .* \(this install\)/);
    // Installing again with nothing missing changes nothing.
    const same = await s.call({ action: "install", user_confirmed: true });
    expect(same).toMatchObject({ ok: true, state: "already_installed" });
    expect(s.m.downloads).toHaveLength(1);
  });

  it("an unknown job_id says so", async () => {
    const s = setup();
    expect(await s.call({ action: "install", job_id: "seg-install-nope" })).toMatchObject({ ok: false, error: "unknown_job" });
  });

  it("notes that the segment.python setting still wins after an install", async () => {
    const s = setup();
    const own = path.join(tmp, "own-python.exe");
    fs.writeFileSync(own, "");
    s.settings.updateSegment({ python: own });
    const out = await s.call({ action: "install", user_confirmed: true, wait_s: 20 });
    expect(out.state).toBe("installed");
    expect(out.notes.join(" ")).toMatch(/segment\.python setting .* is set: ae_segment runs that Python/);
    const st = await s.call({ probe: false });
    expect(st.ae_segment).toEqual({ ready: true, python: own, source: "setting" });
    expect(st.python).toMatchObject({ source: "setting", path: own });
  });
});

describe("ae_segment_setup cancel", () => {
  it("stops a running install; the job reports cancelled and status says the next install starts clean", async () => {
    const s = setup({ pip: { stderr: ["Resolved 45 packages in 559ms"], hang: true } });
    expect(await s.call({ action: "cancel" })).toMatchObject({ ok: true, cancelled: false });
    const first = await s.call({ action: "install", user_confirmed: true, wait_s: 0 });
    await waitFor(() => s.m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    const out = await s.call({ action: "cancel", wait_s: 10 });
    expect(out).toMatchObject({ ok: true, action: "cancel", cancelled: true, job_id: first.job_id, progress: { state: "cancelled" } });
    expect(out.message).toMatch(/next install starts clean/);
    expect(await s.call({ action: "install", job_id: first.job_id })).toMatchObject({ ok: false, state: "cancelled", error: "cancelled" });
    const st = await s.call({ probe: false });
    expect(st).toMatchObject({ state: "partial", installed: false, last_error: { code: "cancelled" } });
    expect(st.next.join(" ")).toMatch(/earlier install did not finish \(cancelled in packages\)/);
  });
});

describe("ae_segment_setup remove", () => {
  async function installed(o: Parameters<typeof setup>[0] = {}) {
    const s = setup(o);
    const out = await s.call({ action: "install", user_confirmed: true, wait_s: 20 });
    expect(out.state).toBe("installed");
    fs.mkdirSync(path.join(root, "jobs", "seg_1"), { recursive: true });
    fs.mkdirSync(path.join(root, "logs"), { recursive: true });
    fs.writeFileSync(path.join(root, "logs", "worker.log"), "x");
    return s;
  }

  it("deletes nothing without user_confirmed", async () => {
    const s = await installed();
    const out = await s.call({ action: "remove" });
    expect(out).toMatchObject({ ok: false, error: "user_confirmation_required", scope: "all", folder: root });
    expect(out.message).toMatch(/^Nothing was deleted/);
    expect(fs.existsSync(managedPython(root))).toBe(true);
  });

  it("stops the helper first, then deletes the whole runtime and the folder", async () => {
    const order: string[] = [];
    const ae = new FakeHelper(root, false, order);
    const other = new FakeHelper(path.join(tmp, "another-root"), false, order);
    const s = await installed({
      helpers: [ae, other],
      tool: {
        installer: {
          removeRuntime: async (r, o) => {
            order.push("remove");
            return removeRuntime(r, o);
          },
        },
      },
    });
    const out = await s.call({ action: "remove", user_confirmed: true });
    expect(out).toMatchObject({ ok: true, action: "remove", scope: "all", folder_removed: true, helpers_stopped: 1 });
    expect(out.removed).toEqual(expect.arrayContaining(["venv", "py", "uv", "hf", "jobs", "logs", ".chroma-seg"]));
    expect(order).toEqual(["stop", "remove"]);
    expect(other.stops).toBe(0);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(dataDir)).toBe(true);
    expect((await s.call({ probe: false })).state).toBe("not_installed");
  });

  it("with the segment.python setting it keeps the weights, the jobs and the logs (scope managed)", async () => {
    const s = await installed();
    s.settings.updateSegment({ python: path.join(tmp, "own-python.exe") });
    const out = await s.call({ action: "remove", user_confirmed: true });
    expect(out).toMatchObject({ ok: true, scope: "managed", folder_removed: false });
    expect(out.removed).toEqual(expect.arrayContaining(["venv", "py", "uv"]));
    expect(out.removed).not.toContain("hf");
    expect(out.kept).toEqual(expect.arrayContaining(["hf", "jobs", "logs", ".chroma-seg"]));
    expect(fs.existsSync(path.join(root, "hf", `fetched-${DEFAULT_MODEL}`))).toBe(true);
    expect(fs.existsSync(path.join(root, "venv"))).toBe(false);
  });

  it("is refused while ae_segment uses the helper, or an install runs, and deletes nothing then", async () => {
    const busy = new FakeHelper(root, true);
    const s = await installed({ helpers: [busy] });
    const out = await s.call({ action: "remove", user_confirmed: true });
    expect(out).toMatchObject({ ok: false, error: "segment_running" });
    expect(busy.stops).toBe(0);
    expect(fs.existsSync(managedPython(root))).toBe(true);

    const hang = setup({ pip: { hang: true } });
    await hang.call({ action: "install", user_confirmed: true, reinstall: true, wait_s: 0 });
    await waitFor(() => hang.m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    expect(await hang.call({ action: "remove", user_confirmed: true })).toMatchObject({ ok: false, error: "install_running" });
    await hang.call({ action: "cancel", wait_s: 10 });
  });

  it("refuses a folder the installer did not make", async () => {
    const s = setup();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "someones-file.txt"), "x");
    const out = await s.call({ action: "remove", user_confirmed: true });
    expect(out).toMatchObject({ ok: false, error: "root_not_ours" });
    expect(fs.existsSync(path.join(root, "someones-file.txt"))).toBe(true);
  });
});

describe("ae_segment_setup at the panel's shutdown", () => {
  it("the hook it adds kills a running install", async () => {
    const s = setup({ pip: { hang: true } });
    const first = await s.call({ action: "install", user_confirmed: true, wait_s: 0 });
    await waitFor(() => s.m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    expect(s.hooks).toHaveLength(1);
    s.hooks[0]();
    const out = await s.call({ action: "install", job_id: first.job_id, wait_s: 10 });
    expect(out).toMatchObject({ ok: false, state: "cancelled" });
    expect(runningInstall(root)?.state).toBe("cancelled");
  });

  it("is wired to the worker's shutdown (shutdownSegment, which the panel's stop and the process exit run)", async () => {
    const m = fakeMachine(home, { pip: { hang: true } });
    const [tool] = createSegmentSetupTools({ installDeps: m.deps, helper, lockDir: LOCK_DIR, timeouts: { killGraceMs: 50 }, workers: () => [] });
    const settings = new SettingsStore(path.join(dataDir, "settings.json"));
    settings.setSegmentAllowInstall(true);
    const ctx = { dataDir, settings } as unknown as ToolContext;
    const first = (await tool.handler(AeSegmentSetupSchema.parse({ action: "install", user_confirmed: true, wait_s: 0 }), ctx)) as Out;
    await waitFor(() => m.sys.calls.some((c) => c.base === "uv" && c.args[0] === "pip"));
    shutdownSegment();
    const out = (await tool.handler(AeSegmentSetupSchema.parse({ action: "install", job_id: first.job_id, wait_s: 10 }), ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "cancelled" });
  });
});

describe("ae_segment_setup registration", () => {
  it("is registered, in tracking_patching beside ae_segment within the group's cap, with search hints", () => {
    expect(ALL_TOOLS.filter((t) => t.name === "ae_segment_setup")).toHaveLength(1);
    expect(groupOf("ae_segment_setup")).toBe("tracking_patching");
    expect(TOOL_GROUPS.tracking_patching.tools.length).toBeLessThanOrEqual(30);
    const tools = TOOL_GROUPS.tracking_patching.tools;
    expect(tools.indexOf("ae_segment_setup")).toBe(tools.indexOf("ae_segment") + 1);
    expect(SEARCH_HINTS.ae_segment_setup).toMatch(/install/);
  });

  it("is open-world and has side effects outside After Effects: not read-only, not additive, not a write tool", () => {
    expect(isWriteTool("ae_segment_setup")).toBe(false);
    // Every hint at its MCP default: readOnly false, destructive true (remove deletes), idempotent false, open world true.
    expect(annotationsFor("ae_segment_setup")).toEqual({});
    expect(annotationsFor("ae_segment")).toEqual({ destructiveHint: false, openWorldHint: false });
  });

  it("asks for consent in its description and schema", () => {
    const def = ALL_TOOLS.find((t) => t.name === "ae_segment_setup")!;
    expect(def.description).toMatch(/ONLY with `user_confirmed: true`, after you asked the user in the chat \(never in After Effects/);
    expect(def.description).toMatch(/`remove`, only with `user_confirmed: true`/);
    expect(AeSegmentSetupSchema.parse({})).toMatchObject({ action: "status", probe: true, wait_s: 45 });
    expect(() => AeSegmentSetupSchema.parse({ action: "install", wait_s: 61 })).toThrow();
    expect(() => AeSegmentSetupSchema.parse({ action: "install", models: ["huge"] })).toThrow();
  });
});
