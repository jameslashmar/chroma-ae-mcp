import { describe, expect, it } from "vitest";
import { marksOffAtEnd, RegionDirection, SURFACE_POINT_LIMIT_PX, trackSummary } from "../src/tools/ext/planar.js";
import { applyH, invertH, mulH, translationH, type Mat3, type PlanarFrame, type PlanarTrack, type Vec2 } from "../src/tools/ext/planar-math.js";
import type { AlignResult } from "../src/tools/ext/region-track.js";
import { MIN_SURFACE_POINTS, SurfacePoints } from "../src/tools/ext/surface-points.js";
import type { GrayImage } from "../src/tools/ext/track.js";

const W = 640;
const H = 480;

// A flat grey wall with noise and dark "+" marks, as a function of wall coordinates.
const noise = (x: number, y: number) => {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return (s - Math.floor(s)) * 6 - 3;
};
function wall(marks: Vec2[]) {
  return (x: number, y: number): number => {
    for (const [cx, cy] of marks) {
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      if ((dx < 11 && dy < 2.5) || (dy < 11 && dx < 2.5)) return 60;
    }
    return 150;
  };
}

/** Something flat in front (image px), of one grey. */
interface Cover {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  v: number;
}

/**
 * The wall seen through `Hw` (wall -> image), 2 x 2 supersampled; `extra` marks are drawn where they are in the
 * image, not on the wall, and `cover` over everything.
 */
function render(Hw: Mat3, marks: Vec2[], extra: Vec2[] = [], cover?: Cover): GrayImage {
  const inv = invertH(Hw) as Mat3;
  const f = wall(marks);
  const g = wall(extra);
  const data = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = 0;
      for (const [ox, oy] of [[-0.25, -0.25], [0.25, -0.25], [-0.25, 0.25], [0.25, 0.25]]) {
        const p = applyH(inv, [x + ox, y + oy]) as Vec2;
        const a = f(p[0], p[1]);
        const inCover = cover && x + ox >= cover.x0 && x + ox < cover.x1 && y + oy >= cover.y0 && y + oy < cover.y1;
        v += inCover ? cover.v : extra.length && g(x + ox, y + oy) < 100 ? 60 : a;
      }
      data[y * W + x] = v / 4 + noise(x, y);
    }
  }
  return { width: W, height: H, data };
}

const MARKS: Vec2[] = [];
for (let j = 0; j < 3; j++) for (let i = 0; i < 4; i++) MARKS.push([130 + 120 * i + (j % 2) * 30, 120 + 110 * j]);
const fullMask = () => {
  const m = new Float32Array(W * H);
  for (let y = 40; y < H - 40; y++) for (let x = 40; x < W - 40; x++) m[y * W + x] = 1;
  return m;
};
const I: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
// The camera moved: a shift, a little zoom and some perspective.
const MOVED: Mat3 = [1.03, 0.02, 6, -0.01, 1.02, -4, 0.00004, -0.00002, 1];

describe("SurfacePoints: a region track checked against the surface's own marks", () => {
  const ref = render(I, MARKS);
  const sp = new SurfacePoints(ref, fullMask());

  it("finds the marks as its points", () => {
    expect(sp.count).toBeGreaterThanOrEqual(10);
  });

  it("a right track: the marks sit where it puts them", () => {
    const frame = render(MOVED, MARKS);
    const c = sp.check(frame, MOVED)!;
    expect(c.matched).toBeGreaterThanOrEqual(10);
    expect(c.px).toBeLessThan(0.3);
  });

  it("a track 3 px off: measured at about 3 px", () => {
    const frame = render(MOVED, MARKS);
    const c = sp.check(frame, mulH(MOVED, translationH(3, 0)))!;
    expect(c.px).toBeGreaterThan(2.6);
    expect(c.px).toBeLessThan(3.4);
  });

  it("a track whose perspective is wrong (right in the middle, off at the sides) is over the limit", () => {
    const frame = render(MOVED, MARKS);
    const wrong = mulH(MOVED, [1, 0, 0, 0, 1, 0, 0.00003, 0, 1] as Mat3);
    expect(sp.check(frame, wrong)!.px).toBeGreaterThan(1.5);
  });

  it("marks that are not on the wall (a stand in front, moving its own way) are outvoted", () => {
    // At the reference frame two of the marks are on stands in front; in the frame they have moved 9 px against the wall.
    const onStands: Vec2[] = [MARKS[1], MARKS[6]];
    const wallOnly = MARKS.filter((m) => !onStands.includes(m));
    const ref2 = render(I, wallOnly, onStands);
    const sp2 = new SurfacePoints(ref2, fullMask());
    const moved = onStands.map((p) => applyH(MOVED, [p[0] + 9, p[1] - 4]) as Vec2);
    const frame = render(MOVED, wallOnly, moved);
    const c = sp2.check(frame, MOVED)!;
    expect(c.used).toBeLessThan(c.matched);
    expect(c.px).toBeLessThan(0.3);
  });

  it("fewer than 4 marks: no check", () => {
    const few = new SurfacePoints(render(I, MARKS.slice(0, 3)), fullMask());
    expect(few.count).toBeLessThan(MIN_SURFACE_POINTS);
    expect(few.check(render(MOVED, MARKS.slice(0, 3)), MOVED)).toBeNull();
  });
});

