/**
 * server/src/tools/ext/grade.ts
 *
 * ae_grade_match: balance shots to a hero shot with Lumetri Color, so a sequence shot in different light reads as
 * one. Each shot gets its own Lumetri Color ("Chroma shot match", at the top of its effects) whose Basic Correction
 * sliders are found in a loop: write, render, measure, step. Exposure, Contrast, Whites and Blacks are matched on
 * the luma distribution (p50, the p25..p75 spread, p98, p2), Saturation on the mid tones' saturation, Temperature
 * and Tint on neutral areas the tool finds by itself in every frame (grey-ish, even, unclipped blocks clustered
 * around the shot's own cast), taken to the colour the hero's neutrals have, or to grey. A neutral area can be
 * given instead. The reference is never changed. The creative look stays apart: one Lumetri on an adjustment
 * layer over every shot.
 *
 * The measuring and the solver are in grade-math.ts; the host functions in panel/host/ext/grade.jsx.
 */

import * as fs from "node:fs";
import { z } from "zod";
import { buildJsxCall } from "../../jsx.js";
import type { ReceiptMismatch } from "../../receipts.js";
import { defaultFramesDir } from "../render.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, LayerSelectorSchema, type ToolContext, type ToolDefinition } from "../common.js";
import { captureCompFrame, decodePngFile } from "./frames.js";
import {
  addSums,
  colourCheck,
  BASIC_DEFAULTS,
  BASIC_KEYS,
  broyden,
  costOf,
  findNeutralBlocks,
  frameSums,
  measureOf,
  modelJacobian,
  nextValues,
  oneSidedTargets,
  recheckNeutral,
  residualOf,
  samplePixels,
  regionMask,
  sampleTimes,
  shownDiff,
  SOLVE_KEYS,
  SOLVE_MEASURES,
  statsOf,
  stepOf,
  toleranceOf,
  TRUST_START,
  TRUST_MAX,
  TRUST_MIN,
  LAMBDA_START,
  LAMBDA_MIN,
  LAMBDA_MAX,
  type BasicValues,
  type Block,
  type FrameSums,
  type ModelSamples,
  type OneSidedTarget,
  type RgbaImage,
  type ShotStats,
  type SolveKey,
  type WhiteBalanceMode,
} from "./grade-math.js";
import { RegionShapeSchema } from "./patchcheck.js";
import type { RegionSpec } from "./region-math.js";
import { queued } from "./track.js";
import { runGuardedWrite } from "./write-runner.js";

export const SHOT_EFFECT_NAME = "Chroma shot match";
const TOOL = "ae_grade_match";

const TimesSchema = z
  .array(z.number().min(0))
  .min(1)
  .max(8)
  .describe("Comp times to measure, seconds. Default: frames_per_shot frames spread through the layer's span in its comp (or the work area without a layer).");

const ShotBase = {
  comp_id: z.number().int(),
  times: TimesSchema.optional(),
  region: RegionShapeSchema.optional().describe("Measure only this area, in comp pixels: leave out titles, letterbox bars, a logo or a layer above the shot."),
  neutral: RegionShapeSchema.optional().describe("A neutral area you choose (a grey card, a white wall), in comp pixels, used instead of the ones found by themselves."),
};

