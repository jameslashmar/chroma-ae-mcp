/**
 * server/src/tools/ext/perspective-math.ts
 *
 * The camera and the surface's true proportions from its corners, as fSpy finds them from vanishing lines, but over
 * the frames of a track: a planar surface is one rectangle all shot and the lens one focal length (no zoom), so the
 * focal length is the one at which every frame's corners give the same width over height. Pure, no After Effects.
 *
 * For one quad (UL, UR, LR, LL in display pixels) the rectangle's aspect at focal f follows Zhang and He (whiteboard
 * scanning): the vanishing directions n2, n3 of its two sides, measured through the camera K(f) about the principal
 * point. One frame alone gives f only when both pairs of sides converge (two finite vanishing points); a screen seen
 * with one pair parallel (a tablet on a table, the camera level) leaves f, and so the aspect, open. Several frames
 * close it when the view changes between them, and they also tell when the corners are wrong: a quad that is not
 * the surface's corners is no rectangle in space, and its "aspect" drifts from frame to frame at every focal length.
 * On the HD tablet plate the pins (33 px off at the top) gave 1.48 to 2.01 over five frames; the green screen's own
 * corners gave 1.790 to 1.794.
 */

import type { Vec2 } from "./planar-math.js";

type V3 = [number, number, number];
const cross3 = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The two side directions of a quad's rectangle (n2 along the top, n3 along the left), null when degenerate. */
export function rectVectors(corners: Vec2[]): { n2: V3; n3: V3 } | null {
  if (corners.length !== 4) return null;
  const [ul, ur, lr, ll] = corners;
  const m1: V3 = [ul[0], ul[1], 1];
  const m2: V3 = [ur[0], ur[1], 1];
  const m3: V3 = [ll[0], ll[1], 1];
  const m4: V3 = [lr[0], lr[1], 1];
  const k2 = dot3(cross3(m1, m4), m3) / dot3(cross3(m2, m4), m3);
  const k3 = dot3(cross3(m1, m4), m2) / dot3(cross3(m3, m4), m2);
  if (!Number.isFinite(k2) || !Number.isFinite(k3)) return null;
  return {
    n2: [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]],
    n3: [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]],
  };
}

/** The rectangle's width over height at focal f (pixels; Infinity for no perspective) about the principal point. */
export function aspectAtFocal(v: { n2: V3; n3: V3 }, principal: Vec2, f: number): number {
  const [u0, v0] = principal;
  const q = (n: V3): number => ((n[0] - u0 * n[2]) ** 2 + (n[1] - v0 * n[2]) ** 2) / (f * f) + n[2] * n[2];
  return Math.sqrt(q(v.n2) / q(v.n3));
}

/** The focal length at which one quad has the given aspect, by bisection over [lo, hi]; null when none does. */
export function focalForAspect(v: { n2: V3; n3: V3 }, principal: Vec2, aspect: number, lo: number, hi: number): number | null {
  const g = (f: number) => Math.log(aspectAtFocal(v, principal, f) / aspect);
  let a = lo;
  let b = hi;
  let ga = g(a);
  const gb = g(b);
  if (!Number.isFinite(ga) || !Number.isFinite(gb) || ga * gb > 0) return null;
  for (let i = 0; i < 60; i++) {
    const m = Math.sqrt(a * b);
    const gm = g(m);
    if (ga * gm <= 0) b = m;
    else {
      a = m;
      ga = gm;
    }
  }
  return Math.sqrt(a * b);
}

export interface PerspectiveSolve {
  /** Quads used. */
  frames: number;
  /** The focal length in comp pixels; null when the frames do not tell it (see focal_source). */
  focal_px: number | null;
  /**
   * frames: the one focal length at which the frames agree (a clear minimum of their spread); known_aspect: from the
   * aspect given; assumed: the comp's width (a normal lens), when neither told it.
   */
  focal_source: "frames" | "known_aspect" | "assumed";
  /** The surface's width over height at that focal length (the median over the frames). */
  aspect: number;
  /** The aspect for focal lengths half and double the one used, when it was assumed. */
  aspect_range: [number, number];
  /** max/min - 1 of the frames' aspects at that focal length: under PERSPECTIVE_CONSISTENT the corners hold as one rectangle. */
  aspect_spread: number;
  consistent: boolean;
  /** The horizontal field of view (degrees) and the full-frame (36 mm wide) equivalent focal length, when known. */
  fov_h_deg: number | null;
  focal_mm_full_frame: number | null;
  /** The frame whose aspect is furthest from the median. */
  worst: { time: number; aspect: number } | null;
  per_frame: Array<{ time: number; aspect: number }>;
}

/** The frames' aspects may differ by this much (max/min - 1) for the corners to count as one rectangle. */
export const PERSPECTIVE_CONSISTENT = 0.03;

/**
 * The camera's focal length and the surface's true aspect from its corners on several frames (display pixels, the
 * principal point at the frame's centre), as described above. `knownAspect`: the surface's real width over height
 * when it is known (a device's panel), which fixes the focal length when the frames do not.
 */
