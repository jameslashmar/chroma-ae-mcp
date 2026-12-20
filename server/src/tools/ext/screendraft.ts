/**
 * server/src/tools/ext/screendraft.ts
 *
 * ae_screen_draft: a rectangle with a null at each corner that the USER seats on a screen, and the tool then takes the
 * corners from where the nulls ended up. For a screen whose corners the tool cannot verify on its own (ae_screen_replace
 * refuses those with corners_not_verified), and for a replaced screen the user says sits wrong: the model does not
 * guess new corners, it makes the draft, the user drags the four nulls, and the corners come from there.
 *
 * - create: five guide layers at the top of the comp in ONE undo group: four 2D nulls "Screen draft UL / UR / LR / LL" at
 *   the corners and a stroked closed shape layer "Screen draft outline" whose vertices follow the nulls by expression
 *   (it redraws live while the user drags). Corners come from `corners`, from an existing screen insert's pinned
 *   corners (`insert_layer`) or from a stored track (`track`). With `follow_track` the nulls are keyed over the track's
 *   range, so the user can scrub, see where the rectangle leaves the screen and correct it at that frame. A draft that
 *   is already there is moved, not doubled (unless replace is false).
 * - read: the four corners in comp px at a time (default the playhead, where the user left it), whether they make a
 *   convex quad of sensible size, how far each null is from where create put it. Writes nothing: it does not repair a draft
 *   a call left switched off (hidden_by_tool), it says so in notes; create and remove repair it, as writes.
 * - remove: the draft's five layers and nothing else.
 *
 * The layers are found again by the comment each carries (see screendraft-core.ts), not by name.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { PNG } from "pngjs";
import { z } from "zod";
import { buildJsxCall } from "../../jsx.js";
import { repairStaleDraft, staleHiddenRoles } from "../../draft-hide.js";
import { attachImages, proofImagePart } from "../../proof-image.js";
import type { ReceiptMismatch } from "../../receipts.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, LayerSelectorSchema, type ExpectGuard, type ToolContext, type ToolDefinition } from "../common.js";
import { defaultFramesDir } from "../render.js";
import { layerToComp, type ChainLink } from "./comp-space.js";
import { applyH, frameAt, quadCheck, relativeTo, type PlanarTrack, type Vec2 } from "./planar-math.js";
import { fail, PlanarError, resolveTrackSource, TrackSourceSchema } from "./planar.js";
import { encodePng } from "./png-utils.js";
import { LABEL_DRAFT, LABEL_DRAFT_FIRST, LABEL_DRAFT_NOW } from "./proof-labels.js";
import { drawGivenCornersProof, queued, readComp, renderFrame } from "./screenrep.js";
import { DraftError, DRAFT_NAMES, DRAFT_ROLES, draftErrorResult, draftPoints, draftState, readDraftHost, snapToFrame, type HostDraftRead } from "./screendraft-core.js";
import { expectThat, runGuardedWrite } from "./write-runner.js";

const TOOL = "ae_screen_draft";
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10000) / 10000;
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** Keyframes per null (the host's limit). */
const MAX_KEYS = 3000;

const Point = z.array(z.number().finite()).length(2);

export const AeScreenDraftSchema = z
  .object({
    action: z.enum(["create", "read", "remove"]).describe("create: make the draft rectangle with its four nulls (or move the one that is there). read: the four corners where the nulls sit now. remove: take the draft's five layers out."),
    comp_id: z.number().int(),
    layer: LayerSelectorSchema.optional().describe("create: the plate layer the screen is on (checked to exist; the draft layers go on top of the comp, not above it)."),
    corners: z.array(Point).length(4).optional().describe("create: the four corners [UL, UR, LR, LL] in comp pixels at `time`: where the tool thinks the screen is. Optional when insert_layer or track says where."),
    insert_layer: LayerSelectorSchema.optional().describe("create: an existing screen insert (the layer ae_screen_replace made, '<name> INSERT'): its pinned corners at `time` are used. The right start when the user says a replaced screen sits wrong."),
    track: TrackSourceSchema.optional().describe("create: a stored track whose corners at `time` are used (its own corners moved along it)."),
    time: z.number().min(0).optional().describe("create and read: the time in seconds. Default the comp's current time (for read, where the user left the playhead after dragging)."),
    follow_track: TrackSourceSchema.optional().describe("create: a stored track the four nulls follow over its range, as Position keyframes, so the user can scrub and see where the rectangle leaves the screen and correct it at that frame."),
    replace: z.boolean().default(true).describe("create: true (default) moves a draft that is already in the comp to the new corners; false refuses (draft_exists) when there is one."),
    expect: ExpectSchema.optional().describe("create and remove: the target guard (project_path from ae_status). read does not need it."),
  })
  .superRefine((a, ctx) => {
    if ((a.action === "create" || a.action === "remove") && !a.expect) ctx.addIssue({ code: "custom", path: ["expect"], message: `${a.action} writes to the project, so expect is required (project_path from ae_status).` });
    if (a.action === "create" && !a.corners && !a.insert_layer && !a.track) ctx.addIssue({ code: "custom", path: ["corners"], message: "create needs corners, an insert_layer or a track to say where to put the rectangle." });
  });

