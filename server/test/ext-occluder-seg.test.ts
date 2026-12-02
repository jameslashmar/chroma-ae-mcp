/**
 * The SEG sequence ae_occluder_matte's seg_layer reads (occluder-seg.ts): its files and frame mapping, the union of
 * the layers, the matte carried into the reference box and cut to a frame's box, the self-check; and occluderSegRead
 * (occluder.jsx) run under node:vm against the simulated AE DOM.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const W = 160;
const H = 120;
const FPS = 10;
const translate = (tx: number, ty: number): Mat3 => [1, 0, tx, 0, 1, ty, 0, 0, 1];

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
    // a part only the colour difference sees, far from seg
    for (let y = 60; y < 95; y++) for (let x = 70; x < 110; x++) det[y * w + x] = 1;
    const c = segCheck(seg, det, score, inner, w, h, 1);
    expect(c.leakPx).toBeGreaterThan(400);
    expect(c.leakPx).toBeLessThan(20 * 40);
    expect(c.missedPx).toBe(35 * 40);
    // in agreement: nothing to report
    const agree = segCheck(det, det, Float32Array.from(det, (v) => v * 3), inner, w, h, 1);
    expect(agree).toEqual({ leakPx: 0, missedPx: 0 });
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
