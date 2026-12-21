import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ckEnv, ckKeyArgs, ckPython, ckRuntime, lastAnswer, mapAnswer, runCkProbe, runCkSelftest, startCkKey, type CkEvent, type CkKeyRequest, type CkRuntimeOk } from "../src/segment/ck-run.js";
import { GpuQueue, processAlive, type GpuQueueOptions } from "../src/segment/gpu-queue.js";
import { defaultDeps, type GpuInfo, type InstallDeps, type SpawnLike } from "../src/segment/install.js";

// The runner runs the real child-process code against a fake helper (test/support/fake-ck-helper.mjs) started with
// Node: the same command line and JSON lines as chroma_key.py, no Python, no model, no GPU.
const FAKE = path.resolve(__dirname, "support", "fake-ck-helper.mjs");
const U1 = "GPU-11111111-1111-1111-1111-111111111111";
const U2 = "GPU-22222222-2222-2222-2222-222222222222";
const RTX5090: GpuInfo = { name: "NVIDIA GeForce RTX 5090", memory_mb: 32607, compute_capability: "12.0", driver: "590.1", uuid: U1 };
const RTX4090: GpuInfo = { name: "NVIDIA GeForce RTX 4090", memory_mb: 24564, compute_capability: "8.9", driver: "590.1", uuid: U2 };

const tmpDirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ckrun-"));
  tmpDirs.push(d);
  return d;
};
const jobs: { cancel(): void; promise: Promise<unknown> }[] = [];
afterEach(async () => {
  for (const j of jobs.splice(0)) {
    j.cancel();
    await j.promise.catch(() => undefined);
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

interface Rig {
  root: string;
  dataDir: string;
  runtime: CkRuntimeOk;
  queue: GpuQueue;
  frames(name: string, n: number): string;
  req(id: string, input: string, extra?: Partial<CkKeyRequest>): CkKeyRequest;
  spawns: { command: string; args: readonly string[]; options: childProcess.SpawnOptions }[];
  deps: Partial<InstallDeps>;
}

function rig(gpus: GpuInfo[] = [RTX5090, RTX4090], qo: Partial<GpuQueueOptions> = {}, depsEnv?: NodeJS.ProcessEnv): Rig {
  const root = tmp();
  const dataDir = tmp();
  const runtime: CkRuntimeOk = { ok: true, python: process.execPath, script: FAKE, ck: path.join(root, "ck"), root, pythonArgs: [] };
  const queue = new GpuQueue({ dataDir, probe: async () => gpus, pollMs: 20, ...qo });
  const spawns: Rig["spawns"] = [];
  const spawn: SpawnLike = (command, args, options) => {
    spawns.push({ command, args, options });
    return childProcess.spawn(command, args as string[], options);
  };
  return {
    root,
    dataDir,
    runtime,
    queue,
    spawns,
    deps: { spawn, ...(depsEnv ? { env: depsEnv } : {}) },
    frames(name, n) {
      const dir = path.join(root, "jobs", name, "input");
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `f_${String(i).padStart(5, "0")}.png`), "x");
      return dir;
    },
    req(id, input, extra = {}) {
      return { root, jobId: id, input, output: path.join(root, "jobs", id, "out"), format: "png16", temp: path.join(root, "jobs", id, "tmp"), name: id, ...extra };
    },
  };
}

function start(r: Rig, req: CkKeyRequest, env: Record<string, string> = {}, extra: Partial<Parameters<typeof startCkKey>[1]> = {}) {
  const events: CkEvent[] = [];
  const logs: string[] = [];
  const job = startCkKey(req, { queue: r.queue, runtime: r.runtime, deps: r.deps, env, onEvent: (e) => events.push(e), log: (_l, m) => logs.push(m), ...extra });
  jobs.push(job);
  return { job, events, logs };
}

describe("ckRuntime", () => {
  it("names the venv's Python for each platform", () => {
    expect(ckPython("C:\\seg", "win32")).toBe("C:\\seg\\ck\\venv\\Scripts\\python.exe");
    expect(ckPython("/seg", "linux")).toBe("/seg/ck/venv/bin/python");
  });

  it("is ok when the Python, the script, the code and the models are there", () => {
    const present = new Set(["/seg/ck/venv/bin/python", "/x/panel/tools/corridorkey/chroma_key.py", "/seg/ck/code/corridorkey", "/seg/ck/models"]);
    const r = ckRuntime("/seg", "linux", { script: "/x/panel/tools/corridorkey/chroma_key.py", exists: (p) => present.has(p) });
    expect(r).toEqual({ ok: true, python: "/seg/ck/venv/bin/python", script: "/x/panel/tools/corridorkey/chroma_key.py", ck: "/seg/ck", root: "/seg", pythonArgs: ["-I", "-u"] });
  });

  it("says what is missing", () => {
    const r = ckRuntime("/seg", "linux", { script: null, exists: () => false });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missing).toEqual(["python", "script", "code", "models"]);
    expect(r.message).toContain("its Python");
    expect(r.message).toContain("are missing");
    const one = ckRuntime("/seg", "linux", { script: "/s.py", exists: (p) => p !== "/seg/ck/models" });
    expect(one.ok === false && one.missing).toEqual(["models"]);
    expect(one.ok === false && one.message).toContain("its model files is missing");
  });

  it("finds the real script in the repo", () => {
    const r = ckRuntime(os.tmpdir(), process.platform, { exists: () => true });
    expect(r.ok && r.script.replace(/\\/g, "/")).toMatch(/panel\/tools\/corridorkey\/chroma_key\.py$/);
  });
});