export type AeScreenDraftArgs = z.infer<typeof AeScreenDraftSchema>;

// ---------- the draft's corners from what is already there ----------

interface PlanarKeysRead {
  items: Array<{ layer_id: number; found: boolean; effect_found?: boolean; props: Array<{ role: string; samples: Array<{ time: number; value: unknown }> }> }>;
}
interface ChainReadOut {
  chain: ChainLink[];
  pure_2d: boolean;
  is_3d: boolean;
  layer: { id: number; index: number; name: string };
}

async function hostRead<T>(ctx: ToolContext, opId: string, tag: string, host: string, args: unknown): Promise<T> {
  const res = await ctx.bridge.evalRaw<T>({ id: `${opId}_${tag}`, script: buildJsxCall(host, args), label: `${TOOL} ${tag}`, mutates: false, toolName: TOOL });
  return res.result;
}

/** An existing screen insert's pinned corners at `time` (Corner Pin or CC Power Pin values, through the layer's transform to comp px). */
export async function insertCornersAt(ctx: ToolContext, opId: string, compId: number, selector: unknown, time: number): Promise<{ corners: Vec2[]; layer: { id: number; name: string }; pin: string }> {
  const c = await hostRead<ChainReadOut>(ctx, opId, "insert chain", "compSpaceChain", { comp_id: compId, layer: selector, time });
  if (!c.pure_2d) throw new PlanarError("refused", `The insert layer "${c.layer.name}" is a 3D layer: its pinned corners cannot be taken to comp pixels from its 2D transform. Give corners instead.`);
  const keys = await hostRead<PlanarKeysRead>(ctx, opId, "insert pin", "planarKeys", {
    comp_id: compId,
    items: [
      { layer_id: c.layer.id, kind: "corner_pin", times: [time] },
      { layer_id: c.layer.id, kind: "power_pin", times: [time] },
    ],
  });
  const kinds = ["corner_pin", "power_pin"];
  for (let k = 0; k < kinds.length; k++) {
    const it = keys.items[k];
    if (!it || !it.found || it.props.length < 4) continue;
    const at = (role: string): Vec2 | null => {
      const v = it.props.find((p) => p.role === role)?.samples[0]?.value;
      return Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1]) ? layerToComp(c.chain, [Number(v[0]), Number(v[1])]) : null;
    };
    const ul = at("ul");
    const ur = at("ur");
    const lr = at("lr");
    const ll = at("ll");
    if (ul && ur && lr && ll) return { corners: [ul, ur, lr, ll], layer: { id: c.layer.id, name: c.layer.name }, pin: kinds[k] };
  }
  throw new PlanarError("not_found", `The layer "${c.layer.name}" has no Corner Pin or CC Power Pin with four readable points at ${r2(time)} s, so it is not a screen insert ae_screen_replace made. Give corners instead.`);
}

/** A stored track's corners at `time`: the quad it was tracked from, moved along the track to that time. */
export function trackCornersAt(track: PlanarTrack, time: number): Vec2[] {
  const rel = relativeTo(track, time);
  const f = frameAt(rel, time);
  if (!f || !f.ok || !f.H) throw new PlanarError("bad_args", `The track has no solved motion at ${r2(time)} s, so its corners there are not known. Give corners or another time.`);
  const quad = rel.tracking?.quad;
  if (!quad || quad.length !== 4) throw new PlanarError("bad_args", "That track stores no corners (it was read from the project or made from loose points). Give corners.");
  return quad.map((p) => [p[0], p[1]] as Vec2);
}

