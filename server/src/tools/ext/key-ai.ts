/**
 * server/src/tools/ext/key-ai.ts
 *
 * ae_key: keys a green or blue screen plate with CorridorKey 2.0 (Corridor Digital's AI keyer), run on this machine, and
 * writes the keyed layer into the comp. It is not ae_key_greenscreen (After Effects' own Keylight, a few seconds, in the
 * project): CorridorKey is slower, takes the GPU, and handles hair, motion blur and a screen that is not even.
 *
 * - Input: when the plate's own frames can go straight in (an EXR / PNG / JPG sequence, no time remap or stretch, and,
 *   with a hint, a layer that sits in the comp unmoved), they are hard-linked into `jobs/<id>/input/`: an EXR sequence
 *   is keyed scene-linear and comes back as EXR. Otherwise the plate is rendered alone in comp space from a temporary
 *   copy of the comp (patchfit.ts compPlateRun, as ae_segment renders), PNG, and comes back as 16-bit PNG.
 * - Hints: CorridorKey can be told roughly where the subject is, on the first frame or on every frame: a layer's
 *   rendered alpha, an ae_segment SEG layer's matte on disk, or the plate's own masks.
 * - Run: the helper (segment/ck-run.ts) keys the frames as a background job, outside the queue lease, one job to a GPU
 *   (gpu-queue.ts). A call waits up to wait_s; a longer run is picked up by calling again with its job_id.
 * - Write: the call that sees the run done imports the sequences from `Chroma/MCP/<project> plates/<plate> key/`
 *   (cutout/ and matte/) and adds the layers above the plate in one guarded write with its receipt, then reads them
 *   back in a call of its own and checks the picture from the helper's own statistics.
 *
 * Installing CorridorKey is the person's: its licence is theirs to accept, in the panel. No tool installs it.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { z } from "zod";
import { BridgeError, SLOW_TIMEOUT_MS } from "../../host.js";
import { buildJsxCall } from "../../jsx.js";
import { buildReceipt, type ReceiptMismatch } from "../../receipts.js";
import { overallVerdict, withPicture, type PictureBlock, type PictureCheck } from "../../picture-verdict.js";
import { beginRootUse, moveRefusal } from "../../segment/activity.js";
import { CK_PANEL_STEPS, ckLayout } from "../../segment/ck-manifest.js";
import { startCkKey, ckRuntime, type CkEvent, type CkJob, type CkKeyOk, type CkKeyRequest, type CkKeyResult, type CkOutput } from "../../segment/ck-run.js";
import { gpuQueue } from "../../segment/gpu-queue.js";
import { HOLD_MAX_MS, SegmentJobs, type SegJob } from "../../segment/jobs.js";
import { jobDir, pruneJobs, segRoot } from "../../segment/paths.js";
import { AGENT_SAFETY_GUIDANCE, dataDirOf, ExpectSchema, LayerSelectorSchema, type ExpectGuard, type LayerSelector, type ToolContext, type ToolDefinition } from "../common.js";
import { beginInflight, endInflight } from "./session.js";
import { captureCompFrame } from "./frames.js";
import { compPlateRun, type CompHostInfo } from "./patchfit.js";
import { PlanarError, platesFolderFor } from "./planar.js";
import { queued } from "./track.js";
import { fileSafe, pngSize, SEG_FOLDER_NAME } from "./segment.js";
import { expectThat, runGuardedWrite } from "./write-runner.js";

const TOOL = "ae_key";
/** Frames one run keys at most, whatever max_frames says. */
const MAX_FRAMES_CAP = 6000;
const DEFAULT_MAX_FRAMES = 1500;
/** Marks a key run's folder as this tool's: only those are ever deleted. */
const MARKER = ".chroma-key.json";
/** Job folders (stats.json, review.png) kept. */
const KEEP_JOBS = 5;
/** The ae_segment run folder's marker, which says a SEG layer's sequence is ae_segment's own. */
const SEG_MARKER = ".chroma-segment.json";
const UNDO_LABEL = "Chroma AE MCP: key";
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const yieldLoop = (): Promise<void> => new Promise<void>((r) => setImmediate(r));
const normPath = (p: string): string => {
  const s = p.replace(/\\/g, "/");
  return process.platform === "win32" ? s.toLowerCase() : s;
};

export function newKeyJobId(): string {
  return `key_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

// ---------- schema ----------

/**
 * CorridorKey's trust in a hint when the call sets none. A first-frame hint can be trusted highly: only frame one is
 * hinted and the model carries its own matte on from there, finding the real edge. A hint on every frame steers every
 * frame, so the output follows its outline; upstream's README gives 0.75 for "rough but useful automated hint".
 * Measured on PRISM on 2026-12-21 (Tears of Steel 04_5h, a SAM 3 matte on every frame): 0.95 copied SAM's smooth outline
 * and lost the hair (soft hair pixels 3.5%); 0.75 kept the hair (13.8%) and still kept the other person and the lamp out;
 * 0.5 let them back in (alpha 0.44 on the left, as with no hint).
 */
export const HINT_QUALITY_FIRST = 0.95;
export const HINT_QUALITY_EVERY_FRAME = 0.75;
export function defaultHintQuality(everyFrame: boolean): number {
  return everyFrame ? HINT_QUALITY_EVERY_FRAME : HINT_QUALITY_FIRST;
}

export const AeKeySchema = z
  .object({
    expect: ExpectSchema,
    action: z.enum(["start", "status", "cancel"]).optional().describe("start (default without job_id): key a plate. status (default with job_id): wait for a run and write its layers when it is done. cancel: stop a run."),
    comp_id: z.number().int().optional().describe("The comp the plate is in. Needed to start."),
    layer: LayerSelectorSchema.optional().describe("The green or blue screen plate layer (id, index or name). Needed to start."),
    job_id: z.string().min(1).max(100).optional().describe("status or cancel: the run's job_id (from start)."),
    hint: z.enum(["none", "first_frame", "sam", "mask"]).default("none").describe("Where the subject is, roughly, for CorridorKey (most plates need none; use one when the subject is small, there are other people or props in front of the screen, or the first try keyed the wrong thing). first_frame: `hint_layer`'s picture alpha at the first frame, as the layer renders, its own effects included (any layer that shows a white shape or matte, e.g. a shape layer you drew round the subject). sam: `hint_layer` is an ae_segment SEG layer, whose matte on disk is read on the first frame or, with hint_frames 'all', on every frame. mask: the plate's own masks, rendered as alpha with the plate's effects switched off in the temporary copy (`mask` picks some), first frame or every frame."),
    hint_layer: LayerSelectorSchema.optional().describe("hint first_frame: the layer whose alpha is the hint. hint sam: the '<name> SEG <obj>' layer ae_segment made."),
    hint_frames: z.enum(["first", "all"]).optional().describe("hint sam or mask: 'first' (default) gives CorridorKey the first frame's matte, which it carries through the shot; 'all' gives it a matte on every frame (a subject that moves a lot, or is not in the first frame)."),
    mask: z.union([z.number().int().min(1), z.string().min(1)]).optional().describe("hint mask: the plate's mask, by 1-based index or name. Default: all of the plate's masks."),
    hint_quality: z.number().min(0).max(1).optional().describe(`How far CorridorKey trusts the hint, 0 to 1. Default ${HINT_QUALITY_FIRST} for a first-frame hint: only the first frame is hinted, so a rough hand-drawn shape is fine and it still finds the real edge. Default ${HINT_QUALITY_EVERY_FRAME} for a hint on every frame (hint_frames 'all'): the key follows such a hint closely, and higher trust copies its outline (a SAM matte's smooth edge loses the hair). Lower values let the hint go: at 0.5 it no longer keeps other people or props out.`),
    outputs: z.enum(["cutout", "matte", "both"]).default("cutout").describe("cutout: a layer of the keyed subject (straight alpha, despilled) above the plate. matte: a switched-off matte layer, set as the plate's ALPHA track matte (the plate keeps its own picture and colour work). both: both layers."),
    despill: z.number().min(0).max(1).default(0.5).describe("How much green or blue spill is removed from the subject, 0 to 1. Default 0.5."),
    plate: z.enum(["hide", "keep"]).default("hide").describe("With a cutout: 'hide' (default) switches the plate off, as the cutout replaces it; 'keep' leaves it on."),
    range: z.object({ start: z.number().min(0).optional(), end: z.number().min(0).optional() }).optional().describe("The comp seconds to key, first and last frame. Default: the plate layer's own in and out points."),
    max_frames: z.number().int().min(1).max(MAX_FRAMES_CAP).default(DEFAULT_MAX_FRAMES).describe(`The most frames this run may key (default ${DEFAULT_MAX_FRAMES}, at most ${MAX_FRAMES_CAP}): a longer range is refused before anything is rendered.`),
    gpu: z.string().min(1).max(100).optional().describe("Which GPU: an nvidia-smi UUID or a part of its name. Default: the fastest free card; two After Effects never put two jobs on one card."),
    low_vram: z.enum(["auto", "on", "off"]).default("auto").describe("auto (default): CorridorKey picks chunk sizes from the free video memory. on: smaller chunks, slower, less memory (when the card is shared or a run ran out of memory)."),
    replace_existing: z.boolean().optional().describe("Replace this plate's earlier KEY layers (and their footage when nothing else uses it). Default false: earlier layers stop the run before anything is done."),
    wait_s: z.number().min(0).max(60).default(45).describe("Seconds this call waits for the run before returning its job_id. Default 45."),
    max_seconds: z.number().min(10).max(540).default(540).describe("The most seconds one call renders for when frames have to be rendered (it holds the AE queue). Default 540."),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string, p: Array<string | number> = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: p, message });
    const action = v.action ?? (v.job_id !== undefined ? "status" : "start");
    if (action !== "start") {
      if (v.job_id === undefined) issue(`${action} needs job_id: the run's id from start.`, ["job_id"]);
      return;
    }
    if (v.job_id !== undefined) issue("start does not take a job_id: leave it out, or use action status.", ["job_id"]);
    if (v.comp_id === undefined || v.layer === undefined) issue("start needs comp_id and layer: the comp and the green screen plate layer.");
    if (v.range?.start !== undefined && v.range.end !== undefined && v.range.end < v.range.start) issue("range.end is before range.start.", ["range", "end"]);
    if ((v.hint === "first_frame" || v.hint === "sam") && v.hint_layer === undefined) issue(`hint ${v.hint} needs hint_layer.`, ["hint_layer"]);
    if (v.hint === "mask" && v.hint_layer !== undefined) issue("hint mask uses the plate's own masks: leave hint_layer out.", ["hint_layer"]);
    if (v.hint === "none" && (v.hint_layer !== undefined || v.mask !== undefined || v.hint_frames !== undefined || v.hint_quality !== undefined)) issue("hint_layer, hint_frames, mask and hint_quality go with a hint: set hint to first_frame, sam or mask.", ["hint"]);
    if (v.hint === "first_frame" && v.hint_frames === "all") issue("hint first_frame is the first frame only. For a matte on every frame use sam (an ae_segment layer) or mask.", ["hint_frames"]);
    if (v.mask !== undefined && v.hint !== "mask") issue("mask goes with hint mask.", ["mask"]);
    if (v.plate === "keep" && v.outputs === "matte") issue("plate applies to a cutout: with outputs matte the plate stays on, matted.", ["plate"]);
  });

