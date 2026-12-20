/**
 * server/src/draft-hide.ts
 *
 * The screen draft (ae_screen_draft: guide layers) DOES show in saveFrameToPng frames, and its outline is a strong straight line
 * that does not move with the plate. What a tool call does about that depends on whether the call writes:
 *
 * - A READ-ONLY call never changes the project (no layer switched off, no undo entry, no dirty flag, quarantine or not). When the
 *   comp it measures holds a draft (that comp, or a comp nested in it), the result gets a warning with the code
 *   screen_draft_visible: the outline is in the frames measured, and how to take it out. The look-up (screendraftScan, a read) is
 *   made once per comp per call, inside the lease of the first render.
 * - A WRITE call hides the draft once for the whole call and shows it again once when the call ends, not once per render, so the
 *   person pressing Ctrl+Z after a result they do not like finds one entry for each ("Hide screen draft while measuring" and
 *   "Show screen draft again"), not one pair per render. Both are mutating evalScripts, so a timeout quarantines. The hide first
 *   checks the quarantine (a quarantined project refuses at the hide); the show never does, so a draft is always switched on again.
 *
 * Which calls write is decided per call (call-writes.ts), not by the tool's name: ae_scrub_check on a comp, ae_track_point without
 * apply or ae_track_multi without isolate_layers are read-only calls of tools that can write.
 *
 * - tool-call.ts runs every tool call inside runDraftScope (with `writes`). The scope hides nothing by itself.
 * - captureCompFrame (tools/ext/frames.ts) calls withDraftHidden before it renders a frame that is not made for the user to look
 *   at. In a write call the first such frame of the comp hides that comp's draft; the next renders find it hidden and send
 *   nothing extra. A call that renders nothing hides nothing.
 * - When a write call ends, runDraftScope shows every comp it hid, in a finally: also when a render or the tool threw, timed out or
 *   was cancelled. The hide returns exactly the layers it switched off or took over ({comp_id, id} each) and the show is given that
 *   list, so it finds each layer by comp id and layer id and never walks a comp that may be gone. That matters for a temporary
 *   copy of a comp (patchcheck, explain, legibility, mattecheck): the copy shares its nested precomps with the original, and it is
 *   deleted before the call ends. The show sends nothing when no layer was switched off.
 * - Every layer the hide switches off is marked in its own comment (hidden_by_tool: the time, the call's session). If After
 *   Effects or this service dies between the hide and the show, the mark is what lets the next create or remove of the draft, or
 *   the next writing call that measures, see that the layers were left off by a call that is no longer running, and switch them
 *   back on (repairStaleDraft, a write too; the hide itself takes stale layers over). ae_screen_draft read does not repair: it
 *   reports them. A layer the user switched off has no mark and stays off.
 *
 * Outside a tool call (a handler called directly, as the tests do) nothing is hidden. A call that has already returned (a
 * background job that renders on) hides and shows around each of its own renders when the call wrote, and hides nothing when it
 * was read-only.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import { outsideCall } from "./call-context.js";
import { BridgeError } from "./host.js";
import { buildJsxCall } from "./jsx.js";
import { QuarantineBlockedError } from "./quarantine.js";
import type { ToolContext } from "./tools/common.js";

const PROCESS_ID = crypto.randomBytes(3).toString("hex");
let sessionSeq = 0;

/** The undo entries' names (what the user reads in Edit > Undo). */
export const HIDE_LABEL = "Hide screen draft while measuring";
export const SHOW_LABEL = "Show screen draft again";
export const REPAIR_LABEL = "Show screen draft again (left off by an earlier call)";

/** A draft layer the hide switched off or took over: the comp it is in (a precomp's, not always the comp measured) and its id. */
interface HeldLayer {
  comp_id: number;
  id: number;
}
interface HideResult {
  found?: number;
  hidden?: number;
  stale?: number;
  already?: number;
  user_off?: number;
  failed?: number;
  missing?: boolean;
  layers?: HeldLayer[];
}
interface ShowResult {
  shown?: number;
  failed?: number;
  gone?: number;
  missing?: boolean;
}
interface ScanResult {
  hits?: Array<{ comp_id: number; comp_name?: string; root_comp_id?: number }>;
}

/** What a read-only call's result carries when the comp it measured holds a draft. */
export interface DraftWarning {
  code: "screen_draft_visible";
  message: string;
  comps: Array<{ comp_id: number; comp_name: string; measured_comp_id: number }>;
}

