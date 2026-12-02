/**
 * server/src/tools/ext/occluder-math.ts
 *
 * The matte of whatever passes in front of a tracked surface (a person walking past a truck's side, a hand over a
 * sign), from the surface's own clean appearance carried by its planar track. Pure: no AE, no files.
 *
 * A plain difference matte (AE's Difference Matte against a clean plate) fails where the occluder has the colour
 * of what is behind it: on HCW's U-Haul plate the woman's dark sweater over the dark wheel well and her blonde hair
 * over the boat picture keyed out, so the new truck side showed through her. Here:
 * - the score is the colour difference in Lab (a and b weighted twice), the smallest over the clean plate shifted
 *   by a pixel either way (the track is not exact to the pixel), with the clean plate's lightness scaled to the
 *   frame's (the light moves; measured only where nothing is in front, or a dark sweater left a halo round a head),
 *   plus the difference in local structure (hair over a smooth area, a flat sweater over printed detail);
 * - spots of the surface that differ in every frame (thin print the track cannot line up to the pixel) are measured
 *   over the shot and taken off;
 * - hysteresis: the parts above a low threshold that hold a part above a high one;
 * - what passes in front comes in from outside the surface: only the parts that reach the surface's edge are kept,
 *   after an opening cuts the thin necks that join print to the silhouette (the detail near the silhouette is put
 *   back);
 * - holes inside the silhouette (the surface's border cannot reach them) are filled;
 * - the edge (edgeMatte): a soft alpha with the surface's share taken out of the colour, from the clean look, so
 *   fine hair over print is hair over the new picture, not the old print riding along.
 * Behind glass (a picture frame, a shop window):
 * - parts fixed to the surface in front of it all shot (a frame's letters, its rim) are the spots whose fine
 *   structure moves exactly with the track in every sampled frame (rigidParts): the reflections slide over the glass,
 *   and a plain surface has no structure; their matte is their coverage carried by the track (coverEdge);
 * - the reflections are the frame less a smooth fit under the surface's darkest look over the shot (lowerEnvelope,
 *   reflectionOf), added over the new picture.
 *
 * Images are bounding-box crops, row-major; Lab is three Float32Array planes.
 */

export interface Lab {
  w: number;
  h: number;
  L: Float32Array;
  a: Float32Array;
  b: Float32Array;
}

const LIN = (() => {
  const t = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    t[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  return t;
})();

const fLab = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

/** sRGB 0-255 (interleaved, `stride` bytes a pixel) to CIE Lab (D65). */
export function labOf(rgb: ArrayLike<number>, w: number, h: number, stride = 3): Lab {
  const n = w * h;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = LIN[rgb[i * stride] | 0];
    const g = LIN[rgb[i * stride + 1] | 0];
    const bl = LIN[rgb[i * stride + 2] | 0];
    const x = (0.4124 * r + 0.3576 * g + 0.1805 * bl) / 0.95047;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    const z = (0.0193 * r + 0.1192 * g + 0.9505 * bl) / 1.08883;
    const fx = fLab(x);
    const fy = fLab(y);
    const fz = fLab(z);
    L[i] = 116 * fy - 16;
    A[i] = 500 * (fx - fy);
    B[i] = 200 * (fy - fz);
  }
  return { w, h, L, a: A, b: B };
}

/** Mean over a (2r + 1) square, clamped at the edges (summed-area table). */
export function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const W1 = w + 1;
  const sat = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += src[y * w + x];
      sat[(y + 1) * W1 + x + 1] = sat[y * W1 + x + 1] + row;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      const s = sat[(y1 + 1) * W1 + x1 + 1] - sat[y0 * W1 + x1 + 1] - sat[(y1 + 1) * W1 + x0] + sat[y0 * W1 + x0];
      out[y * w + x] = s / ((x1 - x0 + 1) * (y1 - y0 + 1));
    }
  }
  return out;
}

/** Separable Gaussian, edges clamped. */
export function gaussBlur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (!(sigma > 0)) return src.slice();
  const r = Math.max(1, Math.ceil(3 * sigma));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) s += k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let i = -r; i <= r; i++) v += k[i + r] * src[y * w + Math.min(w - 1, Math.max(0, x + i))];
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let i = -r; i <= r; i++) v += k[i + r] * tmp[Math.min(h - 1, Math.max(0, y + i)) * w + x];
      out[y * w + x] = v;
    }
  }
  return out;
}

/** 4-neighbour Laplacian, edges clamped. */
export function laplacian(src: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = src[y * w + x];
      const l = src[y * w + Math.max(0, x - 1)];
      const r = src[y * w + Math.min(w - 1, x + 1)];
      const u = src[Math.max(0, y - 1) * w + x];
      const d = src[Math.min(h - 1, y + 1) * w + x];
      out[y * w + x] = l + r + u + d - 4 * c;
    }
  }
  return out;
}

/**
 * Weights of the squared L*, a* and b* differences. Lightness counts 2.55 x 2.55 (the scale the thresholds were
 * measured on: 8-bit Lab's L runs 0-255; at 1, blonde hair over a tan picture lost most of a head), a and b twice.
 */
const WL = 2.55 * 2.55;
const WAB = 2;
/** The score: colour difference over COLOUR_UNIT plus structure difference (of L*) over STRUCT_UNIT. */
const COLOUR_UNIT = 18;
const STRUCT_UNIT = 6 / 2.55;
/** Box radius over which the clean plate's lightness is scaled to the frame's. */
const GAIN_RADIUS = 30;
/** How much of the persistent score (the surface's own level of difference, see occluder.ts) is taken off. */
const PERSIST_WEIGHT = 1;

/** Chroma difference (a*b* units) under which a pixel counts towards the frame's overall light. */
const GAIN_CHROMA = 6;
/** Provisional difference (colour units) over which a pixel is left out of the local light. */
const GAIN_EXCLUDE = 0.7;
/** Share of a gain box that must be left for a local light; below it the frame's overall light is used. */
const GAIN_MIN_SHARE = 0.15;
const clampGain = (g: number) => Math.min(1.4, Math.max(0.7, g));

/**
 * The clean plate's lightness scaled to the frame's, per pixel. Measured only on the surface where nothing is in
 * front of it: a box mean that took in a dark sweater darkened the clean look next to her, and the white panel
 * there then read as different (a halo the box's width round a head). First the frame's overall light (the median
 * L ratio over pixels whose chroma matches), then what differs under it is left out, and the light is the ratio of
 * box sums over the rest (the overall light where too little is left).
 */
export function lightGain(A: Lab, B: Lab, inside: Uint8Array): { gain: Float32Array; overall: number } {
  const { w, h } = A;
  const n = w * h;
  const ratios: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!inside[i] || B.L[i] < 5) continue;
    const da = A.a[i] - B.a[i];
    const db = A.b[i] - B.b[i];
    if (da * da + db * db < GAIN_CHROMA * GAIN_CHROMA) ratios.push(A.L[i] / B.L[i]);
  }
  let overall = 1;
  if (ratios.length >= 50) {
    ratios.sort((p, q) => p - q);
    overall = clampGain(ratios[ratios.length >> 1]);
  }
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!inside[i]) continue;
    const dL = A.L[i] - B.L[i] * overall;
    const da = A.a[i] - B.a[i];
    const db = A.b[i] - B.b[i];
    keep[i] = Math.sqrt(WL * dL * dL + WAB * da * da + WAB * db * db) / COLOUR_UNIT <= GAIN_EXCLUDE ? 1 : 0;
  }
  // What differs grows by a few px (a soft edge of hair), so its fringe stays out too.
  const out = erodeMask(keep, w, h, 3);
  const wA = new Float32Array(n);
  const wB = new Float32Array(n);
  const wK = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!out[i]) continue;
    wA[i] = A.L[i];
    wB[i] = B.L[i];
    wK[i] = 1;
  }
  const sA = boxBlur(wA, w, h, GAIN_RADIUS);
  const sB = boxBlur(wB, w, h, GAIN_RADIUS);
  const sK = boxBlur(wK, w, h, GAIN_RADIUS);
  const gain = new Float32Array(n);
  for (let i = 0; i < n; i++) gain[i] = sK[i] >= GAIN_MIN_SHARE && sB[i] > 1e-3 ? clampGain(sA[i] / sB[i]) : overall;
  return { gain, overall };
}

/**
 * The occluder score per pixel (1 is a clear difference): frame `A` against the clean plate `B` (same box), zero
 * outside `inside`; `persist` (the surface's spots that differ in every frame) taken off when given.
 */
export function occluderScore(A: Lab, B: Lab, inside: Uint8Array, persist: Float32Array | null = null): Float32Array {
  const { w, h } = A;
  const n = w * h;
  // The clean plate's lightness scaled to the frame's, measured where nothing is in front (0.7-1.4).
  const { gain } = lightGain(A, B, inside);
  const BL = new Float32Array(n);
  for (let i = 0; i < n; i++) BL[i] = B.L[i] * gain[i];
  const diff = new Float32Array(n).fill(Infinity);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let y = 0; y < h; y++) {
        const ys = Math.min(h - 1, Math.max(0, y - dy));
        for (let x = 0; x < w; x++) {
          const xs = Math.min(w - 1, Math.max(0, x - dx));
          const i = y * w + x;
          const j = ys * w + xs;
          const dL = A.L[i] - BL[j];
          const da = A.a[i] - B.a[j];
          const db = A.b[i] - B.b[j];
          const d = Math.sqrt(WL * dL * dL + WAB * da * da + WAB * db * db);
          if (d < diff[i]) diff[i] = d;
        }
      }
    }
  }
  const lA = laplacian(gaussBlur(A.L, w, h, 1.2), w, h);
  const lB = laplacian(gaussBlur(BL, w, h, 1.2), w, h);
  const sd = new Float32Array(n);
  for (let i = 0; i < n; i++) sd[i] = Math.abs(Math.abs(lA[i]) - Math.abs(lB[i]));
  const s = gaussBlur(sd, w, h, 2);
  const raw = new Float32Array(n);
  for (let i = 0; i < n; i++) raw[i] = diff[i] / COLOUR_UNIT + s[i] / STRUCT_UNIT;
  const score = gaussBlur(raw, w, h, 1);
  for (let i = 0; i < n; i++) {
    let v = inside[i] ? score[i] : 0;
    if (persist) v = Math.max(0, v - PERSIST_WEIGHT * persist[i]);
    score[i] = v;
  }
  return score;
}

