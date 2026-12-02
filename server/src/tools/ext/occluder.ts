/**
 * server/src/tools/ext/occluder.ts
 *
 * ae_occluder_matte: the matte of whatever passes in front of a replaced surface (a person walking past a truck's
 * side, a hand over a sign), so it stays in front of the new picture. The surface's clean look is built from the
 * shot itself, carried by its planar track (the per-pixel median of frames, then again without what was in front),
 * every frame is compared with it (occluder-math.ts), and the matte is written as a PNG sequence next to the
 * project, imported, and used as the luma track matte of a copy of the plate above the insert.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { SLOW_TIMEOUT_MS } from "../../host.js";
import type { ReceiptMismatch } from "../../receipts.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, LayerSelectorSchema, type ExpectGuard, type ToolContext, type ToolDefinition } from "../common.js";
import { coverEdge, dilateMask, edgeMatte, erodeMask, gaussBlur, labOf, lightGain, linOf, linOfLit, lowerEnvelope, maskedMedian, maskedQuantile, occluderMatte, occluderScore, peelSurface, polygonMasks, reflectionOf, residualShift, rigidParts, sharpnessMatch, shiftPlanes, srgbByte, insideDistance, type EdgeMatteResult, type Lab, type LinRgb, type MatteResult } from "./occluder-math.js";
import { buildJsxCall } from "../../jsx.js";
import { measureImportLut, type ImportLut } from "./import-lut.js";
import { resolveSeg, SegReader, segCheck, segInBox, segToRef, type SegRead, type SegSource } from "./occluder-seg.js";
import { hAt, plateRun, plateTail, planFrameTimes, refTimeFor, regionPolygon, resolveTrack } from "./patchfit.js";
import { RegionShapeSchema } from "./patchcheck.js";
import { applyH, invertH, type Mat3, type PlanarTrack } from "./planar-math.js";
import { PlanarError, platesFolderFor, TrackSourceSchema } from "./planar.js";
import { PNG } from "pngjs";
import { encodePng, type RgbaImage } from "./png-utils.js";
import { expectThat, runGuardedWrite } from "./write-runner.js";

const TOOL = "ae_occluder_matte";
/** The edge sequence's folder inside the matte's. */
const EDGE_FOLDER = "edge";
/**
 * How deep into the occluder its soft edge reaches, and how far outside, px at 1080 lines. Inside that the occluder is
 * solid: read pixel by pixel deeper in, blonde hair over a tan boat and an ear over a skin-coloured poster came out
 * see-through (holes in a head, half of it missing on the U-Haul shot), since colour alone cannot tell them from the
 * surface. The surface the matte took in along its outline is peeled off first (peelSurface).
 */
const EDGE_IN_PX = 3;
const EDGE_OUT_PX = 4;
/**
 * With seg_layer: how far outside the segmentation the soft edge is read, px at 1080 lines. SAM's matte sits about
 * half a pixel inside a sharp edge and 2-2.5 px inside a motion-blurred one, so 6-8 was expected. Measured on HCW's
 * Laptop plate against its green-screen key (150 frames of a hand over the screen), 4, 6 and 8 gave the same error
 * at the hand's edge (mean 0.105, p95 0.26); wider took in a little more of a blurred fingertip's tail and added more
 * faint halo than that (alpha over the key's by 0.1 or more, 4+ px out: 1.4k, 20k and 45k px). On the U-Haul plate
 * 4, 6 and 8 looked the same at her hair, shoulders and moving hair. So 4, as without seg.
 */
const SEG_EDGE_OUT_PX = 4;
/** How deep the surface's fringe is peeled off the matte's outline (a moving head's blurred top is that deep), and the widest gap closed in it, px at 1080 lines. */
const PEEL_DEPTH_PX = 16;
const CLOSE_PX = 5;
/** The edge samples the occluder's colours this deep inside it, px. */
const DEEP_SAMPLE_PX = 10;
/**
 * With seg_layer: where no pixel that deep is this near (edgeMatte looks for colours 4 cells of 8 px either way), the
 * colours come from seg's strong inside instead, px.
 */
const SEG_SAMPLE_REACH_PX = 32;
/** The reflections sequence's folder inside the matte's. */
const REFLECTION_FOLDER = "reflections";
/** The surface's darkest look over the shot, as a quantile of the sampled frames (each smoothed by a pixel). */
const FLOOR_QUANTILE = 0.1;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;
const yieldLoop = (): Promise<void> => new Promise<void>((r) => setImmediate(r));
type Pt = [number, number];

export const AeOccluderMatteSchema = z.object({
  comp_id: z.number().int(),
  insert: LayerSelectorSchema.describe("The layer whatever passes in front must stay in front of (the new screen, sign or truck side): switched off in the plate copy the frames are measured on; the foreground goes directly above it."),
  plate: LayerSelectorSchema.describe("The plate layer: copied as '<name> FG', matted by the occluder."),
  hide_layers: z.array(LayerSelectorSchema).max(50).optional().describe("More layers to switch off in the plate copy: an earlier matte, other overlays above the plate."),
  track: TrackSourceSchema.describe("The surface's planar track (ae_track_multi): it carries the surface's clean look into every frame."),
  region: RegionShapeSchema.describe("The surface at ref_time, comp px: where whatever passes in front is looked for (the matte is inside it). Leave out what is not the surface (a wheel well, a window), or it counts as surface."),
  ref_time: z.number().min(0).optional().describe("The frame the region is drawn on. Default: the track's own reference frame."),
  start: z.number().min(0).optional().describe("First frame of the matte, seconds. Default: the work area's start."),
  end: z.number().min(0).optional().describe("Last frame, seconds. Default: the work area's end."),
  sample_every: z.number().int().min(1).max(30).default(4).describe("Every Nth frame goes into the clean look. Default 4."),
  clean_frames: z
    .tuple([z.number().min(0), z.number().min(0)])
    .optional()
    .describe("[start, end] in seconds: frames where nothing stands in front of the surface. The clean look is built from them first (the other frames fill only what they do not show). Give it when someone stands in front of the same part of the surface for more than half the shot: there the median of every frame is that person, and the matte has a hole (a sweater taken for the truck's corner)."),
  moving: z.boolean().default(true).describe("Look for what passes in front during the shot (a person, a hand). Default true. false when nothing does, and always with `reflections` unless something does: the reflections sliding over a glass are taken for something in front."),
  seg_layer: z
    .union([LayerSelectorSchema, z.array(LayerSelectorSchema).min(1).max(4)])
    .optional()
    .describe(
      "A segmentation matte of what passes in front: the '<name> SEG <obj>' layer ae_segment made (or up to 4 of them: their union), or any PNG sequence with the matte in alpha at comp size, one file per frame, untransformed. It then decides what is in front (alpha 0.5 and over): an occluder of the surface's own colour is kept whole, and someone over the same spot for most of the shot no longer becomes the clean look (no clean_frames needed). The soft edge and its colour still come from the clean look (`edge_out_px`). Read from its files, no render; a frame with no file is empty. Needs `moving`."
    ),
  edge_out_px: z
    .number()
    .int()
    .min(1)
    .max(16)
    .optional()
    .describe(`How far outside the occluder its soft edge is read, px at 1080 lines (motion blur, flyaway hair). Default ${EDGE_OUT_PX}, ${SEG_EDGE_OUT_PX} with seg_layer too (measured on HCW plates: wider added a faint halo round a hand and took in little more of its blur). Raise it for a strongly motion-blurred occluder; look at the EDGE layer for a halo.`),
  fixed: z
    .boolean()
    .default(false)
    .describe("Also keep in front what is fixed to the surface and stands before it all shot: a picture frame's letters or ornaments over its opening, the rim round it, a sticker on a screen's glass. Those are the spots whose fine structure moves exactly with the track in every sampled frame; the surface behind a glass does not (its reflections slide over it), and a plain surface has no structure. So the surface must be plain or behind glass: print on it is fixed too. A fixed part's outline is where the track carries it (anti-aliased, the plate's own colour): its colour is not unmixed, since a rigid part may have the surface's colour. Default false."),
  reflections: z
    .boolean()
    .default(false)
    .describe("The surface is behind glass: what the glass reflects (light added over it: a lamp, a door, the room) goes over the new picture as '<name> REFLECTIONS', a layer in Add mode directly above the insert, so the picture sits behind the same glass. The surface without reflections is a smooth fit under its darkest look over the shot: each part of it must be clear of bright reflections in some sampled frames. Set `moving` false unless something passes in front. Default false."),
  name: z.string().min(1).max(120).optional().describe("Base name: '<name> FG', '<name> MATTE', the sequence folder. Default '<plate> occluder'."),
  replace_existing: z.boolean().default(false).describe("Replace an earlier '<name> FG' / '<name> MATTE' pair (and its sequence)."),
  max_renders: z.number().int().min(10).max(3000).default(800).describe("The most renders (each sampled frame once, then every frame of the range once). Default 800."),
  max_seconds: z.number().min(10).max(540).default(540).describe("The most seconds of rendering. Default 540."),
  expect: ExpectSchema,
});

