/**
 * server/src/tools/ext/screendraft-core.ts
 *
 * What ae_screen_draft and the tools that take its corners (ae_screen_replace and ae_screen_corners with
 * corners_from_draft) share: how the draft's layers are marked, the read of where its four nulls sit in the comp, and
 * the judgement of that read (a convex quad of sensible size, how far each null is from where `create` put it).
 * Nothing here renders or writes; the host read is a separate evalScript from any write.
 */

import type { ToolContext } from "../common.js";
import { buildJsxCall } from "../../jsx.js";
import { layerToComp, type ChainLink } from "./comp-space.js";
import { applyH, frameAt, quadCheck, relativeTo, type Vec2 } from "./planar-math.js";
import { loadTrack } from "./planar.js";

/** Every layer the draft makes carries this comment, then its role and a JSON object (see parseDraftComment). */
export const DRAFT_MARK = "Chroma AE MCP: ae_screen_draft ";
export const DRAFT_ROLES = ["UL", "UR", "LR", "LL"] as const;
export type DraftRole = (typeof DRAFT_ROLES)[number];
export const DRAFT_NAMES: Record<DraftRole | "outline", string> = {
  UL: "Screen draft UL",
  UR: "Screen draft UR",
  LR: "Screen draft LR",
  LL: "Screen draft LL",
  outline: "Screen draft outline",
};

/** A null that is within this many px of where `create` put it has not been moved. */
export const DRAFT_MOVED_PX = 0.5;
/** The draft's quad must cover at least this share of the comp's area to be of sensible size. */
export const DRAFT_MIN_AREA_SHARE = 1 / 2000;

const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10000) / 10000;

/**
 * A time on the comp's frame grid: rounded to the nearest frame, then kept inside [0, duration - one frame]. The draft is made at
 * a frame, and a track's keys sit on frames, so a time between two frames would be interpolated between keys.
 */
export function snapToFrame(time: number, fps: number, duration: number): number {
  const rate = fps > 0 ? fps : 25;
  const last = Math.max(0, duration - 1 / rate);
  return Math.min(last, Math.max(0, Math.round(time * rate) / rate));
}

/** What a layer's comment says about the draft: its role and where `create` put it. Null for any other comment. */
export function parseDraftComment(comment: unknown): { role: DraftRole | "outline"; at?: Vec2; time?: number; track?: string } | null {
  if (typeof comment !== "string" || !comment.startsWith(DRAFT_MARK)) return null;
  const rest = comment.slice(DRAFT_MARK.length);
  const role = (["UL", "UR", "LR", "LL", "outline"] as const).find((r) => rest.startsWith(r));
  if (!role) return null;
  const out: { role: DraftRole | "outline"; at?: Vec2; time?: number; track?: string } = { role };
  const brace = rest.indexOf("{");
  if (brace >= 0) {
    try {
      const j = JSON.parse(rest.slice(brace)) as { at?: unknown; time?: unknown; track?: unknown };
      if (Array.isArray(j.at) && j.at.length >= 2 && Number.isFinite(j.at[0]) && Number.isFinite(j.at[1])) out.at = [Number(j.at[0]), Number(j.at[1])];
      if (typeof j.time === "number" && Number.isFinite(j.time)) out.time = j.time;
      if (typeof j.track === "string") out.track = j.track;
    } catch {
      // A comment edited by hand: the role is still known.
    }
  }
  return out;
}

/** The host's read of the draft (screendraftRead). */
export interface HostDraftLayer {
  id: number;
  index: number;
  name: string;
  comment: string;
  guide: boolean;
  locked: boolean;
  chain?: ChainLink[];
  is_3d?: boolean;
  pure_2d?: boolean;
  transform_animated?: boolean;
  collapse?: boolean;
  error?: string;
}

export interface HostDraftRead {
  comp: { id: number; width: number; height: number; duration: number; fps: number; time: number };
  time: number;
  any: boolean;
  duplicates: string[];
  layers: Partial<Record<DraftRole | "outline", HostDraftLayer>>;
}

/** An error of the draft that a tool turns into a refusal with this code. */
export class DraftError extends Error {
  constructor(readonly code: "no_draft" | "draft_incomplete" | "corners_not_a_quad" | "draft_mirrored", message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "DraftError";
  }
}

