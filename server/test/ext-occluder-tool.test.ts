import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { clearImportLutCache, measureImportLut } from "../src/tools/ext/import-lut.js";
import { labOf } from "../src/tools/ext/occluder-math.js";
import {
  AeOccluderMatteSchema,
  boxOf,
  cleanLook,
  cropFrame,
  frameToRef,
  freshFolder,
  occluderFolderName,
  occluderMismatches,
  occluderTools,
  outOfTime,
  sampleOf,
  scoreFrame,
  warpFrameToRef,
  warpRefToFrame,
  type Sample,
} from "../src/tools/ext/occluder.js";
import type { SegLayerRead, SegRead } from "../src/tools/ext/occluder-seg.js";
import { saveTrack } from "../src/tools/ext/planar.js";
import { AUTO_CHECKPOINT_TOOLS } from "../src/tools/ext/receipts.js";
import type { Mat3, PlanarTrack } from "../src/tools/ext/planar-math.js";
import { FakeLayer, FakeProject, loadHost, type FakeComp } from "./support/fake-ae.js";

// The track store and the frame folder live under the data dir: keep them out of the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-occluder-tool-"));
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
beforeEach(() => clearImportLutCache());
vi.setConfig({ testTimeout: 90000 });

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-occ-${tag}-`));
  tmpDirs.push(d);
  return d;
};

type Out = Record<string, any>;
type Pt = [number, number];
const translate = (tx: number, ty: number): Mat3 => [1, 0, tx, 0, 1, ty, 0, 0, 1];
const tex = (x: number, y: number, c: number) => 140 + 30 * Math.sin(0.31 * x + c) * Math.cos(0.27 * y) + 20 * Math.sin(0.11 * x + 0.17 * y + c);

// A surface sliding 1 px a frame to the right; a dark figure (a head on a body that runs off the bottom of the
// frame) crossing it from the left, 15 px a frame.
const W = 160;
const H = 120;
const FPS = 10;
const disc = (k: number) => ({ x: 10 + 15 * k, y: 60, r: 16 });
const inFigure = (k: number, x: number, y: number) => {
  const d = disc(k);
  return (x - d.x) ** 2 + (y - d.y) ** 2 < d.r * d.r || (y >= d.y && Math.abs(x - d.x) < 14);
};
const plate = (k: number, x: number, y: number, c: number) => (inFigure(k, x, y) ? 25 + 5 * c : tex(x - k, y, c));
const REGION: Pt[] = [[30, 15], [150, 15], [150, 110], [30, 110]];
// Behind glass: a plain brown backing sliding with the surface (1 px a frame), a reflection (a soft bright band) that
// slides 8 px a frame over it, and a striped letter fixed to the surface in front of the glass (no reflection on it).
const inGlassLetter = (k: number, x: number, y: number) => x - k >= 70 && x - k < 86 && y >= 40 && y < 56;
const bandAt = (k: number) => 20 + 8 * k;
const glassPlate = (k: number, x: number, y: number, c: number) => {
  if (inGlassLetter(k, x, y)) return Math.floor((x - k) / 3) % 2 ? 210 : 60;
  return [110, 80, 50][c] + 60 * Math.exp(-((x - bandAt(k)) ** 2) / 72);
};

function imageOf(w: number, h: number, f: (x: number, y: number, c: number) => number) {
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = Math.max(0, Math.min(255, Math.round(f(x, y, c))));
      data[(y * w + x) * 4 + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/** The surface's track: 1 px a frame to the right (`speed` px) from frame 0 (`refFrame` re-bases it), or standing still. */
const trackOf = (id: string, o: { still?: boolean; refFrame?: number; speed?: number } = {}) => {
  const ref = o.refFrame ?? 0;
  const speed = o.still ? 0 : (o.speed ?? 1);
  const frames = Array.from({ length: 10 }, (_, k) => ({ time: k / FPS, ok: true, H: translate(speed * (k - ref), 0), points: [], confidence: [], rms_px: 0, inliers: 1 }));
  saveTrack({ version: 1, track_id: id, comp_id: 1, comp_size: [W, H], fps: FPS, ref_time: ref / FPS, model: "translate", ref_points: [[0, 0]], frames, source: "test", created: "" } as PlanarTrack);
  return { track_id: id };
};

// ---------- the pipeline's pieces ----------

describe("the pipeline's pieces", () => {
  it("boxes round a polygon are clipped to the comp", () => {
    expect(boxOf([[10, 10], [30, 20]], 5, 100, 100)).toEqual({ x0: 5, y0: 5, w: 30, h: 20 });
    expect(boxOf([[-10, 90], [30, 120]], 0, 100, 100)).toEqual({ x0: 0, y0: 90, w: 30, h: 10 });
  });

  it("a half-size snapshot reaches the frame's edge: its outermost px are the image's edge pixels, seen", () => {
    // AE renders the snapshots at half size; the comp's edge px land a quarter pixel past the image's outer centres.
    const img = imageOf(W / 2, H / 2, (x, y, c) => (x === 0 ? 200 : x === W / 2 - 1 ? 60 : 120) + c);
    const poly: Pt[] = [[-10, -10], [W + 10, -10], [W + 10, H + 10], [-10, H + 10]];
    const fc = cropFrame(img, translate(0, 0), poly, W, H)!;
    expect(fc.fb).toEqual({ x0: 0, y0: 0, w: W, h: H });
    const row = 40 * fc.fb.w;
    expect([fc.rgb[row * 3], fc.rgb[(row + W - 1) * 3], fc.rgb[(row + 60) * 3]]).toEqual([200, 60, 120]);
    expect(fc.rgb[(W - 1) * 3 + 1]).toBe(61);
    const rb = boxOf(poly, 24, W, H);
    const s = sampleOf(img, translate(0, 0), rb, poly, W, H)!;
    expect([s.valid[40 * rb.w], s.valid[40 * rb.w + W - 1], s.valid[(H - 1) * rb.w + 5]]).toEqual([1, 1, 1]);
    expect(s.planes[0][40 * rb.w]).toBe(200);
  });

  it("a frame carried into the reference box and back comes out as it was", () => {
    const img = imageOf(W, H, (x, y, c) => tex(x - 3, y, c));
    const rb = boxOf(REGION, 4, W, H);
    const into = warpFrameToRef(img, translate(3, 0), rb, 1);
    // the reference box now holds the unshifted texture
    const i = (40 - rb.y0) * rb.w + (60 - rb.x0);
    expect(Math.abs(into.rgb[i * 3] - Math.round(tex(60.5 - 0.5, 40, 0)))).toBeLessThanOrEqual(1);
    expect(into.valid[i]).toBe(1);
    const planes = [0, 1, 2].map((c) => Float32Array.from({ length: rb.w * rb.h }, (_, j) => into.rgb[j * 3 + c]));
    const fb = boxOf(REGION.map(([x, y]) => [x + 3, y] as Pt), 4, W, H);
    const back = warpRefToFrame(planes, rb, [1, 0, -3, 0, 1, 0, 0, 0, 1], fb);
    const j = (40 - fb.y0) * fb.w + (63 - fb.x0);
    expect(Math.abs(back[0][j] - img.data[(40 * W + 63) * 4])).toBeLessThanOrEqual(1);
  });

  it("a crop and its map carried back to the reference", () => {
    const img = imageOf(W, H, (x, y, c) => tex(x - 2, y, c));
    const fc = cropFrame(img, translate(2, 0), REGION, W, H)!;
    expect(fc.polyT[0]).toEqual([32, 15]);
    const f = new Float32Array(fc.fb.w * fc.fb.h).map((_, i) => i % fc.fb.w);
    const rb = boxOf(REGION, 4, W, H);
    const back = frameToRef(f, fc, rb);
    // the reference pixel at comp x lands on frame-box column x + 2 - fb.x0
    const i = (50 - rb.y0) * rb.w + (70 - rb.x0);
    expect(back.valid[i]).toBe(1);
    expect(back.v[i]).toBeCloseTo(70 + 2 - fc.fb.x0, 4);
    expect(cropFrame(img, [0, 0, 0, 0, 0, 0, 0, 0, 0] as Mat3, REGION, W, H)).toBeNull();
  });

  it("frames said to be clean come first where someone stands over the same spot in most of the shot", async () => {
    const rb = boxOf(REGION, 24, W, H);
    // A dark block over x 90-120 from frame 3 on (7 of 10 frames); frames 0-2 show the surface clean.
    const still = (k: number, x: number, y: number, c: number) => (k >= 3 && x >= 90 && x < 120 && y >= 60 ? 25 + 5 * c : tex(x - k, y, c));
    const samples: Sample[] = [];
    for (let k = 0; k < 10; k++) samples.push(sampleOf(imageOf(W, H, (x, y, c) => still(k, x, y, c)), translate(k, 0), rb, REGION, W, H)!);
    const at = (clean: Float32Array[], x: number, y: number) => clean[0][(y - rb.y0) * rb.w + (x - rb.x0)];
    const median = await cleanLook(samples, REGION, rb);
    // Without them, the block is the look there (in the reference box, frame 0's place: x 90-120 at y 80).
    expect(Math.abs(at(median.clean, 100, 80) - 25)).toBeLessThan(10);
    const first = await cleanLook(samples, REGION, rb, async () => {}, samples.map((_, k) => k < 3));
    expect(Math.abs(at(first.clean, 100, 80) - tex(100, 80, 0))).toBeLessThan(4);
  });

  it("the clean look leaves out what passed in front, and the persistent level stays low on the surface", async () => {
    const rb = boxOf(REGION, 24, W, H);
    const samples: Sample[] = [];
    for (let k = 0; k < 10; k += 2) samples.push(sampleOf(imageOf(W, H, (x, y, c) => plate(k, x, y, c)), translate(k, 0), rb, REGION, W, H)!);
    const { clean, persist } = await cleanLook(samples, REGION, rb);
    let err = 0;
    let n = 0;
    let pmax = 0;
    for (let y = 30; y < 95; y += 3) {
      for (let x = 45; x < 140; x += 3) {
        const i = (y - rb.y0) * rb.w + (x - rb.x0);
        err += Math.abs(clean[0][i] - tex(x, y, 0));
        n++;
        pmax = Math.max(pmax, persist[i]);
      }
    }
    expect(err / n).toBeLessThan(3);
    expect(pmax).toBeLessThan(0.6);
    // scored against it, the frame with the disc in the middle has it, and nothing else
    const fc = cropFrame(imageOf(W, H, (x, y, c) => plate(5, x, y, c)), translate(5, 0), REGION, W, H)!;
    const { score, m } = scoreFrame(fc, clean, persist, rb);
    const d = disc(5);
    expect(score[(d.y - fc.fb.y0) * fc.fb.w + (d.x - fc.fb.x0)]).toBeGreaterThan(1.6);
    expect(score[(90 - fc.fb.y0) * fc.fb.w + (130 - fc.fb.x0)]).toBeLessThan(0.7);
    expect(m.region[(60 - fc.fb.y0) * fc.fb.w + (100 - fc.fb.x0)]).toBe(1);
    expect(labOf(fc.rgb, fc.fb.w, fc.fb.h).L.length).toBe(fc.fb.w * fc.fb.h);
  });
});

// ---------- the receipt ----------

describe("occluderMismatches", () => {
  const good = {
    fg: { index: 3, id: 30, name: "W FG", enabled: true, track_matte_type: 5015, matte_layer_id: 20 },
    matte: { index: 2, id: 20, name: "W MATTE", enabled: false },
    edge: { index: 1, id: 10, name: "W EDGE", enabled: true, frames: 10 },
    sequence: { id: 5, frames: 10 },
    insert_index: 4,
  };
  const w = { fg: { index: 3, id: 30, name: "W FG" }, matte: { index: 2, id: 20, name: "W MATTE" }, edge: { index: 1, id: 10, name: "W EDGE" }, luma_type: 5015 };

  it("a right pair passes", () => {
    expect(occluderMismatches(good, w, 10)).toEqual([]);
    expect(occluderMismatches(null, w, 10)).toEqual([]);
  });

  it("each wrong thing is named", () => {
    const paths = (o: any) => occluderMismatches(o, w, 10).map((m) => m.path);
    expect(paths({ ...good, fg: null, matte: null, edge: null })).toEqual(["fg", "matte", "edge"]);
    expect(paths({ ...good, fg: { ...good.fg, matte_layer_id: 99 } })).toContain("fg.matte_layer");
    expect(paths({ ...good, fg: { ...good.fg, track_matte_type: 5013 } })).toContain("fg.track_matte_type");
    expect(paths({ ...good, fg: { ...good.fg, enabled: false } })).toContain("fg.enabled");
    expect(paths({ ...good, insert_index: 7 })).toContain("fg.index");
    expect(paths({ ...good, sequence: { id: 5, frames: 9 } })).toContain("sequence.frames");
    expect(paths({ ...good, edge: { ...good.edge, index: 3 } })).toContain("edge.index");
    expect(paths({ ...good, edge: { ...good.edge, enabled: false, frames: 8 } })).toEqual(["edge.enabled", "edge.frames"]);
  });

  it("with reflections, the REFLECTIONS layer sits in Add mode between the insert and the FG", () => {
    const gr = { ...good, fg: { ...good.fg, index: 3 }, reflections: { index: 4, id: 40, name: "W REFLECTIONS", enabled: true, blending: 5220, frames: 10 }, insert_index: 5 };
    const wr = { ...w, reflections: { index: 4, id: 40, name: "W REFLECTIONS", blending: 5220 } };
    expect(occluderMismatches(gr, wr, 10)).toEqual([]);
    const paths = (o: any) => occluderMismatches(o, wr, 10).map((m) => m.path);
    expect(paths({ ...gr, reflections: null })).toEqual(["reflections"]);
    expect(paths({ ...gr, reflections: { ...gr.reflections, blending: 5212, enabled: false } })).toEqual(["reflections.enabled", "reflections.blending"]);
    expect(paths({ ...gr, reflections: { ...gr.reflections, index: 2, frames: 9 } })).toEqual(["fg.index", "reflections.index", "reflections.frames"]);
    expect(occluderMismatches({ ...gr, fg: { ...gr.fg, index: 2 } }, wr, 10).find((m) => m.path === "fg.index")?.message).toMatch(/REFLECTIONS/);
  });
});

// ---------- the tool against a fake AE ----------

const COPY_ID = 900;
const PROBE_COMP = 950;
/** What the fake AE does to an imported PNG: a curve (as colour management does). */
const curve = (v: number) => Math.round(255 * Math.pow(v / 255, 0.9));

interface FakeOpts {
  earlier?: boolean;
  /** The earlier set's matte sequence, its first frame on disk. */
  earlierFile?: string;
  /** A plain backing behind glass: a reflection sliding over it, a striped letter fixed in front. */
  glass?: boolean;
  failProbe?: boolean;
  /** The write throws as a broken bridge would: whether it ran is not known. */
  failApply?: boolean;
  /** The host refuses the write before its undo group (nothing changed). */
  refuseApply?: boolean; hostRefused?: boolean;
  /** The plate layer is locked; the earlier set's EDGE is locked. */
  lockedPlate?: boolean;
  lockedEarlier?: boolean;
  /** The earlier set's MATTE was not made by the tool for this insert (the read names it). */
  foreignEarlier?: boolean;
  /** ae_screen_replace's reflections layer on the insert (layer 1, id 150; the insert 2, the plate 3). */
  screenRefl?: boolean;
  /** Called on every render (a test's clock). */
  onRender?: () => void;
  /** The surface stands still (the figure still crosses it). */
  still?: boolean;
  /** The surface alone, sliding this many px a frame: nothing in front. */
  bare?: number;
  /** What occluderSegRead answers: a SEG layer (on top of the comp, its video on) and its sequence. */
  seg?: SegRead;
}

function fakeAe(projPath: string, opts: FakeOpts = {}) {
  const calls: Array<{ fn: string; args: any }> = [];
  const dir = tmp("q");
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const state: { applied: any | null } = { applied: null };
  // An earlier set, top down: EDGE, MATTE (off), FG, REFLECTIONS (Add), then the insert and the plate.
  const earlierIds = opts.earlier ? { fg: 300, matte: 301, edge: 302, reflections: 303 } : null;
  // On above the plate besides the insert: the SEG layer (its video on) and ae_screen_replace's reflections layer.
  const above = [...(opts.seg ? [{ index: 1, id: opts.seg.layers[0].id }] : []), ...(opts.screenRefl ? [{ index: opts.seg ? 2 : 1, id: 150 }] : [])];
  const plateIndex = earlierIds ? 6 : above.length + 2;
  const info = () => ({
    comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: FPS, frame_duration: 1 / FPS, duration: 1, time: 0, work_area_start: 0, work_area_duration: 1, shutter_angle: 180, shutter_phase: -90, motion_blur: false, bits_per_channel: 8, linear_blending: false, working_space: "Rec.709 Gamma 2.4", linearize_working_space: false },
    layer: { index: earlierIds ? 5 : 1, id: 100, name: "New side INSERT", locked: false, enabled: true, has_video: true, three_d: false, in_point: 0, out_point: 1, motion_blur: false, sampling_bicubic: false, frame_blend_none: false, quality_best: false, effects: [], masks: [], pinned: false },
    hidden: [],
    show: earlierIds ? [{ index: 1, id: earlierIds.edge }, { index: 3, id: earlierIds.fg }, { index: 4, id: earlierIds.reflections }, { index: 6, id: 101 }] : [...above, { index: plateIndex, id: 101 }],
    total_layers: earlierIds ? 6 : opts.seg ? plateIndex : 2,
  });
  const read = () => {
    if (state.applied && opts.glass) {
      return {
        fg: { index: 3, id: 30, name: "New side occluder FG", enabled: true, track_matte_type: 5015, matte_layer_id: 20 },
        matte: { index: 2, id: 20, name: "New side occluder MATTE", enabled: false },
        edge: { index: 1, id: 10, name: "New side occluder EDGE", enabled: true, frames: 10 },
        reflections: { index: 4, id: 40, name: "New side occluder REFLECTIONS", enabled: true, blending: 5220, frames: 10 },
        sequence: { id: 5, frames: 10 },
        num_layers: 6,
        insert_index: 5,
      };
    }
    if (state.applied) {
      return {
        fg: { index: 3, id: 30, name: "New side occluder FG", enabled: true, track_matte_type: 5015, matte_layer_id: 20 },
        matte: { index: 2, id: 20, name: "New side occluder MATTE", enabled: false },
        edge: { index: 1, id: 10, name: "New side occluder EDGE", enabled: true, frames: 10 },
        sequence: { id: 5, frames: 10 },
        num_layers: 5,
        insert_index: 4,
      };
    }
    if (earlierIds) {
      return {
        fg: { index: 3, id: earlierIds.fg, name: "New side occluder FG", enabled: true, track_matte_type: 5015, matte_layer_id: earlierIds.matte },
        matte: { index: 2, id: earlierIds.matte, name: "New side occluder MATTE", enabled: false },
        edge: { index: 1, id: earlierIds.edge, name: "New side occluder EDGE", enabled: true, locked: !!opts.lockedEarlier, frames: 10 },
        reflections: { index: 4, id: earlierIds.reflections, name: "New side occluder REFLECTIONS", enabled: true, blending: 5220, frames: 10 },
        sequence: { id: 6, frames: 10, file: opts.earlierFile ?? null },
        num_layers: 6,
        insert_index: 5,
        ...(opts.foreignEarlier ? { foreign: ["New side occluder MATTE"] } : {}),
      };
    }
    if (opts.screenRefl) return { fg: null, matte: null, edge: null, sequence: null, num_layers: 3, insert_index: 2, base_index: 1, screen_reflections: { index: 1, id: 150, name: "New side reflections" } };
    return { fg: null, matte: null, edge: null, sequence: null, num_layers: 2, insert_index: 1 };
  };
  const render = (compId: number, time: number) => {
    if (compId === PROBE_COMP) {
      return imageOf(256, 4, (x, y, c) => {
        const v = y === 0 || y === c + 1 ? x : 0;
        return curve(v);
      });
    }
    const k = Math.round(time * FPS);
    if (opts.glass) return imageOf(W, H, (x, y, c) => glassPlate(k, x, y, c));
    if (opts.still) return imageOf(W, H, (x, y, c) => (inFigure(k, x, y) ? 25 + 5 * c : tex(x, y, c)));
    if (opts.bare !== undefined) return imageOf(W, H, (x, y, c) => tex(x - (opts.bare as number) * k, y, c));
    return imageOf(W, H, (x, y, c) => plate(k, x, y, c));
  };
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") return ok({ ok: true, project_path: projPath, comp_id: 1, comp_is_valid: true });
      if (fn === "patchfitInfo") return ok(info());
      if (fn === "planarIsolateBegin") return ok({ copy_id: COPY_ID, copy_name: "_chroma_plate_Main", original_id: 1 });
      if (fn === "planarIsolateEnd") return ok({ removed: true, copy_id: COPY_ID });
      if (fn === "occluderRead") return ok({ ...read(), ...(args.plate ? { plate: { index: plateIndex, id: 101, name: "Plate", locked: !!opts.lockedPlate } } : {}) });
      if (fn === "occluderSegRead" && opts.seg) return ok(opts.seg);
      if (fn === "occluderProbeBegin") {
        if (opts.failProbe) throw new Error("import refused");
        return ok({ comp_id: PROBE_COMP, item_id: 951 });
      }
      if (fn === "occluderProbeEnd") return ok({ removed: [PROBE_COMP, 951] });
      if (fn === "snapshotFrame") {
        opts.onRender?.();
        fs.mkdirSync(path.dirname(args.output_path), { recursive: true });
        fs.writeFileSync(args.output_path, PNG.sync.write(Object.assign(new PNG({ width: 1, height: 1 }), render(args.comp_id, args.time))));
        // Written now by the test's clock too (the stale-frame check compares it with the request).
        if (opts.onRender) fs.utimesSync(args.output_path, Date.now() / 1000, Date.now() / 1000);
        return ok({ path: args.output_path, time: args.time });
      }
      if (fn === "occluderApply") {
        if (opts.failApply) throw new Error("The plate layer is locked.");
        if (opts.hostRefused) return { ok: false, error: { message: "The plate layer is locked: unlock it first.", kind: "refused", refused: true } };
        if (opts.refuseApply) return { ok: false, error: { message: "A 'New side occluder FG' ... layer is already in the comp: pass replace_existing, or another name.", kind: "bad_args", touched: false } };
        state.applied = args;
        return ok({ fg: { index: 3, id: 30, name: "New side occluder FG" }, matte: { index: 2, id: 20, name: "New side occluder MATTE" }, edge: { index: 1, id: 10, name: "New side occluder EDGE" }, ...(args.reflections_first_file ? { reflections: { index: 4, id: 40, name: "New side occluder REFLECTIONS", blending: 5220 } } : {}), sequence: { id: 5, name: "New side occluder matte", frames: 10 }, removed_items: [], replaced: !!earlierIds, luma_type: 5015 });
      }
      throw new Error(`Unexpected script: ${script}`);
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls, state, fns: () => calls.map((c) => c.fn) };
}

const insertPatchCheckMock = vi.hoisted(() => vi.fn());
vi.mock("../src/tools/ext/screenrep.js", async (orig) => ({ ...(await orig<typeof import("../src/tools/ext/screenrep.js")>()), insertPatchCheck: insertPatchCheckMock }));

const tool = occluderTools[0];
const argsFor = (projPath: string, extra: Record<string, unknown> = {}) =>
  AeOccluderMatteSchema.parse({ comp_id: 1, insert: { id: 100 }, plate: { id: 101 }, track: { track_id: "trk_occ_test" }, region: { kind: "polygon", points: REGION }, sample_every: 2, rejudge: false, expect: { project_path: projPath }, ...extra });

describe("ae_occluder_matte", () => {
  it("judges a screen insert again after the holdout is written (rejudge): the picture block and the sentence come with the answer", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    insertPatchCheckMock.mockReset();
    insertPatchCheckMock.mockResolvedValueOnce({ verdict: "pass", checks: [{ check: "occlusion", verdict: "pass", summary: "Nothing stands in front of the surface where the insert covers it on 22 judged frames." }] });
    const ae = fakeAe(proj);
    const out = (await tool.handler(argsFor(proj, { rejudge: true }), ae.ctx)) as Record<string, any>;
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("pass");
    expect(out.report_to_user).toMatch(/judged the insert again/);
    expect(out.rejudge).toEqual({ done: true, expansion_pct: 1 });
    const call = insertPatchCheckMock.mock.calls[0][1];
    expect(call.expansionPct).toBe(1);
    expect(call.insertId).toBe(100);
    expect(call.corners).toHaveLength(4);
    expect(call.frames.length).toBeGreaterThan(0);
  });
  it("the re-judge uses the overscan the insert was written with (expansion_pct) and echoes it", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    insertPatchCheckMock.mockReset();
    insertPatchCheckMock.mockResolvedValueOnce({ verdict: "pass", checks: [{ check: "occlusion", verdict: "pass", summary: "Nothing stands in front of the surface." }] });
    const out = (await tool.handler(argsFor(proj, { rejudge: true, expansion_pct: 3 }), fakeAe(proj).ctx)) as Record<string, any>;
    expect(out.rejudge).toEqual({ done: true, expansion_pct: 3 });
    expect(insertPatchCheckMock.mock.calls[0][1].expansionPct).toBe(3);
  });
  it("a failing re-judgement keeps the holdout and says the insert still fails (picture_check_failed)", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    insertPatchCheckMock.mockReset();
    insertPatchCheckMock.mockResolvedValueOnce({ verdict: "fail", checks: [{ check: "occlusion", verdict: "fail", summary: "Something stands in front of the surface." }] });
    const out = (await tool.handler(argsFor(proj, { rejudge: true }), fakeAe(proj).ctx)) as Record<string, any>;
    expect(out.ok).toBe(false);
    expect(out.code).toBe("picture_check_failed");
    expect(out.report_to_user).toMatch(/still does not pass/);
  });
  it("rejudge is off for a layer that is not a screen insert, and when asked", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    insertPatchCheckMock.mockReset();
    const out = (await tool.handler(argsFor(proj), fakeAe(proj).ctx)) as Record<string, any>;
    expect(out.ok).toBe(true);
    expect(out.picture).toBeUndefined();
    expect(insertPatchCheckMock).not.toHaveBeenCalled();
  });
  it("writes the solid inside and the soft edge, imports both, the edge written through AE's import curve", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj);
    const out = (await tool.handler(argsFor(proj), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.frames).toBe(10);
    expect(out.clean_look_from).toBe(5);
    expect(out.clean_frames_samples).toBeUndefined();
    expect(out.occluder.frames_with_it).toBeGreaterThanOrEqual(6);
    expect(out.import_colour).toMatchObject({ measured: true, round_trip_unchanged: false });
    expect(out.write.receipt?.matches ?? out.write.applied).toBeTruthy();
    expect(out.notes.join(" ")).toMatch(/measured inverse/);
    // the plate copy measured with the insert off; the probe comp made and removed
    const iso = ae.calls.find((c) => c.fn === "planarIsolateBegin")!;
    expect(iso.args.show_layers).toEqual([{ index: 2, id: 101 }]);
    expect(ae.fns()).toContain("occluderProbeEnd");
    // the sequences: ten frames each, the disc solid in the matte where it is on the surface
    const apply = ae.state.applied;
    expect(path.basename(apply.first_file)).toBe("New side occluder_00000.png");
    expect(apply.edge_first_file).toContain(`${path.sep}edge${path.sep}`);
    expect(apply).toMatchObject({ fps: FPS, start_time: 0, frames: 10, plate: { id: 101 }, insert: { id: 100 } });
    const files = fs.readdirSync(out.sequence_folder).filter((f: string) => f.endsWith(".png"));
    expect(files.length).toBe(10);
    expect(fs.readdirSync(out.edge_folder).length).toBe(10);
    const m6 = PNG.sync.read(fs.readFileSync(path.join(out.sequence_folder, "New side occluder_00006.png")));
    const d = disc(6);
    expect(m6.data[(d.y * W + d.x) * 4]).toBe(255);
    expect(m6.data[(95 * W + 135) * 4]).toBe(0);
    // an edge pixel at full alpha is the plate's colour, written so that the curve brings it back
    const e6 = PNG.sync.read(fs.readFileSync(path.join(out.edge_folder, "New side occluder_edge_00006.png")));
    let checked = 0;
    for (let y = d.y - 20; y <= d.y + 20; y++) {
      for (let x = d.x - 20; x <= d.x + 20; x++) {
        const o = (y * W + x) * 4;
        if (e6.data[o + 3] !== 255) continue;
        expect(Math.abs(curve(e6.data[o]) - Math.round(plate(6, x, y, 0)))).toBeLessThanOrEqual(3);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
    expect(fs.existsSync(out.preview_path)).toBe(true);
  });

  it("a surface running out of frame: the figure coming in through the frame's edge is kept", async () => {
    // The region drawn past the left and bottom edges: the figure only ever crosses the frame's edges.
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_still", { still: true });
    const ae = fakeAe(proj, { still: true });
    const out = (await tool.handler(argsFor(proj, { track: { track_id: "trk_occ_still" }, region: { kind: "polygon", points: [[-20, 15], [150, 15], [150, 140], [-20, 140]] } }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    for (const k of [1, 3, 5]) {
      const m = PNG.sync.read(fs.readFileSync(path.join(out.sequence_folder, `New side occluder_0000${k}.png`)));
      const d = disc(k);
      expect(m.data[(d.y * W + d.x) * 4]).toBe(255);
      expect(m.data[(100 * W + d.x) * 4]).toBe(255);
      expect(m.data[(30 * W + 120) * 4]).toBe(0);
    }
  });

  it("surface out of frame at ref_time that comes into view has no clean look: nothing is matted there", async () => {
    // The region drawn past the left edge at ref_time 0; the surface slides 4 px a frame to the right, nothing in front.
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_pan", { speed: 4 });
    const ae = fakeAe(proj, { bare: 4 });
    const out = (await tool.handler(argsFor(proj, { track: { track_id: "trk_occ_pan" }, region: { kind: "polygon", points: [[-60, 15], [130, 15], [130, 110], [-60, 110]] } }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    for (let k = 0; k < 10; k++) {
      const m = PNG.sync.read(fs.readFileSync(path.join(out.sequence_folder, `New side occluder_0000${k}.png`)));
      let solid = 0;
      for (let i = 0; i < W * H; i++) if (m.data[i * 4] > 0) solid++;
      expect(solid, `frame ${k}`).toBe(0);
    }
    expect(out.notes.join(" ")).toMatch(/clean look does not cover/);
  });

  it("the sequence is start to end, frame by frame, wherever the track's reference frame is", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    // The reference frame before start: file 0 is frame 5, played at 0.5 s.
    trackOf("trk_occ_ref0");
    const a = fakeAe(proj);
    const outA = (await tool.handler(argsFor(proj, { track: { track_id: "trk_occ_ref0" }, start: 0.5, end: 0.9, sample_every: 1 }), a.ctx)) as Out;
    expect(outA.ok).toBe(true);
    expect(a.state.applied).toMatchObject({ start_time: 0.5, frames: 5 });
    expect(outA).toMatchObject({ frames: 5, range: [0.5, 0.9], ref_time: 0 });
    expect(fs.readdirSync(outA.sequence_folder).filter((f: string) => f.endsWith(".png")).length).toBe(5);
    const f0 = PNG.sync.read(fs.readFileSync(path.join(outA.sequence_folder, "New side occluder_00000.png")));
    expect(f0.data[(disc(5).y * W + disc(5).x) * 4]).toBe(255);
    // The reference frame after end: no extra frame at end + 1.
    trackOf("trk_occ_ref9", { refFrame: 9 });
    const b = fakeAe(proj);
    const outB = (await tool.handler(argsFor(proj, { track: { track_id: "trk_occ_ref9" }, start: 0, end: 0.5, sample_every: 1 }), b.ctx)) as Out;
    expect(outB.ok).toBe(true);
    expect(b.state.applied).toMatchObject({ start_time: 0, frames: 6 });
    expect(outB).toMatchObject({ frames: 6, range: [0, 0.5], ref_time: 0.9 });
    const f5 = PNG.sync.read(fs.readFileSync(path.join(outB.sequence_folder, "New side occluder_00005.png")));
    expect(f5.data[(disc(5).y * W + disc(5).x) * 4]).toBe(255);
  });

  it("its own earlier layers are left out of the plate it measures, REFLECTIONS (Add mode, on) included", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj, { earlier: true });
    const out = (await tool.handler(argsFor(proj, { replace_existing: true }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    const iso = ae.calls.find((c) => c.fn === "planarIsolateBegin")!;
    expect(iso.args.show_layers).toEqual([{ index: 6, id: 101 }]);
  });

  it("ae_screen_replace's reflections layer on the insert is left out of the plate it measures too", async () => {
    // A plate copy in Screen mode matted by the insert: on in the plate copy, it put the glass's glare on the surface measured.
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj, { screenRefl: true });
    await tool.handler(argsFor(proj), ae.ctx);
    const iso = ae.calls.find((c) => c.fn === "planarIsolateBegin")!;
    expect(iso.args.show_layers).toEqual([{ index: 3, id: 101 }]);
  });

  it("a probe that fails writes the sequences as they are and says so", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj, { failProbe: true });
    const out = (await tool.handler(argsFor(proj), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.import_colour).toMatchObject({ measured: false, round_trip_unchanged: true });
    expect(out.notes.join(" ")).toMatch(/could not be measured/);
  });

  it("a failed write that may have run keeps its sequences and says what to do", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj, { failApply: true });
    const out = (await tool.handler(argsFor(proj), ae.ctx)) as Out;
    expect(out.ok).toBe(false);
    expect(out.outcome).toBe("unknown");
    expect(out.next_steps.join(" ")).toMatch(/Undo/);
    expect(fs.readdirSync(out.sequence_folder).filter((f: string) => f.endsWith(".png")).length).toBe(10);
  });

  it("a write refused before anything changed takes back the files this call wrote, and only those", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const plates = path.join(path.dirname(proj), "Chroma", "MCP", "show plates");
    fs.mkdirSync(plates, { recursive: true });
    fs.writeFileSync(path.join(plates, "Plate_f0012.png"), "painted");
    const ae = fakeAe(proj, { refuseApply: true });
    const out = (await tool.handler(argsFor(proj), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, outcome: "not_applied", sequences_removed: true });
    expect(fs.readdirSync(plates)).toEqual(["Plate_f0012.png"]);
  });

  it("the host answering refused removes the run's own folder (and nothing that was there before)", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const plates = path.join(path.dirname(proj), "Chroma", "MCP", "show plates");
    fs.mkdirSync(path.join(plates, "Earlier set"), { recursive: true });
    fs.writeFileSync(path.join(plates, "Earlier set", "Earlier_00000.png"), "painted");
    const ae = fakeAe(proj, { hostRefused: true });
    const out = (await tool.handler(argsFor(proj), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, outcome: "not_applied", sequences_removed: true });
    expect(out.sequence_folder).toBeUndefined();
    expect(ae.fns()).toContain("occluderApply");
    expect(fs.readdirSync(plates)).toEqual(["Earlier set"]);
    expect(fs.readdirSync(path.join(plates, "Earlier set"))).toEqual(["Earlier_00000.png"]);
  });

  it("each call writes a folder of its own: another comp's set with the same name keeps its frames", async () => {
    // Two shots whose inserts have the same name, so the same default name: the second call used to empty the first's folder.
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const first = (await tool.handler(argsFor(proj), fakeAe(proj).ctx)) as Out;
    expect(first.ok).toBe(true);
    const before = new Map(fs.readdirSync(first.sequence_folder).filter((f: string) => f.endsWith(".png")).map((f: string) => [f, fs.readFileSync(path.join(first.sequence_folder, f))]));
    expect(before.size).toBe(10);
    const second = (await tool.handler(argsFor(proj, { end: 0.5, sample_every: 1 }), fakeAe(proj, { still: true }).ctx)) as Out;
    expect(second.ok).toBe(true);
    expect(path.basename(second.sequence_folder)).toBe("New side occluder 2");
    expect(path.dirname(second.sequence_folder)).toBe(path.dirname(first.sequence_folder));
    const after = fs.readdirSync(first.sequence_folder).filter((f: string) => f.endsWith(".png"));
    expect(after.length).toBe(10);
    for (const f of after) expect(fs.readFileSync(path.join(first.sequence_folder, f)).equals(before.get(f)!), f).toBe(true);
    expect(fs.readdirSync(second.sequence_folder).filter((f: string) => f.endsWith(".png")).length).toBe(6);
  });

  it("an earlier set without replace_existing is refused before anything is rendered or written", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj, { earlier: true });
    const out = (await tool.handler(argsFor(proj), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, error: "bad_args" });
    expect(out.message).toMatch(/replace_existing/);
    for (const fn of ["planarIsolateBegin", "snapshotFrame", "occluderApply"]) expect(ae.fns()).not.toContain(fn);
    expect(fs.existsSync(path.join(path.dirname(proj), "Chroma"))).toBe(false);
  });

  it("replacing an earlier set writes a new folder and leaves the earlier one (Undo and the checkpoint read it)", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const old = path.join(path.dirname(proj), "Chroma", "MCP", "show plates", "New side occluder");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "New side occluder_00000.png"), "earlier");
    const out = (await tool.handler(argsFor(proj, { replace_existing: true }), fakeAe(proj, { earlier: true, earlierFile: path.join(old, "New side occluder_00000.png") }).ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(path.basename(out.sequence_folder)).toBe("New side occluder 2");
    expect(fs.readFileSync(path.join(old, "New side occluder_00000.png"), "utf8")).toBe("earlier");
    expect(out.notes.join(" ")).toContain(`The earlier set's sequences stay in '${old}'`);
  });

  it("a name that would leave its folder is refused; trailing dots and spaces are dropped from the folder", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const plates = path.join(path.dirname(proj), "Chroma", "MCP", "show plates");
    fs.mkdirSync(plates, { recursive: true });
    fs.writeFileSync(path.join(plates, "Plate_f0012.png"), "painted");
    for (const name of [".", "..", " . ", "..."]) {
      const ae = fakeAe(proj);
      const out = (await tool.handler(argsFor(proj, { name }), ae.ctx)) as Out;
      expect(out, name).toMatchObject({ ok: false, error: "bad_args" });
      expect(ae.fns()).not.toContain("snapshotFrame");
    }
    expect(fs.readdirSync(plates)).toEqual(["Plate_f0012.png"]);
    expect(occluderFolderName("Side. ")).toBe("Side");
    expect(occluderFolderName('a/b\\c:d*e?f"g<h>i|j\u0001')).toBe("a_b_c_d_e_f_g_h_i_j_");
    expect(occluderFolderName("..")).toBeNull();
    // Cut to 80 characters, and a Windows device name is given a '_': both would fail at mkdir after the measuring.
    expect(occluderFolderName("x".repeat(200))).toBe("x".repeat(80));
    expect(occluderFolderName("CON")).toBe("_CON");
    expect(occluderFolderName("nul")).toBe("_nul");
    expect(() => freshFolder(plates, "CON")).toThrow(/not a usable folder name/);
    const out = (await tool.handler(argsFor(proj, { name: "Side.", end: 0.5, sample_every: 1 }), fakeAe(proj).ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.sequence_folder).toBe(path.join(plates, "Side"));
    expect(fs.existsSync(path.join(plates, "Side", "Side_00000.png"))).toBe(true);
    expect(fs.readFileSync(path.join(plates, "Plate_f0012.png"), "utf8")).toBe("painted");
  });

  it("a locked plate, a locked layer of the set it replaces, or one the tool did not make for this insert, is refused before anything is rendered", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    for (const [opts, extra, what] of [
      [{ lockedPlate: true }, {}, /plate layer "Plate" is locked/],
      [{ earlier: true, lockedEarlier: true }, { replace_existing: true }, /'New side occluder EDGE' is locked/],
      // A layer with the set's name the tool did not make for this insert (ae_matte's '<target> MATTE', another
      // insert's set): replace_existing deleted it and its solid or sequence item.
      [{ earlier: true, foreignEarlier: true }, { replace_existing: true }, /'New side occluder MATTE' is in the way.*Pass another name/],
    ] as const) {
      const ae = fakeAe(proj, opts);
      const out = (await tool.handler(argsFor(proj, extra), ae.ctx)) as Out;
      expect(out).toMatchObject({ ok: false, error: "refused" });
      expect(out.message).toMatch(what);
      for (const fn of ["planarIsolateBegin", "snapshotFrame", "occluderApply"]) expect(ae.fns()).not.toContain(fn);
      expect(ae.calls.find((c) => c.fn === "occluderRead")!.args.plate).toEqual({ id: 101 });
    }
  });

  it("out of time, the answer says how far it got, what the range needs at that pace and how much of it fits", () => {
    const m = outOfTime({ maxSeconds: 540, seconds: 540, renders: 160, samples: 60, samplesDone: 60, frames: 240, framesDone: 100 });
    expect(m).toMatch(/after the 60 sampled frames and 100 of the 240 frames of the range \(160 renders, 540 s\): nothing was written/);
    expect(m).toMatch(/needs about 1013 s; about 127 of its 240 frames fit in one call\. Raise max_seconds \(at most 3600\), or narrow start \/ end/);
    expect(outOfTime({ maxSeconds: 3600, seconds: 3600, renders: 900, samples: 60, samplesDone: 60, frames: 2000, framesDone: 400 })).toMatch(/fit in one call\. Narrow start \/ end/);
    expect(outOfTime({ maxSeconds: 120, seconds: 121, renders: 9, samples: 20, samplesDone: 9, frames: 80, framesDone: 0 })).toMatch(/after 9 of the 20 sampled frames .* Raise max_seconds \(at most 3600\), or narrow/);
  });

  it("max_renders is checked before anything is rendered", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    // 5 sampled frames (every 2nd of 10), then the 10 frames of the range.
    const ae = fakeAe(proj);
    const out = (await tool.handler(argsFor(proj, { max_renders: 14 }), ae.ctx)) as Out;
    expect(out).toMatchObject({ ok: false, error: "bad_args" });
    expect(out.message).toMatch(/needs 15 renders \(5 sampled frames, then its 10 frames\); max_renders is 14/);
    for (const fn of ["planarIsolateBegin", "snapshotFrame"]) expect(ae.fns()).not.toContain(fn);
    expect(((await tool.handler(argsFor(proj, { max_renders: 15 }), fakeAe(proj).ctx)) as Out).ok).toBe(true);
  });

  it("max_seconds is checked before every render: out of time the call stops, writes nothing and takes back its files", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const plates = path.join(path.dirname(proj), "Chroma", "MCP", "show plates");
    // Each render takes 3 s on this clock.
    const real = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
    try {
      // Out in the sampled frames: 4 renders take 12 s of 10.
      const a = fakeAe(proj, { onRender: () => (skew += 3000) });
      const outA = (await tool.handler(argsFor(proj, { max_seconds: 10 }), a.ctx)) as Out;
      expect(outA).toMatchObject({ ok: false, error: "budget_exhausted" });
      expect(outA.message).toMatch(/max_seconds \(10 s\) ran out after 4 of the 5 sampled frames .*nothing was written/);
      expect(a.fns().filter((f) => f === "snapshotFrame").length).toBe(4);
      expect(outA.temp_comp).toMatchObject({ copy_removed: true });
      // Out in the frames of the range: the frames it wrote go again.
      const b = fakeAe(proj, { onRender: () => (skew += 3000) });
      const outB = (await tool.handler(argsFor(proj, { max_seconds: 30 }), b.ctx)) as Out;
      expect(outB).toMatchObject({ ok: false, error: "budget_exhausted" });
      expect(outB.message).toMatch(/ran out after the 5 sampled frames and [1-9] of the 10 frames of the range/);
      expect(outB.message).toMatch(/about \d+ of its 10 frames fit in one call/);
      expect(b.fns()).not.toContain("occluderApply");
      expect(fs.readdirSync(plates)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("behind glass: the fixed letter stays in front and the sliding reflection goes over the insert in Add mode", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj, { glass: true });
    const out = (await tool.handler(argsFor(proj, { moving: false, fixed: true, reflections: true, sample_every: 1 }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.write.receipt?.matches ?? out.write.applied).toBeTruthy();
    expect(out.fixed.px_at_ref).toBeGreaterThan(150);
    expect(out.fixed.share_of_surface).toBeLessThan(0.05);
    expect(out.reflections.peak_level).toBeGreaterThan(40);
    expect(out.notes.join(" ")).toMatch(/REFLECTIONS.*Add mode/);
    const apply = ae.state.applied;
    expect(apply.reflections_first_file).toContain(path.sep + "reflections" + path.sep);
    expect(fs.readdirSync(out.reflections.folder).length).toBe(10);
    // frame 6: the letter (now at x 76-91) solid in the matte; the backing clear
    const m6 = PNG.sync.read(fs.readFileSync(path.join(out.sequence_folder, "New side occluder_00006.png")));
    expect(m6.data[(47 * W + 83) * 4]).toBe(255);
    expect(m6.data[(80 * W + 120) * 4]).toBe(0);
    // the reflection where the band is, nothing where it is not, nothing on the letter; through the import curve
    const r6 = PNG.sync.read(fs.readFileSync(path.join(out.reflections.folder, "New side occluder_refl_00006.png")));
    const at = (x: number, y: number) => curve(r6.data[(y * W + x) * 4]);
    expect(at(bandAt(6), 90)).toBeGreaterThan(45);
    expect(at(130, 90)).toBeLessThanOrEqual(3);
    expect(at(83, 47)).toBe(0);
    expect(r6.data[(5 * W + 5) * 4 + 3]).toBe(0);
  });

  it("copies the saved project before it writes, and ae_auto_checkpoint lists it", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    fs.writeFileSync(proj, "aep");
    trackOf("trk_occ_test");
    const out = (await tool.handler(argsFor(proj), fakeAe(proj).ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.checkpoint).toMatchObject({ status: "created" });
    expect(path.basename(out.checkpoint.path)).toMatch(/_auto-ae_occluder_matte\.aep$/);
    expect(AUTO_CHECKPOINT_TOOLS).toContain("ae_occluder_matte");
  });

  it("refuses when moving, fixed and reflections are all off", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const out = (await tool.handler(argsFor(proj, { moving: false }), fakeAe(proj).ctx)) as Out;
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/Nothing to look for/);
  });

  it("refuses an unsaved project, too few tracked samples, and a missing track", async () => {
    trackOf("trk_occ_test");
    const unsaved = (await tool.handler(argsFor("<unsaved>"), fakeAe("<unsaved>").ctx)) as Out;
    expect(unsaved.ok).toBe(false);
    expect(unsaved.message).toMatch(/not been saved/);
    const proj = path.join(tmp("proj"), "show.aep");
    const few = (await tool.handler(argsFor(proj, { sample_every: 4 }), fakeAe(proj).ctx)) as Out;
    expect(few.ok).toBe(false);
    expect(few.message).toMatch(/5 or more/);
    const none = (await tool.handler(argsFor(proj, { track: { track_id: "trk_missing" } }), fakeAe(proj).ctx)) as Out;
    expect(none.ok).toBe(false);
    const fewClean = (await tool.handler(argsFor(proj, { clean_frames: [0, 0.1] }), fakeAe(proj).ctx)) as Out;
    expect(fewClean.ok).toBe(false);
    expect(fewClean.message).toMatch(/clean_frames takes in 1 sampled frame/);
  });
});

