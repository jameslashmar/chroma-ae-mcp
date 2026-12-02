/**
 * server/src/tools/ext/occluder-prompts.ts
 *
 * Automatic prompts for the segmentation helper (ML segmentation, phase 3) from what ae_occluder_matte already detects
 * in front of a tracked surface, so "replace the screen, a hand passes in front" needs nobody to click. Pure: no AE,
 * no files; the caller runs the occluder's passes on sampled frames and SAM, and hands the results in.
 *
 * 1. Parts: the detection's 8-connected parts inside the region (carried into each frame by the track), over 150 px,
 *    whose median score reaches the occluder's seed level (fainter ones are light drifting over the surface).
 * 2. Objects: parts whose boxes, carried back to the reference frame, overlap in consecutive samples are one object.
 *    An object that leaves and comes back where it left, or that the detection lost for a while, stays one object with
 *    a prompt per appearance; two objects at once stay two.
 * 3. One prompt per appearance, on its sample with the largest area x mean score:
 *    - the box round the part, 4 px out; on the side, or sides, where most of its outline meets the surface's edge
 *      (an arm coming over a screen's edge, a body below a truck's side) the box goes on to the frame's edge, since the
 *      object does. Kept round the part, the box gave SAM half a person to follow and it lost her on 19 frames of
 *      U-Haul; carried on every side the part touched (three there), SAM dropped her altogether;
 *    - 1-3 object points on the ridges of the part's distance transform, the deepest first, then spread apart (deep
 *      inside: the part's outline is the detection's least sure place);
 *    - 2-4 background points on the clean surface just outside the box, inside the region (the surface is what SAM
 *      must not take).
 * 4. At most 6 objects, the largest first; the rest come back in `dropped`.
 *
 * coverageCheck, after a SAM run: the detected parts that no SAM object covers (under 30% of the part inside one, and
 * no object lying inside the part) become an extra prompt for the object SAM lost there, or a new object.
 */

import { erodeMask, labelComponents, polygonMasks } from "./occluder-math.js";
import { applyH, invertH, type Mat3 } from "./planar-math.js";

export type Pt = [number, number];
/** x0, y0, x1, y1: comp px, the far sides exclusive (a pixel box) or as SAM reads a box (continuous). */
export type BoxXYXY = [number, number, number, number];

/** One prompt in the helper's format: comp px; labels 1 = object, 0 = background. */
export interface SegPrompt {
  frame: number;
  box?: BoxXYXY;
  points: Pt[];
  labels: number[];
}

export interface SegObject {
  id: number;
  name: string;
  prompts: SegPrompt[];
}

export interface SegPromptSet {
  objects: SegObject[];
}

/** The occluder's detection on one sampled frame. */
export interface DetectionSample {
  /** The frame's index in the sequence the helper segments (the prompt's frame). */
  frame: number;
  /** Reference comp px -> this frame's comp px (the track's hAt); null where the track has no motion. */
  H: Mat3 | null;
  /** Nonzero where something is in front: comp px, or `box`'s px when given. */
  matte: ArrayLike<number>;
  /** The occluder's score at the same px. Optional: the mean score weighs which frame a prompt goes on. */
  score?: ArrayLike<number> | null;
  /** Where `matte` and `score` sit in the comp (the occluder's frame box). Default: the whole comp. */
  box?: { x0: number; y0: number; w: number; h: number };
}

export interface PromptGeometry {
  /** Comp size, px. */
  width: number;
  height: number;
  /** The surface at the reference frame, comp px (ae_occluder_matte's region). */
  region: Pt[];
}

export interface PromptOptions {
  /** Smallest part, px (default 150, as the occluder's own smallest part). */
  minPartPx?: number;
  /** The box round a part, px out (default 4). */
  boxPadPx?: number;
  /**
   * Where a part runs off the surface: "major" (the box goes on to the frame's edge on the side, or sides, where most of
   * its outline meets the surface's edge; default), "frame" (on every such side), "part" (it stays round the part),
   * "none" (no box, points only).
   */
  exitBox?: "major" | "frame" | "part" | "none";
  /**
   * A part whose median score is under this is a faint difference, not something in front (default 1.6, the occluder's
   * seed level: the occluder grows a part from a few seeded spots, so most of such a part is barely different; light
   * drifting over a laptop's screen as the camera moved). Only where a score is given.
   */
  minMedianScore?: number;
  /** Most objects (default 6). */
  maxObjects?: number;
  /** Object points: at most (default 3). */
  maxPositive?: number;
  /** Background points: at least, when the surface allows, and at most (defaults 2 and 4). */
  minNegative?: number;
  maxNegative?: number;
  /** Where background points go: just outside the box (default), or on the clean surface inside it, or both. */
  negatives?: "outside" | "inside" | "both";
  /** Samples an object may be lost for and still be one appearance (one prompt), default 2. */
  shortGapSamples?: number;
}

/** A detected part on one sample. */
export interface DetectedPart {
  frame: number;
  /** Pixel box, comp px. */
  bbox: BoxXYXY;
  area: number;
  /** The occluder's score over the part (1 where none was given). */
  meanScore: number;
  medianScore: number;
  /** bbox-sized, 1 = the part. */
  mask: Uint8Array;
  /** The bbox's corners carried back to the reference frame. */
  refBox: BoxXYXY;
  /** The sides of the bbox where the part runs off the visible surface (the region's outline or the frame's edge). */
  exits: { left: boolean; top: boolean; right: boolean; bottom: boolean };
  /** The part's pixels along the visible surface's edge, by the side they face: left, top, right, bottom. */
  exitPx: [number, number, number, number];
}