/** The result a DraftError makes: nothing was written, so `not_applied`. */
export function draftErrorResult(e: DraftError): Record<string, unknown> {
  return { ok: false, code: e.code, error: e.code, outcome: "not_applied", applied: false, message: e.message, ...e.extra };
}

/** The host read, in a queue lease the caller already holds; a read, so no undo group and no write. */
export async function readDraftHost(ctx: ToolContext, opId: string, compId: number, time: number | undefined, toolName: string, tag = "draft"): Promise<HostDraftRead> {
  const res = await ctx.bridge.evalRaw<HostDraftRead>({
    id: `${opId}_${tag}`,
    script: buildJsxCall("screendraftRead", { comp_id: compId, ...(time !== undefined ? { time } : {}) }),
    label: `${toolName} read the draft`,
    mutates: false,
    toolName,
  });
  return res.result;
}

/** One null's comp position: its anchor point through the layer's transform chain (parents included). Null when it cannot be read. */
function nullPoint(l: HostDraftLayer | undefined): Vec2 | null {
  if (!l || !l.chain || l.chain.length === 0 || l.error) return null;
  const a = l.chain[0].anchor;
  const p = layerToComp(l.chain, [a[0], a[1]]);
  return Number.isFinite(p[0]) && Number.isFinite(p[1]) ? ([p[0], p[1]] as Vec2) : null;
}

/** The four nulls' positions in comp px (UL, UR, LR, LL); null where a layer is missing or could not be read. */
export function draftPoints(read: HostDraftRead): Array<Vec2 | null> {
  return DRAFT_ROLES.map((r) => nullPoint(read.layers[r]));
}

/** Where `create` put each null, as its comment says; for a draft that follows a track, moved along it to `time`. */
export function expectedCorners(read: HostDraftRead, time: number): { expected: Array<Vec2 | null>; following: string | null; track_missing: boolean } {
  const infos = DRAFT_ROLES.map((r) => parseDraftComment(read.layers[r]?.comment));
  const trackId = infos.find((i) => i?.track)?.track ?? null;
  const madeAt = infos.find((i) => i?.time !== undefined)?.time;
  let track = null as ReturnType<typeof loadTrack>;
  if (trackId) {
    try {
      track = loadTrack(trackId);
    } catch {
      track = null;
    }
  }
  const moveAlong = (p: Vec2): Vec2 | null => {
    if (!track || madeAt === undefined) return p;
    const rel = relativeTo(track, madeAt);
    const f = frameAt(rel, time);
    if (!f || !f.ok || !f.H) return null;
    return applyH(f.H, p);
  };
  return { expected: infos.map((i) => (i?.at ? moveAlong(i.at) : null)), following: trackId, track_missing: !!trackId && !track };
}

export interface DraftState {
  /** The four corners (UL, UR, LR, LL) in comp px at `time`. */
  corners: Vec2[];
  time: number;
  comp: HostDraftRead["comp"];
  layers: Partial<Record<DraftRole | "outline", { id: number; name: string }>>;
  /** How far each null is from where `create` put it (null where unknown). */
  moved_px: Array<number | null>;
  moved: boolean[];
  /** No null was moved from where `create` put it. */
  all_unmoved: boolean;
  following: string | null;
  warnings: string[];
}

