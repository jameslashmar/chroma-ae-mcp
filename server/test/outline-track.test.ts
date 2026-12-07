import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { buildOutline, edgeOffset, fitOutline, largestComponent, OutlineDirection, outlinePolygon, resampleClosed, traceBoundary, type OutlineModel } from "../src/tools/ext/outline-track.js";
import { flagPathJumps } from "../src/tools/ext/planar.js";
import { applyH, identityH, invertH, mulH, solveModel, type Mat3, type PlanarTrack, type Vec2 } from "../src/tools/ext/planar-math.js";
import { imgToCompH } from "../src/tools/ext/region-track.js";
import { keyStrength, sampleKey, type ScreenKey } from "../src/tools/ext/screen-track.js";
import { toGray, type GrayImage } from "../src/tools/ext/track.js";

// ---------- a green cut-out (a cloud of circles) on a greenish background, drawn under a known motion ----------

const W = 320;
const H = 240;
type Circle = [number, number, number];
const CLOUD: Circle[] = [
  [150, 100, 34],
  [190, 92, 30],
  [222, 120, 26],
  [188, 142, 32],
  [140, 136, 26],
  [118, 112, 18],
];
const DISC: Circle[] = [[170, 118, 60]];
const QUAD: Vec2[] = [
  [100, 58],
  [250, 58],
  [250, 176],
  [100, 176],
];
const inShape = (shape: Circle[], p: Vec2) => shape.some(([cx, cy, r]) => (p[0] - cx) ** 2 + (p[1] - cy) ** 2 < r * r);

interface Draw {
  light?: number;
  hand?: boolean;
  blurX?: number;
  gone?: boolean;
  shape?: Circle[];
}

/** Image px, pixel i's centre at i; 4x4 supersampled, `blurX` px of horizontal motion blur. */
function render(Hm: Mat3, d: Draw = {}): PNG {
  const inv = invertH(Hm)!;
  const shape = d.shape ?? CLOUD;
  const light = d.light ?? 1;
  const blur = d.blurX ?? 0;
  const subs = blur > 0 ? 5 : 1;
  const png = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          for (let t = 0; t < subs; t++) {
            const px = x - 0.375 + sx * 0.25 + (subs > 1 ? (t / (subs - 1) - 0.5) * blur : 0);
            const py = y - 0.375 + sy * 0.25;
            const p = applyH(inv, [px, py]) as Vec2;
            let c: number[];
            if (d.hand && px > 172 && px < 196 && py > 150 && py < 230) c = [205, 150, 120];
            else if (!d.gone && inShape(shape, p)) c = [60 * light, 190 * light, 50 * light];
            else c = [50 + 20 * Math.sin(0.21 * px) * Math.cos(0.17 * py), 80 + 25 * Math.sin(0.13 * px + 0.07 * py), 40 + 10 * Math.cos(0.3 * py)];
            r += Math.min(255, c[0]);
            g += Math.min(255, c[1]);
            b += Math.min(255, c[2]);
            n++;
          }
        }
      }
      const i = (y * W + x) * 4;
      png.data[i] = Math.round(r / n);
      png.data[i + 1] = Math.round(g / n);
      png.data[i + 2] = Math.round(b / n);
      png.data[i + 3] = 255;
    }
  }
  return png;
}

const C: Vec2 = [170, 118];
const about = (M: Mat3): Mat3 => mulH([1, 0, C[0], 0, 1, C[1], 0, 0, 1], mulH(M, [1, 0, -C[0], 0, 1, -C[1], 0, 0, 1]));
/** A board turning about a vertical axis (perspective), rotating a little in its plane and moving. */
const motion = (k: number): Mat3 => {
  const a = (1.5 * k * Math.PI) / 180;
  const s = 1 + 0.008 * k;
  return mulH([1, 0, 2.5 * k, 0, 1, 1.2 * k, 0, 0, 1], about([s * Math.cos(a), -s * Math.sin(a), 0, s * Math.sin(a), s * Math.cos(a), 0, 0.0004 * k, 0.0001 * k, 1]));
};
const quadErr = (a: Mat3, b: Mat3, q: Vec2[] = QUAD) => q.reduce((t, c) => t + Math.hypot((applyH(a, c) as Vec2)[0] - (applyH(b, c) as Vec2)[0], (applyH(a, c) as Vec2)[1] - (applyH(b, c) as Vec2)[1]), 0) / q.length;