export type AeOccluderMatteArgs = z.infer<typeof AeOccluderMatteSchema>;

export interface Box {
  x0: number;
  y0: number;
  w: number;
  h: number;
}

/** The integer box round a polygon, grown by `m` px and clipped to the comp. */
export function boxOf(poly: Pt[], m: number, cw: number, ch: number): Box {
  const xs = poly.map((p) => p[0]);
  const ys = poly.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs) - m));
  const y0 = Math.max(0, Math.floor(Math.min(...ys) - m));
  const x1 = Math.min(cw, Math.ceil(Math.max(...xs) + m));
  const y1 = Math.min(ch, Math.ceil(Math.max(...ys) + m));
  return { x0, y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/** Bilinear RGB of an image at image px (u, v), into out[o..o + 2]; false outside. */
function sampleRgb(img: RgbaImage, u: number, v: number, out: Uint8Array, o: number): boolean {
  if (!(u >= 0 && v >= 0 && u <= img.width - 1 && v <= img.height - 1)) return false;
  const x0 = Math.min(img.width - 2, Math.floor(u));
  const y0 = Math.min(img.height - 2, Math.floor(v));
  const fx = u - x0;
  const fy = v - y0;
  const d = img.data;
  const i = (y0 * img.width + x0) * 4;
  const j = i + img.width * 4;
  for (let c = 0; c < 3; c++) {
    const top = d[i + c] * (1 - fx) + d[i + 4 + c] * fx;
    const bot = d[j + c] * (1 - fx) + d[j + 4 + c] * fx;
    out[o + c] = Math.round(top * (1 - fy) + bot * fy);
  }
  return true;
}

/** Bilinear sample of a single-channel box image at box px (u, v), clamped. */
function sampleF(f: ArrayLike<number>, w: number, h: number, u: number, v: number): number {
  const uc = Math.min(Math.max(u, 0), w - 1.001);
  const vc = Math.min(Math.max(v, 0), h - 1.001);
  const x0 = Math.floor(uc);
  const y0 = Math.floor(vc);
  const fx = uc - x0;
  const fy = vc - y0;
  const i = y0 * w + x0;
  const x1 = Math.min(w - 1, x0 + 1);
  const j = Math.min(h - 1, y0 + 1) * w;
  return (f[i] * (1 - fx) + f[y0 * w + x1] * fx) * (1 - fy) + (f[j + x0] * (1 - fx) + f[j + x1] * fx) * fy;
}

/**
 * A frame carried into the reference box: for each box pixel (its comp px centre p), the frame's colour at H(p).
 * `scale` is image px per comp px. valid[i] is 0 where H(p) falls outside the frame.
 */
export function warpFrameToRef(frame: RgbaImage, H: Mat3, box: Box, scale: number): { rgb: Uint8Array; valid: Uint8Array } {
  const rgb = new Uint8Array(box.w * box.h * 3);
  const valid = new Uint8Array(box.w * box.h);
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const q = applyH(H, [box.x0 + x + 0.5, box.y0 + y + 0.5]);
      if (!q) continue;
      const i = y * box.w + x;
      if (sampleRgb(frame, q[0] * scale - 0.5, q[1] * scale - 0.5, rgb, i * 3)) valid[i] = 1;
    }
  }
  return { rgb, valid };
}

/** The reference box's planes carried into a frame box: for each frame-box pixel (comp px centre x), the planes at Hinv(x). */
export function warpRefToFrame(planes: Array<ArrayLike<number>>, refBox: Box, Hinv: Mat3, frameBox: Box): Float32Array[] {
  const out = planes.map(() => new Float32Array(frameBox.w * frameBox.h));
  for (let y = 0; y < frameBox.h; y++) {
    for (let x = 0; x < frameBox.w; x++) {
      const p = applyH(Hinv, [frameBox.x0 + x + 0.5, frameBox.y0 + y + 0.5]);
      if (!p) continue;
      const u = p[0] - refBox.x0 - 0.5;
      const v = p[1] - refBox.y0 - 0.5;
      for (let c = 0; c < planes.length; c++) out[c][y * frameBox.w + x] = sampleF(planes[c], refBox.w, refBox.h, u, v);
    }
  }
  return out;
}

const interleave = (planes: Array<ArrayLike<number>>, n: number): Uint8Array => {
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.max(0, Math.min(255, Math.round(planes[c][i])));
  return out;
};

const planesOf = (rgb: Uint8Array, n: number): Uint8Array[] => [0, 1, 2].map((c) => {
  const p = new Uint8Array(n);
  for (let i = 0; i < n; i++) p[i] = rgb[i * 3 + c];
  return p;
});

/** Masks of the surface in a box: inside, the score's inside (3 px in), the edge band (an occluder reaches it), the border band (a hole open to the outside). */
export function surfaceMasks(poly: Pt[], box: Box) {
  const m = polygonMasks(poly, box.x0, box.y0, box.w, box.h, [7, 4]);
  return { region: m.inside, inner: erodeMask(m.inside, box.w, box.h, 3), edge: m.bands[0], border: m.bands[1] };
}

/** The quantile of a spot's score over the shot that counts as the surface's own level of difference there. */
const PERSIST_QUANTILE = 0.8;
/**
 * Seconds either side of a frame whose samples give that frame's own level: the camera's distance and focus change
 * over a shot (late in the U-Haul shot the camera is closer, the print is sharper than the clean look, and a line of
 * small type over the wheel arch read as an occluder against the level of the whole shot).
 */
const PERSIST_WINDOW_S = 1.5;

/** A frame's crop round the surface (comp px), with the track's map for that frame. */
export interface FrameCrop {
  fb: Box;
  rgb: Uint8Array;
  H: Mat3;
  Hinv: Mat3;
  polyT: Pt[];
}

/** The frame round the surface as it sits there (null where the track cannot place it). `img` may be at another scale than the comp. */
export function cropFrame(img: RgbaImage, H: Mat3, polyRef: Pt[], cw: number, ch: number): FrameCrop | null {
  const Hinv = invertH(H);
  const polyT = polyRef.map((p) => applyH(H, p));
  if (!Hinv || polyT.some((p) => p === null)) return null;
  const s = img.width / cw;
  const fb = boxOf(polyT as Pt[], 16, cw, ch);
  const rgb = new Uint8Array(fb.w * fb.h * 3);
  for (let y = 0; y < fb.h; y++) for (let x = 0; x < fb.w; x++) sampleRgb(img, (fb.x0 + x + 0.5) * s - 0.5, (fb.y0 + y + 0.5) * s - 0.5, rgb, (y * fb.w + x) * 3);
  return { fb, rgb, H, Hinv, polyT: polyT as Pt[] };
}

export interface FrameScore {
  m: ReturnType<typeof surfaceMasks>;
  A: Lab;
  B: Lab;
  /** The clean look in the frame box (sRGB planes, 0-255). */
  clean: Float32Array[];
  score: Float32Array;
  /** The largest residual shift the clean look took to meet the frame, px. */
  shiftPx: number;
  /** The blur put on the frame (sigmaA) or on the clean look (sigmaB) to match their sharpness, px. */
  sharpen: { sigmaA: number; sigmaB: number };
}

