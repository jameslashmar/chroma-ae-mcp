import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { CkJob, CkKeyRequest, CkKeyResult } from "../src/segment/ck-run.js";
import { SegmentJobs } from "../src/segment/jobs.js";
import type { ToolContext } from "../src/tools/common.js";
import { rootUses } from "../src/segment/activity.js";
import { AeKeySchema, createKeyTools, decideInput, firstFileOf, keyMismatches, keyPictureChecks, newKeyJobId, planKeyFrames, readKeyStats, scanSequence, selectMasks, sizeRefusal, type KeyLayer, type KeyRead, type KeyWant } from "../src/tools/ext/key-ai.js";
import { ALL_TOOLS } from "../src/tools/registry.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-key-tool-"));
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-key-${tag}-`));
  tmpDirs.push(d);
  return d;
};

type Out = Record<string, any>;
const W = 64;
const H = 36;
const FPS = 10;
const COPY_ID = 900;

// ---------- layers the fake host reports ----------

function layer(over: Partial<KeyLayer> = {}): KeyLayer {
  return {
    index: 3,
    id: 101,
    name: "Plate",
    enabled: true,
    locked: false,
    has_video: true,
    three_d: false,
    in_point: 0,
    out_point: 3,
    start_time: 0,
    stretch: 100,
    time_remap: false,
    parented: false,
    effects: 0,
    masks: [],
    track_matte: null,
    source: { id: 11, name: "Plate_00000.exr", kind: "file", file: "C:/none/Plate_00000.exr", width: W, height: H, frame_rate: FPS, frames: 30, is_still: false },
    transform: { identity: true, reasons: [], anchor_keyed: false },
    ...over,
  };
}
const comp = { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: FPS, duration: 3, work_area_start: 0, work_area_duration: 3, num_layers: 4 };
const readOf = (l: KeyLayer, extra: Partial<KeyRead> = {}): KeyRead => ({ comp, layer: l, hint_layer: null, existing: [], folder: null, ...extra });

/** A plate's sequence on disk: Plate_00000.ext ... */
function sequenceOnDisk(dir: string, n: number, ext = "exr", prefix = "Plate_") {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `${prefix}${String(i).padStart(5, "0")}.${ext}`), `f${i}`);
  return path.join(dir, `${prefix}00000.${ext}`);
}

describe("schema", () => {
  it("defaults, and the rules for start, status and hints", () => {
    const ok = AeKeySchema.parse({ comp_id: 1, layer: { name: "Plate" }, expect: { project_path: "p.aep" } });
    expect(ok).toMatchObject({ hint: "none", outputs: "cutout", despill: 0.5, plate: "hide", max_frames: 1500, low_vram: "auto", wait_s: 45, max_seconds: 540 });
    const bad = (v: Record<string, unknown>) => AeKeySchema.safeParse({ expect: { project_path: "p.aep" }, ...v });
    expect(bad({}).success).toBe(false);
    expect(bad({ action: "status" }).success).toBe(false);
    expect(bad({ job_id: "key_x" }).success).toBe(true);
    expect(bad({ comp_id: 1, layer: { id: 1 }, job_id: "key_x", action: "start" }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, hint: "first_frame" }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, hint: "sam" }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, hint: "mask", hint_layer: { id: 2 } }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, hint_layer: { id: 2 } }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, hint: "first_frame", hint_layer: { id: 2 }, hint_frames: "all" }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, hint: "sam", hint_layer: { id: 2 }, hint_frames: "all" }).success).toBe(true);
    expect(bad({ comp_id: 1, layer: { id: 1 }, mask: 1 }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, outputs: "matte", plate: "keep" }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, range: { start: 2, end: 1 } }).success).toBe(false);
    expect(bad({ comp_id: 1, layer: { id: 1 }, despill: 1.5 }).success).toBe(false);
  });

  it("is registered: 202 tools, with ae_key among them", () => {
    expect(ALL_TOOLS.length).toBe(202);
    expect(ALL_TOOLS.some((t) => t.name === "ae_key")).toBe(true);
  });

  it("teaches ae_key against ae_key_greenscreen, and that only the person installs CorridorKey", () => {
    const d = createKeyTools()[0].description;
    expect(d).toMatch(/ae_key_greenscreen/);
    expect(d).toMatch(/installed only by the person/);
    expect(d).toMatch(/never try to install/);
  });
});

describe("frames and the input decision", () => {
  it("plans from the layer's span, narrows with range, refuses an empty or too long one", () => {
    const r = readOf(layer({ in_point: 0.5, out_point: 2 }));
    expect(planKeyFrames(r, undefined, 1500)).toMatchObject({ f0: 5, n: 15, clamped: false });
    expect(planKeyFrames(r, { start: 1, end: 1.4 }, 1500)).toMatchObject({ f0: 10, n: 5 });
    expect(planKeyFrames(r, { start: 0, end: 9 }, 1500)).toMatchObject({ f0: 5, n: 15, clamped: true });
    expect(() => planKeyFrames(r, { start: 2.5, end: 2.9 }, 1500)).toThrow(/no frames/);
    expect(() => planKeyFrames(r, undefined, 10)).toThrow(/more than max_frames/);
  });

  it("scans a numbered sequence", () => {
    const d = tmp("scan");
    const first = sequenceOnDisk(d, 4, "png", "clip.");
    const s = scanSequence(first)!;
    expect(s.firstNumber).toBe(0);
    expect([...s.files.keys()]).toEqual([0, 1, 2, 3]);
    expect(scanSequence(path.join(d, "clip.mov"))).toBeNull();
  });

  it("EXR sequence, identity transform: direct, linear, EXR; with the frames mapped through the layer's start time", () => {
    const d = tmp("exr");
    const first = sequenceOnDisk(d, 30, "exr");
    const r = readOf(layer({ start_time: 0.2, source: { ...layer().source!, file: first } }));
    const plan = planKeyFrames(r, { start: 0.5, end: 0.7 }, 1500);
    const got = decideInput(r, plan, "first_frame");
    expect(got).toMatchObject({ mode: "direct", format: "exr", linear: true, ext: "exr" });
    // comp frame 5 at start_time 0.2 s is source frame 3
    expect((got as any).files.map((f: string) => path.basename(f))).toEqual(["Plate_00003.exr", "Plate_00004.exr", "Plate_00005.exr"]);
  });

  it("PNG and JPG sequences go direct as png16 (not linear)", () => {
    const d = tmp("png");
    const first = sequenceOnDisk(d, 30, "png");
    const r = readOf(layer({ source: { ...layer().source!, file: first } }));
    expect(decideInput(r, planKeyFrames(r, undefined, 1500), "none")).toMatchObject({ mode: "direct", format: "png16", linear: false });
    const d2 = tmp("jpg");
    const f2 = sequenceOnDisk(d2, 30, "jpg");
    const r2 = readOf(layer({ source: { ...layer().source!, file: f2 } }));
    expect(decideInput(r2, planKeyFrames(r2, undefined, 1500), "none")).toMatchObject({ mode: "direct", format: "png16", ext: "jpg" });
  });

  it("renders for a movie, a time remap, a stretch, another frame rate, a missing frame, a comp source", () => {
    const d = tmp("why");
    const first = sequenceOnDisk(d, 30, "exr");
    const src = { ...layer().source!, file: first };
    const why = (over: Partial<KeyLayer>) => {
      const r = readOf(layer({ source: src, ...over }));
      const got = decideInput(r, planKeyFrames(r, undefined, 1500), "none");
      expect(got.mode).toBe("render");
      return (got as any).why.join(" | ") as string;
    };
    expect(why({ source: { ...src, file: "C:/clip.mov" } })).toMatch(/not an EXR, PNG or JPG/);
    expect(why({ time_remap: true })).toMatch(/time-remapped/);
    expect(why({ stretch: 50 })).toMatch(/time-stretched/);
    expect(why({ source: { ...src, frame_rate: 24 } })).toMatch(/24 fps/);
    expect(why({ source: { ...src, kind: "comp", file: null } })).toMatch(/not a file sequence/);
    expect(why({ source: { ...src, is_still: true } })).toMatch(/single image/);
    fs.rmSync(path.join(d, "Plate_00007.exr"));
    expect(why({})).toMatch(/not on disk/);
  });

  it("a hint on a moved or scaled layer renders (the hint is drawn in comp space); an unmoved one stays direct", () => {
    const d = tmp("hint");
    const first = sequenceOnDisk(d, 30, "exr");
    const src = { ...layer().source!, file: first };
    const moved = readOf(layer({ source: src, transform: { identity: false, reasons: ["scaled"], anchor_keyed: false } }));
    expect(decideInput(moved, planKeyFrames(moved, undefined, 1500), "none").mode).toBe("direct");
    const g = decideInput(moved, planKeyFrames(moved, undefined, 1500), "first_frame");
    expect(g.mode).toBe("render");
    expect((g as any).why.join(" ")).toMatch(/scaled/);
  });

  it("selects masks by index or name, and refuses a plate without masks or a mask that is not there", () => {
    const l = layer({ masks: [{ index: 1, name: "Body", mode: 6813 }, { index: 2, name: "Head", mode: 6813 }] });
    expect(selectMasks(l, undefined)).toEqual([1, 2]);
    expect(selectMasks(l, 2)).toEqual([2]);
    expect(selectMasks(l, "Body")).toEqual([1]);
    expect(() => selectMasks(l, "Arm")).toThrow(/named "Arm"/);
    expect(() => selectMasks(layer(), undefined)).toThrow(/has no masks/);
  });

  it("names a job id and the first file of an output from the runner's printf pattern", () => {
    expect(newKeyJobId()).toMatch(/^key_[a-z0-9]+_[0-9a-f]{6}$/);
    expect(firstFileOf({ dir: "D", first: 0, count: 3, ext: "png", pattern: "Plate_matte_%05d.png" })).toBe(path.join("D", "Plate_matte_00000.png"));
  });
});

describe("picture checks from the helper's statistics", () => {
  const steady = (n: number) => Array.from({ length: n }, () => ({ coverage: 0.3, semi: 0.04, change: 0.005 }));
  it("passes a steady key with a solid core", () => {
    const p = keyPictureChecks(steady(20), 0, FPS);
    expect(p.verdict).toBe("pass");
    expect(p.checks.map((c) => c.check)).toEqual(["matte", "solid_core", "flicker"]);
  });
  it("fails an empty matte, and a whole one", () => {
    expect(keyPictureChecks(steady(20).map((s) => ({ ...s, coverage: 0 })), 0, FPS).checks[0]).toMatchObject({ check: "matte", verdict: "fail" });
    expect(keyPictureChecks(steady(20).map((s) => ({ ...s, coverage: 1 })), 0, FPS).checks[0]).toMatchObject({ verdict: "fail" });
  });
  it("warns when a third of the frames are empty, with their times", () => {
    const s = steady(12).map((x, i) => (i < 4 ? { ...x, coverage: 0 } : x));
    const c = keyPictureChecks(s, 5, FPS).checks[0];
    expect(c.verdict).toBe("warn");
    expect(c.worst_times).toEqual([0.5, 0.6, 0.7, 0.8]);
  });
  it("warns and fails on a matte that has no solid core", () => {
    expect(keyPictureChecks(steady(10).map((s) => ({ ...s, coverage: 0.3, semi: 0.15 })), 0, FPS).checks[1].verdict).toBe("warn");
    expect(keyPictureChecks(steady(10).map((s) => ({ ...s, coverage: 0.2, semi: 0.4 })), 0, FPS).checks[1].verdict).toBe("fail");
  });
  it("calls a flickering matte, and a single pop", () => {
    expect(keyPictureChecks(steady(10).map((s) => ({ ...s, change: 0.12 })), 0, FPS).checks[2].verdict).toBe("fail");
    const pop = steady(10).map((s, i) => (i === 6 ? { ...s, change: 0.2 } : s));
    const c = keyPictureChecks(pop, 0, FPS).checks[2];
    expect(c.verdict).toBe("warn");
    expect(c.worst_times).toEqual([0.6]);
  });
  it("reads the helper's stats file as per-measure lists (and as a list of frames); null when unreadable", () => {
    const d = tmp("stats");
    const f = path.join(d, "stats.json");
    fs.writeFileSync(f, JSON.stringify({ coverage: [0.2, 0.3], semi: [0.01, 0.02], delta: [0, 0.01] }));
    expect(readKeyStats(f)).toEqual([{ coverage: 0.2, semi: 0.01, change: 0 }, { coverage: 0.3, semi: 0.02, change: 0.01 }]);
    fs.writeFileSync(f, JSON.stringify({ frames: [{ coverage: 0.5, semi: 0.1, change: 0.02 }] }));
    expect(readKeyStats(f)).toEqual([{ coverage: 0.5, semi: 0.1, change: 0.02 }]);
    expect(readKeyStats(path.join(d, "nope.json"))).toBeNull();
  });
});

describe("read-back", () => {
  const want: KeyWant = { cutout: { name: "Plate KEY", frames: 10 }, matte: { name: "Plate KEY MATTE", frames: 10 }, start: 0.5, fps: FPS, folder: "C:/runs/Plate key", cutoutOn: true, plateEnabled: false };
  const row = (kind: "cutout" | "matte", over: Record<string, unknown> = {}) => ({
    kind,
    id: kind === "cutout" ? 301 : 302,
    index: kind === "cutout" ? 1 : 2,
    name: kind === "cutout" ? "Plate KEY" : "Plate KEY MATTE",
    enabled: kind === "cutout",
    locked: false,
    start_time: 0.5,
    in_point: 0.5,
    out_point: 1.5,
    ours: true,
    source: { id: 1, name: "s", kind: "file" as const, file: `C:/runs/Plate key/${kind}/x_00000.png`, width: W, height: H, frame_rate: FPS, frames: 10, is_still: false },
    ...over,
  });
  const good = (): KeyRead => readOf(layer({ enabled: false, index: 3, track_matte: { id: 302, name: "Plate KEY MATTE", type: 1, is_alpha: true } }), { existing: [row("cutout"), row("matte")] as any });
  it("matches a correct write", () => {
    expect(keyMismatches(good(), want)).toEqual([]);
  });
  it("names what is wrong: missing, off, late, wrong frames, other folder, plate on, matte not set", () => {
    const a = good();
    a.existing = [row("cutout", { enabled: false, start_time: 0.9, source: { ...row("cutout").source, frames: 9, file: "C:/else/x.png" } })] as any;
    a.layer.enabled = true;
    a.layer.track_matte = null;
    const paths = keyMismatches(a, want).map((m) => m.path);
    expect(paths).toEqual(expect.arrayContaining(["layers.matte", "layers.cutout.enabled", "layers.cutout.start_time", "layers.cutout.frames", "layers.cutout.file", "plate.enabled"]));
    const b = good();
    b.layer.track_matte = null;
    expect(keyMismatches(b, want).map((m) => m.path)).toContain("plate.track_matte");
    const c = good();
    c.existing[0].index = 5;
    expect(keyMismatches(c, want).map((m) => m.path)).toContain("layers.cutout.index");
  });
});

// ---------- the tool, with a fake host and a fake runner ----------

interface FakeOpts {
  layer?: KeyLayer;
  hintLayer?: KeyLayer;
  existing?: any[];
  readBack?: (applied: any, base: KeyRead) => KeyRead;
  failApply?: boolean;
  /** The size of the PNGs snapshotFrame writes (default the comp's). */
  renderSize?: { width: number; height: number };
}

function fakeAe(projPath: string, opts: FakeOpts = {}) {
  const calls: Array<{ fn: string; args: any }> = [];
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(tmp("q"), "quarantine.json"));
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const state: { applied: any | null } = { applied: null };
  const plate = opts.layer ?? layer();
  const faithful = (a: any, base: KeyRead): KeyRead => {
    const rows = [];
    if (a.cutout) rows.push({ kind: "cutout", id: 301, index: 1, name: a.names.cutout, enabled: a.cutout_on, locked: false, start_time: a.start_time, in_point: a.start_time, out_point: a.start_time + 1, ours: true, source: { id: 1, name: "s", kind: "file", file: a.cutout.first_file, width: W, height: H, frame_rate: a.fps, frames: a.cutout.frames, is_still: false } });
    if (a.matte) rows.push({ kind: "matte", id: 302, index: 2, name: a.names.matte, enabled: false, locked: false, start_time: a.start_time, in_point: a.start_time, out_point: a.start_time + 1, ours: true, source: { id: 2, name: "m", kind: "file", file: a.matte.first_file, width: W, height: H, frame_rate: a.fps, frames: a.matte.frames, is_still: false } });
    return { ...base, layer: { ...base.layer, index: 3, enabled: a.plate_enabled === null ? base.layer.enabled : a.plate_enabled, track_matte: a.matte ? { id: 302, name: a.names.matte, type: 1, is_alpha: true } : base.layer.track_matte }, existing: rows as any };
  };
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") return ok({ ok: true, project_path: projPath, comp_id: 1, comp_is_valid: true });
      if (fn === "keyRead") {
        const base = readOf(args.layer?.id === 202 ? (opts.hintLayer as KeyLayer) : plate, { hint_layer: opts.hintLayer ?? null });
        if (state.applied) return ok((opts.readBack ?? faithful)(state.applied, base));
        return ok({ ...base, existing: opts.existing ?? [] });
      }
      if (fn === "patchfitInfo") return ok({ comp: { ...comp, frame_duration: 1 / FPS, time: 0, shutter_angle: 180, shutter_phase: -90, motion_blur: false, bits_per_channel: 8, linear_blending: false, working_space: null, linearize_working_space: null }, layer: null, hidden: [], show: [{ index: 3, id: 101 }, { index: 2, id: 202 }], total_layers: 4 });
      if (fn === "planarIsolateBegin") return ok({ copy_id: COPY_ID, copy_name: "_chroma_plate_Main", original_id: 1 });
      if (fn === "planarIsolateEnd") return ok({ removed: true, copy_id: COPY_ID });
      if (fn === "keyPrepareCopy") return ok({ full_res: true, effects_off: args.effects_off, masks_on: args.keep ? args.keep.length : 0, masks_off: args.keep ? 1 : 0 });
      if (fn === "snapshotFrame") {
        fs.mkdirSync(path.dirname(args.output_path), { recursive: true });
        const rs = opts.renderSize ?? { width: W, height: H };
        fs.writeFileSync(args.output_path, PNG.sync.write(new PNG(rs)));
        return ok({ path: args.output_path, time: args.time, width: W, height: H, bpc: 8 });
      }
      if (fn === "keyApply") {
        if (opts.failApply) throw new Error("'Plate' is locked.");
        state.applied = args;
        return ok({
          layers: [args.cutout ? { kind: "cutout", id: 301, name: args.names.cutout, index: 1, enabled: args.cutout_on } : null, args.matte ? { kind: "matte", id: 302, name: args.names.matte, index: 2, enabled: false } : null].filter(Boolean),
          sequences: [],
          removed_layers: [],
          removed_items: [],
          plate: { id: 101, name: "Plate", enabled: args.plate_enabled ?? true, matte: null, previous_matte: null, cleared_matte: null },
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

/** A fake runner: records the request, writes the sequences the helper would, answers at once or when released. */
function fakeRunner(o: { mode?: "instant" | "manual"; fail?: { error: string; message: string }; stats?: unknown; cancelEnds?: boolean } = {}) {
  const reqs: CkKeyRequest[] = [];
  const cancels: string[] = [];
  const pending: Array<() => void> = [];
  const start = (req: CkKeyRequest, hooks: { onEvent: (e: any) => void }): CkJob => {
    reqs.push(req);
    hooks.onEvent({ event: "progress", phase: "key", done: 2, total: 10 });
    const frames = fs.readdirSync(req.input).length;
    const finish = (): CkKeyResult => {
      if (o.fail) return { ok: false, error: o.fail.error as any, message: o.fail.message, gpu: null };
      const outputs: any = {};
      for (const kind of req.outputs ?? ["cutout", "matte"]) {
        const ext = kind === "cutout" && req.format === "exr" ? "exr" : "png";
        const dir = path.join(req.output, kind);
        fs.mkdirSync(dir, { recursive: true });
        for (let i = 0; i < frames; i++) fs.writeFileSync(path.join(dir, `${req.name}_${kind}_${String(i).padStart(5, "0")}.${ext}`), "x");
        outputs[kind] = { dir, first: 0, count: frames, ext, pattern: `${req.name}_${kind}_%05d.${ext}` };
      }
      fs.writeFileSync(req.stats as string, JSON.stringify(o.stats ?? { coverage: Array(frames).fill(0.3), semi: Array(frames).fill(0.04), delta: Array(frames).fill(0.005) }));
      fs.writeFileSync(req.review as string, "png");
      return { ok: true, name: req.name ?? "", format: req.format, frames, width: W, height: H, outputs, chunk: 4, stride: 2, low_vram: false, budget_gb: 8, estimate_gb: 5, vram_peak_gb: 6.1, load_seconds: 1, seconds: 12, review_path: req.review ?? null, stats_path: req.stats ?? null, device: "cuda:0", notes: [], gpu: { uuid: "GPU-1", name: "RTX 4090" } };
    };
    let endNow: (r: CkKeyResult) => void = () => undefined;
    const promise = o.mode === "manual" ? new Promise<CkKeyResult>((res) => ((endNow = res), pending.push(() => res(finish())))) : Promise.resolve(finish());
    // cancelEnds: a job waiting for a GPU leaves the line as soon as it is cancelled, like ck-run's
    return { promise, cancel: () => { cancels.push(req.jobId); if (o.cancelEnds) endNow({ ok: false, error: "cancelled", message: "The key job was cancelled before it started.", gpu: null }); }, gpu: () => ({ uuid: "GPU-1", name: "RTX 4090" }), position: () => 0 };
  };
  return { start, reqs, cancels, release: () => pending.splice(0).forEach((f) => f()) };
}

const project = () => {
  const dir = tmp("proj");
  return { dir, aep: path.join(dir, "show.aep"), plates: path.join(dir, "Chroma", "MCP", "show plates") };
};

function setup(runner = fakeRunner(), installed: { ok: true } | { ok: false; why: string } = { ok: true }) {
  const root = tmp("segroot");
  const jobs = new SegmentJobs();
  const tool = createKeyTools({ jobs, ck: { root: () => root, installed: () => installed, start: runner.start } })[0];
  return { root, jobs, tool, runner };
}
const args = (aep: string, extra: Record<string, unknown> = {}) => AeKeySchema.parse({ comp_id: 1, layer: { id: 101 }, wait_s: 5, expect: { project_path: aep }, ...extra });
const exrLayer = (over: Partial<KeyLayer> = {}) => layer({ source: { ...layer().source!, file: sequenceOnDisk(tmp("src"), 30, "exr") }, ...over });

describe("ae_key", () => {
  it("direct EXR: links the plate's frames, keys scene-linear, writes cutout and matte with a receipt and a passing picture check", async () => {
    const p = project();
    const { tool, runner, root } = setup();
    const ae = fakeAe(p.aep, { layer: exrLayer() });
    const out = (await tool.handler(args(p.aep, { outputs: "both", range: { start: 0.5, end: 0.9 } }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: true, state: "written", frames: 5, range: [0.5, 0.9], outputs: ["cutout", "matte"] });
    expect(out.input).toMatchObject({ mode: "direct", format: "exr", linear: true });
    expect(ae.fns()).not.toContain("planarIsolateBegin");
    const req = runner.reqs[0];
    expect(req).toMatchObject({ format: "exr", linear: true, outputs: ["cutout", "matte"], despill: 0.5, fps: FPS, hintFirst: null, hintDir: null, lowVram: "auto" });
    expect(path.dirname(req.input)).toBe(path.join(root, "jobs", out.job_id));
    expect(path.dirname(req.output)).toBe(p.plates);
    expect(path.basename(req.output)).toBe("Plate key");
    expect(fs.existsSync(path.join(req.output, ".chroma-key.json"))).toBe(true);
    // the helper's frames went when it was done; the job folder (review, stats) stays
    expect(fs.existsSync(req.input)).toBe(false);
    expect(fs.existsSync(path.join(root, "jobs", out.job_id, "stats.json"))).toBe(true);
    const apply = ae.state.applied;
    expect(apply).toMatchObject({ comp_id: 1, plate_id: 101, mode: "direct", fps: FPS, start_time: 0.5, cutout_on: true, plate_enabled: false, replace_existing: false, names: { cutout: "Plate KEY", matte: "Plate KEY MATTE" } });
    expect(apply.cutout).toEqual({ first_file: path.join(p.plates, "Plate key", "cutout", "Plate_cutout_00000.exr"), frames: 5 });
    expect(apply.matte.first_file).toBe(path.join(p.plates, "Plate key", "matte", "Plate_matte_00000.png"));
    // the read-back is a separate call, after the write
    const fns = ae.fns();
    expect(fns.slice(fns.indexOf("keyApply") + 1)).toContain("keyRead");
    expect(out.write.receipt.matches).toBe(true);
    expect(out.picture).toMatchObject({ verdict: "pass" });
    expect(out.review_path).toBe(path.join(root, "jobs", out.job_id, "review.png"));
    expect(out.notes.join(" ")).toMatch(/scene-linear/);
  });

  it("render path: shows the plate alone in the copy even when it is off, keys PNG, plate 'keep' leaves it on", async () => {
    const p = project();
    const { tool, runner } = setup();
    const ae = fakeAe(p.aep, { layer: layer({ enabled: false, source: { ...layer().source!, file: "C:/clip.mov" } }) });
    const out = (await tool.handler(args(p.aep, { plate: "keep", range: { start: 0, end: 0.4 } }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: true, state: "written", frames: 5 });
    expect(out.input.mode).toBe("render");
    const iso = ae.calls.find((c) => c.fn === "planarIsolateBegin")!;
    expect(iso.args.show_layers).toEqual([{ index: 3, id: 101 }]);
    expect(ae.calls.filter((c) => c.fn === "snapshotFrame").map((c) => c.args.time)).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
    expect(runner.reqs[0]).toMatchObject({ format: "png16", linear: false, outputs: ["cutout"] });
    expect(ae.state.applied).toMatchObject({ mode: "render", plate_enabled: null, cutout_on: true });
  });

  it("hint mask: renders the plate's masks as alpha on the first frame, only the chosen masks on", async () => {
    const p = project();
    const { tool, runner } = setup();
    const masks = [{ index: 1, name: "Body", mode: 6813 }, { index: 2, name: "Head", mode: 6813 }];
    const ae = fakeAe(p.aep, { layer: layer({ masks, source: { ...layer().source!, file: "C:/clip.mov" } }) });
    const out = (await tool.handler(args(p.aep, { hint: "mask", mask: "Head", range: { start: 0, end: 0.2 } }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    const solo = ae.calls.filter((c) => c.fn === "keyPrepareCopy").pop()!; // the last: the hint render, after the plate render's
    // the copy is set up for the mask hint: only mask 2 on, and the plate's own effects off
    expect(solo.args).toMatchObject({ copy_id: COPY_ID, keep: [2], layer_name: "Plate", effects_off: true });
    expect(runner.reqs[0].hintFirst).toMatch(/hint_first\.png$/);
    expect(out.hint).toMatchObject({ hint: "mask", frames: 1, quality: 0.95 });
    expect(runner.reqs[0].hintQuality).toBe(0.95);
  });

  it("hint sam: reads an ae_segment layer's PNGs on disk, mapped through its start time; a scaled plate with a hint renders", async () => {
    const p = project();
    const d = tmp("seg");
    const segDir = path.join(d, "Walk seg");
    fs.mkdirSync(path.join(segDir, "hand"), { recursive: true });
    fs.writeFileSync(path.join(segDir, ".chroma-segment.json"), "{}");
    const png = PNG.sync.write(new PNG({ width: W, height: H }));
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(segDir, "hand", `Walk_hand_${String(i).padStart(5, "0")}.png`), png);
    const hint = layer({ index: 2, id: 202, name: "Walk SEG hand", start_time: 0.3, source: { id: 5, name: "s", kind: "file", file: path.join(segDir, "hand", "Walk_hand_00000.png"), width: W, height: H, frame_rate: FPS, frames: 10, is_still: false } });
    const { tool, runner } = setup();
    const ae = fakeAe(p.aep, { layer: layer({ source: { ...layer().source!, file: "C:/clip.mov" } }), hintLayer: hint });
    const out = (await tool.handler(args(p.aep, { hint: "sam", hint_layer: { id: 202 }, hint_frames: "all", range: { start: 0.3, end: 0.6 } }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(runner.reqs[0].hintDir).toMatch(/hint$/);
    expect(runner.reqs[0].hintFirst).toBeNull();
    expect(out.hint).toMatchObject({ hint: "sam", frames: 4 });
    // a hint on every frame is trusted less by default (0.75), as the key follows it closely
    expect(out.hint).toMatchObject({ quality: 0.75 });
    expect(runner.reqs[0].hintQuality).toBe(0.75);
    // a first_frame/sam hint renders the layer as it is: its effects stay (documented), and no masks are soloed
    expect(ae.calls.filter((c) => c.fn === "keyPrepareCopy").every((c) => c.args.effects_off === false && c.args.keep === null)).toBe(true);

    const p2 = project();
    const ae2 = fakeAe(p2.aep, { layer: exrLayer({ transform: { identity: false, reasons: ["scaled"], anchor_keyed: false } }), hintLayer: hint });
    const out2 = (await setup().tool.handler(args(p2.aep, { hint: "sam", hint_layer: { id: 202 }, range: { start: 0.3, end: 0.5 } }), ae2.ctx)) as Out;
    expect(out2.ok).toBe(true);
    expect(out2.input.mode).toBe("render");
    expect(out2.hint).toMatchObject({ frames: 1, quality: 0.95 });

    // a quality the call sets is used as given, on every frame too
    const p3 = project();
    const s3 = setup();
    const out3 = (await s3.tool.handler(args(p3.aep, { hint: "sam", hint_layer: { id: 202 }, hint_frames: "all", hint_quality: 0.6, range: { start: 0.3, end: 0.6 } }), fakeAe(p3.aep, { layer: layer({ source: { ...layer().source!, file: "C:/clip.mov" } }), hintLayer: hint }).ctx)) as Out;
    expect(out3.ok).toBe(true);
    expect(s3.runner.reqs[0].hintQuality).toBe(0.6);
    expect(out3.hint).toMatchObject({ quality: 0.6 });
  });

  it("hint sam refuses a layer that is not ae_segment's", async () => {
    const p = project();
    const d = tmp("notseg");
    fs.mkdirSync(path.join(d, "x", "hand"), { recursive: true });
    const f = path.join(d, "x", "hand", "a_00000.png");
    fs.writeFileSync(f, PNG.sync.write(new PNG({ width: W, height: H })));
    const hint = layer({ id: 202, name: "A", source: { id: 5, name: "s", kind: "file", file: f, width: W, height: H, frame_rate: FPS, frames: 1, is_still: false } });
    const ae = fakeAe(p.aep, { layer: exrLayer(), hintLayer: hint });
    const out = (await setup().tool.handler(args(p.aep, { hint: "sam", hint_layer: { id: 202 }, range: { start: 0, end: 0.2 } }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, error: "bad_args" });
    expect(out.message).toMatch(/not an ae_segment layer/);
    expect(ae.state.applied).toBeNull();
  });

  it("refuses before any work: CorridorKey missing (with the panel steps), too many frames, an unsaved project, a locked plate, earlier layers", async () => {
    const p = project();
    const missing = setup(fakeRunner(), { ok: false, why: "CorridorKey is not installed." });
    const ae = fakeAe(p.aep);
    const m = (await missing.tool.handler(args(p.aep), ae.ctx)) as Out;
    expect(m).toMatchObject({ ok: false, error: "corridorkey_missing" });
    expect(m.message).toMatch(/AI models/);
    expect(m.message).toMatch(/no tool installs CorridorKey/);
    expect(ae.calls.length).toBe(0);

    const { tool, runner } = setup();
    expect(await tool.handler(args(p.aep, { max_frames: 5 }), fakeAe(p.aep, { layer: exrLayer() }).ctx)).toMatchObject({ ok: false, error: "too_many_frames" });
    expect(((await tool.handler(args("<unsaved>"), fakeAe("<unsaved>").ctx)) as Out).ok).toBe(false);
    const locked = (await tool.handler(args(p.aep), fakeAe(p.aep, { layer: layer({ locked: true }) }).ctx)) as Out;
    expect(locked.message).toMatch(/locked/);
    const row = (ours: boolean) => [{ kind: "cutout", id: 9, index: 1, name: "Plate KEY", enabled: true, locked: false, start_time: 0, in_point: 0, out_point: 1, ours, source: null }];
    const earlier = (await tool.handler(args(p.aep), fakeAe(p.aep, { existing: row(true) }).ctx)) as Out;
    expect(earlier.message).toMatch(/replace_existing/);
    const theirs = (await tool.handler(args(p.aep), fakeAe(p.aep, { existing: row(false) }).ctx)) as Out;
    expect(theirs.message).toMatch(/did not make it/);
    expect(runner.reqs.length).toBe(0);
  });

  it("a long run returns running with its job_id and progress; status waits and writes once; cancel asks the runner to stop and writes nothing", async () => {
    const p = project();
    const runner = fakeRunner({ mode: "manual" });
    const { tool } = setup(runner);
    const ae = fakeAe(p.aep, { layer: exrLayer() });
    const run = (await tool.handler(args(p.aep, { range: { start: 0, end: 0.4 }, wait_s: 0 }), ae.ctx)) as Out;
    expect(run).toMatchObject({ ok: true, state: "running", frames: 5 });
    expect(run.progress).toMatchObject({ phase: "key", done: 2, total: 10 });
    expect(run.gpu).toBe("RTX 4090");
    expect(ae.state.applied).toBeNull();
    setTimeout(() => runner.release(), 20);
    const [a, b] = (await Promise.all([tool.handler(args(p.aep, { job_id: run.job_id }), ae.ctx), tool.handler(args(p.aep, { job_id: run.job_id }), ae.ctx)])) as Out[];
    expect(a.state).toBe("written");
    expect(b.state === "written" || b.already_written).toBeTruthy();
    expect(ae.fns().filter((f) => f === "keyApply").length).toBe(1);
    expect(((await tool.handler(args(p.aep, { job_id: run.job_id }), ae.ctx)) as Out).already_written).toBe(true);

    const p2 = project();
    const ae2 = fakeAe(p2.aep, { layer: exrLayer() });
    const r2 = fakeRunner({ mode: "manual" });
    const t2 = setup(r2);
    const run2 = (await t2.tool.handler(args(p2.aep, { range: { start: 0, end: 0.4 }, wait_s: 0 }), ae2.ctx)) as Out;
    await t2.tool.handler(args(p2.aep, { job_id: run2.job_id, action: "cancel", wait_s: 0 }), ae2.ctx);
    expect(r2.cancels).toEqual([run2.job_id]);
    expect(ae2.state.applied).toBeNull();
  });

  it("hint sam with hint_frames all runs when the subject is not in the first frame; first-frame mode refuses; no matte anywhere refuses", async () => {
    const mk = () => {
      const d = tmp("seg");
      const segDir = path.join(d, "Walk seg");
      fs.mkdirSync(path.join(segDir, "hand"), { recursive: true });
      fs.writeFileSync(path.join(segDir, ".chroma-segment.json"), "{}");
      const png = PNG.sync.write(new PNG({ width: W, height: H }));
      for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(segDir, "hand", `Walk_hand_${String(i).padStart(5, "0")}.png`), png);
      const at = (start: number) => layer({ index: 2, id: 202, name: "Walk SEG hand", start_time: start, source: { id: 5, name: "s", kind: "file", file: path.join(segDir, "hand", "Walk_hand_00000.png"), width: W, height: H, frame_rate: FPS, frames: 10, is_still: false } });
      return at;
    };
    const at = mk();
    const plateLayer = layer({ source: { ...layer().source!, file: "C:/clip.mov" } });
    // the matte starts 0.3 s in; the run starts at 0.1 s
    const p = project();
    const all = (await setup().tool.handler(args(p.aep, { hint: "sam", hint_layer: { id: 202 }, hint_frames: "all", range: { start: 0.1, end: 0.6 } }), fakeAe(p.aep, { layer: plateLayer, hintLayer: at(0.3) }).ctx)) as Out;
    expect(all.ok).toBe(true);
    expect(all.hint).toMatchObject({ hint: "sam", frames: 6 });
    expect(String(all.hint.what)).toMatch(/empty hint/);
    const p2 = project();
    const first = (await setup().tool.handler(args(p2.aep, { hint: "sam", hint_layer: { id: 202 }, range: { start: 0.1, end: 0.6 } }), fakeAe(p2.aep, { layer: plateLayer, hintLayer: at(0.3) }).ctx)) as Out;
    expect(first).toMatchObject({ ok: false, error: "bad_args", message: expect.stringMatching(/no matte on the run's first frame/) });
    // a matte that ends before the run starts: nothing for "all" to use
    const p3 = project();
    const none = (await setup().tool.handler(args(p3.aep, { hint: "sam", hint_layer: { id: 202 }, hint_frames: "all", range: { start: 0, end: 0.4 } }), fakeAe(p3.aep, { layer: plateLayer, hintLayer: at(5) }).ctx)) as Out;
    expect(none).toMatchObject({ ok: false, error: "bad_args", message: expect.stringMatching(/no matte on any frame of the run/) });
  });

  it("refuses frames that render at another size than the comp, and sets the copy to full resolution first", async () => {
    const p = project();
    const { tool, runner } = setup();
    const ae = fakeAe(p.aep, { layer: layer({ source: { ...layer().source!, file: "C:/clip.mov" } }), renderSize: { width: W / 2, height: H / 2 } });
    const out = (await tool.handler(args(p.aep, { range: { start: 0, end: 0.2 } }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, error: "render_failed", message: expect.stringMatching(/rendered 32x18 but the comp is 64x36.*Full/) });
    expect(runner.reqs.length).toBe(0);
    expect(ae.fns()).toContain("keyPrepareCopy");
    expect(ae.calls.find((c) => c.fn === "keyPrepareCopy")!.args.copy_id).toBe(COPY_ID);
    expect(sizeRefusal({ width: W, height: H }, { width: W, height: H }, "The plate")).toBeNull();
    expect(sizeRefusal(null, { width: W, height: H }, "The plate")).toBeNull();
  });

  it("holds the AI models folder from before the first await until the layers are written, and a Move is refused meanwhile", async () => {
    const p = project();
    const runner = fakeRunner({ mode: "manual" });
    const { tool, root } = setup(runner);
    const ae = fakeAe(p.aep, { layer: layer({ source: { ...layer().source!, file: "C:/clip.mov" } }) });
    expect(rootUses(root)).toEqual([]);
    const started = tool.handler(args(p.aep, { range: { start: 0, end: 0.2 }, wait_s: 0 }), ae.ctx);
    // the handler has run up to its first await: the folder is already in use (the plate render takes minutes)
    expect(rootUses(root)).toHaveLength(1);
    expect(rootUses(root)[0]).toMatch(/ae_key job key_/);
    const run = (await started) as Out;
    expect(run.state).toBe("running");
    // the helper ends: the result waits to be written, and the folder stays in use
    runner.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(rootUses(root)).toHaveLength(1);
    const done = (await tool.handler(args(p.aep, { job_id: run.job_id }), ae.ctx)) as Out;
    expect(done.state).toBe("written");
    expect(rootUses(root)).toEqual([]);
  });

  it("releases the folder when a run is refused early, fails, or is discarded", async () => {
    const p = project();
    const { tool, root } = setup();
    const foreign = [{ kind: "cutout", id: 9, index: 1, name: "Plate KEY", enabled: true, locked: false, start_time: 0, in_point: 0, out_point: 1, ours: false, source: null }];
    const refused = (await tool.handler(args(p.aep), fakeAe(p.aep, { existing: foreign }).ctx)) as Out;
    expect(refused.ok).toBe(false);
    expect(rootUses(root)).toEqual([]);
    const f = setup(fakeRunner({ fail: { error: "out_of_memory", message: "x" } }));
    const ae = fakeAe(p.aep, { layer: exrLayer() });
    expect(((await f.tool.handler(args(p.aep, { range: { start: 0, end: 0.2 } }), ae.ctx)) as Out).ok).toBe(false);
    expect(rootUses(f.root)).toEqual([]);
    // finished, then cancelled before the write: discarded
    const runner = fakeRunner({ mode: "manual" });
    const d = setup(runner);
    const run = (await d.tool.handler(args(p.aep, { range: { start: 0, end: 0.2 }, wait_s: 0 }), ae.ctx)) as Out;
    await d.tool.handler(args(p.aep, { job_id: run.job_id, action: "cancel", wait_s: 0 }), ae.ctx);
    runner.release();
    await new Promise((r) => setTimeout(r, 20));
    await d.tool.handler(args(p.aep, { job_id: run.job_id, action: "cancel", wait_s: 0 }), ae.ctx);
    expect(rootUses(d.root)).toEqual([]);
  });

  it("answers a cancel of a run that waits for a GPU with ok:true, cancelled:true", async () => {
    const p = project();
    const runner = fakeRunner({ mode: "manual", cancelEnds: true });
    const { tool, root } = setup(runner);
    const ae = fakeAe(p.aep, { layer: exrLayer() });
    const run = (await tool.handler(args(p.aep, { range: { start: 0, end: 0.2 }, wait_s: 0 }), ae.ctx)) as Out;
    const out = (await tool.handler(args(p.aep, { job_id: run.job_id, action: "cancel", wait_s: 5 }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: true, cancelled: true, written: false, state: "cancelled" });
    expect(ae.state.applied).toBeNull();
    expect(rootUses(root)).toEqual([]);
    // a status call still reports the cancelled run as such
    expect(await tool.handler(args(p.aep, { job_id: run.job_id }), ae.ctx)).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("an unknown job", async () => {
    const p = project();
    const { tool } = setup();
    expect(await tool.handler(args(p.aep, { job_id: "key_nope" }), fakeAe(p.aep).ctx)).toMatchObject({ ok: false, error: "unknown_job" });
  });

  it("maps the runner's failures to plain messages, deletes the run folder, writes nothing", async () => {
    for (const [code, re] of [["cuda_missing", /NVIDIA GPU/], ["weights_missing", /AI models/], ["out_of_memory", /low_vram/], ["bad_input", /could not read the frames/]] as const) {
      const p = project();
      const runner = fakeRunner({ fail: { error: code, message: "boom" } });
      const { tool } = setup(runner);
      const ae = fakeAe(p.aep, { layer: exrLayer() });
      const out = (await tool.handler(args(p.aep, { range: { start: 0, end: 0.2 } }), ae.ctx)) as Out;
      expect(out).toMatchObject({ ok: false, state: "failed", error: code });
      expect(out.message).toMatch(re);
      expect(ae.state.applied).toBeNull();
      expect(fs.existsSync(runner.reqs[0].output)).toBe(false);
    }
  });

  it("a read-back that disagrees is reported in the receipt, and the write is not repeated", async () => {
    const p = project();
    const { tool } = setup();
    const ae = fakeAe(p.aep, {
      layer: exrLayer(),
      readBack: (a, base) => ({ ...base, layer: { ...base.layer, enabled: true }, existing: [{ kind: "cutout", id: 301, index: 1, name: a.names.cutout, enabled: false, locked: false, start_time: a.start_time, in_point: 0, out_point: 1, ours: true, source: { id: 1, name: "s", kind: "file", file: a.cutout.first_file, width: W, height: H, frame_rate: a.fps, frames: a.cutout.frames, is_still: false } }] as any }),
    });
    const out = (await tool.handler(args(p.aep, { range: { start: 0, end: 0.4 } }), ae.ctx)) as Out;
    expect(out.write.receipt.matches).toBe(false);
    expect(out.write.receipt.mismatches.map((m: any) => m.path)).toEqual(expect.arrayContaining(["layers.cutout.enabled", "plate.enabled"]));
    expect(ae.fns().filter((f) => f === "keyApply").length).toBe(1);
  });

  it("a failed picture check keeps the layers (applied, picture_check_failed) and never writes twice", async () => {
    const p = project();
    const runner = fakeRunner({ stats: { coverage: Array(5).fill(0), semi: Array(5).fill(0), delta: Array(5).fill(0) } });
    const { tool } = setup(runner);
    const ae = fakeAe(p.aep, { layer: exrLayer() });
    const out = (await tool.handler(args(p.aep, { range: { start: 0, end: 0.4 } }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, code: "picture_check_failed", applied: true });
    expect(out.picture.verdict).toBe("fail");
    const again = (await tool.handler(args(p.aep, { job_id: out.job_id }), ae.ctx)) as Out;
    expect(again.already_written).toBe(true);
    expect(ae.fns().filter((f) => f === "keyApply").length).toBe(1);
  });

  it("a write that fails says so and keeps the output for a later call with the job_id", async () => {
    const p = project();
    const { tool, runner } = setup();
    const ae = fakeAe(p.aep, { layer: exrLayer(), failApply: true });
    const out = (await tool.handler(args(p.aep, { range: { start: 0, end: 0.4 } }), ae.ctx)) as Out;
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/were not written|Call again/);
    expect(fs.existsSync(path.join(runner.reqs[0].output, "cutout"))).toBe(true);
  });
});
