/**
 * server/src/tools/ext/outline-track.ts
 *
 * ae_track_multi `outline`: a flat key-coloured surface of any shape (a green cut-out, a round or rounded
 * sign, a card) followed by its outline. A plain keyed surface has no texture inside: all there is to track
 * is its edge against what is behind it. The region track aligns the brightness of the area and its margin
 * with one gain and offset; when the surface turns to or from the light while the background does not, no
 * single gain fits both and the edge is pulled. On Hollywood Camera Work's Green Cloud plate it put the
 * cloud's top lobe 3-5 px off the edge while the board turned, and refused 12 frames. Here each frame's edge
 * is measured where it is: half way between the surface's own key level and the background's level, so the
 * surface's light does not move it.
 *
 * How:
 * - At the reference frame: the key's strength (keyStrength: the colour projected on the key's direction
 *   away from grey), the keyed component inside the area, its outer boundary (Moore neighbour tracing),
 *   resampled every few px, and each point moved along its normal to the half-way crossing (sub-pixel).
 *   A point with no clean key-to-background step there (a hand holding the edge, an `exclude`) only gives
 *   its neighbours a tangent.
 * - Every frame: from a constant-velocity prediction, the outline is carried by H; each point's edge is
 *   found along its normal (the crossing nearest the prediction, from the key's side to the other, half
 *   way between the two levels next to it), and H is refitted to those offsets (point to line, 8
 *   parameters, Huber weights, a few rounds). A miss tries again with a wider search.
 * - A frame is ok when enough of the outline was measured and one plane explains it (90% of the edge
 *   within 3 px at 1080 lines after the fit); else it is ok false with a note.
 * - expected: the fit's covariance carried to the quad's corners. A shape whose edge says little about one
 *   direction (a circle turning in its plane, a board seen nearly edge on) shows it there: the edge alone
 *   cannot place it.
 *
 * Coordinates: image px, pixel i's centre at i (keyStrength's grid); OutlineDirection converts to comp px.
 */

import { applyH, invertH, mulH, quadCheck, solveLinear, type Mat3, type Vec2 } from "./planar-math.js";
import type { DirectionTracker, StepResult } from "./planar.js";
import type { RgbaImage } from "./png-utils.js";
import { compToImgH, imgToCompH, underMatte } from "./region-track.js";
import { keyPresenceOf, keyStrength, type ScreenKey } from "./screen-track.js";
import type { GrayImage } from "./track.js";

const r4 = (v: number): number => Math.round(v * 10000) / 10000;

export interface OutlineModel {
  /** Reference points, image px: on the edge's half-way crossing where `valid`, else on the traced boundary. */
  pts: Vec2[];
  /** +1 or -1: which side of the tangent's normal points out of the surface. */
  sign: number[];
  /** Measured at the reference frame (and not excluded): only these are fitted. */
  valid: boolean[];
  /** The surface's key strength just inside its edge at the reference frame. */
  level: number;
  /** Image px between neighbouring points. */
  spacing: number;
}

export interface OutlineFit {
  H: Mat3;
  /** Points measured on the final pass. */
  used: number;
  /** Share of the valid points measured. */
  coverage: number;
  /** Offsets left after the fit, image px: root mean square and 90th percentile of their size. */
  rms: number;
  p90: number;
  /** The fit's standard error carried to the corners, image px (their mean), or null. */
  expected: number | null;
}

/** Bilinear sample, clamped to the image. */
export function sampleAt(g: GrayImage, x: number, y: number): number {
  const w = g.width;
  const xc = Math.min(Math.max(x, 0), w - 1.001);
  const yc = Math.min(Math.max(y, 0), g.height - 1.001);
  const x0 = Math.floor(xc);
  const y0 = Math.floor(yc);
  const fx = xc - x0;
  const fy = yc - y0;
  const i = y0 * w + x0;
  const d = g.data;
  return d[i] * (1 - fx) * (1 - fy) + d[i + 1] * fx * (1 - fy) + d[i + w] * (1 - fx) * fy + d[i + w + 1] * fx * fy;
}

function median(v: number[]): number {
  if (!v.length) return NaN;
  const s = v.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// W, NW, N, NE, E, SE, S, SW: clockwise on screen (y down).
const DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
];

/**
 * The outer boundary of the mask's first component in raster order (its top-most, then left-most pixel),
 * as pixel centres in order (Moore neighbour tracing, Jacob's stopping rule). Holes are not visited.
 */