export interface DraftScopeOptions {
  /** The call writes (hides and shows the draft, as mutating evalScripts). Default false: it never changes the project. */
  writes?: boolean;
  /** The tool has isolate_layers: the warning says that rendering only the plate leaves the draft out. */
  isolate?: boolean;
}

/** One comp's draft, hidden by one running call. Calls that render the same comp at the same time share it. */
interface Held {
  compId: number;
  session: string;
  count: number;
  ready: Promise<void>;
  /** Something may be switched off and marked: the show is sent. */
  needShow: boolean;
  /** Exactly what the hide switched off or took over; undefined when the hide failed and the show has to walk the comp. */
  layers?: HeldLayer[];
}

interface Scope {
  ctx: ToolContext;
  held: Map<number, Held>;
  notes: string[];
  ended: boolean;
  writes: boolean;
  isolate: boolean;
  /** Read-only call: the scan of each comp it measured, once per comp. */
  scans: Map<number, Promise<void>>;
  /** Read-only call: the comps that hold a draft, by "<comp>:<measured comp>". */
  visible: Map<string, { comp_id: number; comp_name: string; measured_comp_id: number }>;
}

const scopes = new AsyncLocalStorage<Scope>();
const registries = new WeakMap<object, Map<number, Held>>();

function registryOf(ctx: ToolContext): Map<number, Held> {
  const key = ctx.bridge as unknown as object;
  let reg = registries.get(key);
  if (!reg) {
    reg = new Map();
    registries.set(key, reg);
  }
  return reg;
}

/** The sessions of the hides that are running in this service now: their marks are not stale. */
export function activeDraftSessions(ctx: ToolContext): string[] {
  return [...registryOf(ctx).values()].map((h) => h.session);
}

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const mustPropagate = (err: unknown): boolean => (err instanceof BridgeError && (err.kind === "timeout" || err.kind === "unreachable" || err.kind === "queued")) || err instanceof QuarantineBlockedError;

async function evalHost<T>(ctx: ToolContext, id: string, host: string, args: unknown, label: string, toolName: string, mutates: boolean): Promise<T | undefined> {
  const res = await ctx.bridge.evalRaw<T>({ id, script: buildJsxCall(host, args), label, mutates, toolName });
  return res?.result;
}

async function hideNow(ctx: ToolContext, held: Held, toolName: string, opId: string, notes: string[]): Promise<void> {
  // The hide is a write: a quarantined project refuses here, before anything is sent (the show never asks).
  ctx.quarantine?.assertClear();
  try {
    const r = await evalHost<HideResult>(
      ctx,
      `${opId}_draft_hide_${held.session}`,
      "screendraftHide",
      { comp_id: held.compId, session: held.session, active_sessions: activeDraftSessions(ctx), at: Date.now(), label: HIDE_LABEL },
      `${toolName} switch the screen draft off`,
      toolName,
      true
    );
    if (r && typeof r === "object") {
      held.needShow = (r.hidden ?? 0) > 0 || (r.stale ?? 0) > 0;
      if (Array.isArray(r.layers)) held.layers = r.layers.filter((l) => l && Number.isFinite(l.comp_id) && Number.isFinite(l.id)).map((l) => ({ comp_id: l.comp_id, id: l.id }));
      if ((r.stale ?? 0) > 0) notes.push("The screen draft had been left switched off by an earlier call that did not finish (its layers are marked). It is switched on again when this call ends.");
      if ((r.failed ?? 0) > 0) notes.push(`${r.failed} screen draft layer(s) could not be switched off, so the draft's outline may show in the frames measured here.`);
    }
  } catch (err) {
    held.needShow = true;
    if (mustPropagate(err)) throw err;
    notes.push(`The screen draft could not be switched off for the measuring renders (${errMessage(err)}); its outline may show in the frames measured here.`);
  }
}

function acquire(ctx: ToolContext, compId: number, toolName: string, opId: string, notes: string[]): Held {
  const reg = registryOf(ctx);
  const existing = reg.get(compId);
  if (existing) {
    existing.count++;
    return existing;
  }
  const held: Held = { compId, session: `${PROCESS_ID}-${++sessionSeq}`, count: 1, ready: Promise.resolve(), needShow: false };
  reg.set(compId, held);
  held.ready = hideNow(ctx, held, toolName, opId, notes);
  held.ready.catch(() => undefined);
  return held;
}