export function solvePerspective(quads: Array<{ time: number; corners: Vec2[] }>, principal: Vec2, frameWidth: number, knownAspect?: number): PerspectiveSolve | null {
  const vs = quads.flatMap((q) => {
    const v = rectVectors(q.corners);
    return v ? [{ time: q.time, v }] : [];
  });
  if (!vs.length) return null;
  const diag = Math.hypot(2 * principal[0], 2 * principal[1]);
  const lo = 0.3 * diag;
  const hi = 8 * diag;
  const spreadAt = (f: number): { spread: number; med: number; as: number[] } => {
    const as = vs.map((x) => aspectAtFocal(x.v, principal, f)).filter((a) => Number.isFinite(a) && a > 0);
    if (!as.length) return { spread: Infinity, med: NaN, as };
    const s = as.slice().sort((a, b) => a - b);
    return { spread: s[s.length - 1] / s[0] - 1, med: s[s.length >> 1], as };
  };
  // The spread over a log grid of focal lengths: a clear minimum (well under the spread at both ends) is the lens.
  const N = 160;
  let bestF = 0;
  let best = Infinity;
  const curve: number[] = [];
  for (let i = 0; i <= N; i++) {
    const f = lo * Math.pow(hi / lo, i / N);
    const s = spreadAt(f).spread;
    curve.push(s);
    if (s < best) {
      best = s;
      bestF = f;
    }
  }
  const ends = Math.min(curve[0], curve[N]);
  let focal: number;
  let source: PerspectiveSolve["focal_source"];
  if (vs.length >= 3 && Number.isFinite(best) && best < 0.5 * ends && bestF > lo * 1.05 && bestF < hi / 1.05) {
    focal = bestF;
    source = "frames";
  } else if (knownAspect && knownAspect > 0) {
    const fs = vs.map((x) => focalForAspect(x.v, principal, knownAspect, lo, hi)).filter((f): f is number => f !== null).sort((a, b) => a - b);
    if (fs.length) {
      focal = fs[fs.length >> 1];
      source = "known_aspect";
    } else {
      focal = Math.max(1, frameWidth);
      source = "assumed";
    }
  } else {
    focal = Math.max(1, frameWidth);
    source = "assumed";
  }
  const at = spreadAt(focal);
  const per = vs.map((x) => ({ time: x.time, aspect: aspectAtFocal(x.v, principal, focal) }));
  let worst: { time: number; aspect: number } | null = null;
  for (const p of per) if (!worst || Math.abs(Math.log(p.aspect / at.med)) > Math.abs(Math.log(worst.aspect / at.med))) worst = p;
  const rangeAt = (f: number) => spreadAt(f).med;
  const range: [number, number] = source === "assumed" ? ([rangeAt(focal / 2), rangeAt(focal * 2)].sort((a, b) => a - b) as [number, number]) : [at.med, at.med];
  const known = source !== "assumed";
  return {
    frames: vs.length,
    focal_px: known ? focal : null,
    focal_source: source,
    aspect: at.med,
    aspect_range: range,
    aspect_spread: at.spread,
    consistent: at.spread <= PERSPECTIVE_CONSISTENT,
    fov_h_deg: known ? (2 * Math.atan(frameWidth / 2 / focal) * 180) / Math.PI : null,
    focal_mm_full_frame: known ? (focal * 36) / frameWidth : null,
    worst,
    per_frame: per,
  };
}

/**
 * The quad (UL, UR, LR, LL, display px) made the image of a rectangle of the given width over height at focal f: its
 * top edge and its two side lines kept, its bottom edge moved along the sides, through the top edge's vanishing
 * point, so it stays the top's parallel on the surface. For a region drawn on a facade and put on the facade's lines,
 * where nothing on the surface says how tall it is: a rectangle drawn in the image, seen from above at an angle, is a
 * taller one on the facade (the HD facade's billboard, drawn 3:1 in the image, was 2.5:1 on the building, so its
 * picture faced the camera instead of lying on the wall). Null when no bottom edge between a fifth and five times the
 * quad's height gives the aspect.
 */
export function fitQuadToAspect(corners: Vec2[], principal: Vec2, f: number, aspect: number): Vec2[] | null {
  const [ul, ur, lr, ll] = corners;
  const h = (p: Vec2): V3 => [p[0], p[1], 1];
  const top = cross3(h(ul), h(ur));
  const bottom = cross3(h(ll), h(lr));
  const right = cross3(h(ur), h(lr));
  // The top's vanishing point (or direction, as a point at infinity, when the top and bottom run parallel).
  let vp = cross3(top, bottom);
  if (Math.abs(vp[2]) < 1e-9 * Math.hypot(vp[0], vp[1])) vp = [ur[0] - ul[0], ur[1] - ul[1], 0];
  const quadAt = (s: number): Vec2[] | null => {
    const l: Vec2 = [ul[0] + s * (ll[0] - ul[0]), ul[1] + s * (ll[1] - ul[1])];
    const r = cross3(cross3(h(l), vp), right);
    if (Math.abs(r[2]) < 1e-12) return null;
    return [ul, ur, [r[0] / r[2], r[1] / r[2]], l];
  };
  const g = (s: number): number => {
    const q = quadAt(s);
    const v = q ? rectVectors(q) : null;
    return v ? Math.log(aspectAtFocal(v, principal, f) / aspect) : NaN;
  };
  let a = 0.2;
  let b = 5;
  let ga = g(a);
  const gb = g(b);
  if (!Number.isFinite(ga) || !Number.isFinite(gb) || ga * gb > 0) return null;
  for (let i = 0; i < 60; i++) {
    const m = Math.sqrt(a * b);
    const gm = g(m);
    if (!Number.isFinite(gm)) return null;
    if (ga * gm <= 0) b = m;
    else {
      a = m;
      ga = gm;
    }
  }
  return quadAt(Math.sqrt(a * b));
}