/** One sample's parts, with what the prompts and the coverage check need of the frame. */
export interface SampleParts {
  frame: number;
  H: Mat3;
  /** The region in this frame, comp px. */
  region: Pt[];
  /** The region's pixel box in the comp, and the region (1) and everything detected in it, any size (1), box-sized. */
  rb: { x0: number; y0: number; w: number; h: number };
  inside: Uint8Array;
  detected: Uint8Array;
  /** Parts over minPartPx, largest first. */
  parts: DetectedPart[];
}

/** An object's appearance: the samples it was seen on in one run, and the parts there. */
interface Appearance {
  /** Indices into the samples, ascending. */
  samples: number[];
  parts: Array<{ s: number; p: number }>;
}

export interface PlannedObject {
  id: number;
  name: string;
  /** Sample frames the object was detected on. */
  frames: number[];
  /** Its largest prompted area, px, and the frames prompted. */
  area: number;
  promptFrames: number[];
}

export interface DroppedObject {
  frames: number[];
  bestFrame: number;
  area: number;
  reason: string;
}

export interface PromptPlan {
  prompts: SegPromptSet;
  objects: PlannedObject[];
  dropped: DroppedObject[];
  /** Per sample (as given to buildPrompts), per part: the object it was taken for (ids of dropped objects are negative). */
  owner: number[][];
  notes: string[];
}

const DEFAULTS = {
  minPartPx: 150,
  minMedianScore: 1.6,
  boxPadPx: 4,
  exitBox: "major" as const,
  maxObjects: 6,
  maxPositive: 3,
  minNegative: 2,
  maxNegative: 4,
  negatives: "outside" as const,
  shortGapSamples: 2,
};
/** A pixel this near the region's outline (or on the frame's edge) is where a part runs off the surface, px. */
const EXIT_PX = 2;
/** A side is an exit when this share of the part's exit pixels faces it (and 3 px or more); a major exit with this share of the most-met side's. */
const EXIT_SHARE = 0.15;
const MAJOR_EXIT_SHARE = 0.8;
/** Boxes carried to the reference frame are grown by this much before they are said to overlap in consecutive samples, px. */
const LINK_PAD_PX = 4;
/** An appearance after a gap continues an object when its first box comes within this of the object's last: px, and share of the larger side. */
const RELINK_PAD_PX = 16;
const RELINK_PAD_SHARE = 0.25;
/** Parts on one sample this near each other are one group (an arm cut in two by a strap): px, and share of the larger part's side. */
const GROUP_PAD_PX = 8;
const GROUP_PAD_SHARE = 0.1;
/** Object points: on ridges at least this share of the deepest point's depth (and 2 px), at least this far apart (px, and depths of the deepest). */
const POS_DEPTH_SHARE = 0.35;
const POS_MIN_DEPTH = 2;
const POS_SEP_PX = 24;
const POS_SEP_DEPTHS = 1.5;
/** Background points: this far from anything detected and inside the region's outline, px; tried this far outside the box, px. */
const NEG_CLEAN_PX = 8;
const NEG_INSET_PX = 6;
const NEG_OFFSETS_PX = [8, 16, 32, 64];

const r1 = (v: number) => Math.round(v * 10) / 10;

/** The pixel box round a polygon, grown by m px and clipped to the comp; null when nothing of it is in the comp. */
function polyBox(poly: Pt[], m: number, w: number, h: number): { x0: number; y0: number; w: number; h: number } | null {
  const xs = poly.map((p) => p[0]);
  const ys = poly.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs) - m));
  const y0 = Math.max(0, Math.floor(Math.min(...ys) - m));
  const x1 = Math.min(w, Math.ceil(Math.max(...xs) + m));
  const y1 = Math.min(h, Math.ceil(Math.max(...ys) + m));
  return x1 > x0 && y1 > y0 ? { x0, y0, w: x1 - x0, h: y1 - y0 } : null;
}

export function pointInPolygon(poly: Pt[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Distance from (x, y) to segment a-b. */
function segDistance(a: Pt, b: Pt, x: number, y: number): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const L = dx * dx + dy * dy;
  const t = L > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L)) : 0;
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}

function outwardNormals(poly: Pt[]): Pt[] {
  return poly.map((a, i) => {
    const b = poly[(i + 1) % poly.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const L = Math.hypot(dx, dy) || 1;
    let n: Pt = [dy / L, -dx / L];
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    if (pointInPolygon(poly, mx + 2 * n[0], my + 2 * n[1])) n = [-n[0], -n[1]];
    return n;
  });
}

/** How far (x, y) is inside the polygon (negative outside). */
function depthInPolygon(poly: Pt[], x: number, y: number): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) d = Math.min(d, segDistance(poly[i], poly[(i + 1) % poly.length], x, y));
  return pointInPolygon(poly, x, y) ? d : -d;
}

function carryBox(Hinv: Mat3, b: BoxXYXY): BoxXYXY {
  const pts = [applyH(Hinv, [b[0], b[1]]), applyH(Hinv, [b[2], b[1]]), applyH(Hinv, [b[2], b[3]]), applyH(Hinv, [b[0], b[3]])];
  if (pts.some((p) => p === null)) return b;
  const xs = (pts as Pt[]).map((p) => p[0]);
  const ys = (pts as Pt[]).map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const grow = (b: BoxXYXY, m: number): BoxXYXY => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
const overlaps = (a: BoxXYXY, b: BoxXYXY): boolean => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const side = (b: BoxXYXY) => Math.max(b[2] - b[0], b[3] - b[1]);
const unionBox = (bs: BoxXYXY[]): BoxXYXY => [Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3]))];

/**
 * One sample's detection as parts: the 8-connected parts of the detection inside the region as the track carries it
 * into the frame. Null where the track has no motion (no region to look in).
 */