export function traceBoundary(mask: Uint8Array, w: number, h: number): Vec2[] {
  let s = -1;
  for (let i = 0; i < w * h; i++) {
    if (mask[i]) {
      s = i;
      break;
    }
  }
  if (s < 0) return [];
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] !== 0;
  const sx = s % w;
  const sy = (s - sx) / w;
  const out: Vec2[] = [[sx, sy]];
  let px = sx;
  let py = sy;
  // The start is the first pixel of its row: its west neighbour is outside.
  let back = 0;
  for (let guard = 0; guard < 4 * w * h + 8; guard++) {
    let found = -1;
    for (let k = 1; k <= 8; k++) {
      const d = (back + k) % 8;
      if (on(px + DIRS[d][0], py + DIRS[d][1])) {
        found = d;
        break;
      }
    }
    if (found < 0) return out;
    const nx = px + DIRS[found][0];
    const ny = py + DIRS[found][1];
    if (px === sx && py === sy && out.length > 1 && nx === out[1][0] && ny === out[1][1]) break;
    // The neighbour looked at just before `found` was outside: it is where the next search starts from.
    const bd = (found + 7) % 8;
    const bx = px + DIRS[bd][0] - nx;
    const by = py + DIRS[bd][1] - ny;
    back = DIRS.findIndex((v) => v[0] === bx && v[1] === by);
    px = nx;
    py = ny;
    out.push([px, py]);
  }
  if (out.length > 1 && out[out.length - 1][0] === sx && out[out.length - 1][1] === sy) out.pop();
  return out;
}

/** The largest 8-connected component of `mask` (area in px), as a mask of its own. */
export function largestComponent(mask: Uint8Array, w: number, h: number): { mask: Uint8Array; area: number } {
  const label = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let best = 0;
  let bestArea = 0;
  let next = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i]) continue;
    next++;
    let area = 0;
    let top = 0;
    stack[top++] = i;
    label[i] = next;
    while (top) {
      const p = stack[--top];
      area++;
      const x = p % w;
      const y = (p - x) / w;
      for (const [dx, dy] of DIRS) {
        const X = x + dx;
        const Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const q = Y * w + X;
        if (mask[q] && !label[q]) {
          label[q] = next;
          stack[top++] = q;
        }
      }
    }
    if (area > bestArea) {
      bestArea = area;
      best = next;
    }
  }
  const out = new Uint8Array(w * h);
  if (best) for (let i = 0; i < w * h; i++) out[i] = label[i] === best ? 1 : 0;
  return { mask: out, area: bestArea };
}

