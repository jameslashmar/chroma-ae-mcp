/**
 * server/src/tools/ext/track-edges.ts
 *
 * ae_track_edges: a planar track's corners put on the surface's own sides, frame by frame, and the surface followed
 * by its sides past where the track ends.
 *
 * A region track follows the surface's texture: where the surface's outline does not move with it, the insert's
 * edge leaves the old surface's. On HD plate 08 the licence plate's top edge sat 7-9 px below the track's for the
 * shot's first two seconds (the print and the screw holes tracked to a pixel; the top strip is bent, or a lip of the
 * car covers it), so the new plate's top strip lay over the car. And a track that stops where a screen is lifted
 * away blurred (the HD tablet, its last 15 frames) leaves the screen with no insert while it leaves the frame.
 *
 * Here every frame in the range is rendered (the plate alone with isolate_layers) and each side of the quad the
 * track predicts is measured on the surface itself: a green or blue screen's outline (keyQuadFit, the key from the
 * first frame), or the straight edge any other surface's side follows (quadSideEdges). A corner where both its sides
 * were measured goes where they meet; with one, it moves onto that side; with none, it stays where the track puts it.
 * On tracked frames the corrections are smoothed over a few frames (the track's own frame-to-frame accuracy is kept,
 * the outline's slow drift taken out); past the track's end the surface is followed by its sides alone, each frame
 * predicted from the two before, until fewer than two sides can be measured.
 */

import * as fs from "node:fs";
import { z } from "zod";
import { ExpectSchema, LayerSelectorSchema, type ExpectGuard, type ToolContext, type ToolDefinition } from "../common.js";
import { autoCheckpoint, verifyTargetGuard } from "../mutate.js";
import { defaultFramesDir } from "../render.js";
import { intersectLines, type Line } from "./edges.js";
import { applyH, relativeTo, solveModel, type Mat3, type PlanarFrame, type PlanarTrack, type Vec2 } from "./planar-math.js";
import { createRenderBudget, newTrackId, PlanarError, resolveTrackSource, saveTrack, TrackSourceSchema, withIsolatedPlate } from "./planar.js";
import type { RgbaImage } from "./png-utils.js";
import { isKeyHue, keyQuadFit, queued, quadSideEdges, readComp, renderFrame, sideEdgeBand } from "./screenrep.js";
import { keyStrength, sampleKey, type ScreenKey } from "./screen-track.js";
import { noteAfterWrite, noteBeforeWrite, type WriteInfo } from "./session.js";
import { toGray } from "./track.js";

const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
const dist = (a: Vec2, b: Vec2): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
const CORNER_NAMES = ["UL", "UR", "LR", "LL"];
const SIDE_NAMES = ["top", "right", "bottom", "left"];

/** A measured side further than this share of the quad's diagonal from where the track puts it is not taken (at least EDGE_GATE_MIN px). */
export const EDGE_GATE_SHARE = 0.06;
export const EDGE_GATE_MIN = 12;
/** Past the track's end the prediction is rougher (two frames' speed): the gate is this many times wider. */
const FOLLOW_GATE_GAIN = 1.5;
/** Past the track, a key screen's side counts with this share of its outline points on one line (a hand holding the rest). */
const FOLLOW_MIN_SHARE = 0.3;
/** Frames followed with no side measured, at most, before the follow stops. */
const FOLLOW_BLIND = 2;
/** The follow stops when less than this share of the quad is in the frame. */
const FOLLOW_MIN_SHOWN = 0.03;

/** The share of a quad (a 9 x 9 grid over it) inside a w x h frame. */
export function shownShare(q: Vec2[], w: number, h: number): number {
  let n = 0;
  for (let i = 0; i < 9; i++) {
    for (let j = 0; j < 9; j++) {
      const u = (i + 0.5) / 9;
      const v = (j + 0.5) / 9;
      const top: Vec2 = [q[0][0] + (q[1][0] - q[0][0]) * u, q[0][1] + (q[1][1] - q[0][1]) * u];
      const bot: Vec2 = [q[3][0] + (q[2][0] - q[3][0]) * u, q[3][1] + (q[2][1] - q[3][1]) * u];
      const x = top[0] + (bot[0] - top[0]) * v;
      const y = top[1] + (bot[1] - top[1]) * v;
      if (x >= 0 && y >= 0 && x <= w && y <= h) n++;
    }
  }
  return n / 81;
}

