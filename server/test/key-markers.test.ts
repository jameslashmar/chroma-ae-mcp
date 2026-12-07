import { describe, expect, it } from "vitest";
import type { Line } from "../src/tools/ext/edges.js";
import { coverKey, findKeyMarkers, fitQuadToSidesAndMarkers, measureKeyMarkers } from "../src/tools/ext/key-markers.js";
import { applyH, solveModel, type Mat3, type Vec2 } from "../src/tools/ext/planar-math.js";
import type { RgbaImage } from "../src/tools/ext/png-utils.js";
import { insideConvex } from "../src/tools/ext/screenrep.js";
import type { ScreenKey } from "../src/tools/ext/screen-track.js";

const W = 400;
const H = 300;
// A green screen in a dark frame 6 px wide, on a grey desk (UL, UR, LR, LL).
const SCREEN: Vec2[] = [
  [80, 60],
  [320, 66],
  [316, 236],
  [84, 230],
];
const GREEN = [60, 200, 60];
const KEY: ScreenKey = { chroma: [60 / 320, 200 / 320], luma: 0.299 * 60 + 0.587 * 200 + 0.114 * 60, inner: 0.05, outer: 0.15, rgb: [60, 200, 60] };
const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const grow = (q: Vec2[], px: number): Vec2[] => {
  const c = [q.reduce((s, p) => s + p[0], 0) / 4, q.reduce((s, p) => s + p[1], 0) / 4];
  return q.map((p) => {
    const d = Math.hypot(p[0] - c[0], p[1] - c[1]);
    return [p[0] + ((p[0] - c[0]) * px) / d, p[1] + ((p[1] - c[1]) * px) / d] as Vec2;
  });
};

/**
 * The screen moved by `to` (a homography of the reference picture), crosses at `marks` (reference px), each smeared
 * over `smear` px along x (the average of the cross at that many offsets), in `ink` (dark grey by default), a hand
 * (skin, `handRgb` or light) over the box `hand`.
 */
function picture(o: { to?: Mat3; marks?: Vec2[]; smear?: number; ink?: number[]; hand?: [number, number, number, number]; handRgb?: number[]; blobs?: Vec2[] } = {}): RgbaImage {
  const to = o.to ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const back = solveModel("perspective", SCREEN.map((p) => applyH(to, p)!), SCREEN)!.H as Mat3;
  const q = SCREEN.map((p) => applyH(to, p)!);
  const frame = grow(q, 8);
  const data = new Uint8Array(W * H * 4);
  const steps = o.smear ? 9 : 1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let rgb = [130, 125, 120];
      if (insideConvex(frame, [x + 0.5, y + 0.5])) rgb = [25, 25, 28];
      if (insideConvex(q, [x + 0.5, y + 0.5])) {
        let dark = 0;
        for (let s = 0; s < steps; s++) {
          const off = steps > 1 ? ((s / (steps - 1)) - 0.5) * (o.smear ?? 0) : 0;
          const r = applyH(back, [x + 0.5 - off, y + 0.5])!;
          if ((o.blobs ?? []).some((b) => Math.abs(r[0] - b[0]) <= 5 && Math.abs(r[1] - b[1]) <= 5)) dark++;
          else if ((o.marks ?? []).some((m) => (Math.abs(r[0] - m[0]) <= 9 && Math.abs(r[1] - m[1]) <= 2) || (Math.abs(r[1] - m[1]) <= 9 && Math.abs(r[0] - m[0]) <= 2))) dark++;
        }
        const a = dark / steps;
        const ink = o.ink ?? [20, 20, 20];
        rgb = GREEN.map((g, c) => g * (1 - a) + ink[c] * a);
      }
      if (o.hand && x >= o.hand[0] && x < o.hand[2] && y >= o.hand[1] && y < o.hand[3]) rgb = o.handRgb ?? [225, 170, 140];
      data.set([...rgb.map((v) => Math.round(v)), 255], (y * W + x) * 4);
    }
  }
  return { width: W, height: H, data };
}

const MARKS: Vec2[] = [
  [110, 90],
  [200, 148],
  [292, 206],
];

describe("findKeyMarkers", () => {
  it("finds the screen's crosses, near its corners too, and not its dark frame", () => {
    const found = findKeyMarkers(picture({ marks: MARKS }), KEY, SCREEN, 1);
    expect(found).toHaveLength(3);
    for (const m of MARKS) expect(Math.min(...found.map((f) => dist(f.at, m)))).toBeLessThan(0.3);
    // A plain screen has none.
    expect(findKeyMarkers(picture(), KEY, SCREEN, 1)).toHaveLength(0);
  });
});

