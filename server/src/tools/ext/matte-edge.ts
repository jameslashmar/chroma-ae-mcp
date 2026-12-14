/**
 * server/src/tools/ext/matte-edge.ts
 *
 * Does the matte's edge sit on an edge in the picture? The pure part of ae_matte_check's `edge` check.
 *
 * The matte's outline is the 50% alpha contour (a hard matte's edge, and the middle of a soft or feathered
 * one). Along its normal the picture's gradient strength is read from -EDGE_SEARCH_PX to +EDGE_SEARCH_PX. A
 * point is on an edge when the gradient AT the outline (within 1 px) is at least EDGE_ON_FRACTION of the
 * strongest gradient anywhere along that stretch, which includes the gradient EDGE_SIDE_PX to either side:
 * a matte whose edge is 4 px or 10 px off the picture's edge reads weak at the outline and strong beside it.
 * A point with no gradient anywhere along the stretch (flat colour) cannot be judged and is left out; a
 * frame with too few judgeable points, or a flat graphic, is not_measurable.
 *
 * The thresholds are first values, to be tuned on real mattes.
 */

export interface EdgeImage {
  width: number;
  height: number;
  /** Rec. 709 luma of the picture over black, 0..1, row-major. */
  luma: Float32Array;
}

/** Gradient strength (luma per pixel, after a 3 x 3 blur) under which a point has no edge within reach. A hard step of contrast c reads about c / 3. */
export const EDGE_MIN_GRADIENT = 0.03;
/** The outline is "on an edge" when its gradient is at least this share of the strongest gradient along the normal. */
export const EDGE_ON_FRACTION = 0.6;
/** How far along the normal (px, each way) an edge is looked for. A matte more than this off sits in flat colour and is not found. */
export const EDGE_SEARCH_PX = 12;
/** The gradient this far (px) to either side of the outline is read and reported (`on_vs_side`). */
export const EDGE_SIDE_PX = 4;
/** A frame is pass at or above this share of judgeable outline points on an edge. */
export const EDGE_PASS_SHARE = 0.6;
/** A frame is fail under this share (warn between this and EDGE_PASS_SHARE). */
export const EDGE_FAIL_SHARE = 0.35;
/** Fewer judgeable outline points than this: not_measurable. */
export const EDGE_MIN_POINTS = 30;
/** Less than this share of the outline judgeable (the rest has no gradient near it): not_measurable. */
export const EDGE_MIN_JUDGEABLE_SHARE = 0.25;
/** At most this many outline points are sampled per frame. */
export const EDGE_MAX_POINTS = 3000;

export type EdgeVerdict = "pass" | "warn" | "fail" | "not_measurable";

export interface EdgeMark {
  x: number;
  y: number;
  /** true: on an edge; false: not; null: no edge near, not judged. */
  hit: boolean | null;
}

export interface EdgeResult {
  /** Outline points sampled. */
  points: number;
  /** Of those, how many had a gradient within reach (were judged). */
  judged: number;
  hits: number;
  /** hits / judged, or null when nothing was judged. */
  share: number | null;
  /** Median of (gradient on the outline) / (the stronger gradient EDGE_SIDE_PX to either side) over judged points; above 1 is a peak at the outline. */
  on_vs_side: number | null;
  verdict: EdgeVerdict;
  marks: EdgeMark[];
}

/** Rec. 709 luma over black (straight alpha is multiplied in) of RGBA bytes. */
export function lumaOfRgba(data: Uint8Array | Buffer, width: number, height: number): Float32Array {
  const out = new Float32Array(width * height);
  for (let k = 0; k < out.length; k++) {
    const a = data[k * 4 + 3] / 255;
    out[k] = ((0.2126 * data[k * 4] + 0.7152 * data[k * 4 + 1] + 0.0722 * data[k * 4 + 2]) / 255) * a;
  }
  return out;
}

function boxBlur3(src: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          s += src[yy * w + xx];
          n++;
        }
      }
      out[y * w + x] = s / n;
    }
  }
  return out;
}

/** Gradient magnitude (luma per pixel) of the 3 x 3-blurred picture, by central differences. */
export function gradientMagnitude(luma: Float32Array, w: number, h: number): Float32Array {
  const b = boxBlur3(luma, w, h);
  const g = new Float32Array(b.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const xl = Math.max(0, x - 1);
      const xr = Math.min(w - 1, x + 1);
      const yu = Math.max(0, y - 1);
      const yd = Math.min(h - 1, y + 1);
      const gx = (b[y * w + xr] - b[y * w + xl]) / (xr - xl || 1);
      const gy = (b[yd * w + x] - b[yu * w + x]) / (yd - yu || 1);
      g[y * w + x] = Math.hypot(gx, gy);
    }
  }
  return g;
}

