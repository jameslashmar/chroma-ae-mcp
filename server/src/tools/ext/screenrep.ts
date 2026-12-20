/**
 * server/src/tools/ext/screenrep.ts
 *
 * Replacing a screen, sign or poster on a tracked plane:
 * - ae_screen_corners: snaps four rough corner guesses (from a snapshot) to the
 *   real corners and says how far to trust them. Each side's edge is found as a
 *   gradient ridge along the side, fitted with a robust line (outliers dropped)
 *   and every corner is the intersection of its two lines, which works on rounded
 *   bezels where the corner itself has no feature; a Shi-Tomasi corner response
 *   is the fallback and the cross-check. Per corner: the new position, the shift,
 *   the edge strength, whether two parallel edges compete, and whether a
 *   template there passes the tracker's contrast test. For the quad: convexity,
 *   area, edge lengths, an aspect-ratio estimate with a range (Zhang and He's
 *   whiteboard method, which needs the focal length it estimates), whether a
 *   corner leaves the frame anywhere along a track, and 4-8 better points on the
 *   plane (inside the screen and on the bezel) for ae_track_multi. Read-only,
 *   unless `isolate_layers` is given: then it renders a temporary copy of the
 *   comp with only the plate on (two undo groups, a guarded write).
 * - ae_screen_replace: from a planar track and the screen's four corners at the
 *   reference frame, in ONE undo group (the checks after it can add entries of their own): an insert precomp '<name> INSERT' at the
 *   screen's aspect (the source at 100%, the comp doing the fill or the fit), the
 *   insert layer above the plate, a CC Power Pin (or Corner Pin) keyed with the
 *   corners moved by the track in the insert layer's own space, with an overscan
 *   under the bezel; the plate's measured screen black on the insert (Levels
 *   Output Black), the bezel's measured softness as a 0-2 px Gaussian Blur;
 *   optional reflections (a Screen-mode duplicate of the plate keeping only its
 *   highlights, matted by the insert's alpha); optional motion blur (the track as
 *   transform + residual pin so layer motion blur works, or CC Force Motion Blur).
 *   It renders the plate before the write to measure, renders again afterwards
 *   for a before / after contact sheet, and lists the follow-ups.
 *
 * Hands or objects crossing a green or blue screen are kept over the insert by
 * ae_screen_foreground (screenfg.ts), a key measured on renders. Not built,
 * because AE cannot be scripted for it: rotoscoping them across a screen that
 * shows a picture (Roto Brush and Mocha have no API, and ML segmentation is out
 * of scope). The tool reports it and asks for a roto layer of the user's.
 *
 * Unmeasured on AE 26 (the code works either way and reports what it found):
 * - CC Power Pin's point names and order, and its match names (its Expansion (%)
 *   Top / Left / Right / Bottom were measured on AE 27.0: see expandQuad);
 * - Levels' parameter names and unit (the unit is read from the effect's own
 *   default Output White, so 0..1, 0..255 and 0..32768 all work), and whether the
 *   Gaussian Blur 'Blurriness' of 2.5 per pixel of sigma holds (planar.ts constant);
 * - whether a layer's startTime changes after the keys of its effects moved with it
 *   (insert_start is set before any key is written);
 * - the colour space of saveFrameToPng (taken as sRGB display values; with a
 *   linearized working space, Levels values are converted to linear light);
 * - whether Layer.duplicate puts the copy directly above the original (the tool
 *   moves it explicitly) and keeps the plate's audio (it is switched off on the copy).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { PNG } from "pngjs";
import { z } from "zod";
import { BridgeError, SLOW_TIMEOUT_MS } from "../../host.js";
import { buildJsxCall } from "../../jsx.js";
import { QueueWaitError } from "../../queue.js";
import { buildReceipt, type ReceiptMismatch } from "../../receipts.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, LayerSelectorSchema, type ExpectGuard, type LayerSelector, type ToolContext, type ToolDefinition } from "../common.js";
import { autoCheckpoint, verifyTargetGuard } from "../mutate.js";
import { defaultFramesDir } from "../render.js";
import { captureCompFrame, decodePngFile } from "./frames.js";
import {
  applyH,
  decomposeLayerMatrix,
  frameAt,
  goodFeatures,
  invertH,
  jacobianAt,
  layerMatrix,
  mulH,
  quadCheck,
  relativeTo,
  solveModel,
  unwrapDegrees,
  type Mat3,
  type PlanarFrame,
  type PlanarTrack,
  type Vec2,
} from "./planar-math.js";
import { blurrinessFromSigma, coverageSentence, cutSentence, endedAtCutOnly, createRenderBudget, PlanarError, loadTrack, resolveEffectParams, resolveTrackSource, trackQuality, TrackSourceSchema, withIsolatedPlate, type TrackCheckRow, type TrackCoverage, type TrackQuality } from "./planar.js";
import { insertOnly, pictureSampleTimes, pictureVerdict, runPatchCheck } from "./patchcheck.js";
import { OcclusionCollector, occlusionCheck } from "./occlusion.js";
import { acceptedEcho, requireUserInstruction, withPicture, worstVerdict, type PictureBlock, type PictureCheck, type PictureVerdictName } from "../../picture-verdict.js";
import { attachImages, proofImagePart, takeImages } from "../../proof-image.js";
import { blit, createCanvas, drawCross, drawLabel, drawLine, drawPolygon, encodePng, fillRect, fitWithin, GLYPH_HEIGHT, resizeArea, textWidth, type RgbaImage } from "./png-utils.js";
import { polygonArea, rasterizePolygon, srgbToLinear } from "./region-math.js";
import { keyStrength, sampleKey } from "./screen-track.js";
import { LABEL_CHOSEN_INNER, LABEL_GIVEN, LABEL_MEASURED_ON_EDGES, LABEL_NOT_MEASURED, LABEL_OUTER, LABEL_SNAPPED } from "./proof-labels.js";
import { DraftError, draftErrorResult, readDraftForUse } from "./screendraft-core.js";
import { quadLines } from "./vanish.js";
import { aspectAtFocal, fitQuadToAspect, PERSPECTIVE_CONSISTENT, rectVectors, solvePerspective, type PerspectiveSolve } from "./perspective-math.js";
import { noteAfterWrite, noteBeforeWrite, type WriteInfo } from "./session.js";
import { boxBlurGray, extractPatch, makeTemplate, toGray, type GrayImage } from "./track.js";
import { expectThat, runGuardedWrite } from "./write-runner.js";

// ---------- small helpers ----------

const r2 = (v: number): number => Math.round(v * 100) / 100;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
const failure = (e: unknown) => ({ ok: false as const, error: (e as PlanarError).code, message: (e as Error).message });
/** A PlanarError of ae_screen_replace as a result: thrown before anything is written, so it says `outcome: "not_applied"` (an idempotent resend runs again). */
const replaceFailure = (e: unknown) => ({ ...failure(e), outcome: "not_applied" as const });
const snapFrame = (t: number, fps: number): number => Math.round(t * fps) / fps;
/** Keys per property one call writes (the planar limit). */
const MAX_KEYS = 3000;
const CORNER_NAMES = ["UL", "UR", "LR", "LL"] as const;

const median = (a: number[]): number => {
  if (a.length === 0) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const mean = (a: number[]): number => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);

// ---------- gradients and edges: edges.ts ----------

export { bilinear, fitLine, intersectLines, MIN_EDGE, scanSide, sobel, type EdgePreference, type Gradients, type Line, type SideScan } from "./edges.js";
import { bilinear, fitLine, intersectLines, scanSide, sobel, type EdgePreference, type Gradients, type Line } from "./edges.js";

/** Weakest Shi-Tomasi response (sum over 5x5) that counts as a corner. */
const MIN_CORNER_SCORE = 30;

/** The strongest Shi-Tomasi corner within `r` pixels of (cx, cy), or null when the area is flat. */
export function cornerPeak(gr: Gradients, cx: number, cy: number, r: number): { x: number; y: number; score: number } | null {
  const { width: w, height: h, gx, gy } = gr;
  const margin = 3;
  const x0 = Math.max(margin, Math.round(cx) - r);
  const x1 = Math.min(w - 1 - margin, Math.round(cx) + r);
  const y0 = Math.max(margin, Math.round(cy) - r);
  const y1 = Math.min(h - 1 - margin, Math.round(cy) + r);
  let best: { x: number; y: number; score: number } | null = null;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let a = 0;
      let b = 0;
      let c = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const i = (y + dy) * w + (x + dx);
          a += gx[i] * gx[i];
          b += gx[i] * gy[i];
          c += gy[i] * gy[i];
        }
      }
      const s = (a + c) / 2 - Math.sqrt(((a - c) / 2) ** 2 + b * b);
      if (!best || s > best.score) best = { x, y, score: s };
    }
  }
  return best && best.score >= MIN_CORNER_SCORE ? best : null;
}

export interface SideFit {
  index: number;
  found: number;
  expected: number;
  inliers: number;
  rms_px: number | null;
  /** Mean ridge strength, gray levels per pixel. */
  strength: number | null;
  /** Share of the found scan lines on which a second strong ridge competed. */
  competing_share: number;
  line: Line | null;
  normal: Vec2;
}

export type SnapMethod = "edge_intersection" | "corner_response" | "unchanged" | "key_outline" | "surface_lines";

export interface CornerSnap {
  index: number;
  guess: Vec2;
  snapped: Vec2;
  method: SnapMethod;
  /** Distance from the guess, image pixels. */
  shift_px: number;
  edge_strength: number | null;
  competing_share: number;
  /** The weaker of the two sides: inlier lines over scan lines asked for. */
  line_share: number;
  corner_score: number | null;
  /** The corner response peak lies within 2.5 px of the intersection. */
  corner_agrees: boolean | null;
  template_std: number | null;
  trackable: boolean;
  confidence: number;
}

/**
 * Snaps four guesses (image pixels, index coordinates, in the order UL, UR, LR,
 * LL) to the quad they outline: each side's edge is scanned and fitted, each
 * corner is the intersection of its two lines when that lies within 1.5x the
 * search radius of the guess, else the strongest corner response in the search
 * window, else the guess itself. `patchSize` is the template side (image px) for
 * the trackability test (std at least 3 gray levels, the tracker's own test).
 */
export function snapQuad(
  gray: GrayImage,
  guesses: Vec2[],
  o: { searchPx: number; prefer: EdgePreference; patchSize: number; /** Where the edges are looked for (a key matte); default the gray image. */ edgeImage?: GrayImage }
): { corners: CornerSnap[]; sides: SideFit[] } {
  const gr = sobel(o.edgeImage ?? gray);
  const cx = mean(guesses.map((p) => p[0]));
  const cy = mean(guesses.map((p) => p[1]));
  const sides: SideFit[] = [];
  for (let i = 0; i < 4; i++) {
    const a = guesses[i];
    const b = guesses[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let normal: Vec2 = [0, 0];
    if (len < 4) {
      sides.push({ index: i, found: 0, expected: 0, inliers: 0, rms_px: null, strength: null, competing_share: 0, line: null, normal });
      continue;
    }
    const dx = (b[0] - a[0]) / len;
    const dy = (b[1] - a[1]) / len;
    normal = [dy, -dx];
    const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    if ((mid[0] - cx) * normal[0] + (mid[1] - cy) * normal[1] < 0) normal = [-normal[0], -normal[1]];
    const scan = scanSide(gr, a, b, normal, { searchPx: o.searchPx, prefer: o.prefer });
    const line = fitLine(scan.points);
    sides.push({
      index: i,
      found: scan.found,
      expected: scan.expected,
      inliers: line ? line.inliers : 0,
      rms_px: line ? line.rms : null,
      strength: line ? mean(scan.strengths) : null,
      competing_share: scan.found > 0 ? scan.competing / scan.found : 0,
      line,
      normal,
    });
  }
  const corners: CornerSnap[] = guesses.map((g, i) => {
    const prev = sides[(i + 3) % 4];
    const next = sides[i];
    let snapped: Vec2 = [g[0], g[1]];
    let method: SnapMethod = "unchanged";
    let cornerScore: number | null = null;
    let agrees: boolean | null = null;
    let lineShare = 0;
    let strength: number | null = null;
    let competing = Math.max(prev.competing_share, next.competing_share);
    const meet = prev.line && next.line ? intersectLines(prev.line, next.line) : null;
    if (meet && Math.hypot(meet[0] - g[0], meet[1] - g[1]) <= 1.5 * o.searchPx) {
      snapped = meet;
      method = "edge_intersection";
      lineShare = Math.min(prev.inliers / Math.max(1, prev.expected), next.inliers / Math.max(1, next.expected));
      strength = mean([prev.strength ?? 0, next.strength ?? 0]);
      const peak = cornerPeak(gr, meet[0], meet[1], 3);
      if (peak) {
        cornerScore = peak.score;
        agrees = Math.hypot(peak.x - meet[0], peak.y - meet[1]) <= 2.5;
      } else {
        agrees = false;
      }
    } else {
      competing = 0;
      const peak = cornerPeak(gr, g[0], g[1], Math.round(o.searchPx));
      if (peak) {
        snapped = [peak.x, peak.y];
        method = "corner_response";
        cornerScore = peak.score;
      }
    }
    let confidence = 0.1;
    if (method === "edge_intersection") {
      const shareScore = Math.min(1, lineShare / 0.8);
      const strengthScore = Math.min(1, (strength ?? 0) / 15);
      confidence = 0.45 * shareScore + 0.35 * strengthScore + 0.2 * (agrees ? 1 : 0);
      if (competing > 0.3) confidence *= 0.65;
      if (Math.hypot(snapped[0] - g[0], snapped[1] - g[1]) > o.searchPx) confidence *= 0.7;
    } else if (method === "corner_response") {
      confidence = clamp(0.15 + 0.2 * Math.min(1, (cornerScore ?? 0) / 600), 0, 0.35);
    }
    const patch = extractPatch(gray, snapped[0], snapped[1], o.patchSize);
    const std = patch ? makeTemplate(patch).std : null;
    return {
      index: i,
      guess: g,
      snapped,
      method,
      shift_px: Math.hypot(snapped[0] - g[0], snapped[1] - g[1]),
      edge_strength: strength,
      competing_share: competing,
      line_share: lineShare,
      corner_score: cornerScore,
      corner_agrees: agrees,
      template_std: std,
      trackable: std !== null && std >= 3,
      confidence: r2(clamp(confidence, 0, 1)),
    };
  });
  return { corners, sides };
}

// ---------- a key screen's own outline ----------

export interface KeyQuadSide {
  /** Outline points found on the side (rays from inside to where the screen's key region last reaches). */
  found: number;
  /** Points within KEY_QUAD_TOL px of the fitted line. */
  inliers: number;
  rms_px: number | null;
}

/** An outline point counts for a side's line within this many px (image px). */
const KEY_QUAD_TOL = 1.5;
/** Rays per side, over its middle KEY_QUAD_SPAN (a display's rounded corners are left out). */
const KEY_QUAD_RAYS = 48;
const KEY_QUAD_SPAN = 0.8;
/** A side needs this many outline points, and this share of them on its line (a glare reaching the edge, a hand over it). */
const KEY_QUAD_MIN_RAYS = 10;
const KEY_QUAD_MIN_SHARE = 0.55;

/**
 * A key-colour screen's corners from its own outline, wherever the guesses are (image px; guesses UL, UR, LR, LL).
 * The screen is the connected region of the key colour (key strength over half the inside's) that holds the
 * guesses' middle: a bezel parts it from a green background. On rays from inside it, across each side's middle
 * KEY_QUAD_SPAN, the outline is where the region last reaches going outward, so a marker or a glare inside the
 * screen does not stop a ray and only one reaching the edge does; each side is fitted as a line by RANSAC then least
 * squares on its inliers (a hand over the edge, a glare at it are outliers), and the lines met. Scanning near the
 * guesses instead caught the bezel's outer edge on the HD tablet plate, whose guesses were 33 px off: the insert sat
 * at the wrong angle. Null when the inside is not one key region; corners null when a side has too few points on a line.
 */
export function keyQuadFit(strength: GrayImage, guesses: Vec2[], opts: { minShare?: number } = {}): { corners: Vec2[] | null; sides: KeyQuadSide[]; lines: Array<Line | null>; missing?: number } | null {
  const minShare = opts.minShare ?? KEY_QUAD_MIN_SHARE;
  const { width: w, height: h, data: d } = strength;
  const cx = mean(guesses.map((p) => p[0]));
  const cy = mean(guesses.map((p) => p[1]));
  const inner = guesses.map((p) => [cx + (p[0] - cx) * 0.5, cy + (p[1] - cy) * 0.5] as Vec2);
  let vals: number[] = [];
  const xs = inner.map((p) => p[0]);
  const ys = inner.map((p) => p[1]);
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(h - 1, Math.ceil(Math.max(...ys))); y += 2) {
    for (let x = Math.max(0, Math.floor(Math.min(...xs))); x <= Math.min(w - 1, Math.ceil(Math.max(...xs))); x += 2) vals.push(d[y * w + x]);
  }
  // A screen leaving the frame: its middle may be out of it. The key level and the seed are then taken from the part
  // of the quad the frame shows (its key pixels: the upper quartile, since the rest of the quad may be off the screen).
  const shown: number[] = [];
  let partial = false;
  if (vals.length < 50) {
    partial = true;
    const gx = guesses.map((p) => p[0]);
    const gy = guesses.map((p) => p[1]);
    for (let y = Math.max(0, Math.floor(Math.min(...gy))); y <= Math.min(h - 1, Math.ceil(Math.max(...gy))); y += 2) {
      for (let x = Math.max(0, Math.floor(Math.min(...gx))); x <= Math.min(w - 1, Math.ceil(Math.max(...gx))); x += 2) {
        if (insideConvex(guesses, [x, y])) shown.push(y * w + x);
      }
    }
    vals = shown.map((i) => d[i]);
    if (vals.length < 50) return null;
  }
  vals.sort((a, b) => a - b);
  const keyLevel = vals[partial ? Math.floor(0.75 * vals.length) : vals.length >> 1];
  if (!(keyLevel > 0)) return null;
  const thr = 0.5 * keyLevel;
  // The region: flood fill from the key pixel nearest the guesses' middle.
  const region = new Uint8Array(w * h);
  let seed = -1;
  for (let r = 0; r < 60 && seed < 0; r++) {
    for (let dy = -r; dy <= r && seed < 0; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = Math.round(cx) + dx;
        const y = Math.round(cy) + dy;
        if (x >= 0 && y >= 0 && x < w && y < h && d[y * w + x] >= thr) {
          seed = y * w + x;
          break;
        }
      }
    }
  }
  if (seed < 0 && partial) {
    let best = Infinity;
    for (const i of shown) {
      if (d[i] < thr) continue;
      const dd = Math.hypot((i % w) - cx, Math.floor(i / w) - cy);
      if (dd < best) {
        best = dd;
        seed = i;
      }
    }
  }
  if (seed < 0) return null;
  const stack = [seed];
  region[seed] = 1;
  while (stack.length) {
    const p = stack.pop()!;
    const x = p % w;
    for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) {
      if (q < 0 || q >= w * h || region[q] || d[q] < thr) continue;
      region[q] = 1;
      stack.push(q);
    }
  }
  const inRegion = (x: number, y: number): boolean => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    return xi >= 0 && yi >= 0 && xi < w && yi < h && region[yi * w + xi] === 1;
  };
  const lerp = (a: Vec2, b: Vec2, t: number): Vec2 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const reach = 2 * Math.max(...guesses.map((p, i) => Math.hypot(guesses[(i + 1) % 4][0] - p[0], guesses[(i + 1) % 4][1] - p[1])));
  const rnd = (() => {
    let a = 0x9e3779b9 >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();
  const sides: KeyQuadSide[] = [];
  const lines: Array<Line | null> = [];
  for (let i = 0; i < 4; i++) {
    const a = guesses[i];
    const b = guesses[(i + 1) % 4];
    const c = guesses[(i + 2) % 4];
    const e = guesses[(i + 3) % 4];
    const pts: Vec2[] = [];
    for (let k = 0; k < KEY_QUAD_RAYS; k++) {
      const t = (1 - KEY_QUAD_SPAN) / 2 + (KEY_QUAD_SPAN * (k + 0.5)) / KEY_QUAD_RAYS;
      // From near the opposite side across the whole screen and out past this side: whatever stands in front of the
      // middle (a man's head on the TV plate) does not stop the ray, only where the region last reaches counts.
      const onSide = lerp(a, b, t);
      const opposite = lerp(e, c, t);
      const from = lerp(onSide, opposite, 0.9);
      const dx = onSide[0] - opposite[0];
      const dy = onSide[1] - opposite[1];
      const len = Math.hypot(dx, dy);
      if (len < 4) continue;
      let last: Vec2 | null = null;
      let entered = false;
      for (let s = 0; s < reach; s += 0.5) {
        const x = from[0] + (dx / len) * s;
        const y = from[1] + (dy / len) * s;
        // A ray may start off the frame (a screen leaving it, the opposite side out): it counts from where it comes in.
        if (x < 0 || y < 0 || x > w - 1 || y > h - 1) {
          if (entered) break;
          continue;
        }
        entered = true;
        if (inRegion(x, y)) last = [x, y];
      }
      // A region that runs to the frame's border goes on past it: no outline there.
      // The outline lies half a step past the last sample in the region, on average (pixel centres at whole numbers).
      if (last && last[0] >= 1 && last[1] >= 1 && last[0] <= w - 2 && last[1] <= h - 2) pts.push([last[0] + (dx / len) * 0.25, last[1] + (dy / len) * 0.25]);
    }
    // RANSAC for the line most points lie on, then least squares on those.
    let bestIn: Vec2[] = [];
    for (let it = 0; it < 300 && pts.length >= 2; it++) {
      const p = pts[Math.floor(rnd() * pts.length)];
      const q = pts[Math.floor(rnd() * pts.length)];
      const ll = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (ll < 8) continue;
      const nx = -(q[1] - p[1]) / ll;
      const ny = (q[0] - p[0]) / ll;
      const inl = pts.filter((r) => Math.abs((r[0] - p[0]) * nx + (r[1] - p[1]) * ny) <= KEY_QUAD_TOL);
      if (inl.length > bestIn.length) bestIn = inl;
    }
    const line = pts.length >= KEY_QUAD_MIN_RAYS && bestIn.length >= Math.max(KEY_QUAD_MIN_RAYS, minShare * pts.length) ? fitLine(bestIn, KEY_QUAD_TOL) : null;
    lines.push(line);
    sides.push({ found: pts.length, inliers: bestIn.length, rms_px: line ? r2(line.rms) : null });
  }
  const absent = lines.map((l, i) => (l ? -1 : i)).filter((i) => i >= 0);
  if (absent.length > 1) return { corners: null, sides, lines };
  // One side not seen (a phone whose bottom runs out of the frame, a hand over it): its two corners are the guesses
  // moved onto the sides beside it, so the three sides the frame shows are the screen's own.
  const corners: Vec2[] = [];
  for (let i = 0; i < 4; i++) {
    const a = lines[(i + 3) % 4];
    const b = lines[i];
    if (a && b) {
      const m = intersectLines(a, b);
      if (!m) return { corners: null, sides, lines };
      corners.push(m);
    } else {
      const l = (a ?? b)!;
      const g = guesses[i];
      const t = (g[0] - l.c[0]) * l.dir[0] + (g[1] - l.c[1]) * l.dir[1];
      corners.push([l.c[0] + l.dir[0] * t, l.c[1] + l.dir[1] * t]);
    }
  }
  return absent.length ? { corners, sides, lines, missing: absent[0] } : { corners, sides, lines };
}

// ---------- any surface's own straight edges ----------

/** Positions along a side the edge is sampled at, over its middle SIDE_EDGE_SPAN (rounded corners and the corners themselves left out). */
const SIDE_EDGE_SAMPLES = 40;
const SIDE_EDGE_SPAN = 0.8;
/** A line is an edge as strong as the gradient across it on this share of the side (a hand over the rest, a glare at it). */
const SIDE_EDGE_KEEP = 0.65;
/** The weakest edge (gray levels per px, on SIDE_EDGE_KEEP of the side) the check reads. */
export const SIDE_EDGE_MIN = 8;
/** The side lies on its edge when that runs within this many px of both its ends. */
const SIDE_EDGE_ON_PX = 2;
/** An edge counts at this share of the clearest one's strength (a picture frame's inner edge beside its outer one). Weaker ridges (texture) never stand in for the side's edge when a clear one runs further out. */
const SIDE_EDGE_OWN_SHARE = 0.5;
/**
 * The quad is judged only where the pins follow the surface's edges: this many sides on their edge, of at least
 * SIDE_EDGE_JUDGE_CLEAR sides with a single clear edge. A region on a wall or a facade has no edge of its own, and an
 * edge near one of its sides says nothing about where it should be.
 */
const SIDE_EDGE_JUDGE_ON = 1;
const SIDE_EDGE_JUDGE_CLEAR = 3;
/** Another edge this strong (as a share), more than SIDE_EDGE_APART px from the clearest at both ends: no single edge (rows of windows). */
const SIDE_EDGE_RIVAL = 0.7;
const SIDE_EDGE_APART = 3;
/** The band searched on each side of a side: this share of the quad's shortest side, within [SIDE_EDGE_BAND_MIN, SIDE_EDGE_BAND_MAX] px. */
const SIDE_EDGE_BAND = 0.08;
/** The wider band the corner check falls back to when no side lies on an edge: pins pulled off the surface together (a quad 12 px off a 90 px screen) are looked for as far as this share of the shortest side. */
export const SIDE_EDGE_BAND_WIDE = 0.3;
export const SIDE_EDGE_BAND_MIN = 6;
export const SIDE_EDGE_BAND_MAX = 32;

export interface SideEdge {
  /**
   * on_edge: the side lies on a straight edge of its own. off: a single clear straight edge runs by it, and it misses
   * that edge. none: nothing to measure against (no clear edge, two as clear, the side mostly out of frame).
   */
  status: "on_edge" | "off" | "none";
  reason?: "faint" | "rival" | "outside";
  /** The edge on the side as pinned (within SIDE_EDGE_ON_PX of both ends), gray levels per px. */
  own: number;
  /** The clearest straight edge in the band: its strength, and where it passes the side's two ends (px along the outward normal, + out). */
  strength: number;
  offsets: [number, number];
  /** The line the side's corners are measured against: its own edge when on_edge, the clear edge when off. */
  line: Line | null;
  /** Another edge as clear runs apart from the side's in the band (a row of windows beside the one it lies on). */
  rival?: boolean;
}

/** The band (image px) a quad's sides are searched over for their own edges. */
export function sideEdgeBand(quad: Vec2[], scale = 1, wide = false): number {
  const shortest = Math.min(...quad.map((p, i) => Math.hypot(quad[(i + 1) % 4][0] - p[0], quad[(i + 1) % 4][1] - p[1])));
  return clamp((wide ? SIDE_EDGE_BAND_WIDE : SIDE_EDGE_BAND) * shortest, SIDE_EDGE_BAND_MIN * scale, SIDE_EDGE_BAND_MAX * scale);
}

/**
 * Whether each side of a quad (image px, index coordinates, UL, UR, LR, LL) lies on the surface's own straight
 * edge, for surfaces with no key colour to outline (a painting, a plate, a poster, a lit screen). Every straight
 * line within `band` px of the side (its two ends moved along the outward normal, 1 px steps, then 0.25 px) is scored by
 * the gradient across it, kept to one polarity on SIDE_EDGE_KEEP of the side, so an edge crossing the side at an angle
 * or a hand over a third of it does not count. The clearest line is the side's edge unless the side lies on one of its own
 * (a frame's inner edge beside the outer one); when another as clear runs apart from it (rows of windows on a facade) or
 * none is clear (a patch of wall), the side is not judged. Corners are where the adjacent sides' lines meet; the
 * offsets a side's ends are off by bound them when the next side is not judged. `judged`: the pins follow the
 * surface's edges (see SIDE_EDGE_JUDGE_ON), so a corner off them is an error and not a region drawn on a wall.
 */
export function quadSideEdges(gray: GrayImage, quad: Vec2[], band: number): { sides: SideEdge[]; corners: Array<{ at: Vec2 | null; off_px: number | null }>; judged: boolean } {
  const gr = sobel(gray);
  const { width: w, height: h } = gr;
  const cx = mean(quad.map((p) => p[0]));
  const cy = mean(quad.map((p) => p[1]));
  const K = SIDE_EDGE_SAMPLES;
  const us = Array.from({ length: K }, (_, k) => (1 - SIDE_EDGE_SPAN) / 2 + (SIDE_EDGE_SPAN * (k + 0.5)) / K);
  const g = new Float64Array(K);
  const kth = Math.floor((1 - SIDE_EDGE_KEEP) * K);
  const B = Math.max(1, Math.round(band));
  const sides: SideEdge[] = [];
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let n: Vec2 = len > 0 ? [(b[1] - a[1]) / len, -(b[0] - a[0]) / len] : [0, 0];
    if (((a[0] + b[0]) / 2 - cx) * n[0] + ((a[1] + b[1]) / 2 - cy) * n[1] < 0) n = [-n[0], -n[1]];
    const none = (reason: SideEdge["reason"], own = 0, strength = 0): SideEdge => ({ status: "none", reason, own: r2(own), strength: r2(strength), offsets: [0, 0], line: null });
    if (len < 16) {
      sides.push(none("faint"));
      continue;
    }
    // The line with its ends at da, db along n; the gradient across it at each sample, the strength kept to one polarity.
    const ends = (da: number, db: number): [Vec2, Vec2] => [
      [a[0] + n[0] * da, a[1] + n[1] * da],
      [b[0] + n[0] * db, b[1] + n[1] * db],
    ];
    const score = (da: number, db: number): number => {
      const [p, q] = ends(da, db);
      const ll = Math.hypot(q[0] - p[0], q[1] - p[1]);
      const mx = (q[1] - p[1]) / ll;
      const my = -(q[0] - p[0]) / ll;
      for (let k = 0; k < K; k++) {
        const x = p[0] + (q[0] - p[0]) * us[k];
        const y = p[1] + (q[1] - p[1]) * us[k];
        g[k] = x < 1 || y < 1 || x > w - 2 || y > h - 2 ? 0 : bilinear(gr.gx, w, h, x, y) * mx + bilinear(gr.gy, w, h, x, y) * my;
      }
      const s = Array.from(g).sort((u, v) => u - v);
      // At least SIDE_EDGE_KEEP of the samples rise by this much (or fall by it).
      return Math.max(0, s[kth], -s[K - 1 - kth]);
    };
    let inside = 0;
    for (const u of us) {
      const x = a[0] + (b[0] - a[0]) * u;
      const y = a[1] + (b[1] - a[1]) * u;
      if (x >= 1 && y >= 1 && x <= w - 2 && y <= h - 2) inside++;
    }
    if (inside < 0.6 * K) {
      sides.push(none("outside"));
      continue;
    }
    // Every line in the band, 1 px steps; the edges are its local peaks, each refined to 0.25 px.
    const N = 2 * B + 1;
    const grid = new Float64Array(N * N);
    for (let ia = 0; ia < N; ia++) for (let ib = 0; ib < N; ib++) grid[ia * N + ib] = score(ia - B, ib - B);
    const refine = (da: number, db: number, s: number): { da: number; db: number; s: number } => {
      let best = { da, db, s };
      for (let ea = -0.75; ea <= 0.75; ea += 0.25) {
        for (let eb = -0.75; eb <= 0.75; eb += 0.25) {
          const v = score(da + ea, db + eb);
          if (v > best.s) best = { da: da + ea, db: db + eb, s: v };
        }
      }
      return best;
    };
    let topS = 0;
    for (const v of grid) topS = Math.max(topS, v);
    const ownS = (() => {
      let m = 0;
      for (let ia = 0; ia < N; ia++) for (let ib = 0; ib < N; ib++) if (Math.abs(ia - B) <= SIDE_EDGE_ON_PX && Math.abs(ib - B) <= SIDE_EDGE_ON_PX) m = Math.max(m, grid[ia * N + ib]);
      return m;
    })();
    if (topS < SIDE_EDGE_MIN) {
      sides.push(none("faint", ownS, topS));
      continue;
    }
    const floor = Math.max(SIDE_EDGE_MIN, SIDE_EDGE_OWN_SHARE * topS);
    const peaks: Array<{ da: number; db: number; s: number }> = [];
    for (let ia = 0; ia < N; ia++) {
      for (let ib = 0; ib < N; ib++) {
        const v = grid[ia * N + ib];
        if (v < floor) continue;
        let peak = true;
        for (let ea = -1; ea <= 1 && peak; ea++) {
          for (let eb = -1; eb <= 1; eb++) {
            const ja = ia + ea;
            const jb = ib + eb;
            if ((ea || eb) && ja >= 0 && jb >= 0 && ja < N && jb < N && grid[ja * N + jb] > v) {
              peak = false;
              break;
            }
          }
        }
        if (peak) peaks.push(refine(ia - B, ib - B, v));
      }
    }
    const far = (c: { da: number; db: number }) => Math.max(Math.abs(c.da), Math.abs(c.db));
    // The side's edge: the clear one nearest it (a frame's inner edge it lies on, not the stronger outer one).
    const edge = peaks.reduce((m, c) => (far(c) < far(m) ? c : m), peaks[0]);
    const lineOf = (c: { da: number; db: number }): Line => {
      const [p, q] = ends(c.da, c.db);
      const ll = Math.hypot(q[0] - p[0], q[1] - p[1]);
      return { c: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], dir: [(q[0] - p[0]) / ll, (q[1] - p[1]) / ll], inliers: K, total: K, rms: 0 };
    };
    const out = { own: r2(ownS), strength: r2(topS), offsets: [r2(edge.da), r2(edge.db)] as [number, number] };
    const rival = peaks.some((c) => Math.abs(c.da - edge.da) > SIDE_EDGE_APART && Math.abs(c.db - edge.db) > SIDE_EDGE_APART && c.s >= SIDE_EDGE_RIVAL * edge.s);
    if (far(edge) <= SIDE_EDGE_ON_PX) {
      sides.push({ status: "on_edge", ...out, line: lineOf(edge), ...(rival ? { rival: true } : {}) });
      continue;
    }
    // Off it, with another as clear apart from it: which one was meant cannot be told.
    if (rival) {
      sides.push(none("rival", ownS, topS));
      continue;
    }
    sides.push({ status: "off", ...out, line: lineOf(edge) });
  }
  const corners = quad.map((p, k) => {
    const prev = sides[(k + 3) % 4];
    const next = sides[k];
    if (prev.line && next.line) {
      const m = intersectLines(prev.line, next.line);
      if (m) return { at: [r2(m[0]), r2(m[1])] as Vec2, off_px: r2(Math.hypot(m[0] - p[0], m[1] - p[1])) };
    }
    // Only one side judged: its end's offset (along its normal) is what is known of the corner.
    const known = [prev.status !== "none" ? Math.abs(prev.offsets[1]) : null, next.status !== "none" ? Math.abs(next.offsets[0]) : null].filter((v): v is number => v !== null);
    return { at: null, off_px: known.length ? r2(Math.max(...known)) : null };
  });
  const on = sides.filter((s) => s.status === "on_edge").length;
  const clear = sides.filter((s) => s.status !== "none").length;
  return { sides, corners, judged: on >= SIDE_EDGE_JUDGE_ON && clear >= SIDE_EDGE_JUDGE_CLEAR };
}