export function partsOfSample(sample: DetectionSample, geom: PromptGeometry, opts: PromptOptions = {}): SampleParts | null {
  const minPart = opts.minPartPx ?? DEFAULTS.minPartPx;
  const minScore = sample.score ? (opts.minMedianScore ?? DEFAULTS.minMedianScore) : -Infinity;
  const { width: W, height: Hh } = geom;
  const sb = sample.box ?? { x0: 0, y0: 0, w: W, h: Hh };
  if (sample.matte.length !== sb.w * sb.h) throw new Error(`the matte of frame ${sample.frame} has ${sample.matte.length} px, its box ${sb.w * sb.h}`);
  if (sample.score && sample.score.length !== sb.w * sb.h) throw new Error(`the score of frame ${sample.frame} has ${sample.score.length} px, its box ${sb.w * sb.h}`);
  if (!sample.H) return null;
  const Hinv = invertH(sample.H);
  const moved = geom.region.map((p) => applyH(sample.H as Mat3, p));
  if (!Hinv || moved.some((p) => p === null)) return null;
  const region = moved as Pt[];
  const rb = polyBox(region, 1, W, Hh);
  if (!rb) return { frame: sample.frame, H: sample.H, region, rb: { x0: 0, y0: 0, w: 0, h: 0 }, inside: new Uint8Array(0), detected: new Uint8Array(0), parts: [] };
  const n = rb.w * rb.h;
  const inside = polygonMasks(region, rb.x0, rb.y0, rb.w, rb.h, []).inside;
  const inner = erodeMask(inside, rb.w, rb.h, EXIT_PX);
  const detected = new Uint8Array(n);
  const scoreAt = new Float32Array(n);
  for (let y = 0; y < rb.h; y++) {
    const Y = rb.y0 + y - sb.y0;
    if (Y < 0 || Y >= sb.h) continue;
    for (let x = 0; x < rb.w; x++) {
      const i = y * rb.w + x;
      if (!inside[i]) continue;
      const X = rb.x0 + x - sb.x0;
      if (X < 0 || X >= sb.w) continue;
      const j = Y * sb.w + X;
      if (sample.matte[j]) {
        detected[i] = 1;
        scoreAt[i] = sample.score ? sample.score[j] : 1;
      }
    }
  }
  const lc = labelComponents(detected, rb.w, rb.h);
  const L = lc.areas.length;
  const bx0 = new Int32Array(L).fill(1 << 30);
  const by0 = new Int32Array(L).fill(1 << 30);
  const bx1 = new Int32Array(L).fill(-1);
  const by1 = new Int32Array(L).fill(-1);
  const sum = new Float64Array(L);
  const votes = Array.from({ length: L }, () => [0, 0, 0, 0]); // left, top, right, bottom
  const normals = outwardNormals(region);
  for (let y = 0; y < rb.h; y++) {
    for (let x = 0; x < rb.w; x++) {
      const i = y * rb.w + x;
      const l = lc.labels[i];
      if (!l || lc.areas[l] <= minPart) continue;
      if (x < bx0[l]) bx0[l] = x;
      if (x > bx1[l]) bx1[l] = x;
      if (y < by0[l]) by0[l] = y;
      if (y > by1[l]) by1[l] = y;
      sum[l] += scoreAt[i];
      // Where the part runs off the visible surface: the frame's edge, or the region's outline (its nearest side's outward normal).
      const X = rb.x0 + x;
      const Y = rb.y0 + y;
      if (X === 0) votes[l][0]++;
      else if (Y === 0) votes[l][1]++;
      else if (X === W - 1) votes[l][2]++;
      else if (Y === Hh - 1) votes[l][3]++;
      else if (!inner[i]) {
        let best = Infinity;
        let k = 0;
        for (let s = 0; s < region.length; s++) {
          const d = segDistance(region[s], region[(s + 1) % region.length], X + 0.5, Y + 0.5);
          if (d < best) {
            best = d;
            k = s;
          }
        }
        if (best <= EXIT_PX + 1.5) {
          const [nx, ny] = normals[k];
          if (Math.abs(nx) >= Math.abs(ny)) votes[l][nx > 0 ? 2 : 0]++;
          else votes[l][ny > 0 ? 3 : 1]++;
        }
      }
    }
  }
  // Each part's scores, for its median.
  const vals: Array<Float32Array | null> = lc.areas.map((a, l) => (l > 0 && a > minPart ? new Float32Array(a) : null));
  const filled = new Int32Array(L);
  for (let i = 0; i < n; i++) {
    const l = lc.labels[i];
    const v = l ? vals[l] : null;
    if (v) v[filled[l]++] = scoreAt[i];
  }
  const parts: DetectedPart[] = [];
  for (let l = 1; l < L; l++) {
    const sc = vals[l];
    if (!sc) continue;
    sc.sort();
    const median = sc[Math.floor(sc.length / 2)];
    if (median < minScore) continue;
    const w = bx1[l] - bx0[l] + 1;
    const h = by1[l] - by0[l] + 1;
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (lc.labels[(by0[l] + y) * rb.w + bx0[l] + x] === l) mask[y * w + x] = 1;
    const bbox: BoxXYXY = [rb.x0 + bx0[l], rb.y0 + by0[l], rb.x0 + bx1[l] + 1, rb.y0 + by1[l] + 1];
    const v = votes[l];
    const total = v[0] + v[1] + v[2] + v[3];
    const is = (k: number) => v[k] >= 3 && v[k] >= EXIT_SHARE * total;
    parts.push({ frame: sample.frame, bbox, area: lc.areas[l], meanScore: sum[l] / lc.areas[l], medianScore: median, mask, refBox: carryBox(Hinv, bbox), exits: { left: is(0), top: is(1), right: is(2), bottom: is(3) }, exitPx: [v[0], v[1], v[2], v[3]] });
  }
  parts.sort((a, b) => b.area - a.area);
  return { frame: sample.frame, H: sample.H, region, rb, inside, detected, parts };
}

