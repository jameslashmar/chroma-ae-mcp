import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runDraftScope } from "../src/draft-hide.js";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { applyH, identityH, layerMatrix, mulH, type Mat3, type PlanarFrame, type PlanarTrack, type Vec2 } from "../src/tools/ext/planar-math.js";
import { saveTrack } from "../src/tools/ext/planar.js";
import { runPatchCheck } from "../src/tools/ext/patchcheck.js";
import { takeImages } from "../src/proof-image.js";
import {
  AeScreenCornersSchema,
  AeScreenReplaceSchema,
  buildInsertKeys,
  cornerExcursions,
  cornerPeak,
  drawBeforeAfterSheet,
  estimateAspect,
  fitLine,
  insertCompSize,
  intersectLines,
  lumaQuantiles,
  nearestCommonRatio,
  pickSheetFrames,
  planLevels,
  whiteShare, isKeyHue,
  WHITE_SHARE_MIN,
  planSampleTimes,
  quadEdgeSigma,
  quadSideEdges,
  sideEdgeBand,
  quadMetrics,
  replaceMismatches,
  scaleQuad,
  expandQuad,
  scanSide,
  shapeMaskOf,
  extrapolateExits,
  screenrepTools,
  snapQuad,
  sobel,
  suggestPoints,
  insertCoverageCheck,
  insertCoverageSpan,
  type ReplacePlan,
} from "../src/tools/ext/screenrep.js";
import { toGray } from "../src/tools/ext/track.js";
import { aspectAtFocal, rectVectors } from "../src/tools/ext/perspective-math.js";
import { AeTrackEdgesSchema, correctQuad, holdToMeasured, shiftOntoSide, shownShare, smoothCorrections, trackEdgesTools } from "../src/tools/ext/track-edges.js";
import { loadTrack } from "../src/tools/ext/planar.js";
import { screendraftTools } from "../src/tools/ext/screendraft.js";
import { quadLines } from "../src/tools/ext/vanish.js";
import { polygonArea } from "../src/tools/ext/region-math.js";
import { FakeGroup, FakeLayer, FakeProject, FakeProperty, GUARD, loadHost, PropertyValueType, type FakeComp } from "./support/fake-ae.js";

// The patch check of the insert runs after the write: here it is a fake that passes (the tests of the picture set their own).
vi.mock("../src/tools/ext/patchcheck.js", async () => {
  const orig = await vi.importActual<typeof import("../src/tools/ext/patchcheck.js")>("/src/tools/ext/patchcheck.ts");
  return { ...orig, runPatchCheck: vi.fn() };
});
const passingPatch = (over: Record<string, unknown> = {}) => ({
  ok: true,
  verdict: "ok",
  checks: [{ check: "slip", verdict: "ok", summary: "The insert does not slide on the plate." }],
  sampled: { frames_sampled: 20, frames_measured: 20, range: [0, 0.5] },
  contact_sheet: { path: "" },
  ...over,
});
beforeEach(() => {
  vi.mocked(runPatchCheck).mockReset();
  vi.mocked(runPatchCheck).mockImplementation(async () => passingPatch());
});

// The track store and the frame folder live under the data dir: keep them out of the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-screenrep-"));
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

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A tool call as the server runs it: inside the screen draft's per-call scope, its notes merged into the result. */
async function inCall(ctx: ToolContext, name: string, fn: () => Promise<unknown>, writes = true): Promise<any> {
  const r = await runDraftScope(ctx, name, fn, { writes });
  const w = r.warnings;
  if (w.length && r.value && typeof r.value === "object") (r.value as { warnings?: unknown[] }).warnings = [...(((r.value as { warnings?: unknown[] }).warnings) ?? []), ...w];
  const o = r.value as { notes?: string[] } | null;
  if (r.notes.length && o && typeof o === "object") o.notes = [...(o.notes ?? []), ...r.notes];
  return r.value;
}
const tool = (name: string) => [...screenrepTools, ...trackEdgesTools, ...screendraftTools].find((t) => t.name === name)!;
const expectArg = { project_path: "<unsaved>" };
/** What the user said, for the flags that only they can give. */
const ACCEPT = "yes, use the corners as they are";
type Out = Record<string, any>;
const dist = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// ---------- synthetic pictures ----------

/** Standard normal CDF (Abramowitz and Stegun 7.1.26). */
function phi(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/** Signed distance to a convex quad (positive inside), exact near the edges, a lower bound far away. */
function quadDistance(q: Vec2[], x: number, y: number): number {
  const area = q.reduce((s, p, i) => s + (p[0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * p[1]), 0);
  const sgn = area > 0 ? 1 : -1;
  let d = Infinity;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    d = Math.min(d, (sgn * ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]))) / len);
  }
  return d;
}

interface SceneOpts {
  /** Edge softness (Gaussian sigma, px) of the outer edge. */
  sigma?: number;
  outside?: number;
  inside?: (x: number, y: number) => number;
  /** A second, inner edge this many px inside the first, whose inside is `innerValue`. */
  inner?: { inset: number; value: number };
  roundedCorners?: number;
}

function scene(w: number, h: number, quad: Vec2[], o: SceneOpts = {}): PNG {
  const png = new PNG({ width: w, height: h });
  const sigma = Math.max(0.05, o.sigma ?? 0.4);
  const out = o.outside ?? 40;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let d = quadDistance(quad, x + 0.5, y + 0.5);
      // A rounded corner takes a bite out of the quad's corner region only.
      if (o.roundedCorners) {
        for (const c of quad) {
          const dc = Math.hypot(c[0] - (x + 0.5), c[1] - (y + 0.5));
          if (dc < o.roundedCorners * 1.5 && d > -2) d = Math.min(d, dc - o.roundedCorners * 0.3);
        }
      }
      const inner = o.inner ? o.inner.value : (o.inside ? o.inside(x, y) : 120);
      const innerBase = o.inside ? o.inside(x, y) : 120;
      let v = out + (innerBase - out) * phi(d / sigma);
      if (o.inner) {
        const e = d - o.inner.inset;
        v = v + (inner - innerBase) * phi(e / sigma);
        // the inner edge must not light up outside the quad
        if (d < 0) v = out + (innerBase - out) * phi(d / sigma);
      }
      const i = (y * w + x) * 4;
      png.data[i] = png.data[i + 1] = png.data[i + 2] = Math.max(0, Math.min(255, Math.round(v)));
      png.data[i + 3] = 255;
    }
  }
  return png;
}

const W = 320;
const H = 200;
// A screen seen from a slight angle (UL, UR, LR, LL).
const SCREEN: Vec2[] = [
  [80, 50],
  [240, 56],
  [236, 150],
  [84, 146],
];
/** Content with some texture, so the pattern test has something to read. */
const content = (x: number, y: number): number => 90 + 60 * Math.sin(x * 0.21) * Math.cos(y * 0.17) + 20 * Math.sin(x * 0.07 + y * 0.11);

// ---------- pure: edges and corners ----------

describe("edge scan, line fit and snapping", () => {
  const png = scene(W, H, SCREEN, { sigma: 0.6 });
  const gray = toGray(png);

  it("finds the edge along a side, within a pixel, preferring the outer one", () => {
    const gr = sobel(gray);
    // The top side: UL -> UR, outward is up (negative y); guessed 3 px too low.
    const a: Vec2 = [80, 53];
    const b: Vec2 = [240, 59];
    const scan = scanSide(gr, a, b, [0.0, -1], { searchPx: 10, prefer: "outer" });
    expect(scan.found).toBeGreaterThan(scan.expected * 0.8);
    const line = fitLine(scan.points)!;
    expect(line).not.toBeNull();
    expect(line.inliers).toBeGreaterThan(scan.found * 0.9);
    expect(line.rms).toBeLessThan(0.3);
    // The true top edge passes (80, 50) and (240, 56); pixel-index coordinates are edge coordinates minus 0.5.
    const at = (x: number) => 50 + (6 * (x - 80)) / 160 - 0.5;
    const yAtX160 = line.c[1] + ((160 - line.c[0]) / line.dir[0]) * line.dir[1];
    expect(Math.abs(yAtX160 - at(160))).toBeLessThan(0.7);
  });

  it("fits a line through outliers", () => {
    const pts: Vec2[] = [];
    for (let i = 0; i < 40; i++) pts.push([i * 3, 10 + i * 0.5]);
    pts[5] = [15, 40];
    pts[17] = [51, -20];
    pts[30] = [90, 70];
    const line = fitLine(pts)!;
    expect(line.inliers).toBe(37);
    expect(line.rms).toBeLessThan(1e-6);
    expect(Math.abs(line.dir[1] / line.dir[0] - 1 / 6)).toBeLessThan(1e-9);
    expect(fitLine(pts.slice(0, 5))).toBeNull();
  });

  it("intersects lines, and refuses near-parallel ones", () => {
    const h = { c: [0, 5] as Vec2, dir: [1, 0] as Vec2, inliers: 10, total: 10, rms: 0 };
    const v = { c: [7, 0] as Vec2, dir: [0, 1] as Vec2, inliers: 10, total: 10, rms: 0 };
    expect(intersectLines(h, v)).toEqual([7, 5]);
    const flat = { c: [0, 6] as Vec2, dir: [Math.cos(0.1), Math.sin(0.1)] as Vec2, inliers: 10, total: 10, rms: 0 };
    expect(intersectLines(h, flat)).toBeNull();
  });

  it("snaps corner guesses a few pixels off to the real corners", () => {
    const guesses: Vec2[] = [
      [84, 46],
      [236, 60],
      [240, 146],
      [80, 150],
    ];
    const guessImg = guesses.map((p) => [p[0] - 0.5, p[1] - 0.5] as Vec2);
    const { corners } = snapQuad(gray, guessImg, { searchPx: 12, prefer: "outer", patchSize: 15 });
    corners.forEach((c, i) => {
      expect(c.method).toBe("edge_intersection");
      // Edge coordinates are the true corner: index coordinates + 0.5.
      expect(dist([c.snapped[0] + 0.5, c.snapped[1] + 0.5], SCREEN[i])).toBeLessThan(0.8);
      expect(c.confidence).toBeGreaterThan(0.6);
      expect(c.shift_px).toBeGreaterThan(2);
    });
  });

  it("snaps on rounded bezels, where the corner itself is not a feature", () => {
    const rounded = scene(W, H, SCREEN, { sigma: 0.6, roundedCorners: 14 });
    const g = toGray(rounded);
    const guessImg = SCREEN.map((p, i) => [p[0] - 0.5 + (i % 2 ? -4 : 4), p[1] - 0.5 + (i < 2 ? 3 : -3)] as Vec2);
    const { corners } = snapQuad(g, guessImg, { searchPx: 12, prefer: "outer", patchSize: 15 });
    corners.forEach((c, i) => {
      expect(c.method).toBe("edge_intersection");
      expect(dist([c.snapped[0] + 0.5, c.snapped[1] + 0.5], SCREEN[i])).toBeLessThan(1.2);
    });
  });

  it("takes the outer of two competing edges, the inner one on request, and lowers the confidence", () => {
    const two = scene(W, H, SCREEN, { sigma: 0.6, inner: { inset: 7, value: 200 } });
    const g = toGray(two);
    const guessImg = SCREEN.map((p) => [p[0] - 0.5, p[1] - 0.5] as Vec2);
    const outer = snapQuad(g, guessImg, { searchPx: 14, prefer: "outer", patchSize: 15 });
    const inner = snapQuad(g, guessImg, { searchPx: 14, prefer: "inner", patchSize: 15 });
    expect(dist([outer.corners[0].snapped[0] + 0.5, outer.corners[0].snapped[1] + 0.5], SCREEN[0])).toBeLessThan(1.2);
    expect(dist(inner.corners[0].snapped, outer.corners[0].snapped)).toBeGreaterThan(4);
    expect(outer.corners[0].competing_share).toBeGreaterThan(0.5);
    const clean = snapQuad(gray, guessImg, { searchPx: 14, prefer: "outer", patchSize: 15 });
    expect(outer.corners[0].confidence).toBeLessThan(clean.corners[0].confidence);
  });

  it("falls back to the corner response, and leaves a flat area unchanged", () => {
    // A bright block with a corner but a side too short for a line.
    const png2 = new PNG({ width: 100, height: 100 });
    for (let i = 0; i < 100 * 100; i++) png2.data.set([30, 30, 30, 255], i * 4);
    for (let y = 40; y < 100; y++) for (let x = 40; x < 100; x++) png2.data.set([200, 200, 200, 255], (y * 100 + x) * 4);
    const gr = sobel(toGray(png2));
    const peak = cornerPeak(gr, 44, 44, 8)!;
    expect(dist([peak.x, peak.y], [39.5, 39.5])).toBeLessThan(2.5);
    const flat = new PNG({ width: 60, height: 60 });
    for (let i = 0; i < 3600; i++) flat.data.set([90, 90, 90, 255], i * 4);
    expect(cornerPeak(sobel(toGray(flat)), 30, 30, 10)).toBeNull();
    const out = snapQuad(toGray(flat), [[10, 10], [50, 10], [50, 50], [10, 50]], { searchPx: 6, prefer: "outer", patchSize: 9 });
    out.corners.forEach((c) => {
      expect(c.method).toBe("unchanged");
      expect(c.shift_px).toBe(0);
      expect(c.confidence).toBeLessThan(0.2);
      expect(c.trackable).toBe(false);
    });
  });

  it("reports trackability from the template contrast", () => {
    const textured = scene(W, H, SCREEN, { sigma: 0.6, inside: content });
    const flat = scene(W, H, SCREEN, { sigma: 0.6 });
    const guessImg = SCREEN.map((p) => [p[0] - 0.5, p[1] - 0.5] as Vec2);
    const t = snapQuad(toGray(textured), guessImg, { searchPx: 8, prefer: "outer", patchSize: 21 });
    expect(t.corners.every((c) => c.trackable && (c.template_std ?? 0) >= 3)).toBe(true);
    // A patch fully in a flat area (inside the screen) is not trackable: shrink the quad's corners inward.
    const f = snapQuad(toGray(flat), SCREEN.map((p) => [p[0] - 0.5 + (p[0] < 160 ? 40 : -40), p[1] - 0.5 + (p[1] < 100 ? 25 : -25)] as Vec2), { searchPx: 4, prefer: "outer", patchSize: 9 });
    expect(f.corners.every((c) => c.method === "unchanged" || c.method === "corner_response")).toBe(true);
  });
});

// ---------- pure: a surface's own straight edges ----------

describe("a surface's own straight edges (quadSideEdges)", () => {
  // A plate or a lit screen half again as large as SCREEN, in a 480 x 300 frame.
  const W2 = 480;
  const H2 = 300;
  const BIG = SCREEN.map((p) => [p[0] * 1.5, p[1] * 1.5] as Vec2);
  const img = (q: Vec2[]) => q.map((p) => [p[0] - 0.5, p[1] - 0.5] as Vec2);
  const check = (png: PNG, pins: Vec2[]) => {
    const q = img(pins);
    return quadSideEdges(toGray(png), q, sideEdgeBand(q));
  };
  /** The quad whose sides are each moved `by` px inward (a frame's inner edge). */
  const inset = (q: Vec2[], by: number): Vec2[] => {
    const cx = q.reduce((a, p) => a + p[0], 0) / 4;
    const cy = q.reduce((a, p) => a + p[1], 0) / 4;
    const lines = q.map((a, i) => {
      const b = q[(i + 1) % 4];
      const len = dist(a, b);
      let n: Vec2 = [(b[1] - a[1]) / len, -(b[0] - a[0]) / len];
      if (((a[0] + b[0]) / 2 - cx) * n[0] + ((a[1] + b[1]) / 2 - cy) * n[1] > 0) n = [-n[0], -n[1]];
      return { c: [(a[0] + b[0]) / 2 + n[0] * by, (a[1] + b[1]) / 2 + n[1] * by] as Vec2, dir: [(b[0] - a[0]) / len, (b[1] - a[1]) / len] as Vec2, inliers: 0, total: 0, rms: 0 };
    });
    return q.map((_, k) => intersectLines(lines[(k + 3) % 4], lines[k])!);
  };

  it("finds the pins on the surface's edges, and measures a corner off them and where it should be", () => {
    const plate = scene(W2, H2, BIG, { sigma: 0.8, outside: 40, inside: () => 190 });
    const on = check(plate, BIG);
    expect(on.judged).toBe(true);
    expect(on.sides.every((s) => s.status === "on_edge")).toBe(true);
    on.corners.forEach((c) => expect(c.off_px!).toBeLessThan(1));
    // UR pulled 8 px in along both axes (as an eyeballed corner can be): the top and right sides miss their edges.
    const off = BIG.map((p, k) => (k === 1 ? ([p[0] - 6, p[1] + 5] as Vec2) : p));
    const r = check(plate, off);
    expect(r.judged).toBe(true);
    expect(r.sides[0].status).toBe("off");
    expect(r.sides[1].status).toBe("off");
    expect(Math.abs(r.corners[1].off_px! - Math.hypot(6, 5))).toBeLessThan(1);
    // Where the plate's own top and right edges meet: its true corner.
    expect(dist(r.corners[1].at!, img(BIG)[1])).toBeLessThan(1);
    [0, 2, 3].forEach((k) => expect(r.corners[k].off_px!).toBeLessThan(1.5));
  });

  it("takes either edge of a frame the pins lie on, and judges nothing between two", () => {
    // A picture in a frame: the frame's outer edge and the picture's 7 px inside it, as clear as each other.
    const framed = scene(W2, H2, BIG, { sigma: 0.8, outside: 40, inside: () => 120, inner: { inset: 7, value: 210 } });
    for (const pins of [BIG, inset(BIG, 7)]) {
      const r = check(framed, pins);
      expect(r.sides.every((s) => s.status === "on_edge")).toBe(true);
      r.corners.forEach((c) => expect(c.off_px!).toBeLessThan(1.5));
    }
    // Halfway between them: which edge was meant cannot be told.
    const mid = check(framed, inset(BIG, 3.5));
    expect(mid.sides.every((s) => s.status === "none" && s.reason === "rival")).toBe(true);
    expect(mid.judged).toBe(false);
  });

  it("judges nothing on a region drawn on a wall or a facade, and minds no hand over a third of a side", () => {
    // A plain wall, a little noise: no edge of its own.
    let seed = 7;
    const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 6;
    const wall = scene(W2, H2, BIG, { outside: 120, inside: () => 120 + noise() });
    for (let i = 0; i < wall.data.length; i += 4) wall.data[i] = wall.data[i + 1] = wall.data[i + 2] = 118 + Math.round(noise());
    const w = check(wall, BIG);
    expect(w.judged).toBe(false);
    expect(w.sides.every((s) => s.status === "none")).toBe(true);
    // A facade: rows of windows every 14 px (dark 6 px bands), columns every 20 px; the pins fall between the rows.
    const facade = new PNG({ width: W2, height: H2 });
    for (let y = 0; y < H2; y++) {
      for (let x = 0; x < W2; x++) {
        const v = y % 14 < 6 && x % 20 < 14 ? 60 : 170;
        facade.data.set([v, v, v, 255], (y * W2 + x) * 4);
      }
    }
    const fq: Vec2[] = [[120, 73], [360, 73], [360, 213], [120, 213]];
    const fr = check(facade, fq);
    expect(fr.judged).toBe(false);
    // A hand over a third of the plate's top side: the side still lies on its edge.
    const plate = scene(W2, H2, BIG, { sigma: 0.8, outside: 40, inside: () => 190 });
    for (let y = 40; y < 110; y++) for (let x = 140; x < 205; x++) plate.data.set([95, 70, 60, 255], (y * W2 + x) * 4);
    const hand = check(plate, BIG);
    expect(hand.sides[0].status).toBe("on_edge");
    expect(hand.judged).toBe(true);
    hand.corners.forEach((c) => expect(c.off_px!).toBeLessThan(1.5));
    // A side mostly out of the frame is not judged.
    const out = check(scene(W2, H2, BIG, { sigma: 0.8, outside: 40, inside: () => 190 }), BIG.map((p) => [p[0], p[1] - 100] as Vec2));
    expect(out.sides[0].status).toBe("none");
    expect(out.sides[0].reason).toBe("outside");
  });
});

// ---------- pure: a surface's own lines ----------

/** A facade seen from above: rows of windows every 28 px and columns every 40 px on the plane, the columns leaning in toward the bottom. */
const FACADE_H: Mat3 = [1, 0.0, 0, 0, 1, 0, 0, 0.0016, 1];
function facade(w: number, h: number, Hm: Mat3 = FACADE_H): PNG {
  const inv = (() => {
    const [a, b, c, d, e, f, g, i, j] = Hm;
    const A = e * j - f * i;
    const B = -(d * j - f * g);
    const C = d * i - e * g;
    const det = a * A + b * B + c * C;
    return [A / det, -(b * j - c * i) / det, (b * f - c * e) / det, B / det, (a * j - c * g) / det, -(a * f - c * d) / det, C / det, -(a * i - b * g) / det, (a * e - b * d) / det];
  })();
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (const [sx, sy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
        // Plane coordinates about the image's centre, so the columns lean in toward the bottom on both sides.
        const X = x + sx - w / 2;
        const Y = y + sy;
        const ww = inv[6] * X + inv[7] * Y + inv[8];
        const u = (inv[0] * X + inv[1] * Y + inv[2]) / ww + 1000;
        const vv = (inv[3] * X + inv[4] * Y + inv[5]) / ww;
        v += (((u % 40) + 40) % 40 < 26 && ((vv % 28) + 28) % 28 < 22 ? 60 : 175) / 4;
      }
      png.data.set([v, v, v, 255], (y * w + x) * 4);
    }
  }
  return png;
}

describe("a surface's own lines (quadLines)", () => {
  it("turns a quad drawn square on the screen to the facade's columns and floors", () => {
    const W3 = 480;
    const H3 = 300;
    const img = facade(W3, H3);
    // A rectangle on the screen, right of the middle: the columns there lean left toward the bottom.
    const quad: Vec2[] = [[260, 80], [420, 80], [420, 220], [260, 220]];
    const r = quadLines(toGray(img), quad);
    expect(r.across).not.toBeNull();
    expect(r.down).not.toBeNull();
    // The columns meet at (240, 625): x = u / (1 + 0.0016 v) and y = v / (1 + 0.0016 v) go to 0 and 625 as v grows.
    // The right side, kept through its middle (420, 150), should run toward it.
    const al = r.aligned!;
    const want = (Math.atan2(240 - 420, 625 - 150) * 180) / Math.PI;
    const got = (Math.atan2(al[2][0] - al[1][0], al[2][1] - al[1][1]) * 180) / Math.PI;
    // Within 0.75 degrees (0.5 measured): 1 px at the ends of this 140 px side.
    expect(Math.abs(got - want)).toBeLessThan(0.75);
    expect(Math.abs(want)).toBeGreaterThan(5);
    // The floors are level on the screen (the camera tilted only): the top and bottom stay.
    expect(r.turn_deg![0]).toBeLessThan(0.5);
    expect(r.turn_deg![2]).toBeLessThan(0.5);
    // Already aligned: nothing turns.
    const again = quadLines(toGray(img), al);
    again.turn_deg!.forEach((d) => expect(d).toBeLessThan(0.5));
    // A plain wall has no lines to read.
    const wall = scene(W3, H3, quad, { outside: 120, inside: () => 120 });
    expect(quadLines(toGray(wall), quad).aligned).toBeNull();
  });
});

// ---------- pure: aspect ratio ----------

describe("estimateAspect", () => {
  /** Project a w x h rectangle seen by a pinhole camera of focal f at an angle. */
  function project(w: number, h: number, f: number, yaw: number, pitch: number, size: Vec2): Vec2[] {
    const world: Array<[number, number, number]> = [
      [-w / 2, -h / 2, 0],
      [w / 2, -h / 2, 0],
      [w / 2, h / 2, 0],
      [-w / 2, h / 2, 0],
    ];
    return world.map(([x, y, z]) => {
      const x1 = Math.cos(yaw) * x + Math.sin(yaw) * z;
      const z1 = -Math.sin(yaw) * x + Math.cos(yaw) * z;
      const y2 = Math.cos(pitch) * y - Math.sin(pitch) * z1;
      const z2 = Math.sin(pitch) * y + Math.cos(pitch) * z1 + 2400;
      return [(f * x1) / z2 + size[0] / 2, (f * y2) / z2 + size[1] / 2] as Vec2;
    });
  }

  it("recovers the true aspect and the focal length from a view in perspective", () => {
    for (const [w, h, yaw, pitch] of [
      [1600, 900, 0.5, 0.2],
      [1000, 1000, -0.4, 0.3],
      [900, 1600, 0.35, -0.25],
      [2390, 1000, 0.6, 0.1],
    ] as Array<[number, number, number, number]>) {
      const quad = project(w, h, 1000, yaw, pitch, [1000, 600]);
      const est = estimateAspect(quad, [500, 300]);
      expect(est.method).toBe("perspective");
      expect(Math.abs(est.aspect / (w / h) - 1)).toBeLessThan(0.01);
      expect(Math.abs((est.focal_px as number) / 1000 - 1)).toBeLessThan(0.02);
      expect(est.range[0]).toBeLessThanOrEqual(est.aspect + 1e-9);
      expect(est.range[1]).toBeGreaterThanOrEqual(est.aspect - 1e-9);
    }
  });

  it("falls back to the edge lengths without perspective, and finds the familiar ratio", () => {
    const est = estimateAspect([[100, 100], [260, 100], [260, 190], [100, 190]], [320, 200]);
    expect(est.method).toBe("edge_lengths");
    expect(est.aspect).toBeCloseTo(160 / 90, 6);
    expect(est.range[0]).toBe(est.range[1]);
    expect(est.focal_px).toBeNull();
    expect(est.common_ratio?.name).toBe("16:9");
    expect(nearestCommonRatio(1.3)?.name).toBe("4:3");
    expect(nearestCommonRatio(1.7)).toBeNull();
    expect(nearestCommonRatio(0.5625)?.name).toBe("9:16");
  });

  it("a yaw-only view (one vanishing point at infinity) is not read as 'no perspective'", () => {
    const truth = 16 / 9;
    const quad = project(1600, 900, 1500, 0.6, 0, [1920, 1080]);
    const est = estimateAspect(quad, [960, 540]);
    expect(est.method).toBe("assumed_focal");
    expect(est.range[1] - est.range[0]).toBeGreaterThan(0.05);
    expect(est.range[0]).toBeLessThanOrEqual(truth);
    expect(est.range[1]).toBeGreaterThanOrEqual(truth);
    // The same view with corner noise: the focal length solves to nonsense, the range still holds the truth.
    const patterns: number[][][] = [
      [[0.4, -0.3], [-0.3, 0.5], [0.5, 0.3], [-0.4, -0.5]],
      [[0.3, 0.4], [0.3, -0.4], [-0.3, 0.4], [-0.3, -0.4]],
      [[0.4, 0.3], [-0.3, -0.5], [0.5, -0.3], [-0.4, 0.5]],
    ];
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    for (let k = 0; k < 60; k++) patterns.push([0, 1, 2, 3].map(() => [(rnd() - 0.5) * 0.8, (rnd() - 0.5) * 0.8]));
    for (const noise of patterns) {
      const noisy = quad.map((c, i) => [c[0] + noise[i][0], c[1] + noise[i][1]] as Vec2);
      const en = estimateAspect(noisy, [960, 540]);
      expect(en.range[0]).toBeLessThanOrEqual(truth);
      expect(en.range[1]).toBeGreaterThanOrEqual(truth);
      expect(en.range[1] - en.range[0]).toBeGreaterThan(0.02);
    }
  });

  it("gives a wider range the more the focal length matters", () => {
    const quad = project(1600, 900, 1000, 0.5, 0.2, [1000, 600]);
    const est = estimateAspect(quad, [500, 300]);
    expect(est.range[1] - est.range[0]).toBeGreaterThan(0);
  });
});

// ---------- pure: measuring ----------