/** A frame against the clean look (reference-box planes) carried into it, less the persistent level when given. */
export function scoreFrame(fc: FrameCrop, clean: Array<ArrayLike<number>>, persist: Float32Array | null, rb: Box): FrameScore {
  let warped = warpRefToFrame(persist ? [...clean, persist] : clean, rb, fc.Hinv, fc.fb);
  const fn = fc.fb.w * fc.fb.h;
  const m = surfaceMasks(fc.polyT, fc.fb);
  const { w, h } = fc.fb;
  let A = labOf(fc.rgb, w, h);
  let B = labOf(interleave(warped.slice(0, 3), fn), w, h);
  // What the track leaves over (a px or two where the surface is not quite a plane), block by block.
  const shift = residualShift(A.L, B.L, w, h, m.inner);
  if (shift.matched > 0) {
    warped = shiftPlanes(warped, shift, w, h);
    B = labOf(interleave(warped.slice(0, 3), fn), w, h);
  }
  // The sharper of the two blurred to the other's sharpness, for the comparison only (the edge takes the frame as it is).
  const sharp = sharpnessMatch(A.L, B.L, w, h, m.inner);
  if (sharp.sigmaA > 0) {
    const rgb = planesOf(fc.rgb, fn).map((p) => gaussBlur(Float32Array.from(p), w, h, sharp.sigmaA));
    A = labOf(interleave(rgb, fn), w, h);
  }
  if (sharp.sigmaB > 0) B = labOf(interleave(warped.slice(0, 3).map((p) => gaussBlur(Float32Array.from(p), w, h, sharp.sigmaB)), fn), w, h);
  return { m, A, B, clean: warped.slice(0, 3), score: occluderScore(A, B, m.inner, persist ? warped[3] : null), shiftPx: shift.maxPx, sharpen: sharp };
}

/** A frame-box map carried back into the reference box: each reference pixel takes the value at H(p); valid where that lands in the frame box. */
export function frameToRef(f: Float32Array, fc: FrameCrop, rb: Box): { v: Float32Array; valid: Uint8Array } {
  const v = new Float32Array(rb.w * rb.h);
  const valid = new Uint8Array(rb.w * rb.h);
  const { fb } = fc;
  for (let y = 0; y < rb.h; y++) {
    for (let x = 0; x < rb.w; x++) {
      const q = applyH(fc.H, [rb.x0 + x + 0.5, rb.y0 + y + 0.5]);
      if (!q) continue;
      const u = q[0] - fb.x0 - 0.5;
      const w = q[1] - fb.y0 - 0.5;
      if (!(u >= 0 && w >= 0 && u <= fb.w - 1 && w <= fb.h - 1)) continue;
      const i = y * rb.w + x;
      v[i] = sampleF(f, fb.w, fb.h, u, w);
      valid[i] = 1;
    }
  }
  return { v, valid };
}

/** A sampled frame: carried into the reference box, and its own crop. */
export interface Sample {
  planes: Uint8Array[];
  valid: Uint8Array;
  fc: FrameCrop;
}

export function sampleOf(img: RgbaImage, H: Mat3, rb: Box, polyRef: Pt[], cw: number, ch: number): Sample | null {
  const fc = cropFrame(img, H, polyRef, cw, ch);
  if (!fc) return null;
  const w = warpFrameToRef(img, H, rb, img.width / cw);
  return { planes: planesOf(w.rgb, rb.w * rb.h), valid: w.valid, fc };
}

/**
 * The surface's clean look in the reference box from the sampled frames, and its persistent level of difference.
 * The look: the per-pixel median, then again from only the frames where pass 1 found nothing in front of the pixel.
 * The level: each sample scored against that look in its own frame (where the camera may be closer than in the
 * reference, and the frame's compression rings round sharp print), carried back, and the PERSIST_QUANTILE of those
 * scores, again without what was in front. Measured in the reference box it missed that: white letters on black
 * flickered in and out of the matte near the end of the U-Haul shot.
 */
export interface CleanLook {
  clean: Float32Array[];
  /** The surface's own level of difference over the whole shot. */
  persist: Float32Array;
  /** Per sample: its score against the clean look in the reference box, and where it does not count (covered, off-frame). */
  levels: Float32Array[];
  out: Uint8Array[];
}

/** The surface's own level near time t: the PERSIST_QUANTILE of the samples within PERSIST_WINDOW_S that show the spot (3 or more), else the shot's. */
export function persistNear(look: CleanLook, times: number[], t: number): Float32Array {
  const pick: number[] = [];
  for (let k = 0; k < times.length && k < look.levels.length; k++) if (Math.abs(times[k] - t) <= PERSIST_WINDOW_S) pick.push(k);
  if (pick.length < 3) return look.persist;
  return maskedQuantile(pick.map((k) => look.levels[k]), pick.map((k) => look.out[k]), look.persist, 3, PERSIST_QUANTILE);
}

/** How far what stood in front in a sample is grown before it is left out of the clean look, px. */
const COVER_GROW_PX = 7;

/**
 * `segFg` (with seg_layer): per sample, the segmentation's matte carried into the reference box (segToRef). It is
 * left out of the clean look from the first median on, grown as the detection's cover is: where someone stands over
 * the same spot in more than half the samples, the median of every frame is that person, and pass 1 then finds
 * nothing in front there.
 */
export async function cleanLook(samples: Sample[], polyRef: Pt[], rb: Box, tick: () => Promise<void> = async () => {}, cleanSet: boolean[] | null = null, segFg: Array<Uint8Array | null> | null = null): Promise<CleanLook> {
  const n = rb.w * rb.h;
  const ref = surfaceMasks(polyRef, rb);
  const invalid = samples.map((s) => s.valid.map((v) => (v ? 0 : 1)) as Uint8Array);
  const zero = new Float32Array(n);
  // The segmentation's cover per sample (grown), with what the sample does not show.
  const segOut = segFg
    ? samples.map((_, k) => {
        const f = segFg[k];
        const o = f ? dilateMask(f, rb.w, rb.h, COVER_GROW_PX) : new Uint8Array(n);
        for (let i = 0; i < n; i++) if (invalid[k][i]) o[i] = 1;
        return o;
      })
    : null;
  // The frames said to be clean come first: where someone stands in front of a spot in more than half the shot,
  // the median of every frame is that person (a sweater took the place of a truck's corner). Pixels those frames
  // do not show (3 or fewer of them) take the median of every frame.
  const primary = cleanSet && cleanSet.some(Boolean) ? samples.filter((_, k) => cleanSet[k]) : null;
  const first = segOut ?? invalid;
  const primaryOut = primary ? first.filter((_, k) => cleanSet![k]) : null;
  let all1 = [0, 1, 2].map((c) => maskedMedian(samples.map((s) => s.planes[c]), invalid, zero, 1));
  // Without what seg covers where any sample shows the spot clear; the plain median where none does.
  if (segOut) all1 = [0, 1, 2].map((c) => maskedMedian(samples.map((s) => s.planes[c]), segOut, all1[c], 1));
  const clean1 = primary ? [0, 1, 2].map((c) => maskedMedian(primary.map((s) => s.planes[c]), primaryOut!, all1[c], 3)) : all1;
  const lab1 = labOf(interleave(clean1, n), rb.w, rb.h);
  // Pass 1 mattes in the reference box, and what they cover (grown), to leave out of the clean look.
  const covers: Uint8Array[] = [];
  for (let k = 0; k < samples.length; k++) {
    const sc = occluderScore(labOf(interleave(samples[k].planes, n), rb.w, rb.h), lab1, ref.inner, null);
    const fg = occluderMatte(sc, rb.w, rb.h, ref.region, ref.edge, ref.border).fg;
    const cov = dilateMask(fg, rb.w, rb.h, COVER_GROW_PX);
    for (let i = 0; i < n; i++) if (invalid[k][i] || (segOut && segOut[k][i])) cov[i] = 1;
    covers.push(cov);
    await tick();
  }
  const cleanAll = [0, 1, 2].map((c) => maskedMedian(samples.map((s) => s.planes[c]), covers, clean1[c], 3));
  const clean = primary ? [0, 1, 2].map((c) => maskedMedian(primary.map((s) => s.planes[c]), covers.filter((_, k) => cleanSet![k]), cleanAll[c], 3)) : cleanAll;
  const levels: Float32Array[] = [];
  const out: Uint8Array[] = [];
  const outAll: Uint8Array[] = [];
  for (let k = 0; k < samples.length; k++) {
    const back = frameToRef(scoreFrame(samples[k].fc, clean, null, rb).score, samples[k].fc, rb);
    levels.push(back.v);
    const o = covers[k].slice();
    const oa = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (!back.valid[i]) {
        o[i] = 1;
        oa[i] = 1;
      }
    }
    out.push(o);
    outAll.push(oa);
    await tick();
  }
  const persistAll = maskedQuantile(levels, outAll, zero, 1, PERSIST_QUANTILE);
  return { clean, persist: maskedQuantile(levels, out, persistAll, 3, PERSIST_QUANTILE), levels, out };
}