export type AeKeyArgs = z.infer<typeof AeKeySchema>;
type KeyOutputKind = "cutout" | "matte";

// ---------- what the host tells ----------

export interface KeySource {
  id: number;
  name: string;
  kind: "file" | "solid" | "comp" | "other";
  file: string | null;
  width: number;
  height: number;
  frame_rate: number | null;
  frames: number | null;
  is_still: boolean;
}

export interface KeyLayer {
  index: number;
  id: number;
  name: string;
  enabled: boolean;
  locked: boolean;
  has_video: boolean;
  three_d: boolean;
  in_point: number;
  out_point: number;
  start_time: number;
  stretch: number;
  time_remap: boolean;
  parented: boolean;
  effects: number;
  masks: Array<{ index: number; name: string; mode: number | null }>;
  track_matte: { id: number; name: string; type: number | null; is_alpha: boolean } | null;
  source: KeySource | null;
  transform: { identity: boolean; reasons: string[]; anchor_keyed: boolean };
}

export interface KeyExisting {
  kind: KeyOutputKind;
  id: number;
  index: number;
  name: string;
  enabled: boolean;
  locked: boolean;
  start_time: number;
  in_point: number;
  out_point: number;
  ours: boolean;
  source: KeySource | null;
}

export interface KeyRead {
  comp: { id: number; name: string; width: number; height: number; pixel_aspect: number; fps: number; duration: number; work_area_start: number; work_area_duration: number; num_layers: number };
  layer: KeyLayer;
  hint_layer: KeyLayer | null;
  existing: KeyExisting[];
  folder: { id: number; name: string } | null;
}

export interface KeyWritten extends Record<string, unknown> {
  layers?: Array<{ kind: KeyOutputKind; id: number; name: string; index?: number; enabled?: boolean }>;
  sequences?: Array<{ kind: KeyOutputKind; id: number; name: string; file: string | null; frames: number }>;
  removed_layers?: string[];
  removed_items?: Array<{ name: string; file: string | null }>;
  not_removed?: string[];
  replaced?: boolean;
  plate?: { id: number; name: string; enabled: boolean; matte: { id: number; name: string } | null; previous_matte: { id: number; name: string } | null; cleared_matte: string | null };
  folder?: { id: number; name: string; created: boolean };
}

async function readHost<T>(ctx: ToolContext, opId: string, tag: string, host: string, args: unknown): Promise<T> {
  const res = await ctx.bridge.evalRaw<T>({ id: `${opId}_${tag}`, script: buildJsxCall(host, args), label: `${TOOL} ${tag}`, mutates: false, toolName: TOOL });
  return res.result;
}

// ---------- what CorridorKey's runner is (segment/ck-run.ts) ----------

/** What the tool needs of CorridorKey; tests pass fakes. The defaults are segment/ck-manifest.ts, ck-run.ts and gpu-queue.ts. */
export interface CkTools {
  /** The AI models folder (the segment.root setting, else `<data dir>/seg`). */
  root(ctx: ToolContext): string;
  /** CorridorKey is installed in that folder (ck/state.json says complete) and its runtime is there. */
  installed(root: string): { ok: true } | { ok: false; why: string };
  /** Starts the run: it waits for a card, keys, and settles with the helper's answer (it never rejects). */
  start(req: CkKeyRequest, hooks: { onEvent: (ev: CkEvent) => void }): CkJob;
}

export interface KeyToolsOptions {
  jobs?: SegmentJobs;
  ck?: Partial<CkTools>;
}

function defaultRoot(ctx: ToolContext): string {
  ctx.settings?.refreshIfChanged();
  return segRoot(ctx.settings?.get().segment ?? null, dataDirOf(ctx));
}

/** ck/state.json with status "complete" (ck-install.ts writes it last), and the runner's Python, script, code and models there. */
function defaultInstalled(root: string): { ok: true } | { ok: false; why: string } {
  const layout = ckLayout(root);
  let status: unknown = null;
  let selftest: { ok?: unknown; message?: unknown } | null = null;
  try {
    const st = JSON.parse(fs.readFileSync(layout.state, "utf8")) as { status?: unknown; selftest?: { ok?: unknown; message?: unknown } | null };
    status = st.status;
    selftest = st.selftest ?? null;
  } catch {
    return { ok: false, why: `CorridorKey is not installed in ${root} (there is no ${layout.state}).` };
  }
  if (status !== "complete") return { ok: false, why: `CorridorKey's install in ${root} did not finish (its state is "${String(status)}").` };
  // An install whose self-test failed still ends "complete": the panel shows it as installed but not usable, and so do we.
  if (!selftest || selftest.ok !== true) return { ok: false, why: `CorridorKey is installed in ${root} but its self-test ${selftest ? `failed${typeof selftest.message === "string" && selftest.message ? ` (${selftest.message})` : ""}` : "has not run"}: the person presses Install again in the panel, which runs only the self-test.` };
  const rt = ckRuntime(root);
  if (!rt.ok) return { ok: false, why: rt.message };
  return { ok: true };
}

// ---------- frames and input ----------

/** A refusal with a code of this tool's own (the answer's `error`). */
export class KeyRefusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "KeyRefusal";
  }
}

/** The frames a run keys: comp frame f0 and n frames from it, in the range asked and the plate layer's own span. */
export interface KeyFramePlan {
  f0: number;
  n: number;
  fps: number;
  /** The range was cut to the plate layer's in and out points. */
  clamped: boolean;
}

/**
 * The comp frames to key: `range` (comp seconds, first and last frame) or else the plate layer's own span, always inside
 * the layer's in and out points (outside them there is no plate to key) and the comp. Refuses a range with nothing in
 * it, and one longer than `maxFrames`.
 */
export function planKeyFrames(read: KeyRead, range: { start?: number; end?: number } | undefined, maxFrames: number): KeyFramePlan {
  const fps = read.comp.fps;
  const compLast = Math.max(0, Math.round(read.comp.duration * fps) - 1);
  const a0 = Math.max(0, Math.ceil(read.layer.in_point * fps - 0.01));
  const a1 = Math.min(compLast, Math.round(read.layer.out_point * fps) - 1);
  if (a1 < a0) throw new PlanarError("bad_args", `The plate layer "${read.layer.name}" has no frames inside the comp.`);
  let f0 = a0;
  let f1 = a1;
  let clamped = false;
  if (range?.start !== undefined) {
    const want = Math.round(range.start * fps);
    if (want < a0) clamped = true;
    f0 = Math.max(a0, want);
  }
  if (range?.end !== undefined) {
    const want = Math.round(range.end * fps);
    if (want > a1) clamped = true;
    f1 = Math.min(a1, want);
  }
  if (f1 < f0) throw new PlanarError("bad_args", `The range ${range?.start ?? "start"} to ${range?.end ?? "end"} s has no frames of "${read.layer.name}" in it (the layer runs ${r4(a0 / fps)} s to ${r4(a1 / fps)} s).`);
  const n = f1 - f0 + 1;
  if (n > maxFrames) {
    throw new KeyRefusal("too_many_frames", `${n} frames is more than max_frames (${maxFrames}): CorridorKey keys every frame on the GPU and holds the card for the whole run. Narrow range${maxFrames < MAX_FRAMES_CAP ? ", or raise max_frames (at most " + MAX_FRAMES_CAP + ")" : ""}. Nothing was rendered or changed.`);
  }
  return { f0, n, fps, clamped };
}

/** A numbered image sequence on disk, found from the file After Effects names as its first. */
export interface DiskSequence {
  dir: string;
  prefix: string;
  ext: string;
  /** The frame number in the first file's name. */
  firstNumber: number;
  /** Frame number -> path, for every file of the sequence that exists. */
  files: Map<number, string>;
}

/** The sequence the file belongs to: `<prefix><digits>.<ext>` and its neighbours in the folder. Null when the name has no frame number. */
export function scanSequence(first: string): DiskSequence | null {
  const dir = path.dirname(first);
  const base = path.basename(first);
  const m = /^(.*?)(\d+)(\.[A-Za-z0-9]+)$/.exec(base);
  if (!m) return null;
  const [, prefix, digits, ext] = m;
  const files = new Map<number, string>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const lower = ext.toLowerCase();
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.toLowerCase().endsWith(lower)) continue;
    const mid = n.slice(prefix.length, n.length - ext.length);
    if (/^\d+$/.test(mid)) files.set(Number(mid), path.join(dir, n));
  }
  return { dir, prefix, ext, firstNumber: Number(digits), files };
}

export type KeyInput =
  | { mode: "direct"; format: "exr" | "png16"; linear: boolean; ext: string; files: string[]; why: string }
  | { mode: "render"; format: "png16"; linear: false; why: string[] };

const DIRECT_EXTS = ["exr", "png", "jpg", "jpeg"];

/**
 * Whether the plate's own frames can go to CorridorKey as they are. They can when the layer shows an EXR / PNG / JPG file
 * sequence from the first frame on, at the comp's frame rate, with no time remap or stretch, every frame the run needs is
 * on disk, and (when a hint is given, which is drawn in comp space) the layer sits in the comp unmoved. Otherwise the
 * plate is rendered alone in comp space, and `why` lists what stopped the direct way. A direct EXR sequence is keyed
 * scene-linear and comes back as EXR; PNG and JPG are keyed as the display-coded pictures they are, and come back as 16-bit PNG.
 */