/**
 * Euclidean distance from each pixel of a mask to the nearest pixel outside it (0 outside); the box's own border
 * counts as outside. Felzenszwalb and Huttenlocher's two passes of 1-D lower envelopes.
 */
export function distanceInside(mask: ArrayLike<number>, w: number, h: number): Float32Array {
  const W = w + 2;
  const H = h + 2;
  const big = (W + H) * (W + H);
  const g = new Float64Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = x > 0 && y > 0 && x <= w && y <= h && mask[(y - 1) * w + (x - 1)] ? big : 0;
  const m = Math.max(W, H);
  const f = new Float64Array(m);
  const d = new Float64Array(m);
  const v = new Int32Array(m);
  const z = new Float64Array(m + 1);
  const pass = (len: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < len; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < q) k++;
      d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
    }
  };
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) f[y] = g[y * W + x];
    pass(H);
    for (let y = 0; y < H; y++) g[y * W + x] = d[y];
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) f[x] = g[y * W + x];
    pass(W);
    if (y > 0 && y <= h) for (let x = 1; x <= w; x++) out[(y - 1) * w + (x - 1)] = Math.sqrt(d[x]);
  }
  return out;
}

/**
 * Object points in a mask (box px): the deepest pixel, then the ridge pixels (local maxima of the distance transform,
 * POS_DEPTH_SHARE of the deepest or more) farthest from the points so far, while they are far enough apart.
 */
export function deepPoints(mask: ArrayLike<number>, w: number, h: number, max = 3): Array<{ x: number; y: number; depth: number }> {
  const dt = distanceInside(mask, w, h);
  let top = 0;
  let at = -1;
  for (let i = 0; i < w * h; i++) {
    if (dt[i] > top) {
      top = dt[i];
      at = i;
    }
  }
  if (at < 0) return [];
  const floor = Math.max(POS_MIN_DEPTH, POS_DEPTH_SHARE * top);
  const ridge: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const v = dt[i];
      if (v < floor) continue;
      let peak = true;
      for (let dy = -1; dy <= 1 && peak; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx;
          const Y = y + dy;
          if ((dx || dy) && X >= 0 && Y >= 0 && X < w && Y < h && dt[Y * w + X] > v) {
            peak = false;
            break;
          }
        }
      }
      if (peak) ridge.push(i);
    }
  }
  const pts = [{ x: at % w, y: Math.floor(at / w), depth: top }];
  const sep = Math.max(POS_SEP_PX, POS_SEP_DEPTHS * top);
  const near = new Float64Array(ridge.length).fill(Infinity);
  while (pts.length < max) {
    const p = pts[pts.length - 1];
    let far = -1;
    let farD = 0;
    for (let k = 0; k < ridge.length; k++) {
      const i = ridge[k];
      const d = Math.hypot((i % w) - p.x, Math.floor(i / w) - p.y);
      if (d < near[k]) near[k] = d;
      if (near[k] > farD) {
        farD = near[k];
        far = i;
      }
    }
    if (far < 0 || farD < sep) break;
    pts.push({ x: far % w, y: Math.floor(far / w), depth: dt[far] });
  }
  return pts;
}

/** A group of parts on one sample, as one prompt target. */
interface Group {
  s: number;
  parts: number[];
  area: number;
  value: number;
}

/** The sample's parts of an object, grouped by nearness; the groups' area and area x mean score. */
function groupsOf(sp: SampleParts, s: number, idx: number[]): Group[] {
  const parent = idx.map((_, k) => k);
  const find = (k: number): number => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  for (let a = 0; a < idx.length; a++) {
    for (let b = a + 1; b < idx.length; b++) {
      const A = sp.parts[idx[a]];
      const B = sp.parts[idx[b]];
      const pad = Math.max(GROUP_PAD_PX, GROUP_PAD_SHARE * Math.max(side(A.bbox), side(B.bbox)));
      if (overlaps(grow(A.bbox, pad), B.bbox)) parent[find(a)] = find(b);
    }
  }
  const byRoot = new Map<number, number[]>();
  idx.forEach((p, k) => {
    const r = find(k);
    byRoot.set(r, [...(byRoot.get(r) ?? []), p]);
  });
  return [...byRoot.values()].map((ps) => {
    const area = ps.reduce((t, p) => t + sp.parts[p].area, 0);
    const value = ps.reduce((t, p) => t + sp.parts[p].area * sp.parts[p].meanScore, 0);
    return { s, parts: ps, area, value };
  });
}

/** Whether a comp px is clean surface: inside the region by NEG_INSET_PX, nothing detected within NEG_CLEAN_PX. */
function cleanAt(sp: SampleParts, x: number, y: number, W: number, Hh: number): boolean {
  if (!(x >= 0 && y >= 0 && x < W && y < Hh)) return false;
  if (depthInPolygon(sp.region, x, y) < NEG_INSET_PX) return false;
  const { rb } = sp;
  const cx = Math.floor(x) - rb.x0;
  const cy = Math.floor(y) - rb.y0;
  for (let dy = -NEG_CLEAN_PX; dy <= NEG_CLEAN_PX; dy++) {
    const Y = cy + dy;
    if (Y < 0 || Y >= rb.h) continue;
    for (let dx = -NEG_CLEAN_PX; dx <= NEG_CLEAN_PX; dx++) {
      const X = cx + dx;
      if (X >= 0 && X < rb.w && sp.detected[Y * rb.w + X]) return false;
    }
  }
  return true;
}

