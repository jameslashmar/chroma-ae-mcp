/**
 * server/src/tools/ext/screendraft-render.ts
 *
 * The screen draft must never reach a render: finding a draft in a comp tree, what the render settings mean for it, and the
 * check the render tools and the preflight make. Kept free of the planar imports so the render tools can load it.
 */

import { buildJsxCall } from "../../jsx.js";
import type { ToolContext } from "../common.js";

// ---------- the draft must never reach a render ----------

/** The draft's layers in one comp of a tree (screendraftScan). */
export interface DraftHit {
  comp_id: number;
  comp_name: string;
  /** The comp the scan started from: the one that is rendered, or that holds the draft inside it. */
  root_comp_id: number;
  layers: Array<{ id: number; name: string }>;
}

export interface DraftScan {
  hits: DraftHit[];
  /** Every Render Queue item with its comp and its "Guide Layers" render setting (null when it could not be read). */
  queue: Array<{ index: number; comp_id: number; guide_layers: string | null }>;
  roots: number;
  comps_scanned: number;
}

/** Whether a render setting lets guide layers into the output: "All Off" does not, anything else read does, null is unknown. */
export function guideLayersShow(setting: string | null | undefined): boolean | null {
  if (typeof setting !== "string" || setting === "" || setting === "null") return null;
  return setting.trim().toLowerCase() !== "all off";
}

/** One short read of the draft in the given comps' trees (and the queued items' comps); null when it could not be made. Needs a queue lease the caller holds. */
export async function scanDraftsHost(ctx: ToolContext, opId: string, args: { comp_ids?: number[]; comp_names?: string[]; queue?: boolean; queue_indexes?: number[] }, toolName: string): Promise<DraftScan | null> {
  try {
    const res = await ctx.bridge.evalRaw<DraftScan>({ id: `${opId}_draftscan`, script: buildJsxCall("screendraftScan", args), label: `${toolName} look for a screen draft`, mutates: false, toolName });
    return res.result ?? null;
  } catch {
    return null;
  }
}

export interface DraftRenderVerdict {
  hits: DraftHit[];
  /** A message when the render must be refused: a draft is in the tree and the settings render guide layers. */
  refuse: string | null;
  /** A one-line note when a draft is still in the tree but the settings leave guide layers out (or are unknown). */
  note: string | null;
}

const layerNames = (h: DraftHit): string => h.layers.map((l) => `"${l.name}"`).join(", ");

/** What the render settings say about one draft hit: "off" (every queue item rendering its root comp is All Off), "shows" (one is not), "unread" (an item's setting could not be read), "none" (no queue item renders it: aerender by name, a batch spec). */
export function draftSettingCase(scan: DraftScan, h: DraftHit): "off" | "shows" | "unread" | "none" {
  const settings = scan.queue.filter((q) => q.comp_id === h.root_comp_id).map((q) => guideLayersShow(q.guide_layers));
  if (settings.length === 0) return "none";
  if (settings.some((s) => s === true)) return "shows";
  if (settings.some((s) => s === null)) return "unread";
  return "off";
}

/** What a scan means for a render: refuse (settings that render guide layers), or just a note worded by what could be read. `templates` are a batch's render-settings template names, which cannot be read without a write to the project. */
export function draftRenderVerdict(scan: DraftScan | null, opts: { templates?: string[] } = {}): DraftRenderVerdict {
  if (!scan || scan.hits.length === 0) return { hits: [], refuse: null, note: null };
  const showing: string[] = [];
  const cases = new Set<string>();
  for (const h of scan.hits) {
    const c = draftSettingCase(scan, h);
    cases.add(c);
    if (c === "shows") {
      showing.push(`Comp "${h.comp_name}"${h.comp_id === h.root_comp_id ? "" : ` (nested in the rendered comp ${h.root_comp_id})`} holds a screen draft (${layerNames(h)}); its render settings include guide layers, so the outline would show in the output. Remove it with ae_screen_draft remove (comp_id ${h.comp_id}).`);
    }
  }
  const first = scan.hits[0];
  const where = `A screen draft is still in comp "${first.comp_name}" (${layerNames(first)}${scan.hits.length > 1 ? `, and ${scan.hits.length - 1} more comp(s)` : ""}).`;
  const remove = `remove it with ae_screen_draft remove (comp_id ${first.comp_id})`;
  const removeCap = `${remove.charAt(0).toUpperCase()}${remove.slice(1)}`;
  const tpl = opts.templates && opts.templates.length ? ` (${opts.templates.length === 1 ? "render settings template" : "render settings templates"} ${opts.templates.map((t) => `"${t}"`).join(", ")})` : "";
  let how: string;
  if (cases.has("none")) {
    how = `No render queue item renders this comp, so the Guide Layers setting that will be used could not be read here; whether the outline shows depends on the render settings template${tpl}. ${removeCap}, or make sure the template's Guide Layers is All Off.`;
  } else if (cases.has("unread")) {
    how = `The Guide Layers setting of the render queue item could not be read, so whether the outline shows is not known. ${removeCap}, or make sure the template's Guide Layers is All Off.`;
  } else {
    how = `The render settings leave guide layers out, so it does not show, but ${remove} when it is no longer needed.`;
  }
  const note = `${where} ${how}`;
  return { hits: scan.hits, refuse: showing.length ? `${showing.join(" ")} Nothing was started.` : null, note };
}

/** For a render tool: looks for a draft in the comps it will render (inside its own short queue lease) and says what to do. Never throws. */
export async function draftRenderCheck(ctx: ToolContext, toolName: string, target: { comp_ids?: number[]; comp_names?: string[]; queue?: boolean; queue_indexes?: number[] }, opts: { templates?: string[] } = {}): Promise<DraftRenderVerdict> {
  try {
    const opId = ctx.bridge.newOpId();
    const scan = await ctx.queue.run(`${toolName} (look for a screen draft)`, () => scanDraftsHost(ctx, opId, target, toolName));
    return draftRenderVerdict(scan, opts);
  } catch {
    return { hits: [], refuse: null, note: null };
  }
}