export function decideInput(read: KeyRead, frames: KeyFramePlan, hint: AeKeyArgs["hint"]): KeyInput {
  const l = read.layer;
  const src = l.source;
  const why: string[] = [];
  const fail = (): KeyInput => ({ mode: "render", format: "png16", linear: false, why });
  if (!src || src.kind !== "file" || !src.file) {
    why.push("the layer's picture is not a file sequence on disk (a comp, solid or movie is rendered)");
    return fail();
  }
  const ext = path.extname(src.file).slice(1).toLowerCase();
  if (!DIRECT_EXTS.includes(ext)) why.push(`the source is ${ext ? `.${ext}` : "a file without an extension"}, not an EXR, PNG or JPG sequence (a movie or other format is rendered)`);
  if (src.is_still) why.push("the source is a single image (it is rendered once per frame)");
  if (l.time_remap) why.push("the layer is time-remapped");
  if (Math.abs(l.stretch - 100) > 1e-6) why.push(`the layer is time-stretched (${l.stretch}%)`);
  if (src.frame_rate === null || Math.abs(src.frame_rate - read.comp.fps) > 0.001) why.push(`the footage runs at ${src.frame_rate ?? "an unknown rate"} fps and the comp at ${read.comp.fps}`);
  if (hint !== "none" && !l.transform.identity) why.push(`a hint is drawn in comp space and the layer is not unmoved in the comp (${l.transform.reasons.join(", ") || "its transform"}), so frames and hint would not line up`);
  if (why.length) return fail();
  const seq = scanSequence(src.file);
  if (!seq) {
    why.push("the source's file name has no frame number");
    return fail();
  }
  const files: string[] = [];
  const missing: number[] = [];
  for (let k = 0; k < frames.n; k++) {
    const compFrame = frames.f0 + k;
    // the source frame shown at that comp frame (the layer's start time is where its frame 0 sits)
    const idx = Math.round((compFrame / frames.fps - l.start_time) * frames.fps);
    const file = seq.files.get(seq.firstNumber + idx);
    if (idx < 0 || (src.frames !== null && idx >= src.frames) || !file) {
      missing.push(compFrame);
      continue;
    }
    files.push(file);
  }
  if (missing.length) {
    why.push(`${missing.length} frame(s) of the range are not on disk in ${seq.dir} (first: comp frame ${missing[0]})`);
    return fail();
  }
  const isExr = ext === "exr";
  return { mode: "direct", format: isExr ? "exr" : "png16", linear: isExr, ext, files, why: isExr ? "an EXR sequence is keyed scene-linear" : `a ${ext.toUpperCase()} sequence is keyed as it is` };
}

/** Hard-links `from` to `to`; copies when the two are on different volumes (or the file system cannot link). */
export function linkOrCopy(from: string, to: string): "link" | "copy" {
  try {
    fs.linkSync(from, to);
    return "link";
  } catch {
    fs.copyFileSync(from, to);
    return "copy";
  }
}

export const inputName = (i: number, ext: string): string => `f_${String(i).padStart(5, "0")}.${ext}`;
export const hintName = (i: number): string => `h_${String(i).padStart(5, "0")}.png`;

// ---------- hints ----------

export interface HintPrep {
  /** The single first-frame hint, or null. */
  first: string | null;
  /** The per-frame hints, or null. */
  dir: string | null;
  describe: string;
}

/** The comp frame -> the SEG layer's sequence index, given where the layer starts. */
function segIndex(compFrame: number, fps: number, startTime: number, segFps: number): number {
  return Math.round((compFrame / fps - startTime) * segFps);
}

/**
 * The hint from an ae_segment SEG layer: its PNG sequence on disk (white, the matte in alpha, comp-sized), mapped to the
 * run's frames through the layer's start time. The first frame's matte, or with `all` one per frame (a frame the layer
 * has no picture for gets an empty matte). Refused: a layer that is not ae_segment's (its folder has no marker), one
 * that is time-remapped or stretched, a matte missing on the first frame, or another size than the comp.
 */
export function prepareSamHint(read: KeyRead, frames: KeyFramePlan, all: boolean, dir: string): HintPrep {
  const hl = read.hint_layer as KeyLayer;
  const src = hl.source;
  const what = `"${hl.name}"`;
  if (!src || src.kind !== "file" || !src.file) throw new PlanarError("bad_args", `hint sam: ${what} has no picture on disk. It must be a '<name> SEG <obj>' layer ae_segment made.`);
  const marker = path.join(path.dirname(path.dirname(src.file)), SEG_MARKER);
  if (!fs.existsSync(marker)) throw new PlanarError("bad_args", `hint sam: ${what} is not an ae_segment layer (its folder has no ${SEG_MARKER}). Use hint first_frame with a layer that shows the shape instead.`);
  if (hl.time_remap || Math.abs(hl.stretch - 100) > 1e-6) throw new PlanarError("bad_args", `hint sam: ${what} is ${hl.time_remap ? "time-remapped" : "time-stretched"}, so its files are not one per comp frame.`);
  const seq = scanSequence(src.file);
  if (!seq) throw new PlanarError("bad_args", `hint sam: ${what}'s file name has no frame number.`);
  const segFps = src.frame_rate ?? frames.fps;
  const total = src.frames ?? seq.files.size;
  const fileAt = (compFrame: number): string | null => {
    const idx = segIndex(compFrame, frames.fps, hl.start_time, segFps);
    if (idx < 0 || idx >= total) return null;
    return seq.files.get(seq.firstNumber + idx) ?? null;
  };
  // First frame only: the matte must be on the first frame. With `all` the subject may come in later, so the run needs
  // a matte on some frame of the range, and the size check reads the first one it finds.
  let firstFile = fileAt(frames.f0);
  if (!firstFile && !all) throw new PlanarError("bad_args", `hint sam: ${what} has no matte on the run's first frame (${r4(frames.f0 / frames.fps)} s): it runs from ${r4(hl.start_time)} s. Start the range where the matte starts, or use hint_frames "all".`);
  if (!firstFile) {
    for (let k = 1; k < frames.n && !firstFile; k++) firstFile = fileAt(frames.f0 + k);
    if (!firstFile) throw new PlanarError("bad_args", `hint sam: ${what} has no matte on any frame of the run (${r4(frames.f0 / frames.fps)} s to ${r4((frames.f0 + frames.n) / frames.fps)} s): it runs from ${r4(hl.start_time)} s. Move the range onto the layer.`);
  }
  const size = pngSize(firstFile);
  if (!size || size.width !== read.comp.width || size.height !== read.comp.height) {
    throw new PlanarError("bad_args", `hint sam: ${what}'s matte is ${size ? `${size.width}x${size.height}` : "not a readable PNG"} and the comp is ${read.comp.width}x${read.comp.height}: CorridorKey needs the hint the size of the frames.`);
  }
  fs.mkdirSync(dir, { recursive: true });
  if (!all) {
    const first = path.join(dir, "hint_first.png");
    linkOrCopy(firstFile, first);
    return { first, dir: null, describe: `${what}'s matte on the first frame (${r4(frames.f0 / frames.fps)} s)` };
  }
  let blank: Buffer | null = null;
  let empty = 0;
  for (let k = 0; k < frames.n; k++) {
    const src2 = fileAt(frames.f0 + k);
    const to = path.join(dir, hintName(k));
    if (src2) linkOrCopy(src2, to);
    else {
      blank ??= PNG.sync.write(new PNG({ width: read.comp.width, height: read.comp.height }));
      fs.writeFileSync(to, blank);
      empty++;
    }
  }
  return { first: null, dir, describe: `${what}'s matte on every frame${empty ? ` (${empty} frame(s) outside the layer have an empty hint)` : ""}` };
}

/** Which of the plate's masks a `mask` selection means (1-based indexes), or a refusal. Without a selection: all of them. */
export function selectMasks(layer: KeyLayer, mask: AeKeyArgs["mask"]): number[] {
  if (layer.masks.length === 0) throw new PlanarError("bad_args", `hint mask: "${layer.name}" has no masks. Draw a mask round the subject first, or use hint first_frame with a layer that shows the shape.`);
  if (mask === undefined) return layer.masks.map((m) => m.index);
  const hit = typeof mask === "number" ? layer.masks.filter((m) => m.index === mask) : layer.masks.filter((m) => m.name === mask);
  if (hit.length === 0) throw new PlanarError("bad_args", `hint mask: "${layer.name}" has no mask ${typeof mask === "number" ? `number ${mask}` : `named "${mask}"`} (it has ${layer.masks.map((m) => `${m.index} "${m.name}"`).join(", ")}).`);
  return hit.map((m) => m.index);
}

// ---------- the run's folders ----------

const keyFolderName = (base: string, k: number): string => (k <= 1 ? `${base} key` : `${base} key ${k}`);

function isOurs(dir: string): boolean {
  return fs.existsSync(path.join(dir, MARKER));
}