/** The blurs tried on the sharper of the frame and the clean look (sigma, px), and the gain a blur must bring. */
const SHARP_SIGMAS = [0.6, 1, 1.4, 1.9, 2.5];
const SHARP_GAIN = 0.97;
/** The share of the surface's most textured pixels the match is measured on. */
const SHARP_TEXTURE_SHARE = 0.3;

/**
 * How much to blur the frame (sigmaA) or the clean look (sigmaB) so their sharpness matches, before they are compared.
 * The clean look is a median of many frames carried twice through the track, softer than a sharp frame: late in the
 * U-Haul shot the camera was closer and the print crisper, and the edges of large blue letters read as an occluder.
 * A frame with motion blur is softer than the look. Measured on the surface's most textured pixels (where it matters),
 * as the median lightness difference, so what stands in front of part of it does not decide; a blur is kept only when
 * it brings the difference down by 3% or more.
 */
export function sharpnessMatch(AL: Float32Array, BL: Float32Array, w: number, h: number, inside: Uint8Array): { sigmaA: number; sigmaB: number } {
  const n = w * h;
  const gx = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      gx[i] = Math.abs(BL[i + 1] - BL[i - 1]) + Math.abs(BL[i + w] - BL[i - w]);
    }
  }
  const cand: number[] = [];
  for (let i = 0; i < n; i++) if (inside[i] && gx[i] > 0) cand.push(gx[i]);
  if (cand.length < 200) return { sigmaA: 0, sigmaB: 0 };
  const sorted = Float32Array.from(cand).sort();
  const cut = sorted[Math.floor(sorted.length * (1 - SHARP_TEXTURE_SHARE))];
  const idx: number[] = [];
  for (let i = 0; i < n; i++) if (inside[i] && gx[i] >= cut && gx[i] > 2) idx.push(i);
  if (idx.length < 100) return { sigmaA: 0, sigmaB: 0 };
  const vals = new Float32Array(idx.length);
  const medDiff = (a: Float32Array, b: Float32Array): number => {
    for (let k = 0; k < idx.length; k++) vals[k] = Math.abs(a[idx[k]] - b[idx[k]]);
    vals.sort();
    return vals[vals.length >> 1];
  };
  let best = medDiff(AL, BL);
  let out = { sigmaA: 0, sigmaB: 0 };
  const base = best;
  for (const s of SHARP_SIGMAS) {
    const dA = medDiff(gaussBlur(AL, w, h, s), BL);
    if (dA < best) {
      best = dA;
      out = { sigmaA: s, sigmaB: 0 };
    }
    const dB = medDiff(AL, gaussBlur(BL, w, h, s));
    if (dB < best) {
      best = dB;
      out = { sigmaA: 0, sigmaB: s };
    }
  }
  return best <= base * SHARP_GAIN ? out : { sigmaA: 0, sigmaB: 0 };
}

/** Residual alignment: block size (px), how far a block is searched (px), the match it needs (zero-mean correlation). */
const ALIGN_BLOCK = 32;
const ALIGN_REACH = 6;
const ALIGN_NCC = 0.85;
/** A block needs this much lightness variation (L*, standard deviation) to be matched, and this share of surface. */
const ALIGN_MIN_STD = 2.5;
const ALIGN_MIN_INSIDE = 0.5;
/** What a block's shift costs in correlation per px², so a far shift has to match clearly better (print repeats). */
const ALIGN_SHIFT_COST = 0.001;

export interface ResidualShift {
  /** Per pixel: where the clean look is sampled for it, as an offset (px). */
  dx: Float32Array;
  dy: Float32Array;
  blocks: number;
  /** Blocks that matched (the rest took their neighbours' shift). */
  matched: number;
  /** The largest shift over the matched blocks after the median, px. */
  maxPx: number;
}

/**
 * What the track leaves over: the clean look carried into a frame is off by a pixel or two where the surface is not
 * quite a plane or the lens bends it (late in the U-Haul shot the print at the bottom of the truck's side sat 2 px
 * off, and its letters read as an occluder that reached the wheel arch). Per block of the surface: the whole-pixel
 * shift within ALIGN_REACH that best matches the frame's lightness to the clean look's (zero-mean correlation, so a
 * change of light does not count), refined to a fraction by a parabola. Blocks with too little texture or surface, or
 * no good match (something stands in front), take their neighbours' shift; the field is median-filtered over 3 x 3
 * blocks and spread to the pixels between the block centres.
 */
export function residualShift(AL: ArrayLike<number>, BL: ArrayLike<number>, w: number, h: number, inside: Uint8Array, blockPx = ALIGN_BLOCK): ResidualShift {
  const bs = Math.max(8, Math.round(blockPx));
  const R = ALIGN_REACH;
  const nbx = Math.max(1, Math.ceil(w / bs));
  const nby = Math.max(1, Math.ceil(h / bs));
  const nb = nbx * nby;
  const sx = new Float32Array(nb);
  const sy = new Float32Array(nb);
  const ok = new Uint8Array(nb);
  const side = 2 * R + 1;
  const ncc = new Float64Array(side * side);
  let matched = 0;
  let maxPx = 0;
  const idx: number[] = [];
  for (let by = 0; by < nby; by++) {
    for (let bx = 0; bx < nbx; bx++) {
      const x0 = bx * bs;
      const y0 = by * bs;
      const x1 = Math.min(w, x0 + bs);
      const y1 = Math.min(h, y0 + bs);
      idx.length = 0;
      for (let y = Math.max(R, y0); y < Math.min(h - R, y1); y++) for (let x = Math.max(R, x0); x < Math.min(w - R, x1); x++) if (inside[y * w + x]) idx.push(y * w + x);
      if (idx.length < ALIGN_MIN_INSIDE * (x1 - x0) * (y1 - y0) || idx.length < 16) continue;
      let ma = 0;
      for (const i of idx) ma += AL[i];
      ma /= idx.length;
      let va = 0;
      for (const i of idx) va += (AL[i] - ma) ** 2;
      if (Math.sqrt(va / idx.length) < ALIGN_MIN_STD) continue;
      let best = -2;
      let bestAdj = -Infinity;
      let bi = 0;
      for (let oy = -R; oy <= R; oy++) {
        for (let ox = -R; ox <= R; ox++) {
          const off = oy * w + ox;
          let mb = 0;
          for (const i of idx) mb += BL[i + off];
          mb /= idx.length;
          let vb = 0;
          let cov = 0;
          for (const i of idx) {
            const d = BL[i + off] - mb;
            vb += d * d;
            cov += (AL[i] - ma) * d;
          }
          const c = vb > 1e-9 ? cov / Math.sqrt(va * vb) : -1;
          const k = (oy + R) * side + (ox + R);
          ncc[k] = c;
          const ca = c - ALIGN_SHIFT_COST * (ox * ox + oy * oy);
          if (ca > bestAdj) {
            bestAdj = ca;
            best = c;
            bi = k;
          }
        }
      }
      if (best < ALIGN_NCC) continue;
      const kx = (bi % side) - R;
      const ky = Math.floor(bi / side) - R;
      // A parabola through the best and its neighbours, along each axis.
      const frac = (m: number, c0: number, p: number): number => {
        const den = m - 2 * c0 + p;
        return den < -1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (m - p)) / den)) : 0;
      };
      const at = (ox: number, oy: number) => ncc[(oy + R) * side + (ox + R)];
      const fx = kx > -R && kx < R ? frac(at(kx - 1, ky), best, at(kx + 1, ky)) : 0;
      const fy = ky > -R && ky < R ? frac(at(kx, ky - 1), best, at(kx, ky + 1)) : 0;
      const b = by * nbx + bx;
      sx[b] = kx + fx;
      sy[b] = ky + fy;
      ok[b] = 1;
      matched++;
    }
  }
  const dx = new Float32Array(w * h);
  const dy = new Float32Array(w * h);
  if (!matched) return { dx, dy, blocks: nb, matched: 0, maxPx: 0 };
  // Unmatched blocks from their matched neighbours, ring by ring.
  const have = ok.slice();
  for (let pass = 0; pass < nbx + nby; pass++) {
    const add: Array<[number, number, number]> = [];
    for (let by = 0; by < nby; by++) {
      for (let bx = 0; bx < nbx; bx++) {
        const b = by * nbx + bx;
        if (have[b]) continue;
        let tx = 0;
        let ty = 0;
        let k = 0;
        for (let qy = Math.max(0, by - 1); qy <= Math.min(nby - 1, by + 1); qy++) {
          for (let qx = Math.max(0, bx - 1); qx <= Math.min(nbx - 1, bx + 1); qx++) {
            const q = qy * nbx + qx;
            if (!have[q]) continue;
            tx += sx[q];
            ty += sy[q];
            k++;
          }
        }
        if (k) add.push([b, tx / k, ty / k]);
      }
    }
    if (!add.length) break;
    for (const [b, tx, ty] of add) {
      sx[b] = tx;
      sy[b] = ty;
      have[b] = 1;
    }
  }
  // A 3 x 3 median over the blocks: one block that matched the wrong way (a sweater over dark print) is out-voted.
  const med = (src: Float32Array): Float32Array => {
    const out = new Float32Array(nb);
    const v: number[] = [];
    for (let by = 0; by < nby; by++) {
      for (let bx = 0; bx < nbx; bx++) {
        v.length = 0;
        for (let qy = Math.max(0, by - 1); qy <= Math.min(nby - 1, by + 1); qy++) for (let qx = Math.max(0, bx - 1); qx <= Math.min(nbx - 1, bx + 1); qx++) v.push(src[qy * nbx + qx]);
        v.sort((p, q) => p - q);
        out[by * nbx + bx] = v[v.length >> 1];
      }
    }
    return out;
  };
  const mx = med(sx);
  const my = med(sy);
  for (let b = 0; b < nb; b++) if (ok[b]) maxPx = Math.max(maxPx, Math.hypot(mx[b], my[b]));
  // Bilinear between block centres.
  for (let y = 0; y < h; y++) {
    const gy = Math.min(nby - 1, Math.max(0, (y + 0.5) / bs - 0.5));
    const y0 = Math.floor(gy);
    const y1 = Math.min(nby - 1, y0 + 1);
    const ty = gy - y0;
    for (let x = 0; x < w; x++) {
      const gx = Math.min(nbx - 1, Math.max(0, (x + 0.5) / bs - 0.5));
      const x0 = Math.floor(gx);
      const x1 = Math.min(nbx - 1, x0 + 1);
      const tx = gx - x0;
      const i = y * w + x;
      const a = y0 * nbx;
      const c = y1 * nbx;
      dx[i] = (mx[a + x0] * (1 - tx) + mx[a + x1] * tx) * (1 - ty) + (mx[c + x0] * (1 - tx) + mx[c + x1] * tx) * ty;
      dy[i] = (my[a + x0] * (1 - tx) + my[a + x1] * tx) * (1 - ty) + (my[c + x0] * (1 - tx) + my[c + x1] * tx) * ty;
    }
  }
  return { dx, dy, blocks: nb, matched, maxPx };
}