/**
 * The keyframes of a draft that follows a track: the corners (given at `time`) moved by the track re-based on `time`, at the
 * track's solved frames inside the comp, thinned to at most MAX_KEYS. Null when the track has no solved frame to follow.
 */
export function followKeys(track: PlanarTrack, corners: Vec2[], time: number, duration: number): { times: number[]; corners: Vec2[][] } | null {
  const rel = relativeTo(track, time);
  const at = frameAt(rel, time);
  if (!at || !at.ok || !at.H) throw new PlanarError("bad_args", `The track has no solved motion at ${r2(time)} s, so the draft cannot follow it from there.`);
  let frames = rel.frames.filter((f) => f.ok && f.H && f.time >= -1e-9 && f.time <= duration + 1e-9);
  // One under the limit: the key at `time` below may be added.
  if (frames.length > MAX_KEYS - 1) {
    const step = frames.length / (MAX_KEYS - 1);
    frames = Array.from({ length: MAX_KEYS - 1 }, (_, i) => frames[Math.floor(i * step)]);
  }
  const times: number[] = [];
  const out: Vec2[][] = [];
  for (const f of frames) {
    const q = corners.map((c) => applyH(f.H!, c));
    if (q.some((p) => p === null)) continue;
    times.push(r4(f.time));
    out.push((q as Vec2[]).map((p) => [r4(p[0]), r4(p[1])] as Vec2));
  }
  // The corners were given at `time`, and the track re-based there is the identity: a key of its own, so the draft sits on them
  // exactly at `time` when no solved frame falls on it (a track solved every second frame, or off the comp's grid).
  const tk = r4(time);
  if (times.length > 0 && !times.some((x) => Math.abs(x - tk) < 5e-5) && tk >= 0 && tk <= duration + 1e-9) {
    let at = times.findIndex((x) => x > tk);
    if (at < 0) at = times.length;
    times.splice(at, 0, tk);
    out.splice(at, 0, corners.map((c) => [r4(c[0]), r4(c[1])] as Vec2));
  }
  return times.length >= 2 ? { times, corners: out } : null;
}

// ---------- the proof ----------

function writePng(framesDir: string, tag: string, png: PNG): string {
  fs.mkdirSync(framesDir, { recursive: true });
  const file = path.join(framesDir, `${tag}.png`);
  fs.writeFileSync(file, encodePng(png));
  return file;
}

/** The frame at `time` with the rectangle drawn on it (red; the corners the draft was made at in cyan). Null, with a note, when it could not be rendered. */
async function proofOf(ctx: ToolContext, opId: string, comp: { id: number; width: number; height: number }, time: number, corners: Vec2[], madeAt: Array<Vec2 | null> | null, labels: [string, string], notes: string[]): Promise<string | null> {
  try {
    const framesDir = defaultFramesDir();
    const snap = await renderFrame(ctx, opId, comp.id, time, 0, framesDir, TOOL, true);
    const png = drawGivenCornersProof(snap.image, [comp.width, comp.height], {
      given: corners,
      measured: madeAt && madeAt.every((p) => p !== null) ? madeAt : null,
      givenLabel: labels[0],
      measuredLabel: labels[1],
      maxSize: 1000,
    });
    return writePng(framesDir, `screen_draft_proof_${opId}`, png);
  } catch (err) {
    notes.push(`The proof image could not be made: ${errMessage(err)}`);
    return null;
  }
}

// ---------- create ----------

const SEATING =
  "Drag the four nulls (orange, named Screen draft UL, UR, LR, LL) onto the screen's corners, at a frame where the picture is sharp, and tell me when it sits. The edge between UL and UR (the thick white one) is the TOP of the picture: UL is its top left, UR its top right, LR its bottom right, LL its bottom left, whichever way the screen is turned.";