// ---------- seg_layer ----------

// A raised arm of the surface's own colour (invisible against it) above and right of the head: only a segmentation knows it.
const inArm = (k: number, x: number, y: number) => {
  const d = disc(k);
  return x >= d.x + 10 && x < d.x + 30 && y >= 24 && y < 44;
};

/** The SEG sequence ae_segment would write for the figure and its arm (RGB white, the matte in alpha), and occluderSegRead's answer for it. */
function segSequence(skip: number[] = []): SegRead {
  const dir = tmp("seg");
  for (let k = 0; k < 10; k++) {
    if (skip.includes(k)) continue;
    const png = new PNG({ width: W, height: H });
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4;
        png.data[o] = png.data[o + 1] = png.data[o + 2] = 255;
        png.data[o + 3] = inFigure(k, x, y) || inArm(k, x, y) ? 255 : 0;
      }
    }
    fs.writeFileSync(path.join(dir, `New side_fig_${String(k).padStart(5, "0")}.png`), PNG.sync.write(png));
  }
  const layer: SegLayerRead = {
    id: 500,
    index: 1,
    name: "New side SEG fig",
    enabled: true,
    start_time: 0,
    in_point: 0,
    out_point: 1,
    stretch: 100,
    time_remap: false,
    three_d: false,
    parented: false,
    transform_default: true,
    source: { id: 600, name: "New side fig", kind: "footage", file: path.join(dir, "New side_fig_00000.png"), is_still: false, width: W, height: H, frame_rate: FPS, frames: 10 },
  };
  return { layers: [layer] };
}

