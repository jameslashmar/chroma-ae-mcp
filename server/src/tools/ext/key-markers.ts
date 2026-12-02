/**
 * server/src/tools/ext/key-markers.ts
 *
 * The dark tracking markers (crosses, dots) on a green or blue screen, used where the screen's own sides cannot place
 * it. A tablet lifted away fast (HD plate 10, 7.05-7.30 s) shows its left, right and bottom sides; its top is out of
 * the frame. Carried on from the frames before, the top sat so that the screen's middle cross was 19-32 px below where
 * the track put it, and the insert's content slid down the screen while its edges held. The markers fix the rest: each
 * is measured as the centroid of the screen's dark (not key, not bright) pixels round where it is predicted, in a
 * window as wide as the frame's motion smears it (the centroid of a smear is the mark at mid-exposure, as the measured
 * sides are), and the quad is solved on the measured sides and markers together.
 */

import type { Line } from "./edges.js";
import { applyH, solveModel, type Mat3, type Vec2 } from "./planar-math.js";
import type { RgbaImage } from "./png-utils.js";
import { insideConvex } from "./screenrep.js";
import { keyStrength, type ScreenKey } from "./screen-track.js";

/**
 * A marker on the reference frame: where it is (comp px), its dark mass and the radius it spans, at that frame's scale;
 * `ink`, the chromaticity [r, g] / (r + g + b) of its pixels (the ink mixed with some key at its rim).
 */
export interface KeyMarker {
  at: Vec2;
  mass: number;
  radius: number;
  ink?: [number, number];
}

/** A pixel is the marker's in proportion to how far it is from the key, if it is darker than this share of the key's luma (light skin is not). */
const MARKER_LUMA_SHARE = 0.85;
/**
 * Something dark in front (darker or shaded skin, a sleeve or a stylus of another colour than the ink) is told from the
 * markers by colour: the screen's own pixels round a marker are its ink, the key and mixes of the two, whose
 * chromaticity lies on the line from the key's through the ink's. A pixel off that line by more than this is not the
 * marker's: dark skin (125, 88, 66) is 0.09 off it on a green screen with black crosses. Pixels darker than
 * INK_CHROMA_MIN_SUM (r + g + b) are not judged by colour: noise moves their chromaticity.
 */
const INK_OFF_LINE = 0.05;
const INK_CHROMA_MIN_SUM = 120;
/** Markers are blobs this share of the screen's area at least and at most. */
const MARKER_MIN_AREA = 0.0002;
const MARKER_MAX_AREA = 0.02;
/** Markers are looked for this many px inside the screen's outline (its frame's dark edge is not one). */
const MARKER_INSET_PX = 3;
/** A marker's blob spans at most this share of the screen's shortest side (a strip of its frame spans the side). */
const MARKER_MAX_SPAN = 0.3;
/** A window with more than this share of bright not-key pixels (a hand) does not measure its marker. */
const MARKER_MAX_SKIN = 0.08;
/** Nor one where a hand's edge on the screen runs longer than this share of the window's radius. */
const MARKER_MAX_TOUCH = 0.25;
/**
 * A measured mass outside these shares of the expected one is not the marker. The floor is low: a marker seen edge-on
 * and smeared keeps less of its dark than its size there says (HD tablet lifted: 0.15-0.4).
 */
const MARKER_MASS_MIN = 0.12;
const MARKER_MASS_MAX = 2.5;
/** The dark in the marker's own window is at least this share of what the wide search window held (one blob, not scattered dark). */
const MARKER_COMPACT = 0.7;