/** This tool's run folders for a plate name in the plates folder (marked as ours). */
export function ourKeyFolders(plates: string, base: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(plates);
  } catch {
    return [];
  }
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} key( \\d+)?$`, "i");
  return names.filter((n) => re.test(n)).map((n) => path.join(plates, n)).filter(isOurs);
}

/** A new, empty folder for a run: '<base> key', else the first free '<base> key N'. Marked as ours. */
export function freshKeyFolder(plates: string, base: string, jobId: string, run: { plate: string; comp_id: number }): string {
  for (let k = 1; k < 1000; k++) {
    const dir = path.join(plates, keyFolderName(base, k));
    if (fs.existsSync(dir)) continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ tool: TOOL, job_id: jobId, created: new Date().toISOString(), plate: run.plate, comp_id: run.comp_id }));
    return dir;
  }
  throw new PlanarError("refused", `Every folder name from '${keyFolderName(base, 1)}' to '${keyFolderName(base, 999)}' is taken in ${plates}.`);
}

function removeOurs(dir: string | null | undefined): void {
  if (dir && isOurs(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

/** The first file of an output as the host imports it: the helper's printf-style pattern at its first frame number. */
export function firstFileOf(out: CkOutput): string {
  const file = out.pattern.replace(/%0?(\d*)d/, (_m, w: string) => String(out.first).padStart(Number(w) || 0, "0"));
  return path.isAbsolute(file) ? file : path.join(out.dir, file);
}

// ---------- stats and the picture ----------

export interface KeyFrameStat {
  coverage: number;
  semi: number;
  change: number;
}

const pick = (o: Record<string, unknown>, names: string[]): number | null => {
  for (const n of names) {
    const v = o[n];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
};

/**
 * The per-frame statistics the helper wrote (stats.json): the mean alpha ("coverage"), the share of semi-transparent pixels
 * ("semi", 0.02 to 0.98) and the mean change of alpha from the previous frame ("change"). Takes the frames as a list of
 * objects or as one list per measure, and the measures under their plain or longer names. Null when the file is not there or has none.
 */
export function readKeyStats(file: string | null | undefined): KeyFrameStat[] | null {
  if (!file) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const COV = ["coverage", "alpha_mean", "mean_alpha", "alpha_coverage"];
  const SEMI = ["semi", "semi_transparent", "semi_share", "soft", "soft_share"];
  const CHG = ["change", "flicker", "delta", "diff", "temporal_change"];
  const frames = root.frames ?? root.per_frame;
  if (Array.isArray(frames)) {
    const out: KeyFrameStat[] = [];
    for (const f of frames) {
      if (!f || typeof f !== "object") continue;
      const o = f as Record<string, unknown>;
      const c = pick(o, COV);
      if (c === null) continue;
      out.push({ coverage: c, semi: pick(o, SEMI) ?? 0, change: pick(o, CHG) ?? 0 });
    }
    return out.length ? out : null;
  }
  const arr = (names: string[]): number[] | null => {
    for (const n of names) {
      const v = root[n] ?? (frames && typeof frames === "object" ? (frames as Record<string, unknown>)[n] : undefined);
      if (Array.isArray(v) && v.every((x) => typeof x === "number")) return v as number[];
    }
    return null;
  };
  const cov = arr(COV);
  if (!cov || cov.length === 0) return null;
  const semi = arr(SEMI);
  const chg = arr(CHG);
  return cov.map((c, i) => ({ coverage: c, semi: semi?.[i] ?? 0, change: chg?.[i] ?? 0 }));
}

const median = (v: number[]): number => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** A frame whose matte is blank (nothing kept) or whole (everything kept): the mean alpha. */
const EMPTY_BELOW = 0.002;
const FULL_ABOVE = 0.995;
/** Of the keyed frames, how soft the matte is: semi-transparent pixels against all of the subject's. */
const SOFT_WARN = 0.35;
const SOFT_FAIL = 0.6;
/** Frame-to-frame change of the matte against its own size. */
const FLICKER_WARN = 0.12;
const FLICKER_FAIL = 0.25;

/**
 * The picture checks from the helper's statistics, in comp seconds from `f0` at `fps`:
 * - matte: not empty and not whole (a key that kept nothing, or kept the screen). Frames with no subject are common
 *   when it leaves the shot: warn when over a quarter of them, fail when nearly all.
 * - solid_core: the subject has a solid core. A matte that is mostly semi-transparent has found no definite subject.
 * - flicker: the matte does not jump about between frames beyond what motion explains (median change against coverage,
 *   and single frames far above it).
 */
export function keyPictureChecks(stats: KeyFrameStat[], f0: number, fps: number): PictureBlock {
  const t = (i: number): number => r4((f0 + i) / fps);
  const empty = stats.map((s, i) => (s.coverage < EMPTY_BELOW ? i : -1)).filter((i) => i >= 0);
  const full = stats.map((s, i) => (s.coverage > FULL_ABOVE ? i : -1)).filter((i) => i >= 0);
  const bad = empty.length + full.length;
  const badShare = stats.length ? bad / stats.length : 0;
  const matte: PictureCheck = {
    check: "matte",
    verdict: badShare >= 0.9 ? "fail" : badShare > 0.25 ? "warn" : "pass",
    summary:
      badShare >= 0.9
        ? full.length > empty.length
          ? `The matte covers the whole picture on ${full.length} of ${stats.length} frames: the screen was kept, not keyed.`
          : `The matte is empty on ${empty.length} of ${stats.length} frames: nothing was kept.`
        : bad
          ? `${empty.length} frame(s) have an empty matte and ${full.length} a whole one, of ${stats.length}${badShare > 0.25 ? ": more than a quarter, so check the subject really leaves the shot" : ""}.`
          : `Every frame has a matte that is neither empty nor whole (the median covers ${r4(median(stats.map((s) => s.coverage)) * 100)}% of the picture).`,
    ...(bad ? { worst_times: [...empty, ...full].sort((a, b) => a - b).slice(0, 5).map(t) } : {}),
  };
  const kept = stats.map((s, i) => ({ s, i })).filter((x) => x.s.coverage >= EMPTY_BELOW && x.s.coverage <= FULL_ABOVE);
  const soft = kept.map((x) => {
    const opaque = Math.max(0, x.s.coverage - 0.5 * x.s.semi);
    const all = x.s.semi + opaque;
    return { i: x.i, v: all > 0 ? x.s.semi / all : 0 };
  });
  const softMed = median(soft.map((x) => x.v));
  const core: PictureCheck = kept.length
    ? {
        check: "solid_core",
        verdict: softMed > SOFT_FAIL ? "fail" : softMed > SOFT_WARN ? "warn" : "pass",
        summary:
          softMed > SOFT_WARN
            ? `The matte is mostly semi-transparent (${r4(softMed * 100)}% of the subject's pixels, median): no solid core, so the key found no definite subject. Try a hint, or check the plate's screen is evenly lit.`
            : `The subject has a solid core: ${r4((1 - softMed) * 100)}% of its pixels are fully opaque (median).`,
        ...(softMed > SOFT_WARN ? { worst_times: [...soft].sort((a, b) => b.v - a.v).slice(0, 5).map((x) => t(x.i)) } : {}),
      }
    : { check: "solid_core", verdict: "not_verified", not_measurable: true, summary: "No frame has a subject to judge a core on." };
  const rel = kept.filter((x) => x.i > 0).map((x) => ({ i: x.i, v: x.s.change / Math.max(x.s.coverage, 0.01) }));
  const relMed = median(rel.map((x) => x.v));
  const spikes = rel.filter((x) => x.v > Math.max(4 * relMed, 0.1)).sort((a, b) => b.v - a.v);
  const flicker: PictureCheck = rel.length
    ? {
        check: "flicker",
        verdict: relMed > FLICKER_FAIL ? "fail" : relMed > FLICKER_WARN || spikes.length > 0 ? "warn" : "pass",
        summary:
          relMed > FLICKER_WARN
            ? `The matte changes by ${r4(relMed * 100)}% of its own size from one frame to the next (median): more than motion explains. It flickers.`
            : spikes.length
              ? `${spikes.length} frame(s) change much more than their neighbours (worst at ${t(spikes[0].i)} s): a pop in the matte.`
              : `The matte is steady: it changes by ${r4(relMed * 100)}% of its own size a frame (median).`,
        ...(spikes.length || relMed > FLICKER_WARN ? { worst_times: (spikes.length ? spikes : [...rel].sort((a, b) => b.v - a.v)).slice(0, 5).map((x) => t(x.i)) } : {}),
      }
    : { check: "flicker", verdict: "not_verified", not_measurable: true, summary: "Fewer than two frames have a subject, so there is no change to measure." };
  const checks = [matte, core, flicker];
  return { verdict: overallVerdict(checks), checks, range: [t(0), t(stats.length - 1)], frames_checked: stats.length };
}

/** One sentence for the user from the picture block: what failed or warned, where, and that the layers are in the project. */
export function keyReport(p: PictureBlock, layers: string[]): string {
  const worst = p.checks.filter((c) => c.verdict === "fail" || c.verdict === "warn").map((c) => c.summary);
  const where = layers.length ? ` The layer${layers.length > 1 ? "s" : ""} ${layers.join(", ")} ${layers.length > 1 ? "are" : "is"} in the comp.` : "";
  if (p.verdict === "pass") return `CorridorKey's matte passed its checks (a matte on every frame, a solid core, steady).${where} Look at the review sheet before relying on it.`;
  if (p.verdict === "warn") return `The key is in the comp, with a warning: ${worst.join(" ")}${where} Look at the review sheet.`;
  return `The key is in the comp, but it did not pass: ${worst.join(" ") || "the matte could not be checked."}${where} Look at the review sheet, then try a hint, a different despill, or ae_key_greenscreen.`;
}

// ---------- the write's read-back ----------

export interface KeyWant {
  cutout: { name: string; frames: number } | null;
  matte: { name: string; frames: number } | null;
  start: number;
  fps: number;
  /** The run folder: every new layer's footage must be inside it. */
  folder: string;
  cutoutOn: boolean;
  /** What the plate's switch should read: true, false, or null (not asked). */
  plateEnabled: boolean | null;
}

/** The read-back against what was meant. */
export function keyMismatches(after: KeyRead | null, want: KeyWant): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  if (!after) return m;
  const folder = normPath(want.folder).replace(/\/?$/, "/");
  const plateIndex = after.layer.index;
  for (const kind of ["cutout", "matte"] as const) {
    const w = want[kind];
    const rows = after.existing.filter((e) => e.kind === kind);
    if (!w) {
      if (rows.length) m.push({ path: `layers.${kind}`, expected: "none", actual: rows.map((r) => r.name), message: `A ${kind} layer is in the comp that this run did not make: ${rows.map((r) => r.name).join(", ")}` });
      continue;
    }
    if (rows.length !== 1) {
      m.push({ path: `layers.${kind}`, expected: w.name, actual: rows.map((r) => r.name), message: rows.length ? `${rows.length} layers are named '${w.name}'` : `The '${w.name}' layer is not in the comp` });
      continue;
    }
    const row = rows[0];
    const wantOn = kind === "cutout" ? want.cutoutOn : false;
    expectThat(m, row.enabled === wantOn, `layers.${kind}.enabled`, wantOn, row.enabled, `'${row.name}' is switched ${row.enabled ? "on" : "off"}, not ${wantOn ? "on" : "off"}`);
    const onFirst = row.start_time <= want.start + 1e-6 && row.start_time > want.start - 0.5 / want.fps;
    expectThat(m, onFirst, `layers.${kind}.start_time`, want.start, row.start_time, `'${row.name}' does not start on the run's first frame`);
    expectThat(m, row.index < plateIndex, `layers.${kind}.index`, `above ${after.layer.name}`, row.index, `'${row.name}' is not above the plate`);
    if (row.source) {
      if (typeof row.source.frames === "number") expectThat(m, row.source.frames === w.frames, `layers.${kind}.frames`, w.frames, row.source.frames, `'${row.name}''s sequence has another number of frames`);
      if (row.source.frame_rate !== null) expectThat(m, Math.abs(row.source.frame_rate - want.fps) < 0.001, `layers.${kind}.frame_rate`, want.fps, row.source.frame_rate, `'${row.name}' is not conformed to the comp's frame rate`);
      if (row.source.file) expectThat(m, normPath(row.source.file).startsWith(folder), `layers.${kind}.file`, want.folder, row.source.file, `'${row.name}' reads another folder`);
    }
    expectThat(m, row.ours, `layers.${kind}.ours`, true, row.ours, `'${row.name}' does not read a sequence of this tool's`);
    if (kind === "matte") {
      const tm = after.layer.track_matte;
      expectThat(m, !!tm && tm.id === row.id && tm.is_alpha, "plate.track_matte", `${row.name} (alpha)`, tm ? `${tm.name}${tm.is_alpha ? " (alpha)" : ""}` : null, `The plate's track matte is not '${row.name}' as an alpha matte`);
    }
  }
  if (want.plateEnabled !== null) expectThat(m, after.layer.enabled === want.plateEnabled, "plate.enabled", want.plateEnabled, after.layer.enabled, `The plate is switched ${after.layer.enabled ? "on" : "off"}, not ${want.plateEnabled ? "on" : "off"}`);
  return m;
}

