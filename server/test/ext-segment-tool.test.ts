import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CancelledError } from "../src/call-context.js";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { SegmentJobs } from "../src/segment/jobs.js";
import { jobDir } from "../src/segment/paths.js";
import type { RuntimeCheck } from "../src/segment/paths.js";
import { SegmentWorkerError, type ProbeInfo, type WorkerMessage } from "../src/segment/worker.js";
import type { ToolContext } from "../src/tools/common.js";
import { AeSegmentSchema, correctionPassFrames, cpuEstimate, createSegmentTools, earlierRunFolders, fileSafe, freshSegFolder, helperObjects, ourSegFolders, pngSize, requestTimeoutMs, segmentMismatches, type SegmentWorkerLike } from "../src/tools/ext/segment.js";

// The frame folder lives under the data dir: keep it out of the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-segment-tool-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
beforeAll(() => {
  process.env.LOCALAPPDATA = dataDir;
  process.env.HOME = dataDir;
  process.env.XDG_DATA_HOME = dataDir;
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
vi.setConfig({ testTimeout: 60000 });

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-seg-${tag}-`));
  tmpDirs.push(d);
  return d;
};

type Out = Record<string, any>;
const W = 64;
const H = 36;
const FPS = 10;
const COPY_ID = 900;
const PNG_1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");

// ---------- a fake helper behind the worker interface ----------

class FakeWorker implements SegmentWorkerLike {
  calls: Array<Record<string, any>> = [];
  /** The options each segment call got (the deadline). */
  opts: Array<Record<string, any> | undefined> = [];
  cancels: string[] = [];
  /** A cancel arrives as the helper finishes: the run ends done, not cancelled. */
  cancelFinishes = false;
  /** Fails every segment call with this (a hung helper that was killed). */
  segmentError: Error | null = null;
  probe: ProbeInfo = { ok: true, device: "cuda", default_model: "large", models: { tiny: true, small: false, "base-plus": false, large: true }, hf_home: "X/hf" };
  startError: Error | null = null;
  /** "instant": done at once; "manual": done when release() is called; or a failure to answer. */
  mode: "instant" | "manual" = "instant";
  answer: WorkerMessage | null = null;
  private pending: Array<{ done: () => void; cancel: () => void }> = [];
  async start(): Promise<ProbeInfo> {
    if (this.startError) throw this.startError;
    return this.probe;
  }
  segment(job: Record<string, unknown>, onEvent?: (m: WorkerMessage) => void, onSent?: (id: string) => void, opts?: { timeoutMs?: number }): Promise<WorkerMessage> {
    this.calls.push(job as Record<string, any>);
    this.opts.push(opts);
    if (this.segmentError) return Promise.reject(this.segmentError);
    const id = `w${this.calls.length}`;
    onSent?.(id);
    onEvent?.({ id, event: "progress", phase: "forward", done: 1, total: 10 });
    const finish = (): WorkerMessage => {
      if (this.answer) return this.answer;
      const j = job as Record<string, any>;
      const n = fs.readdirSync(j.frames_dir).filter((f: string) => f.endsWith(".png")).length;
      const out = j.outputs[0];
      return {
        id,
        ok: true,
        model: j.model,
        device: "cpu",
        frames: n,
        objects: j.objects.map((o: any) => {
          const dir = String(out.dir).replace("{obj}", o.name);
          const base = String(out.base).replace("{obj}", o.name);
          fs.mkdirSync(dir, { recursive: true });
          for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `${base}_${String(i).padStart(5, "0")}.png`), PNG_1x1);
          return {
            id: o.id,
            name: o.name,
            first: 1,
            last: n - 2,
            frames: n - 2,
            area_max: 500,
            flag_counts: { gap: 0, jump: 0, pop_spike: 1, faint: 0, islands: 1, edge_of_frame: 2 },
            dropped: j.clean === false ? { frames: 0, parts: 0, area: 0, px: 0 } : { frames: 2, parts: 3, area: 610, px: 900 },
            flagged: [
              { frame: 4, flags: ["pop_spike"], severity: 3.2 },
              { frame: 7, flags: ["islands"], severity: 1.2 },
            ],
            stretches: [
              { from: 4, to: 5, worst: 4, flags: ["pop_spike"], severity: 3.2 },
              { from: 7, to: 7, worst: 7, flags: ["islands"], severity: 1.2 },
            ],
            edge_of_frame: [[1, 2]],
            outputs: [{ kind: "matte_rgba", dir, base, files: n }],
          };
        }),
        corrections: j.objects.flatMap((o: any) => o.prompts.slice(1).map((p: any) => ({ object: o.id, frame: p.frame, how: "refined" }))),
        review_path: j.review?.path ?? null,
        stats_path: j.stats_path ?? null,
        timing: { load_s: 0, s_per_frame: 0.1, model_reused: true },
      };
    };
    if (this.mode === "instant") return Promise.resolve(finish());
    return new Promise<WorkerMessage>((resolve) => {
      this.pending.push({ done: () => resolve(finish()), cancel: () => resolve({ id, ok: false, error: "cancelled", message: "cancelled" }) });
    });
  }
  cancel(id: string): boolean {
    this.cancels.push(id);
    for (const p of this.pending.splice(0)) (this.cancelFinishes ? p.done : p.cancel)();
    return true;
  }
  release(): void {
    for (const p of this.pending.splice(0)) p.done();
  }
}

// ---------- a fake After Effects ----------

interface AeOpts {
  /** '<name> SEG <obj>' layers already in the comp. */
  earlier?: string[];
  failApply?: number;
  /** The write goes through in After Effects but its answer is lost (a timeout): this many times. */
  lostAnswer?: number;
  workStart?: number;
  workDuration?: number;
  /** The comp's frame rate (default FPS). */
  fps?: number;
}

function fakeAe(projPath: string, opts: AeOpts = {}) {
  const calls: Array<{ fn: string; args: any }> = [];
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(tmp("q"), "quarantine.json"));
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const state: { applied: any | null; failsLeft: number; lostLeft: number } = { applied: null, failsLeft: opts.failApply ?? 0, lostLeft: opts.lostAnswer ?? 0 };
  const earlier = opts.earlier ?? [];
  // the comp's layers as patchfitInfo finds hide_layers: an insert that is on, a grade that is off
  const LAYERS = [
    { index: 1, id: 201, name: "Old SEG x", enabled: true, has_video: true },
    { index: 2, id: 202, name: "Side FG", enabled: true, has_video: true },
    { index: 3, id: 101, name: "Plate", enabled: true, has_video: true },
    { index: 4, id: 102, name: "Insert", enabled: true, has_video: true },
    { index: 5, id: 103, name: "Grade", enabled: false, has_video: true },
  ];
  const info = (args: any = {}) => {
    const hidden = (args.hide_layers ?? []).map((sel: any) => LAYERS.find((l) => l.id === sel.id)!);
    return {
      comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: opts.fps ?? FPS, frame_duration: 1 / (opts.fps ?? FPS), duration: 2, time: 0, work_area_start: opts.workStart ?? 0.5, work_area_duration: opts.workDuration ?? 1, shutter_angle: 180, shutter_phase: -90, motion_blur: false, bits_per_channel: 8, linear_blending: false, working_space: null, linearize_working_space: null },
      layer: null,
      hidden,
      show: LAYERS.filter((l) => l.enabled && !hidden.some((h: any) => h.id === l.id)).map((l) => ({ index: l.index, id: l.id })),
      total_layers: 5,
    };
  };
  const read = () => {
    if (state.applied) {
      const a = state.applied;
      return {
        num_layers: 4 + a.objects.length,
        layers: a.objects.map((o: any, k: number) => ({ index: k + 1, id: 500 + k, name: `${a.name} SEG ${o.obj}`, enabled: false, obj: o.obj, start_time: a.start_time, source: { id: 600 + k, name: `${a.name} SEG ${o.obj}`, file: o.first_file, frame_rate: a.fps, frames: o.frames } })),
        seg_layers: [],
        occluder_layers: [],
        folder: null,
      };
    }
    return {
      num_layers: 4,
      layers: earlier.map((obj, k) => ({ index: k + 1, id: 300 + k, name: `Walk SEG ${obj}`, enabled: false, obj, start_time: 0, source: null })),
      // an earlier SEG layer someone switched on, and the occluder's FG (on) and MATTE (off)
      seg_layers: [{ index: 1, id: 201, name: "Old SEG x", enabled: true }],
      occluder_layers: [
        { index: 2, id: 202, name: "Side FG", enabled: true },
        { index: 5, id: 205, name: "Side MATTE", enabled: false },
      ],
      folder: null,
    };
  };
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") return ok({ ok: true, project_path: projPath, comp_id: 1, comp_is_valid: true });
      if (fn === "patchfitInfo") return ok(info(args));
      if (fn === "segmentRead") return ok(read());
      if (fn === "planarIsolateBegin") return ok({ copy_id: COPY_ID, copy_name: "_chroma_plate_Main", original_id: 1 });
      if (fn === "planarIsolateEnd") return ok({ removed: true, copy_id: COPY_ID });
      if (fn === "snapshotFrame") {
        fs.mkdirSync(path.dirname(args.output_path), { recursive: true });
        const png = new PNG({ width: W, height: H });
        png.data.fill(Math.round(args.time * 100) % 255);
        fs.writeFileSync(args.output_path, PNG.sync.write(png));
        return ok({ path: args.output_path, time: args.time, width: W, height: H, bpc: 8 });
      }
      if (fn === "segmentApply") {
        if (state.failsLeft > 0) {
          state.failsLeft--;
          throw new Error("'Walk SEG hand' is locked.");
        }
        state.applied = args;
        if (state.lostLeft > 0) {
          state.lostLeft--;
          throw new Error("evalScript timed out");
        }
        return ok({
          layers: args.objects.map((o: any, k: number) => ({ obj: o.obj, id: 500 + k, name: `${args.name} SEG ${o.obj}`, index: k + 1 })),
          sequences: args.objects.map((o: any, k: number) => ({ obj: o.obj, id: 600 + k, name: `${args.name} SEG ${o.obj}`, file: o.first_file, frames: o.frames })),
          removed_layers: earlier.map((e) => `Walk SEG ${e}`),
          removed_items: [],
          replaced: earlier.length > 0,
          folder: { id: 700, name: "Chroma MCP", created: true },
        });
      }
      throw new Error(`Unexpected script: ${script}`);
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls, state, fns: () => calls.map((c) => c.fn) };
}

function setup(opts: { runtime?: RuntimeCheck } = {}) {
  const root = tmp("segroot");
  const worker = new FakeWorker();
  const jobs = new SegmentJobs();
  const runtime: RuntimeCheck = opts.runtime ?? { ok: true, runtime: { python: "C:/py/python.exe", helper: "C:/x/chroma_segment.py", root, source: "setting" } };
  const tool = createSegmentTools({ jobs, runtime: () => runtime, workerFor: () => worker })[0];
  return { root, worker, jobs, tool };
}

const project = () => {
  const dir = tmp("proj");
  return { dir, aep: path.join(dir, "show.aep"), plates: path.join(dir, "Chroma", "MCP", "show plates") };
};

const HAND = { name: "hand", time: 1.0, box: { left: 10, top: 5, right: 40, bottom: 30 }, points: [{ x: 20, y: 15, label: "object" as const }, { x: 50, y: 20, label: "background" as const }], more: [{ time: 0.6, box: { left: 12, top: 6, right: 42, bottom: 31 } }] };
const argsFor = (aep: string, extra: Record<string, unknown> = {}) => AeSegmentSchema.parse({ comp_id: 1, prompts: [HAND], name: "Walk", wait_s: 5, expect: { project_path: aep }, ...extra });

describe("ae_segment", () => {
  it("renders the range with its own mattes off, maps time to frames, runs the helper and writes the SEG layers", async () => {
    const p = project();
    const { worker, tool, root } = setup();
    const ae = fakeAe(p.aep);
    const out = (await tool.handler(argsFor(p.aep, { hide_layers: [{ id: 102 }, { id: 103 }] }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.state).toBe("written");
    // work area 0.5 s + 1 s at 10 fps: comp frames 5..14
    expect(out.frames).toBe(10);
    expect(out.range).toEqual([0.5, 1.4]);
    // the render: an earlier SEG layer and the occluder's FG off, hide_layers passed to the host
    const info = ae.calls.find((c) => c.fn === "patchfitInfo")!;
    expect(info.args.layer).toBeUndefined();
    expect(info.args.hide_layers).toEqual([{ id: 102 }, { id: 103 }]);
    const iso = ae.calls.find((c) => c.fn === "planarIsolateBegin")!;
    expect(iso.args.show_layers).toEqual([{ index: 3, id: 101 }]);
    expect(ae.calls.filter((c) => c.fn === "snapshotFrame").length).toBe(10);
    expect(ae.calls.filter((c) => c.fn === "snapshotFrame").map((c) => c.args.time)).toEqual([0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4]);
    expect(ae.calls.find((c) => c.fn === "snapshotFrame")!.args.comp_id).toBe(COPY_ID);
    expect(out.render).toMatchObject({ frames: 10, size: { width: W, height: H }, hidden_layers: ["Old SEG x", "Side FG", "Insert"] });
    // the helper's job: frame indexes from comp time, comp px, the folder and file names
    const job = worker.calls[0];
    expect(job.model).toBe("large");
    expect(out.estimate).toBeUndefined();
    expect(job.size).toEqual([W, H]);
    expect(job.objects).toEqual([
      {
        id: 1,
        name: "hand",
        // the first prompt first (it starts the track), then the corrections
        prompts: [
          { frame: 5, box: [10, 5, 40, 30], points: [[20, 15], [50, 20]], labels: [1, 0] },
          { frame: 1, box: [12, 6, 42, 31] },
        ],
      },
    ]);
    expect(job.outputs).toEqual([{ kind: "matte_rgba", dir: path.join(p.plates, "Walk seg", "{obj}"), base: "Walk_{obj}", lo: 0.05, hi: 0.35 }]);
    // cleaning is the helper's default: not passed
    expect(job.clean).toBeUndefined();
    expect(path.dirname(job.frames_dir)).toBe(path.join(root, "jobs", out.job_id));
    // the frames went once the helper was done; the job folder (stats, review) stays
    expect(fs.existsSync(job.frames_dir)).toBe(false);
    expect(fs.existsSync(path.join(root, "jobs", out.job_id))).toBe(true);
    // the write
    const apply = ae.state.applied;
    expect(apply).toMatchObject({ comp_id: 1, name: "Walk", fps: FPS, start_time: 0.5, pixel_aspect: 1, replace_existing: false, folder_name: "Chroma MCP" });
    expect(apply.objects).toEqual([{ obj: "hand", first_file: path.join(p.plates, "Walk seg", "hand", "Walk_hand_00000.png"), frames: 10 }]);
    expect(out.write.receipt.matches).toBe(true);
    expect(out.objects[0]).toMatchObject({ name: "hand", layer: "Walk SEG hand", layer_id: 500, first_time: 0.6, last_time: 1.3, frames_present: 8, folder: path.join(p.plates, "Walk seg", "hand") });
    expect(out.objects[0].flagged).toEqual([
      { from: 0.9, to: 1, worst: 0.9, flags: ["pop_spike"] },
      { from: 1.2, to: 1.2, worst: 1.2, flags: ["islands"] },
    ]);
    expect(out.objects[0].islands_removed).toEqual({ frames: 2, parts: 3, area_px: 610 });
    expect(out.notes.join(" ")).toMatch(/islands \(parts SAM was unsure of were removed/);
    expect(out.corrections).toEqual([{ object: "hand", time: 0.6, how: "refined" }]);
    expect(out.objects[0].at_frame_edge).toEqual([[0.6, 0.7]]);
    expect(out.next.join(" ")).toMatch(/seg_layer 'Walk SEG hand'/);
    expect(out.checkpoint).toBeDefined();
    expect(out.temp_comp).toEqual({ copy_removed: true });
    expect(ourSegFolders(p.plates, "Walk")).toEqual([path.join(p.plates, "Walk seg")]);
  });

  it("says what is missing before touching After Effects", async () => {
    const p = project();
    const { tool } = setup({ runtime: { ok: false, error: "segment_runtime_missing", message: "Segmentation needs a local Python ...", missing: ["no python"], root: "R" } });
    const ae = fakeAe(p.aep);
    const out = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, error: "segment_runtime_missing", missing: ["no python"] });
    expect(ae.calls.length).toBe(0);
  });

  it("refuses a Python that cannot run the helper, and a model whose weights are not there", async () => {
    const p = project();
    const s = setup();
    s.worker.startError = new SegmentWorkerError("runtime_broken", "torch could not be imported.");
    const ae = fakeAe(p.aep);
    const broken = (await s.tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(broken).toMatchObject({ ok: false, error: "segment_runtime_missing" });
    expect(broken.message).toMatch(/torch could not be imported/);
    expect(broken.message).toMatch(/ae_segment_setup status says what is wrong/);
    expect(s.tool.description).toMatch(/ae_segment_setup installs it \(status first, then install only with user_confirmed/);
    s.worker.startError = new SegmentWorkerError("start_timeout", "no answer");
    expect(((await s.tool.handler(argsFor(p.aep), ae.ctx)) as Out).error).toBe("segment_worker_failed");
    s.worker.startError = null;
    const noSmall = (await s.tool.handler(argsFor(p.aep, { model: "small" }), ae.ctx)) as Out;
    expect(noSmall).toMatchObject({ ok: false, error: "model_missing" });
    expect(noSmall.message).toMatch(/The small weights .* It has: tiny, large/);
    // the default is large on every device, also where only tiny is cached: never a smaller model unasked
    s.worker.probe = { ...s.worker.probe, device: "cpu", models: { tiny: true, small: false, "base-plus": false, large: false } };
    const noLarge = (await s.tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(noLarge).toMatchObject({ ok: false, error: "model_missing" });
    expect(noLarge.message).toMatch(/The large weights .* It has: tiny \(pass model\)/);
    expect(noLarge.message).toMatch(/ae_segment_setup \{ action: "install", models: \["large"\] \}/);
    expect(ae.calls.length).toBe(0);
  });

  it("uses large on a CPU too and says how long the run will take there", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.probe = { ...worker.probe, device: "cpu" };
    worker.mode = "manual";
    const ae = fakeAe(p.aep);
    const first = (await tool.handler(argsFor(p.aep, { wait_s: 0 }), ae.ctx)) as Out;
    expect(worker.calls[0].model).toBe("large");
    // HAND's correction at frame 1, its first prompt at 5: frames 5 back to 1 are tracked once more first
    expect(first).toMatchObject({ ok: true, state: "running", estimate: { device: "cpu", model: "large", frames: 10, first_pass_frames: 5, s_per_frame: 8.9, seconds: 134 } });
    expect(first.message).toMatch(/runs on the CPU here, about 8\.9 s a frame with large, so about 2 min for 10 frames and 5 more for the corrections' first pass\. Tell the user/);
    worker.release();
    const done = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, wait_s: 10, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(done).toMatchObject({ ok: true, state: "written", estimate: { seconds: 134 } });
    // the setting picks a smaller model; one that was never timed gets large's time as a bound
    const s2 = setup();
    s2.worker.probe = { ...s2.worker.probe, device: "cpu" };
    const tiny = (await s2.tool.handler(argsFor(p.aep, { model: "tiny" }), fakeAe(p.aep).ctx)) as Out;
    expect(tiny.estimate).toMatchObject({ model: "tiny", s_per_frame: 3.4, seconds: 51 });
    expect(cpuEstimate("large", 189)).toMatchObject({ seconds: 1682 });
    expect(cpuEstimate("large", 189).message).toMatch(/about 28 min for 189 frames/);
    expect(cpuEstimate("base-plus", 100).message).toMatch(/up to 8\.9 s a frame with base-plus, so up to 15 min/);
  });

  it("refuses a prompt outside the range, one off the comp, an unsaved project and earlier layers without replace_existing, before rendering", async () => {
    const p = project();
    const { tool } = setup();
    const outside = (await tool.handler(argsFor(p.aep, { prompts: [{ ...HAND, time: 1.8 }] }), fakeAe(p.aep).ctx)) as Out;
    expect(outside).toMatchObject({ ok: false, error: "bad_args" });
    expect(outside.message).toMatch(/outside the frames this run renders \(0\.5 s to 1\.4 s\)/);
    const off = (await tool.handler(argsFor(p.aep, { prompts: [{ name: "hand", time: 1, points: [{ x: 500, y: 10, label: "object" }] }] }), fakeAe(p.aep).ctx)) as Out;
    expect(off.message).toMatch(/outside the 64x36 comp/);
    const unsaved = (await tool.handler(argsFor("<unsaved>"), fakeAe("<unsaved>").ctx)) as Out;
    expect(unsaved.message).toMatch(/not been saved/);
    const ae = fakeAe(p.aep, { earlier: ["hand"] });
    const clash = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(clash).toMatchObject({ ok: false, error: "bad_args" });
    expect(clash.message).toMatch(/'Walk SEG hand' is already in the comp: pass replace_existing/);
    expect(ae.fns()).not.toContain("snapshotFrame");
    expect(ae.fns()).not.toContain("planarIsolateBegin");
  });

  it("stops at the render budget, removes what it rendered and says how many frames fit", async () => {
    const p = project();
    const { tool, root } = setup();
    const ae = fakeAe(p.aep, { workStart: 0, workDuration: 2 });
    // below the schema's floor, so the budget runs out after a frame or two
    const out = (await tool.handler({ ...argsFor(p.aep), max_seconds: 0.001 }, ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, error: "render_budget", frames: 20 });
    expect(out.rendered).toBeLessThan(20);
    expect(out.message).toMatch(/Narrow start \/ end/);
    expect(out.temp_comp).toEqual({ copy_removed: true });
    expect(fs.existsSync(path.join(root, "jobs")) ? fs.readdirSync(path.join(root, "jobs")) : []).toEqual([]);
  });

  it("returns a running job, and the call that finds it done writes it once", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.mode = "manual";
    const ae = fakeAe(p.aep);
    const first = (await tool.handler(argsFor(p.aep, { wait_s: 0 }), ae.ctx)) as Out;
    expect(first).toMatchObject({ ok: true, state: "running", frames: 10 });
    expect(first.job_id).toMatch(/^seg_/);
    expect(first.progress).toMatchObject({ phase: "forward", done: 1, total: 10 });
    expect(first.message).toMatch(/Call ae_segment again with job_id/);
    expect(ae.state.applied).toBeNull();
    setTimeout(() => worker.release(), 50);
    const second = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, wait_s: 10, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(second).toMatchObject({ ok: true, state: "written", job_id: first.job_id });
    expect(ae.fns().filter((f) => f === "segmentApply").length).toBe(1);
    const third = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(third).toMatchObject({ ok: true, already_written: true });
    expect(ae.fns().filter((f) => f === "segmentApply").length).toBe(1);
    // another project, an unknown job
    const other = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, expect: { project_path: "C:/other.aep" } }), ae.ctx)) as Out;
    expect(other).toMatchObject({ ok: false, error: "guard" });
    const unknown = (await tool.handler(AeSegmentSchema.parse({ job_id: "seg_nope", expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(unknown).toMatchObject({ ok: false, error: "unknown_job" });
  });

  it("cancels a running job and deletes its partial sequences", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.mode = "manual";
    const ae = fakeAe(p.aep);
    const first = (await tool.handler(argsFor(p.aep, { wait_s: 0 }), ae.ctx)) as Out;
    const seg = path.join(p.plates, "Walk seg");
    expect(fs.existsSync(seg)).toBe(true);
    const out = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, cancel: true, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "cancelled", error: "cancelled" });
    expect(worker.cancels).toEqual(["w1"]);
    expect(fs.existsSync(seg)).toBe(false);
    expect(ae.state.applied).toBeNull();
  });

  it("reports a failed run and deletes its folder", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.answer = { id: "w1", ok: false, error: "out_of_memory", message: "The GPU ran out of memory." };
    const out = (await tool.handler(argsFor(p.aep), fakeAe(p.aep).ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "failed", error: "out_of_memory" });
    expect(fs.existsSync(path.join(p.plates, "Walk seg"))).toBe(false);
  });

  it("runs again into a fresh folder and never deletes an earlier one (undo and saved projects may read it)", async () => {
    const p = project();
    const { tool } = setup();
    const old = freshSegFolder(p.plates, "Walk", "seg_old", { name: "Walk", comp_id: 1 });
    fs.mkdirSync(path.join(old, "hand"));
    fs.writeFileSync(path.join(old, "hand", "Walk_hand_00000.png"), PNG_1x1);
    const ae = fakeAe(p.aep, { earlier: ["hand"] });
    const out = (await tool.handler(argsFor(p.aep, { replace_existing: true }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.sequence_folder).toBe(path.join(p.plates, "Walk seg 2"));
    expect(ae.state.applied.replace_existing).toBe(true);
    expect(ae.state.applied.objects[0].first_file).toBe(path.join(p.plates, "Walk seg 2", "hand", "Walk_hand_00000.png"));
    expect(ae.fns()).not.toContain("segmentFootageIn");
    expect(out.removed_folders).toBeUndefined();
    expect(fs.existsSync(path.join(old, "hand", "Walk_hand_00000.png"))).toBe(true);
    expect(out.notes.join(" ")).toMatch(/earlier sequence folders are kept/);
    // a folder by that name that is not ours is never written into
    fs.mkdirSync(path.join(p.plates, "Walk seg 3"));
    expect(ourSegFolders(p.plates, "Walk").map((d) => path.basename(d)).sort()).toEqual(["Walk seg", "Walk seg 2"]);
  });

  it("a cancel never writes, also when the run finished before it", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.mode = "manual";
    const ae = fakeAe(p.aep);
    const first = (await tool.handler(argsFor(p.aep, { wait_s: 0 }), ae.ctx)) as Out;
    worker.release();
    await new Promise((r) => setTimeout(r, 20));
    const out = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, cancel: true, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: true, state: "done", written: false, cancelled: false });
    expect(ae.state.applied).toBeNull();
    // without cancel the same run is written
    const write = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(write).toMatchObject({ ok: true, state: "written" });
    const late = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, cancel: true, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(late).toMatchObject({ ok: true, state: "written", cancelled: false });
    expect(ae.fns().filter((f) => f === "segmentApply").length).toBe(1);
  });

  it("a write that fails is reported with the folder, and the same job_id writes it later", async () => {
    const p = project();
    const { tool } = setup();
    const ae = fakeAe(p.aep, { failApply: 1 });
    const out = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "done" });
    expect(out.message).toMatch(/not written.*Call again with this job_id/s);
    expect(out.sequence_folder).toBe(path.join(p.plates, "Walk seg"));
    const again = (await tool.handler(AeSegmentSchema.parse({ job_id: out.job_id, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(again).toMatchObject({ ok: true, state: "written" });
  });

  it("starts the SEG layers exactly on the run's first frame, not on a rounded time (23.976 and 24 fps)", async () => {
    for (const fps of [24, 23.976]) {
      const p = project();
      const { tool } = setup();
      // the work area from comp frame 7 on: 7/24 is 0.29166..., 0.2917 s rounded, which is after frame 7
      const ae = fakeAe(p.aep, { fps, workStart: 7 / fps, workDuration: 10 / fps });
      const out = (await tool.handler(argsFor(p.aep, { prompts: [{ name: "hand", time: 10 / fps, box: HAND.box }] }), ae.ctx)) as Out;
      expect(out).toMatchObject({ ok: true, state: "written", frames: 10 });
      expect(ae.state.applied.start_time).toBe(7 / fps);
      expect(out.write.receipt.matches).toBe(true);
      // rounding stays for what is read, the result's times
      expect(out.range[0]).toBe(Math.round((7 / fps) * 10000) / 10000);
    }
  });
});

describe("ae_segment review fixes", () => {
  const cont = (aep: string, jobId: string, extra: Record<string, unknown> = {}) => AeSegmentSchema.parse({ job_id: jobId, wait_s: 10, expect: { project_path: aep }, ...extra });

  it("lists only this comp's earlier runs of this name as folders to delete by hand, never another comp's run or an unmarked one", async () => {
    const p = project();
    const { tool } = setup();
    const mine = freshSegFolder(p.plates, "Walk", "seg_a", { name: "Walk", comp_id: 1 });
    const otherComp = freshSegFolder(p.plates, "Walk", "seg_b", { name: "Walk", comp_id: 2 });
    const legacy = freshSegFolder(p.plates, "Walk", "seg_c");
    const out = (await tool.handler(argsFor(p.aep, { replace_existing: true }), fakeAe(p.aep, { earlier: ["hand"] }).ctx)) as Out;
    expect(out.ok).toBe(true);
    const note = out.notes.join(" ");
    expect(note).toContain(mine);
    expect(note).not.toContain(otherComp);
    expect(note).not.toContain(legacy);
    const current = path.join(p.plates, "Walk seg 4");
    expect(earlierRunFolders(p.plates, "Walk", { name: "Walk", comp_id: 1 }, current)).toEqual([mine]);
    expect(earlierRunFolders(p.plates, "Walk", { name: "Walk", comp_id: 2 }, current)).toEqual([otherComp]);
  });

  it("a retried write takes the continuation's replace_existing, so a name that is in the comp can be replaced on the second try", async () => {
    const p = project();
    const { tool } = setup();
    const ae = fakeAe(p.aep, { failApply: 1 });
    const out = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "done" });
    const again = (await tool.handler(cont(p.aep, out.job_id, { replace_existing: true }), ae.ctx)) as Out;
    expect(again).toMatchObject({ ok: true, state: "written" });
    expect(ae.state.applied.replace_existing).toBe(true);
  });

  it("a write whose answer was lost but went through is reported done on the retry, not written twice", async () => {
    const p = project();
    const { tool } = setup();
    const ae = fakeAe(p.aep, { lostAnswer: 1 });
    const out = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "done" });
    expect(ae.state.applied).not.toBeNull();
    const again = (await tool.handler(cont(p.aep, out.job_id), ae.ctx)) as Out;
    expect(again).toMatchObject({ ok: true, state: "written" });
    expect(again.write).toMatchObject({ already_applied: true });
    expect(again.write.receipt.matches).toBe(true);
    expect(again.objects[0]).toMatchObject({ name: "hand", layer: "Walk SEG hand", layer_id: 500 });
    expect(ae.fns().filter((f) => f === "segmentApply").length).toBe(1);
  });

  it("a retry after a cancel that came once the write was sent checks whether it was written, and does not write twice", async () => {
    const p = project();
    const { tool } = setup();
    const ae = fakeAe(p.aep);
    // The write goes through in After Effects, then the call is cancelled while it still waits on the answer
    // (runGuardedWrite marks that CancelledError outcome "unknown").
    const bridge = new Proxy(ae.ctx.bridge as object, {
      get(target, key) {
        const v = (target as any)[key];
        if (key === "evalRaw") {
          return async (params: { script: string }) => {
            const res = await (target as any).evalRaw(params);
            if (params.script.includes("segmentApply")) throw new CancelledError("its turn in the write queue");
            return res;
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const out = (await tool.handler(argsFor(p.aep), { ...ae.ctx, bridge } as ToolContext)) as Out;
    expect(out).toMatchObject({ ok: false, state: "done" });
    expect(ae.state.applied).not.toBeNull();
    const again = (await tool.handler(cont(p.aep, out.job_id), ae.ctx)) as Out;
    expect(again).toMatchObject({ ok: true, state: "written" });
    expect(again.write).toMatchObject({ already_applied: true });
    expect(ae.fns().filter((f) => f === "segmentApply").length).toBe(1);
  });

  it("a second waiter on a job never writes after a cancel that arrived as the helper finished", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.mode = "manual";
    worker.cancelFinishes = true;
    const ae = fakeAe(p.aep);
    const first = (await tool.handler(argsFor(p.aep, { wait_s: 0 }), ae.ctx)) as Out;
    const waiter = tool.handler(cont(p.aep, first.job_id), ae.ctx) as Promise<Out>;
    await new Promise((r) => setTimeout(r, 20));
    const cancel = (await tool.handler(cont(p.aep, first.job_id, { cancel: true, wait_s: 5 }), ae.ctx)) as Out;
    expect(cancel).toMatchObject({ ok: true, state: "done", written: false });
    const late = await waiter;
    expect(late).toMatchObject({ ok: false, error: "cancelled", written: false });
    expect(ae.state.applied).toBeNull();
    expect(ae.fns()).not.toContain("segmentApply");
    expect(fs.existsSync(path.join(p.plates, "Walk seg"))).toBe(false);
    // asked again later: still not written
    expect(await tool.handler(cont(p.aep, first.job_id), ae.ctx)).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("keeps a finished run's job folder when other runs are written (their review sheet is still to be read), and the run stays known", async () => {
    const p = project();
    const { worker, tool, root, jobs } = setup();
    worker.mode = "manual";
    const ae = fakeAe(p.aep);
    const first = (await tool.handler(argsFor(p.aep, { wait_s: 0 }), ae.ctx)) as Out;
    worker.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(jobs.get(first.job_id)?.state).toBe("done");
    const mine = jobDir(root, first.job_id);
    fs.writeFileSync(path.join(mine, "stats.json"), "{}");
    const old = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(mine, old, old);
    // more finished jobs than the folders kept: each is written by its own call
    worker.mode = "instant";
    for (let k = 0; k < 7; k++) {
      const other = (await tool.handler(argsFor(p.aep, { name: `Other${k}`, replace_existing: true }), fakeAe(p.aep).ctx)) as Out;
      expect(other.state).toBe("written");
    }
    expect(fs.existsSync(path.join(mine, "stats.json"))).toBe(true);
    // written now: it is an ordinary finished job, kept by the newest-first rule
    const written = (await tool.handler(cont(p.aep, first.job_id), ae.ctx)) as Out;
    expect(written).toMatchObject({ ok: true, state: "written" });
    expect(jobs.isHeld(first.job_id)).toBe(false);
  });

  it("gives the helper a deadline from the run's size, and a hung helper that was killed fails the run as worker_timeout", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.segmentError = new SegmentWorkerError("worker_timeout", "The segmentation helper did not finish the request within 15 min (a hung GPU call?).");
    const out = (await tool.handler(argsFor(p.aep), fakeAe(p.aep).ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "failed", error: "worker_timeout" });
    expect(worker.opts[0]?.timeoutMs).toBe(requestTimeoutMs(10, 5, false, "cuda"));
    expect(fs.existsSync(path.join(p.plates, "Walk seg"))).toBe(false);
    // a floor, a ceiling, and the CPU's measured time a frame
    expect(requestTimeoutMs(10, 0, false, "cuda")).toBe(15 * 60_000);
    expect(requestTimeoutMs(3000, 0, true, "cuda")).toBe(6 * 3600_000);
    // on a CPU the ceiling is 24 h: 3,000 frames of the large model are about 7.4 h, and are not cut at 6 h
    expect(requestTimeoutMs(3000, 0, false, "cpu")).toBe(Math.round(3000 * 8.9 * 3 * 1000) + 300_000);
    expect(requestTimeoutMs(3000, 0, false, "cpu")).toBeGreaterThan(6 * 3600_000);
    expect(requestTimeoutMs(20000, 0, true, "cpu")).toBe(24 * 3600_000);
    expect(requestTimeoutMs(100, 0, false, "cpu")).toBe(Math.round(100 * 8.9 * 3 * 1000) + 300_000);
  });

  it("refuses a correction with a box on the frame of another prompt that has one, instead of dropping it", () => {
    const o = { fps: 10, f0: 0, n: 10, width: 20, height: 20 };
    const box = { left: 1, top: 1, right: 9, bottom: 9 };
    expect(() => helperObjects([{ name: "hand", time: 0.5, box, more: [{ time: 0.5, box: { left: 2, top: 2, right: 8, bottom: 8 } }] }], o)).toThrow(/two boxes on the frame at 0\.5 s/);
    // points on that frame still merge
    expect(() => helperObjects([{ name: "hand", time: 0.5, box, more: [{ time: 0.5, points: [{ x: 3, y: 3, label: "background" }] }] }], o)).not.toThrow();
  });
});

describe("ae_segment schema and helpers", () => {
  it("needs comp_id and prompts for a new run, a prompt per object, unique names, a known model", () => {
    const base = { expect: { project_path: "C:/p.aep" } };
    expect(() => AeSegmentSchema.parse({ ...base, comp_id: 1 })).toThrow(/new run needs comp_id and prompts/);
    expect(() => AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [{ name: "a", time: 0, points: [{ x: 1, y: 1, label: "background" }] }] })).toThrow(/needs a box or at least one point/);
    expect(() => AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [HAND, { ...HAND, name: "HAND" }] })).toThrow(/Two objects are named/);
    expect(() => AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [{ ...HAND, more: [{ time: 0.2 }] }] })).toThrow(/more\[0\] needs a box/);
    expect(() => AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [HAND], model: "huge" })).toThrow(/model must be/);
    expect(() => AeSegmentSchema.parse({ ...base, cancel: true })).toThrow(/cancel goes with job_id/);
    expect(() => AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [HAND], start: 2, end: 1 })).toThrow(/end is before start/);
    const ok = AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [HAND] });
    // not defaulted: a continuation's own replace_existing is told from none
    expect(ok).toMatchObject({ wait_s: 45, max_seconds: 540 });
    expect(ok.replace_existing).toBeUndefined();
    expect(AeSegmentSchema.parse({ ...base, job_id: "seg_x" }).job_id).toBe("seg_x");
  });

  it("takes a correction of background clicks alone, keeps the first prompt first and counts the corrections' first pass", () => {
    const base = { expect: { project_path: "C:/p.aep" } };
    const leak = { ...HAND, more: [{ time: 1.4, points: [{ x: 50, y: 20, label: "background" as const }] }, { time: 0.2, box: HAND.box }] };
    expect(AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [leak] }).prompts![0].more).toHaveLength(2);
    expect(() => AeSegmentSchema.parse({ ...base, comp_id: 1, prompts: [{ ...HAND, more: [{ time: 0.2, points: [] }] }] })).toThrow(/more\[0\] needs a box or at least one point/);
    const objs = helperObjects([leak], { fps: 10, f0: 0, n: 20, width: 64, height: 36 });
    expect(objs[0].prompts.map((q) => q.frame)).toEqual([10, 2, 14]);
    expect(objs[0].prompts[2]).toEqual({ frame: 14, points: [[50, 20]], labels: [0] });
    // first prompts at 10: forward 10..14 (5 frames) and backward 10..2 (9 frames)
    expect(correctionPassFrames(objs)).toBe(14);
    expect(correctionPassFrames(helperObjects([HAND], { fps: 10, f0: 0, n: 20, width: 64, height: 36 }))).toBe(5);
    expect(correctionPassFrames(helperObjects([{ ...HAND, more: [] }], { fps: 10, f0: 0, n: 20, width: 64, height: 36 }))).toBe(0);
    expect(cpuEstimate("large", 100, 14)).toMatchObject({ frames: 100, first_pass_frames: 14, seconds: 1015 });
    expect(cpuEstimate("large", 100, 14).message).toMatch(/for 100 frames and 14 more for the corrections' first pass/);
  });

  it("passes clean false to the helper, and then reports nothing removed", async () => {
    const p = project();
    const { worker, tool } = setup();
    const out = (await tool.handler(argsFor(p.aep, { clean: false }), fakeAe(p.aep).ctx)) as Out;
    expect(worker.calls[0].clean).toBe(false);
    expect(out.objects[0].islands_removed).toBeUndefined();
  });

  it("merges prompts on one frame and keeps names safe for files", () => {
    const objs = helperObjects([{ name: "a/b", time: 0.5, box: { left: 1, top: 1, right: 9, bottom: 9 }, more: [{ time: 0.52, points: [{ x: 3, y: 3, label: "object" }] }] }], { fps: 10, f0: 0, n: 10, width: 20, height: 20 });
    expect(objs).toEqual([{ id: 1, name: "a_b", display: "a/b", prompts: [{ frame: 5, box: [1, 1, 9, 9], points: [[3, 3]], labels: [1] }] }]);
    expect(fileSafe(' x:"y" ')).toBe("x__y_");
    expect(fileSafe("..")).toBe("_");
    // Windows drops a trailing dot and refuses its device names
    expect(fileSafe("hand.")).toBe("hand_");
    expect(fileSafe("CON")).toBe("_CON");
    expect(fileSafe("nul.txt")).toBe("_nul.txt");
    expect(fileSafe("console")).toBe("console");
  });

  it("reads a PNG's size from its header", () => {
    const f = path.join(tmp("png"), "a.png");
    fs.writeFileSync(f, PNG.sync.write(new PNG({ width: 7, height: 3 })));
    expect(pngSize(f)).toEqual({ width: 7, height: 3 });
    expect(pngSize(f + "x")).toBeNull();
  });

  it("checks the read-back: each layer off, on the first frame, its whole sequence, from the new folder, nothing extra", () => {
    const want = { objects: ["hand"], frames: 10, start: 0.5, fps: 10, folder: "C:/p/Walk seg 2" };
    const row = { index: 1, id: 5, name: "Walk SEG hand", enabled: false, obj: "hand", start_time: 0.5, source: { id: 6, name: "x", file: "C:/p/Walk seg 2/hand/Walk_hand_00000.png", frame_rate: 10, frames: 10 } };
    const read = (layers: any[]) => ({ num_layers: 3, layers, seg_layers: [], occluder_layers: [], folder: null });
    expect(segmentMismatches(read([row]), want)).toEqual([]);
    const paths = (layers: any[]) => segmentMismatches(read(layers), want).map((m) => m.path);
    expect(paths([])).toEqual(["layers.hand"]);
    expect(paths([{ ...row, enabled: true, start_time: 0.7 }])).toEqual(["layers.hand.enabled", "layers.hand.start_time"]);
    // a hair after the first frame is a frame late: 7/24 rounded to 0.2917
    const at7 = { ...want, start: 7 / 24, fps: 24 };
    expect(segmentMismatches(read([{ ...row, start_time: 0.2917 }]), at7).map((m) => m.path)).toEqual(["layers.hand.start_time"]);
    expect(segmentMismatches(read([{ ...row, start_time: 7 / 24 }]), at7)).toEqual([]);
    expect(paths([{ ...row, source: { ...row.source, frames: 9, file: "C:/p/Walk seg/hand/a.png" } }])).toEqual(["layers.hand.frames", "layers.hand.file"]);
    expect(paths([row, { ...row, obj: "arm", name: "Walk SEG arm" }])).toEqual(["layers"]);
  });
});