/** Picks up to n points spread apart: the first nearest `toward`, then each farthest from those picked. */
function spread(cands: Pt[], n: number, toward: Pt): Pt[] {
  if (!cands.length || n <= 0) return [];
  let first = 0;
  let bd = Infinity;
  cands.forEach((c, k) => {
    const d = Math.hypot(c[0] - toward[0], c[1] - toward[1]);
    if (d < bd) {
      bd = d;
      first = k;
    }
  });
  const out: Pt[] = [cands[first]];
  const near = cands.map((c) => Math.hypot(c[0] - cands[first][0], c[1] - cands[first][1]));
  while (out.length < n) {
    let far = -1;
    let fd = 1;
    near.forEach((d, k) => {
      if (d > fd) {
        fd = d;
        far = k;
      }
    });
    if (far < 0) break;
    out.push(cands[far]);
    near.forEach((d, k) => (near[k] = Math.min(d, Math.hypot(cands[k][0] - cands[far][0], cands[k][1] - cands[far][1]))));
  }
  return out;
}

/** Background points just outside a box, on the clean surface inside the region, the nearest ring that has any first. */
function outsidePoints(sp: SampleParts, box: BoxXYXY, n: number, W: number, Hh: number): Pt[] {
  const cx = (box[0] + box[2]) / 2;
  const cy = (box[1] + box[3]) / 2;
  const found: Pt[] = [];
  for (const d of NEG_OFFSETS_PX) {
    const x0 = box[0] - d;
    const y0 = box[1] - d;
    const x1 = box[2] + d;
    const y1 = box[3] + d;
    const ring: Pt[] = [];
    for (const t of [0.5, 0.25, 0.75, 0.1, 0.9, 0, 1]) {
      const x = box[0] + t * (box[2] - box[0]);
      const y = box[1] + t * (box[3] - box[1]);
      ring.push([x, y0], [x, y1], [x0, y], [x1, y]);
    }
    for (const p of ring) {
      const q: Pt = [Math.round(p[0]) + 0.5, Math.round(p[1]) + 0.5];
      if (!found.some((f) => Math.hypot(f[0] - q[0], f[1] - q[1]) < NEG_CLEAN_PX) && cleanAt(sp, q[0], q[1], W, Hh)) found.push(q);
    }
    if (found.length >= n) break;
  }
  return spread(found, n, [cx, cy]);
}

/** Background points inside a box, on the clean surface farthest from anything detected. */
function insidePoints(sp: SampleParts, box: BoxXYXY, n: number, W: number, Hh: number): Pt[] {
  const { rb } = sp;
  const x0 = Math.max(rb.x0, Math.floor(box[0]));
  const y0 = Math.max(rb.y0, Math.floor(box[1]));
  const x1 = Math.min(rb.x0 + rb.w, Math.ceil(box[2]));
  const y1 = Math.min(rb.y0 + rb.h, Math.ceil(box[3]));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return [];
  const clean = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y0 + y - rb.y0) * rb.w + (x0 + x - rb.x0);
      clean[y * w + x] = sp.inside[i] && !sp.detected[i] ? 1 : 0;
    }
  }
  const pts = deepPoints(clean, w, h, n * 3)
    .filter((p) => p.depth >= NEG_CLEAN_PX && cleanAt(sp, x0 + p.x + 0.5, y0 + p.y + 0.5, W, Hh))
    .map((p): Pt => [x0 + p.x + 0.5, y0 + p.y + 0.5]);
  return pts.slice(0, n);
}

/** A prompt for a group of parts on one sample. */
function promptFor(sp: SampleParts, g: Group, W: number, Hh: number, o: Required<PromptOptions>): SegPrompt {
  const parts = g.parts.map((p) => sp.parts[p]);
  const bb = unionBox(parts.map((p) => p.bbox));
  // Object points: in the union of the group's parts.
  const w = bb[2] - bb[0];
  const h = bb[3] - bb[1];
  const m = new Uint8Array(w * h);
  for (const p of parts) {
    const pw = p.bbox[2] - p.bbox[0];
    const ph = p.bbox[3] - p.bbox[1];
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) if (p.mask[y * pw + x]) m[(p.bbox[1] - bb[1] + y) * w + (p.bbox[0] - bb[0] + x)] = 1;
  }
  const pos = deepPoints(m, w, h, o.maxPositive).map((p): Pt => [bb[0] + p.x + 0.5, bb[1] + p.y + 0.5]);
  const pad = o.boxPadPx;
  const box: BoxXYXY = [Math.max(0, bb[0] - pad), Math.max(0, bb[1] - pad), Math.min(W, bb[2] + pad), Math.min(Hh, bb[3] + pad)];
  const exits = { left: false, top: false, right: false, bottom: false };
  for (const p of parts) {
    exits.left ||= p.exits.left && p.bbox[0] - bb[0] <= pad;
    exits.top ||= p.exits.top && p.bbox[1] - bb[1] <= pad;
    exits.right ||= p.exits.right && bb[2] - p.bbox[2] <= pad;
    exits.bottom ||= p.exits.bottom && bb[3] - p.bbox[3] <= pad;
  }
  const exiting = exits.left || exits.top || exits.right || exits.bottom;
  if (o.exitBox === "major") {
    // Only the side(s) where most of the outline meets the surface's edge: a body below a truck's side, not the shoulder
    // that also touches its end (a box carried to the frame's edge on three sides lost the woman on U-Haul).
    const px = [0, 1, 2, 3].map((k) => parts.reduce((t, p) => t + p.exitPx[k], 0));
    const top = Math.max(...px);
    exits.left &&= px[0] >= MAJOR_EXIT_SHARE * top;
    exits.top &&= px[1] >= MAJOR_EXIT_SHARE * top;
    exits.right &&= px[2] >= MAJOR_EXIT_SHARE * top;
    exits.bottom &&= px[3] >= MAJOR_EXIT_SHARE * top;
  }
  if (o.exitBox === "frame" || o.exitBox === "major") {
    if (exits.left) box[0] = 0;
    if (exits.top) box[1] = 0;
    if (exits.right) box[2] = W;
    if (exits.bottom) box[3] = Hh;
  }
  const negs: Pt[] = [];
  if (o.negatives !== "inside") negs.push(...outsidePoints(sp, box, o.maxNegative, W, Hh));
  if (o.negatives !== "outside" || negs.length < o.minNegative) {
    const want = o.negatives === "outside" ? o.minNegative - negs.length : o.maxNegative - negs.length;
    if (want > 0) negs.push(...insidePoints(sp, box, want, W, Hh).filter((p) => !negs.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < NEG_CLEAN_PX)));
  }
  const prompt: SegPrompt = { frame: sp.frame, points: [...pos, ...negs].map((p): Pt => [r1(p[0]), r1(p[1])]), labels: [...pos.map(() => 1), ...negs.map(() => 0)] };
  if (!(exiting && o.exitBox === "none")) prompt.box = box;
  return prompt;
}

