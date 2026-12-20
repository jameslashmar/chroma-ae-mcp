import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_JOB_WAIT_S, newSegJobId, SegmentJobs } from "../src/segment/jobs.js";
import { frameName, gpuPinEnv, helperEnv, helperSpawnEnv, HELPER_SCRIPT, jobDir, locateHelper, managedPython, pruneJobs, resolveRuntime, segRoot, sweepJobFrames, workerLogPath } from "../src/segment/paths.js";
import { DEFAULT_SETTINGS, isSegmentModel, SettingsStore } from "../src/settings.js";
import { clampWaitSeconds, MAX_WAIT_SECONDS, waitForChange } from "../src/wait-for-change.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-segj-${tag}-`));
  tmpDirs.push(d);
  return d;
};

describe("SegmentJobs", () => {
  it("tracks a job from running to done, and a waiting call ends when it finishes", async () => {
    const jobs = new SegmentJobs();
    const job = jobs.create("segment", { x: 1 });
    expect(job.id).toMatch(/^seg_[a-z0-9]+_[0-9a-f]{6}$/);
    expect(job.state).toBe("running");
    jobs.progress(job.id, { phase: "forward", done: 3, total: 10 });
    expect(jobs.get(job.id)!.progress).toEqual({ phase: "forward", done: 3, total: 10 });
    setTimeout(() => jobs.finish(job.id, "done", { result: { ok: true } }), 50);
    const t0 = Date.now();
    const w = await jobs.wait(job.id, 5);
    expect(w.changed).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(jobs.get(job.id)).toMatchObject({ state: "done", result: { ok: true } });
    // a finished job is not waited for, and the first end wins
    expect((await jobs.wait(job.id, 5)).waited_ms).toBe(0);
    expect(jobs.finish(job.id, "failed", { error: { code: "x", message: "y" } })).toBe(false);
    jobs.progress(job.id, { phase: "write", done: 1, total: 1 });
    expect(jobs.get(job.id)!.progress!.phase).toBe("forward");
    expect((await jobs.wait("nope", 5)).changed).toBe(false);
  });

  it("wakes waiting calls on progress without ending them, and gives up after the time", async () => {
    const jobs = new SegmentJobs();
    const job = jobs.create("segment", {});
    let wakes = 0;
    const off = jobs.onUpdate(() => wakes++);
    const timer = setInterval(() => jobs.progress(job.id, { phase: "forward", done: wakes, total: 100 }), 10);
    const w = await jobs.wait(job.id, 0.2, 50);
    clearInterval(timer);
    off();
    expect(w.changed).toBe(false);
    expect(w.waited_ms).toBeGreaterThanOrEqual(150);
    expect(wakes).toBeGreaterThan(3);
  });

  it("keeps the newest finished jobs and every running one", () => {
    const jobs = new SegmentJobs(2);
    const run = jobs.create("segment", {}, "seg_running");
    for (let i = 0; i < 5; i++) {
      const j = jobs.create("segment", {}, `seg_${i}`);
      jobs.finish(j.id, "done");
    }
    const ids = jobs.list().map((j) => j.id);
    expect(ids).toContain(run.id);
    expect(ids.length).toBe(3);
    expect(MAX_JOB_WAIT_S).toBe(60);
    expect(newSegJobId()).not.toBe(newSegJobId());
  });
});

describe("waitForChange cap", () => {
  it("keeps 30 s for the existing callers and takes a larger cap when asked", async () => {
    expect(clampWaitSeconds(45)).toBe(MAX_WAIT_SECONDS);
    expect(clampWaitSeconds(45, 60)).toBe(45);
    expect(clampWaitSeconds(90, 60)).toBe(60);
    expect(clampWaitSeconds(-1, 60)).toBe(0);
    const r = await waitForChange({ seconds: 0.05, maxSeconds: 60, changed: () => false, tickMs: 10 });
    expect(r.changed).toBe(false);
  });
});

