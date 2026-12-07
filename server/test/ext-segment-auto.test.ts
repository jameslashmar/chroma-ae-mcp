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
import type { ToolContext } from "../src/tools/common.js";
import { cleanLookSamples } from "../src/tools/ext/occluder.js";
import { pointInPolygon } from "../src/tools/ext/occluder-prompts.js";
import { saveTrack } from "../src/tools/ext/planar.js";
import { applyH, invertH, type Mat3, type PlanarTrack } from "../src/tools/ext/planar-math.js";
import { AeSegmentSchema, createSegmentTools, ourSegFolders, type SegmentWorkerLike } from "../src/tools/ext/segment.js";
import { autoResult, helperObjectsOf, matteSources, samMaskReader, writeUnionSequence, type AutoRun } from "../src/tools/ext/segment-auto.js";

// The track store and the frame folder live under the data dir: keep them out of the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-segment-auto-"));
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
vi.setConfig({ testTimeout: 120000 });

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-sega-${tag}-`));
  tmpDirs.push(d);
  return d;
};

type Out = Record<string, any>;
type Pt = [number, number];

// ---------- the synthetic shot ----------

// A 160 x 120 comp at 10 fps, 4 s; the work area 0.5 s + 3 s: comp frames 5..34, the run's frames 0..29.
const W = 160;
const H = 120;
const FPS = 10;
const F0 = 5;
const N = 30;
const COPY_ID = 900;
// The surface at the reference frame (comp frame 0) and its motion: comp frame k shows reference point p at Hk(k) p.
const REGION: Pt[] = [
  [30, 20],
  [130, 20],
  [130, 100],
  [30, 100],
];
const Hk = (k: number): Mat3 => [1 + 0.002 * k, 0.001 * k, 0.6 * k, 0.0005 * k, 1 + 0.002 * k, 0.2 * k, 0.00002 * k, 0, 1];
const tex = (x: number, y: number, c: number) => 140 + 30 * Math.sin(0.31 * x + c) * Math.cos(0.27 * y) + 20 * Math.sin(0.11 * x + 0.17 * y + c);
// A figure crossing it left to right, 5.5 px a frame: a head (a disc) on a body that runs off the bottom of the frame
// (the occluder's detection keeps what reaches the surface's edge). Gone on comp frames 18-21 (it passes behind
// something): one appearance for the prompts (a dropout of two samples), two stretches for SAM.
const GONE = [18, 19, 20, 21];
const headAt = (k: number) => ({ x: 5 + 5.5 * (k - F0), y: 55, r: 12 });
const present = (k: number, withFigure = true) => withFigure && !GONE.includes(k);
function inFigure(k: number, x: number, y: number, withFigure = true): boolean {
  if (!present(k, withFigure)) return false;
  const d = headAt(k);
  const px = x + 0.5;
  const py = y + 0.5;
  return (px - d.x) ** 2 + (py - d.y) ** 2 < d.r * d.r || (py >= d.y && Math.abs(px - d.x) < 10);
}
function plate(k: number, withFigure: boolean): PNG {
  const png = new PNG({ width: W, height: H });
  const inv = invertH(Hk(k))!;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const fig = inFigure(k, x, y, withFigure);
      const q = applyH(inv, [x + 0.5, y + 0.5])!;
      for (let c = 0; c < 3; c++) png.data[o + c] = Math.max(0, Math.min(255, Math.round(fig ? 25 + 5 * c : tex(q[0], q[1], c))));
      png.data[o + 3] = 255;
    }
  }
  return png;
}
const regionAt = (k: number): Pt[] => REGION.map((p) => applyH(Hk(k), p) as Pt);

function saveShotTrack(id: string) {
  const frames = Array.from({ length: 40 }, (_, k) => ({ time: k / FPS, ok: true, H: Hk(k), points: [], confidence: [], rms_px: 0, inliers: 1 }));
  saveTrack({ version: 1, track_id: id, comp_id: 1, comp_size: [W, H], fps: FPS, ref_time: 0, model: "perspective", ref_points: REGION, frames, source: "test", created: "" } as unknown as PlanarTrack);
}

// ---------- a fake SAM behind the worker interface ----------

/**
 * Follows each object from each of its prompt frames, forwards and backwards, while the figure stays in the shot,
 * and loses it where it goes (as SAM can when something comes back after leaving): a prompt in one stretch gives
 * nothing in the other. The matte is the figure (alpha 255), at comp size.
 */
class FakeSam implements SegmentWorkerLike {
  calls: Array<Record<string, any>> = [];
  cancels: string[] = [];
  mode: "instant" | "manual" = "instant";
  private pending: Array<{ done: () => void; cancel: () => void }> = [];
  // large is the model on every device unless the call or the setting names another (the probe's default is not
  // used), so the cache has it; a CPU, so the run carries the time estimate.
  probe: ProbeInfo = { ok: true, device: "cpu", default_model: "tiny", models: { tiny: true, small: false, "base-plus": false, large: true }, hf_home: "X/hf" };
  async start(): Promise<ProbeInfo> {
    return this.probe;
  }
  segment(job: Record<string, unknown>, onEvent?: (m: WorkerMessage) => void, onSent?: (id: string) => void): Promise<WorkerMessage> {
    const j = job as Record<string, any>;
    this.calls.push(JSON.parse(JSON.stringify(j)));
    const id = `w${this.calls.length}`;
    onSent?.(id);
    onEvent?.({ id, event: "progress", phase: "forward", done: 1, total: N });
    const finish = (): WorkerMessage => {
      // The frames are still there for every pass.
      const n = fs.readdirSync(j.frames_dir).filter((f: string) => f.endsWith(".png")).length;
      const out = j.outputs[0];
      const objects = j.objects.map((o: any) => {
        const followed = new Set<number>();
        for (const p of o.prompts) {
          for (let i = p.frame; i < n && present(F0 + i); i++) followed.add(i);
          for (let i = p.frame; i >= 0 && present(F0 + i); i--) followed.add(i);
        }
        const dir = String(out.dir).replace("{obj}", o.name);
        const base = String(out.base).replace("{obj}", o.name);
        fs.mkdirSync(dir, { recursive: true });
        for (let i = 0; i < n; i++) {
          const png = new PNG({ width: W, height: H });
          for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
              const q = (y * W + x) * 4;
              png.data[q] = png.data[q + 1] = png.data[q + 2] = 255;
              png.data[q + 3] = followed.has(i) && inFigure(F0 + i, x, y) ? 255 : 0;
            }
          }
          fs.writeFileSync(path.join(dir, `${base}_${String(i).padStart(5, "0")}.png`), PNG.sync.write(png));
        }
        const fr = [...followed].sort((a, b) => a - b);
        return { id: o.id, name: o.name, first: fr.length ? fr[0] : null, last: fr.length ? fr[fr.length - 1] : null, frames: fr.length, area_max: 900, flag_counts: { gap: 0, jump: 0, pop_spike: 0, faint: 0, edge_of_frame: 0 }, flagged: [], stretches: [], outputs: [{ kind: "matte_rgba", dir, base, files: n }] };
      });
      return { id, ok: true, model: j.model, device: "cpu", frames: n, objects, review_path: j.review?.path ?? null, stats_path: j.stats_path ?? null, timing: { load_s: 0, s_per_frame: 0.1, model_reused: true } };
    };
    if (this.mode === "instant") return Promise.resolve(finish());
    return new Promise<WorkerMessage>((resolve) => {
      this.pending.push({ done: () => resolve(finish()), cancel: () => resolve({ id, ok: false, error: "cancelled", message: "cancelled" }) });
    });
  }
  cancel(id: string): boolean {
    this.cancels.push(id);
    for (const p of this.pending.splice(0)) p.cancel();
    return true;
  }
}

// ---------- a fake After Effects ----------

function fakeAe(projPath: string, opts: { figure?: boolean } = {}) {
  const calls: Array<{ fn: string; args: any }> = [];
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(tmp("q"), "quarantine.json"));
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const state: { applied: any | null } = { applied: null };
  const withFigure = opts.figure !== false;
  const info = () => ({
    comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: FPS, frame_duration: 1 / FPS, duration: 4, time: 0, work_area_start: 0.5, work_area_duration: 3, shutter_angle: 180, shutter_phase: -90, motion_blur: false, bits_per_channel: 8, linear_blending: false, working_space: null, linearize_working_space: null },
    layer: null,
    // the plate, and the new picture over the surface (switched off with hide_layers, as the host resolves it)
    hidden: [{ index: 2, id: 102, name: "New side", enabled: true, has_video: true }],
    show: [{ index: 1, id: 101 }],
    total_layers: 2,
  });
  const read = () => {
    const a = state.applied;
    if (a) {
      return {
        num_layers: 2 + a.objects.length,
        layers: a.objects.map((o: any, k: number) => ({ index: k + 1, id: 500 + k, name: `${a.name} SEG ${o.obj}`, enabled: false, obj: o.obj, start_time: a.start_time, source: { id: 600 + k, name: `${a.name} SEG ${o.obj}`, file: o.first_file, frame_rate: a.fps, frames: o.frames } })),
        seg_layers: [],
        occluder_layers: [],
        folder: null,
      };
    }
    return { num_layers: 2, layers: [], seg_layers: [], occluder_layers: [], folder: null };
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
        fs.writeFileSync(args.output_path, PNG.sync.write(plate(Math.round(args.time * FPS), withFigure)));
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
      if (fn === "segmentFootageIn") return ok({ counts: args.folders.map(() => 0) });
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
  const worker = new FakeSam();
  const jobs = new SegmentJobs();
  const runtime: RuntimeCheck = { ok: true, runtime: { python: "C:/py/python.exe", helper: "C:/x/chroma_segment.py", root, source: "setting" } };
  const tool = createSegmentTools({ jobs, runtime: () => runtime, workerFor: () => worker })[0];
  return { root, worker, jobs, tool };
}

const project = () => {
  const dir = tmp("proj");
  return { dir, aep: path.join(dir, "show.aep"), plates: path.join(dir, "Chroma", "MCP", "show plates") };
};

const FROM = { track: { track_id: "trk_seg_auto" }, region: { kind: "polygon", points: REGION }, sample_every: 2 };
const argsFor = (aep: string, extra: Record<string, unknown> = {}, from: Record<string, unknown> = {}) =>
  AeSegmentSchema.parse({ comp_id: 1, from_occluders: { ...FROM, ...from }, name: "Truck", hide_layers: [{ id: 102 }], wait_s: 60, expect: { project_path: aep }, ...extra });

const alphaAt = (file: string, x: number, y: number) => PNG.sync.read(fs.readFileSync(file)).data[(y * W + x) * 4 + 3];

// ---------- the tool ----------

describe("ae_segment from_occluders", () => {
  it("finds the figure, prompts it where it is whole on the surface, adds a prompt where SAM lost it, and writes its layer and the union", async () => {
    saveShotTrack("trk_seg_auto");
    const p = project();
    const { worker, tool, root } = setup();
    const ae = fakeAe(p.aep);
    const out = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.state).toBe("written");
    expect(out.frames).toBe(N);
    expect(out.range).toEqual([0.5, 3.4]);
    // Rendered once: every frame of the range, nothing more (the detection read the same PNGs).
    const snaps = ae.calls.filter((c) => c.fn === "snapshotFrame");
    expect(snaps.length).toBe(N);
    expect(new Set(snaps.map((c) => c.args.time)).size).toBe(N);
    expect(ae.calls.find((c) => c.fn === "patchfitInfo")!.args.hide_layers).toEqual([{ id: 102 }]);
    expect(out.render.hidden_layers).toEqual(["New side"]);
    // large on every device; on a CPU the estimate counts the second pass the coverage check may run
    expect(worker.calls.every((c) => c.model === "large")).toBe(true);
    expect(out.estimate).toMatchObject({ device: "cpu", model: "large", frames: N, s_per_frame: 8.9, seconds: 267, up_to_seconds: 534 });
    expect(out.estimate.message).toMatch(/and up to 9 min if the coverage check runs SAM a second time/);
    // Exactly on the run's first frame, never rounded.
    expect(ae.state.applied.start_time).toBe(F0 / FPS);
    // First pass: one object, one prompt (one appearance), in the run's frame numbers.
    expect(worker.calls.length).toBe(2);
    const first = worker.calls[0];
    expect(first.size).toEqual([W, H]);
    expect(first.objects).toHaveLength(1);
    expect(first.objects[0]).toMatchObject({ id: 1, name: "occluder 1" });
    expect(first.objects[0].prompts).toHaveLength(1);
    const pr = first.objects[0].prompts[0];
    const k = F0 + pr.frame;
    expect(present(k)).toBe(true);
    // On a frame where the head is wholly on the surface (not coming in over its side)...
    const head = headAt(k);
    const reg = regionAt(k);
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) expect(pointInPolygon(reg, head.x + dx * head.r, head.y + dy * head.r)).toBe(true);
    // ...its box round the whole head, no further out than the detection's fringe (8-10 px here, at 120 lines) and
    // the 4 px pad, and on to the frame's edge where the part runs off the surface.
    const [bx0, by0, bx1, by1] = pr.box;
    expect(bx0).toBeLessThanOrEqual(head.x - head.r);
    expect(bx0).toBeGreaterThanOrEqual(head.x - head.r - 16);
    expect(by0).toBeLessThanOrEqual(head.y - head.r);
    expect(by0).toBeGreaterThanOrEqual(head.y - head.r - 16);
    expect(bx1).toBeGreaterThanOrEqual(head.x + head.r);
    expect(by1).toBeGreaterThanOrEqual(regionAt(k)[2][1]);
    expect(bx1 === W || by1 === H).toBe(true);
    // object points on the figure, background points on the surface beside it
    const pos = pr.points.filter((_: unknown, i: number) => pr.labels[i] === 1);
    const neg = pr.points.filter((_: unknown, i: number) => pr.labels[i] === 0);
    expect(pos.length).toBeGreaterThanOrEqual(1);
    for (const q of pos) expect(inFigure(k, Math.floor(q[0]), Math.floor(q[1]))).toBe(true);
    expect(neg.length).toBeGreaterThanOrEqual(2);
    for (const q of neg) {
      expect(inFigure(k, Math.floor(q[0]), Math.floor(q[1]))).toBe(false);
      expect(pointInPolygon(reg, q[0], q[1])).toBe(true);
    }
    // SAM followed one stretch only: the coverage check added a prompt in the other, and the second pass took both.
    const second = worker.calls[1];
    expect(second.objects).toHaveLength(1);
    expect(second.objects[0].prompts).toHaveLength(2);
    const frames2 = second.objects[0].prompts.map((q: any) => q.frame);
    expect(frames2).toContain(pr.frame);
    const extra = frames2.find((f: number) => f !== pr.frame);
    expect(F0 + pr.frame < 18).not.toBe(F0 + extra < 18);
    expect(present(F0 + extra)).toBe(true);
    // the result's account, in comp seconds
    const auto = out.auto;
    expect(auto.sampled).toMatchObject({ frames: 15, sample_every: 2 });
    expect(auto.objects).toEqual([expect.objectContaining({ name: "occluder 1", layer: "Truck SEG occluder 1", prompt_times: [k / FPS, (F0 + extra) / FPS].sort((a, b) => a - b), added_by_coverage: [{ time: (F0 + extra) / FPS, kind: "extra" }] })]);
    expect(auto.objects[0].detected.samples).toBeGreaterThanOrEqual(8);
    expect(auto.dropped).toEqual([]);
    expect(auto.coverage).toMatchObject({ second_pass: true, added: [{ object: "occluder 1", time: (F0 + extra) / FPS, kind: "extra" }], after_second_pass: { uncovered: 0 } });
    expect(auto.coverage.covered).toBeLessThan(auto.coverage.checked);
    expect(auto.coverage.after_second_pass.covered).toBe(auto.coverage.after_second_pass.checked);
    expect(auto.union_layer).toBe("Truck SEG all");
    expect(auto.as_prompts[0]).toMatchObject({ name: "occluder 1", time: Math.min(k, F0 + extra) / FPS, more: [expect.objectContaining({ time: Math.max(k, F0 + extra) / FPS })] });
    expect(auto.notes.join(" ")).toMatch(/on 15 sampled frame\(s\) \(sample_every 2\)/);
    // The write: the object's layer and '<name> SEG all', from the run's folder.
    const seg = path.join(p.plates, "Truck seg");
    // marked as the tool's, as a run with prompts is (only marked folders count as a run's)
    expect(ourSegFolders(p.plates, "Truck")).toEqual([seg]);
    expect(ae.state.applied.objects).toEqual([
      { obj: "occluder 1", first_file: path.join(seg, "occluder 1", "Truck_occluder 1_00000.png"), frames: N },
      { obj: "all", first_file: path.join(seg, "all", "Truck_all_00000.png"), frames: N },
    ]);
    expect(out.write.receipt.matches).toBe(true);
    expect(out.objects.map((o: any) => o.layer)).toEqual(["Truck SEG occluder 1", "Truck SEG all"]);
    expect(out.next.join(" ")).toMatch(/seg_layer 'Truck SEG all' \(the union of every object\)/);
    // The union: every frame; the figure where SAM has it, nothing elsewhere.
    expect(fs.readdirSync(path.join(seg, "all")).filter((f) => f.endsWith(".png")).length).toBe(N);
    const at = (i: number) => path.join(seg, "all", `Truck_all_${String(i).padStart(5, "0")}.png`);
    const h = headAt(F0 + extra);
    expect(alphaAt(at(extra), Math.floor(h.x), h.y)).toBe(255);
    expect(alphaAt(at(extra), 5, 5)).toBe(0);
    expect(alphaAt(at(15), Math.floor(headAt(20).x), 55)).toBe(0); // comp frame 20: gone
    // The frames went once the run was done; the job folder stays.
    expect(fs.existsSync(first.frames_dir)).toBe(false);
    expect(fs.existsSync(path.join(root, "jobs", out.job_id))).toBe(true);
  });

  it("returns a running job while it looks, and a cancel stops it and deletes what it wrote", async () => {
    saveShotTrack("trk_seg_auto");
    const p = project();
    const { worker, tool } = setup();
    worker.mode = "manual";
    const ae = fakeAe(p.aep);
    const first = (await tool.handler(argsFor(p.aep, { wait_s: 0 }), ae.ctx)) as Out;
    expect(first).toMatchObject({ ok: true, state: "running", frames: N });
    const done = (await tool.handler(AeSegmentSchema.parse({ job_id: first.job_id, cancel: true, expect: { project_path: p.aep } }), ae.ctx)) as Out;
    expect(done).toMatchObject({ ok: false, state: "cancelled", error: "cancelled" });
    expect(worker.calls.length).toBeLessThanOrEqual(1);
    expect(fs.existsSync(path.join(p.plates, "Truck seg"))).toBe(false);
    expect(ae.state.applied).toBeNull();
  });

  it("says so when nothing passes in front, and writes nothing", async () => {
    saveShotTrack("trk_seg_auto");
    const p = project();
    const { worker, tool } = setup();
    const ae = fakeAe(p.aep, { figure: false });
    const out = (await tool.handler(argsFor(p.aep), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, state: "failed", error: "no_occluders" });
    expect(out.message).toMatch(/found nothing in front of the surface on the 15 sampled frame/);
    expect(worker.calls.length).toBe(0);
    expect(fs.existsSync(path.join(p.plates, "Truck seg"))).toBe(false);
    expect(ae.fns()).not.toContain("segmentApply");
  });

  it("refuses what ae_occluder_matte refuses, before anything renders", async () => {
    saveShotTrack("trk_seg_auto");
    const p = project();
    const { tool } = setup();
    const refused = async (from: Record<string, unknown>, re: RegExp, error = "bad_args") => {
      const ae = fakeAe(p.aep);
      const out = (await tool.handler(argsFor(p.aep, {}, from), ae.ctx)) as Out;
      expect(out).toMatchObject({ ok: false, error });
      expect(out.message).toMatch(re);
      expect(ae.fns()).not.toContain("snapshotFrame");
      expect(ae.fns()).not.toContain("planarIsolateBegin");
    };
    await refused({ clean_frames: [0.5, 0.6] }, /clean_frames takes in 1 sampled frame\(s\); the clean look needs 3 or more/);
    await refused({ sample_every: 10 }, /Only 3 sampled frames have the surface tracked; the clean look needs 5 or more/);
    await refused({ track: { track_id: "trk_nope" } }, /No stored track "trk_nope"/, "not_found");
  });
});

describe("ae_segment from_occluders schema", () => {
  const base = { comp_id: 1, expect: { project_path: "C:/p.aep" } };
  const HAND = { name: "hand", time: 1, box: { left: 1, top: 1, right: 9, bottom: 9 } };
  it("takes prompts or from_occluders, not both, with the occluder's own field rules", () => {
    expect(() => AeSegmentSchema.parse({ ...base })).toThrow(/new run needs comp_id and prompts \(or from_occluders\)/);
    expect(() => AeSegmentSchema.parse({ ...base, prompts: [HAND], from_occluders: FROM })).toThrow(/prompts or from_occluders, not both/);
    const ok = AeSegmentSchema.parse({ ...base, from_occluders: { track: { track_id: "t" }, region: { kind: "rect", rect: [0, 0, 10, 10] } } });
    expect(ok.from_occluders).toMatchObject({ sample_every: 4, max_objects: 6 });
    const bad = (fo: Record<string, unknown>) => () => AeSegmentSchema.parse({ ...base, from_occluders: { ...FROM, ...fo } });
    expect(bad({ sample_every: 0 })).toThrow();
    expect(bad({ sample_every: 31 })).toThrow();
    expect(bad({ max_objects: 9 })).toThrow();
    expect(bad({ region: { kind: "rect", rect: [10, 0, 5, 10] } })).toThrow(/x1 > x0/);
    expect(bad({ track: { track_id: "t", nulls: [{ id: 1 }] } })).toThrow(/exactly one of track_id/);
    expect(bad({ clean_frames: [1] })).toThrow();
    expect(bad({ ref_time: -1 })).toThrow();
    expect(() => AeSegmentSchema.parse({ ...base, from_occluders: { region: FROM.region } })).toThrow();
  });
});

// ---------- the pieces ----------

describe("cleanLookSamples", () => {
  const times = Array.from({ length: 400 }, (_, i) => i / 10);
  it("is ae_occluder_matte's rule without a cap, and spreads the samples, clean ones first, with one", () => {
    const all = cleanLookSamples(times, null, 4, null);
    expect(all.samples.length).toBe(100);
    expect(all.at.slice(0, 3)).toEqual([0, 4, 8]);
    expect(all.cleanSet).toBeNull();
    const capped = cleanLookSamples(times, null, 4, [0, 2], 20);
    expect(capped.samples.length).toBe(20);
    // clean_frames [0, 2] s holds 6 samples (0, 0.4 ... 2.0): all kept
    expect(capped.cleanSet!.filter(Boolean).length).toBe(6);
    expect(capped.at[capped.at.length - 1]).toBe(396);
    expect([...capped.at].sort((a, b) => a - b)).toEqual(capped.at);
    expect(() => cleanLookSamples(times.slice(0, 12), null, 4, null)).toThrow(/Only 3 sampled frames/);
  });
});

describe("the union and SAM's masks", () => {
  const w = 8;
  const h = 4;
  function seq(dir: string, base: string, alpha: (i: number, x: number, y: number) => number, n: number) {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < n; i++) {
      const png = new PNG({ width: w, height: h });
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        png.data[o] = png.data[o + 1] = png.data[o + 2] = 255;
        png.data[o + 3] = alpha(i, x, y);
      }
      fs.writeFileSync(path.join(dir, `${base}_${String(i).padStart(5, "0")}.png`), PNG.sync.write(png));
    }
  }
  const read = (f: string) => PNG.sync.read(fs.readFileSync(f));

  it("joins the objects' mattes: the larger alpha where two can be, a copy where one, an empty frame where none", async () => {
    const d = tmp("union");
    // a: present on frames 0-2, alpha 100 on the left half; b: frames 2-3, alpha 200 on column 3 and 50 elsewhere
    seq(path.join(d, "a"), "R_a", (i, x) => (i <= 2 && x < 4 ? 100 : 0), 5);
    seq(path.join(d, "b"), "R_b", (i, x) => (i >= 2 && i <= 3 ? (x === 3 ? 200 : 50) : 0), 5);
    const sources = [
      { dir: path.join(d, "a"), base: "R_a", first: 0, last: 2 },
      { dir: path.join(d, "b"), base: "R_b", first: 2, last: 3 },
    ];
    const u = await writeUnionSequence({ sources, frames: 5, dir: path.join(d, "all"), base: "R_all" });
    expect(u).toEqual({ first: 0, last: 3, frames: 4, decoded: 2 });
    const f = (i: number) => read(path.join(d, "all", `R_all_0000${i}.png`));
    const a = (i: number, x: number) => f(i).data[x * 4 + 3];
    expect([a(0, 0), a(0, 5)]).toEqual([100, 0]);
    expect([a(2, 0), a(2, 3), a(2, 5)]).toEqual([100, 200, 50]);
    expect([a(3, 0), a(3, 3)]).toEqual([50, 200]);
    // frame 4: no object there, an empty white RGBA frame of the same size
    expect(f(4).width).toBe(w);
    expect(f(4).data.every((v, k) => (k % 4 === 3 ? v === 0 : v === 255))).toBe(true);
    // a copy is the object's own file
    expect(fs.readFileSync(path.join(d, "all", "R_all_00000.png")).equals(fs.readFileSync(path.join(d, "a", "R_a_00000.png")))).toBe(true);
  });

  it("reads SAM's mask at p >= 0.2 (alpha 0.5), nothing outside the object's present frames, a matte of another size nearest", () => {
    const d = tmp("mask");
    seq(path.join(d, "occluder 1"), "R_occluder 1", (i, x) => (x < 2 ? 255 : x < 4 ? 127 : 0), 3);
    const objs = helperObjectsOf({ objects: [{ id: 1, name: "occluder 1", prompts: [{ frame: 1, box: [0, 0, 4, 4], points: [[1, 1]], labels: [1] }] }] });
    expect(objs).toEqual([{ id: 1, name: "occluder 1", display: "occluder 1", prompts: [{ frame: 1, box: [0, 0, 4, 4], points: [[1, 1]], labels: [1] }] }]);
    const result = { id: "w1", ok: true, objects: [{ id: 1, first: 1, last: 2, outputs: [{ kind: "matte_rgba", dir: path.join(d, "occluder 1"), base: "R_occluder 1" }] }] } as WorkerMessage;
    const mask = samMaskReader(matteSources(result, objs, d, "R"), w, h);
    expect(mask(1, 0)).toBeNull();
    expect(Array.from(mask(1, 1)!.slice(0, w))).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
    expect(mask(2, 1)).toBeNull();
    // the comp twice the matte's size
    const big = samMaskReader(matteSources(result, objs, d, "R"), 2 * w, 2 * h)(1, 2)!;
    expect(big.length).toBe(4 * w * h);
    expect(Array.from(big.slice(0, 8))).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
    // never present
    const none = samMaskReader(matteSources({ ...result, objects: [{ id: 1, first: null, last: null }] } as WorkerMessage, objs, d, "R"), w, h);
    expect(none(1, 1)).toBeNull();
  });
});

describe("autoResult lists", () => {
  it("says how many dropped objects, uncovered parts and corrections there were when it lists only the first eight", () => {
    const many = <T>(n: number, f: (k: number) => T) => Array.from({ length: n }, (_, k) => f(k));
    const prompt = (frame: number) => ({ frame, box: [1, 1, 5, 5] as [number, number, number, number], points: [] as Array<[number, number]>, labels: [] as number[] });
    const auto = {
      prep: { at: [0, 1], sampleEvery: 1, wanted: 2, refTime: 0, cleanSet: null },
      times: [0, 1],
      width: 10,
      height: 10,
      notes: [],
      plan: { objects: [], dropped: many(10, (k) => ({ frames: [k, k + 1], bestFrame: k, area: 200, reason: "more than 6 objects" })), notes: [] },
      finalPrompts: { objects: [{ id: 1, name: "occluder 1", prompts: many(12, (k) => prompt(k)) }] },
      coverage: { added: [], uncovered: many(10, (k) => ({ frame: k, area: 100, share: 0.5, nearest: 1, owner: 0 })), checked: 20, covered: 10, notes: [], secondPass: false },
    } as unknown as AutoRun;
    const r = autoResult({ name: "x", f0: 0, fps: 10, auto }) as Record<string, any>;
    expect(r.dropped).toHaveLength(8);
    expect(r.dropped_total).toBe(10);
    expect(r.dropped_truncated).toBe(true);
    expect(r.coverage.uncovered).toHaveLength(8);
    expect(r.coverage).toMatchObject({ uncovered_total: 10, uncovered_truncated: true });
    expect(r.as_prompts[0].more).toHaveLength(8);
    expect(r.as_prompts[0]).toMatchObject({ more_total: 11, truncated: true });
    // a prompt's points are cut at ten and say so; a shorter row says nothing
    const pts = (n: number) => Array.from({ length: n }, (_, k) => [k, k] as [number, number]);
    const withPoints = autoResult({ name: "x", f0: 0, fps: 10, auto: { ...auto, finalPrompts: { objects: [{ id: 1, name: "o", prompts: [{ ...prompt(0), points: pts(13), labels: pts(13).map(() => 1) }, { ...prompt(1), points: pts(3), labels: [1, 1, 1] }] }] } } as unknown as AutoRun }) as Record<string, any>;
    expect(withPoints.as_prompts[0].points).toHaveLength(10);
    expect(withPoints.as_prompts[0]).toMatchObject({ points_total: 13, points_truncated: true });
    expect(withPoints.as_prompts[0].more[0].points).toHaveLength(3);
    expect(withPoints.as_prompts[0].more[0].points_truncated).toBeUndefined();
    // short lists carry no marker
    const short = autoResult({ name: "x", f0: 0, fps: 10, auto: { ...auto, plan: { objects: [], dropped: [], notes: [] }, finalPrompts: { objects: [{ id: 1, name: "o", prompts: [prompt(0)] }] }, coverage: { ...auto.coverage!, uncovered: [] } } as unknown as AutoRun }) as Record<string, any>;
    expect(short.dropped_total).toBeUndefined();
    expect(short.dropped_truncated).toBeUndefined();
    expect(short.as_prompts[0].points_truncated).toBeUndefined();
    expect(short.as_prompts[0].points_total).toBeUndefined();
    expect(short.coverage.uncovered_truncated).toBeUndefined();
    expect(short.as_prompts[0].truncated).toBeUndefined();
  });
});
