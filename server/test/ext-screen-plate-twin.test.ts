import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import type { Vec2 } from "../src/tools/ext/planar-math.js";
import { CORNER_OFF_PX, UNJUDGED_REASONS, cornerFrameAt, cornersPictureCheck, assessCorners, drawGivenCornersProof, mainReason, quadSideEdges, sideEdgeBand, snapCornerFrameWhy } from "../src/tools/ext/screenrep.js";
import { toGray } from "../src/tools/ext/track.js";

/**
 * A twin of the smoke test's "PC" plate (qa/smoke-mcp.mjs): a 480 x 270 shot, a strongly textured grey cloud (six octaves of
 * noise, contrast 2.6), a dark 160 x 90 panel with four light squares inside it near its corners, and light and dark squares
 * outside it. `g` is the comp's size over 480 x 270 and `scale` the picture's over the comp's: a half-size snapshot is 0.5, and
 * the picture is then the comp's with 2 x 2 pixels averaged, as a half-size render is. Corners are in comp pixels.
 */
function hash(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (((h ^ (h >>> 16)) >>> 0) / 4294967296) * 2 - 1;
}
function valueNoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy, seed);
  const b = hash(ix + 1, iy, seed);
  const c = hash(ix, iy + 1, seed);
  const d = hash(ix + 1, iy + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}
/** Grey of the cloud at a plate pixel (plate px, 0..255): 6 octaves, contrast 1.9. */
const NOISE = { ratio: 1.667, infl: 0.7, contrast: 2.6, base: 30, octaves: 6 };
function cloud(x: number, y: number): number {
  let v = 0;
  let amp = 1;
  let norm = 0;
  let f = 1 / NOISE.base;
  for (let o = 0; o < NOISE.octaves; o++) {
    v += amp * valueNoise(x * f, y * f, o + 3);
    norm += amp;
    amp *= NOISE.infl;
    f *= NOISE.ratio;
  }
  return Math.min(255, Math.max(0, 128 + (v / norm) * 128 * NOISE.contrast));
}

const MARKS: Vec2[] = [[60, 50], [200, 60], [420, 70], [560, 60], [80, 180], [150, 300], [300, 320], [470, 300], [560, 190], [580, 300], [100, 110], [500, 120]];
const DOTS: Vec2[] = [[270, 158], [370, 158], [270, 202], [370, 202]];

export function plateTwin(g: number, scale: number, seed = 0): { png: PNG; corners: Vec2[] } {
  // g: the comp's size over 480 x 270; scale: the picture's size over the comp's (a half-size snapshot is 0.5).
  const cw = Math.round(480 * g);
  const ch = Math.round(270 * g);
  const inRect = (x: number, y: number, cx: number, cy: number, sz: number) => Math.abs(x - cx) <= sz / 2 && Math.abs(y - cy) <= sz / 2;
  const full = new Float64Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const px = (x + 0.5) / g; // comp px of the 480 x 270 design
      const py = (y + 0.5) / g;
      let v = cloud(px + 80 + seed * 37, py + 45 + seed * 11);
      for (let i = 0; i < MARKS.length; i++) if (inRect(px, py, MARKS[i][0] - 80, MARKS[i][1] - 45, 28)) v = i % 2 === 0 ? 255 : 13;
      if (Math.abs(px - 240) <= 80 && Math.abs(py - 135) <= 45) {
        v = 8;
        for (const d of DOTS) if (inRect(px, py, d[0] - 80, d[1] - 45, 14)) v = 238;
      }
      full[y * cw + x] = v;
    }
  }
  const f = Math.round(1 / scale);
  const iw = Math.round(cw * scale);
  const ih = Math.round(ch * scale);
  const png = new PNG({ width: iw, height: ih });
  for (let y = 0; y < ih; y++) {
    for (let x = 0; x < iw; x++) {
      let sum = 0;
      for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) sum += full[(y * f + dy) * cw + (x * f + dx)];
      const v = Math.round(sum / (f * f));
      png.data.set([v, v, v, 255], (y * iw + x) * 4);
    }
  }
  const corners: Vec2[] = [[160 * g, 90 * g], [320 * g, 90 * g], [320 * g, 180 * g], [160 * g, 180 * g]];
  return { png, corners };
}

const shift = (q: Vec2[], dx: number, dy: number): Vec2[] => q.map((p) => [p[0] + dx, p[1] + dy] as Vec2);



const CONFIGS: Array<[number, number, string]> = [
  [1, 1, "480 x 270 comp, full size"],
  [1, 0.5, "480 x 270 comp, half-size snapshot"],
  [2, 0.5, "960 x 540 comp, half-size snapshot"],
];
const SEEDS = [0, 1, 2];