/** One call lets go of a comp's draft; the last one shows it again. Never throws: a failed show leaves the marks for the next repair. */
async function release(ctx: ToolContext, held: Held, toolName: string, inLease: boolean, notes: string[]): Promise<void> {
  held.count--;
  if (held.count > 0) return;
  const reg = registryOf(ctx);
  if (reg.get(held.compId) === held) reg.delete(held.compId);
  if (!held.needShow) return;
  const send = async () =>
    evalHost<ShowResult>(
      ctx,
      `draft_show_${held.session}`,
      "screendraftShow",
      { comp_id: held.compId, session: held.session, active_sessions: activeDraftSessions(ctx), label: SHOW_LABEL, ...(held.layers ? { layers: held.layers } : {}) },
      `${toolName} switch the screen draft on again`,
      toolName,
      true
    );
  try {
    const r = await (inLease ? send() : outsideCall(() => (ctx.queue ? ctx.queue.run(`${toolName} show the screen draft`, send) : send())));
    if (r && (r.failed ?? 0) > 0) notes.push(`${r.failed} screen draft layer(s) could not be switched on again. They are marked: the next create or remove of the draft, or the next writing call that measures, switches them on (ae_screen_draft read says which).`);
  } catch (err) {
    const why = `The screen draft could not be switched on again (${errMessage(err)}). Its layers are marked: the next create or remove of the draft, or the next writing call that measures, switches them on (ae_screen_draft read says which).`;
    notes.push(why);
    ctx.log?.("err", why);
  }
}

/** Looks for a draft in the comp a read-only call measures (once per comp per call): a read, so it changes nothing. */
async function scanOnce(scope: Scope, compId: number, toolName: string, opId: string): Promise<void> {
  let p = scope.scans.get(compId);
  if (!p) {
    p = (async () => {
      try {
        const r = await evalHost<ScanResult>(scope.ctx, `${opId}_draft_scan_${compId}`, "screendraftScan", { comp_ids: [compId] }, `${toolName} look for a screen draft`, toolName, false);
        for (const h of r?.hits ?? []) {
          if (h && Number.isFinite(h.comp_id)) scope.visible.set(`${h.comp_id}:${compId}`, { comp_id: h.comp_id, comp_name: String(h.comp_name ?? ""), measured_comp_id: compId });
        }
      } catch (err) {
        if (mustPropagate(err)) throw err;
        scope.notes.push(`Whether a screen draft is in the frames measured here could not be checked (${errMessage(err)}).`);
      }
    })();
    scope.scans.set(compId, p);
    p.catch(() => undefined);
  }
  await p;
}

/**
 * Puts what a draft scope found into the tool's result. `warnings` is a list of strings in every other result, so the warning goes in as one
 * ("screen_draft_visible: ...") and the comps go under `screen_draft_visible`; a result whose `warnings` is not a list gets the message as a note.
 */
export function mergeDraftScope(output: unknown, scoped: { notes: string[]; warnings: DraftWarning[] }): void {
  if (!output || typeof output !== "object" || Array.isArray(output)) return;
  const o = output as { notes?: unknown; warnings?: unknown; screen_draft_visible?: unknown };
  if (scoped.notes.length > 0) o.notes = Array.isArray(o.notes) ? [...o.notes, ...scoped.notes] : scoped.notes;
  for (const w of scoped.warnings) {
    if (o.warnings === undefined || Array.isArray(o.warnings)) o.warnings = [...(Array.isArray(o.warnings) ? o.warnings : []), `${w.code}: ${w.message}`];
    else o.notes = [...(Array.isArray(o.notes) ? o.notes : []), w.message];
    if (o.screen_draft_visible === undefined) o.screen_draft_visible = { comps: w.comps };
  }
}

function warningOf(scope: Scope): DraftWarning | null {
  const comps = [...scope.visible.values()];
  if (comps.length === 0) return null;
  const ids = [...new Set(comps.map((c) => c.comp_id))];
  const remove = ids.map((id) => `comp_id ${id}`).join(" and ");
  return {
    code: "screen_draft_visible",
    message:
      "A screen draft (ae_screen_draft) is in the frames this call measured: its outline is drawn in the picture and can read as part of the surface. This call only reads, so it left the draft as it is. " +
      `Take it out first: ae_screen_draft with action remove (${remove}), or seat it and use it (ae_screen_replace or ae_screen_corners with corners_from_draft: true).` +
      (scope.isolate ? " Rendering only the plate (isolate_layers, with expect) also leaves it out." : ""),
    comps,
  };
}

