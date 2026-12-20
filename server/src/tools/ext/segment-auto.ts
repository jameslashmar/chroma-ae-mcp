/**
 * server/src/tools/ext/segment-auto.ts
 *
 * ae_segment `from_occluders`: SAM prompted with no clicks, from what ae_occluder_matte's own detection finds in front
 * of a tracked surface ("replace the truck side, a woman walks in front"). segment.ts calls this at three points:
 * prepareAuto inside the render lease (the track, the region, the sampled frames; refusals before any render),
 * startAuto instead of a plain helper run once the frames are rendered, and autoResult / autoLayerObjects when the
 * layers are written.
 *
 * The run, in the background after the lease (After Effects is free; each sampled frame costs seconds of CPU):
 * 1. Detection on the frames the render already wrote for SAM (decoded from their PNGs, never rendered again): the
 *    clean look from the sampled frames (occluder.ts cleanLook, clean_frames first), then on the same frames the
 *    score and the matte (scoreFrame + occluderMatte), as ae_occluder_matte detects without seg_layer (only the
 *    surface the clean look covers, the frame's edge as outline where it cuts the surface off).
 * 2. Prompts from those detections (occluder-prompts.ts: partsOfSample on each frame as it is scored, then
 *    buildPrompts; what autoPrompts does, without holding every frame's matte and score at once). Their frames are
 *    the helper's frame indices already (sample i is the run's frame i).
 * 3. The helper's first pass. Then coverageCheck against its mattes (alpha 0.5 and over, i.e. p >= 0.2) on the
 *    sampled frames; when it adds prompts (an appearance SAM lost, an object the first prompts missed), one more pass
 *    with the extended set, into the same folders. No third pass: what is still uncovered is reported.
 * 4. '<name> SEG all': per frame the larger alpha of every object's matte (a copy where one object only can be
 *    there; an empty frame where none), so ae_occluder_matte takes one seg_layer.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { z } from "zod";
import type { SegJob, SegmentJobs } from "../../segment/jobs.js";
import { frameName } from "../../segment/paths.js";
import { SegmentWorkerError, type WorkerMessage } from "../../segment/worker.js";
import type { ToolContext } from "../common.js";
import { decodePngFile } from "./frames.js";
import { occluderMatte } from "./occluder-math.js";
import { buildPrompts, coverageCheck, partsOfSample, type CoverageResult, type PromptGeometry, type PromptPlan, type SampleParts, type SegPromptSet } from "./occluder-prompts.js";
import { AeOccluderMatteSchema, boxOf, cleanLook, cleanLookSamples, persistNear, sampleOf, scoreFrame, type Box, type Sample } from "./occluder.js";
import { hAt, refTimeFor, regionPolygon, resolveTrack, type HostInfo } from "./patchfit.js";
import type { PlanarTrack } from "./planar-math.js";
import { PlanarError } from "./planar.js";
import type { HelperObject, HelperPrompt, SegmentWorkerLike } from "./segment.js";

type Pt = [number, number];

/** The clean look and the detection read at most this many sampled frames (spread over the range beyond it): each costs seconds of CPU (4-9 s on HCW's 1280-wide plates) and holds the region's pixels in memory. */
export const MAX_AUTO_SAMPLES = 64;
/** The longest list the result shows (dropped, uncovered, a prompt's corrections); a longer one carries its total and truncated: true. */
const MAX_LISTED = 8;
/** The union layer's object: '<name> SEG all'. */
export const UNION_OBJ = "all";
/** The run's name when none is given: '<this> SEG occluder 1', '<this> SEG all'. */
export const AUTO_NAME = "in front";
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const yieldLoop = (): Promise<void> => new Promise<void>((r) => setImmediate(r));
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const pad5 = (i: number): string => String(i).padStart(5, "0");

// ---------- schema ----------

const occ = AeOccluderMatteSchema.shape;