const centroidOf = (q: Vec2[]): Vec2 => [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4];
const inset = (q: Vec2[], s: number): Vec2[] => {
  const c = centroidOf(q);
  return q.map((p) => [c[0] + (p[0] - c[0]) * s, c[1] + (p[1] - c[1]) * s] as Vec2);
};
export const quadArea = (q: Vec2[]): number => {
  let a = 0;
  for (let i = 0; i < 4; i++) a += q[i][0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * q[i][1];
  return Math.abs(a) / 2;
};

/**
 * The key's level on a frame (its strength over the middle of the quad, img px, that is in the frame: the upper middle,
 * as markers and hands pull the median down) and the luma of its pixels there (a screen tilted to the light brightens).
 */
function keyLevel(img: RgbaImage, strength: Float32Array, q: Vec2[]): { level: number; luma: number } | null {
  const w = img.width;
  const h = img.height;
  const inner = inset(q, 0.6);
  const xs = inner.map((p) => p[0]);
  const ys = inner.map((p) => p[1]);
  const vals: number[] = [];
  const at: number[] = [];
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const x1 = Math.min(w - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const y1 = Math.min(h - 1, Math.ceil(Math.max(...ys)));
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 20000)));
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      if (!insideConvex(inner, [x, y])) continue;
      vals.push(strength[y * w + x]);
      at.push(y * w + x);
    }
  }
  if (vals.length < 50) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const level = sorted[Math.floor(sorted.length * 0.6)];
  if (!(level > 0)) return null;
  const lumas = at.filter((_, k) => vals[k] >= 0.85 * level).map((i) => 0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] + 0.114 * img.data[i * 4 + 2]);
  if (lumas.length < 20) return null;
  lumas.sort((a, b) => a - b);
  return { level, luma: lumas[lumas.length >> 1] };
}

interface Weights {
  /** How much a pixel is a marker's (0-1): off the key, and not bright. */
  wt: (x: number, y: number) => number;
  /** Bright and off the key: a hand. */
  skin: (x: number, y: number) => boolean;
  /** On the key. */
  key: (x: number, y: number) => boolean;
}

/**
 * Per-pixel marker weight, skin and key flags on a frame, round the quad (img px; a quad only estimated may be off).
 * With the markers' `ink`, a dark pixel of another colour (dark skin, a shaded hand) counts as skin, not as ink.
 */
function weights(img: RgbaImage, key: ScreenKey, q: Vec2[], ink?: [number, number]): Weights | null {
  const xs = q.map((p) => p[0]);
  const ys = q.map((p) => p[1]);
  const pad = 0.3 * Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const s = keyStrength(img, key, [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad]);
  const kl = keyLevel(img, s.data, q);
  if (kl === null) return null;
  const level = kl.level;
  const lumaMax = MARKER_LUMA_SHARE * kl.luma;
  const luma = (i: number) => 0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] + 0.114 * img.data[i * 4 + 2];
  // Off the line from the key's chromaticity through the ink's (on the ink's side of the key): not ink, nor ink mixed with key.
  const ux = ink ? ink[0] - key.chroma[0] : 0;
  const uy = ink ? ink[1] - key.chroma[1] : 0;
  const ul = Math.hypot(ux, uy);
  const offInk = (i: number): boolean => {
    if (!(ul > 0.02)) return false;
    const r = img.data[i * 4];
    const g = img.data[i * 4 + 1];
    const sum = r + g + img.data[i * 4 + 2];
    if (sum < INK_CHROMA_MIN_SUM) return false;
    const vx = r / sum - key.chroma[0];
    const vy = g / sum - key.chroma[1];
    if (vx * ux + vy * uy < 0) return false;
    return Math.abs(vx * uy - vy * ux) / ul > INK_OFF_LINE;
  };
  // Off the key and not the markers': bright (a hand), or dark of another colour than their ink (a hand in shade, dark skin).
  const notInk = (i: number) => s.data[i] / level < 0.5 && (luma(i) > lumaMax || offInk(i));
  return {
    wt: (x, y) => {
      const i = y * img.width + x;
      if (luma(i) > lumaMax || notInk(i)) return 0;
      const v = 1 - s.data[i] / level;
      return v <= 0 ? 0 : v >= 1 ? 1 : v;
    },
    skin: (x, y) => notInk(y * img.width + x),
    key: (x, y) => s.data[y * img.width + x] >= 0.5 * level,
  };
}

