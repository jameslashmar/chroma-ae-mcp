/**
 * server/src/tools/ext/segment.ts
 *
 * ae_segment: a clean matte of an object in a shot (a hand, a person, a pole), made by SAM 2.1 or SAM 3 on this machine
 * from a box or a few clicks on one frame, or (SAM 3) from a short noun phrase ("the hand"), and followed through the
 * whole range. A text prompt finds every instance of the phrase; the result lists them with their scores and a review
 * sheet outlines and labels each, and when the caller did not say which to keep and several came back, nothing is
 * written (needs_choice).
 *
 * - Render: inside one queue lease, the comp with its own mattes off (earlier SEG layers, the occluder's FG, MATTE,
 *   EDGE and REFLECTIONS, `hide_layers`) is rendered frame by frame from a temporary copy (patchfit.ts compPlateRun:
 *   guard, checkpoint, the copy removed again) into `<segRoot>/jobs/<id>/frames/`.
 * - Run: the helper (segment/worker.ts) segments the frames as a background job, outside the lease, so After Effects
 *   stays free. A call waits up to wait_s; a longer run is picked up by calling again with its job_id.
 * - Write: the call that sees the run done imports one PNG sequence per object (written by the helper into
 *   `Chroma/MCP/<project> plates/<name> seg/<obj>/`) and adds '<name> SEG <obj>' layers, switched off, in one guarded
 *   write with its receipt. A run again writes into a fresh folder; earlier ones are never deleted (undo, the
 *   automatic checkpoint and saved versions of the project may read them).
 *
 * SAM decides which pixels are the object: identity, holes, where it goes behind something, where it enters and
 * leaves. Its edge sits about 2 px inside a motion-blurred edge and is not the final soft edge (measured on the HCW
 * Laptop plate against a green-screen key): ae_occluder_matte takes the layer as `seg_layer` and makes the edge
 * against the clean surface; elsewhere it is a holdout or garbage matte.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { BridgeError, SLOW_TIMEOUT_MS } from "../../host.js";
import { buildJsxCall } from "../../jsx.js";
import { buildReceipt, type ReceiptMismatch } from "../../receipts.js";
import { beginRootUse, moveRefusal } from "../../segment/activity.js";
import { helperGpu, readState } from "../../segment/install.js";
import { HOLD_MAX_MS, SegmentJobs, newSegJobId, type SegJob } from "../../segment/jobs.js";
import { frameName, jobDir, pruneJobs, resolveRuntime, type RuntimeCheck, type SegmentRuntime } from "../../segment/paths.js";
import { SAM3_LICENSE, SAM3_PAGE_URL, SAM3_PANEL_STEPS } from "../../segment/manifest.js";
import { SegmentWorker, SegmentWorkerError, type ProbeInfo, type RequestOptions, type WorkerMessage } from "../../segment/worker.js";
import { DEFAULT_SEGMENT_MODEL, isSegmentModel, SEGMENT_MODEL_NAMES } from "../../settings.js";
import { AGENT_SAFETY_GUIDANCE, dataDirOf, ExpectSchema, LayerSelectorSchema, type ToolContext, type ToolDefinition } from "../common.js";
import { captureCompFrame } from "./frames.js";
import { compPlateRun, planFrameTimes, type CompHostInfo } from "./patchfit.js";
import { PlanarError, platesFolderFor } from "./planar.js";
import { AUTO_NAME, autoLayerObjects, autoResult, FromOccludersSchema, newAutoRun, prepareAuto, startAuto, UNION_OBJ, writeUnionSequence, type AutoPrep, type AutoRun, type MatteSource } from "./segment-auto.js";
import { expectThat, runGuardedWrite } from "./write-runner.js";

const TOOL = "ae_segment";
/** Frames one run renders and segments at most. */
const MAX_FRAMES = 3000;
/** The project-panel folder the sequences go in. */
export const SEG_FOLDER_NAME = "Chroma MCP";
/** Marks a sequence folder as this tool's: only those are ever deleted. */
const MARKER = ".chroma-segment.json";
/** Job folders (stats.json, review.png) kept. */
const KEEP_JOBS = 5;
/** The matte's alpha: smoothstep from p = 0.05 to 0.35 (0.2, its middle, matched an independent key's edge best). */
const MATTE_LO = 0.05;
const MATTE_HI = 0.35;
/** Seconds a frame SAM 2.1 takes on a CPU (a machine without a supported GPU), measured: large and tiny. */
const CPU_S_PER_FRAME: Readonly<Record<string, number>> = { large: 8.9, tiny: 3.4, sam3: 8.9 };
/** Seconds a frame is allowed on a GPU in the helper's deadline: about 20 times what was measured (6 frames a second end to end). */
const GPU_DEADLINE_S_PER_FRAME = 3;
/** The helper's deadline for one request is never below this (a model load, a slow first frame) ... */
const MIN_REQUEST_MS = 15 * 60_000;
/** ... nor above this on a GPU ... */
const MAX_REQUEST_MS = 6 * 3600_000;
/** ... nor above this on a CPU: the large model's 8.9 s a frame passes 6 h at about 2,400 frames, so it gets the ceiling held jobs have. */
const MAX_CPU_REQUEST_MS = HOLD_MAX_MS;
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const yieldLoop = (): Promise<void> => new Promise<void>((r) => setImmediate(r));
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ---------- schema ----------

const BoxSchema = z
  .object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() })
  .describe("A box round the object at that time, comp px (right > left, bottom > top).");

const PointSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    label: z.enum(["object", "background"]).default("object").describe("'object': on it; 'background': not it (cuts a leak or a neighbour off)."),
  })
  .describe("A click at that time, comp px.");

const MoreSchema = z.object({
  time: z.number().min(0).describe("Another frame (comp seconds), to correct the object there."),
  box: BoxSchema.optional(),
  points: z.array(PointSchema).max(10).optional().describe("Clicks that refine the mask the track has on that frame: one background click alone cuts a leak off."),
});

const SelectSchema = z
  .object({
    mode: z.enum(["all", "best", "nearest", "inside", "ids"]).describe("all: every instance. best: the n with the highest scores. nearest: the n whose mask is nearest `point` at `time`. inside: the n most inside `box` at `time` (only instances whose centre is in it). ids: the instances with these ids (ids of an earlier run of the same call: the same model and frames give the same ids)."),
    n: z.number().int().min(1).max(16).optional().describe("best, nearest, inside: how many to keep. Default 1."),
    point: z.object({ x: z.number(), y: z.number() }).optional().describe("nearest: a point on the thing wanted (comp px)."),
    box: BoxSchema.optional().describe("inside: a box round the thing wanted (comp px)."),
    time: z.number().min(0).optional().describe("The frame point or box are drawn on, comp seconds. Default: the prompt's time, else the run's first frame."),
    ids: z.array(z.number().int().min(0)).min(1).max(16).optional().describe("ids: the instance ids to keep."),
  })
  .describe("Which of the instances a text prompt finds to keep. Leave it out when you do not know: with several instances found the result is needs_choice and nothing is written.");

const PromptSchema = z.object({
  name: z.string().min(1).max(40).describe("The object's name: its layer is '<name> SEG <this>'. Unique in the call."),
  text: z.string().min(1).max(120).optional().describe("SAM 3 only: a short noun phrase for a thing that has a name (\"the hand\", \"phone screen\"). SAM 3 finds every instance of it in the shot and tracks each, forwards and backwards from the frame it is first found on: one matte per instance you keep. Instead of a box or clicks (a `box` here only limits where instances are accepted: those whose centre is inside it at `time`)."),
  select: SelectSchema.optional(),
  min_score: z.number().min(0).max(1).optional().describe("text: drop instances scored below this (0 to 1)."),
  time: z.number().min(0).optional().describe("The frame the box and points are drawn on, comp seconds: one where the object is clearly seen. Needed unless this is a text prompt."),
  box: BoxSchema.optional(),
  points: z.array(PointSchema).max(10).optional().describe("Up to 10 clicks; with a box they refine it (a background click inside the box cuts out what is not the object)."),
  more: z
    .array(MoreSchema)
    .max(8)
    .optional()
    .describe(
      "Corrections on other frames (a flagged frame from an earlier run), each a box or at least one point of either label. Each refines the mask the track already has on its frame (SAM 2's own correction): a background click cuts a leak off there, an object click adds a missed part. The run then tracks again from them, which takes a first pass up to the farthest correction."
    ),
});

