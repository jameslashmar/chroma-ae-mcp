/**
 * server/src/tools/ext/grade-math.ts
 *
 * The measuring and solving behind ae_grade_match (grade.ts), kept free of After Effects so it can be tested on
 * plain pixels.
 *
 * - frameStats: what a shot's picture is, as numbers the Lumetri Basic Correction sliders move: luma percentiles
 *   (blacks p2, the middle p50, whites p98, contrast as the p25..p75 spread), saturation in the mid tones, and the
 *   white balance as two log ratios (blue against red for Temperature, green against magenta for Tint) measured
 *   on neutral areas or on the mid tones' average.
 * - findNeutralBlocks: neutral areas found without the user: the frame is cut into blocks, the even, unclipped,
 *   mid-to-bright, barely coloured ones are kept, and the tightest cluster of their colours is taken as the
 *   shot's grey (whatever cast it has). Too few, or too coloured, and nothing is returned: no guess.
 * - The solver: Lumetri's maths is not published, so the sliders are found in a loop (write, render, measure).
 *   Each step solves a small linear system through a Jacobian that starts from rough slider sensitivities and
 *   learns the real ones from every render (Broyden's update). Steps start from the best result so far and are
 *   limited by a trust radius that grows after a step that helped and shrinks after one that did not.
 */

import { rasterizePolygon, regionToPolygon, type RegionSpec } from "./region-math.js";

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array | Buffer;
}

/** The Lumetri Color Basic Correction sliders this group reads and writes, by key. */
export const BASIC_KEYS = ["temperature", "tint", "exposure", "contrast", "highlights", "shadows", "whites", "blacks", "saturation"] as const;
export type BasicKey = (typeof BASIC_KEYS)[number];
export type BasicValues = Record<BasicKey, number>;

/** The slider names Lumetri Color shows (English After Effects), first occurrence in the effect = Basic Correction. */
export const BASIC_NAMES: Record<BasicKey, string> = {
  temperature: "Temperature",
  tint: "Tint",
  exposure: "Exposure",
  contrast: "Contrast",
  highlights: "Highlights",
  shadows: "Shadows",
  whites: "Whites",
  blacks: "Blacks",
  saturation: "Saturation",
};

export const BASIC_DEFAULTS: BasicValues = { temperature: 0, tint: 0, exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, saturation: 100 };

/**
 * Lumetri's slider ranges, as the Basic Correction parameters report them (minValue / maxValue read live in After
 * Effects 2026 (26.2.1) and 2027 (27.0), identical in both). The host also clamps to what the parameter itself reports.
 */
export const BASIC_RANGES: Record<BasicKey, [number, number]> = {
  temperature: [-300, 300],
  tint: [-300, 300],
  exposure: [-7, 7],
  contrast: [-150, 150],
  highlights: [-150, 150],
  shadows: [-150, 150],
  whites: [-150, 150],
  blacks: [-150, 150],
  saturation: [0, 300],
};

/** The sliders the solver moves, each paired with the number it moves most. Highlights and Shadows are left as they are. */
export const SOLVE_KEYS = ["exposure", "contrast", "whites", "blacks", "temperature", "tint", "saturation"] as const;
export type SolveKey = (typeof SOLVE_KEYS)[number];

/** What each solved slider is matched on (said in the result). */
export const SOLVE_MEASURES: Record<SolveKey, string> = {
  exposure: "median luma (p50)",
  contrast: "luma spread p25..p75",
  whites: "luma p98",
  blacks: "luma p2",
  temperature: "white balance, blue against red: ln(B/R)",
  tint: "white balance, green against magenta: ln(G) - (ln R + ln B)/2",
  saturation: "mean saturation (max - min) of the mid tones, with the neutral areas' cast taken out",
};

/**
 * A slider's working unit in the solver: one unit is about as strong for each (a stop of Exposure, 50 of the
 * others). The Jacobian, Broyden's update and the step limit work in these units, so Exposure's small numbers are
 * not drowned by the other sliders' large ones.
 */
export const SOLVE_SCALE: Record<SolveKey, number> = { exposure: 1, contrast: 50, whites: 50, blacks: 50, temperature: 50, tint: 50, saturation: 50 };

/** The step limit (working units) the loop starts with, and its bounds. */
export const TRUST_START = 1.2;
export const TRUST_MAX = 1.5;
export const TRUST_MIN = 0.02;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const EPS = 1 / 255;

export const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** White balance of a colour as two log ratios: { wbT: ln(B/R) (Temperature lowers it), wbG: ln G - (ln R + ln B)/2 (Tint lowers it) }. */
export function wbOf(rgb: [number, number, number]): { wbT: number; wbG: number } {
  const r = Math.log(Math.max(EPS, rgb[0]));
  const g = Math.log(Math.max(EPS, rgb[1]));
  const b = Math.log(Math.max(EPS, rgb[2]));
  return { wbT: b - r, wbG: g - (r + b) / 2 };
}

