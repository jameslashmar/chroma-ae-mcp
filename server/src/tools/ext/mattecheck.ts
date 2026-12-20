/**
 * server/src/tools/ext/mattecheck.ts
 *
 * ae_matte_check: is a matte clean? From the alpha of a rendered layer (or the comp's own alpha):
 * holes in the subject, garbage outside it (specks and a faint veil), how wide the soft edge is, and
 * whether the edge chatters (pixels that go up and down from one frame to the next, which smooth
 * motion does not do). A key, a roto, a garbage matte or a track matte all end up as alpha, so one
 * check serves them all. Read-only for the user's work: with `layer`, the layer is rendered alone in
 * a temporary copy of the comp that is removed in the same call.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { z } from "zod";
import { buildJsxCall } from "../../jsx.js";
import { overallVerdict, pictureFirst, withPicture, type PictureBlock, type PictureCheck } from "../../picture-verdict.js";
import { attachImages, proofImagePart, type ImagePart } from "../../proof-image.js";
import { defaultFramesDir } from "../render.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, LayerSelectorSchema, type ToolContext, type ToolDefinition } from "../common.js";
import { autoCheckpoint, verifyTargetGuard } from "../mutate.js";
import { captureCompFrame, decodePngFile } from "./frames.js";
import { edgeAlignment, lumaOfRgba, type EdgeMark, type EdgeResult } from "./matte-edge.js";
import { withIsolatedPlate } from "./planar.js";
import { drawLabel, encodePng, fillRect, writeScaledCopy } from "./png-utils.js";
import { queued } from "./track.js";

const r3 = (v: number): number => Math.round(v * 1000) / 1000;

/**
 * Times checked when `samples` is not given. Each sample renders three matte frames (for chatter) and, for the edge
 * check, one picture frame: 8 samples are 32 renders, about a minute at 1 to 2 s a frame. That is twice the old 4
 * and spreads over a layer's whole in/out densely enough to catch a matte that drifts between samples.
 */
export const DEFAULT_SAMPLES = 8;
/** The most samples one call checks. */
export const MAX_SAMPLES = 12;
/** Seconds of rendering after which no new sample is started. What was done is judged and the verdict is not_verified. */
export const DEFAULT_MAX_SECONDS = 90;
/** The clock the budget reads; a test replaces it. */
export const matteDeps = { now: (): number => Date.now() };
const SOLID = 0.95;
const CLEAR = 0.05;

export interface MatteFrame {
  /** Pixels of the subject (alpha at least 0.5, the largest piece). */
  subject_px: number;
  /** Enclosed see-through pieces inside the subject: count and pixels, largest first (up to 5 with their centre). */
  holes: { count: number; px: number; largest: Array<{ px: number; at: [number, number] }> };
  /** Share of the subject's core (more than 3 px inside its edge) that is not solid (alpha under 0.95). */
  core_not_solid: number;
  /** Separate solid pieces outside the subject. */
  garbage: { count: number; px: number; largest: Array<{ px: number; at: [number, number] }> };
  /** Faint alpha (0.02-0.5) more than 8 px from the subject: a veil left by the key. */
  veil_px: number;
  /** Mean width of the soft edge in px: semi-transparent pixels next to the edge over the edge's length. */
  edge_width_px: number;
  edge_length_px: number;
}

/** Connected pieces (4-neighbour) of `on`, each with its pixels, bounding box test for the border, and centre. */
function pieces(on: Uint8Array, w: number, h: number, labelsOut?: Int32Array): Array<{ px: number; touchesBorder: boolean; cx: number; cy: number; label: number }> {
  const label = labelsOut ?? new Int32Array(w * h);
  label.fill(-1);
  const out: Array<{ px: number; touchesBorder: boolean; cx: number; cy: number; label: number }> = [];
  const stack: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!on[s] || label[s] !== -1) continue;
    const id = out.length;
    let px = 0;
    let sx = 0;
    let sy = 0;
    let border = false;
    label[s] = id;
    stack.push(s);
    while (stack.length) {
      const k = stack.pop()!;
      const x = k % w;
      const y = (k - x) / w;
      px++;
      sx += x;
      sy += y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
      const nb = [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, y > 0 ? k - w : -1, y < h - 1 ? k + w : -1];
      for (const n of nb) {
        if (n >= 0 && on[n] && label[n] === -1) {
          label[n] = id;
          stack.push(n);
        }
      }
    }
    out.push({ px, touchesBorder: border, cx: sx / px, cy: sy / px, label: id });
  }
  return out;
}

