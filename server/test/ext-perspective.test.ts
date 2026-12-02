/**
 * The perspective solve (fSpy's reading of a surface's corners, over a track's frames) and a key screen's corners from
 * its own outline.
 */
import { describe, expect, it } from "vitest";
import { aspectAtFocal, fitQuadToAspect, focalForAspect, rectVectors, solvePerspective } from "../src/tools/ext/perspective-math.js";
import type { Vec2 } from "../src/tools/ext/planar-math.js";
import { keyQuadFit } from "../src/tools/ext/screenrep.js";
import { keyStrength, sampleKey } from "../src/tools/ext/screen-track.js";

type V3 = [number, number, number];
const W = 1920;
const H = 1080;
const pp: Vec2 = [W / 2, H / 2];

/** A camera at distance d looking at the origin, turned by yaw and pitch (radians); focal f px. */
function project(points: V3[], f: number, yaw: number, pitch: number, d: number): Vec2[] {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  return points.map(([x, y, z]) => {
    // Rotate the plane (yaw about y, then pitch about x), move it d in front of the camera.
    const x1 = cy * x + sy * z;
    const z1 = -sy * x + cy * z;
    const y2 = cp * y - sp * z1;
    const z2 = sp * y + cp * z1 + d;
    return [pp[0] + (f * x1) / z2, pp[1] + (f * y2) / z2];
  });
}
/** A w x h rectangle centred on the origin in the z = 0 plane, corners UL, UR, LR, LL. */
const rect = (w: number, h: number): V3[] => [
  [-w / 2, -h / 2, 0],
  [w / 2, -h / 2, 0],
  [w / 2, h / 2, 0],
  [-w / 2, h / 2, 0],
];

describe("perspective-math", () => {
  it("reads one frame's aspect at a focal length, and the focal length from a known aspect", () => {
    const q = project(rect(1.6, 1), 1500, 0.4, 0.5, 4);
    const v = rectVectors(q)!;
    expect(aspectAtFocal(v, pp, 1500)).toBeCloseTo(1.6, 3);
    expect(focalForAspect(v, pp, 1.6, 300, 20000)!).toBeCloseTo(1500, -1);
  });

  it("finds the lens and the true aspect from frames whose view changes, and says the corners hold", () => {
    const frames = [0, 1, 2, 3, 4, 5, 6].map((k) => ({ time: k / 10, corners: project(rect(1.6, 1), 1500, -0.5 + 0.18 * k, 0.6 - 0.05 * k, 4) }));
    const s = solvePerspective(frames, pp, W)!;
    expect(s.focal_source).toBe("frames");
    expect(Math.abs(s.focal_px! / 1500 - 1)).toBeLessThan(0.05);
    expect(s.aspect).toBeCloseTo(1.6, 2);
    expect(s.consistent).toBe(true);
    expect(s.focal_mm_full_frame!).toBeCloseTo((1500 * 36) / W, -0.5);
  });

  it("says when the corners are no rectangle: their proportions drift as the view changes", () => {
    // One corner 20% of the width off the rectangle in its own plane: a quad, not the surface's corners.
    const bad: V3[] = rect(1.6, 1);
    bad[1] = [0.8 + 0.32, -0.5, 0];
    const frames = [0, 1, 2, 3, 4, 5, 6].map((k) => ({ time: k / 10, corners: project(bad, 1500, -0.6 + 0.2 * k, 0.1 + 0.08 * k, 4) }));
    const s = solvePerspective(frames, pp, W, 1.6)!;
    expect(s.consistent).toBe(false);
    expect(s.aspect_spread).toBeGreaterThan(0.03);
  });

  it("leaves the lens open for a level view of a surface turned one way only, and takes it from a known aspect", () => {
    const frames = [0, 1, 2].map((k) => ({ time: k, corners: project(rect(1.6, 1), 1800, 0, 0.7, 4 + k * 0.01) }));
    const open = solvePerspective(frames, pp, W)!;
    expect(open.focal_source).toBe("assumed");
    expect(open.focal_px).toBeNull();
    const known = solvePerspective(frames, pp, W, 1.6)!;
    expect(known.focal_source).toBe("known_aspect");
    expect(Math.abs(known.focal_px! / 1800 - 1)).toBeLessThan(0.03);
  });
});