/** A closed polyline resampled every `spacing` px along its length (at least 16 points). */
export function resampleClosed(pts: Vec2[], spacing: number): Vec2[] {
  const n = pts.length;
  if (n < 3) return pts.slice();
  const cum = [0];
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    cum.push(cum[i] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const L = cum[n];
  const m = Math.max(16, Math.floor(L / spacing));
  const out: Vec2[] = [];
  let j = 0;
  for (let k = 0; k < m; k++) {
    const t = (k * L) / m;
    while (j < n - 1 && cum[j + 1] < t) j++;
    const a = pts[j];
    const b = pts[(j + 1) % n];
    const seg = cum[j + 1] - cum[j];
    const f = seg > 0 ? (t - cum[j]) / seg : 0;
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
  }
  return out;
}

/** Unit normals of a closed point list (tangent over two neighbours each side), times `sign`. */
function normalsOf(p: Vec2[], sign: number[]): Vec2[] {
  const n = p.length;
  const out: Vec2[] = new Array(n);
  for (let k = 0; k < n; k++) {
    const a = p[(k - 2 + n) % n];
    const b = p[(k + 2) % n];
    const tx = b[0] - a[0];
    const ty = b[1] - a[1];
    const l = Math.hypot(tx, ty) || 1;
    out[k] = [(ty / l) * sign[k], (-tx / l) * sign[k]];
  }
  return out;
}

const STEP = 0.5;
/** Damping of the fit's normal equations, as a share of their mean diagonal. */
const DAMPING = 1e-6;

/**
 * The surface's level this frame (the median key strength 4-6 px inside the carried outline, over the points
 * that are measured) and the background's next to it (4-6 px outside), as a share of the surface's.
 */
function levelsAt(S: GrayImage, p: Vec2[], nrm: Vec2[], use: (k: number) => boolean): { level: number; bg: number } {
  const inside: number[] = [];
  const outside: number[] = [];
  for (let k = 0; k < p.length; k++) {
    if (!use(k)) continue;
    for (const d of [4, 5, 6]) {
      inside.push(sampleAt(S, p[k][0] - nrm[k][0] * d, p[k][1] - nrm[k][1] * d));
      outside.push(sampleAt(S, p[k][0] + nrm[k][0] * d, p[k][1] + nrm[k][1] * d));
    }
  }
  const level = median(inside);
  return { level, bg: level > 0 ? Math.min(1, Math.max(0, median(outside) / level)) : 0 };
}

/**
 * The signed distance (image px, + outwards) from `p` along `n` to the surface's edge: the crossing nearest
 * the point where the strength, over the level, falls from the key's side to the other (first half way to
 * the frame's background level `bg`, a share of the level), then half way between the highest value up to
 * 8 px inside it and the lowest up to 8.5 px outside it. Null when there is no such step within `range`:
 * no edge there, or not the surface's (its inside under 0.7 of the level, or a step under 0.3 of it).
 */
export function edgeOffset(S: GrayImage, p: Vec2, n: Vec2, level: number, range: number, bg = 0): number | null {
  const steps = Math.round(range / STEP);
  const len = 2 * steps + 1;
  const pr = new Float64Array(len);
  const inv = 1 / Math.max(level, 1e-3);
  for (let j = 0; j < len; j++) {
    const o = (j - steps) * STEP;
    pr[j] = sampleAt(S, p[0] + n[0] * o, p[1] + n[1] * o) * inv;
  }
  const thr0 = Math.min(0.8, Math.max(0.4, (1 + bg) / 2));
  let j0 = -1;
  let bestD = Infinity;
  for (let j = 0; j < len - 1; j++) {
    if (pr[j] >= thr0 && pr[j + 1] < thr0) {
      const d = Math.abs((j - steps) * STEP + STEP / 2);
      if (d < bestD) {
        bestD = d;
        j0 = j;
      }
    }
  }
  if (j0 < 0) return null;
  // The two levels next to the step: medians 2-8 px either side of it (a textured background's darkest
  // pixel would pull the half-way point outwards).
  const a = Math.max(0, j0 - 16);
  const b = Math.min(len, j0 + 18);
  const ins: number[] = [];
  const outs: number[] = [];
  for (let j = a; j <= j0 - 4; j++) ins.push(pr[j]);
  for (let j = j0 + 5; j < b; j++) outs.push(pr[j]);
  if (ins.length < 3 || outs.length < 3) return null;
  const hi = median(ins);
  const lo = median(outs);
  if (hi < 0.7 || hi - lo < 0.3) return null;
  const thr = (hi + lo) / 2;
  let j1 = -1;
  bestD = Infinity;
  for (let j = a; j < b - 1; j++) {
    if (pr[j] >= thr && pr[j + 1] < thr && Math.abs(j - j0) < bestD) {
      bestD = Math.abs(j - j0);
      j1 = j;
    }
  }
  if (j1 < 0) return null;
  return (j1 - steps) * STEP + ((pr[j1] - thr) / (pr[j1] - pr[j1 + 1])) * STEP;
}

/** Centre and scale points to unit size: the fit's normal equations stay well conditioned. */
function normaliser(pts: Vec2[]): Mat3 {
  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p[0];
    cy += p[1];
  }
  cx /= pts.length;
  cy /= pts.length;
  let ss = 0;
  for (const p of pts) ss += (p[0] - cx) ** 2 + (p[1] - cy) ** 2;
  const s = Math.sqrt(ss / pts.length / 2) || 1;
  return [1 / s, 0, -cx / s, 0, 1 / s, -cy / s, 0, 0, 1];
}

const norm9 = (h: Mat3): Mat3 => h.map((v) => v / h[8]);

/** d(u, v)/d(the 8 parameters of G) at a normalised point. */
function jacobianRows(G: Mat3, X: number, Y: number): [number[], number[]] {
  const den = G[6] * X + G[7] * Y + 1;
  const u = (G[0] * X + G[1] * Y + G[2]) / den;
  const v = (G[3] * X + G[4] * Y + G[5]) / den;
  return [
    [X / den, Y / den, 1 / den, 0, 0, 0, (-u * X) / den, (-u * Y) / den],
    [0, 0, 0, X / den, Y / den, 1 / den, (-v * X) / den, (-v * Y) / den],
  ];
}