describe("SurfacePoints: frames the marks cannot judge", () => {
  it("4 to 7 marks, one partly hidden (a weak match): judged on the strong ones", () => {
    const six: Vec2[] = [[150, 140], [320, 130], [490, 150], [160, 340], [330, 350], [480, 330]];
    const sp = new SurfacePoints(render(I, six), fullMask());
    expect(sp.count).toBe(6);
    const [x, y] = sp.points[0];
    // A hand's edge over the left of one mark's patch: its match is weak, the other five are strong.
    const frame = render(I, six, [], { x0: x - 30, y0: y - 30, x1: x - 4, y1: y + 30, v: 150 });
    const c = sp.check(frame, translationH(4, 0))!;
    expect(c).not.toBeNull();
    expect(c.matched).toBe(6);
    expect(c.used).toBe(5);
    expect(c.px).toBeGreaterThan(3.8);
    expect(c.px).toBeLessThan(4.2);
  });

  describe("a region track drifting past the marks' search", () => {
    const ref = render(I, MARKS);
    const sp = new SurfacePoints(ref, fullMask());
    const quad: Vec2[] = [[60, 60], [580, 60], [580, 420], [60, 420]];
    // The region aligner stubbed: its own checks pass on every frame while its motion drifts off the wall.
    const drifting = (drift: () => number) =>
      ({
        levels: [{}, {}],
        pyramids: () => [],
        align: (): AlignResult => ({ H: translationH(drift(), 0), ncc: 0.95, nccs: [0.95], coverage: 0.9, visible: 1, sigma: 2, weights: [], cov: null, cells: { textured: 20, matched: 18, span: [1, 1], pinned: 1.1, pinned_px: 0.3 } }),
        expectedError: () => 0.2,
      }) as never;
    const run = (d: RegionDirection, from: number, to: number, setDrift: (px: number) => void): PlanarFrame[] => {
      const out: PlanarFrame[] = [];
      for (let f = from; f <= to; f++) {
        setDrift(3 * f);
        out.push(d.step(ref, f / 25).frame!);
      }
      return out;
    };

    it("is not ok once its marks are out of reach, after a frame they were over the limit; the result counts those frames", () => {
      let drift = 0;
      const d = new RegionDirection(drifting(() => drift), quad, 1, 50, (g) => g, null, sp, SURFACE_POINT_LIMIT_PX);
      const frames = run(d, 1, 24, (px) => (drift = px));
      // 3 to 42 px off: the marks say so.
      for (const fr of frames.slice(0, 14)) {
        expect(fr.ok).toBe(false);
        expect(fr.marks_px).toBeGreaterThan(SURFACE_POINT_LIMIT_PX);
        expect(fr.note).toMatch(/own marks \(\d+ of \d+ found\) sit/);
      }
      // 45 px off and more: none of them is found within the search. Those frames were ok, and written.
      const far = frames.slice(14);
      expect(far.length).toBeGreaterThan(5);
      for (const fr of far) {
        expect(fr.ok).toBe(false);
        expect(fr.marks_px).toBeNull();
        expect(fr.note).toMatch(/are not found on this one/);
      }
      const track: PlanarTrack = {
        version: 1,
        track_id: "t",
        comp_id: 1,
        comp_size: [W, H],
        fps: 25,
        ref_time: 0,
        model: "perspective",
        ref_points: quad,
        frames: [{ time: 0, ok: true, H: I, points: quad, confidence: quad.map(() => 1), rms_px: null, inliers: 4, ncc: 1, coverage: 1 }, ...frames],
        source: "region",
        created: "",
      };
      const sc = trackSummary(track).surface_check as Record<string, unknown>;
      expect(sc.marks_checked).toBe(frames.length);
      expect(sc.marks_unjudged).toBe(far.length);
      expect(sc.marks_unjudged_ok).toBe(0);
      expect(sc.note).toMatch(/marks_unjudged/);
      // A chunk continued from where this one stopped keeps it.
      const off = marksOffAtEnd(track, "forward", SURFACE_POINT_LIMIT_PX);
      expect(off).toBeGreaterThan(SURFACE_POINT_LIMIT_PX);
      expect(marksOffAtEnd(track, "backward", SURFACE_POINT_LIMIT_PX)).toBeNull();
      const d2 = new RegionDirection(drifting(() => drift), quad, 1, 50, (g) => g, null, sp, SURFACE_POINT_LIMIT_PX);
      d2.restore(translationH(drift, 0), translationH(drift - 3, 0), off);
      expect(run(d2, 25, 25, (px) => (drift = px))[0].ok).toBe(false);
    });

    it("a frame they could not judge on a right track is ok, and counted", () => {
      // Marks out of reach from the first frame on (nothing judged them over the limit before): the region's own checks decide.
      const d = new RegionDirection(drifting(() => 60), quad, 1, 50, (g) => g, null, sp, SURFACE_POINT_LIMIT_PX);
      const fr = d.step(ref, 0.04).frame!;
      expect(fr.ok).toBe(true);
      expect(fr.marks_px).toBeNull();
    });
  });
});