/** The whole quad moved across side `i` onto its measured line (the side's two ends' mean offset), keeping its shape. */
export function shiftOntoSide(q: Vec2[], i: number, lines: Array<Line | null>): Vec2[] {
  const l = lines[i];
  if (!l) return q.map((p) => [p[0], p[1]] as Vec2);
  const a = q[i];
  const b = q[(i + 1) % 4];
  const pa = projectOnLine(a, l);
  const pb = projectOnLine(b, l);
  const dx = (pa[0] - a[0] + pb[0] - b[0]) / 2;
  const dy = (pa[1] - a[1] + pb[1] - b[1]) / 2;
  return q.map((p) => [p[0] + dx, p[1] + dy] as Vec2);
}

// ---------- pure ----------

/** The point on a line nearest p. */
export function projectOnLine(p: Vec2, l: Line): Vec2 {
  const t = (p[0] - l.c[0]) * l.dir[0] + (p[1] - l.c[1]) * l.dir[1];
  return [l.c[0] + l.dir[0] * t, l.c[1] + l.dir[1] * t];
}

/** How far a line runs from a side's middle. */
function lineToSide(l: Line, a: Vec2, b: Vec2): number {
  const m: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  return dist(m, projectOnLine(m, l));
}

/**
 * A predicted quad (UL, UR, LR, LL; side i runs from corner i to i + 1) put on the measured sides: a corner whose two
 * sides were measured goes where they meet, one with a single measured side moves onto it, the rest stay. A side
 * measured further than `gate` from the predicted one is not taken. `from` per corner: how many of its sides were used.
 */
export function correctQuad(pred: Vec2[], lines: Array<Line | null>, gate: number): { corners: Vec2[]; from: number[]; used: boolean[] } {
  const used = lines.map((l, i) => !!l && lineToSide(l, pred[i], pred[(i + 1) % 4]) <= gate);
  const corners: Vec2[] = [];
  const from: number[] = [];
  for (let k = 0; k < 4; k++) {
    const p = pred[k];
    const a = used[(k + 3) % 4] ? lines[(k + 3) % 4]! : null;
    const b = used[k] ? lines[k]! : null;
    if (a && b) {
      const m = intersectLines(a, b);
      if (m && dist(m, p) <= gate * 1.5) {
        corners.push(m);
        from.push(2);
        continue;
      }
    }
    const one = a ?? b;
    if (one) {
      corners.push(projectOnLine(p, one));
      from.push(1);
      continue;
    }
    corners.push([p[0], p[1]]);
    from.push(0);
  }
  return { corners, from, used };
}

/** A correction is first the median of those measured this many frames either side (a frame's edge picked a pixel off). */
const SMOOTH_MEDIAN_HALF = 3;

/**
 * On tracked frames (in time order): each corner's correction (measured minus predicted), per axis, as the median of
 * those measured within SMOOTH_MEDIAN_HALF frames, then a straight line fitted to those medians round each frame with
 * Gaussian weights of `sigma` frames (a local linear fit, so the shot's ends are not pulled toward the middle). The
 * outline's slow drift comes out and the track's own frame-to-frame steadiness stays: on HD plate 08 the corners'
 * second differences were the source track's (p95 0.37 px, worst 0.64 px), where each frame's own measurement gave
 * 1.9 px and a median of 7 frames 0.56 px. A corner with no measurement near it keeps the prediction. sigma 0 takes
 * every frame's own.
 */