describe("ckKeyArgs", () => {
  it("passes only what the request sets", () => {
    const a = ckKeyArgs("/seg/ck", { root: "/seg", jobId: "j", input: "/in", output: "/out", format: "exr", linear: true, temp: "/tmp/j" });
    expect(a).toEqual(["key", "--ck", "/seg/ck", "--input", "/in", "--output", "/out", "--format", "exr", "--temp", "/tmp/j", "--linear", "--outputs", "cutout,matte"]);
    const b = ckKeyArgs("/seg/ck", { root: "/seg", jobId: "j", input: "/in", output: "/out", format: "png16", temp: "/t", outputs: ["matte"], despill: 0.25, hintFirst: "/h.png", hintDir: "/hd", hintQuality: 0.9, fps: 25, reserveGb: 6, overshoot: 1.5, lowVram: "on", review: "/r.png", stats: "/s.json", name: "plate" });
    expect(b.slice(11)).toEqual(["--outputs", "matte", "--despill", "0.25", "--hint-first", "/h.png", "--hint-dir", "/hd", "--hint-quality", "0.9", "--fps", "25", "--reserve-gb", "6", "--overshoot", "1.5", "--low-vram", "on", "--review", "/r.png", "--stats", "/s.json", "--name", "plate"]);
  });
});