export interface OutlineFitOptions {
  /** How far along the normals to look on the first round, image px. */
  searchPx: number;
  /** ... and on the later rounds. */
  refinePx: number;
  /** Fewer measured points than this and there is no fit. */
  minPoints: number;
  maxIter?: number;
  /** Points to leave out where they land this frame (under a matte of what is in front). */
  skip?: (x: number, y: number) => boolean;
  /** Corners (image px at the reference frame) the expected error is carried to. */
  corners?: Vec2[];
  /** Floor of the robust scale, image px. */
  minScalePx?: number;
}

interface Measure {
  p: Vec2[];
  nrm: Vec2[];
  idx: number[];
  off: number[];
}

function measure(model: OutlineModel, S: GrayImage, H: Mat3, range: number, skip?: (x: number, y: number) => boolean): Measure | null {
  const p: Vec2[] = [];
  for (const q of model.pts) {
    const c = applyH(H, q);
    if (!c) return null;
    p.push(c);
  }
  const nrm = normalsOf(p, model.sign);
  const margin = range + 2;
  const inImg = (k: number) => p[k][0] > margin && p[k][1] > margin && p[k][0] < S.width - 1 - margin && p[k][1] < S.height - 1 - margin;
  const use = (k: number) => model.valid[k] && inImg(k) && !(skip && skip(p[k][0], p[k][1]));
  const { level, bg } = levelsAt(S, p, nrm, use);
  const idx: number[] = [];
  const off: number[] = [];
  if (!(level > 0)) return { p, nrm, idx, off };
  for (let k = 0; k < p.length; k++) {
    if (!use(k)) continue;
    const o = edgeOffset(S, p[k], nrm[k], level, range, bg);
    if (o === null) continue;
    idx.push(k);
    off.push(o);
  }
  return { p, nrm, idx, off };
}

/**
 * Refits H (reference image px -> frame image px) so the model's outline lands on the key edge in S, from
 * the start H0. Null when too few points were measured.
 */
