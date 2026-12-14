/**
 * Fleet instances: several hidden After Effects on one machine share one data folder. Files about one
 * running After Effects (owner.json, log, quarantine, session state, render job records) go in
 * <data>/instances/<id>/; the asset_watch setting stays out of the shared settings.json; segmentation jobs
 * and the worker log get their own names and the runtime cannot be installed or removed. With no
 * CHROMA_AE_MCP_INSTANCE (a person's own After Effects) everything is exactly as before.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HEADLESS_ENV, HEADLESS_NOTE, INSTANCE_ENV, INSTANCES_DIR, PORT_ENV, instanceId, isHeadless, runtimeDataDir } from "../src/instance.js";
import { createPanelMcp } from "../src/panel-entry.js";
import { defaultDataDir } from "../src/quarantine.js";
import { jobDir, jobsDir, pruneJobs, workerLogPath } from "../src/segment/paths.js";
import { seqscanDeps } from "../src/seqscan.js";
import { SettingsStore } from "../src/settings.js";
import type { ToolContext } from "../src/tools/common.js";
import { defaultAerenderJobsFilePath, defaultRendersDir } from "../src/tools/ext/aerender.js";
import { AssetWatcher } from "../src/tools/ext/assets.js";
import { jobsFileFor } from "../src/tools/ext/rqrender.js";
import { createSegmentSetupTools } from "../src/tools/ext/segment-setup.js";
import { getSessionTracker } from "../src/tools/ext/session.js";

const repoRoot = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const common = require(path.join(repoRoot, "panel", "client", "common.js")) as Record<string, any>;

/** Makes this process a fleet instance: the fleet sets the instance id and the service port to the same value. */
function asInstance(id: string): void {
  process.env[INSTANCE_ENV] = id;
  process.env[PORT_ENV] = id;
}