/** Corners further than this (comp px) from a key screen's own, on the measured frame nearest the reference, are refused. */
export const CORNER_OFF_PX = 4;
/**
 * Corners run with the surface's lines (vanish.ts) when no side turns more than this to meet its family's vanishing
 * point: a point read twice moves about half a degree (a 534 px side's ends 2.3 px on the HD facade).
 */
const LINES_AGREE_DEG = 0.75;

// ---------- the corner check over the whole shot ----------
// FIRST VALUES TO BE TUNED ON REAL PLATES (the design's numbers; nothing here was measured on footage yet).

/** Away from the reference frame, the call is refused when more than this share of the judged frames have a corner over CORNER_OFF_PX off. */
export const CORNER_REFUSE_SHARE = 0.25;
/** ... or when any judged frame has a corner more than this many comp px off. */
export const CORNER_REFUSE_MAX_PX = 12;
/** More than this share of the checked frames with no readable edge of their own: the corners could not be verified. */
export const CORNER_UNJUDGED_SHARE = 0.5;
/** The corner check looks at one frame per this many seconds by default (check_every_s), within these bounds. */
export const CORNER_FRAMES_MIN = 8;
export const CORNER_FRAMES_MAX = 24;

/** One frame's corners against the surface's own: how far off, by which measure. */
export interface CornerFrame {
  time: number;
  source: "outline" | "edges" | "lines";
  max_px: number;
  per_corner: Array<number | null>;
  measured: Array<Vec2 | null>;
  sides?: string[];
  lines_px?: number;
  lines_turn_deg?: number;
}

/**
 * The frames the corner check renders: n = clamp(ceil(span / every_s), 8, 24) frames spread evenly over the
 * solved frames (never more than there are), and the frame nearest the reference. `times` are the solved
 * frames' times, ascending.
 */
export function planCornerTimes(o: { times: number[]; refTime: number; everyS: number }): number[] {
  const all = o.times;
  if (all.length === 0) return [];
  const span = all[all.length - 1] - all[0];
  const n = Math.min(all.length, clamp(Math.ceil(span / Math.max(0.05, o.everyS)), CORNER_FRAMES_MIN, CORNER_FRAMES_MAX));
  const picked = new Set<number>();
  for (let k = 0; k < n; k++) {
    const target = n === 1 ? all[0] : all[0] + (span * k) / (n - 1);
    picked.add(all.reduce((b, v) => (Math.abs(v - target) < Math.abs(b - target) ? v : b), all[0]));
  }
  picked.add(all.reduce((b, v) => (Math.abs(v - o.refTime) < Math.abs(b - o.refTime) ? v : b), all[0]));
  return [...picked].sort((a, b) => a - b);
}

/** Whether every pinned corner lies inside the comp's frame. */
export function cornersInsideComp(quad: Vec2[], width: number, height: number): boolean {
  return quad.every((p) => p[0] >= 0 && p[0] <= width && p[1] >= 0 && p[1] <= height);
}

export interface CornerAssessment {
  verdict: "pass" | "warn" | "refuse" | "not_verified";
  /** Judged frames, and those of them over CORNER_OFF_PX (frames whose "edges" are the surface's texture do not count). */
  judged: number;
  over: CornerFrame[];
  worst: CornerFrame | null;
  /** Why it refuses: the share of judged frames over CORNER_OFF_PX, or one frame over CORNER_REFUSE_MAX_PX. */
  reason: "share" | "max_px" | null;
  unjudged: number;
  checked: number;
  /** Frames that were to be rendered for the check and were not (budget, AE blocked, a failed render). */
  unrendered: number;
  /** What judged the corners: the key screen's outline ("key"), the straight edges of the surface's sides ("edges"), its line families ("lines"); null when no frame was judged. */
  method: "key" | "edges" | "lines" | null;
}

/** The method most of the judged frames were measured by. */
export function cornerMethod(frames: CornerFrame[]): "key" | "edges" | "lines" | null {
  const n = { key: 0, edges: 0, lines: 0 };
  for (const f of frames) n[f.source === "outline" ? "key" : f.source]++;
  const best = (Object.keys(n) as Array<keyof typeof n>).reduce((m, k) => (n[k] > n[m] ? k : m), "key");
  return frames.length ? best : null;
}

/**
 * Judges the corner check of a whole shot. `frames` are the judged frames (a corner could be measured), `unjudged`
 * the checked frames with no readable edge of their own, `unrendered` the frames the check could not render.
 * More than 25% of the judged frames over 4 px, or any frame over 12 px: refuse. Some over 4 px: warn. More than
 * half the checked frames unjudged, or frames left unrendered: not_verified. `linesAgree`: the corners run with the
 * surface's own lines at the reference, so an "edges" frame is taken for texture and not counted.
 */
export function assessCorners(o: { frames: CornerFrame[]; unjudged: number; unrendered: number; linesAgree?: boolean }): CornerAssessment {
  const judged = o.frames.length;
  const counted = o.frames.filter((x) => !(o.linesAgree && x.source === "edges"));
  const over = counted.filter((x) => x.max_px > CORNER_OFF_PX);
  const worst = counted.length ? counted.reduce((m, x) => (x.max_px > m.max_px ? x : m), counted[0]) : null;
  const checked = judged + o.unjudged;
  const base = { judged, over, worst, unjudged: o.unjudged, checked, unrendered: o.unrendered, method: cornerMethod(o.frames) };
  if (judged > 0 && over.length > CORNER_REFUSE_SHARE * judged) return { ...base, verdict: "refuse", reason: "share" };
  if (worst && worst.max_px > CORNER_REFUSE_MAX_PX) return { ...base, verdict: "refuse", reason: "max_px" };
  if (o.unrendered > 0 || checked === 0 || o.unjudged > CORNER_UNJUDGED_SHARE * checked) return { ...base, verdict: "not_verified", reason: null };
  if (over.length > 0) return { ...base, verdict: "warn", reason: null };
  return { ...base, verdict: "pass", reason: null };
}

/** Frames of a track the perspective is solved over (the reference one among them). */
const PERSPECTIVE_FRAMES = 9;
/** An insert's aspect this far from the solved one (as a share) is worth a note. */
const PERSPECTIVE_ASPECT_NOTE = 0.05;

/** The perspective solve as a tool reports it. */
export function perspectiveOut(p: PerspectiveSolve): Record<string, unknown> {
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    frames: p.frames,
    focal_px: p.focal_px === null ? null : Math.round(p.focal_px),
    focal_source: p.focal_source,
    fov_h_deg: p.fov_h_deg === null ? null : Math.round(p.fov_h_deg * 10) / 10,
    focal_mm_full_frame: p.focal_mm_full_frame === null ? null : Math.round(p.focal_mm_full_frame * 10) / 10,
    aspect: r3(p.aspect),
    ...(p.focal_source === "assumed" ? { aspect_range: [r3(p.aspect_range[0]), r3(p.aspect_range[1])] } : {}),
    ...(p.frames >= 3 ? { aspect_spread_pct: Math.round(p.aspect_spread * 1000) / 10, consistent: p.consistent, ...(p.worst ? { worst: { time: Math.round(p.worst.time * 1e4) / 1e4, aspect: r3(p.worst.aspect) } } : {}) } : {}),
  };
}

/** What a perspective solve says to the agent: the lens when found, a drift across frames, an insert of another aspect. */
export function perspectiveNotes(p: PerspectiveSolve, insertAspect?: number): string[] {
  const notes: string[] = [];
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  if (p.focal_source === "frames") notes.push(`The corners over ${p.frames} frames agree on one lens: ${Math.round(p.focal_px!)} px (${Math.round(p.fov_h_deg! * 10) / 10} degrees across, ${Math.round(p.focal_mm_full_frame!)} mm full-frame), at which the surface is ${r3(p.aspect)} wide for 1 high.`);
  else if (p.focal_source === "known_aspect") notes.push(`With the surface ${r3(insertAspect!)} wide for 1 high, the lens is ${Math.round(p.focal_px!)} px (${Math.round(p.fov_h_deg! * 10) / 10} degrees across, ${Math.round(p.focal_mm_full_frame!)} mm full-frame).`);
  else notes.push(`The corners do not tell the lens (one pair of sides runs nearly parallel in every frame): at a normal lens the surface is ${r3(p.aspect)} wide for 1 high, ${r3(p.aspect_range[0])}-${r3(p.aspect_range[1])} for half to double that focal length. Give insert_aspect when the panel's ratio is known.`);
  if (p.frames >= 3 && !p.consistent) notes.push(`The corners do not hold as one rectangle over the shot: their proportions drift ${Math.round(p.aspect_spread * 1000) / 10}% (over ${Math.round(PERSPECTIVE_CONSISTENT * 100)}% is more than a track's noise), worst at ${Math.round(p.worst!.time * 100) / 100} s. A corner is off, or the track slips there.`);
  if (insertAspect && p.focal_source === "frames" && Math.abs(p.aspect / insertAspect - 1) > PERSPECTIVE_ASPECT_NOTE) notes.push(`The insert is ${r3(insertAspect)} wide for 1 high but the corners make the surface ${r3(p.aspect)}: either a corner is off or the insert would be stretched ${Math.round(Math.abs(p.aspect / insertAspect - 1) * 100)}%.`);
  return notes;
}

// ---------- aspect ratio ----------

type V3 = [number, number, number];
const cross3 = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export interface AspectEstimate {
  /** Width over height of the real rectangle. */
  aspect: number;
  /** The aspect for focal lengths 0.7x to 1.43x the estimated one (0.5x to 3x the comp width for assumed_focal). */
  range: [number, number];
  method: "perspective" | "edge_lengths" | "assumed_focal";
  /** The focal length the estimate came out at, in comp pixels (null without perspective). */
  focal_px: number | null;
  /** The plain ratio of the mean horizontal to the mean vertical edge length. */
  edge_ratio: number;
  /** The nearest familiar ratio when within 4%. */
  common_ratio: { name: string; value: number } | null;
}

const COMMON_RATIOS: Array<[string, number]> = [
  ["1:1", 1],
  ["5:4", 5 / 4],
  ["4:3", 4 / 3],
  ["3:2", 3 / 2],
  ["16:10", 16 / 10],
  ["16:9", 16 / 9],
  ["2:1", 2],
  ["21:9", 21 / 9],
  ["2.39:1", 2.39],
  ["4:5", 4 / 5],
  ["3:4", 3 / 4],
  ["2:3", 2 / 3],
  ["10:16", 10 / 16],
  ["9:16", 9 / 16],
  ["9:21", 9 / 21],
];

export function nearestCommonRatio(aspect: number): { name: string; value: number } | null {
  let best: { name: string; value: number } | null = null;
  let bestErr = Infinity;
  for (const [name, value] of COMMON_RATIOS) {
    const err = Math.abs(aspect - value) / value;
    if (err < bestErr) {
      bestErr = err;
      best = { name, value };
    }
  }
  return best && bestErr <= 0.04 ? best : null;
}

/**
 * The true width / height of a rectangle seen in perspective, from its four
 * corners [UL, UR, LR, LL] in pixels (Zhang and He, "Whiteboard scanning and
 * image enhancement", 2007). Square pixels and a principal point at `principal`
 * (the picture centre) are assumed; the focal length falls out of the corners
 * themselves. One view cannot pin the focal length down exactly, so the result
 * carries the aspect for focal lengths 0.7x to 1.43x the estimate as a range.
 * Without perspective (a parallelogram) the focal length is unknowable and the
 * ratio of the mean edge lengths is the answer. When one vanishing point is at or
 * near infinity (within corner noise; a screen turned about the vertical axis by
 * a level camera) the focal length cannot be solved: method "assumed_focal" takes
 * the comp width as the focal length and the range spans 0.5x to 3x of it.
 */
export function estimateAspect(corners: Vec2[], principal: Vec2): AspectEstimate {
  const [ul, ur, lr, ll] = corners;
  const m1: V3 = [ul[0], ul[1], 1];
  const m2: V3 = [ur[0], ur[1], 1];
  const m3: V3 = [ll[0], ll[1], 1];
  const m4: V3 = [lr[0], lr[1], 1];
  const horizontal = (Math.hypot(ur[0] - ul[0], ur[1] - ul[1]) + Math.hypot(lr[0] - ll[0], lr[1] - ll[1])) / 2;
  const vertical = (Math.hypot(ll[0] - ul[0], ll[1] - ul[1]) + Math.hypot(lr[0] - ur[0], lr[1] - ur[1])) / 2;
  const edgeRatio = vertical > 0 ? horizontal / vertical : 1;
  const plain = (method: AspectEstimate["method"]): AspectEstimate => ({
    aspect: edgeRatio,
    range: [edgeRatio, edgeRatio],
    method,
    focal_px: null,
    edge_ratio: edgeRatio,
    common_ratio: nearestCommonRatio(edgeRatio),
  });
  const k2 = dot3(cross3(m1, m4), m3) / dot3(cross3(m2, m4), m3);
  const k3 = dot3(cross3(m1, m4), m2) / dot3(cross3(m3, m4), m2);
  if (!Number.isFinite(k2) || !Number.isFinite(k3)) return plain("edge_lengths");
  const n2: V3 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]];
  const n3: V3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]];
  const [u0, v0] = principal;
  // q(n, f) = n' A^-T A^-1 n with A = [[f 0 u0] [0 f v0] [0 0 1]]; f = Infinity drops the first term.
  const q = (n: V3, f: number): number => ((n[0] - u0 * n[2]) ** 2 + (n[1] - v0 * n[2]) ** 2) / (f * f) + n[2] * n[2];
  const aspectAt = (f: number): number => Math.sqrt(q(n2, f) / q(n3, f));
  const denom = n2[2] * n3[2];
  const diag = Math.hypot(2 * u0, 2 * v0);
  // The focal length could not be solved (one vanishing point at or near infinity, as for a screen turned about the
  // vertical axis with a level camera, or noise pushed it out of reach). That is NOT the same as "no perspective":
  // use a prior focal length (the comp width, a full-frame-like lens) and report the aspect over a wide band.
  const assumed = (): AspectEstimate => {
    const f0 = Math.max(1, 2 * u0);
    const est0 = aspectAt(f0);
    const ends0 = [est0, aspectAt(f0 * 0.5), aspectAt(f0 * 3)].filter((v) => Number.isFinite(v) && v > 0);
    if (!Number.isFinite(est0) || !(est0 > 0)) return plain("edge_lengths");
    return {
      aspect: est0,
      range: [Math.min(...ends0), Math.max(...ends0)],
      method: "assumed_focal",
      focal_px: null,
      edge_ratio: edgeRatio,
      common_ratio: nearestCommonRatio(est0),
    };
  };
  // A true parallelogram: both vanishing points at infinity.
  if (Math.abs(n2[2]) < 1e-9 && Math.abs(n3[2]) < 1e-9) return plain("edge_lengths");
  if (Math.abs(denom) < 1e-9) return assumed();
  // Corner noise of about 2 px on the shortest edge leaves n[2] = k - 1 at roughly 2 / edge even for a vanishing point at
  // infinity, so a value below that cannot tell a distant vanishing point from none: treat the focal length as unknown.
  const minEdge = Math.min(...corners.map((p, i) => Math.hypot(corners[(i + 1) % 4][0] - p[0], corners[(i + 1) % 4][1] - p[1])));
  const nearZero = minEdge > 0 ? Math.max(0.003, 2 / minEdge) : 0.003;
  if (Math.min(Math.abs(n2[2]), Math.abs(n3[2])) < nearZero) return assumed();
  const f2 = -(n2[0] * n3[0] - (n2[0] * n3[2] + n2[2] * n3[0]) * u0 + denom * u0 * u0 + (n2[1] * n3[1] - (n2[1] * n3[2] + n2[2] * n3[1]) * v0 + denom * v0 * v0)) / denom;
  if (!(f2 > 0) || !Number.isFinite(f2)) return assumed();
  const f = Math.sqrt(f2);
  if (diag > 0 && (f < 0.3 * diag || f > 6 * diag)) return assumed();
  const est = aspectAt(f);
  if (!Number.isFinite(est) || !(est > 0)) return assumed();
  const ends = [est, aspectAt(f * 0.7), aspectAt(f * 1.43)].filter((v) => Number.isFinite(v) && v > 0);
  return {
    aspect: est,
    range: [Math.min(...ends), Math.max(...ends)],
    method: "perspective",
    focal_px: f,
    edge_ratio: edgeRatio,
    common_ratio: nearestCommonRatio(est),
  };
}

// ---------- quads ----------

export function quadMetrics(c: Vec2[]): { ok: boolean; reason?: string; area_px: number; edge_lengths_px: number[] } {
  const chk = quadCheck(c);
  return {
    ok: chk.ok,
    ...(chk.reason ? { reason: chk.reason } : {}),
    area_px: polygonArea(c),
    edge_lengths_px: c.map((p, i) => r2(Math.hypot(c[(i + 1) % 4][0] - p[0], c[(i + 1) % 4][1] - p[1]))),
  };
}

/** A snapped quad smaller than this share of the comp's area is not a screen. */
export const MIN_QUAD_AREA_SHARE = 0.0005;
/** ... and neither is one with a side shorter than this (comp px). */
export const MIN_QUAD_EDGE_PX = 6;
/** Two rectangles compete when at least 3 of their 4 corners are this far apart (comp px) and the inner lies inside the outer. */
export const RIVAL_RECT_APART_PX = 3;

/** Why snapped corners (comp px) are not a convex quad of sensible size, or null when they are. */
export function cornersProblem(corners: Vec2[], width: number, height: number): string | null {
  const q = quadMetrics(corners);
  if (!q.ok) return `the snapped corners do not make a convex quad (${q.reason ?? "self-intersecting or folded"})`;
  const share = q.area_px / Math.max(1, width * height);
  if (share < MIN_QUAD_AREA_SHARE) return `the snapped quad covers ${r2(q.area_px)} px2, under ${MIN_QUAD_AREA_SHARE * 100}% of the comp`;
  const shortest = Math.min(...q.edge_lengths_px);
  if (shortest < MIN_QUAD_EDGE_PX) return `the snapped quad has a side of ${r2(shortest)} px, under ${MIN_QUAD_EDGE_PX} px`;
  return null;
}

/**
 * Whether the outermost-ridge snap and the innermost-ridge snap (image px, one CornerSnap per corner) are two
 * different rectangles: every corner of both found on two edge lines, both convex, the inner one inside the outer
 * and at least 3 corners `RIVAL_RECT_APART_PX` or more apart. Then the search area holds a display's own edge and a
 * body or bezel edge, and "the outermost" is not necessarily the screen.
 */
export function competingRectangles(outer: CornerSnap[], inner: CornerSnap[], scale: number): { two: boolean; apart_px: number[] } {
  const apart = outer.map((c, i) => Math.hypot(c.snapped[0] - inner[i].snapped[0], c.snapped[1] - inner[i].snapped[1]) / scale);
  const lines = outer.every((c) => c.method === "edge_intersection") && inner.every((c) => c.method === "edge_intersection");
  if (!lines) return { two: false, apart_px: apart.map(r2) };
  const o = outer.map((c) => c.snapped);
  const n = inner.map((c) => c.snapped);
  const convex = quadCheck(o).ok && quadCheck(n).ok;
  const inside = n.every((p) => insideConvex(o, p));
  const far = apart.filter((d) => d >= RIVAL_RECT_APART_PX).length >= 3;
  return { two: convex && inside && far, apart_px: apart.map(r2) };
}

/**
 * The quad [UL, UR, LR, LL] with each edge pushed outward by `pct` percent of the screen's width (left,
 * right) or height (top, bottom), through the quad's own perspective: what CC Power Pin's Expansion (%)
 * Top / Left / Right / Bottom do (measured on AE 27.0: Top 10 on a 400 px layer moved its top edge 40 px).
 * The pin maps the insert's rectangle onto the quad, so its edges, grown by pct of their length in the
 * insert's own space, land here. Scaled about the centroid when the quad has no perspective solution.
 */
export function expandQuad(q: Vec2[], pct: number): Vec2[] {
  if (!(pct !== 0)) return q.map((p) => [p[0], p[1]] as Vec2);
  const e = pct / 100;
  const unit: Vec2[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const sol = solveModel("perspective", unit, q);
  if (sol) {
    const grown: Vec2[] = [[-e, -e], [1 + e, -e], [1 + e, 1 + e], [-e, 1 + e]];
    const out = grown.map((u) => applyH(sol.H, u));
    if (out.every((p) => p !== null)) return out as Vec2[];
  }
  return scaleQuad(q, 1 + 2 * e);
}

/** The quad scaled about its centroid. */
export function scaleQuad(q: Vec2[], k: number): Vec2[] {
  const cx = mean(q.map((p) => p[0]));
  const cy = mean(q.map((p) => p[1]));
  return q.map((p) => [cx + (p[0] - cx) * k, cy + (p[1] - cy) * k] as Vec2);
}

export function insideConvex(q: Vec2[], p: Vec2): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const cr = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    const s = cr > 0 ? 1 : cr < 0 ? -1 : 0;
    if (s !== 0) {
      if (sign === 0) sign = s;
      else if (s !== sign) return false;
    }
  }
  return true;
}

export interface Excursions {
  frames_checked: number;
  /** Frames with no solved motion, left out of the rest. */
  frames_unsolved: number;
  frames_outside: number;
  first_outside_time: number | null;
  last_outside_time: number | null;
  /** Per corner (UL, UR, LR, LL): frames on which it lies outside the comp. */
  per_corner: number[];
  /** Frames on which the moved quad is folded or not convex. */
  frames_folded: number;
  /** The smallest distance from a corner to the comp's edge over the track (negative when outside). */
  min_margin_px: number | null;
}

/** Where the corners go along a track that has been re-based so its reference frame is the identity. */
export function cornerExcursions(track: PlanarTrack, corners: Vec2[], size: Vec2): Excursions {
  const out: Excursions = { frames_checked: 0, frames_unsolved: 0, frames_outside: 0, first_outside_time: null, last_outside_time: null, per_corner: [0, 0, 0, 0], frames_folded: 0, min_margin_px: null };
  for (const f of track.frames) {
    if (!f.ok || !f.H) {
      out.frames_unsolved++;
      continue;
    }
    const q = corners.map((c) => applyH(f.H as Mat3, c));
    if (q.some((p) => p === null)) {
      out.frames_unsolved++;
      continue;
    }
    out.frames_checked++;
    const pts = q as Vec2[];
    let outside = false;
    pts.forEach((p, k) => {
      const margin = Math.min(p[0], p[1], size[0] - p[0], size[1] - p[1]);
      out.min_margin_px = out.min_margin_px === null ? margin : Math.min(out.min_margin_px, margin);
      if (margin < 0) {
        out.per_corner[k]++;
        outside = true;
      }
    });
    if (outside) {
      out.frames_outside++;
      if (out.first_outside_time === null) out.first_outside_time = f.time;
      out.last_outside_time = f.time;
    }
    if (!quadCheck(pts).ok) out.frames_folded++;
  }
  return out;
}

// ---------- tracking points on the plane ----------

export interface SuggestedPoint {
  /** Comp pixels. */
  x: number;
  y: number;
  score: number;
  contrast: number;
  zone: "inside" | "bezel";
}

/**
 * Better points to track than the corners themselves (glare, fingers): the
 * strongest Shi-Tomasi corners of the slightly blurred frame inside the quad
 * grown by 6% (so the bezel is included), spread out, each passing the tracker's
 * contrast test. The same picker as ae_track_multi's auto_points.
 */
export function suggestPoints(gray: GrayImage, quadComp: Vec2[], o: { scale: number; count: number; patchSize: number }): SuggestedPoint[] {
  const grown = scaleQuad(quadComp, 1.06);
  const mask = rasterizePolygon(gray.width, gray.height, grown.map((p) => [p[0] * o.scale, p[1] * o.scale] as [number, number]), 0);
  const patchImg = Math.max(9, Math.round(o.patchSize * o.scale) | 1);
  const shortest = Math.min(...quadComp.map((p, i) => Math.hypot(quadComp[(i + 1) % 4][0] - p[0], quadComp[(i + 1) % 4][1] - p[1])));
  const minDist = Math.max(o.patchSize, shortest / 5) * o.scale;
  const feats = goodFeatures(boxBlurGray(gray, 1), mask, { count: o.count, minDistancePx: minDist, patchSize: patchImg });
  return feats.map((f) => {
    const p: Vec2 = [(f.x + 0.5) / o.scale, (f.y + 0.5) / o.scale];
    return { x: r2(p[0]), y: r2(p[1]), score: r2(f.score), contrast: r2(f.std), zone: insideConvex(quadComp, p) ? ("inside" as const) : ("bezel" as const) };
  });
}

// ---------- measuring the plate ----------

/** Quantiles (0..1) of Rec. 709 luma of the encoded pixels under a mask >= 0.5, and how many pixels that was. */
export function lumaQuantiles(img: RgbaImage, mask: Float32Array, qs: number[], opts: { minAlpha?: number } = {}): { values: number[]; pixels: number } {
  const hist = new Uint32Array(256);
  let total = 0;
  const minAlpha = opts.minAlpha ?? 0;
  for (let k = 0; k < img.width * img.height; k++) {
    if (mask[k] < 0.5) continue;
    const i = k * 4;
    if (img.data[i + 3] < minAlpha) continue;
    hist[Math.min(255, Math.round(0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2]))]++;
    total++;
  }
  const values = qs.map((q) => {
    if (total === 0) return 0;
    const target = q * total;
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) return i / 255;
    }
    return 1;
  });
  return { values, pixels: total };
}

/** A white of its own: pixels this near the measured white (a share of it) and this close to neutral (chroma over value) ... */
const WHITE_NEAR = 0.85;
const WHITE_NEUTRAL = 0.18;
/** ... over this share of the surface, and the surface is lit print (a plate's ground, a sign's, paper), not a picture. */
export const WHITE_SHARE_MIN = 0.15;

/**
 * Whether a surface's one colour is a keying screen's: green or blue over red. sampleKey takes any one saturated
 * colour (a red card can be tracked); a painting with a wide pink sky passed it on the HD easel plate and lost its
 * level match.
 */
export function isKeyHue(rgb: [number, number, number]): boolean {
  const [r, g, b] = rgb;
  return (g >= b && g > 1.15 * r) || (b > g && b > 1.15 * r);
}

/**
 * The share of the masked pixels that are the surface's own white: near-neutral (a lit white takes the light's tint
 * a little) and within WHITE_NEAR of the measured white (luma, 0..1). A licence plate's ground or a sign's is most of
 * it; a picture on a screen, whose brightest pixels are a few highlights, has little.
 */
export function whiteShare(img: RgbaImage, mask: Float32Array, white: number): number {
  let n = 0;
  let k = 0;
  for (let p = 0; p < img.width * img.height; p++) {
    if (mask[p] < 0.5) continue;
    const i = p * 4;
    const r = img.data[i];
    const g = img.data[i + 1];
    const b = img.data[i + 2];
    n++;
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (y >= WHITE_NEAR * white && mx > 0 && (mx - mn) / mx <= WHITE_NEUTRAL) k++;
  }
  return n ? k / n : 0;
}

export interface EdgeSigma {
  /** Gaussian sigma of the edge in comp pixels, after taking out the snapshot's own softening. Null when it could not be measured. */
  sigma_px: number | null;
  /** The raw figure before that correction. */
  sigma_measured_px: number | null;
  /** Step height, gray levels. */
  contrast: number;
  samples: number;
  reason?: string;
}

/**
 * How soft the quad's edge is: the profile across each side (24 positions on
 * the middle 60%), each aligned on its steepest point and flipped to rise, is
 * averaged; the 10-90% rise over 2.563 is the sigma of a Gaussian-blurred step.
 * A snapshot at `scale` image px per comp px is itself area-averaged (about
 * 0.29 image px of sigma), taken out in quadrature. `quadImg` is in image index
 * coordinates; the sides are searched +-6 px around it.
 */