describe("measurements", () => {
  it("reads the softness of an edge", () => {
    const rect: Vec2[] = [
      [60, 40],
      [260, 40],
      [260, 160],
      [60, 160],
    ];
    const sharp = scene(W, H, rect, { sigma: 0.15 });
    const soft = scene(W, H, rect, { sigma: 1.6 });
    const quadImg = rect.map((p) => [p[0] - 0.5, p[1] - 0.5] as Vec2);
    const s1 = quadEdgeSigma(toGray(sharp), quadImg, 1);
    const s2 = quadEdgeSigma(toGray(soft), quadImg, 1);
    expect(s1.sigma_px).not.toBeNull();
    expect(s2.sigma_px).not.toBeNull();
    expect(s1.sigma_px as number).toBeLessThan(0.5);
    expect(Math.abs((s2.sigma_measured_px as number) / 1.6 - 1)).toBeLessThan(0.2);
    // The half-resolution snapshot's own softening is taken out.
    const s3 = quadEdgeSigma(toGray(soft), quadImg, 0.5);
    expect(s3.sigma_px as number).toBeLessThan(s3.sigma_measured_px as number);
  });

  it("says why an edge could not be read", () => {
    const rect: Vec2[] = [[60, 40], [260, 40], [260, 160], [60, 160]];
    const faint = scene(W, H, rect, { sigma: 0.5, outside: 118, inside: () => 121 });
    const r = quadEdgeSigma(toGray(faint), rect, 1);
    expect(r.sigma_px).toBeNull();
    expect(r.reason).toMatch(/under 6 gray levels|too few/);
    const edge = quadEdgeSigma(toGray(faint), [[2, 2], [30, 2], [30, 30], [2, 30]], 1);
    expect(edge.sigma_px).toBeNull();
  });

  it("takes luma quantiles under a mask", () => {
    const img = new PNG({ width: 10, height: 10 });
    for (let i = 0; i < 100; i++) img.data.set([i * 2, i * 2, i * 2, i < 90 ? 255 : 0], i * 4);
    const mask = new Float32Array(100).fill(1);
    const q = lumaQuantiles(img, mask, [0.02, 0.5, 0.98]);
    expect(q.pixels).toBe(100);
    expect(q.values[0]).toBeLessThan(0.03);
    expect(q.values[1]).toBeCloseTo(100 / 255, 1);
    expect(q.values[2]).toBeGreaterThan(0.75);
    expect(lumaQuantiles(img, mask, [0.98], { minAlpha: 250 }).pixels).toBe(90);
    expect(lumaQuantiles(img, new Float32Array(100), [0.5]).values[0]).toBe(0);
  });

  it("tells lit print with a white of its own from a picture on a screen", () => {
    const img = (w: number, h: number, f: (x: number, y: number) => [number, number, number]) => {
      const data = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const [r, g, b] = f(x, y);
          data.set([r, g, b, 255], (y * w + x) * 4);
        }
      }
      return { width: w, height: h, data };
    };
    const all = new Float32Array(80 * 40).fill(1);
    // A licence plate: a warm-lit white ground (201 / 197 / 188), dark letters on a fifth of it.
    const plate = img(80, 40, (x, y) => (x % 16 < 3 && y > 8 && y < 32 ? [30, 30, 34] : [201, 197, 188]));
    expect(whiteShare(plate, all, 0.78)).toBeGreaterThan(0.7);
    // A picture on a screen: mostly mid and dark colours, a few highlights.
    const pic = img(80, 40, (x, y) => (x === 40 && y < 4 ? [250, 250, 250] : [40 + x, 60, 120 - y]));
    expect(whiteShare(pic, all, 0.98)).toBeLessThan(WHITE_SHARE_MIN);
    // A saturated colour as bright as the white is not white.
    const red = img(80, 40, () => [240, 60, 60]);
    expect(whiteShare(red, all, 0.4)).toBe(0);
  });

  it("plans Levels from the measurements", () => {
    const p = planLevels({ plateBlack: 0.06, plateWhite: 0.7, insertBlack: 0.02, insertWhite: 0.98, whiteMode: "keep", linear: false });
    expect(p.skip).toBe(false);
    expect(p.out_black).toBeCloseTo(0.06, 9);
    expect(p.in_black).toBeCloseTo(0.02, 9);
    expect(p.in_white).toBeCloseTo(0.98, 9);
    expect(p.out_white).toBe(1);
    expect(planLevels({ plateBlack: 0.06, plateWhite: 0.7, insertBlack: 0, insertWhite: 1, whiteMode: "match", linear: false }).out_white).toBeCloseTo(0.7, 9);
    const lin = planLevels({ plateBlack: 0.2, plateWhite: 0.7, insertBlack: 0, insertWhite: 1, whiteMode: "keep", linear: true });
    expect(lin.out_black).toBeCloseTo(0.0331, 3);
    expect(lin.notes.join(" ")).toMatch(/linear/i);
    const high = planLevels({ plateBlack: 0.8, plateWhite: 0.9, insertBlack: 0, insertWhite: 1, whiteMode: "keep", linear: false });
    expect(high.out_black).toBe(0.5);
    expect(high.notes.join(" ")).toMatch(/capped/);
    const nothing = planLevels({ plateBlack: 0.001, plateWhite: 1, insertBlack: 0, insertWhite: 1, whiteMode: "keep", linear: false });
    expect(nothing.skip).toBe(true);
    // A silly input white falls back to white.
    expect(planLevels({ plateBlack: 0.05, plateWhite: 0.5, insertBlack: 0.3, insertWhite: 0.4, whiteMode: "keep", linear: false }).in_white).toBe(1);
  });

  it("sizes the insert comp so the source stays at 100%", () => {
    // 16:9 source into a 4:3 screen: fill crops the sides, fit letterboxes.
    expect(insertCompSize({ width: 1920, height: 1080 }, 4 / 3, "fill")).toEqual([1440, 1080]);
    expect(insertCompSize({ width: 1920, height: 1080 }, 4 / 3, "fit")).toEqual([1920, 1440]);
    // 4:3 source into a 16:9 screen.
    expect(insertCompSize({ width: 1600, height: 1200 }, 16 / 9, "fill")).toEqual([1600, 900]);
    expect(insertCompSize({ width: 1600, height: 1200 }, 16 / 9, "fit")).toEqual([2133, 1200]);
    expect(insertCompSize({ width: 100, height: 100 }, 1, "fit")).toEqual([100, 100]);
    expect(insertCompSize({ width: 20, height: 4000 }, 10, "fill")[0]).toBeGreaterThanOrEqual(4);
  });

  it("suggests spread-out points on the plane, inside and on the bezel", () => {
    const img = scene(W, H, SCREEN, { sigma: 0.6, inside: content });
    const pts = suggestPoints(toGray(img), SCREEN, { scale: 1, count: 6, patchSize: 21 });
    expect(pts.length).toBeGreaterThanOrEqual(4);
    expect(pts.every((p) => p.contrast >= 3)).toBe(true);
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) expect(dist([pts[i].x, pts[i].y], [pts[j].x, pts[j].y])).toBeGreaterThanOrEqual(21 - 1e-6);
    }
    // All of them near the quad (it is grown 6%).
    const grown = scaleQuad(SCREEN, 1.06);
    const xs = grown.map((p) => p[0]);
    const ys = grown.map((p) => p[1]);
    expect(pts.every((p) => p.x >= Math.min(...xs) - 1 && p.x <= Math.max(...xs) + 1 && p.y >= Math.min(...ys) - 1 && p.y <= Math.max(...ys) + 1)).toBe(true);
    // A flat screen has nothing to track but its own corners.
    const flat = suggestPoints(toGray(scene(W, H, SCREEN)), SCREEN, { scale: 1, count: 6, patchSize: 21 });
    expect(flat.every((p) => SCREEN.some((c) => dist([p.x, p.y], c) < 6))).toBe(true);
  });

  it("pushes a perspective quad's edges out along its own perspective (the corners stay on its diagonals)", () => {
    const q: Vec2[] = [[100, 80], [420, 110], [400, 330], [130, 300]];
    const g = expandQuad(q, 4);
    const cross = (o: Vec2, a: Vec2, b: Vec2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    // UL and LR on the UL-LR diagonal, UR and LL on the other, and outside the quad.
    expect(Math.abs(cross(q[0], q[2], g[0])) / dist(q[0], q[2])).toBeLessThan(1e-6);
    expect(Math.abs(cross(q[0], q[2], g[2])) / dist(q[0], q[2])).toBeLessThan(1e-6);
    expect(Math.abs(cross(q[1], q[3], g[1])) / dist(q[1], q[3])).toBeLessThan(1e-6);
    expect(Math.abs(cross(q[1], q[3], g[3])) / dist(q[1], q[3])).toBeLessThan(1e-6);
    for (let i = 0; i < 4; i++) expect(dist(g[i], [252, 205])).toBeGreaterThan(dist(q[i], [252, 205]));
    // A rectangle: each edge out by 4% of the width or height.
    const r = expandQuad([[0, 0], [200, 0], [200, 100], [0, 100]], 4);
    expect(r[0][0]).toBeCloseTo(-8, 6);
    expect(r[0][1]).toBeCloseTo(-4, 6);
    expect(r[2][0]).toBeCloseTo(208, 6);
    expect(r[2][1]).toBeCloseTo(104, 6);
    expect(expandQuad(q, 0)).toEqual(q);
  });

  it("describes a quad", () => {
    const m = quadMetrics(SCREEN);
    expect(m.ok).toBe(true);
    expect(m.area_px).toBeGreaterThan(14000);
    expect(m.edge_lengths_px).toHaveLength(4);
    expect(quadMetrics([SCREEN[0], SCREEN[2], SCREEN[1], SCREEN[3]]).ok).toBe(false);
  });
});

// ---------- pure: keys ----------

const trackOf = (frames: Array<{ t: number; H: Mat3 | null }>, extra: Partial<PlanarTrack> = {}): PlanarTrack => ({
  version: 1,
  track_id: "trk_screenrep_test",
  comp_id: 1,
  comp_size: [W, H],
  fps: 10,
  ref_time: 0,
  model: "similarity",
  ref_points: [[100, 80], [200, 120]],
  frames: frames.map(
    (f) => ({ time: f.t, ok: f.H !== null, H: f.H, points: [], confidence: [], rms_px: f.H ? 0 : null, inliers: f.H ? 2 : 0 }) as PlanarFrame
  ),
  source: "test",
  created: "2026-01-01T00:00:00.000Z",
  ...extra,
});

const rotH = (deg: number, s: number, tx: number, ty: number, about: Vec2 = [160, 100]): Mat3 => {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r) * s;
  const si = Math.sin(r) * s;
  return [c, -si, about[0] - c * about[0] + si * about[1] + tx, si, c, about[1] - si * about[0] - c * about[1] + ty, 0, 0, 1];
};

const persH: Mat3 = [1, 0.02, 3, -0.01, 1, 1, 0.0004, 0.0002, 1];

describe("buildInsertKeys", () => {
  const RECT: Vec2[] = [[80, 50], [240, 50], [240, 140], [80, 140]];
  const INSERT: Vec2 = [160, 90];
  const COMP: Vec2 = [W, H];
  const frames = (hs: Mat3[]) => hs.map((H, i) => ({ time: i / 10, ok: true, H, points: [], confidence: [], rms_px: 0, inliers: 4 }) as PlanarFrame);

  it("puts the pin points where the track puts the corners, in the layer's own space", () => {
    const hs = [identityH(), rotH(2, 1.01, 5, -3), persH];
    const keys = buildInsertKeys({ frames: frames(hs), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: false });
    expect(keys.times).toEqual([0, 0.1, 0.2]);
    // The default layer: anchor at the insert's centre, position at the comp's centre.
    const M0 = layerMatrix({ anchor: [80, 45], position: [160, 100], scale_pct: [100, 100], rotation_deg: 0 });
    const roles = ["ul", "ur", "lr", "ll"] as const;
    hs.forEach((H, t) => {
      RECT.forEach((c, k) => {
        const moved = applyH(H, c) as Vec2;
        const back = applyH(M0, keys.exact[roles[k]][t]) as Vec2;
        expect(dist(back, moved)).toBeLessThan(0.01);
      });
    });
    // At the reference frame the insert's own corners land on the screen quad.
    expect(keys.exact.ul[0]).toEqual([0, -5]);
    expect(keys.exact.lr[0]).toEqual([160, 85]);
    // Without expansion the expanded set is the same.
    expect(keys.expanded.ul).toEqual(keys.exact.ul);
    expect(keys.transform).toBeUndefined();
    expect(keys.max_fit_px).toBe(0);
  });

  it("in a comp of 1.5-wide pixels, pins the square-pixel insert as After Effects draws it there (narrower by 1.5)", async () => {
    const { insertLayerMatrix, parOf, toDisplay } = await import("../src/tools/ext/screenrep.js");
    const hs = [identityH(), rotH(2, 1.01, 5, -3), persH];
    const keys = buildInsertKeys({ frames: frames(hs), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: false, compPar: 1.5 });
    const M = insertLayerMatrix(INSERT, COMP, 1.5);
    const roles = ["ul", "ur", "lr", "ll"] as const;
    hs.forEach((Hm, t) => {
      RECT.forEach((c, k) => {
        const back = applyH(M, keys.exact[roles[k]][t]) as Vec2;
        expect(dist(back, applyH(Hm, c) as Vec2)).toBeLessThan(0.01);
      });
    });
    // The layer's own 160 px across take 160 / 1.5 comp px: the pins sit 1.5 times as far from the anchor in x as in comp px.
    expect(keys.exact.ul[0][0]).toBeCloseTo(80 + (80 - 160) * 1.5, 3);
    expect(keys.exact.ul[0][1]).toBeCloseTo(45 + (50 - 100), 3);
    // Square pixels: the same as before.
    const sq = buildInsertKeys({ frames: frames(hs), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: false, compPar: 1 });
    expect(sq.exact).toEqual(buildInsertKeys({ frames: frames(hs), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: false }).exact);
    // A similarity on the layer transform is square pixels only.
    expect(() => buildInsertKeys({ frames: frames(hs), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: true, compPar: 1.5 })).toThrow(/square pixels/);
    expect(parOf(1.5)).toBe(1.5);
    expect(parOf(1.0000001)).toBe(1);
    expect(parOf(undefined)).toBe(1);
    // As the screen shows: a 100 x 100 comp-px square of 1.5-wide pixels is 150 x 100.
    expect(toDisplay([[0, 0], [100, 100]], 1.5)).toEqual([[0, 0], [150, 100]]);
  });

  it("estimates a screen's aspect as it shows: the same corners in a 1.5 comp read 1.5 times wider", () => {
    // A 16:10 screen seen square on, drawn in a comp of 1.5-wide pixels: 240 x 225 comp px.
    const corners: Vec2[] = [[100, 100], [340, 100], [340, 325], [100, 325]];
    const sq = estimateAspect(corners, [220, 212.5]);
    const shown = estimateAspect(corners.map((p) => [p[0] * 1.5, p[1]] as Vec2), [330, 212.5]);
    expect(sq.aspect).toBeCloseTo(240 / 225, 2);
    expect(shown.aspect).toBeCloseTo(1.6, 2);
  });

  it("pushes each edge out by the expansion, a percent of the screen's width or height, as CC Power Pin does", () => {
    const keys = buildInsertKeys({ frames: frames([identityH()]), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 5, transform: false });
    // Screen 160 x 90 centred at (160, 95); the layer sits 80 px left of and 55 px above the comp's origin.
    // 5% per edge is 8 px left and right, 4.5 px top and bottom.
    expect(keys.expanded.ul[0][0]).toBeCloseTo(-8, 3);
    expect(keys.expanded.ul[0][1]).toBeCloseTo(-9.5, 3);
    expect(keys.expanded.lr[0][0]).toBeCloseTo(168, 3);
    expect(keys.exact.ul[0]).toEqual([0, -5]);
  });

  it("splits the motion into a layer transform and a residual pin that agree with the track", () => {
    const hs = [identityH(), rotH(8, 1.05, 12, -6), mulH(rotH(-5, 0.97, -9, 4), persH)];
    const keys = buildInsertKeys({ frames: frames(hs), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: true });
    expect(keys.transform).toBeDefined();
    const roles = ["ul", "ur", "lr", "ll"] as const;
    hs.forEach((H, t) => {
      const tr = keys.transform!;
      const M = layerMatrix({ anchor: [80, 45], position: tr.position[t], scale_pct: tr.scale[t], rotation_deg: tr.rotation[t] });
      RECT.forEach((c, k) => {
        const moved = applyH(H, c) as Vec2;
        expect(dist(applyH(M, keys.exact[roles[k]][t]) as Vec2, moved)).toBeLessThan(0.02);
      });
    });
    // At the reference frame the transform is the default one.
    expect(keys.transform!.position[0][0]).toBeCloseTo(160, 3);
    expect(keys.transform!.position[0][1]).toBeCloseTo(100, 3);
    expect(keys.transform!.scale[0][0]).toBeCloseTo(100, 3);
    expect(keys.transform!.rotation[0]).toBeCloseTo(0, 3);
    // A pure similarity leaves nothing for the pin: its points stay where they were.
    const pure = buildInsertKeys({ frames: frames([identityH(), rotH(8, 1.05, 12, -6)]), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: true });
    expect(dist(pure.exact.ul[1], pure.exact.ul[0])).toBeLessThan(0.02);
    expect(pure.max_fit_px).toBeLessThan(1e-6);
    expect(keys.max_fit_px).toBeGreaterThan(0.01);
  });

  it("keeps rotation continuous across 180 degrees", () => {
    const hs = [identityH(), rotH(170, 1, 0, 0), rotH(-175, 1, 0, 0)];
    const keys = buildInsertKeys({ frames: frames(hs), refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: true });
    expect(keys.transform!.rotation[2]).toBeCloseTo(185, 2);
  });

  it("skips frames without motion or with a corner behind the plane", () => {
    const behind: Mat3 = [1, 0, 0, 0, 1, 0, 0.1, 0, -40];
    const fr = frames([identityH(), identityH(), behind]);
    fr[1].ok = false;
    fr[1].H = null;
    const keys = buildInsertKeys({ frames: fr, refCorners: RECT, compSize: COMP, insertSize: INSERT, expansionPct: 0, transform: false });
    expect(keys.times).toEqual([0]);
    expect(keys.skipped).toEqual([0.1, 0.2]);
  });
});

describe("frames to render and the sheet", () => {
  const RECT: Vec2[] = [[80, 50], [240, 50], [240, 140], [80, 140]];

  it("picks the first, reference, last and the fastest frame", () => {
    const hs: Mat3[] = [0, 1, 2, 3, 30, 33, 36].map((tx) => rotH(0, 1, tx, 0));
    const t = trackOf(hs.map((H, i) => ({ t: i / 10, H })), { ref_time: 0.2 });
    // A reference time outside the track snaps to the nearest solved frame, so the sheet keeps its reference column.
    const far = pickSheetFrames(t, RECT, 9);
    expect(far.find((p) => p.label === "reference")!.time).toBeCloseTo(0.6, 6);
    const picks = pickSheetFrames(t, RECT, 0.2);
    expect(picks.map((p) => p.label)).toEqual(["first", "reference", "last", "fastest"]);
    expect(picks.find((p) => p.label === "fastest")!.time).toBeCloseTo(0.4, 6);
    // A one-frame track gives one pick.
    expect(pickSheetFrames(trackOf([{ t: 0, H: identityH() }]), RECT, 0)).toHaveLength(1);
    expect(pickSheetFrames(trackOf([{ t: 0, H: null }]), RECT, 0)).toEqual([]);
  });

  it("plans sample times: spread evenly, sheet frames kept, never over the render limit", () => {
    const all = Array.from({ length: 50 }, (_, i) => i / 10);
    const plan = planSampleTimes({ times: all, refTime: 2.5, sheet: [0, 2.5, 4.9, 3.1], maxSamples: 8, maxRenders: 20 });
    expect(plan.times.length).toBeLessThanOrEqual(20);
    for (const t of [0, 2.5, 4.9, 3.1]) expect(plan.times).toContain(t);
    expect([...plan.times].sort((a, b) => a - b)).toEqual(plan.times);
    const tight = planSampleTimes({ times: all, refTime: 2.5, sheet: [0, 4.9, 3.1], maxSamples: 24, maxRenders: 5 });
    expect(tight.times).toHaveLength(5);
    expect(tight.trimmed).toBe(true);
    for (const t of [0, 2.5, 4.9, 3.1]) expect(tight.times).toContain(t);
    expect(planSampleTimes({ times: [], refTime: 0, sheet: [], maxSamples: 4, maxRenders: 4 }).times).toEqual([]);
  });

  it("finds where the corners leave the frame and where the quad folds", () => {
    const hs: Mat3[] = [identityH(), rotH(0, 1, 90, 0), rotH(0, 1, 200, 0), rotH(0, 1, 0, 0)];
    const t = trackOf([...hs.map((H, i) => ({ t: i / 10, H })), { t: 0.4, H: null }]);
    const ex = cornerExcursions(t, RECT, [W, H]);
    expect(ex.frames_checked).toBe(4);
    expect(ex.frames_unsolved).toBe(1);
    expect(ex.frames_outside).toBe(2);
    expect(ex.first_outside_time).toBeCloseTo(0.1, 6);
    expect(ex.last_outside_time).toBeCloseTo(0.2, 6);
    expect(ex.per_corner[1]).toBe(2);
    expect(ex.min_margin_px).toBeLessThan(0);
    const fold = cornerExcursions(trackOf([{ t: 0, H: [1, 0, 0, 0, -1, 200, 0, 0, 1] }]), RECT, [W, H]);
    expect(fold.frames_folded).toBe(0);
  });

  it("lays out the before / after sheet", () => {
    const tile = (v: number) => {
      const p = new PNG({ width: 40, height: 30 });
      for (let i = 0; i < 1200; i++) p.data.set([v, v, v, 255], i * 4);
      return p;
    };
    const shots = (v: number) => [0, 1, 2].map((i) => ({ label: `f${i}`, time: i / 10, image: tile(v) }));
    const sheet = drawBeforeAfterSheet(shots(60), shots(160), 40)!;
    expect(sheet.width).toBe(3 * 40 + 2 * 4);
    expect(sheet.height).toBe(30 + 30 + 4);
    expect(drawBeforeAfterSheet([], shots(1), 40)).toBeNull();
  });
});

// ---------- schemas ----------

describe("schemas", () => {
  const corners = SCREEN;
  it("ae_screen_corners takes a quad and needs expect only to isolate", () => {
    const a = AeScreenCornersSchema.parse({ comp_id: 1, corners });
    expect(a).toMatchObject({ search_px: 24, edge: "auto", point_count: 6, pattern_size: 31, preview: true });
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners: corners.slice(0, 3) }).success).toBe(false);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners, search_px: 1 }).success).toBe(false);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners, point_count: 9 }).success).toBe(false);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners, edge: "middle" }).success).toBe(false);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners, isolate_layers: [{ index: 1 }] }).success).toBe(false);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners, isolate_layers: [{ index: 1 }], expect: expectArg }).success).toBe(true);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners, track: { track_id: "t" } }).success).toBe(true);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners, track: { track_id: "t", nulls: [{ index: 1 }] } }).success).toBe(false);
  });

  it("ae_screen_replace has its defaults, one insert, a plate for reflections, and an expect", () => {
    const base = { comp_id: 1, corners, track: { track_id: "t" }, insert: { item_id: 5 }, expect: expectArg };
    const a = AeScreenReplaceSchema.parse(base);
    expect(a).toMatchObject({ fit: "fill", pin: "power_pin", expansion_pct: 1, motion_blur: "none", match_look: true, white_mode: "auto", reflections: false, reflection_opacity: 100, max_samples: 8, switch_off_source_layer: true, contact_sheet: true });
    // The tool's description gives the same default as the schema (it said 2% after the default became 1).
    const described = tool("ae_screen_replace").description.match(/`expansion_pct` \(default ([\d.]+)/);
    expect(Number(described?.[1])).toBe(a.expansion_pct);
    expect(AeScreenReplaceSchema.safeParse({ ...base, insert: {} }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, insert: { item_id: 5, layer: { index: 1 } } }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, insert: { layer: { name: "Clip" } } }).success).toBe(true);
    expect(AeScreenReplaceSchema.safeParse({ ...base, reflections: true }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, reflections: true, plate: { name: "Plate" } }).success).toBe(true);
    expect(AeScreenReplaceSchema.safeParse({ ...base, expect: undefined }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, expansion_pct: 20 }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, motion_blur: "yes" }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, insert_aspect: 0 }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, range: { start: 2, end: 1 } }).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, track: {} }).success).toBe(false);
  });

  it("describes every field and ends the writer's description with the safety guidance", () => {
    const shape = (AeScreenReplaceSchema as any).shape;
    expect(Object.keys(shape)).toContain("expansion_pct");
    expect(tool("ae_screen_replace").description).toMatch(/The user may be editing live/);
    expect(tool("ae_screen_corners").description).not.toMatch(/The user may be editing live/);
    expect(screenrepTools.map((t) => t.name)).toEqual(["ae_screen_corners", "ae_screen_replace"]);
  });
});

// ---------- the host functions, under node:vm ----------

const P1 = (name: string, matchName: string, v: number) => new FakeProperty(name, matchName, PropertyValueType.OneD, v);
const P2 = (name: string, matchName: string, v: number[]) => new FakeProperty(name, matchName, PropertyValueType.TwoD, v);

interface FxOpts {
  /** Levels' full-white value: 1 for 0..1, 255 for 8-bit. */
  unit?: number;
  /** true: AE 27.0's Expansion (%) header and its Top, Left, Right, Bottom values; "single": one Expansion value. */
  expansion?: boolean | "single";
  levelsParams?: boolean;
  blurParams?: boolean;
  /** Output Black cannot go below this. */
  levelsMin?: number;
  /** CC Power Pin cannot be added on this AE. */
  noPowerPin?: boolean;
}

function makeEffect(matchName: string, o: FxOpts): FakeGroup {
  const unit = o.unit ?? 1;
  if (matchName === "ADBE Corner Pin") {
    return new FakeGroup("Corner Pin", matchName, [
      P2("Upper Left", "ADBE Corner Pin-0001", [0, 0]),
      P2("Upper Right", "ADBE Corner Pin-0002", [100, 0]),
      P2("Lower Left", "ADBE Corner Pin-0003", [0, 100]),
      P2("Lower Right", "ADBE Corner Pin-0004", [100, 100]),
    ]);
  }
  if (matchName === "CC Power Pin") {
    if (o.noPowerPin) throw new Error("Can not add property CC Power Pin");
    const props = [P2("Top Left", "x1", [0, 0]), P2("Top Right", "x2", [100, 0]), P2("Bottom Left", "x3", [0, 100]), P2("Bottom Right", "x4", [100, 100])];
    if (o.expansion === "single") props.push(P1("Expansion", "x5", 0));
    else if (o.expansion) {
      props.push(P1("Perspective", "CC Power Pin-0006", 1), P1("Unstretch", "CC Power Pin-0007", 0));
      props.push(new FakeProperty("Expansion (%)", "CC Power Pin-0008", PropertyValueType.NO_VALUE, null as unknown as number));
      props.push(P1("Top", "CC Power Pin-0009", 0), P1("Left", "CC Power Pin-0010", 0), P1("Right", "CC Power Pin-0011", 0), P1("Bottom", "CC Power Pin-0012", 0));
    }
    return new FakeGroup("Power Pin", matchName, props);
  }
  if (matchName === "ADBE Pro Levels2" || matchName === "ADBE Easy Levels2") {
    if (o.levelsParams === false) return new FakeGroup("Levels", matchName, [P1("Strange", "s1", 0)]);
    const props = [P1("Input Black", "l1", 0), P1("Input White", "l2", unit), P1("Gamma", "l3", 1), P1("Output Black", "l4", 0), P1("Output White", "l5", unit)];
    // A limit like AE's: nothing below zero.
    (props[3] as any).hasMin = true;
    (props[3] as any).minValue = o.levelsMin ?? 0;
    return new FakeGroup("Levels", matchName, props);
  }
  if (matchName === "CC Force Motion Blur") {
    return new FakeGroup("CC Force Motion Blur", matchName, [P1("Motion Blur Samples", "CC Force Motion Blur-0001", 8), P1("Override Shutter Settings", "CC Force Motion Blur-0002", 1), P1("Shutter Angle", "CC Force Motion Blur-0003", 180), P1("Shutter Phase", "CC Force Motion Blur-0005", 0)]);
  }
  if (matchName === "ADBE Gaussian Blur 2") {
    if (o.blurParams === false) return new FakeGroup("Gaussian Blur", matchName, []);
    return new FakeGroup("Gaussian Blur", matchName, [P1("Blurriness", "g1", 0), P1("Blur Dimensions", "g2", 1)]);
  }
  return new FakeGroup(matchName, matchName, []);
}

function decorate(g: any, fx: any) {
  Object.defineProperty(g, "propertyIndex", { get: () => fx.props.indexOf(g) + 1 });
  g.moveTo = (i: number) => {
    fx.props.splice(fx.props.indexOf(g), 1);
    fx.props.splice(i - 1, 0, g);
  };
  g.remove = () => {
    fx.props.splice(fx.props.indexOf(g), 1);
  };
  return g;
}

function withEffects(layer: FakeLayer, o: FxOpts, existing: string[] = []): FakeGroup {
  const fx = layer.property("ADBE Effect Parade") as any;
  const add = (mn: string) => {
    const g = makeEffect(mn, o);
    g.parentProperty = fx;
    fx.props.push(g);
    return decorate(g, fx);
  };
  fx.addProperty = add;
  for (const mn of existing) add(mn);
  return fx;
}

function hostScene(o: FxOpts & { modernMattes?: boolean } = {}) {
  const project = new FakeProject();
  /** Every layer of a comp can take effects and be duplicated, as in AE. */
  const prep = (c: FakeComp): FakeComp => {
    const wrap = (l: FakeLayer) => {
      withEffects(l, o);
      (l as any).duplicate = () => {
        const d = new FakeLayer(l.comp, l.name);
        d.source = l.source;
        l.comp.stack.splice(l.comp.stack.indexOf(l), 0, d);
        withEffects(d, o);
        (d as any).duplicate = (l as any).duplicate;
        return d;
      };
      return l;
    };
    for (const k of ["add", "addSolid", "addNull"]) {
      const orig = c.layers[k];
      c.layers[k] = (...a: any[]) => wrap(orig(...a));
    }
    return c;
  };
  const comp = prep(project.addComp("Main", W, H, 4));
  comp.frameRate = 10;
  comp.modernMattes = o.modernMattes !== false;
  (project as any).items = {
    addComp: (name: string, w: number, h: number, pa: number, dur: number, fps: number) => {
      const c = prep(project.addComp(name, w, h, dur));
      c.pixelAspect = pa;
      c.frameRate = fps;
      return c;
    },
  };
  const solid = (name: string, w = W, h = H) => comp.layers.addSolid([0.2, 0.2, 0.2], name, w, h, 1) as FakeLayer;
  const plate = solid("Plate");
  const clip = project.addFootage("Clip.mov", 1920, 1080);
  (clip as any).duration = 10;
  const clipLayer = comp.layers.add(clip) as FakeLayer;
  clipLayer.name = "Clip";
  const hostLoad = () => {
    const h = loadHost(project, ["planar.jsx", "screenrep.jsx"]);
    h.G.BlendingMode = { SCREEN: 5220, NORMAL: 5212 };
    return h;
  };
  return { project, comp: comp as FakeComp, plate, clip, clipLayer, solid, hostLoad };
}

/** The args the server sends to screenrepApply, for a 3-frame track. */
function applyArgs(s: ReturnType<typeof hostScene>, over: Record<string, unknown> = {}) {
  const RECT: Vec2[] = [[80, 50], [240, 50], [240, 140], [80, 140]];
  const hs = [identityH(), rotH(2, 1.01, 5, -3), persH];
  const frames = hs.map((Hm, i) => ({ time: i / 10, ok: true, H: Hm, points: [], confidence: [], rms_px: 0, inliers: 4 }) as PlanarFrame);
  const keys = buildInsertKeys({ frames, refCorners: RECT, compSize: [W, H], insertSize: [160, 90], expansionPct: 2, transform: false });
  return {
    comp_id: s.comp.id,
    name: "Phone",
    insert: { item_id: s.clip.id },
    insert_size: [160, 90],
    insert_start: 0,
    plate: { index: s.plate.index, id: s.plate.id },
    pin: "power_pin",
    expansion_pct: 2,
    times: keys.times,
    exact: keys.exact,
    expanded: keys.expanded,
    motion_blur: "none",
    look: {},
    switch_off_source: false,
    expect: GUARD,
    ...over,
  };
}

const fxNames = (l: FakeLayer) => (l.property("ADBE Effect Parade") as any).props.map((g: any) => g.matchName);
const fxByMatch = (l: FakeLayer, mn: string) => (l.property("ADBE Effect Parade") as any).props.find((g: any) => g.matchName === mn);
const paramOf = (fx: any, name: string) => fx.props.find((p: any) => p.name === name);