export const AeGradeMatchSchema = z.object({
  reference: z
    .object({ ...ShotBase, layer: LayerSelectorSchema.optional().describe("The hero shot's layer: its span sets the frames measured. Never changed.") })
    .describe("The hero shot every other shot is matched to."),
  shots: z
    .array(z.object({ ...ShotBase, layer: LayerSelectorSchema.describe("The shot's layer: it gets the Lumetri Color, and its span sets the frames measured.") }))
    .min(1)
    .max(24)
    .describe("The shots to match, in one comp (each a layer of the edit) or in comps of their own; processed in order."),
  match: z
    .array(z.enum(SOLVE_KEYS))
    .min(1)
    .optional()
    .describe("The Lumetri Basic Correction sliders to solve. Default all seven: exposure, contrast, whites, blacks, temperature, tint, saturation. Highlights and Shadows are never changed."),
  white_balance: z
    .enum(["neutral", "average", "off"])
    .default("neutral")
    .describe("How Temperature and Tint are matched. neutral (default): on neutral areas found by themselves in each frame (or `neutral` given), a shot without them keeps its white balance. average: on the mid tones' average colour, for shots of the same scene and content only. off: not matched."),
  neutral_target: z
    .enum(["reference", "grey"])
    .default("reference")
    .describe("With white_balance neutral: the shots' neutrals take the colour the hero's neutrals have (reference, default; keeps a warm or cool hero's balance), or pure grey."),
  frames_per_shot: z.number().int().min(1).max(5).default(3).describe("Frames measured per shot when `times` is not given (averaged: light that changes in a shot is balanced on its average)."),
  iterations: z.number().int().min(1).max(10).default(10).describe("At most this many write-render-measure steps per shot; it stops sooner when every measure is within tolerance."),
  tolerance_levels: z.number().min(0.5).max(10).default(2).describe("Close enough, in levels of 255 for the luma and saturation measures (white balance: about 1.5% per 2 levels)."),
  dry_run: z.boolean().default(false).describe("Measure the hero and the shots, find the neutrals and show a first estimate of the sliders; write nothing."),
  replace_existing: z.boolean().default(false).describe("A shot that already has the effect: continue from its sliders (without it, such a shot is refused)."),
  effect_name: z.string().min(1).max(60).default(SHOT_EFFECT_NAME).describe("The name of the per-shot Lumetri Color."),
  expect: ExpectSchema,
});
type Args = z.infer<typeof AeGradeMatchSchema>;
type ShotArg = Args["shots"][number];

interface GradeInfo {
  comp: { id: number; name: string; width: number; height: number; duration: number; frame_duration: number; work_area_start: number; work_area_duration: number; time: number };
  layer: { index: number; id: number; name: string; in_point: number; out_point: number; enabled: boolean; locked: boolean; has_video: boolean; adjustment_layer: boolean; effects_total: number } | null;
  effect: { index: number; name: string; matchName: string; enabled: boolean; values: Partial<Record<string, number | null>>; missing: string[]; keyed: string[] } | null;
  other_lumetri: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** The frames to measure: the ones given (sorted, once each), or spread through the layer's span (the work area without a layer). */
export function timesFor(info: GradeInfo, given: number[] | undefined, n: number): { times: number[]; problem: string | null } {
  const c = info.comp;
  if (given?.length) return { times: Array.from(new Set(given)).sort((a, b) => a - b), problem: null };
  let start = Number(c.work_area_start) || 0;
  let end = start + (Number(c.work_area_duration) || Number(c.duration));
  if (info.layer) {
    start = Math.max(Number(info.layer.in_point), 0);
    end = Math.min(Number(info.layer.out_point), Number(c.duration));
  }
  if (!(end > start)) return { times: [], problem: `layer "${info.layer?.name}" is not inside its comp's duration` };
  return { times: sampleTimes(start, end, Number(c.frame_duration), n), problem: null };
}

/** A region's mask as row spans, for frameSums' neutral blocks. */
export function maskToBlocks(mask: Uint8Array, w: number, h: number): Block[] {
  const out: Block[] = [];
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!mask[y * w + x]) {
        x++;
        continue;
      }
      const x0 = x;
      while (x < w && mask[y * w + x]) x++;
      out.push([x0, y, x, y + 1]);
    }
  }
  return out;
}

const shownMeasures = (m: Record<SolveKey, number | null>) =>
  Object.fromEntries(SOLVE_KEYS.map((k) => [k, m[k] === null ? null : shownDiff(k, m[k] as number)])) as Record<SolveKey, number | null>;

/** What is left per slider, shot minus hero; a one-sided measure shows 0 once the shot is on the right side of the hero's value. */
const leftOf = (keys: SolveKey[], f: Record<SolveKey, number | null>, tgt: Record<SolveKey, number | null>, one?: OneSidedTarget[]) =>
  Object.fromEntries(keys.map((k) => [k, shownDiff(k, -residualOf(k, tgt[k] as number, f[k] as number, one))]));

