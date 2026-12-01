/**
 * server/src/tools/ext/vanish.ts
 *
 * A surface's own perspective from the lines on it, as fSpy reads it from vanishing lines: a facade's floors and
 * columns, a wall's courses of brick, a poster's printed rules. Each family of lines that are parallel on the
 * surface meets at one vanishing point in the picture; a rectangle drawn on the surface has its sides through those
 * points. A quad drawn by eye on a region with no edge of its own (a billboard on a facade) is a rectangle on the
 * screen, not on the surface: on the HD drone plate of a block of flats, whose columns lean 8 degrees toward the
 * middle at the quad's right side, the insert leaned against the building.
 *
 * Edgels (pixels with a clear gradient, each a short line along its edge, its direction from the structure tensor
 * over 5 x 5 px) round the quad are split into the family along its top and bottom and the family along its sides;
 * each family's vanishing point is found by RANSAC (the point most edgels point at, within VANISH_TOL_DEG) and refined
 * by least squares. Pure, image px (index coordinates).
 */

import type { Vec2 } from "./planar-math.js";
import { boxBlurGray, type GrayImage } from "./track.js";
import { sobel } from "./edges.js";

type V3 = [number, number, number];
const cross3 = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const RAD = Math.PI / 180;

/** An edgel counts for a vanishing point when its direction is within this of the direction to it. */
export const VANISH_TOL_DEG = 1.5;
/** In the refinement an edgel counts at most this far off (degrees): a robust square. */
const VANISH_CAP_DEG = 3;
/** Edgels within this of a side's direction belong to that side's family. */
const FAMILY_DEG = 22;
/** The weakest gradient (gray levels per px) an edgel has, and how far round the quad (share of its size) edgels are taken. */
const EDGEL_MIN = 12;
const REACH = 0.25;
/** A family needs this many edgels, and this share of them on its point, to be read. */
const MIN_EDGELS = 150;
const MIN_SUPPORT = 0.35;
/** Edgels a family is read from, at most (sampled evenly). */
const MAX_EDGELS = 6000;

interface Edgel {
  p: Vec2;
  /** Unit direction along the edge. */
  d: Vec2;
  w: number;
}

export interface VanishFamily {
  /** Homogeneous vanishing point (w 0: the lines are parallel in the picture). */
  vp: V3;
  edgels: number;
  support: number;
}

/** The edgels in the box round a quad: direction along the edge from the structure tensor, weight its strength. */
function edgelsRound(gray: GrayImage, quad: Vec2[]): Edgel[] {
  // Smoothed first (two 3 x 3 box passes, about a Gaussian of 1.15 px): on a sharp edge the 3 x 3 Sobel's direction
  // is off by up to 1-2 degrees with the edge's angle, and a family's point moved with it (a synthetic facade's
  // columns: 1.6 degrees at a side).
  const gr = sobel(boxBlurGray(boxBlurGray(gray, 1), 1));
  const { width: w, height: h } = gr;
  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  const mx = (Math.max(...xs) - Math.min(...xs)) * REACH;
  const my = (Math.max(...ys) - Math.min(...ys)) * REACH;
  const x0 = Math.max(3, Math.floor(Math.min(...xs) - mx));
  const x1 = Math.min(w - 4, Math.ceil(Math.max(...xs) + mx));
  const y0 = Math.max(3, Math.floor(Math.min(...ys) - my));
  const y1 = Math.min(h - 4, Math.ceil(Math.max(...ys) + my));
  const out: Edgel[] = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * w + x;
      if (gr.mag[i] < EDGEL_MIN) continue;
      // Structure tensor over 5 x 5: the edge runs along its smaller eigenvector.
      let a = 0;
      let b = 0;
      let c = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const j = i + dy * w + dx;
          a += gr.gx[j] * gr.gx[j];
          b += gr.gx[j] * gr.gy[j];
          c += gr.gy[j] * gr.gy[j];
        }
      }
      const tr = a + c;
      const disc = Math.sqrt(((a - c) / 2) ** 2 + b * b);
      const l1 = tr / 2 + disc;
      const l2 = tr / 2 - disc;
      // A clear line, not a corner or a blob: the tensor much stronger across than along.
      if (l1 <= 0 || l2 > 0.1 * l1) continue;
      // Gradient direction: the larger eigenvector; the edge is perpendicular to it.
      const gAng = 0.5 * Math.atan2(2 * b, a - c);
      out.push({ p: [x, y], d: [-Math.sin(gAng), Math.cos(gAng)], w: Math.sqrt(l1) });
    }
  }
  return out;
}

