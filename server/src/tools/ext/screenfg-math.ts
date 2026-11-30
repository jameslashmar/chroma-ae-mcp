/**
 * server/src/tools/ext/screenfg-math.ts
 *
 * The measuring behind ae_screen_foreground, pure and unit-tested:
 * - the key colour of a green or blue screen inside the insert's area;
 * - which pixels are surely screen and surely something in front of it;
 * - Keylight's Clip Black / Clip White from its raw matte on those pixels;
 * - the edge-wrap map AE builds (1 - alpha, Fast Box Blur x3, times alpha) and the
 *   strength of the old screen's bleed into the subject's edge, fitted on it;
 * - how fast the insert's corners move.
 *
 * Measured on the Hollywood Camera Work "Laptop" plate (AE 27.0, a green laptop
 * screen with a hand in front): Keylight's raw matte left the hand 9-14% see-through
 * (alpha 0.86-0.92 inside the skin) and 7-12% of the screen behind (alpha 0.07-0.12),
 * so both clips are needed; Key Cleaner (edge radius 10) put a half-transparent ring
 * round the fingers; Advanced Spill Suppressor moved skin with no spill on it by up to
 * +13 levels of blue. The subject's edge, 0-4 px deep, was 8-13 levels greener than
 * its middle: the old screen bleeding in, which this module measures so that the tool
 * can take it out and put the new screen in by the same amount.
 */

import type { RgbaImage } from "./png-utils.js";
import { applyH, invertH, solveModel, type Mat3, type Vec2 } from "./planar-math.js";

export type Rgb = [number, number, number];

export interface KeyColour {
  /** The screen's colour, 0..1 per channel (sRGB display values). */
  rgb: Rgb;
  /** 1: green screen, 2: blue screen. */
  dom: 1 | 2;
  /** The screen's own excess: its dominant channel over the larger of the other two, 0..1. */
  excess: number;
  /** Pixels the colour was taken from. */
  pixels: number;
  /** The share of the inside that is the key colour. */
  coverage: number;
}

/** How far the dominant channel is above the larger of the other two, 0..1. */
export function excessOf(r: number, g: number, b: number, dom: 1 | 2): number {
  return dom === 1 ? g - Math.max(r, b) : b - Math.max(r, g);
}

function quantile(sorted: Float32Array | number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = Math.min(sorted.length - 1, Math.max(0, q * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function sortedOf(values: number[]): Float32Array {
  const a = Float32Array.from(values);
  a.sort();
  return a;
}

/** A 0/1 mask from an image's alpha: 1 where alpha is at least `threshold` (0..255). */
export function maskFromAlpha(img: RgbaImage, threshold = 128): Uint8Array {
  const n = img.width * img.height;
  const m = new Uint8Array(n);
  for (let i = 0; i < n; i++) m[i] = img.data[i * 4 + 3] >= threshold ? 1 : 0;
  return m;
}

/** Alpha 0..1 of an image. */
export function alphaOf(img: RgbaImage): Float32Array {
  const n = img.width * img.height;
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = img.data[i * 4 + 3] / 255;
  return a;
}

/** Square erosion by `r` pixels (a pixel stays 1 only if every pixel within r, in x and y, is 1). Outside the image counts as 0. */
export function erode(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask.slice();
  return minMax(mask, w, h, Math.round(r), true);
}

/** Square dilation by `r` pixels. */
export function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask.slice();
  return minMax(mask, w, h, Math.round(r), false);
}

/** Separable running min (erode) or max (dilate) of a 0/1 mask, by counting the ones in a window. */
function minMax(mask: Uint8Array, w: number, h: number, r: number, isMin: boolean): Uint8Array {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let count = 0;
    const row = y * w;
    for (let x = -r; x <= r; x++) if (x >= 0 && x < w) count += mask[row + x];
    for (let x = 0; x < w; x++) {
      // Out-of-image pixels are 0: for the min they make the window fail, for the max they add nothing.
      tmp[row + x] = isMin ? (count === win ? 1 : 0) : count > 0 ? 1 : 0;
      const add = x + r + 1;
      const drop = x - r;
      if (add < w) count += mask[row + add];
      if (drop >= 0) count -= mask[row + drop];
    }
  }
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = -r; y <= r; y++) if (y >= 0 && y < h) count += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = isMin ? (count === win ? 1 : 0) : count > 0 ? 1 : 0;
      const add = y + r + 1;
      const drop = y - r;
      if (add < h) count += tmp[add * w + x];
      if (drop >= 0) count -= tmp[drop * w + x];
    }
  }
  return out;
}

/**
 * The key colour inside `inside` over one or more frames: the dominant channel the most
 * saturated inside pixels share (green or blue only), and the per-channel median of the pixels
 * that are clearly that colour (excess at least 0.6 of the 90th percentile, so shading and
 * half-covered edges do not pull it). Null when the inside is not mostly a key colour: under
 * 25% of it, or an excess under 0.1, which is a screen showing a picture, not a key.
 */
export function screenColourInside(frames: Array<{ img: RgbaImage; inside: Uint8Array }>, step = 2): KeyColour | null {
  const votes = [0, 0, 0];
  let insideCount = 0;
  for (const { img, inside } of frames) {
    const d = img.data;
    for (let y = 0; y < img.height; y += step) {
      for (let x = 0; x < img.width; x += step) {
        const i = y * img.width + x;
        if (!inside[i]) continue;
        insideCount++;
        const r = d[i * 4] / 255;
        const g = d[i * 4 + 1] / 255;
        const b = d[i * 4 + 2] / 255;
        const mx = Math.max(r, g, b);
        if (mx - Math.min(r, g, b) < 0.15) continue;
        votes[mx === g ? 1 : mx === b ? 2 : 0]++;
      }
    }
  }
  if (insideCount === 0) return null;
  const dom: 1 | 2 = votes[1] >= votes[2] ? 1 : 2;
  if (votes[0] > votes[dom]) return null;
  const ex: number[] = [];
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (const { img, inside } of frames) {
    const d = img.data;
    for (let y = 0; y < img.height; y += step) {
      for (let x = 0; x < img.width; x += step) {
        const i = y * img.width + x;
        if (!inside[i]) continue;
        const r = d[i * 4] / 255;
        const g = d[i * 4 + 1] / 255;
        const b = d[i * 4 + 2] / 255;
        const e = excessOf(r, g, b, dom);
        if (e <= 0.08) continue;
        ex.push(e);
        rs.push(r);
        gs.push(g);
        bs.push(b);
      }
    }
  }
  const coverage = ex.length / insideCount;
  if (ex.length === 0 || coverage < 0.25) return null;
  const p90 = quantile(sortedOf(ex), 0.9);
  const keepR: number[] = [];
  const keepG: number[] = [];
  const keepB: number[] = [];
  for (let k = 0; k < ex.length; k++) {
    if (ex[k] >= 0.6 * p90) {
      keepR.push(rs[k]);
      keepG.push(gs[k]);
      keepB.push(bs[k]);
    }
  }
  const rgb: Rgb = [quantile(sortedOf(keepR), 0.5), quantile(sortedOf(keepG), 0.5), quantile(sortedOf(keepB), 0.5)];
  const excess = excessOf(rgb[0], rgb[1], rgb[2], dom);
  if (!(excess >= 0.1)) return null;
  return { rgb, dom, excess, pixels: keepR.length, coverage };
}