/**
 * The clean look's sampled frames: every `every`th of `times` that the track places, each flagged when inside
 * `cleanFrames` (null without them). Refuses (PlanarError) clean_frames that take in under 3 of them, and under 5 in
 * all. `at` gives each sample's index in `times`.
 *
 * `max` (ae_segment, which samples a range of up to 3000 frames and holds each sample's pixels): at most that many,
 * spread evenly; the ones inside clean_frames are kept first (up to half of `max`, spread), so the rule above still
 * holds where sample_every alone would meet it.
 */
export function cleanLookSamples(times: number[], track: PlanarTrack | null, every: number, cleanFrames?: [number, number] | null, max?: number): { samples: number[]; at: number[]; cleanSet: boolean[] | null } {
  let at = times.map((_, i) => i).filter((i) => i % every === 0 && hAt(track, times[i]));
  const cf = cleanFrames ?? null;
  const isClean = (t: number) => cf !== null && t >= Math.min(cf[0], cf[1]) - 1e-6 && t <= Math.max(cf[0], cf[1]) + 1e-6;
  if (max !== undefined && at.length > max) {
    const spreadOf = (xs: number[], n: number) => (xs.length <= n ? xs : Array.from(new Set(Array.from({ length: n }, (_, k) => xs[n === 1 ? 0 : Math.round((k * (xs.length - 1)) / (n - 1))]))));
    const clean = spreadOf(at.filter((i) => isClean(times[i])), Math.floor(max / 2));
    const rest = spreadOf(at.filter((i) => !isClean(times[i])), max - clean.length);
    at = [...clean, ...rest].sort((a, b) => a - b);
  }
  const samples = at.map((i) => times[i]);
  const cleanSet = cf ? samples.map(isClean) : null;
  if (cleanSet && cleanSet.filter(Boolean).length < 3) throw new PlanarError("bad_args", `clean_frames takes in ${cleanSet.filter(Boolean).length} sampled frame(s); the clean look needs 3 or more. Widen it or lower sample_every.`);
  if (samples.length < 5) throw new PlanarError("bad_args", `Only ${samples.length} sampled frames have the surface tracked; the clean look needs 5 or more. Lower sample_every or widen start / end.`);
  return { samples, at, cleanSet };
}

interface Prep {
  track: PlanarTrack;
  times: number[];
  samples: number[];
  /** Per sample: inside clean_frames. Null when none were given. */
  cleanSet: boolean[] | null;
  polyRef: Pt[];
  refBox: Box;
  refTime: number;
  dir: string;
  name: string;
  /** seg_layer's layers, resolved to their files; null without it. */
  seg: SegSource[] | null;
}

interface FrameStat {
  time: number;
  px: number;
  dropped: number;
  filled: number;
  /** Edge pixels left partly see-through. */
  soft: number;
  /** The surface's fringe peeled off the matte's outline, px. */
  peeled?: number;
  /** The largest residual shift the clean look took to meet the frame, and the blur that matched their sharpness (+ on the frame, - on the look), px. */
  align_px?: number;
  sharpen_px?: number;
  /** With `reflections`: the reflections' mean and peak level over the surface (luma, 0-255). */
  refl_mean?: number;
  refl_peak?: number;
  /** With seg_layer: whether a seg file was there, and where seg and the colour difference disagree (segCheck), px. */
  seg_file?: boolean;
  leak_px?: number;
  missed_px?: number;
  skipped?: string;
}

interface Body {
  files: string[];
  edgeFiles: string[];
  reflFiles: string[];
  lut: { lut: ImportLut; measured: boolean; error?: string; leftover?: string };
  stats: FrameStat[];
  preview: string | null;
  /** The fixed parts' px in the reference box (null without `fixed`), and the surface's. */
  fixedPx: number | null;
  surfacePx: number;
  /** Whether the surface without reflections could be fitted (with `reflections`). */
  envelope: boolean;
}

/**
 * The moving occluder in one frame: the matte from its score, closed over gaps up to `closePx` wide (the light,
 * thin hair at the top of a head over a white panel came and went in notches); the surface's fringe peeled off its
 * outline (peelSurface); then the edge, a thin soft band round a solid inside, against the clean look as lit in this
 * frame where it holds (the surface's inside). The occluder's colours for the peel and the edge come from deep inside
 * it, where the mixed fringe along the outline cannot reach.
 *
 * With `seg` (the segmentation's matte in the frame box, 0/1) seg decides what is in front: the matte is seg on the
 * surface and across its edge band (where the detection's is carried past the outline), with no peel (it took off
 * parts of the occluder that share the surface's colour) and no closing or hole filling (seg's object is the
 * authority on its shape). The edge is read against the clean look as without it, `strong` being seg's inside
 * (`strongPx` in). Its outline is not feathered as a weak detection's is, a band pixel outside seg that no colour
 * explains is clear, and where no part of seg is deep enough within the edge's reach (a fingertip, a strand) the
 * occluder's colours come from seg's inside: measured on HCW's Laptop plate against its green-screen key, each of
 * these took a visible fault off the hand's edge. `featherWeak`, `clearUnexplained` and `thinSamples` override them
 * (for measuring).
 */
export function movingMatte(
  fs: Pick<FrameScore, "m" | "A" | "B" | "clean" | "score">,
  Cl: LinRgb,
  o: { inPx: number; outPx: number; peelPx: number; closePx: number; strongPx?: number; featherWeak?: boolean; clearUnexplained?: boolean; thinSamples?: boolean },
  seg: Uint8Array | null = null
): { res: MatteResult; em: EdgeMatteResult; peeledPx: number } {
  const { m, A, B, clean: cl, score: sc } = fs;
  const { w, h } = A;
  const n = w * h;
  const { gain } = lightGain(A, B, m.inner);
  const Bl = linOfLit(cl, B.L, gain, w, h);
  const soft = erodeMask(m.region, w, h, 2);
  const deepOf = (fg: Uint8Array) => {
    const depth = insideDistance(fg, w, h, DEEP_SAMPLE_PX + 1);
    const deep = new Uint8Array(n);
    for (let i = 0; i < n; i++) deep[i] = depth[i] > DEEP_SAMPLE_PX ? 1 : 0;
    return deep;
  };
  if (seg) {
    const fg = new Uint8Array(n);
    for (let i = 0; i < n; i++) fg[i] = seg[i] && (m.region[i] || m.edge[i]) ? 1 : 0;
    const strong = erodeMask(fg, w, h, Math.max(1, Math.round(o.strongPx ?? EDGE_IN_PX)));
    let sampleFrom = deepOf(fg);
    if (o.thinSamples !== false) {
      const near = dilateMask(sampleFrom, w, h, SEG_SAMPLE_REACH_PX);
      sampleFrom = sampleFrom.map((d, i) => (d || (strong[i] && !near[i]) ? 1 : 0));
    }
    const em = edgeMatte(Cl, Bl, fg, soft, { inPx: o.inPx, outPx: o.outPx, sampleFrom, strong, featherWeak: o.featherWeak ?? false, clearUnexplained: o.clearUnexplained ?? true });
    return { res: { fg, dropped: 0, filledPx: 0 }, em, peeledPx: 0 };
  }
  const res = occluderMatte(sc, w, h, m.region, m.edge, m.border);
  if (o.closePx > 0) {
    const closed = erodeMask(dilateMask(res.fg, w, h, o.closePx), w, h, o.closePx);
    for (let i = 0; i < n; i++) if (closed[i] && m.region[i]) res.fg[i] = 1;
  }
  const peel = peelSurface(Cl, Bl, res.fg, soft, { depthPx: o.peelPx });
  const em = edgeMatte(Cl, Bl, peel.fg, soft, { inPx: o.inPx, outPx: o.outPx, sampleFrom: deepOf(peel.fg) });
  return { res: { ...res, fg: peel.fg }, em, peeledPx: peel.peeledPx };
}

/**
 * The moving occluder's edge and the fixed parts' edge as one: the core where either is solid, else the larger alpha
 * with its colour.
 */
export function mergeEdges(a: EdgeMatteResult | null, b: EdgeMatteResult | null, n: number): EdgeMatteResult {
  if (a && !b) return a;
  if (b && !a) return b;
  if (!a || !b) return { core: new Uint8Array(n), alpha: new Float32Array(n), r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n), bandPx: 0, unmixedPx: 0, softPx: 0 };
  const out: EdgeMatteResult = { core: new Uint8Array(n), alpha: new Float32Array(n), r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n), bandPx: a.bandPx + b.bandPx, unmixedPx: a.unmixedPx + b.unmixedPx, softPx: 0 };
  for (let i = 0; i < n; i++) {
    if (a.core[i] || b.core[i]) {
      out.core[i] = 1;
      continue;
    }
    const s = a.alpha[i] >= b.alpha[i] ? a : b;
    out.alpha[i] = s.alpha[i];
    out.r[i] = s.r[i];
    out.g[i] = s.g[i];
    out.b[i] = s.b[i];
    if (s.alpha[i] > 0.02 && s.alpha[i] < 0.98) out.softPx++;
  }
  return out;
}