/**
 * Runs one tool call. A write call's draft hides are shown again when it ends, in a finally. A read-only call (the default) hides
 * nothing; if the comps it measured hold a draft, `warnings` carries the screen_draft_visible warning. The notes (a stale hide
 * that was taken over, a layer that would not switch) belong in the result.
 */
export async function runDraftScope<T>(ctx: ToolContext, toolName: string, fn: () => Promise<T>, opts: DraftScopeOptions = {}): Promise<{ value: T; notes: string[]; warnings: DraftWarning[] }> {
  const outer = scopes.getStore();
  if (outer && !outer.ended) return { value: await fn(), notes: [], warnings: [] };
  const scope: Scope = { ctx, held: new Map(), notes: [], ended: false, writes: opts.writes === true, isolate: opts.isolate === true, scans: new Map(), visible: new Map() };
  try {
    const value = await scopes.run(scope, fn);
    const w = warningOf(scope);
    return { value, notes: scope.notes, warnings: w ? [w] : [] };
  } finally {
    scope.ended = true;
    for (const held of scope.held.values()) await release(ctx, held, toolName, false, scope.notes);
    scope.held.clear();
  }
}

/**
 * Runs `render` (a frame a tool measures) with the comp's draft out of the way. In a WRITE call the first render hides it and
 * the call's end shows it. In a READ-ONLY call nothing is switched: the first render of each comp looks for a draft (a read) and
 * the call's result gets a warning. Outside any call nothing is done. After a write call has returned (a background job) the
 * draft is hidden and shown around this one render; after a read-only call, nothing. Needs the queue lease the render itself needs.
 */
export async function withDraftHidden<T>(ctx: ToolContext, compId: number, toolName: string, opId: string, render: () => Promise<T>): Promise<T> {
  const scope = scopes.getStore();
  if (!scope) return await render();
  if (!scope.writes) {
    if (!scope.ended) await scanOnce(scope, compId, toolName, opId);
    return await render();
  }
  if (!scope.ended) {
    let held = scope.held.get(compId);
    if (!held) {
      held = acquire(ctx, compId, toolName, opId, scope.notes);
      scope.held.set(compId, held);
    }
    await held.ready;
    return await render();
  }
  const notes: string[] = [];
  const held = acquire(ctx, compId, toolName, opId, notes);
  try {
    await held.ready;
    return await render();
  } finally {
    await release(ctx, held, toolName, true, notes);
    for (const n of notes) ctx.log?.("warn", n);
  }
}

/**
 * A draft marked as hidden by a call that is no longer running (the service or After Effects died between its hide and its
 * show) is switched on again: one undo entry, only when there was one. Returns the sentence for the result's notes, or null.
 * It is a WRITE (a mutating evalScript): only ae_screen_draft create and remove call it, first. read does not repair, it reports.
 * Needs the queue lease.
 */
export async function repairStaleDraft(ctx: ToolContext, opId: string, compId: number, toolName: string): Promise<string | null> {
  try {
    const r = await evalHost<ShowResult>(
      ctx,
      `${opId}_draft_repair`,
      "screendraftShow",
      { comp_id: compId, active_sessions: activeDraftSessions(ctx), label: REPAIR_LABEL },
      `${toolName} switch a left-off screen draft on`,
      toolName,
      true
    );
    if (r && (r.shown ?? 0) > 0) return `The screen draft had been left switched off by an earlier call that did not finish (${r.shown} layer(s), marked hidden_by_tool). It is switched on again.`;
    if (r && (r.failed ?? 0) > 0) return `${r.failed} screen draft layer(s) were left switched off by an earlier call and could not be switched on again.`;
  } catch (err) {
    if (mustPropagate(err)) throw err;
  }
  return null;
}

/**
 * The roles of the draft layers (from ae_screen_draft read) that are switched off and carry a hidden_by_tool mark of a session that
 * is not running now: left off by a call that did not finish. Changes nothing.
 */
export function staleHiddenRoles(ctx: ToolContext, layers: Record<string, { comment?: string; enabled?: boolean } | undefined>): string[] {
  const active = activeDraftSessions(ctx);
  const out: string[] = [];
  for (const [role, l] of Object.entries(layers ?? {})) {
    if (!l || l.enabled !== false) continue;
    const m = /"hidden_by_tool":\{"at":\d+,"by":"([^"]*)"/.exec(String(l.comment ?? ""));
    if (m && !active.includes(m[1])) out.push(role);
  }
  return out;
}