/** Hue in degrees (0..360) and saturation (0..1, max - min over max) of an sRGB colour in 0..1. */
export function hueSat(r: number, g: number, b: number): { hue: number; sat: number; val: number } {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  let h = 0;
  if (d > 1e-6) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { hue: h, sat: mx > 1e-6 ? d / mx : 0, val: mx };
}

/** The shorter way round between two hues, degrees. */
export function hueDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

export interface Markers {
  /** The markers' colour, 0..1. */
  rgb: Rgb;
  /** Their hue, degrees, and how far round it their pixels spread (95th percentile), degrees. */
  hue: number;
  spread_deg: number;
  /** Blobs of that colour found over the frames, and their pixels. */
  blobs: number;
  px: number;
}

/** Saturation and hue distance from the key that make a pixel a marker candidate. */
const MARKER_MIN_SAT = 0.35;
const MARKER_MIN_HUE_FROM_KEY = 60;
/** Hue half-width round the markers' colour, degrees, taken as theirs. */
const MARKER_HUE_HALF = 25;

function keyHue(key: KeyColour): number {
  return hueSat(key.rgb[0], key.rgb[1], key.rgb[2]).hue;
}

/** 4-connected blobs of a mask: each blob's pixel indexes. */
function blobsOf(mask: Uint8Array, w: number, h: number): number[][] {
  const seen = new Uint8Array(mask.length);
  const out: number[][] = [];
  const stack: number[] = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || seen[i]) continue;
    const blob: number[] = [];
    stack.push(i);
    seen[i] = 1;
    while (stack.length) {
      const j = stack.pop()!;
      blob.push(j);
      const x = j % w;
      const y = (j - x) / w;
      const near = [x > 0 ? j - 1 : -1, x < w - 1 ? j + 1 : -1, y > 0 ? j - w : -1, y < h - 1 ? j + w : -1];
      for (const k of near) {
        if (k >= 0 && mask[k] && !seen[k]) {
          seen[k] = 1;
          stack.push(k);
        }
      }
    }
    out.push(blob);
  }
  return out;
}

/** A marker blob's ring: px from its edge (Chebyshev), past a thin rim of its own. */
const RING_FROM = 3;
const RING_TO = 5;
/** Share of the ring that must be the screen (excess at least half the screen's own). */
const RING_SCREEN_SHARE = 0.75;

/**
 * Whether a blob sits on the screen with the key all round it: of the pixels RING_FROM to RING_TO px from it,
 * at least RING_SCREEN_SHARE are the screen. Fingertips over a board's edge, a face just below it, are small
 * skin-coloured blobs too, but with the background or the rest of the hand on one side (HCW's green cloud: they
 * voted as markers, and keying their colour out would have made the hands see-through).
 */
function enclosedByScreen(blob: number[], img: RgbaImage, key: KeyColour, near: Int32Array, ringSeen: Int32Array, id: number, inside?: Uint8Array, share = RING_SCREEN_SHARE): boolean {
  const { width: w, height: h, data: d } = img;
  for (const j of blob) {
    const x = j % w;
    const y = (j - x) / w;
    for (let dy = -RING_FROM + 1; dy <= RING_FROM - 1; dy++) {
      for (let dx = -RING_FROM + 1; dx <= RING_FROM - 1; dx++) {
        const X = x + dx;
        const Y = y + dy;
        if (X >= 0 && Y >= 0 && X < w && Y < h) near[Y * w + X] = id;
      }
    }
  }
  let ring = 0;
  let screen = 0;
  for (const j of blob) {
    const x = j % w;
    const y = (j - x) / w;
    for (let dy = -RING_TO; dy <= RING_TO; dy++) {
      for (let dx = -RING_TO; dx <= RING_TO; dx++) {
        const X = x + dx;
        const Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) {
          if (!inside) ring++;
          continue;
        }
        const k = Y * w + X;
        if (near[k] === id || ringSeen[k] === id) continue;
        // With the area given, what lies outside it (a screen's bezel next to a corner marker) is not judged.
        if (inside && !inside[k]) continue;
        ringSeen[k] = id;
        ring++;
        // By colour alone: the measuring area stops short of the screen's edge, a marker near it still has the screen round it.
        if (excessOf(d[k * 4] / 255, d[k * 4 + 1] / 255, d[k * 4 + 2] / 255, key.dom) >= 0.5 * key.excess) screen++;
      }
    }
  }
  return ring > 0 && screen >= share * ring;
}

/**
 * Tracking markers on the screen (tape, dots, crosses of one colour): inside the area, small blobs of one
 * saturated colour that is not the key's, with the screen all round them. The saturated non-key pixels are
 * split into blobs; only blobs between 12 px and 3% of the inside that the screen encloses (enclosedByScreen:
 * fingertips over its edge are not) vote, by hue in 10-degree bins (a hand is one large blob and does not
 * vote). The winning hue needs at least two such blobs on one frame, and most of that hue's pixels in them
 * (one large patch of it is a shirt or a prop, not markers). Null when there are none. Markers that are not a
 * colour (black or white tape) are not looked for.
 */