export const FromOccludersSchema = z
  .object({
    track: occ.track.describe("The surface's planar track (as ae_occluder_matte's `track`: a track_id from ae_track_multi, or nulls, a corner pin, a tracker): it carries the surface's clean look into every sampled frame."),
    region: occ.region.describe("The surface at ref_time, comp px (as ae_occluder_matte's `region`): what passes in front of it is found and prompted. Leave out what is not the surface (a wheel well, a window)."),
    ref_time: occ.ref_time,
    clean_frames: occ.clean_frames,
    sample_every: occ.sample_every.describe(`Every Nth frame of the range is read for the clean look and the detection (at most ${MAX_AUTO_SAMPLES} frames, spread over a longer range). Default 4.`),
    max_objects: z.number().int().min(1).max(8).default(6).describe("Most objects prompted, the largest first (the rest are reported as dropped). Default 6."),
  })
  .describe(
    "Instead of prompts: find what passes in front of a tracked surface and prompt SAM with it, no clicks. ae_occluder_matte's own detection (the colour difference against the surface's clean look, carried by the track) runs on the frames rendered for SAM; each object it finds gets a box and points on the sampled frame where it shows best (one per appearance); after SAM's pass, detected parts SAM did not cover become more prompts for one more pass. Same rules as ae_occluder_matte for track, region, ref_time, clean_frames and sample_every."
  );

export type FromOccludersArgs = z.infer<typeof FromOccludersSchema>;

// ---------- prepare (inside the render lease) ----------

export interface AutoPrep {
  track: PlanarTrack;
  polyRef: Pt[];
  refBox: Box;
  refTime: number;
  /** The run's frame indices that are read (the clean look's and the detection's), ascending. */
  at: number[];
  /** Per entry of `at`: inside clean_frames; null without them. */
  cleanSet: boolean[] | null;
  sampleEvery: number;
  /** Sampled frames before the cap (every sample_every-th that the track places). */
  wanted: number;
  maxObjects: number;
}

/**
 * The track, the region and the frames to read, with ae_occluder_matte's rules (patchfit.ts resolveTrack, occluder.ts
 * cleanLookSamples): refuses (PlanarError) before anything renders. `times` are the run's frames, comp seconds.
 */
export async function prepareAuto(ctx: ToolContext, opId: string, info: Pick<HostInfo, "comp">, fo: FromOccludersArgs, times: number[]): Promise<AutoPrep> {
  const fps = info.comp.fps > 0 ? info.comp.fps : 24;
  const last = Math.max(0, Math.round(info.comp.duration * fps) - 1);
  const asked = refTimeFor(fo.track, fo.ref_time);
  // As planFrameTimes places it (on the frame grid, in the comp), without adding it to the frames SAM reads.
  const refTime = asked === undefined ? times[0] : Math.max(0, Math.min(last, Math.round(asked * fps))) / fps;
  const track = await resolveTrack(ctx, opId, info, fo.track, refTime);
  if (!track) throw new PlanarError("bad_args", "from_occluders needs a track: the surface's look is carried by it.");
  const polyRef = regionPolygon(fo.region) as Pt[];
  const refBox = boxOf(polyRef, 24, info.comp.width, info.comp.height);
  const wanted = times.filter((t, i) => i % fo.sample_every === 0 && hAt(track, t)).length;
  const { at, cleanSet } = cleanLookSamples(times, track, fo.sample_every, fo.clean_frames, MAX_AUTO_SAMPLES);
  return { track, polyRef, refBox, refTime, at, cleanSet, sampleEvery: fo.sample_every, wanted, maxObjects: fo.max_objects };
}

// ---------- the run ----------

/** What the run keeps for the result (segment.ts RunData.auto). */
export interface AutoRun {
  prep: AutoPrep;
  /** The run's frames, comp seconds (frame i is times[i]). */
  times: number[];
  width: number;
  height: number;
  /** Filled as the run goes. */
  read?: { frames: number; untracked: number; parts: number };
  plan?: Pick<PromptPlan, "objects" | "dropped" | "notes">;
  firstPrompts?: SegPromptSet;
  finalPrompts?: SegPromptSet;
  coverage?: Pick<CoverageResult, "added" | "uncovered" | "checked" | "covered" | "notes"> & { secondPass: boolean; after?: { checked: number; covered: number; uncovered: number } };
  union?: { dir: string; base: string; first: number | null; last: number | null; frames: number };
  notes: string[];
}