describe("measureKeyMarkers", () => {
  const ref = findKeyMarkers(picture({ marks: MARKS }), KEY, SCREEN, 1);
  // The screen moved and turned a little; the estimate is 12 px off.
  const to: Mat3 = [0.98, -0.05, 14, 0.05, 0.98, -9, 0.0001, 0, 1];
  const truth = SCREEN.map((p) => applyH(to, p)!);
  const est = truth.map((p) => [p[0] + 12, p[1] - 5] as Vec2);
  const at = (k: number) => applyH(to, ref[k].at)!;

  it("measures each marker where it is, smeared by the frame's motion too", () => {
    for (const smear of [0, 24]) {
      const why: string[] = [];
      const got = measureKeyMarkers(picture({ to, marks: MARKS, smear }), KEY, 1, ref, SCREEN, est, ref.map(() => smear / 2), 40, why);
      got.forEach((g, k) => {
        expect(g, `marker ${k}, smear ${smear}`).not.toBeNull();
        expect(dist(g!.at, at(k)), `marker ${k}, smear ${smear}`).toBeLessThan(0.6);
      });
    }
  });

  it("leaves out a marker a hand covers, and says so", () => {
    const m = at(1);
    const why: string[] = [];
    const got = measureKeyMarkers(picture({ to, marks: MARKS, hand: [m[0] - 30, m[1] - 4, m[0] + 60, m[1] + 40] }), KEY, 1, ref, SCREEN, est, ref.map(() => 0), 40, why);
    expect(got[1]).toBeNull();
    expect(why.join(" ")).toMatch(/marker 1: a hand over it/);
    expect(got[0]).not.toBeNull();
    expect(got[2]).not.toBeNull();
  });

  it("measures markers of a coloured ink too (blue tape), smeared or not", () => {
    const blue = [40, 60, 200];
    const own = findKeyMarkers(picture({ marks: MARKS, ink: blue }), KEY, SCREEN, 1);
    expect(own).toHaveLength(3);
    for (const smear of [0, 24]) {
      const got = measureKeyMarkers(picture({ to, marks: MARKS, ink: blue, smear }), KEY, 1, own, SCREEN, est, own.map(() => smear / 2), 40);
      got.forEach((g, k) => expect(dist(g!.at, applyH(to, own[k].at)!), `marker ${k}, smear ${smear}`).toBeLessThan(0.6));
    }
  });

  it("does not take dark or shaded skin beside a marker for its ink", () => {
    const m = at(1);
    // A fingertip 8 x 14 px resting 16 px below the middle cross, not over it: darker skin, and lighter hands in shade
    // (all darker than the key, as the crosses are). Counted as the cross's ink, it pulled the cross 11.7 px down with no
    // reason given; light skin there is a hand over it.
    for (const handRgb of [
      [125, 88, 66],
      [90, 62, 48],
      [112, 85, 70],
      [70, 50, 40],
    ]) {
      const why: string[] = [];
      const got = measureKeyMarkers(picture({ to, marks: MARKS, hand: [m[0] - 4, m[1] + 16, m[0] + 4, m[1] + 30], handRgb }), KEY, 1, ref, SCREEN, est, ref.map(() => 0), 40, why);
      if (got[1]) expect(dist(got[1].at, m), `skin ${handRgb}`).toBeLessThan(1);
      else expect(why.join(" "), `skin ${handRgb}`).toMatch(/marker 1: a hand over it/);
      expect(got[0]).not.toBeNull();
      expect(got[2]).not.toBeNull();
    }
  });
});