/** The best group of an appearance: the largest area x mean score on any of its samples. */
function bestGroup(samples: SampleParts[], ap: Appearance): Group {
  let best: Group | null = null;
  for (const s of ap.samples) {
    const idx = ap.parts.filter((q) => q.s === s).map((q) => q.p);
    for (const g of groupsOf(samples[s], s, idx)) if (!best || g.value > best.value) best = g;
  }
  return best as Group;
}

/**
 * The prompts from the samples' parts (partsOfSample), in sample order: objects, their appearances, a prompt per
 * appearance, at most maxObjects objects (the largest first).
 */
export function buildPrompts(samples: SampleParts[], geom: PromptGeometry, opts: PromptOptions = {}): PromptPlan {
  const o: Required<PromptOptions> = { ...DEFAULTS, ...opts } as Required<PromptOptions>;
  const W = geom.width;
  const Hh = geom.height;
  const notes: string[] = [];
  // Parts linked across consecutive samples: their boxes, carried back to the reference frame, overlap.
  const flat: Array<{ s: number; p: number }> = [];
  const base: number[] = [];
  samples.forEach((sp, s) => {
    base.push(flat.length);
    sp.parts.forEach((_, p) => flat.push({ s, p }));
  });
  const parent = flat.map((_, k) => k);
  const find = (k: number): number => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  for (let s = 0; s + 1 < samples.length; s++) {
    const A = samples[s].parts;
    const B = samples[s + 1].parts;
    for (let a = 0; a < A.length; a++) for (let b = 0; b < B.length; b++) if (overlaps(grow(A[a].refBox, LINK_PAD_PX), grow(B[b].refBox, LINK_PAD_PX))) parent[find(base[s] + a)] = find(base[s + 1] + b);
  }
  const comps = new Map<number, Array<{ s: number; p: number }>>();
  flat.forEach((q, k) => {
    const r = find(k);
    comps.set(r, [...(comps.get(r) ?? []), q]);
  });
  const runs = [...comps.values()].map((ps) => ({ parts: ps, first: Math.min(...ps.map((q) => q.s)), last: Math.max(...ps.map((q) => q.s)) })).sort((a, b) => a.first - b.first || a.last - b.last);
  const refBoxAt = (ps: Array<{ s: number; p: number }>, s: number) => unionBox(ps.filter((q) => q.s === s).map((q) => samples[q.s].parts[q.p].refBox));
  // Runs that start after an object's last sample, near where it was last seen: that object again (it left the region
  // and came back, or the detection lost it). The most recent such object takes it.
  const objects: Array<{ runs: typeof runs; last: number }> = [];
  for (const run of runs) {
    const first = refBoxAt(run.parts, run.first);
    let pick = -1;
    for (let k = 0; k < objects.length; k++) {
      const ob = objects[k];
      if (ob.last >= run.first) continue;
      const lastRun = ob.runs[ob.runs.length - 1];
      const prev = refBoxAt(lastRun.parts, ob.last);
      const pad = Math.max(RELINK_PAD_PX, RELINK_PAD_SHARE * Math.max(side(prev), side(first)));
      if (overlaps(grow(prev, pad), grow(first, pad)) && (pick < 0 || ob.last > objects[pick].last)) pick = k;
    }
    if (pick >= 0) {
      objects[pick].runs.push(run);
      objects[pick].last = run.last;
    } else objects.push({ runs: [run], last: run.last });
  }
  // Appearances: runs of an object a short gap apart are one.
  const planned = objects.map((ob) => {
    const aps: Appearance[] = [];
    for (const run of ob.runs) {
      const prev = aps[aps.length - 1];
      const ss = [...new Set(run.parts.map((q) => q.s))].sort((a, b) => a - b);
      if (prev && run.first - prev.samples[prev.samples.length - 1] - 1 <= o.shortGapSamples) {
        prev.samples.push(...ss);
        prev.parts.push(...run.parts);
      } else aps.push({ samples: ss, parts: [...run.parts] });
    }
    const groups = aps.map((ap) => bestGroup(samples, ap));
    return { ob, aps, groups, area: Math.max(...groups.map((g) => g.area)), frames: [...new Set(ob.runs.flatMap((r) => r.parts.map((q) => samples[q.s].frame)))].sort((a, b) => a - b) };
  });
  planned.sort((a, b) => b.area - a.area || a.frames[0] - b.frames[0]);
  const owner = samples.map((sp) => sp.parts.map(() => 0));
  const out: SegObject[] = [];
  const objs: PlannedObject[] = [];
  const dropped: DroppedObject[] = [];
  planned.forEach((pl, k) => {
    const keep = k < o.maxObjects;
    const id = keep ? k + 1 : -(k + 1);
    for (const run of pl.ob.runs) for (const q of run.parts) owner[q.s][q.p] = id;
    const bestS = pl.groups.reduce((a, g) => (g.area > a.area ? g : a)).s;
    if (!keep) {
      dropped.push({ frames: pl.frames, bestFrame: samples[bestS].frame, area: pl.area, reason: `more than ${o.maxObjects} objects: the smallest are left out` });
      return;
    }
    const prompts = pl.groups.map((g) => promptFor(samples[g.s], g, W, Hh, o));
    const name = `occluder ${id}`;
    out.push({ id, name, prompts });
    objs.push({ id, name, frames: pl.frames, area: pl.area, promptFrames: prompts.map((p) => p.frame) });
    for (const p of prompts) {
      const negN = p.labels.filter((l) => l === 0).length;
      if (negN < o.minNegative) notes.push(`${name}, frame ${p.frame}: ${negN} background point(s); too little clean surface round it.`);
    }
  });
  if (dropped.length) notes.push(`${dropped.length} more object(s) left out (at most ${o.maxObjects}): ${dropped.map((d) => `${d.area} px at frame ${d.bestFrame}`).join(", ")}.`);
  return { prompts: { objects: out }, objects: objs, dropped, owner, notes };
}