export function newAutoRun(prep: AutoPrep, times: number[], width: number, height: number): AutoRun {
  return { prep, times, width, height, notes: [] };
}

/** The fields of segment.ts's RunData the run reads and sets. */
export interface AutoJobData {
  name: string;
  fileBase: string;
  objects: HelperObject[];
  fps: number;
  f0: number;
  frames: number;
  framesDir: string;
  segDir: string;
  worker: SegmentWorkerLike;
  requestId: string | null;
  cancelRequested: boolean;
  /** The helper's deadline for one pass (segment.ts requestTimeoutMs); none when left out. */
  timeoutMs?: number;
  auto: AutoRun | null;
}

export type AutoJob = SegJob<AutoJobData, WorkerMessage>;

export interface AutoDeps {
  jobs: SegmentJobs;
  /** Removes the run's partial sequences (segment.ts discard). */
  discard: () => void;
}

class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

/** The helper's objects from a prompt set (the prompts' frames are the run's frame indices). */
export function helperObjectsOf(set: SegPromptSet): HelperObject[] {
  return set.objects.map((ob) => ({
    id: ob.id,
    name: ob.name,
    display: ob.name,
    prompts: ob.prompts.map((p): HelperPrompt => ({ frame: p.frame, ...(p.box ? { box: [p.box[0], p.box[1], p.box[2], p.box[3]] as [number, number, number, number] } : {}), ...(p.points.length ? { points: p.points.map((q): [number, number] => [q[0], q[1]]), labels: [...p.labels] } : {}) })),
  }));
}

/**
 * The occluder's detection on the run's sampled frames, from their PNGs: the clean look, then per frame the score,
 * the matte and its parts. Samples with no part keep no pixels (coverageCheck and the prompts skip them).
 */
export async function detectOccluders(o: {
  framesDir: string;
  times: number[];
  prep: Pick<AutoPrep, "track" | "polyRef" | "refBox" | "at" | "cleanSet" | "maxObjects">;
  width: number;
  height: number;
  tick?: () => Promise<void>;
  progress?: (phase: string, done: number, total: number) => void;
}): Promise<{ samples: SampleParts[]; plan: PromptPlan; untracked: number; parts: number }> {
  const { prep, width: W, height: Hc } = o;
  const tick = o.tick ?? yieldLoop;
  const rb = prep.refBox;
  const n = prep.at.length;
  const sampled: Array<Sample | null> = [];
  const frames: number[] = [];
  const times: number[] = [];
  const clean: boolean[] = [];
  let untracked = 0;
  for (let k = 0; k < n; k++) {
    const i = prep.at[k];
    const H = hAt(prep.track, o.times[i]);
    const s = H ? sampleOf(decodePngFile(path.join(o.framesDir, frameName(i))), H, rb, prep.polyRef, W, Hc) : null;
    if (s) {
      sampled.push(s);
      frames.push(i);
      times.push(o.times[i]);
      clean.push(prep.cleanSet ? prep.cleanSet[k] : false);
    } else untracked++;
    o.progress?.("clean look", k + 1, n);
    await tick();
  }
  const geom: PromptGeometry = { width: W, height: Hc, region: prep.polyRef };
  if (sampled.length < 3) return { samples: [], plan: { ...buildPrompts([], geom), notes: [`Only ${sampled.length} sampled frame(s) could be placed by the track: nothing was looked for.`] }, untracked, parts: 0 };
  const look = await cleanLook(sampled as Sample[], prep.polyRef, rb, tick, prep.cleanSet && clean.some(Boolean) ? clean : null, null);
  // The reference-box px some sampled frame showed, as ae_occluder_matte scores: elsewhere the look is a fill.
  const seen = new Uint8Array(rb.w * rb.h);
  for (const s of sampled) if (s) for (let i = 0; i < seen.length; i++) if (s.valid[i]) seen[i] = 1;
  let unseen = 0;
  // The look is made: the samples' reference-box pixels go, their frame crops stay for the score.
  for (const s of sampled) if (s) s.planes = [];
  const out: SampleParts[] = [];
  let parts = 0;
  for (let k = 0; k < sampled.length; k++) {
    const s = sampled[k] as Sample;
    const fsc = scoreFrame(s.fc, look.clean, persistNear(look, times, times[k]), rb, seen);
    const fb = s.fc.fb;
    const fg = occluderMatte(fsc.score, fb.w, fb.h, fsc.m.region, fsc.m.edge, fsc.m.border, { cut: fsc.m.cut }).fg;
    if (fsc.m.hiddenPx) unseen++;
    sampled[k] = null;
    const sp = partsOfSample({ frame: frames[k], H: s.fc.H, matte: fg, score: fsc.score, box: fb }, geom, { maxObjects: prep.maxObjects });
    if (!sp) untracked++;
    else {
      parts += sp.parts.length;
      out.push(sp.parts.length ? sp : { ...sp, inside: new Uint8Array(0), detected: new Uint8Array(0) });
    }
    o.progress?.("detect", k + 1, sampled.length);
    await tick();
  }
  const plan = buildPrompts(out, geom, { maxObjects: prep.maxObjects });
  if (untracked) plan.notes.push(`${untracked} sampled frame(s) have no track: nothing was looked for there.`);
  if (unseen) plan.notes.push(`${unseen} sampled frame(s) show surface the clean look does not cover (out of frame at ref_time, in view later): nothing was looked for there. A ref_time with all of the surface in view covers it.`);
  return { samples: out, plan, untracked, parts };
}

