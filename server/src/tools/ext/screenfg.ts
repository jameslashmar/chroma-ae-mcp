/**
 * server/src/tools/ext/screenfg.ts
 *
 * ae_screen_foreground: after ae_screen_replace has put an insert on a green or
 * blue screen, keep what passes in front of the screen (a hand, a finger, a pen)
 * over the insert, with its edges, motion blur and the screen's light right:
 *
 * 1. the key: a precomp of a copy of the plate with Keylight (Replace Method
 *    Source, so the subject keeps the plate's own colour; no Key Cleaner and no
 *    Advanced Spill Suppressor, which on a measured plate made the hand see-through
 *    at its edge and moved skin with no spill on it), acting only where the insert
 *    is (its alpha, grown, as the key's matte);
 * 2. the clips, measured: Keylight's raw matte rendered on sample frames and read
 *    on pixels that are surely screen and surely foreground (judged from the plate,
 *    not from Keylight), so the old screen is gone and the subject is solid;
 * 3. the edge, measured: the old screen bled into the subject's edge on the plate
 *    (8-13 levels on a measured laptop plate, 0-4 px deep); the tool fits how much,
 *    takes that much of the old screen colour out through a wrap map (blur(1 - a)
 *    times a) and puts the same amount of the blurred new screen in, so the
 *    fingertip carries the insert's light instead of a green rim;
 * 4. the insert's motion blur: CC Force Motion Blur centred on the frame (phase
 *    -angle / 2) when the screen moves and the insert had none, or had it running
 *    ahead of the track (CC Force Motion Blur's own default phase is 0).
 *
 * Three guarded writes (build or reset; Keylight on with the screen colour; the
 * clips and the wrap), with renders between them, then a check on renders and a
 * before / after sheet of crops round the subject's edge.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { z } from "zod";
import { BridgeError, SLOW_TIMEOUT_MS } from "../../host.js";
import { buildJsxCall } from "../../jsx.js";
import { QueueWaitError } from "../../queue.js";
import type { ReceiptMismatch } from "../../receipts.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, LayerSelectorSchema, type ExpectGuard, type ToolContext, type ToolDefinition } from "../common.js";
import { verifyTargetGuard } from "../mutate.js";
import { defaultFramesDir } from "../render.js";
import { sanitizeCompName } from "./frame-save.js";
import { captureCompFrame, decodePngFile } from "./frames.js";
import { applyH, invertH, type Mat3, type Vec2 } from "./planar-math.js";
import { createRenderBudget, PlanarError, platesFolderFor } from "./planar.js";
import { measureImportLut, type ImportLut } from "./import-lut.js";
import { encodePng, type RgbaImage } from "./png-utils.js";
import {
  alphaOf,
  classify,
  clipAlpha,
  clipsFrom,
  cornerSpeed,
  cropImage,
  dilate,
  edgeBox,
  erode,
  fitWrap,
  keyQuality,
  maskFromAlpha,
  resizeMask,
  findMarkers,
  findPlainMarkers,
  plainMarkerHoldout,
  plainMarkerPaint,
  PLAIN_GIVEN_GROW,
  unitToQuad,
  type PlainMarker,
  hueSat,
  markerMask,
  type Markers,
  swapCheck,
  screenColourInside,
  type ClipPlan,
  type KeyColour,
  type WrapFit,
} from "./screenfg-math.js";
import { drawBeforeAfterSheet, parOf, type SheetShot } from "./screenrep.js";
import { runGuardedWrite } from "./write-runner.js";

const TOOL = "ae_screen_foreground";
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const failure = (e: unknown) => ({ ok: false as const, error: (e as PlanarError).code, message: (e as Error).message });

/** Clip White when no foreground crossed the screen on the measured frames (a measured hand needed 83-85). */
const DEFAULT_CLIP_WHITE = 90;
/** Wrap strength when no edge was seen to fit it on (the measured laptop plate: 0.36). */
const DEFAULT_WRAP = 0.3;
/** Under this the fitted bleed is noise: no wrap. */
const MIN_WRAP = 0.05;
/** Insert corner speed (px a frame, as shown) above which an insert without motion blur gets it. */
const MB_SPEED_PX = 1.5;

// ---------- schema ----------

export const AeScreenForegroundSchema = z.object({
  comp_id: z.number().int(),
  insert: LayerSelectorSchema.describe("The insert layer ae_screen_replace made ('<name> INSERT'): the key acts only inside its alpha (grown by grow_px), and the wrap layers are copies of it."),
  plate: LayerSelectorSchema.optional().describe("The plate layer. Default: the first enabled footage or comp layer below the insert that no screen replacement made (not another screen's ' INSERT', a copy of one, its reflections or its parts); the result names it as `plate`."),
  remove: z.boolean().default(false).describe("true: take the parts of an earlier call out again (the insert is left as it is). Default false: build the parts, or re-tune them when an earlier call made them."),
  name: z.string().min(1).max(150).optional().describe("Base name of the parts ('<name> KEY', '<name> AREA', '<name> WRAP', '<name> wrap IN (new screen)', '<name> wrap OUT (old screen)'). Default: the insert layer's name without ' INSERT'."),
  screen_colour: z.array(z.number().min(0).max(1)).length(3).optional().describe("The screen's key colour [r, g, b], 0..1 display values. Default: measured inside the insert's area on the plate."),
  clip_black: z.number().min(0).max(100).optional().describe("Keylight Clip Black. Default: just above the old screen's raw matte on sure-screen pixels (99.5th percentile + 2)."),
  clip_white: z.number().min(0).max(100).optional().describe("Keylight Clip White. Default: just under the subject's raw matte on sure-foreground pixels (0.5th percentile - 2); 90 when no foreground crossed the screen on the measured frames."),
  wrap: z
    .union([z.enum(["auto", "off"]), z.number().min(0).max(1)])
    .default("auto")
    .describe("The edge: auto (default) fits how much the old screen bled into the subject's edge on the plate and swaps that much for the new screen; off: no wrap; a number 0..1 sets the strength."),
  markers: z
    .union([
      z.enum(["auto", "off"]),
      z.object({
        colour: z.array(z.number().min(0).max(1)).length(3).describe("The markers' colour [r, g, b], 0..1."),
        hue_tolerance_deg: z.number().min(2).max(45).default(15).describe("How far round its hue (degrees) still counts as the markers'. Default 15."),
      }),
      z.object({
        at: z.array(z.array(z.number().finite()).length(2)).min(1).max(20).describe("Plain (black-and-white) markers' centres, comp px at `time`: for the ones auto misses (thin crosses by the screen's corners)."),
        time: z.number().min(0).optional().describe("The frame `at` is given on, seconds. Default: the first frame of the insert."),
        radius_px: z.number().min(2).max(200).default(20).describe("How far each reaches from its centre, comp px at `time` (a cross's arm tip; a square checker's corner, 1.41 times its half width; a little over). A print reaching further is followed out to 2.5 times this. Default 20."),
      }),
    ])
    .default("auto")
    .describe(
      "Tracking markers on the screen (tape, dots or crosses of one colour): auto (default) finds small blobs of one saturated colour that is not the key's inside the area and changes that colour to the key colour before Keylight (Change To Color), so they key out with the screen; off: leave them (they stay over the insert as part of the foreground); or give their colour. Markers that are no colour (black or white tape, printed black-and-white checkers, black crosses) cannot be changed by colour (black hair is the same colour): auto finds them too, by shape, with the screen all round them, takes each one's clean look from the frames where nothing covers it, and on every frame of the insert's span paints out only the pixels that still match it, with the screen round them (a glare's haze included), laid over the plate just before Keylight ('<name> MARKERS paint', Calculations reading the '<name> MARKERS' sequence; written through what AE's colour management does to an imported PNG, measured once per project; a plate not laid 1:1 in the KEY comp, or a working space whose import a curve per channel cannot undo, gets the sequence in Silhouette Alpha instead, cutting them out of the key), so a face or hand over a marker stays."
    ),
  markers_max_seconds: z.number().min(10).max(3600).default(900).describe("Most seconds spent rendering the frames the plain markers' hold-out is made on (every frame of the insert's span). Default 900."),
  wrap_radius_px: z.number().min(1).max(40).optional().describe("Fast Box Blur radius of the wrap map (how deep into the edge it reaches), comp px. Default: fitted among 2, 3, 4 and 6 px per 1080 lines."),
  light_radius_px: z.number().min(0).max(200).optional().describe("Fast Box Blur radius of the screen light (the insert blurred), comp px. Default 8 per 1080 lines."),
  grow_px: z.number().min(0).max(100).optional().describe("How far the key's area reaches beyond the insert's own alpha (Minimax), comp px. Default 6 per 1080 lines."),
  insert_motion_blur: z
    .enum(["auto", "keep"])
    .default("auto")
    .describe("auto (default): CC Force Motion Blur on the insert, centred on the frame (phase -angle / 2, the comp's angle), when the screen moves over 1.5 px a frame and the insert has none, or when its CC Force Motion Blur is not centred; keep: leave the insert alone."),
  times: z.array(z.number().min(0)).min(1).max(24).optional().describe("Seconds to measure on: frames where something crosses the screen. Default: max_samples frames spread over the insert's span."),
  max_samples: z.number().int().min(2).max(24).default(8).describe("Frames to measure on when `times` is not given. Default 8."),
  max_renders: z.number().int().min(6).max(150).default(60).describe("Most renders in the call (the plain markers' hold-out has its own limit). A measured frame takes 3, the check 2 on each of up to 4 frames: when the times do not all fit, fewer are measured, spread over them, and the result says so. Default 60."),
  max_seconds: z.number().min(10).max(900).default(300).describe("Most seconds spent rendering; measuring stops in time for Keylight's matte and the check at the pace of its renders. Default 300."),
  contact_sheet: z.boolean().default(true).describe("Write a before / after sheet of crops round the subject's edge (`sheet_path`). Default true."),
  max_size: z.number().int().min(160).max(1200).default(480).describe("Long edge of one sheet tile in pixels. Default 480."),
  expect: ExpectSchema,
});

export type AeScreenForegroundArgs = z.infer<typeof AeScreenForegroundSchema>;

// ---------- host shapes ----------

/** The insert at one frame: its pin's corners (layer px), Position, and Anchor Point, Scale (%) and Rotation when they change. */
export interface PinFrame {
  t: number;
  c: number[][];
  p: number[];
  a?: number[];
  s?: number[];
  r?: number;
}

/**
 * The insert's pin corners in comp px at a frame, as AE draws a 2D layer: Position + R(Rotation) . S(Scale) . (corner -
 * Anchor Point), turned in square px (x times the source's pixel aspect, then over the comp's). A frame without its own
 * Anchor Point, Scale or Rotation takes the layer's (`still`). ae_screen_replace's motion_blur "transform_pin" keys the
 * track's turn and size on the layer itself: left out, a 12 degree turn put the quad up to 140 px off the screen.
 */