export function findMarkers(frames: Array<{ img: RgbaImage; inside: Uint8Array }>, key: KeyColour): Markers | null {
  const kh = keyHue(key);
  const perFrame: Array<{ img: RgbaImage; hue: Float32Array; cand: Uint8Array; small: number[][] }> = [];
  const bins = new Array<number>(36).fill(0);
  for (const { img, inside } of frames) {
    const { width: w, height: h, data: d } = img;
    const hue = new Float32Array(w * h);
    const cand = new Uint8Array(w * h);
    let area = 0;
    for (let i = 0; i < w * h; i++) {
      if (!inside[i]) continue;
      area++;
      const c = hueSat(d[i * 4] / 255, d[i * 4 + 1] / 255, d[i * 4 + 2] / 255);
      hue[i] = c.hue;
      if (c.sat >= MARKER_MIN_SAT && c.val >= 0.15 && hueDist(c.hue, kh) >= MARKER_MIN_HUE_FROM_KEY) cand[i] = 1;
    }
    const near = new Int32Array(w * h);
    const ringSeen = new Int32Array(w * h);
    let id = 0;
    const small = blobsOf(cand, w, h).filter((b) => b.length >= 12 && b.length <= 0.03 * area && enclosedByScreen(b, img, key, near, ringSeen, ++id));
    for (const b of small) for (const j of b) bins[Math.floor(hue[j] / 10) % 36]++;
    perFrame.push({ img, hue, cand, small });
  }
  let mode = 0;
  for (let b = 1; b < 36; b++) if (bins[b] > bins[mode]) mode = b;
  if (bins[mode] === 0) return null;
  const centre = mode * 10 + 5;
  let blobs = 0;
  let kept = 0;
  let all = 0;
  let multi = false;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const hs: number[] = [];
  for (const f of perFrame) {
    const d = f.img.data;
    for (let i = 0; i < f.cand.length; i++) if (f.cand[i] && hueDist(f.hue[i], centre) <= MARKER_HUE_HALF) all++;
    let inFrame = 0;
    for (const blob of f.small) {
      const own = blob.filter((j) => hueDist(f.hue[j], centre) <= MARKER_HUE_HALF);
      if (own.length < 0.6 * blob.length) continue;
      inFrame++;
      kept += own.length;
      for (const j of own) {
        rs.push(d[j * 4] / 255);
        gs.push(d[j * 4 + 1] / 255);
        bs.push(d[j * 4 + 2] / 255);
        hs.push(f.hue[j]);
      }
    }
    blobs += inFrame;
    if (inFrame >= 2) multi = true;
  }
  if (!multi || kept < 0.7 * all) return null;
  const med = (v: number[]) => quantile(sortedOf(v), 0.5);
  const rgb: Rgb = [med(rs), med(gs), med(bs)];
  const hue = hueSat(rgb[0], rgb[1], rgb[2]).hue;
  const spread = quantile(sortedOf(hs.map((x) => hueDist(x, hue))), 0.95);
  return { rgb, hue: round2(hue), spread_deg: round2(spread), blobs, px: kept };
}

// ---------- plain (black-and-white) markers ----------

/** A plain marker's pixel: under this saturation (black, grey or white tape, a printed black-and-white checker). */
const PLAIN_MAX_SAT = 0.22;
/** A plain marker's blob is at most this share of the area (a TV's checkers are about 2% of its screen). */
const PLAIN_MAX_AREA_SHARE = 0.06;
/** A frame contradicts a marker when at least this share of its disk shows the clean screen there. */
const PLAIN_CLEAN_SHARE = 0.7;
/** With three markers or more, one smaller than this share of their median size is not one (a silver earring). */
const PLAIN_MIN_SIZE_SHARE = 0.5;
/** How far (degrees) from the screen's hue a saturated pixel may be and still be a marker's rim on the screen. */
const PLAIN_HUE_SLACK = 45;
/** How far apart a plain marker's own pieces may be and still make one blob (px). */
const PLAIN_JOIN_PX = 3;
/** A plain marker's ring (inside the area) is at least this share the screen (lower let a silver earring through on the TV plate). */
const PLAIN_RING_SHARE = 0.75;
/** Dark pixels have a high HSV saturation from little colour: a near-black with less than this spread (0..1) is plain too. */
const PLAIN_MAX_CHROMA = 0.12;
/** The tinted-black look keeps this far (px) inside the area: a screen's bezel is near-black. */
const PLAIN_EDGE_PX = 3;
/** A checker's dark and light parts are each at least this share of its plain pixels. */
const PLAIN_TWO_TONE_SHARE = 0.15;
/** A black cross's pixels are at least this share dark. */
const PLAIN_ALL_DARK_SHARE = 0.8;

/** A marker's tones: a dark and a light part, each at least PLAIN_TWO_TONE_SHARE of its plain pixels (a checker), or dark nearly all through (a black cross). */
function markerTone(blob: number[], cand: Uint8Array, d: Uint8Array | Uint8ClampedArray): "checker" | "dark" | null {
  let n = 0;
  let dark = 0;
  let light = 0;
  for (const j of blob) {
    if (!cand[j]) continue;
    n++;
    const v = Math.max(d[j * 4], d[j * 4 + 1], d[j * 4 + 2]) / 255;
    if (v < 0.3) dark++;
    else if (v > 0.6) light++;
  }
  // A checker (dark and light), or a cross or dot printed in black (dark nearly all through, tinted by the screen's glow).
  if (n === 0) return null;
  if (dark >= PLAIN_TWO_TONE_SHARE * n && light >= PLAIN_TWO_TONE_SHARE * n) return "checker";
  return dark >= PLAIN_ALL_DARK_SHARE * n ? "dark" : null;
}

/** Black, white or grey: low saturation, or a dark pixel whose channels differ little (a checker's maroon-black). */
function isPlain(r: number, g: number, b: number): boolean {
  return hueSat(r, g, b).sat < PLAIN_MAX_SAT || Math.max(r, g, b) - Math.min(r, g, b) < PLAIN_MAX_CHROMA;
}
/** The canonical patch a plain marker's clean look is kept in (px a side), and its reach round the marker (radii). */
const PLAIN_PATCH = 128;
const PLAIN_PATCH_REACH = 1.6;
/** The disk the hold-out covers round a marker (radii: its antialiased rim), and how close (0..255, the largest channel) a pixel must be to the clean look there. */
const PLAIN_DISK = 1.3;
const PLAIN_MATCH = 42;
/** Where in the clean look a pixel is also compared (patch px, about 1.4 frame px each on the HD TV): up to 1.5 either way. */
const PLAIN_SLACK = [-1.5, -0.75, 0, 0.75, 1.5];

/** The insert's pin quad (UL, UR, LL, LR in frame px) as the map from the screen's unit square (u, v in 0..1). */
export function unitToQuad(quad: Vec2[]): Mat3 | null {
  if (quad.length !== 4) return null;
  const sol = solveModel(
    "perspective",
    [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ],
    quad,
  );
  return sol ? sol.H : null;
}

export interface PlainMarker {
  /** Centre and radius in the screen's own unit square (u, v across the insert's pin quad). */
  u: number;
  v: number;
  r: number;
  /** Measured frames it was seen on with the screen all round it. */
  seen: number;
  /** Its clean look: PLAIN_PATCH x PLAIN_PATCH RGB (0..255) over u, v +- PLAIN_PATCH_REACH r, the median over those frames. */
  patch: Uint8Array;
}