export interface MatteSource {
  dir: string;
  base: string;
  /** The frames the object is present on, from the helper's summary (undefined: not said, read every file). */
  first: number | null | undefined;
  last: number | null | undefined;
}

/** Where each object's matte sequence is, from the helper's answer (its outputs, else the folder it was asked for). */
export function matteSources(result: WorkerMessage, objects: HelperObject[], segDir: string, fileBase: string): Map<number, MatteSource> {
  const helperObjs = Array.isArray(result.objects) ? (result.objects as Array<Record<string, any>>) : [];
  const out = new Map<number, MatteSource>();
  for (const o of objects) {
    const h = helperObjs.find((x) => x.id === o.id) ?? {};
    const m = (Array.isArray(h.outputs) ? h.outputs : []).find((x: any) => x.kind === "matte_rgba");
    const num = (v: unknown) => (typeof v === "number" ? v : v === null ? null : undefined);
    out.set(o.id, { dir: m?.dir ?? path.join(segDir, o.name), base: m?.base ?? `${fileBase}_${o.name}`, first: num(h.first), last: num(h.last) });
  }
  return out;
}

const outside = (s: MatteSource, i: number): boolean => s.first === null || (typeof s.first === "number" && typeof s.last === "number" && (i < s.first || i > s.last));

/**
 * SAM's mask of an object on a frame, comp px (1 where the matte's alpha is 0.5 or more: p >= 0.2, the helper's
 * cut); null where SAM has nothing (a frame outside the object's present range has an empty matte: SAM sets an absent
 * object's mask to -1024). A matte of another size (AE rendered the comp at another resolution) is read nearest.
 */