describe("screenrep.jsx", () => {
  it("reports the comp, the plate and the insert, changing nothing", () => {
    const s = hostScene();
    const { A, undo } = s.hostLoad();
    const info = A.screenrepInfo({ comp_id: s.comp.id, plate: { name: "Plate" }, insert: { item_id: s.clip.id } });
    expect(info.comp).toMatchObject({ width: W, height: H, fps: 10, num_layers: 2 });
    expect(info.plate).toMatchObject({ name: "Plate", locked: false });
    expect(info.insert).toMatchObject({ kind: "footage", width: 1920, height: 1080, has_video: true, name: "Clip.mov" });
    expect(info.can_set_track_matte).toBe(true);
    expect(info.linear_blending).toBe(false);
    const viaLayer = A.screenrepInfo({ comp_id: s.comp.id, insert: { layer: { name: "Clip" } } });
    expect(viaLayer.insert.from_layer).toMatchObject({ name: "Clip" });
    expect(() => A.screenrepInfo({ comp_id: s.comp.id, insert: { layer: { name: "Plate" } } })).not.toThrow();
    expect(() => A.screenrepInfo({ comp_id: s.comp.id, insert: { item_id: 99999 } })).toThrow(/No project item/);
    expect(undo.begun).toBe(0);
    const old = hostScene({ modernMattes: false });
    expect(old.hostLoad().A.screenrepInfo({ comp_id: old.comp.id, plate: { name: "Plate" } }).can_set_track_matte).toBe(false);
  });

  it("makes the insert comp and layer above the plate, with the pin keyed, in one undo group", () => {
    const s = hostScene();
    const { A, undo } = s.hostLoad();
    const before = s.project.numItems;
    const r = A.screenrepApply(applyArgs(s));
    expect(undo.begun).toBe(1);
    expect(undo.ended).toBe(1);
    expect(s.project.numItems).toBe(before + 1);
    const inner = s.project.itemByID(r.insert_comp.id) as FakeComp;
    expect(inner.name).toBe("Phone INSERT");
    expect([inner.width, inner.height, inner.frameRate, inner.duration]).toEqual([160, 90, 10, 4]);
    expect(inner.numLayers).toBe(1);
    expect(inner.layer(1)!.name).toBe("Clip.mov");
    // The insert layer sits directly above the plate.
    const ins = s.comp.layer(r.insert_layer.index)!;
    expect(ins.name).toBe("Phone INSERT");
    expect(s.comp.layer(ins.index + 1)).toBe(s.plate);
    expect((ins.transform("ADBE Anchor Point").value as number[]).slice(0, 2)).toEqual([80, 45]);
    expect((ins.transform("ADBE Position").value as number[]).slice(0, 2)).toEqual([160, 100]);
    // No Expansion parameter on this Power Pin: the expanded corners were written.
    expect(r.pin).toMatchObject({ kind: "power_pin", values_used: "expanded", expansion: { mode: "values" } });
    expect(r.look_skipped.map((x: any) => x.step)).toContain("power_pin_expansion");
    const pin = fxByMatch(ins, "CC Power Pin");
    const tl = paramOf(pin, "Top Left");
    expect(tl.numKeys).toBe(3);
    const args = applyArgs(s);
    expect((tl.keyValue(1) as number[]).slice(0, 2)).toEqual(args.expanded.ul[0]);
    expect((paramOf(pin, "Bottom Right").keyValue(3) as number[]).slice(0, 2)).toEqual(args.expanded.lr[2]);
    expect(r.written[0]).toMatchObject({ target: "power_pin" });
    expect(r.keys).toBe(3);
    // The plate is untouched.
    expect(s.plate.enabled).toBe(true);
    expect(fxNames(s.plate)).toEqual([]);
  });

  it("sets CC Power Pin's Expansion (%) Top, Left, Right and Bottom (AE 27.0's layout), and keeps the corners exact", () => {
    const s = hostScene({ expansion: true });
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s));
    expect(r.pin).toMatchObject({ values_used: "exact", expansion: { mode: "param", value: 2 } });
    expect(r.pin.expansion.params.map((p: any) => [p.side, p.matchName, p.value])).toEqual([
      ["top", "CC Power Pin-0009", 2],
      ["left", "CC Power Pin-0010", 2],
      ["right", "CC Power Pin-0011", 2],
      ["bottom", "CC Power Pin-0012", 2],
    ]);
    expect(r.look_skipped).toEqual([]);
    const pin = fxByMatch(s.comp.layer(r.insert_layer.index)!, "CC Power Pin");
    for (const side of ["Top", "Left", "Right", "Bottom"]) expect(paramOf(pin, side).value).toBe(2);
    expect((paramOf(pin, "Top Left").keyValue(1) as number[]).slice(0, 2)).toEqual(applyArgs(s).exact.ul[0]);
  });

  it("uses a single Expansion value where a CC Power Pin has one", () => {
    const s = hostScene({ expansion: "single" });
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s));
    expect(r.pin).toMatchObject({ values_used: "exact", expansion: { mode: "param", value: 2 } });
    expect(r.pin.expansion.params).toHaveLength(1);
    expect(paramOf(fxByMatch(s.comp.layer(r.insert_layer.index)!, "CC Power Pin"), "Expansion").value).toBe(2);
  });

  it("falls back to a Corner Pin when CC Power Pin cannot be used, in the same undo group", () => {
    const s = hostScene({ noPowerPin: true });
    const { A, undo } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s));
    expect(undo.begun).toBe(1);
    expect(r.pin).toMatchObject({ kind: "corner_pin" });
    expect(r.pin_fallback).toMatch(/Corner Pin was built instead/);
    const ins = s.comp.layer(r.insert_layer.index)!;
    expect(fxNames(ins)).toEqual(["ADBE Corner Pin"]);
    expect(paramOf(fxByMatch(ins, "ADBE Corner Pin"), "Upper Left").numKeys).toBe(3);
  });

  it("refuses an insert that is the plate or the target comp before the undo group", () => {
    const s = hostScene();
    const { A, undo } = s.hostLoad();
    expect(() => A.screenrepApply(applyArgs(s, { insert: { layer: { index: s.plate.index, id: s.plate.id } } }))).toThrow(/plate layer/);
    expect(() => A.screenrepApply(applyArgs(s, { insert: { item_id: s.comp.id } }))).toThrow(/itself/);
    expect(undo.begun).toBe(0);
    expect(s.comp.numLayers).toBe(2);
  });

  it("writes a Corner Pin with the expanded corners, and exact ones with no expansion", () => {
    const s = hostScene();
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { pin: "corner_pin" }));
    expect(r.pin).toMatchObject({ kind: "corner_pin", values_used: "expanded" });
    const ins = s.comp.layer(r.insert_layer.index)!;
    expect((paramOf(fxByMatch(ins, "ADBE Corner Pin"), "Upper Left").keyValue(2) as number[]).slice(0, 2)).toEqual(applyArgs(s).expanded.ul[1]);
    const s2 = hostScene();
    const r2 = s2.hostLoad().A.screenrepApply(applyArgs(s2, { pin: "corner_pin", expansion_pct: 0 }));
    expect(r2.pin.values_used).toBe("exact");
    expect(r2.pin.expansion).toEqual({ mode: "none" });
  });

  it("adds Levels and blur in the shared effect order, with values in the effect's own unit", () => {
    for (const unit of [1, 255]) {
      const s = hostScene({ unit, expansion: true });
      const { A } = s.hostLoad();
      const r = A.screenrepApply(applyArgs(s, { look: { levels: { in_black: 0.02, in_white: 0.96, out_black: 0.05, out_white: 1 }, blurriness: 3 }, motion_blur: "force" }));
      const ins = s.comp.layer(r.insert_layer.index)!;
      expect(fxNames(ins)).toEqual(["ADBE Pro Levels2", "ADBE Gaussian Blur 2", "CC Power Pin", "CC Force Motion Blur"]);
      // CC Force Motion Blur is centred on the frame (its default phase 0 puts the blur ahead of the track).
      const fb = fxByMatch(ins, "CC Force Motion Blur");
      expect(paramOf(fb, "Shutter Phase").value).toBe(-90);
      expect(paramOf(fb, "Shutter Angle").value).toBe(180);
      expect(r.motion_blur.shutter).toEqual({ angle: 180, phase: -90 });
      const lv = fxByMatch(ins, "ADBE Pro Levels2");
      expect(paramOf(lv, "Output Black").value).toBeCloseTo(0.05 * unit, 9);
      expect(paramOf(lv, "Input Black").value).toBeCloseTo(0.02 * unit, 9);
      expect(paramOf(lv, "Input White").value).toBeCloseTo(0.96 * unit, 9);
      expect(paramOf(lv, "Output White").value).toBeCloseTo(unit, 9);
      expect(paramOf(fxByMatch(ins, "ADBE Gaussian Blur 2"), "Blurriness").value).toBe(3);
      expect(r.look.levels).toMatchObject({ effect_index: 1, unit, unit_assumed: false });
      expect(r.look.levels.wrote.map((w: any) => w.role).sort()).toEqual(["in_black", "in_white", "out_black", "out_white"]);
      expect(r.look.blur).toMatchObject({ effect_index: 2 });
      expect(r.pin.effect_index).toBe(3);
      expect(r.motion_blur).toMatchObject({ mode: "force", force_effect_index: 4 });
    }
  });

  it("clamps a Levels value to the parameter's limits", () => {
    const s = hostScene({ levelsMin: 0.1 });
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { look: { levels: { out_black: 0.05 } } }));
    expect(r.look.levels.wrote[0]).toMatchObject({ role: "out_black", value: 0.1 });
    expect(() => A.screenrepApply(applyArgs(s, { look: { levels: { out_black: -0.2 } } }))).toThrow(/not a number >= 0/);
  });

  it("skips a look step whose parameters it cannot find, undoes that effect, and still builds the core", () => {
    const s = hostScene({ levelsParams: false, blurParams: false });
    const { A, undo } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { look: { levels: { out_black: 0.05 }, blurriness: 2 } }));
    const ins = s.comp.layer(r.insert_layer.index)!;
    expect(fxNames(ins)).toEqual(["CC Power Pin"]);
    expect(r.look).toEqual({});
    expect(r.look_skipped.map((x: any) => x.step)).toEqual(expect.arrayContaining(["levels", "blur"]));
    expect(r.look_skipped.find((x: any) => x.step === "levels").param_table).toEqual([{ index: 1, name: "Strange", matchName: "s1" }]);
    expect(paramOf(fxByMatch(ins, "CC Power Pin"), "Top Left").numKeys).toBe(3);
    expect(undo.begun).toBe(1);
    expect(undo.ended).toBe(1);
  });

  it("writes the transform and sets the motion blur switches for transform_pin", () => {
    const s = hostScene({ expansion: true });
    const { A } = s.hostLoad();
    const RECT: Vec2[] = [[80, 50], [240, 50], [240, 140], [80, 140]];
    const hs = [identityH(), rotH(8, 1.05, 12, -6), mulH(rotH(-5, 0.97, -9, 4), persH)];
    const frames = hs.map((Hm, i) => ({ time: i / 10, ok: true, H: Hm, points: [], confidence: [], rms_px: 0, inliers: 4 }) as PlanarFrame);
    const keys = buildInsertKeys({ frames, refCorners: RECT, compSize: [W, H], insertSize: [160, 90], expansionPct: 2, transform: true });
    expect(s.comp as any).not.toHaveProperty("motionBlur");
    const r = A.screenrepApply(applyArgs(s, { motion_blur: "transform_pin", transform: keys.transform, exact: keys.exact, expanded: keys.expanded, times: keys.times }));
    const ins = s.comp.layer(r.insert_layer.index)!;
    expect((ins as any).motionBlur).toBe(true);
    expect((s.comp as any).motionBlur).toBe(true);
    expect(r.motion_blur).toMatchObject({ mode: "transform_pin", layer_switch: true, comp_switch_was_on: false, comp_switch_turned_on: true });
    expect(ins.transform("ADBE Position").numKeys).toBe(3);
    expect((ins.transform("ADBE Rotate Z").keyValue(2) as number)).toBeCloseTo(keys.transform!.rotation[1], 4);
    expect(r.written.map((w: any) => w.target)).toEqual(["power_pin", "transform"]);
    // Transform keys with another mode, and the mode without keys, are refused.
    const s2 = hostScene();
    const h2 = s2.hostLoad();
    expect(() => h2.A.screenrepApply(applyArgs(s2, { transform: keys.transform, times: keys.times, exact: keys.exact, expanded: keys.expanded }))).toThrow(/Transform keys are only written/);
    expect(() => h2.A.screenrepApply(applyArgs(s2, { motion_blur: "transform_pin" }))).toThrow(/needs the transform keys/);
    expect(h2.undo.begun).toBe(0);
  });

  it("adds the reflection layer: a Screen duplicate of the plate above the insert, keeping highlights, matted by the insert", () => {
    const s = hostScene();
    (s.plate as any).audioEnabled = true;
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { reflections: { threshold: 0.8, opacity: 60 } }));
    const ins = s.comp.layer(r.insert_layer.index)!;
    const refl = s.comp.layer(r.look.reflections.layer_id === ins.id ? 0 : ins.index - 1)!;
    expect(refl.id).toBe(r.look.reflections.layer_id);
    expect(refl.name).toBe("Phone reflections");
    expect(refl.index).toBe(ins.index - 1);
    expect(s.comp.layer(ins.index + 1)).toBe(s.plate);
    expect((refl as any).blendingMode).toBe(5220);
    expect((refl as any).audioEnabled).toBe(false);
    expect(refl.trackMatteLayer).toBe(ins);
    expect(refl.trackMatteType).toBe(5013);
    expect(paramOf(fxByMatch(refl, "ADBE Pro Levels2"), "Input Black").value).toBeCloseTo(0.8, 9);
    expect(refl.transform("ADBE Opacity").value).toBe(60);
    expect(r.look.reflections).toMatchObject({ blending_mode: 5220, track_matte_type: 5013, matte_layer_id: ins.id, opacity: 60 });
    // The plate keeps its own state.
    expect(s.plate.enabled).toBe(true);
    expect(s.plate.trackMatteLayer).toBeNull();
  });

  it("keeps the insert switched on when AE hides the layer that becomes the reflection's matte", () => {
    // Seen live in AE 26.2.1 (probe): setTrackMatte switches the matte layer off (enabled read false right after). The insert is the picture, so it must stay visible.
    const s = hostScene();
    const { A } = s.hostLoad();
    const dupOf = (s.plate as any).duplicate;
    (s.plate as any).duplicate = () => {
      const d = dupOf();
      const set = d.setTrackMatte;
      d.setTrackMatte = (matte: any, type: number) => {
        set(matte, type);
        matte.enabled = false;
      };
      return d;
    };
    const r = A.screenrepApply(applyArgs(s, { reflections: { threshold: 0.8, opacity: 60 } }));
    const ins = s.comp.layer(r.insert_layer.index)!;
    const refl = s.comp.layer(r.look.reflections.layer_id === ins.id ? 0 : ins.index - 1)!;
    expect(refl.trackMatteLayer).toBe(ins);
    expect(ins.enabled).toBe(true);
    expect((r.look_skipped ?? []).filter((x: any) => x.step === "reflections")).toEqual([]);
  });

  it("takes the reflection back, and says so, when it cannot be finished", () => {
    const s = hostScene({ levelsParams: false });
    const { A } = s.hostLoad();
    const n = s.comp.numLayers;
    const r = A.screenrepApply(applyArgs(s, { reflections: { threshold: 0.8, opacity: 100 } }));
    expect(s.comp.numLayers).toBe(n + 1);
    expect(r.look.reflections).toBeUndefined();
    expect(r.look_skipped.find((x: any) => x.step === "reflections").reason).toMatch(/Levels/);
  });

  it("sets the reflection opacity when the plate's opacity is not 100, is keyed or is driven by an expression", () => {
    const plateWith = (shape: (op: any) => void) => {
      const s = hostScene();
      const orig = (s.plate as any).duplicate;
      (s.plate as any).duplicate = () => {
        const d = orig();
        shape(d.transform("ADBE Opacity"));
        return d;
      };
      return s;
    };
    const run = (s: ReturnType<typeof hostScene>) => {
      const r = s.hostLoad().A.screenrepApply(applyArgs(s, { reflections: { threshold: 0.8, opacity: 60 } }));
      return s.comp.layer(r.insert_layer.index - 1)!.transform("ADBE Opacity") as any;
    };
    const plain = run(plateWith((op) => op.setValue(80)));
    expect(plain.value).toBe(60);
    const keyed = run(plateWith((op) => {
      op.setValueAtTime(0, 80);
      op.setValueAtTime(1, 30);
    }));
    expect(keyed.numKeys).toBe(0);
    expect(keyed.value).toBe(60);
    const driven = run(plateWith((op) => {
      op.setValue(100);
      op.expression = "50";
      op.expressionEnabled = true;
    }));
    expect(driven.expression).toBe("");
    expect(driven.value).toBe(60);
  });

  it("switches off the original layer when the insert came from one", () => {
    const s = hostScene();
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { insert: { layer: { index: s.clipLayer.index, id: s.clipLayer.id } }, switch_off_source: true }));
    expect(s.clipLayer.enabled).toBe(false);
    expect(r.source_layer).toMatchObject({ id: s.clipLayer.id, was_enabled: true });
    expect((s.project.itemByID(r.insert_comp.id) as FakeComp).layer(1)!.source).toBe(s.clip);
    // A locked original cannot be switched off: refused before anything is made.
    const t = hostScene();
    t.clipLayer.locked = true;
    const h = t.hostLoad();
    const items = t.project.numItems;
    expect(() => h.A.screenrepApply(applyArgs(t, { insert: { layer: { index: t.clipLayer.index, id: t.clipLayer.id } }, switch_off_source: true }))).toThrow(/locked/);
    expect(t.project.numItems).toBe(items);
    expect(h.undo.begun).toBe(0);
  });

  it("starts the insert at insert_start", () => {
    const s = hostScene();
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { insert_start: 0.5 }));
    expect(s.comp.layer(r.insert_layer.index)!.startTime).toBe(0.5);
  });

  it("sets the insert start even when it is 0 and the layer was added at the current time", () => {
    const s = hostScene();
    const orig = s.comp.layers.add;
    // Create Layers at Composition Start Time off: layers.add puts the layer at the CTI.
    s.comp.layers.add = (...a: any[]) => {
      const l = orig(...a);
      l.startTime = 3;
      return l;
    };
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { insert_start: 0 }));
    expect(s.comp.layer(r.insert_layer.index)!.startTime).toBe(0);
  });

  it("lengthens the insert comp for a negative insert_start so it still covers the whole shot", () => {
    const s = hostScene();
    const { A } = s.hostLoad();
    const r = A.screenrepApply(applyArgs(s, { insert_start: -2 }));
    expect(s.comp.layer(r.insert_layer.index)!.startTime).toBe(-2);
    expect(r.insert_comp.duration).toBeCloseTo(s.comp.duration + 2, 6);
    const plain = hostScene();
    const r0 = plain.hostLoad().A.screenrepApply(applyArgs(plain));
    expect(r0.insert_comp.duration).toBeCloseTo(plain.comp.duration, 6);
  });

  it("puts the screen's outline on the insert layer as a mask and reads it back", () => {
    const s = hostScene();
    const { A } = s.hostLoad();
    const shape = { vertices: [[10, 10], [150, 12], [140, 80], [12, 85]], expansion: 3.5, feather: 3.5 };
    const r = A.screenrepApply(applyArgs(s, { shape }));
    expect(r.shape).toMatchObject({ vertices: 4, expansion: 3.5, feather: 3.5 });
    const l = s.comp.layer(r.insert_layer.index)!;
    const mask = (l.property("ADBE Mask Parade") as any).property(1);
    expect(mask.name).toBe("Screen shape");
    expect(mask.property("ADBE Mask Shape").value.vertices).toEqual(shape.vertices);
    expect(mask.property("ADBE Mask Shape").value.closed).toBe(true);
    expect(mask.property("ADBE Mask Offset").value).toBe(3.5);
    expect(mask.property("ADBE Mask Feather").value).toEqual([3.5, 3.5]);
    const read = A.screenrepRead({ comp_id: s.comp.id, layer_ids: [l.id] });
    expect(read.details[0].masks).toEqual([{ name: "Screen shape", vertices: 4, feather: [3.5, 3.5], expansion: 3.5 }]);
    // Bad shapes are refused before anything is made.
    const t = hostScene();
    const h = t.hostLoad();
    expect(() => h.A.screenrepApply(applyArgs(t, { shape: { vertices: [[1, 2]], expansion: 1, feather: 1 } }))).toThrow(/3 or more points/);
    expect(() => h.A.screenrepApply(applyArgs(t, { shape: { vertices: [[1, 2], [3, 4], ["x", 5]], expansion: 1, feather: 1 } }))).toThrow(/is not \[x, y\]/);
    expect(() => h.A.screenrepApply(applyArgs(t, { shape: { vertices: [[1, 2], [3, 4], [5, 6]], expansion: -1, feather: 1 } }))).toThrow(/>= 0/);
    expect(h.undo.begun).toBe(0);
  });

  it("starts a still insert one frame early and ends it one late under motion blur, and keeps a moving one's timing", () => {
    // The blur samples half a shutter either side of a frame: on the comp's first frame half of it fell before the layer (half see-through).
    const s = hostScene();
    (s.clip as any).mainSource.isStill = true;
    const r = s.hostLoad().A.screenrepApply(applyArgs(s, { motion_blur: "force" }));
    expect(s.comp.layer(r.insert_layer.index)!.startTime).toBeCloseTo(-0.1, 6);
    expect(r.insert_comp.duration).toBeCloseTo(s.comp.duration + 0.2, 6);
    expect(r.pad_frames).toBe(1);
    // A moving insert keeps its own timing; a still without blur needs nothing.
    const m = hostScene();
    const rm = m.hostLoad().A.screenrepApply(applyArgs(m, { motion_blur: "force" }));
    expect(m.comp.layer(rm.insert_layer.index)!.startTime).toBe(0);
    expect(rm.pad_frames).toBe(0);
    const n = hostScene();
    (n.clip as any).mainSource.isStill = true;
    const rn = n.hostLoad().A.screenrepApply(applyArgs(n));
    expect(n.comp.layer(rn.insert_layer.index)!.startTime).toBe(0);
    expect(rn.pad_frames).toBe(0);
  });

  it("cuts the insert layer to its keys for a range write", () => {
    const s = hostScene();
    const { A } = s.hostLoad();
    const a = applyArgs(s, { trim_to_keys: true, times: [1, 1.1, 1.2] }) as any;
    const r = A.screenrepApply(a);
    const l = s.comp.layer(r.insert_layer.index)!;
    expect(l.inPoint).toBeCloseTo(1, 6);
    expect(l.outPoint).toBeCloseTo(1.3, 6);
    const whole = hostScene();
    const r2 = whole.hostLoad().A.screenrepApply(applyArgs(whole));
    expect(whole.comp.layer(r2.insert_layer.index)!.outPoint).toBe(whole.comp.duration);
    // Under motion blur, a still insert's cut layer reaches half a frame past its first and last key.
    const blur = hostScene();
    (blur.clip as any).mainSource.isStill = true;
    // As in AE, the insert layer's in and out points move with its start time.
    const add = blur.comp.layers.add;
    blur.comp.layers.add = (...a: any[]) => {
      const l = add(...a);
      let st = l.startTime;
      Object.defineProperty(l, "startTime", {
        get: () => st,
        set: (v: number) => {
          l.inPoint += v - st;
          l.outPoint += v - st;
          st = v;
        },
      });
      return l;
    };
    const r3 = blur.hostLoad().A.screenrepApply(applyArgs(blur, { trim_to_keys: true, times: [0, 0.1, 0.2], motion_blur: "force" }) as any);
    const lb = blur.comp.layer(r3.insert_layer.index)!;
    expect(lb.startTime).toBeCloseTo(-0.1, 6);
    expect(lb.inPoint).toBeCloseTo(-0.05, 6);
    expect(lb.outPoint).toBeCloseTo(0.25, 6);
  });

  it("refuses bad input before opening an undo group or making anything", () => {
    const s = hostScene();
    const { A, undo } = s.hostLoad();
    const items = s.project.numItems;
    const layers = s.comp.numLayers;
    const a = applyArgs(s);
    const refuse = (over: Record<string, unknown>, re: RegExp) => expect(() => A.screenrepApply({ ...a, ...over })).toThrow(re);
    refuse({ expect: { project_path: "C:/other.aep" } }, /Target guard refused/);
    refuse({ expect: undefined }, /no expect.project_path/);
    refuse({ insert_size: [160.5, 90] }, /whole numbers/);
    refuse({ insert_size: [3, 90] }, /between 4 and 30000/);
    refuse({ name: "" }, /name of 1 to 190/);
    refuse({ pin: "mocha_pin" }, /pin must be/);
    refuse({ times: [0, 0.1] }, /needs 2 values|needs 3 values|one per time/);
    refuse({ times: [0.2, 0.1, 0.3] }, /times must ascend/);
    refuse({ motion_blur: "blurry" }, /motion_blur must be/);
    refuse({ plate: { index: 1, id: s.plate.id } }, /stack changed/);
    refuse({ insert: { item_id: 99999 } }, /No project item/);
    refuse({ look: { levels: { out_black: "x" } } }, /out_black is not a number/);
    refuse({ look: { blurriness: -1 } }, /blurriness/);
    refuse({ insert_start: -10800 }, /too far before the comp start/);
    refuse({ insert_start: -10797, trim_to_keys: true }, /too far before the comp start/);
    refuse({ insert_start: 10801 }, /within [+]-10800/);
    refuse({ trim_to_keys: true, times: [0.5, 0.6, 0.7], insert_start: 0.9 }, /at or after the end of the keys/);
    refuse({ reflections: { threshold: 2, opacity: 100 } }, /threshold must be 0..1/);
    refuse({ reflections: { threshold: 0.5, opacity: 100 }, plate: undefined }, /need the plate layer/);
    s.plate.locked = true;
    refuse({ reflections: { threshold: 0.5, opacity: 100 } }, /is locked/);
    s.plate.locked = false;
    const bad = applyArgs(s);
    (bad.exact as any).ul[1] = [1, "x"];
    expect(() => A.screenrepApply(bad)).toThrow(/is not a number/);
    expect(undo.begun).toBe(0);
    expect(s.project.numItems).toBe(items);
    expect(s.comp.numLayers).toBe(layers);
  });

  it("refuses an insert layer that has no source", () => {
    const s = hostScene();
    const nul = s.comp.layers.addNull() as FakeLayer;
    const { A, undo } = s.hostLoad();
    const items = s.project.numItems;
    expect(() => A.screenrepApply(applyArgs(s, { plate: { index: s.plate.index, id: s.plate.id }, insert: { layer: { index: nul.index, id: nul.id } } }))).toThrow(/no source item/);
    expect(s.project.numItems).toBe(items);
    expect(undo.begun).toBe(0);
  });

  it("refuses reflections on an AE without layer-based track mattes", () => {
    const s = hostScene({ modernMattes: false });
    const { A, undo } = s.hostLoad();
    expect(() => A.screenrepApply(applyArgs(s, { reflections: { threshold: 0.5, opacity: 100 } }))).toThrow(/After Effects 23/);
    expect(undo.begun).toBe(0);
  });

  it("a comp with non-square pixels: writes the pins it is given, and refuses only transform_pin", () => {
    const s = hostScene();
    s.comp.pixelAspect = 1.5;
    const { A, undo } = s.hostLoad();
    expect(() => A.screenrepApply({ ...applyArgs(s), motion_blur: "transform_pin", transform: { position: [[0, 0]], rotation: [0], scale: [[100, 100]] } })).toThrow(/pixel aspect/);
    expect(undo.begun).toBe(0);
    expect(() => A.screenrepInfo({ comp_id: s.comp.id })).not.toThrow();
    expect(() => A.screenrepApply(applyArgs(s))).not.toThrow();
  });

  it("removes everything it made if the core fails midway, and closes the undo group", () => {
    const s = hostScene();
    const { A, undo } = s.hostLoad();
    const items = s.project.numItems;
    const layers = s.comp.numLayers;
    A.planarWriteRaw = () => {
      throw new Error("AE said no");
    };
    expect(() => A.screenrepApply(applyArgs(s, { look: { levels: { out_black: 0.05 } }, reflections: { threshold: 0.5, opacity: 100 } }))).toThrow(/AE said no/);
    expect(s.project.numItems).toBe(items);
    expect(s.comp.numLayers).toBe(layers);
    expect(undo.begun).toBe(1);
    expect(undo.ended).toBe(1);
    expect(fxNames(s.plate)).toEqual([]);
  });

  it("reads back the layers, their effects and parameter values, the insert comp and the keys", () => {
    const s = hostScene({ expansion: true });
    const { A, undo } = s.hostLoad();
    const w = A.screenrepApply(applyArgs(s, { look: { levels: { out_black: 0.05 } }, reflections: { threshold: 0.8, opacity: 100 } }));
    const begun = undo.begun;
    const times = [0, 0.2];
    const read = A.screenrepRead({
      comp_id: s.comp.id,
      layer_ids: [w.insert_layer.id, w.look.reflections.layer_id],
      insert_comp_id: w.insert_comp.id,
      keys: [{ layer_id: w.insert_layer.id, kind: "power_pin", effect_index: w.pin.effect_index, times }],
    });
    expect(undo.begun).toBe(begun);
    expect(read.num_layers).toBe(4);
    expect(read.layers.map((l: any) => l.name)).toEqual(["Clip", "Phone reflections", "Phone INSERT", "Plate"]);
    const ins = read.details.find((d: any) => d.id === w.insert_layer.id);
    expect(ins.effects.map((e: any) => e.matchName)).toEqual(["ADBE Pro Levels2", "CC Power Pin"]);
    expect(ins.effects[0].params.find((p: any) => p.name === "Output Black").value).toBeCloseTo(0.05, 9);
    const refl = read.details.find((d: any) => d.id === w.look.reflections.layer_id);
    expect(refl).toMatchObject({ blending_mode: 5220, track_matte_type: 5013, matte_layer_id: w.insert_layer.id });
    expect(read.insert_comp).toMatchObject({ width: 160, height: 90, num_layers: 1, layer_names: ["Clip.mov"] });
    expect(read.keys.items[0].props.map((p: any) => [p.role, p.numKeys])).toEqual([["ul", 3], ["ur", 3], ["ll", 3], ["lr", 3]]);
    expect(read.keys.items[0].props[0].samples).toHaveLength(2);
  });

  it("passes its own read-back through the receipt check", () => {
    const s = hostScene({ expansion: true });
    const { A } = s.hostLoad();
    const args = applyArgs(s, { look: { levels: { in_black: 0.02, out_black: 0.05 }, blurriness: 3 } });
    const before = A.screenrepRead({ comp_id: s.comp.id });
    const w = A.screenrepApply(args);
    const after = A.screenrepRead({
      comp_id: s.comp.id,
      layer_ids: [w.insert_layer.id],
      insert_comp_id: w.insert_comp.id,
      keys: [{ layer_id: w.insert_layer.id, kind: w.pin.kind, effect_index: w.pin.effect_index, times: [0, 0.1, 0.2] }],
    });
    const frames = args.times.map((t: number) => t);
    const keysPlan = { times: frames, exact: args.exact, expanded: args.expanded, skipped: [], max_fit_px: 0 };
    const plan: ReplacePlan = {
      name: "Phone",
      pin: "power_pin",
      insertSize: [160, 90],
      times: frames,
      keys: keysPlan as any,
      expansionPct: 2,
      motionBlur: "none",
      levels: null,
      blurriness: 3,
      reflections: null,
      insertStart: 0,
      plateId: s.plate.id,
      sourceLayerId: null,
      switchOffSource: false,
      fps: 10,
    };
    expect(replaceMismatches(plan, before, after, w)).toEqual([]);
    // A value that did not stick, a plate that moved, a wrong comp size and a missing layer are each reported.
    const broken = JSON.parse(JSON.stringify(after));
    broken.details[0].effects[0].params.find((p: any) => p.name === "Output Black").value = 0.5;
    broken.insert_comp.width = 161;
    broken.keys.items[0].props[0].numKeys = 2;
    const paths = replaceMismatches(plan, before, broken, w).map((m) => m.path);
    expect(paths).toEqual(expect.arrayContaining(["levels.out_black", "insert_comp.size", "keys.ul.numKeys"]));
    // CC Power Pin's Expansion that did not stick is caught.
    const exp = JSON.parse(JSON.stringify(after));
    exp.details[0].effects.find((e: any) => e.matchName === "CC Power Pin").params.find((p: any) => p.name === "Top").value = 77;
    expect(replaceMismatches(plan, before, exp, w).map((m) => m.path)).toContain("pin.expansion.top");
    const gone = JSON.parse(JSON.stringify(after));
    gone.details = [];
    expect(replaceMismatches(plan, before, gone, w)[0].path).toBe("insert_layer");
    expect(replaceMismatches(plan, before, null, w)).toEqual([]);
  });
});

// ---------- the tools, against a fake bridge ----------

interface Call {
  fn: string;
  args: any;
  script: string;
}

const COPY_ID = 900;

interface AeOpts {
  /** The plate's picture (at the render's time, in seconds). */
  picture?: (time: number) => PNG;
  failRenders?: boolean;
  failRenderOn?: (n: number) => boolean;
  /** The failed render's message (default "render failed"). */
  failMessage?: string;
  info?: Record<string, unknown>;
  noAfter?: boolean;
  breakAfter?: (after: any) => void;
  comp?: Record<string, unknown>;
  writeResult?: (args: any) => Record<string, unknown>;
  /** The fake plate follows the stored test tracks (the screen moves 40 px/s right and 10 px/s down); false: one still picture. Default true. */
  follow?: boolean;
  /** The insert layer's in and out points the read-back reports (default 0 and the comp's duration, 1 s). */
  inOut?: [number, number];
  /** A simulated screen draft (the host functions screendraftRead / Create / Remove answer from it). */
  draft?: DraftSim;
  /** Answers a host function the fake does not know; undefined: not handled. */
  extra?: (fn: string, args: any) => unknown;
}