/** The region as a 0/1 mask over the image (comp pixels scaled to the render), or null for the whole frame. */
export function regionMask(img: RgbaImage, region: RegionSpec | null | undefined, compW: number): Uint8Array | null {
  if (!region) return null;
  const s = img.width / compW;
  const poly = regionToPolygon(region).map((p) => [p[0] * s, p[1] * s] as [number, number]);
  const cov = rasterizePolygon(img.width, img.height, poly);
  const m = new Uint8Array(cov.length);
  for (let k = 0; k < cov.length; k++) m[k] = cov[k] >= 0.5 ? 1 : 0;
  return m;
}

/** A block of the render, [x0, y0, x1, y1) in render pixels. */
export type Block = [number, number, number, number];

export interface NeutralFind {
  blocks: Block[];
  /** The shot's grey: the neutral blocks' mean colour, 0..1. */
  rgb: [number, number, number];
  wbT: number;
  wbG: number;
  /** Blocks looked at (inside the region, a whole block). */
  blocks_seen: number;
  /** How far the neutral blocks' colours spread around their centre (log ratio, RMS). */
  spread: number;
  /** The neutral colour's saturation, (max - min) / max: high means the cluster may be a coloured surface, not a grey one. */
  saturation: number;
}

/** A block that could be a grey surface: even, unclipped, mid to bright, not strongly coloured. */
export interface NeutralCandidate {
  block: Block;
  rgb: [number, number, number];
  /** White balance of the block: u = ln(B/R), v = ln G - (ln R + ln B)/2. */
  u: number;
  v: number;
  /** (max - min) / max. */
  sat: number;
  /** Mean luma, 0..1. */
  y: number;
  /** Pixels counted. */
  n: number;
}

/** A group of candidate blocks whose colours agree, with how well it fits "a grey under some light". */
export interface NeutralCluster {
  members: NeutralCandidate[];
  /** The centre in (wbT, wbG), weighted by brightness. */
  u: number;
  v: number;
  /** Brightness-weighted size times the axis weight: the number clusters are ranked by. */
  score: number;
  /** 0..1: 1 on the blue-amber axis (wbG 0), falling with |wbG|. */
  axis_weight: number;
}

/**
 * The limits for a grey surface, chosen from what light does to a grey, not from any picture:
 * - A block may be as coloured as a strongly cast grey is: saturation (max - min)/max up to 0.45. A grey under a
 *   cool sky (ln(B/R) +0.4, B/R 1.5) has 0.33; one under a candle (-0.9) has 0.6, which these blocks cannot tell
 *   from a coloured surface, so it is left out.
 * - Light moves a grey mostly along blue-amber (wbT = ln(B/R)) and little along green-magenta (wbG): daylight,
 *   tungsten, shade and blue hour keep |wbG| under about 0.05, fluorescent and LED light up to about 0.10. So a cluster
 *   whose |wbG| is over NEUTRAL_AXIS_MAX is a coloured surface (foliage, a magenta wall), not a grey, however large.
 *   Within the limit the weight falls as 1 / (1 + (wbG / NEUTRAL_AXIS_SOFT)^2): a grey on the axis counts fully, one at
 *   the limit a fifth.
 */
export const NEUTRAL_SAT_MAX = 0.45;
export const NEUTRAL_AXIS_MAX = 0.12;
export const NEUTRAL_AXIS_SOFT = 0.06;
/** A neutral cluster is the blocks whose colours lie within this distance of its centre in (wbT, wbG) (log ratio). */
export const NEUTRAL_RADIUS = 0.08;

const axisWeight = (v: number) => 1 / (1 + (v / NEUTRAL_AXIS_SOFT) ** 2);

/** The candidate blocks of a frame, and how many blocks were looked at. */
export function neutralCandidates(img: RgbaImage, mask: Uint8Array | null): { cands: NeutralCandidate[]; seen: number } {
  const { width: w, height: h, data } = img;
  const size = Math.max(8, Math.round(Math.min(w, h) / 18));
  const cands: NeutralCandidate[] = [];
  let seen = 0;
  for (let by = 0; by + size <= h; by += size) {
    for (let bx = 0; bx + size <= w; bx += size) {
      let n = 0;
      let inside = 0;
      let clipped = 0;
      const s = [0, 0, 0];
      let yS = 0;
      let yS2 = 0;
      for (let y = by; y < by + size; y++) {
        for (let x = bx; x < bx + size; x++) {
          const k = y * w + x;
          if (mask && !mask[k]) continue;
          inside++;
          const i = k * 4;
          const r = data[i] / 255;
          const g = data[i + 1] / 255;
          const b = data[i + 2] / 255;
          if (r >= 0.98 || g >= 0.98 || b >= 0.98 || r <= 0.02 || g <= 0.02 || b <= 0.02) clipped++;
          s[0] += r;
          s[1] += g;
          s[2] += b;
          const yy = luma(r, g, b);
          yS += yy;
          yS2 += yy * yy;
          n++;
        }
      }
      if (inside < size * size * 0.9) continue;
      seen++;
      const rgb: [number, number, number] = [s[0] / n, s[1] / n, s[2] / n];
      const ym = yS / n;
      const ysd = Math.sqrt(Math.max(0, yS2 / n - ym * ym));
      const mx = Math.max(...rgb);
      const sat = mx > 1e-6 ? (mx - Math.min(...rgb)) / mx : 0;
      if (ym < 0.18 || ym > 0.92 || ysd > 0.05 || clipped / n > 0.02 || sat > NEUTRAL_SAT_MAX) continue;
      const wb = wbOf(rgb);
      cands.push({ block: [bx, by, bx + size, by + size], rgb, u: wb.wbT, v: wb.wbG, sat, y: ym, n });
    }
  }
  return { cands, seen };
}