export function samMaskReader(sources: Map<number, MatteSource>, W: number, Hc: number): (id: number, frame: number) => Uint8Array | null {
  return (id, frame) => {
    const s = sources.get(id);
    if (!s || outside(s, frame)) return null;
    const file = path.join(s.dir, `${s.base}_${pad5(frame)}.png`);
    if (!fs.existsSync(file)) return null;
    const png = PNG.sync.read(fs.readFileSync(file));
    const m = new Uint8Array(W * Hc);
    if (png.width === W && png.height === Hc) {
      for (let i = 0; i < m.length; i++) m[i] = png.data[i * 4 + 3] >= 128 ? 1 : 0;
    } else {
      const sx = png.width / W;
      const sy = png.height / Hc;
      for (let y = 0; y < Hc; y++) {
        const Y = Math.min(png.height - 1, Math.floor((y + 0.5) * sy));
        for (let x = 0; x < W; x++) m[y * W + x] = png.data[(Y * png.width + Math.min(png.width - 1, Math.floor((x + 0.5) * sx))) * 4 + 3] >= 128 ? 1 : 0;
      }
    }
    return m;
  };
}

/**
 * The union of matte sequences into `dir`/<base>_00000.png on: per frame the larger alpha (RGBA, white). Where one
 * source only can be present the frame is a copy of its file, where none an empty frame; only frames where two or
 * more can be are decoded. Returns where the union can be present (the sources' present ranges, joined).
 */
export async function writeUnionSequence(o: { sources: MatteSource[]; frames: number; dir: string; base: string; tick?: () => Promise<void>; isCancelled?: () => boolean }): Promise<{ first: number | null; last: number | null; frames: number; decoded: number }> {
  fs.mkdirSync(o.dir, { recursive: true });
  const fileOf = (s: MatteSource, i: number) => path.join(s.dir, `${s.base}_${pad5(i)}.png`);
  let size: { width: number; height: number } | null = null;
  for (const s of o.sources) {
    for (let i = 0; i < o.frames && !size; i++) {
      const f = fileOf(s, i);
      if (fs.existsSync(f)) {
        const p = PNG.sync.read(fs.readFileSync(f));
        size = { width: p.width, height: p.height };
      }
    }
    if (size) break;
  }
  if (!size) throw new Error("no object has a matte file to join");
  const blank = (() => {
    const png = new PNG({ width: size.width, height: size.height });
    for (let i = 0; i < png.data.length; i += 4) {
      png.data[i] = png.data[i + 1] = png.data[i + 2] = 255;
      png.data[i + 3] = 0;
    }
    return PNG.sync.write(png, { deflateLevel: 6, filterType: 1 });
  })();
  let first: number | null = null;
  let last: number | null = null;
  let present = 0;
  let decoded = 0;
  for (let i = 0; i < o.frames; i++) {
    if (o.isCancelled?.()) throw new Cancelled();
    const dest = path.join(o.dir, `${o.base}_${pad5(i)}.png`);
    const on = o.sources.filter((s) => !outside(s, i) && fs.existsSync(fileOf(s, i)));
    if (on.length) {
      first = first ?? i;
      last = i;
      present++;
    }
    if (!on.length) fs.writeFileSync(dest, blank);
    else if (on.length === 1) fs.copyFileSync(fileOf(on[0], i), dest);
    else {
      const png = new PNG({ width: size.width, height: size.height });
      const out = png.data;
      for (let k = 0; k < out.length; k += 4) out[k] = out[k + 1] = out[k + 2] = 255;
      for (const s of on) {
        const p = PNG.sync.read(fs.readFileSync(fileOf(s, i)));
        decoded++;
        if (p.width !== size.width || p.height !== size.height) throw new Error(`${fileOf(s, i)} is ${p.width}x${p.height}, the other mattes ${size.width}x${size.height}`);
        const a = p.data;
        for (let k = 3; k < out.length; k += 4) if (a[k] > out[k]) out[k] = a[k];
      }
      fs.writeFileSync(dest, PNG.sync.write(png, { deflateLevel: 6, filterType: 1 }));
      await (o.tick ?? yieldLoop)();
    }
    if (i % 50 === 49) await (o.tick ?? yieldLoop)();
  }
  return { first, last, frames: present, decoded };
}