/** Convex hull (monotone chain, counter-clockwise) of points. */
function hull(pts: Vec2[]): Vec2[] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: Vec2, a: Vec2, b: Vec2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Vec2[] = [];
  for (const v of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], v) <= 0) lower.pop();
    lower.push(v);
  }
  const upper: Vec2[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const v = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], v) <= 0) upper.pop();
    upper.push(v);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/** Each row's span [x0, x1] inside a convex polygon. */
function rowSpans(poly: Vec2[], y0: number, y1: number): Map<number, [number, number]> {
  const out = new Map<number, [number, number]>();
  if (poly.length < 3) return out;
  for (let y = y0; y <= y1; y++) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      if ((a[1] - y) * (b[1] - y) > 0) continue;
      if (a[1] === b[1]) {
        lo = Math.min(lo, a[0], b[0]);
        hi = Math.max(hi, a[0], b[0]);
        continue;
      }
      const x = a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
    if (lo <= hi) out.set(y, [lo, hi]);
  }
  return out;
}

/**
 * The weighted centroid of the marker pixels in a disc (img px), counting only what lies inside the hull of the key's
 * own pixels there: a marker is surrounded by the screen, the screen's dark frame and what is round it are not (a quad
 * only estimated, a side or two off, had let the frame into a marker's window and pulled its centroid onto it). A hand
 * over the screen is inside that hull, and is counted as such; one over the hull's rim is not, so `touch` counts the
 * bright pixels next to the key (a hand lies on the screen; whatever is round the screen is beyond its dark frame).
 * `cut` when the disc runs out of the image, where the marker itself may be cut.
 */
function discCentroid(img: RgbaImage, ws: Weights, at: Vec2, r: number): { at: Vec2; mass: number; skin: number; touch: number; cut: boolean } {
  let m = 0;
  let sx = 0;
  let sy = 0;
  let n = 0;
  let sk = 0;
  let touch = 0;
  let cut = false;
  const r2 = r * r;
  const y0 = Math.floor(at[1] - r);
  const y1 = Math.ceil(at[1] + r);
  const edge: Vec2[] = [];
  for (let y = y0; y <= y1; y++) {
    if (y < 0 || y >= img.height) continue;
    let lo = Infinity;
    let hi = -Infinity;
    for (let x = Math.floor(at[0] - r); x <= Math.ceil(at[0] + r); x++) {
      if (x < 0 || x >= img.width || (x - at[0]) ** 2 + (y - at[1]) ** 2 > r2 || !ws.key(x, y)) continue;
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
    if (lo <= hi) edge.push([lo, y], [hi, y]);
  }
  const spans = rowSpans(hull(edge), y0, y1);
  const keyNear = (x: number, y: number) => {
    for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const u = x + dx;
      const v = y + dy;
      if (u >= 0 && v >= 0 && u < img.width && v < img.height && ws.key(u, v)) return true;
    }
    return false;
  };
  for (let y = y0; y <= y1; y++) {
    const span = spans.get(y);
    for (let x = Math.floor(at[0] - r); x <= Math.ceil(at[0] + r); x++) {
      if ((x - at[0]) ** 2 + (y - at[1]) ** 2 > r2) continue;
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) {
        cut = true;
        continue;
      }
      if (ws.skin(x, y) && keyNear(x, y)) touch++;
      if (!span || x < span[0] || x > span[1]) continue;
      n++;
      if (ws.skin(x, y)) {
        sk++;
        continue;
      }
      const w = ws.wt(x, y);
      m += w;
      sx += w * x;
      sy += w * y;
    }
  }
  return { at: m > 0 ? [sx / m, sy / m] : at, mass: m, skin: n ? sk / n : 1, touch, cut };
}

/**
 * The markers on a key screen (quad in comp px, UL UR LR LL) on its reference frame: dark blobs inside it, away from
 * its frame, of a marker's size. Each is placed by the same windowed centroid that measures it later.
 */