/**
 * Clusters of the candidates in (wbT, wbG): each candidate seeds one that is pulled to the brightness-weighted centre
 * of the candidates within NEUTRAL_RADIUS (three passes); identical clusters are kept once. Best score first.
 */
export function clusterCandidates(cands: NeutralCandidate[]): NeutralCluster[] {
  const out: NeutralCluster[] = [];
  const seenKeys = new Set<string>();
  for (const seed of cands) {
    let cu = seed.u;
    let cv = seed.v;
    let set: NeutralCandidate[] = [];
    for (let pass = 0; pass < 3; pass++) {
      set = cands.filter((c) => Math.hypot(c.u - cu, c.v - cv) <= NEUTRAL_RADIUS);
      if (!set.length) break;
      const wsum = set.reduce((t, c) => t + c.y, 0);
      cu = set.reduce((t, c) => t + c.u * c.y, 0) / wsum;
      cv = set.reduce((t, c) => t + c.v * c.y, 0) / wsum;
    }
    if (!set.length) continue;
    const key = set.map((c) => `${c.block[0]},${c.block[1]}`).join(";");
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const aw = axisWeight(cv);
    out.push({ members: set, u: cu, v: cv, score: set.reduce((t, c) => t + c.y, 0) * aw, axis_weight: aw });
  }
  return out.sort((a, b) => b.score - a.score);
}

/**
 * Neutral areas of one frame, found by itself. Blocks of about 1/18 of the short side are candidates when they are
 * even (luma deviation under 0.05), unclipped, mid to bright (luma 0.18..0.92) and not strongly coloured (saturation
 * up to NEUTRAL_SAT_MAX, so a grey under a strong cast gets in). Their colours are clustered in (wbT, wbG), and the
 * cluster taken is the one that looks most like a grey under light: near the blue-amber axis (small |wbG|), big and
 * bright. The least coloured cluster is not preferred: a cast moves a grey's colour, and a green leaf is less coloured
 * than a grey in blue light. A cluster whose |wbG| is over NEUTRAL_AXIS_MAX is no grey (foliage, a magenta wall): when
 * nothing on or near the axis is left, null (no neutral, no guess).
 * Null as well when fewer than 3 blocks (or under 1.5% of those looked at) agree.
 */
export function findNeutralBlocks(img: RgbaImage, mask: Uint8Array | null): NeutralFind | null {
  const { cands, seen } = neutralCandidates(img, mask);
  if (cands.length < 3) return null;
  const minBlocks = Math.max(3, Math.ceil(seen * 0.015));
  const best = clusterCandidates(cands).find((c) => Math.abs(c.v) <= NEUTRAL_AXIS_MAX && c.members.length >= minBlocks);
  if (!best) return null;
  // Closest to the cluster's centre first, so the few areas the answer lists are the most typical ones.
  const set = best.members.slice().sort((a, b) => Math.hypot(a.u - best.u, a.v - best.v) - Math.hypot(b.u - best.u, b.v - best.v));
  const tot = set.reduce((t, c) => t + c.n, 0);
  const rgb: [number, number, number] = [0, 1, 2].map((ch) => set.reduce((t, c) => t + c.rgb[ch] * c.n, 0) / tot) as [number, number, number];
  const mx = Math.max(...rgb);
  const saturation = mx > 1e-6 ? (mx - Math.min(...rgb)) / mx : 0;
  if (saturation > NEUTRAL_SAT_MAX) return null;
  const spread = Math.sqrt(set.reduce((t, c) => t + (c.u - best.u) ** 2 + (c.v - best.v) ** 2, 0) / set.length);
  const wb = wbOf(rgb);
  return { blocks: set.map((c) => c.block), rgb, wbT: wb.wbT, wbG: wb.wbG, blocks_seen: seen, spread, saturation };
}

/** Sums over one frame, so several frames add up before the numbers are taken. */
export interface FrameSums {
  hist: Float64Array;
  pixels: number;
  satSum: number;
  satN: number;
  midRgb: [number, number, number];
  midN: number;
  neutralRgb: [number, number, number];
  neutralN: number;
}

const BINS = 1024;

const chroma = (r: number, g: number, b: number) => Math.max(r, g, b) - Math.min(r, g, b);

/** Channel gains that make a neutral colour grey (its mean level kept); 1 without a neutral. */
export function castGains(neutral: [number, number, number] | null): [number, number, number] {
  if (!neutral || neutral.some((v) => !(v > 1e-4))) return [1, 1, 1];
  const m = (neutral[0] + neutral[1] + neutral[2]) / 3;
  return [m / neutral[0], m / neutral[1], m / neutral[2]];
}