export const AeSegmentSchema = z
  .object({
    comp_id: z.number().int().optional().describe("The comp to segment. Needed for a new run."),
    prompts: z.array(PromptSchema).min(1).max(8).optional().describe("1 to 8 objects, each with a box or at least one object point on one frame. A new run needs this or from_occluders."),
    from_occluders: FromOccludersSchema.optional(),
    start: z.number().min(0).optional().describe("First frame, comp seconds. Default: the work area's start."),
    end: z.number().min(0).optional().describe("Last frame, comp seconds. Default: the work area's end. At most 3000 frames."),
    hide_layers: z.array(LayerSelectorSchema).max(50).optional().describe("Layers to switch off in the render (an insert over the object, a grade that hides it). Earlier SEG layers and ae_occluder_matte's FG, MATTE, EDGE and REFLECTIONS are always off."),
    model: z.string().min(1).max(100).optional().describe("sam3 (Meta's SAM 3: boxes, clicks and text prompts), tiny, small, base-plus or large (SAM 2.1), or a Hugging Face repo id. Default: the segment.model setting; else sam3 when it is installed and runs on this machine's GPU; else SAM 2.1 large. A smaller SAM 2.1 model is faster with rougher edges: only when the user asks for it. A text prompt needs sam3."),
    layers: z.enum(["separate", "combined"]).optional().describe("Text prompts: 'separate' (default): one SEG layer per kept instance, '<name> SEG <object> <instance id>', so each can be used or left out on its own; 'combined': one layer per text object, the union of its kept instances."),
    max_instances: z.number().int().min(1).max(16).optional().describe("Text prompts: the most instances tracked at once, all phrases together. Default 8."),
    name: z.string().min(1).max(40).optional().describe("The run's name: layers '<name> SEG <obj>', folder '<name> seg'. Default: the first object's name."),
    replace_existing: z.boolean().optional().describe("Replace this name's earlier SEG layers (and their sequences when nothing else uses them). Default false. With job_id it overrides the run's own setting for the write (a write that failed because layers of that name are in the comp is retried with it true)."),
    wait_s: z.number().min(0).max(60).default(45).describe("Seconds this call waits for the run before returning its job_id. Default 45."),
    job_id: z.string().min(1).max(100).optional().describe("Continue a run: wait for it and write its layers when it is done."),
    cancel: z.boolean().optional().describe("With job_id: stop that run."),
    max_seconds: z.number().min(10).max(540).default(540).describe("The most seconds one call renders for (it holds the AE queue). Default 540."),
    clean: z
      .boolean()
      .default(true)
      .describe("Remove from each matte the parts SAM is unsure of (no pixel at 0.8 or more): stray bits of background beside the object, which would punch flickering holes as a holdout. The object's largest part always stays; frames where much was removed are flagged 'islands'. Default true; false keeps every part."),
    expect: ExpectSchema,
  })
  .superRefine((v, ctx) => {
    const issue = (message: string, p: Array<string | number> = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: p, message });
    if (v.cancel && v.job_id === undefined) issue("cancel goes with job_id.", ["cancel"]);
    if (v.job_id !== undefined) return;
    if (v.comp_id === undefined || (v.prompts === undefined && v.from_occluders === undefined)) {
      issue("A new run needs comp_id and prompts (or from_occluders); a run already started is continued with job_id.");
      return;
    }
    if (v.prompts !== undefined && v.from_occluders !== undefined) {
      issue("Give prompts or from_occluders, not both: from_occluders finds and prompts the objects itself.", ["from_occluders"]);
      return;
    }
    if (v.start !== undefined && v.end !== undefined && v.end < v.start) issue("end is before start.", ["end"]);
    const seen = new Set<string>();
    const texts = (v.prompts ?? []).filter((p) => p.text !== undefined).length;
    if (texts > 0 && texts !== (v.prompts ?? []).length) issue("Text prompts and box or click prompts go in separate calls: SAM 3 runs them as different jobs.", ["prompts"]);
    if (texts > 0 && v.from_occluders !== undefined) issue("from_occluders prompts the objects itself: give it no text prompts.", ["from_occluders"]);
    if (texts === 0 && (v.layers !== undefined || v.max_instances !== undefined)) issue("layers and max_instances belong to text prompts.", ["layers"]);
    const seenText = new Set<string>();
    (v.prompts ?? []).forEach((p, k) => {
      const key = fileSafe(p.name).toLowerCase();
      if (seen.has(key)) issue(`Two objects are named "${p.name}" (or the same once made safe for a file name).`, ["prompts", k, "name"]);
      seen.add(key);
      if (p.text !== undefined) {
        const t = p.text.trim().replace(/\s+/g, " ").toLowerCase();
        if (!t) issue(`"${p.name}": text is empty.`, ["prompts", k, "text"]);
        if (seenText.has(t)) issue(`Two objects have the text "${p.text}".`, ["prompts", k, "text"]);
        seenText.add(t);
        if ((p.points ?? []).length || (p.more ?? []).length) issue(`"${p.name}" is a text prompt: points and more belong to box and click prompts. A box only limits where instances are accepted; select chooses among them.`, ["prompts", k]);
        const s = p.select;
        if (s?.mode === "nearest" && !s.point) issue(`"${p.name}": select mode nearest needs select.point.`, ["prompts", k, "select"]);
        if (s?.mode === "inside" && !s.box) issue(`"${p.name}": select mode inside needs select.box.`, ["prompts", k, "select"]);
        if (s?.mode === "ids" && !s.ids) issue(`"${p.name}": select mode ids needs select.ids.`, ["prompts", k, "select"]);
        return;
      }
      if (p.select !== undefined || p.min_score !== undefined) issue(`"${p.name}": select and min_score belong to text prompts.`, ["prompts", k]);
      if (p.time === undefined) issue(`"${p.name}" needs time: the frame its box and points are drawn on.`, ["prompts", k, "time"]);
      if (!hasPrompt(p)) issue(`"${p.name}" needs a box or at least one point labelled 'object', or a text (SAM 3).`, ["prompts", k]);
      (p.more ?? []).forEach((m, j) => {
        if (m.box === undefined && !(m.points ?? []).length) issue(`"${p.name}" more[${j}] needs a box or at least one point.`, ["prompts", k, "more", j]);
      });
    });
    if (v.model !== undefined && !isSegmentModel(v.model)) issue(`model must be one of ${SEGMENT_MODEL_NAMES.join(", ")} or a Hugging Face repo id ("owner/name").`, ["model"]);
  });

export type AeSegmentArgs = z.infer<typeof AeSegmentSchema>;
type PromptArgs = z.infer<typeof PromptSchema>;
type Box = z.infer<typeof BoxSchema>;
type Point = z.infer<typeof PointSchema>;

function hasPrompt(p: { box?: Box; points?: Point[] }): boolean {
  return p.box !== undefined || (p.points ?? []).some((q) => (q.label ?? "object") === "object");
}

/**
 * How long a run takes where SAM runs on the CPU (no supported GPU), from the measured seconds a frame, so the agent
 * can tell the user before waiting on it. A model that was not timed (small, base-plus, a repo id) gets large's time
 * as a bound. `again`: the frames the corrections' first pass goes through as well (correctionPassFrames).
 * `auto` (from_occluders): the coverage check may run SAM over the frames a second time, so `up_to_seconds` counts
 * that pass too; the detection before SAM adds seconds per sampled frame.
 */
export function cpuEstimate(
  model: string,
  frames: number,
  again = 0,
  auto = false
): { device: "cpu"; model: string; frames: number; first_pass_frames?: number; s_per_frame: number; seconds: number; up_to_seconds?: number; message: string } {
  const measured = CPU_S_PER_FRAME[model];
  const perFrame = measured ?? CPU_S_PER_FRAME.large;
  const seconds = Math.round((frames + again) * perFrame);
  const spanOf = (s: number): string => (s >= 90 ? `${Math.round(s / 60)} min` : `${s} s`);
  const about = measured === undefined ? "up to" : "about";
  const what = again > 0 ? `${frames} frames and ${again} more for the corrections' first pass` : `${frames} frames`;
  const most = auto ? Math.round((2 * frames + again) * perFrame) : seconds;
  const second = auto ? `, and up to ${spanOf(most)} if the coverage check runs SAM a second time (the detection before SAM adds a few seconds per sampled frame)` : "";
  return {
    device: "cpu",
    model,
    frames,
    ...(again > 0 ? { first_pass_frames: again } : {}),
    s_per_frame: perFrame,
    seconds,
    ...(auto ? { up_to_seconds: most } : {}),
    message: `No supported GPU: SAM runs on the CPU here, ${about} ${perFrame} s a frame with ${model}, so ${about} ${spanOf(seconds)} for ${what}${second}. Tell the user before waiting on it. A shorter range (start / end) takes less; model tiny takes about ${CPU_S_PER_FRAME.tiny} s a frame but with rougher edges, so only if the user asks for it.`,
  };
}

/**
 * How long the helper may take on one request before it is taken for hung (a stuck CUDA call never answers, and
 * cancel is cooperative): the run's size at the measured CPU time a frame (a GPU: a generous 3 s), three times over
 * and 5 min for the model load, between 15 min and 6 h (24 h on a CPU). `again`: correctionPassFrames; `auto`: from_occluders, whose
 * helper pass may run twice (each pass gets the whole allowance).
 */
export function requestTimeoutMs(frames: number, again: number, auto: boolean, device: string | undefined): number {
  const perFrame = device === "cpu" ? CPU_S_PER_FRAME.large : GPU_DEADLINE_S_PER_FRAME;
  const seconds = (frames * (auto ? 2 : 1) + again) * perFrame;
  return Math.min(device === "cpu" ? MAX_CPU_REQUEST_MS : MAX_REQUEST_MS, Math.max(MIN_REQUEST_MS, Math.round(seconds * 3 * 1000) + 300_000));
}

/**
 * The frames the helper tracks once more when objects have corrections: from the earliest first prompt to the farthest
 * correction on each side (it reaches each correction's frame before refining the mask there).
 */
export function correctionPassFrames(objects: HelperObject[]): number {
  const fixes = objects.flatMap((o) => o.prompts.slice(1).map((p) => p.frame));
  if (!fixes.length) return 0;
  const first = Math.min(...objects.filter((o) => o.prompts.length).map((o) => o.prompts[0].frame));
  const after = fixes.filter((f) => f >= first);
  const before = fixes.filter((f) => f < first);
  return (after.length ? Math.max(...after) - first + 1 : 0) + (before.length ? first - Math.min(...before) + 1 : 0);
}

/**
 * A name as it can be a file or folder name on every system: no separators or reserved characters, no trailing dot
 * (Windows drops it), and not one of Windows' device names (CON, NUL, COM1, ... with any extension).
 */
export function fileSafe(s: string): string {
  const base = s
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  if (/^\.*$/.test(base)) return "_";
  const t = base.replace(/\.+$/, (dots) => "_".repeat(dots.length));
  return /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(t) ? `_${t}` : t;
}

// ---------- frames and prompts ----------

/** A prompt as the helper takes it: a frame index into the rendered frames, comp px. */
export interface HelperPrompt {
  frame: number;
  box?: [number, number, number, number];
  points?: Array<[number, number]>;
  labels?: number[];
}