export function fitOutline(model: OutlineModel, S: GrayImage, H0: Mat3, o: OutlineFitOptions): OutlineFit | null {
  const validIdx = model.valid.map((v, k) => (v ? k : -1)).filter((k) => k >= 0);
  if (validIdx.length < o.minPoints) return null;
  const N = normaliser(validIdx.map((k) => model.pts[k]));
  const Ninv = invertH(N)!;
  const qn = model.pts.map((q) => applyH(N, q) as Vec2);
  const minScale = o.minScalePx ?? 0.3;
  let H = norm9(H0);
  let lastNormal: number[][] | null = null;
  let lastSigma2 = 0;
  let lastM: Mat3 | null = null;
  let lastG: Mat3 | null = null;
  const maxIter = o.maxIter ?? 15;
  for (let it = 0; it < maxIter; it++) {
    const m = measure(model, S, H, it === 0 ? o.searchPx : o.refinePx, o.skip);
    if (!m || m.idx.length < o.minPoints) return null;
    const M = normaliser(m.idx.map((k) => m.p[k]));
    const Minv = invertH(M)!;
    const G = norm9(mulH(mulH(M, H), Ninv));
    const sM = M[0];
    const rows: number[][] = [];
    const rhs: number[] = [];
    for (let j = 0; j < m.idx.length; j++) {
      const k = m.idx[j];
      const [ju, jv] = jacobianRows(G, qn[k][0], qn[k][1]);
      const n = m.nrm[k];
      rows.push(ju.map((v, c) => n[0] * v + n[1] * jv[c]));
      rhs.push(m.off[j] * sM);
    }
    let w = new Array<number>(rows.length).fill(1);
    let d: number[] | null = null;
    let AtA: number[][] = [];
    let resid: number[] = [];
    for (let round = 0; round < 4; round++) {
      AtA = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
      const Atb = new Array<number>(8).fill(0);
      for (let r = 0; r < rows.length; r++) {
        const a = rows[r];
        const wr = w[r];
        for (let i = 0; i < 8; i++) {
          Atb[i] += wr * a[i] * rhs[r];
          for (let c = i; c < 8; c++) AtA[i][c] += wr * a[i] * a[c];
        }
      }
      for (let i = 0; i < 8; i++) for (let c = 0; c < i; c++) AtA[i][c] = AtA[c][i];
      // A little damping: a direction the edge says nothing about (a circle's turn in its plane) stays where the
      // prediction put it instead of making the solve singular; its expected error then shows it is unknown.
      let trace = 0;
      for (let i = 0; i < 8; i++) trace += AtA[i][i];
      for (let i = 0; i < 8; i++) AtA[i][i] += DAMPING * (trace / 8) + 1e-12;
      d = solveLinear(AtA, Atb);
      if (!d) return null;
      resid = rows.map((a, r) => (a.reduce((s, v, i) => s + v * d![i], 0) - rhs[r]) / sM);
      const sc = Math.max(minScale, 1.4826 * median(resid.map(Math.abs)));
      w = resid.map((r) => 1 / Math.max(1, Math.abs(r) / (2 * sc)));
    }
    const Gn = G.map((v, i) => (i < 8 ? v + d![i] : v));
    H = norm9(mulH(mulH(Minv, Gn), N));
    let wsum = 0;
    let wr2 = 0;
    for (let r = 0; r < resid.length; r++) {
      wsum += w[r];
      wr2 += w[r] * (resid[r] * sM) ** 2;
    }
    lastNormal = AtA;
    lastSigma2 = wr2 / Math.max(1, wsum - 8);
    lastM = M;
    lastG = Gn;
    let move = 0;
    for (const a of rows) move = Math.max(move, Math.abs(a.reduce((s, v, i) => s + v * d![i], 0)) / sM);
    if (move < 0.01) break;
  }
  const fin = measure(model, S, H, o.refinePx, o.skip);
  if (!fin || fin.idx.length < o.minPoints) return null;
  const abs = fin.off.map(Math.abs).sort((a, b) => a - b);
  const rms = Math.sqrt(fin.off.reduce((s, v) => s + v * v, 0) / fin.off.length);
  const p90 = abs[Math.min(abs.length - 1, Math.floor(0.9 * abs.length))];
  let expected: number | null = null;
  if (o.corners && lastNormal && lastM && lastG) {
    // Covariance of the 8 parameters: sigma^2 (A'WA)^-1, column by column.
    const cov: number[][] = [];
    let okCov = true;
    for (let c = 0; c < 8 && okCov; c++) {
      const e = new Array<number>(8).fill(0);
      e[c] = 1;
      const col = solveLinear(lastNormal, e);
      if (!col) okCov = false;
      else cov.push(col.map((v) => v * lastSigma2));
    }
    if (okCov) {
      let sum = 0;
      for (const c of o.corners) {
        const cn = applyH(N, c) as Vec2;
        const [ju, jv] = jacobianRows(lastG, cn[0], cn[1]);
        let vu = 0;
        let vv = 0;
        for (let i = 0; i < 8; i++) {
          for (let j = 0; j < 8; j++) {
            vu += ju[i] * cov[j][i] * ju[j];
            vv += jv[i] * cov[j][i] * jv[j];
          }
        }
        sum += Math.sqrt(Math.max(0, vu + vv)) / lastM[0];
      }
      expected = Number.isFinite(sum) ? sum / o.corners.length : null;
    }
  }
  return { H, used: fin.idx.length, coverage: fin.idx.length / validIdx.length, rms, p90, expected };
}

export interface BuildOutlineOptions {
  /** Image px between outline points (more spacing for a long outline: at most 1200 points). */
  spacingPx: number;
  /** How far along the normals the reference edge is looked for, image px. */
  searchPx: number;
  /** Points not to fit (image px at the reference frame): where the surface's edge is held or covered. */
  excluded?: (x: number, y: number) => boolean;
}

/**
 * The reference outline: the key's component inside `allowed` (1 = inside the area, image px), its outer
 * boundary resampled and moved to the edge's half-way crossings. Throws an Error with the reason (in words)
 * when there is no usable outline.
 */