describe("fitQuadToSidesAndMarkers", () => {
  const line = (a: Vec2, b: Vec2): Line => {
    const d = dist(a, b);
    return { c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], dir: [(b[0] - a[0]) / d, (b[1] - a[1]) / d], inliers: 20, total: 20, rms: 0.2 } as Line;
  };
  const to: Mat3 = [1.05, -0.04, -20, 0.06, 0.97, 30, 0.0004, -0.0002, 1];
  const truth = SCREEN.map((p) => applyH(to, p)!);
  const init = truth.map((p, k) => [p[0] + (k < 2 ? 9 : 2), p[1] + (k < 2 ? -14 : 3)] as Vec2);

  it("puts a side that was not measured where the markers say", () => {
    // Top side not measured (out of the frame); right, bottom, left measured; two markers.
    const lines = [null, line(truth[1], truth[2]), line(truth[2], truth[3]), line(truth[3], truth[0])];
    const pts = [MARKS[1], MARKS[2]].map((m) => ({ ref: m, at: applyH(to, m)! }));
    const fit = fitQuadToSidesAndMarkers(init, lines, SCREEN, pts)!;
    fit.quad.forEach((p, k) => expect(dist(p, truth[k]), `corner ${k}`).toBeLessThan(0.3));
    expect(fit.markerRms).toBeLessThan(0.1);
  });

  it("is overdetermined with two sides and three markers, and reports a marker that disagrees", () => {
    const lines = [null, line(truth[1], truth[2]), line(truth[2], truth[3]), null];
    const good = MARKS.map((m) => ({ ref: m, at: applyH(to, m)! }));
    expect(fitQuadToSidesAndMarkers(init, lines, SCREEN, good)!.markerRms).toBeLessThan(0.1);
    const bad = good.map((p, k) => (k === 0 ? { ...p, at: [p.at[0] + 12, p.at[1]] as Vec2 } : p));
    expect(fitQuadToSidesAndMarkers(init, lines, SCREEN, bad)!.markerRms).toBeGreaterThan(1);
  });
});

describe("coverKey", () => {
  it("moves a quad left behind onto the key a screen leaving the frame still shows", () => {
    // The screen half out of the frame on the right; the quad carried on from the frames before is 48 px further right.
    const to: Mat3 = [1, 0, 190, 0, 1, 10, 0, 0, 1];
    const shown = SCREEN.map((p) => applyH(to, p)!);
    const late = shown.map((p) => [p[0] + 48, p[1] - 6] as Vec2);
    const got = coverKey(picture({ to }), KEY, late, 1)!;
    expect(got).not.toBeNull();
    // Its left side is the one the frame shows: back within a few px of the screen's.
    for (const k of [0, 3]) expect(Math.abs(got.quad[k][0] - shown[k][0]), `corner ${k}`).toBeLessThan(5);
    // A quad on the key already, or a frame with no key near it, is left alone.
    expect(coverKey(picture({ to }), KEY, shown, 1)).toBeNull();
    const gone: Mat3 = [1, 0, 700, 0, 1, 0, 0, 0, 1];
    expect(coverKey(picture({ to: gone }), KEY, SCREEN.map((p) => applyH(gone, p)!), 1)).toBeNull();
  });
});

/** The picture at half its size: each pixel the mean of 2 x 2 (what a render at scale 0.5 gives). */
function half(img: RgbaImage): RgbaImage {
  const w = img.width / 2;
  const h = img.height / 2;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < 4; c++) {
        let t = 0;
        for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) t += img.data[((2 * y + dy) * img.width + 2 * x + dx) * 4 + c];
        data[(y * w + x) * 4 + c] = Math.round(t / 4);
      }
  return { width: w, height: h, data };
}

describe("measureKeyMarkers at scale 0.5", () => {
  const ref = findKeyMarkers(picture({ marks: MARKS }), KEY, SCREEN, 1);
  it("looks in the same window, in comp px, as at scale 1 (the 8 px slack was scaled twice)", () => {
    // A dark blob 12 px off the cross and 26 to 34 px along it: it falls in the cross's own window (its size, 8 px of
    // slack) and pulls its centroid by the same amount at both scales. With the slack scaled twice the 0.5 window was
    // 2 px too small in image px: 3 to 5 px off at gap 30 and the cross dropped at gap 34.
    for (const gap of [26, 30, 34]) {
      const full = picture({ marks: MARKS, blobs: [[MARKS[1][0] + gap, MARKS[1][1] + 12]] });
      const a = measureKeyMarkers(full, KEY, 1, ref, SCREEN, SCREEN, ref.map(() => 0), 40);
      const b = measureKeyMarkers(half(full), KEY, 0.5, ref, SCREEN, SCREEN, ref.map(() => 0), 40);
      expect(a[1], `gap ${gap}`).not.toBeNull();
      expect(b[1], `gap ${gap}`).not.toBeNull();
      expect(Math.abs(dist(a[1]!.at, ref[1].at) - dist(b[1]!.at, ref[1].at)), `gap ${gap}`).toBeLessThan(0.5);
    }
  });
});