export function findKeyMarkers(img: RgbaImage, key: ScreenKey, quadComp: Vec2[], scale: number): KeyMarker[] {
  const q = quadComp.map((p) => [p[0] * scale - 0.5, p[1] * scale - 0.5] as Vec2);
  const ws = weights(img, key, q);
  if (!ws) return [];
  const area = quadArea(q);
  const minSide = Math.min(...q.map((p, i) => Math.hypot(q[(i + 1) % 4][0] - p[0], q[(i + 1) % 4][1] - p[1])));
  const inner = inset(q, 1 - (MARKER_INSET_PX * scale) / (0.5 * minSide));
  const xs = inner.map((p) => p[0]);
  const ys = inner.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const x1 = Math.min(img.width - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const y1 = Math.min(img.height - 1, Math.ceil(Math.max(...ys)));
  const W = x1 - x0 + 1;
  const H = y1 - y0 + 1;
  const lab = new Int32Array(W * H).fill(-1);
  const out: KeyMarker[] = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const li = (y - y0) * W + (x - x0);
      if (lab[li] !== -1) continue;
      if (ws.wt(x, y) < 0.5 || !insideConvex(inner, [x, y])) {
        lab[li] = -2;
        continue;
      }
      // A blob of pixels well off the key, of a marker's size and span.
      const stack: Vec2[] = [[x, y]];
      lab[li] = 1;
      let n = 0;
      let sx = 0;
      let sy = 0;
      const rgb = [0, 0, 0];
      let bx0 = x;
      let bx1 = x;
      let by0 = y;
      let by1 = y;
      while (stack.length) {
        const [a, b] = stack.pop()!;
        n++;
        sx += a;
        sy += b;
        for (let c = 0; c < 3; c++) rgb[c] += img.data[(b * img.width + a) * 4 + c];
        bx0 = Math.min(bx0, a);
        bx1 = Math.max(bx1, a);
        by0 = Math.min(by0, b);
        by1 = Math.max(by1, b);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const u = a + dx;
          const v = b + dy;
          if (u < x0 || v < y0 || u > x1 || v > y1) continue;
          const lj = (v - y0) * W + (u - x0);
          if (lab[lj] !== -1) continue;
          if (!insideConvex(inner, [u, v])) {
            lab[lj] = -2;
            continue;
          }
          if (ws.wt(u, v) < 0.5) {
            lab[lj] = -2;
            continue;
          }
          lab[lj] = 1;
          stack.push([u, v]);
        }
      }
      if (n < MARKER_MIN_AREA * area || n > MARKER_MAX_AREA * area || Math.hypot(bx1 - bx0, by1 - by0) > MARKER_MAX_SPAN * minSide) continue;
      const c: Vec2 = [sx / n, sy / n];
      const radius = Math.hypot(bx1 - bx0, by1 - by0) / 2 + 6;
      const m = discCentroid(img, ws, c, radius);
      if (m.cut || m.skin > MARKER_MAX_SKIN || m.touch > MARKER_MAX_TOUCH * radius) continue;
      const sum = rgb[0] + rgb[1] + rgb[2];
      out.push({
        at: [(m.at[0] + 0.5) / scale, (m.at[1] + 0.5) / scale],
        mass: m.mass / (scale * scale),
        radius: radius / scale,
        ...(sum > 0 ? { ink: [rgb[0] / sum, rgb[1] / sum] as [number, number] } : {}),
      });
    }
  }
  return out;
}

/**
 * Each marker measured on a frame (comp px) round where the quad `est` puts it: in a window its size at this frame
 * plus `smearPx` (half its smear along the frame's motion) plus `slackPx` (how far the estimate may be off). A marker
 * a hand covers, half out of the screen or the frame, or with too little or too much dark in its window is left out.
 */
