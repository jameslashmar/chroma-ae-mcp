import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { SegmentJobs } from "../src/segment/jobs.js";
import type { RuntimeCheck } from "../src/segment/paths.js";
import type { ProbeInfo, WorkerMessage } from "../src/segment/worker.js";
import { isSegmentModel } from "../src/settings.js";
import type { ToolContext } from "../src/tools/common.js";
import { AeSegmentSchema, chooseModel, createSegmentTools, helperObjects, type SegmentWorkerLike } from "../src/tools/ext/segment.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-segment-sam3-"));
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-seg3-${tag}-`));
  tmpDirs.push(d);
  return d;
};

type Out = Record<string, any>;
const W = 64;
const H = 36;
const FPS = 10;
const COPY_ID = 900;
const PNG_1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");

interface FakeInstance {
  object: string;
  instance: number;
  score: number;
  kept: boolean;
  first: number;
  last: number;
  why?: string;
}

/** A helper that answers a text job with the instances it is told to find (a kept one gets a sequence on disk). */
class FakeSam3Worker implements SegmentWorkerLike {
  calls: Array<Record<string, any>> = [];
  probe: ProbeInfo = { ok: true, device: "cuda", default_model: "large", models: { large: true, sam3: true }, sam3: { present: true, usable: true, slow: false, device_ok: true }, hf_home: "X/hf" };
  instances: FakeInstance[] = [];
  needsChoice: string[] = [];
  async start(): Promise<ProbeInfo> {
    return this.probe;
  }
  segment(job: Record<string, unknown>): Promise<WorkerMessage> {
    const j = job as Record<string, any>;
    this.calls.push(j);
    const n = fs.readdirSync(j.frames_dir).filter((f: string) => f.endsWith(".png")).length;
    const out = j.outputs[0];
    const text = j.objects.some((o: any) => o.text !== undefined);
    const objects: any[] = [];
    if (!text) {
      for (const o of j.objects) objects.push(this.sequence(o.id, o.name, out, n, 1, n - 2));
    }
    const instances = this.instances.map((i) => ({
      object: i.object,
      instance: i.instance,
      layer_name: i.kept ? `${i.object}_${i.instance}` : null,
      kept: i.kept,
      score: i.score,
      score_max: i.score,
      track_score_mean: null,
      first: i.first,
      last: i.last,
      frames: i.last - i.first + 1,
      ranges: [[i.first, i.last]],
      box_first: [10, 5, 40, 30],
      ...(i.why ? { dropped_because: i.why } : {}),
    }));
    // Like the helper (first_instance_oid): kept instances count up from above every id the caller gave.
    let nextId = Math.max(0, ...j.objects.map((q: any) => Number(q.id))) + 1;
    for (const i of this.instances.filter((x) => x.kept)) {
      objects.push(this.sequence(nextId++, `${i.object}_${i.instance}`, out, n, i.first, i.last));
    }
    const found: Record<string, number> = {};
    for (const i of this.instances) found[i.object] = (found[i.object] ?? 0) + 1;
    return Promise.resolve({
      id: "w1",
      ok: true,
      model: j.model,
      device: "cuda",
      vram_peak_gb: 2.1,
      frames: n,
      objects,
      ...(text ? { instances, needs_choice: this.needsChoice, text: { found, kept: objects.length, model: "sam3" } } : {}),
      review_path: j.review?.path ?? null,
      stats_path: j.stats_path ?? null,
      timing: { load_s: 0, s_per_frame: 0.2, model_reused: true },
    });
  }
  private sequence(id: number, name: string, out: any, n: number, first: number, last: number) {
    const dir = String(out.dir).replace("{obj}", name);
    const base = String(out.base).replace("{obj}", name);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `${base}_${String(i).padStart(5, "0")}.png`), PNG_1x1);
    return { id, name, first, last, frames: last - first + 1, flag_counts: {}, stretches: [], flagged: [], outputs: [{ kind: "matte_rgba", dir, base, files: n }] };
  }
  cancel(): boolean {
    return true;
  }
}

function fakeAe(projPath: string) {
  const calls: Array<{ fn: string; args: any }> = [];
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(tmp("q"), "quarantine.json"));
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const state: { applied: any | null } = { applied: null };
  const LAYERS = [{ index: 3, id: 101, name: "Plate", enabled: true, has_video: true }];
  const info = () => ({
    comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: FPS, frame_duration: 1 / FPS, duration: 2, time: 0, work_area_start: 0.5, work_area_duration: 1, shutter_angle: 180, shutter_phase: -90, motion_blur: false, bits_per_channel: 8, linear_blending: false, working_space: null, linearize_working_space: null },
    layer: null,
    hidden: [],
    show: LAYERS.map((l) => ({ index: l.index, id: l.id })),
    total_layers: 1,
  });
  const read = () => {
    if (state.applied) {
      const a = state.applied;
      return {
        num_layers: 1 + a.objects.length,
        layers: a.objects.map((o: any, k: number) => ({ index: k + 1, id: 500 + k, name: `${a.name} SEG ${o.obj}`, enabled: false, obj: o.obj, start_time: a.start_time, source: { id: 600 + k, name: `${a.name} SEG ${o.obj}`, file: o.first_file, frames: o.frames } })),
        seg_layers: [],
        occluder_layers: [],
        folder: null,
      };
    }
    return { num_layers: 1, layers: [], seg_layers: [], occluder_layers: [], folder: null };
  };
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") return ok({ ok: true, project_path: projPath, comp_id: 1, comp_is_valid: true });
      if (fn === "patchfitInfo") return ok(info());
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
        state.applied = args;
        return ok({
          layers: args.objects.map((o: any, k: number) => ({ obj: o.obj, id: 500 + k, name: `${args.name} SEG ${o.obj}`, index: k + 1 })),
          sequences: args.objects.map((o: any, k: number) => ({ obj: o.obj, id: 600 + k, name: `${args.name} SEG ${o.obj}`, file: o.first_file, frames: o.frames })),
          removed_layers: [],
          removed_items: [],
          replaced: false,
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

function setup() {
  const root = tmp("segroot");
  const worker = new FakeSam3Worker();
  const runtime: RuntimeCheck = { ok: true, runtime: { python: "C:/py/python.exe", helper: "C:/x/chroma_segment.py", root, source: "setting" } };
  const tool = createSegmentTools({ jobs: new SegmentJobs(), runtime: () => runtime, workerFor: () => worker })[0];
  return { root, worker, tool };
}
const project = () => {
  const dir = tmp("proj");
  return { dir, aep: path.join(dir, "show.aep"), plates: path.join(dir, "Chroma", "MCP", "show plates") };
};
const TEXT = { name: "hand", text: "the hand" };
const argsFor = (aep: string, extra: Record<string, unknown> = {}) => AeSegmentSchema.parse({ comp_id: 1, prompts: [TEXT], name: "Walk", wait_s: 5, expect: { project_path: aep }, ...extra });

describe("the model a run uses", () => {
  const probe = (sam3?: ProbeInfo["sam3"]): ProbeInfo => ({ ok: true, device: "cuda", models: { large: true }, ...(sam3 ? { sam3 } : {}) });
  const usable = { present: true, usable: true, slow: false, device_ok: true };

  it("is SAM 3 when it is installed and runs on a GPU here, else SAM 2.1 large", () => {
    expect(chooseModel(undefined, probe(usable), false)).toMatchObject({ ok: true, model: "sam3" });
    expect(chooseModel(undefined, probe(), false)).toMatchObject({ ok: true, model: "large" });
    expect(chooseModel(undefined, probe({ present: false, usable: false, device_ok: true }), false)).toMatchObject({ ok: true, model: "large" });
    // on the CPU SAM 3 is slow: it has to be asked for
    expect(chooseModel(undefined, probe({ ...usable, slow: true }), false)).toMatchObject({ ok: true, model: "large" });
    expect(chooseModel(undefined, probe({ present: true, usable: false, device_ok: false, device_code: "sam3_device_unsupported", reason: "x" }), false)).toMatchObject({ ok: true, model: "large" });
  });

  it("does not pick SAM 3 on its own after the install's self-test of it failed, but uses it when asked", () => {
    const failed = { ok: false, message: "iou 0.2" };
    expect(chooseModel(undefined, probe(usable), false, failed)).toMatchObject({ ok: true, model: "large", chosen_by: expect.stringMatching(/self-test failed/) });
    expect(chooseModel(undefined, probe(usable), false, { ok: true })).toMatchObject({ ok: true, model: "sam3" });
    expect(chooseModel(undefined, probe(usable), false, null)).toMatchObject({ ok: true, model: "sam3" });
    expect(chooseModel("sam3", probe(usable), false, failed)).toMatchObject({ ok: true, model: "sam3", chosen_by: "asked" });
    const text = chooseModel(undefined, probe(usable), true, failed);
    expect(text).toMatchObject({ ok: false, error: "text_needs_sam3" });
    expect((text as { message: string }).message).toMatch(/self-test failed on this machine \(iou 0\.2\).*Pass model sam3 to use it anyway/);
    expect(chooseModel("sam3", probe(usable), true, failed)).toMatchObject({ ok: true, model: "sam3" });
  });

  it("follows the call's model, then the setting's, as asked", () => {
    expect(chooseModel("small", probe(usable), false)).toMatchObject({ ok: true, model: "small", chosen_by: "asked" });
    expect(chooseModel("sam3", probe({ ...usable, slow: true }), false)).toMatchObject({ ok: true, model: "sam3" });
    expect(isSegmentModel("sam3")).toBe(true);
  });

  it("refuses sam3 where it cannot run, with the helper's code, and where it is not installed, with the steps only the person can do", () => {
    const gone = chooseModel("sam3", probe({ present: false, usable: false, device_ok: true }), false);
    expect(gone).toMatchObject({ ok: false, error: "model_missing" });
    expect((gone as { message: string }).message).toMatch(/Only the person can install it, in the panel/);
    expect((gone as { message: string }).message).toMatch(/no tool installs SAM 3/);
    const mps = chooseModel("sam3", probe({ present: true, usable: false, device_ok: false, device_code: "sam3_device_unsupported", reason: "SAM 3 is not run on Apple GPUs" }), false);
    expect(mps).toMatchObject({ ok: false, error: "sam3_device_unsupported" });
    expect((mps as { message: string }).message).toMatch(/Apple GPUs/);
    expect(chooseModel("sam3", probe({ present: true, usable: false, device_ok: false, device_code: "sam3_gpu_too_small", reason: "too small" }), false)).toMatchObject({ ok: false, error: "sam3_gpu_too_small" });
    expect(chooseModel("sam3", probe(), false)).toMatchObject({ ok: false, error: "sam3_unavailable" });
  });

  it("refuses a text prompt without SAM 3 and says what is missing", () => {
    const none = chooseModel(undefined, probe({ present: false, usable: false, device_ok: true }), true);
    expect(none).toMatchObject({ ok: false, error: "text_needs_sam3" });
    expect((none as { message: string }).message).toMatch(/SAM 3 is not installed/);
    expect((none as { message: string }).message).toMatch(/Boxes and clicks work with SAM 2\.1/);
    const asked = chooseModel("large", probe(usable), true);
    expect(asked).toMatchObject({ ok: false, error: "text_needs_sam3" });
    expect((asked as { message: string }).message).toMatch(/you asked for the model large/);
    const cpu = chooseModel(undefined, probe({ ...usable, slow: true }), true);
    expect(cpu).toMatchObject({ ok: false, error: "text_needs_sam3" });
    const bad = chooseModel(undefined, probe({ present: true, usable: false, device_ok: false, reason: "SAM 3 is not run on Apple GPUs" }), true);
    expect((bad as { message: string }).message).toMatch(/Apple GPUs/);
  });
});

describe("the text prompt's arguments", () => {
  const parse = (v: unknown) => AeSegmentSchema.safeParse({ comp_id: 1, expect: { project_path: "p.aep" }, prompts: v });
  it("takes a phrase with select, a region box and a score floor, without a time", () => {
    expect(parse([{ name: "hand", text: "the hand", select: { mode: "nearest", point: { x: 5, y: 6 }, time: 1 }, min_score: 0.6, box: { left: 0, top: 0, right: 10, bottom: 10 } }]).success).toBe(true);
    expect(parse([{ name: "a", text: "x", time: 1 }]).success).toBe(true);
  });
  it("refuses what makes no sense", () => {
    const msg = (v: unknown, extra = {}) => {
      const r = AeSegmentSchema.safeParse({ comp_id: 1, expect: { project_path: "p.aep" }, prompts: v, ...extra });
      return r.success ? "" : r.error.issues.map((i) => i.message).join(" | ");
    };
    expect(msg([{ name: "a", text: "x" }, { name: "b", time: 1, box: { left: 1, top: 1, right: 5, bottom: 5 } }])).toMatch(/separate calls/);
    expect(msg([{ name: "a", text: "x", points: [{ x: 1, y: 1 }] }])).toMatch(/points and more belong to box and click prompts/);
    expect(msg([{ name: "a", text: "x", select: { mode: "nearest" } }])).toMatch(/needs select\.point/);
    expect(msg([{ name: "a", text: "x", select: { mode: "inside" } }])).toMatch(/needs select\.box/);
    expect(msg([{ name: "a", text: "x", select: { mode: "ids" } }])).toMatch(/needs select\.ids/);
    expect(msg([{ name: "a", text: "x" }, { name: "b", text: " X " }])).toMatch(/same|Two objects have the text/);
    expect(msg([{ name: "a", time: 1, points: [{ x: 1, y: 1 }], select: { mode: "all" } }])).toMatch(/select and min_score belong to text prompts/);
    expect(msg([{ name: "a", points: [{ x: 1, y: 1 }] }])).toMatch(/needs time/);
    expect(msg([{ name: "a", time: 1, points: [{ x: 1, y: 1 }] }], { layers: "combined" })).toMatch(/belong to text prompts/);
  });
  it("turns a text prompt into the helper's object: frames from times, comp px checked", () => {
    const o = { fps: FPS, f0: 5, n: 10, width: W, height: H };
    const prompts = AeSegmentSchema.parse({ comp_id: 1, expect: { project_path: "p.aep" }, prompts: [{ name: "My Hand", text: "  the   hand ", time: 1.0, box: { left: 0, top: 0, right: 30, bottom: 30 }, select: { mode: "nearest", point: { x: 20, y: 10 }, n: 2 }, min_score: 0.5 }] }).prompts!;
    expect(helperObjects(prompts, o)).toEqual([
      { id: 1, name: "My Hand", display: "My Hand", prompts: [], text: { text: "the hand", region: { box: [0, 0, 30, 30], frame: 5 }, select: { mode: "nearest", n: 2, point: [20, 10], frame: 5 }, min_score: 0.5 } },
    ]);
    const off = AeSegmentSchema.parse({ comp_id: 1, expect: { project_path: "p.aep" }, prompts: [{ name: "a", text: "x", select: { mode: "nearest", point: { x: 500, y: 1 } } }] }).prompts!;
    expect(() => helperObjects(off, o)).toThrow(/outside the 64x36 comp/);
    const late = AeSegmentSchema.parse({ comp_id: 1, expect: { project_path: "p.aep" }, prompts: [{ name: "a", text: "x", time: 1.9 }] }).prompts!;
    expect(() => helperObjects(late, o)).not.toThrow();
    const lateSel = AeSegmentSchema.parse({ comp_id: 1, expect: { project_path: "p.aep" }, prompts: [{ name: "a", text: "x", select: { mode: "best", time: 1.9 } }] }).prompts!;
    expect(() => helperObjects(lateSel, o)).toThrow(/outside the frames/);
  });
});

describe("ae_segment with a text prompt", () => {
  it("makes SAM 3 the model, sends the phrase and the choice, and writes one layer per kept instance", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.instances = [
      { object: "hand", instance: 0, score: 0.91, kept: false, first: 1, last: 8, why: "not among the best 1 by score" },
      { object: "hand", instance: 1, score: 0.97, kept: true, first: 0, last: 9 },
    ];
    const ae = fakeAe(p.aep);
    const out = (await tool.handler(argsFor(p.aep, { prompts: [{ ...TEXT, select: { mode: "best" }, min_score: 0.5 }], max_instances: 4 }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: true, state: "written", model: "sam3" });
    expect(out.model_chosen).toMatch(/SAM 3 is installed/);
    expect(out.vram_peak_gb).toBe(2.1);
    const job = worker.calls[0];
    expect(job.model).toBe("sam3");
    expect(job.max_instances).toBe(4);
    expect(job.objects).toEqual([{ id: 1, name: "hand", text: "the hand", select: { mode: "best" }, min_score: 0.5 }]);
    expect(job.outputs[0].dir).toBe(path.join(p.plates, "Walk seg", "{obj}"));
    // one layer, named for the object and the instance id
    expect(ae.state.applied.objects.map((o: any) => o.obj)).toEqual(["hand 1"]);
    expect(out.objects).toHaveLength(1);
    expect(out.objects[0]).toMatchObject({ name: "hand 1", layer: "Walk SEG hand 1" });
    // every candidate, kept or not, with score and range in comp seconds
    expect(out.instances).toEqual([
      { object: "hand", instance: 0, layer: null, kept: false, score: 0.91, first_time: 0.6, last_time: 1.3, frames: 8, box: [10, 5, 40, 30], dropped_because: "not among the best 1 by score" },
      { object: "hand", instance: 1, layer: "Walk SEG hand 1", kept: true, score: 0.97, first_time: 0.5, last_time: 1.4, frames: 10, box: [10, 5, 40, 30] },
    ]);
    expect(out.next[0]).toMatch(/outlined in its own colour and labelled #id and score/);
    expect(out.notes.join(" ")).toMatch(/SAM License/);
    expect(out.review_path).toMatch(/review\.png$/);
  });

  it("keeps every instance as its own layer when asked for all, or one union layer with layers combined", async () => {
    const p = project();
    const s = setup();
    s.worker.instances = [
      { object: "hand", instance: 0, score: 0.9, kept: true, first: 1, last: 8 },
      { object: "hand", instance: 2, score: 0.8, kept: true, first: 0, last: 9 },
    ];
    const sep = (await s.tool.handler(argsFor(p.aep, { prompts: [{ ...TEXT, select: { mode: "all" } }] }), fakeAe(p.aep).ctx)) as Out;
    expect(sep.state).toBe("written");
    expect(sep.objects.map((o: any) => o.layer)).toEqual(["Walk SEG hand 0", "Walk SEG hand 2"]);

    const p2 = project();
    const s2 = setup();
    s2.worker.instances = s.worker.instances;
    const ae = fakeAe(p2.aep);
    const comb = (await s2.tool.handler(argsFor(p2.aep, { prompts: [{ ...TEXT, select: { mode: "all" } }], layers: "combined" }), ae.ctx)) as Out;
    expect(comb.state).toBe("written");
    expect(ae.state.applied.objects.map((o: any) => o.obj)).toEqual(["hand"]);
    expect(comb.objects.map((o: any) => o.layer)).toEqual(["Walk SEG hand"]);
    expect(fs.existsSync(path.join(p2.plates, "Walk seg", "hand", "Walk_hand_00000.png"))).toBe(true);
    expect(comb.layers_mode).toBe("combined");
  });

  it("says needs_choice first when several instances came back and none was chosen, and writes nothing", async () => {
    const p = project();
    const { worker, tool } = setup();
    worker.instances = [
      { object: "hand", instance: 0, score: 0.93, kept: true, first: 0, last: 9 },
      { object: "hand", instance: 1, score: 0.88, kept: true, first: 2, last: 9 },
    ];
    worker.needsChoice = ["hand"];
    const ae = fakeAe(p.aep);
    const out = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: true, state: "needs_choice", needs_choice: true });
    expect(out.message).toMatch(/^NEEDS A CHOICE: SAM 3 found 2 instances of "the hand" and no select was given, so nothing was written/);
    expect(out.message).toMatch(/mode: "best", n: 1/);
    expect(out.message).toMatch(/mode: "nearest", point/);
    expect(out.instances).toHaveLength(2);
    expect(out.vram_peak_gb).toBe(2.1);
    expect(out.instances[0]).toMatchObject({ instance: 0, score: 0.93 });
    expect(out.review_path).toMatch(/review\.png$/);
    expect(ae.fns()).not.toContain("segmentApply");
    expect(ae.state.applied).toBeNull();
    // the sequences were deleted
    expect(fs.existsSync(path.join(p.plates, "Walk seg"))).toBe(false);
  });

  it("answers no_instances when nothing was found, and no_instances_kept when the choice kept none", async () => {
    const p = project();
    const s = setup();
    const none = (await s.tool.handler(argsFor(p.aep), fakeAe(p.aep).ctx)) as Out;
    expect(none).toMatchObject({ ok: false, error: "no_instances" });
    expect(none.message).toMatch(/found nothing for "the hand"/);
    const p2 = project();
    const s2 = setup();
    s2.worker.instances = [{ object: "hand", instance: 0, score: 0.4, kept: false, first: 0, last: 9, why: "score 0.40 is below min_score 0.90" }];
    const kept0 = (await s2.tool.handler(argsFor(p2.aep, { prompts: [{ ...TEXT, min_score: 0.9 }] }), fakeAe(p2.aep).ctx)) as Out;
    expect(kept0).toMatchObject({ ok: false, error: "no_instances_kept" });
    expect(kept0.instances[0].dropped_because).toMatch(/min_score/);
  });

  it("refuses a text prompt before rendering when SAM 3 is missing, and picks SAM 3 for boxes when it is usable", async () => {
    const p = project();
    const s = setup();
    s.worker.probe = { ...s.worker.probe, sam3: { present: false, usable: false, device_ok: true }, models: { large: true, sam3: false } };
    const ae = fakeAe(p.aep);
    const refused = (await s.tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(refused).toMatchObject({ ok: false, error: "text_needs_sam3" });
    expect(ae.calls.length).toBe(0);
    // a box run with SAM 3 installed and usable: the default is sam3
    const p2 = project();
    const s2 = setup();
    s2.worker.instances = [];
    const box = { name: "hand", time: 1, box: { left: 10, top: 5, right: 40, bottom: 30 } };
    const run = (await s2.tool.handler(AeSegmentSchema.parse({ comp_id: 1, prompts: [box], name: "Walk", wait_s: 5, expect: { project_path: p2.aep } }), fakeAe(p2.aep).ctx)) as Out;
    expect(run).toMatchObject({ ok: true, state: "written", model: "sam3" });
    expect(s2.worker.calls[0].model).toBe("sam3");
    expect(run.instances).toBeUndefined();
  });

  it("reads the install's SAM 3 self-test: after a failed one, a text prompt is refused and a box run takes SAM 2.1 large", async () => {
    const p = project();
    const s = setup();
    const state = { schema: 1, sam3: { repo: "facebook/sam3", revision: "r", bytes: 1, verified_at: "2026-12-20T00:00:00.000Z", selftest: { ok: false, iou: 0.2, message: "iou 0.2 on frame 3", at: "2026-12-20T00:00:00.000Z" } } };
    fs.writeFileSync(path.join(s.root, "state.json"), JSON.stringify(state));
    const ae = fakeAe(p.aep);
    const refused = (await s.tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(refused).toMatchObject({ ok: false, error: "text_needs_sam3" });
    expect(String(refused.message)).toMatch(/self-test failed on this machine \(iou 0\.2 on frame 3\)/);
    expect(ae.calls.length).toBe(0);
    s.worker.instances = [];
    const box = { name: "hand", time: 1, box: { left: 10, top: 5, right: 40, bottom: 30 } };
    const run = (await s.tool.handler(AeSegmentSchema.parse({ comp_id: 1, prompts: [box], name: "Walk", wait_s: 5, expect: { project_path: p.aep } }), fakeAe(p.aep).ctx)) as Out;
    expect(run).toMatchObject({ ok: true, model: "large" });
    expect(s.worker.calls[0].model).toBe("large");
  });
});
