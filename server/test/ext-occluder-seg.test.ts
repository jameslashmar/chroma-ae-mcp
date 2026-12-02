/**
 * ae_occluder_matte's seg_layer: the SEG sequence's files and frame mapping (occluder-seg.ts), the matte that follows
 * seg with the strong core passed to the edge (movingMatte), the clean look without what seg covers (cleanLook), the
 * self-check, and occluderSegRead (occluder.jsx) run under node:vm against the simulated AE DOM.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it, vi } from "vitest";

// The edge's options as movingMatte passes them (the real edgeMatte runs).
const edgeSpy = vi.hoisted(() => ({ last: null as unknown[] | null }));
vi.mock("../src/tools/ext/occluder-math.js", async () => {
  const real = await vi.importActual<typeof import("../src/tools/ext/occluder-math.js")>("/src/tools/ext/occluder-math.ts");
  return {
    ...real,
    edgeMatte: (...a: Parameters<typeof real.edgeMatte>) => {
      edgeSpy.last = a;
      return real.edgeMatte(...a);
    },
  };
});

import { erodeMask, linOf, type EdgeOptions } from "../src/tools/ext/occluder-math.js";
import { boxOf, cleanLook, cropFrame, movingMatte, sampleOf, scoreFrame, type Sample } from "../src/tools/ext/occluder.js";
import { readSegAlpha, resolveSeg, SegReader, segCheck, segIndexAt, segInBox, segToRef, sequenceFiles, type SegLayerRead } from "../src/tools/ext/occluder-seg.js";
import type { Mat3 } from "../src/tools/ext/planar-math.js";
import { FakeProject, FileSource, loadHost, type FakeComp, type FakeLayer } from "./support/fake-ae.js";

vi.setConfig({ testTimeout: 90000 });

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-occseg-${tag}-`));
  tmpDirs.push(d);
  return d;
};

type Pt = [number, number];
const W = 160;
const H = 120;
const FPS = 10;
const translate = (tx: number, ty: number): Mat3 => [1, 0, tx, 0, 1, ty, 0, 0, 1];
const tex = (x: number, y: number, c: number) => 140 + 30 * Math.sin(0.31 * x + c) * Math.cos(0.27 * y) + 20 * Math.sin(0.11 * x + 0.17 * y + c);
const REGION: Pt[] = [[30, 15], [150, 15], [150, 110], [30, 110]];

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

/** A SEG frame as ae_segment writes it: RGB white, the matte in alpha. */
function writeSeg(file: string, w: number, h: number, inside: (x: number, y: number) => number) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      png.data[o] = png.data[o + 1] = png.data[o + 2] = 255;
      png.data[o + 3] = Math.round(255 * Math.max(0, Math.min(1, inside(x, y))));
    }
  }
  fs.writeFileSync(file, PNG.sync.write(png));
}

const alphaOf = (w: number, h: number, inside: (x: number, y: number) => boolean) => {
  const a = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (inside(x, y)) a[y * w + x] = 255;
  return a;
};

const layerRead = (file: string | null, extra: Partial<SegLayerRead> = {}, src: Partial<NonNullable<SegLayerRead["source"]>> = {}): SegLayerRead => ({
  id: 500,
  index: 1,
  name: "W SEG fig",
  enabled: false,
  start_time: 0,
  in_point: 0,
  out_point: 1,
  stretch: 100,
  time_remap: false,
  three_d: false,
  parented: false,
  transform_default: true,
  source: { id: 600, name: "W fig", kind: "footage", file, is_still: false, width: W, height: H, frame_rate: FPS, frames: 10, ...src },
  ...extra,
});