describe("ckEnv", () => {
  it("is a clean base plus the offline variables, the caches in the root and the card's pin", () => {
    const deps = { ...defaultDeps(), platform: "linux" as const, env: { PATH: "/home/me/bin:/usr/bin", HOME: "/home/me", HTTPS_PROXY: "http://proxy:3128", CUDA_VISIBLE_DEVICES: "1", PYTHONPATH: "/evil", HF_TOKEN: "secret" } };
    const e = ckEnv("/seg", U2, deps);
    expect(e).toMatchObject({ HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HOME: "/seg/ck/hf", TORCH_HOME: "/seg/torch", CUDA_CACHE_PATH: "/seg/cuda", PYTHONNOUSERSITE: "1", CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: U2, HTTPS_PROXY: "http://proxy:3128", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
    expect(e.PYTHONPATH).toBeUndefined();
    expect(e.HF_TOKEN).toBeUndefined();
    expect(e.HOME).toBe("/seg/tmp/home");
    expect(ckEnv("/seg", null, deps).CUDA_VISIBLE_DEVICES).toBeUndefined();
  });
});

describe("mapAnswer and lastAnswer", () => {
  it("types the helper's answers", () => {
    const ok = mapAnswer({ ok: true, name: "p", format: "exr", frames: 4, width: 8, height: 6, outputs: { matte: { dir: "/m", first: 0, count: 4, ext: "png", pattern: "p_matte_%05d.png" } }, chunk: 80, stride: 40, low_vram: true, vram_peak_gb: 12.5, device: "X", review_path: "/r.png" }, { uuid: U1, name: "G" });
    expect(ok).toMatchObject({ ok: true, name: "p", format: "exr", frames: 4, low_vram: true, vram_peak_gb: 12.5, review_path: "/r.png", stats_path: null, notes: [], gpu: { uuid: U1 } });
    expect(ok.ok && ok.outputs.matte?.pattern).toBe("p_matte_%05d.png");
    expect(mapAnswer({ ok: false, error: "out_of_memory", message: "m" }, null)).toEqual({ ok: false, error: "out_of_memory", message: "m", gpu: null });
    expect(mapAnswer({ ok: false }, null)).toMatchObject({ error: "failed" });
  });

  it("takes the last answer line and reports the events", () => {
    const events: CkEvent[] = [];
    const a = lastAnswer(["noise", '{"event":"phase","phase":"load"}', '{"event":"progress","phase":"write","done":1,"total":3}', '{"ok":false,"error":"x","message":"m"}', '{"ok":true,"iou":0.9}'], (e) => events.push(e));
    expect(a).toEqual({ ok: true, iou: 0.9 });
    expect(events).toEqual([
      { event: "phase", phase: "load" },
      { event: "progress", phase: "write", done: 1, total: 3 },
    ]);
    expect(lastAnswer(["{bad", "plain"])).toBeNull();
  });
});

describe("startCkKey", () => {
  it("runs a job on the fastest card with phase and progress events and returns the typed answer", async () => {
    const r = rig();
    const input = r.frames("job1", 5);
    const review = path.join(r.root, "jobs", "job1", "review.png");
    const stats = path.join(r.root, "jobs", "job1", "stats.json");
    const { job, events } = start(r, r.req("job1", input, { review, stats, format: "exr", linear: true, despill: 0.4 }));
    const res = await job.promise;
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.gpu).toEqual({ uuid: U1, name: "NVIDIA GeForce RTX 5090" });
    expect(res.frames).toBe(5);
    expect(res.outputs.cutout).toMatchObject({ count: 5, ext: "exr", first: 0 });
    expect(res.outputs.matte).toMatchObject({ ext: "png" });
    expect(fs.readdirSync(res.outputs.cutout!.dir)).toHaveLength(5);
    expect(fs.readdirSync(res.outputs.cutout!.dir)[0]).toBe("job1_cutout_00000.exr");
    expect(res.review_path).toBe(review);
    expect(fs.existsSync(review)).toBe(true);
    expect(JSON.parse(fs.readFileSync(stats, "utf8")).frames).toBe(5);
    expect(res.vram_peak_gb).toBe(11.5);
    // events: the card, the phases in order, one progress per frame
    expect(events[0]).toEqual({ event: "gpu", uuid: U1, name: "NVIDIA GeForce RTX 5090" });
    const phases = events.filter((e) => e.event === "phase").map((e) => (e as { phase: string }).phase);
    expect(phases.filter((p, i) => p !== phases[i - 1])).toEqual(["prepare", "load", "prepass", "windows", "write", "finish"]);
    const prog = events.filter((e) => e.event === "progress" && (e as { phase: string }).phase === "write");
    expect(prog.map((e) => (e as { done: number }).done)).toEqual([1, 2, 3, 4, 5]);
    expect(prog[4]).toMatchObject({ total: 5 });
    // the card went back
    expect((await r.queue.cards()).every((c) => c.state === "free")).toBe(true);
    expect(job.position()).toBe(0);
    expect(job.gpu()).toEqual({ uuid: U1, name: "NVIDIA GeForce RTX 5090" });
    // the command line carried the request
    const argv = JSON.parse(fs.readFileSync(path.join(r.root, "jobs", "job1", "out", "env.json"), "utf8")).argv as string[];
    expect(argv.slice(0, 3)).toEqual(["key", "--ck", path.join(r.root, "ck")]);
    expect(argv).toContain("--linear");
    expect(argv[argv.indexOf("--despill") + 1]).toBe("0.4");
  });

  it("starts the helper without a shell, by absolute path, with the card pinned, offline and a clean environment", async () => {
    const secretKey = "CK_TEST_SECRET";
    process.env[secretKey] = "do-not-pass";
    try {
      const r = rig([RTX5090, RTX4090], {}, { ...process.env, CUDA_VISIBLE_DEVICES: "1", PYTHONPATH: "/evil", [secretKey]: "do-not-pass" });
      const { job } = start(r, r.req("envjob", r.frames("envjob", 2), { prefer: "4090" }));
      const res = await job.promise;
      expect(res.ok).toBe(true);
      expect(r.spawns).toHaveLength(1);
      const s = r.spawns[0];
      expect(path.isAbsolute(s.command)).toBe(true);
      expect(s.options.shell).toBeFalsy();
      expect(s.options.windowsHide).toBe(true);
      expect(s.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
      const seen = JSON.parse(fs.readFileSync(path.join(r.root, "jobs", "envjob", "out", "env.json"), "utf8"));
      // pinned to the 4090 by UUID, in nvidia-smi's order; the person's own CUDA_VISIBLE_DEVICES is not passed
      expect(seen.cuda_visible_devices).toBe(U2);
      expect(seen.cuda_device_order).toBe("PCI_BUS_ID");
      expect(seen).toMatchObject({ hf_hub_offline: "1", transformers_offline: "1", pythonnousersite: "1" });
      expect(seen.hf_home).toBe(path.join(r.root, "ck", "hf"));
      expect(seen.torch_home).toBe(path.join(r.root, "torch"));
      expect(seen.cuda_cache_path).toBe(path.join(r.root, "cuda"));
      expect(seen.has_secret).toBe(false);
      // PATH is the system folders only: no PATH search can find another Python (or this Node)
      expect(String(seen.path).toLowerCase()).not.toContain(path.dirname(process.execPath).toLowerCase());
      expect(seen.temp).toBe(path.join(r.root, "tmp"));
    } finally {
      delete process.env[secretKey];
    }
  });

  it("runs two jobs on two cards at once and gives a third the first card that frees", async () => {
    const r = rig();
    // job a is short, job b long: a's card frees first
    const { job: a, events: ea } = start(r, r.req("a", r.frames("a", 2)), { FAKE_CK_FRAME_MS: "60" });
    const { job: b, events: eb } = start(r, r.req("b", r.frames("b", 14)), { FAKE_CK_FRAME_MS: "60" });
    const { job: c, events: ec } = start(r, r.req("c", r.frames("c", 2)), { FAKE_CK_FRAME_MS: "60" });
    await waitFor(() => ea.some((e) => e.event === "gpu") && eb.some((e) => e.event === "gpu"));
    // both run at once on different cards; c is queued behind them
    expect(a.gpu()!.uuid).not.toBe(b.gpu()!.uuid);
    expect(c.gpu()).toBeNull();
    expect(c.position()).toBe(1);
    expect(ec[0]).toEqual({ event: "queued", position: 1 });
    const ra = await a.promise;
    const rc = await c.promise;
    expect(ra.ok && rc.ok).toBe(true);
    // c took the card a gave back, while b was still running
    expect(c.gpu()!.uuid).toBe(a.gpu()!.uuid);
    expect(eb.filter((e) => e.event === "progress" && (e as { phase: string }).phase === "write").length).toBeLessThan(14);
    expect((await b.promise).ok).toBe(true);
    expect((await r.queue.cards()).every((x) => x.state === "free")).toBe(true);
  });

  it("does not use a card that another live process holds", async () => {
    const dataDir = tmp();
    const locks = path.join(dataDir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(path.join(locks, `${U1}.json`), JSON.stringify({ pid: 4242, job: "other-ae", at: new Date().toISOString() }));
    const r = rig([RTX5090, RTX4090], { dataDir, pid: 1111, pidAlive: (pid) => pid === 4242 || processAlive(pid) });
    const { job } = start(r, r.req("x", r.frames("x", 2)));
    const res = await job.promise;
    expect(res.ok && res.gpu?.uuid).toBe(U2);
  });

  it("fails with no_gpu and gpu_not_found from the queue, and runtime_missing without a runtime", async () => {
    const none = rig([]);
    expect(await start(none, none.req("n", none.frames("n", 1))).job.promise).toMatchObject({ ok: false, error: "no_gpu" });
    const r = rig();
    expect(await start(r, r.req("g", r.frames("g", 1), { prefer: "A100" })).job.promise).toMatchObject({ ok: false, error: "gpu_not_found" });
    const root = tmp();
    const job = startCkKey({ root, jobId: "m", input: "/in", output: "/out", format: "png16", temp: "/t" }, { queue: r.queue });
    expect(await job.promise).toMatchObject({ ok: false, error: "runtime_missing", message: expect.stringContaining("not installed") });
    expect(job.position()).toBe(0);
  });

  it("cancels a job that is waiting for a card: the line moves, the running job is untouched", async () => {
    const r = rig([RTX5090]);
    const { job: a, events: ea } = start(r, r.req("a", r.frames("a", 12)), { FAKE_CK_FRAME_MS: "40" });
    const { job: b } = start(r, r.req("b", r.frames("b", 2)));
    const { job: c } = start(r, r.req("c", r.frames("c", 2)));
    await waitFor(() => ea.some((e) => e.event === "gpu"));
    expect([a.position(), b.position(), c.position()]).toEqual([0, 1, 2]);
    b.cancel();
    expect(await b.promise).toMatchObject({ ok: false, error: "cancelled", gpu: null });
    expect(c.position()).toBe(1);
    expect((await a.promise).ok).toBe(true);
    expect((await c.promise).ok).toBe(true);
  });

  it("kills a running job's process on cancel, clears its scratch folder and frees the card for the next job", async () => {
    const r = rig([RTX5090]);
    const { job: a, events: ea, logs } = start(r, r.req("a", r.frames("a", 200)), { FAKE_CK_FRAME_MS: "100" });
    const { job: b, events: eb } = start(r, r.req("b", r.frames("b", 2)));
    await waitFor(() => ea.filter((e) => e.event === "progress" && (e as { phase: string }).phase === "write").length >= 2);
    const pid = Number(/pid (\d+)/.exec(logs.find((l) => l.includes("started")) ?? "")?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(processAlive(pid)).toBe(true);
    expect(fs.existsSync(path.join(r.root, "jobs", "a", "tmp", "up"))).toBe(true);
    expect(b.position()).toBe(1);
    a.cancel();
    const res = await a.promise;
    expect(res).toMatchObject({ ok: false, error: "cancelled" });
    await waitFor(() => !processAlive(pid));
    expect(fs.existsSync(path.join(r.root, "jobs", "a", "tmp", "up"))).toBe(false);
    // the card went to the job that was waiting, which ran to its end
    expect((await b.promise).ok).toBe(true);
    expect(eb.find((e) => e.event === "gpu")).toMatchObject({ uuid: U1 });
    expect((await r.queue.cards())[0].state).toBe("free");
    // a second cancel and one after the end do nothing
    a.cancel();
    b.cancel();
  }, 20000);

  it("ends a cancelled job and frees its card even if the helper's `close` never fires", async () => {
    const r = rig([RTX5090]);
    const real = r.deps.spawn as SpawnLike;
    // the key helper's child never reports `close` (a grandchild holding the pipes open); other spawns (taskkill) are untouched
    r.deps.spawn = (command, args, options) => {
      const child = real(command, args, options);
      if (command === process.execPath) {
        const once = child.once.bind(child);
        child.once = ((ev: string, fn: (...a: unknown[]) => void) => (ev === "close" ? child : once(ev, fn))) as typeof child.once;
      }
      return child;
    };
    const { job, logs } = start(r, r.req("stuck", r.frames("stuck", 200)), { FAKE_CK_FRAME_MS: "100" });
    await waitFor(() => logs.some((l) => l.includes("started")));
    job.cancel();
    const res = await Promise.race([job.promise, settle(6000).then(() => "still running" as const)]);
    expect(res).toMatchObject({ ok: false, error: "cancelled" });
    expect((await r.queue.cards())[0].state).toBe("free");
  }, 20000);

  it("names the log file in a failure message that quotes the helper's last output", async () => {
    const r = rig([RTX5090]);
    const res = await start(r, r.req("crash2", r.frames("crash2", 6)), { FAKE_CK_CRASH: "1" }).job.promise;
    expect(!res.ok && res.message).toContain(`The full log is ${path.join(r.root, "logs", "ck-crash2.log")}.`);
  });

  it("maps the helper's error answers, with the out-of-memory advice", async () => {
    const r = rig();
    const oom = await start(r, r.req("oom", r.frames("oom", 3)), { FAKE_CK_OOM: "1" }).job.promise;
    expect(oom).toMatchObject({ ok: false, error: "out_of_memory", message: expect.stringContaining("resolution") });
    const w = await start(r, r.req("w", r.frames("w", 3)), { FAKE_CK_FAIL: "weights_missing" }).job.promise;
    expect(w).toMatchObject({ ok: false, error: "weights_missing", gpu: { uuid: U1 } });
    const bad = await start(r, r.req("bad", path.join(r.root, "no-such-folder"))).job.promise;
    expect(bad).toMatchObject({ ok: false, error: "bad_input" });
    expect((await r.queue.cards()).every((c) => c.state === "free")).toBe(true);
  });

  it("fails a process that ends with no answer, with the end of its stderr, and frees the card", async () => {
    const r = rig([RTX5090]);
    const { job, events } = start(r, r.req("crash", r.frames("crash", 6)), { FAKE_CK_CRASH: "1" });
    const res = await job.promise;
    expect(res).toMatchObject({ ok: false, error: "failed", message: expect.stringContaining("stopped without an answer (exit code 3)") });
    expect(!res.ok && res.message).toContain("crashing on purpose");
    expect(events.filter((e) => e.event === "progress").length).toBeGreaterThan(0);
    expect((await r.queue.cards())[0].state).toBe("free");
    // its stderr is in the log
    expect(fs.readFileSync(path.join(r.root, "logs", "ck-crash.log"), "utf8")).toContain("crashing on purpose");
    // and the next job can use the card
    expect((await start(r, r.req("after", r.frames("after", 1))).job.promise).ok).toBe(true);
  });

  it("ignores stdout lines that are not JSON, and rotates a log that grows past its limit", async () => {
    const r = rig([RTX5090]);
    const { job } = start(r, r.req("noisy", r.frames("noisy", 2)), { FAKE_CK_NOISE: "1", FAKE_CK_LOG: "y".repeat(400) }, { logMaxBytes: 300 });
    expect((await job.promise).ok).toBe(true);
    const log = path.join(r.root, "logs", "ck-noisy.log");
    expect(fs.readFileSync(log, "utf8")).toContain("this line is not json");
    expect(fs.existsSync(`${log}.1`) || fs.statSync(log).size < 600).toBe(true);
  });

  it("stops a job that runs past its time limit", async () => {
    const r = rig([RTX5090]);
    const { job } = start(r, r.req("slow", r.frames("slow", 100), { timeoutMs: 400 }), { FAKE_CK_FRAME_MS: "200" });
    const res = await job.promise;
    expect(res).toMatchObject({ ok: false, error: "timeout" });
    expect((await r.queue.cards())[0].state).toBe("free");
  }, 20000);

  it("reports a Python that cannot be started", async () => {
    const r = rig([RTX5090]);
    const runtime: CkRuntimeOk = { ...r.runtime, python: path.join(r.root, "no-such-python.exe") };
    const events: CkEvent[] = [];
    const job = startCkKey(r.req("nope", r.frames("nope", 1)), { queue: r.queue, runtime, deps: r.deps, onEvent: (e) => events.push(e) });
    jobs.push(job);
    expect(await job.promise).toMatchObject({ ok: false, error: "spawn_failed" });
    expect((await r.queue.cards())[0].state).toBe("free");
  });
});

describe("runCkProbe and runCkSelftest", () => {
  it("probe answers the helper's probe", async () => {
    const r = rig();
    const res = await runCkProbe(r.root, { runtime: r.runtime, gpuUuid: U1 });
    expect(res).toMatchObject({ ok: true, device: "Fake GPU", weights_ok: true });
    expect((res as { env: { cuda_visible_devices: string } }).env.cuda_visible_devices).toBe(U1);
  });

  it("probe reports a broken runtime, and a missing one", async () => {
    const r = rig();
    expect(await runCkProbe(r.root, { runtime: r.runtime, env: { FAKE_CK_PROBE_BAD: "1" } })).toMatchObject({ ok: false, error: "import_failed" });
    expect(await runCkProbe(r.root)).toMatchObject({ ok: false, error: "runtime_missing" });
    const dead: CkRuntimeOk = { ...r.runtime, python: path.join(r.root, "missing.exe") };
    expect(await runCkProbe(r.root, { runtime: dead })).toMatchObject({ ok: false, error: "spawn_failed" });
  });

  it("selftest runs on the card it is given, passes its limits and reports events", async () => {
    const r = rig();
    const events: CkEvent[] = [];
    const res = await runCkSelftest(r.root, U2, { runtime: r.runtime, secondsLimit: 90, reserveGb: 3, onEvent: (e) => events.push(e) });
    expect(res).toMatchObject({ ok: true, iou: 0.97, device: "Fake GPU", vram_peak_gb: 9.5 });
    expect((res as { env: { cuda_visible_devices: string; argv: string[] } }).env.cuda_visible_devices).toBe(U2);
    expect((res as { env: { argv: string[] } }).env.argv).toEqual(["selftest", "--ck", path.join(r.root, "ck"), "--seconds-limit", "90", "--reserve-gb", "3"]);
    expect(events.map((e) => (e as { phase: string }).phase)).toEqual(["prepare", "load"]);
  });

  it("selftest maps failures and times out", async () => {
    const r = rig();
    expect(await runCkSelftest(r.root, U1, { runtime: r.runtime, env: { FAKE_CK_FAIL: "cuda_missing" } })).toMatchObject({ ok: false, error: "cuda_missing" });
    expect(await runCkSelftest(r.root, U1, { runtime: r.runtime, env: { FAKE_CK_FRAME_MS: "5000" }, timeoutMs: 300 })).toMatchObject({ ok: false, error: "timeout" });
  }, 20000);
});