describe("segment paths", () => {
  it("puts everything under <data dir>/seg unless segment.root says otherwise", () => {
    expect(segRoot(null, "D:/data")).toBe(path.join("D:/data", "seg"));
    expect(segRoot({ root: "E:/seg" }, "D:/data")).toBe("E:/seg");
    expect(managedPython("R", "win32")).toBe(path.win32.join("R", "venv", "Scripts", "python.exe"));
    expect(managedPython("R", "darwin")).toBe(path.posix.join("R", "venv", "bin", "python"));
    expect(managedPython("R")).toBe(path.join("R", "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"])));
    expect(jobDir("R", "seg_1")).toBe(path.join("R", "jobs", "seg_1"));
    expect(workerLogPath("R")).toBe(path.join("R", "logs", "worker.log"));
    expect(frameName(7)).toBe("f_00007.png");
    const env = helperEnv("R");
    expect(env).toMatchObject({ HF_HOME: path.join("R", "hf"), HF_HUB_OFFLINE: "1", PYTHONUNBUFFERED: "1", PYTORCH_ENABLE_MPS_FALLBACK: "1", HF_HUB_DISABLE_TELEMETRY: "1" });
    expect(env.TORCH_HOME).toBe(path.join("R", "torch"));
    expect(env.CUDA_CACHE_PATH).toBe(path.join("R", "cuda"));
  });

  it("pins the helper to a GPU by nvidia-smi's UUID, never over the person's own CUDA_VISIBLE_DEVICES", () => {
    const u = "GPU-11111111-2222-3333-4444-555555555555";
    expect(gpuPinEnv(u, {}, "win32")).toEqual({ CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: u });
    expect(gpuPinEnv(u, { cuda_visible_devices: "0" }, "win32")).toEqual({});
    expect(gpuPinEnv(u, { cuda_visible_devices: "0" }, "linux")).toEqual({ CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: u });
    expect(gpuPinEnv(u, { CUDA_VISIBLE_DEVICES: "" }, "linux")).toMatchObject({ CUDA_VISIBLE_DEVICES: u });
    for (const bad of [null, undefined, "", "0", "GPU-1", `${u};x`]) expect(gpuPinEnv(bad)).toEqual({});
  });

  it("starts the helper with its own model cache, whatever the panel's environment says", () => {
    const base = { PATH: "x", HF_HUB_CACHE: "D:/global/hub", huggingface_hub_cache: "D:/old", TRANSFORMERS_CACHE: "D:/t", HF_HOME: "D:/hf", HF_HUB_OFFLINE: "0", KEEP: "1" };
    const win = helperSpawnEnv(base, "C:\\seg", {}, "win32");
    expect(win).toMatchObject({ HF_HOME: "C:\\seg\\hf", HF_HUB_CACHE: "C:\\seg\\hf\\hub", TORCH_HOME: "C:\\seg\\torch", HF_HUB_OFFLINE: "1", KEEP: "1", PATH: "x" });
    // Windows names are case-insensitive: the lower-case copy goes too.
    expect(Object.keys(win).filter((k) => /hub_cache|transformers_cache|^hf_home$|offline/i.test(k)).sort()).toEqual(["HF_HOME", "HF_HUB_CACHE", "HF_HUB_OFFLINE"]);
    const posix = helperSpawnEnv({ huggingface_hub_cache: "/x", HUGGINGFACE_HUB_CACHE: "/y", HF_XET_CACHE: "/z" }, "/seg", { EXTRA: "1" }, "linux");
    expect(posix).toMatchObject({ HF_HUB_CACHE: "/seg/hf/hub", EXTRA: "1", huggingface_hub_cache: "/x" });
    expect(posix.HUGGINGFACE_HUB_CACHE).toBeUndefined();
    expect(posix.HF_XET_CACHE).toBeUndefined();
    // The installer's fetch is the only online run, with the same folders.
    expect(helperEnv("/seg", { platform: "linux", online: true }).HF_HUB_OFFLINE).toBeUndefined();
    expect(helperEnv("/seg", { platform: "linux", hfHome: "/w" })).toMatchObject({ HF_HOME: "/w", HF_HUB_CACHE: "/w/hub", TORCH_HOME: "/seg/torch", HF_HUB_OFFLINE: "1" });
  });

  it("finds the helper under panel/tools with a sub-path", () => {
    const found = locateHelper(__dirname);
    expect(found).not.toBeNull();
    expect(found!.endsWith(path.join("panel", "tools", HELPER_SCRIPT))).toBe(true);
  });

  it("runs the segment.python setting first, then the managed venv, and never guesses", () => {
    const data = tmp("data");
    const helper = path.join(data, "chroma_segment.py");
    fs.writeFileSync(helper, "");
    const py = path.join(data, "python.exe");
    fs.writeFileSync(py, "");
    const set = resolveRuntime({ settings: { python: py, root: null, model: null }, dataDir: data, helper });
    expect(set).toEqual({ ok: true, runtime: { python: py, helper, root: path.join(data, "seg"), source: "setting" } });
    // no setting: the managed venv, when it is there
    const managed = managedPython(path.join(data, "seg"));
    expect(resolveRuntime({ settings: null, dataDir: data, helper }).ok).toBe(false);
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, "");
    expect(resolveRuntime({ settings: null, dataDir: data, helper })).toMatchObject({ ok: true, runtime: { python: managed, source: "managed" } });
  });

  it("says what is missing and how to get it", () => {
    const data = tmp("data");
    const miss = resolveRuntime({ settings: { python: path.join(data, "nope.exe"), root: null, model: null }, dataDir: data, helper: null, settingsPath: "C:/x/settings.json" });
    expect(miss.ok).toBe(false);
    if (miss.ok) return;
    expect(miss.error).toBe("segment_runtime_missing");
    expect(miss.missing.length).toBe(2);
    expect(miss.message).toMatch(/does not exist/);
    expect(miss.message).toMatch(/helper/);
    expect(miss.message).toMatch(/C:\/x\/settings\.json/);
    expect(miss.message).toMatch(/torch, transformers>=5\.25,<6, numpy and pillow/);
    // The managed install first, with the consent rule; the user's own Python second.
    expect(miss.message).toMatch(/ae_segment_setup installs one into .*seg \(action "status" says what it downloads, how much and where; ask the user in the chat before action "install" with user_confirmed: true\)\. Or point the setting/);
    expect(miss.message).not.toMatch(/A later version/);
  });

  it("leads with a settings file that could not be read", () => {
    const data = tmp("data");
    const miss = resolveRuntime({ settings: null, dataDir: data, helper: null, settingsPath: "C:/x/settings.json", settingsError: "Bad escaped character in JSON at position 70" });
    expect(miss.ok).toBe(false);
    if (miss.ok) return;
    expect(miss.message).toMatch(/^The settings file C:\/x\/settings\.json could not be read \(Bad escaped character in JSON at position 70\), so the segment settings from before that edit apply/);
    expect(miss.message).toContain("a Windows path needs / or \\\\ in JSON");
  });

  it("keeps the newest job folders and the running ones", () => {
    const root = tmp("root");
    for (let i = 0; i < 8; i++) {
      const d = jobDir(root, `seg_${i}`);
      fs.mkdirSync(d, { recursive: true });
      const t = new Date(Date.now() - (300 - i) * 60_000);
      fs.utimesSync(d, t, t);
    }
    fs.mkdirSync(path.join(root, "jobs", "not-ours"));
    const removed = pruneJobs(root, 3, ["seg_0"]);
    expect(removed.sort()).toEqual(["seg_1", "seg_2", "seg_3", "seg_4"]);
    expect(fs.readdirSync(path.join(root, "jobs")).sort()).toEqual(["not-ours", "seg_0", "seg_5", "seg_6", "seg_7"]);
    expect(pruneJobs(path.join(root, "missing"), 3)).toEqual([]);
  });

  it("spares a job folder changed less than staleMs ago (another service may be running it), which still counts towards keep", () => {
    const root = tmp("root");
    const age = (dir: string, minAgo: number) => {
      const t = new Date(Date.now() - minAgo * 60_000);
      fs.utimesSync(dir, t, t);
    };
    // seg_0..seg_5: newest first is seg_5. Every folder looks old, but seg_1's frames/ changed 5 minutes ago
    // and so did a file in seg_2's frames/ (a run writes there without touching the job folder).
    for (let i = 0; i < 6; i++) {
      const d = jobDir(root, `seg_${i}`);
      fs.mkdirSync(path.join(d, "frames"), { recursive: true });
      fs.writeFileSync(path.join(d, "frames", frameName(0)), "x");
      const old = (400 - i * 10) * 1; // minutes ago, older for lower i
      age(path.join(d, "frames", frameName(0)), old);
      age(path.join(d, "frames"), old);
      age(d, old);
    }
    age(path.join(jobDir(root, "seg_1"), "frames"), 5);
    age(path.join(jobDir(root, "seg_2"), "frames", frameName(0)), 5);
    // keep 2: seg_5 and seg_4 stay by age; seg_0 and seg_3 are old and go; seg_1 and seg_2 are young and are spared.
    // (seg_1 and seg_2 are beyond keep, so they would have gone before.)
    const removed = pruneJobs(root, 2);
    expect(removed.sort()).toEqual(["seg_0", "seg_3"]);
    expect(fs.readdirSync(path.join(root, "jobs")).sort()).toEqual(["seg_1", "seg_2", "seg_4", "seg_5"]);
    // Spared folders still count towards keep: with keep 4 the four left are all kept.
    expect(pruneJobs(root, 4)).toEqual([]);
  });

  it("deletes frames a run cut short left behind, in the folders it keeps too, never a running job's or a recent one's", () => {
    const root = tmp("root");
    const frames = (job: string, agoMin: number) => {
      const d = path.join(jobDir(root, job), "frames");
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, frameName(0)), "x");
      fs.writeFileSync(path.join(jobDir(root, job), "stats.json"), "{}");
      const t = new Date(Date.now() - agoMin * 60_000);
      fs.utimesSync(d, t, t);
      return d;
    };
    const crashed = frames("seg_crashed", 120);
    const running = frames("seg_running", 120);
    const recent = frames("seg_recent", 5);
    const notOurs = path.join(root, "jobs", "other", "frames");
    fs.mkdirSync(notOurs, { recursive: true });
    const t = new Date(Date.now() - 120 * 60_000);
    fs.utimesSync(notOurs, t, t);
    expect(sweepJobFrames(root, ["seg_running"])).toEqual(["seg_crashed"]);
    expect([crashed, running, recent, notOurs].map((d) => fs.existsSync(d))).toEqual([false, true, true, true]);
    expect(fs.existsSync(path.join(jobDir(root, "seg_crashed"), "stats.json"))).toBe(true);
    // pruneJobs sweeps as it prunes: the newest folders stay, without frames nobody will use.
    frames("seg_crashed", 120);
    expect(pruneJobs(root, 5, ["seg_running"])).toEqual([]);
    expect(fs.existsSync(path.join(jobDir(root, "seg_crashed"), "frames"))).toBe(false);
    expect(sweepJobFrames(path.join(root, "missing"))).toEqual([]);
  });
});