export const gradeTools: ToolDefinition<any>[] = [
  {
    name: TOOL,
    description:
      "Balance shots to a hero shot with Lumetri Color, so a sequence shot in different light or on different days reads as one (shot matching, the step before the look). " +
      "Each shot gets its own Lumetri Color, \"Chroma shot match\", at the top of its effects. Its Basic Correction sliders are found in a loop of write, render and measure: " +
      "Exposure, Contrast, Whites and Blacks on the luma distribution (median, p25..p75 spread, p98, p2), Saturation on the mid tones, Temperature and Tint on neutral areas the tool finds by itself in every frame " +
      "(even, unclipped blocks whose colour lies near the blue-amber axis, clustered; a cast is allowed, foliage and magenta walls are not; a shot without any keeps its white balance), taken to the colour the hero's neutrals have (or grey). " +
      "Several frames per shot are averaged. Shots can be layers of one edit comp or comps of their own. The reference is never changed. Each step is one undo step; the result has the sliders, what was measured before and after, and what is left per slider. " +
      "Keep the creative look apart, on one adjustment layer over every shot. `dry_run` measures and estimates without writing. `region` leaves titles or bars out of the measurement; `neutral` gives a grey card or white wall by hand. " +
      "A hero whose top is clipped (p98 at 250 levels or more) or bottom crushed (p2 at 3 or less) is matched one-sided: Whites only has to reach the hero's p98, Blacks only has to stay under its p2, and the answer says so (`one_sided`). " +
      "After the loop the neutrals are looked for again on the final render (`neutral_recheck`): if the finder now picks a different grey than the one matched, the shot is marked not converged. " +
      "Each shot also gets a `colour_check`: the mid tones' average colour against the hero's, which does not rely on the neutral areas chosen; it warns when the neutrals match and the average colour does not (it never changes `converged`; it matters for shots of the same scene). " +
      "Matching works on numbers, not on what a shot shows: a night shot matched to a day hero gets the day's levels, so drop sliders with `match` or measure comparable areas with `region` when the content differs. " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeGradeMatchSchema,
    handler: async (args: Args, ctx: ToolContext) => {
      const opId = ctx.bridge.newOpId();
      const framesDir = defaultFramesDir();
      fs.mkdirSync(framesDir, { recursive: true });
      const wbMode = args.white_balance as WhiteBalanceMode;
      const wanted = (args.match ?? [...SOLVE_KEYS]).filter((k) => wbMode !== "off" || (k !== "temperature" && k !== "tint"));
      const notes: string[] = [];

      const read = async (tag: string, compId: number, layer: unknown) =>
        (await ctx.bridge.evalRaw<GradeInfo>({ id: `${opId}_${tag}`, script: buildJsxCall("gradeInfo", { comp_id: compId, layer, effect_name: args.effect_name }), label: `${TOOL} ${tag}`, mutates: false, toolName: TOOL })).result;

      const refInfo = await read("ref", args.reference.comp_id, args.reference.layer);
      const shotInfos: GradeInfo[] = [];
      for (let i = 0; i < args.shots.length; i++) shotInfos.push(await read(`shot${i + 1}`, args.shots[i].comp_id, args.shots[i].layer));

      // Everything that would stop a shot, before anything is written.
      const problems: string[] = [];
      const seen = new Set<string>();
      if (refInfo.layer) seen.add(`${refInfo.comp.id}:${refInfo.layer.id}`);
      const refTimes = timesFor(refInfo, args.reference.times, args.frames_per_shot);
      if (refTimes.problem) problems.push(`reference: ${refTimes.problem}`);
      const shotTimes = shotInfos.map((info, i) => {
        const at = `shots[${i}]`;
        const l = info.layer!;
        const key = `${info.comp.id}:${l.id}`;
        if (refInfo.layer && key === `${refInfo.comp.id}:${refInfo.layer.id}`) problems.push(`${at}: layer "${l.name}" is the reference`);
        else if (seen.has(key)) problems.push(`${at}: layer "${l.name}" is given twice`);
        seen.add(key);
        if (!l.has_video) problems.push(`${at}: layer "${l.name}" has no video`);
        if (l.locked && !args.dry_run) problems.push(`${at}: layer "${l.name}" is locked`);
        const e = info.effect;
        if (e) {
          if (e.matchName !== "ADBE Lumetri") problems.push(`${at}: layer "${l.name}" has an effect named "${args.effect_name}" that is not Lumetri Color`);
          else if (!args.replace_existing && !args.dry_run) problems.push(`${at}: layer "${l.name}" already has "${args.effect_name}"; pass replace_existing to continue from its sliders`);
          const keyed = e.keyed.filter((k) => (wanted as string[]).includes(k));
          if (keyed.length && !args.dry_run) problems.push(`${at}: "${args.effect_name}" on "${l.name}" has keyframes or expressions on ${keyed.join(", ")}`);
        }
        const t = timesFor(info, args.shots[i].times, args.frames_per_shot);
        if (t.problem) problems.push(`${at}: ${t.problem}`);
        return t.times;
      });
      if (problems.length) return { ok: false, error: "bad_args", message: `Nothing was written. ${problems.join("; ")}.` };

      let frameIndex = 0;
      const render = (compId: number, time: number, tag: string) =>
        queued(ctx, `${TOOL} ${tag}`, opId, async () => {
          const snap = await captureCompFrame({ ctx, opId, compId, time, frameIndex: frameIndex++, framesDir, toolName: TOOL });
          const img = decodePngFile(snap.path) as unknown as RgbaImage;
          fs.rmSync(snap.path, { force: true });
          return img;
        });

      /**
       * Renders and sums the frames. Neutral blocks are found on this pass when `find` is set (per frame, or from a
       * given neutral region) and returned, so later passes measure the same pixels the solver started on.
       */
      const measure = async (
        compId: number,
        compW: number,
        times: number[],
        region: RegionSpec | undefined,
        neutral: { given?: RegionSpec; blocks?: Array<Block[] | null>; find: boolean },
        tag: string
      ) => {
        let total: FrameSums | null = null;
        const blocks: Array<Block[] | null> = [];
        const pixels: Array<[number, number, number]> = [];
        let scale = 1;
        for (let i = 0; i < times.length; i++) {
          const img = await render(compId, times[i], `${tag} t=${times[i]}`);
          scale = img.width / compW;
          const mask = regionMask(img, region, compW);
          let b: Block[] | null = neutral.blocks?.[i] ?? null;
          if (neutral.find) {
            if (neutral.given) b = maskToBlocks(regionMask(img, neutral.given, compW)!, img.width, img.height);
            else b = wbMode === "neutral" ? (findNeutralBlocks(img, mask)?.blocks ?? null) : null;
            if (b && !b.length) b = null;
          }
          blocks.push(b);
          if (neutral.find) pixels.push(...samplePixels(img, mask, Math.ceil(6000 / times.length)));
          const s = frameSums(img, mask, b);
          total = total ? addSums(total, s) : s;
        }
        const stats = statsOf(total!);
        return { stats, blocks, scale, samples: { pixels, neutral: stats.neutral?.rgb ?? null } as ModelSamples };
      };

      const neutralReport = (blocks: Array<Block[] | null>, given: boolean, scale: number, stats: ShotStats) => {
        const found = blocks.filter((b) => b && b.length).length;
        if (!found) return null;
        const first = blocks.find((b) => b && b.length) as Block[];
        return {
          source: given ? "given" : "found",
          frames_with_neutrals: `${found}/${blocks.length}`,
          areas: given ? [] : first.slice(0, 6).map((b) => b.map((v) => Math.round(v / scale))),
          areas_total: given ? undefined : blocks.reduce((t, b) => t + (b?.length ?? 0), 0),
          rgb_levels: stats.neutral ? stats.neutral.rgb.map((v) => r2(v * 255)) : null,
        };
      };

      // The hero.
      const ref = await measure(refInfo.comp.id, Number(refInfo.comp.width), refTimes.times, args.reference.region as RegionSpec | undefined, { given: args.reference.neutral as RegionSpec | undefined, find: true }, "reference");
      const target = measureOf(ref.stats, wbMode);
      if (wbMode === "neutral") {
        if (args.neutral_target === "grey" || !ref.stats.neutral) {
          if (args.neutral_target === "reference") notes.push("No neutral areas were found in the hero shot, so the shots' neutrals are taken to grey. Give the hero's `neutral` (a grey or white surface) to keep its balance.");
          target.temperature = 0;
          target.tint = 0;
        }
      }
      // A clipped top (or crushed bottom) in the hero is only "at least this bright" ("at most this dark"): matched one-sided.
      const oneSided = oneSidedTargets(ref.stats).filter((o) => (wanted as string[]).includes(o.slider));
      for (const o of oneSided) notes.push(`Reference: ${o.why}.`);
      const reference = {
        comp_id: refInfo.comp.id,
        layer: refInfo.layer ? { index: refInfo.layer.index, id: refInfo.layer.id, name: refInfo.layer.name } : null,
        times: refTimes.times,
        measures: shownMeasures(measureOf(ref.stats, wbMode)),
        target: shownMeasures(target),
        one_sided: oneSided.length ? oneSided : undefined,
        neutral: neutralReport(ref.blocks, !!args.reference.neutral, ref.scale, ref.stats),
      };

      const shots: Array<Record<string, unknown>> = [];
      let undoSteps = 0;
      let failed = false;
      for (let i = 0; i < args.shots.length; i++) {
        const sa: ShotArg = args.shots[i];
        const info = shotInfos[i];
        const l = info.layer!;
        const compW = Number(info.comp.width);
        const times = shotTimes[i];
        const head = { shot: i + 1, comp_id: info.comp.id, layer: { index: l.index, id: l.id, name: l.name }, times };
        try {
          const before = await measure(info.comp.id, compW, times, sa.region as RegionSpec | undefined, { given: sa.neutral as RegionSpec | undefined, find: true }, `shot ${i + 1} before`);
          const f0 = measureOf(before.stats, wbMode);
          const skipped: Array<{ slider: SolveKey; why: string }> = [];
          const keys = wanted.filter((k) => {
            if (f0[k] !== null && target[k] !== null) return true;
            skipped.push({ slider: k, why: f0[k] === null ? "no neutral areas were found in this shot (give `neutral`)" : "the hero gives no value for it" });
            return false;
          });
          const q0: BasicValues = { ...BASIC_DEFAULTS };
          for (const k of BASIC_KEYS) {
            const v = info.effect?.values?.[k];
            if (typeof v === "number" && Number.isFinite(v)) q0[k] = v;
          }
          const neutral = neutralReport(before.blocks, !!sa.neutral, before.scale, before.stats);
          const one = oneSided.filter((o) => keys.includes(o.slider));
          const vec = (f: Record<SolveKey, number | null>) => keys.map((k) => residualOf(k, target[k] as number, f[k] as number, one));
          const levels = args.tolerance_levels;
          const within = (r: number[]) => keys.every((k, j) => Math.abs(r[j]) <= toleranceOf(k, levels));
          const pick = (q: BasicValues) => Object.fromEntries(keys.map((k) => [k, q[k]]));
          const base = { ...head, matched: keys, skipped, neutral, measured_on: Object.fromEntries(keys.map((k) => [k, SOLVE_MEASURES[k]])), one_sided: one.length ? one : undefined, before: shownMeasures(f0), left_before: leftOf(keys, f0, target, one) };

          if (!keys.length) {
            shots.push({ ...base, applied: false, notes: ["No slider could be matched for this shot."] });
            continue;
          }
          let J = modelJacobian(keys, before.samples, wbMode, before.stats);
          if (args.dry_run) {
            const est = nextValues(keys, q0, J, vec(f0), TRUST_START, LAMBDA_START, args.tolerance_levels);
            shots.push({ ...base, applied: false, estimate: pick(est), estimate_note: "A first damped step from rough slider sensitivities, not a solution (Temperature and Saturation pull on each other on a cool shot, so Saturation can read the wrong way here); the real run refines it on renders." });
            continue;
          }

          // The loop steps from the best result so far; a step that did not help shrinks the next one.
          let best = { q: q0, f: f0, r: vec(f0), cost: costOf(keys, vec(f0), levels), stats: before.stats };
          let lastWritten = q0;
          let radius = TRUST_START;
          let lambda = LAMBDA_START;
          const history: Array<{ step: number; values: Record<string, number>; worst_left: number; kept: boolean }> = [];
          const worst = (rr: number[]) => r2(Math.max(...keys.map((k, j) => Math.abs(shownDiff(k, rr[j])))));
          const write = async (values: BasicValues, step: number) => {
            const vals = pick(values);
            await runGuardedWrite(ctx, {
              toolName: TOOL,
              label: `${TOOL}(${info.comp.id}) shot ${i + 1} step ${step}`,
              expect: { project_path: args.expect.project_path, comp_id: info.comp.id },
              compId: info.comp.id,
              read: () => ({ host: "gradeInfo", args: { comp_id: info.comp.id, layer: { id: l.id }, effect_name: args.effect_name } }),
              write: { host: "gradeLumetriApply", args: { comp_id: info.comp.id, layer: { id: l.id }, effect_name: args.effect_name, values: vals, label: "Chroma AE MCP: shot match" } },
              check: (_b, after, written): ReceiptMismatch[] => {
                const eff = (after as GradeInfo | null)?.effect;
                if (!eff) return [{ path: "effect", expected: args.effect_name, actual: null, message: "The Lumetri Color is not on the layer after the write." }];
                const w = ((written as { written?: Record<string, number> }).written ?? vals) as Record<string, number>;
                return Object.keys(w)
                  .filter((k) => typeof eff.values[k] !== "number" || Math.abs((eff.values[k] as number) - w[k]) > 1e-3)
                  .map((k) => ({ path: `effect.values.${k}`, expected: w[k], actual: eff.values[k] ?? null, message: `${k} did not read back as written.` }));
              },
            });
            undoSteps++;
            lastWritten = values;
          };
          const measureShot = async (tag: string) => {
            const m = await measure(info.comp.id, compW, times, sa.region as RegionSpec | undefined, { blocks: before.blocks, find: false }, `shot ${i + 1} ${tag}`);
            return { f: measureOf(m.stats, wbMode), stats: m.stats };
          };

          let steps = 0;
          let misses = 0;
          for (let it = 1; it <= args.iterations && !within(best.r); it++) {
            const qn = nextValues(keys, best.q, J, best.r, radius, lambda, levels);
            if (keys.every((k) => qn[k] === best.q[k])) {
              notes.push(`Shot ${i + 1}: the sliders reached their limits before the measures matched.`);
              break;
            }
            // What the Jacobian promised this step would gain, to judge the step by what it delivered.
            const stepW = stepOf(keys, best.q, qn);
            const predicted = best.cost - costOf(keys, best.r.map((ri, a) => ri - J[a].reduce((t, v, c) => t + v * stepW[c], 0)), levels);
            await write(qn, it);
            steps++;
            const stepM = await measureShot(`step ${it}`);
            const fn = stepM.f;
            J = broyden(
              J,
              stepOf(keys, best.q, qn),
              keys.map((k) => (fn[k] as number) - (best.f[k] as number))
            );
            const rn = vec(fn);
            const cost = costOf(keys, rn, levels);
            const kept = cost < best.cost;
            if (kept) {
              // Grow the step only when the step delivered most of what the Jacobian promised; a step that helped by a
              // sliver (the Jacobian is off here) makes the next one more careful, not bolder.
              const ratio = predicted > 1e-9 ? (best.cost - cost) / predicted : 0;
              best = { q: qn, f: fn, r: rn, cost, stats: stepM.stats };
              if (ratio > 0.75) {
                radius = Math.min(TRUST_MAX, radius * 1.6);
                lambda = Math.max(LAMBDA_MIN, lambda / 3);
              } else if (ratio < 0.25) {
                radius = Math.max(TRUST_MIN, radius * 0.7);
                lambda = Math.min(LAMBDA_MAX, lambda * 2);
              }
            } else {
              radius = Math.max(TRUST_MIN, radius * 0.4);
              lambda = Math.min(LAMBDA_MAX, lambda * 4);
            }
            history.push({ step: it, values: pick(qn), worst_left: worst(rn), kept });
            misses = kept ? 0 : misses + 1;
            if (misses >= 3 && !within(best.r)) {
              notes.push(`Shot ${i + 1}: stopped after ${it} steps, three in a row did not improve on the best (worst ${worst(best.r)}); more steps would only repeat them.`);
              break;
            }
          }
          // The last step written was not the best one: the best sliders go back on, measured once more.
          if (steps > 0 && keys.some((k) => best.q[k] !== lastWritten[k])) {
            await write(best.q, steps + 1);
            steps++;
            const bestM = await measureShot("best");
            best = { ...best, f: bestM.f, r: vec(bestM.f), stats: bestM.stats };
          }
          let converged = within(best.r);
          // The neutrals are looked for again on the final render. If the finder now picks a different grey than the one
          // matched, the white balance was matched on the wrong surface: marked not converged (no second pass, see the note).
          const wbIdx = [keys.indexOf("temperature"), keys.indexOf("tint")];
          let recheck: Record<string, unknown> | undefined;
          if (steps > 0 && wbMode === "neutral" && !sa.neutral && wbIdx.every((j) => j >= 0) && before.stats.neutral && best.stats.neutral) {
            const rf = await measure(info.comp.id, compW, times, sa.region as RegionSpec | undefined, { find: true }, `shot ${i + 1} recheck`);
            const limit = 2 * toleranceOf("temperature", levels);
            const cmp = recheckNeutral(best.stats.neutral, rf.stats.neutral, limit);
            const shownWb = (w: { wbT: number; wbG: number } | null | undefined) => (w ? { temperature: r2(w.wbT * 100), tint: r2(w.wbG * 100) } : null);
            recheck = {
              verdict: cmp.verdict,
              matched: shownWb(best.stats.neutral),
              refound: shownWb(rf.stats.neutral),
              difference: { temperature: cmp.temperature, tint: cmp.tint },
              limit: r2(limit * 100),
              units: "log ratio x100 (about percent): temperature = ln(B/R), tint = green against magenta; difference = re-found minus matched, on the final render",
              neutral: neutralReport(rf.blocks, false, rf.scale, rf.stats),
            };
            if (cmp.verdict === "differs") {
              converged = false;
              recheck.action = "marked_not_converged";
              notes.push(
                `Shot ${i + 1}: after the match the neutral finder picks a different grey: temperature ${(recheck.refound as { temperature: number }).temperature}, tint ${(recheck.refound as { tint: number }).tint} against the matched ${(recheck.matched as { temperature: number }).temperature} / ${(recheck.matched as { tint: number }).tint} (difference ${cmp.temperature} / ${cmp.tint}, limit ${r2(limit * 100)}). Marked not converged rather than run a second pass: ` +
                  "re-solving on blocks that were only found after the match would chase a surface other than the one the hero's target was measured on, and could end anywhere. " +
                  "Give `neutral` (a grey card or a white wall) in the hero and in the shot to settle it."
              );
            } else if (cmp.verdict === "none_found") {
              recheck.action = "none";
              notes.push(`Shot ${i + 1}: the neutral finder finds no neutral areas on the final render, so the white balance could not be confirmed there.`);
            } else recheck.action = "none";
          }
          // A colour check that does not rely on the neutral areas the tool chose (only when white balance was matched on them).
          const neutralsMatched = wbIdx.every((j) => j >= 0 && Math.abs(best.r[j]) <= toleranceOf(keys[j], levels));
          const colour = wbMode === "neutral" && wbIdx.every((j) => j >= 0) ? colourCheck(ref.stats.average, best.stats.average, neutralsMatched) : null;
          shots.push({
            ...base,
            applied: steps > 0,
            values: pick(best.q),
            after: shownMeasures(best.f),
            left_after: leftOf(keys, best.f, target, one),
            worst_left: worst(best.r),
            converged,
            neutral_recheck: recheck,
            colour_check: colour ?? undefined,
            steps,
            history,
            other_lumetri_on_layer: info.other_lumetri || undefined,
          });
          if (colour?.verdict === "warn") notes.push(`Shot ${i + 1}: ${colour.sentence}`);
          if (steps === 0) notes.push(`Shot ${i + 1} already matches the hero within tolerance; nothing was written.`);
          else if (!converged) notes.push(`Shot ${i + 1} did not get within ${levels} levels on every slider (worst ${worst(best.r)}): the content may differ from the hero's (drop sliders with \`match\`, measure a comparable area with \`region\`), or Lumetri's Basic sliders cannot make that match.`);
        } catch (err) {
          const e = err as { message?: string; outcome?: string };
          shots.push({ ...head, error: e.message ?? String(err), outcome: e.outcome ?? "unknown" });
          failed = true;
          break;
        }
      }

      if (failed) notes.push("A shot failed; the shots after it were not touched. Fix the cause and run again with replace_existing for the shots already matched.");
      if (!args.dry_run && undoSteps > 0) {
        notes.push(`Each step is one undo step (${undoSteps} in all).`);
        notes.push("Put the creative look on one adjustment layer above every shot (one Lumetri Color), so the per-shot balance and the shared look stay apart.");
      }
      notes.push("Lumetri's sliders are found by their English names. Measured on PNG renders of the comp, so values above white in a 32-bit comp are not seen.");
      return {
        ok: !failed,
        op_id: opId,
        applied: !args.dry_run && undoSteps > 0,
        dry_run: args.dry_run,
        units: "luma and saturation measures in levels of 255; temperature and tint as log ratios x100 (about percent); left = shot minus hero",
        reference,
        shots,
        undo_steps: undoSteps,
        notes,
      };
    },
  },
];