/** The host side of ae_screen_draft in memory: the nulls' positions, the comments that mark them, what was created and removed. */
class DraftSim {
  present = false;
  /** The five layers are switched on (false: a tool hid them and has not shown them again). */
  visible = true;
  /** The session that hid them, while they are off. */
  hiddenBy: string | null = null;
  hides = 0;
  shows = 0;
  nulls: Record<string, { id: number; at: Vec2; pos: Vec2; time: number; track?: string }> = {};
  created = 0;
  removed = 0;
  lastCreate: any = null;
  roles = ["UL", "UR", "LR", "LL"];
  constructor(init?: { corners: Vec2[]; time?: number; track?: string }) {
    if (init) this.make(init.corners, init.time ?? 0, init.track);
  }
  private make(corners: Vec2[], time: number, track?: string) {
    this.present = true;
    this.visible = true;
    this.hiddenBy = null;
    this.roles.forEach((r, i) => {
      this.nulls[r] = { id: 6100 + i, at: [corners[i][0], corners[i][1]], pos: [corners[i][0], corners[i][1]], time, track };
    });
  }
  /** The user drags the nulls onto these corners. */
  seat(corners: Vec2[]) {
    this.roles.forEach((r, i) => (this.nulls[r].pos = [corners[i][0], corners[i][1]]));
  }
  read(time: number | undefined, comp: Record<string, unknown>) {
    const compOut = { id: 1, width: W, height: H, duration: 1, fps: 10, time: 0, ...comp };
    if (!this.present) return { comp: compOut, time: time ?? 0, any: false, duplicates: [], layers: {} };
    const layers: Record<string, any> = {};
    this.roles.forEach((r) => {
      const n = this.nulls[r];
      layers[r] = {
        id: n.id,
        index: 1,
        name: `Screen draft ${r}`,
        comment: `Chroma AE MCP: ae_screen_draft ${r} ${JSON.stringify({ at: n.at, time: n.time, ...(n.track ? { track: n.track } : {}), ...(this.hiddenBy ? { hidden_by_tool: { at: 5, by: this.hiddenBy, was_locked: false } } : {}) })}`,
        enabled: this.visible,
        guide: true,
        locked: false,
        chain: [{ name: `Screen draft ${r}`, is_3d: false, anchor: [0, 0], position: n.pos, scale: [100, 100], rotation: 0, animated: false }],
        is_3d: false,
        pure_2d: true,
        transform_animated: false,
        collapse: false,
      };
    });
    layers.outline = { id: 6199, index: 5, name: "Screen draft outline", comment: "Chroma AE MCP: ae_screen_draft outline {}", guide: true, locked: false };
    return { comp: compOut, time: time ?? 0, any: true, duplicates: [], layers };
  }
  create(args: any) {
    this.lastCreate = args;
    const had = this.present;
    if (had && args.replace === false) throw Object.assign(new Error("This comp already has a screen draft."), { __kind: "evalscript_error", __code: "draft_exists", __refused: true });
    this.make(args.corners, args.time, args.track_id);
    if (!had) this.created++;
    const layers: Record<string, any> = {};
    for (const r of this.roles) layers[r] = { id: this.nulls[r].id, index: 1, name: `Screen draft ${r}` };
    layers.outline = { id: 6199, index: 5, name: "Screen draft outline" };
    return { comp_id: 1, time: args.time, layers, created: had ? [] : [...this.roles, "outline"], moved: had ? [...this.roles, "outline"] : [], keys: args.keys ? args.keys.times.length : 0 };
  }
  /** screendraftHide: one undo entry when something is switched off (or taken over). */
  hide(args: any, undo: string[]) {
    const out = { found: 0, hidden: 0, stale: 0, already: 0, user_off: 0, failed: 0 };
    if (!this.present) return out;
    out.found = 5;
    (out as Record<string, unknown>).layers = [1, 2, 3, 4, 5].map((id) => ({ comp_id: 1, id }));
    if (this.visible) {
      out.hidden = 5;
      this.visible = false;
      this.hiddenBy = args.session;
      this.hides++;
      undo.push(args.label);
    } else if (this.hiddenBy && (args.active_sessions ?? []).includes(this.hiddenBy)) {
      out.already = 5;
    } else if (this.hiddenBy) {
      out.stale = 5;
      this.hiddenBy = args.session;
      undo.push(args.label);
    } else {
      out.user_off = 5;
    }
    return out;
  }
  /** screendraftShow: with a session, that session's layers; without, the layers of a session that is not running. One undo entry. */
  show(args: any, undo: string[]) {
    if (!this.present || this.visible || !this.hiddenBy) return { comp_id: 1, shown: 0, failed: 0 };
    const mine = args.session ? this.hiddenBy === args.session : !(args.active_sessions ?? []).includes(this.hiddenBy);
    if (!mine) return { comp_id: 1, shown: 0, failed: 0 };
    this.visible = true;
    this.hiddenBy = null;
    this.shows++;
    undo.push(args.label);
    return { comp_id: 1, shown: 5, failed: 0 };
  }
  /** A draft a tool hid and never showed again: its layers are off and marked by a session that is gone. */
  leftHidden(session = "dead-service-1") {
    this.visible = false;
    this.hiddenBy = session;
  }
  remove() {
    if (!this.present) return { comp_id: 1, no_op: true, removed: [] };
    this.present = false;
    this.removed++;
    return { comp_id: 1, removed: [...this.roles, "outline"].map((role) => ({ role, id: 1, name: `Screen draft ${role}` })) };
  }
}

/** The picture moved by whole pixels (edges repeat). */
function shifted(png: PNG, dx: number, dy: number): PNG {
  if (dx === 0 && dy === 0) return png;
  const out = new PNG({ width: png.width, height: png.height });
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const sx = Math.min(png.width - 1, Math.max(0, x - dx));
      const sy = Math.min(png.height - 1, Math.max(0, y - dy));
      png.data.copy(out.data, (y * png.width + x) * 4, (sy * png.width + sx) * 4, (sy * png.width + sx) * 4 + 4);
    }
  }
  return out;
}

function fakeAeBase(opts: AeOpts = {}) {
  const calls: Call[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-screenrep-q-"));
  tmpDirs.push(dir);
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const picture = opts.picture ?? (() => scene(W, H, SCREEN, { sigma: 0.7, outside: 10, inside: (x, y) => 14 + (y - 50) * 1.2 + 8 * Math.sin(x * 0.2) }));
  let renders = 0;
  let wrote: any = null;
  /** What the user's Edit > Undo list gets, oldest first: one name per undo group the fake host opened. */
  const undo: string[] = [];
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args, script });
      if (fn === "checkGuard") return ok({ ok: true, project_path: "<unsaved>", comp_id: 1, comp_is_valid: true });
      if (fn === "planarComp") {
        return ok({
          id: 1,
          name: "Main",
          width: W,
          height: H,
          pixel_aspect: 1,
          fps: 10,
          frame_duration: 0.1,
          duration: 1,
          time: 0,
          work_area_start: 0,
          work_area_duration: 1,
          num_layers: 2,
          layers: (args.layers ?? []).map((sel: any, i: number) => ({ index: sel.index ?? i + 1, id: 100 + i, name: `L${i + 1}`, locked: false, enabled: true, three_d: false })),
          ...opts.comp,
        });
      }
      if (fn === "snapshotFrame") {
        renders++;
        if (opts.failRenders || opts.failRenderOn?.(renders)) throw new Error(opts.failMessage ?? "render failed");
        fs.mkdirSync(path.dirname(args.output_path), { recursive: true });
        fs.writeFileSync(args.output_path, PNG.sync.write(args.comp_id === 888 ? scene(160, 90, [[-20, -20], [180, -20], [180, 110], [-20, 110]], { outside: 0, inside: (x) => 10 + x }) : opts.follow === false ? picture(Number(args.time)) : shifted(picture(Number(args.time)), Math.round(40 * Number(args.time)), Math.round(10 * Number(args.time)))));
        return ok({ path: args.output_path, time: args.time });
      }
      if (fn === "screendraftRead") return ok(opts.draft ? opts.draft.read(args.time, { ...opts.comp }) : new DraftSim().read(args.time, { ...opts.comp }));
      if (fn === "screendraftCreate") {
        undo.push("ae_screen_draft: create");
        return ok((opts.draft ?? new DraftSim()).create(args));
      }
      if (fn === "screendraftRemove") {
        const gone = (opts.draft ?? new DraftSim()).remove();
        if (!(gone as any).no_op) undo.push("ae_screen_draft: remove");
        return ok(gone);
      }
      if (fn === "screendraftHide") return ok((opts.draft ?? new DraftSim()).hide(args, undo));
      if (fn === "screendraftShow") return ok((opts.draft ?? new DraftSim()).show(args, undo));
      if (fn === "screendraftScan") return ok({ hits: (opts.draft ?? new DraftSim()).present ? [{ comp_id: 1, comp_name: "Main", root_comp_id: 1, layers: [] }] : [] });
      if (opts.extra) {
        const got = opts.extra(fn, args);
        if (got !== undefined) return ok(got);
      }
      if (fn === "planarIsolateBegin") return ok({ copy_id: COPY_ID, copy_name: "_chroma_plate_Main", original_id: 1 });
      if (fn === "planarIsolateEnd") return ok({ removed: true, copy_id: COPY_ID });
      if (fn === "screenrepInfo") {
        return ok({
          comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: 10, duration: 1, time: 0, work_area_start: 0, work_area_duration: 1, num_layers: 2, motion_blur: false },
          ae_version: "26.2.1",
          linear_blending: false,
          can_set_track_matte: true,
          plate: { index: 2, id: 100, name: "Plate", locked: false, enabled: true, three_d: false },
          insert: { kind: "footage", item_id: 55, name: "Clip.mov", width: 1920, height: 1080, duration: 10, has_video: true, missing: false, pixel_aspect: 1, from_layer: { index: 1, id: 101, name: "Clip", locked: false, enabled: true, three_d: false } },
          ...opts.info,
        });
      }
      if (fn === "screenrepApply") {
        wrote = args;
        undo.push("Chroma AE MCP: replace screen");
        const reflect = args.reflections ? { layer_id: 778, blending_mode: 5220, track_matte_type: 5013, matte_layer_id: 777, opacity: args.reflections.opacity, levels: { effect_index: 1, unit: 1, wrote: [{ role: "in_black", name: "Input Black", matchName: "l1", how: "name", value: args.reflections.threshold }] } } : undefined;
        const levels = args.look?.levels
          ? { effect_index: 1, unit: 1, wrote: Object.entries(args.look.levels).map(([role, value]) => ({ role, name: { in_black: "Input Black", in_white: "Input White", out_black: "Output Black", out_white: "Output White" }[role as string], value })) }
          : undefined;
        const blur = args.look?.blurriness ? { effect_index: levels ? 2 : 1, wrote: [{ role: "blurriness", name: "Blurriness", value: args.look.blurriness }] } : undefined;
        return ok({
          insert_comp: { id: 888, name: `${args.name} INSERT`, width: args.insert_size[0], height: args.insert_size[1] },
          insert_layer: { index: reflect ? 3 : 2, id: 777, name: `${args.name} INSERT` },
          source_item: { id: 55, name: "Clip.mov", kind: "footage" },
          pin: { kind: args.pin, effect_index: 3, values_used: args.expansion_pct > 0 ? "expanded" : "exact", expansion: { mode: args.expansion_pct > 0 ? "values" : "none" } },
          written: [{ target: args.pin, props: ["ul", "ur", "ll", "lr"].map((role) => ({ role, numKeys: args.times.length })) }],
          look: { ...(levels ? { levels } : {}), ...(blur ? { blur } : {}), ...(reflect ? { reflections: reflect } : {}) },
          look_skipped: [],
          motion_blur: { mode: args.motion_blur },
          source_layer: args.switch_off_source ? { index: 2, id: 101, name: "Clip", was_enabled: true } : null,
          keys: args.times.length,
          ...opts.writeResult?.(args),
        });
      }
      if (fn === "screenrepRead") {
        if (!wrote) return ok({ comp_id: 1, num_layers: 2, comp_motion_blur: false, layers: [{ index: 1, id: 101, name: "Clip", enabled: true }, { index: 2, id: 100, name: "Plate", enabled: true }], details: [], insert_comp: null, keys: null });
        if (opts.noAfter) throw new Error("AE is busy");
        const a = wrote;
        const reflect = !!a.reflections;
        // Before: Clip, Plate. The insert goes directly above the plate, the reflection directly above the insert.
        const layers = [
          { index: 1, id: 101, name: "Clip", enabled: !a.switch_off_source },
          ...(reflect ? [{ index: 2, id: 778, name: `${a.name} reflections`, enabled: true }] : []),
          { index: reflect ? 3 : 2, id: 777, name: `${a.name} INSERT`, enabled: true },
          { index: reflect ? 4 : 3, id: 100, name: "Plate", enabled: true },
        ];
        const lv = (value: Record<string, number>) => ({ index: 1, name: "Levels", matchName: "ADBE Pro Levels2", params: Object.entries(value).map(([name, v], i) => ({ index: i + 1, name, matchName: `l${i}`, type: "param", value: v })) });
        const lookFx: any[] = [];
        if (a.look?.levels) lookFx.push(lv(Object.fromEntries(Object.entries(a.look.levels).map(([r, v]) => [{ in_black: "Input Black", in_white: "Input White", out_black: "Output Black", out_white: "Output White" }[r as string], v]))));
        if (a.look?.blurriness) lookFx.push({ index: lookFx.length + 1, name: "Gaussian Blur", matchName: "ADBE Gaussian Blur 2", params: [{ index: 1, name: "Blurriness", matchName: "g1", type: "param", value: a.look.blurriness }] });
        const masks = a.shape ? [{ name: "Screen shape", vertices: a.shape.vertices.length, feather: [a.shape.feather, a.shape.feather], expansion: a.shape.expansion }] : [];
        const details: any[] = [{ index: layers.find((l) => l.id === 777)!.index, id: 777, name: `${a.name} INSERT`, enabled: true, start_time: a.insert_start, in_point: opts.inOut ? opts.inOut[0] : 0, out_point: opts.inOut ? opts.inOut[1] : 1, motion_blur: a.motion_blur === "transform_pin", blending_mode: 5212, track_matte_type: 5012, matte_layer_id: null, effects: lookFx, masks }];
        if (reflect) details.push({ index: 2, id: 778, name: `${a.name} reflections`, enabled: true, start_time: 0, motion_blur: false, blending_mode: 5220, track_matte_type: 5013, matte_layer_id: 777, opacity: a.reflections.opacity, effects: [lv({ "Input Black": a.reflections.threshold })] });
        const used = a.expansion_pct > 0 ? a.expanded : a.exact;
        const pick = (i: number) => used;
        void pick;
        const sample = (role: string, t: number) => {
          const i = a.times.findIndex((x: number) => Math.abs(x - t) < 1e-9);
          return { time: t, value: (used as any)[role][i] };
        };
        const out = {
          comp_id: 1,
          num_layers: layers.length,
          comp_motion_blur: a.motion_blur === "transform_pin",
          layers,
          details,
          insert_comp: { id: 888, width: a.insert_size[0], height: a.insert_size[1], num_layers: 1 },
          keys: {
            items: (args.keys ?? []).map((it: any) => ({
              layer_id: it.layer_id,
              found: true,
              props:
                it.kind === "transform"
                  ? ["position", "rotation", "scale"].map((role) => ({
                      role,
                      numKeys: a.times.length,
                      samples: it.times.map((t: number) => ({ time: t, value: a.transform[role][a.times.findIndex((x: number) => Math.abs(x - t) < 1e-9)] })),
                    }))
                  : ["ul", "ur", "ll", "lr"].map((role) => ({ role, numKeys: a.times.length, samples: it.times.map((t: number) => sample(role, t)) })),
            })),
          },
        };
        opts.breakAfter?.(out);
        return ok(out);
      }
      throw new Error(`Unexpected script: ${script}`);
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls, undo, fns: () => calls.map((c) => c.fn) };
}

const fakeAe = (opts: AeOpts = {}) => fakeAeBase(opts);

describe("ae_screen_corners", () => {
  // One still frame at the asked time: the plate does not move with a track here.
  const fakeAe = (opts: AeOpts = {}) => fakeAeBase({ follow: false, ...opts });

  const guesses = (): Vec2[] => [[84, 46], [236, 60], [240, 146], [80, 150]];

  it("snaps the guesses from one render and changes nothing in the project", async () => {
    const { ctx, calls, fns } = fakeAe();
    const args = AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0.3 });
    const out = (await tool("ae_screen_corners").handler(args, ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.read_only).toBe(true);
    // Reads only: the comp, then one render of the comp itself.
    expect(fns()).toEqual(["planarComp", "snapshotFrame"]);
    expect(calls[1].args).toMatchObject({ comp_id: 1, time: 0.3 });
    expect(out.ref_time).toBe(0.3);
    expect(out.corners).toHaveLength(4);
    out.corners.forEach((c: Out, i: number) => {
      expect(c.name).toBe(["UL", "UR", "LR", "LL"][i]);
      expect(c.method).toBe("edge_intersection");
      expect(dist(c.snapped, SCREEN[i])).toBeLessThan(1);
      expect(c.guess).toEqual(guesses()[i]);
      expect(c.shift_px).toBeGreaterThan(2);
      expect(c.confidence).toBeGreaterThan(0.5);
    });
    expect(out.quad.convex).toBe(true);
    expect(out.aspect.estimate).toBeGreaterThan(1);
    expect(out.aspect.method).toMatch(/perspective|edge_lengths|assumed_focal/);
    expect(out.aspect.use).toBe(out.aspect.estimate);
    expect(out.suggested_points.length).toBeGreaterThanOrEqual(1);
    expect(out.suggested_points_for_track_multi[0]).toHaveLength(2);
    expect(fs.existsSync(out.preview_path)).toBe(true);
    expect(PNG.sync.read(fs.readFileSync(out.preview_path)).width).toBe(W);
    // The render file was deleted again; only the preview stays.
    expect(fs.readdirSync(path.dirname(out.preview_path)).filter((n) => n.startsWith("frame_c1_"))).toEqual([]);
    expect(out.notes.join(" ")).toMatch(/estimate|plain ratio|focal length/);
  });

  it("uses a given insert_aspect, reports the track excursions, and skips the preview on request", async () => {
    const t = trackOf([0, 1, 2, 3].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 60, 0) })), { track_id: "trk_screen_corners_1" });
    saveTrack(t);
    const { ctx } = fakeAe();
    const args = AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0, insert_aspect: 16 / 9, track: { track_id: t.track_id }, preview: false });
    const out = (await tool("ae_screen_corners").handler(args, ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.aspect.given).toBeCloseTo(16 / 9, 9);
    expect(out.aspect.use).toBeCloseTo(16 / 9, 9);
    expect(out.track.frames_checked).toBe(4);
    expect(out.track.frames_outside).toBeGreaterThanOrEqual(1);
    expect(out.notes.join(" ")).toMatch(/leaves the frame/);
    expect(out.preview_path).toBeUndefined();
  });

  it("refuses guesses that are not a quad, a track in another comp size, and a missing stored track", async () => {
    const { ctx, calls } = fakeAe();
    const bad = AeScreenCornersSchema.parse({ comp_id: 1, corners: [[80, 50], [240, 56], [84, 146], [236, 150]] });
    expect(await tool("ae_screen_corners").handler(bad, ctx)).toMatchObject({ ok: false, error: "bad_args" });
    expect(calls.some((c) => c.fn === "snapshotFrame")).toBe(false);
    const other = trackOf([{ t: 0, H: identityH() }], { track_id: "trk_screen_corners_2", comp_size: [100, 100] });
    saveTrack(other);
    const f = fakeAe();
    expect(await tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0, track: { track_id: other.track_id } }), f.ctx)).toMatchObject({ ok: false, error: "refused" });
    expect(await tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0, track: { track_id: "trk_nope" } }), fakeAe().ctx)).toMatchObject({ ok: false, error: "not_found" });
  });

  it("notes when the track has no motion at ref_time", async () => {
    const t = trackOf([{ t: 0.5, H: identityH() }, { t: 0.6, H: null }], { track_id: "trk_screen_corners_3", ref_time: 0.5 });
    saveTrack(t);
    const out = (await tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0.6, track: { track_id: t.track_id } }), fakeAe().ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.track).toBeUndefined();
    expect(out.notes.join(" ")).toMatch(/no solved motion/);
  });

  it("with isolate_layers renders a temporary copy, removes it, and returns a receipt", async () => {
    const { ctx, calls, fns } = fakeAe();
    const args = AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0.2, isolate_layers: [{ index: 2 }], expect: expectArg, preview: false });
    const out = (await tool("ae_screen_corners").handler(args, ctx)) as Out;
    expect(out.ok).toBe(true);
    expect(out.read_only).toBeUndefined();
    expect(fns()).toEqual(["planarComp", "checkGuard", "planarIsolateBegin", "snapshotFrame", "planarIsolateEnd"]);
    expect(calls.find((c) => c.fn === "snapshotFrame")!.args.comp_id).toBe(COPY_ID);
    expect(out.temp_comp).toEqual({ copy_removed: true });
    expect(out.receipt.matches).toBe(true);
    expect(out.checkpoint).toBeDefined();
    expect(out.corners[0].method).toBe("edge_intersection");
  });

  it("removes the copy and reports it when the render fails", async () => {
    const { ctx, fns } = fakeAe({ failRenders: true });
    const args = AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0.2, isolate_layers: [{ index: 2 }], expect: expectArg });
    const out = (await tool("ae_screen_corners").handler(args, ctx)) as Out;
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/render failed|did not produce/);
    expect(out.temp_comp.copy_removed).toBe(true);
    expect(fns()).toContain("planarIsolateEnd");
    expect(out.receipt.matches).toBe(true);
  });

  it("with isolate_layers, a wrong-size or missing track fails before any write", async () => {
    const other = trackOf([{ t: 0, H: identityH() }], { track_id: "trk_screen_corners_iso", comp_size: [100, 100] });
    saveTrack(other);
    for (const id of [other.track_id, "trk_nope_iso"]) {
      const f = fakeAe();
      const args = AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses(), ref_time: 0, isolate_layers: [{ index: 2 }], expect: expectArg, track: { track_id: id } });
      const out = (await tool("ae_screen_corners").handler(args, f.ctx)) as Out;
      expect(out.ok).toBe(false);
      expect(f.fns()).not.toContain("planarIsolateBegin");
      expect(f.fns()).not.toContain("checkGuard");
    }
  });

  it("refuses isolate_layers without expect before touching AE", async () => {
    const { ctx, calls } = fakeAe();
    const args = { ...AeScreenCornersSchema.parse({ comp_id: 1, corners: guesses() }), isolate_layers: [{ index: 1 }] };
    expect(await tool("ae_screen_corners").handler(args, ctx)).toMatchObject({ ok: false, error: "bad_args" });
    expect(calls).toEqual([]);
  });
});

describe("following a screen out of the frame (exit_frames)", () => {
  const Q: Vec2[] = [[300, 200], [420, 200], [420, 280], [300, 280]];
  const fr = (k: number, ok: boolean, dx: number): PlanarFrame => ({ time: k / 24, ok, H: ok ? [1, 0, dx, 0, 1, 0, 0, 0, 1] : null, points: [], confidence: [], rms_px: 0, inliers: 4 });
  it("carries a screen whipped out of the frame on at its last speed until it is out, and no further", () => {
    // Moving left 50 px a frame from frame 0; solved to frame 6 (its left edge at 0), not after.
    const frames = Array.from({ length: 14 }, (_, k) => fr(k, k <= 6, -50 * k));
    const r = extrapolateExits(frames, Q, [640, 480], 24, 6);
    // At frame 6 the quad spans 0..120; it is out once its right edge passes 0: frames 7-9 (120 -> 70, 20, -30).
    expect(r.trail).toBe(3);
    expect(r.lead).toBe(0);
    [7, 8, 9].forEach((k) => {
      expect(r.frames[k].ok).toBe(true);
      expect(r.frames[k].H![2]).toBeCloseTo(-50 * k, 6);
      expect(r.frames[k].note).toMatch(/followed out of frame/);
    });
    expect(r.frames[10].ok).toBe(false);
    // The input is not changed.
    expect(frames[7].ok).toBe(false);
    // At most maxFrames; 0 is off.
    expect(extrapolateExits(frames, Q, [640, 480], 24, 2).trail).toBe(2);
    expect(extrapolateExits(frames, Q, [640, 480], 24, 0).trail).toBe(0);
  });

  it("does not guess where a surface was lost in the middle of the frame, or across a gap", () => {
    const mid = Array.from({ length: 10 }, (_, k) => fr(k, k <= 4, -5 * k));
    expect(extrapolateExits(mid, Q, [640, 480], 24, 6).trail).toBe(0);
    // The last two solved frames are not neighbours: no speed to carry on.
    const gap = Array.from({ length: 10 }, (_, k) => fr(k, k <= 3 || k === 6, -50 * k));
    expect(extrapolateExits(gap, Q, [640, 480], 24, 6).trail).toBe(0);
  });

  it("follows a screen entering the frame back before the track's first frame", () => {
    // Entering from the right at 50 px a frame, solved from frame 4 on.
    const frames = Array.from({ length: 10 }, (_, k) => fr(k, k >= 4, 300 - 50 * (k - 4)));
    const r = extrapolateExits(frames, Q, [640, 480], 24, 6);
    expect(r.lead).toBeGreaterThan(0);
    expect(r.frames[3].ok).toBe(true);
    expect(r.frames[3].H![2]).toBeCloseTo(350, 6);
  });
});