/** A text prompt as the helper takes it: frames are indexes into the rendered frames, comp px. */
export interface HelperText {
  text: string;
  region?: { box: [number, number, number, number]; frame?: number };
  select?: { mode: string; n?: number; point?: [number, number]; box?: [number, number, number, number]; frame?: number; ids?: number[] };
  min_score?: number;
}

export interface HelperObject {
  id: number;
  /** The file-safe name (folders, file names); `display` is the layer's. */
  name: string;
  display: string;
  prompts: HelperPrompt[];
  /** A text prompt (SAM 3): no prompts; the helper finds the instances. */
  text?: HelperText;
}

/**
 * The prompts on the rendered frames: comp time t is frame round(t * fps) - f0. Refuses a time outside the range
 * and a point or box off the comp (comp px are what the tool takes; layer px are a common slip).
 */
export function helperObjects(prompts: PromptArgs[], o: { fps: number; f0: number; n: number; width: number; height: number }): HelperObject[] {
  const first = r4(o.f0 / o.fps);
  const last = r4((o.f0 + o.n - 1) / o.fps);
  const one = (name: string, q: { time: number; box?: Box; points?: Point[] }): HelperPrompt => {
    const frame = Math.round(q.time * o.fps) - o.f0;
    if (frame < 0 || frame >= o.n) throw new PlanarError("bad_args", `"${name}" at ${q.time} s is outside the frames this run renders (${first} s to ${last} s). Move start / end, or the prompt.`);
    const out: HelperPrompt = { frame };
    if (q.box) {
      const b = q.box;
      if (!(b.right > b.left && b.bottom > b.top)) throw new PlanarError("bad_args", `"${name}"'s box at ${q.time} s needs right > left and bottom > top.`);
      if (b.right <= 0 || b.bottom <= 0 || b.left >= o.width || b.top >= o.height) throw new PlanarError("bad_args", `"${name}"'s box at ${q.time} s is outside the ${o.width}x${o.height} comp (comp px are wanted).`);
      out.box = [b.left, b.top, b.right, b.bottom];
    }
    if (q.points?.length) {
      for (const p of q.points) {
        if (p.x < 0 || p.y < 0 || p.x > o.width || p.y > o.height) throw new PlanarError("bad_args", `"${name}"'s point (${p.x}, ${p.y}) at ${q.time} s is outside the ${o.width}x${o.height} comp (comp px are wanted).`);
      }
      out.points = q.points.map((p) => [p.x, p.y]);
      out.labels = q.points.map((p) => ((p.label ?? "object") === "object" ? 1 : 0));
    }
    return out;
  };
  const inComp = (what: string, b: Box): [number, number, number, number] => {
    if (!(b.right > b.left && b.bottom > b.top)) throw new PlanarError("bad_args", `${what} needs right > left and bottom > top.`);
    if (b.right <= 0 || b.bottom <= 0 || b.left >= o.width || b.top >= o.height) throw new PlanarError("bad_args", `${what} is outside the ${o.width}x${o.height} comp (comp px are wanted).`);
    return [b.left, b.top, b.right, b.bottom];
  };
  const frameAt = (what: string, t: number): number => {
    const frame = Math.round(t * o.fps) - o.f0;
    if (frame < 0 || frame >= o.n) throw new PlanarError("bad_args", `${what} at ${t} s is outside the frames this run renders (${first} s to ${last} s). Move start / end, or the time.`);
    return frame;
  };
  return prompts.map((p, k) => {
    if (p.text !== undefined) {
      const text: HelperText = { text: p.text.trim().replace(/\s+/g, " ") };
      if (p.box) text.region = { box: inComp(`"${p.name}"'s box`, p.box), ...(p.time !== undefined ? { frame: frameAt(`"${p.name}"`, p.time) } : {}) };
      if (p.min_score !== undefined) text.min_score = p.min_score;
      const s = p.select;
      if (s) {
        const sel: NonNullable<HelperText["select"]> = { mode: s.mode };
        if (s.n !== undefined) sel.n = s.n;
        if (s.point) {
          if (s.point.x < 0 || s.point.y < 0 || s.point.x > o.width || s.point.y > o.height) throw new PlanarError("bad_args", `"${p.name}"'s select point (${s.point.x}, ${s.point.y}) is outside the ${o.width}x${o.height} comp (comp px are wanted).`);
          sel.point = [s.point.x, s.point.y];
        }
        if (s.box) sel.box = inComp(`"${p.name}"'s select box`, s.box);
        if (s.ids) sel.ids = s.ids;
        const at = s.time ?? p.time;
        if (at !== undefined) sel.frame = frameAt(`"${p.name}"'s select`, at);
        text.select = sel;
      }
      return { id: k + 1, name: fileSafe(p.name), display: p.name, prompts: [], text };
    }
    // Corrections on the same frame as another prompt merge into it (a frame's inputs replace each other).
    const byFrame = new Map<number, HelperPrompt>();
    for (const q of [{ time: p.time as number, box: p.box, points: p.points }, ...(p.more ?? [])]) {
      const h = one(p.name, q);
      const was = byFrame.get(h.frame);
      if (!was) byFrame.set(h.frame, h);
      else {
        // One box a frame: the helper takes one, so the second would be dropped without a word.
        if (was.box && h.box) throw new PlanarError("bad_args", `"${p.name}" has two boxes on the frame at ${r4((o.f0 + h.frame) / o.fps)} s (a \`more\` prompt on the same frame as another prompt that has a box): give the correction its own frame, or points only.`);
        if (!was.box && h.box) was.box = h.box;
        if (h.points) {
          was.points = [...(was.points ?? []), ...h.points];
          was.labels = [...(was.labels ?? []), ...(h.labels ?? [])];
        }
      }
    }
    // The first prompt starts the track, the corrections follow in frame order: the helper tells them apart so.
    const [primary, ...fixes] = [...byFrame.values()];
    return { id: k + 1, name: fileSafe(p.name), display: p.name, prompts: [primary, ...fixes.sort((a, b) => a.frame - b.frame)] };
  });
}

/** Width and height from a PNG's header, without decoding it. */
export function pngSize(file: string): { width: number; height: number } | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const b = Buffer.alloc(24);
    if (fs.readSync(fd, b, 0, 24, 0) < 24 || b.toString("latin1", 12, 16) !== "IHDR") return null;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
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

// ---------- the run's folders ----------

const segFolderName = (base: string, k: number): string => (k <= 1 ? `${base} seg` : `${base} seg ${k}`);

function isOurs(dir: string): boolean {
  return fs.existsSync(path.join(dir, MARKER));
}

/** This tool's sequence folders for a run name in the plates folder (marked as ours). */
export function ourSegFolders(plates: string, base: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(plates);
  } catch {
    return [];
  }
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} seg( \\d+)?$`, "i");
  return names.filter((n) => re.test(n)).map((n) => path.join(plates, n)).filter(isOurs);
}

/**
 * The earlier run folders of this run (same name, same comp), not `current`: the marker names the run and the comp,
 * so another comp's run of the same name, which may well be in use, and folders from before the marker held them, are
 * never listed.
 */
export function earlierRunFolders(plates: string, base: string, run: { name: string; comp_id: number }, current: string): string[] {
  return ourSegFolders(plates, base).filter((dir) => {
    if (normPath(dir) === normPath(current)) return false;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8")) as { name?: unknown; comp_id?: unknown };
      return m.name === run.name && m.comp_id === run.comp_id;
    } catch {
      return false;
    }
  });
}

/** A new, empty folder for a run: '<base> seg', else the first free '<base> seg N'. Marked as ours (and with the run, once it is known). */
export function freshSegFolder(plates: string, base: string, jobId: string, run?: { name: string; comp_id: number }): string {
  for (let k = 1; k < 1000; k++) {
    const dir = path.join(plates, segFolderName(base, k));
    if (fs.existsSync(dir)) continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ tool: TOOL, job_id: jobId, created: new Date().toISOString(), ...(run ? { name: run.name, comp_id: run.comp_id } : {}) }));
    return dir;
  }
  throw new PlanarError("refused", `Every folder name from '${segFolderName(base, 1)}' to '${segFolderName(base, 999)}' is taken in ${plates}.`);
}

function removeOurs(dir: string | null | undefined): void {
  if (dir && isOurs(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

// ---------- host reads and the receipt ----------

interface LayerRow {
  index: number;
  id: number;
  name: string;
  enabled: boolean;
}

export interface SegmentRead {
  num_layers: number;
  layers: Array<LayerRow & { obj: string; locked?: boolean; start_time: number; source: { id: number; name: string; file: string | null; frame_rate: number | null; frames: number | null } | null }>;
  seg_layers: LayerRow[];
  occluder_layers: LayerRow[];
  folder: { id: number; name: string } | null;
}

export interface SegmentWritten extends Record<string, unknown> {
  layers?: Array<{ obj: string; id: number; name: string; index?: number }>;
  sequences?: Array<{ obj: string; id: number; name: string; file: string | null; frames: number }>;
  removed_layers?: string[];
  removed_items?: Array<{ name: string; file: string | null }>;
  replaced?: boolean;
  folder?: { id: number; name: string; created: boolean };
}

const normPath = (p: string): string => {
  const s = p.replace(/\\/g, "/");
  return process.platform === "win32" ? s.toLowerCase() : s;
};

/** The read-back against what was meant: one switched-off layer per object, on the run's first frame, its whole sequence, from the new folder. */
export function segmentMismatches(after: SegmentRead | null, want: { objects: string[]; frames: number; start: number; fps: number; folder: string }): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  if (!after) return m;
  const folder = normPath(want.folder).replace(/\/?$/, "/");
  for (const obj of want.objects) {
    const row = after.layers.find((l) => l.obj === obj);
    if (!row) {
      m.push({ path: `layers.${obj}`, expected: obj, actual: undefined, message: `The '${obj}' SEG layer is not in the comp` });
      continue;
    }
    expectThat(m, row.enabled === false, `layers.${obj}.enabled`, false, row.enabled, `'${row.name}' is switched on (a SEG layer is a matte for other layers, kept off)`);
    // Not even a hair after the first frame: such a layer is off on it, and every matte shows a frame late.
    const onFirst = row.start_time <= want.start + 1e-6 && row.start_time > want.start - 0.5 / want.fps;
    expectThat(m, onFirst, `layers.${obj}.start_time`, want.start, row.start_time, `'${row.name}' does not start on the run's first frame`);
    if (row.source && typeof row.source.frames === "number") expectThat(m, row.source.frames === want.frames, `layers.${obj}.frames`, want.frames, row.source.frames, `'${row.name}''s sequence has another number of frames`);
    if (row.source?.file) expectThat(m, normPath(row.source.file).startsWith(folder), `layers.${obj}.file`, want.folder, row.source.file, `'${row.name}' reads another folder`);
  }
  const extra = after.layers.filter((l) => !want.objects.includes(l.obj));
  if (extra.length) m.push({ path: "layers", expected: want.objects, actual: after.layers.map((l) => l.obj), message: `More SEG layers of this name than objects: ${extra.map((l) => l.name).join(", ")}` });
  return m;
}