/** Distance (4-neighbour steps, capped) from each pixel to the nearest pixel where `inside` changes. */
function edgeDistance(inside: Uint8Array, w: number, h: number, cap: number): Uint8Array {
  const d = new Uint8Array(w * h).fill(cap);
  let frontier: number[] = [];
  for (let k = 0; k < w * h; k++) {
    const x = k % w;
    const v = inside[k];
    if ((x > 0 && inside[k - 1] !== v) || (x < w - 1 && inside[k + 1] !== v) || (k >= w && inside[k - w] !== v) || (k < w * (h - 1) && inside[k + w] !== v)) {
      d[k] = 0;
      frontier.push(k);
    }
  }
  for (let step = 1; step < cap && frontier.length; step++) {
    const next: number[] = [];
    for (const k of frontier) {
      const x = k % w;
      for (const n of [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, k >= w ? k - w : -1, k < w * (h - 1) ? k + w : -1]) {
        if (n >= 0 && d[n] > step) {
          d[n] = step;
          next.push(n);
        }
      }
    }
    frontier = next;
  }
  return d;
}

/** One frame's alpha (0..1, row-major) judged. */
export function analyseMatte(alpha: Float32Array, w: number, h: number): MatteFrame {
  const n = w * h;
  const half = new Uint8Array(n);
  for (let k = 0; k < n; k++) half[k] = alpha[k] >= 0.5 ? 1 : 0;
  const labels = new Int32Array(n);
  const solidPieces = pieces(half, w, h, labels).sort((a, b) => b.px - a.px);
  const subject = solidPieces[0];
  const empty: MatteFrame = { subject_px: 0, holes: { count: 0, px: 0, largest: [] }, core_not_solid: 0, garbage: { count: 0, px: 0, largest: [] }, veil_px: 0, edge_width_px: 0, edge_length_px: 0 };
  if (!subject) return empty;
  const isSubject = new Uint8Array(n);
  for (let k = 0; k < n; k++) isSubject[k] = labels[k] === subject.label ? 1 : 0;
  const clearish = new Uint8Array(n);
  for (let k = 0; k < n; k++) clearish[k] = isSubject[k] ? 0 : 1;
  const outside = pieces(clearish, w, h);
  const holeList = outside.filter((p) => !p.touchesBorder);
  // Garbage: solid pieces other than the subject, outside every hole (a solid island inside a hole is the subject's business).
  const garbageList = solidPieces.slice(1);
  // Edge: the subject's boundary, and the soft pixels near it.
  const dist = edgeDistance(isSubject, w, h, 12);
  let edgeLen = 0;
  let soft = 0;
  let core = 0;
  let coreSoft = 0;
  let veil = 0;
  for (let k = 0; k < n; k++) {
    const a = alpha[k];
    if (isSubject[k] && dist[k] === 0) edgeLen++;
    if (a > CLEAR && a < SOLID && dist[k] <= 6) soft++;
    if (isSubject[k] && dist[k] > 3) {
      core++;
      if (a < SOLID) coreSoft++;
    }
    if (!isSubject[k] && a > 0.02 && a < 0.5 && dist[k] > 8) veil++;
  }
  const top = (list: typeof outside) =>
    list
      .slice()
      .sort((a, b) => b.px - a.px)
      .slice(0, 5)
      .map((p) => ({ px: p.px, at: [Math.round(p.cx), Math.round(p.cy)] as [number, number] }));
  return {
    subject_px: subject.px,
    holes: { count: holeList.length, px: holeList.reduce((s, p) => s + p.px, 0), largest: top(holeList) },
    core_not_solid: core ? r3(coreSoft / core) : 0,
    garbage: { count: garbageList.length, px: garbageList.reduce((s, p) => s + p.px, 0), largest: top(garbageList) },
    veil_px: veil,
    edge_width_px: edgeLen ? r3(soft / edgeLen) : 0,
    edge_length_px: edgeLen,
  };
}