// ---------- jobs ----------

/** What a run keeps to be finished by a later call. */
interface KeyData {
  projectPath: string;
  compId: number;
  plate: { id: number; name: string };
  names: { cutout: string; matte: string };
  fileBase: string;
  outputs: KeyOutputKind[];
  fps: number;
  /** The comp frame of the run's frame 0. */
  f0: number;
  frames: number;
  pixelAspect: number;
  cutoutOn: boolean;
  plateEnabled: boolean | null;
  replaceExisting: boolean;
  root: string;
  jobDir: string;
  inputDir: string;
  hintDir: string;
  runDir: string;
  plates: string;
  mode: "direct" | "render";
  format: "exr" | "png16";
  linear: boolean;
  input: Record<string, unknown>;
  hint: Record<string, unknown>;
  render: Record<string, unknown> | null;
  run: CkJob | null;
  endUse: () => void;
  cancelRequested: boolean;
  writing: Promise<Record<string, unknown>> | null;
  final: Record<string, unknown> | null;
  writeMaybeApplied: boolean;
  notes: string[];
}

type KeyJob = SegJob<KeyData, CkKeyOk>;

const FAILURES: Record<string, string> = {
  cuda_missing: "CorridorKey needs an NVIDIA GPU with CUDA (an RTX 30-series or newer) and none was usable. Nothing was written.",
  weights_missing: `CorridorKey's model files are missing from its folder. Only the person can repair it: ${CK_PANEL_STEPS} Nothing was written.`,
  out_of_memory: "The GPU ran out of memory. Close other GPU work (a second After Effects render, another AI job), or run again with low_vram on, a shorter range, or a smaller comp; the card may be too small for this resolution. Nothing was written.",
  bad_input: "CorridorKey could not read the frames it was given. Nothing was written.",
};

function failureMessage(code: string, message: string): string {
  const known = FAILURES[code];
  return known ? `${known} (${message})` : message;
}

/**
 * A refusal when the frames came back another size than the comp (a comp at Half resolution, or a render that was scaled):
 * CorridorKey, the hint and the keyed layer must all be the comp's size, or the layer lands mis-sized. null when they match
 * or the size could not be read.
 */
export function sizeRefusal(size: { width: number; height: number } | null, comp: { width: number; height: number }, what: string): string | null {
  if (!size || (size.width === comp.width && size.height === comp.height)) return null;
  return `${what} rendered ${size.width}x${size.height} but the comp is ${comp.width}x${comp.height}: the frames must be the comp's size, or the keyed layer would be mis-sized. Set the comp's resolution to Full (the Resolution menu in the Composition panel) and run again. Nothing was changed.`;
}

// ---------- the tool ----------

interface RenderTail {
  tail: Record<string, unknown>;
  rendered: number;
  size: { width: number; height: number } | null;
  seconds: number;
}