async function readHost<T>(ctx: ToolContext, opId: string, tag: string, host: string, args: unknown): Promise<T> {
  const res = await ctx.bridge.evalRaw<T>({ id: `${opId}_${tag}`, script: buildJsxCall(host, args), label: `${TOOL} ${tag}`, mutates: false, toolName: TOOL });
  return res.result;
}

// ---------- the model ----------

const SAM3_MISSING =
  `SAM 3 is not installed (its weights are not in the model cache). Only the person can install it, in the panel: ${SAM3_PANEL_STEPS} Tell them that; no tool installs SAM 3.`;

/**
 * The model a run uses. The call's \`model\`, else the segment.model setting, else SAM 3 when it is installed and runs
 * on this machine's GPU (not slowly on the CPU: that has to be asked for), else SAM 2.1 large. A text prompt needs
 * SAM 3: without it the answer says what is missing. SAM 3 asked for but not usable here is refused with the helper's
 * code (sam3_device_unsupported, sam3_gpu_too_small, sam3_unavailable) or model_missing.
 */
export function chooseModel(
  asked: string | null | undefined,
  probe: ProbeInfo,
  hasText: boolean,
  /** The install's SAM 3 self-test (state.json sam3.selftest), when there is one: a failed one keeps SAM 3 from being picked on its own. */
  sam3Selftest?: { ok: boolean; message?: string | null } | null
): { ok: true; model: string; chosen_by: string } | { ok: false; error: string; message: string } {
  const s3 = probe.sam3;
  const failed = sam3Selftest && sam3Selftest.ok === false ? sam3Selftest : null;
  let model: string;
  let by: string;
  if (asked) {
    model = asked;
    by = "asked";
  } else if (s3?.usable && !s3.slow && !failed) {
    model = "sam3";
    by = "default: SAM 3 is installed and runs on this machine's GPU";
  } else {
    model = DEFAULT_SEGMENT_MODEL;
    by = failed && s3?.usable
      ? "default: SAM 2.1 large (SAM 3's self-test failed on this machine, so it is used only when asked for)"
      : "default: SAM 2.1 large (SAM 3 is not installed, or not usable on a GPU here)";
  }
  if (hasText && model !== "sam3") {
    const selftestWhy = failed && s3?.usable ? `SAM 3's self-test failed on this machine (${failed.message ?? "no message"}), so it is not picked on its own` : null;
    const why = asked ? `you asked for the model ${asked}` : selftestWhy ?? (s3 && !s3.present ? SAM3_MISSING : s3?.reason ? `SAM 3 cannot run here: ${s3.reason}` : SAM3_MISSING);
    const tail = asked ? ". Leave model out, or pass sam3." : selftestWhy ? ". Pass model sam3 to use it anyway." : "";
    return { ok: false, error: "text_needs_sam3", message: `A text prompt needs SAM 3 and cannot run: ${why}${tail} Boxes and clicks work with SAM 2.1 without it.` };
  }
  if (model === "sam3") {
    if (!s3) return { ok: false, error: "sam3_unavailable", message: "This segmentation helper does not know SAM 3: ae_segment_setup { action: \"install\", reinstall: true } updates the runtime (with the user's yes), or the segment.python setting points at an older one." };
    if (!s3.present) return { ok: false, error: "model_missing", message: SAM3_MISSING };
    if (s3.device_ok === false) return { ok: false, error: s3.device_code ?? "sam3_unavailable", message: `${s3.reason ?? "SAM 3 cannot run on this machine."} SAM 2.1 (boxes and clicks) still works: pass model large.` };
  }
  return { ok: true, model, chosen_by: by };
}

// ---------- jobs ----------

/** What a run keeps to be finished by a later call. */
interface RunData {
  projectPath: string;
  compId: number;
  name: string;
  fileBase: string;
  objects: HelperObject[];
  fps: number;
  /** The comp frame of the run's frame 0. */
  f0: number;
  frames: number;
  pixelAspect: number;
  replaceExisting: boolean;
  root: string;
  jobDir: string;
  framesDir: string;
  segDir: string;
  plates: string;
  model: string;
  /** How the model was chosen (chooseModel). */
  modelChosenBy: string;
  /** On a machine where SAM runs on the CPU: how long the run should take (cpuEstimate). */
  estimate: ReturnType<typeof cpuEstimate> | null;
  render: Record<string, unknown>;
  worker: SegmentWorkerLike;
  requestId: string | null;
  cancelRequested: boolean;
  writing: Promise<Record<string, unknown>> | null;
  final: Record<string, unknown> | null;
  /** The helper's deadline for one request (requestTimeoutMs). */
  timeoutMs: number;
  /** A write failed in a way that may still have changed the comp (its outcome is unknown): the next try looks first. */
  writeMaybeApplied: boolean;
  /** from_occluders (segment-auto.ts): the detection, the prompts it made, the coverage check; null with prompts. */
  auto: AutoRun | null;
  /** Text prompts (SAM 3): how the instances become layers, and what the helper found; null with boxes and clicks. */
  text: TextRun | null;
}

/** The instances of a text run as the result tells them: comp seconds and comp px. */
export interface InstanceView {
  object: string;
  instance: number;
  layer: string | null;
  kept: boolean;
  score: number;
  first_time: number | null;
  last_time: number | null;
  frames: number;
  box: number[] | null;
  dropped_because?: string;
}

interface TextRun {
  layers: "separate" | "combined";
  texts: Array<{ name: string; display: string; text: string }>;
  /** Set when the run ends without layers: the caller must choose, or nothing was found or kept. */
  outcome: "needs_choice" | "none_found" | "none_kept" | null;
  instances: InstanceView[];
  found: Record<string, number>;
  needsChoice: string[];
}

type RunJob = SegJob<RunData, WorkerMessage>;

/** What the tool needs of a worker (tests pass a fake). */
export interface SegmentWorkerLike {
  start(): Promise<ProbeInfo>;
  segment(job: Record<string, unknown>, onEvent?: (m: WorkerMessage) => void, onSent?: (requestId: string) => void, opts?: RequestOptions): Promise<WorkerMessage>;
  cancel(requestId: string): boolean;
}

export interface SegmentToolsOptions {
  jobs?: SegmentJobs;
  /** Default: resolveRuntime with the settings (read again when settings.json changed). */
  runtime?: (ctx: ToolContext) => RuntimeCheck;
  /** Default: one shared helper per runtime. */
  workerFor?: (rt: SegmentRuntime, ctx: ToolContext) => SegmentWorkerLike;
}

let sharedWorker: SegmentWorker | null = null;

function defaultWorkerFor(rt: SegmentRuntime, ctx: ToolContext): SegmentWorkerLike {
  if (sharedWorker && sharedWorker.matches(rt)) return sharedWorker;
  // Another Python or folder now: the old helper goes (a run still in it fails with "stopped").
  if (sharedWorker) void sharedWorker.stop();
  // Pinned to the GPU the install chose (state.json), asked again at each start: CUDA's own numbering can pick another card.
  const pickGpu = async () => helperGpu((await readState(path.join(rt.root, "state.json")))?.gpu ?? null);
  sharedWorker = new SegmentWorker({ python: rt.python, helper: rt.helper, root: rt.root, log: ctx.log, pickGpu });
  return sharedWorker;
}

function defaultRuntime(ctx: ToolContext): RuntimeCheck {
  ctx.settings?.refreshIfChanged();
  return resolveRuntime({ settings: ctx.settings?.get().segment ?? null, settingsPath: ctx.settings?.path, settingsError: ctx.settings?.loadError, dataDir: dataDirOf(ctx) });
}

// ---------- the tool ----------

interface Prep {
  name: string;
  fileBase: string;
  fps: number;
  f0: number;
  times: number[];
  objects: HelperObject[];
  plates: string;
  pixelAspect: number;
  width: number;
  height: number;
  hidden: string[];
  auto: AutoPrep | null;
}

interface Body {
  rendered: number;
  budget: boolean;
  seconds: number;
  size: { width: number; height: number } | null;
}