/** One frame's sums inside the mask; the neutral blocks (render pixels) are summed on their own. */
export function frameSums(img: RgbaImage, mask: Uint8Array | null, neutral: Block[] | null): FrameSums {
  const { width: w, height: h, data } = img;
  const hist = new Float64Array(BINS);
  let pixels = 0;
  let satSum = 0;
  let satN = 0;
  const mid = [0, 0, 0];
  let midN = 0;
  const neu = [0, 0, 0];
  let neutralN = 0;
  for (const [x0, y0, x1, y1] of neutral ?? []) {
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
        const i = (y * w + x) * 4;
        neu[0] += data[i] / 255;
        neu[1] += data[i + 1] / 255;
        neu[2] += data[i + 2] / 255;
        neutralN++;
      }
    }
  }
  // The saturation measure is taken with the neutral's cast taken out (each channel scaled so the neutral blocks are
  // grey), so a cool shot's blue is not counted as colour: otherwise Temperature and Saturation fight over the same measure.
  const gains = castGains(neutralN >= 50 ? ([neu[0] / neutralN, neu[1] / neutralN, neu[2] / neutralN] as [number, number, number]) : null);
  for (let k = 0; k < w * h; k++) {
    if (mask && !mask[k]) continue;
    const i = k * 4;
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const b = data[i + 2] / 255;
    const y = luma(r, g, b);
    hist[Math.min(BINS - 1, Math.floor(y * BINS))]++;
    pixels++;
    if (y >= 0.1 && y <= 0.9) {
      satSum += chroma(r * gains[0], g * gains[1], b * gains[2]);
      satN++;
    }
    if (y >= 0.2 && y <= 0.8) {
      mid[0] += r;
      mid[1] += g;
      mid[2] += b;
      midN++;
    }
  }
  return { hist, pixels, satSum, satN, midRgb: mid as [number, number, number], midN, neutralRgb: neu as [number, number, number], neutralN };
}

export function addSums(a: FrameSums, b: FrameSums): FrameSums {
  const hist = new Float64Array(BINS);
  for (let i = 0; i < BINS; i++) hist[i] = a.hist[i] + b.hist[i];
  const add3 = (x: number[], y: number[]) => [x[0] + y[0], x[1] + y[1], x[2] + y[2]] as [number, number, number];
  return {
    hist,
    pixels: a.pixels + b.pixels,
    satSum: a.satSum + b.satSum,
    satN: a.satN + b.satN,
    midRgb: add3(a.midRgb, b.midRgb),
    midN: a.midN + b.midN,
    neutralRgb: add3(a.neutralRgb, b.neutralRgb),
    neutralN: a.neutralN + b.neutralN,
  };
}

export interface ShotStats {
  pixels: number;
  p2: number;
  p25: number;
  p50: number;
  p75: number;
  p98: number;
  sat: number;
  /** The mid tones' (luma 0.2..0.8) mean colour and its white balance; null without mid tones. */
  average: { rgb: [number, number, number]; wbT: number; wbG: number } | null;
  /** The neutral blocks' mean colour and its white balance; null without neutral blocks. */
  neutral: { rgb: [number, number, number]; wbT: number; wbG: number } | null;
}

function percentile(hist: Float64Array, total: number, q: number): number {
  const want = q * total;
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    const next = acc + hist[i];
    if (next >= want && hist[i] > 0) {
      // Linear inside the bin.
      const f = (want - acc) / hist[i];
      return (i + clamp(f, 0, 1)) / hist.length;
    }
    acc = next;
  }
  return 1;
}

export function statsOf(s: FrameSums): ShotStats {
  const mean = (v: [number, number, number], n: number) => [v[0] / n, v[1] / n, v[2] / n] as [number, number, number];
  const avgRgb = s.midN ? mean(s.midRgb, s.midN) : null;
  const neuRgb = s.neutralN ? mean(s.neutralRgb, s.neutralN) : null;
  return {
    pixels: s.pixels,
    p2: percentile(s.hist, s.pixels, 0.02),
    p25: percentile(s.hist, s.pixels, 0.25),
    p50: percentile(s.hist, s.pixels, 0.5),
    p75: percentile(s.hist, s.pixels, 0.75),
    p98: percentile(s.hist, s.pixels, 0.98),
    sat: s.satN ? s.satSum / s.satN : 0,
    average: avgRgb ? { rgb: avgRgb, ...wbOf(avgRgb) } : null,
    neutral: neuRgb ? { rgb: neuRgb, ...wbOf(neuRgb) } : null,
  };
}

/**
 * The colour check that does not rely on the neutral areas the tool chose: the mid tones' average colour of the shot
 * against the hero's, as the two white-balance log ratios x100 (about percent). Two renders of the same scene that
 * match agree on it to a point or two; the white-balance tolerance is 1.5%. 5 is over three times that: it is
 * noticeably a cast on a whole picture (a few hundred kelvin), and above what the difference in tones the two
 * measures cover (the mid-tone window moves with exposure and contrast) can make.
 */