export function buildOutline(img: RgbaImage, key: ScreenKey, allowed: Float32Array, o: BuildOutlineOptions): OutlineModel {
  const { width: w, height: h } = img;
  const S = keyStrength(img, key, [0, 0, w - 1, h - 1]);
  const v: number[] = [];
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let i = 0; i < w * h; i++) {
    if (!(allowed[i] > 0)) continue;
    const x = i % w;
    const y = (i - x) / w;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  if (x1 < 0) throw new Error("the area is outside the frame");
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 40000)));
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      const i = y * w + x;
      if (!(allowed[i] > 0)) continue;
      if (keyPresenceOf(key, img.data[i * 4], img.data[i * 4 + 1], img.data[i * 4 + 2]) >= 0.9) v.push(S.data[i]);
    }
  }
  const level0 = median(v);
  if (!(v.length >= 20 && level0 > 0)) throw new Error("no part of the area has the key colour");
  const bin = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) bin[i] = allowed[i] > 0 && S.data[i] > 0.5 * level0 ? 1 : 0;
  const comp = largestComponent(bin, w, h);
  if (comp.area < 400) throw new Error(`the keyed part of the area is ${comp.area} px, too small to follow by its outline`);
  const boundary = traceBoundary(comp.mask, w, h);
  // The area must hold the whole surface: a boundary that runs along the area's own edge is the area's, not the surface's.
  let cut = 0;
  for (const [bx, by] of boundary) {
    let edge = false;
    for (const [dx, dy] of DIRS) {
      const X = bx + dx;
      const Y = by + dy;
      if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
      if (!(allowed[Y * w + X] > 0)) edge = true;
    }
    if (edge) cut++;
  }
  if (cut > 0.05 * boundary.length) {
    throw new Error(`the keyed surface runs into the edge of the area (${Math.round((100 * cut) / boundary.length)}% of its outline): draw the area round all of it, with a margin`);
  }
  let spacing = o.spacingPx;
  let perimeter = 0;
  for (let i = 0; i < boundary.length; i++) {
    const a = boundary[i];
    const b = boundary[(i + 1) % boundary.length];
    perimeter += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  spacing = Math.max(spacing, perimeter / 1200);
  const pts = resampleClosed(boundary, spacing);
  const ones = pts.map(() => 1);
  const n0 = normalsOf(pts, ones);
  const cm: GrayImage = { width: w, height: h, data: Float32Array.from(comp.mask) };
  const sign = pts.map((p, k) => {
    const out = sampleAt(cm, p[0] + n0[k][0] * 2.5, p[1] + n0[k][1] * 2.5);
    const inn = sampleAt(cm, p[0] - n0[k][0] * 2.5, p[1] - n0[k][1] * 2.5);
    return out < inn ? 1 : -1;
  });
  const nrm = normalsOf(pts, sign);
  const margin = o.searchPx + 2;
  const inImg = (p: Vec2) => p[0] > margin && p[1] > margin && p[0] < w - 1 - margin && p[1] < h - 1 - margin;
  const { level, bg } = levelsAt(S, pts, nrm, (k) => inImg(pts[k]));
  const valid: boolean[] = [];
  const ref: Vec2[] = [];
  for (let k = 0; k < pts.length; k++) {
    const p = pts[k];
    const ex = o.excluded ? o.excluded(p[0], p[1]) : false;
    const off = !ex && inImg(p) ? edgeOffset(S, p, nrm[k], level, o.searchPx, bg) : null;
    valid.push(off !== null);
    ref.push(off === null ? [p[0], p[1]] : [p[0] + nrm[k][0] * off, p[1] + nrm[k][1] * off]);
  }
  const nValid = valid.filter(Boolean).length;
  if (nValid < 24) throw new Error(`only ${nValid} points of the outline have a clean step from the key colour to what is behind it`);
  return { pts: ref, sign, valid, level, spacing };
}

export interface OutlineDirectionOptions {
  /** Image px. */
  searchPx: number;
  wideSearchPx: number;
  refinePx: number;
  /** A frame whose 90th-percentile edge offset after the fit is over this is not ok, image px. */
  limitPx: number;
  /** Share of the valid points that must be measured. */
  minCoverage: number;
  /** Margin round a holdout matte, image px. */
  matteMarginPx: number;
}

/**
 * The outline fit as a tracking direction: frames in comp px. Constant-velocity prediction from the last two
 * good frames (none after a miss), a wider search when the first fails, ok false with a note when neither fits.
 */
export class OutlineDirection implements DirectionTracker {
  private H: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  private H2: Mat3 | null = null;
  private misses = 0;
  private readonly cornersImg: Vec2[];
  private readonly minPoints: number;

  constructor(
    private readonly model: OutlineModel,
    private readonly key: ScreenKey,
    private readonly quad: Vec2[],
    private readonly scale: number,
    private readonly maxMisses: number,
    private readonly opts: OutlineDirectionOptions
  ) {
    this.cornersImg = quad.map((p) => [p[0] * scale - 0.5, p[1] * scale - 0.5] as Vec2);
    this.minPoints = Math.max(12, Math.ceil(opts.minCoverage * model.valid.filter(Boolean).length));
  }

  get lastH(): Mat3 {
    return imgToCompH(this.H, this.scale);
  }