/** Planes resampled at each pixel's offset (bilinear, clamped at the box's edges). */
export function shiftPlanes(planes: Array<ArrayLike<number>>, s: ResidualShift, w: number, h: number): Float32Array[] {
  return planes.map((p) => {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const u = Math.min(Math.max(x + s.dx[i], 0), w - 1.001);
        const v = Math.min(Math.max(y + s.dy[i], 0), h - 1.001);
        const x0 = Math.floor(u);
        const y0 = Math.floor(v);
        const fx = u - x0;
        const fy = v - y0;
        const j = y0 * w + x0;
        const x1 = Math.min(w - 1, x0 + 1) - x0;
        const k = Math.min(h - 1, y0 + 1) * w + x0;
        out[i] = (p[j] * (1 - fx) + p[j + x1] * fx) * (1 - fy) + (p[k] * (1 - fx) + p[k + x1] * fx) * fy;
      }
    }
    return out;
  });
}

/** 8-connected components of a mask: labels (0 = not in the mask) and each label's pixel count. */
export function labelComponents(mask: Uint8Array, w: number, h: number): { labels: Int32Array; areas: number[] } {
  const labels = new Int32Array(w * h);
  const areas = [0];
  const stack = new Int32Array(w * h);
  let next = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || labels[i]) continue;
    next++;
    let area = 0;
    let top = 0;
    stack[top++] = i;
    labels[i] = next;
    while (top) {
      const p = stack[--top];
      area++;
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const X = x + dx;
          const Y = y + dy;
          if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
          const q = Y * w + X;
          if (mask[q] && !labels[q]) {
            labels[q] = next;
            stack[top++] = q;
          }
        }
      }
    }
    areas.push(area);
  }
  return { labels, areas };
}

/** Square (Chebyshev) dilation or erosion by r px (separable running max / min). */
function morph(mask: Uint8Array, w: number, h: number, r: number, grow: boolean): Uint8Array {
  if (r <= 0) return mask.slice();
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = grow ? 0 : 1;
      for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) {
        const m = mask[y * w + i];
        if (grow ? m : !m) {
          v = grow ? 1 : 0;
          break;
        }
      }
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = grow ? 0 : 1;
      for (let i = Math.max(0, y - r); i <= Math.min(h - 1, y + r); i++) {
        const m = tmp[i * w + x];
        if (grow ? m : !m) {
          v = grow ? 1 : 0;
          break;
        }
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

export const dilateMask = (m: Uint8Array, w: number, h: number, r: number) => morph(m, w, h, r, true);
export const erodeMask = (m: Uint8Array, w: number, h: number, r: number) => morph(m, w, h, r, false);

/** How far the matte is carried across the surface's edge band, px. */
const EDGE_CARRY = 8;

export interface MatteOptions {
  /** Score that seeds a part (default 1.6) and that a part may run down to (default 0.7). */
  high?: number;
  low?: number;
  /** Smallest seeded part, px (default 150). */
  minArea?: number;
  /** Opening radius that cuts thin necks, px (default 4). */
  neckPx?: number;
  /**
   * The surface along where it runs out of view (the frame's edge, or where the clean look stops: surfaceMasks' `cut`),
   * which is its outline there: a part that reaches `edge` comes in from outside and is kept, a piece of surface that
   * reaches `border` is open to the outside, not a hole. The matte is not carried across it (EDGE_CARRY): the score
   * has no inset strip there.
   */
  cut?: { edge: Uint8Array; border: Uint8Array };
}

export interface MatteResult {
  fg: Uint8Array;
  /** Parts dropped because they do not reach the surface's edge (print, reflections). */
  dropped: number;
  /** Holes filled inside the silhouette, px. */
  filledPx: number;
}

/**
 * The occluder from its score: hysteresis, parts that reach the surface's edge (`edge`: a band along the surface's
 * outline; `o.cut`: where the surface runs out of view) after an opening, the detail near them put back, enclosed
 * holes filled (`region`: the surface; `border`: a narrower band along its outline, where a hole is open to the
 * outside), a small closing.
 */
export function occluderMatte(score: Float32Array, w: number, h: number, region: Uint8Array, edge: Uint8Array, border: Uint8Array, o: MatteOptions = {}): MatteResult {
  const high = o.high ?? 1.6;
  const low = o.low ?? 0.7;
  const minArea = o.minArea ?? 150;
  const neck = o.neckPx ?? 4;
  const cutEdge = o.cut?.edge ?? null;
  const cutBorder = o.cut?.border ?? null;
  const n = w * h;
  const lo = new Uint8Array(n);
  for (let i = 0; i < n; i++) lo[i] = score[i] > low ? 1 : 0;
  const lc = labelComponents(lo, w, h);
  const seeded = new Uint8Array(lc.areas.length);
  for (let i = 0; i < n; i++) if (score[i] > high && lc.labels[i]) seeded[lc.labels[i]] = 1;
  const full = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const l = lc.labels[i];
    if (l && seeded[l] && lc.areas[l] > minArea) full[i] = 1;
  }
  // Opening: cut thin necks; then keep the parts that reach the edge band.
  const opened = dilateMask(erodeMask(full, w, h, neck), w, h, neck);
  const oc = labelComponents(opened, w, h);
  const reach = new Uint8Array(oc.areas.length);
  for (let i = 0; i < n; i++) if ((edge[i] || (cutEdge !== null && cutEdge[i])) && oc.labels[i]) reach[oc.labels[i]] = 1;
  let dropped = 0;
  for (let l = 1; l < oc.areas.length; l++) if (!reach[l]) dropped++;
  const kept = new Uint8Array(n);
  for (let i = 0; i < n; i++) kept[i] = oc.labels[i] && reach[oc.labels[i]] ? 1 : 0;
  // The detail within the neck radius of what was kept, back.
  const near = dilateMask(kept, w, h, neck);
  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) fg[i] = full[i] && near[i] ? 1 : 0;
  // Holes: parts of the surface not in the occluder that the surface's border band cannot reach.
  const bg = new Uint8Array(n);
  for (let i = 0; i < n; i++) bg[i] = region[i] && !fg[i] ? 1 : 0;
  const bc = labelComponents(bg, w, h);
  const open = new Uint8Array(bc.areas.length);
  for (let i = 0; i < n; i++) if ((border[i] || (cutBorder !== null && cutBorder[i])) && bc.labels[i]) open[bc.labels[i]] = 1;
  let filledPx = 0;
  for (let i = 0; i < n; i++) {
    const l = bc.labels[i];
    if (l && !open[l]) {
      fg[i] = 1;
      filledPx++;
    }
  }
  // A small closing smooths the outline.
  const closed = erodeMask(dilateMask(fg, w, h, 2), w, h, 2);
  for (let i = 0; i < n; i++) closed[i] = closed[i] && region[i] ? 1 : fg[i];
  // Where it reaches the surface's edge it goes on past it (a person is not cut off at the truck's side), and the
  // score's inset strip along the edge is not a gap: across the edge band it is grown by EDGE_CARRY px, so an insert
  // whose mask reaches a little past the outline never shows through it (a thin line of it did, along a back).
  const carried = dilateMask(closed, w, h, EDGE_CARRY);
  for (let i = 0; i < n; i++) if (edge[i] && carried[i]) closed[i] = 1;
  return { fg: closed, dropped, filledPx };
}