let tmp: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fleet-state-"));
  for (const k of [INSTANCE_ENV, HEADLESS_ENV, PORT_ENV, "LOCALAPPDATA", "HOME"]) saved[k] = process.env[k];
  delete process.env[INSTANCE_ENV];
  delete process.env[HEADLESS_ENV];
  delete process.env[PORT_ENV];
  // Keep the tests out of the real data folder: defaultDataDir() follows LOCALAPPDATA on Windows and the
  // home folder on macOS and Linux (os.homedir() reads HOME there).
  process.env.LOCALAPPDATA = tmp;
  process.env.HOME = tmp;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("instance.ts", () => {
  it("accepts only 1 to 5 digits that equal CHROMA_AE_MCP_PORT", () => {
    const e = (id: string, port: string | undefined = id) => ({ [INSTANCE_ENV]: id, [PORT_ENV]: port });
    expect(instanceId({})).toBeNull();
    expect(instanceId(e(" 7801 ", "7801"))).toBe("7801");
    expect(instanceId(e("7801", " 7801 "))).toBe("7801");
    expect(instanceId(e("7"))).toBe("7");
    expect(instanceId(e("12345"))).toBe("12345");
    // not digits
    for (const bad of ["a_b-C", "../x", "a b", "x".repeat(40), "", "78a1", "7.1", "-7", "٣٤"]) {
      expect(instanceId(e(bad)), JSON.stringify(bad)).toBeNull();
    }
    // too long
    expect(instanceId(e("123456"))).toBeNull();
    // a port that is missing, empty or different
    expect(instanceId({ [INSTANCE_ENV]: "7801" })).toBeNull();
    expect(instanceId(e("7801", ""))).toBeNull();
    expect(instanceId(e("7801", "7802"))).toBeNull();
    expect(instanceId({ [PORT_ENV]: "7801" })).toBeNull();
  });

  it("isHeadless needs HEADLESS=1 and a valid instance", () => {
    const inst = { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7801" };
    expect(isHeadless({})).toBe(false);
    expect(isHeadless({ ...inst, [HEADLESS_ENV]: "0" })).toBe(false);
    expect(isHeadless({ ...inst })).toBe(false);
    expect(isHeadless({ ...inst, [HEADLESS_ENV]: " 1 " })).toBe(true);
    // a leaked HEADLESS alone, or with an instance that does not match the port, changes nothing
    expect(isHeadless({ [HEADLESS_ENV]: "1" })).toBe(false);
    expect(isHeadless({ [HEADLESS_ENV]: "1", [INSTANCE_ENV]: "7801" })).toBe(false);
    expect(isHeadless({ [HEADLESS_ENV]: "1", [INSTANCE_ENV]: "7801", [PORT_ENV]: "7802" })).toBe(false);
    expect(isHeadless({ [HEADLESS_ENV]: "1", [INSTANCE_ENV]: "a", [PORT_ENV]: "a" })).toBe(false);
    expect(HEADLESS_NOTE).toMatch(/hidden instance/);
  });

  it("runtimeDataDir is the data folder, or instances/<id> under it", () => {
    expect(runtimeDataDir("/d", {})).toBe("/d");
    expect(runtimeDataDir("/d", { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7801" })).toBe(path.join("/d", INSTANCES_DIR, "7801"));
    expect(runtimeDataDir("/d", { [INSTANCE_ENV]: "../x", [PORT_ENV]: "../x" })).toBe("/d");
    expect(runtimeDataDir("/d", { [INSTANCE_ENV]: "7801" })).toBe("/d");
    expect(runtimeDataDir("/d", { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7802" })).toBe("/d");
    asInstance("9");
    expect(runtimeDataDir("/d")).toBe(path.join("/d", "instances", "9"));
  });
});

describe("panel/client/common.js getPaths and buildInstanceInfo", () => {
  it("without an instance returns exactly the old paths", () => {
    const s = path.join(os.tmpdir(), "state-x");
    const p = common.getPaths(s, {});
    expect(p).toEqual({
      stateDir: s,
      runtimeDir: s,
      instanceId: null,
      framesDir: path.join(s, "frames"),
      tokenPath: path.join(s, "token"),
      configPath: path.join(s, "config.json"),
      ownerPath: path.join(s, "owner.json"),
      logPath: path.join(s, "service.log"),
      rotatedLogPath: path.join(s, "service.log.1"),
    });
    expect(common.getPaths(s)).toEqual(p);
  });

  it("an instance moves owner.json and the logs, and nothing else", () => {
    const s = path.join(os.tmpdir(), "state-y");
    const p = common.getPaths(s, { CHROMA_AE_MCP_INSTANCE: "7801", CHROMA_AE_MCP_PORT: "7801" });
    const r = path.join(s, "instances", "7801");
    expect(p.instanceId).toBe("7801");
    expect(p.runtimeDir).toBe(r);
    expect(p.ownerPath).toBe(path.join(r, "owner.json"));
    expect(p.logPath).toBe(path.join(r, "service.log"));
    expect(p.rotatedLogPath).toBe(path.join(r, "service.log.1"));
    expect(p.tokenPath).toBe(path.join(s, "token"));
    expect(p.configPath).toBe(path.join(s, "config.json"));
    expect(p.framesDir).toBe(path.join(s, "frames"));
    expect(p.stateDir).toBe(s);
  });

  it("ignores a non-digit, too long, or port-less id", () => {
    const s = path.join(os.tmpdir(), "state-z");
    const envs: Array<Record<string, string>> = [
      { CHROMA_AE_MCP_INSTANCE: "../x", CHROMA_AE_MCP_PORT: "../x" },
      { CHROMA_AE_MCP_INSTANCE: "a b", CHROMA_AE_MCP_PORT: "a b" },
      { CHROMA_AE_MCP_INSTANCE: "a_b-C", CHROMA_AE_MCP_PORT: "a_b-C" },
      { CHROMA_AE_MCP_INSTANCE: "123456", CHROMA_AE_MCP_PORT: "123456" },
      { CHROMA_AE_MCP_INSTANCE: "7801" },
      { CHROMA_AE_MCP_INSTANCE: "7801", CHROMA_AE_MCP_PORT: "7802" },
    ];
    for (const env of envs) {
      const p = common.getPaths(s, env);
      expect(p.instanceId).toBeNull();
      expect(p.runtimeDir).toBe(s);
      expect(p.ownerPath).toBe(path.join(s, "owner.json"));
      expect(common.instanceIdFrom(env)).toBeNull();
    }
    expect(common.instanceIdFrom({ CHROMA_AE_MCP_INSTANCE: "12", CHROMA_AE_MCP_PORT: "12" })).toBe("12");
    expect(common.isHeadlessEnv({ CHROMA_AE_MCP_HEADLESS: "1", CHROMA_AE_MCP_INSTANCE: "12", CHROMA_AE_MCP_PORT: "12" })).toBe(true);
    expect(common.isHeadlessEnv({ CHROMA_AE_MCP_HEADLESS: "1" })).toBe(false);
    expect(common.isHeadlessEnv({ CHROMA_AE_MCP_HEADLESS: "1", CHROMA_AE_MCP_INSTANCE: "12" })).toBe(false);
    expect(common.isHeadlessEnv({ CHROMA_AE_MCP_INSTANCE: "12", CHROMA_AE_MCP_PORT: "12" })).toBe(false);
    expect(common.isHeadlessEnv({})).toBe(false);
  });

  it("buildInstanceInfo adds fleet_instance and headless only in an instance", () => {
    const paths = common.getPaths(path.join(tmp, "st"), {});
    const plain = common.buildInstanceInfo({ appVersion: "26.2.1" }, null, 7790, paths);
    expect(Object.keys(plain).sort()).toEqual(
      ["ae_label", "ae_version", "host_name", "host_path", "panel_version", "pid", "port", "started_at", "state_dir"].sort()
    );
    asInstance("7801");
    process.env[HEADLESS_ENV] = "1";
    const fleet = common.buildInstanceInfo({ appVersion: "26.2.1" }, null, 7801, paths);
    expect(fleet.fleet_instance).toBe("7801");
    expect(fleet.headless).toBe(true);
    expect(fleet.port).toBe(7801);
  });

  it("initPrivateStorage creates the instance folder under the state folder", () => {
    const s = path.join(tmp, "state-init");
    const p = common.getPaths(s, { CHROMA_AE_MCP_INSTANCE: "7802", CHROMA_AE_MCP_PORT: "7802" });
    common.initPrivateStorage(p);
    expect(fs.statSync(path.join(s, "instances", "7802")).isDirectory()).toBe(true);
    const q = common.getPaths(path.join(tmp, "state-plain"), {});
    common.initPrivateStorage(q);
    expect(fs.existsSync(path.join(tmp, "state-plain", "instances"))).toBe(false);
  });
});

describe("createPanelMcp runtimeDir", () => {
  const evalScript = async () => ({ ok: true as const, result: {}, durationMs: 1 });

  it("keeps quarantine and session files in the data folder without runtimeDir", () => {
    const dataDir = path.join(tmp, "data");
    const mcp = createPanelMcp({ dataDir, evalScript, watchAssets: false });
    expect(mcp.ctx.quarantine.path).toBe(path.join(dataDir, "quarantine.json"));
    expect(mcp.ctx.runtimeDir).toBeUndefined();
    const t = getSessionTracker()!;
    expect(t.statePath).toBe(path.join(dataDir, "session-state.json"));
    expect(t.inflightPath).toBe(path.join(dataDir, "inflight-ops.json"));
    mcp.stop();
  });

  it("puts them in the runtime folder with it, and leaves settings.json shared", () => {
    const dataDir = path.join(tmp, "data");
    const runtimeDir = path.join(dataDir, "instances", "7801");
    const mcp = createPanelMcp({ dataDir, runtimeDir, evalScript, watchAssets: false });
    expect(mcp.ctx.quarantine.path).toBe(path.join(runtimeDir, "quarantine.json"));
    expect(mcp.ctx.runtimeDir).toBe(runtimeDir);
    expect(mcp.ctx.settings!.path).toBe(path.join(dataDir, "settings.json"));
    const t = getSessionTracker()!;
    expect(t.statePath).toBe(path.join(runtimeDir, "session-state.json"));
    expect(t.inflightPath).toBe(path.join(runtimeDir, "inflight-ops.json"));
    expect(t.rendersJobsFile).toBe(path.join(runtimeDir, "renders", "jobs.json"));
    mcp.stop();
  });

  // Review of #49: a service on another port (ports/<port>/) is no fleet instance, so the default jobs path pointed at
  // the base-port service's file and ae_session_changes listed that After Effects' renders as its own.
  it("hands the session tracker this service's own render jobs file on another port", () => {
    const dataDir = path.join(tmp, "data");
    const runtimeDir = path.join(dataDir, "ports", "7791");
    const mcp = createPanelMcp({ dataDir, runtimeDir, evalScript, watchAssets: false });
    expect(getSessionTracker()!.rendersJobsFile).toBe(path.join(runtimeDir, "renders", "jobs.json"));
    expect(defaultAerenderJobsFilePath()).not.toBe(path.join(runtimeDir, "renders", "jobs.json"));
    mcp.stop();
  });

  // Emre's review of #49: the job registry was made only at the first aerender call, so after a reload mid-render the
  // job an earlier run left did not count on /health (backgroundRenders) until some aerender tool happened to run.
  // seqscanDeps.liveDirs reads the registry without making it, and lists the output folders of its running jobs.
  it("reads this service's job file at start, before any aerender tool is called", () => {
    const dataDir = path.join(tmp, "data");
    const runtimeDir = path.join(dataDir, "ports", "7793");
    const out = path.join(tmp, "renders-out", "shot_[####].png");
    fs.mkdirSync(path.join(runtimeDir, "renders"), { recursive: true });
    const left = { job_id: "job_left", state: "running", phase: "rendering", pid: 999_999, project_path: path.join(tmp, "p.aep"), started_at: new Date().toISOString(), output_path: out };
    fs.writeFileSync(path.join(runtimeDir, "renders", "jobs.json"), JSON.stringify({ jobs: [left] }));
    const mcp = createPanelMcp({ dataDir, runtimeDir, evalScript, watchAssets: false });
    expect(seqscanDeps.liveDirs().map((d) => path.resolve(d))).toEqual([path.resolve(path.dirname(out))]);
    mcp.stop();
  });
});

describe("render job records", () => {
  it("are unchanged without an instance", () => {
    const base = defaultDataDir();
    expect(defaultRendersDir()).toBe(path.join(base, "renders"));
    expect(defaultAerenderJobsFilePath()).toBe(path.join(base, "renders", "jobs.json"));
    const ctx = { dataDir: base } as unknown as ToolContext;
    expect(jobsFileFor(ctx)).toBe(path.join(base, "renders", "rq-render-jobs.json"));
  });

  it("follow the instance folder in an instance", () => {
    asInstance("7801");
    const base = defaultDataDir();
    expect(defaultRendersDir()).toBe(path.join(base, "instances", "7801", "renders"));
    expect(defaultAerenderJobsFilePath()).toBe(path.join(base, "instances", "7801", "renders", "jobs.json"));
    const runtimeDir = path.join(base, "instances", "7801");
    const ctx = { dataDir: base, runtimeDir } as unknown as ToolContext;
    expect(jobsFileFor(ctx)).toBe(path.join(runtimeDir, "renders", "rq-render-jobs.json"));
  });
});

describe("asset_watch in an instance", () => {
  function writeShared(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ asset_watch: { enabled: true, since: "2026-01-01T00:00:00.000Z", recursive: true, sequences: true }, plan: { ask_first: false } }));
  }

  it("without an instance is read from and written to settings.json as before", () => {
    const file = path.join(tmp, "s", "settings.json");
    writeShared(file);
    const store = new SettingsStore(file);
    expect(store.get().asset_watch.enabled).toBe(true);
    store.updateAssetWatch({ enabled: false });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).asset_watch.enabled).toBe(false);
  });

  it("is not read from the shared settings.json, so the watcher stays idle", async () => {
    asInstance("7801");
    const file = path.join(tmp, "s", "settings.json");
    writeShared(file);
    const store = new SettingsStore(file);
    expect(store.get().asset_watch.enabled).toBe(false);
    let touched = false;
    const ctx = {
      settings: store,
      quarantine: { isQuarantined: false },
      bridge: { run: () => { touched = true; } },
      queue: {},
    } as unknown as ToolContext;
    const w = new AssetWatcher(ctx, {});
    expect(await w.tick()).toBeNull();
    expect(touched).toBe(false);
  });

  it("is not written to the shared settings.json, and later saves keep the person's value", () => {
    asInstance("7801");
    const file = path.join(tmp, "s", "settings.json");
    writeShared(file);
    const before = JSON.parse(fs.readFileSync(file, "utf8")).asset_watch;
    const store = new SettingsStore(file);
    store.updateAssetWatch({ enabled: true, since: "2027-05-05T00:00:00.000Z" });
    expect(store.get().asset_watch.enabled).toBe(true); // in memory, for this instance
    store.updatePlan({ ask_first: true }); // an ordinary save
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(onDisk.asset_watch).toEqual(before);
    expect(onDisk.plan.ask_first).toBe(true);
    expect(store.get().asset_watch.enabled).toBe(true); // survives the re-read after the file changed
  });

  // Review of #49: with next_free_port on, two serving After Effects share settings.json; a service on another port
  // (ports/<port>/) is no fleet instance, so watch turned on in one switched the watcher on in the other.
  it("is kept in memory by a service on another port, and in the shared file by the base-port service", () => {
    const evalScript = async () => ({ ok: true as const, result: {}, durationMs: 1 });
    const dataDir = path.join(tmp, "shared");
    const file = path.join(dataDir, "settings.json");
    writeShared(file);
    const before = JSON.parse(fs.readFileSync(file, "utf8")).asset_watch;
    const other = createPanelMcp({ dataDir, runtimeDir: path.join(dataDir, "ports", "7791"), evalScript, watchAssets: false });
    expect(other.ctx.settings!.get().asset_watch.enabled).toBe(false);
    other.ctx.settings!.updateAssetWatch({ enabled: true, since: "2027-05-05T00:00:00.000Z" });
    other.ctx.settings!.updatePlan({ ask_first: true });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).asset_watch).toEqual(before);
    other.stop();
    const root = createPanelMcp({ dataDir, evalScript, watchAssets: false });
    expect(root.ctx.settings!.get().asset_watch.enabled).toBe(true);
    root.ctx.settings!.updateAssetWatch({ enabled: false });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).asset_watch.enabled).toBe(false);
    root.stop();
  });

  it("does not add asset_watch to a settings.json that has none", () => {
    asInstance("7801");
    const file = path.join(tmp, "s2", "settings.json");
    const store = new SettingsStore(file);
    store.updateAssetWatch({ enabled: true });
    store.updatePlan({ ask_first: true });
    expect("asset_watch" in JSON.parse(fs.readFileSync(file, "utf8"))).toBe(false);
  });

  it("can be forced either way by the option", () => {
    const file = path.join(tmp, "s3", "settings.json");
    writeShared(file);
    expect(new SettingsStore(file, { assetWatchInMemory: true }).get().asset_watch.enabled).toBe(false);
    asInstance("7801");
    expect(new SettingsStore(file, { assetWatchInMemory: false }).get().asset_watch.enabled).toBe(true);
  });
});