describe("ae_occluder_matte with seg_layer", () => {
  const matte6 = (out: Out) => PNG.sync.read(fs.readFileSync(path.join(out.sequence_folder, "New side occluder_00006.png")));
  const arm = { x: disc(6).x + 20, y: 34 };

  it("follows seg: a part of the surface's own colour is kept (lost without it), the SEG layer is left out of the plate", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    // today: the arm cannot be told from the surface
    const plain = (await tool.handler(argsFor(proj), fakeAe(proj).ctx)) as Out;
    expect(plain.ok).toBe(true);
    expect(plain.seg).toBeUndefined();
    expect(matte6(plain).data[(arm.y * W + arm.x) * 4]).toBe(0);
    // with seg: kept solid, the figure too, the surface clear
    const seg = segSequence();
    const ae = fakeAe(proj, { seg });
    const out = (await tool.handler(argsFor(proj, { seg_layer: { name: "New side SEG fig" }, replace_existing: true }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    const m6 = matte6(out);
    expect(m6.data[(arm.y * W + arm.x) * 4]).toBe(255);
    expect(m6.data[(disc(6).y * W + disc(6).x) * 4]).toBe(255);
    expect(m6.data[(95 * W + 135) * 4]).toBe(0);
    // the SEG layer (its video on here) is not part of the plate measured; it was read once, before any render
    const iso = ae.calls.find((c) => c.fn === "planarIsolateBegin")!;
    expect(iso.args.show_layers).toEqual([{ index: 3, id: 101 }]);
    const segCall = ae.calls.findIndex((c) => c.fn === "occluderSegRead");
    expect(segCall).toBeGreaterThanOrEqual(0);
    expect(ae.calls[segCall].args.layers).toEqual([{ name: "New side SEG fig" }]);
    expect(segCall).toBeLessThan(ae.calls.findIndex((c) => c.fn === "snapshotFrame"));
    // recorded in the result and the write
    expect(out.seg).toMatchObject({ layers: [{ id: 500, name: "New side SEG fig" }], frames_with_file: 10, frames_without_file: 0, edge_out_px: 4 });
    expect(out.write.matte_from).toEqual({ seg_layers: [{ id: 500, name: "New side SEG fig" }] });
    // the self-check: seg in front where the frame matches the clean look (the arm), and nothing seg lacks
    expect(out.seg.check.leak_frames).toBeGreaterThan(0);
    expect(out.seg.check.missed_frames).toBe(0);
    expect(out.notes.join(" ")).toMatch(/follows 'New side SEG fig'/);
    expect(out.notes.join(" ")).toMatch(/surface's own colour/);
  });

  it("a frame with no seg file has an empty matte; edge_out_px is taken as given", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const out = (await tool.handler(argsFor(proj, { seg_layer: [{ name: "New side SEG fig" }], edge_out_px: 3 }), fakeAe(proj, { seg: segSequence([6]) }).ctx)) as Out;
    expect(out.ok).toBe(true);
    const m6 = matte6(out);
    let lit = 0;
    for (let i = 0; i < W * H; i++) if (m6.data[i * 4] > 0) lit++;
    expect(lit).toBe(0);
    expect(out.seg).toMatchObject({ frames_with_file: 9, frames_without_file: 1, edge_out_px: 3 });
    expect(out.notes.join(" ")).toMatch(/1 frame\(s\) of the range have no seg file/);
  });

  it("refuses seg_layer without moving, and a seg layer it cannot read, before any render", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const still = (await tool.handler(argsFor(proj, { seg_layer: { id: 500 }, moving: false, fixed: true }), fakeAe(proj, { seg: segSequence() }).ctx)) as Out;
    expect(still.ok).toBe(false);
    expect(still.message).toMatch(/needs `moving`/);
    const seg = segSequence();
    seg.layers[0].stretch = 50;
    const ae = fakeAe(proj, { seg });
    const stretched = (await tool.handler(argsFor(proj, { seg_layer: { id: 500 } }), ae.ctx)) as Out;
    expect(stretched.ok).toBe(false);
    expect(stretched.message).toMatch(/time-stretched/);
    expect(ae.fns()).not.toContain("planarIsolateBegin");
    // more than 4 layers is a schema error
    expect(() => argsFor(proj, { seg_layer: [1, 2, 3, 4, 5].map((id) => ({ id })) })).toThrow();
  });

  it("the pre-release fixes hold with seg_layer: refusals before any render, the plate without the SEG and screen reflections layers, a folder of its own, out of time nothing left", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const plates = path.join(path.dirname(proj), "Chroma", "MCP", "show plates");
    const segArgs = { seg_layer: { name: "New side SEG fig" } };
    // An earlier set without replace_existing, a locked plate, too many renders: refused before anything renders or is written.
    for (const [opts, extra, what] of [
      [{ earlier: true }, {}, /replace_existing/],
      [{ lockedPlate: true }, {}, /plate layer "Plate" is locked/],
      [{}, { max_renders: 14 }, /needs 15 renders/],
    ] as const) {
      const ae = fakeAe(proj, { ...opts, seg: segSequence() });
      const out = (await tool.handler(argsFor(proj, { ...segArgs, ...extra }), ae.ctx)) as Out;
      expect(out.ok).toBe(false);
      expect(out.message).toMatch(what);
      for (const fn of ["planarIsolateBegin", "snapshotFrame", "occluderApply"]) expect(ae.fns()).not.toContain(fn);
    }
    expect(fs.existsSync(path.join(path.dirname(proj), "Chroma"))).toBe(false);
    // Over ae_screen_replace's reflections: the plate copy shows the plate alone, and each call writes a folder of its own.
    const ae = fakeAe(proj, { seg: segSequence(), screenRefl: true });
    const first = (await tool.handler(argsFor(proj, segArgs), ae.ctx)) as Out;
    expect(first.ok).toBe(true);
    expect(ae.calls.find((c) => c.fn === "planarIsolateBegin")!.args.show_layers).toEqual([{ index: 4, id: 101 }]);
    expect(first.seg).toMatchObject({ frames_with_file: 10 });
    const second = (await tool.handler(argsFor(proj, segArgs), fakeAe(proj, { seg: segSequence() }).ctx)) as Out;
    expect(second.ok).toBe(true);
    expect(path.basename(second.sequence_folder)).toBe("New side occluder 2");
    expect(fs.readdirSync(first.sequence_folder).filter((f: string) => f.endsWith(".png")).length).toBe(10);
    // Out of time in the frames of the range: nothing is written, and the files it made go.
    const real = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
    try {
      const b = fakeAe(proj, { seg: segSequence(), onRender: () => (skew += 3000) });
      const out = (await tool.handler(argsFor(proj, { ...segArgs, max_seconds: 30 }), b.ctx)) as Out;
      expect(out).toMatchObject({ ok: false, error: "budget_exhausted" });
      expect(b.fns()).not.toContain("occluderApply");
      expect(fs.readdirSync(plates).sort()).toEqual(["New side occluder", "New side occluder 2"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("without seg_layer nothing reads a seg layer and the result has no seg", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    trackOf("trk_occ_test");
    const ae = fakeAe(proj);
    const out = (await tool.handler(argsFor(proj), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(ae.fns()).not.toContain("occluderSegRead");
    expect(out.seg).toBeUndefined();
    expect(out.write.matte_from).toBeUndefined();
  });
});

describe("measureImportLut", () => {
  it("measures once per project settings, then reuses the curves", async () => {
    const proj = path.join(tmp("proj"), "show.aep");
    const ae = fakeAe(proj);
    const env = { ctx: ae.ctx, opId: "op_t1", toolName: "t", framesDir: tmp("frames"), expect: { project_path: proj, comp_id: 1 }, note: { opId: "op_t1", toolName: "t", label: "t", expect: { project_path: proj, comp_id: 1 }, checkpoint: null }, key: "k1" };
    const a = await measureImportLut(env);
    expect(a.measured).toBe(true);
    expect(a.lut.identity).toBe(false);
    const before = ae.calls.length;
    const b = await measureImportLut(env);
    expect(b.lut).toBe(a.lut);
    expect(ae.calls.length).toBe(before);
  });
});

// ---------- the host ----------

describe("occluder.jsx", () => {
  function scene() {
    const project = new FakeProject();
    const comp = project.addComp("Main", W, H, 1) as FakeComp;
    const plateItem = project.addFootage("plate.mov", W, H);
    const insertItem = project.addFootage("insert.png", W, H);
    const insert = comp.layers.add(insertItem) as FakeLayer;
    insert.name = "New side INSERT";
    const plateLayer = comp.layers.add(plateItem) as FakeLayer;
    plateLayer.name = "Plate";
    plateLayer.moveAfter(insert);
    (plateLayer as any).duplicate = () => {
      const c = new FakeLayer(comp, plateLayer.name);
      c.source = plateLayer.source;
      comp.stack.splice(comp.stack.indexOf(plateLayer), 0, c);
      return c;
    };
    const h = loadHost(project, ["occluder.jsx"]);
    h.G.BlendingMode = { NORMAL: 5212, ADD: 5220 };
    const A = h.A;
    const seqDir = tmp("seq");
    fs.mkdirSync(path.join(seqDir, "edge"));
    const first = path.join(seqDir, "W_00000.png");
    const edgeFirst = path.join(seqDir, "edge", "W_edge_00000.png");
    fs.mkdirSync(path.join(seqDir, "reflections"));
    const reflFirst = path.join(seqDir, "reflections", "W_refl_00000.png");
    fs.writeFileSync(first, "x");
    fs.writeFileSync(edgeFirst, "x");
    fs.writeFileSync(reflFirst, "x");
    return { project, comp, A, insert, plateLayer, first, edgeFirst, reflFirst, undo: h.undo };
  }
  const applyArgs = (s: ReturnType<typeof scene>, extra: Record<string, unknown> = {}) => ({ comp_id: s.comp.id, name: "W", plate: { name: "Plate" }, insert: { id: s.insert.id }, first_file: s.first, edge_first_file: s.edgeFirst, fps: FPS, start_time: 0, pixel_aspect: 1, frames: 10, replace_existing: false, expect: { project_path: "<unsaved>" }, ...extra });

  it("puts EDGE, MATTE and the plate copy FG (luma-matted) directly above the insert", () => {
    const s = scene();
    const r = s.A.occluderApply(applyArgs(s));
    const names = s.comp.stack.map((l: FakeLayer) => l.name);
    expect(names).toEqual(["W EDGE", "W MATTE", "W FG", "New side INSERT", "Plate"]);
    const fg = s.comp.stack[2];
    expect(fg.trackMatteLayer).toBe(s.comp.stack[1]);
    expect(fg.trackMatteType).toBe(5015);
    expect(s.comp.stack[1].enabled).toBe(false);
    expect(r.edge.name).toBe("W EDGE");
    const d = s.A.occluderRead({ comp_id: s.comp.id, name: "W", insert_id: s.insert.id });
    expect(d.fg.matte_layer_id).toBe(d.matte.id);
    expect(d.edge.index).toBe(1);
    expect(d.insert_index).toBe(4);
  });

  it("with reflections: REFLECTIONS in Add mode directly above the insert, the FG on it", () => {
    const s = scene();
    const r = s.A.occluderApply(applyArgs(s, { reflections_first_file: s.reflFirst }));
    const names = s.comp.stack.map((l: FakeLayer) => l.name);
    expect(names).toEqual(["W EDGE", "W MATTE", "W FG", "W REFLECTIONS", "New side INSERT", "Plate"]);
    expect((s.comp.stack[3] as any).blendingMode).toBe(5220);
    expect(r.reflections).toMatchObject({ name: "W REFLECTIONS", blending: 5220, index: 4 });
    const d = s.A.occluderRead({ comp_id: s.comp.id, name: "W", insert_id: s.insert.id });
    expect(d.reflections).toMatchObject({ index: 4, blending: 5220, enabled: true });
    expect(d.fg.index).toBe(3);
    // replaced with the rest; a missing reflections frame is refused before anything changes
    const again = s.A.occluderApply(applyArgs(s, { reflections_first_file: s.reflFirst, replace_existing: true }));
    expect(again.replaced).toBe(true);
    expect(s.comp.stack.filter((l: FakeLayer) => / REFLECTIONS$/.test(l.name)).length).toBe(1);
    expect(() => s.A.occluderApply(applyArgs(s, { reflections_first_file: s.reflFirst + "x", replace_existing: true }))).toThrow(/reflections frame/);
    s.A.occluderApply(applyArgs(s, { replace_existing: true }));
    expect(s.comp.stack.filter((l: FakeLayer) => / REFLECTIONS$/.test(l.name)).length).toBe(0);
  });

  it("puts the set above ae_screen_replace's reflections layer, which stays on the insert, and the read-back agrees", () => {
    // ae_screen_replace reflections: a plate copy in Screen mode, matted by the insert, directly above it. Under it the
    // person got the glass's glare screened over them a second time.
    for (const withRefl of [false, true]) {
      const s = scene();
      const glare = s.comp.layers.add(s.plateLayer.source) as FakeLayer;
      glare.name = "New side reflections";
      glare.setTrackMatte(s.insert, 5013);
      glare.moveBefore(s.insert);
      const r = s.A.occluderApply(applyArgs(s, withRefl ? { reflections_first_file: s.reflFirst } : {}));
      expect(s.comp.stack.map((l: FakeLayer) => l.name)).toEqual(["W EDGE", "W MATTE", "W FG", ...(withRefl ? ["W REFLECTIONS"] : []), "New side reflections", "New side INSERT", "Plate"]);
      expect(glare.trackMatteLayer).toBe(s.insert);
      const d = s.A.occluderRead({ comp_id: s.comp.id, name: "W", insert_id: s.insert.id });
      expect(d.base_index).toBe(glare.index);
      expect(occluderMismatches(d, r, d.sequence.frames)).toEqual([]);
    }
  });

  it("refuses a second pair without replace_existing, and replaces the earlier one with it", () => {
    const s = scene();
    s.A.occluderApply(applyArgs(s));
    expect(() => s.A.occluderApply(applyArgs(s))).toThrow(/replace_existing/);
    const r = s.A.occluderApply(applyArgs(s, { replace_existing: true }));
    expect(r.replaced).toBe(true);
    expect(s.comp.stack.filter((l: FakeLayer) => /^W (EDGE|MATTE|FG)$/.test(l.name)).length).toBe(3);
    expect(r.removed_items.length).toBe(2);
  });

  it("replaces only a set it made for this insert: never a layer that only has the name, nor its item", () => {
    // ae_matte's garbage matte on a layer 'W': a solid named 'W MATTE' matting it.
    const s = scene();
    const target = s.comp.layers.add(s.plateLayer.source) as FakeLayer;
    target.name = "W";
    const garbage = s.comp.layers.addSolid([1, 1, 1], "W MATTE", W, H, 1) as FakeLayer;
    target.setTrackMatte(garbage, 5013);
    const items = s.project.all.length;
    expect(() => s.A.occluderApply(applyArgs(s, { replace_existing: true }))).toThrow(/'W MATTE' is in the way.*another name/);
    expect(s.undo.begun).toBe(0);
    expect(s.comp.stack).toContain(garbage);
    expect(target.trackMatteLayer).toBe(garbage);
    expect(s.project.all.length).toBe(items);
    expect(s.A.occluderRead({ comp_id: s.comp.id, name: "W", insert_id: s.insert.id }).foreign).toEqual(["W MATTE"]);
    // Two inserts of one name (two `range` writes): the set made for the first is not the second's to replace.
    const t = scene();
    const second = t.comp.layers.add(t.project.addFootage("insert2.png", W, H)) as FakeLayer;
    second.name = "New side INSERT";
    second.moveAfter(t.insert);
    t.A.occluderApply(applyArgs(t));
    const before = t.comp.stack.map((l: FakeLayer) => l.name);
    expect(() => t.A.occluderApply(applyArgs(t, { insert: { id: second.id }, replace_existing: true }))).toThrow(/'W FG' is in the way/);
    expect(t.comp.stack.map((l: FakeLayer) => l.name)).toEqual(before);
    // The set made for this insert is still recognised in a copy of the comp (ids change; it sits on the insert as built).
    for (const l of t.comp.stack.filter((x: FakeLayer) => / (FG|MATTE|EDGE)$/.test(x.name))) (l as any).comment = "Chroma AE MCP: ae_occluder_matte, insert 99999";
    expect(t.A.occluderApply(applyArgs(t, { replace_existing: true })).replaced).toBe(true);
  });

  it("refuses a missing frame, a missing insert and a bad fps before touching anything", () => {
    const s = scene();
    expect(() => s.A.occluderApply(applyArgs(s, { first_file: s.first + "x" }))).toThrow(/not on disk/);
    expect(() => s.A.occluderApply(applyArgs(s, { edge_first_file: s.edgeFirst + "x" }))).toThrow(/edge frame/);
    expect(() => s.A.occluderApply(applyArgs(s, { insert: { id: 9999 } }))).toThrow(/insert layer/);
    expect(() => s.A.occluderApply(applyArgs(s, { fps: 0 }))).toThrow(/fps/);
    expect(s.comp.stack.length).toBe(2);
  });

  it("refuses a locked plate before its undo group", () => {
    const s = scene();
    s.plateLayer.locked = true;
    expect(() => s.A.occluderApply(applyArgs(s))).toThrow(/plate layer "Plate" is locked/);
    expect(s.undo.begun).toBe(0);
    expect(s.comp.stack.map((l: FakeLayer) => l.name)).toEqual(["New side INSERT", "Plate"]);
    // the read reports it, and a plate selector that finds nothing, without failing
    const d = s.A.occluderRead({ comp_id: s.comp.id, name: "W", plate: { name: "Plate" } });
    expect(d.plate).toMatchObject({ name: "Plate", locked: true });
    const none = s.A.occluderRead({ comp_id: s.comp.id, name: "W", plate: { name: "Nope" } });
    expect(none.plate).toBeNull();
    expect(none.plate_error).toMatch(/No layer named "Nope"/);
  });

  it("a step that throws part-way takes back what the call made: the comp is as it was, the earlier set included", () => {
    const s = scene();
    s.A.occluderApply(applyArgs(s, { reflections_first_file: s.reflFirst }));
    const names = s.comp.stack.map((l: FakeLayer) => l.name);
    const items = s.project.all.map((it: any) => it.name);
    // AE refuses a write to a layer, as it does on a locked one: here the plate's copy.
    (s.plateLayer as any).duplicate = () => {
      throw new Error('Can\'t call method "duplicate" of layer "Plate" because the layer is locked.');
    };
    expect(() => s.A.occluderApply(applyArgs(s, { reflections_first_file: s.reflFirst, replace_existing: true }))).toThrow(/duplicate/);
    expect(s.comp.stack.map((l: FakeLayer) => l.name)).toEqual(names);
    expect(s.project.all.map((it: any) => it.name)).toEqual(items);
    expect(s.A.occluderRead({ comp_id: s.comp.id, name: "W" }).fg.matte_layer_id).toBe(s.comp.stack[1].id);
  });

  it("a probe left by a call that died before End is removed by the next Begin; an item that only shares the name with another comment is kept", () => {
    const s = scene();
    const ramp = path.join(tmp("probe"), "ramp.png");
    fs.writeFileSync(ramp, "x");
    const first = s.A.occluderProbeBegin({ file: ramp, expect: { project_path: "<unsaved>" } });
    const mine = s.project.addComp("_chroma_import_probe_comp", 8, 8, 1) as FakeComp;
    (mine as any).comment = "the user's own";
    const second = s.A.occluderProbeBegin({ file: ramp, expect: { project_path: "<unsaved>" } });
    expect(s.project.itemByID(first.comp_id)).toBeFalsy();
    expect(s.project.itemByID(first.item_id)).toBeFalsy();
    expect(s.project.itemByID(mine.id)).toBeTruthy();
    expect(s.project.itemByID(second.comp_id)).toBeTruthy();
    expect(s.project.all.filter((it: any) => it.name === "_chroma_import_probe_image")).toHaveLength(1);
  });

  it("the import probe makes a comp of the image's size and removes only its own items", () => {
    const s = scene();
    const ramp = path.join(tmp("probe"), "ramp.png");
    fs.writeFileSync(ramp, "x");
    const made = s.A.occluderProbeBegin({ file: ramp, expect: { project_path: "<unsaved>" } });
    const comp = s.project.itemByID(made.comp_id) as FakeComp;
    expect(comp.name).toMatch(/^_chroma_import_probe_/);
    expect(comp.stack.length).toBe(1);
    const gone = s.A.occluderProbeEnd({ comp_id: made.comp_id, item_id: made.item_id, expect: { project_path: "<unsaved>" } });
    expect(gone.removed).toEqual([made.comp_id, made.item_id]);
    expect(s.A.occluderProbeEnd({ comp_id: s.comp.id, item_id: 0, expect: { project_path: "<unsaved>" } }).removed).toEqual([]);
    expect(() => s.A.occluderProbeBegin({ file: ramp + "x", expect: { project_path: "<unsaved>" } })).toThrow(/not on disk/);
  });
});