/**
 * Tracking markers that are no colour (black or white tape, printed black-and-white checkers): Change To Color cannot
 * turn them to the key colour (black hair and a white shirt are the same "colour"). On each measured frame, the
 * achromatic blobs inside the area (joined across a pixel, so a checker's black and white quarters make one) that are
 * marker-sized and have the screen all round them (enclosedByScreen); their centres carried into the screen's unit
 * square by the frame's pin quad (`toFrame`: unit square to frame px), and gathered over the frames. A marker seen on
 * one frame of three or more is dropped (a button, a fleck). Each marker's clean look is the median of its patch over
 * the frames it was seen whole on.
 */
export function findPlainMarkers(frames: Array<{ img: RgbaImage; inside: Uint8Array; toFrame: Mat3 }>, key: KeyColour): PlainMarker[] {
  type Seen = { u: number; v: number; r: number; frames: number[] };
  const found: Seen[] = [];
  frames.forEach(({ img, inside, toFrame }, fi) => {
    const { width: w, height: h, data: d } = img;
    const toUnit = invertH(toFrame);
    if (!toUnit) return;
    // Two looks: grey pixels by saturation (a checker whose black is neutral, a cross), and grey or near-black
    // pixels (a checker whose black has a tint), kept off the area's edge (a screen's bezel is near-black too)
    // and taken only where a blob is two-tone, dark and light, as a checker is (hair is dark only).
    let area = 0;
    for (let i = 0; i < w * h; i++) if (inside[i]) area++;
    const away = erode(inside, w, h, PLAIN_EDGE_PX);
    const bySat = new Uint8Array(w * h);
    const byDark = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      if (!inside[i]) continue;
      const r = d[i * 4] / 255;
      const g = d[i * 4 + 1] / 255;
      const b = d[i * 4 + 2] / 255;
      if (excessOf(r, g, b, key.dom) >= 0.3 * key.excess) continue;
      if (hueSat(r, g, b).sat < PLAIN_MAX_SAT) bySat[i] = 1;
      if (away[i] && isPlain(r, g, b)) byDark[i] = 1;
    }
    const near = new Int32Array(w * h);
    const ringSeen = new Int32Array(w * h);
    let id = 0;
    for (const [cand, twoTone] of [
      [bySat, false],
      [byDark, true],
    ] as Array<[Uint8Array, boolean]>) {
      // A checker's quarters can meet only at a point (and a cross's arms thin out): joined across a few px, so one
      // marker is one blob and its own other half is not taken for something round it.
      const joined = dilate(cand, w, h, PLAIN_JOIN_PX);
      for (let i = 0; i < w * h; i++) if (!inside[i]) joined[i] = 0;
      for (const blob of blobsOf(joined, w, h)) {
        if (blob.length < 12 || blob.length > PLAIN_MAX_AREA_SHARE * area) continue;
        const tone = twoTone ? markerTone(blob, cand, d) : "plain";
        if (!tone) continue;
        if (!enclosedByScreen(blob, img, key, near, ringSeen, ++id, inside, PLAIN_RING_SHARE)) continue;
        // Centre and size from the marker's own pixels, not the joined blob (the join grows it by PLAIN_JOIN_PX all
        // round). The size is how far its pixels reach (a checker whose black did not count is still its full size).
        let sx = 0;
        let sy = 0;
        let n = 0;
        for (const j of blob) {
          if (!cand[j]) continue;
          sx += j % w;
          sy += Math.floor(j / w);
          n++;
        }
        if (n < 12) continue;
        const cx = sx / n + 0.5;
        const cy = sy / n + 0.5;
        const reach: number[] = [];
        for (const j of blob) if (cand[j]) reach.push(Math.hypot((j % w) + 0.5 - cx, Math.floor(j / w) + 0.5 - cy));
        reach.sort((p, q) => p - q);
        // Capped so a thin run of grey joined to one side (a bezel strip) does not make it huge: a disc or checker at
        // twice the radius of a disc of its pixels; a black cross, whose thin arms reach far for their pixels, at 2.2
        // times its median reach (half its arm).
        const p95 = reach[Math.min(reach.length - 1, Math.floor(0.95 * reach.length))];
        const cap = tone === "dark" ? 2.2 * reach[reach.length >> 1] + 0.5 : 2 * Math.sqrt(n / Math.PI);
        const rPx = Math.min(p95 * 1.05 + 0.5, cap);
        const c = applyH(toUnit, [cx, cy]);
        const ex = applyH(toUnit, [cx + rPx, cy]);
        const ey = applyH(toUnit, [cx, cy + rPx]);
        if (!c || !ex || !ey) continue;
        const r = Math.max(Math.hypot(ex[0] - c[0], ex[1] - c[1]), Math.hypot(ey[0] - c[0], ey[1] - c[1]));
        const same = found.find((m) => Math.hypot(m.u - c[0], m.v - c[1]) < Math.max(m.r, r));
        if (same) {
          const k = same.frames.length;
          same.u = (same.u * k + c[0]) / (k + 1);
          same.v = (same.v * k + c[1]) / (k + 1);
          same.r = Math.max(same.r, r);
          if (!same.frames.includes(fi)) same.frames.push(fi);
        } else found.push({ u: c[0], v: c[1], r, frames: [fi] });
      }
    }
  });
  const minSeen = frames.length >= 3 ? 2 : 1;
  // Markers on one screen are printed the same size: one far smaller than the rest is something else.
  const sizes = found.filter((m) => m.frames.length >= minSeen).map((m) => m.r).sort((p, q) => p - q);
  const typical = sizes.length >= 3 ? sizes[sizes.length >> 1] : 0;
  // A marker is fixed on the screen: on a frame where it was not found, something stands in front of its place. A
  // glint that passed for one (a silver earring in hair on the TV plate) leaves the clean screen there on other frames.
  const contradicted = (m: Seen): boolean =>
    frames.some(({ img, toFrame }, fi) => {
      if (m.frames.includes(fi)) return false;
      const { width: w, height: h, data: d } = img;
      let n = 0;
      let screen = 0;
      for (const rr of [0, 0.25, 0.5, 0.7]) {
        for (let k = 0; k < (rr === 0 ? 1 : 8); k++) {
          const a = (2 * Math.PI * k) / 8;
          const p = applyH(toFrame, [m.u + rr * m.r * Math.cos(a), m.v + rr * m.r * Math.sin(a)]);
          if (!p) continue;
          const x = Math.floor(p[0]);
          const y = Math.floor(p[1]);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const i = y * w + x;
          n++;
          if (excessOf(d[i * 4] / 255, d[i * 4 + 1] / 255, d[i * 4 + 2] / 255, key.dom) >= 0.5 * key.excess) screen++;
        }
      }
      return n >= 12 && screen >= PLAIN_CLEAN_SHARE * n;
    });
  return found
    .filter((m) => m.frames.length >= minSeen && m.r >= PLAIN_MIN_SIZE_SHARE * typical && !contradicted(m))
    .map((m) => {
      const n = PLAIN_PATCH * PLAIN_PATCH;
      const stacks: number[][] = Array.from({ length: n * 3 }, () => []);
      for (const fi of m.frames) {
        const { img, toFrame } = frames[fi];
        for (let py = 0; py < PLAIN_PATCH; py++) {
          for (let px = 0; px < PLAIN_PATCH; px++) {
            const p = applyH(toFrame, patchToUnit(m, px, py));
            if (!p) continue;
            const rgb = sampleRgb(img, p[0] - 0.5, p[1] - 0.5);
            if (!rgb) continue;
            for (let c = 0; c < 3; c++) stacks[(py * PLAIN_PATCH + px) * 3 + c].push(rgb[c]);
          }
        }
      }
      const patch = new Uint8Array(n * 3);
      for (let k = 0; k < n * 3; k++) {
        const v = stacks[k].sort((a, b) => a - b);
        patch[k] = v.length ? Math.round(v[v.length >> 1]) : 0;
      }
      return { u: m.u, v: m.v, r: m.r, seen: m.frames.length, patch };
    });
}