/**
 * Edge chatter over three consecutive frames: the share of soft or edge pixels of the middle frame
 * whose alpha goes up then down (or down then up) by more than `step` on both sides. Smooth motion
 * moves alpha one way; chatter flips it.
 */
export function edgeChatter(a: Float32Array, b: Float32Array, c: Float32Array, step = 0.15): number {
  let edge = 0;
  let flips = 0;
  for (let k = 0; k < b.length; k++) {
    const lo = Math.min(a[k], b[k], c[k]);
    const hi = Math.max(a[k], b[k], c[k]);
    if (hi < CLEAR || lo > SOLID) continue;
    edge++;
    const d1 = b[k] - a[k];
    const d2 = b[k] - c[k];
    if ((d1 > step && d2 > step) || (d1 < -step && d2 < -step)) flips++;
  }
  return edge ? flips / edge : 0;
}

export const AeMatteCheckSchema = z.object({
  comp_id: z.number().int(),
  layer: LayerSelectorSchema.optional().describe("The layer whose alpha is the matte (a keyed plate, a roto, a precomp with a track matte). It is rendered alone in a temporary copy of the comp (removed in the same call; needs `expect`). Default: the comp's own alpha (e.g. a keyed-subject precomp)."),
  with_layers: z.array(LayerSelectorSchema).max(20).optional().describe("Layers to keep on with `layer` in the copy: its track matte layer, a garbage matte, a holdout."),
  start: z.number().min(0).optional().describe("First time, seconds. Default the layer's in point with `layer`, else the work area start. Kept inside the comp."),
  end: z.number().min(0).optional().describe("Last time, seconds. Default the layer's out point with `layer`, else the work area end. Kept inside the comp: a layer longer than the comp is checked over the comp's duration only."),
  samples: z.number().int().min(1).max(MAX_SAMPLES).default(DEFAULT_SAMPLES).describe("Times checked, spread over the range; each renders three consecutive frames (for chatter) and, for the edge check, one picture frame. Default 8."),
  edge: z.enum(["auto", "off"]).default("auto").describe("auto: also check that the matte's outline (the 50% alpha contour) sits on an edge of the picture, on every sampled frame, when there is a real picture to compare with: `plate` given, or a matte `layer` with no picture of its own (a shape layer, a masked solid). For a keyed footage or precomp layer, or the comp's own alpha, without `plate` the edge check is skipped with a note (no picture block). off: alpha only."),
  plate: LayerSelectorSchema.optional().describe("The layer that shows the picture the matte has to follow (the footage under a roto, the original plate under a key). It is rendered alone in a temporary copy of the comp. Default, only when `layer` has no picture of its own (a shape layer, a masked solid): every other enabled layer of the comp, without `layer` and `with_layers`. For a footage or precomp `layer`, or without `layer`, and no `plate`, the edge check is skipped. Needs `expect`."),
  max_seconds: z.number().min(5).max(600).default(DEFAULT_MAX_SECONDS).describe("Rendering budget in seconds. No new sample is started after it; the frames done are judged and the picture verdict is not_verified. Default 90."),
  min_hole_px: z.number().int().min(1).max(100000).default(4).describe("Holes and garbage pieces smaller than this are ignored (noise). Default 4 px."),
  expect: ExpectSchema.optional().describe("Needed with `layer` or `plate` (the temporary copy is a write)."),
});
type Args = z.infer<typeof AeMatteCheckSchema>;

function alphaOf(img: { width: number; height: number; data: Uint8Array | Buffer }): Float32Array {
  const out = new Float32Array(img.width * img.height);
  for (let k = 0; k < out.length; k++) out[k] = img.data[k * 4 + 3] / 255;
  return out;
}