async function draftCreate(ctx: ToolContext, args: AeScreenDraftArgs): Promise<Record<string, unknown>> {
  const opId = ctx.bridge.newOpId();
  const label = `${TOOL} create(${args.comp_id})`;
  const notes: string[] = [];
  const expect: ExpectGuard = { project_path: args.expect!.project_path, comp_id: args.expect!.comp_id ?? args.comp_id };

  const prep = await queued(ctx, label, opId, async () => {
    ctx.quarantine.assertClear();
    // A draft a tool hid and never showed again (the service or After Effects died in between) is switched on first.
    const stale = await repairStaleDraft(ctx, opId, args.comp_id, TOOL);
    if (stale) notes.push(stale);
    const comp = await readComp(ctx, opId, args.comp_id, undefined, TOOL);
    const fps = comp.fps > 0 ? comp.fps : 25;
    // On the comp's frame grid: a track's keys sit on frames, and the receipt compares the nulls with the corners at this time.
    const time = snapToFrame(args.time ?? (comp.time >= 0 && comp.time <= comp.duration ? comp.time : 0), fps, comp.duration);
    let corners: Vec2[];
    let source: string;
    let trackId: string | undefined;
    if (args.corners) {
      corners = args.corners as Vec2[];
      source = "given";
    } else if (args.insert_layer) {
      const got = await insertCornersAt(ctx, opId, args.comp_id, args.insert_layer, time);
      corners = got.corners;
      source = `the ${got.pin === "corner_pin" ? "Corner Pin" : "CC Power Pin"} of "${got.layer.name}" at ${r2(time)} s`;
      if (got.pin === "power_pin") notes.push("These are the CC Power Pin's point values; its Expansion (%) is not taken off, so they can sit a little outside the screen.");
    } else {
      const t = await resolveTrackSource(ctx, opId, args.comp_id, args.track!);
      if (t.comp_size[0] !== comp.width || t.comp_size[1] !== comp.height) throw new PlanarError("refused", `The track was made in a ${t.comp_size[0]}x${t.comp_size[1]} comp and comp ${args.comp_id} is ${comp.width}x${comp.height}.`);
      corners = trackCornersAt(t, time);
      source = `the track's corners at ${r2(time)} s`;
      trackId = t.track_id;
    }
    const q = quadCheck(corners);
    if (!q.ok) throw new PlanarError("bad_args", `The corners do not make a quad: ${q.reason}. Give them in the order UL, UR, LR, LL.`);
    let keys: { times: number[]; corners: Vec2[][] } | null = null;
    let followId: string | undefined;
    if (args.follow_track) {
      const t = await resolveTrackSource(ctx, opId, args.comp_id, args.follow_track);
      if (t.comp_size[0] !== comp.width || t.comp_size[1] !== comp.height) throw new PlanarError("refused", `The track was made in a ${t.comp_size[0]}x${t.comp_size[1]} comp and comp ${args.comp_id} is ${comp.width}x${comp.height}.`);
      keys = followKeys(t, corners, time, comp.duration);
      if (!keys) throw new PlanarError("bad_args", "The track has fewer than two solved frames inside the comp, so there is nothing for the nulls to follow.");
      followId = t.track_id;
    }
    return { comp, time, corners, source, keys, trackId: followId ?? trackId };
  });

  const roundCorners = prep.corners.map((p) => [r2(p[0]), r2(p[1])] as Vec2);
  const written = (await runGuardedWrite<Record<string, unknown>>(ctx, {
    toolName: TOOL,
    label,
    expect,
    compId: args.comp_id,
    read: (phase) => (phase === "after" ? { host: "screendraftRead", args: { comp_id: args.comp_id, time: prep.time } } : null),
    write: {
      host: "screendraftCreate",
      args: {
        comp_id: args.comp_id,
        corners: prep.corners,
        time: prep.time,
        replace: args.replace,
        ...(args.layer ? { plate: args.layer } : {}),
        ...(prep.keys ? { keys: prep.keys } : {}),
        ...(prep.trackId && args.follow_track ? { track_id: prep.trackId } : {}),
      },
    },
    check: (_before, after, w) => {
      const m: ReceiptMismatch[] = [];
      const read = after as HostDraftRead | null;
      if (!read || !read.any) {
        m.push({ path: "draft", expected: "five layers", actual: "none found", message: "The draft's layers were not found in the read-back." });
        return m;
      }
      const pts = draftPoints(read);
      DRAFT_ROLES.forEach((role, i) => {
        const p = pts[i];
        const want = prep.corners[i];
        expectThat(m, !!read.layers[role], `draft.${role}`, "the layer", "missing", `${DRAFT_NAMES[role]} was not found in the read-back`);
        if (p) expectThat(m, Math.hypot(p[0] - want[0], p[1] - want[1]) <= 0.5, `draft.${role}.position`, want, [r2(p[0]), r2(p[1])], `${DRAFT_NAMES[role]} is not at the corner it was given`);
      });
      expectThat(m, !!read.layers.outline, "draft.outline", "the layer", "missing", `${DRAFT_NAMES.outline} was not found in the read-back`);
      expectThat(m, w.no_op !== true, "draft.write", "a change", "no change", "The host reported no change");
      return m;
    },
  })) as Record<string, unknown>;

  const layers = (written.layers ?? {}) as Record<string, unknown>;
  const proofPath = await queued(ctx, label, opId, () => proofOf(ctx, opId, prep.comp, prep.time, prep.corners, null, [LABEL_DRAFT, ""], notes)).catch((err) => {
    notes.push(`The proof image could not be made: ${errMessage(err)}`);
    return null;
  });
  const following = prep.keys ? ` The rectangle follows the track (${prep.keys.times.length} keys): scrub the timeline, see where it leaves the screen and drag the nulls onto the corners at that frame.` : "";
  const result: Record<string, unknown> = {
    ok: true,
    action: "create",
    report_to_user: `I put a draft rectangle on the frame at ${r2(prep.time)} s (four guide nulls and an outline that follows them). ${SEATING}${following}`,
    op_id: written.op_id,
    applied: true,
    outcome: written.outcome,
    comp_id: args.comp_id,
    time: r4(prep.time),
    corners: roundCorners,
    corners_from: prep.source,
    layers,
    created: written.created,
    moved: written.moved,
    ...(prep.keys ? { follows_track: prep.trackId, keys: prep.keys.times.length, key_range: [prep.keys.times[0], prep.keys.times[prep.keys.times.length - 1]] } : {}),
    ...(proofPath ? { proof_path: proofPath } : {}),
    next_steps: [
      "Tell the user the report_to_user sentence, then wait for them to say the nulls sit on the screen's corners.",
      `Then call ae_screen_draft with action read (comp_id ${args.comp_id}); it returns the corners and says how far each null moved.`,
      "To use them: track the screen again from that frame with those corners (ae_track_multi, region.area the four corners, ref_time that time, isolate_layers the plate and expect, so the draft's outline stays out of the tracked frames), then ae_screen_replace with corners_from_draft: true.",
    ],
    ...(notes.length ? { notes } : {}),
    checkpoint: written.checkpoint,
    receipt: written.receipt,
    ...(written.user_changed ? { user_changed: written.user_changed } : {}),
  };
  ctx.log?.("info", "Screen draft made: seat the four nulls on the screen's corners, then tell the assistant it sits.");
  const part = proofImagePart(proofPath);
  return attachImages(result, part ? [part] : []);
}

