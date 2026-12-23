/**
 * server/src/call-writes.ts
 *
 * Whether ONE tool call writes to the project, as opposed to whether the tool can (write-tools.ts). The screen draft is switched
 * off for a call's measuring renders only when the call writes (draft-hide.ts): a read-only call never changes the project, so a
 * tool that takes an optional `expect` for some of its calls must say which calls need it.
 *
 * The rule per tool is the one its own schema gives: the arguments that make it send a mutating evalScript or make a temporary
 * comp. A tool that writes in every call (a required `expect`) is not listed here; the default is isWriteTool(name). When a rule
 * is wrong the cost is small either way: a read-only call treated as a write hides the draft with two undo entries; a write
 * treated as read-only leaves the outline in the frames and says so in a warning.
 *
 * A tool can also carry its own `writesFor` (ToolDefinition); it wins over this table. A family call uses its member's rule.
 */

import { familyMemberCall, type FamilyTool } from "./tool-families.js";
import type { ToolDefinition } from "./tools/common.js";
import { isWriteTool } from "./write-tools.js";

type Args = Record<string, unknown>;
const given = (a: Args, k: string): boolean => a[k] !== undefined && a[k] !== null;

/** Tools that write only for some arguments: name -> does this call write. */
export const CALL_WRITES: Record<string, (a: Args) => boolean> = {
  // The temporary comp of an isolated plate, or of hidden layers: a write only when asked for.
  ae_cleanplate_pick: (a) => a.isolate === true,
  ae_region_stats: (a) => given(a, "hide_layers"),
  ae_screen_corners: (a) => given(a, "isolate_layers"),
  ae_track_edges: (a) => given(a, "isolate_layers"),
  // `expect` is accepted for isolate_layers, holdout_layers and apply only; a call that gives it may continue a stored track whose
  // options isolate the plate, so it counts as a write too.
  ae_track_multi: (a) => given(a, "isolate_layers") || given(a, "holdout_layers") || given(a, "apply") || given(a, "expect"),
  ae_track_point: (a) => given(a, "apply"),
  // A temporary copy of the comp with the matte layer alone (and one with the picture layer alone for the edge check).
  ae_matte_check: (a) => given(a, "layer") || given(a, "plate"),
  // Comp mode renders the comp as it is; `path` imports a render into the project.
  ae_scrub_check: (a) => given(a, "path"),
  ae_key_greenscreen: (a) => a.check_only !== true,
  // dry_run measures and fits, writes nothing (ae_patch_color_match, _grain and _finish still make their temporary plate comp).
  ae_color_match_element: (a) => a.dry_run !== true,
  ae_grade_match: (a) => a.dry_run !== true,
  ae_variants: (a) => a.dry_run !== true,
};

/** Does this call write? `args` are the parsed arguments (a family's: the family's, with `action`). */
export function callWrites(tool: ToolDefinition<any>, args: Args): boolean {
  const family = tool as FamilyTool;
  if (Array.isArray(family.members)) {
    const picked = familyMemberCall(family, args);
    return picked ? callWrites(picked.member.tool, picked.args) : isWriteTool(tool.name);
  }
  if (tool.writesFor) return tool.writesFor(args);
  const rule = CALL_WRITES[tool.name];
  if (rule) return rule(args);
  return isWriteTool(tool.name);
}