/**
 * Fixed parts (in front of the surface all shot, moving with it: a picture frame's letters over its opening, the rim
 * round it): a spot is rigid when its fine structure in each sampled frame matches the median look's (zero-mean
 * correlation over a (2 RIGID_R + 1)² window, carried by the track), on average over the frames, above RIGID_NCC.
 * Behind glass the reflections slide over the surface and its structure changes frame to frame; a plain surface has
 * none (windows whose two looks vary less than RIGID_FLAT, the product of their deviations, are not compared). On
 * HCW's picture frame the letters and the backing had the same colour in a single frame (antique pewter over brown
 * card), and neither colour nor steadiness told them apart (the letters' shine moves with the camera too).
 */
const RIGID_R = 2;
const RIGID_NCC = 0.9;
const RIGID_FLAT = 4;
/** A spot is judged only when this share of the samples could compare it. */
const RIGID_MIN_SHARE = 0.5;
/** Smallest fixed part, px; and how far the window's reach (RIGID_R) is taken back off the parts' outline, px: 2 lost the thin top of a letter's loop at pixel aspect 1.5. */
const RIGID_MIN_PX = 40;
const RIGID_ERODE = 1;
/** The lower envelope: rounds, and the share of the pixels (the darkest against the fit) each round keeps. */
const ENVELOPE_ROUNDS = 5;
const ENVELOPE_KEEP = 0.3;

export interface RigidResult {
  /** The fixed parts (0/1). */
  fg: Uint8Array;
  /** The mean correlation per pixel (0 where it could not be judged). */
  ncc: Float32Array;
}

/** Solves A x = b (n x n, row-major) by Gaussian elimination with partial pivoting; zeros where singular. */
function solveSmall(A: Float64Array, b: Float64Array, n: number): Float64Array {
  const M = A.slice();
  const x = b.slice();
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r * n + c]) > Math.abs(M[p * n + c])) p = r;
    if (Math.abs(M[p * n + c]) < 1e-12) return new Float64Array(n);
    if (p !== c) {
      for (let k = 0; k < n; k++) [M[c * n + k], M[p * n + k]] = [M[p * n + k], M[c * n + k]];
      [x[c], x[p]] = [x[p], x[c]];
    }
    for (let r = c + 1; r < n; r++) {
      const f = M[r * n + c] / M[c * n + c];
      if (!f) continue;
      for (let k = c; k < n; k++) M[r * n + k] -= f * M[c * n + k];
      x[r] -= f * x[c];
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    let s = x[r];
    for (let k = r + 1; k < n; k++) s -= M[r * n + k] * x[k];
    x[r] = s / M[r * n + r];
  }
  return x;
}

/**
 * A smooth quadratic over the box (1, u, v, u², uv, v² in coordinates scaled to ±1), fitted per plane by least
 * squares over `set`, evaluated inside `where` (0-255). Null when the set has too few pixels.
 */
export function smoothFit(planes: Array<ArrayLike<number>>, w: number, h: number, set: Uint8Array, where: Uint8Array): Float32Array[] | null {
  const n = w * h;
  const K = 6;
  const hw = Math.max(1, w / 2);
  const hh = Math.max(1, h / 2);
  const phi = new Float64Array(K);
  const basis = (i: number) => {
    const x = i % w;
    const u = (x - hw) / hw;
    const v = ((i - x) / w - hh) / hh;
    phi[0] = 1;
    phi[1] = u;
    phi[2] = v;
    phi[3] = u * u;
    phi[4] = u * v;
    phi[5] = v * v;
  };
  const A = new Float64Array(K * K);
  const rhs = planes.map(() => new Float64Array(K));
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!set[i]) continue;
    count++;
    basis(i);
    for (let r = 0; r < K; r++) {
      for (let c = 0; c < K; c++) A[r * K + c] += phi[r] * phi[c];
      for (let p = 0; p < planes.length; p++) rhs[p][r] += phi[r] * planes[p][i];
    }
  }
  if (count < K * 4) return null;
  const coef = rhs.map((b) => solveSmall(A, b, K));
  const out = planes.map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    if (!where[i]) continue;
    basis(i);
    for (let p = 0; p < planes.length; p++) {
      let s = 0;
      for (let k = 0; k < K; k++) s += coef[p][k] * phi[k];
      out[p][i] = Math.max(0, Math.min(255, s));
    }
  }
  return out;
}

/**
 * The fixed parts in the reference box (see RIGID_R) from the sampled frames' luma (`lums`, carried into the box;
 * `invalid`: 1 where a sample does not see the pixel) inside `region`: the rigid spots, opened by a pixel (a thin
 * line of print or a scratch's glint is not a part), parts under RIGID_MIN_PX dropped, the window's reach taken back.
 */
export function rigidParts(lums: Float32Array[], invalid: Uint8Array[], w: number, h: number, region: Uint8Array): RigidResult {
  const n = w * h;
  const M = maskedMedian(lums, invalid, new Float32Array(n), 1);
  const mM = boxBlur(M, w, h, RIGID_R);
  const MM = boxBlur(M.map((v) => v * v), w, h, RIGID_R);
  const varM = new Float32Array(n);
  for (let i = 0; i < n; i++) varM[i] = Math.max(0, MM[i] - mM[i] * mM[i]);
  const acc = new Float32Array(n);
  const cnt = new Float32Array(n);
  for (let k = 0; k < lums.length; k++) {
    const S = lums[k];
    const mS = boxBlur(S, w, h, RIGID_R);
    const SS = boxBlur(S.map((v) => v * v), w, h, RIGID_R);
    const SM = boxBlur(S.map((v, i) => v * M[i]), w, h, RIGID_R);
    for (let i = 0; i < n; i++) {
      if (invalid[k][i]) continue;
      const den = Math.sqrt(Math.max(0, SS[i] - mS[i] * mS[i]) * varM[i]);
      if (den < RIGID_FLAT) continue;
      acc[i] += (SM[i] - mS[i] * mM[i]) / den;
      cnt[i]++;
    }
  }
  const ncc = new Float32Array(n);
  let fg: Uint8Array = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (cnt[i] < Math.max(1, lums.length * RIGID_MIN_SHARE)) continue;
    ncc[i] = acc[i] / cnt[i];
    fg[i] = region[i] && ncc[i] > RIGID_NCC ? 1 : 0;
  }
  fg = dilateMask(erodeMask(fg, w, h, 1), w, h, 1);
  const lc = labelComponents(fg, w, h);
  for (let i = 0; i < n; i++) if (lc.labels[i] && lc.areas[lc.labels[i]] < RIGID_MIN_PX) fg[i] = 0;
  return { fg: erodeMask(fg, w, h, RIGID_ERODE), ncc };
}

/** Coverage over which a fixed part is solid, and under which it is not there. */
const COVER_SOLID = 0.98;
const COVER_NONE = 0.02;

/**
 * A fixed part's matte in a frame from its coverage carried there by the track (`cover`: the reference mask warped
 * bilinearly, so its outline is a pixel wide): solid where it covers the pixel, that share at the outline, the
 * plate's own colour there. Unmixed against the surface (edgeMatte), pewter letters over a brown card of the same
 * colour came out see-through: a rigid part's edge is where the track puts it.
 */
export function coverEdge(C: LinRgb, cover: ArrayLike<number>, region: Uint8Array): EdgeMatteResult {
  const n = C.w * C.h;
  const out: EdgeMatteResult = {
    core: new Uint8Array(n),
    alpha: new Float32Array(n),
    r: new Float32Array(n),
    g: new Float32Array(n),
    b: new Float32Array(n),
    bandPx: 0,
    unmixedPx: 0,
    softPx: 0,
  };
  for (let i = 0; i < n; i++) {
    if (!region[i]) continue;
    const a = Math.min(1, Math.max(0, cover[i]));
    if (a >= COVER_SOLID) {
      out.core[i] = 1;
      continue;
    }
    if (a <= COVER_NONE) continue;
    out.alpha[i] = a;
    out.r[i] = C.r[i];
    out.g[i] = C.g[i];
    out.b[i] = C.b[i];
    out.bandPx++;
    out.softPx++;
  }
  return out;
}

/**
 * The surface without what the glass over it reflects: a smooth quadratic under its darkest look over the shot
 * (`floor`, sRGB planes), fitted to the darkest share of the pixels again and again, so it runs under the light the
 * reflections add (a reflection only adds light). `set`: the surface's own pixels (not the parts in front).
 */
export function lowerEnvelope(floor: Array<ArrayLike<number>>, w: number, h: number, set: Uint8Array, where: Uint8Array): Float32Array[] | null {
  const n = w * h;
  const keep = set.slice();
  let fit: Float32Array[] | null = null;
  for (let round = 0; round < ENVELOPE_ROUNDS; round++) {
    const f = smoothFit(floor, w, h, keep, where);
    if (!f) break;
    fit = f;
    const res: number[] = [];
    const r = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (!set[i]) continue;
      r[i] = 0.299 * (floor[0][i] - f[0][i]) + 0.587 * (floor[1][i] - f[1][i]) + 0.114 * (floor[2][i] - f[2][i]);
      res.push(r[i]);
    }
    res.sort((p, q) => p - q);
    const cut = res[Math.min(res.length - 1, Math.floor(res.length * ENVELOPE_KEEP))];
    for (let i = 0; i < n; i++) keep[i] = set[i] && r[i] <= cut ? 1 : 0;
  }
  return fit;
}

/**
 * What the glass over a surface reflects, in a frame: the frame (smoothed over `sigma` px, the grain is not a
 * reflection) less the surface's floor (its darkest look over the shot, carried into the frame), where that is light
 * added (never below 0), inside `region` and off `hold` (the parts in front, whose own shine is theirs). Values are
 * what the layer must carry for AE's Add: with `linear` (the project blends at gamma 1.0) the encoded value of the
 * linear difference, else the encoded difference itself (exact where the new picture is as light as the old surface).
 * `crop`: sRGB bytes, 3 a pixel; `floor`: sRGB planes, 0-255. Returns 3 bytes a pixel.
 */