export function measureKeyMarkers(
  img: RgbaImage,
  key: ScreenKey,
  scale: number,
  markers: KeyMarker[],
  refQuad: Vec2[],
  est: Vec2[],
  smearPx: number[],
  slackPx: number,
  reasons?: string[]
): Array<{ i: number; at: Vec2 } | null> {
  const toImg = (p: Vec2): Vec2 => [p[0] * scale - 0.5, p[1] * scale - 0.5];
  const q = est.map(toImg);
  // The markers' ink: what else is dark round one (dark skin, a hand in shade) is not counted as its.
  const inks = markers.filter((m) => m.ink).map((m) => m.ink as [number, number]);
  const ink: [number, number] | undefined = inks.length ? [inks.reduce((a, c) => a + c[0], 0) / inks.length, inks.reduce((a, c) => a + c[1], 0) / inks.length] : undefined;
  const ws = weights(img, key, q, ink);
  const sol = solveModel("perspective", refQuad, est);
  if (!ws || !sol) return markers.map(() => null);
  return markers.map((mk, i) => {
    const p = applyH(sol.H as Mat3, mk.at);
    const px = applyH(sol.H as Mat3, [mk.at[0] + 1, mk.at[1]]);
    const py = applyH(sol.H as Mat3, [mk.at[0], mk.at[1] + 1]);
    if (!p || !px || !py) return null;
    // The marker's own magnification here (the quad's area ratio is off where a side is only guessed).
    const grow = Math.sqrt(Math.abs((px[0] - p[0]) * (py[1] - p[1]) - (px[1] - p[1]) * (py[0] - p[0])));
    const expect = mk.mass * grow * grow * scale * scale;
    // A wide look (the estimate may be off by the slack; a hand in it is passed over), then the marker's own window
    // round what it found, twice, where a hand must not be.
    const wide = discCentroid(img, ws, toImg(p), (mk.radius * grow + smearPx[i] + slackPx) * scale);
    if (wide.mass < MARKER_MASS_MIN * expect) {
      reasons?.push(`marker ${i}: ${wide.cut && wide.mass === 0 ? "out of the frame" : `too little dark (${(wide.mass / expect).toFixed(2)} of its own)`}`);
      return null;
    }
    const own = (mk.radius * grow + smearPx[i] + 8 * scale) * scale;
    let m = discCentroid(img, ws, wide.at, own);
    m = discCentroid(img, ws, m.at, own);
    const why = m.cut
      ? "out of the frame"
      : m.skin > MARKER_MAX_SKIN || m.touch > MARKER_MAX_TOUCH * own
        ? `a hand over it (${m.skin > MARKER_MAX_SKIN ? `${Math.round(m.skin * 100)}%` : `its edge ${Math.round(m.touch / scale)} px`})`
        : m.mass < MARKER_COMPACT * wide.mass
          ? `not one blob (${Math.round((100 * m.mass) / wide.mass)}% of the dark round it)`
          : m.mass < MARKER_MASS_MIN * expect || m.mass > MARKER_MASS_MAX * expect
            ? `dark mass ${(m.mass / expect).toFixed(2)} of its own`
            : null;
    if (why) {
      reasons?.push(`marker ${i}: ${why}`);
      return null;
    }
    return { i, at: [(m.at[0] + 0.5) / scale, (m.at[1] + 0.5) / scale] as Vec2 };
  });
}

/** Weight of a marker's px against a side's, and of the starting quad's corners (they only steady what the rest leaves free). */
const POINT_WEIGHT = 0.7;
const PRIOR_WEIGHT = 0.03;

/** Solves A x = b (Gaussian elimination with pivoting); null when singular. */
function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    if (Math.abs(M[p][i]) < 1e-14) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let r = i + 1; r < n; r++) {
      const k = M[r][i] / M[i][i];
      for (let c = i; c <= n; c++) M[r][c] -= k * M[i][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let c = i + 1; c < n; c++) s -= M[i][c] * x[c];
    x[i] = s / M[i][i];
  }
  return x;
}

const lineDist = (l: Line, p: Vec2): number => l.dir[0] * (p[1] - l.c[1]) - l.dir[1] * (p[0] - l.c[0]);