  get prevH(): Mat3 | null {
    return this.H2 ? imgToCompH(this.H2, this.scale) : null;
  }

  restore(last: Mat3, prev: Mat3 | null): void {
    this.H = compToImgH(last, this.scale);
    this.H2 = prev ? compToImgH(prev, this.scale) : null;
  }

  private predict(): Mat3 {
    if (this.H2 && this.misses === 0) {
      const inv = invertH(this.H2);
      if (inv) return norm9(mulH(mulH(this.H, inv), this.H));
    }
    return this.H;
  }

  step(_gray: GrayImage, time: number, rgba?: RgbaImage, matte?: GrayImage): StepResult {
    if (!rgba) throw new Error("an outline track needs the frame's colours");
    const pred = this.predict();
    // The key's strength only round where the outline can be.
    let bx0 = Infinity;
    let by0 = Infinity;
    let bx1 = -Infinity;
    let by1 = -Infinity;
    for (const q of this.model.pts) {
      const p = applyH(pred, q) ?? applyH(this.H, q);
      if (!p) continue;
      bx0 = Math.min(bx0, p[0]);
      by0 = Math.min(by0, p[1]);
      bx1 = Math.max(bx1, p[0]);
      by1 = Math.max(by1, p[1]);
    }
    const m = this.opts.wideSearchPx + 12;
    const S = keyStrength(rgba, this.key, [bx0 - m, by0 - m, bx1 + m, by1 + m]);
    const r = this.opts.matteMarginPx;
    const skip = matte ? (x: number, y: number) => underMatte(matte, x, y, r) : undefined;
    const base = { refinePx: this.opts.refinePx, minPoints: this.minPoints, skip, corners: this.cornersImg, minScalePx: 0.3 * Math.max(1, rgba.height / 1080) };
    const good = (f: OutlineFit | null): boolean => !!f && f.p90 <= this.opts.limitPx && quadCheck(this.cornersImg.map((c) => applyH(f.H, c) ?? [NaN, NaN])).ok;
    let fit = fitOutline(this.model, S, pred, { ...base, searchPx: this.opts.searchPx });
    if (!good(fit) || !fit) {
      const wide = fitOutline(this.model, S, pred, { ...base, searchPx: this.opts.wideSearchPx });
      if (wide && (!fit || wide.p90 < fit.p90)) fit = wide;
    }
    if (!good(fit) || !fit) {
      this.misses++;
      if (this.misses >= this.maxMisses) return { frame: null, stop: "lost", lost: [], reacquired: [] };
      const nValid = this.model.valid.filter(Boolean).length;
      const note = !fit
        ? `the outline was not found: fewer than ${this.minPoints} of its ${nValid} edge points had a key edge near where it should be (covered, out of frame, or moved further than the search)`
        : fit.p90 > this.opts.limitPx
          ? `one plane does not fit the outline here: 90% of its edge is within ${r4(fit.p90 / this.scale)} px of the fit (limit ${r4(this.opts.limitPx / this.scale)} px): bent, covered along a long stretch, or another edge taken for it`
          : "the fitted outline folds over (not a quad at the corners)";
      return {
        frame: { time, ok: false, H: null, points: this.quad.map(() => null), confidence: this.quad.map(() => null), rms_px: null, expected_px: null, inliers: fit ? fit.used : 0, note },
        stop: null,
        lost: [],
        reacquired: [],
      };
    }
    this.H2 = this.H;
    this.H = fit.H;
    this.misses = 0;
    const Hc = imgToCompH(fit.H, this.scale);
    return {
      frame: {
        time,
        ok: true,
        H: Hc,
        points: this.quad.map((p) => applyH(Hc, p)),
        confidence: this.quad.map(() => r4(fit!.coverage)),
        rms_px: r4(fit.rms / this.scale),
        expected_px: fit.expected === null ? null : r4(fit.expected / this.scale),
        inliers: fit.used,
        coverage: r4(fit.coverage),
      },
      stop: null,
      lost: [],
      reacquired: [],
    };
  }
}