export function reflectionOf(crop: Uint8Array, floor: Array<ArrayLike<number>>, region: Uint8Array, hold: Uint8Array | null, w: number, h: number, linear: boolean, sigma = 1): Uint8Array {
  const n = w * h;
  const out = new Uint8Array(n * 3);
  for (let c = 0; c < 3; c++) {
    const p = new Float32Array(n);
    for (let i = 0; i < n; i++) p[i] = crop[i * 3 + c];
    const s = sigma > 0 ? gaussBlur(p, w, h, sigma) : p;
    for (let i = 0; i < n; i++) {
      if (!region[i] || (hold && hold[i])) continue;
      const f = floor[c][i];
      let v: number;
      if (linear) v = srgbByte(Math.max(0, toLinear(s[i]) - toLinear(f)));
      else v = Math.round(Math.max(0, s[i] - f));
      out[i * 3 + c] = Math.min(255, v);
    }
  }
  return out;
}

/**
 * Per pixel, the median of the stack over the samples whose mask is 0 there, when at least `minCount` are; else
 * `fallback`'s value. Planes of equal length.
 */
export function maskedMedian(stack: Array<ArrayLike<number>>, masks: Array<Uint8Array | null>, fallback: ArrayLike<number>, minCount = 3): Float32Array {
  return maskedQuantile(stack, masks, fallback, minCount, 0.5);
}

/** As maskedMedian, at quantile q (0-1, linear between the two nearest values). */
export function maskedQuantile(stack: Array<ArrayLike<number>>, masks: Array<Uint8Array | null>, fallback: ArrayLike<number>, minCount: number, q: number): Float32Array {
  const n = fallback.length;
  const out = new Float32Array(n);
  const vals = new Float64Array(stack.length);
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let s = 0; s < stack.length; s++) {
      const m = masks[s];
      if (m && m[i]) continue;
      vals[c++] = stack[s][i];
    }
    if (c < minCount) {
      out[i] = fallback[i];
      continue;
    }
    const v = vals.subarray(0, c).sort();
    const at = q * (c - 1);
    const lo = Math.floor(at);
    const hi = Math.min(c - 1, lo + 1);
    out[i] = v[lo] + (v[hi] - v[lo]) * (at - lo);
  }
  return out;
}

/** A polygon's inside (pixel centres) and bands along its outline, in a box at (x0, y0), w x h. */
export function polygonMasks(poly: Array<[number, number]>, x0: number, y0: number, w: number, h: number, bands: number[]): { inside: Uint8Array; bands: Uint8Array[] } {
  const inside = new Uint8Array(w * h);
  const segs = poly.map((p, i) => [p, poly[(i + 1) % poly.length]] as const);
  for (let y = 0; y < h; y++) {
    const cy = y0 + y + 0.5;
    const xs: number[] = [];
    for (const [a, b] of segs) {
      if ((a[1] <= cy && b[1] > cy) || (b[1] <= cy && a[1] > cy)) xs.push(a[0] + ((cy - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, Math.ceil(xs[k] - x0 - 0.5));
      const to = Math.min(w - 1, Math.floor(xs[k + 1] - x0 - 0.5));
      for (let x = from; x <= to; x++) inside[y * w + x] = 1;
    }
  }
  const outBands = bands.map((r) => {
    // A band of half-width r along the outline: inside and not more than r px from its edge, or outside within r.
    const grown = dilateMask(inside, w, h, r);
    const shrunk = erodeMask(inside, w, h, r);
    const band = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) band[i] = grown[i] && !shrunk[i] ? 1 : 0;
    return band;
  });
  return { inside, bands: outBands };
}

/** Linear-light RGB planes, 0-1. */
export interface LinRgb {
  w: number;
  h: number;
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
}

const toLinear = (v: number) => {
  const s = Math.min(1, Math.max(0, v / 255));
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};

/** Linear 0-1 to an sRGB byte. */
export function srgbByte(v: number): number {
  const s = v <= 0 ? 0 : v >= 1 ? 1 : v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(s * 255);
}

/** sRGB 0-255 (interleaved bytes, `stride` a pixel) to linear planes. */
export function linOf(rgb: ArrayLike<number>, w: number, h: number, stride = 3): LinRgb {
  const n = w * h;
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    r[i] = LIN[rgb[i * stride] | 0];
    g[i] = LIN[rgb[i * stride + 1] | 0];
    b[i] = LIN[rgb[i * stride + 2] | 0];
  }
  return { w, h, r, g, b };
}

const yOfL = (L: number) => (L > 8 ? Math.pow((L + 16) / 116, 3) : L / 903.3);

/**
 * The clean look as linear planes from its sRGB planes (0-255, fractional after the warp), each pixel's light moved
 * by `gain` on its lightness (lightGain), so it is the surface as lit in this frame.
 */
export function linOfLit(planes: Array<ArrayLike<number>>, L: Float32Array, gain: Float32Array, w: number, h: number): LinRgb {
  const n = w * h;
  const out = {
    w,
    h,
    r: new Float32Array(n),
    g: new Float32Array(n),
    b: new Float32Array(n),
  };
  for (let i = 0; i < n; i++) {
    const y0 = yOfL(L[i]);
    const k = y0 > 1e-6 ? yOfL(L[i] * gain[i]) / y0 : 1;
    out.r[i] = toLinear(planes[0][i]) * k;
    out.g[i] = toLinear(planes[1][i]) * k;
    out.b[i] = toLinear(planes[2][i]) * k;
  }
  return out;
}

/** An alpha estimate under this, outside the detected occluder, is the plate's noise (grain, compression). */
const EDGE_NOISE = 0.12;
/** |F - B| (linear) under which the occluder's colour and the surface's cannot be told apart: the detected matte holds. */
const EDGE_CONF_LO = 0.03;
const EDGE_CONF_HI = 0.1;
/** A fit whose miss is more than this share of |F - B| does not explain the pixel: the detected matte holds. */
const EDGE_MAX_MISS = 0.35;
/** Sample cells, px, and how many cells either way a pixel looks for the occluder's own colours. */
const EDGE_CELL = 8;
const EDGE_REACH = 4;
/** The last px before the core where the edge is eased to solid, so it meets the core without a step. */
const EDGE_EASE_PX = 3;
/** The alpha a pixel needs of its own before the ease to the core lifts it. */
const EDGE_EASE_MIN = 0.25;
/** What a see-through answer pays inside the detected matte, in shares of |F - B|. */
const EDGE_SOLID_BIAS = 0.15;
/** The smoothing of the edge's alpha, px (sigma): estimates against a contrasting surface weigh more. */
const EDGE_SMOOTH_PX = 1.2;
/** Linear light under which a share of the surface (or of the occluder) is the plate's noise, not evidence. */
const EDGE_SNAP = 0.02;
/** Linear distance within which a pixel counts as like the surface, or like a colour of the occluder. */
const EDGE_AMBIG = 0.05;
const EDGE_AMBIG_DEPTH = 3;
/** How many px of a weakly detected outline are feathered. */
const EDGE_WEAK_FEATHER_PX = 3;
/** Mean distance from the surface over 5 x 5 (linear) under which the neighbourhood is the surface, not a coincidence. */
const EDGE_AMBIG_PATCH = 0.04;
/** What the detected matte weighs in the smoothing where colour could not decide: little, so trusted neighbours fill such a pixel, and only where none are near does the detected matte stand. */
const EDGE_HOLD_WEIGHT = 0.005;
/** The haze's reach (sigma, px), and the smallest solid part that stands on its own (px). */
const EDGE_HAZE_PX = 2.5;
const EDGE_SPECK_PX = 60;
/** A pixel's own reading in this range counts as see-through (a veil), and joins the haze. */
const EDGE_VEIL_LO = 0.1;
const EDGE_VEIL_HI = 0.9;
/** The reach (sigma, px) over which a see-through pixel's colour is taken. */
const EDGE_COLOUR_PX = 2;

export interface EdgeOptions {
  /** How deep into the detected occluder the soft edge reaches, px (default 16: a veil of fine hair is that deep). */
  inPx?: number;
  /** How far outside it, px (default 4). */
  outPx?: number;
  /**
   * Where the detection's own evidence is strong (its score well over the seed level). When given, only such
   * pixels deep in the detected matte are the core: a deep part with weak evidence (a tan boat's rim the matte
   * grew into beside blonde hair) is read pixel by pixel like the edge, and the occluder's colours are sampled
   * from the strong core only.
   */
  strong?: Uint8Array;
  /**
   * Whether the last px of the detected matte outside `strong` are feathered (default true: a weak detection's
   * outline is ragged, see EDGE_WEAK_FEATHER_PX). A segmentation's outline is not: feathered, its last px read as a
   * see-through line inside a hand's edge on HCW's Laptop plate.
   */
  featherWeak?: boolean;
  /**
   * Outside the detected matte, a pixel with no colour evidence (no colour of the occluder explains it over the
   * plate's noise) is clear instead of snapped solid (default false). With a segmentation the matte is the authority
   * on what is in front: a band pixel outside it that colour cannot place is the surface (snapped solid, the band
   * round a fingertip with no colours sampled near it came out as a solid ring of the old screen).
   */
  clearUnexplained?: boolean;
  /**
   * Where the occluder's colours may be sampled (within the core): deep inside it, where the mixed fringe along its
   * outline (blonde strands over a red panel) cannot become one of its colours.
   */
  sampleFrom?: Uint8Array;
}

export interface EdgeMatteResult {
  /** The solid inside (0/1): the plate copy shows there, at the plate's own quality. */
  core: Uint8Array;
  /** The edge's alpha: 0 in the core and outside the band. */
  alpha: Float32Array;
  /** The edge's colour with the surface's share taken out (linear, straight). */
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  /** Pixels in the band; those where a colour of the occluder explained the pixel; those left partly see-through. */
  bandPx: number;
  unmixedPx: number;
  softPx: number;
}