/** A patch pixel's place in the screen's unit square. */
function patchToUnit(m: { u: number; v: number; r: number }, px: number, py: number): Vec2 {
  const span = 2 * PLAIN_PATCH_REACH * m.r;
  return [m.u - PLAIN_PATCH_REACH * m.r + ((px + 0.5) / PLAIN_PATCH) * span, m.v - PLAIN_PATCH_REACH * m.r + ((py + 0.5) / PLAIN_PATCH) * span];
}

/** Bilinear RGB (0..255) of an image at pixel-index coordinates; null outside. */
function sampleRgb(img: RgbaImage, x: number, y: number): [number, number, number] | null {
  const { width: w, height: h, data: d } = img;
  if (!(x >= 0 && y >= 0 && x <= w - 1 && y <= h - 1)) return null;
  const x0 = Math.min(w - 2, Math.floor(x));
  const y0 = Math.min(h - 2, Math.floor(y));
  const fx = x - x0;
  const fy = y - y0;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const a = d[(y0 * w + x0) * 4 + c];
    const b = d[(y0 * w + x0 + 1) * 4 + c];
    const e = d[((y0 + 1) * w + x0) * 4 + c];
    const f = d[((y0 + 1) * w + x0 + 1) * 4 + c];
    out[c] = (a * (1 - fx) + b * fx) * (1 - fy) + (e * (1 - fx) + f * fx) * fy;
  }
  return out;
}

/**
 * The plain markers' hold-out on one frame (0/255 per pixel): inside each marker's disk (PLAIN_DISK radii round it,
 * carried by the frame's pin quad), the pixels that match its clean look (within PLAIN_MATCH on every channel). What
 * stands in front of a marker (a face, a hand, black hair over a white quarter) does not match and is kept, and so is
 * the pixel next to it, so its edge is not eaten. Cut out of the key (Silhouette Alpha in the KEY comp), the markers
 * key out with the screen.
 */
export function plainMarkerHoldout(img: RgbaImage, toFrame: Mat3, markers: PlainMarker[], key: KeyColour): { alpha: Uint8Array; px: number; kept: number } {
  const { width: w, height: h, data: d } = img;
  const alpha = new Uint8Array(w * h);
  const front = new Uint8Array(w * h);
  const toUnit = invertH(toFrame);
  let kept = 0;
  if (!toUnit) return { alpha, px: 0, kept };
  const keyHue = hueSat(key.rgb[0], key.rgb[1], key.rgb[2]).hue;
  for (const m of markers) {
    const span = 2 * PLAIN_PATCH_REACH * m.r;
    const corners = [
      [m.u - PLAIN_DISK * m.r, m.v - PLAIN_DISK * m.r],
      [m.u + PLAIN_DISK * m.r, m.v - PLAIN_DISK * m.r],
      [m.u - PLAIN_DISK * m.r, m.v + PLAIN_DISK * m.r],
      [m.u + PLAIN_DISK * m.r, m.v + PLAIN_DISK * m.r],
    ].map((p) => applyH(toFrame, p as Vec2));
    if (corners.some((p) => p === null)) continue;
    const xs = corners.map((p) => p![0]);
    const ys = corners.map((p) => p![1]);
    const x0 = Math.max(0, Math.floor(Math.min(...xs)) - 1);
    const x1 = Math.min(w - 1, Math.ceil(Math.max(...xs)) + 1);
    const y0 = Math.max(0, Math.floor(Math.min(...ys)) - 1);
    const y1 = Math.min(h - 1, Math.ceil(Math.max(...ys)) + 1);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const q = applyH(toUnit, [x + 0.5, y + 0.5]);
        if (!q) continue;
        if (Math.hypot(q[0] - m.u, q[1] - m.v) > PLAIN_DISK * m.r) continue;
        const pu = ((q[0] - (m.u - PLAIN_PATCH_REACH * m.r)) / span) * PLAIN_PATCH - 0.5;
        const pv = ((q[1] - (m.v - PLAIN_PATCH_REACH * m.r)) / span) * PLAIN_PATCH - 0.5;
        const i = y * w + x;
        // The clean look is a median of frames whose pins are off by a fraction of a pixel: an edge inside the marker
        // (its outline, the line between its quarters) is matched against the clean look a little either way.
        let best = Infinity;
        for (const ou of PLAIN_SLACK) {
          for (const ov of PLAIN_SLACK) {
            const su = pu + ou;
            const sv = pv + ov;
            const pu0 = Math.min(PLAIN_PATCH - 2, Math.max(0, Math.floor(su)));
            const pv0 = Math.min(PLAIN_PATCH - 2, Math.max(0, Math.floor(sv)));
            const fx = Math.min(1, Math.max(0, su - pu0));
            const fy = Math.min(1, Math.max(0, sv - pv0));
            let worst = 0;
            for (let c = 0; c < 3; c++) {
              const at = (a: number, b: number) => m.patch[((pv0 + b) * PLAIN_PATCH + pu0 + a) * 3 + c];
              const ref = (at(0, 0) * (1 - fx) + at(1, 0) * fx) * (1 - fy) + (at(0, 1) * (1 - fx) + at(1, 1) * fx) * fy;
              worst = Math.max(worst, Math.abs(d[i * 4 + c] - ref));
            }
            best = Math.min(best, worst);
          }
        }
        const r = d[i * 4] / 255;
        const g = d[i * 4 + 1] / 255;
        const b = d[i * 4 + 2] / 255;
        const screenish = excessOf(r, g, b, key.dom) >= 0.5 * key.excess;
        // A colour of its own (a jacket, skin: saturated, its hue away from the screen's) always stays, even when it
        // comes close to a clean look taken partly over it (a shoulder beside a marker on some frames). Grey, black,
        // white and the marker's rim, a mix of them and the screen, go.
        const hs = hueSat(r, g, b);
        const ownColour = !isPlain(r, g, b) && hs.sat >= 0.25 && hueDist(hs.hue, keyHue) > PLAIN_HUE_SLACK;
        if (best <= PLAIN_MATCH && !ownColour) alpha[i] = 255;
        else if (!screenish) front[i] = 1;
      }
    }
  }
  // What stands in front keeps its own edge: no hold-out within a pixel of it.
  const guard = dilate(front, w, h, 1);
  let px = 0;
  for (let i = 0; i < w * h; i++) {
    if (alpha[i] && guard[i]) {
      alpha[i] = 0;
      kept++;
    }
    if (alpha[i]) px++;
  }
  return { alpha, px, kept };
}