export function pinQuad(fr: PinFrame, still: { anchor?: number[] | null; scale?: number[] | null; rotation?: number | null }, srcPar: number, par: number): Vec2[] {
  const a = fr.a ?? still.anchor ?? [0, 0];
  const sc = fr.s ?? still.scale ?? [100, 100];
  const th = ((fr.r ?? still.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(th);
  const sin = Math.sin(th);
  return fr.c.map((c) => {
    const x = (c[0] - a[0]) * (sc[0] / 100) * srcPar;
    const y = (c[1] - a[1]) * (sc[1] / 100);
    return [fr.p[0] + (cos * x - sin * y) / par, fr.p[1] + sin * x + cos * y] as Vec2;
  });
}

interface PartRef {
  index: number;
  id: number;
  source_id?: number | null;
  many?: boolean;
  /** Marked as made by this tool (builds mark their parts; one with a part's name only is not). */
  marked?: boolean;
}

interface FgInfo {
  comp: {
    id: number;
    name: string;
    width: number;
    height: number;
    pixel_aspect: number;
    fps: number;
    duration: number;
    motion_blur: boolean;
    shutter_angle: number | null;
    shutter_phase: number | null;
    /** The project's colour settings: how layers blend (the wrap), and what AE does to an imported PNG (the paint). */
    bits_per_channel?: number | null;
    linear_blending?: boolean | null;
    working_space?: string | null;
    linearize_working_space?: boolean | null;
  };
  ae_version: string;
  can_set_track_matte: boolean;
  has_subtract: boolean;
  name: string;
  insert: {
    index: number;
    id: number;
    name: string;
    locked: boolean;
    enabled: boolean;
    /** The name of its parent layer, and whether it is 3D: a copy precomposed into the AREA comp keeps neither. */
    parent?: string | null;
    three_d?: boolean;
    in_point: number;
    out_point: number;
    source_kind: string;
    source_pixel_aspect: number;
    /** The insert's source item (each ae_screen_replace call makes its own '<name> INSERT' comp). */
    source_id?: number | null;
    motion_blur: boolean;
    opacity_keyed: boolean;
    effects: Array<{ index: number; match: string; name: string; enabled: boolean }>;
    pin: string | null;
    force_mb: { enabled: boolean; override: number | null; angle: number | null; phase: number | null } | null;
    /** The insert is masked to the screen's own outline (ae_screen_replace shape). */
    shape_mask?: boolean;
    /** The layer's Anchor Point, Scale (%) and Rotation (degrees) at its first frame. */
    anchor?: number[] | null;
    scale?: number[] | null;
    rotation?: number | null;
    frames: PinFrame[];
    frames_truncated: boolean;
    /** How many frames the layer shows (its pins are read on the first 3000). */
    span_frames?: number;
  };
  plate: { index: number; id: number; name: string; locked: boolean; enabled: boolean; source_kind: string; parent?: string | null; three_d?: boolean } | null;
  plate_has_keylight: boolean;
  existing: {
    layers: Record<"key" | "area" | "wrap" | "wrap_in" | "wrap_out", PartRef | null>;
    comps: Record<"key" | "area" | "wrap", { id: number; many?: boolean; marked?: boolean } | null>;
    /** What the parts copied from their insert at the build: each copy's source, span (this comp's time) and, for wrap IN, how far its pin corners and Position are from the insert's now (px). */
    copies?: PartCopy[];
    /** The layer here the parts were copied from, when that is not this insert. */
    owner?: { index: number; id: number; name: string } | null;
  };
}

interface PartCopy {
  part: "wrap_in" | "wrap_out" | "area";
  source_id: number | null;
  in_point: number;
  out_point: number;
  pin_px?: number;
}

interface Parts {
  comps: { key: number; area: number; wrap: number };
  layers: Record<"wrap_in" | "wrap_out" | "wrap" | "key" | "area" | "insert", { index: number; id: number }>;
}

interface ReadLayer {
  index: number;
  id: number;
  name: string;
  enabled: boolean;
  blending_mode: string | null;
  matte_id: number | null;
  matte_type: string;
  opacity: number | null;
  source_id: number | null;
  effects: Array<{ match: string; enabled: boolean; params: Record<string, unknown> }>;
}

/** The markers' paint as read back: Calculations on the KEY comp's plate. */
interface MarkersPaintRead {
  enabled: boolean;
  index: number;
  keylight_index: number | null;
  second_layer: number;
  opacity: number;
}

interface FgRead {
  layers: Record<string, ReadLayer | null>;
  inner: { key: ReadLayer | null; area: ReadLayer | null; wrap: Array<ReadLayer | null>; markers?: (ReadLayer & { start?: number; frames?: number; layer_index?: number; paint?: MarkersPaintRead | null }) | null };
  order: number[];
  comps: { key: { id: number } | null; area: { id: number } | null; wrap: { id: number } | null };
}

// ---------- plumbing ----------

async function queued<T>(ctx: ToolContext, label: string, opId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await ctx.queue.run(label, fn);
  } catch (err) {
    if (err instanceof QueueWaitError) throw new BridgeError({ kind: "queued", op_id: opId, message: err.message });
    throw err;
  }
}

async function readHost<T>(ctx: ToolContext, opId: string, tag: string, host: string, args: unknown): Promise<T> {
  const res = await ctx.bridge.evalRaw<T>({ id: `${opId}_${tag}`, script: buildJsxCall(host, args), label: `${TOOL} ${tag}`, mutates: false, toolName: TOOL });
  return res.result;
}

async function renderImage(ctx: ToolContext, opId: string, compId: number, time: number, index: number, framesDir: string): Promise<RgbaImage> {
  const s = await captureCompFrame({ ctx, opId, compId, time, frameIndex: index, framesDir, toolName: TOOL });
  try {
    return decodePngFile(s.path);
  } finally {
    fs.rmSync(s.path, { force: true });
  }
}

/** `<parent>/<name>`, else `<name> 2`, `<name> 3`, ...: the first that does not exist yet, made here, empty. */
export function newFolder(parent: string, name: string): string {
  fs.mkdirSync(parent, { recursive: true });
  for (let n = 1; n <= 10000; n++) {
    const d = path.join(parent, n === 1 ? name : `${name} ${n}`);
    try {
      fs.mkdirSync(d);
      return d;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error(`No free folder name for "${name}" in ${parent}.`);
}

function isAeBlocked(err: unknown): boolean {
  return err instanceof BridgeError && (err.kind === "timeout" || err.kind === "queued");
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------- pure planning ----------

/**
 * Frames to measure on: the given times inside the insert's span, else `n` spread over it; snapped to frames. The span
 * is the comp's frames the layer shows, from the first at or after its in point to the last before its out point: an
 * insert cut half a frame before its first key (ae_screen_replace under motion blur) shows that key's frame, and the last.
 */
export function planTimes(given: number[] | undefined, span: { start: number; end: number }, fps: number, n: number): number[] {
  const f = fps > 0 ? fps : 25;
  const k0 = Math.ceil(Math.max(0, span.start) * f - 1e-6);
  const k1 = Math.max(k0, Math.ceil(span.end * f - 1e-6) - 1);
  let ks: number[];
  if (given && given.length) ks = given.map((t) => Math.round(t * f)).filter((k) => k >= k0 && k <= k1);
  else ks = Array.from({ length: n }, (_, j) => Math.round(k0 + ((k1 - k0) * (j + 0.5)) / n));
  // The frame times themselves, not rounded: at 0.1 ms, a third or more of them fell up to 50 µs before their frame
  // starts at 23.976, 24 or 29.97 fps, where footage shows the frame before. Only the reported times are rounded.
  return [...new Set(ks)].sort((a, b) => a - b).map((k) => k / f);
}

export interface MbPlan {
  set: { angle: number; phase: number } | null;
  note: string | null;
}

/** Whether the insert gets CC Force Motion Blur, or has its phase centred, and why. */
export function planInsertMb(mode: "auto" | "keep", info: Pick<FgInfo, "comp" | "insert">, speed: { max: number; at: number | null }): MbPlan {
  if (mode === "keep") return { set: null, note: null };
  const angle = info.comp.shutter_angle && info.comp.shutter_angle > 0 ? info.comp.shutter_angle : 180;
  const centred = -angle / 2;
  const f = info.insert.force_mb;
  if (f) {
    const phase = f.phase ?? 0;
    const off = f.override !== 1 || Math.abs(phase - centred) > 0.5 || (f.angle !== null && Math.abs(f.angle - angle) > 0.5);
    if (!off) return { set: null, note: null };
    const lead = speed.max > 0 && f.override === 1 ? r2((Math.abs(phase + (f.angle ?? angle) / 2) / 360) * speed.max) : null;
    return {
      set: { angle, phase: centred },
      note:
        `CC Force Motion Blur on the insert had shutter phase ${r2(phase)} (angle ${f.angle ?? "?"}): its blur reached ${phase > centred ? "ahead of" : "behind"} the frame` +
        (lead !== null ? `, so the insert's blur sat up to ${lead} px off the plate's at the fastest frame` : "") +
        `. It now uses the comp's angle (${r2(angle)}) centred on the frame (phase ${r2(centred)}), because the track follows the middle of the plate's blur.`,
    };
  }
  if (info.insert.motion_blur && info.comp.motion_blur) {
    if (info.comp.shutter_phase !== null && Math.abs(info.comp.shutter_phase - centred) > 0.5) {
      return {
        set: null,
        note: `The insert uses layer motion blur with the comp's shutter phase ${r2(info.comp.shutter_phase)}; for a tracked insert it should be centred (${r2(centred)}). The comp setting was left alone because it changes every layer's blur.`,
      };
    }
    return { set: null, note: null };
  }
  if (speed.max > MB_SPEED_PX) {
    return {
      set: { angle, phase: centred },
      note: `The screen moves up to ${r2(speed.max)} px a frame${speed.at !== null ? ` (at ${r2(speed.at)} s)` : ""} and the insert had no motion blur (a camera blurs anything that moves that fast): CC Force Motion Blur was added at the comp's angle (${r2(angle)}), centred on the frame (phase ${r2(centred)}).`,
    };
  }
  return { set: null, note: null };
}

/** The box round a mask's set pixels, grown by `margin`, inside the image; null for an empty mask. */
export function maskBox(mask: Uint8Array, w: number, h: number, margin: number): { x: number; y: number; w: number; h: number } | null {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return null;
  const bx = Math.max(0, x0 - margin);
  const by = Math.max(0, y0 - margin);
  return { x: bx, y: by, w: Math.min(w, x1 + margin + 1) - bx, h: Math.min(h, y1 + margin + 1) - by };
}

function cropMask(m: Uint8Array | Float32Array, w: number, b: { x: number; y: number; w: number; h: number }): Uint8Array | Float32Array {
  const out = m instanceof Float32Array ? new Float32Array(b.w * b.h) : new Uint8Array(b.w * b.h);
  for (let y = 0; y < b.h; y++) out.set(m.subarray((b.y + y) * w + b.x, (b.y + y) * w + b.x + b.w), y * b.w);
  return out;
}

// ---------- receipt checks ----------

function expectThat(m: ReceiptMismatch[], ok: boolean, p: string, expected: unknown, actual: unknown, message: string): void {
  if (!ok) m.push({ path: p, expected, actual, message });
}

function paramOf(l: ReadLayer | null, match: string, param: string): unknown {
  const e = l?.effects.filter((x) => x.match === match).pop();
  return e ? e.params[param] : undefined;
}

function near(a: unknown, b: number, tol = 1e-3): boolean {
  return typeof a === "number" && Math.abs(a - b) <= tol;
}

function nearColour(a: unknown, c: number[], tol = 2e-3): boolean {
  return Array.isArray(a) && a.length >= 3 && [0, 1, 2].every((i) => Math.abs(Number(a[i]) - c[i]) <= tol);
}

export function structureMismatches(read: FgRead, parts: Parts, grow: number): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  const L = read.layers;
  for (const k of ["wrap_in", "wrap_out", "wrap", "key", "area", "insert"] as const) expectThat(m, !!L[k], `layers.${k}`, "present", null, `The ${k} layer is missing after the write`);
  if (m.length) return m;
  const order = ["wrap_in", "wrap_out", "wrap", "key", "area", "insert"].map((k) => L[k]!.index);
  expectThat(m, order.every((v, i) => i === 0 || v > order[i - 1]), "order", "wrap IN, wrap OUT, WRAP, KEY, AREA, insert (top down)", order, "The parts are not in order above the insert");
  expectThat(m, L.key!.matte_id === parts.layers.area.id && L.key!.matte_type === "alpha", "key.matte", { id: parts.layers.area.id, type: "alpha" }, { id: L.key!.matte_id, type: L.key!.matte_type }, "The KEY layer is not matted by the AREA's alpha");
  for (const k of ["wrap_in", "wrap_out"] as const) {
    expectThat(m, L[k]!.matte_id === parts.layers.wrap.id && L[k]!.matte_type === "luma", `${k}.matte`, { id: parts.layers.wrap.id, type: "luma" }, { id: L[k]!.matte_id, type: L[k]!.matte_type }, `The ${k} layer is not luma-matted by WRAP`);
  }
  expectThat(m, L.wrap_in!.blending_mode === "add", "wrap_in.blending_mode", "add", L.wrap_in!.blending_mode, "wrap IN is not in Add");
  expectThat(m, L.wrap_out!.blending_mode === "subtract", "wrap_out.blending_mode", "subtract", L.wrap_out!.blending_mode, "wrap OUT is not in Subtract");
  expectThat(m, L.wrap!.enabled === false && L.area!.enabled === false, "mattes.enabled", false, { wrap: L.wrap!.enabled, area: L.area!.enabled }, "A matte layer is switched on, so it shows");
  expectThat(m, !!read.inner.key?.effects.some((e) => e.match === "Keylight 906"), "key.keylight", "present", null, "No Keylight in the KEY comp");
  expectThat(m, paramOf(read.inner.key, "Keylight 906", "Keylight 906-0019") === 2, "key.replace_method", 2, paramOf(read.inner.key, "Keylight 906", "Keylight 906-0019"), "Keylight's Replace Method is not Source");
  expectThat(m, near(paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0002"), grow), "area.grow_px", grow, paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0002"), "The AREA's Minimax radius did not stick");
  expectThat(m, paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0003") === MINIMAX_ALPHA, "area.channel", MINIMAX_ALPHA, paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0003"), "The AREA's Minimax does not grow the alpha (Channel)");
  const wrapBlend = read.inner.wrap.find((l) => l?.name === "alpha");
  expectThat(m, wrapBlend?.blending_mode === "multiply", "wrap_comp.alpha.blending_mode", "multiply", wrapBlend?.blending_mode, "The WRAP comp's alpha layer is not in Multiply");
  return m;
}

/** Minimax's Channel item for the alpha (AE 27: 1 Color, 2 Alpha, 3-5 Red Green Blue, 6 Alpha and Color). */
export const MINIMAX_ALPHA = 2;

export interface SetPlan {
  keylight?: { enabled?: boolean; colour?: number[]; clip_black?: number; clip_white?: number; despot_white?: number };
  wrap?: { opacity?: number; colour?: number[]; map_radius?: number; light_radius?: number };
  grow_px?: number;
  insert_mb?: { angle: number; phase: number } | null;
  /** Change To Color before Keylight (the markers to the key colour); null removes it. */
  markers?: { from: number[]; to: number[]; hue_tolerance: number; softness: number } | null;
  /** null: the plain markers' hold-out (the MARKERS layer in the KEY comp) is taken off. */
  plain_markers?: null;
}

/**
 * The plain markers as written, from `start`, `frames` long. paint: the sequence's layer off on top of the KEY comp, and
 * Calculations on the plate laying it over, on, just before Keylight. cut: the layer on top, on, in Silhouette Alpha.
 */
export function plainMarkerMismatches(read: FgRead, frames: number, start: number, mode: "paint" | "cut" = "cut"): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  const l = read.inner.markers ?? null;
  expectThat(m, !!l, "plain_markers.layer", "present", null, "The MARKERS layer is not in the KEY comp after the write");
  if (!l) return m;
  if (mode === "paint") {
    const p = l.paint ?? null;
    expectThat(m, !l.enabled, "plain_markers.enabled", false, l.enabled, "The MARKERS layer is on: it would cover the plate as it is, not through the paint");
    expectThat(m, !!p, "plain_markers.paint", "present", null, "The markers' paint (Calculations) is not on the KEY comp's plate");
    if (p) {
      expectThat(m, p.enabled, "plain_markers.paint.enabled", true, p.enabled, "The markers' paint is off");
      expectThat(m, p.second_layer === l.layer_index, "plain_markers.paint.layer", l.layer_index, p.second_layer, "The markers' paint does not read the MARKERS layer");
      expectThat(m, near(p.opacity, 1, 1e-3), "plain_markers.paint.opacity", 1, p.opacity, "The markers' paint is not at full opacity");
      expectThat(m, p.keylight_index === null || p.index < p.keylight_index, "plain_markers.paint.order", "before Keylight", { paint: p.index, keylight: p.keylight_index }, "The markers' paint is not before Keylight");
    }
  } else {
    expectThat(m, l.enabled, "plain_markers.enabled", true, l.enabled, "The MARKERS layer is off");
    expectThat(m, l.blending_mode === "silhouette_alpha", "plain_markers.blending_mode", "silhouette_alpha", l.blending_mode, "The MARKERS layer is not in Silhouette Alpha");
  }
  expectThat(m, l.layer_index === 1, "plain_markers.index", 1, l.layer_index, "The MARKERS layer is not on top of the KEY comp");
  expectThat(m, l.frames === frames, "plain_markers.frames", frames, l.frames, "The hold-out sequence has a different number of frames than were written");
  expectThat(m, typeof l.start === "number" && Math.abs(l.start - start) < 1e-3, "plain_markers.start", start, l.start, "The MARKERS layer does not start where the insert's span does");
  return m;
}

/**
 * The plain markers: on every frame of the insert's span (the KEY comp rendered, Keylight still off), the pixels that
 * still match each marker's clean look, painted out with the screen round them (plainMarkerPaint), written as a PNG
 * sequence next to the project and laid over the plate just before Keylight (or, when the plate is not laid 1:1 in
 * the KEY comp, cut out of the key in Silhouette Alpha) in one guarded write.
 */
async function plainMarkerPass(p: {
  ctx: ToolContext;
  opId: string;
  label: string;
  args: AeScreenForegroundArgs;
  comp: FgInfo["comp"];
  name: string;
  parts: Parts;
  key: KeyColour;
  plain: PlainMarker[];
  span: FgInfo["insert"]["frames"];
  /** The frames the insert shows: more than `span` when its pins were read on the first 3000 only. */
  total: number;
  toFrameAt: (t: number, img: RgbaImage) => Mat3 | null;
  shutterAt?: (t: number, img: RgbaImage) => { open: Mat3; close: Mat3 } | null;
  framesDir: string;
  expect: ExpectGuard;
  readFor: () => ReturnType<typeof readFor>;
}): Promise<{ receipt: unknown; out: Record<string, unknown>; notes: string[] }> {
  const notes: string[] = [];
  // One path component on every platform: on Windows a backslash in the name (the insert layer's, or `name`) is a
  // separator too, so "A\B" nested the folder (the first frame's write then failed) and "..\..\..\Renders\x" put it,
  // and the PNGs deleted there, outside Chroma/MCP.
  const base = sanitizeCompName(p.name);
  const markersOut0 = p.plain.map((mk) => ({ u: r4(mk.u), v: r4(mk.v), r: r4(mk.r), seen: mk.seen }));
  let plates: string;
  try {
    plates = platesFolderFor(p.args.expect.project_path);
  } catch {
    notes.push(`${p.plain.length} plain (black-and-white) marker(s) were found on the screen, but the project is not saved, so their hold-out has no folder to go in: they stay in the key. Save the project and call again.`);
    return { receipt: null, out: { found: p.plain.length, markers: markersOut0, frames: 0 }, notes };
  }
  // A folder of its own for each call, made empty here; nothing in an earlier one is written over or deleted. Undo, a
  // checkpoint or a saved copy of the project from before a re-tune keeps the earlier MARKERS footage, which reads its
  // own frames (a re-tune used to delete them and write its own under the same names), and two screens' parts of the
  // same name no longer share a folder. The sequence is imported from its first file, so the folder holds only this
  // call's frames.
  const dir = newFolder(plates, `${base} markers`);
  const files: string[] = [];
  // This call's own frames come off again when nothing imported them (and its folder, when nothing else is in it).
  const dropOwn = () => {
    for (const f of files) fs.rmSync(f, { force: true });
    try {
      fs.rmdirSync(dir);
    } catch {
      // not empty, or gone: left as it is
    }
  };
  const budget = createRenderBudget({ maxRenders: 3000, maxSeconds: p.args.markers_max_seconds });
  let px = 0;
  let kept = 0;
  let sizeOff: string | null = null;
  let lr: { lut: ImportLut; measured: boolean; error?: string; leftover?: string } | null = null;
  try {
    await queued(p.ctx, `${p.label} markers`, p.opId, async () => {
      // What AE does to an imported PNG on this project: with colour management on, an untagged PNG is taken as sRGB and
      // converted into the working space, so the paint (the screen's colour from a render, in working-space values) came
      // back lighter than the screen beside it and kept faint marker-shaped patches in the key. It is written through the
      // measured inverse (a ramp imported, rendered and removed, once per project setting), as ae_occluder_matte does.
      lr = await measureImportLut({ ctx: p.ctx, opId: p.opId, toolName: TOOL, framesDir: p.framesDir, expect: p.expect, note: { opId: p.opId, toolName: TOOL, label: `${p.label} markers`, expect: p.expect }, key: [p.args.expect.project_path, p.comp.working_space, p.comp.bits_per_channel, p.comp.linearize_working_space, p.comp.linear_blending].join("|") });
      const inv = lr.lut.identity ? null : lr.lut.inverse;
      for (let i = 0; i < p.span.length; i++) {
        if (budget.exhausted()) break;
        const t = p.span[i].t;
        const img = await renderImage(p.ctx, `${p.opId}_mk`, p.parts.comps.key, t, 2000 + i, p.framesDir);
        budget.spend();
        if (img.width !== p.comp.width || img.height !== p.comp.height) {
          sizeOff = `the KEY comp renders at ${img.width}x${img.height}, not the comp's ${p.comp.width}x${p.comp.height}`;
          break;
        }
        const H = p.toFrameAt(t, img);
        const ho = H ? plainMarkerHoldout(img, H, p.plain, p.key, p.shutterAt ? p.shutterAt(t, img) : null) : null;
        const png = new PNG({ width: img.width, height: img.height });
        if (ho) {
          const paint = plainMarkerPaint(img, ho.alpha, p.key);
          if (inv) for (let o = 0; o < paint.length; o += 4) if (paint[o + 3]) for (let c = 0; c < 3; c++) paint[o + c] = inv[c][paint[o + c]];
          png.data.set(paint);
        }
        const file = path.join(dir, `${base}_markers_${String(i).padStart(5, "0")}.png`);
        files.push(file);
        fs.writeFileSync(file, encodePng(png));
        if (ho) {
          px += ho.px;
          kept += ho.kept;
        }
      }
    });
  } catch (err) {
    dropOwn();
    throw err;
  }
  const markersOut = markersOut0;
  if (sizeOff || files.length === 0) {
    dropOwn();
    notes.push(`${p.plain.length} plain (black-and-white) marker(s) were found on the screen, but their hold-out was not made: ${sizeOff ?? "no frame could be rendered within markers_max_seconds"}. They stay in the key.`);
    return { receipt: null, out: { found: p.plain.length, markers: markersOut, frames: 0 }, notes };
  }
  const start = p.span[0].t;
  // A curve per channel cannot undo a working space that mixes the channels, and an unmeasured one may not be the
  // identity: the markers are then cut out of the key (the cut uses only the alpha), not painted.
  const lut = lr as { lut: ImportLut; measured: boolean; error?: string; leftover?: string } | null;
  const cutWhy = !lut || !lut.measured ? `what AE does to an imported PNG on this project could not be measured (${lut?.error ?? "no probe"}), so a painted colour might come back changed` : lut.lut.mixing > 3 ? `AE's colour management on this project (working space ${p.comp.working_space ?? "?"}) mixes the channels of an imported PNG (up to ${lut.lut.mixing} levels), which a curve per channel cannot undo` : null;
  let res: unknown;
  try {
    res = await runGuardedWrite(p.ctx, {
      toolName: TOOL,
      label: `${p.label} markers`,
      expect: p.expect,
      compId: p.args.comp_id,
      read: (phase) => (phase === "before" ? null : p.readFor()),
      write: { host: "screenfgApply", args: { comp_id: p.args.comp_id, mode: "markers", name: p.name, parts: p.parts, plain_markers: { first_file: files[0], fps: p.comp.fps, start, pixel_aspect: p.comp.pixel_aspect, cut: cutWhy !== null } }, timeoutMs: SLOW_TIMEOUT_MS },
      check: (_b, after, written) => plainMarkerMismatches(after as FgRead, files.length, start, (written as { mode?: string })?.mode === "paint" ? "paint" : "cut"),
    });
  } catch (err) {
    // Never sent to AE: nothing imported the frames. Sent and failed, they may be in the project: they stay.
    if ((err as { outcome?: string }).outcome === "not_applied") dropOwn();
    throw err;
  }
  const mode = ((res as { result?: { mode?: string } }).result?.mode ?? (res as { mode?: string }).mode) === "paint" ? "paint" : "cut";
  notes.push(
    mode === "paint"
      ? `${p.plain.length} plain (black-and-white) marker(s) on the screen: Change To Color cannot reach them (black hair is the same colour), so on each of ${files.length} frames the pixels that still match each one's clean look are painted out with the screen round them (a glare's haze included) and laid over the plate just before Keylight ('${p.name} MARKERS paint', Calculations, reading the '${p.name} MARKERS' layer, which is off); where something stands in front of one, it stays (${kept} px over the shot).`
      : `${p.plain.length} plain (black-and-white) marker(s) on the screen: Change To Color cannot reach them (black hair is the same colour), so on each of ${files.length} frames the pixels that still match each one's clean look are cut out of the key ('${p.name} MARKERS', Silhouette Alpha on top of the KEY comp: ${cutWhy ?? "the plate is not laid 1:1 in it, so it cannot be painted"}); where something stands in front of one, it stays (${kept} px over the shot).`
  );
  if (lut?.measured && !lut.lut.identity && !cutWhy) notes.push(`AE converts imported PNGs on this project (working space ${p.comp.working_space ?? "?"}): the markers' paint was written through the measured inverse (largest miss ${lut.lut.maxError} level(s)), so it comes back as the screen's colour.`);
  if (lut?.leftover) notes.push(lut.leftover);
  if (files.length < p.span.length) notes.push(`The markers' hold-out covers ${files.length} of the insert's ${p.total} frames (markers_max_seconds): after that the markers stay in the key. Raise it and call again.`);
  else if (files.length < p.total) notes.push(`The markers' hold-out covers the first ${files.length} of the insert's ${p.total} frames, all its pins were read on: after that the markers stay in the key. Write a long insert in ranges (ae_screen_replace \`range\`) and call once per insert layer.`);
  return {
    receipt: (res as { receipt?: unknown }).receipt ?? null,
    out: { found: p.plain.length, markers: markersOut, mode, frames: files.length, of: p.total, held_out_px_mean: Math.round(px / files.length), kept_for_subject_px: kept, folder: dir, import_colour: lut ? { measured: lut.measured, round_trip_unchanged: lut.lut.identity, largest_miss_levels: lut.lut.maxError, channel_mixing_levels: lut.lut.mixing, ...(lut.error ? { error: lut.error } : {}) } : null },
    notes,
  };
}

export function setMismatches(read: FgRead, plan: SetPlan): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  const key = read.inner.key;
  if (plan.plain_markers === null) expectThat(m, !read.inner.markers, "plain_markers.removed", "absent", read.inner.markers?.name ?? null, "An earlier MARKERS layer is still in the KEY comp");
  const kl = plan.keylight;
  if (kl) {
    const e = key?.effects.filter((x) => x.match === "Keylight 906").pop();
    if (kl.enabled !== undefined) expectThat(m, e?.enabled === kl.enabled, "keylight.enabled", kl.enabled, e?.enabled, "Keylight's on/off did not stick");
    if (kl.colour) expectThat(m, nearColour(paramOf(key, "Keylight 906", "Keylight 906-0004"), kl.colour), "keylight.colour", kl.colour, paramOf(key, "Keylight 906", "Keylight 906-0004"), "Keylight's Screen Colour did not stick");
    if (kl.clip_black !== undefined) expectThat(m, near(paramOf(key, "Keylight 906", "Keylight 906-0012"), kl.clip_black, 0.01), "keylight.clip_black", kl.clip_black, paramOf(key, "Keylight 906", "Keylight 906-0012"), "Clip Black did not stick");
    if (kl.clip_white !== undefined) expectThat(m, near(paramOf(key, "Keylight 906", "Keylight 906-0013"), kl.clip_white, 0.01), "keylight.clip_white", kl.clip_white, paramOf(key, "Keylight 906", "Keylight 906-0013"), "Clip White did not stick");
    if (kl.despot_white !== undefined) expectThat(m, near(paramOf(key, "Keylight 906", "Keylight 906-0018"), kl.despot_white, 0.01), "keylight.despot_white", kl.despot_white, paramOf(key, "Keylight 906", "Keylight 906-0018"), "Screen Despot White did not stick");
  }
  const w = plan.wrap;
  if (w) {
    for (const k of ["wrap_in", "wrap_out"] as const) {
      const l = read.layers[k];
      if (w.opacity !== undefined) expectThat(m, near(l?.opacity, w.opacity, 0.01), `${k}.opacity`, w.opacity, l?.opacity, `${k}'s opacity did not stick`);
      if (w.light_radius !== undefined) expectThat(m, near(paramOf(l, "ADBE Box Blur2", "ADBE Box Blur2-0001"), w.light_radius, 0.01), `${k}.light_radius`, w.light_radius, paramOf(l, "ADBE Box Blur2", "ADBE Box Blur2-0001"), `${k}'s blur did not stick`);
    }
    if (w.colour) expectThat(m, nearColour(paramOf(read.layers.wrap_out, "ADBE Fill", "ADBE Fill-0002"), w.colour), "wrap_out.colour", w.colour, paramOf(read.layers.wrap_out, "ADBE Fill", "ADBE Fill-0002"), "wrap OUT's Fill colour did not stick");
    if (w.map_radius !== undefined) {
      const blur = read.inner.wrap.find((l) => l?.effects.some((e) => e.match === "ADBE Invert")) ?? null;
      expectThat(m, near(paramOf(blur, "ADBE Box Blur2", "ADBE Box Blur2-0001"), w.map_radius, 0.01), "wrap_comp.map_radius", w.map_radius, paramOf(blur, "ADBE Box Blur2", "ADBE Box Blur2-0001"), "The WRAP map's blur did not stick");
    }
  }
  if (plan.grow_px !== undefined) {
    expectThat(m, near(paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0002"), plan.grow_px), "area.grow_px", plan.grow_px, paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0002"), "The AREA's Minimax radius did not stick");
    expectThat(m, paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0003") === MINIMAX_ALPHA, "area.channel", MINIMAX_ALPHA, paramOf(read.inner.area, "ADBE Minimax", "ADBE Minimax-0003"), "The AREA's Minimax does not grow the alpha (Channel)");
  }
  if (plan.markers) {
    // Just before Keylight, after the plate's own effects: its colours were measured on the plate as rendered with them.
    const fx = (key?.effects ?? []).map((e) => e.match);
    const iC = fx.lastIndexOf("ADBE Change To Color");
    const iK = fx.lastIndexOf("Keylight 906");
    expectThat(m, iC >= 0 && iK >= 0 && iC === iK - 1, "markers.order", "Change To Color just before Keylight", fx, "Change To Color is missing, or not just before Keylight, in the KEY comp");
    expectThat(m, nearColour(paramOf(key, "ADBE Change To Color", "ADBE Change To Color-0001"), plan.markers.from), "markers.from", plan.markers.from, paramOf(key, "ADBE Change To Color", "ADBE Change To Color-0001"), "Change To Color's From did not stick");
    expectThat(m, nearColour(paramOf(key, "ADBE Change To Color", "ADBE Change To Color-0002"), plan.markers.to), "markers.to", plan.markers.to, paramOf(key, "ADBE Change To Color", "ADBE Change To Color-0002"), "Change To Color's To did not stick");
  } else if (plan.markers === null) {
    expectThat(m, !(key?.effects ?? []).some((e) => e.match === "ADBE Change To Color"), "markers.removed", "no Change To Color", "present", "Change To Color is still in the KEY comp");
  }
  if (plan.insert_mb) {
    const ins = read.layers.insert;
    expectThat(m, near(paramOf(ins, "CC Force Motion Blur", "CC Force Motion Blur-0005"), plan.insert_mb.phase, 0.01), "insert.force_mb.phase", plan.insert_mb.phase, paramOf(ins, "CC Force Motion Blur", "CC Force Motion Blur-0005"), "The insert's CC Force Motion Blur phase did not stick");
    expectThat(m, near(paramOf(ins, "CC Force Motion Blur", "CC Force Motion Blur-0003"), plan.insert_mb.angle, 0.01), "insert.force_mb.angle", plan.insert_mb.angle, paramOf(ins, "CC Force Motion Blur", "CC Force Motion Blur-0003"), "The insert's CC Force Motion Blur angle did not stick");
  }
  return m;
}

// ---------- the tool ----------

/**
 * Whether the parts found by name are this insert's as it is now. The AREA's layer and the two wrap layers are copies
 * of the insert made at the build, and a re-tune only sets their parameters. `owner`: another layer here is the insert
 * they were copied from (a second insert of the same name, as every `range` write of ae_screen_replace makes). `stale`:
 * what changed on this insert since (its source, its span, its pin or Position: a track fixed and applied again).
 */
export function partsDrift(info: Pick<FgInfo, "comp" | "insert" | "existing">): { owner: { index: number; id: number; name: string } | null; stale: string[] } {
  const copies = info.existing.copies ?? [];
  const stale: string[] = [];
  const src = info.insert.source_id;
  if (src !== undefined && src !== null && copies.some((c) => c.source_id !== null && c.source_id !== src)) stale.push("they were copied from another source than it shows now");
  const tol = 0.5 / (info.comp.fps > 0 ? info.comp.fps : 25);
  const off = copies.find((c) => Math.abs(c.in_point - info.insert.in_point) > tol || Math.abs(c.out_point - info.insert.out_point) > tol);
  if (off) stale.push(`it runs ${r2(info.insert.in_point)}-${r2(info.insert.out_point)} s, its copies ${r2(off.in_point)}-${r2(off.out_point)} s`);
  const moved = Math.max(0, ...copies.map((c) => c.pin_px ?? 0));
  if (moved > 0.5) stale.push(`its pin corners or Position moved by up to ${r2(moved)} px`);
  return { owner: info.existing.owner ?? null, stale };
}

function partsFromExisting(ex: FgInfo["existing"], insert: { index: number; id: number }): Parts | null {
  const l = ex.layers;
  const c = ex.comps;
  if (!l.key || !l.area || !l.wrap || !l.wrap_in || !l.wrap_out || !c.key || !c.area || !c.wrap) return null;
  return {
    comps: { key: c.key.id, area: c.area.id, wrap: c.wrap.id },
    layers: {
      wrap_in: { index: l.wrap_in.index, id: l.wrap_in.id },
      wrap_out: { index: l.wrap_out.index, id: l.wrap_out.id },
      wrap: { index: l.wrap.index, id: l.wrap.id },
      key: { index: l.key.index, id: l.key.id },
      area: { index: l.area.index, id: l.area.id },
      insert,
    },
  };
}

function readFor(args: { comp_id: number }, parts: Parts, name?: string) {
  return {
    host: "screenfgRead",
    args: {
      comp_id: args.comp_id,
      ...(name !== undefined ? { name } : {}),
      layer_ids: Object.fromEntries(Object.entries(parts.layers).map(([k, v]) => [k, v.id])),
      comps: parts.comps,
    },
    timeoutMs: SLOW_TIMEOUT_MS,
  };
}

async function screenForeground(ctx: ToolContext, args: AeScreenForegroundArgs): Promise<Record<string, unknown>> {
  const opId = ctx.bridge.newOpId();
  const framesDir = defaultFramesDir();
  const label = `${TOOL}(${args.comp_id})`;
  const notes: string[] = [];
  const expect: ExpectGuard = { project_path: args.expect.project_path, comp_id: args.expect.comp_id ?? args.comp_id };

  // ----- read and validate (nothing written) -----
  const info = await queued(ctx, label, opId, async () => {
    ctx.quarantine.assertClear();
    await verifyTargetGuard(ctx, expect, `${opId}_pre`);
    return readHost<FgInfo>(ctx, opId, "info", "screenfgInfo", { comp_id: args.comp_id, insert: args.insert, ...(args.plate ? { plate: args.plate } : {}), ...(args.name ? { name: args.name } : {}) });
  });
  const name = info.name;
  const ex = info.existing;
  const many = [...Object.entries(ex.layers), ...Object.entries(ex.comps)].filter(([, v]) => v && (v as { many?: boolean }).many).map(([k]) => k);
  if (many.length) throw new PlanarError("refused", `More than one layer or comp carries the name of a part (${many.join(", ")}) for "${name}": rename the extras, or pass another name.`);
  const insertRef = { index: info.insert.index, id: info.insert.id };
  const existing = partsFromExisting(ex, insertRef);
  const anyExisting = Object.values(ex.layers).some(Boolean) || Object.values(ex.comps).some(Boolean);
  // The parts found by name are this insert's as it is now, or nothing is written: a second insert of the same name took
  // the first one's parts (and switched its key off), and after a track fix a re-tune kept keying the old quad.
  const drift = partsDrift(info);
  if (drift.owner && (args.remove || existing)) {
    throw new PlanarError("refused", `The parts named "${name}" were built for another insert layer here ("${drift.owner.name}", layer ${drift.owner.index}, id ${drift.owner.id}): ${args.remove ? "removed" : "re-tuned"} from this one they would take that insert's foreground. Pass that layer as \`insert\` to re-tune or remove them, or another \`name\` ("${name} 2") to build this insert's own.`);
  }
  if (existing && !args.remove && drift.stale.length) {
    throw new PlanarError("refused", `The AREA and the wrap layers of "${name}" are copies of the insert as it was when they were built, and it has changed since (${drift.stale.join("; ")}): re-tuned, they would key and wrap the old quad. Call with remove: true, then again, to build them on the insert as it is now.`);
  }

  if (args.remove) {
    if (!anyExisting) return { ok: true, applied: false, no_op: true, name, message: `No parts of ae_screen_foreground named "${name}" are in the project.` };
    const removeParts = {
      comps: { key: ex.comps.key?.id ?? null, area: ex.comps.area?.id ?? null, wrap: ex.comps.wrap?.id ?? null },
      layers: Object.fromEntries(Object.entries(ex.layers).filter(([, v]) => v).map(([k, v]) => [k, { index: v!.index, id: v!.id }])),
    };
    const res = await runGuardedWrite(ctx, { toolName: TOOL, label: `${label} remove`, expect, compId: args.comp_id, write: { host: "screenfgApply", args: { comp_id: args.comp_id, mode: "remove", name, parts: removeParts } } });
    const w = res as unknown as { removed?: unknown; kept?: Array<{ name: string; used_in: string[] }>; left?: string[]; no_op?: boolean; op_id: string; checkpoint: unknown; receipt: unknown };
    const kept = w.kept ?? [];
    const left = w.left ?? [];
    const removeNotes = ["The insert layer was left as it is, including any CC Force Motion Blur this tool added to it."];
    // A part comp another comp still uses stays: removing it would take that comp's layers with it.
    if (kept.length) removeNotes.push(`${kept.map((k) => `'${k.name}'`).join(", ")} stayed in the project: other comps still use ${kept.length > 1 ? "them" : "it"} (${[...new Set(kept.flatMap((k) => k.used_in))].join(", ")}), and removing a comp takes their layers with it. A new build here needs another \`name\`.`);
    if (left.length) removeNotes.push(`${left.map((n) => `'${n}'`).join(", ")} carr${left.length > 1 ? "y" : "ies"} a part's name but not this tool's mark, so ${left.length > 1 ? "they were" : "it was"} left alone (the user's own, or made before parts were marked: delete by hand if it is the latter). A new build here needs another \`name\`.`);
    return { ok: true, applied: w.no_op !== true, removed_parts: true, name, removed: w.removed ?? null, kept_comps: kept, ...(left.length ? { left_alone: left } : {}), notes: removeNotes, checkpoint: w.checkpoint, receipt: w.receipt };
  }

  if (!info.plate) throw new PlanarError("bad_args", "No plate layer was found below the insert (an enabled footage or comp layer): name it as `plate`.");
  if (info.plate.id === info.insert.id) throw new PlanarError("bad_args", "The insert and the plate are the same layer.");
  if (info.insert.locked) throw new PlanarError("refused", `The insert layer "${info.insert.name}" is locked; unlock it first.`);
  if (info.plate.locked) throw new PlanarError("refused", `The plate layer "${info.plate.name}" is locked; unlock it first.`);
  // KEY and AREA are precomps of copies of the plate and the insert: a copy loses a parent left in this comp, and a 3D
  // one is seen through the precomp's own camera, so the key would be pulled off the plate (and the pins' quads are 2D).
  for (const [what, l, part] of [["plate", info.plate, "KEY"], ["insert", info.insert, "AREA"]] as const) {
    if (l.parent) throw new PlanarError("refused", `The ${what} "${l.name}" has a parent ("${l.parent}"): its copy in the ${part} comp would lose it and sit off the ${what}. Unparent it first, or precompose it with its parent.`);
    if (l.three_d) throw new PlanarError("refused", `The ${what} "${l.name}" is a 3D layer: its copy in the ${part} comp would be seen through that comp's camera, not this comp's. Make it 2D, or precompose it, first.`);
  }
  if (!info.can_set_track_matte) throw new PlanarError("refused", `The key and the wrap need layer-based track mattes (After Effects 23 or later); this is AE ${info.ae_version}.`);
  if (!info.has_subtract) throw new PlanarError("refused", "This AE has no Subtract blending mode, which the wrap needs.");
  if (info.plate_has_keylight) throw new PlanarError("refused", `The plate "${info.plate.name}" already has Keylight on it: the key here is made on a copy of the plate as it was shot. Turn that Keylight off, or name the unkeyed plate.`);
  if (!existing && anyExisting) {
    // Only what carries this tool's mark is an earlier call's: remove: true leaves a comp or layer that only has a
    // part's name (the user's own "Phone KEY"), so the way out for those is another name.
    const found = [...Object.entries(ex.layers), ...Object.entries(ex.comps)].filter(([, v]) => v) as Array<[string, { marked?: boolean }]>;
    const ours = found.filter(([, v]) => v.marked).map(([k]) => k);
    const others = found.filter(([, v]) => !v.marked).map(([k]) => k);
    if (!ours.length) throw new PlanarError("refused", `A layer or comp here has the name of a part of "${name}" (${others.join(", ")}) but not this tool's mark: someone's own, or made before parts were marked. Pass another \`name\`; remove: true leaves it alone.`);
    throw new PlanarError("refused", `Some parts of an earlier ae_screen_foreground named "${name}" are here (${ours.join(", ")}) and some are missing: call it with remove: true, then again.${others.length ? ` (${others.join(", ")}: the name but not this tool's mark, which remove: true leaves alone; pass another \`name\` if it is in the way.)` : ""}`);
  }
  if (!existing && info.insert.opacity_keyed) throw new PlanarError("refused", "The insert's Opacity is keyframed; the wrap layers copy it and set their own opacity. Remove the keys or bake them into the insert comp first.");
  if (!info.insert.pin) notes.push("The insert has no CC Power Pin or Corner Pin: its alpha is used as the area as it is, and its speed could not be read.");
  // The pins are read on 3000 frames at most: a longer insert's speed, and its plain markers' hold-out, cover only those.
  const spanFrames = info.insert.frames_truncated ? Math.max(info.insert.frames.length, info.insert.span_frames ?? Math.ceil(Math.min(info.comp.duration, info.insert.out_point) * info.comp.fps - 1e-6) - Math.ceil(Math.max(0, info.insert.in_point) * info.comp.fps - 1e-6)) : info.insert.frames.length;
  if (info.insert.frames_truncated) notes.push(`The insert runs ${spanFrames} frames; its pins are read on the first ${info.insert.frames.length} only, so its speed, and any plain markers' hold-out, cover those. Write a long insert in ranges (ae_screen_replace \`range\`) and call once per insert layer.`);

  const comp = info.comp;
  const par = parOf(comp.pixel_aspect);
  const scale = comp.height / 1080;
  const lightRadius = args.light_radius_px ?? Math.max(2, Math.round(8 * scale));
  const radii = args.wrap_radius_px !== undefined ? [args.wrap_radius_px] : [...new Set([2, 3, 4, 6].map((r) => Math.max(1, Math.round(r * scale))))];
  // A still insert under motion blur starts a frame before the comp (ae_screen_replace): measure from 0.
  const times = planTimes(args.times, { start: Math.max(0, info.insert.in_point), end: Math.min(comp.duration, info.insert.out_point) }, comp.fps, args.max_samples);
  if (times.length === 0) throw new PlanarError("bad_args", `None of the times falls inside the insert layer's span (${r2(info.insert.in_point)}-${r2(info.insert.out_point)} s).`);
  const srcPar = info.insert.source_pixel_aspect > 0 ? info.insert.source_pixel_aspect : 1;
  // The pin's corners in comp px on a frame: carried by the layer's Position, Anchor Point, Scale and Rotation.
  const quadAt = (fr: PinFrame): Vec2[] => pinQuad(fr, info.insert, srcPar, par);
  const speed = cornerSpeed(
    info.insert.frames.map((f) => ({ time: f.t, corners: quadAt(f) })),
    par
  );
  const mb = planInsertMb(args.insert_motion_blur, info, speed);
  // The AREA is the insert's alpha with its motion blur taken off, grown: it must reach as far as the blur spreads
  // the insert (half the blur's length at the fastest frame), or past its edge the plate's old screen shows through
  // the blurred insert (HCW's green cloud, whipped at 46 px a frame: 11.5 px at a 180 degree shutter).
  const shutter = comp.shutter_angle && comp.shutter_angle > 0 ? comp.shutter_angle : 180;
  const blurHalf = speed.max > 0 ? (speed.max * shutter) / 360 / 2 : 0;
  const grow = args.grow_px ?? Math.max(2, Math.round(6 * scale), Math.ceil(blurHalf + 2 * scale));
  if (mb.note) notes.push(mb.note);
  const budget = createRenderBudget({ maxRenders: args.max_renders, maxSeconds: args.max_seconds });
  fs.mkdirSync(framesDir, { recursive: true });
  const receipts: unknown[] = [];
  let checkpoint: unknown = null;

  // ----- write 1: build, or reset what an earlier call made -----
  let parts: Parts;
  let mode: "built" | "retuned";
  if (existing) {
    parts = existing;
    mode = "retuned";
    // An earlier call's marker key (Change To Color) comes off too: left on, it would recolour the plate the
    // key colour is measured on (a wrong one turned a hand green on HCW's green cloud and skewed the clips).
    // An earlier plain markers' hold-out comes off as well: it would cut holes in the plate measured here.
    const plan: SetPlan = { keylight: { enabled: false, clip_black: 0, clip_white: 100 }, wrap: { opacity: 0, map_radius: radii[0], light_radius: lightRadius }, grow_px: grow, insert_mb: mb.set, markers: null, plain_markers: null };
    const res = await runGuardedWrite(ctx, {
      toolName: TOOL,
      label: `${label} reset`,
      expect,
      compId: args.comp_id,
      read: (phase) => (phase === "before" ? null : readFor(args, parts)),
      write: { host: "screenfgApply", args: { comp_id: args.comp_id, mode: "set", name, parts, ...plan }, timeoutMs: SLOW_TIMEOUT_MS },
      check: (_b, after) => setMismatches(after as FgRead, plan),
    });
    receipts.push((res as { receipt?: unknown }).receipt);
    checkpoint = (res as { checkpoint?: unknown }).checkpoint ?? null;
  } else {
    mode = "built";
    const res = await runGuardedWrite<Record<string, unknown>>(ctx, {
      toolName: TOOL,
      label: `${label} build`,
      expect,
      compId: args.comp_id,
      read: (phase, written) => {
        if (phase === "before") return null;
        const w = written as unknown as { comps?: Record<string, { id: number }>; layers?: Parts["layers"] };
        if (!w?.comps || !w.layers) return null;
        return readFor(args, { comps: { key: w.comps.key.id, area: w.comps.area.id, wrap: w.comps.wrap.id }, layers: w.layers });
      },
      write: {
        host: "screenfgApply",
        args: {
          comp_id: args.comp_id,
          mode: "build",
          name,
          insert: insertRef,
          plate: { index: info.plate.index, id: info.plate.id },
          grow_px: grow,
          map_radius: radii[0],
          light_radius: lightRadius,
          ...(mb.set ? { insert_mb: mb.set } : {}),
        },
        timeoutMs: SLOW_TIMEOUT_MS,
      },
      check: (_b, after, written) => {
        const w = written as unknown as { comps: Record<string, { id: number }>; layers: Parts["layers"] };
        const p: Parts = { comps: { key: w.comps.key.id, area: w.comps.area.id, wrap: w.comps.wrap.id }, layers: w.layers };
        return [...structureMismatches(after as FgRead, p, grow), ...(mb.set ? setMismatches(after as FgRead, { insert_mb: mb.set }) : [])];
      },
    });
    const w = res as unknown as { comps: Record<string, { id: number }>; layers: Parts["layers"]; receipt: unknown; checkpoint: unknown };
    parts = { comps: { key: w.comps.key.id, area: w.comps.area.id, wrap: w.comps.wrap.id }, layers: w.layers };
    receipts.push(w.receipt);
    checkpoint = w.checkpoint ?? null;
  }

  // From here the project holds the parts: nothing below throws; failures come back as a result with what is there.
  const partsOut = { comps: parts.comps, layers: parts.layers };
  // The layer the KEY comp's copy was made from (a re-tune keys the copy made then): a wrong guess shows.
  const plateOut = mode === "built" ? { index: info.plate.index, id: info.plate.id, name: info.plate.name } : undefined;
  const plateSaid = plateOut ? `the plate ("${plateOut.name}", layer ${plateOut.index})` : "the KEY comp's plate";
  const stopped = (error: string, message: string, extra: Record<string, unknown> = {}) => ({
    ok: false,
    applied: true,
    error,
    message,
    name,
    mode,
    ...(plateOut ? { plate: plateOut } : {}),
    parts: partsOut,
    ...extra,
    notes,
    checkpoint,
    receipts,
    how_to_remove: `Call ${TOOL} with remove: true (same insert), or undo.`,
  });

  try {
    // ----- render 1: the plate (Keylight still off) and the area -----
    // What comes after measuring: Keylight's matte on each measured frame, then the check (the KEY comp and the comp on
    // up to 4 of them). Measuring stops while those still fit in max_renders, and in max_seconds at the pace of its own
    // renders: spent first-come, 20 times took all 60 renders and the call came back with no check and no sheet, and a
    // small max_renders stopped it after Keylight was on, with nothing to say why.
    const budgetSaid = `max_renders ${args.max_renders}, max_seconds ${args.max_seconds}`;
    const laterRenders = (m: number) => m + 2 * Math.min(4, m);
    let fit = 1;
    while (fit < times.length && 2 * (fit + 1) + laterRenders(fit + 1) <= args.max_renders) fit++;
    const measureTimes = fit >= times.length ? times : Array.from({ length: fit }, (_, k) => times[Math.floor(((k + 0.5) * times.length) / fit)]);
    if (measureTimes.length < times.length) {
      notes.push(`Measured on ${measureTimes.length} of the ${times.length} frames, spread over them: max_renders ${args.max_renders} leaves room for Keylight's matte and the check on no more (a measured frame takes 3 renders, each of up to 4 checked frames 2 more). Raise max_renders to measure on all.`);
    }
    const frames: Array<{ time: number; plate: RgbaImage; inside: Uint8Array }> = [];
    const skipped: string[] = [];
    await queued(ctx, `${label} measure`, opId, async () => {
      let idx = 0;
      const loopStart = Date.now();
      let loopRenders = 0;
      for (const t of measureTimes) {
        if (budget.exhausted()) break;
        if (frames.length > 0) {
          const need = 2 + laterRenders(frames.length + 1);
          const pace = loopRenders ? (Date.now() - loopStart) / 1000 / loopRenders : 0;
          if (budget.used.renders + need > args.max_renders || budget.used.seconds + pace * need > args.max_seconds) {
            notes.push(`Measuring stopped after ${frames.length} frame(s) so that Keylight's matte and the check still fit in the render budget (${budgetSaid}; ${budget.used.renders} renders in ${budget.used.seconds} s so far).`);
            break;
          }
        }
        try {
          const plate = await renderImage(ctx, `${opId}_plate`, parts.comps.key, t, idx++, framesDir);
          budget.spend();
          loopRenders++;
          const area = await renderImage(ctx, `${opId}_area`, parts.comps.area, t, idx++, framesDir);
          budget.spend();
          loopRenders++;
          let mask = maskFromAlpha(area, 128);
          if (area.width !== plate.width || area.height !== plate.height) mask = resizeMask(mask, area.width, area.height, plate.width, plate.height);
          const box = maskBox(mask, plate.width, plate.height, 0);
          if (!box) {
            skipped.push(`${r2(t)} s: the insert is not on screen`);
            continue;
          }
          const s = plate.height / comp.height;
          // A quad insert is measured well inside its edge (the bezel round it is no business of the key's); one
          // masked to the screen's own outline is measured up to its mask's edge: the fingers that hold the screen
          // and what borders it in the mask's margin are what the key must keep (HCW's green cloud: the inset left
          // no foreground at all to measure, and Clip White stayed at its default).
          const inset = info.insert.shape_mask ? 2 : Math.round(grow * s + 0.04 * Math.min(box.w, box.h) + 2);
          frames.push({ time: t, plate, inside: erode(mask, plate.width, plate.height, inset) });
        } catch (err) {
          if (isAeBlocked(err)) throw err;
          skipped.push(`${r2(t)} s: ${errMessage(err)}`);
        }
      }
    });
    if (frames.length === 0) return stopped("no_frames", `No measuring frame could be rendered (${skipped.slice(0, 3).join("; ") || "render budget"}).`, { skipped });

    // ----- the key colour -----
    let key: KeyColour | null;
    if (args.screen_colour) {
      const c = args.screen_colour as [number, number, number];
      const dom: 1 | 2 = c[2] > c[1] ? 2 : 1;
      key = { rgb: c, dom, excess: dom === 1 ? c[1] - Math.max(c[0], c[2]) : c[2] - Math.max(c[0], c[1]), pixels: 0, coverage: 1 };
      if (!(key.excess > 0.05)) return stopped("bad_args", `screen_colour ${JSON.stringify(c)} is not a green or blue key colour.`);
    } else {
      key = screenColourInside(frames.map((f) => ({ img: f.plate, inside: f.inside })));
      if (!key) {
        return stopped(
          "not_a_key_screen",
          `Inside the insert's area ${plateSaid} is not mostly one green or blue key colour (under 25% of it, or too little saturation): there is nothing to key. Remove these parts with remove: true. If that layer is not the plate, call again with \`plate\`; a screen showing a picture needs a roto or a difference matte of what crosses it instead.`
        );
      }
    }

    // ----- tracking markers on the screen: their colour changed to the key's before Keylight -----
    let markers: Markers | null = null;
    if (typeof args.markers === "object" && "colour" in args.markers) {
      const c = args.markers.colour;
      markers = { rgb: [c[0], c[1], c[2]], hue: hueSat(c[0], c[1], c[2]).hue, spread_deg: args.markers.hue_tolerance_deg, blobs: 0, px: 0 };
    } else if (args.markers === "auto") {
      markers = findMarkers(frames.map((f) => ({ img: f.plate, inside: f.inside })), key);
    }
    // Change To Color's Hue tolerance covers about +-tolerance x 180 degrees (measured on AE 27.0).
    const markerPlan = markers ? { from: markers.rgb, to: key.rgb, hue_tolerance: r3(Math.min(0.25, Math.max(0.04, (markers.spread_deg + 8) / 180))), softness: 0.3 } : null;
    if (markers) {
      notes.push(
        `Tracking markers on the screen${markers.blobs ? ` (${markers.blobs} blob(s) over the measured frames)` : ""}: their colour (hue ${r2(markers.hue)} degrees, within ${r2(markers.spread_deg)}) is changed to the key colour before Keylight, so they key out with the screen. Anything in front of the screen in that colour keys out too: pass markers "off", or their colour with a narrower hue_tolerance_deg.`
      );
    }

    // ----- plain (black-and-white) markers: found by shape, cut out of the key on every frame -----
    // The insert's pin quad at a time, in a render's pixels.
    const pinFrames = info.insert.frames;
    const quadOf = (fr: PinFrame, s: number): Vec2[] => quadAt(fr).map((q) => [q[0] * s, q[1] * s] as Vec2);
    const nearestPin = (t: number): number => {
      let bi = 0;
      for (let k = 1; k < pinFrames.length; k++) if (Math.abs(pinFrames[k].t - t) < Math.abs(pinFrames[bi].t - t)) bi = k;
      return Math.abs(pinFrames[bi].t - t) > 0.6 / (comp.fps > 0 ? comp.fps : 25) || pinFrames[bi].c.length !== 4 ? -1 : bi;
    };
    const toFrameAt = (t: number, img: RgbaImage): Mat3 | null => {
      if (!pinFrames.length) return null;
      const bi = nearestPin(t);
      return bi < 0 ? null : unitToQuad(quadOf(pinFrames[bi], img.width / comp.width));
    };
    // The pins as the shutter opens and closes round a frame (the comp's angle, 180 degrees by default: a quarter frame
    // either way, between it and its neighbours): a fast frame's markers are smeared along that path.
    const shutterAt = (t: number, img: RgbaImage): { open: Mat3; close: Mat3 } | null => {
      const bi = nearestPin(t);
      if (bi < 0) return null;
      const s = img.width / comp.width;
      const at = quadOf(pinFrames[bi], s);
      const side = (k: number): Vec2[] => (k >= 0 && k < pinFrames.length && pinFrames[k].c.length === 4 ? quadOf(pinFrames[k], s) : at);
      const lerpQ = (a: Vec2[], b: Vec2[], f: number) => a.map((p, i) => [p[0] + (b[i][0] - p[0]) * f, p[1] + (b[i][1] - p[1]) * f] as Vec2);
      const half = (info.comp.shutter_angle && info.comp.shutter_angle > 0 ? info.comp.shutter_angle : 180) / 360 / 2;
      const open = unitToQuad(lerpQ(at, side(bi - 1), half));
      const close = unitToQuad(lerpQ(at, side(bi + 1), half));
      return open && close ? { open, close } : null;
    };
    let plain: PlainMarker[] = [];
    let plainOut: Record<string, unknown> | null = null;
    const plainDisks = new Map<number, Uint8Array>();
    if (args.markers === "auto" && !markers) {
      const sampled = frames.flatMap((f) => {
        const H = toFrameAt(f.time, f.plate);
        return H ? [{ img: f.plate, inside: f.inside, toFrame: H }] : [];
      });
      plain = findPlainMarkers(sampled, key);
    } else if (typeof args.markers === "object" && "at" in args.markers) {
      // Given by place: carried into the screen's unit square by the pins at their frame.
      const given = args.markers;
      const sampled = frames.flatMap((f) => {
        const H = toFrameAt(f.time, f.plate);
        return H ? [{ img: f.plate, inside: f.inside, toFrame: H }] : [];
      });
      const t0 = given.time ?? (pinFrames.length ? pinFrames[0].t : 0);
      const at = sampled[0] ? toFrameAt(t0, sampled[0].img) : null;
      const s0 = sampled[0] ? sampled[0].img.width / comp.width : 1;
      const back = at ? invertH(at) : null;
      if (back) {
        const places = given.at.flatMap((p) => {
          const q = applyH(back, [p[0] * s0, p[1] * s0]);
          const e = applyH(back, [p[0] * s0, (p[1] + given.radius_px) * s0]);
          return q && e ? [{ u: q[0], v: q[1], r: Math.max(0.005, Math.hypot(e[0] - q[0], e[1] - q[1])) }] : [];
        });
        plain = findPlainMarkers(sampled, key, places);
        if (plain.length < given.at.length) {
          notes.push(`${given.at.length - plain.length} of the ${given.at.length} marker(s) given by place were left out: each one's print runs on past where a marker reaches, even followed out to ${PLAIN_GIVEN_GROW} times radius_px (${given.radius_px} px), so it was taken for something joined to it (the bezel, a glare), or the place is off the screen. They stay in the key: give radius_px as how far each reaches from its centre (a cross's arm tip, a square checker's corner), a little over.`);
        }
      } else notes.push(`The insert has no pins at ${r2(t0)} s: the markers given by place could not be put on the screen.`);
    }
    if (plain.length) {
      // The pass renders every frame of the span under its own limit (markers_max_seconds): its time is left out of
      // the measuring budget, which would otherwise run out before Keylight's matte is rendered.
      const plainStarted = Date.now();
      const run = await plainMarkerPass({ ctx, opId, label, args, comp, name, parts, key, plain, span: pinFrames, total: spanFrames, toFrameAt, shutterAt, framesDir, expect, readFor: () => readFor(args, parts, name) });
      budget.exclude(Date.now() - plainStarted);
      receipts.push(run.receipt);
      plainOut = run.out;
      notes.push(...run.notes);
      // The measured frames' markers count as neither screen nor subject when the clips are judged (their hold-out cuts them out of the raw matte).
      for (const f of frames) {
        const H = toFrameAt(f.time, f.plate);
        if (H) plainDisks.set(f.time, plainMarkerHoldout(f.plate, H, plain, key).alpha);
      }
    }

    // ----- write 2: Keylight on with the colour, clips open -----
    const clipsGiven = args.clip_black !== undefined && args.clip_white !== undefined;
    const plan2: SetPlan = {
      // A marker's light rim (neither its colour nor the key's) stays as a 1-2 px outline after both: Screen Despot
      // White takes such thin leftovers out (on the Painting board, 1.8% of a marker's crop opaque before, 0 after,
      // the hand unchanged).
      keylight: { enabled: true, colour: key.rgb, clip_black: clipsGiven ? args.clip_black : 0, clip_white: clipsGiven ? args.clip_white : 100, despot_white: markers ? Math.max(2, Math.round((3 * comp.height) / 1080)) : 0 },
      markers: markerPlan,
    };
    const res2 = await runGuardedWrite(ctx, {
      toolName: TOOL,
      label: `${label} key`,
      expect,
      compId: args.comp_id,
      read: (phase) => (phase === "before" ? null : readFor(args, parts)),
      write: { host: "screenfgApply", args: { comp_id: args.comp_id, mode: "set", parts, ...plan2 }, timeoutMs: SLOW_TIMEOUT_MS },
      check: (_b, after) => setMismatches(after as FgRead, plan2),
    });
    receipts.push((res2 as { receipt?: unknown }).receipt);

    // ----- render 2: Keylight's raw matte -----
    const raws: Float32Array[] = [];
    await queued(ctx, `${label} matte`, opId, async () => {
      let idx = 100;
      for (const f of frames) {
        if (budget.exhausted()) break;
        const img = await renderImage(ctx, `${opId}_raw`, parts.comps.key, f.time, idx++, framesDir);
        budget.spend();
        raws.push(img.width === f.plate.width && img.height === f.plate.height ? alphaOf(img) : new Float32Array(f.plate.width * f.plate.height));
      }
    });
    if (raws.length === 0) {
      return stopped("no_frames", `The render budget (${budgetSaid}) ran out before Keylight's matte could be rendered on any measuring frame, so the clips were not set (the parts and the key colour are in). Call again with a larger max_renders or max_seconds, or fewer times (max_samples).`, { budget: budget.used });
    }
    if (raws.length < frames.length) notes.push(`Keylight's matte was rendered on ${raws.length} of the ${frames.length} measured frames (the render budget: ${budgetSaid}): the clips and the wrap were fitted on those.`);
    const used = frames.slice(0, raws.length);
    const classes = used.map((f) => {
      const c = classify(f.plate, f.inside, key!, 3, markers);
      const disk = plainDisks.get(f.time);
      if (disk) {
        const near = dilate(disk.map((v) => (v ? 1 : 0)) as Uint8Array, f.plate.width, f.plate.height, 2);
        for (let i = 0; i < near.length; i++) {
          if (!near[i]) continue;
          c.screen[i] = 0;
          c.fg[i] = 0;
        }
      }
      return c;
    });
    const clipPlan: ClipPlan = clipsFrom(used.map((f, i) => ({ alpha: raws[i], screen: classes[i].screen, fg: classes[i].fg })));
    let clipBlack = args.clip_black ?? clipPlan.black;
    let clipWhite = args.clip_white ?? clipPlan.white ?? DEFAULT_CLIP_WHITE;
    if (args.clip_white === undefined && clipPlan.white === null) {
      notes.push(`Nothing crossed the screen on the measured frames (${clipPlan.fg_px} sure-foreground pixels), so Clip White is a default ${DEFAULT_CLIP_WHITE}. Give \`times\` where a hand or object covers part of the screen and call again.`);
    }
    if (clipWhite <= clipBlack + 5) {
      notes.push(`The screen and the subject are close in Keylight's matte (Clip Black ${clipBlack}, Clip White ${clipWhite}): the subject has colours near the screen's. Check the key on the sheet.`);
      clipWhite = Math.min(100, clipBlack + 20);
    }
    if (clipsGiven) {
      clipBlack = args.clip_black!;
      clipWhite = args.clip_white!;
    }
    const alphas = used.map((f, i) => (clipsGiven ? raws[i] : clipAlpha(raws[i], clipBlack, clipWhite)));

    // ----- the wrap, fitted on the plate inside the area (cropped to it) -----
    let wrapFit: WrapFit | null = null;
    let strength = 0;
    let mapRadius = radii[0];
    if (args.wrap === "off") strength = 0;
    else {
      const margin = 3 * Math.max(...radii) + 16;
      const cropped = used.flatMap((f, i) => {
        const b = maskBox(f.inside, f.plate.width, f.plate.height, margin);
        if (!b) return [];
        return [{ plate: cropImage(f.plate, b.x, b.y, b.w, b.h), alpha: cropMask(alphas[i], f.plate.width, b) as Float32Array, inside: cropMask(f.inside, f.plate.width, b) as Uint8Array }];
      });
      const s = used.length ? used[0].plate.height / comp.height : 1;
      wrapFit = fitWrap(cropped, key, radii.map((r) => Math.max(1, Math.round(r * s))));
      if (wrapFit) mapRadius = Math.max(1, Math.round(wrapFit.radius / s));
      if (typeof args.wrap === "number") strength = args.wrap;
      else if (!wrapFit) {
        strength = DEFAULT_WRAP;
        notes.push(`No edge of a subject was seen inside the screen on the measured frames, so the wrap strength is a default ${DEFAULT_WRAP}. Give \`times\` where something crosses the screen to fit it.`);
      } else if (wrapFit.strength < MIN_WRAP) {
        strength = 0;
        notes.push(`The subject's edge shows almost none of the old screen (fitted ${wrapFit.strength}, ${wrapFit.rim_screen_pct}% of the edge), so no wrap was added.`);
      } else {
        strength = wrapFit.strength;
        if (wrapFit.unclamped > 1.1) notes.push(`The edge holds more of the old screen than one wrap layer at 100% takes out (fitted ${wrapFit.unclamped} at the widest radius): some green may stay in the edge. Lower clip_white a little, or raise wrap_radius_px.`);
      }
    }
    // The strength is fitted on the plate's display values; with 1.0 gamma blending AE subtracts and adds the wrap
    // layers in linear light, which takes a different share of the old screen out (too little on a light edge, too
    // much on a dark one). Fitting in linear light needs a live check of how AE reads the WRAP luma matte there.
    if (comp.linear_blending === true && strength > 0) {
      notes.push(`The project blends colours at 1.0 gamma: the wrap's strength (${r2(strength)}) was fitted on the plate's display values, but AE subtracts the old screen and adds the new one in linear light, so the edge is not swapped as measured (old screen left on a light edge, too much taken from a dark one), and check.edge.swapped_pct does not show it reliably. Look at the sheet, and set \`wrap\` by hand if the edge is off.`);
    }

    // ----- write 3: the clips and the wrap -----
    const plan3: SetPlan = {
      keylight: clipsGiven ? undefined : { clip_black: clipBlack, clip_white: clipWhite },
      wrap: { opacity: r2(strength * 100), colour: key.rgb, map_radius: mapRadius, light_radius: lightRadius },
    };
    const res3 = await runGuardedWrite(ctx, {
      toolName: TOOL,
      label: `${label} tune`,
      expect,
      compId: args.comp_id,
      read: (phase) => (phase === "before" ? null : readFor(args, parts)),
      write: { host: "screenfgApply", args: { comp_id: args.comp_id, mode: "set", parts, ...plan3 }, timeoutMs: SLOW_TIMEOUT_MS },
      check: (_b, after) => setMismatches(after as FgRead, plan3),
    });
    receipts.push((res3 as { receipt?: unknown }).receipt);

    // ----- render 3: the finished key and the comp, on the frames with the most in front -----
    const order = used.map((_, i) => i).sort((a, b) => classes[b].fg.reduce((s, v) => s + v, 0) - classes[a].fg.reduce((s, v) => s + v, 0));
    const pick = order.slice(0, Math.min(4, order.length)).sort((a, b) => a - b);
    const finals: Array<{ i: number; keyed: RgbaImage; comp: RgbaImage }> = [];
    await queued(ctx, `${label} check`, opId, async () => {
      let idx = 200;
      for (const i of pick) {
        if (budget.exhausted()) break;
        try {
          const keyed = await renderImage(ctx, `${opId}_keyed`, parts.comps.key, used[i].time, idx++, framesDir);
          budget.spend();
          const out = await renderImage(ctx, `${opId}_comp`, args.comp_id, used[i].time, idx++, framesDir);
          budget.spend();
          finals.push({ i, keyed, comp: out });
        } catch (err) {
          if (isAeBlocked(err)) break;
          skipped.push(`check at ${r2(used[i].time)} s: ${errMessage(err)}`);
        }
      }
    });
    if (finals.length < pick.length && budget.exhausted()) {
      notes.push(
        finals.length
          ? `The render budget (${budgetSaid}) ran out during the check: ${finals.length} of ${pick.length} frames were checked.`
          : `The render budget (${budgetSaid}) ran out before the check: the key and the wrap are written, but no frame was rendered to check them${args.contact_sheet ? " and no sheet was made" : ""}. Call again with a larger max_renders or max_seconds, or fewer times.`
      );
    }
    const same = (a: RgbaImage, b: RgbaImage) => a.width === b.width && a.height === b.height;
    const qFrames = finals.filter((f) => same(f.keyed, used[f.i].plate));
    const quality = qFrames.length ? keyQuality(qFrames.map((f) => ({ plate: used[f.i].plate, keyed: f.keyed, screen: classes[f.i].screen, fg: classes[f.i].fg }))) : null;
    // The markers' own pixels (by colour on the plate) that the key still shows.
    let markersLeft: number | null = null;
    if (markers && qFrames.length) {
      let n = 0;
      let left = 0;
      for (const f of qFrames) {
        // The markers and a 2 px ring round them, where their light rim was.
        const mm = dilate(markerMask(used[f.i].plate, used[f.i].inside, markers), used[f.i].plate.width, used[f.i].plate.height, 2);
        for (let i = 0; i < mm.length; i++) {
          if (!mm[i]) continue;
          n++;
          if (f.keyed.data[i * 4 + 3] > 127) left++;
        }
      }
      markersLeft = n ? r2((left / n) * 100) : null;
      if (markersLeft !== null && markersLeft > 5) notes.push(`${markersLeft}% of the markers' pixels still show over the insert: give their colour with a wider hue_tolerance_deg.`);
    }
    const s = used[0].plate.height / comp.height;
    const rRender = Math.max(1, Math.round(mapRadius * s));
    const rim = finals
      .filter((f) => same(f.comp, used[f.i].plate) && same(f.keyed, used[f.i].plate))
      .map((f) => {
        const a = alphaOf(f.keyed);
        const sw = swapCheck(used[f.i].plate, f.comp, a, used[f.i].inside, key!, rRender);
        return { time: used[f.i].time, ...(sw ?? { plate_share_pct: null, swapped_pct: null, px: 0 }) };
      });
    if (quality && quality.fg_see_through_pct !== null && quality.fg_see_through_pct > 1) notes.push(`${quality.fg_see_through_pct}% of the subject is still see-through (matte under 0.98): lower clip_white.`);
    if (quality && quality.screen_left_p999 !== null && quality.screen_left_p999 > 0.08) notes.push(`Some of the old screen is left over the insert (99.9th percentile matte ${quality.screen_left_p999}): raise clip_black.`);
    if (finals.some((f) => !same(f.comp, used[f.i].plate))) notes.push("The comp renders at another resolution than the KEY comp, so the edge colour was not compared on the comp.");

    // ----- the sheet: crops round the subject's edge, plate above, comp below -----
    let sheetPath: string | undefined;
    if (args.contact_sheet && finals.length) {
      const before: SheetShot[] = [];
      const after: SheetShot[] = [];
      for (const f of finals) {
        const pl = used[f.i].plate;
        if (!same(f.comp, pl) || !same(f.keyed, pl)) continue;
        const box = edgeBox(alphaOf(f.keyed), used[f.i].inside, pl.width, pl.height, Math.round(Math.min(pl.width, pl.height) * 0.22));
        if (!box) continue;
        before.push({ label: "plate", time: used[f.i].time, image: cropImage(pl, box.x, box.y, box.size, box.size) });
        after.push({ label: "comp", time: used[f.i].time, image: cropImage(f.comp, box.x, box.y, box.size, box.size) });
      }
      const png = drawBeforeAfterSheet(before, after, args.max_size);
      if (png) {
        sheetPath = path.join(framesDir, `screenforeground_${opId}.png`);
        fs.writeFileSync(sheetPath, encodePng(png));
      } else notes.push("No frame showed a subject's edge inside the screen, so no sheet was made.");
    }
    if (skipped.length) notes.push(`Not measured: ${skipped.slice(0, 5).join("; ")}${skipped.length > 5 ? ` (+${skipped.length - 5})` : ""}.`);

    return {
      ok: true,
      applied: true,
      comp_id: args.comp_id,
      name,
      mode,
      ...(plateOut ? { plate: plateOut } : {}),
      parts: partsOut,
      key: {
        screen_colour: key.rgb.map(r4),
        screen_colour_8bit: key.rgb.map((v) => Math.round(v * 255)),
        screen: key.dom === 1 ? "green" : "blue",
        coverage: r3(key.coverage),
        clip_black: clipBlack,
        clip_white: clipWhite,
        measured: clipPlan,
        replace_method: "Source (the subject keeps the plate's colour where the clip made it solid)",
        plain_markers: plainOut,
        markers: markers ? { colour_8bit: markers.rgb.map((v) => Math.round(v * 255)), hue_deg: r2(markers.hue), spread_deg: r2(markers.spread_deg), blobs: markers.blobs, hue_tolerance: markerPlan?.hue_tolerance ?? null, left_pct: markersLeft } : null,
      },
      wrap: { strength: r4(strength), map_radius_px: mapRadius, light_radius_px: lightRadius, fit: wrapFit },
      insert_motion_blur: { set: mb.set, speed_px_per_frame: speed },
      check: { frames: finals.map((f) => r4(used[f.i].time)), quality, edge: rim, note: "quality is judged on pixels the plate says are surely screen or surely foreground. edge: plate_share_pct is how much of the old screen's colour the subject's edge holds over its middle (brightness aside), and swapped_pct how much of it the comp replaced with the insert's colour next to the edge (100 a full swap, under it some old screen left, over it too much)." },
      measured_on: used.map((f) => r4(f.time)),
      ...(sheetPath ? { sheet_path: sheetPath } : {}),
      budget: { ...budget.used, max_renders: args.max_renders, max_seconds: args.max_seconds },
      notes,
      checkpoint,
      receipts,
    };
  } catch (err) {
    return stopped(err instanceof PlanarError ? err.code : "failed", `Stopped after the parts were made: ${errMessage(err)}`);
  }
}

export const screenfgTools: ToolDefinition<any>[] = [
  {
    name: TOOL,
    description:
      "Keep what passes in front of a replaced green or blue screen (a hand, a finger, a pen) over the insert, after ae_screen_replace: the key, its edges, the screen's light on the subject and the insert's motion blur, measured on renders. " +
      "It builds, above the insert (above the reflections layer ae_screen_replace put on it, when it has one, so the glass's glare stays under the hand): '<name> KEY' (a precomp of a copy of the plate with Keylight, Replace Method Source so the subject keeps the plate's colour; no Key Cleaner or Advanced Spill Suppressor), matted by '<name> AREA' (the insert's alpha grown by grow_px, so the key acts only on the screen); " +
      "'<name> WRAP' (blur(1 - alpha) x alpha, the band just inside the subject's edge) as the luma matte of '<name> wrap OUT (old screen)' (the insert filled with the old screen colour, blurred, Subtract) and '<name> wrap IN (new screen)' (the insert blurred, Add). " +
      "Measured, in three guarded writes with renders between: the screen colour inside the insert's area; Keylight's Clip Black and Clip White from its raw matte on pixels the plate says are surely screen or surely foreground (so the old screen is gone and the subject is not see-through); how much the old screen bled into the subject's edge on the plate, which is the wrap's strength (the fingertip then carries the new screen's light, not a green rim). " +
      "insert_motion_blur auto adds CC Force Motion Blur to the insert, centred on the frame (phase -angle / 2), when the screen moves and the insert had none, and centres one that was not (its default phase 0 puts the blur ahead of the track). Calling again re-tunes the same parts; remove: true takes them out. The AREA and the wrap layers are copies of the insert as it is at the build: a re-tune after its track, span or source changed (a track fixed and applied again) is refused (remove: true, then again), and parts built for another insert layer of the same name (each ae_screen_replace `range` makes one) are neither re-tuned nor removed from this one (pass another `name`). " +
      "Returns the measurements, a check on renders (see-through %, old screen left, colour shift of the subject, the edge's colour before and after) and `sheet_path`: crops round the subject's edge, plate above, comp below. Look at it. " +
      "Refuses before writing on a locked insert or plate, a parented or 3D insert or plate (their copies in the KEY and AREA precomps would sit elsewhere), a plate that already has Keylight, AE before 23 (layer track mattes), a keyframed insert opacity, and parts of an earlier call that are half there. If the screen turns out not to be a key colour, the parts are already made: the result says so and how to remove them. " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeScreenForegroundSchema,
    handler: async (args: AeScreenForegroundArgs, ctx: ToolContext) => {
      try {
        return await screenForeground(ctx, args);
      } catch (err) {
        if (err instanceof PlanarError) return failure(err);
        throw err;
      }
    },
  },
];