export const matteCheckTools: ToolDefinition<any>[] = [
  {
    name: "ae_matte_check",
    description:
      "Checks a matte (any alpha: a key, a roto, a garbage or track matte) on rendered frames: holes inside the subject (enclosed see-through pieces, with where the largest are), how much of the subject's core is not solid, garbage outside it (separate solid specks, and a faint veil more than 8 px away), " +
      "how wide the soft edge is (px), and edge chatter (the share of edge pixels whose alpha flips up and down over three consecutive frames: smooth motion never does that). " +
      "Give `layer` to check one layer's alpha (rendered alone in a temporary copy of the comp, removed in the same call; keep its track matte with `with_layers`; needs `expect`), or leave it out to check the comp's own alpha (a keyed-subject precomp). " +
      "Some holes are real (the gap between an arm and a body): the result says where they are, so look before filling them. Pairs with ae_key_greenscreen, which reports holes and spill for its own key. " +
      "The range defaults to the layer's in and out point, limited to the comp (the work area without `layer`), and 8 samples, within a rendering budget (`max_seconds`, default 90; a budget cut is not_verified). " +
      "The edge check (`edge`, on by default when there is a real picture to compare with) looks at whether the matte's outline (the 50% alpha contour, also for a soft or feathered matte) sits on an edge of the PICTURE: along the outline it compares the picture's gradient with the gradient up to 12 px to either side, on every sampled frame. The picture is `plate` rendered alone, or, when `layer` has no colour of its own (a shape or roto layer, a masked solid), every other enabled layer (the footage under it). When the matte layer is the footage or a precomp itself (a keyed plate), or without `layer`, the other layers show a different picture, so without `plate` the edge check is skipped with a note and the alpha findings alone decide `verdict`: give `plate` (the clean plate or the original footage layer) to check the outline against the picture. An outline that mostly sits where the picture has no edge is a warn or fail in `picture` (with a proof image of the worst frame: green outline points on an edge, red off it); flat colour or graphics near the outline is not_measurable. A matte check writes nothing, so `ok` stays true when the check ran: the verdict is in `picture.verdict`, and not_verified or fail also show in `verdict` and `findings`. " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeMatteCheckSchema,
    handler: async (args: Args, ctx: ToolContext) => {
      if (args.layer && !args.expect) return { ok: false, error: "bad_args", message: "`layer` renders a temporary copy of the comp, a write: give `expect` (project_path from ae_status)." };
      if (args.plate && !args.expect) return { ok: false, error: "bad_args", message: "`plate` renders a temporary copy of the comp, a write: give `expect` (project_path from ae_status)." };
      const opId = ctx.bridge.newOpId();
      const framesDir = defaultFramesDir();
      fs.mkdirSync(framesDir, { recursive: true });
      const toolName = "ae_matte_check";
      const label = `${toolName}(${args.comp_id})`;
      type CompLayer = { index: number; id: number; name: string; type?: string; sourceId?: number; inPoint?: number | string; outPoint?: number | string; enabled?: boolean };
      return queued(ctx, label, opId, async () => {
        const comp = (await ctx.bridge.evalRaw<{ width: number | string; height: number | string; fps: number | string; workAreaStart: number | string; workAreaDuration: number | string; duration: number | string; layers?: CompLayer[] }>({ id: `${opId}_comp`, script: buildJsxCall("getComp", { comp_id: args.comp_id }), label: `${label} getComp`, mutates: false, toolName })).result;
        const fps = Number(comp.fps) > 0 ? Number(comp.fps) : 25;
        const fd = 1 / fps;
        const compLayers = comp.layers ?? [];
        const matteSel = args.layer ? [args.layer, ...(args.with_layers ?? [])] : [];
        const request = [...matteSel, ...(args.plate ? [args.plate] : [])];
        let show: Array<{ index: number; id: number }> | null = null;
        let plateShow: Array<{ index: number; id: number }> | null = null;
        let checkpoint: unknown = null;
        let layerIn: number | undefined;
        let layerOut: number | undefined;
        if (request.length > 0) {
          const planar = (await ctx.bridge.evalRaw<{ layers: Array<{ index: number; id: number; name: string }> }>({ id: `${opId}_layers`, script: buildJsxCall("planarComp", { comp_id: args.comp_id, layers: request }), label: `${label} layers`, mutates: false, toolName })).result;
          const pick = (sel: { id?: number; index?: number; name?: string }) => planar.layers.find((l) => (sel.id !== undefined ? l.id === sel.id : sel.index !== undefined ? l.index === sel.index : l.name === sel.name));
          const wanted = request.map(pick);
          if (wanted.some((l) => !l)) return { ok: false, error: "not_found", message: "A layer in `layer`, `with_layers` or `plate` was not found." };
          const picked = wanted.map((l) => ({ index: l!.index, id: l!.id }));
          if (args.layer) show = picked.slice(0, matteSel.length);
          if (args.plate) plateShow = [picked[picked.length - 1]];
          const main = args.layer ? compLayers.find((l) => l.id === picked[0].id) : undefined;
          if (main && Number.isFinite(Number(main.inPoint)) && Number.isFinite(Number(main.outPoint))) {
            layerIn = Number(main.inPoint);
            layerOut = Number(main.outPoint);
          }
          {
            const guard = await verifyTargetGuard(ctx, { project_path: args.expect!.project_path, comp_id: args.expect!.comp_id ?? args.comp_id }, opId);
            checkpoint = await autoCheckpoint(ctx, guard, toolName);
          }
        }
        // The default range is the layer's own in and out (the matte only exists there), else the work area as before.
        const workStart = Number(comp.workAreaStart);
        const workEnd = workStart + Number(comp.workAreaDuration);
        // Never past the comp: a layer longer than the comp has an out point beyond its duration, and a frame past the end
        // renders as the last frame. The last frame of a sample's triple (t + 2 frames) stays on the comp's last frame.
        const compDuration = Number(comp.duration);
        const lastFrame = Number.isFinite(compDuration) && compDuration > 0 ? Math.max(0, compDuration - fd) : Infinity;
        const wantStart = Math.max(0, args.start ?? layerIn ?? workStart);
        const wantEnd = args.end ?? (layerOut ?? workEnd) - fd;
        const start = Math.min(wantStart, Math.max(0, lastFrame - 2 * fd));
        const end = Math.max(start, Math.min(wantEnd, lastFrame) - 2 * fd);
        const clampedToComp = wantStart > start || wantEnd > lastFrame;
        const times: number[] = [];
        for (let i = 0; i < args.samples; i++) times.push(args.samples === 1 ? start : start + ((end - start) * i) / (args.samples - 1));

        // A matte layer whose RGB is the picture: footage or a precomp (an AV layer with a source that is not a solid).
        // Shape, text and layers with no source, and solids (masked), have no picture of their own.
        const carriesPicture = async (l: CompLayer): Promise<boolean> => {
          if (l.type !== "AVLayer" || typeof l.sourceId !== "number") return false;
          const solids = new Set<number>();
          let offset = 0;
          for (let page = 0; page < 20; page++) {
            const res = (await ctx.bridge.evalRaw<{ items?: Array<{ id: number }>; next_offset?: number | null }>({ id: `${opId}_solids${page}`, script: buildJsxCall("getProject", { type: "solid", sort: "id", depth: 20, offset }), label: `${label} solids`, mutates: false, toolName })).result;
            for (const it of res.items ?? []) solids.add(it.id);
            if (typeof res.next_offset !== "number") break;
            offset = res.next_offset;
          }
          return !solids.has(l.sourceId);
        };

        // What the edge check compares the outline with: the plate, or (for a matte layer with no picture of its own) every
        // other enabled layer. With neither, the check is skipped: no check is listed, so it cannot make the verdict not_verified.
        let edgeNote: string | null = null;
        let edgeSkip: string | null = null;
        let pictureShow: Array<{ index: number; id: number }> | null = plateShow;
        if (args.edge === "off") {
          pictureShow = null;
        } else if (!pictureShow) {
          if (args.layer) {
            const matteIds = new Set(show!.map((l) => l.id));
            const matteLayer = compLayers.find((l) => l.id === show![0].id);
            if (matteLayer && (await carriesPicture(matteLayer))) {
              edgeSkip = `The edge check was skipped: "${matteLayer.name}" carries the picture itself (footage or a precomp), so the other layers show a different picture. Pass \`plate\` (the clean plate or the original footage layer) to check the outline against the picture.`;
            } else {
              const others = compLayers.filter((l) => !matteIds.has(l.id) && l.enabled !== false).map((l) => ({ index: l.index, id: l.id }));
              if (others.length > 0) pictureShow = others;
              else edgeSkip = "The edge check was skipped: no other enabled layer shows the picture the matte has to follow. Pass `plate` to check the outline against the picture.";
            }
          } else {
            edgeSkip = "The edge check was skipped: without `layer` the comp's own alpha is the matte and there is no picture to compare its outline with. Pass `plate` (and `expect`) to check the outline against the picture.";
          }
        }
        const wantEdge = args.edge !== "off" && edgeSkip === null;

        type Row = { time: number; frame: MatteFrame; chatter: number; edge: EdgeResult | null };
        const holder: { worst: { time: number; edge: EdgeResult; png: { width: number; height: number; data: Buffer | Uint8Array } } | null } = { worst: null };
        const started = matteDeps.now();
        let cut = false;
        const sampleAll = async (renderId: number, pictureId: number | null): Promise<Row[]> => {
          const rows: Row[] = [];
          let fi = 0;
          for (const t of times) {
            if (rows.length > 0 && (matteDeps.now() - started) / 1000 > args.max_seconds) {
              cut = true;
              break;
            }
            const triple: Float32Array[] = [];
            let w = 0;
            let h = 0;
            for (const dt of [0, fd, 2 * fd]) {
              const snap = await captureCompFrame({ ctx, opId, compId: renderId, time: t + dt, frameIndex: fi++, framesDir, toolName });
              const img = decodePngFile(snap.path);
              fs.rmSync(snap.path, { force: true });
              w = img.width;
              h = img.height;
              triple.push(alphaOf(img));
            }
            let edge: EdgeResult | null = null;
            if (pictureId !== null) {
              const snap = await captureCompFrame({ ctx, opId, compId: pictureId, time: t + fd, frameIndex: fi++, framesDir, toolName });
              const pic = decodePngFile(snap.path);
              fs.rmSync(snap.path, { force: true });
              if (pic.width === w && pic.height === h) {
                edge = edgeAlignment(triple[1], { width: w, height: h, luma: lumaOfRgba(pic.data, w, h) });
                if (edge.verdict !== "not_measurable" && (holder.worst === null || (edge.share ?? 1) < (holder.worst.edge.share ?? 1))) holder.worst = { time: t + fd, edge, png: pic };
              } else {
                edgeNote = `The picture frame is ${pic.width} x ${pic.height} and the matte frame ${w} x ${h}: they cannot be compared.`;
              }
            }
            rows.push({ time: t + fd, frame: analyseMatte(triple[1], w, h), chatter: edgeChatter(triple[0], triple[1], triple[2]), edge });
          }
          return rows;
        };
        const withPictureComp = async (renderId: number): Promise<Row[]> => {
          if (!wantEdge || !pictureShow) return sampleAll(renderId, null);
          const inner = await withIsolatedPlate(ctx, `${opId}p`, { compId: args.comp_id, showLayers: pictureShow, expect: args.expect ?? { project_path: "" }, toolName }, (pictureId) => sampleAll(renderId, pictureId));
          return inner.value;
        };
        const run = await withIsolatedPlate(ctx, opId, { compId: args.comp_id, showLayers: show, expect: args.expect ?? { project_path: "" }, toolName }, withPictureComp);
        const rows = run.value;
        const minPx = args.min_hole_px;
        const keep = (list: Array<{ px: number; at: [number, number] }>) => list.filter((p) => p.px >= minPx);
        const frames = rows.map((r) => ({
          time: r3(r.time),
          subject_px: r.frame.subject_px,
          holes: keep(r.frame.holes.largest),
          holes_total: r.frame.holes.count,
          core_not_solid: r.frame.core_not_solid,
          garbage: keep(r.frame.garbage.largest),
          garbage_total: r.frame.garbage.count,
          veil_px: r.frame.veil_px,
          edge_width_px: r.frame.edge_width_px,
          edge_chatter: r3(r.chatter),
          ...(r.edge ? { edge_on_picture_edge: r.edge.share === null ? null : r3(r.edge.share), edge_judged_points: r.edge.judged, edge_verdict: r.edge.verdict } : {}),
        }));
        const maxOf = (f: (x: (typeof frames)[number]) => number) => Math.max(...frames.map(f));
        const findings: string[] = [];
        if (frames.every((f) => f.subject_px === 0)) findings.push("No subject: the alpha is empty (is the matte on this layer, or does it need its track matte in with_layers?).");
        if (maxOf((f) => f.holes.length) > 0) findings.push(`Holes inside the subject on ${frames.filter((f) => f.holes.length).length} of ${frames.length} frames (largest ${maxOf((f) => f.holes[0]?.px ?? 0)} px): fill them (choke and grow, Key Cleaner, a core matte) unless they are real gaps.`);
        if (maxOf((f) => f.core_not_solid) > 0.01) findings.push(`Up to ${Math.round(maxOf((f) => f.core_not_solid) * 1000) / 10}% of the subject's core is not solid: the key is see-through inside (clip white, or a core matte).`);
        if (maxOf((f) => f.garbage.length) > 0) findings.push(`Garbage outside the subject (up to ${maxOf((f) => f.garbage.length)} pieces): a garbage matte (ae_garbage_matte) or clip black.`);
        if (maxOf((f) => f.veil_px) > 50) findings.push(`A faint veil away from the subject (up to ${maxOf((f) => f.veil_px)} px of alpha 0.02-0.5): clip black.`);
        if (maxOf((f) => f.edge_chatter) > 0.05) findings.push(`The edge chatters (up to ${Math.round(maxOf((f) => f.edge_chatter) * 100)}% of edge pixels flip between frames): soften or blur the matte over time, or stabilise the key settings.`);

        // The edge check, as one picture block.
        let picture: PictureBlock | undefined;
        let image: ImagePart | null = null;
        if (wantEdge) {
          const checks: PictureCheck[] = [];
          const measured = rows.filter((r) => r.edge && r.edge.verdict !== "not_measurable");
          if (edgeNote) {
            checks.push({ check: "edge", verdict: "not_verified", not_measurable: true, summary: edgeNote });
          } else if (measured.length === 0) {
            checks.push({
              check: "edge",
              verdict: "not_verified",
              not_measurable: true,
              summary: "The picture has no usable edge near the matte's outline on any sampled frame (flat colour or graphics, or too little outline): there is nothing to compare, so the outline's position was not checked.",
            });
          } else {
            const bad = measured.filter((r) => r.edge!.verdict === "fail");
            const weak = measured.filter((r) => r.edge!.verdict === "warn");
            const worstRow = measured.reduce((a, b) => ((b.edge!.share ?? 1) < (a.edge!.share ?? 1) ? b : a));
            const pct = (r: Row) => Math.round((r.edge!.share ?? 0) * 100);
            const verdict = bad.length > 0 ? ("fail" as const) : weak.length > 0 ? ("warn" as const) : ("pass" as const);
            const summary =
              verdict === "pass"
                ? `The matte's outline sits on an edge of the picture on all ${measured.length} measurable frames (worst ${pct(worstRow)}% of the outline, at ${r3(worstRow.time)}s).`
                : `The matte's outline is mostly not on an edge of the picture on ${bad.length + weak.length} of ${measured.length} measurable frames (worst ${pct(worstRow)}% on an edge at ${r3(worstRow.time)}s): it looks shifted, or the matte is not following the picture.`;
            checks.push({ check: "edge", verdict, summary, ...(verdict === "pass" ? {} : { worst_times: [...bad, ...weak].slice(0, 5).map((r) => r3(r.time)) }) });
            if (verdict !== "pass") findings.push(`${summary} See the proof image: red marks are outline points off the picture's edge.`);
          }
          if (cut) checks.push({ check: "budget", verdict: "not_verified", summary: `Only ${rows.length} of ${times.length} samples were rendered before the ${args.max_seconds} s budget ran out; the rest of the range was not checked.` });
          let proofPath: string | undefined;
          const worst = holder.worst;
          if (worst) {
            try {
              proofPath = path.join(framesDir, `matte_edge_proof_c${args.comp_id}_${Date.now()}.png`);
              fs.writeFileSync(proofPath, encodePng(drawEdgeProof(worst.png, worst.edge.marks, `${r3(worst.time)}s: ${Math.round((worst.edge.share ?? 0) * 100)}% of the outline on an edge (green on, red off)`)));
              image = proofImagePart(proofPath);
              if (!image) image = proofImagePart(writeScaledCopy(proofPath, proofPath.replace(/\.png$/i, "_small.png"), { maxSize: 640 }).path);
            } catch {
              proofPath = undefined;
            }
          }
          picture = { verdict: overallVerdict(checks), checks, range: [r3(times[0] + fd), r3(rows[rows.length - 1].time)], frames_checked: rows.length, ...(proofPath ? { proof_path: proofPath } : {}) };
        }
        const result: Record<string, unknown> = {
          ok: true,
          verdict: findings.length ? "needs work" : "clean",
          range_checked: { start: r3(start), end: r3(end + 2 * fd), default_from: args.start === undefined && args.end === undefined ? (layerIn !== undefined ? "layer in and out" : "work area") : "given", ...(clampedToComp ? { clamped_to_comp: true } : {}) },
          frames,
          edge_width_px: { min: Math.min(...frames.map((f) => f.edge_width_px)), max: maxOf((f) => f.edge_width_px) },
          findings,
          ...(run.temp ? { temp_comp: { copy_removed: run.temp.removed, ...(run.temp.error ? { error: run.temp.error } : {}) }, checkpoint } : {}),
          notes: [
            "Measured on the 8-bit alpha AE renders. Holes are see-through pieces the subject surrounds; garbage is separate solid pieces; both ignore pieces under min_hole_px.",
            "The edge check compares the 50% alpha contour with the picture's gradient (see picture); a matte check writes nothing, so `ok` stays true when the check ran and the verdict is in `picture`.",
            ...(edgeSkip ? [edgeSkip] : []),
          ],
          ...(edgeSkip ? { edge_check: { skipped: true, reason: edgeSkip } } : {}),
        };
        if (!picture) return result;
        const report = reportForEdge(picture);
        // pass and warn go through withPicture. A fail or not_verified on a read-only check is not a failed write: no code, no `applied`.
        const final = picture.verdict === "pass" || picture.verdict === "warn" ? withPicture(result, picture, report) : pictureFirst({ ...result, ok: true, picture, report_to_user: report });
        return attachImages(final, image ? [image] : []);
      });
    },
  },
];