export function createSegmentTools(options: SegmentToolsOptions = {}): ToolDefinition<any>[] {
  const jobs = options.jobs ?? new SegmentJobs();
  const runtimeOf = options.runtime ?? defaultRuntime;
  const workerFor = options.workerFor ?? defaultWorkerFor;

  function startFailure(err: unknown, rt: SegmentRuntime): Record<string, unknown> {
    const code = err instanceof SegmentWorkerError ? err.code : "failed";
    const broken = code === "runtime_broken" || code === "spawn_failed";
    return {
      ok: false,
      error: broken ? "segment_runtime_missing" : "segment_worker_failed",
      message: `${errMessage(err)} ${broken ? `The Python at ${rt.python} needs torch, transformers>=5.25,<6, numpy and pillow: ae_segment_setup status says what is wrong with the managed runtime (install with reinstall repairs it, with the user's agreement), or fix the Python the segment.python setting names.` :`The helper's log: ${path.join(rt.root, "logs", "worker.log")}.`}`,
      python: rt.python,
    };
  }

  /** Ends a run that will not be written: its partial sequences and frames go. */
  function discard(job: RunJob): void {
    try {
      fs.rmSync(job.data.framesDir, { recursive: true, force: true });
      removeOurs(job.data.segDir);
    } catch {
      // housekeeping
    }
  }

  /**
   * A text run's helper answer into what the write needs: the instances in comp seconds and comp px, and the layer
   * objects (one per kept instance, or, with layers combined, one union per text object). Runs that end without layers
   * (the caller must choose; nothing found; nothing kept) say so in d.text.outcome.
   */
  async function finishText(job: RunJob, m: WorkerMessage): Promise<WorkerMessage> {
    const d = job.data;
    const t = d.text as TextRun;
    const raw = Array.isArray(m.instances) ? (m.instances as Array<Record<string, any>>) : [];
    const displayOf = (obj: string): string => t.texts.find((x) => x.name === obj)?.display ?? obj;
    t.found = (m.text as { found?: Record<string, number> } | undefined)?.found ?? {};
    t.needsChoice = Array.isArray(m.needs_choice) ? (m.needs_choice as string[]) : [];
    t.instances = raw.map((i) => {
      const display = displayOf(String(i.object));
      return {
        object: display,
        instance: Number(i.instance),
        layer: i.kept ? (t.layers === "combined" ? `${d.name} SEG ${display}` : `${d.name} SEG ${display} ${i.instance}`) : null,
        kept: i.kept === true,
        score: Number(i.score),
        first_time: timeOf(d, i.first),
        last_time: timeOf(d, i.last),
        frames: Number(i.frames) || 0,
        box: Array.isArray(i.box_first) ? (i.box_first as number[]) : null,
        ...(i.dropped_because ? { dropped_because: String(i.dropped_because) } : {}),
      };
    });
    const kept = raw.filter((i) => i.kept === true);
    if (t.needsChoice.length) t.outcome = "needs_choice";
    else if (!raw.length) t.outcome = "none_found";
    else if (!kept.length) t.outcome = "none_kept";
    if (t.outcome) return m;
    const helperObjs = Array.isArray(m.objects) ? (m.objects as Array<Record<string, any>>) : [];
    if (t.layers === "separate") {
      d.objects = helperObjs.map((h) => {
        const inst = kept.find((i) => i.layer_name === h.name);
        const base = String(inst?.object ?? h.name);
        return { id: Number(h.id), name: String(h.name), display: `${displayOf(base)} ${inst?.instance ?? h.id}`, prompts: [] };
      });
      return m;
    }
    // combined: one union per text object, from its kept instances' sequences
    const unions: Array<Record<string, any>> = [];
    const layerObjs: HelperObject[] = [];
    for (const x of t.texts) {
      const mine = kept.filter((i) => i.object === x.name);
      if (!mine.length) continue;
      const sources: MatteSource[] = mine.map((i) => {
        const h = helperObjs.find((o) => o.name === i.layer_name) ?? {};
        const out = (Array.isArray(h.outputs) ? h.outputs : []).find((q: any) => q.kind === "matte_rgba");
        return { dir: out?.dir ?? path.join(d.segDir, String(i.layer_name)), base: out?.base ?? `${d.fileBase}_${i.layer_name}`, first: typeof h.first === "number" ? h.first : null, last: typeof h.last === "number" ? h.last : null };
      });
      const dir = path.join(d.segDir, x.name);
      const base = `${d.fileBase}_${x.name}`;
      const u = await writeUnionSequence({ sources, frames: d.frames, dir, base, isCancelled: () => d.cancelRequested });
      const id = d.objects.find((o) => o.name === x.name)?.id ?? unions.length + 1;
      unions.push({ id, name: x.name, first: u.first, last: u.last, frames: u.frames, flag_counts: null, stretches: [], outputs: [{ kind: "matte_rgba", dir, base, files: d.frames }] });
      layerObjs.push({ id, name: x.name, display: x.display, prompts: [] });
    }
    d.objects = layerObjs;
    return { ...m, objects: [...helperObjs, ...unions] };
  }

  function launch(job: RunJob, payload: Record<string, unknown>): void {
    const d = job.data;
    // The frames were only for the helper (the write imports the sequences): they go as soon as it is done, and a run
    // that will not be written loses its sequences too, before the job ends, so a waiting call never sees them.
    const dropFrames = () => {
      try {
        fs.rmSync(d.framesDir, { recursive: true, force: true });
      } catch {
        // housekeeping
      }
    };
    d.worker
      .segment(
        payload,
        (ev) => {
          if (ev.event === "progress") jobs.progress(job.id, { phase: String(ev.phase ?? ""), done: Number(ev.done ?? 0), total: Number(ev.total ?? 0) });
        },
        (rid) => {
          d.requestId = rid;
          if (d.cancelRequested) d.worker.cancel(rid);
        },
        { timeoutMs: d.timeoutMs }
      )
      .then(
        async (m0) => {
          dropFrames();
          let m = m0;
          if (m.ok === true && d.text) {
            try {
              m = await finishText(job, m);
            } catch (err) {
              discard(job);
              jobs.finish(job.id, "failed", { error: { code: "failed", message: `The instances were found but their layers could not be prepared: ${errMessage(err)}` } });
              return;
            }
          }
          if (m.ok === true) {
            // held: not evicted before its layers are written (a call without job_id would find unknown_job)
            jobs.finish(job.id, "done", { result: m, hold: true });
            return;
          }
          discard(job);
          jobs.finish(job.id, m.error === "cancelled" ? "cancelled" : "failed", { error: { code: String(m.error ?? "failed"), message: String(m.message ?? "the helper failed") } });
        },
        (err: unknown) => {
          dropFrames();
          discard(job);
          jobs.finish(job.id, "failed", { error: { code: err instanceof SegmentWorkerError ? err.code : "failed", message: errMessage(err) } });
        }
      );
  }

  const timeOf = (d: RunData, i: number | null | undefined): number | null => (typeof i === "number" ? r4((d.f0 + i) / d.fps) : null);

  function progressOf(job: RunJob): Record<string, unknown> | null {
    const p = job.progress;
    if (!p) return null;
    return { phase: p.phase, done: p.done, total: p.total, seconds: Math.round((Date.now() - job.started) / 1000) };
  }

  /**
   * The write as an earlier try left it, when the comp already holds this run's layers on this run's sequences (a
   * write whose answer was lost but which went through); null when it does not, or the comp cannot be read.
   */
  async function findWritten(job: RunJob, ctx: ToolContext, objs: string[]): Promise<SegmentWritten | null> {
    const d = job.data;
    let read: SegmentRead;
    try {
      read = await readHost<SegmentRead>(ctx, ctx.bridge.newOpId(), "recheck", "segmentRead", { comp_id: d.compId, name: d.name, folder_name: SEG_FOLDER_NAME });
    } catch {
      return null;
    }
    const folder = normPath(d.segDir).replace(/\/?$/, "/");
    const rows = objs.map((o) => read.layers.find((l) => l.obj === o));
    if (!rows.every((r) => r && r.source?.file && normPath(r.source.file).startsWith(folder))) return null;
    const found = rows as SegmentRead["layers"];
    const mismatches = segmentMismatches(read, { objects: objs, frames: d.frames, start: d.f0 / d.fps, fps: d.fps, folder: d.segDir });
    return {
      applied: true,
      outcome: "applied",
      already_applied: true,
      layers: found.map((l) => ({ obj: l.obj, id: l.id, name: l.name, index: l.index })),
      sequences: found.map((l) => ({ obj: l.obj, id: l.source?.id ?? 0, name: l.source?.name ?? l.name, file: l.source?.file ?? null, frames: l.source?.frames ?? d.frames })),
      removed_layers: [],
      removed_items: [],
      folder: read.folder ? { ...read.folder, created: false } : undefined,
      receipt: buildReceipt({ before: null, after: read, customMismatches: mismatches }),
    };
  }

  async function writeRun(job: RunJob, args: AeSegmentArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const d = job.data;
    const r = job.result as WorkerMessage & { objects?: Array<Record<string, any>>; review_path?: string | null; stats_path?: string | null; timing?: Record<string, unknown>; device?: string; dtype?: string; model?: string; vram_peak_gb?: number | null };
    const helperObjs = Array.isArray(r.objects) ? r.objects : [];
    const layerObjs = [...d.objects, ...autoLayerObjects(d.auto)];
    const objects = layerObjs.map((o) => {
      const h = helperObjs.find((x) => x.id === o.id) ?? {};
      const out = (Array.isArray(h.outputs) ? h.outputs : []).find((x: any) => x.kind === "matte_rgba");
      const dir = out?.dir ?? path.join(d.segDir, o.name);
      const base = out?.base ?? `${d.fileBase}_${o.name}`;
      return { o, h, dir, first: path.join(dir, `${base}_${String(0).padStart(5, "0")}.png`) };
    });
    const missing = objects.filter((x) => !fs.existsSync(x.first));
    if (missing.length) {
      return { ok: false, state: "done", job_id: job.id, error: "write_failed", message: `The matte sequence of ${missing.map((x) => `'${x.o.display}'`).join(", ")} is not on disk (${missing[0].first}). Run again.` };
    }
    const label = `${TOOL}(${d.compId}) write`;
    let written: SegmentWritten;
    try {
      // An earlier try whose outcome was unknown may have changed the comp: when it holds this run's layers on this
      // run's sequences, that write is done (writing again would refuse on its own layers, or make a second set).
      const already = d.writeMaybeApplied ? await findWritten(job, ctx, layerObjs.map((o) => o.display)) : null;
      written = already ?? await runGuardedWrite<SegmentWritten>(ctx, {
        toolName: TOOL,
        label,
        expect: { project_path: args.expect.project_path, comp_id: d.compId },
        compId: d.compId,
        read: () => ({ host: "segmentRead", args: { comp_id: d.compId, name: d.name, folder_name: SEG_FOLDER_NAME } }),
        write: {
          host: "segmentApply",
          args: {
            comp_id: d.compId,
            name: d.name,
            objects: objects.map((x) => ({ obj: x.o.display, first_file: x.first, frames: d.frames })),
            fps: d.fps,
            // exact, never rounded: a layer that starts a hair after its first frame is off on it, and every matte
            // then shows a frame late (7/24 rounded to 0.2917 s did that)
            start_time: d.f0 / d.fps,
            pixel_aspect: d.pixelAspect,
            replace_existing: d.replaceExisting,
            folder_name: SEG_FOLDER_NAME,
          },
          timeoutMs: SLOW_TIMEOUT_MS,
        },
        check: (_b, after) => segmentMismatches(after as SegmentRead, { objects: layerObjs.map((o) => o.display), frames: d.frames, start: d.f0 / d.fps, fps: d.fps, folder: d.segDir }),
      });
    } catch (err) {
      const kind = err instanceof BridgeError ? err.kind : "write_failed";
      // A BridgeError without an outcome may have been applied; so may a CancelledError that runGuardedWrite marked
      // "unknown" (cancelled after the write was sent). An error with no outcome at all came before anything was sent.
      const outcome = (err as { outcome?: unknown } | null)?.outcome;
      if ((err instanceof BridgeError || outcome !== undefined) && outcome !== "not_applied") d.writeMaybeApplied = true;
      return { ok: false, state: "done", job_id: job.id, error: kind, message: `The segmentation finished but its layers were not written: ${errMessage(err)} Call again with this job_id to write them.`, sequence_folder: d.segDir };
    }
    d.writeMaybeApplied = false;
    // The run's earlier folders stay: undo, the automatic checkpoint and the saved project can still read them. Only
    // this comp's earlier runs of this name are listed: another comp's run of the same name may be in use.
    const keptFolders = earlierRunFolders(d.plates, d.fileBase, { name: d.name, comp_id: d.compId }, d.segDir);
    // Running jobs, and finished ones not written yet (their review sheet and stats are still to be read), stay.
    pruneJobs(d.root, KEEP_JOBS, jobs.list().filter((j) => j.state === "running" || jobs.isHeld(j.id)).map((j) => j.id));
    const layers = written.layers ?? [];
    const flaggedAny = helperObjs.some((h) => Array.isArray(h.stretches) && h.stretches.length > 0);
    const outObjects = objects.map((x) => {
      const h = x.h as Record<string, any>;
      const layer = layers.find((l) => l.obj === x.o.display);
      const stretches = Array.isArray(h.stretches) ? h.stretches : [];
      return {
        name: x.o.display,
        layer: layer?.name ?? `${d.name} SEG ${x.o.display}`,
        layer_id: layer?.id ?? null,
        frames_present: h.frames ?? null,
        first_time: timeOf(d, h.first),
        last_time: timeOf(d, h.last),
        flag_counts: h.flag_counts ?? null,
        flagged: stretches.map((s: any) => ({ from: timeOf(d, s.from), to: timeOf(d, s.to), worst: timeOf(d, s.worst), flags: s.flags })),
        ...(h.stretches_truncated ? { flagged_truncated: true } : {}),
        ...(Array.isArray(h.edge_of_frame) && h.edge_of_frame.length ? { at_frame_edge: h.edge_of_frame.map((e: number[]) => [timeOf(d, e[0]), timeOf(d, e[1])]) } : {}),
        ...(h.dropped && h.dropped.frames > 0 ? { islands_removed: { frames: h.dropped.frames, parts: h.dropped.parts, area_px: h.dropped.area } } : {}),
        folder: x.dir,
      };
    });
    const layerNames = (d.auto ? outObjects.filter((o) => o.name === UNION_OBJ) : outObjects).map((o) => `'${o.layer}'`).join(", ");
    const notes = [
      ...(d.text ? [`SAM 3 (the ${SAM3_LICENSE.name}, ${SAM3_LICENSE.url}) found the instances; the score is its detection score on the frame each was first found (it does not change after; on clear objects 0.85-0.97 was measured, and a find near 0.5 may be a stray mask). faint is not raised for text instances; the other flags work as for a box.`] : []),
      "SAM decides which pixels are the object; its edge sits about 2 px inside a motion-blurred edge and gaps narrower than about 4 px are filled, so the SEG layer is not a final soft edge: ae_occluder_matte makes that edge against the clean surface from it.",
      "Flags: gap (absent between frames where it is present, unless it left and came back through the frame's edge), jump (the area changes by over 35% while it hardly moves), pop_spike (the outline flickers by more than its motion explains), faint (barely seen), islands (parts SAM was unsure of were removed from the matte, as much as a jump would be: the review sheet boxes the largest in yellow; if it was really part of the object, add an object point there with a `more` prompt, or run with clean false). at_frame_edge lists where it touches the frame's edge (not a fault); islands_removed counts the removed parts over the run.",
    ];
    const fixes = Array.isArray(r.corrections) ? (r.corrections as Array<{ object: number; frame: number; how: string }>) : [];
    if (fixes.some((c) => c.how !== "refined")) notes.push("This transformers could not refine a tracked frame's mask: the corrections marked 'memory' used that frame's memory without its mask, so a background click alone may do less there.");
    if (keptFolders.length) notes.push(`This run's earlier sequence folders are kept (undo and saved versions of the project may read them); delete them by hand once nothing needs them: ${keptFolders.join(", ")}.`);
    const result: Record<string, unknown> = {
      ok: true,
      tool: TOOL,
      state: "written",
      job_id: job.id,
      name: d.name,
      model: r.model ?? d.model,
      model_chosen: d.modelChosenBy,
      device: r.device ?? null,
      ...(typeof r.vram_peak_gb === "number" ? { vram_peak_gb: r.vram_peak_gb } : {}),
      frames: d.frames,
      range: [r4(d.f0 / d.fps), r4((d.f0 + d.frames - 1) / d.fps)],
      objects: outObjects,
      review_path: r.review_path ?? null,
      stats_path: r.stats_path ?? null,
      sequence_folder: d.segDir,
      ...(fixes.length ? { corrections: fixes.map((c) => ({ object: d.objects.find((o) => o.id === c.object)?.display ?? c.object, time: timeOf(d, c.frame), how: c.how })) } : {}),
      timing: { render: d.render, helper: r.timing ?? null },
      ...(d.estimate ? { estimate: d.estimate } : {}),
      write: written,
      ...(d.auto ? { auto: autoResult(d) } : {}),
      ...(d.text ? { instances: d.text.instances, found: d.text.found, layers_mode: d.text.layers } : {}),
      next: [
        d.text
          ? `Look at review_path: every instance the text found outlined in its own colour and labelled #id and score (kept ones solid, the others dotted and marked "(not kept)"), on frames spread over the shot. Check it is the right thing before using the layers; if not, run again with another select.`
          : `Look at review_path: the worst flagged frames (or frames spread over the shot), the matte's 50% edge in magenta and its soft band in cyan.`,
        `Keep what passes in front of a tracked surface in front of its new picture: ae_occluder_matte with seg_layer ${layerNames}${d.auto ? " (the union of every object), the same track and region" : ""}. As a holdout for tracking: ae_track_multi holdout_layers.`,
        flaggedAny
          ? "For a flagged stretch that is wrong, run again without job_id, replace_existing true, the same prompts plus a `more` prompt at its worst time."
          : "Nothing was flagged; still check the review sheet at the object's fastest motion.",
      ],
      notes,
    };
    return result;
  }

  /** A text run that ends without layers: the caller must choose, nothing was found, or nothing was kept. */
  function textOutcome(job: RunJob, t: TextRun): Record<string, unknown> {
    const d = job.data;
    const r = job.result as WorkerMessage & { review_path?: string | null; timing?: Record<string, unknown>; device?: string; vram_peak_gb?: number | null };
    const phrases = t.texts.map((x) => `"${x.text}"`).join(", ");
    const base = { tool: TOOL, job_id: job.id, name: d.name, model: "sam3", device: r.device ?? null, ...(typeof r.vram_peak_gb === "number" ? { vram_peak_gb: r.vram_peak_gb } : {}), frames: d.frames, instances: t.instances, found: t.found, review_path: r.review_path ?? null, timing: { render: d.render, helper: r.timing ?? null } };
    if (t.outcome === "needs_choice") {
      const n = t.instances.filter((i) => i.kept).length;
      return {
        ok: true,
        state: "needs_choice",
        needs_choice: true,
        ...base,
        message:
          `NEEDS A CHOICE: SAM 3 found ${n} instances of ${phrases} and no select was given, so nothing was written (no layers; the sequences were deleted). ` +
          `Look at review_path: every instance is outlined and labelled #id and score on several frames. Decide which one the shot needs, then run again (it renders and segments again, the same time) with select on that prompt: ` +
          `{ mode: "best", n: 1 } for the highest score, { mode: "nearest", point: {x, y}, time } for the one at a spot (comp px), { mode: "inside", box, time } for the one in a box, { mode: "ids", ids: [..] } for these instances (ids repeat on the same model and frames), or { mode: "all" } to keep every one (one layer each, or layers: "combined").`,
        next: ["Show or describe the review sheet to the user if the choice is not obvious from it: the wrong pick is the usual way a text prompt goes wrong."],
      };
    }
    if (t.outcome === "none_found") {
      return {
        ok: false,
        state: "done",
        error: "no_instances",
        ...base,
        message: `SAM 3 found nothing for ${phrases} in these frames. A text prompt works for things with a common name that are in view: try another word ("hand", "person", "screen"), a frame range where it shows, or draw a box or clicks for it (SAM 3 or SAM 2.1). Nothing was written.`,
      };
    }
    return {
      ok: false,
      state: "done",
      error: "no_instances_kept",
      ...base,
      message: `SAM 3 found instances of ${phrases}, but min_score, the box or select kept none of them (see instances: dropped_because, and review_path, which outlines every candidate). Nothing was written. Loosen the choice and run again.`,
    };
  }

  async function respond(job: RunJob, args: AeSegmentArgs, ctx: ToolContext, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const d = job.data;
    if (job.state === "running") {
      return {
        ok: true,
        state: "running",
        job_id: job.id,
        frames: d.frames,
        progress: progressOf(job),
        message: `SAM is segmenting ${d.frames} frames in the background (After Effects is free). Call ae_segment again with job_id "${job.id}" and expect to wait for it and write the layers.${d.estimate ? ` ${d.estimate.message}` : ""}`,
        ...(d.estimate ? { estimate: d.estimate } : {}),
        ...extra,
      };
    }
    if (job.state !== "done") {
      const err = job.error ?? { code: "failed", message: "the run failed" };
      let hint = "";
      if (err.code === "model_missing") hint = " ae_segment_setup { action: \"install\", models: [...] } fetches weights into the managed runtime (with user_confirmed, after the user agreed in the chat; status gives the size). SAM 3 is the exception: the person installs it in the panel's settings (SAM 3), no tool does.";
      if (err.code === "cancelled") hint = " Its partial sequences were deleted.";
      return { ok: false, state: job.state, job_id: job.id, error: err.code, message: `${err.message}${hint}`, ...extra };
    }
    if (d.final) return { ...d.final, already_written: true };
    if (d.text?.outcome) {
      const res = textOutcome(job, d.text);
      discard(job);
      jobs.release(job.id);
      return { ...res, ...extra };
    }
    if (!d.writing) {
      // A cancel that came in as the helper finished: the run was cancelled, whichever call sees it done first.
      if (d.cancelRequested) {
        discard(job);
        jobs.release(job.id);
        return { ok: false, state: "done", job_id: job.id, error: "cancelled", cancelled: true, written: false, message: "A cancel was requested as the run finished: nothing was written, and its sequences were deleted. Start the run again without job_id.", ...extra };
      }
      // A continuation's replace_existing wins over the one the run was started with (a write refused for layers of this name, or for another reason, can be tried again).
      if (args.replace_existing !== undefined) d.replaceExisting = args.replace_existing;
      d.writing = writeRun(job, args, ctx).then(
        (res) => {
          if (res.ok === true) {
            d.final = res;
            jobs.release(job.id);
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

  /**
   * A new run. The AI models folder it runs in cannot be moved while it runs: refused while a move is under way
   * (folder_moving), and the folder is held (activity.ts beginRootUse) from here until the job ends in any way, or
   * until this call returns without starting one.
   */
  async function newRun(args: AeSegmentArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const rt = runtimeOf(ctx);
    if (!rt.ok) return { ok: false, error: rt.error, message: rt.message, missing: rt.missing };
    const moving = moveRefusal(rt.runtime.root);
    if (moving) return { ok: false, error: "folder_moving", message: `${moving} Nothing was started.` };
    const jobId = newSegJobId();
    const endUse = beginRootUse(rt.runtime.root, `ae_segment job ${jobId}`);
    const held = { job: false };
    try {
      return await startRun(args, ctx, rt, jobId, endUse, held);
    } finally {
      if (!held.job) endUse();
    }
  }

  async function startRun(args: AeSegmentArgs, ctx: ToolContext, rt: { ok: true; runtime: SegmentRuntime }, jobId: string, endUse: () => void, held: { job: boolean }): Promise<Record<string, unknown>> {
    const compId = args.comp_id as number;
    const prompts = args.prompts ?? null;
    const worker = workerFor(rt.runtime, ctx);
    let probe: ProbeInfo;
    try {
      probe = await worker.start();
    } catch (err) {
      return startFailure(err, rt.runtime);
    }
    // the call's model, the setting's, else sam3 when installed and usable on a GPU, else large (the helper's probe default is not used)
    const hasText = (prompts ?? []).some((p) => p.text !== undefined);
    // The install's record of SAM 3's self-test (none for a runtime the installer did not make).
    const installed = await readState(path.join(rt.runtime.root, "state.json"));
    const chosen = chooseModel(args.model ?? ctx.settings?.get().segment.model, probe, hasText, installed?.sam3?.selftest ?? null);
    if (!chosen.ok) return { ok: false, error: chosen.error, message: chosen.message };
    const model = chosen.model;
    if (model !== "sam3" && (SEGMENT_MODEL_NAMES as readonly string[]).includes(model) && probe.models && probe.models[model] === false) {
      const have = Object.entries(probe.models).filter(([, v]) => v).map(([k]) => k);
      return {
        ok: false,
        error: "model_missing",
        message: `The ${model} weights are not in the helper's model cache (${probe.hf_home ?? "?"}).${have.length ? ` It has: ${have.join(", ")} (pass model).` : ""} ae_segment_setup { action: "install", models: ["${model}"] } fetches them into the managed runtime (with user_confirmed, after the user agreed in the chat; status gives the size).`,
      };
    }
    const dir = jobDir(rt.runtime.root, jobId);
    const framesDir = path.join(dir, "frames");
    const name = args.name ?? (prompts ? prompts[0].name : AUTO_NAME);
    const label = `${TOOL}(${compId})`;
    const dropRender = () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // housekeeping
      }
    };
    const run = await compPlateRun<Prep, Body>(ctx, {
      toolName: TOOL,
      label,
      compId,
      expect: args.expect,
      hide: args.hide_layers,
      anyPixelAspect: true,
      maxRenders: MAX_FRAMES + 10,
      maxSeconds: args.max_seconds,
      prepare: async (opId, info: CompHostInfo) => {
        const comp = { id: info.comp.id, name: info.comp.name, width: info.comp.width, height: info.comp.height };
        try {
          const plan = planFrameTimes({
            fps: info.comp.fps,
            duration: info.comp.duration,
            workStart: info.comp.work_area_start,
            workDuration: info.comp.work_area_duration,
            start: args.start,
            end: args.end,
            step: 1,
            maxFrames: MAX_FRAMES,
          });
          const fps = info.comp.fps;
          const f0 = Math.round(plan.times[0] * fps);
          const objects = prompts ? helperObjects(prompts, { fps, f0, n: plan.times.length, width: info.comp.width, height: info.comp.height }) : [];
          // from_occluders: the track, the region and the frames its detection reads, refused here as ae_occluder_matte refuses them.
          const auto = args.from_occluders ? await prepareAuto(ctx, opId, info, args.from_occluders, plan.times) : null;
          const plates = platesFolderFor(args.expect.project_path);
          const read = await readHost<SegmentRead>(ctx, opId, "read", "segmentRead", { comp_id: compId, name, folder_name: SEG_FOLDER_NAME });
          if (read.layers.length && !args.replace_existing) {
            throw new PlanarError("bad_args", `${read.layers.map((l) => `'${l.name}'`).join(", ")} ${read.layers.length === 1 ? "is" : "are"} already in the comp: pass replace_existing (they and their sequences go), or another name.`);
          }
          const hide = [...read.seg_layers, ...read.occluder_layers].filter((l) => l.enabled);
          // what the render switches off: those, and the hide_layers that were on (with video)
          const asked = info.hidden.filter((l) => l.enabled !== false && l.has_video !== false && !hide.some((x) => x.id === l.id));
          const off = [...hide, ...asked].sort((a, b) => a.index - b.index).map((l) => l.name);
          return {
            prep: { name, fileBase: fileSafe(name), fps, f0, times: plan.times, objects, plates, pixelAspect: Number(info.comp.pixel_aspect) || 1, width: info.comp.width, height: info.comp.height, hidden: off, auto },
            hideIds: hide.map((l) => l.id),
          };
        } catch (err) {
          if (err instanceof PlanarError) return { refuse: { ok: false, error: err.code, message: err.message, comp } };
          throw err;
        }
      },
      body: async (env, prep) => {
        fs.mkdirSync(framesDir, { recursive: true });
        const t0 = Date.now();
        let size: Body["size"] = null;
        for (let i = 0; i < prep.times.length; i++) {
          if (env.budget.exhausted()) return { rendered: i, budget: true, seconds: (Date.now() - t0) / 1000, size };
          const shot = await captureCompFrame({ ctx: env.ctx, opId: env.opId, compId: env.plateId, time: prep.times[i], frameIndex: i, framesDir: env.framesDir, toolName: TOOL });
          env.budget.spend();
          if (!size) size = pngSize(shot.path);
          // AE's own PNG, as it is: decoding and writing it again would hold the queue longer than the render.
          moveFile(shot.path, path.join(framesDir, frameName(i)));
          await yieldLoop();
        }
        return { rendered: prep.times.length, budget: false, seconds: (Date.now() - t0) / 1000, size };
      },
    }).catch((err: unknown) => {
      // The body may have rendered frames before it threw: nothing will use them.
      dropRender();
      throw err;
    });
    if (run.refused) {
      dropRender();
      return run.refused;
    }
    const tail = { temp_comp: run.temp ? { copy_removed: run.temp.removed, ...(run.temp.error ? { error: run.temp.error } : {}) } : null, checkpoint: run.checkpoint, receipt: run.receipt, ...run.sessionFields };
    const prep = run.prep;
    const body = run.value;
    if (!body) {
      dropRender();
      return { ok: false, error: "render_failed", message: run.bodyError ?? "the frames were not rendered", ...tail };
    }
    const n = prep.times.length;
    if (body.budget) {
      dropRender();
      const fit = Math.max(1, Math.floor(body.rendered * 0.9));
      return {
        ok: false,
        error: "render_budget",
        message: `Rendered ${body.rendered} of ${n} frames in ${args.max_seconds} s, the most one call renders for (it holds the AE queue). Narrow start / end to about ${fit} frames per run${args.max_seconds < 540 ? " or raise max_seconds (up to 540)" : ""}.`,
        rendered: body.rendered,
        frames: n,
        ...tail,
      };
    }
    let segDir: string;
    try {
      segDir = freshSegFolder(prep.plates, prep.fileBase, jobId, { name: prep.name, comp_id: compId });
    } catch (err) {
      dropRender();
      return { ok: false, error: err instanceof PlanarError ? err.code : "failed", message: errMessage(err), ...tail };
    }
    const w = body.size?.width ?? prep.width;
    const payload: Record<string, unknown> = {
      frames_dir: framesDir,
      model,
      // Prompts are comp px; the helper scales them to the frames when AE rendered another size.
      size: [prep.width, prep.height],
      objects: prep.objects.map((o) => (o.text ? { id: o.id, name: o.name, text: o.text.text, ...(o.text.region ? { region: o.text.region } : {}), ...(o.text.select ? { select: o.text.select } : {}), ...(o.text.min_score !== undefined ? { min_score: o.text.min_score } : {}) } : { id: o.id, name: o.name, prompts: o.prompts })),
      ...(hasText ? { max_instances: args.max_instances ?? 8 } : {}),
      outputs: [{ kind: "matte_rgba", dir: path.join(segDir, "{obj}"), base: `${prep.fileBase}_{obj}`, lo: MATTE_LO, hi: MATTE_HI }],
      // the helper cleans by default
      ...(args.clean === false ? { clean: false } : {}),
      review: { path: path.join(dir, "review.png"), tiles: 6 },
      stats_path: path.join(dir, "stats.json"),
    };
    const renderInfo = { frames: n, seconds: Math.round(body.seconds * 10) / 10, size: body.size ?? null, hidden_layers: prep.hidden, ...(w !== prep.width ? { scaled_prompts: true } : {}) };
    const job: RunJob = jobs.create<RunData, WorkerMessage>(
      "segment",
      {
        projectPath: args.expect.project_path,
        compId,
        name: prep.name,
        fileBase: prep.fileBase,
        objects: prep.objects,
        fps: prep.fps,
        f0: prep.f0,
        frames: n,
        pixelAspect: prep.pixelAspect,
        replaceExisting: args.replace_existing === true,
        root: rt.runtime.root,
        jobDir: dir,
        framesDir,
        segDir,
        plates: prep.plates,
        model,
        modelChosenBy: chosen.chosen_by,
        estimate: probe.device === "cpu" ? cpuEstimate(model, n, correctionPassFrames(prep.objects), prep.auto !== null) : null,
        render: renderInfo,
        worker,
        requestId: null,
        cancelRequested: false,
        writing: null,
        final: null,
        timeoutMs: requestTimeoutMs(n, correctionPassFrames(prep.objects), prep.auto !== null, probe.device),
        writeMaybeApplied: false,
        auto: prep.auto ? newAutoRun(prep.auto, prep.times, prep.width, prep.height) : null,
        text: hasText ? { layers: args.layers ?? "separate", texts: prep.objects.map((o) => ({ name: o.name, display: o.display, text: o.text?.text ?? "" })), outcome: null, instances: [], found: {}, needsChoice: [] } : null,
      },
      jobId
    );
    // From here the job owns the folder's hold: it ends when the job leaves "running" (done, failed, cancelled or discarded).
    held.job = true;
    const stopWatching = jobs.onUpdate(() => {
      if (jobs.get(job.id)?.state === "running") return;
      stopWatching();
      endUse();
    });
    if (prep.auto) startAuto(job, payload, { jobs, discard: () => discard(job) });
    else launch(job, payload);
    await jobs.wait(job.id, args.wait_s);
    return respond(job, args, ctx, { render: renderInfo, ...tail });
  }

  return [
    {
      name: TOOL,
      description:
        "Segment objects in a shot (a hand, a person, a pole, a car) with SAM 3 or SAM 2.1, run on this machine: nothing is uploaded. Give each object a box or a few clicks on one frame (comp px, `time` in comp seconds); SAM follows it through the range, forwards and backwards, and finds where it enters and leaves. " +
        "A thing that has a name is better prompted by name: `text` (\"the hand\", \"phone screen\"; SAM 3 only) finds EVERY instance of it in the shot, tracks each and writes one SEG layer per kept instance ('<name> SEG <object> <id>'; layers: 'combined' for one union layer per phrase). The result lists every instance found with its score and the frames it is on, and review_path outlines and labels each (#id score) on several frames: look at it, the wrong pick is the usual mistake. A `box` on a text prompt only limits where instances are accepted. `select` says which to keep (all, best n by score, nearest a point, inside a box, ids). When several instances come back and you gave no select, nothing is written: the answer is needs_choice, first thing, with the instances listed and what to pass; the call costs the same again. Nothing found: no_instances. A box or clicks are for a thing that has no name. " +
        "Which model: `model`, else the segment.model setting, else SAM 3 when it is installed and runs on this machine's GPU, else SAM 2.1 large. SAM 3 is installed only by the person, in the panel (settings → SAM → tick Meta's licence for SAM 3 → Install, or Add SAM 3; no Hugging Face account): tell them that and never try to install it. Its download needs an NVIDIA GPU (Apple GPUs are refused, the CPU is slow); a text prompt without it is refused (text_needs_sam3) saying what is missing. " +
        "No clicks for what passes in front of a tracked surface (a person past a truck's side, a hand over a screen): `from_occluders` {track, region} instead of prompts runs ae_occluder_matte's detection on the rendered frames (every sample_every-th, at most 64), prompts each object it finds on the frame where it shows best, checks SAM's result against the detection and runs once more with prompts where SAM missed something; switch the new picture over the surface off with hide_layers. Its result's `auto` says what was found, left out and added, and it adds '<name> SEG all' (every object in one matte) for ae_occluder_matte's seg_layer. The detection takes seconds per sampled frame, so expect to call again with job_id. " +
        "The comp is rendered (from a temporary copy with earlier SEG layers, ae_occluder_matte's layers and `hide_layers` off), then segmented in the background: the call waits up to wait_s (default 45) and otherwise returns state 'running' and a job_id; call again with job_id (and expect) to wait and write. " +
        "The write imports one PNG sequence per object (white, the matte as straight alpha) from 'Chroma/MCP/<project> plates/<name> seg/<obj>/' into the project folder 'Chroma MCP' and adds '<name> SEG <obj>' layers at the top of the comp, switched off, in one undo step with a read-back. A run again writes a fresh folder; with replace_existing the earlier layers and their sequences go. " +
        "The result gives per object where it is (first_time, last_time), the flagged stretches (gap, jump, pop_spike, faint, islands) and review_path, a sheet of the worst frames to look at. A flagged stretch is fixed by running again with a `more` prompt at its worst time: it refines the mask the track already has there, so a single background click cuts a leak off. Parts of a matte SAM is unsure of (stray bits of background) are removed unless clean is false. " +
        "SAM's edge is not a final soft edge (it sits about 2 px inside motion blur): pass the layer to ae_occluder_matte as seg_layer, which makes the edge against the clean surface, or use it as a holdout. " +
        "Needs the local segmentation runtime: ae_segment_setup installs it (status first, then install only with user_confirmed after the user agreed in the chat), or the segment.python setting in the server's settings.json points at a Python of the user's with torch, transformers>=5.25,<6, numpy and pillow; plus the SAM 2.1 weights. Without it the answer is segment_runtime_missing with what to do, without the weights model_missing. A saved project is needed. At most 3000 frames a run; the render holds the AE queue up to max_seconds. " +
        "Without a supported GPU it runs on the CPU, about 9 s a frame: the answer then carries `estimate` (the run's time), to tell the user before waiting on it. A smaller SAM 2.1 model (tiny, small, base-plus) is faster with rougher edges: only when the user asks for it. " +
        AGENT_SAFETY_GUIDANCE,
      schema: AeSegmentSchema,
      handler: async (args: AeSegmentArgs, ctx: ToolContext) => {
        try {
          if (args.job_id !== undefined) {
            const job = jobs.get<RunData, WorkerMessage>(args.job_id) as RunJob | undefined;
            if (!job) return { ok: false, error: "unknown_job", message: `No ae_segment run ${args.job_id} (runs live in memory until the panel restarts). Start it again without job_id.` };
            if (job.data.projectPath !== args.expect.project_path) {
              return { ok: false, error: "guard", message: `Run ${job.id} belongs to ${job.data.projectPath}, not ${args.expect.project_path}. Open that project, or start a new run.` };
            }
            if (args.cancel) {
              if (job.state === "running") {
                job.data.cancelRequested = true;
                if (job.data.requestId) job.data.worker.cancel(job.data.requestId);
                await jobs.wait(job.id, Math.min(args.wait_s, 15));
              }
              // A cancel never writes: a run that finished before it stays unwritten until a call without cancel.
              if (job.state === "done") {
                if (!job.data.final && job.data.cancelRequested) {
                  discard(job);
                  jobs.release(job.id);
                  return { ok: true, state: "done", job_id: job.id, cancelled: true, written: false, message: "The run finished as the cancel arrived; nothing is written, and its sequences were deleted. Start the run again without job_id." };
                }
                return job.data.final
                  ? { ok: true, state: "written", job_id: job.id, cancelled: false, message: "The run had already been written; cancel changes nothing (its layers are in the comp: undo that step in After Effects to remove them)." }
                  : { ok: true, state: "done", job_id: job.id, cancelled: false, written: false, message: "The run had already finished; nothing was written. Call again with this job_id without cancel to write its layers, or leave it." };
              }
              return respond(job, args, ctx);
            }
            await jobs.wait(job.id, args.wait_s);
            return respond(job, args, ctx);
          }
          return await newRun(args, ctx);
        } catch (err) {
          if (err instanceof PlanarError) return { ok: false, error: err.code, message: err.message };
          throw err;
        }
      },
    },
  ];
}

export const segmentTools: ToolDefinition<any>[] = createSegmentTools();
