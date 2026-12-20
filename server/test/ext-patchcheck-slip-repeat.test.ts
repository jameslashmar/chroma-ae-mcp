/**
 * Slip of a screen insert against the track, on textures that repeat. The insert's picture is matched in a
 * small window centred on where the track puts it, so a match one period away is never looked at, and a
 * texture whose period fits inside the window is reported as not measurable instead of a number.
 */
import { describe, expect, it } from "vitest";
import { judgePatch, measureSlip, slipSearchCompPx, type FrameMetrics, type SlipResult, type Thresholds } from "../src/tools/ext/patchcheck.js";
import type { Pt } from "../src/tools/ext/region-math.js";

const W = 240;
const H = 160;
// The screen on the first frame: x 60..140, y 40..100 (80 x 60). The track moves it by (3k, k) a frame.
const square: Pt[] = [[60, 40], [140, 40], [140, 100], [60, 100]];

let seed = 5;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const noise = new Float32Array(W * H);
for (let i = 0; i < noise.length; i++) noise[i] = rnd() * 255;
// A picture that occurs once: noise smoothed a little, indexed in the insert's own pixels.
const unique = (u: number, v: number) => {
  let s = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += noise[Math.min(H - 1, Math.max(0, v + dy)) * W + Math.min(W - 1, Math.max(0, u + dx))];
  return s / 9;
};
/** A checkerboard with `cell` pixel cells: period 2 x cell. */
const checker = (cell: number) => (u: number, v: number) => ((Math.floor(u / cell) + Math.floor(v / cell)) & 1 ? 40 : 210);
/** The same with one white mark that occurs once (a logo). */
const checkerWithMark = (cell: number) => (u: number, v: number) => (u >= 30 && u < 48 && v >= 18 && v < 30 ? 255 : checker(cell)(u, v));

/** Frames of a correctly pinned insert on a moving track; `drift` px more to the right per frame is a slip. */
function frames(tex: (u: number, v: number) => number, drift = 0, count = 4) {
  const out = [];
  for (let k = 0; k < count; k++) {
    const comp = new Float32Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const u = x - 3 * k - drift * k - 60;
        const v = y - k - 40;
        const inside = x - 3 * k >= 60 && x - 3 * k < 140 && y - k >= 40 && y - k < 100;
        const g = inside ? tex(u, v) : noise[y * W + x] * 0.5;
        const i = (y * W + x) * 4;
        comp[i] = comp[i + 1] = comp[i + 2] = g;
        comp[i + 3] = 255;
      }
    }
    const gray = new Float32Array(W * H);
    for (let i = 0; i < gray.length; i++) gray[i] = comp[i * 4];
    out.push({ time: k / 25, composite: { width: W, height: H, data: gray }, plate: { width: W, height: H, data: gray }, motion: [1, 0, 3 * k, 0, 1, k, 0, 0, 1] as [number, number, number, number, number, number, number, number, number] });
  }
  return out;
}

const opts = { patchSize: 15, searchPx: 16, features: 8, scale: 1, gapPx: 2, ringPx: 20, reference: "track" as const, searchCompPx: 5 };

const THRESH: Thresholds = { seam_max: 1.5, pop_factor: 3, frozen_ratio: 0.5, slip_px: 0.5, leak_threshold: 0.03, leak_min_pixels: 16, drift_max: 0.02, flicker_max: 0.008, sharpness_min: 0.6, sharpness_max: 1.6 };
function metrics(time: number): FrameMetrics {
  return {
    time,
    usable: true,
    region: { bounds: [0, 0, 10, 10], area_px: 100, frame_share: 1 },
    difference: { inside_mean: 0.02, inside_max: 0.1, outside_mean: 0, outside_pixels: 10000, leaked_pixels: 0, leaked_share: 0, leak_bbox: null },
    seam: { score: 1, worst_segment: { from: [0, 0], to: [5, 0], score: 1 }, chunks: 4 },
    patch: { luma: 0.4, rgb: [0.4, 0.4, 0.4], pixels: 500 },
    ring: { luma: 0.4, rgb: [0.4, 0.4, 0.4], pixels: 500 },
    delta_luma: 0,
    delta_rgb: [0, 0, 0],
    sharpness: { patch: 1, ring: 1, ratio: 1 },
    noise: { patch_sigma: 2, ring_sigma: 2 },
  };
}
const slipVerdict = (r: SlipResult) => judgePatch([0, 1, 2, 3].map((k) => metrics(k / 25)), r, { thresholds: THRESH, fps: 25, grainRequested: false }).checks.find((c) => c.check === "slip")!;