const allowedBox = (x0: number, y0: number, x1: number, y1: number) => {
  const m = new Float32Array(W * H);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 1;
  return m;
};
const AREA = allowedBox(70, 40, 280, 205);
const BUILD = { spacingPx: 3, searchPx: 6 };
const FIT = { searchPx: 12, refinePx: 6, minPoints: 30, corners: QUAD };

function refModel(d: Draw = {}): { key: ScreenKey; model: OutlineModel } {
  const ref = render([1, 0, 0, 0, 1, 0, 0, 0, 1], d);
  const key = sampleKey(ref, QUAD)!;
  return { key, model: buildOutline(ref, key, AREA, BUILD) };
}
const strengthOf = (png: PNG, key: ScreenKey): GrayImage => keyStrength(png, key, [0, 0, W - 1, H - 1]);

describe("outline tracks: boundary, components, resampling", () => {
  it("traces a component's outer boundary in order, around its holes", () => {
    const w = 9;
    const h = 7;
    const m = new Uint8Array(w * h);
    for (let y = 1; y <= 5; y++) for (let x = 2; x <= 6; x++) m[y * w + x] = 1;
    m[3 * w + 4] = 0; // a hole
    const b = traceBoundary(m, w, h);
    expect(b[0]).toEqual([2, 1]);
    // The ring of a 5 x 5 square: 16 pixels, each once, each next to the last.
    expect(b).toHaveLength(16);
    expect(new Set(b.map((p) => p.join(","))).size).toBe(16);
    for (let i = 0; i < b.length; i++) {
      const a = b[i];
      const n = b[(i + 1) % b.length];
      expect(Math.max(Math.abs(a[0] - n[0]), Math.abs(a[1] - n[1]))).toBe(1);
    }
    expect(b.some((p) => p[0] === 4 && p[1] === 3)).toBe(false);
    expect(traceBoundary(new Uint8Array(w * h), w, h)).toEqual([]);
    const one = new Uint8Array(w * h);
    one[2 * w + 3] = 1;
    expect(traceBoundary(one, w, h)).toEqual([[3, 2]]);
  });

  it("walks a one-pixel neck both ways and closes where it started", () => {
    // Two blocks joined by a one-pixel bridge: the bridge's pixels are on the boundary twice.
    const w = 12;
    const h = 5;
    const m = new Uint8Array(w * h);
    for (let y = 1; y <= 3; y++) for (let x = 1; x <= 3; x++) m[y * w + x] = 1;
    for (let y = 1; y <= 3; y++) for (let x = 8; x <= 10; x++) m[y * w + x] = 1;
    for (let x = 4; x <= 7; x++) m[2 * w + x] = 1;
    const b = traceBoundary(m, w, h);
    expect(b[0]).toEqual([1, 1]);
    const bridge = b.filter((p) => p[1] === 2 && p[0] >= 4 && p[0] <= 7);
    expect(bridge).toHaveLength(8);
    expect(b.some((p) => p[0] === 10 && p[1] === 3)).toBe(true);
  });

  it("keeps the largest 8-connected component", () => {
    const w = 10;
    const h = 6;
    const m = new Uint8Array(w * h);
    m[1 * w + 1] = 1;
    m[2 * w + 2] = 1; // diagonal neighbours: one component of 2
    for (let y = 1; y <= 4; y++) for (let x = 5; x <= 7; x++) m[y * w + x] = 1;
    const c = largestComponent(m, w, h);
    expect(c.area).toBe(12);
    expect(c.mask[1 * w + 1]).toBe(0);
    expect(c.mask[2 * w + 6]).toBe(1);
    expect(largestComponent(new Uint8Array(4), 2, 2).area).toBe(0);
  });

  it("resamples a closed outline evenly", () => {
    const sq: Vec2[] = [];
    for (let x = 0; x < 10; x++) sq.push([x, 0]);
    for (let y = 0; y < 10; y++) sq.push([10, y]);
    for (let x = 10; x > 0; x--) sq.push([x, 10]);
    for (let y = 10; y > 0; y--) sq.push([0, y]);
    const r = resampleClosed(sq, 2);
    expect(r).toHaveLength(20);
    for (let i = 0; i < r.length; i++) {
      const a = r[i];
      const b = r[(i + 1) % r.length];
      expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeCloseTo(2, 5);
    }
    expect(resampleClosed([[0, 0], [1, 1]], 1)).toEqual([[0, 0], [1, 1]]);
    // Never fewer than 16 points.
    expect(resampleClosed(sq, 100)).toHaveLength(16);
  });

  it("finds the edge half way between the levels on either side, whatever the surface's own light", () => {
    const g: GrayImage = { width: 100, height: 20, data: new Float32Array(100 * 20) };
    const at = (inside: number, outside: number) => {
      for (let y = 0; y < 20; y++) {
        for (let x = 0; x < 100; x++) {
          // An edge at x = 50.3, a 1 px ramp.
          const f = Math.min(1, Math.max(0, x - 49.8));
          g.data[y * 100 + x] = inside * (1 - f) + outside * f;
        }
      }
    };
    // Pixel 50 holds 0.8 of the inside: the sampled half-way crossing is at 50.375.
    at(100, 0);
    expect(edgeOffset(g, [47, 10], [1, 0], 100, 12)).toBeCloseTo(3.375, 2);
    // The surface at 60% of its reference level, the background up at half of that: the crossing does not move.
    at(60, 30);
    expect(edgeOffset(g, [47, 10], [1, 0], 60, 12, 0.5)).toBeCloseTo(3.375, 2);
    // Searching from outside towards inside finds no key-to-background step.
    expect(edgeOffset(g, [53, 10], [-1, 0], 60, 6, 0.5)).toBeNull();
    // A soft step (the outside still at 80% of the inside) is not an edge.
    at(100, 80);
    expect(edgeOffset(g, [47, 10], [1, 0], 100, 12, 0.8)).toBeNull();
    // Nor is a step whose inside is not the surface (under 0.7 of its level).
    at(50, 0);
    expect(edgeOffset(g, [47, 10], [1, 0], 100, 12)).toBeNull();
  });
});