/** partsOfSample on each sample (untracked ones left out), then buildPrompts. */
export function autoPrompts(samples: DetectionSample[], geom: PromptGeometry, opts: PromptOptions = {}): PromptPlan & { samples: SampleParts[] } {
  const sps = [...samples]
    .sort((a, b) => a.frame - b.frame)
    .map((s) => partsOfSample(s, geom, opts))
    .filter((s): s is SampleParts => s !== null);
  const plan = buildPrompts(sps, geom, opts);
  const skipped = samples.length - sps.length;
  if (skipped) plan.notes.push(`${skipped} sampled frame(s) have no track: nothing was looked for there.`);
  return { ...plan, samples: sps };
}

export interface CoverageOptions extends PromptOptions {
  /** A part is covered when this share of it or more lies inside one SAM object's mask (default 0.3). */
  minShare?: number;
}

export interface CheckedPart {
  frame: number;
  bbox: BoxXYXY;
  area: number;
  /** The best of the SAM objects round the part: the share of the part inside it, and the IoU round the part (the mask counted inside the region and the part's box grown by a quarter). */
  share: number;
  iou: number;
  /** That object (null: none came near). */
  nearest: number | null;
  /** The object the part was taken for when the prompts were built (negative: one left out). */
  owner: number;
  covered: boolean;
}

export interface AddedPrompt {
  id: number;
  frame: number;
  kind: "extra" | "new";
  area: number;
}

export interface CoverageResult {
  /** The prompts with the extra prompts and new objects added (the next SAM run's input). */
  prompts: SegPromptSet;
  added: AddedPrompt[];
  /** Every part checked, and the ones not covered. */
  parts: CheckedPart[];
  uncovered: CheckedPart[];
  checked: number;
  covered: number;
  notes: string[];
}

/**
 * A part against a SAM mask round it (the mask counts only inside the region and the part's box grown by a quarter, 8 px
 * or more): the pixels both have, their union, and the mask's pixels there.
 */
function against(sp: SampleParts, part: DetectedPart, mask: ArrayLike<number>, W: number): { inter: number; uni: number; near: number } {
  const pad = Math.max(8, Math.round(0.25 * side(part.bbox)));
  const { rb } = sp;
  const x0 = Math.max(rb.x0, part.bbox[0] - pad);
  const y0 = Math.max(rb.y0, part.bbox[1] - pad);
  const x1 = Math.min(rb.x0 + rb.w, part.bbox[2] + pad);
  const y1 = Math.min(rb.y0 + rb.h, part.bbox[3] + pad);
  const pw = part.bbox[2] - part.bbox[0];
  let inter = 0;
  let uni = 0;
  let near = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const inR = sp.inside[(y - rb.y0) * rb.w + (x - rb.x0)];
      const inP = x >= part.bbox[0] && x < part.bbox[2] && y >= part.bbox[1] && y < part.bbox[3] && part.mask[(y - part.bbox[1]) * pw + (x - part.bbox[0])] === 1;
      const inM = mask[y * W + x] ? 1 : 0;
      if (inM && inR) near++;
      if (inP && inM) inter++;
      if (inP || (inM && inR)) uni++;
    }
  }
  return { inter, uni, near };
}

/**
 * After a SAM run: each detected part (over minPartPx) on the samples against every SAM object's mask on that frame
 * (`samMask(id, frame)`, comp px, nonzero = the object; null = none). A part is covered when minShare of it lies inside
 * an object's mask, or when the object round it lies mostly inside it (the detection is larger than the object there:
 * light drifting over a screen next to a hand; SAM has the hand). An IoU test fired on both: a hand SAM had right met
 * the detection with IoU 0.32-0.6 on HCW Laptop, and a prompt rebuilt from a detection that size lost the hand for
 * good. Uncovered parts of an object SAM has nothing of on that frame, or only round the part, become one extra prompt
 * for that object per run of consecutive samples (on the run's largest part); the others (a second object, one left
 * out by the cap) become new objects, the largest first, while there is room.
 */
