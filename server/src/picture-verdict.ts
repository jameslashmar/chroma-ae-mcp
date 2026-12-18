/**
 * server/src/picture-verdict.ts
 *
 * The one shape for "the write is in the project, but did the picture come out right?".
 * A tool that checks its own picture after a write builds a PictureBlock and passes its successful
 * write result through withPicture(); the answer then reads the same in every tool:
 *
 *   pass, warn          ok:true, the write result as it was, plus `picture` and `report_to_user`
 *   fail, not_verified  ok:false, code "picture_check_failed", outcome "applied", applied:true
 *
 * A failed picture check is NOT an MCP error (no isError, no quarantine). The write is kept as one
 * undo group and never reverted by the server; `outcome:"applied"` means an idempotent resend
 * returns this same answer instead of writing twice. The agent must tell the user (report_to_user)
 * and either fix the picture or stop; it must not retry the write.
 *
 * Also here: the acceptance pattern (a flag that lets a weaker picture through needs the user's own
 * words in `user_instruction`, as ae_dialog_respond does for destructive buttons).
 */

export type PictureVerdictName = "pass" | "warn" | "fail" | "not_verified";

/** One measured check of the picture (for example "seam", "corners", "leakage"). */
export interface PictureCheck {
  check: string;
  verdict: PictureVerdictName;
  /** One plain sentence: what was measured and what it came to. */
  summary: string;
  /** Comp times (seconds) where it was worst, at most a handful. */
  worst_times?: number[];
  /**
   * True on a `not_verified` check whose measurement simply could not be made here (a flat fill has no
   * texture to follow, no two samples are neighbours). It is listed, but it does not by itself make the
   * whole picture `not_verified`: see overallVerdict().
   */
  not_measurable?: boolean;
  /** What the check measured by, when a check has more than one way (the corner check: "key" outline, straight "edges", or "lines"). */
  method?: string;
  /** Checks that look at many frames: how many frames could not be judged, per reason (the corner check: no_intersection, faint_edge, short_edge, competing_edge, not_convex, corner_outside_comp, not_rendered). */
  unjudged_reasons?: Record<string, number>;
  /** The corner check when the corners are the user's draft: the reference frame, judged by the user's own seating (method user_draft). */
  reference_frame?: { time: number; method: string; verdict: PictureVerdictName };
  /** What measured the rest of the shot when method is user_draft. */
  elsewhere_method?: string;
  /** The tools that fix what the check found (the occlusion check names ae_occluder_matte and ae_screen_foreground). */
  fixes?: Array<{ tool: string; why: string }>;
  /** The slip check: what it was measured against, "ring" (the plate around the patch) or "track". */
  reference?: string;
  /** The slip check: every measured sample as [time, slip px]. The occlusion check: every judged frame as [time, share of the quad the insert covers where something stands in front]. */
  samples?: Array<[number, number]>;
  /** What the check measured on the reference frame when it could not judge it: one entry per corner. */
  reference_detail?: unknown[];
}

/** What a picture check found, in the same shape for every tool. */
export interface PictureBlock {
  /** The worst of the checks: fail beats not_verified beats warn beats pass. */
  verdict: PictureVerdictName;
  checks: PictureCheck[];
  /** The comp time range [in, out] that was looked at. */
  range?: [number, number];
  frames_checked?: number;
  /** A PNG on disk showing what was checked (also sent as an image part when small enough, see proofImagePart). */
  proof_path?: string;
  /** Checks that cannot be judged yet (for example finishing checks while a clean plate is only set up). */
  pending_finish?: PictureCheck[];
}

/** The code of a write that was kept but whose picture check is `fail` or `not_verified`. */
export const PICTURE_CHECK_FAILED = "picture_check_failed";

/** The message every picture_check_failed result carries. */
export const PICTURE_FAILED_MESSAGE =
  "The write was made and is kept (one undo step, checkpoint in `undo`), but the picture check did not pass. Do not retry the write. Tell the user what `report_to_user` says, then fix the picture or stop.";

/** The order the first keys of a picture-checked result come in, so a cut-off view still shows them. */
const FIRST_KEYS = ["ok", "code", "outcome", "applied", "picture", "report_to_user", "undo", "message"] as const;

/** `result` with ok, code, outcome, applied, picture, report_to_user, undo and message first (those that exist), the rest in their order. */
export function pictureFirst(result: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of FIRST_KEYS) if (result[k] !== undefined) out[k] = result[k];
  for (const k of Object.keys(result)) if (!(k in out) && result[k] !== undefined) out[k] = result[k];
  return out;
}