// ---------- read ----------

async function draftRead(ctx: ToolContext, args: AeScreenDraftArgs): Promise<Record<string, unknown>> {
  const opId = ctx.bridge.newOpId();
  const label = `${TOOL} read(${args.comp_id})`;
  const notes: string[] = [];
  const ran = await queued(ctx, label, opId, async () => {
    const read = await readDraftHost(ctx, opId, args.comp_id, args.time, TOOL);
    // A read does not write, so it does not switch a left-off draft on again: it says which layers are off and what will.
    const left = staleHiddenRoles(ctx, read.layers);
    if (left.length > 0) notes.push(`The draft's ${left.join(", ")} layer(s) are switched off and marked hidden_by_tool by an earlier call that did not finish. Reading changes nothing: the next ae_screen_draft create or remove, or the next writing call that measures this comp, switches them on again.`);
    const time = args.time ?? read.comp.time;
    let state: ReturnType<typeof draftState> | null = null;
    let error: DraftError | null = null;
    try {
      state = draftState(read, time);
    } catch (err) {
      if (!(err instanceof DraftError)) throw err;
      error = err;
    }
    // The proof: the frame with the rectangle where the nulls are now, and where create put them.
    let proof: string | null = null;
    const shown = state?.corners ?? (error?.extra.corners as Vec2[] | undefined);
    if (shown) {
      const made = DRAFT_ROLES.map((r) => {
        const at = (read.layers[r]?.comment ?? "").match(/"at":\[(-?[\d.]+),(-?[\d.]+)\]/);
        return at ? ([Number(at[1]), Number(at[2])] as Vec2) : null;
      });
      proof = await proofOf(ctx, opId, read.comp, time, shown, made, [LABEL_DRAFT_NOW, LABEL_DRAFT_FIRST], notes);
    }
    return { read, time, state, error, proof };
  });
  if (ran.error) {
    const result = { ...draftErrorResult(ran.error), action: "read", comp_id: args.comp_id, ...(ran.proof ? { proof_path: ran.proof } : {}), ...(notes.length ? { notes } : {}) };
    const part = proofImagePart(ran.proof);
    return attachImages(result, part ? [part] : []);
  }
  const s = ran.state!;
  const result: Record<string, unknown> = {
    ok: true,
    action: "read",
    read_only: true,
    comp_id: args.comp_id,
    time: r4(ran.time),
    corners: s.corners.map((p) => [r2(p[0]), r2(p[1])]),
    quad: { convex: true },
    layers: s.layers,
    moved_px: s.moved_px,
    moved: s.moved,
    all_unmoved: s.all_unmoved,
    ...(s.following ? { follows_track: s.following } : {}),
    ...(s.warnings.length ? { warn: s.warnings } : {}),
    ...(ran.proof ? { proof_path: ran.proof } : {}),
    next_steps: [
      "To use these corners: track the screen again from this frame with them (ae_track_multi, region.area these corners, ref_time this time, isolate_layers the plate and expect, so the draft's outline stays out of the tracked frames), then ae_screen_replace with corners_from_draft: true (or ae_screen_corners with corners_from_draft: true to snap them to the edges first).",
      "If a replacement already sits in the comp, ae_screen_replace cannot update it in place: it refuses (insert_exists) rather than make a second one. Tell the user, and remove the old insert only if they agree.",
    ],
    ...(notes.length ? { notes } : {}),
  };
  const part = proofImagePart(ran.proof);
  return attachImages(result, part ? [part] : []);
}