export function createKeyTools(options: KeyToolsOptions = {}): ToolDefinition<any>[] {
  const jobs = options.jobs ?? new SegmentJobs();
  const ck: CkTools = {
    root: options.ck?.root ?? defaultRoot,
    installed: options.ck?.installed ?? defaultInstalled,
    start: options.ck?.start ?? ((req, hooks) => startCkKey(req, { queue: gpuQueue(), onEvent: hooks.onEvent })),
  };

  /** Ends a run that will not be written: its output folder and frames go. */
  function discard(job: KeyJob): void {
    try {
      job.data.endUse();
      dropWork(job.data);
      removeOurs(job.data.runDir);
    } catch {
      // housekeeping
    }
  }

  function dropWork(d: KeyData): void {
    for (const dir of [d.inputDir, d.hintDir, path.join(d.jobDir, "tmp")]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // housekeeping
      }
    }
  }

  function progressOf(job: KeyJob): Record<string, unknown> | null {
    const p = job.progress;
    if (!p) return null;
    return { phase: p.phase, done: p.done, total: p.total, seconds: Math.round((Date.now() - job.started) / 1000) };
  }

  /**
   * One render of the plate or a hint layer alone, in comp space, from a temporary copy of the comp (the same lease,
   * guard, checkpoint and removal as ae_segment's): `times` rendered into `dir` as `nameOf(i)`. The layer is shown even
   * when it is switched off. The copy is set to full resolution first (a comp left at Half would give smaller frames; the
   * caller checks the size it got). `solo`: only those of its masks stay on in the copy, and `effectsOff` switches the
   * layer's effects off in the copy (a mask hint is the masks' shape, not an existing key's).
   */
  async function renderAlone(
    ctx: ToolContext,
    o: { label: string; compId: number; expect: ExpectGuard; layerId: number; times: number[]; dir: string; nameOf: (i: number) => string; maxSeconds: number; solo?: number[] | null; effectsOff?: boolean }
  ): Promise<{ refused: Record<string, unknown> } | (RenderTail & { budget: boolean; bodyError: string | null })> {
    const run = await compPlateRun<{ layer: KeyLayer }, { rendered: number; budget: boolean; seconds: number; size: { width: number; height: number } | null }>(ctx, {
      toolName: TOOL,
      label: o.label,
      compId: o.compId,
      expect: o.expect,
      anyPixelAspect: true,
      maxRenders: o.times.length + 10,
      maxSeconds: o.maxSeconds,
      prepare: async (opId: string, info: CompHostInfo) => {
        const read = await readHost<KeyRead>(ctx, opId, "layer", "keyRead", { comp_id: o.compId, layer: { id: o.layerId } });
        const l = read.layer;
        if (!l.has_video) return { refuse: { ok: false, error: "bad_args", message: `Layer "${l.name}" has no video, so it cannot be rendered.` } };
        // the copy shows this layer alone, switched on whatever it is now
        info.show.splice(0, info.show.length, { index: l.index, id: l.id });
        return { prep: { layer: l } };
      },
      body: async (env, prep) => {
        fs.mkdirSync(o.dir, { recursive: true });
        {
          // The copy at full resolution; for a mask hint also its masks switched off but the chosen ones and its effects off.
          // Registered like the isolate calls, so the session tracker leaves it alone.
          const id = `${env.opId}_copyprep`;
          beginInflight({ ...env.note, opId: id });
          try {
            await env.ctx.bridge.evalRaw({
              id,
              script: buildJsxCall("keyPrepareCopy", { copy_id: env.plateId, layer_index: prep.layer.index, layer_name: prep.layer.name, keep: o.solo && o.solo.length ? o.solo : null, effects_off: o.effectsOff === true, expect: env.expect }),
              label: `${TOOL} copy`,
              mutates: true,
              toolName: TOOL,
            });
          } finally {
            endInflight(id);
          }
        }
        const t0 = Date.now();
        let size: { width: number; height: number } | null = null;
        for (let i = 0; i < o.times.length; i++) {
          if (env.budget.exhausted()) return { rendered: i, budget: true, seconds: (Date.now() - t0) / 1000, size };
          const shot = await captureCompFrame({ ctx: env.ctx, opId: env.opId, compId: env.plateId, time: o.times[i], frameIndex: i, framesDir: env.framesDir, toolName: TOOL });
          env.budget.spend();
          if (!size) size = pngSize(shot.path);
          moveFile(shot.path, path.join(o.dir, o.nameOf(i)));
          await yieldLoop();
        }
        return { rendered: o.times.length, budget: false, seconds: (Date.now() - t0) / 1000, size };
      },
    });
    if (run.refused) return { refused: run.refused };
    const tail = { temp_comp: run.temp ? { copy_removed: run.temp.removed, ...(run.temp.error ? { error: run.temp.error } : {}) } : null, checkpoint: run.checkpoint, receipt: run.receipt, ...run.sessionFields };
    const v = run.value;
    return { tail, rendered: v?.rendered ?? 0, size: v?.size ?? null, seconds: v?.seconds ?? 0, budget: v?.budget ?? false, bodyError: v ? null : run.bodyError ?? "the frames were not rendered" };
  }

  /** The matte's and the cut-out's files the run wrote, as the host imports them. */
  function outputFiles(d: KeyData, r: CkKeyOk): Partial<Record<KeyOutputKind, { first: string; frames: number; dir: string }>> {
    const out: Partial<Record<KeyOutputKind, { first: string; frames: number; dir: string }>> = {};
    for (const kind of d.outputs) {
      const o = r.outputs?.[kind];
      if (!o) continue;
      out[kind] = { first: firstFileOf(o), frames: o.count, dir: o.dir };
    }
    return out;
  }

  /**
   * The write as an earlier try left it, when the comp already holds this run's layers on this run's sequences (a write
   * whose answer was lost but which went through); null when it does not, or the comp cannot be read.
   */
  async function findWritten(job: KeyJob, ctx: ToolContext): Promise<KeyWritten | null> {
    const d = job.data;
    let read: KeyRead;
    try {
      read = await readHost<KeyRead>(ctx, ctx.bridge.newOpId(), "recheck", "keyRead", { comp_id: d.compId, layer: { id: d.plate.id }, names: d.names, folder_name: SEG_FOLDER_NAME });
    } catch {
      return null;
    }
    const folder = normPath(d.runDir).replace(/\/?$/, "/");
    const rows = d.outputs.map((k) => read.existing.find((e) => e.kind === k && e.ours && e.source?.file && normPath(e.source.file).startsWith(folder)));
    if (!rows.every((r) => r)) return null;
    const found = rows as KeyExisting[];
    const mismatches = keyMismatches(read, wantOf(d, job.result as CkKeyOk));
    return {
      applied: true,
      outcome: "applied",
      already_applied: true,
      layers: found.map((l) => ({ kind: l.kind, id: l.id, name: l.name, index: l.index, enabled: l.enabled })),
      sequences: found.map((l) => ({ kind: l.kind, id: l.source?.id ?? 0, name: l.source?.name ?? l.name, file: l.source?.file ?? null, frames: l.source?.frames ?? d.frames })),
      removed_layers: [],
      removed_items: [],
      folder: read.folder ? { ...read.folder, created: false } : undefined,
      receipt: buildReceipt({ before: null, after: read, customMismatches: mismatches }),
    };
  }

  function wantOf(d: KeyData, r: CkKeyOk): KeyWant {
    const files = outputFiles(d, r);
    return {
      cutout: d.outputs.includes("cutout") ? { name: d.names.cutout, frames: files.cutout?.frames ?? d.frames } : null,
      matte: d.outputs.includes("matte") ? { name: d.names.matte, frames: files.matte?.frames ?? d.frames } : null,
      start: d.f0 / d.fps,
      fps: d.fps,
      folder: d.runDir,
      cutoutOn: d.cutoutOn,
      plateEnabled: d.plateEnabled,
    };
  }

  async function writeRun(job: KeyJob, args: AeKeyArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const d = job.data;
    const r = job.result as CkKeyOk;
    const files = outputFiles(d, r);
    const missing: string[] = [];
    for (const kind of d.outputs) {
      const f = files[kind];
      if (!f) missing.push(`the ${kind} sequence is not in the helper's answer`);
      else if (!fs.existsSync(f.first)) missing.push(`the first ${kind} frame is not on disk (${f.first})`);
      else if (f.frames !== d.frames) missing.push(`the ${kind} sequence has ${f.frames} frames, not ${d.frames}`);
    }
    if (missing.length) {
      return { ok: false, state: "done", job_id: job.id, error: "write_failed", message: `The key finished but its output is not usable: ${missing.join("; ")}. Run again.` };
    }
    const label = `${TOOL}(${d.compId}) write`;
    let written: KeyWritten;
    try {
      const already = d.writeMaybeApplied ? await findWritten(job, ctx) : null;
      written =
        already ??
        (await runGuardedWrite<KeyWritten>(ctx, {
          toolName: TOOL,
          label,
          expect: { project_path: args.expect.project_path, comp_id: d.compId },
          compId: d.compId,
          read: () => ({ host: "keyRead", args: { comp_id: d.compId, layer: { id: d.plate.id }, names: d.names, folder_name: SEG_FOLDER_NAME } }),
          write: {
            host: "keyApply",
            args: {
              comp_id: d.compId,
              plate_id: d.plate.id,
              names: d.names,
              ...(files.cutout ? { cutout: { first_file: files.cutout.first, frames: files.cutout.frames } } : {}),
              ...(files.matte ? { matte: { first_file: files.matte.first, frames: files.matte.frames } } : {}),
              mode: d.mode,
              fps: d.fps,
              // exact, never rounded: a layer that starts a hair after its first frame is off on it
              start_time: d.f0 / d.fps,
              pixel_aspect: d.pixelAspect,
              cutout_on: d.cutoutOn,
              plate_enabled: d.plateEnabled,
              replace_existing: d.replaceExisting,
              folder_name: SEG_FOLDER_NAME,
            },
            timeoutMs: SLOW_TIMEOUT_MS,
          },
          check: (_b, after) => keyMismatches(after as KeyRead, wantOf(d, r)),
        }));
    } catch (err) {
      const kind = err instanceof BridgeError ? err.kind : "write_failed";
      const outcome = (err as { outcome?: unknown } | null)?.outcome;
      if ((err instanceof BridgeError || outcome !== undefined) && outcome !== "not_applied") d.writeMaybeApplied = true;
      return { ok: false, state: "done", job_id: job.id, error: kind, message: `The key finished but its layers were not written: ${errMessage(err)} Call again with this job_id to write them.`, key_folder: d.runDir };
    }
    d.writeMaybeApplied = false;
    pruneJobs(d.root, KEEP_JOBS, jobs.list().filter((j) => j.state === "running" || jobs.isHeld(j.id)).map((j) => j.id));
    const earlier = ourKeyFolders(d.plates, d.fileBase).filter((p) => normPath(p) !== normPath(d.runDir));
    const layers = written.layers ?? [];
    const layerNames = layers.map((l) => `'${l.name}'`);
    const notes = [...d.notes];
    if (d.format === "exr") notes.push("The EXR sequence is scene-linear with straight alpha. Its colour interpretation is not scriptable: if it looks wrong, set the footage's colour profile to the plate's (Interpret Footage > Color Management).");
    if (written.plate?.cleared_matte) notes.push(`The plate's track matte '${written.plate.cleared_matte}' (from the earlier run) was removed with its layer.`);
    if (written.plate?.previous_matte && d.outputs.includes("matte")) notes.push(`The plate already had a track matte, '${written.plate.previous_matte.name}': it is replaced by the keyed matte (undo the write to get it back).`);
    if (d.outputs.includes("cutout") && d.outputs.includes("matte") && d.plateEnabled === false) notes.push("The plate is off and the cut-out is on; the plate is also matted by the keyed matte, so switching the plate back on shows the keyed plate instead of the cut-out (switch the cut-out off then).");
    if (earlier.length) notes.push(`This plate's earlier key folders are kept (undo and saved versions of the project may read them); delete them by hand once nothing needs them: ${earlier.join(", ")}.`);
    const base: Record<string, unknown> = {
      ok: true,
      tool: TOOL,
      state: "written",
      job_id: job.id,
      plate: d.plate.name,
      outputs: d.outputs,
      layers,
      frames: d.frames,
      range: [r4(d.f0 / d.fps), r4((d.f0 + d.frames - 1) / d.fps)],
      input: d.input,
      hint: d.hint,
      colour: d.format === "exr" ? "scene-linear EXR in and out, straight alpha, despilled" : "16-bit PNG, display-coded (sRGB), straight alpha, despilled",
      device: r.device ?? null,
      ...(typeof r.vram_peak_gb === "number" ? { vram_peak_gb: r.vram_peak_gb } : {}),
      ...(typeof r.seconds === "number" ? { seconds: r.seconds } : {}),
      ...(r.chunk !== undefined ? { profile: { chunk: r.chunk, stride: r.stride, low_vram: r.low_vram, budget_gb: r.budget_gb } } : {}),
      review_path: r.review_path ?? null,
      stats_path: r.stats_path ?? null,
      key_folder: d.runDir,
      ...(d.render ? { render: d.render } : {}),
      write: written,
      checkpoint: (written as { checkpoint?: unknown }).checkpoint,
      next: [
        "Look at review_path: four frames spread over the shot, each row the plate, the matte and the cut-out over a checker. Check the hair, the edge and the spill before using the layer.",
        d.outputs.includes("matte") ? "The matte layer is the plate's ALPHA track matte: to use it for something else, ae_set_track_matte." : "A softer or harder edge is a different despill or hint; the cut-out layer is plain footage, so Levels or ae_matte_check work on it.",
        "If the key took the wrong thing or missed some, run again with replace_existing and a hint (first_frame, sam from an ae_segment layer, or mask). For a quick key with AE's own Keylight, ae_key_greenscreen.",
      ],
      notes,
    };
    const stats = readKeyStats(r.stats_path);
    if (!stats) {
      return { ...base, picture: null, report_to_user: `The key is in the comp as ${layerNames.join(", ")}; its statistics were not available, so the matte was not checked by number. Look at the review sheet.` };
    }
    const picture = keyPictureChecks(stats, d.f0, d.fps);
    return withPicture(base, picture, keyReport(picture, layerNames), { undoLabel: UNDO_LABEL });
  }

  async function respond(job: KeyJob, args: AeKeyArgs, ctx: ToolContext, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const d = job.data;
    if (job.state === "running") {
      const pos = d.run ? d.run.position() : null;
      const gpu = d.run?.gpu() ?? null;
      return {
        ok: true,
        state: "running",
        job_id: job.id,
        frames: d.frames,
        progress: progressOf(job),
        ...(gpu ? { gpu: gpu.name, gpu_uuid: gpu.uuid } : {}),
        ...(pos !== null && pos > 0 ? { waiting_for_gpu: { position: pos } } : {}),
        message:
          pos !== null && pos > 0
            ? `CorridorKey is waiting for a free GPU (${pos} run(s) ahead). Call ae_key again with action status and job_id "${job.id}" to wait for it and write the layers.`
            : `CorridorKey is keying ${d.frames} frames in the background (After Effects is free). Call ae_key again with action status and job_id "${job.id}" to wait for it and write the layers.`,
        ...extra,
      };
    }
    if (job.state !== "done") {
      const err = job.error ?? { code: "failed", message: "the run failed" };
      return { ok: false, state: job.state, job_id: job.id, error: err.code, message: err.code === "cancelled" ? "The run was cancelled: nothing was written, and its frames and output were deleted." : failureMessage(err.code, err.message), ...extra };
    }
    if (d.final) return { ...d.final, already_written: true };
    if (!d.writing) {
      if (d.cancelRequested) {
        discard(job);
        jobs.release(job.id);
        return { ok: false, state: "done", job_id: job.id, error: "cancelled", cancelled: true, written: false, message: "A cancel was requested as the run finished: nothing was written, and its output was deleted. Start the run again.", ...extra };
      }
      if (args.replace_existing !== undefined) d.replaceExisting = args.replace_existing;
      d.writing = writeRun(job, args, ctx).then(
        (res) => {
          // A picture check that failed still wrote the layers: written once, never again.
          if (res.ok === true || res.applied === true) {
            d.final = res;
            jobs.release(job.id);
            d.endUse(); // written: the folder may be moved now
          }
          d.writing = null;
          return res;
        },
        (err: unknown) => {
          d.writing = null;
          throw err;
        }
      );
    }
    return { ...(await d.writing), ...extra };
  }

  function launch(job: KeyJob, req: CkKeyRequest): void {
    const d = job.data;
    let handle: CkJob;
    try {
      handle = ck.start(req, {
        onEvent: (ev) => {
          if (ev.event === "progress") jobs.progress(job.id, { phase: String(ev.phase ?? ""), done: Number(ev.done ?? 0), total: Number(ev.total ?? 0) });
          else if (ev.event === "phase" && typeof ev.phase === "string") jobs.progress(job.id, { phase: ev.phase, done: 0, total: d.frames });
        },
      });
    } catch (err) {
      discard(job);
      jobs.finish(job.id, "failed", { error: { code: "failed", message: errMessage(err) } });
      return;
    }
    d.run = handle;
    // A long run, or a long wait in the GPU queue, leaves input/ untouched for longer than paths.ts STALE_FRAMES_MS, and
    // another After Effects sharing this folder would then sweep it as left over. Touch it while the job lives.
    const beat = setInterval(() => {
      try {
        const t = new Date();
        fs.utimesSync(d.inputDir, t, t);
      } catch {
        // gone: the job is ending
      }
    }, 5 * 60_000);
    beat.unref?.();
    handle.promise.then(
      (m: CkKeyResult) => {
        clearInterval(beat);
        dropWork(d);
        if (m.ok) {
          // Held: not evicted before its layers are written (a call without job_id would find unknown_job). The folder stays
          // in use too, so a Move cannot start between the end of the run and the write (which reads the output from it):
          // the use ends when the layers are written, or on a discard, or when the hold would expire.
          const end = d.endUse;
          const expiry = setTimeout(end, HOLD_MAX_MS);
          expiry.unref?.();
          d.endUse = () => {
            clearTimeout(expiry);
            end();
          };
          jobs.finish(job.id, "done", { result: m, hold: true });
          return;
        }
        d.endUse();
        removeOurs(d.runDir);
        jobs.finish(job.id, m.error === "cancelled" ? "cancelled" : "failed", { error: { code: m.error, message: m.message } });
      },
      (err: unknown) => {
        clearInterval(beat);
        d.endUse();
        dropWork(d);
        removeOurs(d.runDir);
        const code = (err as { code?: unknown } | null)?.code;
        jobs.finish(job.id, d.cancelRequested ? "cancelled" : "failed", { error: { code: d.cancelRequested ? "cancelled" : typeof code === "string" ? code : "failed", message: errMessage(err) } });
      }
    );
  }

  /**
   * A new run. The AI models folder cannot be moved while it runs: refused while a move is under way (folder_moving), and
   * the folder is held (activity.ts beginRootUse) from the same synchronous step, before the first await, because the plate
   * and hint renders write into jobs/<id>/ under it for minutes. The hold lasts until the job is written, cancelled,
   * discarded or its hold expires (see launch), or until this call returns without starting a job.
   */
  async function newRun(args: AeKeyArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const root = ck.root(ctx);
    const moving = moveRefusal(root);
    if (moving) return { ok: false, error: "folder_moving", message: `${moving} Nothing was changed.` };
    const jobId = newKeyJobId();
    const endUse = beginRootUse(root, `ae_key job ${jobId}`);
    const held = { job: false };
    try {
      return await startRun(args, ctx, root, jobId, endUse, held);
    } finally {
      if (!held.job) endUse();
    }
  }

  async function startRun(args: AeKeyArgs, ctx: ToolContext, root: string, jobId: string, endUse: () => void, held: { job: boolean }): Promise<Record<string, unknown>> {
    const compId = args.comp_id as number;
    const layerSel = args.layer as LayerSelector;
    const inst = ck.installed(root);
    if (!inst.ok) {
      return { ok: false, error: "corridorkey_missing", message: `CorridorKey is not available: ${inst.why} Only the person can install it, in the panel: ${CK_PANEL_STEPS} Tell them that; no tool installs CorridorKey. ae_key_greenscreen (After Effects' own Keylight) works without it. Nothing was changed.`, panel_steps: CK_PANEL_STEPS };
    }
    const plates = platesFolderFor(args.expect.project_path);
    // What the plate is, read before any plan is made.
    const opId0 = ctx.bridge.newOpId();
    const first = await queued(ctx, `${TOOL}(${compId}) read`, opId0, async () =>
      readHost<KeyRead>(ctx, opId0, "read", "keyRead", {
        comp_id: compId,
        layer: layerSel,
        ...(args.hint === "first_frame" || args.hint === "sam" ? { hint_layer: args.hint_layer } : {}),
      })
    );
    const plate = first.layer;
    if (!plate.has_video) return { ok: false, error: "bad_args", message: `Layer "${plate.name}" has no video, so there is nothing to key. Nothing was changed.` };
    if (!plate.source || plate.source.kind === "other") return { ok: false, error: "bad_args", message: `Layer "${plate.name}" has no picture source (a camera, light or text layer). Pick the footage layer with the green screen. Nothing was changed.` };
    const plan = planKeyFrames(first, args.range, args.max_frames);
    const names = { cutout: `${plate.name} KEY`, matte: `${plate.name} KEY MATTE` };
    const outputs: KeyOutputKind[] = args.outputs === "both" ? ["cutout", "matte"] : [args.outputs];
    // Earlier layers stop the run before it spends the GPU.
    const again = await queued(ctx, `${TOOL}(${compId}) read`, opId0, async () => readHost<KeyRead>(ctx, opId0, "existing", "keyRead", { comp_id: compId, layer: { id: plate.id }, names, folder_name: SEG_FOLDER_NAME }));
    const clash = again.existing.filter((e) => !e.ours);
    if (clash.length) return { ok: false, error: "bad_args", message: `${clash.map((c) => `'${c.name}'`).join(", ")} is in the comp but ae_key did not make it: rename it, or key another plate. Nothing was changed.` };
    if (again.existing.length && !args.replace_existing) {
      return { ok: false, error: "bad_args", message: `${again.existing.map((l) => `'${l.name}'`).join(", ")} ${again.existing.length === 1 ? "is" : "are"} already in the comp from an earlier key of this plate: pass replace_existing (they and their footage go), or key another plate. Nothing was changed.` };
    }
    if (again.existing.some((e) => e.locked)) return { ok: false, error: "bad_args", message: `An earlier key layer is locked (${again.existing.filter((e) => e.locked).map((e) => `'${e.name}'`).join(", ")}): unlock it first. Nothing was changed.` };
    if (plate.locked) return { ok: false, error: "bad_args", message: `The plate layer "${plate.name}" is locked: the write switches it and sets its track matte, so unlock it first. Nothing was changed.` };

    const dir = jobDir(root, jobId);
    const inputDir = path.join(dir, "input");
    const hintDir = path.join(dir, "hint");
    const cleanup = () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // housekeeping
      }
    };
    // ---- the input ----
    const decided = decideInput(first, plan, args.hint);
    const times = Array.from({ length: plan.n }, (_, k) => (plan.f0 + k) / plan.fps);
    let renderInfo: Record<string, unknown> | null = null;
    let tail: Record<string, unknown> = {};
    let ext = "png";
    if (decided.mode === "direct") {
      ext = decided.ext === "jpeg" || decided.ext === "jpg" ? "jpg" : decided.ext;
      fs.mkdirSync(inputDir, { recursive: true });
      let copied = 0;
      try {
        decided.files.forEach((f, i) => {
          if (linkOrCopy(f, path.join(inputDir, inputName(i, ext))) === "copy") copied++;
        });
      } catch (err) {
        cleanup();
        return { ok: false, error: "failed", message: `The plate's frames could not be linked into the job folder: ${errMessage(err)}. Nothing was changed.` };
      }
      if (copied) renderInfo = { copied_frames: copied, note: "The plate is on another volume than the AI models folder, so its frames were copied." };
    } else {
      if (!plate.enabled && !plate.has_video) return { ok: false, error: "bad_args", message: "The plate has no video. Nothing was changed." };
      const rendered = await renderAlone(ctx, { label: `${TOOL}(${compId}) render`, compId, expect: args.expect, layerId: plate.id, times, dir: inputDir, nameOf: (i) => inputName(i, "png"), maxSeconds: args.max_seconds });
      if ("refused" in rendered) {
        cleanup();
        return rendered.refused;
      }
      tail = rendered.tail;
      const wrongSize = sizeRefusal(rendered.size, first.comp, "The plate");
      if (wrongSize) {
        cleanup();
        return { ok: false, error: "render_failed", message: wrongSize, ...tail };
      }
      if (rendered.bodyError || rendered.budget) {
        cleanup();
        const fit = Math.max(1, Math.floor(rendered.rendered * 0.9));
        return rendered.budget
          ? { ok: false, error: "render_budget", message: `Rendered ${rendered.rendered} of ${plan.n} frames in ${args.max_seconds} s, the most one call renders for (it holds the AE queue). Narrow range to about ${fit} frames per run${args.max_seconds < 540 ? " or raise max_seconds (up to 540)" : ""}.`, rendered: rendered.rendered, frames: plan.n, ...tail }
          : { ok: false, error: "render_failed", message: rendered.bodyError, ...tail };
      }
      renderInfo = { frames: plan.n, seconds: Math.round(rendered.seconds * 10) / 10, size: rendered.size };
    }
    // ---- the hint ----
    let hintPrep: HintPrep | null = null;
    let hintInfo: Record<string, unknown> = { hint: "none" };
    try {
      if (args.hint === "sam") {
        hintPrep = prepareSamHint(first, plan, args.hint_frames === "all", hintDir);
      } else if (args.hint === "first_frame" || args.hint === "mask") {
        const id = args.hint === "first_frame" ? (first.hint_layer as KeyLayer).id : plate.id;
        const solo = args.hint === "mask" ? selectMasks(plate, args.mask) : null;
        const all = args.hint === "mask" && args.hint_frames === "all";
        const hintTimes = all ? times : [times[0]];
        const rendered = await renderAlone(ctx, { label: `${TOOL}(${compId}) hint`, compId, expect: args.expect, layerId: id, times: hintTimes, dir: hintDir, nameOf: (i) => (all ? hintName(i) : "hint_first.png"), maxSeconds: args.max_seconds, solo: solo && solo.length < plate.masks.length ? solo : null, effectsOff: args.hint === "mask" });
        if ("refused" in rendered) {
          cleanup();
          return rendered.refused;
        }
        tail = { ...tail, hint_render: rendered.tail };
        const wrongSize = sizeRefusal(rendered.size, first.comp, "The hint");
        if (wrongSize) {
          cleanup();
          return { ok: false, error: "render_failed", message: wrongSize, ...tail };
        }
        if (rendered.bodyError || rendered.budget) {
          cleanup();
          return { ok: false, error: rendered.budget ? "render_budget" : "render_failed", message: rendered.bodyError ?? `The hint frames were not all rendered in ${args.max_seconds} s: use hint_frames first, or narrow range.`, ...tail };
        }
        hintPrep = {
          first: all ? null : path.join(hintDir, "hint_first.png"),
          dir: all ? hintDir : null,
          describe: args.hint === "first_frame" ? `"${(first.hint_layer as KeyLayer).name}"'s alpha on the first frame` : `the plate's ${solo && solo.length < plate.masks.length ? `mask${solo.length > 1 ? "s" : ""} ${solo.join(", ")}` : "masks"} rendered as alpha${all ? " on every frame" : " on the first frame"}`,
        };
      }
    } catch (err) {
      cleanup();
      if (err instanceof PlanarError) return { ok: false, error: err.code, message: `${err.message} Nothing was changed.` };
      throw err;
    }
    if (hintPrep) hintInfo = { hint: args.hint, what: hintPrep.describe, frames: hintPrep.dir ? plan.n : 1, quality: args.hint_quality ?? defaultHintQuality(Boolean(hintPrep.dir)) };

    // ---- the run ----
    let runDir: string;
    try {
      runDir = freshKeyFolder(plates, fileSafe(plate.name), jobId, { plate: plate.name, comp_id: compId });
    } catch (err) {
      cleanup();
      return { ok: false, error: err instanceof PlanarError ? err.code : "failed", message: errMessage(err), ...tail };
    }
    const inputInfo: Record<string, unknown> = decided.mode === "direct" ? { mode: "direct", frames: "the plate's own files, linked", format: decided.format, linear: decided.linear, why: decided.why } : { mode: "render", format: "png16", why: decided.why.length ? decided.why : ["the plate is rendered alone in comp space"] };
    const notes: string[] = [];
    if (decided.mode === "direct" && (plate.effects > 0 || plate.masks.length > 0) && args.hint !== "mask") notes.push(`The plate's own ${[plate.effects ? `${plate.effects} effect(s)` : "", plate.masks.length ? `${plate.masks.length} mask(s)` : ""].filter(Boolean).join(" and ")} are not in what CorridorKey saw: it keyed the source frames. The keyed layer is a copy of the plate without them.`);
    if (plan.clamped) notes.push("The range was cut to the plate layer's own in and out points.");
    if (decided.mode === "render") notes.push("The plate was rendered in comp space (8-bit, through the project's colour management), so the keyed layer is a plain comp-sized layer.");
    if (plate.transform && decided.mode === "direct" && !plate.transform.identity) notes.push("The keyed layer is a duplicate of the plate with the keyed sequence in place of its picture, so it follows the plate's transform and parent.");
    const data: KeyData = {
      projectPath: args.expect.project_path,
      compId,
      plate: { id: plate.id, name: plate.name },
      names,
      fileBase: fileSafe(plate.name),
      outputs,
      fps: plan.fps,
      f0: plan.f0,
      frames: plan.n,
      pixelAspect: Number(first.comp.pixel_aspect) || 1,
      cutoutOn: outputs.includes("cutout"),
      plateEnabled: outputs.includes("cutout") && args.plate !== "keep" ? false : null,
      replaceExisting: args.replace_existing === true,
      root,
      jobDir: dir,
      inputDir,
      hintDir,
      runDir,
      plates,
      mode: decided.mode,
      format: decided.format,
      linear: decided.linear,
      input: inputInfo,
      hint: hintInfo,
      render: renderInfo,
      run: null,
      endUse,
      cancelRequested: false,
      writing: null,
      final: null,
      writeMaybeApplied: false,
      notes,
    };
    const job: KeyJob = jobs.create<KeyData, CkKeyOk>("key", data, jobId);
    held.job = true; // the job ends the use from here (launch, discard, a written result)
    launch(job, {
      root,
      jobId,
      input: inputDir,
      output: runDir,
      format: decided.format,
      linear: decided.linear,
      outputs,
      despill: args.despill,
      hintFirst: hintPrep?.first ?? null,
      hintDir: hintPrep?.dir ?? null,
      hintQuality: args.hint_quality ?? defaultHintQuality(Boolean(hintPrep?.dir)),
      fps: plan.fps,
      temp: path.join(dir, "tmp"),
      lowVram: args.low_vram,
      review: path.join(dir, "review.png"),
      stats: path.join(dir, "stats.json"),
      name: fileSafe(plate.name),
      ...(args.gpu ? { prefer: args.gpu } : {}),
    });
    await jobs.wait(job.id, args.wait_s);
    return respond(job, args, ctx, { input: inputInfo, hint: hintInfo, ...(renderInfo ? { render: renderInfo } : {}), ...tail });
  }

  async function continueRun(args: AeKeyArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const job = jobs.get<KeyData, CkKeyOk>(args.job_id as string) as KeyJob | undefined;
    if (!job || job.kind !== "key") return { ok: false, error: "unknown_job", message: `No ae_key run ${args.job_id} (runs live in memory until the panel restarts). Start it again.` };
    if (job.data.projectPath !== args.expect.project_path) {
      return { ok: false, error: "guard", message: `Run ${job.id} belongs to ${job.data.projectPath}, not ${args.expect.project_path}. Open that project, or start a new run.` };
    }
    if ((args.action ?? "status") === "cancel") {
      if (job.state === "running") {
        job.data.cancelRequested = true;
        job.data.run?.cancel();
        await jobs.wait(job.id, Math.min(args.wait_s, 15));
      }
      // A cancel never writes: a run that finished before it stays unwritten until a status call.
      if (job.state === "done") {
        if (!job.data.final && job.data.cancelRequested) {
          discard(job);
          jobs.release(job.id);
          return { ok: true, state: "done", job_id: job.id, cancelled: true, written: false, message: "The run finished as the cancel arrived; nothing is written, and its output was deleted. Start the run again." };
        }
        return job.data.final
          ? { ok: true, state: "written", job_id: job.id, cancelled: false, message: "The run had already been written; cancel changes nothing (its layers are in the comp: undo that step in After Effects to remove them)." }
          : { ok: true, state: "done", job_id: job.id, cancelled: false, written: false, message: "The run had already finished; nothing was written. Call again with action status and this job_id to write its layers, or leave it." };
      }
      // The caller asked for the cancel and got it: a success, like the branches above (a status call still says "cancelled").
      if (job.state === "cancelled") return { ok: true, state: "cancelled", job_id: job.id, cancelled: true, written: false, message: "The run was cancelled: nothing was written, and its frames and output were deleted." };
      return respond(job, args, ctx);
    }
    await jobs.wait(job.id, args.wait_s);
    return respond(job, args, ctx);
  }

  return [
    {
      name: TOOL,
      description:
        "Key a green or blue screen plate with CorridorKey 2.0 (Corridor Digital's AI keyer), run on this machine's NVIDIA GPU: nothing is uploaded. It keeps hair, motion blur and semi-transparent edges that a chroma key loses, and despills the subject. " +
        "Use ae_key when the key matters and a few minutes of GPU time a hundred frames are fine: hair, smoke, glass, a screen that is uneven or has wrinkles, a subject in a green costume detail. Use ae_key_greenscreen (After Effects' own Keylight, seconds, no GPU, works on any machine, with a measured check) for a quick key, a preview, an even well-lit screen, or when CorridorKey is not installed. " +
        "CorridorKey is installed only by the person, in the panel (settings gear menu > AI models > CorridorKey: tick its licence and press Install; it needs an NVIDIA RTX 30-series or newer with 8 GB or more of card memory, and downloads about 8 GB). Without it the answer is corridorkey_missing with those steps: tell them, and never try to install it; use ae_key_greenscreen meanwhile. " +
        "start (comp_id, layer): the plate's frames go straight to CorridorKey when the layer is an EXR / PNG / JPG file sequence with no time remap or stretch (an EXR plate is keyed scene-linear and comes back as EXR); otherwise (a movie, a precomp, a retimed or stretched layer, or a hint on a layer that is moved or scaled) the plate is rendered alone in comp space from a temporary copy of the comp and keyed as 16-bit PNG. The result's `input` says which and why. " +
        "The job runs in the background, one to a GPU (a second job waits its turn, also across After Effects windows): the call waits up to wait_s (default 45), then returns state 'running' and a job_id; call again with action 'status' and that job_id (and expect) to wait and write the layers; action 'cancel' stops it. A long run is minutes to an hour: tell the user before waiting. " +
        "outputs: cutout (default) adds '<plate> KEY', the keyed subject with straight alpha, above the plate, and switches the plate off (plate 'keep' leaves it on); matte adds '<plate> KEY MATTE', switched off, as the plate's ALPHA track matte, so the plate keeps its own picture and effects; both makes both. The layers go in one guarded write with a read-back and the sequences into 'Chroma/MCP/<project> plates/<plate> key/'; a run again writes a new folder and, with replace_existing, replaces the layers. " +
        "A plain screen needs no hint. When the first try keys the wrong thing or misses part of the subject, add a hint: hint first_frame with hint_layer (a layer whose alpha marks the subject on the first frame), hint sam with an ae_segment SEG layer (its matte on disk; hint_frames 'all' for every frame), or hint mask for the plate's own masks. " +
        "The result gives review_path (four frames spread over the shot: plate, matte and cut-out over a checker: look at it, or show the user) and a picture check from the keyer's own statistics (a matte that is not empty or whole, a solid core, no flicker): a failed check means the layers are in the project and need fixing or the user's word, never a retry of the write. " +
        "A saved project is needed. At most max_frames frames a run (default 1500). A GPU out of memory is answered with what to change (low_vram, a shorter range). Folders can be moved only while no key or install runs. " +
        AGENT_SAFETY_GUIDANCE,
      schema: AeKeySchema,
      handler: async (args: AeKeyArgs, ctx: ToolContext) => {
        try {
          if (args.job_id !== undefined || (args.action !== undefined && args.action !== "start")) {
            if (args.job_id === undefined) return { ok: false, error: "bad_args", message: `${args.action} needs job_id.` };
            return await continueRun(args, ctx);
          }
          return await newRun(args, ctx);
        } catch (err) {
          if (err instanceof PlanarError || err instanceof KeyRefusal) return { ok: false, error: err.code, message: `${err.message} Nothing was changed.` };
          throw err;
        }
      },
    },
  ];
}

/** Moves a file; across drives it is copied and the original removed. */
function moveFile(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

export const keyAiTools: ToolDefinition<any>[] = createKeyTools();