/** 1 where a pixel is the markers' colour (within their spread and 8 degrees, saturated), else 0. */
export function markerMask(img: RgbaImage, inside: Uint8Array, mk: Markers): Uint8Array {
  const n = img.width * img.height;
  const m = new Uint8Array(n);
  const d = img.data;
  for (let i = 0; i < n; i++) {
    if (!inside[i]) continue;
    const c = hueSat(d[i * 4] / 255, d[i * 4 + 1] / 255, d[i * 4 + 2] / 255);
    if (c.sat >= 0.25 && hueDist(c.hue, mk.hue) <= mk.spread_deg + 8) m[i] = 1;
  }
  return m;
}

/**
 * Sure screen and sure foreground inside the area, from the plate alone (so the clips are
 * judged against something Keylight did not make): screen where the excess is at least 0.6
 * of the screen's own, foreground where it is at most 0.15 of it (skin, sleeves, a pen; a
 * shadow on the screen sits between and is neither). Both eroded, so no edge pixel counts.
 */
export function classify(img: RgbaImage, inside: Uint8Array, key: KeyColour, erodePx = 3, markers: Markers | null = null): { screen: Uint8Array; fg: Uint8Array } {
  const n = img.width * img.height;
  const s = new Uint8Array(n);
  const f = new Uint8Array(n);
  const d = img.data;
  // Markers are on the screen, not in front of it: after their colour is changed to the key's they key out with it,
  // so they (and a few px round them) count as neither.
  const mk = markers ? dilate(markerMask(img, inside, markers), img.width, img.height, 2) : null;
  for (let i = 0; i < n; i++) {
    if (!inside[i] || (mk && mk[i])) continue;
    const e = excessOf(d[i * 4] / 255, d[i * 4 + 1] / 255, d[i * 4 + 2] / 255, key.dom);
    if (e >= 0.6 * key.excess) s[i] = 1;
    else if (e <= 0.15 * key.excess) f[i] = 1;
  }
  return { screen: erode(s, img.width, img.height, Math.max(1, erodePx - 1)), fg: erode(f, img.width, img.height, erodePx) };
}

export interface ClipPlan {
  /** Keylight Clip Black, 0..100. */
  black: number;
  /** Keylight Clip White, 0..100, or null when too little foreground was seen to judge it. */
  white: number | null;
  screen_px: number;
  fg_px: number;
  /** 99.5th percentile of the raw matte on sure screen (what the old screen still shows). */
  screen_alpha_p995: number | null;
  /** 0.5th percentile of the raw matte on sure foreground (how see-through the subject is). */
  fg_alpha_p005: number | null;
}

/** The fewest sure-foreground pixels Clip White is judged on. */
export const MIN_FG_PX = 300;

/**
 * Clip Black just above what is left of the screen (99.5th percentile of the raw matte there,
 * plus 2), at most 50; Clip White just under the most see-through sure foreground (0.5th
 * percentile, less 2), at least Clip Black + 20. Alpha is 0..1.
 */
export function clipsFrom(samples: Array<{ alpha: Float32Array; screen: Uint8Array; fg: Uint8Array }>): ClipPlan {
  const sv: number[] = [];
  const fv: number[] = [];
  for (const s of samples) {
    for (let i = 0; i < s.alpha.length; i++) {
      if (s.screen[i]) sv.push(s.alpha[i]);
      else if (s.fg[i]) fv.push(s.alpha[i]);
    }
  }
  const sp = sv.length ? quantile(sortedOf(sv), 0.995) : null;
  const fp = fv.length ? quantile(sortedOf(fv), 0.005) : null;
  const black = sp === null ? 0 : clamp(round1(sp * 100 + 2), 0, 50);
  const white = fp === null || fv.length < MIN_FG_PX ? null : clamp(round1(fp * 100 - 2), Math.min(100, black + 20), 100);
  return { black, white, screen_px: sv.length, fg_px: fv.length, screen_alpha_p995: sp === null ? null : round4(sp), fg_alpha_p005: fp === null ? null : round4(fp) };
}

/** Keylight's clipped matte from its raw one: (a - black) / (white - black), in 0..1; black and white 0..100. */
export function clipAlpha(raw: Float32Array, black: number, white: number): Float32Array {
  const lo = black / 100;
  const span = Math.max(1e-3, white / 100 - lo);
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = clamp((raw[i] - lo) / span, 0, 1);
  return out;
}

/** One box pass of width 2r+1 along rows then columns, edge pixels repeated (Fast Box Blur's Repeat Edge Pixels). */
function boxPass(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += src[row + clamp(k, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / win;
      sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += tmp[clamp(k, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / win;
      sum += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

/** Fast Box Blur with Iterations 3, as AE's (radius r, box width 2r+1 per pass). */
export function boxBlur3(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const rr = Math.max(0, Math.round(r));
  if (rr === 0) return src.slice();
  return boxPass(boxPass(boxPass(src, w, h, rr), w, h, rr), w, h, rr);
}

/** The wrap map the tool builds in AE: blur(1 - alpha) times alpha, so it lives just inside the subject's edge. */
export function wrapMapOf(alpha: Float32Array, w: number, h: number, r: number): Float32Array {
  const inv = new Float32Array(alpha.length);
  for (let i = 0; i < alpha.length; i++) inv[i] = 1 - alpha[i];
  const b = boxBlur3(inv, w, h, r);
  for (let i = 0; i < b.length; i++) b[i] *= alpha[i];
  return b;
}

/** Sum of `v` where `m` is set, and the count, over a square window of radius r, by integral images. */
function windowMean(v: Float32Array, m: Uint8Array, w: number, h: number, r: number): { mean: Float32Array; count: Float32Array } {
  const W = w + 1;
  const sv = new Float64Array(W * (h + 1));
  const sc = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let rv = 0;
    let rc = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (m[i]) {
        rv += v[i];
        rc += 1;
      }
      sv[(y + 1) * W + x + 1] = sv[y * W + x + 1] + rv;
      sc[(y + 1) * W + x + 1] = sc[y * W + x + 1] + rc;
    }
  }
  const mean = new Float32Array(w * h);
  const count = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w, x + r + 1);
      const c = sc[y1 * W + x1] - sc[y0 * W + x1] - sc[y1 * W + x0] + sc[y0 * W + x0];
      const s = sv[y1 * W + x1] - sv[y0 * W + x1] - sv[y1 * W + x0] + sv[y0 * W + x0];
      count[y * w + x] = c;
      mean[y * w + x] = c > 0 ? s / c : 0;
    }
  }
  return { mean, count };
}