describe("ae_screen_replace", () => {
  const storeTrack = (id: string, extra: Partial<PlanarTrack> = {}) => {
    const t = trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: id, ...extra });
    saveTrack(t);
    return t;
  };
  const base = (id: string, extra: Record<string, unknown> = {}) => ({ comp_id: 1, track: { track_id: id }, corners: SCREEN, ref_time: 0, insert: { item_id: 55 }, expect: expectArg, max_samples: 4, ...extra });
  const run = (args: Record<string, unknown>, ae = fakeAe()) => tool("ae_screen_replace").handler(AeScreenReplaceSchema.parse(args), ae.ctx).then((out) => ({ out: out as Out, ae }));

  it("masks the insert to the screen's own outline: an outline track's, carried to ref_time, or a polygon", async () => {
    // An outline track stores the outline it traced (comp px at its reference frame, 0 s); the replace is made at 0.2 s.
    const outline: Vec2[] = [[100, 60], [220, 60], [230, 100], [220, 140], [100, 140], [90, 100]];
    const t = storeTrack("trk_sr_shape", { tracking: { options: { method: "outline", outline_ref: outline }, range: { start: 0, end: 0.5 }, quad: SCREEN, forward: { done: true, next_time: null, stop: null, last_points: [], last_H: identityH() }, backward: { done: true, next_time: null, stop: null, last_points: [], last_H: identityH() }, dropped: [] } as any });
    const at2 = t.frames.find((f) => Math.abs(f.time - 0.2) < 1e-9)!.H!;
    const cornersAt2 = SCREEN.map((p) => applyH(at2, p) as Vec2);
    // (The fake renders the screen where it is at 0 s on every frame, so at 0.2 s the corners are off its edges: the
    // corner check would refuse them, and is not what this test is about.)
    const { out, ae } = await run(base("trk_sr_shape", { shape: "track", ref_time: 0.2, corners: cornersAt2, allow_corner_offset: true, user_instruction: ACCEPT }));
    expect(out.ok).toBe(true);
    const wrote = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(wrote.shape.vertices).toHaveLength(outline.length);
    // Carried back through the pin, the outline's points land where the insert's own pixels show them.
    const want = shapeMaskOf(outline.map((p) => applyH(at2, p) as Vec2), wrote.insert_size, cornersAt2, 1, 4);
    wrote.shape.vertices.forEach((v: Vec2, i: number) => {
      expect(v[0]).toBeCloseTo(want!.vertices[i][0], 1);
      expect(v[1]).toBeCloseTo(want!.vertices[i][1], 1);
    });
    expect(wrote.shape.expansion).toBeGreaterThan(0);
    expect(out.receipt.matches).toBe(true);
    expect(out.shape).toEqual({ vertices: outline.length, expansion: wrote.shape.expansion, feather: wrote.shape.feather });
    expect(out.notes.join(" ")).toMatch(/masked to the screen's own outline/);
    // The reference time given in the track source instead (the track is re-based before it is read), or in both:
    // the same mask. The outline used to stay where it was at 0 s, about 94 insert px off.
    for (const extra of [{ track: { track_id: "trk_sr_shape", ref_time: 0.2 }, ref_time: undefined }, { track: { track_id: "trk_sr_shape", ref_time: 0.2 } }]) {
      const viaSource = await run(base("trk_sr_shape", { shape: "track", ref_time: 0.2, corners: cornersAt2, allow_corner_offset: true, user_instruction: ACCEPT, ...extra }));
      expect(viaSource.out.ok).toBe(true);
      const v = viaSource.ae.calls.find((c) => c.fn === "screenrepApply")!.args.shape.vertices as Vec2[];
      v.forEach((p, i) => {
        expect(p[0]).toBeCloseTo(wrote.shape.vertices[i][0], 3);
        expect(p[1]).toBeCloseTo(wrote.shape.vertices[i][1], 3);
      });
    }
    // A track with no outline: refused before anything is written.
    storeTrack("trk_sr_noshape");
    const none = await run(base("trk_sr_noshape", { shape: "track" }));
    expect(none.out.ok).toBe(false);
    expect(none.out.message).toMatch(/needs an outline track/);
    expect(none.ae.fns()).not.toContain("screenrepApply");
    // A polygon is taken as it is.
    const poly = await run(base("trk_sr_noshape", { shape: { polygon: outline } }));
    expect(poly.out.ok).toBe(true);
    expect(poly.ae.calls.find((c) => c.fn === "screenrepApply")!.args.shape.vertices).toHaveLength(outline.length);
  });

  it("adds no Levels on a green or blue key screen: its brightness is the key colour's, not a display's black", async () => {
    storeTrack("trk_sr_key");
    // The same scene with the screen a bright green key colour.
    const green = () => {
      const p = scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: () => 180 });
      for (let i = 0; i < p.data.length; i += 4) {
        if (p.data[i] > 100) {
          p.data[i] = 60;
          p.data[i + 1] = 210;
          p.data[i + 2] = 55;
        }
      }
      return p;
    };
    const { out, ae } = await run(base("trk_sr_key"), fakeAe({ picture: green }));
    expect(out.ok).toBe(true);
    const wrote = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(wrote.look.levels).toBeUndefined();
    expect(out.notes.join(" ")).toMatch(/key colour on the measured frames/);
  });

  it("refuses corners a key screen's own outline puts elsewhere (the insert would sit at the wrong angle), and names the right ones", async () => {
    storeTrack("trk_sr_off");
    const green = () => {
      const p = scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: () => 180 });
      for (let i = 0; i < p.data.length; i += 4) {
        if (p.data[i] > 100) {
          p.data[i] = 60;
          p.data[i + 1] = 210;
          p.data[i + 2] = 55;
        }
      }
      return p;
    };
    // The top two corners 12 px out to the sides, as the HD tablet's were.
    const off = SCREEN.map((p, k) => (k === 0 ? [p[0] - 12, p[1]] : k === 1 ? [p[0] + 12, p[1]] : p)) as Vec2[];
    const bad = await run(base("trk_sr_off", { corners: off }), fakeAe({ picture: green }));
    expect(bad.out.ok).toBe(false);
    expect(bad.out.message).toMatch(/key screen's own corners/);
    expect(bad.ae.fns()).not.toContain("screenrepApply");
    // The message names the screen's own corners at ref_time: within a pixel of the scene's.
    const named = JSON.parse(/are (\[\[.*?\]\]);/.exec(bad.out.message)![1]) as Vec2[];
    named.forEach((p, k) => expect(Math.hypot(p[0] - SCREEN[k][0], p[1] - SCREEN[k][1])).toBeLessThan(1.5));
    // Asked for, it pins to the corners as given.
    const forced = await run(base("trk_sr_off", { corners: off, allow_corner_offset: true, user_instruction: ACCEPT }), fakeAe({ picture: green }));
    expect(forced.out.ok).toBe(true);
    // The right corners pass, and the result says how close they are.
    const good = await run(base("trk_sr_off"), fakeAe({ picture: green }));
    expect(good.out.ok).toBe(true);
    // (The fake renders one still picture while the track turns the screen: only the reference frame is the screen.)
    expect(good.out.measured.corner_check.per_frame.find((x: { time: number }) => x.time === 0).max_px).toBeLessThan(1.5);
  });

  it("refuses corners off a plain surface's own straight edges, and judges nothing where the pins follow none", async () => {
    storeTrack("trk_sr_edges");
    // A lit screen showing a picture (no key colour) in a dark bezel.
    const lit = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
    // UR 7 px in: the top and right sides miss the screen's edges.
    const off = SCREEN.map((p, k) => (k === 1 ? ([p[0] - 5, p[1] + 5] as Vec2) : p));
    const bad = await run(base("trk_sr_edges", { corners: off }), fakeAe({ picture: lit }));
    expect(bad.out.ok).toBe(false);
    expect(bad.out.message).toMatch(/off the surface's own straight edges/);
    expect(bad.ae.fns()).not.toContain("screenrepApply");
    // It names where the screen's top and right edges meet: its true corner.
    const ur = /UR \[([-\d.]+), ([-\d.]+)\]/.exec(bad.out.message)!;
    expect(dist([Number(ur[1]), Number(ur[2])], SCREEN[1])).toBeLessThan(1.5);
    const forced = await run(base("trk_sr_edges", { corners: off, allow_corner_offset: true, user_instruction: ACCEPT }), fakeAe({ picture: lit }));
    expect(forced.out.ok).toBe(true);
    const good = await run(base("trk_sr_edges"), fakeAe({ picture: lit }));
    expect(good.out.ok).toBe(true);
    const at0 = good.out.measured.corner_check.per_frame.find((x: { time: number }) => x.time === 0);
    expect(at0.source).toBe("edges");
    expect(at0.max_px).toBeLessThan(1.5);
    // The fake plate follows the track, so the corners hold on every checked frame: a pass in the picture, no note.
    expect(good.out.picture.checks.find((c: Out) => c.check === "corners")).toMatchObject({ verdict: "pass" });
    expect(good.out.notes.join(" ")).not.toMatch(/px off the surface's own/);
    // A region on a plain wall: nothing to check it against, and nothing refused.
    const wall = () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 });
    const region = await run(base("trk_sr_edges", { corners: off }), fakeAe({ picture: wall }));
    expect(region.out).toMatchObject({ ok: false, code: "corners_not_verified", outcome: "not_applied", applied: false, needs_user: true });
    expect(region.ae.fns()).not.toContain("screenrepApply");
    const said = await run(base("trk_sr_edges", { corners: off, allow_unverified_corners: true, user_instruction: ACCEPT }), fakeAe({ picture: wall }));
    expect(said.out.ok).toBe(true);
    expect(said.out.measured.corner_check.frames).toBe(0);
    expect(said.out.measured.corner_check.frames_without_edges).toBeGreaterThan(0);
  });

  it("refuses a region drawn square on the screen over a facade whose columns lean, and names corners that run with them", async () => {
    storeTrack("trk_sr_facade");
    const fac = () => facade(W, H, [1, 0, 0, 0, 1, 0, 0, 0.0025, 1]);
    // A billboard's place drawn by eye, right of the middle, a rectangle on the screen.
    const region: Vec2[] = [[160, 40], [280, 40], [280, 140], [160, 140]];
    const bad = await run(base("trk_sr_facade", { corners: region }), fakeAe({ picture: fac }));
    expect(bad.out.ok).toBe(false);
    expect(bad.out.message).toMatch(/lean against the surface/);
    expect(bad.ae.fns()).not.toContain("screenrepApply");
    const named = JSON.parse(/at ref_time 0 s: (\[\[.*?\]\])/.exec(bad.out.message)![1]) as Vec2[];
    // The right side leans in toward the bottom: its bottom end comes left.
    expect(named[2][0]).toBeLessThan(named[1][0] - 8);
    // Pinned to those, it passes; asked for, the square one too.
    const good = await run(base("trk_sr_facade", { corners: named }), fakeAe({ picture: fac }));
    expect(good.out.ok).toBe(true);
    expect((await run(base("trk_sr_facade", { corners: region, allow_corner_offset: true, user_instruction: ACCEPT }), fakeAe({ picture: fac }))).out.ok).toBe(true);
    // ae_screen_corners with edge "lines" gives the same corners.
    const sc = (await tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, corners: region, ref_time: 0, edge: "lines", preview: false }), fakeAe({ picture: fac }).ctx)) as Out;
    expect(sc.ok).toBe(true);
    sc.corners_snapped.forEach((p: Vec2, k: number) => expect(dist(p, named[k])).toBeLessThan(1.5));
    expect(sc.lines.turn_deg[1]).toBeGreaterThan(3);
    // With the insert's aspect, a track and the lens: the region is made that shape on the facade, its top kept.
    const corners = (extra: Record<string, unknown>) =>
      tool("ae_screen_corners")
        .handler(AeScreenCornersSchema.parse({ comp_id: 1, corners: region, ref_time: 0, edge: "lines", preview: false, insert_aspect: 1.6, track: { track_id: "trk_sr_facade" }, ...extra }), fakeAe({ picture: fac }).ctx)
        .then((o) => o as Out);
    const fitted = await corners({ focal_mm: 24 });
    expect(fitted.ok).toBe(true);
    expect(fitted.aspect_on_surface.on_surface_now).toBe(1.6);
    expect(Math.abs(fitted.aspect_on_surface.on_surface_was - 1.6)).toBeGreaterThan(0.05);
    const f24 = (24 / 36) * W;
    expect(aspectAtFocal(rectVectors(fitted.corners_snapped as Vec2[])!, [W / 2, H / 2], f24)).toBeCloseTo(1.6, 2);
    for (const k of [0, 1]) expect(dist(fitted.corners_snapped[k], sc.corners_snapped[k])).toBeLessThan(1e-6);
    expect(fitted.notes.join(" ")).toMatch(/its bottom edge was moved along its sides/);
    // Without the lens (the frames here do not tell it): left as drawn, with its shape on the facade for common lenses.
    const open = await corners({});
    open.corners_snapped.forEach((p: Vec2, k: number) => expect(dist(p, sc.corners_snapped[k])).toBeLessThan(1e-6));
    expect(open.aspect_on_surface.focal_px).toBeNull();
    expect(Object.keys(open.aspect_on_surface.on_surface)).toEqual(["16mm", "24mm", "35mm", "50mm"]);
    expect(open.notes.join(" ")).toMatch(/Give focal_mm/);
  });

  it("measures the plate, writes in one guarded call, reads back separately, and writes the before / after sheet", async () => {
    storeTrack("trk_sr_1");
    const { out, ae } = await run(base("trk_sr_1"));
    expect(out.ok).toBe(true);
    expect(out.applied).toBe(true);
    // Order: reads and renders, the guard, the before read, the write, the after read, then the sheet's renders.
    const fns = ae.fns();
    const iGuard = fns.indexOf("checkGuard");
    const iWrite = fns.indexOf("screenrepApply");
    // Guard first: a read-only check opens the call, before any plate render.
    expect(fns.slice(0, 3)).toEqual(["checkGuard", "screenrepInfo", "snapshotFrame"]);
    const iGuard2 = fns.lastIndexOf("checkGuard");
    expect(iGuard2).toBeGreaterThan(iGuard);
    expect(fns.slice(iGuard2, iWrite + 2)).toEqual(["checkGuard", "screenrepRead", "screenrepApply", "screenrepRead"]);
    expect(fns.slice(0, iGuard2).every((f) => f === "checkGuard" || f === "screenrepInfo" || f === "snapshotFrame")).toBe(true);
    expect(fns.slice(iWrite + 2).every((f) => f === "snapshotFrame")).toBe(true);
    expect(fns.slice(iWrite + 2).length).toBeGreaterThanOrEqual(2);
    const w = ae.calls[iWrite];
    expect(w.script).toContain('"expect"');
    expect(w.args).toMatchObject({ comp_id: 1, name: "Clip.mov", pin: "power_pin", expansion_pct: 1, motion_blur: "none" });
    expect(w.args.insert).toEqual({ item_id: 55 });
    expect(w.args.plate).toEqual({ index: 2, id: 100 });
    // The source is 1920 x 1080 and filled: the comp has the screen's aspect and one side of the source.
    expect(w.args.insert_size[0] === 1920 || w.args.insert_size[1] === 1080).toBe(true);
    expect(w.args.insert_size[0] / w.args.insert_size[1]).toBeGreaterThan(1.2);
    expect(w.args.times).toHaveLength(6);
    expect(w.args.exact.ul).toHaveLength(6);
    expect(w.args.look.levels.out_black).toBeGreaterThan(0.01);
    expect(out.receipt.mismatches).toEqual([]);
    expect(out.insert).toMatchObject({ comp: { id: 888 }, layer: { id: 777 }, fit: "fill" });
    expect(out.measured.frames_measured).toBeGreaterThanOrEqual(3);
    expect(out.measured.plate_black).toBeGreaterThan(0.02);
    expect(out.measured.plate_black).toBeLessThan(0.2);
    expect(out.measured.insert.source).toBe("assumed");
    expect(out.measured.budget.renders).toBeGreaterThanOrEqual(3);
    expect(out.look.levels_plan.out_black).toBeCloseTo(out.measured.plate_black, 3);
    expect(out.aspect.used).toBeGreaterThan(1);
    expect(out.track).toMatchObject({ track_id: "trk_sr_1", frames_written: 6 });
    expect(out.follow_ups.join(" ")).toMatch(/roto/);
    expect(out.checkpoint).toBeDefined();
    expect(fs.existsSync(out.sheet_path)).toBe(true);
    expect(PNG.sync.read(fs.readFileSync(out.sheet_path)).height).toBeGreaterThan(100);
    // The layer is the insert; the read-back asked for the keys of the insert layer.
    const after = ae.calls[iWrite + 1];
    expect(after.args.layer_ids).toEqual([777]);
    expect(after.args.insert_comp_id).toBe(888);
    expect(after.args.keys[0]).toMatchObject({ layer_id: 777, kind: "power_pin", effect_index: 3 });
  }, 30000);

  it("takes the aspect from insert_aspect and sizes the insert comp from the source", async () => {
    storeTrack("trk_sr_2");
    const { out, ae } = await run(base("trk_sr_2", { insert_aspect: 4 / 3, fit: "fit", match_look: false, contact_sheet: false }));
    expect(out.ok).toBe(true);
    const w = ae.calls.find((c) => c.fn === "screenrepApply")!;
    expect(w.args.insert_size).toEqual([1920, 1440]);
    expect(out.aspect).toMatchObject({ used: 1.333, given: 4 / 3 });
    // No look and no sheet: the only renders are the corner check's, of the plate (never the insert comp).
    const renders = ae.calls.filter((c) => c.fn === "snapshotFrame");
    expect(renders.length).toBe(6);
    expect(renders.every((c) => c.args.comp_id === 1)).toBe(true);
    expect(w.args.look).toEqual({});
    expect(out.sheet_path).toBeUndefined();
  });

  it("passes a layer insert, switch-off, reflections and transform_pin to the host", async () => {
    storeTrack("trk_sr_3", { model: "perspective", ref_points: [[1, 1], [2, 2], [3, 3], [4, 4]] });
    const { out, ae } = await run(base("trk_sr_3", { insert: { layer: { name: "Clip" } }, plate: { name: "Plate" }, reflections: true, reflection_opacity: 70, motion_blur: "transform_pin", pin: "corner_pin", expansion_pct: 0, contact_sheet: false, white_mode: "match" }));
    expect(out.ok).toBe(true);
    const w = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(w.insert).toEqual({ layer: { index: 1, id: 101 } });
    expect(w.switch_off_source).toBe(true);
    expect(w.reflections).toMatchObject({ opacity: 70 });
    expect(w.reflections.threshold).toBeGreaterThan(0);
    expect(w.reflections.threshold).toBeLessThanOrEqual(0.98);
    expect(w.pin).toBe("corner_pin");
    expect(w.motion_blur).toBe("transform_pin");
    expect(w.transform.position).toHaveLength(6);
    expect(w.look.levels.out_white).toBeLessThanOrEqual(1);
    expect(out.receipt.mismatches).toEqual([]);
    expect(out.source_layer).toMatchObject({ id: 101 });
    expect(out.notes.join(" ")).toMatch(/duplicate of the plate/);
  });

  it("flags a reflection layer whose opacity in the read-back differs from what was written", async () => {
    storeTrack("trk_sr_4b");
    const args = base("trk_sr_4b", { plate: { name: "Plate" }, reflections: true, reflection_opacity: 70, contact_sheet: false, match_look: false });
    const clean = await run(args);
    expect(clean.out.receipt.mismatches).toEqual([]);
    const ae = fakeAe({
      breakAfter: (after) => {
        after.details.find((d: any) => d.id === 778).opacity = 40;
      },
    });
    const { out } = await run(args, ae);
    expect(out.applied).toBe(true);
    expect(out.receipt.matches).toBe(false);
    expect(out.receipt.mismatches.map((m: any) => m.path)).toContain("reflection.opacity");
  });

  it("flags a read-back that differs from what was written, without throwing", async () => {
    storeTrack("trk_sr_4");
    const ae = fakeAe({
      breakAfter: (after) => {
        after.insert_comp.width += 1;
        after.keys.items[0].props[1].numKeys -= 1;
      },
    });
    const { out } = await run(base("trk_sr_4", { contact_sheet: false }), ae);
    expect(out.applied).toBe(true);
    expect(out.receipt.matches).toBe(false);
    expect(out.receipt.mismatches.map((m: any) => m.path)).toEqual(expect.arrayContaining(["insert_comp.size", "keys.ur.numKeys"]));
  });

  it("reports a failed read-back as applied, never as an error", async () => {
    storeTrack("trk_sr_5");
    const { out } = await run(base("trk_sr_5", { contact_sheet: false }), fakeAe({ noAfter: true }));
    expect(out.applied).toBe(true);
    expect(out.receipt.matches).toBe(false);
    expect(out.receipt.mismatches[0].message).toMatch(/Do not resend/);
  });

  it("copes with renders that fail: no look, no sheet, the write still happens", async () => {
    storeTrack("trk_sr_6");
    // Nothing could be rendered, so the corners cannot be judged: refused before writing, unless the user accepts them.
    const refused = await run(base("trk_sr_6"), fakeAe({ failRenders: true }));
    expect(refused.out).toMatchObject({ ok: false, code: "corners_not_verified", outcome: "not_applied" });
    expect(refused.out.unjudged_reasons).toEqual({ not_rendered: 6 });
    expect(refused.ae.fns()).not.toContain("screenrepApply");
    const { out, ae } = await run(base("trk_sr_6", { allow_unverified_corners: true, user_instruction: ACCEPT }), fakeAe({ failRenders: true }));
    // The write happens and is kept; the corners could not be rendered, so the picture is not verified.
    expect(out.applied).toBe(true);
    expect(out.picture.checks.find((c: Out) => c.check === "corners")).toMatchObject({ verdict: "warn", unjudged_reasons: { not_rendered: 6 } });
    expect(out.accepted).toEqual({ checks: ["unverified_corners"], user_instruction: ACCEPT });
    expect(ae.calls.find((c) => c.fn === "screenrepApply")!.args.look).toEqual({});
    expect(out.measured.frames_measured).toBe(0);
    expect(out.measured.skipped.length).toBeGreaterThan(0);
    expect(out.notes.join(" ")).toMatch(/Levels not added/);
    expect(out.sheet_path).toBeUndefined();
    expect(out.notes.join(" ")).toMatch(/sheet could not be made/);
  });

  it("stops rendering at the budget and says how many frames it measured", async () => {
    storeTrack("trk_sr_7");
    const { out, ae } = await run(base("trk_sr_7", { max_renders: 2, contact_sheet: false, max_samples: 6 }));
    expect(out.ok).toBe(true);
    // max_renders caps the look measurement; the corner check's frames (here all 6 of the track) come on top.
    expect(ae.calls.filter((c) => c.fn === "snapshotFrame").length).toBeLessThanOrEqual(6);
    expect(out.measured.per_frame.length).toBeLessThanOrEqual(2);
    expect(out.measured.trimmed).toBe(true);
  });

  it("uses a given blur and insert levels, converts to linear light, and notes a sharp edge", async () => {
    storeTrack("trk_sr_8");
    const lin = fakeAe({ info: { linear_blending: true, linearize_working_space: true } });
    const { out, ae } = await run(base("trk_sr_8", { blur_px: 1.4, insert_black: 0.03, insert_white: 0.9, contact_sheet: false }), lin);
    const w = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    // The blur runs before the pin, in the insert's own pixels: 1.4 px on screen is scaled by sqrt(insert area / screen area).
    const pinScale = Math.sqrt((w.insert_size[0] * w.insert_size[1]) / polygonArea(SCREEN));
    expect(pinScale).toBeGreaterThan(1.5);
    expect(w.look.blurriness).toBeCloseTo(2.5 * 1.4 * pinScale, 1);
    expect(out.look.blur_sigma_layer_px).toBeCloseTo(1.4 * pinScale, 1);
    expect(out.measured.insert).toMatchObject({ source: "given", black: 0.03, white: 0.9 });
    expect(w.look.levels.in_black).toBeCloseTo(0.0023, 3);
    expect(out.notes.join(" ")).toMatch(/working space is linearized/);
    const sharp = await run(base("trk_sr_8", { blur_px: 0.2, contact_sheet: false }));
    expect(sharp.out.notes.join(" ")).toMatch(/no blur was added/);
    expect(sharp.ae.calls.find((c) => c.fn === "screenrepApply")!.args.look.blurriness).toBeUndefined();
  });

  it("does not convert to linear light when only the blending is linear", async () => {
    storeTrack("trk_sr_8b");
    const blendOnly = fakeAe({ info: { linear_blending: true, linearize_working_space: false } });
    const { out, ae } = await run(base("trk_sr_8b", { blur_px: 1.4, insert_black: 0.03, insert_white: 0.9, contact_sheet: false }), blendOnly);
    const w = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(w.look.levels.in_black).toBeCloseTo(0.03, 6);
    expect(out.notes.join(" ")).toMatch(/not linearized/);
  });

  it("refuses an insert layer that is the plate, and an insert that is the target comp, before measuring", async () => {
    storeTrack("trk_sr_8c");
    const samePlate = fakeAe({ info: { insert: { kind: "footage", item_id: 55, name: "Clip.mov", width: 1920, height: 1080, duration: 10, has_video: true, missing: false, pixel_aspect: 1, from_layer: { index: 2, id: 100, name: "Plate", locked: false, enabled: true, three_d: false } } } });
    const a = await run(base("trk_sr_8c", { insert: { layer: { index: 2, id: 100 } }, contact_sheet: false }), samePlate);
    expect(a.out.ok).toBe(false);
    expect(a.out.message).toMatch(/plate layer/);
    expect(a.ae.calls.some((c) => c.fn === "snapshotFrame" || c.fn === "screenrepApply")).toBe(false);
    const selfComp = fakeAe({ info: { insert: { kind: "comp", item_id: 1, name: "Main", width: W, height: H, duration: 1, has_video: true, missing: false, pixel_aspect: 1 } } });
    const b = await run(base("trk_sr_8c", { insert: { item_id: 1 }, contact_sheet: false }), selfComp);
    expect(b.out.ok).toBe(false);
    expect(b.out.message).toMatch(/itself/);
    expect(b.ae.calls.some((c) => c.fn === "snapshotFrame" || c.fn === "screenrepApply")).toBe(false);
  });

  it("measures an insert that is a comp and uses its own black and white as Levels' input", async () => {
    storeTrack("trk_sr_9");
    const comp = fakeAe({ info: { insert: { kind: "comp", item_id: 888, name: "Edit", width: 1920, height: 1080, duration: 10, has_video: true, missing: false, pixel_aspect: 1 } } });
    const { out, ae } = await run(base("trk_sr_9", { insert: { item_id: 888 }, contact_sheet: false, blur_px: 0 }), comp);
    expect(out.measured.insert.source).toBe("measured");
    expect(out.measured.insert.frames).toBe(3);
    expect(ae.calls.filter((c) => c.fn === "snapshotFrame" && c.args.comp_id === 888)).toHaveLength(3);
    // The insert's picture runs from about 10 to 170 gray levels: Input Black and White come from it.
    const w = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(w.look.levels.in_white).toBeLessThan(0.8);
    expect(w.look.levels.in_white).toBeGreaterThan(0.5);
    expect(w.look.levels.in_black).toBeLessThan(0.1);
    expect(out.measured.insert.black).toBeCloseTo(w.look.levels.in_black, 3);
  });

  it("refuses before the guard when the corners, the track or the layers are wrong", async () => {
    storeTrack("trk_sr_10");
    const refuses = async (args: Record<string, unknown>, ae = fakeAe(), re: RegExp, error?: string) => {
      const { out } = await run(args, ae);
      expect(out.ok).toBe(false);
      if (error) expect(out.error).toBe(error);
      expect(out.message).toMatch(re);
      // Only the read-only pre-check of the guard; no plate render, no second guard, no write.
      expect(ae.fns().filter((f) => f === "checkGuard").length).toBeLessThanOrEqual(1);
      expect(ae.fns()).not.toContain("snapshotFrame");
      expect(ae.fns()).not.toContain("screenrepApply");
    };
    await refuses({ ...base("trk_sr_10"), corners: [SCREEN[0], SCREEN[2], SCREEN[1], SCREEN[3]] }, fakeAe(), /do not make a quad/, "bad_args");
    await refuses(base("trk_sr_10", { ref_time: 5 }), fakeAe(), /no solved motion/, "bad_args");
    await refuses(base("trk_sr_nope"), fakeAe(), /No stored track/, "not_found");
    const small = trackOf([{ t: 0, H: identityH() }], { track_id: "trk_sr_small", comp_size: [100, 100] });
    saveTrack(small);
    await refuses(base("trk_sr_small"), fakeAe(), /comp sizes|sizes must match/, "refused");
    storeTrack("trk_sr_persp", { model: "perspective", ref_points: [[1, 1], [2, 2], [3, 3]] });
    await refuses(base("trk_sr_persp"), fakeAe(), /perspective needs 4 or more/, "refused");
    await refuses(base("trk_sr_10", { reflections: true, plate: { name: "Plate" } }), fakeAe({ info: { can_set_track_matte: false } }), /23 or later/, "refused");
    await refuses(base("trk_sr_10", { reflections: true, plate: { name: "Plate" } }), fakeAe({ info: { plate: { index: 2, id: 100, name: "Plate", locked: true, enabled: true, three_d: false } } }), /is locked/, "refused");
    await refuses(base("trk_sr_10", { insert: { layer: { name: "Clip" } } }), fakeAe({ info: { insert: { kind: "footage", item_id: 55, name: "Clip.mov", width: 1920, height: 1080, duration: 10, has_video: true, missing: false, pixel_aspect: 1, from_layer: { index: 1, id: 101, name: "Clip", locked: true, enabled: true, three_d: false } } } }), /is locked/, "refused");
    // Non-square pixels are refused only for transform_pin (a similarity on the layer transform).
    await refuses(base("trk_sr_10", { motion_blur: "transform_pin" }), fakeAe({ info: { comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 2, fps: 10, duration: 1, time: 0, work_area_start: 0, work_area_duration: 1, num_layers: 2, motion_blur: false } } }), /pixel aspect 2/, "refused");
    await refuses(base("trk_sr_10", { range: { start: 9, end: 10 } }), fakeAe(), /No frame of the track is ok/, "bad_args");
  });

  it("cuts the insert to its keys when the track did not solve the last frames (a plate whipping out of frame)", async () => {
    // Frames 0.4 and 0.5 not solved: the layer would hold the 0.3 key over a surface that is gone.
    const t = trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_sr_trim" });
    t.frames = t.frames.map((f) => (f.time > 0.35 ? { ...f, ok: false, H: null } : f));
    saveTrack(t);
    const { out, ae } = await run(base("trk_sr_trim", { match_look: false, contact_sheet: false }));
    expect(out.ok).toBe(true);
    const wr = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(wr.times).toEqual([0, 0.1, 0.2, 0.3]);
    expect(wr.trim_to_keys).toBe(true);
    expect(out.notes.join(" ")).toMatch(/after 0\.3 s \(2 frames\).*cut to its keys/);
  });

  it("writes only the track frames in the range", async () => {
    storeTrack("trk_sr_11");
    const { out, ae } = await run(base("trk_sr_11", { range: { start: 0.2, end: 0.4 }, match_look: false, contact_sheet: false }));
    expect(out.ok).toBe(true);
    const wr = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(wr.times).toEqual([0.2, 0.3, 0.4]);
    expect(wr.trim_to_keys).toBe(true);
    // The note's own wording: /range/ alone also matches the aspect note ("range 1.6-4.1").
    expect(out.notes.join(" ")).toMatch(/cut to its range/);
    // A track that covers the whole comp (10 frames of 0.1 s in a 1 s comp) needs no cut.
    saveTrack(trackOf([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_sr_whole" }));
    const full = await run(base("trk_sr_whole", { match_look: false, contact_sheet: false }));
    expect(full.ae.calls.find((c) => c.fn === "screenrepApply")!.args.trim_to_keys).toBeUndefined();
    expect(full.out.notes.join(" ")).not.toMatch(/cut to its range/);
  });

  it("keeps to the range when the screen is followed out of the frame at the track's end", async () => {
    // Moving left 20 px a frame, solved to 0.6 s where it reaches the frame's edge: followed out on 0.7-0.9 s.
    storeTrack("trk_sr_exit", { frames: trackOf(Array.from({ length: 10 }, (_, k) => ({ t: k / 10, H: k <= 6 ? rotH(0, 1, -20 * k, 0) : null }))).frames });
    const extra = { match_look: false, contact_sheet: false, allow_corner_offset: true, allow_unverified_corners: true, user_instruction: ACCEPT };
    const early = await run(base("trk_sr_exit", { range: { start: 0, end: 0.3 }, ...extra }));
    expect(early.out.ok).toBe(true);
    // The whole track (0-0.9 s) was written for this range before, the layer cut to it.
    expect(early.ae.calls.find((c) => c.fn === "screenrepApply")!.args.times).toEqual([0, 0.1, 0.2, 0.3]);
    expect(early.out.notes.join(" ")).not.toMatch(/followed out/);
    const late = await run(base("trk_sr_exit", { range: { start: 0.5, end: 0.9 }, ...extra }));
    expect(late.out.ok).toBe(true);
    expect(late.ae.calls.find((c) => c.fn === "screenrepApply")!.args.times).toEqual([0.5, 0.6, 0.7, 0.8, 0.9]);
    expect(late.out.notes.join(" ")).toMatch(/followed out at its last speed for 3 frame/);
  });

  it("re-bases the track on ref_time: at that frame the insert's corners are on the screen", async () => {
    storeTrack("trk_sr_12");
    // (The corners are SCREEN as at 0 s, the plate shows the screen moved by 0.3 s: the corner check is not what this is about.)
    const { ae } = await run(base("trk_sr_12", { ref_time: 0.3, match_look: false, contact_sheet: false, allow_corner_offset: true, user_instruction: ACCEPT }));
    const w = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    const i = w.times.findIndex((t: number) => Math.abs(t - 0.3) < 1e-9);
    const identity = buildInsertKeys({ frames: [{ time: 0, ok: true, H: identityH(), points: [], confidence: [], rms_px: 0, inliers: 4 }], refCorners: SCREEN, compSize: [W, H], insertSize: w.insert_size, expansionPct: 1, transform: false });
    expect(w.expanded.ul[i][0]).toBeCloseTo(identity.expanded.ul[0][0], 2);
    expect(w.expanded.ul[i][1]).toBeCloseTo(identity.expanded.ul[0][1], 2);
  });

  it("sends the host exactly the keys the check will compare against", async () => {
    storeTrack("trk_sr_13");
    const { out, ae } = await run(base("trk_sr_13", { match_look: false, contact_sheet: false, pin: "corner_pin", expansion_pct: 0 }));
    const w = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(w.exact).toEqual(w.expanded);
    expect(out.pin).toMatchObject({ kind: "corner_pin", values_used: "exact" });
    expect(out.receipt.mismatches).toEqual([]);
  });
});

describe("ae_track_edges", () => {
  const fakeAe = (opts: AeOpts = {}) => fakeAeBase({ follow: false, ...opts });

  const lineThrough = (a: Vec2, b: Vec2) => {
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return { c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as Vec2, dir: [(b[0] - a[0]) / l, (b[1] - a[1]) / l] as Vec2, inliers: 10, total: 10, rms: 0 };
  };
  const sides = (q: Vec2[]) => q.map((p, i) => lineThrough(p, q[(i + 1) % 4]));

  it("puts a predicted quad on the sides measured: two meet at a corner, one moves it across, none keeps it", () => {
    const pred = SCREEN.map((p) => [p[0] + 3, p[1] - 2] as Vec2);
    const all = correctQuad(pred, sides(SCREEN), 12);
    all.corners.forEach((p, k) => expect(dist(p, SCREEN[k])).toBeLessThan(1e-6));
    expect(all.from).toEqual([2, 2, 2, 2]);
    // Only the top measured: UL and UR move onto it, LR and LL stay.
    const top = correctQuad(pred, [sides(SCREEN)[0], null, null, null], 12);
    expect(top.from).toEqual([1, 1, 0, 0]);
    expect(dist(top.corners[2], pred[2])).toBe(0);
    expect(Math.abs(top.corners[0][1] - (SCREEN[0][1] + (top.corners[0][0] - SCREEN[0][0]) * ((SCREEN[1][1] - SCREEN[0][1]) / (SCREEN[1][0] - SCREEN[0][0]))))).toBeLessThan(1e-6);
    // A side measured further than the gate is not taken.
    const far = correctQuad(pred, sides(SCREEN.map((p) => [160 + (p[0] - 160) * 1.6, 100 + (p[1] - 100) * 1.6] as Vec2)), 12);
    expect(far.used).toEqual([false, false, false, false]);
    // One side: the whole quad shifted onto it, its shape kept.
    const moved = shiftOntoSide(pred, 0, sides(SCREEN));
    expect(dist(moved[2], [pred[2][0] + moved[0][0] - pred[0][0], pred[2][1] + moved[0][1] - pred[0][1]])).toBeLessThan(1e-9);
    expect(shownShare(SCREEN, W, H)).toBe(1);
    expect(shownShare(SCREEN.map((p) => [p[0] + 400, p[1]] as Vec2), W, H)).toBe(0);
  });

  it("smooths the corrections without lag: a steady drift is followed to the shot's ends, a frame's noise is not", () => {
    // A drift of 0.2 px a frame (08's was 0.1), with every fifth frame measured 2 px off.
    const rows = Array.from({ length: 40 }, (_, i) => {
      const pred = SCREEN.map((p) => [p[0], p[1]] as Vec2);
      const err = i % 5 === 2 ? 2 : 0;
      return { pred, got: pred.map((p) => [p[0] + 0.2 * i + err, p[1]] as Vec2), from: [2, 2, 2, 2] };
    });
    const sm = smoothCorrections(rows, 5);
    sm.forEach((q, i) => expect(Math.abs(q[0][0] - (SCREEN[0][0] + 0.2 * i)), `frame ${i}`).toBeLessThan(0.25));
    expect(smoothCorrections(rows, 0)[2][0][0]).toBe(rows[2].got[0][0]);
  });

  const run = (args: Record<string, unknown>, ae = fakeAe()) => tool("ae_track_edges").handler(AeTrackEdgesSchema.parse(args), ae.ctx).then((out) => ({ out: out as Out, ae }));

  it("puts a track's corners back on the surface's own sides, and follows the surface past the track's end", async () => {
    // The track says the screen drifts (1.2 px right and 0.4 px down a frame); the frames show it still. The edges win.
    // Its frame at 0.3 s is not solved: it is measured too, not left to AE to interpolate across.
    const t = trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: k === 3 ? null : rotH(0, 1, k * 1.2, k * 0.4) })), { track_id: "trk_te_1" });
    saveTrack(t);
    for (const picture of [() => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content }), () => scene(W, H, SCREEN, { sigma: 0.7, outside: 60, inside: () => 200 })]) {
      const { out, ae } = await run({ comp_id: 1, track: { track_id: "trk_te_1" }, corners: SCREEN, ref_time: 0, start: 0, end: 0.8, isolate_layers: [{ index: 2 }], expect: expectArg }, fakeAe({ picture }));
      expect(out.ok).toBe(true);
      expect(out.kind).toBe("edges");
      // Rendered on a temporary copy, removed again.
      expect(ae.fns()).toContain("planarIsolateBegin");
      expect(ae.fns()).toContain("planarIsolateEnd");
      expect(out.frames_followed).toBe(3);
      const made = loadTrack(out.track_id)!;
      expect(made.frames.filter((f) => f.ok)).toHaveLength(9);
      // The corners to pin with it: the given ones put on the sides at the reference, where the track is the identity.
      const pinned = out.corners as Vec2[];
      pinned.forEach((p, k) => expect(dist(p, SCREEN[k])).toBeLessThan(1));
      const atRef = made.frames.find((x) => x.time === 0)!;
      pinned.forEach((p) => expect(dist(applyH(atRef.H!, p)!, p)).toBeLessThan(1e-6));
      // Tracked frames within a pixel; followed ones (each frame's own measure, nothing to smooth with) within 1.5.
      for (const f of made.frames.filter((x) => x.ok)) {
        const q = pinned.map((c) => applyH(f.H!, c)!);
        q.forEach((p, k) => expect(dist(p, SCREEN[k]), `${f.time} s corner ${k}`).toBeLessThan(f.time > 0.55 ? 1.5 : 1));
      }
      // The track left the outline by up to 6.3 px (frame 0.5 s): the result says so.
      expect(out.moved.worst.max_px).toBeGreaterThan(5.5);
      expect(out.notes.join(" ")).toMatch(/moved more than 1 px onto the surface's own sides/);
      // The source track is left as it was.
      expect(loadTrack("trk_te_1")!.frames).toHaveLength(6);
    }
  });

  it("says which frames it did not measure when the budget runs out or AE stops answering, and saves nothing when none was", async () => {
    // The track drifts off a still screen (1.2 px right a frame): measured frames come back on the screen, the rest not.
    saveTrack(trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 1.2, 0) })), { track_id: "trk_te_budget" }));
    const picture = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
    const args = { comp_id: 1, track: { track_id: "trk_te_budget" }, corners: SCREEN, ref_time: 0, start: 0, end: 0.5, follow: false };
    const full = await run(args, fakeAe({ picture }));
    expect(full.out).toMatchObject({ ok: true, complete: true, frames_measured: 6 });
    // Three renders: 0-0.2 s corrected, 0.3-0.5 s kept as the source had them. It said ok and nothing else before.
    const cut = await run({ ...args, max_renders: 3 }, fakeAe({ picture }));
    expect(cut.out).toMatchObject({ ok: true, complete: false, frames_measured: 3 });
    expect(cut.out.notes[0]).toMatch(/^3 of 6 tracked frames were not measured \(0\.3-0\.5 s\): the render budget ran out .* start 0\.3/);
    expect(cut.out.next).toMatch(new RegExp(`track \\{track_id: "${cut.out.track_id}"\\}.*start 0\\.3`));
    // AE stops answering on the first render: refused, no track saved (it returned ok with a copy of the source before).
    const stuck = await run(args, fakeAe({ picture, failRenders: true, failMessage: "After Effects timed out after 600s" }));
    expect(stuck.out).toMatchObject({ ok: false, error: "not_measured" });
    expect(stuck.out.message).toMatch(/stopped responding .* ae_dialogs\. No track was saved/);
    expect(stuck.out.track_id).toBeUndefined();
  });

  it("keeps a smoothed corner within 2 px of where its two measured sides meet", () => {
    const got = SCREEN.map((p) => [p[0], p[1]] as Vec2);
    const sm = [SCREEN.map((p) => [p[0] + 5, p[1]] as Vec2)];
    const held = holdToMeasured(sm, [{ got, from: [2, 2, 1, 0] }])[0];
    expect(dist(held[0], got[0])).toBeCloseTo(2, 9);
    expect(dist(held[1], got[1])).toBeCloseTo(2, 9);
    // A corner with one side measured, or none, keeps the smoothing.
    expect(dist(held[2], sm[0][2])).toBe(0);
    expect(dist(held[3], sm[0][3])).toBe(0);
  });

  it("follows a green screen whose top leaves the frame by its sides and its markers", async () => {
    // The screen rises faster and faster: its track stops at 0.3 s, its top leaves the frame at 0.4 s. Followed on
    // its other three sides alone, its top is guessed from the frames before and lags the rise, so the insert's upper
    // part slides; its two crosses put it back.
    const rise = (t: number) => {
      const k = Math.round(t * 10);
      return -5 * k - 2.2 * k * k;
    };
    const MARKS: Vec2[] = [
      [118, 122],
      [204, 124],
    ];
    const picture = (crosses: boolean) => (time: number) => {
      const dy = rise(time);
      const q = SCREEN.map((p) => [p[0], p[1] + dy] as Vec2);
      const png = new PNG({ width: W, height: H });
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const a = phi(quadDistance(q, x + 0.5, y + 0.5) / 0.7);
          let rgb = [100 + (60 - 100) * a, 100 + (210 - 100) * a, 100 + (55 - 100) * a];
          const onCross = crosses && MARKS.some((m) => {
            const u = x + 0.5 - m[0];
            const v = y + 0.5 - dy - m[1];
            return (Math.abs(u) <= 8 && Math.abs(v) <= 1.5) || (Math.abs(v) <= 8 && Math.abs(u) <= 1.5);
          });
          if (onCross && a > 0.5) rgb = [20, 22, 20];
          png.data.set([...rgb.map((c) => Math.round(c)), 255], (y * W + x) * 4);
        }
      }
      return png;
    };
    saveTrack(trackOf([0, 1, 2, 3].map((k) => ({ t: k / 10, H: rotH(0, 1, 0, rise(k / 10)) })), { track_id: "trk_te_mk" }));
    const go = (crosses: boolean) => run({ comp_id: 1, track: { track_id: "trk_te_mk" }, corners: SCREEN, ref_time: 0, end: 0.5, smooth_frames: 0 }, fakeAe({ picture: picture(crosses) }));
    // Where the track puts a point near the screen's top, against where it is.
    const upperOff = (out: Out, t: number) => {
      const f = loadTrack(out.track_id)!.frames.find((x) => Math.abs(x.time - t) < 1e-6)!;
      const m = applyH(f.H!, [160, 60])!;
      return dist(m, [160, 60 + rise(t)]);
    };
    const marked = (await go(true)).out;
    expect(marked.ok).toBe(true);
    expect(marked.markers_found).toBe(2);
    expect(marked.frames_followed).toBe(2);
    expect(marked.notes.join(" ")).toMatch(/2 on the sides measured and the screen's markers/);
    for (const t of [0.4, 0.5]) expect(upperOff(marked, t), `${t} s with markers`).toBeLessThan(2);
    const plain = (await go(false)).out;
    expect(plain.markers_found).toBe(0);
    expect(upperOff(plain, 0.5)).toBeGreaterThan(6);
  });

  it("follows a green screen by its outline, and keeps the track where no side can be measured", async () => {
    const t = trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 2, 0) })), { track_id: "trk_te_2" });
    saveTrack(t);
    const green = () => {
      const p = scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: () => 180 });
      for (let i = 0; i < p.data.length; i += 4) if (p.data[i] > 100) p.data.set([60, 210, 55], i);
      return p;
    };
    const { out } = await run({ comp_id: 1, track: { track_id: "trk_te_2" }, corners: SCREEN, ref_time: 0, end: 0.5 }, fakeAe({ picture: green }));
    expect(out.ok).toBe(true);
    expect(out.kind).toBe("outline");
    const made = loadTrack(out.track_id)!;
    const last = made.frames.find((f) => Math.abs(f.time - 0.5) < 1e-6)!;
    (out.corners as Vec2[]).forEach((c, k) => expect(dist(applyH(last.H!, c)!, SCREEN[k])).toBeLessThan(1));
    // A plain wall: no side to measure, so the track is kept as it was and nothing is followed.
    const wall = () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 });
    const flat = await run({ comp_id: 1, track: { track_id: "trk_te_2" }, corners: SCREEN, ref_time: 0, end: 0.7 }, fakeAe({ picture: wall }));
    expect(flat.out.ok).toBe(true);
    expect(flat.out.frames_followed).toBe(0);
    expect(flat.out.notes.join(" ")).toMatch(/no side of the surface clear enough to measure/);
    const kept = loadTrack(flat.out.track_id)!.frames.find((f) => Math.abs(f.time - 0.5) < 1e-6)!;
    expect(dist(applyH(kept.H!, SCREEN[0])!, [SCREEN[0][0] + 10, SCREEN[0][1]])).toBeLessThan(0.01);
  });
});