// ---------- remove ----------

async function draftRemove(ctx: ToolContext, args: AeScreenDraftArgs): Promise<Record<string, unknown>> {
  const opId = ctx.bridge.newOpId();
  const label = `${TOOL} remove(${args.comp_id})`;
  const notes: string[] = [];
  const expect: ExpectGuard = { project_path: args.expect!.project_path, comp_id: args.expect!.comp_id ?? args.comp_id };
  const stale = await queued(ctx, label, opId, () => repairStaleDraft(ctx, opId, args.comp_id, TOOL));
  if (stale) notes.push(stale);
  const written = (await runGuardedWrite<Record<string, unknown>>(ctx, {
    toolName: TOOL,
    label,
    expect,
    compId: args.comp_id,
    read: (phase) => (phase === "after" ? { host: "screendraftRead", args: { comp_id: args.comp_id } } : null),
    write: { host: "screendraftRemove", args: { comp_id: args.comp_id } },
    check: (_before, after, w) => {
      const m: ReceiptMismatch[] = [];
      const read = after as HostDraftRead | null;
      expectThat(m, !!read && read.any === false, "draft", "no draft layer left", read?.any ? Object.keys(read.layers) : "read failed", "Layers of the draft are still in the comp");
      void w;
      return m;
    },
  })) as Record<string, unknown>;
  const removed = Array.isArray(written.removed) ? (written.removed as unknown[]) : [];
  return {
    ok: true,
    action: "remove",
    op_id: written.op_id,
    applied: true,
    outcome: written.outcome,
    comp_id: args.comp_id,
    removed,
    message: removed.length ? `Removed the draft's ${removed.length} layers; nothing else was touched.` : "There was no screen draft in this comp: nothing to remove.",
    ...(notes.length ? { notes } : {}),
    checkpoint: written.checkpoint,
    receipt: written.receipt,
  };
}

// ---------- the tool ----------