export interface WrapFit {
  /** Opacity of the two wrap layers, 0..1: how much of the old screen is in the subject's edge, per unit of map. */
  strength: number;
  /** The wrap map's Fast Box Blur radius (px of the rendered frames). */
  radius: number;
  /** Share of the edge's screen content the fit explains, 0..1. */
  r2: number;
  /** Edge pixels the fit used. */
  rim_px: number;
  /** The least-squares strength before it was held to what a layer's opacity can do (at most 1). */
  unclamped: number;
  /** Mean share of the old screen in the edge pixels, as the plate shows it, %. */
  rim_screen_pct: number;
  per_radius: Array<{ radius: number; strength: number; r2: number; rim_px: number }>;
}

/** Strengths the fit may pick a radius at: a layer's opacity stops at 100%, and a little over is still nearly met. */
export const MAX_WRAP_FIT = 1.1;

/**
 * The share of the screen colour in each pixel over the subject's own colour nearby, independent
 * of brightness (a finger's edge is darker than its middle, which alone moves the key channel's
 * excess): with e the excess and L the mean of R, G and B, the subject's chromaticity n = e / L is
 * taken from core pixels (alpha 1, no map, inside) in a window, and the pixel is read as the
 * subject plus k x the screen: (e - kE) / (L - kL_S) = n, so k = (e - nL) / (E - nL_S).
 */
function screenShare(img: RgbaImage, alpha: Float32Array, inside: Uint8Array, W: Float32Array, key: KeyColour, r: number): { k: Float32Array; ok: Uint8Array } {
  const { width: w, height: h, data: d } = img;
  const n = w * h;
  const e = new Float32Array(n);
  const L = new Float32Array(n);
  const chroma = new Float32Array(n);
  const core = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const R = d[i * 4] / 255;
    const G = d[i * 4 + 1] / 255;
    const B = d[i * 4 + 2] / 255;
    e[i] = excessOf(R, G, B, key.dom);
    L[i] = (R + G + B) / 3;
    chroma[i] = L[i] > 1e-3 ? e[i] / L[i] : 0;
    core[i] = alpha[i] >= 0.999 && W[i] < 0.005 && inside[i] && L[i] > 0.05 ? 1 : 0;
  }
  const base = windowMean(chroma, core, w, h, 3 * r + 15);
  const LS = (key.rgb[0] + key.rgb[1] + key.rgb[2]) / 3;
  const k = new Float32Array(n);
  const ok = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!inside[i] || alpha[i] <= 0.5 || W[i] <= 0.01 || base.count[i] < 10) continue;
    const den = key.excess - base.mean[i] * LS;
    if (!(den > 0.02)) continue;
    k[i] = (e[i] - base.mean[i] * L[i]) / den;
    ok[i] = 1;
  }
  return { k, ok };
}

/**
 * How much of the old screen is in the subject's edge on the plate, against the wrap map the
 * tool builds: per edge pixel (clipped alpha over 0.5, map over 0.01, inside) the screen share
 * k (see screenShare), fitted as strength x map. Subtracting strength x map x the screen colour
 * takes that out; the same strength of the blurred new screen goes in. The radius with the best
 * fit among those whose strength a layer's opacity can reach (MAX_WRAP_FIT) wins; strength is
 * held to 0..1. Null when no edge was seen.
 */
export function fitWrap(frames: Array<{ plate: RgbaImage; alpha: Float32Array; inside: Uint8Array }>, key: KeyColour, radii: number[]): WrapFit | null {
  const per: Array<{ radius: number; strength: number; r2: number; rim_px: number; sy: number }> = [];
  for (const r of radii) {
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    let sy = 0;
    let n = 0;
    for (const f of frames) {
      const { width: w, height: h } = f.plate;
      const W = wrapMapOf(f.alpha, w, h, r);
      const share = screenShare(f.plate, f.alpha, f.inside, W, key, r);
      for (let i = 0; i < w * h; i++) {
        if (!share.ok[i]) continue;
        const x = W[i];
        const y = share.k[i];
        sxy += x * y;
        sxx += x * x;
        syy += y * y;
        sy += y;
        n++;
      }
    }
    if (n === 0 || sxx <= 0) continue;
    const k = sxy / sxx;
    const res = syy - 2 * k * sxy + k * k * sxx;
    per.push({ radius: r, strength: k, r2: syy > 0 ? 1 - res / syy : 0, rim_px: n, sy: sy / n });
  }
  if (per.length === 0) return null;
  const reachable = per.filter((p) => p.strength <= MAX_WRAP_FIT);
  const pool = reachable.length ? reachable : [per.reduce((a, b) => (b.radius > a.radius ? b : a))];
  const best = pool.reduce((a, b) => (b.r2 > a.r2 ? b : a));
  return {
    strength: round4(clamp(best.strength, 0, 1)),
    radius: best.radius,
    r2: round4(best.r2),
    rim_px: best.rim_px,
    unclamped: round4(best.strength),
    rim_screen_pct: round2(best.sy * 100),
    per_radius: per.map((p) => ({ radius: p.radius, strength: round4(p.strength), r2: round4(p.r2), rim_px: p.rim_px })),
  };
}

/**
 * The mean screen share of the subject's edge (see screenShare), %: on the plate it is the old
 * screen in the edge; on the finished comp, where the new screen is in the edge instead, it falls
 * by as much as the new screen's colour differs from the old one.
 */
export function rimExcess(img: RgbaImage, alpha: Float32Array, inside: Uint8Array, key: KeyColour, r: number): { pct: number; px: number } {
  const W = wrapMapOf(alpha, img.width, img.height, r);
  const share = screenShare(img, alpha, inside, W, key, r);
  let s = 0;
  let n = 0;
  for (let i = 0; i < share.ok.length; i++) {
    if (!share.ok[i]) continue;
    s += share.k[i];
    n++;
  }
  return { pct: n ? round2((s / n) * 100) : 0, px: n };
}