/** Chessboard distance into a mask (0 outside, 1 on its outline ...), capped. */
export function insideDistance(M: Uint8Array, w: number, h: number, cap: number): Uint16Array {
  const d = new Uint16Array(w * h);
  const big = cap + 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!M[i]) continue;
      let v = big;
      if (x === 0 || y === 0) v = 1;
      else {
        v = Math.min(v, d[i - 1] + 1, d[i - w] + 1, d[i - w - 1] + 1);
        if (x < w - 1) v = Math.min(v, d[i - w + 1] + 1);
      }
      d[i] = v;
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!M[i]) continue;
      let v = d[i];
      if (x === w - 1 || y === h - 1) v = 1;
      else {
        v = Math.min(v, d[i + 1] + 1, d[i + w] + 1, d[i + w + 1] + 1);
        if (x > 0) v = Math.min(v, d[i + w - 1] + 1);
      }
      d[i] = Math.min(v, big);
    }
  }
  return d;
}

/**
 * The occluder's own colours, cell by cell (EDGE_CELL px), from `inside` (its solid inside): the darkest, the
 * brightest and the one nearest the cell's mean, up to 3 per cell (linear RGB, 9 floats a cell).
 */
export function occluderColours(C: LinRgb, inside: Uint8Array): { cw: number; chh: number; samples: Float32Array; counts: Uint8Array } {
  const { w, h } = C;
  const cw = Math.ceil(w / EDGE_CELL);
  const chh = Math.ceil(h / EDGE_CELL);
  const samples = new Float32Array(cw * chh * 9);
  const counts = new Uint8Array(cw * chh);
  for (let cy = 0; cy < chh; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      let lo = -1;
      let hi = -1;
      let loY = Infinity;
      let hiY = -Infinity;
      let mr = 0;
      let mg = 0;
      let mb = 0;
      let k = 0;
      const x1 = Math.min(w, (cx + 1) * EDGE_CELL);
      const y1 = Math.min(h, (cy + 1) * EDGE_CELL);
      for (let y = cy * EDGE_CELL; y < y1; y++) {
        for (let x = cx * EDGE_CELL; x < x1; x++) {
          const i = y * w + x;
          if (!inside[i]) continue;
          const Y = 0.2126 * C.r[i] + 0.7152 * C.g[i] + 0.0722 * C.b[i];
          if (Y < loY) {
            loY = Y;
            lo = i;
          }
          if (Y > hiY) {
            hiY = Y;
            hi = i;
          }
          mr += C.r[i];
          mg += C.g[i];
          mb += C.b[i];
          k++;
        }
      }
      if (!k) continue;
      mr /= k;
      mg /= k;
      mb /= k;
      let mid = lo;
      let md = Infinity;
      for (let y = cy * EDGE_CELL; y < y1; y++) {
        for (let x = cx * EDGE_CELL; x < x1; x++) {
          const i = y * w + x;
          if (!inside[i]) continue;
          const d = (C.r[i] - mr) ** 2 + (C.g[i] - mg) ** 2 + (C.b[i] - mb) ** 2;
          if (d < md) {
            md = d;
            mid = i;
          }
        }
      }
      const c = cy * cw + cx;
      const picks = lo === hi ? [lo] : mid === lo || mid === hi ? [lo, hi] : [lo, hi, mid];
      picks.forEach((i, s) => {
        samples[c * 9 + s * 3] = C.r[i];
        samples[c * 9 + s * 3 + 1] = C.g[i];
        samples[c * 9 + s * 3 + 2] = C.b[i];
      });
      counts[c] = picks.length;
    }
  }
  return { cw, chh, samples, counts };
}

/** How deep (px at 1080 lines) a fringe of the surface is peeled off the detected matte. */
const PEEL_PX = 10;
/** A pixel reads as the surface within this distance (linear RGB) of the clean look, at a pixel's shift ... */
const PEEL_NEAR = 0.06;
/** ... and when it is closer to the clean look than this share of its distance to the occluder's nearest colour. */
const PEEL_RATIO = 0.5;
/**
 * The occluder's colours are taken from this deep inside the detected matte, px (where none is that deep within reach,
 * from PEEL_SAMPLE_DEPTH_MIN): the mixed fringe along the outline (blonde strands over a red panel) is up to 8 px deep,
 * and taken as a colour of the occluder it kept itself.
 */
const PEEL_SAMPLE_DEPTH = 12;
const PEEL_SAMPLE_DEPTH_MIN = 6;
/** A mix with less of the occluder than this is peeled, when its colour and the surface's differ by PEEL_CONTRAST (linear). */
const PEEL_MIX = 0.5;
const PEEL_CONTRAST = 0.15;

/**
 * The detected matte without the fringe of surface it took in along its outline. The score is blurred and taken
 * over a pixel's shift, so the matte stands a few px proud of the occluder where the surface behind contrasts with it
 * (a strip of a red panel along blonde hair, the stroke of a dark letter beside a head); with the inside of the matte
 * solid, that strip rode along as the old surface. A pixel that matches the clean look and none of the occluder's own
 * colours (sampled deep inside the matte, where the detection is sure: `sampleFrom`) is the surface; such pixels are peeled from the outline inwards, up to
 * `depthPx`, and only while they join up with it: a pixel inside that happens to match the surface (blonde hair over a
 * tan boat) is left for the matte, since the peel cannot reach it through the hair round it. `soft`: where the clean
 * look holds (the surface's inside).
 */
export function peelSurface(C: LinRgb, B: LinRgb, M: Uint8Array, soft: Uint8Array, o: { depthPx?: number; sampleFrom?: Uint8Array } = {}): { fg: Uint8Array; peeledPx: number } {
  const { w, h } = C;
  const n = w * h;
  const maxD = Math.max(2, Math.round(o.depthPx ?? PEEL_PX));
  const depth = insideDistance(M, w, h, Math.max(maxD, PEEL_SAMPLE_DEPTH) + 1);
  const deep = new Uint8Array(n);
  const shallow = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    deep[i] = depth[i] > PEEL_SAMPLE_DEPTH && (!o.sampleFrom || o.sampleFrom[i]) ? 1 : 0;
    shallow[i] = depth[i] > PEEL_SAMPLE_DEPTH_MIN && (!o.sampleFrom || o.sampleFrom[i]) ? 1 : 0;
  }
  // The occluder's colours from deep inside; where none of those is near, from nearer its outline.
  const sets = [occluderColours(C, deep), occluderColours(C, shallow)];
  const { cw, chh } = sets[0];
  const like = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!M[i] || !soft[i] || depth[i] > maxD) continue;
      const cr = C.r[i];
      const cg = C.g[i];
      const cb = C.b[i];
      // The clean look at the shift nearest the pixel (the track is not exact to the pixel).
      let jB = i;
      let dB = Infinity;
      for (let dy = -1; dy <= 1; dy++) {
        const ys = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const j = ys * w + Math.min(w - 1, Math.max(0, x + dx));
          const d = (cr - B.r[j]) ** 2 + (cg - B.g[j]) ** 2 + (cb - B.b[j]) ** 2;
          if (d < dB) {
            dB = d;
            jB = j;
          }
        }
      }
      dB = Math.sqrt(dB);
      const br = B.r[jB];
      const bg = B.g[jB];
      const bb = B.b[jB];
      // The pixel as a mix of the surface and one of the occluder's colours (the one whose line from B passes
      // closest), and its nearest colour of the occluder.
      let dF = Infinity;
      let fitA = -1;
      let fitMiss = Infinity;
      let fitScore = Infinity;
      let fitE = 0;
      const ccx = (x / EDGE_CELL) | 0;
      const ccy = (y / EDGE_CELL) | 0;
      for (const { samples, counts } of sets) {
        if (Number.isFinite(dF)) break;
        for (let qy = Math.max(0, ccy - EDGE_REACH); qy <= Math.min(chh - 1, ccy + EDGE_REACH); qy++) {
          for (let qx = Math.max(0, ccx - EDGE_REACH); qx <= Math.min(cw - 1, ccx + EDGE_REACH); qx++) {
            const c = qy * cw + qx;
            for (let s = 0; s < counts[c]; s++) {
              const fr = samples[c * 9 + s * 3];
              const fgc = samples[c * 9 + s * 3 + 1];
              const fbc = samples[c * 9 + s * 3 + 2];
              const d = (fr - cr) ** 2 + (fgc - cg) ** 2 + (fbc - cb) ** 2;
              if (d < dF) dF = d;
              const er = fr - br;
              const eg = fgc - bg;
              const eb = fbc - bb;
              const ee = er * er + eg * eg + eb * eb;
              if (ee < EDGE_CONF_HI * EDGE_CONF_HI) continue;
              const a = Math.min(1, Math.max(0, ((cr - br) * er + (cg - bg) * eg + (cb - bb) * eb) / ee));
              const miss = Math.sqrt((cr - br - a * er) ** 2 + (cg - bg - a * eg) ** 2 + (cb - bb - a * eb) ** 2) / Math.sqrt(ee);
              // As in the edge, a see-through answer pays a little: a mid-brown strand over a navy letter is also a
              // blonde one a third see-through, and the solid answer is the likelier one.
              const sc = miss + EDGE_SOLID_BIAS * (1 - a);
              if (sc < fitScore) {
                fitScore = sc;
                fitMiss = miss;
                fitA = a;
                fitE = Math.sqrt(ee);
              }
            }
          }
        }
      }
      // No colour of the occluder nearby: nothing to tell the surface from, the matte holds.
      if (!Number.isFinite(dF)) continue;
      // The surface itself, or a mix that is more surface than occluder against a colour of it that contrasts
      // (strands of blonde hair over a red panel): the occluder's edge lies further in.
      // A pixel that is itself one of the occluder's colours (blonde hair over a white panel) is not peeled as a mix.
      const mix = fitA >= 0 && fitA < PEEL_MIX && fitMiss <= EDGE_MAX_MISS && fitE >= PEEL_CONTRAST && Math.sqrt(dF) > PEEL_NEAR;
      if ((dB < PEEL_NEAR && dB < PEEL_RATIO * Math.sqrt(dF)) || mix) like[i] = 1;
    }
  }
  // From the outline inwards, through such pixels only.
  const fg = M.slice();
  const queue = new Int32Array(n);
  let qh = 0;
  let qt = 0;
  for (let i = 0; i < n; i++) {
    if (like[i] && depth[i] === 1) {
      queue[qt++] = i;
      fg[i] = 0;
    }
  }
  while (qh < qt) {
    const p = queue[qh++];
    const x = p % w;
    const y = (p - x) / w;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const X = x + dx;
        const Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const q = Y * w + X;
        if (like[q] && fg[q]) {
          fg[q] = 0;
          queue[qt++] = q;
        }
      }
    }
  }
  return { fg, peeledPx: qt };
}