export const screendraftTools: ToolDefinition<any>[] = [
  {
    name: TOOL,
    description:
      "A draft rectangle with a null at each corner that the USER seats on a screen, sign or patch, and the corners then come from where the nulls ended up. Use it when ae_screen_replace refuses with corners_not_verified (the tool cannot tell whether the corners sit on the screen) or with ask_first_draft (the Ask first setting is on), and whenever the user, in ANY wording or language, is unhappy with where a replaced screen, sign or patch sits (it slides, floats, is offset, is at the wrong angle, \"is not right\" said about its position; \"that didn't work\", \"olmamış\", \"kaymış\", \"oturmamış\"): do NOT guess new corners, make the draft at the current corners, let the user seat it, and take the corners from it. When the remark does not say whether the position or the look (colour, brightness, blur, grain) is wrong, make the draft anyway (it costs the user nothing to leave it alone) and ask one short question at the same time; if read then says all four nulls are unmoved, treat it as a look problem. The draft takes any convex quad: portrait, landscape, turned by any angle, in perspective, in a comp of any shape. Orientation is carried by the corner names: UL to UR is the TOP edge of the inserted picture (the outline marks it with a thick white segment); nulls seated anticlockwise would mirror the picture, and read refuses that (draft_mirrored). " +
      "create: five guide layers at the top of the comp in one undo group (guide layers: they stay out of a final render, but they DO show in ae_snapshot_frame, ae_contact_sheet and ae_annotate_frame images, which is what the user wants to see, and in the frames a tool renders to measure the picture. A tool call that only reads never switches the draft off: it leaves it in, and its result carries a screen_draft_visible warning that says the outline is in the frames measured, so remove the draft or seat it and use it before measuring, or render only the plate where the tool has isolate_layers. A call that writes switches the draft off once for the whole call (one undo entry, \"Hide screen draft while measuring\") and on again when the call ends (\"Show screen draft again\"), also when it fails; the layers it switched off are marked hidden_by_tool in their comments, so a draft left off by a call that never ended is switched on again by the next create, remove or writing call that measures, which says so in notes (read only reports it), and a layer the user switched off is left alone; the layers are not locked or shy): four 2D nulls named Screen draft UL, UR, LR, LL at the corners and a stroked closed shape layer Screen draft outline whose four vertices follow the nulls by expression, so it redraws live while the user drags. Corners: `corners` (comp px at `time`), or `insert_layer` (an existing screen insert: its pinned corners at `time`), or `track` (a stored track's corners). `follow_track` keys the nulls over a stored track's range so the user can scrub, see where the rectangle leaves the screen and correct it at that frame. A draft that is already in the comp is moved to the new corners, not doubled (replace false refuses). It returns the layer ids, the corners, a proof image (the frame with the rectangle) and report_to_user: one sentence to pass on, telling the user to drag the four nulls onto the screen's corners at a frame where the picture is sharp and to say when it sits. " +
      "read: the four corners in comp px at `time` (default the playhead, where the user left it after dragging), whether they make a convex quad of sensible size (else ok false, corners_not_a_quad), how far each null is from where create put it (moved_px; all four unmoved gives a warn: the user has not seated them yet) and a proof image. It writes nothing, and it does not switch a draft that a call left off back on: it says so in notes. " +
      "remove: deletes the draft's five layers and nothing else, in one undo group (no_op when there is none). The layers are found by the comment they carry, not by their name. " +
      "Then: track the screen again FROM THE FRAME the user seated it on with those corners (ae_track_multi, region.area the four corners, ref_time that time, with isolate_layers the plate and expect so the draft's outline stays out of the tracked frames: without isolate_layers the draft's corners are in the frames and can pull the track), and call ae_screen_replace (or ae_screen_corners) with corners_from_draft: true; after a successful replace the draft is removed unless keep_draft is true. " +
      "To correct a replacement that sits wrong: create with insert_layer (and follow_track), the user corrects the nulls at the frame where it is off, read, track again from that frame, then ae_screen_replace with corners_from_draft. ae_screen_replace cannot update an existing insert in place (it has no such option): with corners_from_draft it refuses (insert_exists) when an insert of that name is there, so tell the user and remove the old insert only if they agree, or pass another name on purpose. " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeScreenDraftSchema,
    // read writes nothing; create and remove do.
    writesFor: (a: AeScreenDraftArgs) => a.action !== "read",
    handler: async (args: AeScreenDraftArgs, ctx: ToolContext) => {
      try {
        if (args.action === "create") return await draftCreate(ctx, args);
        if (args.action === "read") return await draftRead(ctx, args);
        return await draftRemove(ctx, args);
      } catch (err) {
        if (err instanceof PlanarError) return fail(err);
        if (err instanceof DraftError) return draftErrorResult(err);
        throw err;
      }
    },
  },
];