export function quadEdgeSigma(gray: GrayImage, quadImg: Vec2[], scale: number): EdgeSigma {
  const half = 6;
  const step = 0.5;
  const n = Math.round((2 * half) / step) + 1;
  const acc = new Float64Array(n);
  const cnt = new Float64Array(n);
  const { width: w, height: h } = gray;
  const cx = mean(quadImg.map((p) => p[0]));
  const cy = mean(quadImg.map((p) => p[1]));
  let used = 0;
  for (let i = 0; i < 4; i++) {
    const a = quadImg[i];
    const b = quadImg[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 8) continue;
    let nx = (b[1] - a[1]) / len;
    let ny = -(b[0] - a[0]) / len;
    if (((a[0] + b[0]) / 2 - cx) * nx + ((a[1] + b[1]) / 2 - cy) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
    for (let s = 0; s < 24; s++) {
      const u = 0.2 + (0.6 * (s + 0.5)) / 24;
      const px = a[0] + (b[0] - a[0]) * u;
      const py = a[1] + (b[1] - a[1]) * u;
      if (px - half * 2 < 1 || py - half * 2 < 1 || px + half * 2 > w - 2 || py + half * 2 > h - 2) continue;
      const prof = new Float64Array(n);
      for (let j = 0; j < n; j++) {
        const d = -half + j * step;
        prof[j] = bilinear(gray.data, w, h, px + nx * d, py + ny * d);
      }
      let jm = -1;
      let best = 0;
      let signed = 0;
      for (let j = 1; j < n - 1; j++) {
        const g = prof[j + 1] - prof[j - 1];
        if (Math.abs(g) > best) {
          best = Math.abs(g);
          signed = g;
          jm = j;
        }
      }
      if (jm < 0 || best < 2) continue;
      const sgn = signed < 0 ? -1 : 1;
      const mid = Math.floor(n / 2);
      for (let k = 0; k < n; k++) {
        const j = jm + (k - mid);
        if (j < 0 || j >= n) continue;
        acc[k] += sgn * prof[j];
        cnt[k]++;
      }
      used++;
    }
  }
  if (used < 8) return { sigma_px: null, sigma_measured_px: null, contrast: 0, samples: used, reason: "too few clean edge profiles (the edge is flat, or too close to the frame's border)" };
  const avg: number[] = [];
  for (let k = 0; k < n; k++) avg.push(cnt[k] > 0 ? acc[k] / cnt[k] : NaN);
  const ok = avg.map((v, k) => (cnt[k] >= used * 0.5 ? k : -1)).filter((k) => k >= 0);
  if (ok.length < 8) return { sigma_px: null, sigma_measured_px: null, contrast: 0, samples: used, reason: "the profiles do not line up" };
  const lo = mean(ok.slice(0, 3).map((k) => avg[k]));
  const hi = mean(ok.slice(-3).map((k) => avg[k]));
  const contrast = hi - lo;
  if (contrast < 6) return { sigma_px: null, sigma_measured_px: null, contrast: r2(contrast), samples: used, reason: "the step is under 6 gray levels, too faint to read a softness from" };
  const norm = ok.map((k) => (avg[k] - lo) / contrast);
  const cross = (level: number): number | null => {
    for (let i = 1; i < ok.length; i++) {
      if (norm[i - 1] < level && norm[i] >= level) {
        const t = (level - norm[i - 1]) / (norm[i] - norm[i - 1]);
        return ok[i - 1] + t * (ok[i] - ok[i - 1]);
      }
    }
    return null;
  };
  const d10 = cross(0.1);
  const d90 = cross(0.9);
  if (d10 === null || d90 === null || d90 <= d10) return { sigma_px: null, sigma_measured_px: null, contrast: r2(contrast), samples: used, reason: "the averaged profile is not a clean step" };
  const sigmaImg = ((d90 - d10) * step) / 2.563;
  const measured = sigmaImg / scale;
  const sampling = 0.289 / scale;
  return { sigma_px: r3(Math.sqrt(Math.max(0, measured * measured - sampling * sampling))), sigma_measured_px: r3(measured), contrast: r2(contrast), samples: used };
}

// ---------- the look ----------

export interface LevelsPlan {
  skip: boolean;
  reason?: string;
  in_black: number;
  in_white: number;
  out_black: number;
  out_white: number;
  notes: string[];
}

/**
 * Levels that put the insert's blacks on the screen's. All figures are fractions
 * of full white (0..1) in the PROJECT's working space: measured values are
 * sRGB-encoded, so with linear blending they are converted to linear light.
 * Output Black is the plate's black; Input Black is the insert's own black (0
 * unless measured or given); Output White stays at 1 unless `whiteMode` is
 * 'match', because a dark old picture says nothing about how bright the screen can go.
 */
export function planLevels(m: { plateBlack: number; plateWhite: number; insertBlack: number; insertWhite: number; whiteMode: "keep" | "match"; linear: boolean }): LevelsPlan {
  const notes: string[] = [];
  let outBlack = clamp(m.plateBlack, 0, 1);
  if (outBlack > 0.5) {
    outBlack = 0.5;
    notes.push(`The plate's measured screen black (${r3(m.plateBlack)}) is over 0.5, which is a picture, not a black level: Output Black was capped at 0.5.`);
  }
  let inBlack = clamp(m.insertBlack, 0, 0.5);
  let inWhite = clamp(m.insertWhite, 0, 1);
  if (inWhite < inBlack + 0.25) inWhite = 1;
  let outWhite = 1;
  if (m.whiteMode === "match") outWhite = clamp(m.plateWhite, outBlack + 0.25, 1);
  const conv = (v: number): number => (m.linear ? srgbToLinear(v) : v);
  const plan = { in_black: conv(inBlack), in_white: conv(inWhite), out_black: conv(outBlack), out_white: conv(outWhite) };
  if (m.linear) notes.push("The working space is linearized: the sRGB-encoded measurements were converted to linear light for Levels.");
  const skip = plan.out_black < 0.004 && plan.in_black < 0.004 && plan.in_white > 0.996 && plan.out_white > 0.996;
  return { skip, ...(skip ? { reason: "the screen's black is already at the insert's black (both under 0.4%), so Levels would change nothing" } : {}), ...plan, notes };
}

/**
 * The size of the insert comp. The source sits in it at 100% and centred, so the
 * comp does the fitting: 'fill' is the largest rectangle of the screen's aspect
 * inside the source (the overflow is cropped), 'fit' the smallest one around it
 * (the rest is empty). Whole pixels between 4 and 30000.
 */
export function insertCompSize(src: { width: number; height: number }, aspect: number, fit: "fill" | "fit"): [number, number] {
  const sa = src.width / src.height;
  let w: number;
  let h: number;
  if (fit === "fill") {
    if (sa > aspect) {
      h = src.height;
      w = h * aspect;
    } else {
      w = src.width;
      h = w / aspect;
    }
  } else if (sa > aspect) {
    w = src.width;
    h = w / aspect;
  } else {
    h = src.height;
    w = h * aspect;
  }
  return [clamp(Math.round(w), 4, 30000), clamp(Math.round(h), 4, 30000)];
}

// ---------- the pin keys ----------

export interface InsertKeys {
  times: number[];
  /** The corners where the track puts them, in the insert layer's own space. */
  exact: { ul: Vec2[]; ur: Vec2[]; ll: Vec2[]; lr: Vec2[] };
  /** The same corners with each edge pushed outward by the expansion (expandQuad), as CC Power Pin's Expansion (%) does. */
  expanded: { ul: Vec2[]; ur: Vec2[]; ll: Vec2[]; lr: Vec2[] };
  /** Layer transform keys (transform_pin only). */
  transform?: { position: Vec2[]; rotation: number[]; scale: Vec2[] };
  skipped: number[];
  /** Largest distance between the track's motion and the similarity written to the transform (transform_pin). */
  max_fit_px: number;
}

const round2 = (v: Vec2): Vec2 => [r4(v[0]), r4(v[1])];

/**
 * The keys that make a new insert layer follow the track. The layer is the
 * insert comp at its default place (anchor at its centre, position at the comp's
 * centre, 100%, no rotation), so its layer -> comp matrix is known without the
 * layer existing. `refCorners` are the screen's corners [UL, UR, LR, LL] at the
 * track's reference frame and `frames` the track re-based on that frame, so the
 * corners at time t are H(t) . corner. A pin effect takes its points in the
 * layer's own space: P(t) = M(t)^-1 . H(t) . corner, where M is the layer's matrix.
 * With `transform` M(t) follows the best similarity of the track (position,
 * rotation, scale around the anchor, which layer motion blur can blur) and the
 * pin keeps the rest of the perspective. `expansionPct` pushes each edge out by
 * that percent of the screen's width or height (expandQuad), in comp space, before
 * the corners are brought into layer space.
 *
 * `compPar` is the comp's pixel aspect. The insert comp has square pixels, and After Effects draws a
 * square-pixel layer in a comp of wider pixels narrower by that factor (a 1.5 comp: 2 layer px across
 * take 1.33 comp px), so its matrix is M = T(position) . diag(1 / par, 1) . T(-anchor). Not with
 * `transform` (a similarity of the track on the layer transform), which is for square pixels only.
 */
/**
 * A surface leaving (or entering) the frame at an end of the track: the track loses it when too little is left in
 * view, and an insert cut there pops off while part of the surface still shows (HCW's licence plate, whipped out
 * of frame at 52 px a frame, half in view when the track gave up). Past the last solved frame the motion goes on
 * at its last speed (the homography's step from the frame before, repeated) while the quad still overlaps the
 * frame, and one frame more once it has left, at most `maxFrames`; the same before the first. Only when the quad
 * is near the frame's edge and moving out of it at the last solved frame: a surface lost mid-frame is not guessed.
 * The added frames are ok, with a note, so the keys and the layer follow the surface out.
 */
export function extrapolateExits(frames: PlanarFrame[], quad: Vec2[], compSize: Vec2, fps: number, maxFrames: number): { frames: PlanarFrame[]; lead: number; trail: number } {
  const out = frames.map((f) => ({ ...f }));
  if (maxFrames <= 0) return { frames: out, lead: 0, trail: 0 };
  const key = (t: number) => Math.round(t * fps);
  const byK = new Map(out.map((f, i) => [key(f.time), i]));
  const solved = out.filter((f) => f.ok && f.H).sort((a, b) => a.time - b.time);
  if (solved.length < 2) return { frames: out, lead: 0, trail: 0 };
  const [W, H] = compSize;
  const box = (Hm: Mat3) => {
    const p = quad.map((c) => applyH(Hm, c));
    if (p.some((q) => q === null)) return null;
    const xs = (p as Vec2[]).map((q) => q[0]);
    const ys = (p as Vec2[]).map((q) => q[1]);
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  };
  const inFrame = (b: { x0: number; x1: number; y0: number; y1: number }) => b.x1 > 0 && b.x0 < W && b.y1 > 0 && b.y0 < H;
  const run = (dir: 1 | -1): number => {
    const B = dir === 1 ? solved[solved.length - 1] : solved[0];
    const A = dir === 1 ? solved[solved.length - 2] : solved[1];
    if (Math.abs(key(B.time) - key(A.time)) !== 1) return 0;
    const Ai = invertH(A.H!);
    if (!Ai) return 0;
    const V = mulH(B.H!, Ai);
    const bB = box(B.H!);
    const bA = box(A.H!);
    if (!bB || !bA) return 0;
    // Near an edge and heading out through it: the gap to that edge within three steps of the motion.
    const dx = (bB.x0 + bB.x1 - bA.x0 - bA.x1) / 2;
    const dy = (bB.y0 + bB.y1 - bA.y0 - bA.y1) / 2;
    const step = Math.max(Math.hypot(dx, dy), 1);
    const leaving = (dx < 0 && bB.x0 < 3 * step) || (dx > 0 && bB.x1 > W - 3 * step) || (dy < 0 && bB.y0 < 3 * step) || (dy > 0 && bB.y1 > H - 3 * step);
    if (!leaving) return 0;
    let Hc = B.H!;
    let added = 0;
    for (let k = 1; k <= maxFrames; k++) {
      const idx = byK.get(key(B.time) + dir * k);
      if (idx === undefined) break;
      const f = out[idx];
      if (f.ok && f.H) break;
      Hc = mulH(V, Hc).map((v, _i, arr) => v / arr[8]);
      const b = box(Hc);
      if (!b) break;
      out[idx] = { ...f, ok: true, H: Hc, note: `followed out of frame at the last solved frame's speed (the surface leaves the frame there; ${f.note ? `the track: ${f.note}` : "not solved by the track"})` };
      added++;
      if (!inFrame(b)) break;
    }
    return added;
  };
  const trail = run(1);
  const lead = run(-1);
  return { frames: out, lead, trail };
}

/** The name of the insert's mask made from `shape`. */
export const SHAPE_MASK_NAME = "Screen shape";

/**
 * The screen's outline (comp px at ref_time) in the insert's own pixels: the pin maps the insert's rectangle onto
 * the screen's corners pushed out by expansion_pct, so its inverse carries the outline back. The mask's expansion
 * and feather are `growPx` comp px in the insert's px (by the pin's mean scale at the outline's centre). Null when a
 * point lies past the horizon.
 */
export function shapeMaskOf(poly: Vec2[], insertSize: Vec2, corners: Vec2[], expansionPct: number, growPx: number): { vertices: Vec2[]; expansion: number; feather: number } | null {
  const src: Vec2[] = [
    [0, 0],
    [insertSize[0], 0],
    [insertSize[0], insertSize[1]],
    [0, insertSize[1]],
  ];
  const G = solveModel("perspective", src, expandQuad(corners, expansionPct));
  const Gi = G ? invertH(G.H) : null;
  if (!Gi) return null;
  const verts = poly.map((p) => applyH(Gi, p));
  if (verts.some((p) => p === null)) return null;
  const c: Vec2 = [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length];
  const J = jacobianAt(Gi, c);
  const s = J ? Math.sqrt(Math.abs(J[0] * J[3] - J[1] * J[2])) : 1;
  const grow = r2(growPx * s);
  return { vertices: (verts as Vec2[]).map((p) => [r2(p[0]), r2(p[1])] as Vec2), expansion: grow, feather: grow };
}

export function insertLayerMatrix(insertSize: Vec2, compSize: Vec2, compPar = 1): Mat3 {
  const anchor: Vec2 = [insertSize[0] / 2, insertSize[1] / 2];
  const k = compPar > 0 ? 1 / compPar : 1;
  return [k, 0, compSize[0] / 2 - k * anchor[0], 0, 1, compSize[1] / 2 - anchor[1], 0, 0, 1];
}

export function buildInsertKeys(a: { frames: PlanarFrame[]; refCorners: Vec2[]; compSize: Vec2; insertSize: Vec2; expansionPct: number; transform: boolean; compPar?: number }): InsertKeys {
  const anchor: Vec2 = [a.insertSize[0] / 2, a.insertSize[1] / 2];
  const par = a.compPar ?? 1;
  if (a.transform && Math.abs(par - 1) > 1e-6) throw new Error("transform_pin needs square pixels");
  const M0 = Math.abs(par - 1) > 1e-6 ? insertLayerMatrix(a.insertSize, a.compSize, par) : layerMatrix({ anchor, position: [a.compSize[0] / 2, a.compSize[1] / 2], scale_pct: [100, 100], rotation_deg: 0 });
  const mk = () => ({ ul: [] as Vec2[], ur: [] as Vec2[], ll: [] as Vec2[], lr: [] as Vec2[] });
  const exact = mk();
  const expanded = mk();
  const tr = { position: [] as Vec2[], rotation: [] as number[], scale: [] as Vec2[] };
  const times: number[] = [];
  const skipped: number[] = [];
  let maxFit = 0;
  for (const f of a.frames) {
    if (!f.ok || !f.H) {
      skipped.push(f.time);
      continue;
    }
    const q = a.refCorners.map((c) => applyH(f.H as Mat3, c));
    if (q.some((p) => p === null)) {
      skipped.push(f.time);
      continue;
    }
    const moved = q as Vec2[];
    let M: Mat3 = M0;
    let dec: ReturnType<typeof decomposeLayerMatrix> | null = null;
    if (a.transform) {
      const fit = solveModel("similarity", a.refCorners, moved);
      if (!fit) {
        skipped.push(f.time);
        continue;
      }
      maxFit = Math.max(maxFit, fit.max_px);
      dec = decomposeLayerMatrix(mulH(fit.H, M0), anchor);
      M = layerMatrix({ anchor, position: dec.position, scale_pct: dec.scale_pct, rotation_deg: dec.rotation_deg });
    }
    const inv = invertH(M);
    if (!inv) {
      skipped.push(f.time);
      continue;
    }
    const inLayer = (pts: Vec2[]): Vec2[] | null => {
      const mapped = pts.map((p) => applyH(inv, p));
      return mapped.some((p) => p === null) ? null : (mapped as Vec2[]);
    };
    const ex = inLayer(moved);
    const gx = inLayer(expandQuad(moved, a.expansionPct));
    if (!ex || !gx) {
      skipped.push(f.time);
      continue;
    }
    times.push(f.time);
    // The quad runs UL, UR, LR, LL; the pin's roles are UL, UR, LL, LR.
    exact.ul.push(round2(ex[0]));
    exact.ur.push(round2(ex[1]));
    exact.lr.push(round2(ex[2]));
    exact.ll.push(round2(ex[3]));
    expanded.ul.push(round2(gx[0]));
    expanded.ur.push(round2(gx[1]));
    expanded.lr.push(round2(gx[2]));
    expanded.ll.push(round2(gx[3]));
    if (dec) {
      tr.position.push(round2(dec.position));
      tr.rotation.push(dec.rotation_deg);
      tr.scale.push(round2(dec.scale_pct));
    }
  }
  return {
    times,
    exact,
    expanded,
    ...(a.transform ? { transform: { position: tr.position, rotation: unwrapDegrees(tr.rotation).map(r4), scale: tr.scale } } : {}),
    skipped,
    max_fit_px: r2(maxFit),
  };
}

// ---------- which frames to render ----------

export interface SheetPick {
  label: "first" | "reference" | "last" | "fastest";
  time: number;
}

function nearestOk(ok: PlanarFrame[], t: number): PlanarFrame {
  let best = ok[0];
  for (const f of ok) if (Math.abs(f.time - t) < Math.abs(best.time - t)) best = f;
  return best;
}

/**
 * The frames of the contact sheet: the first and last solved frame, the
 * reference, and the one where the screen moves fastest (the largest step of the
 * quad's centre per second between two neighbouring solved frames).
 */
export function pickSheetFrames(track: PlanarTrack, corners: Vec2[], refTime: number): SheetPick[] {
  const ok = track.frames.filter((f) => f.ok && f.H);
  if (ok.length === 0) return [];
  const centre = (f: PlanarFrame): Vec2 | null => {
    const q = corners.map((c) => applyH(f.H as Mat3, c));
    if (q.some((p) => p === null)) return null;
    return [mean((q as Vec2[]).map((p) => p[0])), mean((q as Vec2[]).map((p) => p[1]))];
  };
  let fastest: PlanarFrame | null = null;
  let best = 0;
  for (let i = 1; i < ok.length; i++) {
    const a = centre(ok[i - 1]);
    const b = centre(ok[i]);
    const dt = ok[i].time - ok[i - 1].time;
    if (!a || !b || !(dt > 0)) continue;
    const speed = Math.hypot(b[0] - a[0], b[1] - a[1]) / dt;
    if (speed > best) {
      best = speed;
      fastest = ok[i];
    }
  }
  const ref = frameAt(track, refTime);
  const picks: SheetPick[] = [
    { label: "first", time: ok[0].time },
    { label: "reference", time: ref ? ref.time : nearestOk(ok, refTime).time },
    { label: "last", time: ok[ok.length - 1].time },
  ];
  if (fastest) picks.push({ label: "fastest", time: fastest.time });
  const seen = new Set<number>();
  return picks.filter((p) => {
    const key = Math.round(p.time * 1e6);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The frame times to render for measuring: up to `maxSamples` evenly spread over
 * the solved frames, plus the contact-sheet frames, never more than `maxRenders`
 * (the sheet frames and the reference are kept first).
 */
export function planSampleTimes(o: { times: number[]; refTime: number; sheet: number[]; maxSamples: number; maxRenders: number }): { times: number[]; trimmed: boolean } {
  const all = o.times;
  if (all.length === 0) return { times: [], trimmed: false };
  const nearest = (t: number): number => all.reduce((b, v) => (Math.abs(v - t) < Math.abs(b - t) ? v : b), all[0]);
  const must = new Set<number>([nearest(o.refTime), ...o.sheet.map(nearest)]);
  const spread = new Set<number>();
  const n = Math.min(o.maxSamples, all.length);
  for (let k = 0; k < n; k++) spread.add(all[n === 1 ? 0 : Math.round((k * (all.length - 1)) / (n - 1))]);
  const picked = new Set<number>(must);
  let trimmed = false;
  for (const t of spread) {
    if (picked.size >= o.maxRenders) {
      if (!picked.has(t)) trimmed = true;
      continue;
    }
    picked.add(t);
  }
  const times = [...picked].sort((a, b) => a - b);
  if (times.length > o.maxRenders) {
    trimmed = true;
    return { times: times.slice(0, o.maxRenders), trimmed };
  }
  return { times, trimmed };
}

// ---------- pictures ----------

const RED: [number, number, number, number] = [255, 60, 60, 255];
const GREEN: [number, number, number, number] = [80, 255, 120, 255];
const YELLOW: [number, number, number, number] = [255, 214, 0, 255];
const CYAN: [number, number, number, number] = [0, 220, 255, 255];

/** The reference frame with the guesses (red), the snapped quad (green), the fitted edges (yellow) and the suggested points (cyan). */
export function drawCornersPreview(frame: RgbaImage, compSize: Vec2, o: { guesses: Vec2[]; snapped: Vec2[]; edges: Array<[Vec2, Vec2] | null>; points: SuggestedPoint[]; maxSize: number }): PNG {
  const fit = fitWithin(frame.width, frame.height, o.maxSize);
  const img = resizeArea(frame, fit.width, fit.height);
  const k = fit.width / compSize[0];
  const sc = (p: Vec2): [number, number] => [p[0] * k, p[1] * k];
  drawPolygon(img, o.guesses.map(sc), 1, RED);
  for (const e of o.edges) if (e) drawLine(img, Math.round(e[0][0] * k), Math.round(e[0][1] * k), Math.round(e[1][0] * k), Math.round(e[1][1] * k), 1, YELLOW);
  drawPolygon(img, o.snapped.map(sc), 1, GREEN);
  o.snapped.forEach((p, i) => {
    drawCross(img, p[0] * k, p[1] * k, 5, 1, GREEN);
    drawLabel(img, CORNER_NAMES[i], Math.round(p[0] * k) + 6, Math.round(p[1] * k) + 4, 1, [16, 16, 16, 255], GREEN, 1);
  });
  for (const p of o.points) drawCross(img, p.x * k, p.y * k, 4, 1, CYAN);
  return img;
}

const ORANGE: [number, number, number, number] = [255, 150, 0, 255];

/** The proof of ae_screen_corners: the frame with the chosen quad (green, labelled) and, where two rectangles compete, the other one (orange). */
export function drawCornersProof(frame: RgbaImage, compSize: Vec2, o: { chosen: Vec2[]; chosenLabel?: string; rival?: { corners: Vec2[]; label: string } | null; maxSize: number }): PNG {
  const fit = fitWithin(frame.width, frame.height, o.maxSize);
  const img = resizeArea(frame, fit.width, fit.height);
  const k = fit.width / compSize[0];
  const sc = (p: Vec2): [number, number] => [p[0] * k, p[1] * k];
  if (o.rival) {
    drawPolygon(img, o.rival.corners.map(sc), 2, ORANGE);
    const at = o.rival.corners[0];
    drawLabel(img, o.rival.label.toUpperCase(), Math.round(at[0] * k) + 6, Math.round(at[1] * k) - 12, 1, [16, 16, 16, 255], ORANGE, 1);
  }
  drawPolygon(img, o.chosen.map(sc), 2, GREEN);
  o.chosen.forEach((p, i) => {
    drawCross(img, p[0] * k, p[1] * k, 5, 1, GREEN);
    drawLabel(img, CORNER_NAMES[i], Math.round(p[0] * k) + 6, Math.round(p[1] * k) + 4, 1, [16, 16, 16, 255], GREEN, 1);
  });
  if (o.chosenLabel) drawLabel(img, o.chosenLabel.toUpperCase(), 4, 4, 1, [16, 16, 16, 255], GREEN, 2);
  return img;
}

/**
 * The proof of ae_screen_replace's corners, drawn before anything is written: the reference frame with the corners it was
 * given (red, labelled UL UR LR LL) and the corners measured on the surface's own edges where they could be read (cyan).
 */
const HALO_LIGHT: [number, number, number, number] = [255, 255, 255, 255];
const HALO_DARK: [number, number, number, number] = [0, 0, 0, 255];

/** A closed outline with a white and a dark edge under its colour, so it reads on a screen of that colour or of any other. */
function drawHaloPolygon(img: PNG, pts: Array<[number, number]>, colour: [number, number, number, number]): void {
  drawPolygon(img, pts, 5, HALO_LIGHT);
  drawPolygon(img, pts, 3, HALO_DARK);
  drawPolygon(img, pts, 1, colour);
}

/** A label whose filled box has a dark edge inside a white one. */
function drawHaloLabel(img: PNG, text: string, x: number, y: number, scale: number, bg: [number, number, number, number], pad: number): void {
  const w = textWidth(text, scale) + pad * 2;
  const h = GLYPH_HEIGHT * scale + pad * 2;
  fillRect(img, x - 2, y - 2, w + 4, h + 4, HALO_LIGHT);
  fillRect(img, x - 1, y - 1, w + 2, h + 2, HALO_DARK);
  drawLabel(img, text, x, y, scale, [16, 16, 16, 255], bg, pad);
}

export function drawGivenCornersProof(frame: RgbaImage, compSize: Vec2, o: { given: Vec2[]; measured: Array<Vec2 | null> | null; givenLabel: string; measuredLabel: string; maxSize: number }): PNG {
  const fit = fitWithin(frame.width, frame.height, o.maxSize);
  const img = resizeArea(frame, fit.width, fit.height);
  const k = fit.width / compSize[0];
  const sc = (p: Vec2): [number, number] => [p[0] * k, p[1] * k];
  const found = (o.measured ?? []).filter((p): p is Vec2 => p !== null);
  // Outlines and labels carry a white and a dark edge: a red outline on a red screen (an insert already in the frame) must still read.
  if (found.length === 4) drawHaloPolygon(img, found.map(sc), CYAN);
  (o.measured ?? []).forEach((p, i) => {
    if (!p) return;
    drawCross(img, p[0] * k, p[1] * k, 4, 3, HALO_DARK);
    drawCross(img, p[0] * k, p[1] * k, 4, 1, CYAN);
    drawHaloLabel(img, CORNER_NAMES[i], Math.round(p[0] * k) + 6, Math.round(p[1] * k) - 12, 1, CYAN, 1);
  });
  drawHaloPolygon(img, o.given.map(sc), RED);
  o.given.forEach((p, i) => {
    drawCross(img, p[0] * k, p[1] * k, 5, 3, HALO_DARK);
    drawCross(img, p[0] * k, p[1] * k, 5, 1, RED);
    drawHaloLabel(img, CORNER_NAMES[i], Math.round(p[0] * k) + 6, Math.round(p[1] * k) + 4, 1, RED, 1);
  });
  drawHaloLabel(img, o.givenLabel.toUpperCase(), 4, 4, 1, RED, 2);
  if (o.measuredLabel !== "") drawHaloLabel(img, o.measuredLabel.toUpperCase(), 4, 24, 1, CYAN, 2);
  return img;
}

export interface SheetShot {
  label: string;
  time: number;
  image: RgbaImage;
}

/** Before above, after below, one column per picked frame. */
export function drawBeforeAfterSheet(before: SheetShot[], after: SheetShot[], maxTile: number): PNG | null {
  const cols = Math.min(before.length, after.length);
  if (cols === 0) return null;
  const tiles = (shots: SheetShot[], tag: string): PNG[] =>
    shots.slice(0, cols).map((s) => {
      const fit = fitWithin(s.image.width, s.image.height, maxTile);
      const img = resizeArea(s.image, fit.width, fit.height);
      // The label font has capitals, digits and a few marks only: lower case letters were dropped.
      drawLabel(img, `${tag} ${s.label} ${r2(s.time)} S`.toUpperCase(), 3, 3, 1, [16, 16, 16, 255], YELLOW, 2);
      return img;
    });
  const top = tiles(before, "before");
  const bottom = tiles(after, "after");
  const gap = 4;
  const w = top.reduce((s, t) => s + t.width, 0) + gap * (cols - 1);
  const rowH = Math.max(...top.map((t) => t.height));
  const rowH2 = Math.max(...bottom.map((t) => t.height));
  const sheet = createCanvas(w, rowH + rowH2 + gap, [24, 24, 24, 255]);
  let x = 0;
  for (let c = 0; c < cols; c++) {
    blit(sheet, top[c], x, 0);
    blit(sheet, bottom[c], x, rowH + gap);
    x += Math.max(top[c].width, bottom[c].width) + gap;
  }
  return sheet;
}

function writePng(framesDir: string, tag: string, png: PNG): string {
  fs.mkdirSync(framesDir, { recursive: true });
  const file = path.join(framesDir, `${tag}.png`);
  fs.writeFileSync(file, encodePng(png));
  return file;
}

// ---------- queue and host plumbing ----------

export async function queued<T>(ctx: ToolContext, label: string, opId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await ctx.queue.run(label, fn);
  } catch (err) {
    if (err instanceof QueueWaitError) throw new BridgeError({ kind: "queued", op_id: opId, message: err.message });
    throw err;
  }
}

/** A read-only host call inside a queue lease the caller already holds. */
async function readHost<T>(ctx: ToolContext, opId: string, tag: string, host: string, args: unknown, toolName: string): Promise<T> {
  const res = await ctx.bridge.evalRaw<T>({
    id: `${opId}_${tag}`,
    script: buildJsxCall(host, args),
    label: `${toolName} ${tag}`,
    mutates: false,
    toolName,
  });
  return res.result;
}

/** AE stopped answering: more renders would only queue behind the same block. */
function isAeBlocked(err: unknown): boolean {
  return err instanceof BridgeError && (err.kind === "timeout" || err.kind === "queued");
}

export interface CompInfo {
  id: number;
  name: string;
  width: number;
  height: number;
  pixel_aspect: number;
  fps: number;
  duration: number;
  time: number;
  work_area_start: number;
  work_area_duration: number;
  layers: Array<{ index: number; id: number; name: string; locked: boolean; enabled: boolean; three_d: boolean }>;
}

export async function readComp(ctx: ToolContext, opId: string, compId: number, layers: LayerSelector[] | undefined, toolName: string): Promise<CompInfo> {
  return readHost<CompInfo>(ctx, opId, "comp", "planarComp", { comp_id: compId, ...(layers ? { layers } : {}) }, toolName);
}

/** A comp's pixel aspect, 1 when it is missing or square to 6 places. */
export function parOf(v: unknown): number {
  const p = Number(v);
  return p > 0 && Math.abs(p - 1) > 1e-6 ? p : 1;
}

/** Comp pixels to how they show: x times the pixel aspect. */
export function toDisplay(points: Vec2[], par: number): Vec2[] {
  return points.map((p) => [p[0] * par, p[1]] as Vec2);
}

/** Renders one frame of a comp, decodes it and deletes the file. The screen draft is switched off for the render unless showDraft (a frame made for the user to see). */
export async function renderFrame(ctx: ToolContext, opId: string, compId: number, time: number, index: number, framesDir: string, toolName: string, showDraft = false): Promise<{ image: PNG; time: number }> {
  const s = await captureCompFrame({ ctx, opId, compId, time, frameIndex: index, framesDir, toolName, showDraft });
  try {
    return { image: decodePngFile(s.path), time: s.time };
  } finally {
    fs.rmSync(s.path, { force: true });
  }
}

// ---------- schemas ----------

const Point = z.array(z.number().finite()).length(2);

const CornersField = z
  .array(Point)
  .length(4)
  .describe("The screen's four corners [UL, UR, LR, LL] in comp pixels (x right, y down, the comp's top-left is [0, 0]) at ref_time, in that order: upper left, upper right, lower right, lower left.");

export const AeScreenCornersSchema = z
  .object({
    comp_id: z.number().int(),
    corners: CornersField.optional().describe(
      "Rough guesses of the screen's four corners [UL, UR, LR, LL] in comp pixels at ref_time, for example read off a snapshot. Not needed with corners_from_draft. They may be a few pixels off; search_px says how far the tool looks."
    ),
    ref_time: z.number().min(0).optional().describe("The frame the corners are guessed on, in seconds. Default: the comp's current time if it is inside the comp, else the middle of the work area."),
    corners_from_draft: z.boolean().default(false).describe("Take the guesses from the screen draft (ae_screen_draft) at ref_time instead of `corners`: the four nulls the user seated on the screen's corners. They are then snapped to the edges like any guesses."),
    search_px: z.number().min(2).max(100).default(24).describe("How far (comp pixels) from each guess to look for the edge and the corner. Default 24."),
    edge: z
      .enum(["auto", "key", "outer", "inner", "nearest", "lines"])
      .default("auto")
      .describe(
        "Which edge to snap to. auto (default): where the key colour ends when the inside of the guesses is one saturated colour (a green or blue screen: the bezel's own edges cannot compete), else the outermost brightness edge. key: the key edge only. outer / inner / nearest: brightness edges, when a side shows two strong ones (a bezel and the picture inside it), the outermost (reflections and screen content inside cannot fake it), the innermost, or the one nearest the guess. lines: a region with no edge of its own on a surface with lines on it (a billboard drawn on a facade, a poster's place on a brick wall): each side turned through the vanishing point of the surface's own line family along it (floors and columns, courses of brick), its middle kept, as fSpy reads a picture's perspective. The result reports `lines` (how far each side turns) whatever edge is chosen."
      ),
    insert_aspect: z.number().positive().optional().describe("The insert's width / height, when known (16/9 = 1.778). It is reported next to the estimate and is what a later ae_screen_replace should be given. With edge 'lines' and a track, the region is also made that shape on the surface when the lens is known (from the frames, or focal_mm)."),
    focal_mm: z
      .number()
      .min(4)
      .max(400)
      .optional()
      .describe("The lens's focal length as a full-frame (36 mm wide) equivalent, when known (most drones 24 mm; a phone's main camera about 26 mm). Used with edge 'lines' when the frames do not tell the lens: a region drawn on a facade seen from above is taller on the wall than it looks, and only the lens says how much."),
    track: TrackSourceSchema.optional().describe("A planar track (a stored track_id, or any source ae_track_read takes) of this screen. With it the tool also reports whether a corner leaves the frame anywhere in the shot, and where the quad folds."),
    point_count: z.number().int().min(4).max(8).default(6).describe("How many tracking points to suggest on the plane (4-8). Default 6."),
    pattern_size: z.number().int().min(9).max(201).default(31).describe("Side of a tracking pattern in comp pixels, for the contrast test and the spacing of the suggested points. Default 31, as in ae_track_multi."),
    isolate_layers: z
      .array(LayerSelectorSchema)
      .min(1)
      .max(100)
      .optional()
      .describe("Look at only these layers (the plate): a temporary copy of the comp with every other layer off is rendered, so an overlay above the screen cannot fool the edge search. The copy is removed in the same call (two undo entries). Needs `expect`."),
    preview: z.boolean().default(true).describe("Write a PNG of the frame with the guesses (red), the snapped quad (green), the fitted edges (yellow) and the suggested points (cyan). Default true."),
    max_size: z.number().int().min(320).max(3000).default(1280).describe("Long edge of the preview in pixels. Default 1280."),
    expect: ExpectSchema.optional().describe("Needed with isolate_layers."),
  })
  .refine((v) => v.isolate_layers === undefined || v.expect !== undefined, { message: "isolate_layers writes a temporary comp: give `expect` (project_path and optionally comp_id)." })
  .refine((v) => v.corners !== undefined || v.corners_from_draft, { message: "give corners (rough guesses) or corners_from_draft: true (the screen draft's nulls)." })
  .refine((v) => v.corners === undefined || !v.corners_from_draft, { message: "give corners or corners_from_draft, not both." });

export type AeScreenCornersArgs = z.infer<typeof AeScreenCornersSchema>;

/** With edge 'lines', a region whose shape on the surface is this far (share) from the insert's is made the insert's. */
export const ASPECT_FIT_TOLERANCE = 0.03;

const InsertSchema = z
  .object({
    item_id: z.number().int().optional().describe("A project item (footage or comp) to put in the screen."),
    layer: LayerSelectorSchema.optional().describe("A layer of this comp whose source is the insert. Its own effects, masks, trim and transform are NOT carried; by default the layer is switched off."),
  })
  .refine((v) => [v.item_id, v.layer].filter((x) => x !== undefined).length === 1, { message: "Give exactly one of item_id or layer." });

export const AeScreenReplaceSchema = z
  .object({
    comp_id: z.number().int(),
    track: TrackSourceSchema.describe("The planar track of the screen: a stored track_id from ae_track_multi / ae_track_read, or any source ae_track_read takes. A perspective track (4+ points) follows the screen's changing angle; a similarity track only moves it flat."),
    corners: CornersField.optional().describe("The screen's four corners [UL, UR, LR, LL] in comp pixels at ref_time: take them from ae_screen_corners. The track moves these. Not needed with corners_from_draft."),
    corners_from_draft: z
      .boolean()
      .default(false)
      .describe(
        "Take the corners from the screen draft (ae_screen_draft) at ref_time instead of `corners`: the four nulls the USER seated on the screen's corners. They count as set by the user: the corner check's entry for the reference frame says method user_draft and passes there (over the rest of the shot the tracked corners are still checked wherever a frame can be judged, and the track gate still applies). ref_time defaults to the comp's current time (where the user left the playhead), and the stored track must have been made from that frame: if its own reference frame is another, the call is refused (track_from_other_corners, nothing written) and next_steps names ae_track_multi with that time and these corners: track again from there instead of pinning a track that started from other corners. An insert of the same name already in the comp is not replaced in place and not doubled either: the call is refused (insert_exists)."
      ),
    keep_draft: z.boolean().default(false).describe("With corners_from_draft: keep the draft's layers after a successful write. Default false: the draft is removed (one undo group) once the insert is written and its picture check did not fail."),
    ref_time: z.number().min(0).optional().describe("The frame the corners are given on, in seconds. Default: the track's own reference frame. The track is re-based so this frame is the identity."),
    insert: InsertSchema.describe("What goes in the screen: a project item (item_id) or a layer's source."),
    name: z.string().min(1).max(190).optional().describe("Base name. The comp and layer are called '<name> INSERT' (the reflections '<name> reflections'). Default: the insert's name."),
    fit: z.enum(["fill", "fit"]).default("fill").describe("fill: the insert covers the whole screen and the overflow is cropped. fit: the whole insert is shown with empty bars. Either way it keeps its proportions."),
    insert_aspect: z.number().min(0.1).max(10).optional().describe("The screen's real width / height (16/9 = 1.778). Default: estimated from the corners in perspective (see ae_screen_corners), which is an estimate; give it when you know the panel's ratio."),
    allow_corner_offset: z
      .boolean()
      .default(false)
      .describe(
        "The corners are checked against the surface's own on frames spread over the whole shot (check_every_s): a green or blue screen's outline, or the straight edges any other surface's sides follow or snap to, as ae_screen_corners finds them (a plate, a frame, a lit screen; a region drawn on a wall or a facade follows none and is not checked). The call is refused, nothing written, when they are more than 4 px off on the frame nearest ref_time, or elsewhere when more than 25% of the judged frames are over 4 px off or any is over 12 px (the insert would sit at the wrong angle). Only the USER can accept that: true pins to the corners as given, and needs user_instruction quoting what the user said."
      ),
    allow_unverified_corners: z
      .boolean()
      .default(false)
      .describe(
        "When the corner check cannot judge the reference frame at all (the surface has no edge of its own it can read there: a screen as dark as its surroundings, a region on a wall, texture beside the edge) the call is refused, nothing written, code corners_not_verified, with the reasons and a proof image. The way out is ae_screen_draft: a rectangle with four nulls the USER drags onto the screen's corners, then corners_from_draft. Only if the USER says the corners are right as they are, call again with allow_unverified_corners: true and user_instruction set to their words; the result echoes it as accepted. A reference frame that WAS judged (by the key outline, the straight edges or the surface's lines) keeps the corner rules above; this flag does not loosen them."
      ),
    allow_weak_track: z
      .boolean()
      .default(false)
      .describe(
        "The track is judged before anything is written (the share of unsolved frames, the longest stretch AE would interpolate across, the worst expected error, corner jitter, the worst corner jump) and the call is refused, nothing written, when it is too weak (code track_quality; the result's gate says which check, measured against its limit, and where in time). Only the USER can accept a weak track: true writes from it anyway, and needs user_instruction quoting what the user said."
      ),
    accept_corners: z
      .boolean()
      .default(false)
      .describe(
        "Only with the Ask first setting on: the USER says the corners the assistant chose itself are fine as they are, so no draft is seated first. Needs user_instruction quoting their words about the corners; a user_instruction given for another flag (allow_weak_track, picture_check off) does not count. It only passes the Ask first gate: the corner check and the track gate still run, and each has its own flag. The result echoes it as accepted (chosen_corners). Do not set it on your own judgement: with Ask first on, seat a draft (ae_screen_draft) and use corners_from_draft."
      ),
    check_every_s: z
      .number()
      .min(0.1)
      .max(10)
      .default(0.5)
      .describe(
        "The corner check looks at one frame per this many seconds over the whole shot (at least 8 and at most 24 frames), whatever match_look and reflections say. Those renders come on top of max_renders, which caps the look measurement only; max_seconds still caps them all, and a cut gives not_verified, not a pass. Default 0.5."
      ),
    picture_check: z
      .enum(["full", "quick", "off"])
      .default("full")
      .describe(
        "How the picture is checked after the write. full (default): the corner check, the track gate and a patch check of the insert over its whole range on renders (slip along the track, leaks outside the screen, whether the insert shows at all, pops, gaps in the range; up to 120 s. The insert is a different picture in the screen, so a visible edge along its outline, grain, sharpness, flicker and drift are expected and are not checked). quick: the corner check and the track gate only, no patch check: the verdict is warn at best, never pass, because the picture was not fully checked, and a check says the patch check was skipped. off: no picture verdict (warn at best, never pass); only with user_instruction quoting the user."
      ),
    user_instruction: z.string().max(2000).optional().describe("What the user said, quoted: required with allow_corner_offset, allow_unverified_corners, allow_weak_track, accept_corners and picture_check off; each flag needs words about that flag. The result echoes it as accepted."),
    insert_start: z.number().min(-10800).max(10800).optional().describe("Comp time (seconds) at which the insert's first frame plays. Default 0. The insert layer starts there, so the old screen shows before a positive insert_start (the keys before it are not visible); a negative one starts the insert partway in (the insert comp is lengthened to still cover the shot)."),
    plate: LayerSelectorSchema.optional().describe("The plate layer. The insert goes directly above it; reflections need it. Default: the top of the stack."),
    pin: z.enum(["power_pin", "corner_pin"]).default("power_pin").describe("CC Power Pin (default; it has an Expansion parameter and keys directly) or Corner Pin."),
    expansion_pct: z.number().min(0).max(10).default(1).describe("Overscan under the bezel: each edge is pushed outward by this percent of the screen's width (left, right) or height (top, bottom). CC Power Pin: its Expansion (%) Top, Left, Right and Bottom are set to it, so it can be changed in the effect afterwards; Corner Pin (or a Power Pin without those parameters): the corners in the keys are pushed out by the same amount. 0 for none. Default 1."),
    shape: z
      .union([z.literal("track"), z.object({ polygon: z.array(z.array(z.number()).length(2)).min(3).max(2000).describe("The outline [[x, y], ...] in comp pixels at ref_time.") })])
      .optional()
      .describe(
        "The screen's own outline when it is not the quad (a green cut-out, a round sign, a card): the insert gets a mask of it, in its own pixels so the mask moves with the pin, grown by shape_grow_px and feathered as much, so the key decides only the last pixels and nothing round the screen shows the insert (leaves the key leaves part see-through showed a straight line of it on HCW's green cloud). 'track': the outline an ae_track_multi outline track traced (stretches under a hand bridged), carried to ref_time; or a polygon in comp px at ref_time."
      ),
    exit_frames: z
      .number()
      .int()
      .min(0)
      .max(24)
      .default(6)
      .describe(
        "When the screen leaves the frame as the track ends (or enters it as the track starts) and the track lost it with part of it still in view, follow it out at its last speed for up to this many frames, until it is wholly out of frame, instead of cutting the insert while some of the screen still shows. Only for a screen at the frame's edge moving out of it. Default 6; 0 turns it off."
      ),
    shape_grow_px: z.number().min(0).max(100).default(2).describe("How far the shape's mask reaches past the outline, and its feather, comp px at 1080 lines. Default 2: a sharp edge is 1-2 px wide, and a moving one spreads with the insert's own motion blur (the mask comes before it); more lets the insert tint whatever the key leaves part see-through round the screen (leaves: a dark halo on HCW's green cloud at 4)."),
    motion_blur: z
      .enum(["none", "transform_pin", "force"])
      .default("none")
      .describe(
        "none: the pin alone (pin effects get no layer motion blur). transform_pin: the similarity part of the track on the layer's Position, Rotation and Scale plus the residual perspective in the pin, with the layer's motion blur switch on (and the comp's, if it was off). force: CC Force Motion Blur on the layer, at the comp's shutter angle and centred on the frame (phase -angle / 2; the effect's own default 0 puts the blur ahead of the track)."
      ),
    match_look: z.boolean().default(true).describe("Measure the plate and match it: Levels so the insert's blacks sit at the screen's black, and a 0-2 px Gaussian Blur from the bezel's softness. Needs renders. Default true."),
    white_mode: z
      .enum(["auto", "keep", "match"])
      .default("auto")
      .describe(
        "Levels Output White. auto (default): match the old surface's measured white when it has a white of its own (lit print: a licence plate's or a sign's ground, paper; 15% or more of it near-neutral and near its brightest), else keep white (a picture on a screen, whose brightest pixels say nothing about how bright the screen can go). keep: always white. match: always the measured white."
      ),
    insert_black: z.number().min(0).max(1).optional().describe("The insert's own black level (0..1, encoded), used as Levels Input Black. Measured when the insert is a comp; footage is taken as 0 unless you give it."),
    insert_white: z.number().min(0).max(1).optional().describe("The insert's own white level (0..1, encoded), used as Levels Input White. Measured when the insert is a comp; footage is taken as 1."),
    blur_px: z.number().min(0).max(4).optional().describe("Gaussian sigma as it should look on screen, in comp pixels, instead of the measured one (0 for none). The measured value is capped at 2. It is converted to the insert's own pixels (the blur runs before the pin) before it is written."),
    reflections: z.boolean().default(false).describe("Put a duplicate of the plate above the insert in Screen mode with Levels that keep only its highlights, track-matted by the insert's alpha, so glare and reflections stay on top (the insert layer stays switched on although AE hides a layer used as a matte). Needs `plate` and AE 23+. The duplicate also carries the old screen's brightest content, so check it and lower reflection_opacity if needed."),
    reflection_threshold: z.number().min(0).max(1).optional().describe("Levels Input Black of the reflection layer (0..1, encoded): only plate pixels brighter than this stay. Default: the old screen's measured 95th percentile luma plus 0.03."),
    reflection_opacity: z.number().min(0).max(100).default(100).describe("Opacity of the reflection layer. Default 100."),
    switch_off_source_layer: z.boolean().default(true).describe("With insert.layer: switch that layer off so it does not show beside the replacement. Default true."),
    range: z.object({ start: z.number().min(0), end: z.number().min(0) }).optional().describe("Write only the track frames in this time range (seconds). More than 3000 frames must be written in ranges. Every call builds a NEW insert comp and layer (existing ones are not extended): with a range, the new insert layer's in and out points are cut to its keys, so ranges written one after another sit side by side (the old screen shows in any gap, and between ranges the shot is not one continuous layer). Do not give one range twice."),
    max_samples: z.number().int().min(1).max(24).default(8).describe("How many frames to measure the plate on. Default 8."),
    max_renders: z.number().int().min(1).max(60).default(20).describe("Most renders before the write for the look measurement and the sheet's before frames. Default 20. The corner check's frames (8-24, check_every_s) come on top; max_seconds caps them all."),
    max_seconds: z.number().min(5).max(300).default(90).describe("Most seconds spent rendering before the write. Default 90."),
    contact_sheet: z.boolean().default(true).describe("After the write, render the first, reference, last and fastest frame again and write a before / after PNG. Default true."),
    max_size: z.number().int().min(160).max(1200).default(480).describe("Long edge of one contact-sheet tile in pixels. Default 480."),
    expect: ExpectSchema,
  })
  .refine((v) => !v.reflections || v.plate !== undefined, { message: "reflections need `plate`, the layer to duplicate." })
  .refine((v) => v.corners !== undefined || v.corners_from_draft, { message: "give corners, or corners_from_draft: true to take them from the screen draft." })
  .refine((v) => v.corners === undefined || !v.corners_from_draft, { message: "give corners or corners_from_draft, not both." })
  .refine((v) => v.range === undefined || v.range.end >= v.range.start, { message: "range.end is before range.start." });

export type AeScreenReplaceArgs = z.infer<typeof AeScreenReplaceSchema>;

// ---------- ae_screen_corners ----------

const COLOUR_NOTE = "Measured on 8-bit sRGB snapshots rendered at the comp's own resolution factor; sub-pixel positions come from line fits, not from the render's sharpness.";

async function screenCorners(ctx: ToolContext, args: AeScreenCornersArgs): Promise<Record<string, unknown>> {
  const toolName = "ae_screen_corners";
  const opId = ctx.bridge.newOpId();
  const framesDir = defaultFramesDir();
  fs.mkdirSync(framesDir, { recursive: true });
  const label = `ae_screen_corners(${args.comp_id})`;
  const isolate = args.isolate_layers;
  const expect: ExpectGuard | null = args.expect ? { project_path: args.expect.project_path, comp_id: args.expect.comp_id ?? args.comp_id } : null;
  if (isolate && !expect) throw new PlanarError("bad_args", "isolate_layers writes to the project (a temporary comp), so `expect` is required.");
  // isolate_layers writes a temporary comp, so it obeys the quarantine like every guarded write.
  if (isolate && expect) ctx.quarantine.assertClear();

  let guessCorners: Vec2[] = (args.corners ?? []) as Vec2[];
  const draftNotes: string[] = [];
  const ran = await queued(ctx, label, opId, async () => {
    const comp = await readComp(ctx, opId, args.comp_id, isolate, toolName);
    const fps = comp.fps > 0 ? comp.fps : 25;
    const guessTime = args.ref_time ?? (comp.time >= 0 && comp.time <= comp.duration ? comp.time : comp.work_area_start + comp.work_area_duration / 2);
    const refTime = clamp(snapFrame(guessTime, fps), 0, Math.max(0, comp.duration - 1 / fps));
    if (args.corners_from_draft) {
      // The corners the user seated on the draft rectangle, read at ref_time (a read in its own evalScript, before anything else).
      const draft = await readDraftForUse(ctx, opId, args.comp_id, refTime, toolName);
      guessCorners = draft.corners;
      draftNotes.push(`The guesses are the screen draft's corners at ${r2(refTime)} s (the four nulls the user seated).`, ...draft.warnings);
    }
    const guesses = guessCorners;
    const quadBefore = quadCheck(guesses);
    if (!quadBefore.ok) throw new PlanarError("bad_args", `The corner guesses do not make a quad: ${quadBefore.reason}. Give them in the order UL, UR, LR, LL.`);

    // The track is read and checked before anything is written, so a wrong or missing track fails clean.
    let trackData: Awaited<ReturnType<typeof resolveTrackSource>> | null = null;
    if (args.track) {
      trackData = await resolveTrackSource(ctx, opId, args.comp_id, args.track);
      if (trackData.comp_size[0] !== comp.width || trackData.comp_size[1] !== comp.height) {
        throw new PlanarError("refused", `The track was made in a ${trackData.comp_size[0]}x${trackData.comp_size[1]} comp and comp ${args.comp_id} is ${comp.width}x${comp.height}: the points are in comp pixels, so the sizes must match.`);
      }
    }

    // The guard, checkpoint and session record come before the temporary comp exists.
    let note: WriteInfo | undefined;
    let checkpoint: Awaited<ReturnType<typeof autoCheckpoint>> | null = null;
    let sessionFields: { user_changed?: string } = {};
    let showLayers: Array<{ index: number; id: number }> | null = null;
    if (isolate && expect) {
      showLayers = comp.layers.map((l) => ({ index: l.index, id: l.id }));
      if (showLayers.length === 0) throw new PlanarError("not_found", "isolate_layers matched no layer.");
      ctx.quarantine.assertClear();
      const guard = await verifyTargetGuard(ctx, expect, opId);
      checkpoint = await autoCheckpoint(ctx, guard, toolName);
      note = { opId, toolName, label, expect, checkpoint: checkpoint?.path ?? null };
      sessionFields = await noteBeforeWrite(ctx, note);
    }

    const grab = async (renderCompId: number) => renderFrame(ctx, opId, renderCompId, refTime, 0, framesDir, toolName);
    let frame: { image: PNG; time: number };
    let temp: { copy_id: number; removed: boolean; error?: string } | null = null;
    if (showLayers && expect) {
      try {
        const wrapped = await withIsolatedPlate(ctx, opId, { compId: args.comp_id, showLayers, expect, toolName, note }, grab);
        frame = wrapped.value;
        temp = wrapped.temp;
      } catch (err) {
        const made = (err as { plateTemp?: { copy_id: number; removed: boolean; error?: string } } | null)?.plateTemp;
        // No copy was made: nothing was written, so the error goes up as it is.
        if (!made) throw err;
        try {
          await noteAfterWrite(ctx, note!, { addStep: true });
        } catch {
          // reporting only
        }
        return { failure: { error: err instanceof PlanarError ? err.code : "failed", message: errMessage(err), temp: made, checkpoint, sessionFields } };
      }
      await noteAfterWrite(ctx, note!, { addStep: true });
    } else {
      frame = await grab(args.comp_id);
    }

    // The analysis is pure. If it fails after the temporary comp was made, the failure carries the write's facts.
    const analyse = async () => {
      const scale = frame.image.width / comp.width;
      const toImg = (p: Vec2): Vec2 => [p[0] * scale - 0.5, p[1] * scale - 0.5];
      const toComp = (p: Vec2): Vec2 => [(p[0] + 0.5) / scale, (p[1] + 0.5) / scale];
      const gray = toGray(frame.image);
      await yieldLoop();
      const patchImg = Math.max(9, Math.round(args.pattern_size * scale) | 1);
      // A green or blue screen: its edges are where the key colour ends (measured on a laptop's green screen: the
      // brightness edges were 2.5-5 px off, between the bezel's own edges; the key edge holds to the outline).
      let edgeImage: GrayImage | undefined;
      let prefer: EdgePreference = args.edge === "auto" || args.edge === "key" || args.edge === "lines" ? "outer" : args.edge;
      let edgeUsed: string = prefer;
      if (args.edge === "auto" || args.edge === "key") {
        const key = sampleKey(frame.image, guesses.map(toImg));
        if (key) {
          edgeImage = keyStrength(frame.image, key, [0, 0, frame.image.width, frame.image.height]);
          prefer = "nearest";
          edgeUsed = "key";
        } else {
          edgeUsed = args.edge === "key" ? "outer (no key colour inside the guesses)" : "outer";
        }
      }
      let snap = snapQuad(gray, guesses.map(toImg), { searchPx: args.search_px * scale, prefer: args.edge === "lines" ? "nearest" : prefer, patchSize: patchImg, edgeImage });
      // edge "auto" on a surface with no key colour takes the outermost ridge. When the search area holds two strong
      // rectangles (a display's own edge inside, a body or bezel edge outside), that is not the screen: both are kept as
      // candidates and the inner one is taken, since a screen is the picture inside its frame.
      let rival: { id: "outer"; corners: Vec2[] } | null = null;
      if (args.edge === "auto" && edgeUsed === "outer") {
        const inner = snapQuad(gray, guesses.map(toImg), { searchPx: args.search_px * scale, prefer: "inner", patchSize: patchImg });
        if (competingRectangles(snap.corners, inner.corners, scale).two) {
          rival = { id: "outer", corners: snap.corners.map((c) => toComp(c.snapped)) };
          snap = inner;
          edgeUsed = "inner (two rectangles compete: see candidates)";
        }
      }
      // The surface's own line families (not on a key screen, whose outline says it all).
      const lines = edgeUsed === "key" ? null : quadLines(gray, guesses.map(toImg));
      if (args.edge === "lines") {
        edgeUsed = lines?.aligned ? "lines" : "lines (no two line families on the surface: the guesses are kept)";
        snap.corners = snap.corners.map((c, i) => {
          const p = lines?.aligned ? lines.aligned[i] : c.guess;
          return { ...c, snapped: p, method: (lines?.aligned ? "surface_lines" : "unchanged") as SnapMethod, shift_px: Math.hypot(p[0] - c.guess[0], p[1] - c.guess[1]), confidence: lines?.aligned ? r2(Math.min(0.9, 0.4 + 0.5 * Math.min(lines.across!.support, lines.down!.support))) : 0.1 };
        });
      }
      // A key screen: its corners from its own outline (keyQuadFit), wherever the guesses are; the scan near the
      // guesses is kept only when the outline does not give four sides.
      let outline: ReturnType<typeof keyQuadFit> = null;
      if (edgeImage && edgeUsed === "key") {
        outline = keyQuadFit(edgeImage, guesses.map(toImg));
        if (outline?.corners && quadCheck(outline.corners).ok) {
          const share = Math.min(...outline.sides.map((x) => x.inliers / Math.max(1, x.found)));
          const rms = Math.max(...outline.sides.map((x) => x.rms_px ?? 9));
          snap.corners = snap.corners.map((c, i) => {
            const p = outline!.corners![i];
            const patch = extractPatch(gray, p[0], p[1], patchImg);
            const std = patch ? makeTemplate(patch).std : null;
            return {
              ...c,
              snapped: p,
              method: "key_outline" as SnapMethod,
              shift_px: Math.hypot(p[0] - c.guess[0], p[1] - c.guess[1]),
              competing_share: 0,
              template_std: std,
              trackable: std !== null && std >= 3,
              confidence: r2(clamp(0.55 + 0.4 * Math.min(1, share / 0.9) - 0.1 * Math.max(0, rms - 1), 0, 0.97)),
            };
          });
        }
      }
      await yieldLoop();
      const snapped = snap.corners.map((c) => toComp(c.snapped));
      const points = quadCheck(snapped).ok ? suggestPoints(gray, snapped, { scale, count: args.point_count, patchSize: args.pattern_size }) : [];
      let excursions: Excursions | null = null;
      let trackNote: string | null = null;
      // The corners on the track's frames (the reference one first), for the perspective solve.
      const quads: Array<{ time: number; corners: Vec2[] }> = quadCheck(snapped).ok ? [{ time: refTime, corners: snapped }] : [];
      if (trackData) {
        const based = relativeTo(trackData, refTime);
        const refFrame = frameAt(based, refTime);
        if (!refFrame || !refFrame.ok || !refFrame.H) {
          trackNote = `The track has no solved motion at ${r2(refTime)} s, so the corners could not be followed; pass a ref_time inside the track.`;
        } else {
          excursions = cornerExcursions(based, quadCheck(snapped).ok ? snapped : guesses, [comp.width, comp.height]);
          if (quads.length) {
            const ok = based.frames.filter((fr) => fr.ok && fr.H && Math.abs(fr.time - refTime) > 1e-6);
            const pick = ok.length <= PERSPECTIVE_FRAMES - 1 ? ok : Array.from({ length: PERSPECTIVE_FRAMES - 1 }, (_, k) => ok[Math.round((k * (ok.length - 1)) / (PERSPECTIVE_FRAMES - 2))]);
            for (const fr of pick) {
              const q = snapped.map((c) => applyH(fr.H as Mat3, c));
              if (q.every((p) => p !== null) && quadCheck(q as Vec2[]).ok) quads.push({ time: fr.time, corners: q as Vec2[] });
            }
          }
        }
      }
      return { scale, snap, snapped, points, excursions, trackNote, edgeUsed, outline, quads, lines, rival };
    };
    let analysed: Awaited<ReturnType<typeof analyse>>;
    try {
      analysed = await analyse();
    } catch (err) {
      if (!temp) throw err;
      return { failure: { error: err instanceof PlanarError ? err.code : "failed", message: errMessage(err), temp, checkpoint, sessionFields } };
    }
    const { scale, snap, snapped, points, excursions, trackNote, edgeUsed, outline, quads, lines, rival } = analysed;
    return { comp, refTime: frame.time, scale, frame: frame.image, snap, snapped, points, excursions, trackNote, edgeUsed, outline, quads, lines, rival, temp, checkpoint, sessionFields };
  });

  if ("failure" in ran && ran.failure) {
    const f = ran.failure;
    const mism: ReceiptMismatch[] = [];
    if (!f.temp.removed) {
      mism.push({
        path: "temp_comp",
        expected: "the temporary comp removed",
        actual: f.temp.error ?? "not removed",
        message: `The temporary comp (id ${f.temp.copy_id}) was not removed${f.temp.error ? `: ${f.temp.error}` : ""}. Delete it in the Project panel; its name starts with "_chroma_plate_".`,
      });
    }
    return {
      ok: false,
      error: f.error,
      message: `${f.message} (isolate_layers had already made a temporary copy of the comp${f.temp.removed ? " and removed it again: two undo entries" : ""}.)`,
      temp_comp: { copy_removed: f.temp.removed, ...(f.temp.error ? { error: f.temp.error } : {}) },
      checkpoint: f.checkpoint,
      receipt: buildReceipt({ before: null, after: { temp_comp: f.temp }, customMismatches: mism }),
      ...f.sessionFields,
    };
  }

  const { comp, scale, snap, points, excursions } = ran;
  let snapped = ran.snapped;
  // The aspect as the screen shows: comp pixels are `par` wide.
  const par = parOf(comp.pixel_aspect);
  const principal: Vec2 = [(comp.width / 2) * par, comp.height / 2];
  // A region drawn on a surface's lines (a billboard on a facade) has no edge of its own to say how tall it is: drawn
  // as a rectangle in the image, seen from above at an angle, it is a taller one on the surface, and the insert's
  // picture then faces the camera instead of lying on the wall (the HD facade's billboard, drawn 3:1, was about
  // 2.5:1 on the building at a drone's 24 mm). With the insert's aspect and the lens (from the frames, or focal_mm),
  // its bottom edge is moved along its sides, through the top's vanishing point, to make it that shape there.
  let quads = ran.quads;
  let aspectFit: Record<string, unknown> | null = null;
  if (args.edge === "lines" && args.insert_aspect !== undefined && ran.lines?.aligned && quads.length >= 3) {
    const disp = quads.map((q) => ({ time: q.time, corners: toDisplay(q.corners, par) }));
    const free = solvePerspective(disp, principal, comp.width * par);
    const focal = free?.focal_source === "frames" && free.focal_px ? free.focal_px : args.focal_mm ? (args.focal_mm / 36) * comp.width * par : null;
    const v = rectVectors(toDisplay(snapped, par));
    if (free && v && focal) {
      const was = aspectAtFocal(v, principal, focal);
      if (Math.abs(was / args.insert_aspect - 1) > ASPECT_FIT_TOLERANCE) {
        const fitted = fitQuadToAspect(toDisplay(snapped, par), principal, focal, args.insert_aspect);
        if (fitted) {
          const next = fitted.map((p) => [p[0] / par, p[1]] as Vec2);
          const from = snapped;
          quads = quads.map((q) => {
            const H = solveModel("perspective", from, q.corners);
            const moved = H ? next.map((p) => applyH(H.H, p)) : null;
            return { time: q.time, corners: moved && moved.every((p) => p !== null) ? (moved as Vec2[]) : q.corners };
          });
          aspectFit = {
            focal_px: Math.round(focal),
            focal_from: free.focal_source === "frames" ? "frames" : "focal_mm",
            on_surface_was: r3(was),
            on_surface_now: r3(args.insert_aspect),
            corners_moved_px: from.map((p, i) => r2(Math.hypot(p[0] - next[i][0], p[1] - next[i][1]))),
          };
          snapped = next;
        }
      }
    } else if (free && v) {
      const at = (mm: number) => r3(aspectAtFocal(v, principal, (mm / 36) * comp.width * par));
      aspectFit = { focal_px: null, on_surface: { "16mm": at(16), "24mm": at(24), "35mm": at(35), "50mm": at(50) } };
    }
  }
  const quad = quadMetrics(snapped);
  const est = quad.ok ? estimateAspect(toDisplay(snapped, par), principal) : null;
  // fSpy's reading of the corners, over the track's frames when there is a track: the lens and the surface's true
  // proportions, and whether the corners hold as one rectangle.
  const persp = quads.length ? solvePerspective(quads.map((q) => ({ time: q.time, corners: toDisplay(q.corners, par) })), principal, comp.width * par, args.insert_aspect) : null;
  const parNote = par !== 1 ? `The comp's pixels are not square (pixel aspect ${r3(par)}): the aspect was worked out as the screen shows; the corners and px are comp pixels.` : null;
  const outlined = snap.corners.every((c) => c.method === "key_outline");
  const sidesToDraw: Array<[Vec2, Vec2] | null> = outlined ? snapped.map((p, i) => [p, snapped[(i + 1) % 4]] as [Vec2, Vec2]) : snap.sides.map((s, i) => {
    if (!s.line) return null;
    const proj = (p: Vec2): Vec2 => {
      const t = (p[0] - s.line!.c[0]) * s.line!.dir[0] + (p[1] - s.line!.c[1]) * s.line!.dir[1];
      return [(s.line!.c[0] + s.line!.dir[0] * t + 0.5) / scale, (s.line!.c[1] + s.line!.dir[1] * t + 0.5) / scale];
    };
    return [proj(snap.corners[i].snapped), proj(snap.corners[(i + 1) % 4].snapped)];
  });
  let previewPath: string | undefined;
  let previewError: string | undefined;
  if (args.preview) {
    try {
      previewPath = writePng(framesDir, `screencorners_${opId}`, drawCornersPreview(ran.frame, [comp.width, comp.height], { guesses: guessCorners, snapped, edges: sidesToDraw, points, maxSize: args.max_size }));
    } catch (err) {
      previewError = errMessage(err);
    }
  }

  const cornerRows = snap.corners.map((c, i) => {
    const notes: string[] = [];
    if (c.method === "corner_response") notes.push("Only a corner response was found here (the side's edge was too weak or too short to fit), so the position is less exact.");
    if (c.method === "unchanged") notes.push("Neither an edge nor a corner was found within the search radius: the guess is unchanged.");
    if (c.competing_share > 0.3) notes.push(`Two strong parallel edges compete on this corner's sides (${Math.round(c.competing_share * 100)}% of the scan lines); "${args.edge}" picked one. Check the preview.`);
    if (!c.trackable) notes.push(c.template_std === null ? "Too close to the frame's border to hold a tracking pattern." : `Template contrast ${r2(c.template_std)} gray levels is under 3: this corner will not track well; use the suggested points.`);
    if (c.shift_px / scale > args.search_px) notes.push("The snapped corner is further than search_px from the guess.");
    return {
      index: i + 1,
      name: CORNER_NAMES[i],
      guess: [r2(guessCorners[i][0]), r2(guessCorners[i][1])],
      snapped: [r2(snapped[i][0]), r2(snapped[i][1])],
      shift_px: r2(c.shift_px / scale),
      method: c.method,
      edge_strength: c.edge_strength === null ? null : r2(c.edge_strength),
      competing_edges: c.competing_share > 0.3,
      trackable: c.trackable,
      template_contrast: c.template_std === null ? null : r2(c.template_std),
      corner_agrees: c.corner_agrees,
      confidence: c.confidence,
      ...(notes.length ? { notes } : {}),
    };
  });
  const lowest = Math.min(...snap.corners.map((c) => c.confidence));
  const notes: string[] = [COLOUR_NOTE, ...draftNotes];
  if (parNote) notes.push(parNote);
  if (ran.outline?.missing !== undefined && snap.corners[0].method === "key_outline") {
    const SIDE = ["top", "right", "bottom", "left"][ran.outline.missing];
    notes.push(`The screen's ${SIDE} side is not seen (out of the frame, or covered): the screen's other three sides are its own outline, and the two corners on the ${SIDE} side are your guesses moved onto the sides beside them. Where along those sides they sit sets the insert's scale there, not what it covers: give them where the screen's corners would be.`);
  }
  // The surface's line families against the corners as snapped: a region drawn by eye on a facade has no edge to
  // snap to, and its sides must still run with the floors and columns.
  const linesOut = ran.lines
    ? (() => {
        const L = ran.lines!;
        const aligned = L.aligned ? L.aligned.map((p) => [r2((p[0] + 0.5) / scale), r2((p[1] + 0.5) / scale)] as Vec2) : null;
        const off = aligned ? aligned.map((p, i) => r2(Math.hypot(p[0] - snapped[i][0], p[1] - snapped[i][1]))) : null;
        return { families: { across: L.across ? L.across.support : null, down: L.down ? L.down.support : null }, ...(L.turn_deg ? { turn_deg: L.turn_deg } : {}), ...(aligned ? { aligned, corners_off_px: off } : {}) };
      })()
    : null;
  if (linesOut?.corners_off_px && args.edge !== "lines" && Math.max(...linesOut.corners_off_px) > CORNER_OFF_PX && snap.corners.filter((c) => c.method === "edge_intersection" || c.method === "key_outline").length < 2) {
    notes.push(`The corners follow no edge of the surface, and its own lines (${(linesOut.families.across! * 100).toFixed(0)}% and ${(linesOut.families.down! * 100).toFixed(0)}% of the edgels round the quad on two vanishing points) put its sides elsewhere: up to ${Math.max(...linesOut.corners_off_px)} px, the sides turning ${linesOut.turn_deg!.join(", ")} degrees (top, right, bottom, left). An insert pinned here would lean against the surface. Run again with edge: "lines", or use lines.aligned.`);
  }
  if (lowest < 0.5) notes.push(`The least certain corner has confidence ${lowest}: look at preview_path before using these corners, or give better guesses.`);
  if (est && est.method === "perspective") {
    notes.push(
      `The aspect ratio is an estimate from one perspective view with the picture centre as the principal point; it is exact only for a known focal length (range ${r3(est.range[0])}-${r3(est.range[1])} for focal lengths 0.7x-1.43x). ` +
        (est.common_ratio ? `It is close to ${est.common_ratio.name}: give insert_aspect if you know it.` : "Give insert_aspect if you know the panel's ratio.")
    );
  } else if (est && est.method === "assumed_focal") {
    notes.push(
      `The focal length could not be recovered from this quad (one vanishing point is at or near infinity, as for a screen turned about the vertical axis with a level camera), so the aspect assumes a focal length equal to the comp width; the range ${r3(est.range[0])}-${r3(est.range[1])} covers 0.5x-3x of it. Give insert_aspect if you know the panel's ratio.`
    );
  } else if (est) {
    notes.push("The quad is a parallelogram (no perspective), so the focal length cannot be recovered and the aspect is the plain ratio of its edge lengths.");
  }
  if (args.insert_aspect !== undefined && est) {
    const off = Math.abs(est.aspect - args.insert_aspect) / args.insert_aspect;
    if (off > 0.08) notes.push(`The estimate (${r3(est.aspect)}) is ${Math.round(off * 100)}% away from the given insert_aspect (${r3(args.insert_aspect)}); the given one wins in ae_screen_replace, but check the corners.`);
  }
  if (points.length < 4) notes.push(`Only ${points.length} trackable point${points.length === 1 ? "" : "s"} found on the plane: the surface is flat or low in contrast. Track the corners, or add marks.`);
  if (ran.trackNote) notes.push(ran.trackNote);
  if (persp) notes.push(...perspectiveNotes(persp, args.insert_aspect));
  if (aspectFit && aspectFit.focal_px !== null) {
    notes.push(`On the surface the drawn region was ${aspectFit.on_surface_was} wide for 1 high (lens ${aspectFit.focal_px} px, from ${aspectFit.focal_from === "frames" ? "the frames" : "focal_mm"}); its bottom edge was moved along its sides to make it ${aspectFit.on_surface_now}, the insert's, so the picture lies on the surface instead of facing the camera (corners moved ${(aspectFit.corners_moved_px as number[]).join(", ")} px).`);
  } else if (aspectFit) {
    const o = aspectFit.on_surface as Record<string, number>;
    notes.push(`The frames do not tell the lens, so how tall the region is on the surface is not known: ${o["16mm"]} wide for 1 high at 16 mm (full-frame equivalent), ${o["24mm"]} at 24 mm, ${o["35mm"]} at 35 mm, ${o["50mm"]} at 50 mm, against the insert's ${r3(args.insert_aspect!)}. Give focal_mm (most drones 24 mm) to make it the insert's shape on the surface.`);
  }
  if (ran.outline && !ran.outline.corners) notes.push(`The key screen's outline did not give four sides (outline points on a line per side: ${ran.outline.sides.map((x) => `${x.inliers}/${x.found}`).join(", ")}): the corners come from the scan near the guesses. Check the preview, or guess again on a frame where the screen's edges are clear.`);
  if (excursions && excursions.frames_outside > 0) notes.push(`A corner leaves the frame on ${excursions.frames_outside} of ${excursions.frames_checked} frames (first at ${r2(excursions.first_outside_time ?? 0)} s): the track must extrapolate there; ae_track_multi keeps following the points that stay in.`);
  if (excursions && excursions.frames_folded > 0) notes.push(`The quad folds or goes non-convex on ${excursions.frames_folded} frames: the track is unreliable there.`);
  if (ran.temp) notes.push("isolate_layers made a temporary copy of the comp and removed it again: two undo entries, one for each.");
  if (previewError) notes.push(`The preview could not be written: ${previewError}`);
  // Two rectangles inside the search area (a display's edge and a body's): both come back, the inner one is the choice.
  const rival = ran.rival;
  const quadProblem = cornersProblem(snapped, comp.width, comp.height);
  const asRows = (q: Vec2[]) => q.map((p) => [r2(p[0]), r2(p[1])] as Vec2);
  const candidates = rival
    ? [
        { id: "inner", chosen: true, corners: asRows(snapped), area_px: r2(polygonArea(snapped)), what: "the display's own edge (innermost ridge on every side)" },
        { id: "outer", chosen: false, corners: asRows(rival.corners), area_px: r2(polygonArea(rival.corners)), what: "the body or bezel edge (outermost ridge on every side)" },
      ]
    : null;
  if (rival) {
    notes.push("Two strong rectangles lie inside the search area: a display's own edge and a body or bezel edge outside it. The INNER one was taken, because a screen is the picture inside its frame; both are in candidates and drawn in proof_path (green chosen, orange the other). If the outer one is the surface to replace (a sign's whole board, a poster's frame), run again with edge: \"outer\".");
  }
  // The proof: the chosen quad (and the other candidate) on the frame, small enough to come back as an image.
  let proofPath: string | undefined;
  try {
    proofPath = writePng(framesDir, `screencorners_proof_${opId}`, drawCornersProof(ran.frame, [comp.width, comp.height], { chosen: snapped, chosenLabel: rival ? LABEL_CHOSEN_INNER : LABEL_SNAPPED, rival: rival ? { corners: rival.corners, label: LABEL_OUTER } : null, maxSize: Math.min(args.max_size, 960) }));
  } catch (err) {
    notes.push(`The proof image could not be written: ${errMessage(err)}`);
  }
  const baseMismatches: ReceiptMismatch[] = [];
  if (ran.temp && !ran.temp.removed) {
    baseMismatches.push({
      path: "temp_comp",
      expected: "the temporary comp removed",
      actual: ran.temp.error ?? "not removed",
      message: `The temporary comp (id ${ran.temp.copy_id}) was not removed${ran.temp.error ? `: ${ran.temp.error}` : ""}. Delete it in the Project panel; its name starts with "_chroma_plate_".`,
    });
  }
  const result: Record<string, unknown> = {
    ok: quadProblem === null,
    ...(quadProblem !== null
      ? {
          code: "corners_not_a_quad",
          message: `The corners could not be snapped to a screen: ${quadProblem}. Nothing in the project was changed. Give better guesses (on a frame where the screen's edges are clear), a bigger search_px, or another edge mode; do not pass these corners to ae_screen_replace.`,
        }
      : {}),
    ...(ran.temp ? {} : { read_only: true }),
    comp: { id: comp.id, name: comp.name, width: comp.width, height: comp.height },
    ref_time: r4(ran.refTime),
    image_scale: r3(scale),
    edge_used: ran.edgeUsed,
    corners: cornerRows,
    corners_snapped: snapped.map((p) => [r2(p[0]), r2(p[1])]),
    quad: { ...quad, convex: quad.ok },
    aspect: est
      ? {
          estimate: r3(est.aspect),
          range: [r3(est.range[0]), r3(est.range[1])],
          method: est.method,
          focal_px: est.focal_px === null ? null : Math.round(est.focal_px),
          edge_length_ratio: r3(est.edge_ratio),
          ...(est.common_ratio ? { nearest_common_ratio: est.common_ratio.name } : {}),
          ...(args.insert_aspect !== undefined ? { given: args.insert_aspect, use: args.insert_aspect } : { use: r3(est.aspect) }),
        }
      : { error: "The snapped corners do not make a quad, so no aspect was estimated." },
    ...(persp ? { perspective: perspectiveOut(persp) } : {}),
    ...(ran.outline ? { outline: { used: snap.corners[0].method === "key_outline", sides: ran.outline.sides } } : {}),
    ...(linesOut ? { lines: linesOut } : {}),
    ...(aspectFit ? { aspect_on_surface: aspectFit } : {}),
    ...(excursions ? { track: excursions } : {}),
    suggested_points: points,
    suggested_points_for_track_multi: points.map((p) => [p.x, p.y]),
    ...(candidates ? { candidates, edge_choice: { chosen: "inner", why: "Two rectangles compete in the search area; for a screen the inner one (the display's own edge) is taken. Pass edge: \"outer\" for the other." } } : {}),
    ...(previewPath ? { preview_path: previewPath } : {}),
    ...(proofPath ? { proof_path: proofPath } : {}),
    ...(ran.temp ? { temp_comp: { copy_removed: ran.temp.removed, ...(ran.temp.error ? { error: ran.temp.error } : {}) }, checkpoint: ran.checkpoint, receipt: buildReceipt({ before: null, after: { temp_comp: ran.temp }, customMismatches: baseMismatches }), ...ran.sessionFields } : {}),
    notes,
  };
  const part = proofImagePart(proofPath);
  return attachImages(result, part ? [part] : []);
}

// ---------- ae_screen_replace ----------

interface LayerBrief {
  index: number;
  id: number;
  name: string;
  locked: boolean;
  enabled: boolean;
  three_d: boolean;
  in_point?: number;
  out_point?: number;
}

interface ItemInfo {
  kind: "comp" | "footage" | "other";
  item_id: number;
  name: string;
  width: number;
  height: number;
  duration: number;
  has_video: boolean;
  missing: boolean;
  pixel_aspect: number;
  from_layer?: LayerBrief;
}

interface ReplaceInfo {
  comp: { id: number; name: string; width: number; height: number; pixel_aspect: number; fps: number; duration: number; time: number; work_area_start: number; work_area_duration: number; num_layers: number; motion_blur: boolean };
  ae_version: string;
  linear_blending: boolean;
  /** app.project.linearizeWorkingSpace: effects such as Levels only see linear values when this is on. */
  linearize_working_space?: boolean;
  can_set_track_matte: boolean;
  plate: LayerBrief | null;
  insert: ItemInfo | null;
}

interface PlateMeasure {
  frames_measured: number;
  frames_planned: number;
  /** Frames whose screen is one green or blue key colour (sampleKey): its brightness is not a display's black. */
  key_frames?: number;
  black: number | null;
  white: number | null;
  /** The share of the old surface that is its own white (see whiteShare), median over the frames. */
  white_share: number | null;
  p95: number | null;
  edge: EdgeSigma | null;
  insert: { black: number | null; white: number | null; frames: number; source: "measured" | "given" | "assumed" };
  per_frame: Array<{ time: number; p02: number; p50: number; p98: number; visible_share: number }>;
  skipped: string[];
  budget: { renders: number; seconds: number; max_renders: number; max_seconds: number };
  blocked: boolean;
  trimmed: boolean;
  /**
   * How far the corners the insert is pinned to are from the surface's own, in comp px, with the measured corners.
   * outline: a key screen's outline (keyQuadFit), every corner. edges: any other surface whose sides follow straight
   * edges of its own (quadSideEdges, judged frames only); a corner is null where neither of its sides has a clear
   * edge, and is only bounded (measured null) where one has. lines: a surface with no edge of its own but lines on
   * it (a facade's floors and columns, vanish.ts): the quad with its sides through their vanishing points.
   */
  corner_check?: CornerFrame[];
  /** Times the corner check looked at (every pinned corner inside the comp), judged or not: the one nearest ref_time is the reference. */
  corner_times?: number[];
  /** Frames to check that were skipped because a pinned corner lies outside the comp. */
  corners_outside?: number;
  /** Frames the corner check was to render and could not (budget, AE blocked, a failed render). */
  corners_unrendered?: number;
  /** Checked frames on which no corner could be read against an edge, an outline or lines (unjudged). */
  corners_unjudged?: number;
  /** Frames on which the surface (not a key colour) has too few sides on clear edges of their own to check its corners. */
  edges_unjudged?: number;
  /** Why checked frames were left unjudged: a count per reason (see UnjudgedReason), including frames with a corner outside the comp and frames not rendered. */
  unjudged_reasons?: Partial<Record<UnjudgedReason, number>>;
  /** The rendered frame nearest ref_time with the pinned quad on it (comp px): what the proof image is drawn on. */
  ref_shot?: { time: number; image: RgbaImage; quad: Vec2[] };
  /** The reference frame (the checked frame nearest ref_time): when it was left unjudged, why and what each corner showed. */
  ref_unjudged?: { time: number; reason: UnjudgedReason | null; detail: CornerDetail[] };
}

/** What the guarded write sends and what the check expects, built before the write. */
export interface ReplacePlan {
  name: string;
  pin: "power_pin" | "corner_pin";
  insertSize: [number, number];
  times: number[];
  keys: InsertKeys;
  expansionPct: number;
  motionBlur: "none" | "transform_pin" | "force";
  levels: LevelsPlan | null;
  blurriness: number | null;
  reflections: { threshold: number; opacity: number } | null;
  insertStart: number;
  plateId: number | null;
  sourceLayerId: number | null;
  switchOffSource: boolean;
  fps: number;
  /** The screen's outline as the insert's mask (shape): its point count, expansion and feather in the insert's px. */
  shape?: { vertices: number; expansion: number; feather: number } | null;
}

const ROLES = ["ul", "ur", "ll", "lr"] as const;

const sampleIdx = (n: number): number[] => Array.from(new Set([0, Math.floor((n - 1) / 2), n - 1])).filter((i) => i >= 0 && i < n);

interface KeysRead {
  items: Array<{ layer_id: number; found: boolean; effect_found?: boolean; props: Array<{ role: string; numKeys: number; samples: Array<{ time: number; value: unknown }> }> }>;
}

interface EffectRead {
  index: number;
  name: string;
  matchName: string;
  params: Array<{ index: number; name: string; matchName: string; type: string; value: number | number[] | null }>;
}

interface LayerDetail {
  index: number;
  id: number;
  name: string;
  enabled: boolean;
  start_time: number;
  in_point?: number;
  out_point?: number;
  motion_blur: boolean | null;
  blending_mode: number | null;
  track_matte_type: number | null;
  matte_layer_id: number | null;
  opacity?: number | null;
  effects: EffectRead[];
  masks?: Array<{ name: string; vertices: number | null; feather: number[] | null; expansion: number | null }>;
}

interface ReplaceRead {
  comp_id: number;
  num_layers: number;
  comp_motion_blur: boolean | null;
  layers: Array<{ index: number; id: number; name: string; enabled: boolean }>;
  truncated?: boolean;
  details: LayerDetail[];
  insert_comp: { id: number; width: number; height: number; num_layers: number } | null;
  keys: KeysRead | null;
}

interface LookWrote {
  role: string;
  name: string;
  value: number;
}

interface HostWritten extends Record<string, unknown> {
  insert_comp?: { id: number; name: string; width: number; height: number };
  insert_layer?: { index: number; id: number; name: string };
  pin?: { kind: "power_pin" | "corner_pin"; effect_index: number; values_used: "exact" | "expanded"; expansion: Record<string, unknown> };
  pin_fallback?: string | null;
  written?: Array<{ target: string; props: Array<{ role: string; numKeys: number }> }>;
  look?: {
    levels?: { effect_index: number; unit: number; wrote: LookWrote[] };
    blur?: { effect_index: number; wrote: LookWrote[] };
    reflections?: { layer_id: number; blending_mode: number; track_matte_type: number; matte_layer_id: number; opacity?: number; levels: { effect_index: number; unit: number; wrote: LookWrote[] } };
  };
  look_skipped?: Array<{ step: string; reason: string }>;
  source_layer?: { id: number; was_enabled: boolean } | null;
}

const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;

/** Compares the read-back with what the plan said the write would leave. Never throws on a missing piece: it reports it. */
export function replaceMismatches(plan: ReplacePlan, beforeRaw: unknown, afterRaw: unknown, written: HostWritten): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  const before = beforeRaw && typeof beforeRaw === "object" ? (beforeRaw as ReplaceRead) : null;
  const after = afterRaw && typeof afterRaw === "object" ? (afterRaw as ReplaceRead) : null;
  if (!after) return m;
  const insertId = written.insert_layer?.id;
  const reflection = written.look?.reflections;
  if (before) {
    const want = before.num_layers + 1 + (reflection ? 1 : 0);
    expectThat(m, after.num_layers === want, "num_layers", want, after.num_layers, "The layer count is not what the write should leave (the insert layer, and the reflection layer when it was made)");
  }
  const insert = after.details.find((d) => d.id === insertId);
  if (!insert) {
    m.push({ path: "insert_layer", expected: insertId, actual: undefined, message: "The insert layer is not in the read-back" });
    return m;
  }
  expectThat(m, insert.name === written.insert_layer?.name, "insert_layer.name", written.insert_layer?.name, insert.name, "The insert layer's name differs");
  expectThat(m, insert.enabled, "insert_layer.enabled", true, insert.enabled, "The insert layer is switched off");
  expectThat(m, near(insert.start_time, plan.insertStart, 1 / plan.fps + 1e-6), "insert_layer.start_time", plan.insertStart, insert.start_time, "The insert starts at another time");
  if (plan.shape) {
    const mk = (insert.masks ?? []).find((x) => x.name === SHAPE_MASK_NAME);
    if (!mk) m.push({ path: "insert_layer.shape", expected: SHAPE_MASK_NAME, actual: undefined, message: "The screen-shape mask is not on the insert layer" });
    else {
      expectThat(m, mk.vertices === plan.shape.vertices, "insert_layer.shape.vertices", plan.shape.vertices, mk.vertices, "The shape mask has another number of points");
      expectThat(m, mk.expansion !== null && near(mk.expansion, plan.shape.expansion, 0.01), "insert_layer.shape.expansion", plan.shape.expansion, mk.expansion, "The shape mask's expansion did not stick");
      expectThat(m, !!mk.feather && near(mk.feather[0], plan.shape.feather, 0.01), "insert_layer.shape.feather", plan.shape.feather, mk.feather, "The shape mask's feather did not stick");
    }
  }
  const listCapped = after.truncated === true || after.num_layers > after.layers.length;
  if (plan.plateId !== null && !listCapped) {
    const plateNow = after.layers.find((l) => l.id === plan.plateId);
    if (plateNow) expectThat(m, insert.index === plateNow.index - 1, "insert_layer.index", plateNow.index - 1, insert.index, "The insert layer is not directly above the plate");
    else m.push({ path: "plate", expected: plan.plateId, actual: undefined, message: "The plate layer is no longer in the comp" });
  }
  const ic = after.insert_comp;
  if (!ic) m.push({ path: "insert_comp", expected: written.insert_comp?.id, actual: undefined, message: "The insert comp could not be read back" });
  else {
    expectThat(m, ic.width === plan.insertSize[0] && ic.height === plan.insertSize[1], "insert_comp.size", plan.insertSize, [ic.width, ic.height], "The insert comp has another size than planned");
    expectThat(m, ic.num_layers === 1, "insert_comp.num_layers", 1, ic.num_layers, "The insert comp should hold exactly the source layer");
  }

  // Keys: counts and a few values.
  // The pin and the transform are separate items of the same layer.
  const keyItems = (after.keys?.items ?? []).filter((it) => it.layer_id === insertId);
  const keyItem = keyItems.length ? { effect_found: keyItems.every((it) => it.effect_found !== false), props: keyItems.flatMap((it) => it.props) } : null;
  if (!keyItem) m.push({ path: "keys", expected: "the insert layer's keys", actual: undefined, message: "The keys could not be read back" });
  else {
    const set = plan.keys;
    const used = written.pin?.values_used === "exact" ? set.exact : set.expanded;
    const n = plan.times.length;
    const idx = sampleIdx(n);
    const roleProp = (role: string) => keyItem.props.find((p) => p.role === role);
    const compareVec = (role: string, values: Vec2[], tol: number) => {
      const p = roleProp(role);
      if (!p) {
        m.push({ path: `keys.${role}`, expected: "read back", actual: undefined, message: `The ${role} property was not found in the read-back` });
        return;
      }
      expectThat(m, p.numKeys === n, `keys.${role}.numKeys`, n, p.numKeys, "Key count in the read-back differs from the frames written");
      for (const i of idx) {
        const got = p.samples.find((s) => near(s.time, plan.times[i], 1e-6))?.value;
        const same = Array.isArray(got) && values[i].every((v, k) => typeof got[k] === "number" && near(got[k] as number, v, tol));
        expectThat(m, same, `keys.${role}@${plan.times[i]}`, values[i], got, "A key's value differs from what was written");
      }
    };
    if (keyItem.effect_found === false) m.push({ path: "pin", expected: plan.pin, actual: undefined, message: "The pin effect was not found in the read-back" });
    for (const role of ROLES) compareVec(role, used[role], 0.05);
    if (plan.keys.transform) {
      compareVec("position", plan.keys.transform.position, 0.05);
      compareVec("scale", plan.keys.transform.scale, 0.05);
      const rot = roleProp("rotation");
      if (!rot) m.push({ path: "keys.rotation", expected: "read back", actual: undefined, message: "The rotation property was not found in the read-back" });
      else {
        expectThat(m, rot.numKeys === n, "keys.rotation.numKeys", n, rot.numKeys, "Key count in the read-back differs from the frames written");
        for (const i of idx) {
          const got = rot.samples.find((s) => near(s.time, plan.times[i], 1e-6))?.value;
          expectThat(m, typeof got === "number" && near(got, plan.keys.transform.rotation[i], 0.02), `keys.rotation@${plan.times[i]}`, plan.keys.transform.rotation[i], got, "A rotation key differs from what was written");
        }
      }
    }
  }

  // The look: each parameter the host wrote is found again by name and holds its value.
  const wantedByRole = (wrote: LookWrote[]): Record<string, { names: string[] }> => Object.fromEntries(wrote.map((w) => [w.role, { names: [w.name] }]));
  const checkEffect = (layer: LayerDetail | undefined, tag: string, effectIndex: number, unit: number, wrote: LookWrote[]) => {
    const fx = layer?.effects.find((e) => e.index === effectIndex);
    if (!fx) {
      m.push({ path: tag, expected: `effect ${effectIndex}`, actual: undefined, message: "The effect was not found in the read-back" });
      return;
    }
    const where = resolveEffectParams(fx.params, wantedByRole(wrote));
    for (const w of wrote) {
      const pi = where[w.role];
      const p = pi === null || pi === undefined ? undefined : fx.params.find((x) => x.index === pi);
      const got = typeof p?.value === "number" ? p.value : undefined;
      expectThat(m, got !== undefined && near(got, w.value, Math.max(1e-6, Math.abs(unit) * 1e-3)), `${tag}.${w.role}`, w.value, got, "A parameter's value in the read-back differs from what was written");
    }
  };
  const lv = written.look?.levels;
  if (lv) checkEffect(insert, "levels", lv.effect_index, lv.unit, lv.wrote);
  const bl = written.look?.blur;
  if (bl) checkEffect(insert, "blur", bl.effect_index, 1, bl.wrote);
  // CC Power Pin's Expansion, when it was set as a parameter.
  const exp = written.pin?.expansion as { mode?: string; params?: Array<{ side: string; matchName?: string; name?: string; value: number }> } | undefined;
  if (exp && exp.mode === "param" && Array.isArray(exp.params)) {
    const pinFx = insert.effects.find((e) => e.index === written.pin?.effect_index);
    for (const want of exp.params) {
      const ep = pinFx?.params.find((x) => (want.matchName ? x.matchName === want.matchName : x.name === want.name));
      expectThat(m, typeof ep?.value === "number" && near(ep.value as number, want.value, 1e-3 + Math.abs(want.value) * 1e-3), `pin.expansion.${want.side}`, want.value, ep?.value, "CC Power Pin's Expansion in the read-back differs from what was written");
    }
  }
  const forceIdx = (written.motion_blur as { force_effect_index?: number } | undefined)?.force_effect_index;
  if (plan.motionBlur === "force" && typeof forceIdx === "number") {
    const fb = insert.effects.find((e) => e.index === forceIdx);
    expectThat(m, fb !== undefined && /Force Motion Blur/i.test(fb.matchName + " " + fb.name), "motion_blur.force_effect", "CC Force Motion Blur", fb?.matchName, "CC Force Motion Blur is not on the insert layer in the read-back");
  }
  if (plan.motionBlur === "transform_pin") {
    expectThat(m, insert.motion_blur === true, "insert_layer.motion_blur", true, insert.motion_blur, "The layer's motion blur switch is off");
    expectThat(m, after.comp_motion_blur === true, "comp.motion_blur", true, after.comp_motion_blur, "The comp's motion blur switch is off, so the layer's blur will not render");
  }
  if (reflection) {
    const rl = after.details.find((d) => d.id === reflection.layer_id);
    if (!rl) m.push({ path: "reflection_layer", expected: reflection.layer_id, actual: undefined, message: "The reflection layer is not in the read-back" });
    else {
      expectThat(m, rl.blending_mode === reflection.blending_mode, "reflection.blending_mode", reflection.blending_mode, rl.blending_mode, "The reflection layer is not in Screen mode");
      expectThat(m, rl.matte_layer_id === insertId && rl.track_matte_type === reflection.track_matte_type, "reflection.track_matte", { layer: insertId, type: reflection.track_matte_type }, { layer: rl.matte_layer_id, type: rl.track_matte_type }, "The reflection layer is not matted by the insert's alpha");
      if (!listCapped) expectThat(m, rl.index === insert.index - 1, "reflection.index", insert.index - 1, rl.index, "The reflection layer is not directly above the insert");
      if (typeof reflection.opacity === "number" && typeof rl.opacity === "number") expectThat(m, near(rl.opacity, reflection.opacity, 0.5), "reflection.opacity", reflection.opacity, rl.opacity, "The reflection layer's opacity differs from what was written");
      checkEffect(rl, "reflection.levels", reflection.levels.effect_index, reflection.levels.unit, reflection.levels.wrote);
    }
  }
  if (plan.switchOffSource && plan.sourceLayerId !== null) {
    const src = after.layers.find((l) => l.id === plan.sourceLayerId);
    if (src) expectThat(m, src.enabled === false, "source_layer.enabled", false, src.enabled, "The original layer is still switched on");
    else if (!listCapped) m.push({ path: "source_layer", expected: plan.sourceLayerId, actual: undefined, message: "The original layer is no longer in the comp" });
  }
  return m;
}

/** How far (comp px) from a tracked corner the edges of its sides are looked for when the corners are snapped to them: well past CORNER_REFUSE_MAX_PX. */
export const CORNER_SNAP_SEARCH_PX = 32;
/** A snapped corner counts only when both its sides are found along this share of their length, on a line, ... */
const CORNER_SNAP_MIN_LINE_SHARE = 0.6;
/** ... with no second strong edge competing on more than this share of the scan lines ... */
const CORNER_SNAP_MAX_COMPETING = 0.3;

/**
 * One frame's corners against the straight edges the sides snap to, the way ae_screen_corners finds them: from the
 * tracked corners, within CORNER_SNAP_SEARCH_PX, each side's edge is scanned and fitted and each corner is where its
 * two lines meet (snapQuad, "edge_intersection"). When two rectangles compete in the search area (a display's own
 * edge inside a body's or bezel's), the inner one is taken, a screen being the picture inside its frame, as
 * ae_screen_corners does. The distance from each tracked corner to its snapped corner is what is judged.
 * Null (the frame is unjudged, not failed) when any corner has no line meeting, a side's edge is faint, on too
 * little of its length, or has a second edge as strong beside it (rows of windows, a textured surface), or the
 * snapped corners are not a convex quad. Cost: one Sobel and two ridge scans per side (about 100 samples per
 * scan line), a few tens of milliseconds on an HD frame next to the render it follows.
 */
export function snapCornerFrame(gray: GrayImage, quad: Vec2[], scale: number, t: number): CornerFrame | null {
  return snapCornerFrameWhy(gray, quad, scale, t).entry;
}

/** Why a corner frame could not be judged. */
export const UNJUDGED_REASONS = ["no_intersection", "faint_edge", "short_edge", "competing_edge", "not_convex", "corner_outside_comp", "not_rendered"] as const;
export type UnjudgedReason = (typeof UNJUDGED_REASONS)[number];

/** What was measured at one corner of an unjudged frame (the reference frame's detail). */
export interface CornerDetail {
  corner: (typeof CORNER_NAMES)[number];
  /** The reason this corner could not be read, or null when it could. */
  reason: UnjudgedReason | null;
  /** What the two sides at this corner showed in the side-edge scan ("on_edge", "off", "none (faint)", "none (rival)"), null when that scan was not made. */
  sides: [string, string] | null;
  /** How the edge snap found the corner ("edge_intersection" when two lines met), the strength of the edge there (gray levels per image px), the share of scan lines it was found on, and the share with a second strong edge. */
  snap_method: SnapMethod;
  edge_strength: number | null;
  line_share: number;
  competing_share: number;
}

/** The reason one corner snap is not sound, or null. */
export function cornerSnapReason(c: CornerSnap): UnjudgedReason | null {
  if (c.method !== "edge_intersection") return "no_intersection";
  if ((c.edge_strength ?? 0) < SIDE_EDGE_MIN) return "faint_edge";
  if (c.line_share < CORNER_SNAP_MIN_LINE_SHARE) return "short_edge";
  if (c.competing_share > CORNER_SNAP_MAX_COMPETING) return "competing_edge";
  return null;
}

/** The reason that names a frame: the one most corners share (ties: the order of UNJUDGED_REASONS). */
export function mainReason(reasons: Array<UnjudgedReason | null>): UnjudgedReason | null {
  let best: UnjudgedReason | null = null;
  let n = 0;
  for (const r of UNJUDGED_REASONS) {
    const k = reasons.filter((x) => x === r).length;
    if (k > n) {
      best = r;
      n = k;
    }
  }
  return best;
}

/** snapCornerFrame with the reason a frame is left unjudged, and what each corner showed. */
export function snapCornerFrameWhy(gray: GrayImage, quad: Vec2[], scale: number, t: number): { entry: CornerFrame | null; reason: UnjudgedReason | null; detail: CornerDetail[] } {
  const guesses = quad.map((q) => [q[0] * scale - 0.5, q[1] * scale - 0.5] as Vec2);
  const o = { searchPx: CORNER_SNAP_SEARCH_PX * scale, patchSize: Math.max(9, Math.round(15 * scale) | 1) };
  let snap = snapQuad(gray, guesses, { ...o, prefer: "outer" });
  const inner = snapQuad(gray, guesses, { ...o, prefer: "inner" });
  if (competingRectangles(snap.corners, inner.corners, scale).two) snap = inner;
  const reasons = snap.corners.map(cornerSnapReason);
  const detail: CornerDetail[] = snap.corners.map((c, i) => ({
    corner: CORNER_NAMES[i],
    reason: reasons[i],
    sides: null,
    snap_method: c.method,
    edge_strength: c.edge_strength === null ? null : r2(c.edge_strength),
    line_share: r2(c.line_share),
    competing_share: r2(c.competing_share),
  }));
  if (reasons.some((x) => x !== null)) return { entry: null, reason: mainReason(reasons), detail };
  const measured = snap.corners.map((c) => [(c.snapped[0] + 0.5) / scale, (c.snapped[1] + 0.5) / scale] as Vec2);
  if (!quadCheck(measured).ok) return { entry: null, reason: "not_convex", detail };
  const per = measured.map((m, k) => Math.hypot(m[0] - quad[k][0], m[1] - quad[k][1]));
  const sides = per.map((_, i) => (Math.max(per[i], per[(i + 1) % 4]) > CORNER_OFF_PX ? "off" : "on_edge"));
  return { entry: { time: r4(t), source: "edges", max_px: r2(Math.max(...per)), per_corner: per.map(r2), measured: measured.map((m) => [r2(m[0]), r2(m[1])] as Vec2), sides }, reason: null, detail };
}

/** The reason a side-edge scan left a side unjudged. */
function sideReason(x: SideEdge): UnjudgedReason | null {
  if (x.status !== "none") return null;
  if (x.reason === "rival") return "competing_edge";
  if (x.reason === "outside") return "corner_outside_comp";
  return "faint_edge";
}

/** A side as the corner entry's `sides` lists it. */
const sideLabel = (x: SideEdge): string => (x.status === "none" ? `none (${x.reason})` : x.status);

/** How far the measured sides' lengths may differ from the pinned ones (as a share) for the lines to be taken for the same rectangle. */
const SHIFTED_SIDE_RATIO = 0.25;

/**
 * Whether the quad is pulled off the surface as a whole: all four sides have a single clear edge, the four lines meet in
 * the corners of a convex quad, and its sides are about as long as the pinned ones (the same rectangle, moved). A region
 * on a wall has no clear edges, a facade has rows of them; neither gets here.
 */
function shiftedQuadFound(se: ReturnType<typeof quadSideEdges>, quad: Vec2[]): boolean {
  if (se.sides.some((x) => x.status === "none")) return false;
  const at = se.corners.map((c) => c.at);
  if (at.some((p) => p === null)) return false;
  const found = at as Vec2[];
  if (!quadCheck(found).ok) return false;
  for (let i = 0; i < 4; i++) {
    const want = Math.hypot(quad[(i + 1) % 4][0] - quad[i][0], quad[(i + 1) % 4][1] - quad[i][1]);
    const got = Math.hypot(found[(i + 1) % 4][0] - found[i][0], found[(i + 1) % 4][1] - found[i][1]);
    if (!(want > 0) || Math.abs(got - want) > SHIFTED_SIDE_RATIO * want) return false;
  }
  return true;
}

/**
 * One rendered frame's corners against the surface's own: a key screen's outline, the straight edges any other
 * surface's sides follow, or (where it has no outline of its own) the surface's line families. `entry` is null
 * where none of them could be read (unjudged); `noEdges` says the sides followed no clear straight edges.
 * `reason` names why a frame was left unjudged and `detail` what each corner showed (see UnjudgedReason).
 *
 * Pins that are well off the surface (a quad 12 px from the screen it is meant for) have no side within the narrow
 * band the pins' own edges are looked for in. Then the sides are searched over the wide band: where all four have a
 * single clear edge and those make the same rectangle moved, the frame is judged, and its distance is the answer. Edges
 * are compared by strength there (a line is scored by the gradient across 65% of the side), so a strong edge is not
 * outvoted by weaker texture beside it; the strong things that are not the side (a mark inside the screen) cover too
 * little of it to be a line.
 */
export function cornerFrameAt(
  image: RgbaImage,
  quad: Vec2[],
  scale: number,
  t: number,
  isRef: boolean
): { entry: CornerFrame | null; noEdges: boolean; reason?: UnjudgedReason; detail?: CornerDetail[] } {
  const quadImg = quad.map((q) => [q[0] * scale - 0.5, q[1] * scale - 0.5] as Vec2);
  const sk = sampleKey(image, quadImg);
  if (sk && isKeyHue(sk.rgb)) {
    // The key screen's own corners here, against the ones the insert will be pinned to.
    const fit = keyQuadFit(keyStrength(image, sk, [0, 0, image.width, image.height]), quadImg);
    if (!fit?.corners) return { entry: null, noEdges: false, reason: "no_intersection", detail: [] };
    const measured = fit.corners.map((c) => [(c[0] + 0.5) / scale, (c[1] + 0.5) / scale] as Vec2);
    const per = measured.map((m, k) => Math.hypot(m[0] - quad[k][0], m[1] - quad[k][1]));
    return { entry: { time: r4(t), source: "outline", max_px: r2(Math.max(...per)), per_corner: per.map(r2), measured: measured.map((m) => [r2(m[0]), r2(m[1])] as Vec2) }, noEdges: false };
  }
  // Any other surface: its sides against the straight edges they follow.
  const gray = toGray(image);
  const entryOf = (se: ReturnType<typeof quadSideEdges>): CornerFrame => {
    const per = se.corners.map((c) => (c.off_px === null ? null : r2(c.off_px / scale)));
    const known = per.filter((v): v is number => v !== null);
    return {
      time: r4(t),
      source: "edges",
      max_px: known.length ? Math.max(...known) : 0,
      per_corner: per,
      measured: se.corners.map((c) => (c.at ? ([r2((c.at[0] + 0.5) / scale), r2((c.at[1] + 0.5) / scale)] as Vec2) : null)),
      sides: se.sides.map(sideLabel),
    };
  };
  // The sides over the wide band first: with the narrow band alone, a weak ridge beside a side passes for its edge and the
  // strong edge a few px further out is never seen (strengths are compared over everything the wide band holds).
  const wide = quadSideEdges(gray, quadImg, sideEdgeBand(quadImg, scale, true));
  const se = wide.judged ? wide : quadSideEdges(gray, quadImg, sideEdgeBand(quadImg, scale));
  if (wide.judged || se.judged) {
    const entry = entryOf(se);
    // On the frame nearest the reference, the sides against the surface's line families too: an edge "missed"
    // by pins that run with the floors and columns is a row of windows, not the surface's outline.
    const known = entry.per_corner.filter((v): v is number => v !== null);
    if (isRef && known.length && Math.max(...known) > CORNER_OFF_PX) {
      const L = quadLines(gray, quadImg);
      if (L.aligned) {
        entry.lines_px = r2(Math.max(...L.aligned.map((p, k) => Math.hypot((p[0] + 0.5) / scale - quad[k][0], (p[1] + 0.5) / scale - quad[k][1]))));
        entry.lines_turn_deg = Math.max(...L.turn_deg!);
      }
    }
    return { entry, noEdges: false };
  }
  // No side on its edge (every corner pulled off it together, a plate with no key colour): the four sides over the wide
  // band make the same rectangle moved, or else the edges the sides snap to from here, as ae_screen_corners finds them.
  // Quietly unjudged where they are not clear and single. The surface's line families do not excuse these: the edges are
  // clear and single, and a screen pulled off them together still runs with the surface's lines.
  if (shiftedQuadFound(wide, quadImg)) return { entry: entryOf(wide), noEdges: false };
  const snapped = snapCornerFrameWhy(gray, quad, scale, t);
  if (snapped.entry) return { entry: snapped.entry, noEdges: false };
  // No outline of its own (a region on a facade): the sides against the surface's own line families. Two sides
  // on single clear edges say the pins follow the surface's outline (a screen, a plate), and its picture's
  // lines do not judge it; a side on one row of windows among others is no outline.
  const outlined = se.sides.filter((x) => x.status === "on_edge" && !x.rival).length >= 2;
  const L = outlined ? null : quadLines(gray, quadImg);
  if (L?.aligned) {
    const al = L.aligned.map((p) => [r2((p[0] + 0.5) / scale), r2((p[1] + 0.5) / scale)] as Vec2);
    const per = al.map((p, k) => r2(Math.hypot(p[0] - quad[k][0], p[1] - quad[k][1])));
    return { entry: { time: r4(t), source: "lines", max_px: Math.max(...per), per_corner: per, measured: al, sides: L.turn_deg!.map((d) => `turns ${d} deg`) }, noEdges: true };
  }
  // Unjudged: what each corner's two sides showed over the wide band, and the edge snap's own reading.
  const cornerReasons = CORNER_NAMES.map((_, k) => sideReason(wide.sides[(k + 3) % 4]) ?? sideReason(wide.sides[k]));
  let reason = mainReason(cornerReasons);
  if (reason === null) {
    // Every side has an edge but the corners do not make a rectangle like the pinned one.
    const at = wide.corners.map((c) => c.at);
    if (at.some((p) => p === null)) reason = "no_intersection";
    else reason = quadCheck(at as Vec2[]).ok ? "competing_edge" : "not_convex";
  }
  const detail: CornerDetail[] = CORNER_NAMES.map((name, k) => {
    const prev = wide.sides[(k + 3) % 4];
    const next = wide.sides[k];
    const sn = snapped.detail[k];
    return {
      corner: name,
      reason: cornerReasons[k] ?? sn?.reason ?? null,
      sides: [sideLabel(prev), sideLabel(next)],
      snap_method: sn?.snap_method ?? "unchanged",
      edge_strength: Math.min(prev.strength, next.strength),
      line_share: sn?.line_share ?? 0,
      competing_share: sn?.competing_share ?? 0,
    };
  });
  return { entry: null, noEdges: true, reason, detail };
}

/** Counts one more frame left unjudged for `reason`. */
function countReason(out: PlateMeasure, reason: UnjudgedReason, n = 1): void {
  const r = (out.unjudged_reasons ??= {});
  r[reason] = (r[reason] ?? 0) + n;
}

/**
 * Renders the plate before the write and measures on it: the corner check on `cornerTimes` (the whole shot, whatever
 * match_look says), and, when `needMeasure`, the plate's black, white, 95th percentile inside the moved quad and the
 * bezel's softness on `measureTimes`, and the insert. `times` is every time to render (both lists and the sheet's).
 */
async function measureLook(
  ctx: ToolContext,
  p: {
    opId: string;
    compId: number;
    comp: { width: number; height: number };
    based: PlanarTrack;
    corners: Vec2[];
    times: number[];
    measureTimes: number[];
    cornerTimes: number[];
    refTime: number;
    keep: Map<number, RgbaImage | null>;
    insertItem: ItemInfo | null;
    insertGiven: { black?: number; white?: number };
    insertStart: number;
    needMeasure: boolean;
    framesDir: string;
    toolName: string;
    maxRenders: number;
    maxSeconds: number;
    trimmed: boolean;
  }
): Promise<PlateMeasure> {
  // max_renders caps the look measurement (planned before); the corner check's frames come on top, so only the clock cuts here.
  const maxRenders = Math.max(p.maxRenders, p.times.length + 3);
  const budget = createRenderBudget({ maxRenders, maxSeconds: p.maxSeconds });
  const out: PlateMeasure = {
    frames_measured: 0,
    frames_planned: p.needMeasure ? p.measureTimes.length : p.times.length,
    black: null,
    white: null,
    white_share: null,
    p95: null,
    edge: null,
    insert: { black: p.insertGiven.black ?? null, white: p.insertGiven.white ?? null, frames: 0, source: p.insertGiven.black !== undefined || p.insertGiven.white !== undefined ? "given" : "assumed" },
    per_frame: [],
    skipped: [],
    budget: { renders: 0, seconds: 0, max_renders: p.maxRenders, max_seconds: p.maxSeconds },
    blocked: false,
    trimmed: p.trimmed,
    corners_unrendered: 0,
    corners_outside: 0,
  };
  const measureSet = new Set(p.needMeasure ? p.measureTimes : []);
  const cornerSet = new Set(p.cornerTimes);
  const p02s: number[] = [];
  const p98s: number[] = [];
  const p95s: number[] = [];
  const whiteShares: number[] = [];
  let keyFrames = 0;
  let edgeDone = false;
  const refNearest = p.times.reduce((b, t) => (Math.abs(t - p.refTime) < Math.abs(b - p.refTime) ? t : b), p.times[0]);
  for (let i = 0; i < p.times.length; i++) {
    const t = p.times[i];
    const wantCorner = cornerSet.has(t);
    if (out.blocked) {
      out.skipped.push(`${r2(t)} s: not rendered, AE stopped responding`);
      if (wantCorner) out.corners_unrendered = (out.corners_unrendered ?? 0) + 1;
      continue;
    }
    if (budget.exhausted()) {
      out.skipped.push(`${r2(t)} s: render budget reached`);
      if (wantCorner) out.corners_unrendered = (out.corners_unrendered ?? 0) + 1;
      continue;
    }
    let rendered = false;
    try {
      const snap = await renderFrame(ctx, p.opId, p.compId, t, i, p.framesDir, p.toolName);
      rendered = true;
      budget.spend();
      await yieldLoop();
      if (p.keep.has(t)) p.keep.set(t, snap.image);
      const wantMeasure = measureSet.has(t);
      if (!wantCorner && !wantMeasure) continue;
      const fr = frameAt(p.based, t);
      if (!fr || !fr.H) {
        if (wantMeasure) out.skipped.push(`${r2(t)} s: the track has no motion here`);
        if (wantCorner) out.corners_outside = (out.corners_outside ?? 0) + 1;
        continue;
      }
      const quad = p.corners.map((c) => applyH(fr.H as Mat3, c));
      if (quad.some((q) => q === null)) {
        if (wantMeasure) out.skipped.push(`${r2(t)} s: a corner is behind the plane`);
        if (wantCorner) out.corners_outside = (out.corners_outside ?? 0) + 1;
        continue;
      }
      const scale = snap.image.width / p.comp.width;
      if (t === refNearest) out.ref_shot = { time: r4(t), image: snap.image, quad: quad as Vec2[] };
      if (wantCorner) {
        // A corner outside the comp cannot be measured against an edge that is not rendered: the frame is skipped.
        if (!cornersInsideComp(quad as Vec2[], p.comp.width, p.comp.height)) {
          out.corners_outside = (out.corners_outside ?? 0) + 1;
        } else {
          (out.corner_times ??= []).push(r4(t));
          const got = cornerFrameAt(snap.image, quad as Vec2[], scale, t, t === refNearest);
          if (got.entry) (out.corner_check ??= []).push(got.entry);
          else {
            out.corners_unjudged = (out.corners_unjudged ?? 0) + 1;
            countReason(out, got.reason ?? "no_intersection");
            if (t === refNearest) out.ref_unjudged = { time: r4(t), reason: got.reason ?? null, detail: got.detail ?? [] };
          }
          if (got.noEdges) out.edges_unjudged = (out.edges_unjudged ?? 0) + 1;
        }
      }
      if (!wantMeasure) continue;
      const poly = (quad as Vec2[]).map((q) => [q[0] * scale, q[1] * scale] as [number, number]);
      const mask = rasterizePolygon(snap.image.width, snap.image.height, poly, 0);
      const stats = lumaQuantiles(snap.image, mask, [0.02, 0.5, 0.95, 0.98]);
      const share = stats.pixels / Math.max(1, polygonArea(poly));
      if (share < 0.5) {
        out.skipped.push(`${r2(t)} s: under half of the screen is inside the frame`);
        continue;
      }
      p02s.push(stats.values[0]);
      p95s.push(stats.values[2]);
      p98s.push(stats.values[3]);
      whiteShares.push(whiteShare(snap.image, mask, stats.values[3]));
      const quadImg = (quad as Vec2[]).map((q) => [q[0] * scale - 0.5, q[1] * scale - 0.5] as Vec2);
      const sk = sampleKey(snap.image, quadImg);
      if (sk && isKeyHue(sk.rgb)) keyFrames++;
      out.per_frame.push({ time: r4(t), p02: r4(stats.values[0]), p50: r4(stats.values[1]), p98: r4(stats.values[3]), visible_share: r3(Math.min(1, share)) });
      if (!edgeDone && t === refNearest) {
        edgeDone = true;
        out.edge = quadEdgeSigma(toGray(snap.image), (quad as Vec2[]).map((q) => [q[0] * scale - 0.5, q[1] * scale - 0.5] as Vec2), scale);
      }
    } catch (err) {
      if (isAeBlocked(err)) out.blocked = true;
      if (!rendered && wantCorner) out.corners_unrendered = (out.corners_unrendered ?? 0) + 1;
      out.skipped.push(`${r2(t)} s: ${errMessage(err)}`);
    }
  }
  if (out.corners_outside) countReason(out, "corner_outside_comp", out.corners_outside);
  if (out.corners_unrendered) countReason(out, "not_rendered", out.corners_unrendered);
  out.frames_measured = p02s.length;
  out.key_frames = keyFrames;
  if (p02s.length > 0) {
    out.black = median(p02s);
    out.white = median(p98s);
    out.white_share = median(whiteShares);
    out.p95 = median(p95s);
  }

  // The insert, when it is a comp: up to three frames of the span it plays.
  if (p.needMeasure && p.insertItem && p.insertItem.kind === "comp" && p.insertGiven.black === undefined && p.insertGiven.white === undefined && !out.blocked) {
    const dur = p.insertItem.duration;
    const first = p.times[0];
    const last = p.times[p.times.length - 1];
    const at = [first, (first + last) / 2, last].map((t) => clamp(t - p.insertStart, 0, Math.max(0, dur - 0.001)));
    const blacks: number[] = [];
    const whites: number[] = [];
    for (let i = 0; i < at.length && !budget.exhausted(); i++) {
      try {
        const snap = await renderFrame(ctx, p.opId, p.insertItem.item_id, at[i], 1000 + i, p.framesDir, p.toolName);
        budget.spend();
        const mask = new Float32Array(snap.image.width * snap.image.height).fill(1);
        const st = lumaQuantiles(snap.image, mask, [0.02, 0.98], { minAlpha: 250 });
        if (st.pixels > 0) {
          blacks.push(st.values[0]);
          whites.push(st.values[1]);
        }
      } catch (err) {
        if (isAeBlocked(err)) break;
        out.skipped.push(`insert at ${r2(at[i])} s: ${errMessage(err)}`);
      }
    }
    if (blacks.length > 0) out.insert = { black: median(blacks), white: median(whites), frames: blacks.length, source: "measured" };
  }
  out.budget = { ...budget.used, max_renders: p.maxRenders, max_seconds: p.maxSeconds };
  return out;
}

// ---------- the picture of a screen replacement: refusals, checks, verdict ----------

/** A refusal that is already a finished result (the track gate), thrown from inside the queue and returned by the handler. */
export class ResultRefusal extends Error {
  constructor(readonly result: Record<string, unknown>) {
    super(typeof result.message === "string" ? result.message : "refused");
  }
}

const SIX = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * The refusal of a track that ended in the middle of the asked range (gate.check ended_early): from when to when it
 * covers, how much of the asked range is missing, and what to do about it. The user may accept it.
 */
function endedEarlyRefusal(row: TrackCheckRow, c: TrackCoverage, others: TrackCheckRow[]): Record<string, unknown> {
  const gate: Record<string, unknown> = {
    check: "ended_early",
    measured_s: c.missing_s,
    limit_s: row.refuse_limit,
    missing_s: c.missing_s,
    missing_share: c.missing_share,
    covered: { from: c.covered[0], to: c.covered[1] },
    asked: { from: c.asked[0], to: c.asked[1] },
    from: c.covered[0],
    to: c.covered[1],
    ended: c.ends.map((e) => ({ direction: e.direction, reason: e.reason, kind: e.kind, at: e.at, last_solved: e.last_solved, missing_s: e.missing_s, ...(e.why ? { why: e.why } : {}) })),
  };
  return {
    ok: false,
    code: "track_quality",
    error: "track_quality",
    outcome: "not_applied",
    applied: false,
    gate,
    ...(others.length ? { also_over: others.map((r) => ({ check: r.check, measured: r.measured, limit: r.refuse_limit, unit: r.unit })) } : {}),
    needs_user: true,
    message: `The track ended before the shot did: ${coverageSentence(c)} An insert written from it would stop where the track stops. Nothing was written.`,
    report_to_user: `The screen would be missed for the last ${r2(c.missing_s)} s (${r2(c.missing_share * 100)}%) of the shot: the track only covers ${r2(c.covered[0])}-${r2(c.covered[1])} s. Nothing was written.`,
    next_steps: [
      `Track again from a reference frame after ${r2(c.covered[1])} s (ae_track_multi with a ref_time inside the missing part) and join the two tracks with ae_track_join, then call ae_screen_replace again.`,
      "Or shorten the range on purpose: pass range {start, end} inside the covered part, if the user wants the insert only there.",
      "Or tell the user what is missing and ask whether to go on with the shorter insert: only if they agree, call again with allow_weak_track: true and user_instruction set to their words.",
    ],
  };
}

/**
 * The refusal of a track that is too weak (code track_quality, outcome not_applied): `gate` is the worst of the
 * checks over its refuse limit (which check, the value, the limit, where in time), `also_over` lists the others.
 * The user may accept the track: allow_weak_track with user_instruction.
 */
export function trackGateRefusal(tq: TrackQuality): Record<string, unknown> {
  const over = tq.checks.filter((r) => r.verdict === "refuse");
  const ratio = (r: TrackCheckRow) => r.measured / r.refuse_limit;
  const early = over.find((r) => r.check === "ended_early" && r.coverage);
  if (early && early.coverage) return endedEarlyRefusal(early, early.coverage, over.filter((r) => r !== early));
  const worst = over.reduce((m, r) => (ratio(r) > ratio(m) ? r : m), over[0]);
  const gate: Record<string, unknown> = {
    check: worst.check,
    measured: worst.measured,
    limit: worst.refuse_limit,
    unit: worst.unit,
    ...(worst.unit === "s" ? { measured_s: worst.measured, limit_s: worst.refuse_limit } : {}),
    ...(worst.from !== undefined ? { from: worst.from } : {}),
    ...(worst.to !== undefined ? { to: worst.to } : {}),
  };
  return {
    ok: false,
    code: "track_quality",
    error: "track_quality",
    outcome: "not_applied",
    applied: false,
    gate,
    ...(over.length > 1 ? { also_over: over.filter((r) => r !== worst).map((r) => ({ check: r.check, measured: r.measured, limit: r.refuse_limit, unit: r.unit })) } : {}),
    needs_user: true,
    message: `The track is too weak to write from: ${worst.summary} (limit ${worst.refuse_limit} ${worst.unit === "share" ? "as a share" : worst.unit}). Nothing was written.`,
    next_steps: [
      "Track the weak stretch again (more points, a bigger area, or ae_track_multi with continue_track_id), then call ae_screen_replace again.",
      "Or tell the user what is wrong and ask whether to go on with it: only if they agree, call again with allow_weak_track: true and user_instruction set to their words.",
    ],
  };
}

/** The coverage of the track as a picture check (check "coverage"): a warn when the track ended before the asked range, with how much of the shot the insert covers. Null when it did not. */
export function coveragePictureCheck(tq: TrackQuality, accepted: boolean): PictureCheck | null {
  const row = tq.checks.find((r) => (r.check === "ended_early" || r.check === "ended_at_cut") && r.coverage);
  const c = row?.coverage;
  if (!row || !c) return null;
  if (endedAtCutOnly(c)) return { check: "ended_at_cut", verdict: "warn", summary: cutSentence(c), worst_times: [c.covered[0], c.covered[1]] };
  const lost = row.verdict === "refuse";
  return {
    check: "coverage",
    verdict: "warn",
    summary: `The insert covers ${r2(c.covered[0])}-${r2(c.covered[1])} s of the shot${lost ? ", the rest is not replaced" : ""}. ${coverageSentence(c)}${lost && accepted ? " The user accepted this." : ""}`,
    worst_times: [c.covered[0], c.covered[1]],
  };
}

/** The track's own check for the picture block: warn (or pass) from what the gate measured, with the refused rows shown as accepted when the user accepted them. */
export function trackPictureCheck(tq: TrackQuality, accepted: boolean): PictureCheck {
  const hits = tq.checks.filter((r) => r.verdict !== "pass" && r.check !== "ended_early" && r.check !== "ended_at_cut");
  const times = hits.flatMap((r) => [r.from, r.to]).filter((t): t is number => typeof t === "number");
  const worstTimes = [...new Set(times)].slice(0, 5);
  if (hits.length === 0) return { check: "track", verdict: "pass", summary: `The track is sound: ${tq.frames_ok} of ${tq.frames} frames solved, nothing over a limit.` };
  const text = hits.map((r) => r.summary).join(" ");
  const refused = hits.some((r) => r.verdict === "refuse");
  return {
    check: "track",
    verdict: "warn",
    summary: refused && accepted ? `${text} The user accepted this weak track.` : text,
    ...(worstTimes.length ? { worst_times: worstTimes } : {}),
  };
}

/** Each reason a frame is left unjudged, in plain words (the end of "mostly because ..."). */
export const UNJUDGED_WORDS: Record<UnjudgedReason, string> = {
  no_intersection: "the edges found on the sides do not meet in corners",
  faint_edge: "the edge along the screen's sides is too faint to read (a plain wall, or a screen as dark as what is beside it)",
  short_edge: "an edge could be followed along only a short part of each side",
  competing_edge: "a second strong edge runs beside the screen's edge (texture, a bezel, something in front of it)",
  not_convex: "the corners read off the edges do not make a convex four-sided shape",
  corner_outside_comp: "a corner lies outside the comp",
  not_rendered: "the frame was not rendered",
};

/**
 * The corner check of the whole shot as one picture check (check "corners"). A refusal the user accepted is a warn
 * ("accepted"). More than half the checked frames with no readable edge (a region on a wall, a hand over the edge), or
 * no frame to check, is `not_verified` but `not_measurable` (listed, not counted on its own: the patch check's slip
 * stands in); frames the check could not render are a real `not_verified`. `detail` carries extra sentences.
 */
export function cornersPictureCheck(
  a: CornerAssessment,
  o: { accepted: boolean; outside: number; detail?: string[]; reasons?: Partial<Record<UnjudgedReason, number>>; refDetail?: CornerDetail[] }
): PictureCheck {
  const times = [...a.over].sort((x, y) => y.max_px - x.max_px).slice(0, 5).map((x) => x.time).sort((x, y) => x - y);
  const extraOutside = (n: number) => `${n} frame${n === 1 ? "" : "s"} skipped: a pinned corner lies outside the comp.`;
  const extra = [...(o.outside > 0 ? [extraOutside(o.outside)] : []), ...(o.detail ?? [])].join(" ");
  const tail = extra ? ` ${extra}` : "";
  const via = a.method === "key" ? "the key screen's outline" : a.method === "edges" ? "the straight edges of its sides" : a.method === "lines" ? "the surface's own lines" : null;
  const reasons = Object.fromEntries(Object.entries(o.reasons ?? {}).filter(([, n]) => typeof n === "number" && n > 0)) as Record<string, number>;
  const why1 = mainReason(UNJUDGED_REASONS.flatMap((r) => Array.from({ length: reasons[r] ?? 0 }, () => r)));
  const withReasons = (c: PictureCheck): PictureCheck => ({
    ...c,
    ...(Object.keys(reasons).length ? { unjudged_reasons: reasons } : {}),
    ...(o.refDetail?.length ? { reference_detail: o.refDetail } : {}),
  });
  const withMethod = (c: PictureCheck): PictureCheck => withReasons(a.method ? { ...c, method: a.method } : c);
  const overText = a.worst ? `${a.over.length} of ${a.judged} judged frames have a corner more than ${CORNER_OFF_PX} px off the surface's own edge (worst ${a.worst.max_px} px at ${r2(a.worst.time)} s).` : "";
  if (a.verdict === "refuse") {
    const why = a.reason === "max_px" ? `a frame is more than ${CORNER_REFUSE_MAX_PX} px off` : `more than ${Math.round(CORNER_REFUSE_SHARE * 100)}% of the judged frames are over ${CORNER_OFF_PX} px off`;
    const parts = [overText ? `${overText.replace(/\.$/, "")} (${why}).` : "", ...(o.detail ?? []), ...(o.outside > 0 ? [extraOutside(o.outside)] : []), o.accepted ? "The user accepted these corners." : ""].filter((x) => x);
    return withMethod({ check: "corners", verdict: o.accepted ? "warn" : "fail", summary: parts.join(" "), ...(times.length ? { worst_times: times } : {}) });
  }
  if (a.verdict === "warn") return withMethod({ check: "corners", verdict: "warn", summary: `${overText}${tail}`, worst_times: times });
  if (a.verdict === "not_verified") {
    if (a.unrendered > 0) {
      return withReasons({ check: "corners", verdict: "not_verified", summary: `${a.unrendered} of the frames to check were not rendered (the render budget ran out, or AE did not answer), so the corners were checked on ${a.checked} frames only.${tail}`, ...(times.length ? { worst_times: times } : {}) });
    }
    const why = a.checked === 0 ? "no frame had every pinned corner inside the comp" : `${a.unjudged} of ${a.checked} checked frames could not be judged${why1 ? `, mostly because ${UNJUDGED_WORDS[why1]}` : ""}`;
    return withReasons({ check: "corners", verdict: "not_verified", not_measurable: true, summary: `The corners could not be checked against the surface: ${why}.${tail}` });
  }
  return withMethod({ check: "corners", verdict: "pass", summary: `The corners are within ${CORNER_OFF_PX} px of the surface's own edge on all ${a.judged} judged frames, judged by ${via ?? "its edges"}${a.unjudged ? ` (${a.unjudged} more had no readable edge)` : ""}.${tail}` });
}

/**
 * The picture block of a screen replacement: the checks made before the write (corners, track) and, in "full", what the
 * patch check of the insert found. The verdict is the worst of the counted checks and the patch verdict. quick: no patch
 * check, a warn check says so, the verdict is never better than warn. off: no verdict (warn at best, never pass), a check says it was
 * switched off on the user's instruction.
 */
export function mergePicture(o: { checks: PictureCheck[]; patch: PictureBlock | null; mode: "full" | "quick" | "off"; instruction?: string }): PictureBlock {
  const own = o.checks;
  const counted = own.filter((c) => c.not_measurable !== true).map((c) => c.verdict);
  if (o.mode === "full" && o.patch) {
    const block: PictureBlock = { ...o.patch, verdict: worstVerdict([o.patch.verdict, ...counted]), checks: [...own, ...o.patch.checks] };
    return block;
  }
  if (o.mode === "off") {
    const note: PictureCheck = { check: "picture_check", verdict: "warn", summary: `The picture check was switched off on the user's instruction${o.instruction ? ` ("${o.instruction.slice(0, 200)}")` : ""}: the patch check was not run and the verdict is not a measurement.` };
    return { verdict: "warn", checks: [...own, note] };
  }
  const skipped: PictureCheck = { check: "patch_check", verdict: "warn", summary: "The patch check of the insert was skipped (picture_check quick): slip along the track, leaks, pops and gaps in the range were not measured." };
  return { verdict: worstVerdict(["warn", ...counted]), checks: [...own, skipped] };
}

/** One sentence for the user: what the picture check found and what to do. */
export function screenReport(picture: PictureBlock, checkpoint?: unknown): string {
  const worstOf = (v: PictureVerdictName) => picture.checks.find((c) => c.verdict === v && c.not_measurable !== true) ?? picture.checks.find((c) => c.verdict === v);
  const where = (c: PictureCheck | undefined) => (c?.worst_times?.length ? ` (at ${c.worst_times.map(r2).join(", ")} s)` : "");
  const first = (s: string) => s.replace(/\s+/g, " ").split(/(?<=\.)\s/)[0].replace(/\.$/, "");
  const undo = checkpoint ? ` Undo goes through the checkpoint.` : "";
  const cov = picture.checks.find((c) => c.check === "coverage" || c.check === "ended_at_cut");
  const covText = cov ? ` ${first(cov.summary)}.` : "";
  // Something stands in front of the surface: the way out, and how it is judged again.
  const occ = picture.checks.find((c) => c.check === "occlusion" && (c.verdict === "fail" || c.verdict === "warn"));
  const occText = occ ? " To hold it out: ae_occluder_matte with this insert, the plate, the same track, region = the insert's four corners and the same expansion_pct; it judges the insert again when it is done and returns `picture` (rejudge)." : "";
  if (picture.verdict === "pass") return `Screen replaced and the picture check passed over ${picture.frames_checked ?? "the checked"} frames${picture.range ? ` (${r2(picture.range[0])}-${r2(picture.range[1])} s)` : ""}.${covText}`;
  if (picture.verdict === "warn") {
    const c = worstOf("warn");
    return `Screen replaced; the picture check passed with a warning${c ? `: ${c.check}: ${first(c.summary)}${where(c)}` : ""}.${c?.check === "coverage" || c?.check === "ended_at_cut" ? "" : covText}${occText}`;
  }
  if (picture.verdict === "fail") {
    const c = worstOf("fail");
    return `The insert is written and kept, but the picture check failed${c ? `: ${c.check}: ${first(c.summary)}${where(c)}` : ""}.${undo}${covText}${occText}`;
  }
  const c = worstOf("not_verified");
  return `The insert is written and kept, but the picture could not be verified${c ? `: ${c.check}: ${first(c.summary)}${where(c)}` : ""}.${undo}${covText}`;
}

/** Fewer than this many sampled times: the patch check cannot judge a pop between neighbours. */
const PICTURE_SPREAD = 16;
/** Neighbour pairs near the worst track frames. */
const PICTURE_PAIRS = 4;
/** The patch check of the insert may take this long (seconds). */
const PICTURE_SECONDS = 120;
/** The most region_track entries (the patch check takes up to 1000). */
const MAX_REGION_TRACK = 1000;

/**
 * The comp times near the track's worst frames: the ok frames with the largest expected error (ties, and tracks
 * without one, give the largest steps of the quad's centre), at most `n`, inside [start, end].
 */
export function worstTrackTimes(track: PlanarTrack, corners: Vec2[], start: number, end: number, n: number): number[] {
  const inside = track.frames.filter((f) => f.ok && f.H && f.time >= start - 1e-6 && f.time <= end + 1e-6);
  const withErr = inside.filter((f) => typeof f.expected_px === "number" && f.time !== track.ref_time).sort((a, b) => (b.expected_px as number) - (a.expected_px as number));
  const out: number[] = withErr.slice(0, n).map((f) => f.time);
  if (out.length < n) {
    const centre = (f: PlanarFrame): Vec2 | null => {
      const q = corners.map((c) => applyH(f.H as Mat3, c));
      return q.some((p) => p === null) ? null : [mean((q as Vec2[]).map((p) => p[0])), mean((q as Vec2[]).map((p) => p[1]))];
    };
    const steps: Array<{ t: number; d: number }> = [];
    for (let i = 1; i < inside.length; i++) {
      const a = centre(inside[i - 1]);
      const b = centre(inside[i]);
      if (a && b) steps.push({ t: inside[i].time, d: Math.hypot(b[0] - a[0], b[1] - a[1]) });
    }
    steps.sort((x, y) => y.d - x.d);
    for (const s of steps) if (out.length < n && !out.includes(s.t)) out.push(s.t);
  }
  return out.sort((a, b) => a - b);
}

/** What the insert covers of the plate layer's range, and whether the layer has to be cut to the frames the track covers. */
export interface InsertCoverage {
  /** The plate layer's range inside the comp (its in and out points, else the whole comp). */
  plate: [number, number];
  /** The frames the keys cover: first key to the end of the last key's frame. */
  covered: [number, number];
  /** The part of the plate range with no key before and after the covered range, in seconds. */
  missing_before_s: number;
  missing_after_s: number;
  missing_s: number;
  /** More than half a frame is missing at either end: the layer is cut to `covered`. */
  trim: boolean;
}

/**
 * Where the insert may exist: the plate layer's range (in and out points clipped to the comp) against the frames the keys cover.
 * Nothing is pinned by a held or extrapolated key outside the covered range, so the layer is cut there. Pure.
 */
export function insertCoverageSpan(o: { firstKey: number; lastKey: number; fd: number; plateIn?: number; plateOut?: number; compDuration: number }): InsertCoverage {
  const lo = Math.max(0, typeof o.plateIn === "number" ? o.plateIn : 0);
  const hi = Math.min(o.compDuration, typeof o.plateOut === "number" ? o.plateOut : o.compDuration);
  const covered: [number, number] = [Math.max(lo, o.firstKey), Math.min(hi, o.lastKey + o.fd)];
  const before = Math.max(0, covered[0] - lo);
  const after = Math.max(0, hi - covered[1]);
  const slack = 0.5 * o.fd + 1e-6;
  return { plate: [lo, hi], covered, missing_before_s: r4(before), missing_after_s: r4(after), missing_s: r4(before + after), trim: before > slack || after > slack };
}

/**
 * The coverage of the insert as a picture check: a warn when the insert layer, as written, covers less than the plate layer's range, with the sentence
 * that says from when to when. Null when it covers all of it (to a frame). `insert` is the layer's in and out points as After Effects has them.
 */
export function insertCoverageCheck(o: { insert: [number, number]; plate: [number, number]; fd: number }): PictureCheck | null {
  const slack = 0.5 * o.fd + 1e-6;
  const before = Math.max(0, o.insert[0] - o.plate[0]);
  const after = Math.max(0, o.plate[1] - o.insert[1]);
  if (before <= slack && after <= slack) return null;
  const parts: string[] = [];
  if (before > slack) parts.push(`${r2(o.plate[0])} to ${r2(o.insert[0])} s`);
  if (after > slack) parts.push(`${r2(o.insert[1])} to ${r2(o.plate[1])} s`);
  return {
    check: "coverage",
    verdict: "warn",
    summary: `The insert covers ${r2(o.insert[0])} to ${r2(o.insert[1])} s of the plate layer's ${r2(o.plate[0])} to ${r2(o.plate[1])} s: the track does not reach ${parts.join(" or ")}, so the old screen shows there and is not replaced.`,
    worst_times: [r2(o.insert[0]), r2(o.insert[1])],
  };
}

/**
 * The patch check of the insert layer over its own in and out points, with the same track (as region_track, the corners
 * as the region): 16 spread frames plus neighbour pairs near the worst track frames. Never throws: a check that could
 * not run is `not_verified`. Called after the write has released the queue.
 */
export async function insertPatchCheck(
  ctx: ToolContext,
  p: { compId: number; expect: { project_path: string; comp_id?: number }; insertId: number; inOut: [number, number]; fps: number; refTime: number; corners: Vec2[]; expansionPct: number; frames: PlanarFrame[]; based: PlanarTrack }
): Promise<PictureBlock> {
  try {
    const fd = 1 / (p.fps > 0 ? p.fps : 25);
    // Only frames inside both the insert layer and the track's solved frames: the track holds its last frame beyond them, so a sample there would measure the plate moving away from a held pin.
    const firstOk = p.frames.reduce((m, f) => Math.min(m, f.time), Infinity);
    const lastOk = p.frames.reduce((m, f) => Math.max(m, f.time), -Infinity);
    const start = Math.max(0, p.inOut[0], Number.isFinite(firstOk) ? firstOk : 0);
    const end = Math.max(start, Math.min(p.inOut[1] - fd, Number.isFinite(lastOk) ? lastOk : Infinity));
    const times = pictureSampleTimes({ start, end, fps: p.fps, spread: PICTURE_SPREAD, neighbourAt: worstTrackTimes(p.based, p.corners, start, end, PICTURE_PAIRS) });
    const inside = p.frames.filter((f) => f.ok && f.H && f.time >= start - fd && f.time <= end + fd);
    const stride = Math.max(1, Math.ceil(inside.length / MAX_REGION_TRACK));
    const regionTrack = inside.filter((_, i) => i % stride === 0 || i === inside.length - 1).slice(0, MAX_REGION_TRACK).map((f) => ({ time: f.time, homography: (f.H as Mat3).slice() }));
    // The occlusion check reuses the renders of the patch check: the quad at each rendered time is the corners carried by the nearest solved frame.
    const occlusion = new OcclusionCollector();
    const solved = inside.filter((f) => f.H);
    const quadAt = (t: number): Vec2[] | null => {
      let best: PlanarFrame | null = null;
      for (const f of solved) if (best === null || Math.abs(f.time - t) < Math.abs(best.time - t)) best = f;
      if (!best || Math.abs(best.time - t) > 1.5 * fd) return null;
      const q = p.corners.map((c) => applyH(best!.H as Mat3, c));
      return q.every((v): v is Vec2 => v !== null) ? q : null;
    };
    const res = await runPatchCheck(
      {
        comp_id: p.compId,
        patch_layers: [{ id: p.insertId }],
        // The screen with the overscan the insert is written with: pixels under the bezel are meant, not a leak.
        region: { kind: "polygon", points: expandQuad(p.corners, p.expansionPct).map((c) => [c[0], c[1]]) },
        ...(regionTrack.length > 0 ? { region_track: regionTrack } : {}),
        start,
        end,
        times,
        max_samples: Math.min(60, Math.max(2, times.length)),
        ...(p.refTime >= start && p.refTime <= end ? { ref_time: p.refTime } : {}),
        max_seconds: PICTURE_SECONDS,
        // Frozen grain does not apply to an insert (insertOnly): no renders are spent on it.
        grain_probes: 0,
        // The insert is a different picture in the surface and may move against what surrounds it (a phone in front of a background): its slip is measured against the track, where the pinned picture should be.
        slip_reference: "track",
        sheet_max_size: 1000,
        expect: p.expect,
      } as Parameters<typeof runPatchCheck>[0],
      ctx,
      {
        onPair: (pair) => {
          const quad = quadAt(pair.time);
          if (quad) occlusion.add({ time: pair.time, plate: pair.plate, composite: pair.composite, quad, comp: pair.comp });
        },
      }
    );
    const block = insertOnly(pictureVerdict(res));
    // Only when the patch check rendered pairs: a check that could not render has nothing to measure from.
    if (occlusion.count > 0) {
      const occ = occlusionCheck(occlusion.result());
      const checks = [...block.checks, occ];
      block.checks = checks;
      block.verdict = worstVerdict([block.verdict, ...checks.filter((c) => c.not_measurable !== true).map((c) => c.verdict)]);
    }
    return block;
  } catch (err) {
    return { verdict: "not_verified", checks: [{ check: "patch_check", verdict: "not_verified", summary: `The patch check of the insert could not be run: ${errMessage(err)}`.slice(0, 300) }] };
  }
}

const FOLLOW_UPS = [
  "Hands, fingers or objects that cross a green or blue screen: ae_screen_foreground keeps them over the insert (a measured key limited to the insert, the edge's screen light swapped for the new screen, the insert's motion blur centred). On a screen showing a picture (not a key colour) they need a roto layer of your own as a holdout (Roto Brush and Mocha have no scripting).",
  "Match the plate's grain with ae_patch_grain, then run ae_patch_check again (patch_layers the insert, region the corners, region_track the same track) to see that the picture still holds: this call already checked it once (see picture).",
];

/**
 * The refusal of corners the check could not judge at the reference frame (code corners_not_verified, nothing written): why
 * (counts per reason, and the reference frame's detail), and the two ways on: the user seats a draft rectangle, or says the
 * corners are right as they are.
 */
export function cornersNotVerifiedRefusal(o: { measure: PlateMeasure | null; corners: Vec2[]; refTime: number; plate?: unknown; compId: number }): Record<string, unknown> {
  const reasons = o.measure?.unjudged_reasons ?? {};
  const why = mainReason(UNJUDGED_REASONS.flatMap((r) => Array.from({ length: reasons[r] ?? 0 }, () => r)));
  const ref = o.measure?.ref_unjudged;
  const refWhy = ref?.reason ?? why;
  const words = refWhy ? UNJUDGED_WORDS[refWhy] : "no frame could be read against an edge";
  const rounded = o.corners.map((p) => [r2(p[0]), r2(p[1])]);
  return {
    ok: false,
    code: "corners_not_verified",
    error: "corners_not_verified",
    outcome: "not_applied",
    applied: false,
    needs_user: true,
    message: `The corners could not be checked against the surface at the reference frame (${r2(o.refTime)} s): ${words}. A wrong corner would put the insert in the wrong place and look right, so nothing was written. The proof image shows the corners as given.`,
    unjudged_reasons: reasons,
    ...(ref ? { reference: { time: ref.time, reason: ref.reason, corners: ref.detail } } : {}),
    report_to_user: "I cannot tell from the picture whether these corners sit on the screen, so I wrote nothing. I can draw a rectangle with four nulls on the frame for you to drag onto the screen's corners, or you can tell me the corners are right as they are.",
    next_steps: [
      `Make a draft rectangle at these corners with ae_screen_draft (action create, comp_id ${o.compId}, ${o.plate ? `layer ${JSON.stringify(o.plate)}` : "layer: the plate"}, corners ${JSON.stringify(rounded)}, time ${r2(o.refTime)}) and ask the user to drag its four nulls onto the screen's corners (at a frame where the picture is sharp) and to say when they sit. Then track the screen again from that frame with those corners (ae_track_multi) and call ae_screen_replace with corners_from_draft: true.`,
      "Or, if the user says the corners are right as they are, call again with allow_unverified_corners: true and user_instruction set to their words.",
    ],
  };
}

/** One plain line in the panel log when a refusal waits for the user to seat a screen draft. */
function logDraftNeed(ctx: ToolContext, result: Record<string, unknown>): void {
  if (result.code === "corners_not_verified" || result.code === "ask_first_draft") ctx.log?.("info", "Screen draft needed: the corners cannot be taken from the picture alone. A draft rectangle is to be seated on the screen.");
}

/** "Ask first" is on and the corners are the model's own choice: nothing is written until the user seats a draft or says they are fine. */
export function askFirstDraftRefusal(o: { corners: Vec2[]; refTime?: number; compId: number; plate?: unknown }): Record<string, unknown> {
  const rounded = o.corners.map((p) => [r2(p[0]), r2(p[1])]);
  return {
    ok: false,
    code: "ask_first_draft",
    error: "ask_first_draft",
    outcome: "not_applied",
    applied: false,
    needs_user: true,
    message: "Ask first is on, so ae_screen_replace does not write from corners the assistant chose itself, even when they check out. Nothing was written. The user seats the corners on a draft rectangle, or says these corners are fine (accept_corners: true with user_instruction quoting them; a user_instruction given for another flag does not count).",
    report_to_user: "Before I replace the screen I put a rectangle with four nulls on the frame at the corners I found: please drag the four nulls onto the screen's corners (the edge between UL and UR is the top of the picture) and tell me when it sits, or tell me these corners are fine.",
    next_steps: [
      `Make the draft at these corners: ae_screen_draft (action create, comp_id ${o.compId}, ${o.plate ? `layer ${JSON.stringify(o.plate)}` : "layer: the plate"}, corners ${JSON.stringify(rounded)}${o.refTime !== undefined ? `, time ${r2(o.refTime)}` : ""}). Tell the user the report_to_user sentence and wait until they say it sits.`,
      "Then ae_screen_draft read, track the screen again from that frame with those corners (ae_track_multi, region.area the four corners, ref_time that time), and call ae_screen_replace again with corners_from_draft: true.",
      "Or, if the user says the corners are fine as they are, call again with accept_corners: true and user_instruction set to their words about the corners (an instruction given for another flag does not pass this gate).",
    ],
  };
}

/** The corners are a draft the user seated, but the track was made from other corners (its reference frame is another): nothing is written. */
export function trackFromOtherCornersRefusal(o: { storedRef: number; refTime: number; corners: Vec2[]; compId: number }): Record<string, unknown> {
  const rounded = o.corners.map((p) => [r2(p[0]), r2(p[1])]);
  return {
    ok: false,
    code: "track_from_other_corners",
    error: "track_from_other_corners",
    outcome: "not_applied",
    applied: false,
    message: `The stored track was made from the frame at ${r2(o.storedRef)} s, with other corners, and the draft's corners are the ones at ${r2(o.refTime)} s. Pinning that track to these corners would carry its drift from the old ones into the replacement. Nothing was written: track the screen again from ${r2(o.refTime)} s with these corners.`,
    track_ref_time: r4(o.storedRef),
    draft_time: r4(o.refTime),
    corners: rounded,
    next_steps: [
      `Track the screen again from ${r2(o.refTime)} s with the draft's corners: ae_track_multi { comp_id: ${o.compId}, region: { area: ${JSON.stringify(rounded)} }, ref_time: ${r2(o.refTime)} } (finish it with continue_track_id if it returns one).`,
      `Then call ae_screen_replace again with that track_id, corners_from_draft: true and ref_time ${r2(o.refTime)}.`,
    ],
  };
}

/** An insert of the same name is already in the comp: replacing it in place is not built, and a second one is not made silently. */
export function insertExistsRefusal(o: { name: string; layerId: number; compId: number }): Record<string, unknown> {
  return {
    ok: false,
    code: "insert_exists",
    error: "insert_exists",
    outcome: "not_applied",
    applied: false,
    needs_user: true,
    message: `The comp already has a layer named "${o.name}" (id ${o.layerId}). ae_screen_replace cannot update an insert in place, and it does not put a second one beside it without being told. Nothing was written.`,
    existing_layer: { id: o.layerId, name: o.name },
    next_steps: [
      "Ask the user whether the old insert may go. If they agree, remove it (the layer, and its comp in the Project panel if nothing else uses it) and call again.",
      "Or call again with another name, to put the corrected insert beside the old one on purpose.",
    ],
  };
}

/** The corner check when the corners are the user's draft: the reference frame passes as user_draft, the rest of the shot is as measured. */
export function userDraftCheck(base: PictureCheck, refTime: number): PictureCheck {
  const { not_measurable, ...rest } = base;
  const refSentence = `At the reference frame (${r2(refTime)} s) the corners are the user's own, seated on the draft rectangle (method user_draft).`;
  const elsewhere = not_measurable ? "No other frame of the shot could be judged against an edge, so the tracked corners are not checked elsewhere." : base.summary;
  return {
    ...rest,
    verdict: not_measurable ? "pass" : base.verdict,
    method: "user_draft",
    ...(base.method ? { elsewhere_method: base.method } : {}),
    reference_frame: { time: r4(refTime), method: "user_draft", verdict: "pass" },
    summary: `${refSentence} ${elsewhere}`,
  };
}

/** The corner check as it reads when the user accepted corners that could not be judged: a warn, not a failure to measure. */
export function acceptedUnverifiedCheck(c: PictureCheck, refReason: UnjudgedReason | null): PictureCheck {
  const counts = c.unjudged_reasons ?? {};
  const reason = refReason ?? mainReason(UNJUDGED_REASONS.flatMap((r) => Array.from({ length: counts[r] ?? 0 }, () => r)));
  const words = reason ? ` (${UNJUDGED_WORDS[reason]})` : "";
  const { not_measurable: _nm, ...rest } = c;
  return { ...rest, verdict: "warn", summary: `The user accepted these corners although they could not be checked against the surface at the reference frame${words}. ${c.summary}` };
}

/** What a replace call found out that its answer carries even when it is refused: the corners proof drawn on the reference frame. */
interface ReplaceState {
  proofPath?: string | null;
}

/** The answer with the corners proof attached (path in `corners_proof_path`, and the image when it is small enough). */
function withCornersProof<T extends Record<string, unknown>>(result: T, proofPath: string | null | undefined): T {
  if (!proofPath) return result;
  (result as Record<string, unknown>).corners_proof_path = proofPath;
  const part = proofImagePart(proofPath);
  const old = takeImages(result);
  return attachImages(result, part ? [part, ...old] : old);
}

async function screenReplace(ctx: ToolContext, args: AeScreenReplaceArgs, state: ReplaceState): Promise<Record<string, unknown>> {
  const toolName = "ae_screen_replace";
  const opId = ctx.bridge.newOpId();
  const framesDir = defaultFramesDir();
  const label = `ae_screen_replace(${args.comp_id})`;
  const notes: string[] = [];
  let corners: Vec2[] = (args.corners ?? []) as Vec2[];
  const fromDraft = args.corners_from_draft === true;
  let draftWarnings: string[] = [];
  let draftLayers: Record<string, { id: number; name: string }> = {};
  let fitResult: Record<string, unknown> | null = null;

  // A flag that lets a weaker picture through is the user's to give: refused before anything is read or written.
  const loose = args as unknown as Record<string, unknown>;
  const needsUser = requireUserInstruction(loose, "allow_corner_offset") ?? requireUserInstruction(loose, "allow_unverified_corners") ?? requireUserInstruction(loose, "allow_weak_track") ?? requireUserInstruction(loose, "accept_corners") ?? requireUserInstruction(loose, "picture_check", (v) => v === "off");
  if (needsUser) return needsUser;
  // Ask first (the setting): the model does not write from corners it chose itself; the user seats a draft, or says the corners are fine
  // (accept_corners, with their words: an instruction given for another flag does not count, and accept_corners without words was refused above).
  if (ctx.settings?.get().plan.ask_first === true && !fromDraft && args.accept_corners !== true) {
    return askFirstDraftRefusal({ corners, refTime: args.ref_time, compId: args.comp_id, plate: args.plate });
  }
  // The checks of the picture that are made before the write (the track, the corners), and what the user accepted.
  const pictureChecks: PictureCheck[] = [];
  const acceptedChecks: string[] = [];

  // ----- before the write: read, validate, measure (read-only renders) -----
  const prep = await queued(ctx, label, opId, async () => {
    // Guard first: a wrong project or a quarantine must refuse before up to max_seconds of plate renders, not after.
    // runGuardedWrite checks again right before the write.
    ctx.quarantine.assertClear();
    await verifyTargetGuard(ctx, { project_path: args.expect.project_path, comp_id: args.expect.comp_id ?? args.comp_id }, `${opId}_pre`);
    const info = await readHost<ReplaceInfo>(ctx, opId, "info", "screenrepInfo", {
      comp_id: args.comp_id,
      ...(args.plate ? { plate: args.plate } : {}),
      insert: args.insert.item_id !== undefined ? { item_id: args.insert.item_id } : { layer: args.insert.layer },
    }, toolName);
    const comp = info.comp;
    const par = parOf(comp.pixel_aspect);
    if (par !== 1) {
      if (args.motion_blur === "transform_pin") {
        throw new PlanarError(
          "refused",
          `The comp's pixels are not square (pixel aspect ${r3(par)}), and motion_blur transform_pin puts a similarity of the track on the layer transform, which is worked out for square pixels only. Use motion_blur force (CC Force Motion Blur) or none.`
        );
      }
      notes.push(
        `The comp's pixels are not square (pixel aspect ${r3(par)}): the screen's aspect was worked out as it shows (each comp pixel ${r3(par)} wide), and the square-pixel insert is pinned so that it shows at that aspect. The track's px are comp pixels.`
      );
    }
    const item = info.insert;
    if (!item) throw new PlanarError("not_found", "The insert could not be resolved.");
    if (item.kind === "comp" && item.item_id === comp.id) {
      throw new PlanarError("bad_args", "The insert is the target comp itself: a comp cannot contain itself.");
    }
    if (args.insert.layer && info.plate && item.from_layer && item.from_layer.id === info.plate.id) {
      throw new PlanarError("bad_args", "The insert layer is the plate layer: the insert has to be a different layer from the one being replaced.");
    }
    if (args.reflections) {
      if (!info.plate) throw new PlanarError("bad_args", "Reflections need the plate layer.");
      if (!info.can_set_track_matte) throw new PlanarError("refused", `Reflections need layer-based track mattes (After Effects 23 or later); this is AE ${info.ae_version}.`);
      if (info.plate.locked) throw new PlanarError("refused", `The plate "${info.plate.name}" is locked; unlock it or turn the reflections off.`);
    }
    if (args.insert.layer && args.switch_off_source_layer && item.from_layer?.locked) {
      throw new PlanarError("refused", `The insert layer "${item.from_layer.name}" is locked, so it cannot be switched off; unlock it or pass switch_off_source_layer false.`);
    }

    const track = await resolveTrackSource(ctx, opId, args.comp_id, args.track);
    if (track.comp_size[0] !== comp.width || track.comp_size[1] !== comp.height) {
      throw new PlanarError("refused", `The track was made in a ${track.comp_size[0]}x${track.comp_size[1]} comp and comp ${args.comp_id} is ${comp.width}x${comp.height}: the points are in comp pixels, so the sizes must match.`);
    }
    if (track.model === "perspective" && track.ref_points.length < 4) {
      throw new PlanarError("refused", `The track is a perspective track with ${track.ref_points.length} points; a perspective needs 4 or more. Track more points (ae_screen_corners suggests them) or use a similarity track.`);
    }
    let refTime = args.ref_time ?? track.ref_time;
    if (fromDraft) {
      // The corners are the user's: read from the draft at ref_time (the playhead where they left it, by default).
      const fpsD = comp.fps > 0 ? comp.fps : 25;
      refTime = args.ref_time ?? snapFrame(comp.time >= 0 && comp.time <= comp.duration ? comp.time : track.ref_time, fpsD);
      const draft = await readDraftForUse(ctx, opId, args.comp_id, refTime, toolName);
      corners = draft.corners;
      draftWarnings = draft.warnings;
      draftLayers = draft.layers as Record<string, { id: number; name: string }>;
      notes.push(`The corners are the screen draft's at ${r2(refTime)} s: the four nulls the user seated.`, ...draft.warnings);
      // A track that started from other corners is not pinned: it is made again from this frame.
      const storedRef = args.track.track_id ? (loadTrack(args.track.track_id)?.ref_time ?? track.ref_time) : track.ref_time;
      if (Math.abs(storedRef - refTime) > 0.5 / fpsD) throw new ResultRefusal(trackFromOtherCornersRefusal({ storedRef, refTime, corners, compId: args.comp_id }));
      const wanted = `${args.name ?? item.name} INSERT`;
      const there = (await readComp(ctx, opId, args.comp_id, undefined, toolName)).layers.find((l) => l.name === wanted);
      if (there) throw new ResultRefusal(insertExistsRefusal({ name: wanted, layerId: there.id, compId: args.comp_id }));
    }
    const based = relativeTo(track, refTime);
    const refFrame = frameAt(based, refTime);
    if (!refFrame || !refFrame.ok || !refFrame.H) {
      throw new PlanarError("bad_args", `The track has no solved motion at ${r2(refTime)} s, so that cannot be the frame the corners were taken on. Pass a ref_time where the track is ok.`);
    }
    const qc = quadCheck(corners);
    if (!qc.ok) throw new PlanarError("bad_args", `The corners do not make a quad at ${r2(refTime)} s: ${qc.reason}. Give them in the order UL, UR, LR, LL (ae_screen_corners returns them so).`);
    const half = 0.5 / (based.fps || 25);
    const inRange = based.frames.filter((f) => !args.range || (f.time >= args.range.start - half && f.time <= args.range.end + half));
    const okFrames = inRange.filter((f) => f.ok && f.H !== null);
    if (okFrames.length === 0) throw new PlanarError("bad_args", "No frame of the track is ok inside that range, so there is nothing to write.");
    if (okFrames.length > MAX_KEYS) {
      throw new PlanarError("bad_args", `The track has ${okFrames.length} frames to write, over the ${MAX_KEYS} keys per property one call writes. Write it in ranges (range: {start, end}).`);
    }
    // The track is judged before anything is rendered or written: a weak one is refused (the user may accept it).
    const quality = trackQuality(track, args.range);
    if (quality.verdict === "refuse" && !args.allow_weak_track) throw new ResultRefusal(trackGateRefusal(quality));
    if (quality.verdict === "refuse") acceptedChecks.push("weak_track");
    pictureChecks.push(trackPictureCheck(quality, args.allow_weak_track));
    const coverageCheck = coveragePictureCheck(quality, args.allow_weak_track === true);
    if (coverageCheck) pictureChecks.push(coverageCheck);
    if (track.model !== "perspective" && track.model !== "affine") {
      notes.push(`The track is a ${track.model} track: the screen moves without changing its shape. If the camera or the screen turns, track four points with the perspective model.`);
    }

    // The aspect and the insert comp, as the screen shows: comp pixels are `par` wide.
    const est = estimateAspect(toDisplay(corners, par), [(comp.width / 2) * par, comp.height / 2]);
    const aspect = args.insert_aspect ?? est.aspect;
    if (!(aspect >= 0.1 && aspect <= 10)) throw new PlanarError("bad_args", `The screen's aspect came out at ${r3(aspect)}; give insert_aspect.`);
    if (args.insert_aspect === undefined) {
      const about = est.common_ratio ? `, about ${est.common_ratio.name}` : "";
      if (est.method === "assumed_focal") {
        notes.push(
          `The screen's aspect (${r3(aspect)}${about}) is a guess: the corners do not fix the focal length, so it was assumed to be the comp width; range ${r3(est.range[0])}-${r3(est.range[1])}. Pass insert_aspect if you know the panel's ratio.`
        );
      } else if (est.method === "edge_lengths") {
        notes.push(`The screen's aspect (${r3(aspect)}${about}) is the ratio of the mean edge lengths (no perspective in the corners); pass insert_aspect if you know the panel's ratio.`);
      } else {
        notes.push(
          `The screen's aspect (${r3(aspect)}${about}) was estimated from the corners in perspective, range ${r3(est.range[0])}-${r3(est.range[1])}; pass insert_aspect if you know the panel's ratio.`
        );
      }
    }
    const srcW = item.width * (item.pixel_aspect > 0 ? item.pixel_aspect : 1);
    if (Math.abs(item.pixel_aspect - 1) > 1e-6) notes.push(`"${item.name}" has non-square pixels (${r3(item.pixel_aspect)}); its width was scaled by that for the fit.`);
    const insertSize = insertCompSize({ width: srcW, height: item.height }, aspect, args.fit);
    // An insert of another shape than the screen (a landscape picture into a portrait screen): say how it was fitted.
    const ia = srcW / item.height;
    const mismatch = Math.max(ia / aspect, aspect / ia);
    if (mismatch > 1.15) {
      const kept = Math.round(100 / mismatch);
      const shape = (a: number) => (a > 1.05 ? "landscape" : a < 0.95 ? "portrait" : "square");
      fitResult = { mode: args.fit, insert_aspect: r3(ia), screen_aspect: r3(aspect), shown_share_pct: kept };
      notes.push(
        args.fit === "fill"
          ? `The insert is ${shape(ia)} (${r3(ia)}:1) and the screen is ${shape(aspect)} (${r3(aspect)}:1). With fit "fill" (the default) the insert covers the whole screen and only about ${kept}% of its picture is shown: the rest is cropped at its ${ia > aspect ? "sides" : "top and bottom"}. Pass fit "fit" to show all of it with empty bars.`
          : `The insert is ${shape(ia)} (${r3(ia)}:1) and the screen is ${shape(aspect)} (${r3(aspect)}:1). With fit "fit" all of the insert is shown and about ${100 - kept}% of the screen is left empty (bars). Pass fit "fill" to cover the screen and crop the picture.`
      );
    }

    // Measuring: renders of the plate before the write.
    const sheet = args.contact_sheet ? pickSheetFrames({ ...based, frames: okFrames }, corners, refTime) : [];
    const needMeasure = args.match_look || args.reflections;
    const planned = needMeasure
      ? planSampleTimes({ times: okFrames.map((f) => f.time), refTime, sheet: sheet.map((s) => s.time), maxSamples: args.max_samples, maxRenders: args.max_renders })
      : { times: sheet.map((s) => s.time).slice(0, args.max_renders), trimmed: sheet.length > args.max_renders };
    const keep = new Map<number, RgbaImage | null>();
    for (const s of sheet) keep.set(s.time, null);
    fs.mkdirSync(framesDir, { recursive: true });
    // The corner check looks at the whole shot whatever the look needs: every check_every_s over the solved frames.
    const cornerTimes = planCornerTimes({ times: okFrames.map((f) => f.time), refTime, everyS: args.check_every_s });
    const allTimes = [...new Set([...planned.times, ...cornerTimes])].sort((a, b) => a - b);
    let measure: PlateMeasure | null = null;
    if (allTimes.length > 0) {
      measure = await measureLook(ctx, {
        opId,
        compId: args.comp_id,
        comp,
        based,
        corners,
        times: allTimes,
        measureTimes: planned.times,
        cornerTimes,
        refTime,
        keep,
        insertItem: item,
        insertGiven: { black: args.insert_black, white: args.insert_white },
        insertStart: args.insert_start ?? 0,
        needMeasure,
        framesDir,
        toolName,
        maxRenders: args.max_renders,
        maxSeconds: args.max_seconds,
        trimmed: planned.trimmed,
      });
    }
    // Corners more than CORNER_OFF_PX from the surface's own, on the checked frame nearest the reference: the insert
    // would sit at the wrong angle (the HD tablet's were 33 px off and nothing stopped it). A key screen is measured by
    // its outline; another surface by the straight edges its sides follow, where they follow any. Away from the
    // reference the corners can be right and the track still leave the surface's edge elsewhere, or something cover it
    // (HD plate 08: the plate's top edge 7-9 px below the track's at the shot's start, the insert's top strip over the
    // car): more than 25% of the judged frames over 4 px, or any over 12 px, refuses too; less is a warn in the picture.
    const cc = measure?.corner_check ?? [];
    const checkedTimes = measure?.corner_times ?? [];
    const nearT = checkedTimes.length ? checkedTimes.reduce((b, t) => (Math.abs(t - refTime) < Math.abs(b - refTime) ? t : b), checkedTimes[0]) : null;
    // Corners that run with the surface's lines at the reference: an "edge" missed elsewhere is a row of windows.
    const refEntry = cc.find((x) => x.time === nearT);
    const linesAgree = refEntry?.lines_turn_deg !== undefined && refEntry.lines_turn_deg <= LINES_AGREE_DEG;
    // The user's own corners at the reference frame are not measured against edges: that frame passes as user_draft, and the
    // rest of the shot is checked as always.
    const refUnjudged = fromDraft && !refEntry && nearT !== null && measure?.ref_unjudged ? 1 : 0;
    const assessed = assessCorners({ frames: fromDraft ? cc.filter((x) => x.time !== nearT) : cc, unjudged: (measure?.corners_unjudged ?? 0) - refUnjudged, unrendered: measure?.corners_unrendered ?? 0, linesAgree });
    // The proof of the corners, before anything else can refuse: given (red) against measured (cyan), on the reference frame.
    if (measure?.ref_shot) {
      try {
        const shot = measure.ref_shot;
        const png = drawGivenCornersProof(shot.image, [comp.width, comp.height], {
          given: shot.quad,
          measured: refEntry ? refEntry.measured : null,
          givenLabel: LABEL_GIVEN,
          measuredLabel: refEntry ? LABEL_MEASURED_ON_EDGES : LABEL_NOT_MEASURED,
          maxSize: 1000,
        });
        state.proofPath = writePng(framesDir, `corners_proof_${opId}`, png);
      } catch {
        state.proofPath = null;
      }
    }
    const cornerDetail: string[] = [];
    const ACCEPT = " Nothing was written. Only the user can accept corners off the surface: ask them, and if they agree call again with allow_corner_offset: true and user_instruction set to their words.";
    let cornerRefusal: PlanarError | null = null;
    // Whether the reference frame (or, by the surface's lines, the frames standing in for it) could be judged at all.
    let refJudged = false;
    if (!fromDraft && cc.length && nearT !== null) {
      // The frame nearest the reference, or when it could not be checked (no outline, edge or line read there)
      // the checked frame nearest it, if most checked frames are off: on the HD facade the floors were not read at the
      // reference, the columns were, and four other frames said 17-18 px; the insert was written leaning.
      // Only the surface's lines say this off the reference: they are the plane's, so a quad that leans on most
      // frames leans at the reference too; an outline or an edge missed elsewhere may be the track's slip there.
      const byLines = cc.filter((x) => x.source === "lines");
      const offMost = byLines.length >= 2 && byLines.filter((x) => x.max_px > CORNER_OFF_PX).length >= 0.5 * byLines.length;
      const near = cc.find((x) => x.time === nearT) ?? (offMost ? byLines.reduce((m, x) => (Math.abs(x.time - refTime) < Math.abs(m.time - refTime) ? x : m), byLines[0]) : undefined);
      refJudged = near !== undefined;
      if (near && near.max_px > CORNER_OFF_PX) {
        const H = frameAt(based, near.time)?.H;
        const Hi = H ? invertH(H as Mat3) : null;
        const atRef = near.measured.map((p) => (Hi && p ? applyH(Hi, p) : null));
        const per = near.per_corner.map((v) => (v === null ? "-" : String(v))).join(", ");
        if (near.source === "outline") {
          const suggest = atRef.every((p) => p !== null) ? (atRef as Vec2[]).map((p) => [r2(p[0]), r2(p[1])]) : null;
          cornerRefusal = new PlanarError(
            "refused",
            `The corners are up to ${near.max_px} px from the key screen's own corners at ${r2(near.time)} s (UL, UR, LR, LL: ${per} px): the insert would sit at the wrong angle. ` +
              (suggest ? `The screen's own corners at ref_time ${r2(refTime)} s are ${JSON.stringify(suggest)}; ae_screen_corners finds them from the screen's outline.` : "Snap them again with ae_screen_corners, which fits the screen's own outline.") +
              ACCEPT
          );
        } else if (near.source === "lines") {
          const SIDES = ["top", "right", "bottom", "left"];
          const suggest = atRef.every((p) => p !== null) ? (atRef as Vec2[]).map((p) => [r2(p[0]), r2(p[1])]) : null;
          cornerRefusal = new PlanarError(
            "refused",
            `The corners follow no edge of the surface, and the lines on it (its floors and columns, courses, rules) run elsewhere: with each side turned through its line family's vanishing point the corners move up to ${near.max_px} px at ${r2(near.time)} s (UL, UR, LR, LL: ${per} px; sides: ${(near.sides ?? []).map((s2, i) => `${SIDES[i]} ${s2}`).join(", ")}). The insert would lean against the surface. ` +
              (suggest ? `Corners that run with the surface at ref_time ${r2(refTime)} s: ${JSON.stringify(suggest)} (ae_screen_corners with edge: "lines" gives them too).` : 'ae_screen_corners with edge: "lines" gives corners that run with the surface.') +
              ACCEPT
          );
        } else {
          const SIDES = ["top", "right", "bottom", "left"];
          const sides = (near.sides ?? []).map((s, i) => `${SIDES[i]} ${s.replace("_", " ")}`).join(", ");
          if (near.lines_turn_deg !== undefined && near.lines_turn_deg <= LINES_AGREE_DEG) {
            cornerDetail.push(`At ${r2(near.time)} s the corners are up to ${near.max_px} px off the nearest straight edges (${sides}), but they run with the surface's own lines (no side turns more than ${r2(near.lines_turn_deg)} degrees to meet its vanishing point): those edges are taken for the surface's texture (a row of windows), and the corners are kept.`);
          } else {
            const known = atRef.map((p, i) => (p && (near.per_corner[i] ?? 0) > CORNER_OFF_PX ? `${CORNER_NAMES[i]} [${r2(p[0])}, ${r2(p[1])}]` : null)).filter((v) => v !== null);
            cornerRefusal = new PlanarError(
              "refused",
              `The corners are up to ${near.max_px} px off the surface's own straight edges at ${r2(near.time)} s (UL, UR, LR, LL: ${per} px; "-" where neither side has a clear edge of its own; sides: ${sides}): the insert would sit at the wrong angle. ` +
                (known.length ? `Where those edges meet at ref_time ${r2(refTime)} s: ${known.join(", ")}. ` : "") +
                "Snap the corners again with ae_screen_corners and check them on its preview. If the edge measured is not the one meant (a frame's outer edge, a bezel's), the user may still want the corners as given." +
                ACCEPT
            );
          }
        }
      }
    }
    if (!cornerRefusal && assessed.verdict === "refuse" && assessed.worst) {
      const worst = assessed.worst;
      const SIDE_NAMES = ["top", "right", "bottom", "left"];
      const offSides = (worst.sides ?? []).map((v, i) => (v === "off" ? SIDE_NAMES[i] : null)).filter((v) => v !== null);
      const surface = worst.source === "outline" ? "outline" : worst.source === "lines" ? "lines (their vanishing points)" : "edges";
      const why = assessed.reason === "max_px" ? `a frame is more than ${CORNER_REFUSE_MAX_PX} px off` : `more than ${Math.round(CORNER_REFUSE_SHARE * 100)}% of the judged frames are over ${CORNER_OFF_PX} px off`;
      cornerRefusal = new PlanarError(
        "refused",
        `On ${assessed.over.length} of ${assessed.judged} judged frames the pinned corners are more than ${CORNER_OFF_PX} px off the surface's own ${surface} (worst ${worst.max_px} px at ${r2(worst.time)} s${offSides.length ? `, the ${offSides.join(" and ")} side` : ""}; ${why}): the track leaves the surface there, or something covers that edge (a car's lip over a plate's top, a hand). A better track, or ae_occluder_matte to keep what covers it in front of the insert.` + ACCEPT
      );
    }
    if (cornerRefusal && !args.allow_corner_offset) throw cornerRefusal;
    if (cornerRefusal) acceptedChecks.push("corners");
    // Corners that cannot be judged at the reference frame are not written in silence: the user seats them, or says they are right.
    const unverified = !cornerRefusal && !refJudged && !fromDraft;
    if (unverified && !args.allow_unverified_corners) throw new ResultRefusal(cornersNotVerifiedRefusal({ measure, corners, refTime, plate: args.plate, compId: args.comp_id }));
    if (unverified) acceptedChecks.push("unverified_corners");
    const cornersCheck = cornersPictureCheck(cornerRefusal ? { ...assessed, verdict: "refuse", reason: assessed.reason ?? "share" } : assessed, { accepted: !!cornerRefusal, outside: measure?.corners_outside ?? 0, detail: cornerRefusal ? [cornerRefusal.message.split(". ")[0] + "."] : cornerDetail, reasons: measure?.unjudged_reasons, refDetail: measure?.ref_unjudged?.detail });
    pictureChecks.push(fromDraft ? userDraftCheck(cornersCheck, refTime) : unverified ? acceptedUnverifiedCheck(cornersCheck, measure?.ref_unjudged?.reason ?? null) : cornersCheck);
    let shapePoly: Vec2[] | null = null;
    if (args.shape === "track") {
      const stored = (track.tracking?.options as { outline_ref?: Vec2[] } | undefined)?.outline_ref;
      if (!stored || stored.length < 3) {
        throw new PlanarError("bad_args", "shape 'track' needs an outline track (ae_track_multi with outline), which stores the outline it traced; this track has none. Give the shape as a polygon in comp px at ref_time.");
      }
      const at = frameAt(track, refTime);
      const moved = at && at.ok && at.H ? stored.map((p) => applyH(at.H as Mat3, p)) : null;
      if (!moved || moved.some((p) => p === null)) throw new PlanarError("bad_args", `The track cannot carry its outline to ref_time ${r2(refTime)} s (not solved there).`);
      shapePoly = moved as Vec2[];
    } else if (args.shape) {
      shapePoly = args.shape.polygon as Vec2[];
    }
    return { info, item, track: based, refTime, okFrames, aspect, est, insertSize, measure, sheet, keep, shapePoly };
  });

  const { info, item, track: basedTrack, refTime, insertSize, measure, sheet, shapePoly } = prep;
  // A screen leaving the frame at an end of the track: followed out instead of cut (exit_frames).
  const exits = extrapolateExits(basedTrack.frames, corners, [info.comp.width, info.comp.height], info.comp.fps > 0 ? info.comp.fps : 25, args.exit_frames);
  const based = exits.lead || exits.trail ? { ...basedTrack, frames: exits.frames } : basedTrack;
  // The frames followed in or out are frames of the whole track: `range` still holds (it held for prep's frames), and
  // so does the key limit, or every range of a long track would write the whole of it.
  const halfFrame = 0.5 / (basedTrack.fps || 25);
  const inRange = (f: PlanarFrame) => !args.range || (f.time >= args.range.start - halfFrame && f.time <= args.range.end + halfFrame);
  const okFrames = exits.lead || exits.trail ? based.frames.filter((f) => f.ok && f.H && inRange(f)) : prep.okFrames;
  if (okFrames.length > MAX_KEYS) {
    throw new PlanarError("bad_args", `The track has ${okFrames.length} frames to write, over the ${MAX_KEYS} keys per property one call writes. Write it in ranges (range: {start, end}).`);
  }
  const followed = (dir: 1 | -1) => {
    const solved = basedTrack.frames.filter((f) => f.ok && f.H);
    const edge = solved.length ? (dir === 1 ? solved[solved.length - 1].time : solved[0].time) : 0;
    return exits.frames.filter((f, i) => f.ok && f.H && !(basedTrack.frames[i].ok && basedTrack.frames[i].H) && (dir === 1 ? f.time > edge : f.time < edge) && inRange(f)).length;
  };
  const followedOut = exits.trail ? followed(1) : 0;
  const followedIn = exits.lead ? followed(-1) : 0;
  if (followedOut) notes.push(`The screen leaves the frame where the track ends: it is followed out at its last speed for ${followedOut} frame(s), until it is out of frame, instead of the insert being cut while part of it still shows.`);
  if (followedIn) notes.push(`The screen enters the frame where the track starts: it is followed in, at the first solved frame's speed, for ${followedIn} frame(s) before it.`);
  const comp = info.comp;
  const name = args.name ?? item.name;
  // Blend Colors Using 1.0 Gamma only makes the blending linear; Levels sees linear values only when the working space is linearized.
  const linear = info.linear_blending === true && info.linearize_working_space === true;
  if (info.linear_blending === true && info.linearize_working_space !== true) {
    notes.push("Blend Colors Using 1.0 Gamma is on but the working space is not linearized: Levels sees gamma-encoded values, so the measurements were not converted to linear light.");
  }
  if (linear) notes.push("The working space is linearized: how saveFrameToPng encodes its frames then is unmeasured, so the measured black and white may be off by the transfer curve; check the look.");

  // ----- the look, from what was measured -----
  let levels: LevelsPlan | null = null;
  let blurriness: number | null = null;
  let blurSigma: number | null = null;
  let blurSigmaLayer: number | null = null;
  let reflections: { threshold: number; opacity: number } | null = null;
  // A green or blue screen's brightness is its key colour's, not a display's black: matched, it lifted a poster's
  // blacks to half grey on HCW's green Painting board (measured "black" 0.576). Its edge softness still counts.
  const keyScreen = !!measure && measure.frames_measured > 0 && (measure.key_frames ?? 0) >= Math.ceil(measure.frames_measured / 2);
  if (args.match_look && keyScreen) {
    notes.push(
      "The screen is a green or blue key colour on the measured frames, so its brightness says nothing about a display's black: no Levels were added (the insert keeps its full range). Key whatever crosses the screen with ae_screen_foreground; match the insert's colour to the scene by eye or with ae_patch_color_match."
    );
  }
  if (args.match_look) {
    if (keyScreen) {
      // No Levels: see the note above.
    } else if (measure && measure.black !== null && measure.white !== null) {
      // auto: lit print has a white of its own (a new licence plate came out brighter than the old one with white kept).
      const ws = measure.white_share ?? 0;
      const whiteMode: "keep" | "match" = args.white_mode === "auto" ? (ws >= WHITE_SHARE_MIN ? "match" : "keep") : args.white_mode;
      if (args.white_mode === "auto") {
        notes.push(
          whiteMode === "match"
            ? `The old surface has a white of its own (${Math.round(ws * 100)}% of it near-neutral and near its brightest, luma ${r3(measure.white)}): lit print, so the insert's white was put on it (Levels Output White). Pass white_mode "keep" for a screen.`
            : `The old surface has little white of its own (${Math.round(ws * 100)}%): a picture, so the insert keeps its full white. Pass white_mode "match" if it is lit print.`
        );
      }
      levels = planLevels({
        plateBlack: measure.black,
        plateWhite: measure.white,
        insertBlack: measure.insert.black ?? 0,
        insertWhite: measure.insert.white ?? 1,
        whiteMode: whiteMode,
        linear,
      });
      if (levels.skip) {
        notes.push(`Levels not added: ${levels.reason}.`);
        levels = null;
      } else {
        notes.push(...levels.notes);
      }
      if (measure.insert.source === "assumed") notes.push("The insert's own black and white were taken as 0 and 1 (it is footage, which cannot be rendered without a comp); pass insert_black / insert_white if it is not full range.");
    } else {
      notes.push("Levels not added: the plate's screen could not be measured on any frame (see measured.skipped).");
    }
    if (args.blur_px !== undefined) {
      blurSigma = args.blur_px;
    } else if (measure?.edge?.sigma_px !== null && measure?.edge?.sigma_px !== undefined) {
      blurSigma = Math.min(2, measure.edge.sigma_px);
      if (measure.edge.sigma_px > 2) notes.push(`The bezel's edge is softer than 2 px (sigma ${measure.edge.sigma_px}): the blur was capped at 2. Pass blur_px for more.`);
    } else if (measure?.edge?.reason) {
      notes.push(`Blur not added: ${measure.edge.reason}.`);
    }
    if (blurSigma !== null && blurSigma >= 0.4) {
      // The Gaussian Blur runs BEFORE the pin, in the insert layer's own pixels, and the pin then rescales it onto the
      // screen: the comp-space sigma is converted by the insert-to-screen linear scale.
      const quadArea = polygonArea(corners);
      const pinScale = quadArea > 0 ? Math.sqrt((insertSize[0] * insertSize[1]) / quadArea) : 1;
      blurSigmaLayer = blurSigma * pinScale;
      blurriness = r3(blurrinessFromSigma(blurSigmaLayer));
      if (Math.abs(pinScale - 1) > 0.05) notes.push(`The blur sigma of ${r3(blurSigma)} px on screen is ${r3(blurSigmaLayer)} px in the insert's own pixels (the insert is pinned onto the screen at about 1/${r3(pinScale)} scale), because the blur runs before the pin.`);
    } else if (blurSigma !== null) notes.push(`The edge is sharp (sigma ${r3(blurSigma)} px under 0.4): no blur was added.`);
  }
  if (args.reflections) {
    let threshold = args.reflection_threshold;
    if (threshold === undefined) {
      if (measure?.p95 !== null && measure?.p95 !== undefined) threshold = clamp(measure.p95 + 0.03, 0, 0.98);
      else {
        threshold = 0.85;
        notes.push("The old screen could not be measured, so the reflection threshold is a default 0.85; set reflection_threshold.");
      }
    }
    // Levels works in the project's space: with a linearized working space the encoded threshold is converted.
    reflections = { threshold: linear ? srgbToLinear(threshold) : threshold, opacity: args.reflection_opacity };
    if (linear) notes.push("The working space is linearized: the reflection threshold was converted to linear light.");
    notes.push("The reflection layer is a duplicate of the plate: it also holds the old screen's own brightest content, which the Levels threshold only mostly removes. Look at it and lower reflection_opacity or raise reflection_threshold if the old picture ghosts through.");
  }

  // ----- the screen's own outline, as a mask in the insert's own pixels -----
  let shape: { vertices: Vec2[]; expansion: number; feather: number } | null = null;
  if (shapePoly) {
    shape = shapeMaskOf(shapePoly, insertSize, corners, args.expansion_pct, args.shape_grow_px * Math.max(1, comp.height / 1080));
    if (!shape) throw new PlanarError("bad_args", "The shape could not be carried into the insert's own pixels (part of it lies past the screen's horizon in perspective).");
    notes.push(
      `The insert is masked to the screen's own outline (${shape.vertices.length} points${args.shape === "track" ? ", traced by the outline track" : ""}), grown ${r2(args.shape_grow_px * Math.max(1, comp.height / 1080))} px and feathered as much (${shape.expansion} in the insert's own pixels), so nothing round the screen shows the insert; the key decides the last pixels.`
    );
  }
  const keys = buildInsertKeys({
    frames: okFrames,
    refCorners: corners,
    compSize: [comp.width, comp.height],
    insertSize,
    expansionPct: args.expansion_pct,
    transform: args.motion_blur === "transform_pin",
    compPar: parOf(comp.pixel_aspect),
  });
  if (keys.times.length === 0) throw new PlanarError("bad_args", "No frame of the track could be turned into keys (every frame was degenerate).");
  if (keys.skipped.length > 0) notes.push(`${keys.skipped.length} frame(s) were not written (degenerate for this screen); the keys interpolate across them.`);
  const notOk = based.frames.filter((f) => !f.ok || !f.H).length;
  if (notOk > 0) notes.push(`${notOk} frame(s) of the track are not solved and were skipped; the keys interpolate across them.`);
  // Frames before the first key or after the last that the track did not solve: there the layer would hold the
  // nearest key, an insert left floating where the surface is not (a licence plate whipping out of frame). The
  // layer is cut to its keys instead, and the plate shows there.
  const firstKey = keys.times[0];
  const lastKey = keys.times[keys.times.length - 1];
  const lead = based.frames.filter((f) => f.time < firstKey - 1e-6 && (!args.range || f.time >= args.range.start - 1e-6) && (!f.ok || !f.H));
  const trail = based.frames.filter((f) => f.time > lastKey + 1e-6 && (!args.range || f.time <= args.range.end + 1e-6) && (!f.ok || !f.H));
  // Where the plate layer runs (its in and out points inside the comp), and what the track covers of it: the insert exists only there.
  const planCov = insertCoverageSpan({ firstKey, lastKey, fd: 1 / (comp.fps > 0 ? comp.fps : 25), plateIn: info.plate?.in_point, plateOut: info.plate?.out_point, compDuration: comp.duration });
  const trimEnds = lead.length > 0 || trail.length > 0;
  // The insert layer is cut to the frames the track covers whenever the plate runs beyond them (a track that stops before the comp does): held keys would pin it where the surface is not.
  const trimToCovered = trimEnds || (planCov.trim && !args.range);
  if (trimEnds) {
    const parts: string[] = [];
    if (lead.length) parts.push(`before ${r2(firstKey)} s (${lead.length} frame${lead.length === 1 ? "" : "s"})`);
    if (trail.length) parts.push(`after ${r2(lastKey)} s (${trail.length} frame${trail.length === 1 ? "" : "s"})`);
    notes.push(
      `The track did not solve the screen ${parts.join(" or ")}, so the insert layer is cut to its keys (${r2(firstKey)}-${r2(lastKey)} s) and the plate shows there instead of an insert held where the surface is not. Track those frames (a bigger area on the same plane, or ae_track_multi with continue_track_id) and write them with \`range\`, or extend the layer by hand if holding is right.`
    );
  }
  if (args.motion_blur === "transform_pin" && based.model !== "translate" && based.model !== "similarity") {
    notes.push(`The ${based.model} track was split into a similarity on the layer transform (largest corner deviation ${keys.max_fit_px} px) and the rest in the pin.`);
  }
  if (args.motion_blur === "none") notes.push("Corner Pin and CC Power Pin animation gets no layer motion blur: pass motion_blur transform_pin or force if the shot has motion blur.");
  if (item.kind === "footage" && item.duration > 0) {
    const lastKey = keys.times[keys.times.length - 1];
    if ((args.insert_start ?? 0) + item.duration < lastKey) notes.push(`The insert is ${r2(item.duration)} s long and ends before the last key (${r2(lastKey)} s): the screen goes empty after it. Loop or extend it.`);
  }

  if ((args.insert_start ?? 0) > keys.times[0] + 1e-6) notes.push(`insert_start (${r2(args.insert_start ?? 0)} s) is after the first key (${r2(keys.times[0])} s): the old screen shows until then, because the insert layer starts at insert_start.`);
  if (args.range) notes.push(`This call made its own insert comp and layer, cut to its range (${r2(keys.times[0])}-${r2(keys.times[keys.times.length - 1])} s). Existing insert layers are not extended, so a further range makes another layer and the old screen shows in any gap.`);

  const plan: ReplacePlan = {
    name,
    pin: args.pin,
    insertSize,
    times: keys.times,
    keys,
    expansionPct: args.expansion_pct,
    motionBlur: args.motion_blur,
    levels,
    blurriness,
    reflections,
    insertStart: args.insert_start ?? 0,
    plateId: info.plate ? info.plate.id : null,
    sourceLayerId: item.from_layer ? item.from_layer.id : null,
    switchOffSource: args.insert.layer !== undefined && args.switch_off_source_layer,
    fps: comp.fps,
    shape: shape ? { vertices: shape.vertices.length, expansion: shape.expansion, feather: shape.feather } : null,
  };

  // ----- the guarded write -----
  const sampleTimes = sampleIdx(keys.times.length).map((i) => keys.times[i]);
  const expect: ExpectGuard = { project_path: args.expect.project_path, comp_id: args.expect.comp_id ?? args.comp_id };
  const readBack: { inOut: [number, number] | null } = { inOut: null };
  const result = await runGuardedWrite<HostWritten>(ctx, {
    toolName,
    label,
    expect,
    compId: args.comp_id,
    read: (phase, written) => {
      if (phase === "before") return { host: "screenrepRead", args: { comp_id: args.comp_id } };
      const insertId = written?.insert_layer?.id;
      const reflectionId = written?.look?.reflections?.layer_id;
      const ids = [insertId, reflectionId].filter((v): v is number => typeof v === "number");
      const kind = written?.pin?.kind ?? args.pin;
      const keyItems: Array<Record<string, unknown>> = [];
      if (typeof insertId === "number") {
        keyItems.push({ layer_id: insertId, kind, ...(written?.pin?.effect_index !== undefined ? { effect_index: written.pin.effect_index } : {}), times: sampleTimes });
        if (keys.transform) keyItems.push({ layer_id: insertId, kind: "transform", times: sampleTimes });
      }
      return {
        host: "screenrepRead",
        args: { comp_id: args.comp_id, layer_ids: ids, insert_comp_id: written?.insert_comp?.id, keys: keyItems },
        timeoutMs: SLOW_TIMEOUT_MS,
      };
    },
    write: {
      host: "screenrepApply",
      args: {
        comp_id: args.comp_id,
        name,
        insert: args.insert.item_id !== undefined ? { item_id: args.insert.item_id } : { layer: { index: item.from_layer!.index, id: item.from_layer!.id } },
        insert_size: insertSize,
        insert_start: plan.insertStart,
        ...(args.range || trimToCovered ? { trim_to_keys: true } : {}),
        ...(info.plate ? { plate: { index: info.plate.index, id: info.plate.id } } : {}),
        pin: args.pin,
        expansion_pct: args.expansion_pct,
        times: keys.times,
        exact: keys.exact,
        expanded: keys.expanded,
        ...(keys.transform ? { transform: keys.transform } : {}),
        motion_blur: args.motion_blur,
        look: {
          ...(levels ? { levels: { in_black: levels.in_black, in_white: levels.in_white, out_black: levels.out_black, out_white: levels.out_white } } : {}),
          ...(blurriness !== null ? { blurriness } : {}),
        },
        ...(reflections ? { reflections } : {}),
        ...(shape ? { shape } : {}),
        switch_off_source: plan.switchOffSource,
      },
      timeoutMs: SLOW_TIMEOUT_MS,
    },
    check: (before, after, written) => {
      // The insert layer's own in and out points, from the read-back: what the picture check is run over.
      const det = (after as ReplaceRead | null)?.details?.find((d) => d.id === written.insert_layer?.id);
      if (det && typeof det.in_point === "number" && typeof det.out_point === "number") readBack.inOut = [det.in_point, det.out_point];
      return replaceMismatches(plan, before, after, written);
    },
  });

  // ----- after the write: nothing below may throw -----
  const w = result as unknown as HostWritten & { op_id: string; checkpoint: unknown; receipt: unknown; user_changed?: string };
  const skippedLook = Array.isArray(w.look_skipped) ? w.look_skipped : [];
  for (const s of skippedLook) notes.push(`Not done: ${s.step}: ${s.reason}.`);
  if (w.pin_fallback) notes.push(w.pin_fallback);
  const exp = w.pin?.expansion as { mode?: string } | undefined;
  if (exp?.mode === "param") notes.push(`CC Power Pin's Expansion (%) Top, Left, Right and Bottom were set to ${args.expansion_pct}: each edge reaches that percent of the screen's width or height under the bezel; change them in the effect to taste.`);
  if (exp?.mode === "values") notes.push("The corners were pushed outward by the expansion in the keys themselves.");
  if (w.pin && w.pin.kind === "power_pin") notes.push("CC Power Pin's point names were matched by name and by position; the parameter table is in pin.param_table: check it once on this AE.");

  let sheetPath: string | undefined;
  let sheetError: string | undefined;
  if (args.contact_sheet && sheet.length > 0 && result.receipt) {
    try {
      const shots = await queued(ctx, `${label} sheet`, opId, async () => {
        const after: SheetShot[] = [];
        const beforeShots: SheetShot[] = [];
        let i = 0;
        for (const s of sheet) {
          const img = prep.keep.get(s.time);
          if (!img) continue;
          try {
            const snap = await renderFrame(ctx, `${opId}_after`, args.comp_id, s.time, 2000 + i++, framesDir, toolName);
            beforeShots.push({ label: s.label, time: s.time, image: img });
            after.push({ label: s.label, time: s.time, image: snap.image });
          } catch (err) {
            if (isAeBlocked(err)) break;
          }
          await yieldLoop();
        }
        return { before: beforeShots, after };
      });
      const png = drawBeforeAfterSheet(shots.before, shots.after, args.max_size);
      if (png) sheetPath = writePng(framesDir, `screenreplace_${opId}`, png);
      else sheetError = "no frame could be rendered for the sheet";
    } catch (err) {
      sheetError = errMessage(err);
    }
  }
  if (sheetError) notes.push(`The before / after sheet could not be made: ${sheetError}`);
  if (measure?.blocked) notes.push("AE stopped responding during a measuring render (often a modal dialog); the rest was not rendered.");
  if (measure && measure.frames_measured < measure.frames_planned && args.match_look) notes.push(`Measured on ${measure.frames_measured} of ${measure.frames_planned} planned frames.`);

  const final: Record<string, unknown> = {
    ok: true,
    op_id: w.op_id,
    applied: true,
    comp_id: args.comp_id,
    ref_time: r4(refTime),
    expansion_pct: args.expansion_pct,
    insert: { comp: w.insert_comp, layer: w.insert_layer, source: w.source_item ?? { id: item.item_id, name: item.name, kind: item.kind }, size: insertSize, fit: args.fit, ...(fitResult ? { fit_result: fitResult } : {}) },
    ...(plan.shape ? { shape: plan.shape } : {}),
    aspect: { used: r3(prep.aspect), estimated: r3(prep.est.aspect), range: [r3(prep.est.range[0]), r3(prep.est.range[1])], given: args.insert_aspect ?? null, method: prep.est.method },
    pin: w.pin,
    written: w.written,
    look: {
      ...(w.look ?? {}),
      ...(levels ? { levels_plan: { in_black: r4(levels.in_black), in_white: r4(levels.in_white), out_black: r4(levels.out_black), out_white: r4(levels.out_white) } } : {}),
      ...(blurSigma !== null ? { blur_sigma_px: r3(blurSigma), ...(blurSigmaLayer !== null ? { blur_sigma_layer_px: r3(blurSigmaLayer) } : {}), blurriness } : {}),
    },
    motion_blur: w.motion_blur ?? { mode: args.motion_blur },
    ...(w.source_layer ? { source_layer: w.source_layer } : {}),
    track: { track_id: based.track_id, model: based.model, frames_written: keys.times.length, ...(keys.skipped.length ? { frames_skipped: keys.skipped.slice(0, 100).map(r4), frames_skipped_total: keys.skipped.length } : {}) },
    ...(measure
      ? {
          measured: {
            frames_measured: measure.frames_measured,
            plate_black: measure.black === null ? null : r4(measure.black),
            plate_white: measure.white === null ? null : r4(measure.white),
            plate_white_share: measure.white_share === null ? null : r3(measure.white_share),
            plate_p95: measure.p95 === null ? null : r4(measure.p95),
            edge: measure.edge,
            ...(measure.corner_check?.length
              ? {
                  corner_check: {
                    frames: measure.corner_check.length,
                    max_px: Math.max(...measure.corner_check.map((x) => x.max_px)),
                    per_frame: measure.corner_check.map((x) => ({ time: x.time, source: x.source, max_px: x.max_px, ...(x.sides ? { sides: x.sides } : {}) })),
                    ...(measure.edges_unjudged ? { frames_without_edges: measure.edges_unjudged } : {}),
                    ...(measure.unjudged_reasons ? { unjudged_reasons: measure.unjudged_reasons } : {}),
                  },
                }
              : measure.edges_unjudged
                ? { corner_check: { frames: 0, frames_without_edges: measure.edges_unjudged, ...(measure.unjudged_reasons ? { unjudged_reasons: measure.unjudged_reasons } : {}), note: "The surface's sides follow no clear straight edges of their own (a region on a wall, a facade): its corners could not be checked against it." } }
                : {}),
            insert: measure.insert,
            per_frame: measure.per_frame.slice(0, 100),
            skipped: measure.skipped.slice(0, 50),
            budget: measure.budget,
            ...(measure.trimmed ? { trimmed: true } : {}),
            note: "Black and white are the 2nd and 98th percentile of luma inside the moved screen, medianed over the frames, on 8-bit sRGB snapshots.",
          },
        }
      : {}),
    ...(sheetPath ? { sheet_path: sheetPath } : {}),
    follow_ups: FOLLOW_UPS,
    notes,
    checkpoint: w.checkpoint,
    receipt: w.receipt,
    ...(w.user_changed ? { user_changed: w.user_changed } : {}),
  };
  // ----- the picture check: after the write, with the queue released -----
  let patch: PictureBlock | null = null;
  if (args.picture_check === "full") {
    const insertId = w.insert_layer?.id;
    const fd = 1 / (comp.fps > 0 ? comp.fps : 25);
    // The insert layer's in and out as After Effects has them; the keys' span when the read-back did not give them.
    const inOut: [number, number] = readBack.inOut ?? (trimToCovered || args.range ? [keys.times[0], keys.times[keys.times.length - 1] + fd] : [Math.max(0, plan.insertStart), comp.duration]);
    patch =
      typeof insertId === "number"
        ? await insertPatchCheck(ctx, { compId: args.comp_id, expect, insertId, inOut, fps: comp.fps, refTime, corners, expansionPct: args.expansion_pct, frames: okFrames, based })
        : { verdict: "not_verified", checks: [{ check: "patch_check", verdict: "not_verified", summary: "The write returned no id for the insert layer, so its picture could not be checked." }] };
  }
  // What the insert layer covers of the plate layer's range, as written (its in and out points from the read-back): said in the picture block and in `coverage`.
  {
    const fdC = 1 / (comp.fps > 0 ? comp.fps : 25);
    const insertRange: [number, number] = readBack.inOut ?? (trimToCovered || args.range ? [keys.times[0], keys.times[keys.times.length - 1] + fdC] : [Math.max(0, plan.insertStart), comp.duration]);
    const cc = insertCoverageCheck({ insert: insertRange, plate: planCov.plate, fd: fdC });
    const already = pictureChecks.some((c) => c.check === "coverage" || c.check === "ended_at_cut");
    // A range the user asked for is their choice; a track that ended early is already said by the check made from it.
    if (cc && !args.range && !already) pictureChecks.push(cc);
    final.coverage = {
      insert: [r4(insertRange[0]), r4(insertRange[1])],
      plate_layer: [r4(planCov.plate[0]), r4(planCov.plate[1])],
      track_covers: [r4(planCov.covered[0]), r4(planCov.covered[1])],
      comp_duration: r4(comp.duration),
      covers_all: cc === null,
      sentence: cc ? cc.summary : `The insert covers ${r2(insertRange[0])} to ${r2(insertRange[1])} s, the plate layer's whole range (${r2(planCov.plate[0])} to ${r2(planCov.plate[1])} s).`,
    };
  }
  const picture = mergePicture({ checks: pictureChecks, patch, mode: args.picture_check, instruction: args.user_instruction });
  if (!picture.proof_path && sheetPath) picture.proof_path = sheetPath;
  // The draft has done its work once the insert is written and its picture did not fail: it is taken out (one undo group), unless kept.
  if (fromDraft) {
    const passed = picture.verdict === "pass" || picture.verdict === "warn";
    if (passed && !args.keep_draft) {
      try {
        const gone = (await runGuardedWrite<Record<string, unknown>>(ctx, { toolName, label: `${label} remove the draft`, expect, compId: args.comp_id, write: { host: "screendraftRemove", args: { comp_id: args.comp_id } } })) as Record<string, unknown>;
        final.draft = { corners_from: "draft", removed: Array.isArray(gone.removed) ? gone.removed.length : 0, kept: false };
      } catch (err) {
        notes.push(`The draft could not be removed: ${errMessage(err)}`);
        final.draft = { corners_from: "draft", kept: true, layers: draftLayers };
      }
    } else {
      final.draft = { corners_from: "draft", kept: true, layers: draftLayers, ...(passed ? {} : { why: "the picture check did not pass: the draft is kept so the user can seat it again" }) };
    }
    if (draftWarnings.length) final.draft = { ...(final.draft as Record<string, unknown>), warnings: draftWarnings };
  }
  // What the user let through is echoed whenever they gave the flags, also when nothing needed it this time: a result
  // without `accepted` would look as if their words had been ignored.
  const given = [args.allow_corner_offset ? "corners" : null, args.allow_unverified_corners ? "unverified_corners" : null, args.allow_weak_track ? "weak_track" : null, args.accept_corners ? "chosen_corners" : null, args.picture_check === "off" ? "picture_check" : null].filter((v): v is string => v !== null);
  const acceptedAll = [...new Set([...given, ...acceptedChecks])];
  if (acceptedAll.length > 0) final.accepted = acceptedEcho(acceptedAll, loose);
  // A failed picture leaves the draft where it is: say so in the sentence the user reads, not only in draft.why.
  const draftKept = fromDraft && picture.verdict !== "pass" && picture.verdict !== "warn" ? " The screen draft is still in the comp (five layers) so the corners can be seated again." : "";
  const answer = withPicture(final, picture, screenReport(picture, w.checkpoint) + draftKept, { undoLabel: "Chroma AE MCP: replace screen" });
  const image = proofImagePart(picture.proof_path);
  return attachImages(answer, image ? [image] : []);
}

// ---------- tools ----------

export const screenrepTools: ToolDefinition<any>[] = [
  {
    name: "ae_screen_corners",
    description:
      "Snap four rough corner guesses of a screen, sign or poster to its real corners, and say how far to trust them, from one rendered frame. The guesses (comp pixels at ref_time, [UL, UR, LR, LL], for example read off a snapshot) may be a few pixels off. " +
      "How: on a green or blue screen, its corners come from its own outline wherever the guesses are (the connected key region, each side fitted by RANSAC across its middle, so markers, a glare or a hand at the edge and the display's rounded corners do not bend it). Otherwise each side's edge is found as a gradient ridge along the side (the outer bezel edge by default, `edge` chooses), fitted with a robust line (outliers dropped), and every corner is the intersection of its two lines, which works on rounded bezels where the corner itself has no feature; a Shi-Tomasi corner response cross-checks it and is the fallback. " +
        "With `track`, the corners are carried over the shot and read as fSpy reads vanishing lines (`perspective`): the lens (focal px, field of view, full-frame mm) when the frames or a known insert_aspect tell it, the surface's true width over height, and whether the corners hold as one rectangle over the shot. " +
      "Per corner: the snapped position, the shift, the edge strength, whether two parallel edges compete, whether a pattern there passes the tracker's contrast test (std of 3 gray levels), and a 0..1 confidence. For the quad: convexity, area, edge lengths, an aspect-ratio ESTIMATE with a range (one perspective view cannot give the focal length exactly: pass insert_aspect when you know the panel's ratio), and, with `track`, whether a corner leaves the frame anywhere in the shot or the quad folds. " +
      "It also suggests 4-8 better tracking points on the plane, inside the screen and on the bezel (the picker of ae_track_multi's auto_points), for when the corners themselves track badly (glare, fingers): pass them as `points`. `preview_path` is the frame with the guesses (red), the snapped quad (green), the fitted edges (yellow) and the points (cyan): look at it. " +
      "READ-ONLY: one render, nothing in the project is touched (not time, resolution, selection or solo). With `isolate_layers` it renders a temporary copy of the comp with only those layers on instead, so an overlay above the screen cannot fool the search: that writes to the project (two undo groups, an automatic checkpoint, a receipt) and needs `expect`. " +
      "Where the search area holds two strong rectangles (a display's own edge inside, a body or bezel edge outside), edge auto takes the INNER one (a screen is the picture inside its frame) and returns both in `candidates` with `edge_choice`; pass edge outer for the other. `proof_path` is a small PNG of the chosen quad (green) and the other candidate (orange), also returned as an image: look at it. If the snapped corners are not a convex quad of sensible size the result is ok false, code corners_not_a_quad: do not use them. " +
      "Measured on 8-bit sRGB snapshots. Reflections and screen content near the bezel produce false edges: with two strong edges competing the confidence drops and the notes say so.",
    schema: AeScreenCornersSchema,
    handler: async (args: AeScreenCornersArgs, ctx: ToolContext) => {
      try {
        return await screenCorners(ctx, args);
      } catch (err) {
        if (err instanceof PlanarError) return failure(err);
        if (err instanceof DraftError) return draftErrorResult(err);
        throw err;
      }
    },
  },
  {
    name: "ae_screen_replace",
    description:
      "Replace a screen, sign or poster on a tracked plane in ONE undo step, from a planar track (ae_track_multi / ae_track_read) and the screen's four corners [UL, UR, LR, LL] at the reference frame (ae_screen_corners). " +
      "It makes: (1) an insert precomp '<name> INSERT' at the screen's aspect (estimated from the corners in perspective, or `insert_aspect`) holding the footage or comp at 100%, filled or fitted (`fit`) so it keeps its proportions; (2) the insert layer directly above `plate`, with CC Power Pin (default) or Corner Pin keyed to the corners moved by the track, in the layer's own space, with `expansion_pct` (default 1: each edge pushed out by 1% of the screen's width or height) of overscan under the bezel; " +
      "(3) the look, measured from the plate on rendered frames before the write: Levels so the insert's blacks sit at the screen's black (2nd percentile luma inside the moved screen, over `max_samples` frames) and, where the old surface is lit print with a white of its own (a licence plate, a sign), its white at the old white (`white_mode`) and a 0-2 px Gaussian Blur from the softness of the bezel's edge; (4) optionally `reflections`: a duplicate of the plate above the insert in Screen mode with Levels that keep only its highlights, track-matted by the insert's alpha, so glare follows without mask keys; " +
      "(5) optionally `motion_blur`: transform_pin keys the similarity part of the track on the layer's Position / Rotation / Scale (so layer motion blur works) and the residual perspective in the pin, or force adds CC Force Motion Blur centred on the frame. Effects follow the shared order (colour, blur, pin, motion blur). " +
      "After the write it renders the first, reference, last and fastest frame again and writes a before / after sheet (`sheet_path`). The result lists the follow-ups: hands or objects crossing a green or blue screen (ae_screen_foreground) and grain (ae_patch_grain). " +
      "PICTURE: the track is judged before anything is written (code track_quality, nothing written, when it is too weak), the corners are checked against the surface's own edges on frames spread over the whole shot (check_every_s) whatever match_look says, and after the write the insert is checked on renders over its whole range (picture_check full: slip along the track, leaks, whether the insert shows, pops, gaps, and occlusion: something standing in front of the surface that the insert now covers, fail from 8% of the quad on 2 judged frames, when the plate changed there and the comp did not follow it (so a reflection the glare layer carries, or a holdout above the insert, is not covered) (fixes ae_occluder_matte, whose answer then judges the insert again: pass insert, plate, the same track and region = the four corners; ae_screen_foreground for a hand over a green or blue screen); no seam, grain or sharpness check, since the insert is a different picture; quick: the corner check and track gate only; off needs the user). The answer starts with `picture` (verdict pass / warn / fail / not_verified and its checks) and `report_to_user`. A result with code picture_check_failed means the insert IS written and kept (its undo entry is named in undo.entry; the checks made after it can add undo entries of their own, so the way back is the checkpoint in undo, ae_checkpoint_revert, not a count of Ctrl+Z presses) but the picture did not pass or could not be verified: tell the user what report_to_user says, do NOT retry the write, and do not paper it over with ae_run_jsx. A track that was LOST before the end of the asked range is refused too (gate.check ended_early: the covered and the missing range; track the rest from a later reference frame and join with ae_track_join, or shorten the range); one that stops at a detected cut or where the surface leaves the frame is written with a warn (ended_at_cut, coverage) and report_to_user says how much of the shot the insert covers. The insert layer exists only where the track covers it: when the plate layer runs longer than the track, the insert (and its reflection layer) is cut to the track's frames, nothing is pinned by held keys beyond them, and `coverage` (insert, plate_layer, track_covers, covers_all, sentence) plus a coverage warn say from when to when it covers; the old screen shows in the rest. The slip check of the insert is measured against the track (where the pinned picture should be on each frame), not against the plate around it. Corners off the surface, a weak track and a switched-off check can only be accepted by the USER: allow_corner_offset, allow_weak_track and picture_check off each need user_instruction quoting what they said. " +
      "CORNERS PROOF: before it writes (and also when it refuses) it renders the reference frame and returns it as an image and as corners_proof_path: the corners you gave in red, the corners it measured on the surface's own edges in cyan, labelled. Look at it. A frame it could not judge says why in picture.checks[corners].unjudged_reasons (counts per reason: no_intersection, faint_edge, short_edge, competing_edge, not_convex, corner_outside_comp, not_rendered) and reference_detail (each corner), and the summary names the main reason. When the corners cannot be judged AT ALL at the reference frame (no edge of its own it can read, a corner outside the comp, no render) the call is refused before writing too: code corners_not_verified, outcome not_applied, needs_user, with those reasons, the proof image and next_steps. The user seats the corners: make a draft with ae_screen_draft at these corners, have them drag its four nulls onto the screen's corners, track from that frame, and call again with corners_from_draft: true. Only if the user says the corners are right as they are, call again with allow_unverified_corners: true and user_instruction quoting them. A frame judged by the surface's lines counts as judged. " +
      "ASK FIRST (the panel's setting): with it on, corners the assistant chose itself are refused, nothing written, code ask_first_draft, unless corners_from_draft is true (the user seated a draft) or accept_corners is true with a user_instruction quoting the user's words about the corners. A user_instruction given for another flag (allow_weak_track, picture_check off) does not pass this gate. " +
      "Refuses before touching the project when the corners do not make a quad, when the track has no solved motion at ref_time or is a perspective track with fewer than 4 points, on locked or missing layers, motion_blur transform_pin in a comp with non-square pixels, and reflections without AE 23+ track mattes. In a comp with non-square pixels the screen's aspect is worked out as the picture shows (each comp pixel its pixel aspect wide) and the square-pixel insert is pinned so it shows at that aspect. " +
      "The core (comp, layer, pin, keys) is all or nothing; the look steps are best effort and report what they could not do (look_skipped) with the effect's parameter table, because CC Power Pin's and Levels' parameters are unmeasured on this AE. The receipt checks the layer order, the insert comp's size, the key counts and sample values, every Levels, blur and reflection-Levels parameter written, CC Power Pin's Expansion, the Screen mode, opacity and matte of the reflection, and the motion blur switches. " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeScreenReplaceSchema,
    handler: async (args: AeScreenReplaceArgs, ctx: ToolContext) => {
      const state: ReplaceState = {};
      try {
        const done = await screenReplace(ctx, args, state);
        logDraftNeed(ctx, done);
        return withCornersProof(done, state.proofPath);
      } catch (err) {
        if (err instanceof ResultRefusal) {
          logDraftNeed(ctx, err.result);
          return withCornersProof(err.result, state.proofPath);
        }
        if (err instanceof DraftError) return withCornersProof(draftErrorResult(err), state.proofPath);
        if (err instanceof PlanarError) return withCornersProof(replaceFailure(err), state.proofPath);
        throw err;
      }
    },
  },
];