/**
 * Puts the picture verdict on a SUCCESSFUL write result (one with ok !== false) and returns the
 * answer to send: pass and warn stay ok:true; fail and not_verified become ok:false with code
 * "picture_check_failed", outcome "applied", applied:true. `reportToUser` is one sentence for the
 * user: what failed, where, and that the write is in the project (undo through the checkpoint).
 * A result that already failed (ok === false) is only reordered, never turned into a success.
 * `undo: { checkpoint }` is taken from the result's `checkpoint` when it has one.
 */
export function withPicture(result: Record<string, unknown>, picture: PictureBlock, reportToUser: string): Record<string, unknown> {
  if (result.ok === false) return pictureFirst(result);
  const checkpoint = result.checkpoint;
  const undo = result.undo !== undefined ? result.undo : checkpoint !== undefined ? { checkpoint } : undefined;
  const base: Record<string, unknown> = { ...result, picture, report_to_user: reportToUser };
  if (undo !== undefined) base.undo = undo;
  if (picture.verdict === "pass" || picture.verdict === "warn") {
    return pictureFirst({ ...base, ok: true });
  }
  const failed: Record<string, unknown> = {
    ...base,
    ok: false,
    code: PICTURE_CHECK_FAILED,
    outcome: "applied",
    applied: true,
    message: PICTURE_FAILED_MESSAGE,
  };
  if (typeof result.message === "string" && result.message) failed.write_message = result.message;
  return pictureFirst(failed);
}

/** Whether a (parsed) tool result is a picture_check_failed answer. */
export function isPictureCheckFailed(result: unknown): boolean {
  return !!result && typeof result === "object" && (result as { code?: unknown }).code === PICTURE_CHECK_FAILED;
}

/** The worst verdict of a list (fail > not_verified > warn > pass); "pass" for an empty list. */
export function worstVerdict(verdicts: PictureVerdictName[]): PictureVerdictName {
  const rank: Record<PictureVerdictName, number> = { pass: 0, warn: 1, not_verified: 2, fail: 3 };
  let worst: PictureVerdictName = "pass";
  for (const v of verdicts) if (rank[v] > rank[worst]) worst = v;
  return worst;
}

/**
 * The verdict of a list of checks: fail beats not_verified beats warn beats pass. Checks marked
 * `not_measurable` are listed but left out; when nothing else is left the picture is `not_verified`
 * (nothing was actually verified).
 */
export function overallVerdict(checks: PictureCheck[]): PictureVerdictName {
  const counted = checks.filter((c) => c.not_measurable !== true);
  if (counted.length === 0) return "not_verified";
  return worstVerdict(counted.map((c) => c.verdict));
}

/** The code of a refusal that asks for the user's own words. */
export const NEEDS_USER_INSTRUCTION = "needs_user_instruction";

/**
 * The acceptance pattern, copied from ae_dialog_respond: a flag that lets a weaker picture through
 * (allow_corner_offset, allow_weak_track, picture_check "off") is honoured only together with a
 * non-empty `user_instruction` that quotes what the user said. Returns the refusal to send (before
 * anything is written: outcome "not_applied") when `flagName` is set in `args` and `user_instruction`
 * is missing or blank; null when the flag is not set or the instruction is there.
 * `isSet` says what "set" means for the flag: true by default, or pass (v) => v === "off".
 */
export function requireUserInstruction(
  args: Record<string, unknown>,
  flagName: string,
  isSet: (value: unknown) => boolean = (v) => v === true
): Record<string, unknown> | null {
  if (!isSet(args[flagName])) return null;
  const instruction = args.user_instruction;
  if (typeof instruction === "string" && instruction.trim().length > 0) return null;
  return {
    ok: false,
    code: NEEDS_USER_INSTRUCTION,
    outcome: "not_applied",
    applied: false,
    needs_user: true,
    message: `${flagName} lets a weaker picture through, so it is only accepted together with a non-empty user_instruction that quotes what the user said. Nothing was written.`,
    next_steps: [`Ask the user whether to accept it. If they agree, call again with ${flagName} and user_instruction set to their words.`, "Or fix the cause and call again without it."],
  };
}

/** `{ checks, user_instruction }` for the `accepted` field a result echoes when the user's instruction let something through. */
export function acceptedEcho(checks: string[], args: Record<string, unknown>): { checks: string[]; user_instruction: string } {
  const text = typeof args.user_instruction === "string" ? args.user_instruction.trim().slice(0, 300) : "";
  return { checks, user_instruction: text };
}