export function smoothCorrections(rows: Array<{ pred: Vec2[]; got: Vec2[]; from: number[] }>, sigma: number): Vec2[][] {
  const med = (v: number[]) => {
    const s = [...v].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  if (!(sigma > 0)) return rows.map((r) => r.got.map((p) => [p[0], p[1]] as Vec2));
  const n = rows.length;
  const reach = Math.ceil(3 * sigma);
  return rows[0] === undefined
    ? []
    : rows.map((row, i) =>
        row.pred.map((p, k) => {
          const out: number[] = [0, 0];
          for (const ax of [0, 1]) {
            const raw = (j: number): number | null => (rows[j].from[k] === 0 ? null : rows[j].got[k][ax] - rows[j].pred[k][ax]);
            const medAt = (j: number): number | null => {
              const v: number[] = [];
              // Symmetric about j, so a steady drift is not pulled toward the inside at the shot's ends.
              const hw = Math.min(SMOOTH_MEDIAN_HALF, j, n - 1 - j);
              for (let q = j - hw; q <= j + hw; q++) {
                const r = raw(q);
                if (r !== null) v.push(r);
              }
              return v.length ? med(v) : null;
            };
            let S0 = 0;
            let S1 = 0;
            let S2 = 0;
            let T0 = 0;
            let T1 = 0;
            for (let j = Math.max(0, i - reach); j <= Math.min(n - 1, i + reach); j++) {
              const m = raw(j) === null ? null : medAt(j);
              if (m === null) continue;
              const x = j - i;
              const w = Math.exp(-(x * x) / (2 * sigma * sigma));
              S0 += w;
              S1 += w * x;
              S2 += w * x * x;
              T0 += w * m;
              T1 += w * x * m;
            }
            const det = S0 * S2 - S1 * S1;
            out[ax] = S0 === 0 ? 0 : det > 1e-6 * S0 * S0 ? (T0 * S2 - T1 * S1) / det : T0 / S0;
          }
          return [p[0] + out[0], p[1] + out[1]] as Vec2;
        })
      );
}

/** The quad's sides measured on a frame (comp px): a key screen's outline when `key` is given, else any surface's straight edges. */
export function measureSides(img: RgbaImage, pred: Vec2[], scale: number, key: ScreenKey | null, opts: { minShare?: number } = {}): { lines: Array<Line | null>; sides: string[] } {
  const toImg = (p: Vec2): Vec2 => [p[0] * scale - 0.5, p[1] * scale - 0.5];
  const toCompLine = (l: Line | null): Line | null => (l ? { ...l, c: [(l.c[0] + 0.5) / scale, (l.c[1] + 0.5) / scale] } : null);
  const q = pred.map(toImg);
  if (key) {
    const fit = keyQuadFit(keyStrength(img, key, [0, 0, img.width, img.height]), q, opts);
    if (!fit) return { lines: [null, null, null, null], sides: ["none", "none", "none", "none"] };
    return { lines: fit.lines.map(toCompLine), sides: fit.lines.map((l) => (l ? "outline" : "none")) };
  }
  const se = quadSideEdges(toGray(img), q, sideEdgeBand(q, scale));
  return { lines: se.sides.map((s) => toCompLine(s.status === "none" ? null : s.line)), sides: se.sides.map((s) => (s.status === "none" ? `none (${s.reason})` : s.status)) };
}

// ---------- the tool ----------

const Point = z.array(z.number().finite()).length(2);

export const AeTrackEdgesSchema = z
  .object({
    comp_id: z.number().int(),
    track: TrackSourceSchema.describe("The planar track of the surface (ae_track_multi): it predicts the quad on each frame."),
    corners: z
      .array(Point)
      .length(4)
      .describe("The surface's four corners [UL, UR, LR, LL] in comp px at ref_time (from ae_screen_corners): the quad whose sides are measured."),
    ref_time: z.number().min(0).optional().describe("The frame the corners are on, in seconds. Default: the track's reference frame."),
    start: z.number().min(0).optional().describe("First frame to measure, in seconds. Default: the track's first solved frame. Before it, with follow, the surface is followed back by its sides."),
    end: z.number().min(0).optional().describe("Last frame, in seconds. Default: the track's last solved frame. Past it, with follow, the surface is followed by its sides (a screen lifted away out of the frame)."),
    follow: z.boolean().default(true).describe("Follow the surface by its own sides past the track's ends, up to start/end, while two sides or more can be measured. Default true."),
    outside: z
      .enum(["keep", "drop"])
      .default("keep")
      .describe("The track's frames outside start..end: keep them as they were (default), or drop them, to join this track with another of the same surface where one of them is wrong (ae_track_join measures them on the frames both solved)."),
    smooth_frames: z.number().min(0).max(24).default(5).describe("On tracked frames, each corner's correction is smoothed over this many frames (a Gaussian's sigma, after a 7-frame median), so the measuring noise of single frames does not shake the corners. Default 5; 0 takes every frame's own."),
    isolate_layers: z
      .array(LayerSelectorSchema)
      .min(1)
      .max(100)
      .optional()
      .describe("Measure on these layers only (the plate): a temporary copy of the comp with every other layer off is rendered, so an insert already over the surface is not measured. Removed in the same call (two undo entries). Needs `expect`."),
    max_renders: z.number().int().min(1).max(3000).default(600).describe("The most frames rendered. Default 600."),
    max_seconds: z.number().min(10).max(540).default(420).describe("The most seconds of rendering. Default 420."),
    expect: ExpectSchema.optional().describe("Needed with isolate_layers."),
  })
  .refine((v) => v.isolate_layers === undefined || v.expect !== undefined, { message: "isolate_layers writes a temporary comp: give `expect` (project_path and optionally comp_id)." });

export type AeTrackEdgesArgs = z.infer<typeof AeTrackEdgesSchema>;

interface Measured {
  time: number;
  pred: Vec2[];
  got: Vec2[];
  from: number[];
  sides: string[];
  used: boolean[];
  followed: boolean;
  /** Followed frames: put on two sides or more, shifted onto one, or as predicted. */
  how?: "sides" | "shifted" | "predicted";
}

async function trackEdges(ctx: ToolContext, args: AeTrackEdgesArgs): Promise<Record<string, unknown>> {
  const toolName = "ae_track_edges";
  const opId = ctx.bridge.newOpId();
  const framesDir = defaultFramesDir();
  fs.mkdirSync(framesDir, { recursive: true });
  const label = `ae_track_edges(${args.comp_id})`;
  const isolate = args.isolate_layers;
  const expect: ExpectGuard | null = args.expect ? { project_path: args.expect.project_path, comp_id: args.expect.comp_id ?? args.comp_id } : null;
  if (isolate && !expect) throw new PlanarError("bad_args", "isolate_layers writes to the project (a temporary comp), so `expect` is required.");
  if (isolate && expect) ctx.quarantine.assertClear();

  return queued(ctx, label, opId, async () => {
    const comp = await readComp(ctx, opId, args.comp_id, isolate, toolName);
    const fps = comp.fps > 0 ? comp.fps : 25;
    const src = await resolveTrackSource(ctx, opId, args.comp_id, args.track);
    if (src.comp_size[0] !== comp.width || src.comp_size[1] !== comp.height) {
      throw new PlanarError("refused", `The track was made in a ${src.comp_size[0]}x${src.comp_size[1]} comp and comp ${args.comp_id} is ${comp.width}x${comp.height}: the points are in comp pixels, so the sizes must match.`);
    }
    const refTime = Math.round((args.ref_time ?? src.ref_time) * fps) / fps;
    const based = relativeTo(src, refTime);
    const ref = based.frames.find((f) => Math.abs(f.time - refTime) < 0.5 / fps);
    if (!ref || !ref.ok) throw new PlanarError("bad_args", `The track has no solved frame at ref_time ${r2(refTime)} s.`);
    const corners = args.corners as Vec2[];
    const solved = based.frames.filter((f) => f.ok && f.H);
    const frameT = (t: number) => Math.round(t * fps) / fps;
    const start = frameT(Math.max(0, args.start ?? solved[0].time));
    const end = frameT(Math.min(comp.duration - 1 / fps, args.end ?? solved[solved.length - 1].time));
    if (end < start) throw new PlanarError("bad_args", `end (${r2(end)} s) is before start (${r2(start)} s).`);
    const predAt = (t: number): Vec2[] | null => {
      const f = based.frames.find((x) => Math.abs(x.time - t) < 0.5 / fps);
      if (!f || !f.ok || !f.H) return null;
      const q = corners.map((c) => applyH(f.H as Mat3, c));
      return q.some((p) => p === null) ? null : (q as Vec2[]);
    };
    const times: number[] = [];
    for (let n = Math.round(start * fps); n <= Math.round(end * fps); n++) times.push(n / fps);
    const solvedIn = times.filter((t) => predAt(t) !== null);
    if (!solvedIn.length) throw new PlanarError("bad_args", `The track solved no frame between ${r2(start)} and ${r2(end)} s.`);
    // Frames the track did not solve between two it did (AE would interpolate the keys across them, and a fast move
    // slides the insert there: the HD tablet's at 6.72-6.92 s): predicted between their neighbours and measured too.
    const gapPred = new Map<number, Vec2[]>();
    for (const t of times) {
      if (t <= solvedIn[0] || t >= solvedIn[solvedIn.length - 1] || predAt(t) !== null) continue;
      const before = solvedIn.filter((x) => x < t).pop()!;
      const after = solvedIn.find((x) => x > t)!;
      const a = predAt(before)!;
      const b = predAt(after)!;
      const k = (t - before) / (after - before);
      gapPred.set(t, a.map((p, i) => [p[0] + (b[i][0] - p[0]) * k, p[1] + (b[i][1] - p[1]) * k] as Vec2));
    }
    const tracked = times.filter((t) => predAt(t) !== null || gapPred.has(t));
    const afterEnd = args.follow ? times.filter((t) => t > tracked[tracked.length - 1]) : [];
    const beforeStart = args.follow ? times.filter((t) => t < tracked[0]).reverse() : [];

    let note: WriteInfo | undefined;
    let checkpoint: Awaited<ReturnType<typeof autoCheckpoint>> | null = null;
    let showLayers: Array<{ index: number; id: number }> | null = null;
    if (isolate && expect) {
      showLayers = comp.layers.map((l) => ({ index: l.index, id: l.id }));
      if (showLayers.length === 0) throw new PlanarError("not_found", "isolate_layers matched no layer.");
      ctx.quarantine.assertClear();
      const guard = await verifyTargetGuard(ctx, expect, opId);
      checkpoint = await autoCheckpoint(ctx, guard, toolName);
      note = { opId, toolName, label, expect, checkpoint: checkpoint?.path ?? null };
      await noteBeforeWrite(ctx, note);
    }

    const budget = createRenderBudget({ maxRenders: args.max_renders, maxSeconds: args.max_seconds });
    const skipped: string[] = [];
    const stops: string[] = [];
    let blocked = false;
    const measure = async (renderId: number) => {
      const rows: Measured[] = [];
      let lastLines: Array<Line | null> | null = null;
      let key: ScreenKey | null | undefined;
      let index = 0;
      const one = async (t: number, pred: Vec2[], gate: number, followed: boolean): Promise<Measured | null> => {
        if (budget.exhausted()) {
          skipped.push(`${r2(t)} s: render budget reached`);
          return null;
        }
        let image: RgbaImage;
        try {
          image = (await renderFrame(ctx, opId, renderId, t, index++, framesDir, toolName)).image;
        } catch (err) {
          if (/timed out|not responding|busy/i.test(errMessage(err))) blocked = true;
          skipped.push(`${r2(t)} s: ${errMessage(err)}`);
          return null;
        }
        budget.spend();
        await yieldLoop();
        const scale = image.width / comp.width;
        if (key === undefined) {
          const sk = sampleKey(image, pred.map((p) => [p[0] * scale - 0.5, p[1] * scale - 0.5] as Vec2));
          key = sk && isKeyHue(sk.rgb) ? sk : null;
        }
        // Followed frames: a side a hand holds shows only in part (the HD tablet's left side above the fingers).
        const m = measureSides(image, pred, scale, key, followed ? { minShare: FOLLOW_MIN_SHARE } : {});
        const c = correctQuad(pred, m.lines, gate);
        lastLines = m.lines;
        return { time: r4(t), pred, got: c.corners, from: c.from, sides: m.sides.map((s, i) => (m.lines[i] && !c.used[i] ? "too far" : s)), used: c.used, followed, ...(followed ? { how: "sides" as const } : {}) };
      };
      const diag = (q: Vec2[]) => Math.max(dist(q[0], q[2]), dist(q[1], q[3]));
      for (const t of tracked) {
        if (blocked) break;
        const pred = predAt(t) ?? gapPred.get(t)!;
        const r = await one(t, pred, Math.max(EDGE_GATE_MIN, EDGE_GATE_SHARE * diag(pred)), false);
        if (r) rows.push(r);
      }
      // Past the track's ends: each frame predicted from the two before (the corners' own speed, from the smoothed
      // tracked frames at that end), then put on its sides: two or more where they say, one by shifting the whole quad
      // onto it (a hand over the rest, the rest out of the frame), none as predicted, for FOLLOW_BLIND frames at most.
      const follow = async (list: number[], dir: 1 | -1) => {
        if (!list.length) return;
        const onTrack = rows.filter((r) => !r.followed).sort((p, q) => p.time - q.time);
        if (onTrack.length < 2) {
          stops.push(`not followed from ${r2(dir > 0 ? list[0] : list[0])} s: fewer than two tracked frames were measured`);
          return;
        }
        const sm = smoothCorrections(onTrack, args.smooth_frames);
        const [ia, ib] = dir > 0 ? [onTrack.length - 2, onTrack.length - 1] : [1, 0];
        let a = { t: onTrack[ia].time, q: sm[ia] };
        let b = { t: onTrack[ib].time, q: sm[ib] };
        let blind = 0;
        for (const t of list) {
          if (blocked || budget.exhausted()) break;
          const k = (t - b.t) / (b.t - a.t);
          const pred = b.q.map((p, i) => [p[0] + (p[0] - a.q[i][0]) * k, p[1] + (p[1] - a.q[i][1]) * k] as Vec2);
          if (shownShare(pred, comp.width, comp.height) < FOLLOW_MIN_SHOWN) {
            stops.push(`${r2(t)} s: the surface is out of the frame`);
            break;
          }
          const r = await one(t, pred, FOLLOW_GATE_GAIN * Math.max(EDGE_GATE_MIN, EDGE_GATE_SHARE * diag(pred)), true);
          if (!r) break;
          let n = r.used.filter(Boolean).length;
          const gate = FOLLOW_GATE_GAIN * Math.max(EDGE_GATE_MIN, EDGE_GATE_SHARE * diag(pred));
          if (n >= 2 && r.got.some((p, i) => dist(p, pred[i]) > gate)) {
            // The sides measured do not make a quad near the prediction (a hand's edge taken for one): the one side
            // nearest where it was predicted moves the quad, the rest is not trusted.
            const near = r.used.map((u, i) => (u && lastLines![i] ? lineToSide(lastLines![i]!, pred[i], pred[(i + 1) % 4]) : Infinity));
            const best = near.indexOf(Math.min(...near));
            r.used = r.used.map((_, i) => i === best);
            n = 1;
          }
          if (n === 1) {
            r.got = shiftOntoSide(pred, r.used.indexOf(true), lastLines!);
            r.how = "shifted";
          } else if (n === 0) {
            r.got = pred;
            r.how = "predicted";
            blind++;
            if (blind > FOLLOW_BLIND) {
              stops.push(`${r2(t)} s: no side of the surface measured on ${blind} frames running`);
              break;
            }
          }
          if (n > 0) blind = 0;
          rows.push(r);
          a = b;
          b = { t, q: r.got };
        }
        // Frames followed blind at the very end are not kept: nothing after them said where the surface went.
        while (rows.length && rows[rows.length - 1].followed && rows[rows.length - 1].how === "predicted") rows.pop();
      };
      await follow(afterEnd, 1);
      await follow(beforeStart, -1);
      return rows;
    };

    let rows: Measured[];
    let temp: { copy_id: number; removed: boolean; error?: string } | null = null;
    if (showLayers && expect) {
      try {
        const wrapped = await withIsolatedPlate(ctx, opId, { compId: args.comp_id, showLayers, expect, toolName, note }, measure);
        rows = wrapped.value;
        temp = wrapped.temp;
      } finally {
        try {
          await noteAfterWrite(ctx, note!, { addStep: true });
        } catch {
          // reporting only
        }
      }
    } else {
      rows = await measure(args.comp_id);
    }

    // Tracked frames: the corrections smoothed in time. Followed frames: as measured.
    const onTrack = rows.filter((r) => !r.followed).sort((p, q) => p.time - q.time);
    const smoothed = smoothCorrections(onTrack, args.smooth_frames);
    const final = new Map<number, { quad: Vec2[]; row: Measured }>();
    onTrack.forEach((r, i) => final.set(r.time, { quad: smoothed[i], row: r }));
    for (const r of rows.filter((x) => x.followed)) final.set(r.time, { quad: r.got, row: r });

    // The reference's own corners as put on the sides (the given ones moved by the reference frame's correction): the
    // track maps them, so its reference frame stays the identity and ae_screen_replace, which re-bases the track on
    // ref_time, does not shift every frame by that correction (HD phone 01: 4 px on every frame).
    const atRef = final.get(r4(refTime));
    const refCorners: Vec2[] = atRef ? atRef.quad.map((p) => [p[0], p[1]] as Vec2) : corners;
    const frames: PlanarFrame[] = based.frames.map((f) => {
      // A frame not measured keeps the track's motion (reference px to its px, whatever corners are pinned).
      const got = final.get(r4(f.time));
      if (!got) return f;
      const sol = solveModel("perspective", refCorners, got.quad);
      return sol ? { ...f, ok: true, H: sol.H, note: "corners on the surface's own sides (ae_track_edges)" } : f;
    });
    for (const [t, got] of final) {
      if (frames.some((f) => Math.abs(f.time - t) < 0.5 / fps)) continue;
      const sol = solveModel("perspective", refCorners, got.quad);
      if (!sol) continue;
      frames.push({ time: t, ok: true, H: sol.H, points: based.ref_points.map(() => null), confidence: based.ref_points.map(() => null), rms_px: null, inliers: 0, note: "followed by the surface's own sides past the track (ae_track_edges)" });
    }
    frames.sort((p, q) => p.time - q.time);
    if (args.outside === "drop") {
      for (const f of frames) if (f.time < start - 0.5 / fps || f.time > end + 0.5 / fps) Object.assign(f, { ok: false, H: null, note: "outside the range ae_track_edges was given (outside: drop)" });
    }
    const out: PlanarTrack = { ...based, track_id: newTrackId(), frames, tracking: undefined, source: `${src.source} (corners on the surface's sides, from ${src.track_id})`, created: new Date().toISOString() };
    saveTrack(out);

    const moved = [...final.entries()].map(([t, g]) => {
      const pred = g.row.pred;
      const per = g.quad.map((p, k) => r2(dist(p, pred[k])));
      return { time: t, max_px: Math.max(...per), per_corner: per, sides: g.row.sides, followed: g.row.followed, how: g.row.how };
    });
    moved.sort((p, q) => p.time - q.time);
    const trackedMoves = moved.filter((m) => !m.followed);
    const worst = trackedMoves.reduce((m, x) => (x.max_px > m.max_px ? x : m), trackedMoves[0] ?? { time: 0, max_px: 0, per_corner: [], sides: [], followed: false });
    const followedN = moved.filter((m) => m.followed).length;
    const notes: string[] = [];
    if (trackedMoves.length && worst.max_px > 1) {
      const over = trackedMoves.filter((m) => m.max_px > 1);
      notes.push(
        `On ${over.length} of ${trackedMoves.length} tracked frames a corner moved more than 1 px onto the surface's own sides (worst ${worst.max_px} px at ${r2(worst.time)} s, ${CORNER_NAMES.map((n, k) => `${n} ${worst.per_corner[k]}`).join(", ")}): the track's quad had left the surface's outline there.`
      );
    }
    if (followedN) {
      const how = (h: string) => moved.filter((m) => m.followed && m.how === h).length;
      notes.push(`${followedN} frame(s) past the track followed: ${how("sides")} put on two sides or more, ${how("shifted")} shifted onto the one side measured (the quad's shape carried on from the frames before), ${how("predicted")} as predicted from the frames before. Past the track the corners are only as good as the sides measured: keep the insert's overscan, and let ae_screen_foreground key the plate over it.`);
    }
    const unmeasured = rows.filter((r) => !r.followed && r.from.every((v) => v === 0)).length;
    if (unmeasured) notes.push(`${unmeasured} tracked frame(s) had no side of the surface clear enough to measure: there the track is kept as it was.`);
    return {
      ok: true,
      track_id: out.track_id,
      source_track: src.track_id,
      ref_time: r4(refTime),
      // The corners to pin with this track at ref_time: the given ones put on the surface's sides there.
      corners: refCorners.map((p) => [r2(p[0]), r2(p[1])]),
      corners_moved_px: r2(Math.max(...refCorners.map((p, k) => dist(p, corners[k])))),
      kind: rows.length ? (rows[0].sides.some((s) => s === "outline") ? "outline" : "edges") : null,
      frames_measured: rows.length,
      frames_followed: followedN,
      first_time: frames.length ? r4(frames[0].time) : null,
      last_time: frames.length ? r4(frames[frames.length - 1].time) : null,
      moved: { worst: { time: worst.time, max_px: worst.max_px }, frames_over_1px: trackedMoves.filter((m) => m.max_px > 1).length },
      per_frame: moved.slice(0, 400).map((m) => ({ time: m.time, max_px: m.max_px, sides: m.sides.map((s, i) => `${SIDE_NAMES[i]} ${s}`), ...(m.followed ? { followed: m.how ?? "sides" } : {}) })),
      stops,
      skipped: skipped.slice(0, 20),
      budget: { ...budget.used, max_renders: args.max_renders, max_seconds: args.max_seconds },
      ...(temp ? { isolate: temp } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      notes,
      next: "Use the track_id with the returned corners and ref_time: ae_screen_replace (and ae_screen_foreground) pin to the surface's own outline on every measured frame.",
    };
  });
}

export const trackEdgesTools: ToolDefinition<any>[] = [
  {
    name: "ae_track_edges",
    description:
      "Puts a planar track's corners on the surface's own sides, frame by frame, and follows the surface by its sides past where the track ends. Every frame in the range is rendered (the plate alone with isolate_layers) and each side of the quad the track predicts is measured on the surface: a green or blue screen's outline, or the straight edge any other surface's side follows (a plate, a frame, a sign). A corner whose two sides were measured goes where they meet; with one, it moves onto it; with none, the track's stays. " +
      "For a track that follows a surface's texture while its outline moves otherwise: on HD plate 08 the licence plate's top edge sat 7-9 px below the track's for the first two seconds and the new plate's top strip lay over the car (ae_screen_replace notes such frames). And for a screen that leaves the frame where its track stops (lifted away, blurred): it is followed while two of its sides show. " +
      "Saves a new track (the source is left as it is) and returns its track_id, how far each frame's corners moved and which sides were measured. Read-only for the project, except isolate_layers' temporary comp (two undo entries).",
    schema: AeTrackEdgesSchema,
    handler: async (args: AeTrackEdgesArgs, ctx: ToolContext) => {
      try {
        return await trackEdges(ctx, args);
      } catch (err) {
        if (err instanceof PlanarError) return { ok: false as const, error: err.code, message: err.message };
        throw err;
      }
    },
  },
];