/** The angle (degrees, 0..90) between an edgel's direction and the direction from it to a vanishing point. */
function offAngle(e: Edgel, vp: V3): number {
  let dx: number;
  let dy: number;
  if (Math.abs(vp[2]) < 1e-9) {
    dx = vp[0];
    dy = vp[1];
  } else {
    dx = vp[0] / vp[2] - e.p[0];
    dy = vp[1] / vp[2] - e.p[1];
  }
  const n = Math.hypot(dx, dy);
  if (n < 1e-9) return 0;
  const c = Math.abs((dx * e.d[0] + dy * e.d[1]) / n);
  return Math.acos(Math.min(1, c)) / RAD;
}

const lineOf = (e: Edgel): V3 => {
  const l = cross3([e.p[0], e.p[1], 1], [e.p[0] + e.d[0], e.p[1] + e.d[1], 1]);
  const n = Math.hypot(l[0], l[1]);
  return [l[0] / n, l[1] / n, l[2] / n];
};

/** The vanishing point most of a family's edgels point at: RANSAC over pairs, then least squares on its inliers. */
export function familyPoint(edgels: Edgel[], seed = 1): VanishFamily | null {
  if (edgels.length < MIN_EDGELS) return null;
  const step = Math.max(1, Math.floor(edgels.length / MAX_EDGELS));
  const es = edgels.filter((_, i) => i % step === 0);
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  let best: { vp: V3; score: number } | null = null;
  for (let it = 0; it < 600; it++) {
    const a = es[Math.floor(rnd() * es.length)];
    const b = es[Math.floor(rnd() * es.length)];
    if (Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]) < 20) continue;
    const vp = cross3(lineOf(a), lineOf(b));
    const n = Math.hypot(vp[0], vp[1], vp[2]);
    if (n < 1e-12) continue;
    const v: V3 = [vp[0] / n, vp[1] / n, vp[2] / n];
    let score = 0;
    for (const e of es) if (offAngle(e, v) < VANISH_TOL_DEG) score += e.w;
    if (!best || score > best.score) best = { vp: v, score };
  }
  if (!best) return null;
  // Refined on the Gaussian sphere (the point as a direction from the edgels' middle, so a point at infinity is an
  // ordinary one): a pattern search for the direction that minimises the edgels' angles off it, each capped at
  // VANISH_CAP_DEG (a robust square). A least-squares fit to the lines weighs edgels by their distance to the point,
  // and on a synthetic facade left the columns' point 1.7 degrees off at a side; this holds it to a tenth.
  const inl = es.filter((e) => offAngle(e, best!.vp) < VANISH_TOL_DEG);
  const cx = es.reduce((a, e) => a + e.p[0], 0) / es.length;
  const cy = es.reduce((a, e) => a + e.p[1], 0) / es.length;
  const sc = 1000;
  const fromSphere = (th: number, ph: number): V3 => {
    const u: V3 = [Math.sin(th) * Math.cos(ph), Math.sin(th) * Math.sin(ph), Math.cos(th)];
    return [u[0] + (cx * u[2]) / sc, u[1] + (cy * u[2]) / sc, u[2] / sc];
  };
  const toSphere = (v: V3): [number, number] => {
    let u: V3 = [v[0] - cx * v[2], v[1] - cy * v[2], v[2] * sc];
    const n = Math.hypot(...u);
    u = [u[0] / n, u[1] / n, u[2] / n];
    if (u[2] < 0) u = [-u[0], -u[1], -u[2]];
    return [Math.acos(Math.min(1, u[2])), Math.atan2(u[1], u[0])];
  };
  const cost = (th: number, ph: number) => {
    const v = fromSphere(th, ph);
    let c = 0;
    for (const e of inl) c += e.w * Math.min(offAngle(e, v), VANISH_CAP_DEG) ** 2;
    return c;
  };
  let [th, ph] = toSphere(best.vp);
  let cur = cost(th, ph);
  for (let step = 0.02; step > 1e-5; ) {
    let moved = false;
    for (const [dt, dp] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
      const c = cost(th + dt, ph + dp);
      if (c < cur) {
        cur = c;
        th += dt;
        ph += dp;
        moved = true;
        break;
      }
    }
    if (!moved) step /= 2;
  }
  const vRaw = fromSphere(th, ph);
  const vn = Math.hypot(...vRaw);
  const vp: V3 = [vRaw[0] / vn, vRaw[1] / vn, vRaw[2] / vn];
  const support = inl.length / es.length;
  if (support < MIN_SUPPORT) return null;
  return { vp, edgels: es.length, support: Math.round(support * 1000) / 1000 };
}