describe("the SEG sequence", () => {
  it("lists a sequence's files by number from its first file; a gap is a frame without a file", () => {
    const names = ["W_fig_00000.png", "W_fig_00001.png", "W_fig_00003.png", "W_fig_00003.json", "other_00002.png", "W_fig_x.png"];
    const files = sequenceFiles(path.join("D", "W_fig_00000.png"), () => names);
    expect([...files.keys()].sort()).toEqual([0, 1, 3]);
    expect(files.get(3)).toBe(path.join("D", "W_fig_00003.png"));
    // numbered from the first file's number
    const from7 = sequenceFiles(path.join("D", "a_0007.png"), () => ["a_0007.png", "a_0008.png", "a_0006.png"]);
    expect([...from7.entries()]).toEqual([[0, path.join("D", "a_0007.png")], [1, path.join("D", "a_0008.png")]]);
  });

  it("maps comp time to the frame AE shows: from the layer's start, inside its in and out points", () => {
    const s = { startTime: 0.5, inPoint: 0.5, outPoint: 1.5, fps: 10, frames: 10 };
    expect(segIndexAt(s, 0.5)).toBe(0);
    expect(segIndexAt(s, 0.8)).toBe(3);
    // a time a hair under a frame boundary is still that frame
    expect(segIndexAt(s, 0.5 + 3 / 10 - 1e-9)).toBe(3);
    expect(segIndexAt(s, 0.4)).toBeNull();
    expect(segIndexAt(s, 1.5)).toBeNull();
    expect(segIndexAt({ ...s, outPoint: 9 }, 1.6)).toBeNull();
  });

  it("refuses what it cannot read frame for frame, before anything renders", () => {
    const dir = tmp("refuse");
    const first = path.join(dir, "W_fig_00000.png");
    writeSeg(first, W, H, () => 0);
    const comp = { width: W, height: H, fps: FPS };
    const why = (l: SegLayerRead) => {
      try {
        resolveSeg({ layers: [l] }, comp);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(why(layerRead(first))).toBe("");
    expect(why(layerRead(null, {}, { kind: "comp" }))).toMatch(/not an image sequence on disk.*a comp/);
    expect(why(layerRead(first, {}, { is_still: true }))).toMatch(/single image/);
    expect(why(layerRead(path.join(dir, "W_fig_00000.tif")))).toMatch(/not a PNG sequence/);
    expect(why(layerRead(first, {}, { width: 80 }))).toMatch(/80x120 and the comp 160x120/);
    expect(why(layerRead(first, { stretch: 50 }))).toMatch(/time-stretched/);
    expect(why(layerRead(first, { time_remap: true }))).toMatch(/time-remapped/);
    expect(why(layerRead(first, { transform_default: false }))).toMatch(/moved, scaled or rotated/);
    expect(why(layerRead(first, { parented: true }))).toMatch(/parented/);
    expect(why(layerRead(path.join(dir, "gone_00000.png")))).toMatch(/not on disk/);
    // PNGs without alpha, or of another size than the layer says
    const rgb = path.join(dir, "rgb_00000.png");
    fs.writeFileSync(rgb, PNG.sync.write(new PNG({ width: W, height: H }), { colorType: 2 }));
    expect(why(layerRead(rgb))).toMatch(/no alpha channel/);
    const small = path.join(dir, "small_00000.png");
    writeSeg(small, 20, 20, () => 1);
    expect(why(layerRead(small))).toMatch(/files are 20x20/);
  });

  it("reads the union of the layers per frame; a frame with no file is empty", () => {
    const dir = tmp("union");
    for (const i of [0, 1, 3]) writeSeg(path.join(dir, `a_${String(i).padStart(5, "0")}.png`), W, H, (x) => (x < 40 ? 1 : 0));
    for (const i of [0, 1, 2, 3]) writeSeg(path.join(dir, `b_${String(i).padStart(5, "0")}.png`), W, H, (x) => (x >= 120 ? 0.6 : 0));
    const [a, b] = resolveSeg({ layers: [layerRead(path.join(dir, "a_00000.png"), { id: 1 }), layerRead(path.join(dir, "b_00000.png"), { id: 2, start_time: 0.1, in_point: 0.1 })] }, { width: W, height: H, fps: FPS });
    expect(a.frames).toBe(10);
    const r = new SegReader([a, b], W, H);
    const f0 = r.alphaAt(0);
    expect(f0.found).toBe(true);
    // a's frame 0 only (b starts at 0.1 s)
    expect(f0.alpha![50 * W + 10]).toBe(255);
    expect(f0.alpha![50 * W + 130]).toBe(0);
    // both at 0.2 s: a's frame 2 is missing, b's frame 1 holds
    const f2 = r.alphaAt(0.2);
    expect(f2.alpha![50 * W + 10]).toBe(0);
    expect(f2.alpha![50 * W + 130]).toBe(153);
    // neither has a file for frame 5: nothing in front
    expect(r.alphaAt(0.5)).toEqual({ alpha: null, found: false });
    expect(readSegAlpha(path.join(dir, "a_00001.png"), W, H)[0]).toBe(255);
    expect(() => readSegAlpha(path.join(dir, "a_00001.png"), W, H + 1)).toThrow(/is 160x120, not 160x121/);
  });

  it("carries the matte into the reference box with the track, and cuts it to a frame's box", () => {
    // the matte at x 60-80 in a frame the track has moved 5 px right of the reference
    const a = alphaOf(W, H, (x, y) => x >= 60 && x < 80 && y >= 30 && y < 50);
    const box = { x0: 20, y0: 10, w: 100, h: 80 };
    const ref = segToRef(a, W, H, translate(5, 0), box);
    const at = (m: Uint8Array, x: number, y: number) => m[(y - box.y0) * box.w + (x - box.x0)];
    expect(at(ref, 56, 40)).toBe(1);
    expect(at(ref, 74, 40)).toBe(1);
    expect(at(ref, 76, 40)).toBe(0);
    expect(at(ref, 54, 40)).toBe(0);
    expect(segToRef(null, W, H, translate(5, 0), box).every((v) => v === 0)).toBe(true);
    const inBox = segInBox(a, W, { x0: 50, y0: 25, w: 40, h: 40 });
    expect(inBox[(35 - 25) * 40 + (70 - 50)]).toBe(1);
    expect(inBox[(35 - 25) * 40 + (85 - 50)]).toBe(0);
    // a box past the comp's edge reads nothing there
    expect(segInBox(a, W, { x0: 150, y0: 110, w: 20, h: 20 }).every((v) => v === 0)).toBe(true);
  });

  it("the self-check finds seg over a clean surface (a leak) and a large part seg lacks (missed)", () => {
    const w = 120;
    const h = 100;
    const n = w * h;
    const inner = new Uint8Array(n).fill(1);
    const score = new Float32Array(n);
    const seg = new Uint8Array(n);
    const det = new Uint8Array(n);
    for (let y = 10; y < 50; y++) {
      for (let x = 10; x < 50; x++) {
        const i = y * w + x;
        seg[i] = 1;
        // the left half of seg is something in front, the right half matches the clean look
        if (x < 30) score[i] = 3;
        det[i] = x < 30 ? 1 : 0;
      }
    }
    // a part only the colour difference sees, far from seg, clearly different; and a weak one (a shadow) it took in
    for (let y = 60; y < 95; y++) {
      for (let x = 70; x < 110; x++) {
        det[y * w + x] = 1;
        score[y * w + x] = 3;
      }
      for (let x = 10; x < 50; x++) {
        det[y * w + x] = 1;
        score[y * w + x] = 1;
      }
    }
    const c = segCheck(seg, det, score, inner, w, h, 1);
    expect(c.leakPx).toBeGreaterThan(400);
    expect(c.leakPx).toBeLessThan(20 * 40);
    expect(c.missedPx).toBe(35 * 40);
    // in agreement: nothing to report
    const agree = segCheck(det, det, Float32Array.from(det, (v) => v * 3), inner, w, h, 1);
    expect(agree).toEqual({ leakPx: 0, missedPx: 0 });
  });
});

// A surface sliding 1 px a frame to the right; a dark figure (a head on a body that runs off the bottom of the
// frame) crossing it from the left, 15 px a frame.
const disc = (k: number) => ({ x: 10 + 15 * k, y: 60, r: 16 });
const inFigure = (k: number, x: number, y: number) => {
  const d = disc(k);
  return (x - d.x) ** 2 + (y - d.y) ** 2 < d.r * d.r || (y >= d.y && Math.abs(x - d.x) < 14);
};
const plate = (k: number, x: number, y: number, c: number) => (inFigure(k, x, y) ? 25 + 5 * c : tex(x - k, y, c));

describe("the matte with seg", () => {
  async function frameScore(k: number) {
    const rb = boxOf(REGION, 24, W, H);
    const samples: Sample[] = [];
    for (let j = 0; j < 10; j += 2) samples.push(sampleOf(imageOf(W, H, (x, y, c) => plate(j, x, y, c)), translate(j, 0), rb, REGION, W, H)!);
    const look = await cleanLook(samples, REGION, rb);
    const fc = cropFrame(imageOf(W, H, (x, y, c) => plate(k, x, y, c)), translate(k, 0), REGION, W, H)!;
    return { fc, fsc: scoreFrame(fc, look.clean, look.persist, rb) };
  }
  const opts = { inPx: 3, outPx: 6, peelPx: 16, closePx: 5, strongPx: 3 };

  it("follows seg, not the colour difference, and passes seg's inside to the edge as its strong core", async () => {
    const k = 5;
    const { fc, fsc } = await frameScore(k);
    const { fb } = fc;
    // seg marks a block where the plate shows only the surface (something of its colour), and not the figure
    const block = (x: number, y: number) => x >= 100 && x < 130 && y >= 30 && y < 60;
    const seg = segInBox(alphaOf(W, H, block), W, fb);
    const Cl = linOf(fc.rgb, fb.w, fb.h);
    const mv = movingMatte(fsc, Cl, opts, seg);
    const at = (m: ArrayLike<number>, x: number, y: number) => m[(y - fb.y0) * fb.w + (x - fb.x0)];
    for (let y = 0; y < fb.h; y++) for (let x = 0; x < fb.w; x++) expect(mv.res.fg[y * fb.w + x]).toBe(seg[y * fb.w + x] && (fsc.m.region[y * fb.w + x] || fsc.m.edge[y * fb.w + x]) ? 1 : 0);
    expect(at(mv.em.core, 115, 45)).toBe(1);
    const d = disc(k);
    expect(at(mv.res.fg, d.x, d.y)).toBe(0);
    expect(at(mv.em.core, d.x, d.y)).toBe(0);
    expect(mv.peeledPx).toBe(0);
    // the edge got seg's inside, 3 px in, as its strong core; seg's outline is not feathered as a weak detection's,
    // and a band pixel outside seg that no colour explains is clear
    const o = edgeSpy.last![4] as EdgeOptions;
    expect(o.outPx).toBe(6);
    expect(Array.from(o.strong!)).toEqual(Array.from(erodeMask(mv.res.fg, fb.w, fb.h, 3)));
    expect(o.featherWeak).toBe(false);
    expect(o.clearUnexplained).toBe(true);
    // without seg the disc is found by its colour and the block is not
    const plain = movingMatte(fsc, Cl, opts);
    expect(at(plain.em.core, d.x, d.y)).toBe(1);
    expect(at(plain.res.fg, 115, 45)).toBe(0);
    expect((edgeSpy.last![4] as EdgeOptions).strong).toBeUndefined();
    // seg = null is the matte without seg
    const again = movingMatte(fsc, Cl, opts, null);
    expect(Array.from(again.em.alpha)).toEqual(Array.from(plain.em.alpha));
    expect(Array.from(again.res.fg)).toEqual(Array.from(plain.res.fg));
  });

  it("an empty seg frame is an empty matte, whatever the colour difference finds", async () => {
    const { fc, fsc } = await frameScore(5);
    const mv = movingMatte(fsc, linOf(fc.rgb, fc.fb.w, fc.fb.h), opts, new Uint8Array(fc.fb.w * fc.fb.h));
    expect(mv.res.fg.every((v) => v === 0)).toBe(true);
    expect(mv.em.core.every((v) => v === 0)).toBe(true);
  });

  it("a part too thin to have a deep inside (a finger) gets its colours from seg's inside, and no solid ring round it", async () => {
    // a dark bar 8 px wide crossing the surface, 12 px a frame
    const inBar = (k: number, x: number) => x >= 40 + 12 * k && x < 48 + 12 * k;
    const barPlate = (k: number, x: number, y: number, c: number) => (inBar(k, x) ? 25 + 5 * c : tex(x - k, y, c));
    const rb = boxOf(REGION, 24, W, H);
    const samples: Sample[] = [];
    for (let j = 0; j < 10; j += 2) samples.push(sampleOf(imageOf(W, H, (x, y, c) => barPlate(j, x, y, c)), translate(j, 0), rb, REGION, W, H)!);
    const look = await cleanLook(samples, REGION, rb);
    const fc = cropFrame(imageOf(W, H, (x, y, c) => barPlate(5, x, y, c)), translate(5, 0), REGION, W, H)!;
    const fsc = scoreFrame(fc, look.clean, look.persist, rb);
    const { fb } = fc;
    const seg = segInBox(alphaOf(W, H, (x) => inBar(5, x)), W, fb);
    const Cl = linOf(fc.rgb, fb.w, fb.h);
    const alphaAt = (mv: ReturnType<typeof movingMatte>, x: number, y: number) => {
      const i = (y - fb.y0) * fb.w + (x - fb.x0);
      return mv.em.core[i] ? 1 : mv.em.alpha[i];
    };
    const o4 = { ...opts, outPx: 4 };
    // the bar (x 100-107 at frame 5) solid; beside it the edge falls off within 2 px (its colour read against the
    // surface) and the surface 3 px out is clear
    const mv = movingMatte(fsc, Cl, o4, seg);
    expect(alphaAt(mv, 103, 60)).toBe(1);
    for (const x of [98, 109]) expect(alphaAt(mv, x, 60)).toBeLessThan(0.2);
    for (const x of [97, 110]) expect(alphaAt(mv, x, 60)).toBeLessThan(0.05);
    // without those two rules no colour is sampled near the bar and its band snaps solid: a ring of the old surface
    const ring = movingMatte(fsc, Cl, { ...o4, clearUnexplained: false, thinSamples: false }, seg);
    for (const x of [97, 98, 109, 110]) expect(alphaAt(ring, x, 60)).toBe(1);
  });
});

describe("the clean look with seg", () => {
  it("leaves out what seg covers, where someone stands over the same spot in most of the samples", async () => {
    const rb = boxOf(REGION, 24, W, H);
    // a dark block over x 90-120 from frame 3 on (7 of 10 frames), as the frame shows it
    const inBlock = (k: number, x: number, y: number) => k >= 3 && x >= 90 && x < 120 && y >= 60;
    const still = (k: number, x: number, y: number, c: number) => (inBlock(k, x, y) ? 25 + 5 * c : tex(x - k, y, c));
    const samples: Sample[] = [];
    const segFg: Uint8Array[] = [];
    for (let k = 0; k < 10; k++) {
      samples.push(sampleOf(imageOf(W, H, (x, y, c) => still(k, x, y, c)), translate(k, 0), rb, REGION, W, H)!);
      segFg.push(segToRef(alphaOf(W, H, (x, y) => inBlock(k, x, y)), W, H, translate(k, 0), rb));
    }
    const at = (clean: Float32Array[], x: number, y: number) => clean[0][(y - rb.y0) * rb.w + (x - rb.x0)];
    const plain = await cleanLook(samples, REGION, rb);
    expect(Math.abs(at(plain.clean, 100, 80) - 25)).toBeLessThan(10);
    const withSeg = await cleanLook(samples, REGION, rb, async () => {}, null, segFg);
    expect(Math.abs(at(withSeg.clean, 100, 80) - tex(100, 80, 0))).toBeLessThan(4);
    // where seg covers nothing the look is the same
    expect(Math.abs(at(withSeg.clean, 60, 40) - at(plain.clean, 60, 40))).toBeLessThan(1);
    // and the persistent level does not count the covered samples
    expect(withSeg.out.every((o, k) => k < 3 || o[(80 - rb.y0) * rb.w + (100 - 3 - rb.x0)] === 1)).toBe(true);
  });
});

describe("occluderSegRead (occluder.jsx)", () => {
  function scene() {
    const project = new FakeProject();
    const comp = project.addComp("Main", W, H, 1) as FakeComp;
    comp.frameRate = FPS;
    const dir = tmp("jsx");
    const first = path.join(dir, "W_fig_00000.png");
    for (let i = 0; i < 10; i++) writeSeg(path.join(dir, `W_fig_${String(i).padStart(5, "0")}.png`), W, H, (x) => (x < 50 ? 1 : 0));
    const item = project.addFootage("W fig", W, H, Object.assign(new FileSource(), { isStill: false }));
    item.file = { fsName: first };
    Object.assign(item, { frameRate: FPS, duration: 1 });
    const seg = comp.layers.add(item) as FakeLayer;
    seg.name = "W SEG fig";
    seg.enabled = false;
    // AE puts a footage layer's anchor at its centre, on the comp's centre
    seg.transform("Anchor Point").setValue([W / 2, H / 2, 0]);
    const h = loadHost(project, ["occluder.jsx"]);
    return { project, comp, seg, first, A: h.A };
  }

  it("reads the layer's timing, transform and sequence, which resolveSeg turns into its files", () => {
    const s = scene();
    const r = s.A.occluderSegRead({ comp_id: s.comp.id, layers: [{ name: "W SEG fig" }] });
    expect(r.comp).toEqual({ width: W, height: H, fps: FPS });
    const l = r.layers[0];
    expect(l).toMatchObject({ id: s.seg.id, name: "W SEG fig", enabled: false, start_time: 0, stretch: 100, time_remap: false, three_d: false, parented: false, transform_default: true });
    expect(l.source).toMatchObject({ kind: "footage", file: s.first, is_still: false, width: W, height: H, frame_rate: FPS, frames: 10 });
    const [src] = resolveSeg(r, { width: W, height: H, fps: FPS });
    expect(src.files.size).toBe(10);
    expect(new SegReader([src], W, H).alphaAt(0.35).alpha![60 * W + 10]).toBe(255);
  });

  it("tells a moved, parented or comp layer, and refuses a missing one", () => {
    const s = scene();
    const read = () => s.A.occluderSegRead({ comp_id: s.comp.id, layers: [{ id: s.seg.id }] }).layers[0];
    s.seg.transform("Scale").setValue([50, 50, 100]);
    expect(read().transform_default).toBe(false);
    s.seg.transform("Scale").setValue([100, 100, 100]);
    s.seg.transform("Position").setValueAtTime(0, [W / 2, H / 2, 0]);
    expect(read().transform_default).toBe(false);
    const other = s.comp.layers.add(s.project.addComp("Pre", W, H, 1)) as FakeLayer;
    s.seg.parent = other;
    expect(read().parented).toBe(true);
    const pre = s.A.occluderSegRead({ comp_id: s.comp.id, layers: [{ name: "Pre" }] }).layers[0];
    expect(pre.source).toMatchObject({ kind: "comp", file: null });
    expect(() => s.A.occluderSegRead({ comp_id: s.comp.id, layers: [{ name: "nope" }] })).toThrow(/No layer named/);
    expect(() => s.A.occluderSegRead({ comp_id: s.comp.id, layers: [] })).toThrow(/layers is empty/);
  });
});