function sample(g: Float32Array, w: number, h: number, x: number, y: number): number {
  const cx = Math.min(w - 1, Math.max(0, x));
  const cy = Math.min(h - 1, Math.max(0, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const top = g[y0 * w + x0] * (1 - fx) + g[y0 * w + x1] * fx;
  const bottom = g[y1 * w + x0] * (1 - fx) + g[y1 * w + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

/** The 50% alpha contour: pixels at or above 0.5 with a neighbour below it, with the outward unit normal (toward falling alpha). */
export function matteContour(alpha: Float32Array, w: number, h: number): Array<{ x: number; y: number; nx: number; ny: number }> {
  const smooth = boxBlur3(boxBlur3(alpha, w, h), w, h);
  const on = (x: number, y: number) => alpha[y * w + x] >= 0.5;
  const out: Array<{ x: number; y: number; nx: number; ny: number }> = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      if (!on(x, y)) continue;
      if (on(x - 1, y) && on(x + 1, y) && on(x, y - 1) && on(x, y + 1)) continue;
      const gx = smooth[y * w + x + 1] - smooth[y * w + x - 1];
      const gy = smooth[(y + 1) * w + x] - smooth[(y - 1) * w + x];
      const len = Math.hypot(gx, gy);
      if (len < 1e-6) continue;
      out.push({ x, y, nx: -gx / len, ny: -gy / len });
    }
  }
  if (out.length <= EDGE_MAX_POINTS) return out;
  const step = out.length / EDGE_MAX_POINTS;
  const thinned: typeof out = [];
  for (let i = 0; i < EDGE_MAX_POINTS; i++) thinned.push(out[Math.floor(i * step)]);
  return thinned;
}

/** How well the matte's outline (alpha, 0..1) sits on edges of the picture (luma, 0..1). Both are width x height. */
export function edgeAlignment(alpha: Float32Array, picture: EdgeImage): EdgeResult {
  const { width: w, height: h } = picture;
  const g = gradientMagnitude(picture.luma, w, h);
  const contour = matteContour(alpha, w, h);
  const marks: EdgeMark[] = [];
  const ratios: number[] = [];
  let judged = 0;
  let hits = 0;
  for (const c of contour) {
    let peak = 0;
    let on = 0;
    for (let d = -EDGE_SEARCH_PX; d <= EDGE_SEARCH_PX; d++) {
      const v = sample(g, w, h, c.x + c.nx * d, c.y + c.ny * d);
      if (v > peak) peak = v;
      if (Math.abs(d) <= 1 && v > on) on = v;
    }
    if (peak < EDGE_MIN_GRADIENT) {
      marks.push({ x: c.x, y: c.y, hit: null });
      continue;
    }
    judged++;
    const side = Math.max(sample(g, w, h, c.x - c.nx * EDGE_SIDE_PX, c.y - c.ny * EDGE_SIDE_PX), sample(g, w, h, c.x + c.nx * EDGE_SIDE_PX, c.y + c.ny * EDGE_SIDE_PX));
    ratios.push(on / Math.max(side, 1e-6));
    const hit = on >= EDGE_ON_FRACTION * peak;
    if (hit) hits++;
    marks.push({ x: c.x, y: c.y, hit });
  }
  ratios.sort((a, b) => a - b);
  const share = judged > 0 ? hits / judged : null;
  return {
    points: contour.length,
    judged,
    hits,
    share,
    on_vs_side: ratios.length ? Math.round(ratios[Math.floor(ratios.length / 2)] * 100) / 100 : null,
    verdict: edgeVerdict(contour.length, judged, share),
    marks,
  };
}

/** The verdict of one frame from its counts. */
export function edgeVerdict(points: number, judged: number, share: number | null): EdgeVerdict {
  if (share === null || judged < EDGE_MIN_POINTS || points === 0 || judged / points < EDGE_MIN_JUDGEABLE_SHARE) return "not_measurable";
  if (share >= EDGE_PASS_SHARE) return "pass";
  if (share >= EDGE_FAIL_SHARE) return "warn";
  return "fail";
}