describe("segment settings", () => {
  it("defaults to nulls, keeps valid values from disk and drops the rest", () => {
    const dir = tmp("set");
    const file = path.join(dir, "settings.json");
    expect(new SettingsStore(file).get().segment).toEqual(DEFAULT_SETTINGS.segment);
    fs.writeFileSync(file, JSON.stringify({ segment: { python: "C:/venv/Scripts/python.exe", root: "relative/root", model: "large" } }));
    expect(new SettingsStore(file).get().segment).toEqual({ python: "C:/venv/Scripts/python.exe", root: null, model: "large", allow_install: false });
    fs.writeFileSync(file, JSON.stringify({ segment: { python: 5, model: "not a model" } }));
    expect(new SettingsStore(file).get().segment).toEqual(DEFAULT_SETTINGS.segment);
  });

  it("updates and validates, and survives a restart", () => {
    const file = path.join(tmp("set"), "settings.json");
    const s = new SettingsStore(file);
    s.updateSegment({ python: "/opt/venv/bin/python", model: "facebook/sam2.1-hiera-large" });
    expect(new SettingsStore(file).get().segment).toEqual({ python: "/opt/venv/bin/python", root: null, model: "facebook/sam2.1-hiera-large", allow_install: false });
    expect(() => s.updateSegment({ python: "python" })).toThrow(/absolute/);
    expect(() => s.updateSegment({ root: "seg" })).toThrow(/absolute/);
    expect(() => s.updateSegment({ model: "huge" })).toThrow(/model/);
    s.updateSegment({ python: null });
    expect(s.get().segment.python).toBeNull();
    expect(isSegmentModel("base-plus")).toBe(true);
    expect(isSegmentModel("a/b")).toBe(true);
    expect(isSegmentModel("../x")).toBe(false);
  });

  it("allow_install is off by default, read from the file only as a boolean, and set through its own method", () => {
    const file = path.join(tmp("set"), "settings.json");
    expect(DEFAULT_SETTINGS.segment.allow_install).toBe(false);
    expect(new SettingsStore(file).get().segment.allow_install).toBe(false);
    for (const bad of ["true", 1, null, {}]) {
      fs.writeFileSync(file, JSON.stringify({ segment: { allow_install: bad } }));
      expect(new SettingsStore(file).get().segment.allow_install, JSON.stringify(bad)).toBe(false);
    }
    fs.writeFileSync(file, JSON.stringify({ segment: { allow_install: true } }));
    const s = new SettingsStore(file);
    expect(s.get().segment.allow_install).toBe(true);
    // updateSegment (the path of a settings patch) leaves it alone: only setSegmentAllowInstall changes it.
    s.updateSegment({ model: "tiny", ...({ allow_install: false } as object) });
    expect(s.get().segment.allow_install).toBe(true);
    expect(s.setSegmentAllowInstall(false).segment.allow_install).toBe(false);
    expect(new SettingsStore(file).get().segment).toMatchObject({ model: "tiny", allow_install: false });
    s.setSegmentAllowInstall(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).segment.allow_install).toBe(true);
  });

  it("reads the file again after a hand edit, and only then", () => {
    const file = path.join(tmp("set"), "settings.json");
    const s = new SettingsStore(file);
    s.updateAutoCheckpoint({ max_mb: 40 });
    expect(s.refreshIfChanged()).toBe(false);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.segment = { python: "C:/py/python.exe", root: null, model: null };
    fs.writeFileSync(file, JSON.stringify(raw));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    expect(s.refreshIfChanged()).toBe(true);
    expect(s.get().segment.python).toBe("C:/py/python.exe");
    expect(s.get().auto_checkpoint.max_mb).toBe(40);
    expect(s.refreshIfChanged()).toBe(false);
  });

  const touch = (file: string, aheadS: number) => {
    const t = new Date(Date.now() + aheadS * 1000);
    fs.utimesSync(file, t, t);
  };

  it("a hand edit that does not parse keeps the settings and the file, and says why", () => {
    const file = path.join(tmp("set"), "settings.json");
    const s = new SettingsStore(file);
    s.updatePlan({ ask_first: true });
    s.updateAutoCheckpoint({ enabled: false });
    s.updateTaste({ notes: "slow eases" });
    s.updateSegment({ python: "C:/py/python.exe" });
    // A Windows path pasted with single backslashes: "\p" is not a JSON escape.
    const broken = fs.readFileSync(file, "utf8").replace('"C:/py/python.exe"', '"C:\\py\\python.exe"');
    fs.writeFileSync(file, broken);
    touch(file, 5);
    expect(s.refreshIfChanged()).toBe(true);
    expect(s.loadError).toMatch(/JSON|escape|position/i);
    expect(s.get()).toMatchObject({ plan: { ask_first: true }, auto_checkpoint: { enabled: false }, taste: { notes: "slow eases" }, segment: { python: "C:/py/python.exe" } });
    // A change meanwhile lives in memory only: the file stays as the user left it.
    s.updatePlan({ ask_first: false });
    expect(s.get().plan.ask_first).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(broken);
    // At startup the same file gives the defaults and the error, and is not written over either.
    const fresh = new SettingsStore(file);
    expect(fresh.loadError).not.toBeNull();
    expect(fresh.get().auto_checkpoint.enabled).toBe(true);
    fresh.updateTaste({ notes: "x" });
    expect(fs.readFileSync(file, "utf8")).toBe(broken);
    // Fixed by hand: the next change reads it first and lands on top of it.
    fs.writeFileSync(file, JSON.stringify({ plan: { ask_first: true }, segment: { python: "D:/py/python.exe" } }));
    touch(file, 10);
    s.updateAutoCheckpoint({ max_mb: 99 });
    expect(s.loadError).toBeNull();
    expect(s.get()).toMatchObject({ plan: { ask_first: true }, segment: { python: "D:/py/python.exe" }, auto_checkpoint: { max_mb: 99 } });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ plan: { ask_first: true }, segment: { python: "D:/py/python.exe" }, auto_checkpoint: { max_mb: 99 } });
  });

  it("a change lands on top of a valid hand edit made since the file was read", () => {
    const file = path.join(tmp("set"), "settings.json");
    const s = new SettingsStore(file);
    s.updatePlan({ ask_first: true });
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.segment = { python: "/opt/sam/bin/python", root: null, model: "tiny" };
    fs.writeFileSync(file, JSON.stringify(raw));
    touch(file, 5);
    s.updateTaste({ avoid_overshoot: true });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ plan: { ask_first: true }, segment: { python: "/opt/sam/bin/python", model: "tiny" }, taste: { avoid_overshoot: true } });
  });
});