/** One helper pass of the run, its progress mirrored into the job (with a prefix on the second pass). */
function helperPass(job: AutoJob, jobs: SegmentJobs, payload: Record<string, unknown>, prefix: string): Promise<WorkerMessage> {
  const d = job.data;
  d.requestId = null;
  return d.worker.segment(
    payload,
    (ev) => {
      if (ev.event === "progress") jobs.progress(job.id, { phase: `${prefix}${String(ev.phase ?? "")}`, done: Number(ev.done ?? 0), total: Number(ev.total ?? 0) });
    },
    (rid) => {
      d.requestId = rid;
      if (d.cancelRequested) d.worker.cancel(rid);
    },
    d.timeoutMs ? { timeoutMs: d.timeoutMs } : undefined
  );
}

const payloadFor = (base: Record<string, unknown>, objects: HelperObject[]) => ({ ...base, objects: objects.map((o) => ({ id: o.id, name: o.name, prompts: o.prompts })) });

/** Starts the run in the background (segment.ts calls it instead of its plain helper run). */
export function startAuto(job: AutoJob, base: Record<string, unknown>, deps: AutoDeps): void {
  void runAuto(job, base, deps);
}

async function runAuto(job: AutoJob, base: Record<string, unknown>, deps: AutoDeps): Promise<void> {
  const d = job.data;
  const a = d.auto as AutoRun;
  const { jobs } = deps;
  const dropFrames = () => {
    try {
      fs.rmSync(d.framesDir, { recursive: true, force: true });
    } catch {
      // housekeeping
    }
  };
  // As segment.ts launch: frames go first; a run that will not be written loses its sequences before the job ends.
  const end = (state: "done" | "failed" | "cancelled", out: { result?: WorkerMessage; error?: { code: string; message: string } }) => {
    dropFrames();
    if (state !== "done") {
      try {
        deps.discard();
      } catch {
        // housekeeping
      }
    }
    // A done run is held until its layers are written (segment.ts launch does the same).
    jobs.finish(job.id, state, state === "done" ? { ...out, hold: true } : out);
  };
  const helperFailed = (m: WorkerMessage, which: string) => end(m.error === "cancelled" ? "cancelled" : "failed", { error: { code: String(m.error ?? "failed"), message: `${which}: ${String(m.message ?? "the helper failed")}` } });
  const tick = async () => {
    await yieldLoop();
    if (d.cancelRequested) throw new Cancelled();
  };
  try {
    const geom: PromptGeometry = { width: a.width, height: a.height, region: a.prep.polyRef };
    const det = await detectOccluders({ framesDir: d.framesDir, times: a.times, prep: a.prep, width: a.width, height: a.height, tick, progress: (phase, done, total) => jobs.progress(job.id, { phase, done, total }) });
    a.read = { frames: det.samples.length, untracked: det.untracked, parts: det.parts };
    a.plan = { objects: det.plan.objects, dropped: det.plan.dropped, notes: det.plan.notes };
    if (!det.plan.prompts.objects.length) {
      end("failed", {
        error: {
          code: "no_occluders",
          message: `The detection found nothing in front of the surface on the ${det.samples.length} sampled frame(s) (parts over 150 px whose difference from the clean look is clear). Check the region (ae_occluder_matte's preview shows the same detection), pass clean_frames when someone stands over the same spot for most of the shot, or prompt the object yourself with prompts.${det.plan.notes.length ? ` ${det.plan.notes.join(" ")}` : ""}`,
        },
      });
      return;
    }
    a.firstPrompts = det.plan.prompts;
    a.finalPrompts = det.plan.prompts;
    d.objects = helperObjectsOf(det.plan.prompts);
    const m1 = await helperPass(job, jobs, payloadFor(base, d.objects), "");
    if (m1.ok !== true) return helperFailed(m1, "SAM's pass");
    let final = m1;
    if (d.cancelRequested) throw new Cancelled();
    jobs.progress(job.id, { phase: "coverage", done: 0, total: det.samples.length });
    const cov = coverageCheck(det.samples, det.plan, samMaskReader(matteSources(m1, d.objects, d.segDir, d.fileBase), a.width, a.height), geom, { maxObjects: a.prep.maxObjects });
    a.coverage = { added: cov.added, uncovered: cov.uncovered, checked: cov.checked, covered: cov.covered, notes: cov.notes, secondPass: false };
    if (cov.added.length) {
      if (d.cancelRequested) throw new Cancelled();
      a.finalPrompts = cov.prompts;
      d.objects = helperObjectsOf(cov.prompts);
      a.coverage.secondPass = true;
      const m2 = await helperPass(job, jobs, payloadFor(base, d.objects), "pass 2: ");
      if (m2.ok !== true) return helperFailed(m2, "SAM's second pass (prompts added where the first one missed what the detection found)");
      final = m2;
      // Reported only: no third pass.
      const again = coverageCheck(det.samples, { prompts: cov.prompts, owner: det.plan.owner }, samMaskReader(matteSources(m2, d.objects, d.segDir, d.fileBase), a.width, a.height), geom, { maxObjects: a.prep.maxObjects });
      a.coverage.after = { checked: again.checked, covered: again.covered, uncovered: again.uncovered.length };
    }
    jobs.progress(job.id, { phase: "union", done: 0, total: d.frames });
    const sources = matteSources(final, d.objects, d.segDir, d.fileBase);
    const dir = path.join(d.segDir, UNION_OBJ);
    const base2 = `${d.fileBase}_${UNION_OBJ}`;
    const u = await writeUnionSequence({ sources: [...sources.values()], frames: d.frames, dir, base: base2, isCancelled: () => d.cancelRequested });
    a.union = { dir, base: base2, first: u.first, last: u.last, frames: u.frames };
    const objs = Array.isArray(final.objects) ? (final.objects as unknown[]) : [];
    const union = { id: 0, name: UNION_OBJ, first: u.first, last: u.last, frames: u.frames, flag_counts: null, stretches: [], outputs: [{ kind: "matte_rgba", dir, base: base2, files: d.frames }] };
    end("done", { result: { ...final, objects: [...objs, union] } });
  } catch (err) {
    if (err instanceof Cancelled) end("cancelled", { error: { code: "cancelled", message: "cancelled" } });
    else end("failed", { error: { code: err instanceof SegmentWorkerError ? err.code : err instanceof PlanarError ? err.code : "failed", message: errMessage(err) } });
  }
}