describe("the PC plate's twin: the corner check judges the right corners and refuses corners 12 px off", () => {
  for (const [g, scale, label] of CONFIGS) {
    it(`${label}: the right corners are judged and within ${CORNER_OFF_PX} px`, () => {
      for (const seed of SEEDS) {
        const { png, corners } = plateTwin(g, scale, seed);
        const got = cornerFrameAt(png as never, corners, scale, 0, true);
        expect(got.entry, `seed ${seed}`).not.toBeNull();
        expect(got.entry!.max_px, `seed ${seed}`).toBeLessThanOrEqual(CORNER_OFF_PX);
      }
    });

    it(`${label}: corners 12 px off (in comp pixels, any direction) are judged and measured as off`, () => {
      for (const seed of SEEDS) {
        const { png, corners } = plateTwin(g, scale, seed);
        for (const [dx, dy] of [[12, 12], [-12, 12], [12, 0], [0, -12], [9, 8]]) {
          const got = cornerFrameAt(png as never, shift(corners, dx * g, dy * g), scale, 0, true);
          const d = Math.hypot(dx, dy);
          expect(got.entry, `seed ${seed} offset ${dx},${dy}`).not.toBeNull();
          expect(got.entry!.max_px, `seed ${seed} offset ${dx},${dy}`).toBeGreaterThan(CORNER_OFF_PX);
          expect(Math.abs(got.entry!.max_px - d * g), `seed ${seed} offset ${dx},${dy}`).toBeLessThan(4 * g);
        }
      }
    });
  }

  it("a strong edge beside weaker texture ridges is taken for the side's edge, however near the weak ridge lies", () => {
    // The right and left sides 20 px (comp) off: the narrow band holds only a faint ridge of the texture. The check must
    // not call that the side's edge and pass the quad.
    for (const seed of SEEDS) {
      const { png, corners } = plateTwin(1, 1, seed);
      const got = cornerFrameAt(png as never, shift(corners, 20, 0), 1, 0, true);
      if (got.entry) expect(got.entry.max_px).toBeGreaterThan(CORNER_OFF_PX);
    }
  });

  it("the wide band finds the edges the narrow one cannot reach", () => {
    const { png, corners } = plateTwin(1, 0.5, 0);
    const q = shift(corners, 12, 12);
    const qi = q.map((p) => [p[0] * 0.5 - 0.5, p[1] * 0.5 - 0.5] as Vec2);
    const narrow = quadSideEdges(toGray(png), qi, sideEdgeBand(qi, 0.5));
    const wide = quadSideEdges(toGray(png), qi, sideEdgeBand(qi, 0.5, true));
    expect(narrow.judged).toBe(false);
    expect(wide.sides.every((x) => x.status === "off")).toBe(true);
  });

  it("the edge snap alone (the old fallback) could not judge the 12 px offset: a second strong edge competes", () => {
    // The cause of the unjudged frame: within the snap's search (32 px) the light squares inside the panel and ridges of the
    // texture are second strong edges on over 30% of the scan lines.
    const { png, corners } = plateTwin(1, 0.5, 0);
    const why = snapCornerFrameWhy(toGray(png), shift(corners, 12, 12), 0.5, 0);
    expect(why.entry).toBeNull();
    expect(why.reason).toBe("competing_edge");
    expect(why.detail.some((d) => (d.competing_share ?? 0) > 0.3)).toBe(true);
  });
});

describe("a frame left unjudged says why", () => {
  const flat = (w: number, h: number, f: (x: number, y: number) => number) => {
    const png = new PNG({ width: w, height: h });
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) png.data.set([f(x, y), f(x, y), f(x, y), 255], (y * w + x) * 4);
    return png;
  };
  const quad: Vec2[] = [[120, 70], [360, 70], [360, 210], [120, 210]];

  it("a plain wall is unjudged for a faint edge, with a detail for each corner", () => {
    let seed = 5;
    const wall = flat(480, 270, () => {
      seed = (seed * 16807) % 2147483647;
      return 118 + Math.round((seed / 2147483647 - 0.5) * 4);
    });
    const got = cornerFrameAt(wall as never, quad, 1, 0, true);
    expect(got.entry).toBeNull();
    expect(got.reason).toBe("faint_edge");
    expect(got.detail).toHaveLength(4);
    expect(got.detail![0]).toMatchObject({ corner: "UL", reason: "faint_edge" });
  });

  it("rows of windows stay unjudged, with a reason", () => {
    const facade = flat(480, 270, (x, y) => (y % 14 < 6 && x % 20 < 14 ? 60 : 170));
    const got = cornerFrameAt(facade as never, [[120, 73], [360, 73], [360, 213], [120, 213]], 1, 0, true);
    expect(got.entry).toBeNull();
    expect(UNJUDGED_REASONS).toContain(got.reason);
  });

  it("mainReason names the reason most corners share", () => {
    expect(mainReason(["faint_edge", "faint_edge", "short_edge", null])).toBe("faint_edge");
    expect(mainReason([null, null, null, null])).toBeNull();
    expect(UNJUDGED_REASONS).toEqual(["no_intersection", "faint_edge", "short_edge", "competing_edge", "not_convex", "corner_outside_comp", "not_rendered"]);
  });

  it("the corner check carries the counts per reason and the reference frame's detail, and its sentence names the main one", () => {
    const a = assessCorners({ frames: [], unjudged: 6, unrendered: 0 });
    expect(a.verdict).toBe("not_verified");
    const detail = [{ corner: "UL" as const, reason: "competing_edge" as const, sides: ["off", "off"] as [string, string], snap_method: "edge_intersection" as const, edge_strength: 40, line_share: 0.8, competing_share: 0.4 }];
    const c = cornersPictureCheck(a, { accepted: false, outside: 0, reasons: { competing_edge: 5, faint_edge: 1 }, refDetail: detail });
    expect(c.verdict).toBe("not_verified");
    expect(c.unjudged_reasons).toEqual({ competing_edge: 5, faint_edge: 1 });
    expect(c.reference_detail).toEqual(detail);
    expect(c.summary).toMatch(/6 of 6 checked frames could not be judged, mostly because a second strong edge runs beside the screen's edge/);
  });
});

describe("the corners proof of ae_screen_replace", () => {
  it("draws the given corners red and the measured ones cyan on the frame", () => {
    const { png, corners } = plateTwin(1, 1, 0);
    const out = drawGivenCornersProof(png as never, [480, 270], { given: shift(corners, 12, 12), measured: corners, givenLabel: "given", measuredLabel: "measured", maxSize: 1000 });
    const px = (x: number, y: number) => Array.from(out.data.subarray((y * out.width + x) * 4, (y * out.width + x) * 4 + 3));
    expect(px(172, 102)).toEqual([255, 60, 60]);
    expect(px(160, 90)).toEqual([0, 220, 255]);
  });
});