export const COLOUR_CHECK_LIMIT = 5;

export interface ColourCheck {
  verdict: "pass" | "warn" | "info";
  /** Shot minus hero, log ratio x100: blue against red, green against magenta. */
  temperature: number;
  tint: number;
  hero_average: { rgb_levels: number[]; temperature: number; tint: number };
  shot_average: { rgb_levels: number[]; temperature: number; tint: number };
  limit: number;
  units: string;
  neutrals_matched: boolean;
  sentence: string;
}

const COLOUR_CHECK_UNITS = "log ratio x100 (about percent), shot minus hero: temperature = ln(B/R), tint = green against magenta, both on the mid tones' average colour (luma 0.2..0.8)";

/**
 * Compares the shot's mid-tone average colour with the hero's. warn: the neutral measures say matched but the average
 * differs by more than COLOUR_CHECK_LIMIT on either axis. info: it differs but the neutral measures say so too
 * (not matched, nothing hidden). pass: it agrees. Null when either has no mid tones. It never changes `converged`.
 */
export function colourCheck(hero: ShotStats["average"], shot: ShotStats["average"], neutralsMatched: boolean): ColourCheck | null {
  if (!hero || !shot) return null;
  const dT = Math.round((shot.wbT - hero.wbT) * 10000) / 100 || 0;
  const dG = Math.round((shot.wbG - hero.wbG) * 10000) / 100 || 0;
  const over = Math.abs(dT) > COLOUR_CHECK_LIMIT || Math.abs(dG) > COLOUR_CHECK_LIMIT;
  const verdict = !over ? "pass" : neutralsMatched ? "warn" : "info";
  const show = (a: NonNullable<ShotStats["average"]>) => ({
    rgb_levels: a.rgb.map((v) => Math.round(v * 25500) / 100),
    temperature: Math.round(a.wbT * 10000) / 100,
    tint: Math.round(a.wbG * 10000) / 100,
  });
  const sign = (v: number) => (v > 0 ? "+" : "") + v;
  let sentence: string;
  if (verdict === "warn") {
    sentence =
      `The neutral areas match the hero's, but the mid tones' average colour differs: temperature ${sign(dT)}, tint ${sign(dG)} (limit ${COLOUR_CHECK_LIMIT}, ${COLOUR_CHECK_UNITS}). ` +
      "This matters when the shots show the same kind of scene: then the picture still has a cast the neutrals did not catch, usually because the neutrals sit on a different surface than the hero's; look at the picture, and give `neutral` by hand (a grey card or a white wall in the hero and in the shot). " +
      "A shot of a different scene differs in average colour by itself and is no failure.";
  } else if (verdict === "info") {
    sentence = `The mid tones' average colour differs from the hero's (temperature ${sign(dT)}, tint ${sign(dG)}), as the neutral measures say too: not matched yet.`;
  } else {
    sentence = `The mid tones' average colour agrees with the hero's (temperature ${sign(dT)}, tint ${sign(dG)}, limit ${COLOUR_CHECK_LIMIT}).`;
  }
  return { verdict, temperature: dT, tint: dG, hero_average: show(hero), shot_average: show(shot), limit: COLOUR_CHECK_LIMIT, units: COLOUR_CHECK_UNITS, neutrals_matched: neutralsMatched, sentence };
}

/**
 * The neutrals looked for again on the final render, against the colour that was matched (the neutral blocks' own
 * colour on that render): same when they agree within `limit` on both white-balance axes (log ratio), differs when not,
 * none_found when the finder finds nothing now. The differences are re-found minus matched, log ratio x100.
 */
export function recheckNeutral(
  matched: { wbT: number; wbG: number },
  refound: { wbT: number; wbG: number } | null,
  limit: number
): { verdict: "same" | "differs" | "none_found"; temperature: number | null; tint: number | null } {
  if (!refound) return { verdict: "none_found", temperature: null, tint: null };
  const dT = refound.wbT - matched.wbT;
  const dG = refound.wbG - matched.wbG;
  const r = (v: number) => Math.round(v * 10000) / 100 || 0;
  return { verdict: Math.abs(dT) > limit || Math.abs(dG) > limit ? "differs" : "same", temperature: r(dT), tint: r(dG) };
}

export type WhiteBalanceMode = "neutral" | "average" | "off";

/** The number each solved slider is matched on, or null when the shot cannot give it (no neutral areas). */
export function measureOf(s: ShotStats, wb: WhiteBalanceMode): Record<SolveKey, number | null> {
  const src = wb === "neutral" ? s.neutral : wb === "average" ? s.average : null;
  return {
    exposure: s.p50,
    contrast: s.p75 - s.p25,
    whites: s.p98,
    blacks: s.p2,
    temperature: src ? src.wbT : null,
    tint: src ? src.wbG : null,
    saturation: s.sat,
  };
}

