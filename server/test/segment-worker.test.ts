import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SegmentWorker, SegmentWorkerError, type WorkerMessage } from "../src/segment/worker.js";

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
    const progress = events.filter((e) => e.event === "progress");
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

  it("knows which runtime it serves", () => {
    const { w, root } = worker();
    expect(w.matches({ python: process.execPath, helper: FAKE, root })).toBe(true);
    expect(w.matches({ python: process.execPath, helper: FAKE, root: root + "x" })).toBe(false);
  });
});