/** The eigenvector of a symmetric 3 x 3 matrix with the smallest eigenvalue (inverse power iteration on M + eps). */
function smallestEigen(M: number[]): V3 | null {
  const tr = M[0] + M[4] + M[8];
  const eps = 1e-9 * (tr || 1);
  const A = M.map((v, i) => (i % 4 === 0 ? v + eps : v));
  const det =
    A[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * A[7] - A[4] * A[6]);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-30) return null;
  const inv = [
    (A[4] * A[8] - A[5] * A[7]) / det,
    (A[2] * A[7] - A[1] * A[8]) / det,
    (A[1] * A[5] - A[2] * A[4]) / det,
    (A[5] * A[6] - A[3] * A[8]) / det,
    (A[0] * A[8] - A[2] * A[6]) / det,
    (A[2] * A[3] - A[0] * A[5]) / det,
    (A[3] * A[7] - A[4] * A[6]) / det,
    (A[1] * A[6] - A[0] * A[7]) / det,
    (A[0] * A[4] - A[1] * A[3]) / det,
  ];
  let v: V3 = [0.577, 0.577, 0.577];
  for (let k = 0; k < 60; k++) {
    const nv: V3 = [inv[0] * v[0] + inv[1] * v[1] + inv[2] * v[2], inv[3] * v[0] + inv[4] * v[1] + inv[5] * v[2], inv[6] * v[0] + inv[7] * v[1] + inv[8] * v[2]];
    const n = Math.hypot(...nv);
    if (!(n > 0)) return null;
    v = [nv[0] / n, nv[1] / n, nv[2] / n];
  }
  return v;
}

export interface QuadLines {
  /** The family along the top and bottom (across) and along the sides (down); null where none is clear. */
  across: VanishFamily | null;
  down: VanishFamily | null;
  /** The quad with its sides through the vanishing points, its sides' middles kept (null when a family is missing). */
  aligned: Vec2[] | null;
  /** How many degrees each side (top, right, bottom, left) turns to run through its family's point. */
  turn_deg: [number, number, number, number] | null;
}

const angleOf = (a: Vec2, b: Vec2): number => Math.atan2(b[1] - a[1], b[0] - a[0]);
const dirDiff = (a: number, b: number): number => {
  let d = Math.abs(a - b) % Math.PI;
  if (d > Math.PI / 2) d = Math.PI - d;
  return d;
};

/** A quad's sides against the line families on the surface round it (image px; UL, UR, LR, LL). */
export function quadLines(gray: GrayImage, quad: Vec2[]): QuadLines {
  const es = edgelsRound(gray, quad);
  const across = (angleOf(quad[0], quad[1]) + angleOf(quad[3], quad[2])) / 2;
  const down = (angleOf(quad[0], quad[3]) + angleOf(quad[1], quad[2])) / 2;
  const fam = (dir: number) => es.filter((e) => dirDiff(Math.atan2(e.d[1], e.d[0]), dir) < FAMILY_DEG * RAD);
  const a = familyPoint(fam(across), 7);
  const d = familyPoint(fam(down), 11);
  if (!a || !d) return { across: a, down: d, aligned: null, turn_deg: null };
  const mid = (p: Vec2, q: Vec2): V3 => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, 1];
  // Each side through its own middle and its family's point.
  const sideLine = (i: number): V3 => cross3(mid(quad[i], quad[(i + 1) % 4]), i % 2 === 0 ? a.vp : d.vp);
  const L = [0, 1, 2, 3].map(sideLine);
  const corners: Vec2[] = [];
  for (let k = 0; k < 4; k++) {
    const p = cross3(L[(k + 3) % 4], L[k]);
    if (Math.abs(p[2]) < 1e-12) return { across: a, down: d, aligned: null, turn_deg: null };
    corners.push([p[0] / p[2], p[1] / p[2]]);
  }
  const turn = [0, 1, 2, 3].map((i) => Math.round((dirDiff(angleOf(quad[i], quad[(i + 1) % 4]), angleOf(corners[i], corners[(i + 1) % 4])) / RAD) * 100) / 100) as [number, number, number, number];
  return { across: a, down: d, aligned: corners, turn_deg: turn };
}