/** The result's account of seg_layer: its layers, the frames with a file, and where the self-check disagreed (worst first). */
function segSummary(seg: SegSource[], stats: FrameStat[]) {
  const read = stats.filter((s) => s.seg_file !== undefined);
  const leak = read.filter((s) => (s.leak_px ?? 0) > 0).sort((a, b) => (b.leak_px ?? 0) - (a.leak_px ?? 0));
  const missed = read.filter((s) => (s.missed_px ?? 0) > 0).sort((a, b) => (b.missed_px ?? 0) - (a.missed_px ?? 0));
  return {
    layers: seg.map((s) => ({ id: s.id, name: s.name, folder: s.folder })),
    frames_with_file: read.filter((s) => s.seg_file).length,
    frames_without_file: read.filter((s) => !s.seg_file).length,
    check: {
      leak_frames: leak.length,
      missed_frames: missed.length,
      worst_leak: leak.slice(0, 5).map((s) => ({ time: s.time, px: s.leak_px ?? 0 })),
      worst_missed: missed.slice(0, 5).map((s) => ({ time: s.time, px: s.missed_px ?? 0 })),
    },
  };
}

async function readHost<T>(ctx: ToolContext, opId: string, tag: string, host: string, args: unknown): Promise<T> {
  const res = await ctx.bridge.evalRaw<T>({ id: `${opId}_${tag}`, script: buildJsxCall(host, args), label: `${TOOL} ${tag}`, mutates: false, toolName: TOOL });
  return res.result;
}