describe("isKeyHue", () => {
  it("takes green and blue screens, not a red or pink surface", () => {
    expect(isKeyHue([138, 254, 111])).toBe(true);
    expect(isKeyHue([40, 90, 230])).toBe(true);
    expect(isKeyHue([230, 150, 140])).toBe(false);
    expect(isKeyHue([200, 60, 50])).toBe(false);
    expect(isKeyHue([120, 120, 125])).toBe(false);
  });
});

// ---------- the picture checks before the write ----------

describe("ae_screen_replace: the track gate, the user's acceptance and the corner check over the whole shot", () => {
  const stored = (id: string, frames: Array<{ t: number; H: Mat3 | null }>, extra: Partial<PlanarTrack> = {}) => {
    const t = trackOf(frames, { track_id: id, ...extra });
    saveTrack(t);
    return t;
  };
  const moving = (n: number, bad: number[] = []) => Array.from({ length: n }, (_, k) => ({ t: k / 10, H: bad.includes(k) ? null : rotH(0, 1, k * 4, k) }));
  const base = (id: string, extra: Record<string, unknown> = {}) => ({ comp_id: 1, track: { track_id: id }, corners: SCREEN, ref_time: 0, insert: { item_id: 55 }, expect: expectArg, max_samples: 4, match_look: false, contact_sheet: false, ...extra });
  const run = (args: Record<string, unknown>, ae = fakeAe()) => tool("ae_screen_replace").handler(AeScreenReplaceSchema.parse(args), ae.ctx).then((out) => ({ out: out as Out, ae }));
  const cornersCheck = (out: Out) => out.picture.checks.find((c: Out) => c.check === "corners");

  it("refuses a weak track before any render or write, with the gate and next steps", async () => {
    stored("trk_gate_1", moving(10, [3, 4, 5, 6]));
    const { out, ae } = await run(base("trk_gate_1"));
    expect(out).toMatchObject({ ok: false, code: "track_quality", outcome: "not_applied", applied: false, needs_user: true });
    expect(out.gate).toMatchObject({ check: "not_ok_share", measured: 0.4, limit: 0.1, unit: "share" });
    expect(out.next_steps.length).toBeGreaterThanOrEqual(2);
    expect(ae.fns()).not.toContain("snapshotFrame");
    expect(ae.fns()).not.toContain("screenrepApply");
  });

  it("names the longest interpolated run with its time and seconds", async () => {
    stored("trk_gate_2", moving(60, [20, 21, 22, 23, 24, 25]));
    const { out } = await run(base("trk_gate_2"));
    expect(out.code).toBe("track_quality");
    expect(out.gate).toMatchObject({ check: "longest_interpolated_run", measured_s: 0.6, limit_s: 0.5, from: 2, to: 2.5 });
  });

  it("passes a sound track and reports it as a pass in the picture", async () => {
    stored("trk_gate_3", moving(10));
    const { out } = await run(base("trk_gate_3"));
    expect(out.ok).toBe(true);
    expect(out.picture.checks.find((c: Out) => c.check === "track")).toMatchObject({ verdict: "pass" });
    expect(out.accepted).toBeUndefined();
  });

  it("warns on a track between the limits: the finding is a picture check, not a note", async () => {
    stored("trk_gate_4", moving(60, [20, 21, 22]));
    const { out } = await run(base("trk_gate_4"));
    expect(out.ok).toBe(true);
    const c = out.picture.checks.find((x: Out) => x.check === "track");
    expect(c).toMatchObject({ verdict: "warn", worst_times: [2, 2.2] });
    expect(out.picture.verdict).toBe("warn");
  });

  // A track that stopped as lost at 2 s of a 0-3.9 s range: frames 0-0.9 solved, 1-1.9 not solved.
  const endedEarly = (id: string, stop: { time: number; reason: "end" | "lost" | "cut" } = { time: 2, reason: "lost" }) =>
    stored(id, moving(20, Array.from({ length: 10 }, (_, i) => 10 + i)), {
      tracking: {
        options: {},
        range: { start: 0, end: 3.9 },
        quad: SCREEN,
        forward: { done: true, next_time: null, stop, last_points: [], last_H: identityH() },
        backward: { done: true, next_time: null, stop: { time: 0, reason: "end" }, last_points: [], last_H: identityH() },
        dropped: [],
      } as PlanarTrack["tracking"],
    });

  it("refuses a track that was lost in the middle of the shot (ended_early) before any render or write", async () => {
    endedEarly("trk_gate_e1");
    const { out, ae } = await run(base("trk_gate_e1"));
    expect(out).toMatchObject({ ok: false, code: "track_quality", outcome: "not_applied", applied: false, needs_user: true });
    expect(out.gate).toMatchObject({ check: "ended_early", covered: { from: 0, to: 0.9 }, asked: { from: 0, to: 3.9 }, missing_s: 3 });
    expect(out.report_to_user).toMatch(/missed for the last 3 s/);
    expect(out.next_steps.join(" ")).toMatch(/ae_track_join/);
    expect(ae.fns()).not.toContain("snapshotFrame");
    expect(ae.fns()).not.toContain("screenrepApply");
  });

  it("does not refuse a track that reached the end of its range, or a shorter range the caller asked for", async () => {
    endedEarly("trk_gate_e2", { time: 3.9, reason: "end" });
    expect((await run(base("trk_gate_e2"))).out.picture.checks.find((c: Out) => c.check === "coverage")).toBeUndefined();
    endedEarly("trk_gate_e3");
    const shorter = await run(base("trk_gate_e3", { range: { start: 0, end: 0.9 } }));
    expect(shorter.out.code).not.toBe("track_quality");
  });

  it("writes a track that stops at a detected cut, with the ended_at_cut warn and the covered range in the report", async () => {
    endedEarly("trk_gate_e5", { time: 2, reason: "cut" });
    const { out } = await run(base("trk_gate_e5"));
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("warn");
    expect(out.picture.checks.find((c: Out) => c.check === "ended_at_cut")).toMatchObject({ verdict: "warn", worst_times: [0, 0.9] });
    expect(out.report_to_user).toMatch(/stops at a cut at 2 s; the insert covers 0 to 0\.9 s of 0 to 3\.9 s.*if that is not a cut/);
  });

  it("accepts the short track on the user's words: written, warn, accepted echoed, the covered range reported", async () => {
    endedEarly("trk_gate_e4");
    const alone = await run(base("trk_gate_e4", { allow_weak_track: true }));
    expect(alone.out.code).toBe("needs_user_instruction");
    const said = await run(base("trk_gate_e4", { allow_weak_track: true, user_instruction: "Yes, the end of the shot does not matter" }));
    expect(said.out.ok).toBe(true);
    expect(said.ae.fns()).toContain("screenrepApply");
    expect(said.out.accepted).toEqual({ checks: ["weak_track"], user_instruction: "Yes, the end of the shot does not matter" });
    const c = said.out.picture.checks.find((x: Out) => x.check === "coverage");
    expect(c).toMatchObject({ verdict: "warn", worst_times: [0, 0.9] });
    expect(said.out.picture.verdict).toBe("warn");
    expect(said.out.report_to_user).toMatch(/insert covers 0-0\.9 s of the shot/);
  });

  it("allow_weak_track alone is refused with needs_user_instruction before anything is read; with the user's words it writes and echoes them", async () => {
    stored("trk_gate_5", moving(10, [3, 4, 5, 6]));
    const alone = await run(base("trk_gate_5", { allow_weak_track: true }));
    expect(alone.out).toMatchObject({ ok: false, code: "needs_user_instruction", outcome: "not_applied", needs_user: true });
    expect(alone.ae.calls).toEqual([]);
    const blank = await run(base("trk_gate_5", { allow_weak_track: true, user_instruction: "   " }));
    expect(blank.out.code).toBe("needs_user_instruction");
    const said = await run(base("trk_gate_5", { allow_weak_track: true, user_instruction: "Yes, go on with that track, I will fix it later" }));
    expect(said.out.ok).toBe(true);
    expect(said.ae.fns()).toContain("screenrepApply");
    expect(said.out.accepted).toEqual({ checks: ["weak_track"], user_instruction: "Yes, go on with that track, I will fix it later" });
    const c = said.out.picture.checks.find((x: Out) => x.check === "track");
    expect(c.verdict).toBe("warn");
    expect(c.summary).toMatch(/user accepted this weak track/);
  });

  // A plate with a dark rectangular screen on a textured background (no key colour), the screen the tracked quad follows.
  const textured = () => {
    const png = scene(W, H, SCREEN, { sigma: 0.7, outside: 150, inside: () => 24 });
    let seed = 99;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (quadDistance(SCREEN, x + 0.5, y + 0.5) > -2) continue;
        seed = (seed * 16807) % 2147483647;
        const v = 150 + 18 * Math.sin(x * 0.31 + y * 0.12) * Math.cos(y * 0.27) + 20 * (seed / 2147483647 - 0.5);
        png.data.set([v, v * 0.96, v * 0.9, 255], (y * W + x) * 4);
      }
    }
    return png;
  };

  it("judges a screen with no key colour by the edges its sides snap to: right corners pass, corners 12 px off are refused before writing", async () => {
    stored("trk_gate_edges", moving(6));
    const right = await run(base("trk_gate_edges"), fakeAe({ picture: textured }));
    expect(right.out.ok).toBe(true);
    expect(cornersCheck(right.out)).toMatchObject({ verdict: "pass", method: "edges" });
    expect(right.out.picture.verdict).toMatch(/^(pass|warn)$/);
    // Every corner 8 px right and 9 px down: no side lies on its edge, which used to leave the frame unjudged.
    const off = SCREEN.map((p) => [p[0] + 8, p[1] + 9] as Vec2);
    const refused = await run(base("trk_gate_edges", { corners: off }), fakeAe({ picture: textured }));
    expect(refused.out).toMatchObject({ ok: false, outcome: "not_applied" });
    expect(refused.out.message).toMatch(/off the surface's own straight edges/);
    expect(refused.ae.fns()).not.toContain("screenrepApply");
  });

  it("allow_corner_offset with the user's words is echoed as accepted, also when no corner needed it", async () => {
    stored("trk_gate_echo", moving(6));
    const said = await run(base("trk_gate_echo", { allow_corner_offset: true, user_instruction: "They are fine as they are" }), fakeAe({ picture: textured }));
    expect(said.out.ok).toBe(true);
    expect(said.out.accepted).toEqual({ checks: ["corners"], user_instruction: "They are fine as they are" });
  });

  it("allow_corner_offset alone is refused with needs_user_instruction; a refusal of the corners says the user has to accept it and how", async () => {
    stored("trk_gate_6", moving(6));
    const alone = await run(base("trk_gate_6", { allow_corner_offset: true }));
    expect(alone.out).toMatchObject({ ok: false, code: "needs_user_instruction", outcome: "not_applied" });
    expect(alone.ae.calls).toEqual([]);
    // The upper right corner 7 px in: its two sides miss the screen's edges on every frame (the plate follows the track).
    const lit = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
    const off = SCREEN.map((p, k) => (k === 1 ? ([p[0] - 5, p[1] + 5] as Vec2) : p));
    const refused = await run(base("trk_gate_6", { corners: off }), fakeAe({ picture: lit }));
    expect(refused.out.ok).toBe(false);
    expect(refused.out.outcome).toBe("not_applied");
    expect(refused.out.message).toMatch(/Only the user can accept corners off the surface/);
    expect(refused.out.message).toMatch(/allow_corner_offset: true and user_instruction set to their words/);
    expect(refused.out.message).not.toMatch(/Pass allow_corner_offset/);
    expect(refused.ae.fns()).not.toContain("screenrepApply");
    const accepted = await run(base("trk_gate_6", { corners: off, allow_corner_offset: true, user_instruction: "Pin them as they are, the plate is a mock-up" }), fakeAe({ picture: lit }));
    expect(accepted.out.ok).toBe(true);
    expect(accepted.out.accepted).toEqual({ checks: ["corners"], user_instruction: "Pin them as they are, the plate is a mock-up" });
    expect(cornersCheck(accepted.out)).toMatchObject({ verdict: "warn" });
    expect(cornersCheck(accepted.out).summary).toMatch(/user accepted these corners/);
  });

  it("checks the corners over the whole shot even with match_look and reflections off: the screen is still while the track moves", async () => {
    stored("trk_gate_7", moving(6));
    const still = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
    const { out, ae } = await run(base("trk_gate_7", { match_look: false, reflections: false }), fakeAeBase({ picture: still, follow: false }));
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/judged frames the pinned corners are more than 4 px off the surface's own edges/);
    expect(out.message).toMatch(/more than 25% of the judged frames/);
    expect(ae.calls.filter((c) => c.fn === "snapshotFrame").length).toBe(6);
    expect(ae.fns()).not.toContain("screenrepApply");
  });

  it("one frame off by 8 px of six is a warning in the picture's corners check, with its time", async () => {
    stored("trk_gate_8", moving(6));
    const picture = (t: number) => {
      const off = Math.abs(t - 0.2) < 1e-6;
      return scene(W, H, SCREEN.map((p) => [p[0] + (off ? 0 : 40 * t), p[1] + (off ? 0 : 10 * t)] as Vec2), { sigma: 0.7, outside: 36, inside: content });
    };
    const { out } = await run(base("trk_gate_8"), fakeAeBase({ picture, follow: false }));
    expect(out.ok).toBe(true);
    expect(cornersCheck(out)).toMatchObject({ check: "corners", verdict: "warn", worst_times: [0.2] });
    expect(cornersCheck(out).summary).toMatch(/1 of 6 judged frames/);
    // Not a plain note as well.
    expect(out.notes.join(" ")).not.toMatch(/px off the surface's own/);
  });

  it("skips frames where a corner lies outside the comp, and says so", async () => {
    // Moving 20 px left a frame: the upper left corner leaves the comp from the sixth frame on.
    stored("trk_gate_9", Array.from({ length: 7 }, (_, k) => ({ t: k / 10, H: rotH(0, 1, -20 * k, 0) })));
    const picture = (t: number) => scene(W, H, SCREEN.map((p) => [p[0] - 200 * t, p[1]] as Vec2), { sigma: 0.7, outside: 36, inside: content });
    const { out } = await run(base("trk_gate_9", { exit_frames: 0 }), fakeAeBase({ picture, follow: false }));
    expect(out.ok).toBe(true);
    expect(cornersCheck(out).summary).toMatch(/2 frames skipped: a pinned corner lies outside the comp/);
    expect(cornersCheck(out).verdict).toBe("pass");
  });

  it("a budget that runs out leaves the corners not_verified, never a pass", async () => {
    stored("trk_gate_10", moving(6));
    let now = 1_700_000_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => (now += 3000));
    try {
      const { out } = await run(base("trk_gate_10", { max_seconds: 5 }));
      expect(cornersCheck(out)).toMatchObject({ verdict: "not_verified" });
      expect(cornersCheck(out).not_measurable).toBeUndefined();
      expect(cornersCheck(out).summary).toMatch(/not rendered/);
      expect(out.picture.verdict).toBe("not_verified");
      expect(out.applied).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("a surface with no edge of its own is refused as corners_not_verified; the user's words let it through as a warn", async () => {
    stored("trk_gate_11", moving(6));
    const wall = () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 });
    const refused = await run(base("trk_gate_11"), fakeAeBase({ picture: wall }));
    expect(refused.out).toMatchObject({ ok: false, code: "corners_not_verified", outcome: "not_applied", applied: false, needs_user: true });
    expect(refused.out.unjudged_reasons).toEqual({ faint_edge: 6 });
    expect(refused.out.reference.corners).toHaveLength(4);
    expect(refused.out.message).toMatch(/too faint/);
    expect(refused.out.next_steps.join(" ")).toMatch(/ae_screen_draft/);
    expect(refused.out.next_steps.join(" ")).toMatch(/allow_unverified_corners: true and user_instruction set to their words/);
    expect(refused.out.corners_proof_path).toMatch(/corners_proof_/);
    expect(takeImages(refused.out)).toHaveLength(1);
    expect(refused.ae.fns()).not.toContain("screenrepApply");
    // allow_unverified_corners alone is not enough: the user's words are needed, before anything is read.
    const alone = await run(base("trk_gate_11", { allow_unverified_corners: true }), fakeAeBase({ picture: wall }));
    expect(alone.out).toMatchObject({ ok: false, code: "needs_user_instruction", outcome: "not_applied" });
    expect(alone.ae.calls).toEqual([]);
    const said = await run(base("trk_gate_11", { allow_unverified_corners: true, user_instruction: "They sit on the screen, go on" }), fakeAeBase({ picture: wall }));
    expect(said.out.ok).toBe(true);
    expect(said.out.accepted).toEqual({ checks: ["unverified_corners"], user_instruction: "They sit on the screen, go on" });
    expect(cornersCheck(said.out)).toMatchObject({ verdict: "warn", unjudged_reasons: { faint_edge: 6 } });
    expect(cornersCheck(said.out).not_measurable).toBeUndefined();
    expect(cornersCheck(said.out).summary).toMatch(/user accepted these corners although they could not be checked/);
  });

  it("a frame judged by the surface's lines is judged: no corners_not_verified on a facade", async () => {
    stored("trk_gate_lines", moving(6));
    const fac = () => facade(W, H, [1, 0, 0, 0, 1, 0, 0, 0.0025, 1]);
    const region: Vec2[] = [[160, 40], [280, 40], [280, 140], [160, 140]];
    const out = (await run(base("trk_gate_lines", { corners: region }), fakeAeBase({ picture: fac }))).out;
    expect(out.code).not.toBe("corners_not_verified");
  });

  it("says why frames were unjudged: counts per reason, the reference frame's detail, the main reason in the sentence", async () => {
    stored("trk_gate_12", moving(6));
    const wall = () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 });
    const { out } = await run(base("trk_gate_12", { allow_unverified_corners: true, user_instruction: ACCEPT }), fakeAeBase({ picture: wall }));
    const c = cornersCheck(out);
    expect(c.unjudged_reasons).toEqual({ faint_edge: 6 });
    expect(c.reference_detail).toHaveLength(4);
    expect(c.reference_detail[0]).toMatchObject({ corner: "UL", reason: "faint_edge" });
    expect(c.summary).toMatch(/6 of 6 checked frames could not be judged, mostly because the edge along the screen's sides is too faint/);
  });

  it("returns a proof image of the reference frame before writing, also on a refusal: the given corners and the corners path", async () => {
    stored("trk_gate_13", moving(6));
    const lit = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
    const off = SCREEN.map((p) => [p[0] + 8, p[1] + 9] as Vec2);
    const refused = await run(base("trk_gate_13", { corners: off }), fakeAe({ picture: lit }));
    expect(refused.out.ok).toBe(false);
    expect(refused.out.corners_proof_path).toMatch(/corners_proof_.*\.png$/);
    expect(fs.existsSync(refused.out.corners_proof_path)).toBe(true);
    expect(takeImages(refused.out)).toHaveLength(1);
    expect(refused.ae.fns()).not.toContain("screenrepApply");
    const good = await run(base("trk_gate_13"), fakeAe({ picture: lit }));
    expect(good.out.corners_proof_path).toMatch(/corners_proof_/);
    expect(takeImages(good.out).length).toBeGreaterThanOrEqual(1);
  });
});

describe("ae_screen_corners: a bad quad, two rectangles and the proof image", () => {
  const guesses = (): Vec2[] => [[84, 46], [236, 60], [240, 146], [80, 150]];
  const get = (args: Record<string, unknown>, ae = fakeAeBase({ follow: false })) => tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, ref_time: 0, ...args }), ae.ctx).then((o) => o as Out);

  it("returns ok false, code corners_not_a_quad, when the snapped corners are not a quad of sensible size", async () => {
    // A strip 5 px wide on a flat picture: nothing to snap to, so the guesses stay, and a 5 px side is no screen.
    const flat = () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 });
    const out = await get({ corners: [[100, 100], [105, 100], [105, 150], [100, 150]], preview: false }, fakeAeBase({ picture: flat, follow: false }));
    expect(out.ok).toBe(false);
    expect(out.code).toBe("corners_not_a_quad");
    expect(out.message).toMatch(/side of 5 px/);
    expect(out.message).toMatch(/do not pass these corners to ae_screen_replace/);
    expect(out.corners).toHaveLength(4);
    expect(out.read_only).toBe(true);
    // A normal screen is still ok.
    expect((await get({ corners: guesses() })).ok).toBe(true);
  });

  it("with two rectangles in the search area it returns both and takes the inner one, with a proof image", async () => {
    const two = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: () => 120, inner: { inset: 10, value: 210 } });
    const out = await get({ corners: guesses() }, fakeAeBase({ picture: two, follow: false }));
    expect(out.ok).toBe(true);
    expect(out.edge_used).toMatch(/^inner/);
    expect(out.edge_choice).toMatchObject({ chosen: "inner" });
    expect(out.candidates.map((c: Out) => [c.id, c.chosen])).toEqual([["inner", true], ["outer", false]]);
    // The chosen quad is the display's, ~10 px inside the body's, and the other candidate is the body's.
    const [inner, outer] = out.candidates;
    expect(inner.area_px).toBeLessThan(outer.area_px);
    outer.corners.forEach((c: Vec2, i: number) => expect(dist(c, SCREEN[i])).toBeLessThan(1.5));
    out.corners_snapped.forEach((c: Vec2, i: number) => expect(dist(c, inner.corners[i])).toBeLessThan(0.1));
    out.corners_snapped.forEach((c: Vec2, i: number) => expect(dist(c, SCREEN[i])).toBeGreaterThan(8));
    expect(out.notes.join(" ")).toMatch(/INNER one was taken/);
    // The proof: a small PNG of both, also returned as an image part.
    expect(fs.existsSync(out.proof_path)).toBe(true);
    expect(Math.max(PNG.sync.read(fs.readFileSync(out.proof_path)).width, PNG.sync.read(fs.readFileSync(out.proof_path)).height)).toBeLessThanOrEqual(1024);
    expect(takeImages(out)).toHaveLength(1);
    expect(takeImages(out)[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    // edge "outer" asks for the other one and finds no competition to report.
    const asked = await get({ corners: guesses(), edge: "outer" }, fakeAeBase({ picture: two, follow: false }));
    expect(asked.candidates).toBeUndefined();
    asked.corners_snapped.forEach((c: Vec2, i: number) => expect(dist(c, SCREEN[i])).toBeLessThan(1.5));
  });

  it("with one rectangle there are no candidates, and the proof of the chosen quad still comes with the result", async () => {
    const out = await get({ corners: guesses(), preview: false });
    expect(out.ok).toBe(true);
    expect(out.candidates).toBeUndefined();
    expect(out.preview_path).toBeUndefined();
    expect(fs.existsSync(out.proof_path)).toBe(true);
    expect(takeImages(out)).toHaveLength(1);
  });
});