describe("keyQuadFit", () => {
  /** A frame: a light table, a dark tablet with rounded corners, its green screen, a checker by one corner, a hand over the bottom edge, and green beyond. */
  const scene = (screen: Vec2[]) => {
    const w = 640;
    const h = 400;
    const data = new Uint8Array(w * h * 4);
    const inside = (q: Vec2[], x: number, y: number) => {
      let s = 0;
      for (let i = 0; i < 4; i++) {
        const a = q[i];
        const b = q[(i + 1) % 4];
        const c = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
        if (c < 0) s |= 1;
        else s |= 2;
      }
      return s !== 3;
    };
    const cx = screen.reduce((a, p) => a + p[0], 0) / 4;
    const cy = screen.reduce((a, p) => a + p[1], 0) / 4;
    const body = screen.map((p) => [cx + (p[0] - cx) * 1.08, cy + (p[1] - cy) * 1.12] as Vec2);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let c: [number, number, number] = x < 40 ? [60, 200, 50] : [205, 180, 140];
        if (inside(body, x + 0.5, y + 0.5)) c = [25, 25, 28];
        // The display's rounded corners: 6 px cut off each corner of the green.
        const nearCorner = screen.some((p) => Math.hypot(x + 0.5 - p[0], y + 0.5 - p[1]) < 6);
        if (inside(screen, x + 0.5, y + 0.5) && !nearCorner) c = [70, 215, 60];
        // A checker by the top-left corner, inside the screen.
        if (Math.hypot(x - (screen[0][0] + 40), y - (screen[0][1] + 30)) < 14) c = (x < screen[0][0] + 40) === (y < screen[0][1] + 30) ? [240, 240, 240] : [15, 15, 15];
        // A hand over part of the bottom edge.
        if (Math.hypot(x - 330, y - (screen[2][1] + 10)) < 38) c = [200, 150, 120];
        data.set([...c, 255], i);
      }
    }
    return { width: w, height: h, data };
  };
  const truth: Vec2[] = [
    [150.3, 92.6],
    [505.8, 80.2],
    [548.1, 318.4],
    [118.7, 330.9],
  ];

  it("finds a key screen's corners from its outline though the guesses are 30 px off, past a marker, a hand and the rounded corners", () => {
    const img = scene(truth);
    const guesses: Vec2[] = [
      [120, 95],
      [530, 95],
      [535, 330],
      [140, 325],
    ];
    const key = sampleKey(img, guesses)!;
    expect(key).not.toBeNull();
    const fit = keyQuadFit(keyStrength(img, key, [0, 0, img.width, img.height]), guesses)!;
    expect(fit.corners).not.toBeNull();
    // The tool counts pixel centres at whole numbers; the scene above puts them at +0.5.
    fit.corners!.forEach((c, k) => expect(Math.hypot(c[0] + 0.5 - truth[k][0], c[1] + 0.5 - truth[k][1])).toBeLessThan(0.6));
  });

  it("gives a screen whose bottom runs out of the frame its three sides, the bottom corners moved onto its sides", () => {
    // The same tablet 120 px lower: its bottom side is below the frame.
    const low = truth.map((p) => [p[0], p[1] + 120] as Vec2);
    const img = scene(low);
    const guesses: Vec2[] = [
      [130, 215],
      [520, 205],
      [560, 450],
      [110, 455],
    ];
    const key = sampleKey(img, guesses)!;
    const fit = keyQuadFit(keyStrength(img, key, [0, 0, img.width, img.height]), guesses)!;
    expect(fit.missing).toBe(2);
    // The top corners are the screen's own.
    [0, 1].forEach((k) => expect(Math.hypot(fit.corners![k][0] + 0.5 - low[k][0], fit.corners![k][1] + 0.5 - low[k][1])).toBeLessThan(0.8));
    // The bottom ones lie on the screen's right and left sides (within a pixel of the line through its true corners).
    const off = (p: Vec2, a: Vec2, b: Vec2) => Math.abs((b[0] - a[0]) * (p[1] + 0.5 - a[1]) - (b[1] - a[1]) * (p[0] + 0.5 - a[0])) / Math.hypot(b[0] - a[0], b[1] - a[1]);
    expect(off(fit.corners![2], low[1], low[2])).toBeLessThan(1);
    expect(off(fit.corners![3], low[0], low[3])).toBeLessThan(1);
  });
});

describe("fitQuadToAspect", () => {
  // A camera 35 degrees down at a wall, f 1300 px: a rectangle w x h on the wall, its UL at (-1.2, -0.3) and 6 away.
  const f = 1300;
  const c: [number, number] = [960, 540];
  const pitch = (35 * Math.PI) / 180;
  const project = (w: number, hgt: number) =>
    ([[0, 0], [w, 0], [w, hgt], [0, hgt]] as Array<[number, number]>).map(([x, y]) => {
      const X = -1.2 + x;
      const Y = -0.3 + y;
      const Z = 6;
      // The wall point in the camera's frame, the camera turned down about its x axis.
      const cy = Y * Math.cos(pitch) + Z * Math.sin(pitch);
      const cz = -Y * Math.sin(pitch) + Z * Math.cos(pitch);
      return [c[0] + (f * X) / cz, c[1] + (f * cy) / cz] as [number, number];
    });

  it("moves the bottom edge so the quad is a rectangle of the given aspect on its surface", () => {
    const want = project(3, 1);
    const drawn = project(3, 1.25);
    // A 2.4:1 rectangle seen so (3 wide, 1.25 high): 3 wide for 1 high it is not.
    expect(Math.abs(aspectAtFocal(rectVectors(drawn)!, c, f) - 2.4)).toBeLessThan(1e-6);
    const got = fitQuadToAspect(drawn, c, f, 3)!;
    got.forEach((p, k) => expect(Math.hypot(p[0] - want[k][0], p[1] - want[k][1]), `corner ${k}`).toBeLessThan(0.01));
    // The top edge is kept.
    expect(got[0]).toEqual(drawn[0]);
    expect(got[1]).toEqual(drawn[1]);
  });
});