function reportForEdge(picture: PictureBlock): string {
  const c = picture.checks.find((x) => x.verdict === "fail") ?? picture.checks.find((x) => x.verdict === "not_verified" && x.not_measurable !== true) ?? picture.checks.find((x) => x.verdict === "warn") ?? picture.checks[0];
  if (picture.verdict === "pass") return `The matte check ran: ${c.summary}`;
  if (picture.verdict === "warn") return `The matte check ran, with a note: ${c.summary}`;
  if (picture.verdict === "fail") return `The matte's outline does not follow the picture: ${c.summary}`;
  return `The matte's outline was not verified against the picture: ${c.summary}`;
}

/** The picture of the worst frame with the matte's outline drawn on it: green where it sits on an edge, red where it does not. */
function drawEdgeProof(src: { width: number; height: number; data: Buffer | Uint8Array }, marks: EdgeMark[], text: string) {
  const png = new PNG({ width: src.width, height: src.height });
  Buffer.from(src.data).copy(png.data);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  for (const m of marks) {
    if (m.hit === null) continue;
    fillRect(png, m.x - 1, m.y - 1, 2, 2, m.hit ? [40, 220, 80, 255] : [255, 40, 40, 255]);
  }
  drawLabel(png, text, 4, 4, 1, [255, 255, 255, 255], [0, 0, 0, 200]);
  return png;
}