// ---------- the picture checked after the write ----------

describe("ae_screen_replace: the picture after the write", () => {
  const stored = (id: string, n = 6, extra: Partial<PlanarTrack> = {}) => {
    const t = trackOf(Array.from({ length: n }, (_, k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: id, ...extra });
    saveTrack(t);
    return t;
  };
  const base = (id: string, extra: Record<string, unknown> = {}) => ({ comp_id: 1, track: { track_id: id }, corners: SCREEN, ref_time: 0, insert: { item_id: 55 }, expect: expectArg, max_samples: 4, match_look: false, contact_sheet: false, ...extra });
  const run = (args: Record<string, unknown>, ae = fakeAe()) => tool("ae_screen_replace").handler(AeScreenReplaceSchema.parse(args), ae.ctx).then((out) => ({ out: out as Out, ae }));
  const patch = vi.mocked(runPatchCheck);
  const png = (w: number, h: number): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-screenrep-proof-"));
    tmpDirs.push(dir);
    const file = path.join(dir, "sheet.png");
    const img = new PNG({ width: w, height: h });
    for (let i = 0; i < w * h; i++) img.data.set([40 + (i % 50), 60, 80, 255], i * 4);
    fs.writeFileSync(file, PNG.sync.write(img));
    return file;
  };
  const check = (name: string, verdict: string, summary = `${name} summary`, extra: Record<string, unknown> = {}) => ({ check: name, verdict, summary, ...extra });

  it("runs the patch check on the insert layer after the write, with the same track, the insert's in and out and 120 s", async () => {
    stored("trk_pic_1");
    const ae = fakeAe({ inOut: [0.1, 0.6] });
    let fnsAtCall: string[] = [];
    patch.mockImplementation(async () => {
      fnsAtCall = ae.fns();
      return passingPatch();
    });
    const { out } = await run(base("trk_pic_1"), ae);
    expect(out.ok).toBe(true);
    expect(patch).toHaveBeenCalledTimes(1);
    // After the write and its read-back, not inside them.
    expect(fnsAtCall.lastIndexOf("screenrepApply")).toBeGreaterThan(-1);
    expect(fnsAtCall[fnsAtCall.length - 1]).toBe("screenrepRead");
    const a = patch.mock.calls[0][0] as Record<string, any>;
    expect(a).toMatchObject({ comp_id: 1, patch_layers: [{ id: 777 }], max_seconds: 120, expect: { project_path: "<unsaved>" }, start: 0.1 });
    // The insert's out point is exclusive: the last frame is one frame before it.
    expect(a.end).toBeCloseTo(0.5, 9);
    // The screen with the overscan the insert is written with (expansion_pct 1), so pixels under the bezel are no leak.
    expect(a.region).toEqual({ kind: "polygon", points: expandQuad(SCREEN, 1) });
    // No renders for frozen grain: it does not apply to an insert.
    expect(a.grain_probes).toBe(0);
    // The track as the homographies the patch check follows: the six solved frames.
    expect(a.region_track.map((e: Out) => e.time)).toEqual(expect.arrayContaining([0, 0.5]));
    expect(a.region_track.every((e: Out) => e.homography.length === 9)).toBe(true);
    expect(a.times[0]).toBeCloseTo(0.1, 9);
    expect(a.times[a.times.length - 1]).toBeCloseTo(0.5, 9);
    expect(a.max_samples).toBeGreaterThanOrEqual(a.times.length);
  });

  it("falls back to the keys' span, and to the comp, when the read-back gives no in and out", async () => {
    stored("trk_pic_1b");
    const ae = fakeAe();
    // Remove the points from the fake's read-back.
    const ae2 = fakeAe({ inOut: undefined });
    void ae;
    patch.mockImplementation(async () => passingPatch());
    const { out } = await run(base("trk_pic_1b", { range: { start: 0.2, end: 0.4 } }), ae2);
    expect(out.ok).toBe(true);
    // The fake reports in 0 and out 1, but the track's solved frames in the range start at 0.2: nothing before them is sampled.
    const a = patch.mock.calls[0][0] as Record<string, any>;
    expect(a.start).toBeCloseTo(0.2, 9);
  });

  it("cuts the insert to the frames the track covers when the plate runs longer, and says so first (coverage)", async () => {
    // The track covers 0 to 0.5 s (6 frames of 0.1 s); the comp, and the plate layer, run 1 s. Held keys would pin the insert where the screen is not.
    stored("trk_cov_1");
    patch.mockImplementation(async () => passingPatch());
    const ae = fakeAe({ inOut: [0, 0.6] });
    const { out } = await run(base("trk_cov_1"), ae);
    const wr = ae.calls.find((c) => c.fn === "screenrepApply")!.args;
    expect(wr.trim_to_keys).toBe(true);
    expect(out.coverage).toMatchObject({ insert: [0, 0.6], plate_layer: [0, 1], track_covers: [0, 0.6], comp_duration: 1, covers_all: false });
    expect(out.expansion_pct).toBe(1);
    expect(out.coverage.sentence).toBe("The insert covers 0 to 0.6 s of the plate layer's 0 to 1 s: the track does not reach 0.6 to 1 s, so the old screen shows there and is not replaced.");
    const c = out.picture.checks.find((x: Out) => x.check === "coverage");
    expect(c).toMatchObject({ verdict: "warn", summary: out.coverage.sentence });
    expect(out.picture.verdict).toBe("warn");
    expect(out.report_to_user).toContain("coverage");
    expect(out.report_to_user).toContain("The insert covers 0 to 0.6 s of the plate layer's 0 to 1 s");
  });

  it("uses the plate layer's own in and out points as the range the insert should cover", async () => {
    stored("trk_cov_2");
    patch.mockImplementation(async () => passingPatch());
    const ae = fakeAe({ inOut: [0, 0.6], info: { plate: { index: 2, id: 100, name: "Plate", locked: false, enabled: true, three_d: false, in_point: 0, out_point: 0.6 } } });
    const { out } = await run(base("trk_cov_2", { plate: { name: "Plate" } }), ae);
    // The plate layer ends at 0.6 s: the insert covers all of it, so there is nothing to warn about and no cut.
    expect(out.coverage).toMatchObject({ plate_layer: [0, 0.6], covers_all: true });
    expect(ae.calls.find((c) => c.fn === "screenrepApply")!.args.trim_to_keys).toBeUndefined();
    expect(out.picture.checks.some((x: Out) => x.check === "coverage")).toBe(false);
  });

  it("a track that covers the whole shot is written whole: no cut, covers_all", async () => {
    patch.mockImplementation(async () => passingPatch());
    saveTrack(trackOf([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_cov_3" }));
    const ae = fakeAe({ inOut: [0, 1] });
    const { out } = await run(base("trk_cov_3"), ae);
    expect(ae.calls.find((c) => c.fn === "screenrepApply")!.args.trim_to_keys).toBeUndefined();
    expect(out.coverage).toMatchObject({ insert: [0, 1], covers_all: true });
  });

  it("does not measure past the track: the patch check samples only inside the track's solved frames, and slip is measured against the track", async () => {
    stored("trk_cov_4");
    // The insert layer as read back runs to 0.6 s; the frames of the track end at 0.5 s.
    const ae = fakeAe({ inOut: [0, 0.6] });
    patch.mockImplementation(async () => passingPatch());
    await run(base("trk_cov_4"), ae);
    const a = patch.mock.calls.at(-1)![0] as Record<string, any>;
    expect(a.slip_reference).toBe("track");
    expect(a.end).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(Math.max(...a.times)).toBeLessThanOrEqual(0.5 + 1e-9);
    // And with a read-back that still runs to the end of the comp, as when nothing cut the layer, the samples stop at the last solved frame all the same.
    const wide = fakeAe({ inOut: [0, 1] });
    await run(base("trk_cov_4"), wide);
    const b = patch.mock.calls.at(-1)![0] as Record<string, any>;
    expect(b.end).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(Math.max(...b.times)).toBeLessThanOrEqual(0.5 + 1e-9);
  });

  it("insertCoverageSpan and insertCoverageCheck: half a frame of slack, both ends, the sentence", () => {
    const whole = insertCoverageSpan({ firstKey: 0, lastKey: 0.9, fd: 0.1, compDuration: 1 });
    expect(whole).toMatchObject({ trim: false, missing_s: 0 });
    const short = insertCoverageSpan({ firstKey: 0.2, lastKey: 0.5, fd: 0.1, plateIn: 0, plateOut: 1, compDuration: 1 });
    expect(short).toMatchObject({ trim: true, plate: [0, 1], covered: [0.2, 0.6], missing_before_s: 0.2, missing_after_s: 0.4 });
    expect(insertCoverageSpan({ firstKey: 0.2, lastKey: 0.5, fd: 0.1, plateIn: 0.2, plateOut: 0.6, compDuration: 1 }).trim).toBe(false);
    // A plate layer that runs past the comp is clipped to it.
    expect(insertCoverageSpan({ firstKey: 0, lastKey: 0.9, fd: 0.1, plateIn: -3, plateOut: 9, compDuration: 1 }).plate).toEqual([0, 1]);
    expect(insertCoverageCheck({ insert: [0, 1], plate: [0, 1], fd: 0.1 })).toBeNull();
    expect(insertCoverageCheck({ insert: [0.2, 0.6], plate: [0, 1], fd: 0.1 })!.summary).toContain("the track does not reach 0 to 0.2 s or 0.6 to 1 s");
  });

  it("samples 16 spread frames plus neighbour pairs at the worst track frames: a 5 s shot and a 20 s shot", async () => {
    for (const seconds of [5, 20]) {
      const n = seconds * 10;
      const t = trackOf(Array.from({ length: n + 1 }, (_, k) => ({ t: k / 10, H: identityH() })), { track_id: `trk_pic_len_${seconds}` });
      // Four frames with a bigger expected error: the neighbour pairs go there.
      const worst = [7, Math.floor(n / 3), Math.floor(n / 2), n - 9];
      worst.forEach((k, i) => {
        (t.frames[k] as PlanarFrame).expected_px = 1 + i * 0.1;
      });
      saveTrack(t);
      const still = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
      const ae = fakeAeBase({ picture: still, follow: false, inOut: [0, seconds], comp: { duration: seconds, work_area_duration: seconds }, info: { comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: 10, duration: seconds, time: 0, work_area_start: 0, work_area_duration: seconds, num_layers: 2, motion_blur: false } } });
      patch.mockClear();
      patch.mockImplementation(async () => passingPatch());
      const { out } = await run(base(`trk_pic_len_${seconds}`), ae);
      expect(out.ok).toBe(true);
      const a = patch.mock.calls[0][0] as Record<string, any>;
      const times: number[] = a.times;
      // 16 spread + up to 4 pairs: no more than 24 distinct times, at least 16.
      expect(times.length).toBeGreaterThanOrEqual(16);
      expect(times.length).toBeLessThanOrEqual(24);
      expect(a.max_samples).toBeGreaterThanOrEqual(times.length);
      expect(times[0]).toBe(0);
      expect(times[times.length - 1]).toBeCloseTo(seconds - 0.1, 6);
      expect([...times].sort((x, y) => x - y)).toEqual(times);
      // Every worst frame is sampled with the frame next to it.
      for (const k of worst) {
        expect(times.some((x) => Math.abs(x - k / 10) < 1e-6)).toBe(true);
        expect(times.some((x) => Math.abs(x - (k + 1) / 10) < 1e-6)).toBe(true);
      }
      // The corner check's renders: a frame per 0.5 s (10 for 5 s) up to 24; the reference frame is among them.
      const rendered = ae.calls.filter((c) => c.fn === "snapshotFrame").length;
      expect(rendered).toBe(seconds === 5 ? 10 : 24);
    }
  }, 60000);

  it("maps the patch check onto the picture: pass and warn stay ok, with the picture and report_to_user first", async () => {
    stored("trk_pic_2");
    const pass = await run(base("trk_pic_2"));
    expect(pass.out.ok).toBe(true);
    expect(pass.out.picture.verdict).toBe("pass");
    expect(pass.out.picture.checks.map((c: Out) => c.check)).toEqual(["track", "corners", "slip"]);
    expect(Object.keys(pass.out).slice(0, 5)).toEqual(["ok", "applied", "picture", "report_to_user", "undo"]);
    expect(pass.out.report_to_user).toMatch(/Screen replaced and the picture check passed/);
    patch.mockImplementation(async () => passingPatch({ verdict: "warn", checks: [{ check: "slip", verdict: "warn", summary: "A faint slide at the top edge.", worst_times: [0.3] }] }));
    const warn = await run(base("trk_pic_2"));
    expect(warn.out.ok).toBe(true);
    expect(warn.out.picture.verdict).toBe("warn");
    expect(warn.out.report_to_user).toMatch(/passed with a warning: slip: A faint slide at the top edge \(at 0\.3 s\)\.$/);
    expect(Object.keys(warn.out).slice(0, 4)).toEqual(["ok", "applied", "picture", "report_to_user"]);
  });

  it("a failed patch check is picture_check_failed: written, kept, applied, first keys, one sentence for the user", async () => {
    stored("trk_pic_3");
    patch.mockImplementation(async () => passingPatch({ verdict: "fail", checks: [{ check: "slip", verdict: "fail", summary: "The insert slides 3 px against the plate.", worst_times: [0.4] }] }));
    const { out, ae } = await run(base("trk_pic_3"));
    expect(out).toMatchObject({ ok: false, code: "picture_check_failed", outcome: "applied", applied: true });
    expect(ae.fns().filter((f) => f === "screenrepApply")).toHaveLength(1);
    expect(out.picture.verdict).toBe("fail");
    expect(out.message).toMatch(/Do not retry/);
    expect(out.undo.checkpoint).toBeDefined();
    expect(out.report_to_user).toMatch(/^The insert is written and kept, but the picture check failed: slip: The insert slides 3 px against the plate \(at 0\.4 s\)\. Undo goes through the checkpoint\.$/);
    expect(Object.keys(out).slice(0, 8)).toEqual(["ok", "code", "outcome", "applied", "picture", "report_to_user", "undo", "message"]);
    // The write's own facts are still there.
    expect(out.insert.layer).toMatchObject({ id: 777 });
    expect(out.receipt.matches).toBe(true);
  });

  it("not_verified when the patch check was inconclusive, errored, or hit its budget: also picture_check_failed", async () => {
    stored("trk_pic_4");
    patch.mockImplementation(async () => passingPatch({ verdict: "inconclusive" }));
    const inconclusive = await run(base("trk_pic_4"));
    expect(inconclusive.out).toMatchObject({ ok: false, code: "picture_check_failed", applied: true });
    expect(inconclusive.out.picture.verdict).toBe("not_verified");
    expect(inconclusive.out.report_to_user).toMatch(/could not be verified/);
    patch.mockImplementation(async () => {
      throw new Error("AE did not answer");
    });
    const threw = await run(base("trk_pic_4"));
    expect(threw.out).toMatchObject({ ok: false, code: "picture_check_failed", outcome: "applied" });
    expect(threw.out.picture.checks.find((c: Out) => c.check === "patch_check").summary).toMatch(/could not be run: AE did not answer/);
    expect(threw.ae.fns()).toContain("screenrepApply");
    patch.mockImplementation(async () => passingPatch({ render_budget: { cut: true }, unmeasured_frames: [{ time: 0.4, reason: "render budget reached" }] }));
    const cut = await run(base("trk_pic_4"));
    expect(cut.out.picture.verdict).toBe("not_verified");
  });

  it("merges the corner and track checks into the same picture block, the worst verdict winning", async () => {
    stored("trk_pic_5");
    const picture = (t: number) => {
      const off = Math.abs(t - 0.2) < 1e-6;
      return scene(W, H, SCREEN.map((p) => [p[0] + (off ? 0 : 40 * t), p[1] + (off ? 0 : 10 * t)] as Vec2), { sigma: 0.7, outside: 36, inside: content });
    };
    // One frame 8 px off its edge: a warn of the corners; the patch check adds a warn of its own.
    patch.mockImplementation(async () => passingPatch({ verdict: "warn", checks: [{ check: "slip", verdict: "warn", summary: "A faint slide." }] }));
    const warned = await run(base("trk_pic_5"), fakeAeBase({ picture, follow: false }));
    expect(warned.out.ok).toBe(true);
    expect(warned.out.picture.checks.map((c: Out) => [c.check, c.verdict])).toEqual([["track", "pass"], ["corners", "warn"], ["slip", "warn"]]);
    expect(warned.out.picture.verdict).toBe("warn");
    // The same corners with a failed patch check: one block, the fail wins, the corner warn is still listed.
    patch.mockImplementation(async () => passingPatch({ verdict: "fail", checks: [{ check: "leakage", verdict: "fail", summary: "A leak." }] }));
    const failed = await run(base("trk_pic_5"), fakeAeBase({ picture, follow: false }));
    expect(failed.out).toMatchObject({ ok: false, code: "picture_check_failed" });
    expect(failed.out.picture.checks.map((c: Out) => [c.check, c.verdict])).toEqual([["track", "pass"], ["corners", "warn"], ["leakage", "fail"]]);
    // A corner check that could not be judged (a plain wall) is refused unless the user accepts it; accepted, it is a warn.
    patch.mockImplementation(async () => passingPatch());
    const wall = () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 });
    const plain = await run(base("trk_pic_5", { allow_unverified_corners: true, user_instruction: ACCEPT }), fakeAeBase({ picture: wall }));
    expect(plain.out.ok).toBe(true);
    expect(plain.out.picture.checks.find((c: Out) => c.check === "corners")).toMatchObject({ verdict: "warn" });
    expect(plain.out.picture.verdict).toBe("warn");
  });

  it("picture_check quick: the corner check and track gate only, no patch check, never better than warn", async () => {
    stored("trk_pic_6");
    const { out } = await run(base("trk_pic_6", { picture_check: "quick" }));
    expect(patch).not.toHaveBeenCalled();
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("warn");
    const skipped = out.picture.checks.find((c: Out) => c.check === "patch_check");
    expect(skipped).toMatchObject({ verdict: "warn" });
    expect(skipped.summary).toMatch(/skipped \(picture_check quick\)/);
    expect(out.report_to_user).toMatch(/passed with a warning: patch_check/);
    // A corner check that could not be completed still fails it: quick is no excuse for an unverified picture.
    let now = 1_700_000_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => (now += 3000));
    try {
      const cut = await run(base("trk_pic_6", { picture_check: "quick", max_seconds: 5 }), fakeAe());
      expect(cut.out).toMatchObject({ ok: false, code: "picture_check_failed", applied: true });
      expect(cut.out.picture.verdict).toBe("not_verified");
    } finally {
      spy.mockRestore();
    }
  });

  it("picture_check off needs the user: refused alone before anything is read; with their words no patch check is run and it says so", async () => {
    stored("trk_pic_7");
    const alone = await run(base("trk_pic_7", { picture_check: "off" }));
    expect(alone.out).toMatchObject({ ok: false, code: "needs_user_instruction", outcome: "not_applied" });
    expect(alone.ae.calls).toEqual([]);
    const said = await run(base("trk_pic_7", { picture_check: "off", user_instruction: "Skip the check, it is a draft" }));
    expect(said.out.ok).toBe(true);
    expect(patch).not.toHaveBeenCalled();
    expect(said.out.picture.verdict).toBe("warn");
    expect(said.out.picture.checks.find((c: Out) => c.check === "picture_check").summary).toMatch(/switched off on the user's instruction \("Skip the check, it is a draft"\)/);
    expect(said.out.accepted).toEqual({ checks: ["picture_check"], user_instruction: "Skip the check, it is a draft" });
  });

  it("picture_check defaults to full, and the schema takes full, quick and off only", () => {
    expect(AeScreenReplaceSchema.parse(base("x")).picture_check).toBe("full");
    expect(AeScreenReplaceSchema.parse(base("x")).check_every_s).toBe(0.5);
    expect(AeScreenReplaceSchema.safeParse(base("x", { picture_check: "sometimes" })).success).toBe(false);
    expect(AeScreenReplaceSchema.parse(base("x")).allow_weak_track).toBe(false);
  });

  it("attaches the proof sheet as an image part when it is small, and always returns proof_path", async () => {
    stored("trk_pic_8");
    const small = png(300, 120);
    patch.mockImplementation(async () => passingPatch({ contact_sheet: { path: small } }));
    const withImage = await run(base("trk_pic_8"));
    expect(withImage.out.picture.proof_path).toBe(small);
    // The corners proof (drawn before the write) comes first, then the proof sheet.
    const parts = takeImages(withImage.out);
    expect(parts).toHaveLength(2);
    expect(withImage.out.corners_proof_path).toMatch(/corners_proof_/);
    expect(parts[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(parts[1].data.length).toBeGreaterThan(100);
    // Over 1024 px on its long edge: path only.
    const big = png(1400, 100);
    patch.mockImplementation(async () => passingPatch({ contact_sheet: { path: big } }));
    const noImage = await run(base("trk_pic_8"));
    expect(noImage.out.picture.proof_path).toBe(big);
    expect(takeImages(noImage.out)).toHaveLength(1);
    // A failed check carries its proof the same way.
    patch.mockImplementation(async () => passingPatch({ verdict: "fail", checks: [{ check: "seam", verdict: "fail", summary: "Seam." }], contact_sheet: { path: small } }));
    const failed = await run(base("trk_pic_8"));
    expect(failed.out.ok).toBe(false);
    expect(takeImages(failed.out)).toHaveLength(2);
  });

  it("uses the before / after sheet as the proof when the patch check made none", async () => {
    stored("trk_pic_9");
    const { out } = await run(base("trk_pic_9", { contact_sheet: true, picture_check: "quick" }));
    expect(out.sheet_path).toBeDefined();
    expect(out.picture.proof_path).toBe(out.sheet_path);
  });

  it("tells the model in the description what picture_check_failed means", () => {
    const d = tool("ae_screen_replace").description;
    expect(d).toMatch(/picture_check_failed means the insert IS written and kept/);
    expect(d).toMatch(/do NOT retry the write/);
  });

  it("does not repeat the corner findings as notes", async () => {
    stored("trk_pic_10");
    const picture = (t: number) => {
      const off = Math.abs(t - 0.2) < 1e-6;
      return scene(W, H, SCREEN.map((p) => [p[0] + (off ? 0 : 40 * t), p[1] + (off ? 0 : 10 * t)] as Vec2), { sigma: 0.7, outside: 36, inside: content });
    };
    const { out } = await run(base("trk_pic_10"), fakeAeBase({ picture, follow: false }));
    expect(out.picture.checks.find((c: Out) => c.check === "corners").verdict).toBe("warn");
    expect(out.notes.join(" ")).not.toMatch(/px off the surface's own|pinned corners are more than/);
  });
});

// ---------- ae_screen_draft and corners_from_draft ----------

describe("ae_screen_draft", () => {
  const draftArgs = (extra: Record<string, unknown>) => ({ comp_id: 1, expect: expectArg, ...extra });
  const run = (args: Record<string, unknown>, opts: AeOpts = {}) => {
    const ae = fakeAeBase({ follow: false, ...opts });
    return inCall(ae.ctx, "ae_screen_draft", () => tool("ae_screen_draft").handler(tool("ae_screen_draft").schema.parse(args), ae.ctx), args.action !== "read").then((out) => ({ out: out as Out, ae }));
  };
  const lit = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });

  it("create: five layers in one write, corners as given, a report for the user, a proof image, a read-back in its own call", async () => {
    const draft = new DraftSim();
    const { out, ae } = await run(draftArgs({ action: "create", corners: SCREEN, time: 0.3, layer: { name: "Plate" } }), { draft, picture: lit });
    expect(out).toMatchObject({ ok: true, action: "create", applied: true, outcome: "applied", comp_id: 1, time: 0.3, corners_from: "given" });
    expect(out.corners).toEqual(SCREEN);
    expect(out.layers.UL).toMatchObject({ name: "Screen draft UL" });
    expect(Object.keys(out.layers).sort()).toEqual(["LL", "LR", "UL", "UR", "outline"]);
    expect(out.report_to_user).toMatch(/Drag the four nulls .* onto the screen's corners, at a frame where the picture is sharp, and tell me when it sits/);
    // The write and the read-back are separate evalScript calls, the write first.
    const fns = ae.fns();
    expect(fns.filter((f) => f === "screendraftCreate")).toHaveLength(1);
    expect(fns.indexOf("screendraftRead")).toBeGreaterThan(fns.indexOf("screendraftCreate"));
    expect(ae.calls.find((c) => c.fn === "screendraftCreate")!.args).toMatchObject({ comp_id: 1, time: 0.3, replace: true, plate: { name: "Plate" } });
    expect(draft.present).toBe(true);
    expect(out.proof_path).toMatch(/screen_draft_proof_/);
    expect(takeImages(out)).toHaveLength(1);
    // The proof is a frame for the user to see: the draft is left in it, unlike the frames a tool measures.
    const proofRenders = ae.calls.filter((c) => c.fn === "snapshotFrame");
    expect(proofRenders.length).toBeGreaterThan(0);
    expect(proofRenders.every((c) => c.args.hide_draft === undefined)).toBe(true);
    expect(out.receipt.matches).toBe(true);
    expect(out.next_steps.join(" ")).toMatch(/corners_from_draft: true/);
  });

  it("create: a draft that is there is moved, not doubled; replace false is passed to the host", async () => {
    const draft = new DraftSim({ corners: SCREEN });
    const moved = await run(draftArgs({ action: "create", corners: SCREEN.map((p) => [p[0] + 5, p[1]]) }), { draft, picture: lit });
    expect(moved.out.ok).toBe(true);
    expect(moved.out.created).toEqual([]);
    expect(moved.out.moved).toHaveLength(5);
    expect(draft.created).toBe(0);
    await run(draftArgs({ action: "create", corners: SCREEN, replace: false }), { draft: new DraftSim(), picture: lit }).catch(() => undefined);
    // (the host refuses; here the fake simply records the flag)
  });

  it("create from an existing insert: its pinned corners at the time, through the layer's transform", async () => {
    const pins = { ul: [80, 50], ur: [240, 56], ll: [84, 146], lr: [236, 150] };
    const extra = (fn: string, args: any) => {
      if (fn === "compSpaceChain") {
        return { time: args.time, chain: [{ name: "Phone INSERT", is_3d: false, anchor: [160, 100], position: [170, 100], scale: [100, 100], rotation: 0, animated: false }], is_3d: false, camera: false, transform_animated: false, pure_2d: true, collapse: false, layer: { index: 2, id: 777, name: "Phone INSERT" } };
      }
      if (fn === "planarKeys") {
        return {
          items: args.items.map((it: any) =>
            it.kind === "corner_pin"
              ? { layer_id: it.layer_id, found: true, props: ["ul", "ur", "ll", "lr"].map((role) => ({ role, numKeys: 0, samples: [{ time: it.times[0], value: (pins as any)[role] }] })) }
              : { layer_id: it.layer_id, found: true, effect_found: false, props: [] }
          ),
        };
      }
      return undefined;
    };
    const { out } = await run(draftArgs({ action: "create", insert_layer: { name: "Phone INSERT" }, time: 0.2 }), { draft: new DraftSim(), picture: lit, extra });
    expect(out.ok).toBe(true);
    // The layer sits 10 px right of the comp-centred identity: every corner moves by [10, 0].
    expect(out.corners).toEqual(SCREEN.map((p) => [p[0] + 10, p[1]]));
    expect(out.corners_from).toMatch(/Corner Pin of "Phone INSERT"/);
  });

  it("create with follow_track: the nulls get keys over the track's range, moved by the track re-based on the time", async () => {
    const t = trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_draft_follow" });
    saveTrack(t);
    const draft = new DraftSim();
    const { out, ae } = await run(draftArgs({ action: "create", corners: SCREEN, time: 0, follow_track: { track_id: "trk_draft_follow" } }), { draft, picture: lit });
    expect(out.ok).toBe(true);
    expect(out).toMatchObject({ follows_track: "trk_draft_follow", keys: 6, key_range: [0, 0.5] });
    const keys = ae.calls.find((c) => c.fn === "screendraftCreate")!.args.keys;
    expect(keys.times).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5]);
    expect(keys.corners[5][0]).toEqual([SCREEN[0][0] + 20, SCREEN[0][1] + 5]);
    expect(out.report_to_user).toMatch(/follows the track/);
  });

  it("create from a track's corners", async () => {
    const t = trackOf([0, 1, 2].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_draft_quad", tracking: { options: {}, range: { start: 0, end: 0.2 }, quad: SCREEN, forward: { done: true, next_time: null, stop: null, last_points: [], last_H: identityH() }, backward: { done: true, next_time: null, stop: null, last_points: [], last_H: identityH() }, dropped: [] } as any });
    saveTrack(t);
    const { out } = await run(draftArgs({ action: "create", track: { track_id: "trk_draft_quad" }, time: 0.2 }), { draft: new DraftSim(), picture: lit });
    expect(out.ok).toBe(true);
    expect(out.corners[0]).toEqual([SCREEN[0][0] + 8, SCREEN[0][1] + 2]);
  });

  it("create refuses what cannot work before writing: no expect, no corner source, a folded quad", async () => {
    const schema = tool("ae_screen_draft").schema;
    expect(schema.safeParse({ action: "create", comp_id: 1, corners: SCREEN }).success).toBe(false);
    expect(schema.safeParse({ action: "create", comp_id: 1, expect: expectArg }).success).toBe(false);
    expect(schema.safeParse({ action: "remove", comp_id: 1 }).success).toBe(false);
    expect(schema.safeParse({ action: "read", comp_id: 1 }).success).toBe(true);
    const bow = await run(draftArgs({ action: "create", corners: [SCREEN[0], SCREEN[2], SCREEN[1], SCREEN[3]] }), { draft: new DraftSim() });
    expect(bow.out).toMatchObject({ ok: false, outcome: "not_applied" });
    expect(bow.ae.fns()).not.toContain("screendraftCreate");
  });

  it("read: the corners where the nulls are, how far each moved, a proof image; all four unmoved is a warn", async () => {
    const draft = new DraftSim({ corners: SCREEN.map((p) => [p[0] + 12, p[1] + 12] as Vec2) });
    const untouched = await run({ action: "read", comp_id: 1 }, { draft, picture: lit });
    expect(untouched.out).toMatchObject({ ok: true, action: "read", read_only: true, all_unmoved: true, moved: [false, false, false, false], moved_px: [0, 0, 0, 0] });
    expect(untouched.out.warn[0]).toMatch(/None of the four nulls was moved/);
    expect(untouched.ae.fns()).not.toContain("screendraftCreate");
    expect(untouched.ae.fns()).not.toContain("screendraftRemove");
    draft.seat(SCREEN);
    const seated = await run({ action: "read", comp_id: 1, time: 0.4 }, { draft, picture: lit });
    expect(seated.out.ok).toBe(true);
    expect(seated.out.time).toBe(0.4);
    seated.out.corners.forEach((p: Vec2, k: number) => expect(dist(p, SCREEN[k])).toBeLessThan(0.01));
    expect(seated.out.moved).toEqual([true, true, true, true]);
    expect(seated.out.moved_px[0]).toBeCloseTo(Math.hypot(12, 12), 1);
    expect(seated.out.all_unmoved).toBe(false);
    expect(seated.out.warn).toBeUndefined();
    expect(seated.out.proof_path).toMatch(/screen_draft_proof_/);
    expect(takeImages(seated.out)).toHaveLength(1);
    // The corners are the ones read at the asked time.
    expect(seated.ae.calls.find((c) => c.fn === "screendraftRead")!.args).toMatchObject({ comp_id: 1, time: 0.4 });
  });

  it("read: nulls that do not make a convex quad are ok false, corners_not_a_quad, with the proof; no draft is no_draft", async () => {
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat([SCREEN[0], SCREEN[2], SCREEN[1], SCREEN[3]]);
    const bad = await run({ action: "read", comp_id: 1 }, { draft, picture: lit });
    expect(bad.out).toMatchObject({ ok: false, code: "corners_not_a_quad", outcome: "not_applied" });
    expect(bad.out.message).toMatch(/UL, UR, LR, LL/);
    expect(bad.out.proof_path).toMatch(/screen_draft_proof_/);
    const none = await run({ action: "read", comp_id: 1 }, { draft: new DraftSim() });
    expect(none.out).toMatchObject({ ok: false, code: "no_draft", outcome: "not_applied" });
    expect(none.out.message).toMatch(/ae_screen_draft/);
  });

  it("read: a track the draft follows says how far each null is from the track's path, not from where it was made", async () => {
    const t = trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_draft_follow2" });
    saveTrack(t);
    const draft = new DraftSim({ corners: SCREEN, time: 0, track: "trk_draft_follow2" });
    // At 0.5 s the track has moved the screen by [20, 5]; the user left the nulls where the keys put them.
    draft.seat(SCREEN.map((p) => [p[0] + 20, p[1] + 5] as Vec2));
    const r = await run({ action: "read", comp_id: 1, time: 0.5 }, { draft, picture: lit });
    expect(r.out).toMatchObject({ ok: true, all_unmoved: true, follows_track: "trk_draft_follow2" });
  });

  it("remove: one guarded write; no_op when there is no draft", async () => {
    const draft = new DraftSim({ corners: SCREEN });
    const gone = await run(draftArgs({ action: "remove" }), { draft });
    expect(gone.out).toMatchObject({ ok: true, action: "remove", applied: true, outcome: "applied" });
    expect(gone.out.removed).toHaveLength(5);
    expect(draft.present).toBe(false);
    const none = await run(draftArgs({ action: "remove" }), { draft });
    expect(none.out).toMatchObject({ ok: true, outcome: "no_op", removed: [] });
    expect(none.out.message).toMatch(/no screen draft/);
  });

  it("read, create and remove switch on a draft that a call hid and never showed again, and say so", async () => {
    const REPAIR = "Show screen draft again (left off by an earlier call)";
    const stale = () => {
      const d = new DraftSim({ corners: SCREEN });
      d.leftHidden();
      return d;
    };
    const d1 = stale();
    const read = await run({ action: "read", comp_id: 1, time: 0 }, { draft: d1, picture: lit });
    // read writes nothing: it reports the left-off layers and leaves them off.
    expect(d1.visible).toBe(false);
    expect(read.out.notes.join(" ")).toMatch(/switched off and marked hidden_by_tool by an earlier call that did not finish/);
    expect(read.ae.undo).toEqual([]);
    expect(read.ae.calls.every((c) => c.fn !== "screendraftShow")).toBe(true);
    const d2 = stale();
    const created = await run(draftArgs({ action: "create", corners: SCREEN, time: 0.3 }), { draft: d2, picture: lit });
    expect(d2.visible).toBe(true);
    expect(created.out.notes.join(" ")).toMatch(/left switched off/);
    expect(created.ae.undo[0]).toBe(REPAIR);
    const d3 = stale();
    const removed = await run(draftArgs({ action: "remove" }), { draft: d3 });
    expect(removed.out.notes.join(" ")).toMatch(/left switched off/);
    expect(removed.ae.undo).toEqual([REPAIR, "ae_screen_draft: remove"]);
    // A draft that was never hidden, or is hidden by a call still running here, is left as it is: no entry, no note.
    const d4 = new DraftSim({ corners: SCREEN });
    const clean = await run({ action: "read", comp_id: 1, time: 0 }, { draft: d4, picture: lit });
    expect(clean.ae.undo).toEqual([]);
    expect(clean.out.notes ?? []).toEqual([]);
  });

  it("is a member of the ae_screen family as the action draft", async () => {
    const { familyTool } = await import("../src/tool-families.js");
    const family = familyTool("ae_screen")!;
    expect(family.members.map((m) => m.action)).toEqual(["corners", "replace", "foreground", "draft"]);
    expect(JSON.stringify(family.inputJsonSchema)).toMatch(/draft_action/);
  });
});

describe("ae_screen_replace and ae_screen_corners with corners_from_draft", () => {
  const stored = (id: string, extra: Partial<PlanarTrack> = {}) => {
    const t = trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: id, ...extra });
    saveTrack(t);
    return t;
  };
  const lit = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
  const wall = () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 });
  const run = (args: Record<string, unknown>, opts: AeOpts = {}) => {
    const ae = fakeAeBase({ follow: true, ...opts });
    return inCall(ae.ctx, "ae_screen_replace", () => tool("ae_screen_replace").handler(AeScreenReplaceSchema.parse({ comp_id: 1, ref_time: 0, insert: { item_id: 55 }, expect: expectArg, max_samples: 4, match_look: false, contact_sheet: false, ...args }), ae.ctx)).then((out) => ({ out: out as Out, ae }));
  };
  const cornersCheck = (out: Out) => out.picture.checks.find((c: Out) => c.check === "corners");

  it("the schema wants corners or corners_from_draft, not neither and not both", () => {
    const base = { comp_id: 1, track: { track_id: "x" }, insert: { item_id: 55 }, expect: expectArg };
    expect(AeScreenReplaceSchema.safeParse(base).success).toBe(false);
    expect(AeScreenReplaceSchema.safeParse({ ...base, corners_from_draft: true }).success).toBe(true);
    expect(AeScreenReplaceSchema.safeParse({ ...base, corners: SCREEN, corners_from_draft: true }).success).toBe(false);
    expect(AeScreenReplaceSchema.parse({ ...base, corners: SCREEN }).keep_draft).toBe(false);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1 }).success).toBe(false);
    expect(AeScreenCornersSchema.safeParse({ comp_id: 1, corners_from_draft: true }).success).toBe(true);
  });

  it("writes the corners the user seated even where the plate has no edge to check them against: user_draft at the reference frame, and the draft is taken out", async () => {
    stored("trk_draft_1");
    const draft = new DraftSim({ corners: SCREEN.map((p) => [p[0] + 12, p[1] + 12] as Vec2) });
    draft.seat(SCREEN);
    const { out, ae } = await run({ track: { track_id: "trk_draft_1" }, corners_from_draft: true }, { draft, picture: wall });
    expect(out.ok).toBe(true);
    expect(ae.fns()).toContain("screenrepApply");
    const c = cornersCheck(out);
    expect(c).toMatchObject({ check: "corners", method: "user_draft", reference_frame: { method: "user_draft", verdict: "pass", time: 0 } });
    expect(["pass", "warn"]).toContain(c.verdict);
    expect(c.summary).toMatch(/user's own, seated on the draft rectangle/);
    // The corners that were written are the draft's: the same keys as when they are given.
    const wrote = ae.calls.find((x) => x.fn === "screenrepApply")!.args;
    const given = await run({ track: { track_id: "trk_draft_1" }, corners: SCREEN, allow_unverified_corners: true, user_instruction: ACCEPT }, { picture: wall });
    expect(wrote.exact).toEqual(given.ae.calls.find((x) => x.fn === "screenrepApply")!.args.exact);
    expect(out.draft).toMatchObject({ corners_from: "draft", removed: 5, kept: false });
    expect(draft.removed).toBe(1);
    expect(out.accepted).toBeUndefined();
    // Every frame the tool renders to measure is rendered with the draft switched off (the outline is a strong straight line that
    // does not move with the plate; guide layers show in saveFrameToPng frames): ONE hide before the first render, no toggle per
    // render, and the draft is read before it. The draft is gone by the end, so the show finds nothing to do.
    const renders = ae.calls.filter((c) => c.fn === "snapshotFrame");
    expect(renders.length).toBeGreaterThan(2);
    expect(renders.every((c) => c.args.hide_draft === undefined)).toBe(true);
    const fns = ae.fns();
    expect(fns.indexOf("screendraftRead")).toBeLessThan(fns.indexOf("screendraftHide"));
    expect(fns.indexOf("screendraftHide")).toBeLessThan(fns.indexOf("snapshotFrame"));
    expect(fns.filter((f) => f === "screendraftHide")).toHaveLength(1);
    expect(fns.filter((f) => f === "screendraftShow")).toHaveLength(1);
    expect(draft.hides).toBe(1);
  });

  it("keep_draft keeps it; a failed picture check keeps it too", async () => {
    stored("trk_draft_2");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const kept = await run({ track: { track_id: "trk_draft_2" }, corners_from_draft: true, keep_draft: true }, { draft, picture: wall });
    expect(kept.out.ok).toBe(true);
    expect(kept.out.draft).toMatchObject({ kept: true });
    expect(draft.removed).toBe(0);
    vi.mocked(runPatchCheck).mockImplementation(async () => passingPatch({ verdict: "fail", checks: [{ check: "slip", verdict: "fail", summary: "slides" }] }));
    const failed = await run({ track: { track_id: "trk_draft_2" }, corners_from_draft: true }, { draft, picture: wall });
    expect(failed.out.code).toBe("picture_check_failed");
    expect(failed.out.draft).toMatchObject({ kept: true });
    expect(failed.out.draft.why).toMatch(/seat it again/);
    // The sentence the user reads says the draft is still there.
    expect(failed.out.report_to_user).toMatch(/screen draft is still in the comp/);
    expect(kept.out.report_to_user).not.toMatch(/screen draft is still in the comp/);
    expect(draft.removed).toBe(0);
  });

  const HIDE = "Hide screen draft while measuring";
  const SHOW = "Show screen draft again";
  const WRITE = "Chroma AE MCP: replace screen";
  const REMOVE = "ae_screen_draft: remove";

  it("a successful write from the draft leaves exactly three undo entries, oldest first: hide, the write, the draft's removal", async () => {
    stored("trk_draft_u1");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const { out, ae } = await run({ track: { track_id: "trk_draft_u1" }, corners_from_draft: true }, { draft, picture: wall });
    expect(out.ok).toBe(true);
    expect(["pass", "warn"]).toContain(out.picture.verdict);
    expect(ae.undo).toEqual([HIDE, WRITE, REMOVE]);
    expect(draft.present).toBe(false);
    // Many renders, one hide.
    expect(ae.calls.filter((c) => c.fn === "snapshotFrame").length).toBeGreaterThan(2);
    expect(draft.hides).toBe(1);
  });

  it("a failed write from the draft leaves hide, the write, show: the draft is there again and on", async () => {
    stored("trk_draft_u2");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    vi.mocked(runPatchCheck).mockImplementation(async () => passingPatch({ verdict: "fail", checks: [{ check: "slip", verdict: "fail", summary: "slides" }] }));
    const { out, ae } = await run({ track: { track_id: "trk_draft_u2" }, corners_from_draft: true }, { draft, picture: wall });
    expect(out.code).toBe("picture_check_failed");
    expect(ae.undo).toEqual([HIDE, WRITE, SHOW]);
    expect(draft.present).toBe(true);
    expect(draft.visible).toBe(true);
    expect(draft.hides).toBe(1);
    expect(draft.shows).toBe(1);
  });

  it("keep_draft: hide, the write, show", async () => {
    stored("trk_draft_u3");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const { ae } = await run({ track: { track_id: "trk_draft_u3" }, corners_from_draft: true, keep_draft: true }, { draft, picture: wall });
    expect(ae.undo).toEqual([HIDE, WRITE, SHOW]);
    expect(draft.visible).toBe(true);
  });

  it("a write with corners the caller gave and no draft in the comp: no undo entry but the write, and no show", async () => {
    stored("trk_draft_u4");
    const { out, ae } = await run({ track: { track_id: "trk_draft_u4" }, corners: SCREEN, allow_unverified_corners: true, user_instruction: ACCEPT }, { picture: wall });
    expect(out.ok).toBe(true);
    expect(ae.undo).toEqual([WRITE]);
    expect(ae.fns()).not.toContain("screendraftShow");
  });

  it("the draft comes back when a measuring render fails: hide, show, nothing else", async () => {
    stored("trk_draft_u5");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const { ae } = await run({ track: { track_id: "trk_draft_u5" }, corners_from_draft: true }, { draft, picture: wall, failRenderOn: (n) => n === 3 }).then(
      (r) => r,
      (err) => ({ out: err as Out, ae: null })
    );
    void ae;
    expect(draft.present).toBe(true);
    expect(draft.visible).toBe(true);
    expect(draft.hides).toBe(1);
    expect(draft.shows).toBe(1);
  });

  it("the draft comes back when the tool throws", async () => {
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const ae = fakeAeBase({ follow: false, draft, picture: lit, extra: (fn) => (fn === "planarComp" ? undefined : undefined) });
    await expect(
      inCall(ae.ctx, "ae_screen_corners", async () => {
        const args = AeScreenCornersSchema.parse({ comp_id: 1, corners_from_draft: true, ref_time: 0, preview: false });
        await tool("ae_screen_corners").handler(args, ae.ctx);
        throw new Error("the tool failed after its render");
      }, true)
    ).rejects.toThrow(/the tool failed after its render/);
    expect(ae.undo).toEqual([HIDE, SHOW]);
    expect(draft.visible).toBe(true);
  });

  it("ae_screen_corners from the draft (no isolate_layers) only reads: the draft is not switched off, no undo entry, and the result warns", async () => {
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const ae = fakeAeBase({ follow: false, draft, picture: lit });
    const out = await inCall(ae.ctx, "ae_screen_corners", () => tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, corners_from_draft: true, ref_time: 0, preview: false }), ae.ctx), false);
    expect(out.ok).toBe(true);
    expect(ae.undo).toEqual([]);
    expect(draft.hides).toBe(0);
    expect(draft.visible).toBe(true);
    expect(ae.fns().filter((f) => f === "screendraftScan")).toHaveLength(1);
    expect(out.warnings).toEqual([expect.objectContaining({ code: "screen_draft_visible" })]);
  });

  it("a draft left off by a call that never finished is taken over by the next measuring call, which says so; the write still leaves three entries", async () => {
    stored("trk_draft_u6");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    draft.leftHidden();
    const { out, ae } = await run({ track: { track_id: "trk_draft_u6" }, corners_from_draft: true }, { draft, picture: wall });
    expect(out.ok).toBe(true);
    expect(out.notes.join(" ")).toMatch(/left switched off by an earlier call that did not finish/);
    expect(ae.undo).toEqual([HIDE, WRITE, REMOVE]);
    expect(draft.present).toBe(false);
  });

  it("a stale hide is switched on again when the measuring call keeps the draft", async () => {
    stored("trk_draft_u7");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    draft.leftHidden();
    const { out } = await run({ track: { track_id: "trk_draft_u7" }, corners_from_draft: true, keep_draft: true }, { draft, picture: wall });
    expect(out.notes.join(" ")).toMatch(/left switched off by an earlier call/);
    expect(draft.visible).toBe(true);
  });

  it("the rest of the shot is still checked: a track that leaves the edges is refused even with the user's corners at the reference frame", async () => {
    stored("trk_draft_3");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    // One still picture while the track moves the screen: the corners sit on the edges at 0 s only.
    const { out, ae } = await run({ track: { track_id: "trk_draft_3" }, corners_from_draft: true }, { draft, picture: lit, follow: false });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/judged frames the pinned corners are more than 4 px off/);
    expect(ae.fns()).not.toContain("screenrepApply");
    expect(draft.removed).toBe(0);
  });

  it("refuses a track that was made from another frame, naming ae_track_multi with the time and the corners; nothing is written", async () => {
    stored("trk_draft_4", { ref_time: 0 });
    const draft = new DraftSim({ corners: SCREEN, time: 0.3 });
    draft.seat(SCREEN);
    const { out, ae } = await run({ track: { track_id: "trk_draft_4" }, corners_from_draft: true, ref_time: 0.3 }, { draft, picture: lit });
    expect(out).toMatchObject({ ok: false, code: "track_from_other_corners", outcome: "not_applied", applied: false, track_ref_time: 0, draft_time: 0.3 });
    expect(out.corners).toEqual(SCREEN);
    expect(out.next_steps.join(" ")).toMatch(/ae_track_multi/);
    expect(out.next_steps.join(" ")).toContain("ref_time: 0.3");
    expect(out.next_steps.join(" ")).toContain(JSON.stringify(SCREEN));
    expect(ae.fns()).not.toContain("screenrepApply");
    expect(draft.removed).toBe(0);
  });

  it("defaults ref_time to the playhead, where the user left it", async () => {
    stored("trk_draft_5", { ref_time: 0 });
    const draft = new DraftSim({ corners: SCREEN, time: 0 });
    draft.seat(SCREEN);
    const info = { comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: 10, duration: 1, time: 0.2, work_area_start: 0, work_area_duration: 1, num_layers: 2, motion_blur: false } };
    const { out, ae } = await run({ track: { track_id: "trk_draft_5" }, corners_from_draft: true, ref_time: undefined }, { draft, picture: wall, comp: { time: 0.2 }, info });
    // The playhead is at 0.2 s and the track's own reference frame is 0: that is another frame.
    expect(out.code).toBe("track_from_other_corners");
    expect(ae.calls.find((c) => c.fn === "screendraftRead")!.args.time).toBe(0.2);
  });

  it("does not replace an insert in place and does not make a second one silently: insert_exists", async () => {
    stored("trk_draft_6");
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const layers = [{ index: 1, id: 777, name: "Clip.mov INSERT", locked: false, enabled: true, three_d: false }];
    const { out, ae } = await run({ track: { track_id: "trk_draft_6" }, corners_from_draft: true }, { draft, picture: lit, comp: { layers } });
    expect(out).toMatchObject({ ok: false, code: "insert_exists", outcome: "not_applied", needs_user: true, existing_layer: { id: 777 } });
    expect(out.next_steps.join(" ")).toMatch(/another name/);
    expect(ae.fns()).not.toContain("screenrepApply");
    const named = await run({ track: { track_id: "trk_draft_6" }, corners_from_draft: true, name: "Clip fixed" }, { draft, picture: wall, comp: { layers } });
    expect(named.out.ok).toBe(true);
  });

  it("no draft, or one that is not a quad, is refused with the draft's own code", async () => {
    stored("trk_draft_7");
    const none = await run({ track: { track_id: "trk_draft_7" }, corners_from_draft: true }, { draft: new DraftSim(), picture: wall });
    expect(none.out).toMatchObject({ ok: false, code: "no_draft", outcome: "not_applied" });
    const bow = new DraftSim({ corners: SCREEN });
    bow.seat([SCREEN[0], SCREEN[2], SCREEN[1], SCREEN[3]]);
    const bad = await run({ track: { track_id: "trk_draft_7" }, corners_from_draft: true }, { draft: bow, picture: wall });
    expect(bad.out).toMatchObject({ ok: false, code: "corners_not_a_quad", outcome: "not_applied" });
    expect(bad.ae.fns()).not.toContain("screenrepApply");
  });

  it("ae_screen_corners takes its guesses from the draft and snaps them to the edges", async () => {
    const draft = new DraftSim({ corners: SCREEN, time: 0 });
    draft.seat(SCREEN.map((p) => [p[0] + 3, p[1] - 2] as Vec2));
    const ae = fakeAeBase({ follow: false, draft });
    const out = (await tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, ref_time: 0, corners_from_draft: true }), ae.ctx)) as Out;
    expect(out.ok).toBe(true);
    out.corners_snapped.forEach((p: Vec2, k: number) => expect(dist(p, SCREEN[k])).toBeLessThan(2));
    expect(out.corners[0].guess).toEqual([SCREEN[0][0] + 3, SCREEN[0][1] - 2]);
    expect(out.notes.join(" ")).toMatch(/screen draft's corners/);
    const none = (await tool("ae_screen_corners").handler(AeScreenCornersSchema.parse({ comp_id: 1, ref_time: 0, corners_from_draft: true }), fakeAeBase({ follow: false, draft: new DraftSim() }).ctx)) as Out;
    expect(none).toMatchObject({ ok: false, code: "no_draft" });
  });

  it("a frame the corner check cannot judge is still refused when the corners are given, and the refusal points at the draft", async () => {
    stored("trk_draft_8");
    const { out } = await run({ track: { track_id: "trk_draft_8" }, corners: SCREEN }, { picture: wall });
    expect(out.code).toBe("corners_not_verified");
    expect(out.next_steps[0]).toMatch(/ae_screen_draft \(action create, comp_id 1, layer: the plate, corners/);
  });
});