describe("segmentation in an instance", () => {
  it("keeps jobs/ and worker.log as before without an instance", () => {
    expect(jobsDir("/r", {})).toBe(path.join("/r", "jobs"));
    expect(jobDir("/r", "seg_a", {})).toBe(path.join("/r", "jobs", "seg_a"));
    expect(workerLogPath("/r", {})).toBe(path.join("/r", "logs", "worker.log"));
    expect(workerLogPath("/r")).toBe(path.join("/r", "logs", "worker.log"));
  });

  it("gives an instance its own jobs folder and worker log", () => {
    const env = { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7801" };
    expect(jobsDir("/r", env)).toBe(path.join("/r", "jobs", "inst-7801"));
    expect(jobDir("/r", "seg_a", env)).toBe(path.join("/r", "jobs", "inst-7801", "seg_a"));
    expect(workerLogPath("/r", env)).toBe(path.join("/r", "logs", "worker-7801.log"));
  });

  it("one After Effects's pruneJobs never touches another's jobs", () => {
    const root = path.join(tmp, "seg");
    const mk = (dir: string) => {
      fs.mkdirSync(path.join(dir, "frames"), { recursive: true });
      fs.writeFileSync(path.join(dir, "stats.json"), "{}");
    };
    asInstance("7801");
    mk(jobDir(root, "seg_old"));
    asInstance("7802");
    mk(jobDir(root, "seg_mine"));
    mk(jobDir(root, "seg_mine2"));
    // 7802 prunes down to nothing: 7801's folder survives.
    pruneJobs(root, 0);
    expect(fs.existsSync(path.join(root, "jobs", "inst-7801", "seg_old"))).toBe(true);
    expect(fs.existsSync(path.join(root, "jobs", "inst-7802", "seg_mine"))).toBe(false);
    // the person's own After Effects prunes jobs/: the instances' folders are not job ids, so they stay.
    delete process.env[INSTANCE_ENV];
    delete process.env[PORT_ENV];
    pruneJobs(root, 0);
    expect(fs.existsSync(path.join(root, "jobs", "inst-7801", "seg_old"))).toBe(true);
  });

  it("refuses install and remove in an instance, but status still works", async () => {
    asInstance("7801");
    const [tool] = createSegmentSetupTools({ helper: null, workers: () => [], onShutdown: () => () => undefined });
    const dataDir = path.join(tmp, "data");
    const ctx = { dataDir, bridge: {}, queue: {}, quarantine: {} } as unknown as ToolContext;
    for (const action of ["install", "remove"]) {
      const out = (await tool.handler({ action, user_confirmed: true, wait_s: 0 } as never, ctx)) as Record<string, any>;
      expect(out.ok).toBe(false);
      expect(out.error).toBe("fleet_instance");
      expect(out.message).toMatch(/own After Effects/);
    }
    expect(fs.existsSync(path.join(dataDir, "seg"))).toBe(false);
    const status = (await tool.handler({ action: "status", probe: false, wait_s: 0 } as never, ctx)) as Record<string, any>;
    expect(status.error).toBeUndefined();
    expect(status.action).toBe("status");
    expect(status.logs.worker).toBe(path.join(dataDir, "seg", "logs", "worker-7801.log"));
  });
});

describe("a leaked CHROMA_AE_MCP_INSTANCE changes nothing", () => {
  const evalScript = async () => ({ ok: true as const, result: {}, durationMs: 1 });
  const leaks: Array<[string, () => void]> = [
    ["without a port", () => { process.env[INSTANCE_ENV] = "7801"; }],
    ["with a different port", () => { process.env[INSTANCE_ENV] = "7801"; process.env[PORT_ENV] = "7790"; }],
    ["with a non-digit id", () => { process.env[INSTANCE_ENV] = "a_b-C"; process.env[PORT_ENV] = "a_b-C"; }],
    ["with HEADLESS too", () => { process.env[INSTANCE_ENV] = "7801"; process.env[HEADLESS_ENV] = "1"; }],
  ];

  for (const [name, leak] of leaks) {
    describe(name, () => {
      beforeEach(leak);

      it("keeps every file in the state folder and adds nothing to the instance info", () => {
        const s = path.join(tmp, "st");
        const p = common.getPaths(s);
        expect(p.instanceId).toBeNull();
        expect(p.runtimeDir).toBe(s);
        expect(p.ownerPath).toBe(path.join(s, "owner.json"));
        expect(p.logPath).toBe(path.join(s, "service.log"));
        const info = common.buildInstanceInfo({ appVersion: "26.2.1" }, null, 7790, p);
        expect("fleet_instance" in info).toBe(false);
        expect("headless" in info).toBe(false);
        common.initPrivateStorage(p);
        expect(fs.existsSync(path.join(s, "instances"))).toBe(false);
      });

      it("runtimeDataDir, render records and segmentation paths stay as they were", () => {
        expect(runtimeDataDir("/d")).toBe("/d");
        const base = defaultDataDir();
        expect(defaultRendersDir()).toBe(path.join(base, "renders"));
        expect(jobsDir("/r")).toBe(path.join("/r", "jobs"));
        expect(workerLogPath("/r")).toBe(path.join("/r", "logs", "worker.log"));
      });

      it("reads and writes asset_watch in settings.json as before", () => {
        const file = path.join(tmp, "s", "settings.json");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ asset_watch: { enabled: true, since: "2026-01-01T00:00:00.000Z", recursive: true, sequences: true } }));
        const store = new SettingsStore(file);
        expect(store.get().asset_watch.enabled).toBe(true);
        store.updateAssetWatch({ enabled: false });
        expect(JSON.parse(fs.readFileSync(file, "utf8")).asset_watch.enabled).toBe(false);
      });

      it("is not headless: the screen tools and popups behave as in a person's After Effects", () => {
        expect(isHeadless()).toBe(false);
        const dataDir = path.join(tmp, "data");
        const mcp = createPanelMcp({ dataDir, evalScript, watchAssets: false });
        expect(mcp.ctx.quarantine.path).toBe(path.join(dataDir, "quarantine.json"));
        expect((mcp.ctx.popups as any).deps.headless).toBe(false);
        mcp.stop();
      });
    });
  }
});