/**
 * The quad (UL UR LR LL, comp px) that puts its measured sides on their lines (lines[i] for side i, null where not
 * measured) and the reference markers on where they were measured, starting from `init`: Levenberg-Marquardt over the
 * eight corner coordinates. Returns the quad and the markers' RMS residual, or null when it does not solve.
 */
export function fitQuadToSidesAndMarkers(init: Vec2[], lines: Array<Line | null>, refQuad: Vec2[], pts: Array<{ ref: Vec2; at: Vec2 }>): { quad: Vec2[]; markerRms: number } | null {
  const toQuad = (x: number[]): Vec2[] => [0, 1, 2, 3].map((k) => [x[2 * k], x[2 * k + 1]] as Vec2);
  const residuals = (x: number[]): number[] | null => {
    const q = toQuad(x);
    const sol = solveModel("perspective", refQuad, q);
    if (!sol) return null;
    const r: number[] = [];
    for (let i = 0; i < 4; i++) {
      const l = lines[i];
      if (!l) continue;
      r.push(lineDist(l, q[i]), lineDist(l, q[(i + 1) % 4]));
    }
    for (const p of pts) {
      const m = applyH(sol.H as Mat3, p.ref);
      if (!m) return null;
      r.push(POINT_WEIGHT * (m[0] - p.at[0]), POINT_WEIGHT * (m[1] - p.at[1]));
    }
    for (let k = 0; k < 4; k++) r.push(PRIOR_WEIGHT * (q[k][0] - init[k][0]), PRIOR_WEIGHT * (q[k][1] - init[k][1]));
    return r;
  };
  let x = init.flatMap((p) => [p[0], p[1]]);
  let r = residuals(x);
  if (!r) return null;
  let cost = r.reduce((s, v) => s + v * v, 0);
  let lambda = 1e-3;
  for (let it = 0; it < 60; it++) {
    const J: number[][] = [];
    for (let j = 0; j < 8; j++) {
      const xp = [...x];
      xp[j] += 1e-3;
      const rp = residuals(xp);
      if (!rp) return null;
      J.push(rp.map((v, i) => (v - r![i]) / 1e-3));
    }
    const A = J.map((a) => J.map((b) => a.reduce((s, v, i) => s + v * b[i], 0)));
    const g = J.map((a) => -a.reduce((s, v, i) => s + v * r![i], 0));
    let improved = false;
    for (let tries = 0; tries < 8; tries++) {
      const Ad = A.map((row, i) => row.map((v, j) => (i === j ? v * (1 + lambda) + 1e-9 : v)));
      const dx = solveLinear(Ad, g);
      if (!dx) break;
      const xn = x.map((v, i) => v + dx[i]);
      const rn = residuals(xn);
      const cn = rn ? rn.reduce((s, v) => s + v * v, 0) : Infinity;
      if (cn < cost) {
        const done = cost - cn < 1e-9 * (1 + cost);
        x = xn;
        r = rn!;
        cost = cn;
        lambda = Math.max(lambda / 3, 1e-9);
        improved = true;
        if (done) it = 60;
        break;
      }
      lambda *= 10;
    }
    if (!improved) break;
  }
  const quad = toQuad(x);
  const sol = solveModel("perspective", refQuad, quad);
  if (!sol) return null;
  let e = 0;
  for (const p of pts) {
    const m = applyH(sol.H as Mat3, p.ref)!;
    e += (m[0] - p.at[0]) ** 2 + (m[1] - p.at[1]) ** 2;
  }
  return { quad, markerRms: pts.length ? Math.sqrt(e / pts.length) : 0 };
}

/** Weight of a non-key pixel inside the quad against a key pixel left outside it, in coverKey. */
const COVER_SPILL_WEIGHT = 0.3;
/** coverKey works on the image downsampled this many times (it places a quad on a smeared screen, not a pixel edge). */
const COVER_STEP = 4;