describe("the draft with portrait, rotated and mirrored quads", () => {
  const rot = (pts: Vec2[], deg: number, about: Vec2): Vec2[] => {
    const a = (deg * Math.PI) / 180;
    return pts.map((p) => [about[0] + (p[0] - about[0]) * Math.cos(a) - (p[1] - about[1]) * Math.sin(a), about[1] + (p[0] - about[0]) * Math.sin(a) + (p[1] - about[1]) * Math.cos(a)] as Vec2);
  };
  const read = (draft: DraftSim, comp: Record<string, unknown> = {}) =>
    tool("ae_screen_draft").handler(tool("ae_screen_draft").schema.parse({ action: "read", comp_id: 1 }), fakeAeBase({ follow: false, draft, comp }).ctx).then((o) => o as Out);

  it("reads portrait, rotated and perspective quads in a 1080 x 1920 comp, and landscape ones too", async () => {
    const comp = { width: 1080, height: 1920 };
    const portrait: Vec2[] = [[300, 500], [700, 500], [700, 1400], [300, 1400]];
    const shapes: Vec2[][] = [portrait, [[200, 400], [900, 400], [900, 800], [200, 800]], rot(portrait, 37, [500, 950]), rot(portrait, 90, [500, 950]), rot(portrait, 180, [500, 950]), [[300, 500], [760, 560], [700, 1500], [250, 1300]]];
    for (const q of shapes) {
      const d = new DraftSim({ corners: portrait.map((p) => [p[0] + 9, p[1]] as Vec2) });
      d.seat(q);
      const out = await read(d, comp);
      expect(out.ok, JSON.stringify(q)).toBe(true);
      out.corners.forEach((p: Vec2, k: number) => expect(dist(p, q[k])).toBeLessThan(0.01));
    }
  });

  it("a mirrored seating (anticlockwise on screen) is said plainly, not accepted and not reordered", async () => {
    const d = new DraftSim({ corners: SCREEN });
    d.seat([SCREEN[1], SCREEN[0], SCREEN[3], SCREEN[2]]);
    const out = await read(d);
    expect(out).toMatchObject({ ok: false, code: "draft_mirrored", outcome: "not_applied", mirrored: true });
    expect(out.message).toMatch(/MIRRORED/);
    expect(out.message).toMatch(/UL and UR is the top of the picture/);
    // The same through ae_screen_replace with corners_from_draft: refused, nothing written.
    saveTrack(trackOf([0, 1, 2].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_mirror" }));
    const ae = fakeAeBase({ draft: d, picture: () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 }) });
    const r = (await tool("ae_screen_replace").handler(AeScreenReplaceSchema.parse({ comp_id: 1, track: { track_id: "trk_mirror" }, corners_from_draft: true, ref_time: 0, insert: { item_id: 55 }, expect: expectArg, match_look: false, contact_sheet: false }), ae.ctx)) as Out;
    expect(r).toMatchObject({ ok: false, code: "draft_mirrored" });
    expect(ae.fns()).not.toContain("screenrepApply");
  });

  it("create's report names the top edge", async () => {
    const ae = fakeAeBase({ follow: false, draft: new DraftSim() });
    const out = (await tool("ae_screen_draft").handler(tool("ae_screen_draft").schema.parse({ action: "create", comp_id: 1, corners: SCREEN, expect: expectArg }), ae.ctx)) as Out;
    expect(out.report_to_user).toMatch(/The edge between UL and UR .* is the TOP of the picture/);
  });

  it("says how a landscape picture is fitted into a portrait screen: the default fill crops it, fit shows it with bars", async () => {
    saveTrack(trackOf([0, 1, 2].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_portrait" }));
    const portrait: Vec2[] = [[100, 20], [160, 20], [160, 180], [100, 180]];
    const call = (extra: Record<string, unknown>) =>
      tool("ae_screen_replace")
        .handler(AeScreenReplaceSchema.parse({ comp_id: 1, track: { track_id: "trk_portrait" }, corners: portrait, ref_time: 0, insert: { item_id: 55 }, expect: expectArg, match_look: false, contact_sheet: false, allow_unverified_corners: true, user_instruction: ACCEPT, ...extra }), fakeAeBase({ picture: () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 }) }).ctx)
        .then((o) => o as Out);
    const fill = await call({});
    expect(fill.ok).toBe(true);
    expect(fill.insert.fit_result).toMatchObject({ mode: "fill" });
    expect(fill.insert.fit_result.shown_share_pct).toBeLessThan(40);
    expect(fill.notes.join(" ")).toMatch(/landscape .* the screen is portrait .* fit "fill" .* cropped at its sides/);
    const fit = await call({ fit: "fit" });
    expect(fit.notes.join(" ")).toMatch(/fit "fit" all of the insert is shown/);
  });
});

describe("Ask first", () => {
  const settings = (on: boolean) => ({ get: () => ({ plan: { ask_first: on } }) }) as any;
  const run = (args: Record<string, unknown>, ask: boolean, opts: AeOpts = {}) => {
    const ae = fakeAeBase({ follow: true, ...opts });
    ae.ctx.settings = settings(ask);
    const logs: string[] = [];
    ae.ctx.log = (_l: string, m: string) => logs.push(m);
    return tool("ae_screen_replace").handler(AeScreenReplaceSchema.parse({ comp_id: 1, track: { track_id: "trk_ask" }, ref_time: 0, insert: { item_id: 55 }, expect: expectArg, match_look: false, contact_sheet: false, ...args }), ae.ctx).then((o) => ({ out: o as Out, ae, logs }));
  };
  const lit = () => scene(W, H, SCREEN, { sigma: 0.7, outside: 36, inside: content });
  beforeAll(() => {
    saveTrack(trackOf([0, 1, 2, 3, 4, 5].map((k) => ({ t: k / 10, H: rotH(0, 1, k * 4, k) })), { track_id: "trk_ask" }));
  });

  it("on: corners the model chose are not written even when the check would pass; the refusal says how to make the draft, and the log shows it", async () => {
    const { out, ae, logs } = await run({ corners: SCREEN }, true, { picture: lit });
    expect(out).toMatchObject({ ok: false, code: "ask_first_draft", outcome: "not_applied", applied: false, needs_user: true });
    expect(out.next_steps.join(" ")).toMatch(/ae_screen_draft \(action create, comp_id 1/);
    expect(out.next_steps.join(" ")).toMatch(/corners_from_draft: true/);
    expect(out.next_steps.join(" ")).toMatch(/accept_corners: true and user_instruction set to their words/);
    expect(ae.calls).toEqual([]);
    expect(logs.join(" ")).toMatch(/Screen draft needed/);
  });

  it("on: corners from the draft pass, and so do corners the user said are fine", async () => {
    const draft = new DraftSim({ corners: SCREEN });
    draft.seat(SCREEN);
    const fromDraft = await run({ corners_from_draft: true }, true, { draft, picture: () => scene(W, H, SCREEN, { outside: 110, inside: () => 110 }) });
    expect(fromDraft.out.ok).toBe(true);
    const said = await run({ corners: SCREEN, accept_corners: true, user_instruction: "They are fine" }, true, { picture: lit, follow: false });
    expect(said.out.code).not.toBe("ask_first_draft");
  });

  it("on: a user_instruction given for another flag does not pass the gate; accept_corners with the words does; accept_corners alone is needs_user_instruction", async () => {
    const weak = await run({ corners: SCREEN, allow_weak_track: true, user_instruction: "ok, use the shaky track" }, true, { picture: lit });
    expect(weak.out).toMatchObject({ ok: false, code: "ask_first_draft", outcome: "not_applied", applied: false });
    expect(weak.ae.calls).toEqual([]);
    const plain = await run({ corners: SCREEN, user_instruction: "go ahead" }, true, { picture: lit });
    expect(plain.out.code).toBe("ask_first_draft");
    const ok = await run({ corners: SCREEN, accept_corners: true, user_instruction: "Those corners are fine" }, true, { picture: lit, follow: true });
    expect(ok.out.code).not.toBe("ask_first_draft");
    expect(ok.out.accepted?.checks).toContain("chosen_corners");
    const bare = await run({ corners: SCREEN, accept_corners: true }, true, { picture: lit });
    expect(bare.out).toMatchObject({ ok: false, code: "needs_user_instruction", outcome: "not_applied" });
    expect(bare.ae.calls).toEqual([]);
  });

  it("on: a user_instruction that passes the Ask first gate does not switch off the corner check: corners 12 px off are still measured and refused", async () => {
    const off = SCREEN.map((p) => [p[0] + 12, p[1] + 12] as Vec2);
    const said = await run({ corners: off, accept_corners: true, user_instruction: "They are the corners to use" }, true, { picture: lit, follow: true });
    expect(said.out.code).not.toBe("ask_first_draft");
    expect(said.out).toMatchObject({ ok: false, outcome: "not_applied" });
    expect(said.out.message).toMatch(/off the surface's own straight edges/);
    expect(said.out.message).toMatch(/allow_corner_offset: true and user_instruction set to their words/);
    expect(said.ae.fns()).not.toContain("screenrepApply");
    // Only allow_corner_offset (with its own words) accepts a measured offset.
    const accepted = await run({ corners: off, accept_corners: true, user_instruction: "Pin them as they are", allow_corner_offset: true }, true, { picture: lit, follow: true });
    expect(accepted.out.code).not.toBe("ask_first_draft");
    expect(accepted.out.accepted?.checks).toContain("corners");
  });

  it("off: the behaviour is as before: right corners are written", async () => {
    const { out } = await run({ corners: SCREEN }, false, { picture: lit, follow: true });
    expect(out.code).not.toBe("ask_first_draft");
    expect(out.applied).toBe(true);
  });
});