export function coverageCheck(samples: SampleParts[], plan: Pick<PromptPlan, "prompts" | "owner">, samMask: (id: number, frame: number) => ArrayLike<number> | null, geom: PromptGeometry, opts: CoverageOptions = {}): CoverageResult {
  const o: Required<PromptOptions> = { ...DEFAULTS, ...opts } as Required<PromptOptions>;
  const minShare = opts.minShare ?? 0.3;
  const W = geom.width;
  const Hh = geom.height;
  const ids = plan.prompts.objects.map((ob) => ob.id);
  const all: CheckedPart[] = [];
  // Per uncovered part: whether the object it was taken for has nothing on that frame or only round it (SAM lost it there).
  const lost: Array<{ s: number; p: number; owner: number; lostOwner: boolean; value: number }> = [];
  let checked = 0;
  let covered = 0;
  samples.forEach((sp, s) => {
    if (!sp.parts.length) return;
    const masks = new Map<number, ArrayLike<number> | null>();
    for (const id of ids) {
      const m = samMask(id, sp.frame);
      if (m && m.length !== W * Hh) throw new Error(`the SAM mask of object ${id} on frame ${sp.frame} has ${m.length} px, the comp ${W * Hh}`);
      masks.set(id, m);
    }
    sp.parts.forEach((part, p) => {
      checked++;
      let share = 0;
      let iou = 0;
      let nearest: number | null = null;
      let isCovered = false;
      for (const id of ids) {
        const m = masks.get(id);
        if (!m) continue;
        const r = against(sp, part, m, W);
        const sh = r.inter / part.area;
        if (sh > share || (nearest === null && r.near > 0)) {
          share = Math.max(share, sh);
          nearest = id;
        }
        iou = Math.max(iou, r.uni ? r.inter / r.uni : 0);
        if (sh >= minShare || (r.inter > o.minPartPx && r.inter >= 0.5 * r.near)) isCovered = true;
      }
      const owner = plan.owner[s]?.[p] ?? 0;
      const rec: CheckedPart = { frame: sp.frame, bbox: part.bbox, area: part.area, share: Math.round(share * 1000) / 1000, iou: Math.round(iou * 1000) / 1000, nearest, owner, covered: isCovered };
      all.push(rec);
      if (isCovered) {
        covered++;
        return;
      }
      let lostOwner = false;
      if (owner > 0) {
        const m = masks.get(owner);
        let elsewhere = false;
        if (m) {
          const { near } = against(sp, part, m, W);
          let total = 0;
          for (let y = sp.rb.y0; y < sp.rb.y0 + sp.rb.h && !elsewhere; y++) for (let x = sp.rb.x0; x < sp.rb.x0 + sp.rb.w; x++) if (m[y * W + x] && sp.inside[(y - sp.rb.y0) * sp.rb.w + (x - sp.rb.x0)]) total++;
          elsewhere = total - near > o.minPartPx && near === 0;
        }
        lostOwner = !elsewhere;
      }
      lost.push({ s, p, owner, lostOwner, value: part.area * part.meanScore });
    });
  });
  const next: SegObject[] = plan.prompts.objects.map((ob) => ({ ...ob, prompts: [...ob.prompts] }));
  const added: AddedPrompt[] = [];
  const notes: string[] = [];
  // Extra prompts: per object, runs of consecutive samples where SAM lost it; one prompt on each run's largest part.
  for (const ob of next) {
    const mine = lost.filter((q) => q.owner === ob.id && q.lostOwner).sort((a, b) => a.s - b.s);
    let k = 0;
    while (k < mine.length) {
      let e = k;
      while (e + 1 < mine.length && mine[e + 1].s - mine[e].s <= 1) e++;
      const run = mine.slice(k, e + 1);
      const best = run.reduce((a, q) => (q.value > a.value ? q : a));
      const sp = samples[best.s];
      if (!ob.prompts.some((pr) => pr.frame === sp.frame)) {
        ob.prompts.push(promptFor(sp, { s: best.s, parts: [best.p], area: sp.parts[best.p].area, value: best.value }, W, Hh, o));
        added.push({ id: ob.id, frame: sp.frame, kind: "extra", area: sp.parts[best.p].area });
      }
      k = e + 1;
    }
    ob.prompts.sort((a, b) => a.frame - b.frame);
  }
  // New objects: the rest, grouped by the object they were taken for (or alone), the largest first.
  const rest = lost.filter((q) => !(q.owner > 0 && q.lostOwner));
  const byOwner = new Map<string, typeof rest>();
  for (const q of rest) {
    const key = q.owner > 0 ? `o${q.owner}` : q.owner < 0 ? `d${q.owner}` : `s${q.s}p${q.p}`;
    byOwner.set(key, [...(byOwner.get(key) ?? []), q]);
  }
  const groups = [...byOwner.values()].map((qs) => qs.reduce((a, q) => (q.value > a.value ? q : a))).sort((a, b) => samples[b.s].parts[b.p].area - samples[a.s].parts[a.p].area);
  let nextId = Math.max(0, ...next.map((ob) => ob.id)) + 1;
  let skipped = 0;
  for (const q of groups) {
    if (next.length >= o.maxObjects) {
      skipped++;
      continue;
    }
    const sp = samples[q.s];
    const id = nextId++;
    next.push({ id, name: `occluder ${id}`, prompts: [promptFor(sp, { s: q.s, parts: [q.p], area: sp.parts[q.p].area, value: q.value }, W, Hh, o)] });
    added.push({ id, frame: sp.frame, kind: "new", area: sp.parts[q.p].area });
  }
  if (skipped) notes.push(`${skipped} uncovered object(s) left out: already ${o.maxObjects} objects.`);
  return { prompts: { objects: next }, added, parts: all, uncovered: all.filter((r) => !r.covered), checked, covered, notes };
}
