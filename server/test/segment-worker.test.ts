import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onSegmentShutdown, SegmentWorker, SegmentWorkerError, segmentWorkers, shutdownSegment, type WorkerMessage } from "../src/segment/worker.js";

// The worker runs the real child-process code against a fake helper (test/support/fake-segment-helper.mjs) started
// with Node: the same JSON-lines protocol, no Python.
const FAKE = path.resolve(__dirname, "support", "fake-segment-helper.mjs");

const tmpDirs: string[] = [];
const workers: SegmentWorker[] = [];
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-segw-${tag}-`));
  tmpDirs.push(d);
  return d;
};

function worker(env: Record<string, string> = {}, extra: Partial<ConstructorParameters<typeof SegmentWorker>[0]> = {}) {
  const root = tmp("root");
  const w = new SegmentWorker({ python: process.execPath, helper: FAKE, pythonArgs: [], root, env, startTimeoutMs: 10_000, stopGraceMs: 2000, ...extra });
  workers.push(w);
  return { w, root };
}

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("SegmentWorker", () => {
  it("starts with a ping, passes the helper's environment, and answers a segment job with progress and a final line", async () => {
    const { w, root } = worker();
    const probe = await w.start();
    expect(probe).toMatchObject({ ok: true, device: "cpu", default_model: "large" });
    // HF_HOME is the helper's own, inside segRoot
    expect(probe.hf_home).toBe(path.join(root, "hf"));
    expect(w.running).toBe(true);
    expect(w.info).toBe(probe);
    const events: WorkerMessage[] = [];
    let sent = "";
    const res = await w.segment({ frames: 6, objects: [{ id: 1, name: "hand" }] }, (e) => events.push(e), (id) => (sent = id));
    expect(res).toMatchObject({ ok: true, frames: 6 });
    expect(res.id).toBe(sent);
    expect(events[0]).toMatchObject({ event: "queued", position: 0 });
    const progress = events.filter((e) => e.event === "progress" && e.phase === "forward");
    expect(progress.length).toBe(6);
    expect(progress[5]).toMatchObject({ done: 6, total: 6 });
    // a second start reuses the process
    await w.start();
    expect(w.starts).toBe(1);
  });

  it("writes the helper's stderr to logs/worker.log, rotated past the size limit, and keeps its tail", async () => {
    const { w, root } = worker({ FAKE_SEG_LOG: "x".repeat(300) }, { logMaxBytes: 200 });
    await w.start();
    const log = path.join(root, "logs", "worker.log");
    await waitFor(() => fs.existsSync(`${log}.1`) || (fs.existsSync(log) && fs.readFileSync(log, "utf8").includes("idle")));
    const all = (fs.existsSync(`${log}.1`) ? fs.readFileSync(`${log}.1`, "utf8") : "") + fs.readFileSync(log, "utf8");
    expect(all).toContain("fake helper: xxxx");
    expect(w.stderr).toContain("fake helper");
  });

  it("cancels a running job at its next frame", async () => {
    const { w } = worker({ FAKE_SEG_FRAME_MS: "40" });
    let id = "";
    let seen = 0;
    const p = w.segment({ frames: 200, objects: [] }, (e) => {
      if (e.event === "progress") seen++;
    }, (rid) => (id = rid));
    await waitFor(() => seen >= 2);
    expect(w.cancel(id)).toBe(true);
    const res = await p;
    expect(res).toMatchObject({ ok: false, error: "cancelled" });
    expect(seen).toBeLessThan(50);
    expect(w.cancel("w999")).toBe(false);
  });

  it("restarts once after a crash and sends the job again", async () => {
    const counter = path.join(tmp("c"), "crash");
    fs.writeFileSync(counter, "1");
    const { w } = worker({ FAKE_SEG_CRASH_FILE: counter });
    const res = await w.segment({ frames: 8, objects: [] });
    expect(res).toMatchObject({ ok: true, frames: 8 });
    expect(w.starts).toBe(2);
  });

  it("fails a job whose helper crashes again after the restart, with the end of its stderr", async () => {
    const counter = path.join(tmp("c"), "crash");
    fs.writeFileSync(counter, "5");
    const { w } = worker({ FAKE_SEG_CRASH_FILE: counter });
    const err = await w.segment({ frames: 8, objects: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SegmentWorkerError);
    expect((err as SegmentWorkerError).code).toBe("worker_crashed");
    expect((err as Error).message).toMatch(/again after a restart/);
    expect((err as Error).message).toMatch(/crashing on purpose/);
  });

  it("is stopped by the helper when idle, and the next request starts it again", async () => {
    const { w } = worker({}, { idleSeconds: 0.3 });
    await w.start();
    const pid = w.pid;
    await waitFor(() => !w.running);
    const res = await w.request("ping");
    expect(res.ok).toBe(true);
    expect(w.starts).toBe(2);
    expect(w.pid).not.toBe(pid);
  });

  it("stops with quit, and fails what it had in flight as stopped", async () => {
    const { w } = worker({ FAKE_SEG_FRAME_MS: "50" });
    await w.start();
    const p = w.segment({ frames: 400, objects: [] }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 100));
    await w.stop();
    expect(w.running).toBe(false);
    const res = await p;
    // the helper answers the cancelled job before it exits, or the exit fails it as stopped
    if (res instanceof SegmentWorkerError) expect(res.code).toBe("stopped");
    else expect(res).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("refuses a Python that cannot run the helper (probe not ok), one that does not answer, and one that does not exist", async () => {
    const bad = worker({ FAKE_SEG_PROBE_BAD: "1" }).w;
    const e1 = await bad.start().catch((e: unknown) => e);
    expect((e1 as SegmentWorkerError).code).toBe("runtime_broken");
    expect((e1 as Error).message).toMatch(/torch could not be imported/);
    const slow = worker({ FAKE_SEG_PING_MS: "3000" }, { startTimeoutMs: 300 }).w;
    const e2 = await slow.start().catch((e: unknown) => e);
    expect((e2 as SegmentWorkerError).code).toBe("start_timeout");
    await waitFor(() => !slow.running);
    const none = worker({}, { python: path.join(tmp("x"), "no-python.exe") }).w;
    const e3 = await none.start().catch((e: unknown) => e);
    expect((e3 as SegmentWorkerError).code).toBe("spawn_failed");
    expect(none.running).toBe(false);
  });

  it("fails a request that outlives its deadline as worker_timeout, kills the helper, and does not send it again", async () => {
    // a helper that hangs: 5 s a frame
    const { w } = worker({ FAKE_SEG_FRAME_MS: "5000" });
    const err = await w.segment({ frames: 3, objects: [] }, undefined, undefined, { timeoutMs: 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SegmentWorkerError);
    expect((err as SegmentWorkerError).code).toBe("worker_timeout");
    await waitFor(() => !w.running);
    await new Promise((r) => setTimeout(r, 300));
    // not restarted for the timed-out job, nothing left in flight
    expect(w.starts).toBe(1);
    expect(w.busy).toBe(false);
    // a later request starts a new helper
    expect((await w.request("ping")).ok).toBe(true);
    expect(w.starts).toBe(2);
  });

  it("a request that finishes within its deadline is not cut short", async () => {
    const { w } = worker();
    const res = await w.segment({ frames: 4, objects: [] }, undefined, undefined, { timeoutMs: 5000 });
    expect(res).toMatchObject({ ok: true, frames: 4 });
    await new Promise((r) => setTimeout(r, 100));
    expect(w.running).toBe(true);
  });

  describe("a request queued behind another job", () => {
    it("does not time out while it waits, and is answered once the first job is done", async () => {
      const { w } = worker();
      await w.start();
      // the first job runs ~1.2 s with no deadline; the second has 300 ms and waits behind it
      const first = w.segment({ frames: 12, frame_ms: 100, objects: [] });
      let queuedAt = -1;
      const second = w.segment({ frames: 1, frame_ms: 10, objects: [] }, (e) => {
        if (e.event === "queued") queuedAt = Number(e.position);
      }, undefined, { timeoutMs: 300 });
      expect(await first).toMatchObject({ ok: true, frames: 12 });
      expect(await second).toMatchObject({ ok: true, frames: 1 });
      expect(queuedAt).toBe(1);
      expect(w.starts).toBe(1);
    });

    it("times out once it has started and hangs, and then kills the helper", async () => {
      const { w } = worker();
      await w.start();
      const first = w.segment({ frames: 3, frame_ms: 100, objects: [] });
      const hung = w.segment({ frames: 3, frame_ms: 5000, objects: [] }, undefined, undefined, { timeoutMs: 400 }).catch((e: unknown) => e);
      expect(await first).toMatchObject({ ok: true });
      const err = await hung;
      expect((err as SegmentWorkerError).code).toBe("worker_timeout");
      await waitFor(() => !w.running);
    });

    it("the running job's own deadline still kills the helper while another request waits", async () => {
      const { w } = worker();
      await w.start();
      const running = w.segment({ frames: 3, frame_ms: 5000, objects: [] }, undefined, undefined, { timeoutMs: 300 }).catch((e: unknown) => e);
      const waiting = w.segment({ frames: 1, objects: [] }, undefined, undefined, { timeoutMs: 300 }).catch((e: unknown) => e);
      expect(((await running) as SegmentWorkerError).code).toBe("worker_timeout");
      // the waiting request is not lost: the exit sent it again to a new helper
      expect(await waiting).toMatchObject({ ok: true });
      expect(w.starts).toBe(2);
    });
  });

  it("allows the first start of a session longer than later ones", async () => {
    // the helper answers its ping after 600 ms: past startTimeoutMs, within the first start's allowance
    const { w } = worker({ FAKE_SEG_PING_MS: "600" }, { startTimeoutMs: 200, firstStartTimeoutMs: 5000 });
    expect((await w.start()).ok).toBe(true);
    await w.stop();
    const again = await w.start().catch((e: unknown) => e);
    expect((again as SegmentWorkerError).code).toBe("start_timeout");
    // the first start after an install is cold again
    const { w: w2 } = worker({ FAKE_SEG_PING_MS: "600" }, { startTimeoutMs: 200, firstStartTimeoutMs: 5000 });
    await w2.start();
    w2.invalidate();
    expect((await w2.start()).ok).toBe(true);
  });

  it("rejects a request it cannot send instead of leaving it waiting", async () => {
    const { w } = worker();
    await w.start();
    // the helper's input is gone, its exit not seen yet
    (w as any).child.stdin.destroy();
    const err = await Promise.race([w.request("ping").catch((e: unknown) => e), new Promise((r) => setTimeout(() => r("hung"), 3000))]);
    expect(err).toBeInstanceOf(SegmentWorkerError);
    expect((err as SegmentWorkerError).code).toBe("worker_crashed");
    expect(w.busy).toBe(false);
  });

  it("knows which runtime it serves", () => {
    const { w, root } = worker();
    expect(w.matches({ python: process.execPath, helper: FAKE, root })).toBe(true);
    expect(w.matches({ python: process.execPath, helper: FAKE, root: root + "x" })).toBe(false);
  });

  it("a helper that exits before its first answer cannot run: runtime_broken, named, after one start", async () => {
    const { w } = worker({ FAKE_SEG_DIE_AT_START: "1" });
    const err = await w.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SegmentWorkerError);
    expect((err as SegmentWorkerError).code).toBe("runtime_broken");
    expect((err as Error).message).toMatch(/exited with code 103 before answering its first ping/);
    expect((err as Error).message).toContain(process.execPath);
    expect((err as Error).message).not.toMatch(/again after a restart/);
    expect(w.starts).toBe(1);
    await waitFor(() => w.stderr.includes("No Python at"));
  });

  it("a cancel while the helper restarts after a crash ends the job instead of sending it again", async () => {
    const counter = path.join(tmp("c"), "crash");
    fs.writeFileSync(counter, "1");
    // The restarted helper answers its ping after 1.5 s: the window between the crash and the restart.
    const { w } = worker({ FAKE_SEG_CRASH_FILE: counter, FAKE_SEG_RESTART_PING_MS: "1500" });
    let id = "";
    let afterCancel = 0;
    let cancelled = false;
    const p = w.segment({ frames: 40, objects: [] }, (e) => {
      if (e.event === "progress" && cancelled) afterCancel++;
    }, (rid) => (id = rid));
    await waitFor(() => w.starts === 2);
    expect(w.busy).toBe(true);
    cancelled = true;
    expect(w.cancel(id)).toBe(true);
    const res = await p;
    expect(res).toMatchObject({ ok: false, error: "cancelled" });
    expect(afterCancel).toBe(0);
    expect(w.busy).toBe(false);
    // The restarted helper serves the next request.
    expect(await w.segment({ frames: 2, objects: [] })).toMatchObject({ ok: true, frames: 2 });
    expect(w.starts).toBe(2);
  });

  it("starts an idle helper again once its model cache changed, so the probe sees new weights; a busy one keeps going", async () => {
    const { w, root } = worker({ FAKE_SEG_FRAME_MS: "20" });
    const first = await w.start();
    expect(first.models).toMatchObject({ large: false });
    expect(first.hf_hub_cache).toBe(path.join(root, "hf", "hub"));
    // Weights fetched while the helper runs (an install, or a fetch by hand).
    const snap = path.join(root, "hf", "hub", "models--facebook--sam2.1-hiera-large", "snapshots", "665f8e2");
    fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, "model.safetensors"), "w");
    const second = await w.start();
    expect(w.starts).toBe(2);
    expect(second.models).toMatchObject({ large: true });
    expect(await w.start()).toBe(second);
    expect(w.starts).toBe(2);
    // A helper with a run in flight is never restarted under it.
    const run = w.segment({ frames: 30, objects: [] });
    await waitFor(() => w.busy);
    fs.mkdirSync(path.join(root, "hf", "hub", "models--facebook--sam2.1-hiera-tiny", "snapshots", "de431c4"), { recursive: true });
    expect(await w.start()).toBe(second);
    expect(w.starts).toBe(2);
    expect(await run).toMatchObject({ ok: true });
    await w.start();
    expect(w.starts).toBe(3);
    // invalidate() (ae_segment_setup after an install) does the same without a change on disk.
    w.invalidate();
    await w.start();
    expect(w.starts).toBe(4);
  });

  it("starts the helper on the GPU pickGpu names, unless the panel's environment already names one", async () => {
    const uuid = "GPU-11111111-2222-3333-4444-555555555555";
    const clean = { ...process.env };
    for (const k of Object.keys(clean)) if (/^cuda_(visible_devices|device_order)$/i.test(k)) delete clean[k];
    const pinned = worker({}, { baseEnv: clean, pickGpu: async () => uuid });
    expect(await pinned.w.start()).toMatchObject({ cuda_visible_devices: uuid, cuda_device_order: "PCI_BUS_ID" });
    const theirs = worker({}, { baseEnv: { ...clean, CUDA_VISIBLE_DEVICES: "1" }, pickGpu: async () => uuid });
    expect(await theirs.w.start()).toMatchObject({ cuda_visible_devices: "1", cuda_device_order: null });
    // nvidia-smi failing, or no NVIDIA GPU: unpinned, as before.
    const failed = worker({}, { baseEnv: clean, pickGpu: async () => Promise.reject(new Error("nvidia-smi: not found")) });
    expect(await failed.w.start()).toMatchObject({ cuda_visible_devices: null });
    const none = worker({}, { baseEnv: clean, pickGpu: async () => null });
    expect(await none.w.start()).toMatchObject({ cuda_visible_devices: null });
  });

  it("starts nothing when it is stopped while the GPU is being asked for", async () => {
    let answer!: (v: string | null) => void;
    const { w } = worker({}, { pickGpu: () => new Promise<string | null>((r) => (answer = r)) });
    const started = w.start();
    await w.stop();
    answer("GPU-11111111-2222-3333-4444-555555555555");
    await expect(started).rejects.toMatchObject({ code: "stopped" });
    expect(w.starts).toBe(0);
  });

  it("keeps the helper's model cache inside segRoot whatever the panel's environment says", async () => {
    const elsewhere = tmp("elsewhere");
    const { w, root } = worker({}, { baseEnv: { ...process.env, HUGGINGFACE_HUB_CACHE: elsewhere, HF_HUB_CACHE: path.join(elsewhere, "hub"), HF_HOME: elsewhere } });
    const probe = await w.start();
    expect(probe.hf_home).toBe(path.join(root, "hf"));
    expect(probe.hf_hub_cache).toBe(path.join(root, "hf", "hub"));
    expect(probe.inherited_hub_cache).toBeNull();
  });

  it("deletes the frames of runs cut short earlier when it starts, sparing recent ones and the rest of the job folder", async () => {
    const { w, root } = worker();
    const old = path.join(root, "jobs", "seg_old", "frames");
    const recent = path.join(root, "jobs", "seg_recent", "frames");
    for (const d of [old, recent]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "f_00000.png"), "x");
    }
    fs.writeFileSync(path.join(root, "jobs", "seg_old", "stats.json"), "{}");
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
    await w.start();
    await waitFor(() => !fs.existsSync(old));
    expect(fs.existsSync(path.join(root, "jobs", "seg_old", "stats.json"))).toBe(true);
    expect(fs.existsSync(path.join(recent, "f_00000.png"))).toBe(true);
  });

  it("shutdownSegment runs the shutdown hooks and kills every helper without restarting it; what was in flight fails as stopped", async () => {
    const logs: Array<[string, string]> = [];
    const a = worker({ FAKE_SEG_FRAME_MS: "50" }, { log: (level: string, msg: string) => logs.push([level, msg]) }).w;
    const b = worker().w;
    await Promise.all([a.start(), b.start()]);
    expect(segmentWorkers()).toEqual(expect.arrayContaining([a, b]));
    let hooks = 0;
    const off = onSegmentShutdown(() => hooks++);
    const inFlight = a.segment({ frames: 400, objects: [] }).catch((e: unknown) => e);
    await waitFor(() => a.busy);
    shutdownSegment();
    off();
    expect(hooks).toBe(1);
    const err = await inFlight;
    expect((err as SegmentWorkerError).code).toBe("stopped");
    await waitFor(() => !a.running && !b.running);
    await new Promise((r) => setTimeout(r, 200));
    expect([a.starts, b.starts]).toEqual([1, 1]);
    expect(segmentWorkers()).not.toContain(a);
    expect(segmentWorkers()).not.toContain(b);
    // a helper the panel killed on purpose is logged as stopped, not as a crash (no yellow line on every reload)
    expect(logs.filter(([, m]) => !m.startsWith("segment helper started"))).toEqual([["info", expect.stringMatching(/^segment helper stopped \(/)]]);
    shutdownSegment();
    expect(hooks).toBe(1);
  });
});