/** How close is close enough, per measure: tolerance in levels of 255 for the luma and saturation measures, ~1.5% for white balance. */
export function toleranceOf(key: SolveKey, levels: number): number {
  if (key === "temperature" || key === "tint") return 0.015 * Math.max(0.5, levels / 2);
  return levels / 255;
}

/** A measure's difference in the unit the result shows: levels of 255, or percent for white balance. */
export function shownDiff(key: SolveKey, d: number): number {
  const v = key === "temperature" || key === "tint" ? d * 100 : d * 255;
  return Math.round(v * 100) / 100 || 0;
}

/**
 * A hero's clipped top says only "at least this bright", its crushed bottom "at most this dark": a sky at 255 is not a
 * level the shot has to reach (it would be pushed until 2% of it clips too, dragging the mid tones up with it), only
 * one it must not fall short of. At or above CLIPPED_TOP_LEVELS (of 255) the hero's p98 is a floor for Whites; at or
 * below CLIPPED_BOTTOM_LEVELS its p2 is a ceiling for Blacks.
 */
export const CLIPPED_TOP_LEVELS = 250;
export const CLIPPED_BOTTOM_LEVELS = 3;

export interface OneSidedTarget {
  slider: SolveKey;
  /** at_least: the shot must reach the hero's value, more is fine. at_most: the shot must not be above it. */
  kind: "at_least" | "at_most";
  /** The hero's value, levels of 255. */
  hero_levels: number;
  why: string;
}

/** The measures the hero's picture can only match one-sided (a clipped top, a crushed bottom). */
export function oneSidedTargets(ref: ShotStats): OneSidedTarget[] {
  const out: OneSidedTarget[] = [];
  const top = Math.round(ref.p98 * 255 * 100) / 100;
  const bottom = Math.round(ref.p2 * 255 * 100) / 100;
  if (top >= CLIPPED_TOP_LEVELS) out.push({ slider: "whites", kind: "at_least", hero_levels: top, why: `the hero's top is clipped (p98 ${top}): Whites matched as at least` });
  if (bottom <= CLIPPED_BOTTOM_LEVELS) out.push({ slider: "blacks", kind: "at_most", hero_levels: bottom, why: `the hero's bottom is crushed (p2 ${bottom}): Blacks matched as at most` });
  return out;
}

/**
 * What is left to move for one measure: the target minus the shot's value, except for a one-sided measure, which is 0
 * once the shot is on the right side of it (at_least: at or above the target; at_most: at or below).
 */
export function residualOf(key: SolveKey, target: number, value: number, one: OneSidedTarget[] | undefined): number {
  const r = target - value;
  const o = one?.find((t) => t.slider === key);
  if (!o) return r;
  return o.kind === "at_least" ? Math.max(0, r) : Math.min(0, r);
}

/**
 * Rough sensitivities the loop starts from (measure per slider unit, returned per working unit); the renders correct them. Read on synthetic
 * plates and from what the sliders are documented to do, not on Lumetri itself: the loop does not depend on them
 * being right, only on their signs.
 */
export function priorJacobian(keys: SolveKey[], current: ShotStats): number[][] {
  const diag: Record<SolveKey, number> = {
    exposure: 0.12,
    contrast: 0.0015,
    whites: 0.0012,
    blacks: 0.0008,
    temperature: -0.004,
    tint: -0.003,
    saturation: Math.max(0.0005, current.sat / 100),
  };
  return keys.map((r) => keys.map((c) => (r === c ? diag[r] * SOLVE_SCALE[r] : 0)));
}

/**
 * A rough stand-in for Lumetri's Basic Correction, on one 0..1 colour, used only to shape the solver's first
 * Jacobian (which measure each slider moves, and which way): white balance and Exposure as gains in linear light,
 * Contrast around mid grey, Whites and Blacks bending the top and the bottom, Saturation around luma. Lumetri's own
 * curves differ; the renders correct the Jacobian. The constants were fitted to one slider at a time on a real
 * Lumetri (After Effects 2026 and 2027, a cool, under-exposed shot): Temperature +50 moves ln(B/R) by -28.8 (x100),
 * Tint +50 moves the tint measure by -21.9, Contrast +50 widens the p25..p75 spread by 15% (95 -> 109 levels),
 * Whites +50 lifts p98 by 27.6 levels and the median by 16.9, Blacks +50 lifts p2 by 29.6, Saturation 150 scales the
 * mid-tone saturation by 1.41.
 */