/** The draft as a state, or a DraftError: no draft, a null missing or unreadable, corners that are not a quad of sensible size. */
export function draftState(read: HostDraftRead, time: number): DraftState {
  if (!read.any) {
    throw new DraftError("no_draft", "There is no screen draft in this comp. Make one with ae_screen_draft (action create), have the user drag its four nulls onto the screen's corners, then take the corners from it.");
  }
  const missing = DRAFT_ROLES.filter((r) => !read.layers[r]);
  if (missing.length > 0) {
    throw new DraftError("draft_incomplete", `The screen draft is missing its ${missing.map((r) => DRAFT_NAMES[r]).join(", ")} layer${missing.length > 1 ? "s" : ""} (deleted?). Call ae_screen_draft create again to rebuild them, or remove the draft.`, { missing });
  }
  const pts = DRAFT_ROLES.map((r) => nullPoint(read.layers[r]));
  const bad = DRAFT_ROLES.filter((_, i) => pts[i] === null);
  if (bad.length > 0) {
    throw new DraftError("draft_incomplete", `The position of ${bad.map((r) => DRAFT_NAMES[r]).join(", ")} could not be read: ${DRAFT_ROLES.map((r) => read.layers[r]?.error).find((e) => e) ?? "no transform"}.`, { unreadable: bad });
  }
  const corners = pts as Vec2[];
  const warnings: string[] = [];
  const q = quadCheck(corners);
  const area = Math.abs(corners.reduce((s, p, i) => s + (p[0] * corners[(i + 1) % 4][1] - corners[(i + 1) % 4][0] * p[1]), 0)) / 2;
  const compArea = read.comp.width * read.comp.height;
  if (!q.ok || area < DRAFT_MIN_AREA_SHARE * compArea) {
    throw new DraftError(
      "corners_not_a_quad",
      `The four nulls do not make a convex four-sided shape of sensible size at ${r2(time)} s (${q.ok ? `it covers ${r2(area)} px^2` : q.reason}). Ask the user to drag them onto the screen's corners in the order UL, UR, LR, LL, then read again.`,
      { corners: corners.map((p) => [r2(p[0]), r2(p[1])]), time: r4(time) }
    );
  }
  // UL to UR to LR to LL runs clockwise on screen (y down: a positive area) for a picture that is not mirrored, whatever the
  // angle, the aspect or the perspective. Anticlockwise would put the insert in mirrored: that needs the user's word.
  const signed = corners.reduce((s, p, i) => s + (p[0] * corners[(i + 1) % 4][1] - corners[(i + 1) % 4][0] * p[1]), 0);
  if (signed < 0) {
    throw new DraftError(
      "draft_mirrored",
      `The four nulls run anticlockwise on screen at ${r2(time)} s (UL to UR to LR to LL), so the inserted picture would come out MIRRORED. The edge between UL and UR is the top of the picture. Ask the user to seat the nulls so that UL is the picture's top left, UR its top right, LR its bottom right and LL its bottom left; only if they really want a mirrored picture, call ae_screen_replace with the corners given in that order (corners, not corners_from_draft).`,
      { corners: corners.map((p) => [r2(p[0]), r2(p[1])]), time: r4(time), mirrored: true }
    );
  }
  const exp = expectedCorners(read, time);
  const moved_px = corners.map((p, i) => (exp.expected[i] ? r2(Math.hypot(p[0] - exp.expected[i]![0], p[1] - exp.expected[i]![1])) : null));
  const moved = moved_px.map((d) => d !== null && d > DRAFT_MOVED_PX);
  const known = moved_px.filter((d) => d !== null).length;
  const all_unmoved = known === 4 && moved.every((m) => !m);
  if (all_unmoved) warnings.push("None of the four nulls was moved from where ae_screen_draft create put them: the user has not seated them on the screen yet (or the corners were already right). Ask before going on.");
  else if (known === 4 && moved.some((m) => !m)) warnings.push(`Only ${moved.filter((m) => m).length} of the four nulls was moved from where create put them; check that the others already sit on the screen's corners.`);
  if (exp.track_missing) warnings.push("The track the draft follows is no longer stored, so how far the nulls moved is measured from the corners they were made at, not from the track's path.");
  for (const r of DRAFT_ROLES) {
    const l = read.layers[r];
    if (l?.is_3d || l?.pure_2d === false) warnings.push(`${DRAFT_NAMES[r]} is a 3D layer: its corner is read through its 2D transform only.`);
  }
  if (read.duplicates.length > 0) warnings.push(`More than one layer carries the draft's mark for ${read.duplicates.join(", ")}; the first of each was read.`);
  const layers: DraftState["layers"] = {};
  for (const [role, l] of Object.entries(read.layers)) if (l) layers[role as DraftRole | "outline"] = { id: l.id, name: l.name };
  return { corners, time, comp: read.comp, layers, moved_px, moved, all_unmoved, following: exp.following, warnings };
}

/** The draft's corners for a tool that takes them (corners_from_draft): the host read in the caller's lease, then the judgement. */
export async function readDraftForUse(ctx: ToolContext, opId: string, compId: number, time: number | undefined, toolName: string): Promise<DraftState> {
  const read = await readDraftHost(ctx, opId, compId, time, toolName);
  return draftState(read, time ?? read.comp.time);
}