/**
 * How completely the old screen in the subject's edge was swapped for the new one, on the finished
 * comp: on edge pixels the comp less the plate should be k x (I - S), with k the old screen's
 * share there (screenShare on the plate), S the old screen and I the insert next to the edge (the
 * comp's own pixels outside the subject, alpha under 0.02, in a window). Returns the swapped share
 * fitted over all edge pixels against the plate's, as a %: 100 is a full swap, 0 none, over 100 too much.
 */
export function swapCheck(plate: RgbaImage, comp: RgbaImage, alpha: Float32Array, inside: Uint8Array, key: KeyColour, r: number): { plate_share_pct: number; swapped_pct: number; px: number } | null {
  const { width: w, height: h } = plate;
  const n = w * h;
  const W = wrapMapOf(alpha, w, h, r);
  const share = screenShare(plate, alpha, inside, W, key, r);
  const outside = new Uint8Array(n);
  for (let i = 0; i < n; i++) outside[i] = inside[i] && alpha[i] < 0.02 ? 1 : 0;
  const ch = [0, 1, 2].map((c) => {
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) v[i] = comp.data[i * 4 + c] / 255;
    return windowMean(v, outside, w, h, 3 * r + 15);
  });
  let num = 0;
  let den = 0;
  let ks = 0;
  let m = 0;
  for (let i = 0; i < n; i++) {
    if (!share.ok[i] || ch[0].count[i] < 10) continue;
    const k = share.k[i];
    let dv = 0;
    let vv = 0;
    for (let c = 0; c < 3; c++) {
      const v = k * (ch[c].mean[i] - key.rgb[c]);
      const d = (comp.data[i * 4 + c] - plate.data[i * 4 + c]) / 255;
      dv += d * v;
      vv += v * v;
    }
    num += dv;
    den += vv;
    ks += k;
    m++;
  }
  if (m === 0 || den <= 0) return null;
  return { plate_share_pct: round2((ks / m) * 100), swapped_pct: round2((num / den) * 100), px: m };
}

export interface KeyQuality {
  /** Sure-foreground pixels whose matte is under 0.98: the subject showing the insert through it, %. */
  fg_see_through_pct: number | null;
  /** 99.9th percentile of the matte on sure screen: the old screen left over the insert. */
  screen_left_p999: number | null;
  /** Mean |change| per channel (0..255) of the keyed subject against the plate on sure foreground with matte 1. */
  fg_colour_shift_levels: number | null;
  fg_px: number;
  screen_px: number;
}

/** The finished key judged on the same sure-screen and sure-foreground pixels (from the plate). */
export function keyQuality(samples: Array<{ plate: RgbaImage; keyed: RgbaImage; screen: Uint8Array; fg: Uint8Array }>): KeyQuality {
  let fgN = 0;
  let fgThin = 0;
  let shift = 0;
  let shiftN = 0;
  const sv: number[] = [];
  for (const s of samples) {
    const pd = s.plate.data;
    const kd = s.keyed.data;
    const n = s.plate.width * s.plate.height;
    for (let i = 0; i < n; i++) {
      const a = kd[i * 4 + 3] / 255;
      if (s.screen[i]) sv.push(a);
      else if (s.fg[i]) {
        fgN++;
        if (a < 0.98) fgThin++;
        else {
          shift += (Math.abs(kd[i * 4] - pd[i * 4]) + Math.abs(kd[i * 4 + 1] - pd[i * 4 + 1]) + Math.abs(kd[i * 4 + 2] - pd[i * 4 + 2])) / 3;
          shiftN++;
        }
      }
    }
  }
  return {
    fg_see_through_pct: fgN ? round2((fgThin / fgN) * 100) : null,
    screen_left_p999: sv.length ? round4(quantile(sortedOf(sv), 0.999)) : null,
    fg_colour_shift_levels: shiftN ? round2(shift / shiftN) : null,
    fg_px: fgN,
    screen_px: sv.length,
  };
}

/** Per-frame corner speed (comp px per frame, x scaled by the pixel aspect so it is as the picture shows). */
export function cornerSpeed(frames: Array<{ time: number; corners: Vec2[] }>, par: number): { median: number; p90: number; max: number; at: number | null; frames: number } {
  const v: number[] = [];
  const at: number[] = [];
  for (let k = 1; k < frames.length; k++) {
    const a = frames[k - 1].corners;
    const b = frames[k].corners;
    if (a.length !== b.length || a.length === 0) continue;
    let m = 0;
    for (let c = 0; c < a.length; c++) m = Math.max(m, Math.hypot((b[c][0] - a[c][0]) * par, b[c][1] - a[c][1]));
    v.push(m);
    at.push(frames[k].time);
  }
  if (v.length === 0) return { median: 0, p90: 0, max: 0, at: null, frames: 0 };
  const s = sortedOf(v);
  let iMax = 0;
  for (let k = 1; k < v.length; k++) if (v[k] > v[iMax]) iMax = k;
  return { median: round2(quantile(s, 0.5)), p90: round2(quantile(s, 0.9)), max: round2(v[iMax]), at: round4(at[iMax]), frames: v.length };
}

/** The box round the subject's edge pixels inside the area, grown to a square of at least `minSide`, inside the image; null without edge pixels. */
export function edgeBox(alpha: Float32Array, inside: Uint8Array, w: number, h: number, minSide: number): { x: number; y: number; size: number } | null {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!inside[i] || alpha[i] < 0.5) continue;
      if (alpha[i - 1] < 0.5 || alpha[i + 1] < 0.5 || alpha[i - w] < 0.5 || alpha[i + w] < 0.5) {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const size = Math.min(Math.max(minSide, x1 - x0 + 1, y1 - y0 + 1), w, h);
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return { x: clamp(Math.round(cx - size / 2), 0, w - size), y: clamp(Math.round(cy - size / 2), 0, h - size), size };
}

/** A copy of a rectangle of an image. */
export function cropImage(img: RgbaImage, x: number, y: number, cw: number, ch: number): RgbaImage {
  const data = new Uint8Array(cw * ch * 4);
  for (let yy = 0; yy < ch; yy++) {
    const src = ((y + yy) * img.width + x) * 4;
    data.set(img.data.subarray(src, src + cw * 4), yy * cw * 4);
  }
  return { width: cw, height: ch, data };
}

/** Scales a mask to another size by nearest neighbour (a render at another resolution). */
export function resizeMask(mask: Uint8Array, w: number, h: number, tw: number, th: number): Uint8Array {
  if (w === tw && h === th) return mask;
  const out = new Uint8Array(tw * th);
  for (let y = 0; y < th; y++) {
    const sy = Math.min(h - 1, Math.floor(((y + 0.5) * h) / th));
    for (let x = 0; x < tw; x++) out[y * tw + x] = mask[sy * w + Math.min(w - 1, Math.floor(((x + 0.5) * w) / tw))];
  }
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}