export function modelApply(c: [number, number, number], q: BasicValues): [number, number, number] {
  const lin = c.map((v) => Math.pow(clamp(v, 0, 1), 2.2));
  lin[0] *= Math.exp(0.0063 * q.temperature);
  lin[2] *= Math.exp(-0.0063 * q.temperature);
  // Tint keeps the luma: on a real Lumetri Tint +50 moved the median by -1.2 levels and p98 by -3.7, where a plain green
  // gain moved them by about -18 and -30 and made the solver pull Tint the wrong way to fix the luma.
  const yPre = luma(lin[0], lin[1], lin[2]);
  lin[1] *= Math.exp(-0.0096 * q.tint);
  const yPost = luma(lin[0], lin[1], lin[2]);
  if (yPost > 1e-9) for (let i = 0; i < 3; i++) lin[i] *= yPre / yPost;
  // Exposure moves the luma and leaves the channel differences alone: on a real Lumetri one stop took the median up
  // 31.8 levels and the mid-tone saturation (max - min) from 43.7 to 42.5, where a gain in linear light would have
  // raised it by about 12 levels and made the solver count on Exposure for saturation it does not give.
  const before = lin.map((v) => Math.pow(v, 1 / 2.2));
  const after = lin.map((v) => Math.pow(v * Math.pow(2, q.exposure), 1 / 2.2));
  const dy = luma(after[0], after[1], after[2]) - luma(before[0], before[1], before[2]);
  const out = before.map((b) => {
    let u = b + dy;
    u = 0.5 + (u - 0.5) * (1 + (0.3 * q.contrast) / 100);
    u += (q.whites / 100) * 0.29 * clamp(u, 0, 1);
    u += (q.blacks / 100) * 0.25 * (1 - clamp(u, 0, 1)) ** 2;
    return u;
  });
  const y = luma(out[0], out[1], out[2]);
  return out.map((v) => clamp(y + ((v - y) * q.saturation) / 100, 0, 1)) as [number, number, number];
}

/** Pixels of the shot (and its neutral colour) for the model Jacobian. */
export interface ModelSamples {
  pixels: Array<[number, number, number]>;
  neutral: [number, number, number] | null;
}

/** Every nth pixel inside the mask, at most `max` from the frame. */
export function samplePixels(img: RgbaImage, mask: Uint8Array | null, max: number): Array<[number, number, number]> {
  const n = img.width * img.height;
  let inside = 0;
  for (let k = 0; k < n; k++) if (!mask || mask[k]) inside++;
  const stride = Math.max(1, Math.ceil(inside / max));
  const out: Array<[number, number, number]> = [];
  let seen = 0;
  for (let k = 0; k < n && out.length < max; k++) {
    if (mask && !mask[k]) continue;
    if (seen++ % stride) continue;
    const i = k * 4;
    out.push([img.data[i] / 255, img.data[i + 1] / 255, img.data[i + 2] / 255]);
  }
  return out;
}

/** The measures the model predicts for the samples under slider changes `dq` (from the shot as it is). */
export function modelMeasures(sm: ModelSamples, dq: BasicValues, wb: WhiteBalanceMode): Record<SolveKey, number | null> {
  const px = sm.pixels.map((c) => modelApply(c, dq));
  const gains = wb === "neutral" && sm.neutral ? castGains(modelApply(sm.neutral, dq)) : ([1, 1, 1] as [number, number, number]);
  const ys = px.map((c) => luma(c[0], c[1], c[2])).sort((a, b) => a - b);
  const pct = (q: number) => ys[Math.min(ys.length - 1, Math.max(0, Math.round(q * (ys.length - 1))))];
  let satSum = 0;
  let satN = 0;
  const mid = [0, 0, 0];
  let midN = 0;
  for (const c of px) {
    const y = luma(c[0], c[1], c[2]);
    if (y >= 0.1 && y <= 0.9) {
      satSum += chroma(c[0] * gains[0], c[1] * gains[1], c[2] * gains[2]);
      satN++;
    }
    if (y >= 0.2 && y <= 0.8) {
      mid[0] += c[0];
      mid[1] += c[1];
      mid[2] += c[2];
      midN++;
    }
  }
  let wbv: { wbT: number; wbG: number } | null = null;
  if (wb === "neutral" && sm.neutral) wbv = wbOf(modelApply(sm.neutral, dq));
  else if (wb === "average" && midN) wbv = wbOf([mid[0] / midN, mid[1] / midN, mid[2] / midN]);
  return {
    exposure: pct(0.5),
    contrast: pct(0.75) - pct(0.25),
    whites: pct(0.98),
    blacks: pct(0.02),
    temperature: wbv ? wbv.wbT : null,
    tint: wbv ? wbv.wbG : null,
    saturation: satN ? satSum / satN : 0,
  };
}

/**
 * The first Jacobian (per working unit) from the model run on the shot's own pixels, by central differences: it
 * knows that Exposure moves every percentile and that Contrast pulls p2 and p98 apart, for this shot's tones. A
 * slider the model sees no effect from (everything clipped, say) keeps the rough prior for its own measure.
 */
export function modelJacobian(keys: SolveKey[], sm: ModelSamples, wb: WhiteBalanceMode, current: ShotStats): number[][] {
  const prior = priorJacobian(keys, current);
  if (sm.pixels.length < 50) return prior;
  const h = 0.15;
  const J = keys.map(() => keys.map(() => 0));
  keys.forEach((kc, c) => {
    const up = { ...BASIC_DEFAULTS, [kc]: BASIC_DEFAULTS[kc] + h * SOLVE_SCALE[kc] };
    const dn = { ...BASIC_DEFAULTS, [kc]: BASIC_DEFAULTS[kc] - h * SOLVE_SCALE[kc] };
    const mu = modelMeasures(sm, up, wb);
    const md = modelMeasures(sm, dn, wb);
    keys.forEach((kr, r) => {
      const a = mu[kr];
      const b = md[kr];
      J[r][c] = a === null || b === null ? 0 : (a - b) / (2 * h);
    });
  });
  for (let i = 0; i < keys.length; i++) {
    if (Math.sign(J[i][i]) !== Math.sign(prior[i][i]) || Math.abs(J[i][i]) < Math.abs(prior[i][i]) * 0.1) {
      for (let r = 0; r < keys.length; r++) J[r][i] = r === i ? prior[i][i] : 0;
    }
  }
  return J;
}