/**
 * The quad (comp px) moved so that it covers the key colour the frame shows round it: for the last frames of a screen
 * leaving the frame, smeared, with no side of it measurable (the HD tablet at 7.42-7.59 s: its insert, carried on at
 * its last speed, left 75-150 px of green showing). Translations up to a quarter of the quad's diagonal (300 px at
 * most), scored by the key pixels left outside plus COVER_SPILL_WEIGHT times the other pixels inside, coarse to fine.
 * Null when the frame shows too little key near the quad, or moving it does not uncover at least a third less.
 */
export function coverKey(img: RgbaImage, key: ScreenKey, quadComp: Vec2[], scale: number): { quad: Vec2[]; uncovered: number } | null {
  const q = quadComp.map((p) => [p[0] * scale - 0.5, p[1] * scale - 0.5] as Vec2);
  const diag = Math.max(Math.hypot(q[0][0] - q[2][0], q[0][1] - q[2][1]), Math.hypot(q[1][0] - q[3][0], q[1][1] - q[3][1]));
  const reach = Math.min(0.25 * diag, 300 * scale);
  const xs = q.map((p) => p[0]);
  const ys = q.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs) - reach));
  const x1 = Math.min(img.width - 1, Math.ceil(Math.max(...xs) + reach));
  const y0 = Math.max(0, Math.floor(Math.min(...ys) - reach));
  const y1 = Math.min(img.height - 1, Math.ceil(Math.max(...ys) + reach));
  if (x1 <= x0 || y1 <= y0) return null;
  const s = keyStrength(img, key, [x0, y0, x1, y1]);
  // A pure key pixel's strength (the key's own colour projected on its direction).
  const m = (key.rgb[0] + key.rgb[1] + key.rgb[2]) / 3;
  const u = [key.rgb[0] - m, key.rgb[1] - m, key.rgb[2] - m];
  const full = Math.hypot(u[0], u[1], u[2]);
  const pts: Array<{ x: number; y: number; k: boolean }> = [];
  let keys = 0;
  for (let y = y0; y <= y1; y += COVER_STEP) {
    for (let x = x0; x <= x1; x += COVER_STEP) {
      const k = s.data[y * img.width + x] >= 0.5 * full;
      pts.push({ x, y, k });
      if (k) keys++;
    }
  }
  if (keys * COVER_STEP * COVER_STEP < 0.002 * img.width * img.height) return null;
  const score = (dx: number, dy: number): { cost: number; out: number } => {
    const qq = q.map((p) => [p[0] + dx, p[1] + dy] as Vec2);
    let cost = 0;
    let out = 0;
    for (const p of pts) {
      const inside = insideConvex(qq, [p.x, p.y]);
      if (p.k && !inside) {
        cost += 1;
        out++;
      } else if (!p.k && inside) cost += COVER_SPILL_WEIGHT;
    }
    return { cost, out };
  };
  const base = score(0, 0);
  let best = { dx: 0, dy: 0, ...base };
  const coarse = Math.max(COVER_STEP, Math.round(reach / 12));
  for (const [step, span] of [[coarse, reach], [COVER_STEP * 2, coarse], [COVER_STEP, COVER_STEP * 3], [1, 3]]) {
    const cx = best.dx;
    const cy = best.dy;
    for (let dy = -span; dy <= span; dy += step) {
      for (let dx = -span; dx <= span; dx += step) {
        if (Math.hypot(cx + dx, cy + dy) > reach) continue;
        const sc = score(cx + dx, cy + dy);
        if (sc.cost < best.cost) best = { dx: cx + dx, dy: cy + dy, ...sc };
      }
    }
  }
  if (best.out > (2 / 3) * base.out || (best.dx === 0 && best.dy === 0)) return null;
  return { quad: quadComp.map((p) => [p[0] + best.dx / scale, p[1] + best.dy / scale] as Vec2), uncovered: (best.out * COVER_STEP * COVER_STEP) / (scale * scale) };
}