async function occluder(ctx: ToolContext, args: AeOccluderMatteArgs): Promise<Record<string, unknown>> {
  const label = `${TOOL}(${args.comp_id})`;
  const expect: ExpectGuard = { project_path: args.expect.project_path, comp_id: args.expect.comp_id ?? args.comp_id };
  const run = await plateRun<Prep, Body>(ctx, {
    toolName: TOOL,
    label,
    compId: args.comp_id,
    expect: args.expect,
    layer: args.insert,
    hide: args.hide_layers,
    anyPixelAspect: true,
    maxRenders: args.max_renders,
    maxSeconds: args.max_seconds,
    prepare: async (opId, info) => {
      const comp = { id: info.comp.id, name: info.comp.name, width: info.comp.width, height: info.comp.height };
      try {
        if (!args.moving && !args.fixed && !args.reflections) throw new PlanarError("bad_args", "Nothing to look for: moving, fixed and reflections are all off.");
        const plan = planFrameTimes({
          fps: info.comp.fps,
          duration: info.comp.duration,
          workStart: info.comp.work_area_start,
          workDuration: info.comp.work_area_duration,
          start: args.start,
          end: args.end,
          step: 1,
          refTime: refTimeFor(args.track, args.ref_time),
          maxFrames: 3000,
        });
        const track = await resolveTrack(ctx, opId, info, args.track, plan.ref_time);
        if (!track) throw new PlanarError("bad_args", "A track is needed: the surface's look is carried by it.");
        const polyRef = regionPolygon(args.region) as Pt[];
        const refBox = boxOf(polyRef, 24, info.comp.width, info.comp.height);
        const { samples, cleanSet } = cleanLookSamples(plan.times, track, args.sample_every, args.clean_frames);
        const name = args.name ?? `${info.layer.name.replace(/ INSERT$/, "")} occluder`;
        const dir = path.join(platesFolderFor(args.expect.project_path), name.replace(/[\\/:*?"<>|]/g, "_"));
        // The segmentation's files, checked before anything renders.
        let seg: SegSource[] | null = null;
        const segSel = args.seg_layer === undefined ? [] : Array.isArray(args.seg_layer) ? args.seg_layer : [args.seg_layer];
        if (segSel.length) {
          if (!args.moving) throw new PlanarError("bad_args", "seg_layer marks what passes in front: it needs `moving` (on by default).");
          const read = await readHost<SegRead>(ctx, opId, "seg", "occluderSegRead", { comp_id: args.comp_id, layers: segSel });
          const byId = new Map<number, SegSource>();
          for (const s of resolveSeg(read, { width: info.comp.width, height: info.comp.height, fps: info.comp.fps })) byId.set(s.id, s);
          seg = [...byId.values()];
        }
        // The tool's own earlier layers never count as plate: the edge layer carries colours with the surface taken out.
        // Nor do the seg layers (white where their matte is, when their video is on).
        const earlier = await readHost<OccluderRead>(ctx, opId, "earlier", "occluderRead", { comp_id: args.comp_id, name, insert_id: info.layer.id });
        const hideIds = [earlier.fg?.id, earlier.matte?.id, earlier.edge?.id, ...(seg ?? []).map((s) => s.id)].filter((v): v is number => typeof v === "number");
        return { prep: { track, times: plan.times, samples, cleanSet, polyRef, refBox, refTime: plan.ref_time, dir, name, seg }, hideIds };
      } catch (err) {
        if (err instanceof PlanarError) return { refuse: { ok: false, error: err.code, message: err.message, comp } };
        throw err;
      }
    },
    body: async (env, prep) => {
      const comp = env.info.comp;
      const rb = prep.refBox;
      const n = rb.w * rb.h;
      // The segmentation, read from its files (no render).
      const segReader = prep.seg ? new SegReader(prep.seg, comp.width, comp.height) : null;
      // Pass A: the sampled frames, carried into the reference box and cropped as they are; the clean look.
      const sampled: Sample[] = [];
      const sampledClean: boolean[] = [];
      const sampledTimes: number[] = [];
      const sampledSeg: Array<Uint8Array | null> = [];
      for (let si = 0; si < prep.samples.length; si++) {
        const t = prep.samples[si];
        const H = hAt(prep.track, t);
        if (!H) continue;
        const smp = sampleOf(await env.snap("plate", t), H, rb, prep.polyRef, comp.width, comp.height);
        if (smp) {
          sampled.push(smp);
          sampledClean.push(prep.cleanSet ? prep.cleanSet[si] : false);
          sampledTimes.push(t);
          if (segReader) sampledSeg.push(segToRef(segReader.alphaAt(t).alpha, comp.width, comp.height, H, rb));
        }
        await yieldLoop();
      }
      const invalid = sampled.map((s) => s.valid.map((v) => (v ? 0 : 1)) as Uint8Array);
      let clean2: Float32Array[];
      let look: CleanLook | null = null;
      if (args.moving) {
        look = await cleanLook(sampled, prep.polyRef, rb, yieldLoop, prep.cleanSet ? sampledClean : null, segReader ? sampledSeg : null);
        clean2 = look.clean;
      } else clean2 = [0, 1, 2].map((c) => maskedMedian(sampled.map((s) => s.planes[c]), invalid, new Float32Array(n), 1));
      const ref = surfaceMasks(prep.polyRef, rb);
      // The parts fixed to the surface, in the reference box: rigid with the track in every sampled frame.
      let rigid: Uint8Array | null = null;
      if (args.fixed) {
        const lums = sampled.map((s) => {
          const o = new Float32Array(n);
          for (let i = 0; i < n; i++) o[i] = 0.299 * s.planes[0][i] + 0.587 * s.planes[1][i] + 0.114 * s.planes[2][i];
          return o;
        });
        rigid = rigidParts(lums, invalid, rb.w, rb.h, ref.region).fg;
        await yieldLoop();
      }
      // Behind glass: the surface without its reflections, a smooth fit under its darkest look (off the fixed parts).
      let envelope: Float32Array[] | null = null;
      if (args.reflections) {
        const blurred = sampled.map((s) => [0, 1, 2].map((c) => gaussBlur(Float32Array.from(s.planes[c]), rb.w, rb.h, 1)));
        const floor = [0, 1, 2].map((c) => maskedQuantile(blurred.map((b) => b[c]), invalid, clean2[c], 3, FLOOR_QUANTILE));
        const near = rigid ? dilateMask(rigid, rb.w, rb.h, 3) : null;
        const set = new Uint8Array(n);
        for (let i = 0; i < n; i++) set[i] = ref.inner[i] && !(near && near[i]) ? 1 : 0;
        envelope = lowerEnvelope(floor, rb.w, rb.h, set, ref.region);
        await yieldLoop();
      }
      // Pass B: every frame of the range. Two sequences: the solid inside (the plate copy's luma matte) and the edge
      // (RGBA: a soft alpha, the colour with the surface's share taken out).
      // What AE does to an imported PNG on this project (colour management): the sequences are written through its
      // inverse, so the edge comes back as the plate it was taken from.
      const ci = env.info.comp;
      const lutRun = await measureImportLut({ ctx: env.ctx, opId: env.opId, toolName: TOOL, framesDir: env.framesDir, expect: env.expect, note: env.note, key: [args.expect.project_path, ci.working_space, ci.bits_per_channel, ci.linearize_working_space, ci.linear_blending].join("|") });
      const inv = lutRun.lut.inverse;
      const edgeDir = path.join(prep.dir, EDGE_FOLDER);
      const reflDir = path.join(prep.dir, REFLECTION_FOLDER);
      for (const d of [prep.dir, edgeDir, reflDir]) {
        fs.mkdirSync(d, { recursive: true });
        for (const f of fs.readdirSync(d)) if (/\.png$/i.test(f)) fs.rmSync(path.join(d, f), { force: true });
      }
      const files: string[] = [];
      const edgeFiles: string[] = [];
      const reflFiles: string[] = [];
      const stats: FrameStat[] = [];
      const cw = comp.width;
      const ch = comp.height;
      const k = Math.min(4, Math.max(0.5, ch / 1080));
      const edgeOut = args.edge_out_px ?? (segReader ? SEG_EDGE_OUT_PX : EDGE_OUT_PX);
      const edgeOpts = { inPx: Math.max(2, Math.round(EDGE_IN_PX * k)), outPx: Math.max(2, Math.round(edgeOut * k)), peelPx: Math.max(4, Math.round(PEEL_DEPTH_PX * k)), closePx: Math.max(1, Math.round(CLOSE_PX * k)), strongPx: Math.max(1, Math.round(EDGE_IN_PX * k)) };
      const linearBlend = ci.linear_blending === true;
      const rigidF = rigid ? Float32Array.from(rigid) : null;
      const base = prep.name.replace(/[\\/:*?"<>|]/g, "_");
      let best: { px: number; img: PNG } | null = null;
      for (let fi = 0; fi < prep.times.length; fi++) {
        const t = prep.times[fi];
        const png = new PNG({ width: cw, height: ch });
        const out = png.data;
        out.fill(0);
        for (let i = 3; i < out.length; i += 4) out[i] = 255;
        const edgePng = new PNG({ width: cw, height: ch });
        edgePng.data.fill(0);
        const reflPng = envelope ? new PNG({ width: cw, height: ch }) : null;
        if (reflPng) reflPng.data.fill(0);
        let reflMean = 0;
        let reflPeak = 0;
        const H = hAt(prep.track, t);
        const fc = H ? cropFrame(await env.snap("plate", t), H, prep.polyRef, cw, ch) : null;
        if (!fc) {
          stats.push({ time: r4(t), px: 0, dropped: 0, filled: 0, soft: 0, skipped: "the track has no motion here: an empty matte" });
        } else {
          const { fb, rgb: crop } = fc;
          const fn = fb.w * fb.h;
          const { m, A, B, clean: cl, score: sc, shiftPx, sharpen } = scoreFrame(fc, clean2, look ? persistNear(look, sampledTimes, t) : null, rb);
          let peeled = 0;
          const Cl = linOf(crop, fb.w, fb.h);
          let res: { fg: Uint8Array; dropped: number; filledPx: number } = { fg: new Uint8Array(fn), dropped: 0, filledPx: 0 };
          let emMoving: EdgeMatteResult | null = null;
          // With seg_layer: its matte in this frame's box (empty where it has no file), and the self-check against
          // what the colour difference alone would find.
          let segStat: Pick<FrameStat, "seg_file" | "leak_px" | "missed_px"> = {};
          let segFb: Uint8Array | null = null;
          if (segReader) {
            const s = segReader.alphaAt(t);
            segFb = segInBox(s.alpha, cw, fb);
            const det = occluderMatte(sc, fb.w, fb.h, m.region, m.edge, m.border).fg;
            const chk = segCheck(segFb, det, sc, m.inner, fb.w, fb.h, k, m.edge);
            segStat = { seg_file: s.found, leak_px: chk.leakPx, missed_px: chk.missedPx };
          }
          if (args.moving) {
            const mv = movingMatte({ m, A, B, clean: cl, score: sc }, Cl, edgeOpts, segFb);
            res = mv.res;
            emMoving = mv.em;
            peeled = mv.peeledPx;
          }
          // The fixed parts carried into this frame by the track, their outline where it puts it.
          let emFixed: EdgeMatteResult | null = null;
          if (rigidF) {
            const wf = warpRefToFrame([rigidF], rb, fc.Hinv, fb)[0];
            emFixed = coverEdge(Cl, wf, m.region);
            for (let i = 0; i < fn; i++) if (wf[i] > 0.5 && m.region[i]) res.fg[i] = 1;
          }
          const em = mergeEdges(emMoving, emFixed, fn);
          if (reflPng && envelope) {
            const R = reflectionOf(crop, warpRefToFrame(envelope, rb, fc.Hinv, fb), m.region, em.core, fb.w, fb.h, linearBlend, 1);
            const rd = reflPng.data;
            let count = 0;
            for (let y = 0; y < fb.h; y++) {
              for (let x = 0; x < fb.w; x++) {
                const i = y * fb.w + x;
                if (!m.region[i]) continue;
                const o = ((fb.y0 + y) * cw + fb.x0 + x) * 4;
                for (let c = 0; c < 3; c++) rd[o + c] = inv[c][R[i * 3 + c]];
                rd[o + 3] = 255;
                const Y = 0.299 * R[i * 3] + 0.587 * R[i * 3 + 1] + 0.114 * R[i * 3 + 2];
                reflMean += Y;
                if (Y > reflPeak) reflPeak = Y;
                count++;
              }
            }
            reflMean = count ? reflMean / count : 0;
          }
          let px = 0;
          const ed = edgePng.data;
          for (let y = 0; y < fb.h; y++) {
            for (let x = 0; x < fb.w; x++) {
              const i = y * fb.w + x;
              if (res.fg[i]) px++;
              const o = ((fb.y0 + y) * cw + fb.x0 + x) * 4;
              if (em.core[i]) {
                out[o] = inv[0][255];
                out[o + 1] = inv[1][255];
                out[o + 2] = inv[2][255];
              }
              const a = Math.round(255 * em.alpha[i]);
              if (a > 0) {
                ed[o] = inv[0][srgbByte(em.r[i])];
                ed[o + 1] = inv[1][srgbByte(em.g[i])];
                ed[o + 2] = inv[2][srgbByte(em.b[i])];
                ed[o + 3] = a;
              }
            }
          }
          stats.push({ time: r4(t), px, dropped: res.dropped, filled: res.filledPx, soft: em.softPx, peeled, align_px: r2(shiftPx), sharpen_px: sharpen.sigmaA > 0 ? sharpen.sigmaA : -sharpen.sigmaB, ...(reflPng ? { refl_mean: r2(reflMean), refl_peak: Math.round(reflPeak) } : {}), ...segStat });
          if (!best || px > best.px) {
            // The busiest frame for the preview: the occluder as it will sit, magenta where the new surface shows.
            const prevPng = new PNG({ width: fb.w, height: fb.h });
            const prev = prevPng.data;
            const ins = [200, 40, 190];
            for (let i = 0; i < fn; i++) {
              const a = em.alpha[i];
              for (let c = 0; c < 3; c++) {
                const plate = crop[i * 3 + c];
                const under = em.core[i] ? plate : m.region[i] ? ins[c] : plate;
                const col = srgbByte(c === 0 ? em.r[i] : c === 1 ? em.g[i] : em.b[i]);
                prev[i * 4 + c] = Math.round(col * a + under * (1 - a));
              }
              prev[i * 4 + 3] = 255;
            }
            best = { px, img: prevPng };
          }
        }
        const stem = `${String(fi).padStart(5, "0")}.png`;
        const file = path.join(prep.dir, `${base}_${stem}`);
        fs.writeFileSync(file, encodePng(png));
        files.push(file);
        const edgeFile = path.join(edgeDir, `${base}_edge_${stem}`);
        fs.writeFileSync(edgeFile, encodePng(edgePng));
        edgeFiles.push(edgeFile);
        if (reflPng) {
          const reflFile = path.join(reflDir, `${base}_refl_${stem}`);
          fs.writeFileSync(reflFile, encodePng(reflPng));
          reflFiles.push(reflFile);
        }
        await yieldLoop();
      }
      let preview: string | null = null;
      if (best) {
        preview = path.join(env.framesDir, `occluder_c${comp.id}_${Date.now().toString(36)}.png`);
        fs.writeFileSync(preview, encodePng(best.img));
      }
      return { files, edgeFiles, reflFiles, stats, preview, lut: lutRun, fixedPx: rigid ? rigid.reduce((a, b) => a + b, 0) : null, surfacePx: ref.region.reduce((a, b) => a + b, 0), envelope: !!envelope };
    },
  });
  if (run.refused) return run.refused;
  const tail = plateTail(run);
  const body = run.value;
  if (!body) return { ok: false, error: "measure_failed", message: run.bodyError ?? "the matte was not made", ...tail };
  const prep = run.prep;
  const info = run.info;
  const nFrames = body.files.length;
  // The write: import the sequence, the plate's copy above the insert, the sequence its luma matte.
  let written: Awaited<ReturnType<typeof runGuardedWrite>>;
  try {
    written = await runGuardedWrite(ctx, {
      toolName: TOOL,
      label: `${label} write`,
      expect,
      compId: args.comp_id,
      read: () => ({ host: "occluderRead", args: { comp_id: args.comp_id, name: prep.name, insert_id: info.layer.id } }),
      write: {
        host: "occluderApply",
        args: {
          comp_id: args.comp_id,
          name: prep.name,
          plate: args.plate,
          insert: { id: info.layer.id },
          first_file: body.files[0],
          edge_first_file: body.edgeFiles[0],
          ...(body.reflFiles.length ? { reflections_first_file: body.reflFiles[0] } : {}),
          fps: info.comp.fps,
          start_time: prep.times[0],
          pixel_aspect: info.comp.pixel_aspect,
          frames: nFrames,
          replace_existing: args.replace_existing,
        },
        timeoutMs: SLOW_TIMEOUT_MS,
      },
      check: (_b, after, w) => occluderMismatches(after as OccluderRead, w as OccluderWritten, nFrames),
      // The write's record says where the matte came from.
      present: (_b, _a, w) => (prep.seg ? { ...w, matte_from: { seg_layers: prep.seg.map((s) => ({ id: s.id, name: s.name })) } } : w),
    });
  } catch (err) {
    return { ok: false, error: err instanceof PlanarError ? err.code : "write_failed", message: err instanceof Error ? err.message : String(err), sequence_folder: prep.dir, ...tail };
  }
  const covered = body.stats.filter((s) => s.px > 0);
  const reflStats = body.stats.filter((s) => s.refl_mean !== undefined);
  const notes: string[] = [];
  const skipped = body.stats.filter((s) => s.skipped).length;
  if (skipped) notes.push(`${skipped} frame(s) have no track: their matte is empty (nothing in front there).`);
  const edgeOut = args.edge_out_px ?? (prep.seg ? SEG_EDGE_OUT_PX : EDGE_OUT_PX);
  const segBlock = prep.seg ? segSummary(prep.seg, body.stats) : null;
  if (prep.seg && segBlock) {
    notes.push(`What stands in front follows ${prep.seg.map((s) => `'${s.name}'`).join(" + ")} (alpha 0.5 and over, on the surface): no part of it is dropped for sharing the surface's colour. The soft edge (${EDGE_IN_PX} px in, ${edgeOut} out at 1080 lines) and its colour are read against the clean look, which leaves out what seg covers in each sampled frame.`);
    if (segBlock.frames_without_file) notes.push(`${segBlock.frames_without_file} frame(s) of the range have no seg file: nothing is in front there.`);
    const at = (fr: Array<{ time: number }>) => fr.map((f) => `${f.time} s`).join(", ");
    if (segBlock.check.leak_frames) notes.push(`Self-check: on ${segBlock.check.leak_frames} frame(s) seg puts something in front where the frame matches the clean look (worst at ${at(segBlock.check.worst_leak)}). That is seg spilling onto the surface, or an occluder of the surface's own colour (kept on purpose): look at those frames.`);
    if (segBlock.check.missed_frames) notes.push(`Self-check: on ${segBlock.check.missed_frames} frame(s) the colour difference finds a large part seg lacks (worst at ${at(segBlock.check.worst_missed)}): another object or a part seg lost (run ae_segment again with a prompt there, or pass that object's SEG layer too), or print or light beside the occluder that the clean look does not match, which seg rightly leaves out (on HCW's U-Haul plate, letters and the picture above her head). Look at those frames.`);
  } else if (args.moving) notes.push("The clean look is built from the shot: where something stands in front of the same spot in nearly every sampled frame, the look there is a guess, and the matte can miss it. Look at the preview and the FG layer over the insert.");
  const lr = body.lut;
  if (lr.error) notes.push(`What AE does to an imported PNG on this project could not be measured (${lr.error}): the sequences were written as they are, and with colour management on the edge can show lighter or darker than the plate.`);
  else if (!lr.lut.identity) notes.push(`AE converts imported PNGs on this project (working space ${info.comp.working_space ?? "?"}): the sequences were written through the measured inverse (largest miss ${lr.lut.maxError} level(s))${lr.lut.mixing > 3 ? `; the working space also mixes the channels (up to ${lr.lut.mixing} levels), which a curve per channel cannot undo` : ""}.`);
  if (lr.leftover) notes.push(lr.leftover);
  notes.push(`'${prep.name} EDGE' is the soft edge (fine hair, motion blur): an alpha from the clean look, the colour with the old surface taken out, so print behind a veil of hair does not ride along. '${prep.name} FG' is the plate itself inside it.`);
  if (body.fixedPx !== null) notes.push(body.fixedPx ? `Fixed parts: ${body.fixedPx} px of the surface's ${body.surfacePx} at ref_time (${Math.round((100 * body.fixedPx) / Math.max(1, body.surfacePx))}%), the spots rigid with the track in every sampled frame. Print on a plain surface counts too: look at the preview.` : "No fixed parts were found: nothing in the region moves exactly with the track while the surface does not.");
  if (args.reflections) {
    if (!body.envelope) notes.push("The surface without reflections could not be fitted (too few of its pixels): no reflections layer was written.");
    else notes.push(`'${prep.name} REFLECTIONS' adds the glass's reflections over the insert (Add mode): the plate less the surface's darkest look, never below 0. ${info.comp.linear_blending ? "The project blends at gamma 1.0: the reflections add as light does." : "The project blends encoded values: exact where the new picture is as light as the old surface, a little weaker over a darker picture than glass would show them ('Blend colors using 1.0 gamma' makes them add as light does)."}`);
  }
  return {
    ok: true,
    tool: TOOL,
    name: prep.name,
    frames: nFrames,
    range: [r4(prep.times[0]), r4(prep.times[prep.times.length - 1])],
    ref_time: r4(prep.refTime),
    clean_look_from: prep.samples.length,
    ...(prep.cleanSet ? { clean_frames_samples: prep.cleanSet.filter(Boolean).length } : {}),
    ...(segBlock ? { seg: { ...segBlock, edge_out_px: edgeOut } } : {}),
    occluder: {
      frames_with_it: covered.length,
      largest_px: covered.length ? Math.max(...covered.map((s) => s.px)) : 0,
      parts_dropped: body.stats.reduce((t, s) => t + s.dropped, 0),
      holes_filled_px: body.stats.reduce((t, s) => t + s.filled, 0),
      soft_edge_px_mean: covered.length ? Math.round(covered.reduce((t, s) => t + s.soft, 0) / covered.length) : 0,
      fringe_peeled_px: body.stats.reduce((t, s) => t + (s.peeled ?? 0), 0),
    },
    // What the track left over and the sharpness the clean look was matched to, over the frames.
    alignment: {
      residual_shift_px_max: r2(Math.max(0, ...body.stats.map((s) => s.align_px ?? 0))),
      frames_sharpened: body.stats.filter((s) => (s.sharpen_px ?? 0) !== 0).length,
    },
    ...(body.fixedPx !== null ? { fixed: { px_at_ref: body.fixedPx, share_of_surface: r4(body.fixedPx / Math.max(1, body.surfacePx)) } } : {}),
    ...(body.reflFiles.length
      ? {
          reflections: {
            folder: path.join(prep.dir, REFLECTION_FOLDER),
            mean_level: r2(reflStats.reduce((t, s) => t + (s.refl_mean ?? 0), 0) / Math.max(1, reflStats.length)),
            peak_level: Math.max(0, ...reflStats.map((s) => s.refl_peak ?? 0)),
          },
        }
      : {}),
    sequence_folder: prep.dir,
    edge_folder: path.join(prep.dir, EDGE_FOLDER),
    import_colour: { measured: body.lut.measured, round_trip_unchanged: body.lut.lut.identity, largest_miss_levels: body.lut.lut.maxError, channel_mixing_levels: body.lut.lut.mixing, ...(body.lut.error ? { error: body.lut.error } : {}) },
    ...(body.preview ? { preview_path: body.preview } : {}),
    write: written,
    notes,
    ...tail,
  };
}

interface OccluderRead {
  fg: { index: number; id: number; name: string; enabled: boolean; track_matte_type: number; matte_layer_id: number | null } | null;
  matte: { index: number; id: number; name: string; enabled: boolean } | null;
  edge?: { index: number; id: number; name: string; enabled: boolean; frames?: number | null } | null;
  reflections?: { index: number; id: number; name: string; enabled: boolean; blending?: number | null; frames?: number | null } | null;
  sequence: { id: number; frames: number | null } | null;
  insert_index?: number | null;
}

interface OccluderWritten extends Record<string, unknown> {
  fg?: { index: number; id: number; name: string };
  matte?: { index: number; id: number; name: string };
  edge?: { index: number; id: number; name: string };
  reflections?: { index: number; id: number; name: string; blending?: number } | null;
  sequence?: { id: number; frames: number };
  luma_type?: number;
}

export function occluderMismatches(after: OccluderRead | null, w: OccluderWritten, frames: number): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  if (!after) return m;
  if (!after.fg) m.push({ path: "fg", expected: w.fg?.name, actual: undefined, message: "The FG layer is not in the comp" });
  if (!after.matte) m.push({ path: "matte", expected: w.matte?.name, actual: undefined, message: "The MATTE layer is not in the comp" });
  if (after.fg && after.matte) {
    expectThat(m, after.fg.matte_layer_id === after.matte.id, "fg.matte_layer", after.matte.id, after.fg.matte_layer_id, "The FG layer is not matted by the MATTE layer");
    if (w.luma_type !== undefined) expectThat(m, after.fg.track_matte_type === w.luma_type, "fg.track_matte_type", w.luma_type, after.fg.track_matte_type, "The FG layer's track matte is not luma");
    expectThat(m, after.fg.enabled, "fg.enabled", true, after.fg.enabled, "The FG layer is switched off");
    expectThat(m, after.matte.index === after.fg.index - 1, "matte.index", after.fg.index - 1, after.matte.index, "The MATTE layer is not directly above the FG layer");
    // With reflections the FG sits on the REFLECTIONS layer, which sits on the insert.
    const under = w.reflections ? (after.reflections ? after.reflections.index : null) : after.insert_index;
    if (typeof under === "number") expectThat(m, after.fg.index === under - 1, "fg.index", under - 1, after.fg.index, w.reflections ? "The FG layer is not directly above the REFLECTIONS layer" : "The FG layer is not directly above the insert");
  }
  if (w.reflections) {
    if (!after.reflections) m.push({ path: "reflections", expected: w.reflections.name, actual: undefined, message: "The REFLECTIONS layer is not in the comp" });
    else {
      expectThat(m, after.reflections.enabled, "reflections.enabled", true, after.reflections.enabled, "The REFLECTIONS layer is switched off");
      if (typeof w.reflections.blending === "number") expectThat(m, after.reflections.blending === w.reflections.blending, "reflections.blending", w.reflections.blending, after.reflections.blending, "The REFLECTIONS layer is not in Add mode");
      if (typeof after.insert_index === "number") expectThat(m, after.reflections.index === after.insert_index - 1, "reflections.index", after.insert_index - 1, after.reflections.index, "The REFLECTIONS layer is not directly above the insert");
      if (typeof after.reflections.frames === "number") expectThat(m, after.reflections.frames === frames, "reflections.frames", frames, after.reflections.frames, "The reflections sequence has another number of frames");
    }
  }
  if (after.sequence) expectThat(m, after.sequence.frames === frames, "sequence.frames", frames, after.sequence.frames, "The imported sequence has another number of frames");
  if (w.edge) {
    if (!after.edge) m.push({ path: "edge", expected: w.edge.name, actual: undefined, message: "The EDGE layer is not in the comp" });
    else {
      expectThat(m, after.edge.enabled, "edge.enabled", true, after.edge.enabled, "The EDGE layer is switched off");
      if (after.matte) expectThat(m, after.edge.index === after.matte.index - 1, "edge.index", after.matte.index - 1, after.edge.index, "The EDGE layer is not directly above the MATTE layer");
      if (typeof after.edge.frames === "number") expectThat(m, after.edge.frames === frames, "edge.frames", frames, after.edge.frames, "The edge sequence has another number of frames");
    }
  }
  return m;
}

export const occluderTools: ToolDefinition<any>[] = [
  {
    name: TOOL,
    description:
      "Keep whatever passes in front of a replaced surface in front of the new picture (a person walking past a truck's side, a hand over a sign, a passer-by in front of a screen): a matte from the shot itself, no roto. The surface's clean look is built from the plate (switched to only the plate in a temporary comp copy, removed again) carried by its planar track: the per-pixel median of every `sample_every`th frame, then again from only the frames where nothing was in front of each pixel. " +
      "Every frame is compared with that look: the colour difference in Lab (the smallest over a pixel's shift, since a track is not exact to the pixel; the look's lightness scaled to the frame's, measured only where nothing is in front), plus the difference in local structure, less the surface's own spots that differ in every frame (thin print); then hysteresis, only the parts that reach the surface's edge (whatever passes in front comes in from outside it; print inside it does not), thin necks cut, holes inside the silhouette filled. " +
      "The edge (3 px in and `edge_out_px` out, 4 by default, at 1080 lines) is a soft alpha from the clean look: each pixel is a mix of one of the occluder's own colours from its solid inside and the surface behind it, and its colour is that mix with the surface's share taken out, so fine hair over old print is hair over the new picture (a binary matte kept the old letters inside a veil of hair, and a red fringe of the old panel round a head). " +
      "On HCW's U-Haul plate this kept the woman whole where a difference matte lost her sweater over the dark wheel well and the top of her hair over the boat picture. Leave out of `region` what is not the surface (a wheel well, a window): a dark sweater over a dark wheel well cannot be told apart. " +
      "With `seg_layer` (the '<name> SEG <obj>' layer ae_segment made) the segmentation decides what is in front instead of the colour difference: no part is lost for sharing the surface's colour, no clean_frames are needed when someone stays over one spot (the clean look leaves out what seg covers), and the soft edge and its colour are still read against the clean look, `edge_out_px` out. The result's `seg.check` lists the frames where seg and the colour difference disagree (seg in front where the frame matches the clean look; a large part the difference finds that seg lacks). " +
      "A picture behind glass (a photo frame, a shop window): `fixed` keeps what is fixed to the surface in front all shot (a frame's letters over its opening, the rim), found as the spots rigid with the track in every sampled frame while the reflections slide over the glass; `reflections` puts what the glass reflects over the new picture as '<name> REFLECTIONS' in Add mode (the plate less a smooth fit under the surface's darkest look), so it sits behind the same glass. With those, set `moving` false unless something passes in front. " +
      "Writes PNG sequences in 'Chroma/MCP/<project> plates/<name>/' (the solid inside, the edge in 'edge/', the reflections in 'reflections/') and, directly above `insert`, '<name> REFLECTIONS' (Add mode, with `reflections`) under '<name> FG' (a copy of the plate, luma-matted by '<name> MATTE', the solid inside) under '<name> EDGE' (the edge, RGBA), in one undo step; the read-back checks them. The tool's own earlier layers are left out of the plate it measures. A saved project is needed (the sequences go next to it). Renders every sampled frame and every frame of the range once (max_renders, max_seconds).  " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeOccluderMatteSchema,
    handler: async (args: AeOccluderMatteArgs, ctx: ToolContext) => {
      try {
        return await occluder(ctx, args);
      } catch (err) {
        if (err instanceof PlanarError) return { ok: false, error: err.code, message: err.message };
        throw err;
      }
    },
  },
];