/**
 * The occluder's edge as a soft alpha with the surface's colour taken out, from the clean look (the surface as it is
 * behind the edge, known). A pixel of fine hair over white print is a mix, C = a F + (1 - a) B: a binary matte either
 * cut the strand off or kept the print behind it (the old letters showed through a veil of hair). F is one of the
 * occluder's own colours from its solid inside nearby (the deep part of the detected matte, in cells of a few px:
 * the darkest, the brightest and the most typical), the one whose line from B passes closest to C; a is C's share
 * along it; the colour is (C - (1 - a) B) / a, so the old surface does not ride along. One mean colour could not do
 * it: blonde highlights brighter than the white panel came out see-through. Where F and B are alike (a dark sweater
 * over a dark tyre) or no colour of the occluder explains the pixel, the detected matte holds. The edge is eased to
 * solid over the last px before the core; outside the detected matte only what stands clear of the noise counts.
 * `soft`: where the clean look holds (the surface's inside); elsewhere the edge is the detected matte. B: the clean
 * look as lit in the frame, the same box as C.
 */
export function edgeMatte(C: LinRgb, B: LinRgb, M: Uint8Array, soft: Uint8Array, o: EdgeOptions = {}): EdgeMatteResult {
  const { w, h } = C;
  const n = w * h;
  const inPx = Math.max(2, Math.round(o.inPx ?? 16));
  const outPx = Math.max(1, Math.round(o.outPx ?? 4));
  const depth = insideDistance(M, w, h, inPx + 1);
  const core = new Uint8Array(n);
  for (let i = 0; i < n; i++) core[i] = depth[i] > inPx && (!o.strong || o.strong[i]) ? 1 : 0;
  // How far each pixel is from the core (1 .. EDGE_EASE_PX, 0 beyond): the edge is eased to solid as it nears it.
  const toCore = new Uint8Array(n);
  {
    let ring: Uint8Array = core;
    for (let d = 1; d <= EDGE_EASE_PX; d++) {
      const grown = dilateMask(ring, w, h, 1);
      for (let i = 0; i < n; i++) if (grown[i] && !ring[i] && !core[i] && !toCore[i]) toCore[i] = d;
      ring = grown;
    }
  }
  const outer = dilateMask(M, w, h, outPx);
  // The occluder's own colours, cell by cell, from its solid inside (where sampleFrom allows, when given).
  let sampleMask = core;
  if (o.sampleFrom) {
    sampleMask = new Uint8Array(n);
    for (let i = 0; i < n; i++) sampleMask[i] = core[i] && o.sampleFrom[i] ? 1 : 0;
  }
  const { cw, chh, samples, counts } = occluderColours(C, sampleMask);
  const fallback = gaussBlur(Float32Array.from(M), w, h, 1);
  const alpha = new Float32Array(n);
  const weight = new Float32Array(n);
  const cf = new Float32Array(n);
  const fe = new Float32Array(n);
  // Per band pixel: the occluder colour that fit, and the clean look at the shift that fit.
  const sR = new Float32Array(n);
  const sG = new Float32Array(n);
  const sB = new Float32Array(n);
  const bR = new Float32Array(n);
  const bG = new Float32Array(n);
  const bB = new Float32Array(n);
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  let bandPx = 0;
  let unmixedPx = 0;
  let softPx = 0;
  // The clean look within a pixel's shift, the one closest to the frame (the track is not exact to the pixel), and
  // how far the frame is from it there; then that distance averaged over 5 x 5 (see the ambiguity below).
  const dist = new Float32Array(n);
  const inBand = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!outer[i] || core[i] || !soft[i]) continue;
      const cr = C.r[i];
      const cg = C.g[i];
      const cb = C.b[i];
      let br = B.r[i];
      let bg = B.g[i];
      let bb = B.b[i];
      let best = (cr - br) ** 2 + (cg - bg) ** 2 + (cb - bb) ** 2;
      for (let dy = -1; dy <= 1; dy++) {
        const ys = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const j = ys * w + Math.min(w - 1, Math.max(0, x + dx));
          const d = (cr - B.r[j]) ** 2 + (cg - B.g[j]) ** 2 + (cb - B.b[j]) ** 2;
          if (d < best) {
            best = d;
            br = B.r[j];
            bg = B.g[j];
            bb = B.b[j];
          }
        }
      }
      bR[i] = br;
      bG[i] = bg;
      bB[i] = bb;
      dist[i] = Math.sqrt(best);
      inBand[i] = 1;
    }
  }
  const dSum = boxBlur(dist, w, h, 2);
  const dCount = boxBlur(inBand, w, h, 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!outer[i] || core[i]) continue;
      bandPx++;
      const cr = C.r[i];
      const cg = C.g[i];
      const cb = C.b[i];
      r[i] = cr;
      g[i] = cg;
      b[i] = cb;
      if (!soft[i]) {
        alpha[i] = M[i] ? 1 : 0;
        continue;
      }
      const br = bR[i];
      const bg = bG[i];
      const bb = bB[i];
      const best = dist[i] * dist[i];
      const dr = cr - br;
      const dg = cg - bg;
      const db = cb - bb;
      // The occluder's colour that explains C best: the smallest miss from the line B -> F, as a share of |F - B|.
      // Inside the detected matte a see-through answer pays a little: a light strand over a light panel is also a
      // darker strand half see-through, and the solid answer is the likelier one.
      let fit = -1;
      let fitMiss = Infinity;
      let fitScore = Infinity;
      let fitE = 0;
      // The nearest of the occluder's colours to the pixel itself (see the ambiguity below).
      let nearF = Infinity;
      const lambda = M[i] ? EDGE_SOLID_BIAS : 0;
      const ccx = (x / EDGE_CELL) | 0;
      const ccy = (y / EDGE_CELL) | 0;
      for (let qy = Math.max(0, ccy - EDGE_REACH); qy <= Math.min(chh - 1, ccy + EDGE_REACH); qy++) {
        for (let qx = Math.max(0, ccx - EDGE_REACH); qx <= Math.min(cw - 1, ccx + EDGE_REACH); qx++) {
          const c = qy * cw + qx;
          for (let s = 0; s < counts[c]; s++) {
            const er = samples[c * 9 + s * 3] - br;
            const eg = samples[c * 9 + s * 3 + 1] - bg;
            const eb = samples[c * 9 + s * 3 + 2] - bb;
            const nf = (samples[c * 9 + s * 3] - cr) ** 2 + (samples[c * 9 + s * 3 + 1] - cg) ** 2 + (samples[c * 9 + s * 3 + 2] - cb) ** 2;
            if (nf < nearF) nearF = nf;
            const ee = er * er + eg * eg + eb * eb;
            if (ee < 1e-6) continue;
            const a = Math.min(1, Math.max(0, (dr * er + dg * eg + db * eb) / ee));
            const miss = Math.sqrt((dr - a * er) ** 2 + (dg - a * eg) ** 2 + (db - a * eb) ** 2) / Math.sqrt(ee);
            const score = miss + lambda * (1 - a);
            if (score < fitScore) {
              fitScore = score;
              fitMiss = miss;
              fit = a;
              fitE = Math.sqrt(ee);
              sR[i] = samples[c * 9 + s * 3];
              sG[i] = samples[c * 9 + s * 3 + 1];
              sB[i] = samples[c * 9 + s * 3 + 2];
            }
          }
        }
      }
      let conf = 0;
      if (fit >= 0) conf = Math.min(1, Math.max(0, (fitE - EDGE_CONF_LO) / (EDGE_CONF_HI - EDGE_CONF_LO))) * (fitMiss <= EDGE_MAX_MISS ? 1 : 0);
      // A pixel like both the surface behind it and one of the occluder's own colours (blonde hair over a tan boat)
      // is either: colour cannot say, and the detected matte (which saw the hair's texture) holds. Only like the
      // surface and like nothing of the occluder (a red fringe of the old panel) is it the surface.
      const near = (d2: number) => {
        const t = Math.min(1, Math.sqrt(d2) / EDGE_AMBIG);
        return 1 - t * t * (3 - 2 * t);
      };
      // Only 2 px or more inside the detected matte: its outermost pixels are its least sure part (a light rim of
      // a picture read as blonde hair stood as white flecks round a head).
      // A whole neighbourhood that matches the surface, its texture with it, is the surface (a tan boat's rim taken
      // into the matte beside blonde hair stood as solid chunks of boat); only a pixel that matches while its
      // neighbours do not (strands of several shades over the boat) is the coincidence the detected matte decides.
      const patch = dCount[i] > 1e-6 ? dSum[i] / dCount[i] : 0;
      if (M[i] && depth[i] >= EDGE_AMBIG_DEPTH && patch > EDGE_AMBIG_PATCH) conf *= 1 - near(best) * near(nearF);
      let a: number;
      if (M[i]) {
        a = conf * fit + (1 - conf) * fallback[i];
        // Eased to solid as it nears the core, where it is the occluder at all (the surface next to the core stays
        // clear: a weak stretch of it beside a head had come out as a light rim).
        const t = toCore[i] && a >= EDGE_EASE_MIN ? (EDGE_EASE_PX + 1 - toCore[i]) / EDGE_EASE_PX : 0;
        if (t > 0) {
          const e = Math.min(1, t);
          a += (1 - a) * e * e * (3 - 2 * e);
        }
      } else {
        a = conf * Math.max(0, (fit - EDGE_NOISE) / (1 - EDGE_NOISE));
      }
      if (conf > 0.5) unmixedPx++;
      alpha[i] = a;
      cf[i] = conf;
      fe[i] = fitE;
      // How much this estimate counts in the smoothing: against a contrasting surface (hair over navy print) far
      // more than against a like one (blonde over white, where any answer fits).
      weight[i] = conf * Math.max(fitE * fitE, 1e-3) + (1 - conf) * EDGE_HOLD_WEIGHT;
    }
  }
  // Smoothing, each estimate weighted by how much it can be trusted: one sample per pixel left grain, and in a veil
  // of hair over print the answers against white (where any answer fits) took the letters' shapes. Not along the
  // frame's own edges: those are the letters showing through. The core counts as solid and the outside as clear,
  // so the edge meets both without a step; outside the surface the detected matte stands.
  const wa = new Float32Array(n);
  const ww = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const wt = core[i] || !outer[i] ? 0.05 : weight[i];
    ww[i] = wt;
    wa[i] = wt * (core[i] ? 1 : alpha[i]);
  }
  const sa = gaussBlur(wa, w, h, EDGE_SMOOTH_PX);
  const sw2 = gaussBlur(ww, w, h, EDGE_SMOOTH_PX);
  // The same over a wider reach: the haze that a see-through edge (a veil of hair, a ragged edge over a busy
  // surface) becomes where single pixels cannot be read.
  const sa3 = gaussBlur(wa, w, h, EDGE_HAZE_PX);
  const sw3 = gaussBlur(ww, w, h, EDGE_HAZE_PX);
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  const fine = new Float32Array(n);
  const haze = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (core[i] || !outer[i] || !soft[i]) continue;
    fine[i] = sw2[i] > 1e-6 ? clamp01(sa[i] / sw2[i]) : alpha[i];
    haze[i] = sw3[i] > 1e-6 ? clamp01(sa3[i] / sw3[i]) : fine[i];
  }
  // Solid bits that hang on nothing (a light rim of a picture behind the hair read as hair, a clump in a veil) came
  // out as white flecks round a head: what reads solid but joins neither the core nor anything sizeable goes to the
  // haze.
  // Solid lines a px or two wide go to the haze too: a solid line at the edge is a print edge the track missed by a
  // pixel, not hair (a real strand that fine is part see-through).
  const solid0 = new Uint8Array(n);
  for (let i = 0; i < n; i++) solid0[i] = core[i] || (outer[i] && (soft[i] ? fine[i] >= 0.5 : alpha[i] >= 0.5)) ? 1 : 0;
  const opened = dilateMask(erodeMask(solid0, w, h, 1), w, h, 1);
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i++) solid[i] = solid0[i] && (opened[i] || core[i] || !soft[i]) ? 1 : 0;
  const lc = labelComponents(solid, w, h);
  const held = new Uint8Array(lc.areas.length);
  for (let l = 1; l < lc.areas.length; l++) if (lc.areas[l] >= EDGE_SPECK_PX) held[l] = 1;
  for (let i = 0; i < n; i++) if (core[i] && lc.labels[i]) held[lc.labels[i]] = 1;
  for (let i = 0; i < n; i++) {
    if (core[i] || !outer[i]) {
      alpha[i] = 0;
      continue;
    }
    if (!soft[i]) continue;
    let a: number;
    const l = lc.labels[i];
    if ((l && !held[l]) || (solid0[i] && !solid[i])) a = Math.min(fine[i], haze[i]);
    else if (alpha[i] > EDGE_VEIL_LO && alpha[i] < EDGE_VEIL_HI) {
      // Read as see-through: the haze, sharpening back towards solid. A pixel read as clear or solid keeps its
      // sharp value (the haze round every edge was a glow round a sweater).
      const t = clamp01((fine[i] - 0.5) / 0.4);
      a = haze[i] + (fine[i] - haze[i]) * t * t * (3 - 2 * t);
    } else a = fine[i];
    // Under the plate's noise the answer is solid or clear: 1.3% of white behind a dark sweater is no evidence of
    // see-through, and taking it out darkened the sweater along the edge into a seam with the core.
    const e = cf[i] * fe[i];
    if (o.clearUnexplained && !M[i] && e < EDGE_SNAP) a = 0;
    else if ((1 - a) * e < EDGE_SNAP) a = 1;
    else if (a * e < EDGE_SNAP && !M[i]) a = 0;
    // Where the detection is weak, its outline is ragged (light flyaway hair over a light boat picture stood as hard
    // blocks): there the last px of the detected matte are feathered. A sure edge (a sweater over white) stays sharp.
    if (o.strong && o.featherWeak !== false && M[i] && !o.strong[i] && depth[i] <= EDGE_WEAK_FEATHER_PX) {
      const t = depth[i] / (EDGE_WEAK_FEATHER_PX + 1);
      a *= t * t * (3 - 2 * t);
    }
    alpha[i] = a;
    if (a > 0.02 && a < 0.98) softPx++;
  }
  // Holes inside the silhouette are filled, as the detection fills them: a weakly detected inside read pixel by
  // pixel left see-through specks in blonde hair over a tan boat (the new picture showed through her head). What
  // reaches the detected matte's outline (2 px) stays open: that is its edge, not a hole.
  const filled = new Uint8Array(n);
  {
    const low = new Uint8Array(n);
    for (let i = 0; i < n; i++) low[i] = M[i] && !core[i] && soft[i] && alpha[i] < 0.5 ? 1 : 0;
    const lc2 = labelComponents(low, w, h);
    const open = new Uint8Array(lc2.areas.length);
    for (let i = 0; i < n; i++) if (lc2.labels[i] && depth[i] <= 2) open[lc2.labels[i]] = 1;
    for (let i = 0; i < n; i++) {
      const l = lc2.labels[i];
      if (l && !open[l]) {
        if (alpha[i] > 0.02 && alpha[i] < 0.98) softPx--;
        alpha[i] = 1;
        filled[i] = 1;
      }
    }
  }
  // The colour for that alpha. P = C - (1 - a) B is the occluder's share (premultiplied), a colour once divided by
  // a. Where a is small that division is mostly noise, and an error in a lets the surface ride along (faint letters
  // in a veil of hair); one fitted colour per pixel came out in blocks of the sample cells. So under a ~ 0.55 the
  // colour is P and a smoothed together round the pixel (the core counting as itself), unmixing per pixel only above.
  const pr = new Float32Array(n);
  const pg = new Float32Array(n);
  const pb = new Float32Array(n);
  const pa = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let a = 0;
    if (core[i]) a = 1;
    else if (outer[i]) a = alpha[i];
    if (!(a > 0)) continue;
    pa[i] = a;
    if (core[i] || !soft[i] || !(cf[i] > 0)) {
      pr[i] = C.r[i] * a;
      pg[i] = C.g[i] * a;
      pb[i] = C.b[i] * a;
    } else {
      pr[i] = Math.min(a, Math.max(0, C.r[i] - (1 - a) * bR[i]));
      pg[i] = Math.min(a, Math.max(0, C.g[i] - (1 - a) * bG[i]));
      pb[i] = Math.min(a, Math.max(0, C.b[i] - (1 - a) * bB[i]));
    }
  }
  const spr = gaussBlur(pr, w, h, EDGE_COLOUR_PX);
  const spg = gaussBlur(pg, w, h, EDGE_COLOUR_PX);
  const spb = gaussBlur(pb, w, h, EDGE_COLOUR_PX);
  const spa = gaussBlur(pa, w, h, EDGE_COLOUR_PX);
  for (let i = 0; i < n; i++) {
    if (core[i] || !outer[i] || !soft[i]) continue;
    const a = alpha[i];
    const conf = cf[i];
    if (!(conf > 0) || !(a > 1 / 255)) continue;
    let fr = sR[i];
    let fg = sG[i];
    let fb = sB[i];
    if (spa[i] > 1e-3) {
      fr = Math.min(1, spr[i] / spa[i]);
      fg = Math.min(1, spg[i] / spa[i]);
      fb = Math.min(1, spb[i] / spa[i]);
    }
    const k = Math.min(1, Math.max(0, (a - 0.55) / 0.4));
    const ke = k * k * (3 - 2 * k);
    const ur = fr + (pr[i] / a - fr) * ke;
    const ug = fg + (pg[i] / a - fg) * ke;
    const ub = fb + (pb[i] / a - fb) * ke;
    // Where nothing fit (the detected matte holds) the plate's own colour is the colour.
    r[i] = C.r[i] + (ur - C.r[i]) * conf;
    g[i] = C.g[i] + (ug - C.g[i]) * conf;
    b[i] = C.b[i] + (ub - C.b[i]) * conf;
  }
  return { core, alpha, r, g, b, bandPx, unmixedPx, softPx };
}