/** Douglas-Peucker on an open polyline: the indexes kept within `tol` px. */
function dpKeep(p: Vec2[], a: number, b: number, tol: number, keep: Uint8Array): void {
  let worst = -1;
  let wi = -1;
  const [ax, ay] = p[a];
  const dx = p[b][0] - ax;
  const dy = p[b][1] - ay;
  const len = Math.hypot(dx, dy);
  for (let i = a + 1; i < b; i++) {
    const d = len > 1e-9 ? Math.abs((p[i][0] - ax) * dy - (p[i][1] - ay) * dx) / len : Math.hypot(p[i][0] - ax, p[i][1] - ay);
    if (d > worst) {
      worst = d;
      wi = i;
    }
  }
  if (wi >= 0 && worst > tol) {
    keep[wi] = 1;
    dpKeep(p, a, wi, tol, keep);
    dpKeep(p, wi, b, tol, keep);
  }
}

/**
 * The reference outline as a polygon in comp px (an insert's mask, ae_screen_replace shape "track"): the points
 * measured at the reference frame where they are; a stretch with no edge there (a hand holding it, an exclude)
 * bridged by a cubic that leaves and joins the measured outline along its own direction either side, so the mask
 * neither follows the hand nor cuts across a round lobe (a straight bridge did, on HCW's green cloud: the board
 * showed green beside both hands); thinned to within `tolPx` (Douglas-Peucker, both halves of the closed outline).
 */
export function outlinePolygon(model: OutlineModel, scale: number, tolPx = 0.25): Vec2[] {
  const n = model.pts.length;
  const valid = model.valid;
  const firstValid = valid.indexOf(true);
  const pts: Vec2[] = model.pts.map((p) => [p[0], p[1]] as Vec2);
  if (firstValid >= 0) {
    // Walk once round from a measured point, bridging each run of unmeasured ones.
    // The outline's direction per step at a measured point, from the measured points behind it (or after it).
    const stepDir = (k: number, dir: 1 | -1): Vec2 | null => {
      for (const m of [3, 2, 1]) {
        const o = (k - dir * m + n * 4) % n;
        if (!valid[o]) continue;
        const a = dir === 1 ? model.pts[o] : model.pts[k];
        const b = dir === 1 ? model.pts[k] : model.pts[o];
        return [(b[0] - a[0]) / m, (b[1] - a[1]) / m];
      }
      return null;
    };
    let last = firstValid;
    for (let step = 1; step <= n; step++) {
      const k = (firstValid + step) % n;
      if (!valid[k]) continue;
      const gap = (k - last + n) % n;
      if (gap > 1) {
        const P0 = model.pts[last];
        const P1 = model.pts[k];
        // Leaving P0 along the outline before the gap, arriving at P1 along the outline after it (cubic Hermite, per step).
        const d0 = stepDir(last, 1);
        const d1 = stepDir(k, -1);
        for (let j = 1; j < gap; j++) {
          const t = j / gap;
          const i = (last + j) % n;
          if (!d0 || !d1) {
            pts[i] = [P0[0] + (P1[0] - P0[0]) * t, P0[1] + (P1[1] - P0[1]) * t];
            continue;
          }
          const t2 = t * t;
          const t3 = t2 * t;
          const h00 = 2 * t3 - 3 * t2 + 1;
          const h10 = t3 - 2 * t2 + t;
          const h01 = -2 * t3 + 3 * t2;
          const h11 = t3 - t2;
          pts[i] = [
            h00 * P0[0] + h10 * gap * d0[0] + h01 * P1[0] + h11 * gap * d1[0],
            h00 * P0[1] + h10 * gap * d0[1] + h01 * P1[1] + h11 * gap * d1[1],
          ];
        }
      }
      last = k;
    }
  }
  const comp = pts.map((p) => [(p[0] + 0.5) / scale, (p[1] + 0.5) / scale] as Vec2);
  if (comp.length < 4) return comp;
  // Split the closed outline at point 0 and the point furthest from it, thin each half.
  let far = 0;
  let farD = -1;
  for (let i = 1; i < comp.length; i++) {
    const d = Math.hypot(comp[i][0] - comp[0][0], comp[i][1] - comp[0][1]);
    if (d > farD) {
      farD = d;
      far = i;
    }
  }
  const ring = [...comp, comp[0]];
  const keep = new Uint8Array(ring.length);
  keep[0] = 1;
  keep[far] = 1;
  keep[ring.length - 1] = 1;
  const tol = tolPx / Math.max(1e-9, scale);
  dpKeep(ring, 0, far, tol, keep);
  dpKeep(ring, far, ring.length - 1, tol, keep);
  const out: Vec2[] = [];
  for (let i = 0; i < ring.length - 1; i++) if (keep[i]) out.push([Math.round(ring[i][0] * 100) / 100, Math.round(ring[i][1] * 100) / 100]);
  return out;
}