describe("slip against the track on a repeating texture", () => {
  it("a checkerboard whose period fits the window and nothing else is not measurable, never a large slip", () => {
    // Cells of 2 px: period 4 px, a second peak at 4 px inside the 5 px window.
    const r = measureSlip(frames(checker(2)), square, opts);
    expect(r.status).toBe("not_measurable");
    expect(r.reason).toContain("repeats");
    expect(r.max_slip_px).toBeNull();
    expect(slipVerdict(r).verdict).toBe("not_measurable");
  });

  it("a checkerboard whose period is wider than the window is measured near 0 when pinned correctly", () => {
    // Cells of 8 px: period 16 px; a match one period away (16 px) is not looked at.
    const r = measureSlip(frames(checker(8)), square, opts);
    expect(r.status).toBe("ok");
    expect(r.max_slip_px!).toBeLessThan(0.3);
    expect(slipVerdict(r).verdict).toBe("ok");
  });

  it("a periodic texture with one unique mark, pinned correctly, passes with a value near 0", () => {
    const r = measureSlip(frames(checkerWithMark(2)), square, opts);
    expect(r.status).toBe("ok");
    expect(r.max_slip_px!).toBeLessThan(0.3);
    expect(r.series.every((s) => s.slip_px !== null)).toBe(true);
    expect(slipVerdict(r).verdict).toBe("ok");
  });

  it("a 2 px drift over the range on a texture that occurs once fails", () => {
    const r = measureSlip(frames(unique, 1, 3), square, opts);
    expect(r.status).toBe("ok");
    expect(r.max_slip_px!).toBeGreaterThan(1.7);
    expect(r.max_slip_px!).toBeLessThan(2.3);
    expect(slipVerdict(r).verdict).toBe("fail");
  });

  it("a 2 px drift on a wide-period checkerboard is measured and fails", () => {
    const r = measureSlip(frames(checker(8), 1, 3), square, opts);
    expect(r.status).toBe("ok");
    expect(r.max_slip_px!).toBeGreaterThan(1.7);
    expect(r.max_slip_px!).toBeLessThan(2.3);
  });

  it("a 2 px drift on a narrow-period checkerboard is reported as not measurable: a shift of half a period looks the same either way", () => {
    const r = measureSlip(frames(checker(2), 1, 3), square, opts);
    expect(r.status).toBe("not_measurable");
    expect(slipVerdict(r).verdict).toBe("not_measurable");
  });

  it("a 2 px drift on a narrow-period checkerboard with a unique mark is measured from the mark and fails", () => {
    const r = measureSlip(frames(checkerWithMark(2), 1, 3), square, opts);
    expect(r.status).toBe("ok");
    expect(r.max_slip_px!).toBeGreaterThan(1.7);
    expect(slipVerdict(r).verdict).toBe("fail");
  });

  it("one frame 1 px off warns or fails by the existing limits", () => {
    const f = frames(unique, 0, 4);
    const shifted = frames(unique, 1, 4);
    f[2] = { ...shifted[2], composite: frames(unique, 0.5 / 2, 4)[2].composite };
    const c = slipVerdict(measureSlip([f[0], f[1], shifted[1], f[3]], square, opts));
    expect(["warn", "fail"]).toContain(c.verdict);
  });
});

describe("the search window", () => {
  it("is 5 px per 1080 lines of comp, at least 4", () => {
    expect(slipSearchCompPx(2160)).toBe(10);
    expect(slipSearchCompPx(1080)).toBe(5);
    expect(slipSearchCompPx(270)).toBe(4);
  });

  it("measures a slip inside the radius and shows one outside it as at least the radius or unmatched, never a pass", () => {
    const small = { ...opts, searchCompPx: 4 };
    const inside = measureSlip(frames(unique, 1, 3), square, small);
    expect(inside.status).toBe("ok");
    expect(inside.series.some((s) => s.at_least)).toBe(false);
    // 10 px a frame: 20 px by the last frame, far beyond a 4 px window.
    const far = measureSlip(frames(unique, 10, 3), square, small);
    if (far.status === "ok") {
      expect(far.max_slip_px!).toBeGreaterThanOrEqual(4);
      expect(slipVerdict(far).verdict).not.toBe("ok");
    } else {
      expect(far.reason).toContain("not found where the track puts it");
      expect(slipVerdict(far).verdict).toBe("not_measurable");
    }
  });

  it("a slip that grows past the radius stays a fail, and the frame beyond it is not a number", () => {
    const r = measureSlip(frames(unique, 3, 3), square, { ...opts, searchCompPx: 4 });
    expect(r.status).toBe("ok");
    // 3 px (inside the window) on the second frame, 6 px (outside) on the third: the third is at least 4 or unmatched.
    expect(r.series[0].slip_px!).toBeGreaterThan(2.7);
    const third = r.series[1];
    expect(third.at_least === true || third.slip_px === null).toBe(true);
    expect(slipVerdict(r).verdict).toBe("fail");
  });
});