// ---------- the write and the result ----------

/** The union layer, written with the objects' layers once the run is done. */
export function autoLayerObjects(auto: AutoRun | null | undefined): HelperObject[] {
  return auto?.union ? [{ id: 0, name: UNION_OBJ, display: UNION_OBJ, prompts: [] }] : [];
}

/** The run's `auto` block: what was found and prompted, what was left out, the coverage check, the notes. */
export function autoResult(d: Pick<AutoJobData, "name" | "f0" | "fps" | "auto">): Record<string, unknown> {
  const a = d.auto as AutoRun;
  const t = (i: number) => r4((d.f0 + i) / d.fps);
  const p = a.prep;
  const final = a.finalPrompts?.objects ?? [];
  const planned = a.plan?.objects ?? [];
  const added = a.coverage?.added ?? [];
  const nameOf = (id: number | null) => (id === null ? null : id > 0 ? `occluder ${id}` : `left out (${-id})`);
  const asPrompt = (ob: SegPromptSet["objects"][number]) => {
    const one = (q: SegPromptSet["objects"][number]["prompts"][number]) => ({
      time: t(q.frame),
      ...(q.box ? { box: { left: q.box[0], top: q.box[1], right: q.box[2], bottom: q.box[3] } } : {}),
      points: q.points.slice(0, 10).map((pt, k) => ({ x: pt[0], y: pt[1], label: q.labels[k] === 1 ? "object" : "background" })),
      ...(q.points.length > 10 ? { points_total: q.points.length, points_truncated: true } : {}),
    });
    const [head, ...rest] = ob.prompts;
    return { name: ob.name, ...one(head), ...(rest.length ? { more: rest.slice(0, MAX_LISTED).map(one) } : {}), ...(rest.length > MAX_LISTED ? { more_total: rest.length, truncated: true } : {}) };
  };
  const step = p.at.length > 1 ? Math.round((p.at[p.at.length - 1] - p.at[0]) / (p.at.length - 1)) : p.sampleEvery;
  const notes = [
    `What passes in front was found as ae_occluder_matte finds it without seg_layer (the colour difference against the surface's clean look, carried by the track), on ${a.read?.frames ?? p.at.length} sampled frame(s)${p.wanted > p.at.length ? `, spread about every ${step} frames (sample_every ${p.sampleEvery} gives ${p.wanted}; at most ${MAX_AUTO_SAMPLES} are read)` : ` (sample_every ${p.sampleEvery})`}. Each object got a box and points on the sampled frame where it shows best, one per appearance; an object seen only between sampled frames is not prompted.`,
    ...(a.plan?.notes ?? []),
    ...(a.coverage?.notes ?? []),
    ...a.notes,
  ];
  if (a.coverage && a.coverage.uncovered.length && !a.coverage.secondPass) notes.push("Detected parts SAM did not cover got no prompt (none was left to add): look at them (coverage.uncovered); light or print the clean look does not match is found too.");
  if (a.coverage?.after && a.coverage.after.uncovered) notes.push(`After the second pass ${a.coverage.after.uncovered} detected part(s) are still not covered (no third pass): look at those frames; prompt them yourself (as_prompts plus a \`more\` prompt) if SAM is wrong there.`);
  return {
    ref_time: r4(p.refTime),
    sampled: { frames: a.read?.frames ?? p.at.length, sample_every: p.sampleEvery, ...(p.wanted > p.at.length ? { spread_every: step, capped_from: p.wanted } : {}), ...(p.cleanSet ? { clean_frames_samples: p.cleanSet.filter(Boolean).length } : {}), ...(a.read?.untracked ? { untracked: a.read.untracked } : {}) },
    objects: final.map((ob) => {
      const pl = planned.find((x) => x.id === ob.id);
      const add = added.filter((x) => x.id === ob.id);
      return {
        name: ob.name,
        layer: `${d.name} SEG ${ob.name}`,
        ...(pl ? { detected: { first_time: t(pl.frames[0]), last_time: t(pl.frames[pl.frames.length - 1]), samples: pl.frames.length }, area_px: pl.area } : {}),
        prompt_times: ob.prompts.map((q) => t(q.frame)),
        ...(add.length ? { added_by_coverage: add.map((x) => ({ time: t(x.frame), kind: x.kind })) } : {}),
      };
    }),
    dropped: (a.plan?.dropped ?? []).slice(0, MAX_LISTED).map((x) => ({ best_time: t(x.bestFrame), first_time: t(x.frames[0]), last_time: t(x.frames[x.frames.length - 1]), area_px: x.area, reason: x.reason })),
    coverage: a.coverage
      ? {
          checked: a.coverage.checked,
          covered: a.coverage.covered,
          added: added.map((x) => ({ object: `occluder ${x.id}`, time: t(x.frame), kind: x.kind, area_px: x.area })),
          second_pass: a.coverage.secondPass,
          uncovered: a.coverage.uncovered.slice(0, MAX_LISTED).map((u) => ({ time: t(u.frame), area_px: u.area, share: u.share, nearest: nameOf(u.nearest), taken_for: nameOf(u.owner || null) })),
          ...(a.coverage.uncovered.length > MAX_LISTED ? { uncovered_total: a.coverage.uncovered.length, uncovered_truncated: true } : {}),
          ...(a.coverage.after ? { after_second_pass: a.coverage.after } : {}),
        }
      : null,
    ...((a.plan?.dropped.length ?? 0) > MAX_LISTED ? { dropped_total: a.plan?.dropped.length, dropped_truncated: true } : {}),
    union_layer: a.union ? `${d.name} SEG ${UNION_OBJ}` : null,
    as_prompts: final.filter((ob) => ob.prompts.length).map(asPrompt),
    notes,
  };
}
