import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPeerCache } from "../src/instances.js";
import { QuarantineStore, adoptStoppedQuarantine } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { AerenderJobRegistry, createAerenderTools, peerJobsReader } from "../src/tools/ext/aerender.js";
import { BatchStore, createRenderbatch } from "../src/tools/ext/renderbatch.js";
import { dialogsTools, resetDialogsState, setDialogsTestOverrides, setOwnAePidSource, aePidOf, aePidArgs } from "../src/tools/ext/dialogs.js";
import { RenderJobStore, RQ_RENDER_JOBS_FILE, foreignRenderJob, rqrenderTools, resetRenderJobStores } from "../src/tools/ext/rqrender.js";
import { SessionTracker, type SessionSnapshot } from "../src/tools/ext/session.js";
import { classifyResources } from "../src/system-resources.js";
import type { ToolContext } from "../src/tools/common.js";

const require = createRequire(import.meta.url);
const common = require(path.resolve(__dirname, "..", "..", "panel", "client", "common.js")) as Record<string, any>;
const BASE = 47000;
const P = "C:/Proj/Demo.aep";

let root = "";
let alive = new Set<number>();
const sha = (f: string) => (fs.existsSync(f) ? crypto.createHash("sha1").update(fs.readFileSync(f)).digest("hex") : "");
const portDir = (n: number) => path.join(root, "ports", String(n));
const lister = (selfDir: string) => () => common.listServiceFolders(root, { basePort: BASE, selfDir, onlyIfPorts: true, isPidAlive: (pid: number) => alive.has(pid) });
const writeOwner = (dir: string, pid: number, aePid: number, port: number) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ instance: { pid, ae_pid: aePid, port } }));
};
const snap = (project: string, compIds: number[] = [5]): SessionSnapshot => ({
  project_path: project,
  dirty: false,
  revision: 3,
  num_items: 1,
  item_ids: [1],
  items_truncated: false,
  active_item: null,
  ae_version: null,
  build: null,
  render_queue: null,
  comps: compIds.map((id) => ({ id, name: "c", num_layers: 1 })),
});
let clock = 0;
const tick = () => new Date(Date.UTC(2026, 11, 1, 10, 0, ++clock));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-inst-"));
  alive = new Set();
  clock = 0;
  clearPeerCache();
});
afterEach(() => {
  setOwnAePidSource(null);
  resetDialogsState();
  resetRenderJobStores();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("listServiceFolders (one helper for the service, the panel and the server)", () => {
  it("does one existsSync and nothing else while no ports/ folder exists", () => {
    writeOwner(root, 1, 1, BASE);
    const cjsFs = require("node:fs");
    const spies = (["readFileSync", "readdirSync", "statSync"] as const).map((n) => vi.spyOn(cjsFs, n));
    const exists = vi.spyOn(cjsFs, "existsSync");
    expect(lister(root)()).toEqual([]);
    expect(exists).toHaveBeenCalledTimes(1);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("lists the root and the ports inside the 10 candidates, with liveness from owner.json", () => {
    writeOwner(root, 100, 1, BASE);
    writeOwner(portDir(BASE + 1), 101, 2, BASE + 1);
    writeOwner(portDir(BASE + 9), 102, 3, BASE + 9);
    writeOwner(portDir(BASE + 10), 103, 4, BASE + 10); // outside the candidates
    fs.mkdirSync(path.join(root, "ports", "notaport"), { recursive: true });
    alive = new Set([100, 102]);
    const list = lister(portDir(BASE + 1))();
    expect(list.map((f: any) => [f.port, f.root, f.live, f.self])).toEqual([
      [BASE, true, true, false],
      [BASE + 1, false, false, true],
      [BASE + 9, false, true, false],
    ]);
  });

  it("finds the folder of an After Effects by its pid, only a running one", () => {
    writeOwner(root, 100, 1, BASE);
    writeOwner(portDir(BASE + 2), 101, 7, BASE + 2);
    expect(common.findOwnFolder(root, 7, { basePort: BASE, isPidAlive: () => false })).toBeNull();
    alive = new Set([101]);
    const f = common.findOwnFolder(root, 7, { basePort: BASE, isPidAlive: (p: number) => alive.has(p) });
    expect(f).toMatchObject({ port: BASE + 2, dir: portDir(BASE + 2) });
    expect(common.findOwnFolder(root, 99, { basePort: BASE })).toBeNull();
    // On by default: no file, an unreadable file or any value but exactly false leaves it on.
    expect(common.readNextFreePort(path.join(root, "none.json"), {})).toBe(true);
    fs.writeFileSync(path.join(root, "c.json"), "{ not json");
    expect(common.readNextFreePort(path.join(root, "c.json"), {})).toBe(true);
    fs.writeFileSync(path.join(root, "c.json"), JSON.stringify({ next_free_port: "false" }));
    expect(common.readNextFreePort(path.join(root, "c.json"), {})).toBe(true);
    fs.writeFileSync(path.join(root, "c.json"), JSON.stringify({ port: 41000 }));
    expect(common.readNextFreePort(path.join(root, "c.json"), {})).toBe(true);
    fs.writeFileSync(path.join(root, "c.json"), JSON.stringify({ next_free_port: true }));
    expect(common.readNextFreePort(path.join(root, "c.json"), {})).toBe(true);
    fs.writeFileSync(path.join(root, "c.json"), JSON.stringify({ next_free_port: false }));
    expect(common.readNextFreePort(path.join(root, "c.json"), {})).toBe(false);
    // An explicit CHROMA_AE_MCP_PORT means that port only.
    fs.writeFileSync(path.join(root, "c.json"), JSON.stringify({ next_free_port: true }));
    expect(common.readNextFreePort(path.join(root, "c.json"), { CHROMA_AE_MCP_PORT: "41000" })).toBe(false);
    expect(common.readNextFreePort(path.join(root, "none.json"), { CHROMA_AE_MCP_PORT: "41000" })).toBe(false);
  });
});

describe("session state: write only your own, read everyone's", () => {
  const mk = (dir: string, selfDir: string) =>
    new SessionTracker({ dataDir: root, runtimeDir: selfDir, peers: lister(selfDir), now: tick, isPidAlive: (p) => alive.has(p), pid: 5 });

  it("a project that moves between services keeps its baseline, touched comps, agent writes and op projects", () => {
    writeOwner(root, 100, 1, BASE);
    writeOwner(portDir(BASE + 1), 101, 2, BASE + 1);
    const a = mk(root, root);
    const b = mk(portDir(BASE + 1), portDir(BASE + 1));
    a.begin({ op_id: "op_a", tool: "ae_set_property", label: "x", project_path: P, comp_id: 5, last_known_hash: null });
    a.end("op_a");
    const first = a.record(snap(P, [5]), { op_id: "op_a", tool: "ae_set_property" });
    a.noteAgentWrite(P, { op_id: "op_a", tool: "ae_set_property", guarded: true });
    a.addStep({ op_id: "op_a", tool: "ae_set_property", label: "x", at: tick().toISOString(), project_path: P, service_id: a.serviceId, revision_after: 3, checkpoint: null });
    a.markReopened();
    const aFile = path.join(root, "session-state.json");
    const aHash = sha(aFile);

    // The other service reads it: baseline, touched comps, the agent's writes, the op's project.
    expect(b.baselineFor(P)?.taken_at).toBe(first.taken_at);
    expect(b.touchedComps(P)).toEqual([5]);
    expect(b.agentWritesSince(P, null).map((w) => w.op_id)).toEqual(["op_a"]);
    expect(b.projectOfOp("op_a")).toBe(P);
    // One After Effects' undo steps, last write and restart marker are its own.
    expect(b.steps()).toEqual([]);
    expect(b.lastBaseline()).toBeNull();
    expect(b.reopenedAt()).toBeNull();

    // The newest snapshot wins, whichever service took it; agent writes merge by op id.
    const newer = b.record(snap(P, [6]), { op_id: "op_b", tool: "ae_set_text" });
    b.noteAgentWrite(P, { op_id: "op_b", tool: "ae_set_text", guarded: true });
    expect(a.baselineFor(P)?.taken_at).toBe(newer.taken_at);
    expect(a.touchedComps(P).sort()).toEqual([5, 6]);
    expect(a.agentWritesSince(P, null).map((w) => w.op_id)).toEqual(["op_a", "op_b"]);
    expect(b.agentWritesSince(P, newer.taken_at).map((w) => w.op_id)).toEqual(["op_b"]);
    expect(b.agentWritesSince(P, first.taken_at).map((w) => w.op_id)).toEqual(["op_a", "op_b"]);
    // B wrote only its own folder.
    expect(sha(aFile)).toBe(aHash);
    expect(fs.existsSync(path.join(portDir(BASE + 1), "session-state.json"))).toBe(true);
  });

  it("another service's interrupted ops are listed, and not acknowledged while its quarantine holds them", () => {
    writeOwner(portDir(BASE + 1), 101, 2, BASE + 1);
    const q = new QuarantineStore(path.join(portDir(BASE + 1), "quarantine.json"));
    const a = mk(portDir(BASE + 1), portDir(BASE + 1));
    a.begin({ op_id: "op_dead", tool: "ae_set_text", label: "x", project_path: P, comp_id: 5, last_known_hash: null });
    // The service went down mid-write: a new run in the same folder recovers it.
    const rerun = new SessionTracker({ dataDir: root, runtimeDir: portDir(BASE + 1), peers: lister(portDir(BASE + 1)), now: tick, isPidAlive: () => false, pid: 6 });
    const found = rerun.recoverInterrupted(q);
    expect(found.map((o) => o.op_id)).toEqual(["op_dead"]);
    const b = mk(root, root);
    expect(b.interrupted().map((o) => o.op_id)).toEqual(["op_dead"]);
    expect(b.peerQuarantineHas("op_dead")).toBe(true);
    q.acknowledge("op_dead", "checked");
    expect(b.peerQuarantineHas("op_dead")).toBe(false);
  });

  it("a stopped service's in-flight record and quarantine move to this one; a running service's are left alone", () => {
    // Dead service in the root folder.
    writeOwner(root, 111, 1, BASE);
    fs.writeFileSync(
      path.join(root, "inflight-ops.json"),
      JSON.stringify({ ops: [{ op_id: "op_dead", tool: "ae_set_text", label: "t", project_path: P, comp_id: 5, started_at: tick().toISOString(), pid: 111, service_id: "old", last_known_hash: null }] })
    );
    fs.writeFileSync(path.join(root, "quarantine.json"), JSON.stringify({ entries: [{ op_id: "q_dead", tool: "ae_set_property", label: "l", quarantined_at: "2026-12-01T00:00:00.000Z", reason: "timed out" }] }));
    // Running service in ports/BASE+2, with a record and a quarantine entry of its own.
    writeOwner(portDir(BASE + 2), 222, 3, BASE + 2);
    alive.add(222);
    fs.writeFileSync(
      path.join(portDir(BASE + 2), "inflight-ops.json"),
      JSON.stringify({ ops: [{ op_id: "op_live", tool: "ae_set_text", label: "t", project_path: P, comp_id: 5, started_at: tick().toISOString(), pid: 222, service_id: "live", last_known_hash: null }] })
    );
    fs.writeFileSync(path.join(portDir(BASE + 2), "quarantine.json"), JSON.stringify({ entries: [{ op_id: "q_live", tool: "t", label: "", quarantined_at: "2026-12-01T00:00:00.000Z", reason: "r" }] }));
    const liveInflight = sha(path.join(portDir(BASE + 2), "inflight-ops.json"));
    const liveQuarantine = sha(path.join(portDir(BASE + 2), "quarantine.json"));

    const own = portDir(BASE + 1);
    const store = new QuarantineStore(path.join(own, "quarantine.json"));
    const peers = lister(own);
    const taken = adoptStoppedQuarantine(store, peers().filter((f: any) => !f.self));
    const t = new SessionTracker({ dataDir: root, runtimeDir: own, peers, now: tick, isPidAlive: (p) => alive.has(p), pid: 5 });
    const found = t.recoverInterrupted(store);

    expect(taken.map((e) => e.op_id)).toEqual(["q_dead"]);
    // The entry says where it came from, so the agent here can tell it is another After Effects' write.
    expect(taken[0].reason).toContain("taken over from the base-port service, which is no longer running; the write was in that After Effects");
    expect(found.map((o) => o.op_id)).toEqual(["op_dead"]);
    expect(store.list().map((e) => e.op_id).sort()).toEqual(["op_dead", "q_dead"]);
    expect(fs.existsSync(path.join(root, "inflight-ops.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "quarantine.json"))).toBe(false);
    expect(sha(path.join(portDir(BASE + 2), "inflight-ops.json"))).toBe(liveInflight);
    expect(sha(path.join(portDir(BASE + 2), "quarantine.json"))).toBe(liveQuarantine);
    // A write quarantined in the running After Effects does not block this one.
    expect(store.list().some((e) => e.op_id === "q_live" || e.op_id === "op_live")).toBe(false);
    // A record whose pid is still alive and young stays, even in a stopped service's folder (the age rule).
    const young = path.join(root, "inflight-ops.json");
    alive.add(333);
    fs.writeFileSync(young, JSON.stringify({ ops: [{ op_id: "op_young", tool: "t", label: "", project_path: P, comp_id: null, started_at: tick().toISOString(), pid: 333, service_id: "z", last_known_hash: null }] }));
    new SessionTracker({ dataDir: root, runtimeDir: own, peers, now: tick, isPidAlive: (p) => alive.has(p), pid: 5 }).recoverInterrupted(store);
    expect(JSON.parse(fs.readFileSync(young, "utf8")).ops.map((o: any) => o.op_id)).toEqual(["op_young"]);
  });

  it("with no ports/ folder (only one After Effects served) the files are where they were, in the state folder, and nothing else is made", () => {
    const run = (dir: string, withNew: boolean) => {
      fs.mkdirSync(dir, { recursive: true });
      const t = new SessionTracker({
        dataDir: dir,
        ...(withNew ? { runtimeDir: dir, peers: () => common.listServiceFolders(dir, { basePort: BASE, selfDir: dir, onlyIfPorts: true }) } : {}),
        now: () => new Date(Date.UTC(2026, 11, 1, 10, 0, 0)),
        pid: 5,
      });
      const store = new QuarantineStore(path.join(dir, "quarantine.json"));
      t.begin({ op_id: "op_1", tool: "t", label: "l", project_path: P, comp_id: 5, last_known_hash: null });
      t.record(snap(P), { op_id: "op_1", tool: "t" });
      t.noteAgentWrite(P, { op_id: "op_1", tool: "t", guarded: true });
      t.end("op_1");
      store.add({ op_id: "q", tool: "t", label: "l", quarantined_at: "2026-12-01T00:00:00.000Z" });
      t.baselineFor(P);
      t.touchedComps(P);
      t.agentWritesSince(P, null);
      t.interrupted();
      t.projectOfOp("op_1");
      const norm = (f: string) => fs.readFileSync(path.join(dir, f), "utf8").replace(/"service_id":"[0-9a-f]+"/g, '"service_id":"X"');
      return { files: fs.readdirSync(dir).sort(), state: norm("session-state.json"), quarantine: norm("quarantine.json") };
    };
    const before = run(path.join(root, "old"), false);
    const after = run(path.join(root, "new"), true);
    expect(after).toEqual(before);
    expect(after.files).toEqual(["quarantine.json", "session-state.json"]);
  });
});

describe("render jobs of another service", () => {
  const rec = (id: string, over: Record<string, unknown> = {}) =>
    ({
      job_id: id,
      pid: 4242,
      state: "running",
      exit_code: null,
      signal: null,
      cancelled: false,
      project_path: P,
      comp_name: "Main",
      output_path: "C:/out/a.mov",
      aerender_path: "aerender.exe",
      args: [],
      log_path: path.join(root, "a.log"),
      started_at: "2026-12-01T10:00:00.000Z",
      finished_at: null,
      phase: "queued",
      ...over,
    }) as any;

  it("aerender: a queued job of a live service is not failed, rewritten, cancelled or hidden by another service", async () => {
    writeOwner(root, 100, 1, BASE);
    alive.add(100);
    const theirs = new AerenderJobRegistry(path.join(root, "renders", "jobs.json"));
    theirs.register(rec("job_theirs"));
    const before = sha(path.join(root, "renders", "jobs.json"));
    const mine = new AerenderJobRegistry(path.join(portDir(BASE + 1), "renders", "jobs.json"));
    mine.peerJobs = peerJobsReader(lister(portDir(BASE + 1)), portDir(BASE + 1));
    mine.register(rec("job_mine", { phase: "spawned" }));
    expect(sha(path.join(root, "renders", "jobs.json"))).toBe(before);
    expect(mine.get("job_theirs")).toBeUndefined();

    const tools = createAerenderTools({ registry: mine });
    const status: any = await tools.find((t) => t.name === "ae_aerender_status")!.handler({ job_id: "job_theirs", wait_seconds: 0 } as any, {} as ToolContext);
    expect(status).toMatchObject({ ok: true, read_only: true, state: "running", belongs_to: { port: BASE, project_path: P, service_running: true } });
    const cancel: any = await tools.find((t) => t.name === "ae_aerender_cancel")!.handler({ job_id: "job_theirs" } as any, {} as ToolContext);
    expect(cancel).toMatchObject({ ok: true, read_only: true, cancelled: false, belongs_to: { port: BASE } });
    expect(sha(path.join(root, "renders", "jobs.json"))).toBe(before);
    await expect(tools.find((t) => t.name === "ae_aerender_status")!.handler({ job_id: "nope", wait_seconds: 0 } as any, {} as ToolContext)).rejects.toThrow(/No aerender job/);
  });

  it("render queue: a running job of a live service is not marked lost, and its status is read-only", async () => {
    writeOwner(root, 100, 1, BASE);
    alive.add(100);
    const file = path.join(root, "renders", RQ_RENDER_JOBS_FILE);
    const theirs = new RenderJobStore(file);
    theirs.create({ job_id: "rq_theirs", op_id: "op", state: "running", started_at: "2026-12-01T10:00:00.000Z", max_hours: 12, project_path: P, overwrite: false, items: [] } as any);
    const before = sha(file);
    const ownDir = portDir(BASE + 1);
    fs.mkdirSync(ownDir, { recursive: true });
    const ctx = { runtimeDir: ownDir, dataDir: root, peers: lister(ownDir) } as unknown as ToolContext;
    // This service's store is its own file: loading it does not touch the other one's.
    const mine = new RenderJobStore(path.join(ownDir, "renders", RQ_RENDER_JOBS_FILE));
    expect(mine.list()).toEqual([]);
    expect(sha(file)).toBe(before);
    expect(foreignRenderJob(ctx, "rq_theirs")?.port).toBe(BASE);
    const status = rqrenderTools.find((t) => t.name === "ae_render_queue_render_status")!;
    const out: any = await status.handler({ job_id: "rq_theirs", wait_seconds: 0, include_dialogs: false } as any, ctx);
    expect(out).toMatchObject({ ok: true, read_only: true, state: "running", belongs_to: { port: BASE, service_running: true } });
    expect(sha(file)).toBe(before);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).jobs[0].state).toBe("running");
  });
});

describe("a job or batch of a service that is gone", () => {
  const baseJob = (id: string, state: string, phase = "spawned") =>
    ({ job_id: id, pid: 4242, state, exit_code: null, signal: null, cancelled: false, project_path: P, comp_name: "Main", output_path: "C:/out/a.mov", aerender_path: "aerender.exe", args: [], log_path: path.join(root, "a.log"), started_at: "2026-12-01T10:00:00.000Z", finished_at: null, phase }) as any;
  const rqJob = (id: string, state: string) => ({ job_id: id, op_id: "op", state, started_at: "2026-12-01T10:00:00.000Z", max_hours: 12, project_path: P, overwrite: false, items: [] }) as any;

  it("aerender: a job still saved as running is unknown, with its last saved state; a finished one keeps its state", async () => {
    writeOwner(root, 100, 1, BASE); // pid 100 is not alive
    const theirs = new AerenderJobRegistry(path.join(root, "renders", "jobs.json"));
    theirs.register(baseJob("job_run", "running"));
    theirs.register(baseJob("job_q", "running", "queued"));
    theirs.register(baseJob("job_done", "succeeded"));
    const before = sha(path.join(root, "renders", "jobs.json"));
    fs.mkdirSync(portDir(BASE + 1), { recursive: true });
    const mine = new AerenderJobRegistry(path.join(portDir(BASE + 1), "renders", "jobs.json"));
    mine.peerJobs = peerJobsReader(lister(portDir(BASE + 1)), portDir(BASE + 1));
    const tools = createAerenderTools({ registry: mine });
    const status = (id: string) => tools.find((t) => t.name === "ae_aerender_status")!.handler({ job_id: id, wait_seconds: 0 } as any, {} as ToolContext) as Promise<any>;
    for (const id of ["job_run", "job_q"]) {
      const out = await status(id);
      expect(out).toMatchObject({ ok: true, read_only: true, state: "unknown", last_saved_state: "running", belongs_to: { port: BASE, service_running: false } });
      expect(out.note).toMatch(/service is gone/);
      expect(out.note).toMatch(/output file/);
    }
    const done = await status("job_done");
    expect(done.state).toBe("succeeded");
    expect(done.last_saved_state).toBeUndefined();
    // A running service is still reported as running.
    alive.add(100);
    clearPeerCache();
    expect((await status("job_run")).state).toBe("running");
    expect(sha(path.join(root, "renders", "jobs.json"))).toBe(before);
  });

  it("render queue: a running job of a service that is gone is unknown, with its last saved state", async () => {
    writeOwner(root, 100, 1, BASE);
    const file = path.join(root, "renders", RQ_RENDER_JOBS_FILE);
    const theirs = new RenderJobStore(file);
    theirs.create(rqJob("rq_run", "running"));
    theirs.create(rqJob("rq_done", "finished"));
    const ownDir = portDir(BASE + 1);
    fs.mkdirSync(ownDir, { recursive: true });
    const ctx = { runtimeDir: ownDir, dataDir: root, peers: lister(ownDir) } as unknown as ToolContext;
    const status = rqrenderTools.find((t) => t.name === "ae_render_queue_render_status")!;
    const run: any = await status.handler({ job_id: "rq_run", wait_seconds: 0, include_dialogs: false } as any, ctx);
    expect(run).toMatchObject({ ok: true, read_only: true, state: "unknown", last_saved_state: "running", belongs_to: { port: BASE, service_running: false } });
    expect(run.note).toMatch(/service is gone/);
    expect(run.note).toMatch(/output file/);
    const done: any = await status.handler({ job_id: "rq_done", wait_seconds: 0, include_dialogs: false } as any, ctx);
    expect(done.state).toBe("finished");
    expect(done.last_saved_state).toBeUndefined();
  });
});

describe("render batches of another service", () => {
  const ID = "batch_1700000000000_abc123";
  const writeBatch = (state: string) => {
    const dir = path.join(root, "renders", "batches", ID);
    fs.mkdirSync(dir, { recursive: true });
    const rec = {
      batch_id: ID,
      state,
      created_at: "2026-12-01T10:00:00.000Z",
      finished_at: null,
      cancel_requested: false,
      project_path: P,
      frozen_project: path.join(dir, "frozen.aep"),
      batch_dir: dir,
      output_dir: "C:/out",
      options: {},
      items: [{ index: 1, comp_name: "Main", spec_name: "h264", state: "running", output_path: "C:/out/a.mov", frames: 10 }],
      warnings: [],
      notices: [],
    };
    fs.writeFileSync(path.join(dir, "batch.json"), JSON.stringify(rec));
    return path.join(dir, "batch.json");
  };
  const setup = () => {
    const ownDir = portDir(BASE + 1);
    fs.mkdirSync(ownDir, { recursive: true });
    const registry = new AerenderJobRegistry(path.join(ownDir, "renders", "jobs.json"));
    const store = new BatchStore(path.join(ownDir, "renders", "batches"));
    const rb = createRenderbatch({ registry, store, autoTick: false });
    const ctx = {
      runtimeDir: ownDir,
      dataDir: root,
      peers: lister(ownDir),
      quarantine: { assertClear: () => {} },
      bridge: { newOpId: () => "op_x" },
    } as unknown as ToolContext;
    const tool = (n: string) => rb.tools.find((t) => t.name === n)!;
    return { ctx, tool };
  };

  it("status reads it, read-only; resume and cancel refuse and name the port; an unknown id is still not found", async () => {
    writeOwner(root, 100, 1, BASE);
    alive.add(100);
    const file = writeBatch("running");
    const before = sha(file);
    const { ctx, tool } = setup();

    const status: any = await tool("ae_render_batch_status").handler({ batch_id: ID } as any, ctx);
    expect(status).toMatchObject({ ok: true, read_only: true, batch_id: ID, state: "running", belongs_to: { port: BASE, project_path: P, service_running: true } });
    expect(status.counts).toMatchObject({ running: 1 });
    expect(status.items).toHaveLength(1);

    const resume: any = await tool("ae_render_batch_resume").handler({ batch_id: ID, expect: { project_path: P } } as any, ctx);
    expect(resume).toMatchObject({ ok: false, error: "belongs_to_other_service", applied: false, belongs_to: { port: BASE } });
    expect(resume.message).toContain(String(BASE));
    const cancel: any = await tool("ae_render_batch_cancel").handler({ batch_id: ID } as any, ctx);
    expect(cancel).toMatchObject({ ok: false, error: "belongs_to_other_service", cancelled: false, belongs_to: { port: BASE } });
    expect(cancel.message).toContain(String(BASE));
    expect(sha(file)).toBe(before);

    const none: any = await tool("ae_render_batch_status").handler({ batch_id: "batch_1700000000000_ffffff" } as any, ctx);
    expect(none).toMatchObject({ ok: false, error: "not_found" });
  });

  it("a batch still saved as running by a service that is gone is unknown", async () => {
    writeOwner(root, 100, 1, BASE); // not alive
    writeBatch("running");
    const { ctx, tool } = setup();
    const status: any = await tool("ae_render_batch_status").handler({ batch_id: ID } as any, ctx);
    expect(status).toMatchObject({ ok: true, read_only: true, state: "unknown", last_saved_state: "running", belongs_to: { service_running: false } });
    expect(status.note).toMatch(/service is gone/);
  });
});

describe("popups and process checks look at this After Effects only", () => {
  let calls: string[][];
  beforeEach(() => {
    calls = [];
    setDialogsTestOverrides({
      platform: "win32",
      dialogsDir: root,
      ps1Runner: async (args) => {
        calls.push(args);
        if (args.includes("list")) return JSON.stringify({ ok: true, ae_pid: 8800, dialogs: [{ handle: 11, title: "AE", class: "#32770", isModal: true, text: "Hello", buttons: [{ name: "OK", automationId: "1", enabled: true }], checkboxes: [], boundingRect: { x: 0, y: 0, width: 300, height: 100 } }] });
        return JSON.stringify({ ok: false, error: "dialog_other_process" });
      },
    });
  });
  const tool = (n: string) => dialogsTools.find((t) => t.name === n)!;
  const ctx = {} as ToolContext;

  it("list and respond carry the service's own After Effects pid; a refused foreign handle is reported, not pressed", async () => {
    setOwnAePidSource(() => 8800);
    await tool("ae_dialogs").handler({ screenshots: false } as any, ctx);
    const list = calls.find((a) => a.includes("list"))!;
    expect(list.slice(list.indexOf("-AePid"), list.indexOf("-AePid") + 2)).toEqual(["-AePid", "8800"]);
    const res: any = await tool("ae_dialog_respond").handler({ handle: 11, button: "OK", reason: "r", user_instruction: "the user said to dismiss it" } as any, ctx);
    const respond = calls.find((a) => a.includes("respond"))!;
    expect(respond).toContain("-AePid");
    expect(respond[respond.indexOf("-AePid") + 1]).toBe("8800");
    expect(res.ok).toBe(false);
    expect(res.error).toBe("dialog_other_process");
  });

  it("without a known pid nothing is added (as before); the pid comes from serviceInfo().instance.ae_pid", () => {
    expect(aePidArgs()).toEqual([]);
    expect(aePidOf({ instance: { ae_pid: 12 } })).toBe(12);
    expect(aePidOf({ instance: { ae_pid: null } })).toBeNull();
    expect(aePidOf(undefined)).toBeNull();
    setOwnAePidSource(() => 12);
    expect(aePidArgs()).toEqual(["-AePid", "12"]);
  });

  it("macOS: list and respond pass the pid to the script (unrun)", async () => {
    const macCalls: string[][] = [];
    setDialogsTestOverrides({
      platform: "darwin",
      dialogsDir: root,
      macRunner: async (args) => {
        macCalls.push(args);
        return JSON.stringify({ ok: true, ae_pid: 501, dialogs: [] });
      },
    });
    setOwnAePidSource(() => 501);
    await tool("ae_dialogs").handler({ screenshots: false } as any, ctx);
    expect(macCalls[0]).toEqual(["list", "501"]);
  });

  it("another AfterFX is a GPU competitor, not 'After Effects'; aerender stays After Effects' own", () => {
    const raw = {
      ok: true,
      counters: true,
      adapters: [{ name: "a", used_mb: 8000 }],
      totals: [{ name: "gpu", total_mb: 10000 }],
      processes: [
        { name: "AfterFX", pid: 10, gpu_mb: 1000 },
        { name: "AfterFX", pid: 20, gpu_mb: 5000 },
        { name: "aerender", pid: 30, gpu_mb: 100 },
      ],
    } as any;
    const scoped = classifyResources(raw, { ownAePid: 10 });
    expect(scoped.heavy_apps.find((a) => a.pid === 20)).toMatchObject({ label: "Another After Effects" });
    expect(scoped.heavy_apps.find((a) => a.pid === 20)?.ae).toBeUndefined();
    expect(scoped.heavy_apps.find((a) => a.pid === 10)?.ae).toBe(true);
    expect(scoped.heavy_apps.find((a) => a.pid === 30)?.ae).toBe(true);
    const unscoped = classifyResources(raw, {});
    expect(unscoped.heavy_apps.every((a) => a.ae === true)).toBe(true);
  });
});