describe("outline tracks: the fit", () => {
  it("builds the outline at the reference frame and fits a turning board in perspective to a tenth of a pixel or so", () => {
    const { key, model } = refModel();
    expect(model.valid.filter(Boolean).length).toBeGreaterThan(150);
    expect(model.spacing).toBe(3);
    // Every reference point sits on the drawn edge (the circles' union), within a few hundredths of a px.
    const errs = model.pts.filter((_, k) => model.valid[k]).map((p) => Math.min(...CLOUD.map(([cx, cy, r]) => Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r))));
    expect(Math.max(...errs)).toBeLessThan(0.6);
    expect(errs.reduce((s, v) => s + v, 0) / errs.length).toBeLessThan(0.1);
    for (const [k, tol] of [
      [2, 0.1],
      [5, 0.16],
    ]) {
      const truth = motion(k);
      const fit = fitOutline(model, strengthOf(render(truth), key), motion(k - 1), FIT)!;
      expect(fit).not.toBeNull();
      // At the corners of the box round the cloud, where any error is largest.
      expect(quadErr(fit.H, truth)).toBeLessThan(tol);
      expect(fit.coverage).toBeGreaterThan(0.95);
      expect(fit.p90).toBeLessThan(0.3);
      expect(fit.expected).toBeGreaterThan(0);
      expect(fit.expected!).toBeLessThan(0.2);
    }
  });

  it("holds when the surface darkens or brightens as it turns while the background does not", () => {
    const { key, model } = refModel();
    // At 0.55 this background is up at half of the surface's key level in places: harder than a real board.
    for (const [light, tol] of [
      [0.55, 0.6],
      [0.8, 0.2],
      [1.3, 0.15],
    ]) {
      const truth = motion(4);
      const fit = fitOutline(model, strengthOf(render(truth, { light }), key), motion(3), FIT)!;
      expect(quadErr(fit.H, truth)).toBeLessThan(tol);
    }
  });

  it("votes out a hand held over part of the edge, and leaves out what a matte covers", () => {
    const { key, model } = refModel();
    const truth = motion(3);
    const S = strengthOf(render(truth, { hand: true }), key);
    const fit = fitOutline(model, S, motion(2), FIT)!;
    expect(quadErr(fit.H, truth)).toBeLessThan(0.25);
    const skipped = fitOutline(model, S, motion(2), { ...FIT, skip: (x, y) => x > 165 && x < 203 && y > 140 })!;
    expect(quadErr(skipped.H, truth)).toBeLessThan(0.2);
    expect(skipped.used).toBeLessThan(fit.used);
  });

  it("stays on the edge under motion blur (the middle of the blur)", () => {
    const { key, model } = refModel();
    const truth = motion(3);
    // 4 px of blur: 0.19 px at the box's corners (8 px: 0.65, where a smeared round lobe's half-way outline itself shrinks).
    const fit = fitOutline(model, strengthOf(render(truth, { blurX: 4 }), key), motion(2), FIT)!;
    expect(quadErr(fit.H, truth)).toBeLessThan(0.3);
  });

  it("says when the edge cannot place the surface: a disc (an ellipse fixes 5 of the plane's 8 numbers)", () => {
    const ref = render([1, 0, 0, 0, 1, 0, 0, 0, 1], { shape: DISC });
    const key = sampleKey(ref, QUAD)!;
    const model = buildOutline(ref, key, AREA, BUILD);
    const truth = about([Math.cos(0.05), -Math.sin(0.05), 4, Math.sin(0.05), Math.cos(0.05), -3, 0, 0, 1]);
    const fit = fitOutline(model, strengthOf(render(truth, { shape: DISC }), key), [1, 0, 0, 0, 1, 0, 0, 0, 1], FIT)!;
    // It fits the edge (any turn of a disc does) ...
    expect(fit.p90).toBeLessThan(0.3);
    // ... and what it cannot see shows in the expected error, more than ten times a cloud's.
    const cloud = refModel();
    const cfit = fitOutline(cloud.model, strengthOf(render(motion(2)), cloud.key), motion(1), FIT)!;
    expect(cfit.expected!).toBeLessThan(0.2);
    expect(fit.expected!).toBeGreaterThan(10 * cfit.expected!);
  });

  it("refuses an area without the key colour, and one that cuts the surface", () => {
    const ref = render([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const key = sampleKey(ref, QUAD)!;
    const grey = new PNG({ width: W, height: H });
    grey.data.fill(128);
    expect(() => buildOutline(grey, key, AREA, BUILD)).toThrow(/no part of the area has the key colour/);
    expect(() => buildOutline(ref, key, allowedBox(70, 40, 200, 205), BUILD)).toThrow(/runs into the edge of the area/);
    expect(() => buildOutline(ref, key, new Float32Array(W * H), BUILD)).toThrow(/outside the frame/);
  });

  it("gives the outline as a thinned polygon in comp px, a stretch under a hand bridged along the curve", () => {
    const ref = render([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const key = sampleKey(ref, QUAD)!;
    const model = buildOutline(ref, key, AREA, BUILD);
    const poly = outlinePolygon(model, 1);
    expect(poly.length).toBeGreaterThan(20);
    expect(poly.length).toBeLessThan(model.pts.length);
    // On the drawn edge (comp px are image px + 0.5 at scale 1), within the thinning tolerance and a little.
    for (const p of poly) expect(Math.min(...CLOUD.map(([cx, cy, r]) => Math.abs(Math.hypot(p[0] - 0.5 - cx, p[1] - 0.5 - cy) - r)))).toBeLessThan(0.8);
    // Half scale: the same outline in comp px.
    const half = outlinePolygon({ ...model, pts: model.pts.map((p) => [(p[0] + 0.5) / 2 - 0.5, (p[1] + 0.5) / 2 - 0.5] as Vec2) }, 0.5);
    expect(Math.hypot(half[0][0] - poly[0][0], half[0][1] - poly[0][1])).toBeLessThan(0.6);
    // A stretch with no edge (a hand over a round lobe): bridged by a curve that follows the outline's own
    // direction at both ends, so it stays on the lobe (a straight bridge cut across it).
    const lobe = (p: Vec2) => Math.min(...CLOUD.map(([cx, cy, r]) => Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r)));
    const onEdge = model.pts.map((p, k) => (model.valid[k] && lobe(p) < 0.3 ? k : -1)).filter((k) => k >= 0);
    // A run of 12 points on one circle (no corner between lobes in it).
    let s0 = -1;
    for (const k of onEdge) {
      const run = Array.from({ length: 16 }, (_, j) => (k + j) % model.pts.length);
      const circ = CLOUD.find(([cx, cy, r]) => run.every((q) => Math.abs(Math.hypot(model.pts[q][0] - cx, model.pts[q][1] - cy) - r) < 0.3));
      if (circ) {
        s0 = k + 2;
        break;
      }
    }
    expect(s0).toBeGreaterThan(0);
    const gapIdx = Array.from({ length: 12 }, (_, j) => (s0 + j) % model.pts.length);
    const cut: OutlineModel = { ...model, valid: model.valid.map((v, k) => v && !gapIdx.includes(k)) };
    const bridged = outlinePolygon(cut, 1, 0.01);
    const near = bridged.filter((p) => gapIdx.some((k) => Math.hypot(p[0] - 0.5 - model.pts[k][0], p[1] - 0.5 - model.pts[k][1]) < 6));
    expect(near.length).toBeGreaterThan(3);
    // 36 px of a 26-34 px lobe: a straight bridge would sit about 6 px inside it.
    expect(Math.max(...near.map((p) => lobe([p[0] - 0.5, p[1] - 0.5])))).toBeLessThan(1);
    // No measured point at all: the traced points as they are.
    expect(outlinePolygon({ ...model, valid: model.valid.map(() => false) }, 1).length).toBeGreaterThan(3);
  });

  it("leaves excluded stretches of the edge out of the model", () => {
    const ref = render([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const key = sampleKey(ref, QUAD)!;
    const all = buildOutline(ref, key, AREA, BUILD);
    const part = buildOutline(ref, key, AREA, { ...BUILD, excluded: (x) => x > 200 });
    expect(part.valid.filter(Boolean).length).toBeLessThan(all.valid.filter(Boolean).length - 20);
    expect(part.pts.every((p, k) => !part.valid[k] || p[0] <= 201)).toBe(true);
  });
});

describe("outline tracks: a direction", () => {
  it("follows a sequence frame by frame in comp px, and stops as lost when the surface is gone", () => {
    const { key, model } = refModel();
    const scale = 1;
    const quadComp = QUAD.map((p) => [p[0] + 0.5, p[1] + 0.5] as Vec2);
    const opts = { searchPx: 12, wideSearchPx: 32, refinePx: 6, limitPx: 3, minCoverage: 0.25, matteMarginPx: 4 };
    const d = new OutlineDirection(model, key, quadComp, scale, 2, opts);
    for (let k = 1; k <= 6; k++) {
      const png = render(motion(k), { light: 1 - 0.05 * k });
      const r = d.step(toGray(png), k / 10, png);
      expect(r.stop).toBeNull();
      expect(r.frame!.ok).toBe(true);
      expect(quadErr(r.frame!.H!, imgToCompH(motion(k), scale), quadComp)).toBeLessThan(0.3);
      expect(r.frame!.points).toHaveLength(4);
      expect(r.frame!.coverage).toBeGreaterThan(0.6);
    }
    expect(d.prevH).not.toBeNull();
    // A frame further than the first search: the wider one finds it.
    const jump = mulH([1, 0, 18, 0, 1, -6, 0, 0, 1], motion(7));
    const pj = render(jump);
    const rj = d.step(toGray(pj), 0.7, pj);
    expect(rj.frame!.ok).toBe(true);
    expect(quadErr(rj.frame!.H!, imgToCompH(jump, scale), quadComp)).toBeLessThan(0.3);
    // The surface gone: not ok with a reason, then lost.
    const gone = render(motion(8), { gone: true });
    const r1 = d.step(toGray(gone), 0.8, gone);
    expect(r1.frame!.ok).toBe(false);
    expect(r1.frame!.note).toMatch(/outline was not found/);
    expect(d.step(toGray(gone), 0.9, gone).stop).toBe("lost");
    expect(() => d.step(toGray(gone), 1)).toThrow(/needs the frame's colours/);
  });

  it("restores its motion from comp px", () => {
    const { key, model } = refModel();
    const d = new OutlineDirection(model, key, QUAD, 1, 4, { searchPx: 12, wideSearchPx: 32, refinePx: 6, limitPx: 3, minCoverage: 0.25, matteMarginPx: 4 });
    d.restore(imgToCompH(motion(4), 1), imgToCompH(motion(3), 1));
    const png = render(motion(5));
    const r = d.step(toGray(png), 0.5, png);
    expect(quadErr(r.frame!.H!, imgToCompH(motion(5), 1))).toBeLessThan(0.3);
  });

  it("reports a frame one plane does not fit", () => {
    const { key, model } = refModel();
    // A tight limit: the same frame is refused with the plane's reason.
    const d = new OutlineDirection(model, key, QUAD, 1, 4, { searchPx: 12, wideSearchPx: 32, refinePx: 6, limitPx: 0.01, minCoverage: 0.25, matteMarginPx: 4 });
    const png = render(motion(1), { blurX: 6 });
    const r = d.step(toGray(png), 0.1, png);
    expect(r.frame!.ok).toBe(false);
    expect(r.frame!.note).toMatch(/one plane does not fit the outline/);
  });
});

describe("outline tracks: the path check", () => {
  it("keeps a frame flagged off its path only when its edge fits as well as the track's typical frame", () => {
    // A board still turning when the track ends: the path check's one-sided fit puts its last frames off.
    const th = (i: number) => (i < 40 ? 0 : 0.7 * ((i - 40) / 20) ** 2);
    const cornersAt = (i: number): Vec2[] =>
      (
        [
          [-200, -250],
          [200, -250],
          [200, 250],
          [-200, 250],
        ] as Vec2[]
      ).map(([x, y]) => {
        const z = 1500 + Math.sin(th(i)) * x;
        return [640 + 2 * i + (1500 * Math.cos(th(i)) * x) / z, 400 + (1500 * y) / z] as Vec2;
      });
    const quad = cornersAt(0);
    const make = (method: string): PlanarTrack => ({
      version: 1,
      track_id: `t_${method}`,
      comp_id: 1,
      comp_size: [1280, 1080],
      fps: 10,
      ref_time: 0,
      model: "perspective",
      ref_points: quad,
      frames: Array.from({ length: 60 }, (_, i) => ({
        time: i / 10,
        ok: true,
        H: i === 0 ? identityH() : solveModel("perspective", quad, cornersAt(i))!.H,
        points: cornersAt(i),
        confidence: [1, 1, 1, 1],
        // Frame 57's edge fits badly: it stays unwritten.
        rms_px: i === 57 ? 1.2 : 0.4,
        inliers: 300,
      })),
      source: "test",
      created: "",
      tracking: {
        options: { method },
        range: { start: 0, end: 5.9 },
        quad,
        forward: { done: true, next_time: null, stop: null, last_points: [], last_H: identityH() },
        backward: { done: true, next_time: null, stop: null, last_points: [], last_H: identityH() },
        dropped: [],
      },
    });
    const region = make("region");
    const unwritten = flagPathJumps(region);
    expect(unwritten.length).toBeGreaterThanOrEqual(4);
    expect(unwritten.every((t) => t >= 5.5)).toBe(true);
    const outline = make("outline");
    const flagged = flagPathJumps(outline);
    expect(flagged).toEqual([5.7]);
    const kept = outline.frames.filter((f) => f.ok && /kept and written/.test(f.note ?? ""));
    expect(kept.length).toBe(unwritten.length - 1);
    expect((outline.tracking!.path_check as { off_path_kept_count?: number }).off_path_kept_count).toBe(kept.length);
    // A region track whose frames match the surface as well as its typical frame (a sign swinging): kept and written,
    // but for the one that matches badly.
    const scored = make("region");
    scored.frames.forEach((f, i) => Object.assign(f, { ncc: i === 57 ? 0.7 : 0.93 - 0.01 * (i % 2), coverage: 0.98 }));
    expect(flagPathJumps(scored)).toEqual([5.7]);
    expect(scored.frames.filter((f) => f.ok && /matches the surface as well as the track's typical frame/.test(f.note ?? "")).length).toBe(unwritten.length - 1);
    // Less of the surface seen than usual (something in front): not kept.
    const covered = make("region");
    covered.frames.forEach((f, i) => Object.assign(f, { ncc: 0.93, coverage: i >= 55 ? 0.7 : 0.98 }));
    expect(flagPathJumps(covered)).toEqual(unwritten);
  });
});