/** x with A x = b (Gaussian elimination, partial pivoting), or null when A is singular. */
export function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = M.map((row, i) => row[n] / row[i]);
  return x.every(Number.isFinite) ? x : null;
}

/** Broyden's update: the Jacobian corrected so it explains the last step (df = J dq), touching it no more than that needs. */
export function broyden(J: number[][], dq: number[], df: number[]): number[][] {
  const nn = dq.reduce((t, v) => t + v * v, 0);
  if (nn < 1e-12) return J;
  const Jdq = J.map((row) => row.reduce((t, v, k) => t + v * dq[k], 0));
  const out = J.map((row, i) => row.map((v, k) => v + ((df[i] - Jdq[i]) * dq[k]) / nn));
  // A slider whose own sensitivity flipped sign or went to nothing would make the next step run away: keep the old one.
  for (let i = 0; i < out.length; i++) if (Math.sign(out[i][i]) !== Math.sign(J[i][i]) || Math.abs(out[i][i]) < Math.abs(J[i][i]) * 0.05) out[i][i] = J[i][i];
  return out;
}

/** A step in working units between two sets of slider values. */
export function stepOf(keys: SolveKey[], from: BasicValues, to: BasicValues): number[] {
  return keys.map((k) => (to[k] - from[k]) / SOLVE_SCALE[k]);
}

/**
 * The next slider values from `q`, a damped (Levenberg-Marquardt) step in working units: each measure weighted by
 * its tolerance, (J'WJ + lambda diag(J'WJ)) dq = J'W r. lambda 0 is the plain solve of J dq = r; a larger lambda
 * takes a shorter step along the directions the renders pin down well, so sliders that pull the same percentiles
 * (Exposure, Contrast, Whites, Blacks) do not run off against each other. The whole step is then shrunk so no
 * slider moves more than `radius` working units, and each slider is kept in its range.
 */
export function nextValues(keys: SolveKey[], q: BasicValues, J: number[][], residual: number[], radius = TRUST_MAX, lambda = 0, levels = 2): BasicValues {
  const n = keys.length;
  const w = keys.map((k) => 1 / toleranceOf(k, levels) ** 2);
  const JtWJ = keys.map((_, a) => keys.map((_, b) => J.reduce((t, row, i) => t + row[a] * w[i] * row[b], 0)));
  const JtWr = keys.map((_, a) => J.reduce((t, row, i) => t + row[a] * w[i] * residual[i], 0));
  const A = JtWJ.map((row, a) => row.map((v, b) => (a === b ? v + lambda * Math.max(v, 1e-9) : v)));
  let dq = lambda > 0 ? solveLinear(A, JtWr) : solveLinear(J, residual);
  if (!dq) dq = residual.map((r, i) => (Math.abs(J[i][i]) > 1e-12 ? r / J[i][i] : 0));
  const big = Math.max(...dq.map(Math.abs));
  const f = big > radius ? radius / big : 1;
  const out = { ...q };
  for (let i = 0; i < n; i++) {
    const k = keys[i];
    const [lo, hi] = BASIC_RANGES[k];
    out[k] = Math.round(clamp(q[k] + dq[i] * f * SOLVE_SCALE[k], lo, hi) * 1000) / 1000;
  }
  return out;
}

/** Levenberg-Marquardt damping: where it starts, and its bounds. */
export const LAMBDA_START = 1;
export const LAMBDA_MIN = 1e-3;
export const LAMBDA_MAX = 1e3;

/** A weighted size of what is left: each measure's difference over its tolerance, squared and summed. */
export function costOf(keys: SolveKey[], residual: number[], levels: number): number {
  return keys.reduce((t, k, i) => t + (residual[i] / toleranceOf(k, levels)) ** 2, 0);
}

/** Frames to measure in [start, end): n spread through the span, on frame boundaries, none past its end. */
export function sampleTimes(start: number, end: number, frameDuration: number, n: number): number[] {
  const fd = frameDuration > 0 ? frameDuration : 1 / 25;
  const last = Math.max(start, end - fd);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = n === 1 ? 0.5 : 0.15 + (0.7 * i) / (n - 1);
    const t = start + (end - start) * f;
    const snapped = Math.round(clamp(Math.floor(t / fd + 1e-6) * fd, start, last) * 1e6) / 1e6;
    if (!out.some((x) => Math.abs(x - snapped) < fd / 2)) out.push(snapped);
  }
  return out;
}
