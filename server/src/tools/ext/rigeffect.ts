/**
 * server/src/tools/ext/rigeffect.ts
 *
 * Custom effects ("pseudo effects"): one effect with many organised controls (folding groups,
 * sliders with real ranges, precision and %, checkboxes, colours, angles, points, popups, layer
 * pickers, labels):
 * - ae_rig_effect_build: build one from a spec (or a saved one by name) and add it to a layer
 * - ae_rig_effect_convert: turn a layer's loose Expression Controls into one, from a grouping of
 *   their names; values, keyframes and expressions are read by the host, never typed by the agent
 * - ae_rig_effect_read: an applied effect, an .ffx file, or the saved effects
 *
 * After Effects cannot create a pseudo effect by script. A preset can carry one, with its own
 * definition inside, so the server writes the preset (rigeffect-ffx.ts) and the host applies it
 * with Layer.applyPreset (panel/host/ext/rigeffect.jsx). Every build gets a fresh match name: AE
 * binds a match name to one definition per session, so a rebuild must never reuse one. A saved
 * effect (rigeffect-store.ts) keeps its match name, so re-applying it is the same effect.
 *
 * Results are short by default (counts, a line per section, failures only, at most 10 of each);
 * `detail: true` returns everything. The guidance (control vocabulary, layout, naming, ranges) is
 * the ae-rig-effects skill (server/guidance/ae-rig-effects/), not the tool text.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { CancelledError } from "../../call-context.js";
import { BridgeError, SLOW_TIMEOUT_MS } from "../../host.js";
import { QuarantineBlockedError } from "../../quarantine.js";
import type { ReceiptMismatch } from "../../receipts.js";
import { AGENT_SAFETY_GUIDANCE, dataDirOf, ExpectSchema, LayerSelectorSchema, type ToolContext, type ToolDefinition } from "../common.js";
import { decodeFfx, encodeRigEffectFfx } from "./rigeffect-ffx.js";
import {
  controlExpression,
  hostParams,
  MAX_PARAMS,
  newPseudoMatchName,
  normaliseRigEffect,
  ParamNameSchema,
  POPUP_ITEMS_MAX,
  PRECISION_MAX,
  RigEffectSpecSchema,
  SLIDER_DEFAULTS,
  SLIDER_LIMIT,
  type HostParam,
  type RigControlInput,
  type RigEffect,
  type RigValueControl,
} from "./rigeffect-spec.js";
import {
  countValueControls,
  findSaved,
  listSaved,
  saveTarget,
  SaveNameSchema,
  storedSpec,
  storeEffect,
  unstore,
  writeSaved,
  type SavedEntry,
  type SaveScope,
  type SaveTarget,
  type Stored,
} from "./rigeffect-store.js";
import { expectThat, runGuardedWrite } from "./write-runner.js";

// ---------- what the host reads ----------

export interface InspectEffect {
  index: number;
  name: string;
  match_name: string;
  /** The Expression Control kind, or null for any other effect. */
  kind: string | null;
  value?: unknown;
  items?: string[];
  num_keys?: number;
  key_min?: number;
  key_max?: number;
  expression?: string;
  expression_enabled?: boolean;
}

export interface Inspect {
  comp?: { id: number; name: string; num_layers: number; width?: number; height?: number };
  layer: { id: number; index: number; name: string; locked?: boolean; width?: number; height?: number };
  effects: InspectEffect[];
}

interface StateParam {
  index?: number;
  name?: string;
  match_name: string;
  found: boolean;
  value?: unknown;
  num_keys?: number;
  expression?: string;
  expression_enabled?: boolean;
  error?: string | null;
}

interface StateTouched {
  comp_id: number;
  layer_id: number;
  path: string[];
  found?: boolean;
  expression?: string;
  error?: string | null;
  thrown?: string;
  message?: string;
}

interface StateStale {
  comp_id?: number;
  comp_name?: string;
  layer_id?: number;
  layer_name?: string;
  path?: string;
  count: number;
  expression?: string;
}

export interface EffectState {
  comp?: { id: number; name?: string; num_layers: number; width?: number; height?: number };
  layer?: { id: number; index: number; name: string; width?: number; height?: number };
  layer_count?: number;
  layer_effects?: Array<{ index: number; name: string; match_name: string }>;
  effect?: { found: boolean; count?: number; index?: number; name?: string; match_name?: string; params?: StateParam[] };
  touched?: StateTouched[];
  stale_refs?: StateStale[];
  stale_refs_truncated?: boolean;
  scan_truncated?: boolean;
}

const asObj = <T>(v: unknown): T | null => (v && typeof v === "object" ? (v as T) : null);

/** The path the host opens: forward slashes, which ExtendScript's File takes on both platforms. */
const hostPath = (p: string) => p.replace(/\\/g, "/");

// ---------- short results ----------

/** At most this many entries of any list in a result without `detail`. */
export const LIST_CAP = 10;

/** Sets out[key] to the first LIST_CAP entries (all with detail) and out[key_total] when there are more. Nothing for an empty list. */
export function putList(out: Record<string, unknown>, key: string, list: unknown[] | undefined | null, detail: boolean): void {
  if (!list || list.length === 0) return;
  out[key] = detail ? list : list.slice(0, LIST_CAP);
  if (!detail && list.length > LIST_CAP) out[`${key}_total`] = list.length;
}

/** One line per section: a group's name and its controls; controls outside any group are a section with name null. */
export function sectionsOf(effect: { controls: readonly LayoutItem[] }, withNames = false): Array<{ name: string | null; controls: number | string[] }> {
  const out: Array<{ name: string | null; names: string[] }> = [];
  const names = (list: readonly LayoutItem[], acc: string[]) => {
    for (const c of list) {
      if (c.type === "group") names(c.controls ?? [], acc);
      else if (c.type !== "label") acc.push(c.name);
    }
    return acc;
  };
  let top: { name: null; names: string[] } | null = null;
  for (const c of effect.controls) {
    if (c.type === "group") {
      top = null;
      out.push({ name: c.name, names: names(c.controls ?? [], []) });
    } else if (c.type !== "label") {
      if (!top) {
        top = { name: null, names: [] };
        out.push(top);
      }
      top.names.push(c.name);
    }
  }
  return out.map((s) => ({ name: s.name, controls: withNames ? s.names : s.names.length }));
}

/** A control, group or label: what sectionsOf needs from a spec or from an applied effect's layout. */
export interface LayoutItem {
  type: string;
  name: string;
  controls?: readonly LayoutItem[];
}

/** A parameter as the host's read lists it. */
export interface ReadParam {
  index?: number;
  name?: string;
  /** A property group the host walked into (not how AE lists a custom effect's groups). */
  group?: boolean;
  /** AE's NO_VALUE: a group's start (named), its end (unnamed), or a label (a start right before an end). */
  no_value?: boolean;
  path?: string[];
  error?: string | null;
  [k: string]: unknown;
}

/**
 * An applied effect's layout from AE's flat parameter list (measured on AE 26.3): a named
 * no-value parameter opens a group, an unnamed one closes it, and one that is opened and closed
 * at once is a label. Everything else with a name is a control. Pure, for tests.
 */
export function layoutOfParams(params: readonly ReadParam[]): { controls: LayoutItem[]; count: number; unbalanced: boolean } {
  if (params.some((p) => p.group)) return layoutByPath(params);
  const root: LayoutItem[] = [];
  const stack: LayoutItem[][] = [root];
  let count = 0;
  let unbalanced = false;
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p.group) continue;
    const here = stack[stack.length - 1];
    const named = typeof p.name === "string" && p.name !== "";
    if (p.no_value) {
      if (!named) {
        if (stack.length > 1) stack.pop();
        else unbalanced = true;
        continue;
      }
      const next = params[i + 1];
      if (next && next.no_value && !next.name) {
        here.push({ type: "label", name: p.name! });
        i++;
        continue;
      }
      const g: LayoutItem[] = [];
      here.push({ type: "group", name: p.name!, controls: g });
      stack.push(g);
      continue;
    }
    if (!named) continue;
    here.push({ type: "control", name: p.name! });
    count++;
  }
  return { controls: root, count, unbalanced: unbalanced || stack.length > 1 };
}

/** An effect with real property groups (not a custom effect): the host gives each value its group path. */
function layoutByPath(params: readonly ReadParam[]): { controls: LayoutItem[]; count: number; unbalanced: boolean } {
  const root: LayoutItem[] = [];
  let count = 0;
  for (const p of params) {
    if (p.group || p.no_value || typeof p.name !== "string" || p.name === "") continue;
    let here = root;
    for (const g of p.path ?? []) {
      const last = here[here.length - 1];
      if (last && last.type === "group" && last.name === g) here = last.controls as LayoutItem[];
      else {
        const inner: LayoutItem[] = [];
        here.push({ type: "group", name: g, controls: inner });
        here = inner;
      }
    }
    here.push({ type: "control", name: p.name });
    count++;
  }
  return { controls: root, count, unbalanced: false };
}

/** The first control in a layout, as the example in read_with. */
function firstInLayout(list: readonly LayoutItem[]): string | undefined {
  for (const c of list) {
    if (c.type === "group") {
      const inner = firstInLayout(c.controls ?? []);
      if (inner) return inner;
    } else if (c.type !== "label") return c.name;
  }
  return undefined;
}

/** Shrinks the receipt's reads to counts and keeps the first LIST_CAP mismatches (all with detail). */
function trimReceipt<T>(result: T, detail: boolean, before: (b: unknown) => unknown, after: (a: unknown) => unknown): T {
  if (detail) return result;
  const r = result as unknown as { receipt?: { before?: unknown; after?: unknown; mismatches?: ReceiptMismatch[] } };
  if (!r.receipt) return result;
  const mm = r.receipt.mismatches ?? [];
  return {
    ...r,
    receipt: {
      ...r.receipt,
      before: before(r.receipt.before),
      after: after(r.receipt.after),
      mismatches: mm.slice(0, LIST_CAP),
      ...(mm.length > LIST_CAP ? { mismatches_total: mm.length } : {}),
    },
  } as unknown as T;
}

const inspectCounts = (b: unknown) => {
  const i = asObj<Inspect>(b);
  if (!i) return b;
  return { layer: i.layer?.name, effects: i.effects?.length ?? 0, expression_controls: (i.effects ?? []).filter((e) => e.kind).length };
};

const stateCounts = (a: unknown) => {
  const s = asObj<EffectState>(a);
  if (!s) return a;
  const params = s.effect?.params ?? [];
  return {
    effect: s.effect ? { found: s.effect.found, count: s.effect.count, index: s.effect.index, name: s.effect.name } : undefined,
    params: params.length,
    params_found: params.filter((p) => p.found).length,
    layer_effects: s.layer_effects?.length,
    ...(s.touched ? { touched: s.touched.length } : {}),
    ...(s.stale_refs ? { stale_refs: s.stale_refs.length } : {}),
  };
};

// ---------- values ----------

const close = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

function numbersOf(v: unknown): number[] | null {
  if (typeof v === "number") return [v];
  if (typeof v === "boolean") return [v ? 1 : 0];
  if (Array.isArray(v) && v.every((x) => typeof x === "number")) return v as number[];
  return null;
}

/** Compares the components the expectation has (a 2D point reads back with 2, a colour with 4). */
export function valueMatches(expected: number[], actual: unknown, tol = 1e-3): boolean {
  const got = numbersOf(actual);
  if (!got || got.length < expected.length) return false;
  return expected.every((e, i) => close(got[i], e, tol));
}

/** Where an effect landed, for its starting values: the layer's index and the comp's size. */
export interface ValueFrame {
  layer_index?: number;
  comp_width?: number;
  comp_height?: number;
}

export const frameOf = (s: { layer?: { index?: number }; comp?: { width?: number; height?: number } } | null | undefined): ValueFrame => ({
  layer_index: s?.layer?.index,
  comp_width: s?.comp?.width,
  comp_height: s?.comp?.height,
});

/** A control's starting value as AE reads it back. A point's default is a percent of the comp's size (measured: AE 26.3). */
export function expectedParamValue(c: RigValueControl, at: ValueFrame | undefined): number[] | null {
  switch (c.type) {
    case "slider":
    case "angle":
    case "popup":
      return [c.default];
    case "checkbox":
      return [c.default ? 1 : 0];
    case "color":
      return [c.default[0], c.default[1], c.default[2]];
    case "point":
    case "point3d":
      if (!at?.comp_width || !at?.comp_height) return null;
      return [(c.default[0] / 100) * at.comp_width, (c.default[1] / 100) * at.comp_height];
    case "layer":
      if (!c.default_self) return [0];
      return typeof at?.layer_index === "number" ? [at.layer_index] : null;
  }
}

/** The tolerance for a kind: colours may be stored as 8-bit in the definition. */
const tolFor = (type: string) => (type === "color" ? 0.003 : 1e-3);

// ---------- shared by build and convert ----------

const DetailSchema = z.boolean().optional().describe("Return everything: each control, every reference, the full read-back.");
const SaveAsSchema = SaveNameSchema.optional().describe("Also save the effect under this name, to re-apply later with `saved`.");
const SaveScopeSchema = z.enum(["project", "global"]).optional().describe("Where save_as saves: the project's Chroma/MCP folder (default) or for every project.");
const SavedSchema = SaveNameSchema.optional().describe("Use a saved effect by name (the project's first, then global).");

function badArgs(message: string, problems?: string[]) {
  return {
    ok: false,
    error: "bad_args",
    message,
    ...(problems && problems.length > 0 ? { problems: problems.slice(0, LIST_CAP), ...(problems.length > LIST_CAP ? { problems_total: problems.length } : {}) } : {}),
  };
}

/** The save target for save_as, checked before anything else runs: a taken name or an unsaved project is refused up front. */
function checkSave(args: { save_as?: string; save_scope?: "project" | "global"; expect: { project_path: string } }, ctx: ToolContext): SaveTarget | { problem: string } | null {
  if (!args.save_as) return null;
  return saveTarget(args.expect.project_path, dataDirOf(ctx), args.save_as, args.save_scope ?? "project");
}

/** Saves after the write succeeded. A failure here is reported in the result: the effect is on the layer either way. */
function doSave(t: SaveTarget | null, ffxPath: string, effect: RigEffect, matchName: string, tool: string, sources?: Array<{ from: string; name: string }>) {
  if (!t) return undefined;
  try {
    writeSaved(t, fs.readFileSync(ffxPath), {
      version: 1,
      name: t.name,
      match_name: matchName,
      created: new Date().toISOString(),
      tool,
      effect,
      ...(sources && sources.length > 0 ? { sources } : {}),
    });
    return { name: t.name, scope: t.scope, ffx_path: t.ffx };
  } catch (err) {
    return { name: t.name, scope: t.scope, error: `Not saved: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const FFX_READ_MAX = 32 * 1024 * 1024;

/** True when a write failed before anything was sent to After Effects: the stored preset can go. */
function neverSent(err: unknown): boolean {
  if (err instanceof QuarantineBlockedError) return true;
  return (err instanceof BridgeError || err instanceof CancelledError) && err.outcome === "not_applied";
}

/** What a result says about the saved effect it applied; an effect from the old folder beside the .aep says so. */
function fromSaved(saved: SavedEntry): { name: string; scope: SaveScope; old_folder?: true } {
  return { name: saved.name, scope: saved.scope, ...(saved.old_folder ? { old_folder: true as const } : {}) };
}

/** A saved effect for `saved`, with its preset checked to hold that one effect and nothing else. */
function loadSaved(args: { saved?: string; expect: { project_path: string } }, ctx: ToolContext): SavedEntry | { error: string } | null {
  if (!args.saved) return null;
  const hit = findSaved(args.expect.project_path, dataDirOf(ctx), args.saved);
  if ("error" in hit) return hit;
  try {
    const size = fs.statSync(hit.ffx_path).size;
    if (size > FFX_READ_MAX) return { error: `${hit.ffx_path} is ${size} bytes, more than a preset of one effect can be; save it again.` };
    const decoded = decodeFfx(fs.readFileSync(hit.ffx_path));
    if (decoded.effects.length !== 1 || decoded.effects[0].match_name !== hit.file.match_name) {
      return { error: `${hit.ffx_path} does not carry just the effect its .json names (${hit.file.match_name}); save it again.` };
    }
  } catch (err) {
    return { error: `${hit.ffx_path} can't be read as a preset: ${err instanceof Error ? err.message : String(err)}` };
  }
  return hit;
}

// ---------- ae_rig_effect_build ----------

export const AeRigEffectBuildSchema = z
  .object({
    comp_id: z.number().int(),
    layer: LayerSelectorSchema.describe("The layer that gets the effect: usually a controller null."),
    effect: RigEffectSpecSchema.optional().describe("The effect: its name and controls. Or give `saved`."),
    saved: SavedSchema,
    save_as: SaveAsSchema,
    save_scope: SaveScopeSchema,
    detail: DetailSchema,
    expect: ExpectSchema,
  })
  .refine((a) => (a.effect !== undefined) !== (a.saved !== undefined), { message: "Give effect (a spec) or saved (a name), not both." });

type BuildArgs = z.infer<typeof AeRigEffectBuildSchema>;

interface ApplyWritten {
  layer?: { id: number; index: number; name: string };
  effect?: { index: number; name: string; match_name: string };
  params_found?: number;
  param_mismatches?: Array<{ index: number; match_name: string; problem: string }>;
  layers_added?: number;
  /** AE put the effect somewhere other than last, and the host moved it there. */
  moved_last?: boolean;
  stray_layers_removed?: unknown[];
  selection_restored?: boolean;
  name_set?: boolean;
  [k: string]: unknown;
}

/** The new effect after a build or a convert: there once, with its name, and every parameter where the plan put it. */
export function effectMismatches(
  m: ReceiptMismatch[],
  effect: RigEffect,
  matchName: string,
  params: HostParam[],
  after: EffectState,
  values: Map<string, number[] | null>,
  layersBefore?: number
): void {
  const fx = after.effect;
  if (!fx || !fx.found) {
    m.push({ path: "effect", expected: matchName, actual: undefined, message: "The new effect is not on the layer in the read-back (did the preset apply?)" });
    return;
  }
  expectThat(m, (fx.count ?? 1) === 1, "effect.count", 1, fx.count, "More than one effect on the layer has the new match name");
  expectThat(m, fx.name === effect.name, "effect.name", effect.name, fx.name, "The effect's name differs from the spec");
  const byMatch = new Map((fx.params ?? []).map((p) => [p.match_name, p] as const));
  for (const p of params) {
    const got = byMatch.get(p.match_name);
    const label = `params.${p.name}`;
    if (!got || !got.found) {
      m.push({ path: label, expected: p.match_name, actual: undefined, message: `Parameter "${p.name}" (${p.match_name}) is not in the effect` });
      continue;
    }
    expectThat(m, got.name === p.name, `${label}.name`, p.name, got.name, "The parameter's name differs from the spec");
    if (typeof got.index === "number") expectThat(m, got.index === p.index, `${label}.index`, p.index, got.index, "The parameter sits at another index than planned");
    const want = values.get(p.match_name);
    if (want) expectThat(m, valueMatches(want, got.value, tolFor(p.type)), `${label}.value`, want, got.value, "The parameter's value differs");
  }
  const layersAfter = after.comp?.num_layers ?? after.layer_count;
  if (typeof layersBefore === "number" && typeof layersAfter === "number") {
    expectThat(m, layersAfter === layersBefore, "comp.num_layers", layersBefore, layersAfter, "The comp's layer count changed: applying the preset made or removed a layer");
  }
}

/** The controls by parameter match name, for the expected values. */
function controlsByMatch(effect: RigEffect, params: HostParam[]): Map<string, RigValueControl> {
  const flat: RigValueControl[] = [];
  const walk = (list: RigEffect["controls"]) => {
    for (const c of list) {
      if (c.type === "group") walk(c.controls);
      else if (c.type !== "label") flat.push(c);
    }
  };
  walk(effect.controls);
  const byName = new Map(flat.map((c) => [c.name, c] as const));
  return new Map(params.map((p) => [p.match_name, byName.get(p.name)!] as const));
}

/** Each control with how an expression reads it (detail only). */
const usage = (effect: RigEffect, params: HostParam[]) =>
  params.map((p) => ({ name: p.name, index: p.index, type: p.type, ...(p.path.length ? { group: p.path.join(" > ") } : {}), expression: controlExpression(effect.name, p.name) }));

/** How an expression reads a control of the effect, with a real control as the example. */
const readWith = (effectName: string, control: string | undefined) => controlExpression(effectName, control ?? "Control Name");

const stateRead = (args: Record<string, unknown>) => ({ host: "rigEffectState", args });

async function build(args: BuildArgs, ctx: ToolContext) {
  const detail = args.detail === true;
  const save = checkSave(args, ctx);
  if (save && "problem" in save) return badArgs(save.problem);
  let effect: RigEffect;
  let matchName: string;
  let ffxPath: string;
  let stored: Stored | null = null;
  const saved = loadSaved(args, ctx);
  if (saved) {
    if ("error" in saved) return { ok: false, error: "not_found", message: saved.error };
    effect = saved.file.effect;
    matchName = saved.file.match_name;
    ffxPath = saved.ffx_path;
  } else {
    const norm = normaliseRigEffect(args.effect!);
    if (!norm.ok) return badArgs(`The effect spec has ${norm.problems.length} problem(s): ${norm.problems.slice(0, LIST_CAP).join(" ")}`, norm.problems);
    effect = norm.effect;
    matchName = newPseudoMatchName();
    let ffx: Buffer;
    try {
      ffx = encodeRigEffectFfx(effect, matchName);
    } catch (err) {
      return { ok: false, error: "unsupported", message: `The effect can't be written: ${err instanceof Error ? err.message : String(err)}` };
    }
    stored = storeEffect(ctx, effect, matchName, ffx, "ae_rig_effect_build");
    ffxPath = stored.ffx;
  }
  const params = hostParams(effect, matchName);
  const byMatch = controlsByMatch(effect, params);
  let result: Record<string, unknown>;
  try {
    result = await runGuardedWrite<ApplyWritten>(ctx, {
      toolName: "ae_rig_effect_build",
      label: `ae_rig_effect_build("${effect.name}")`,
      expect: args.expect,
      compId: args.comp_id,
      read: (phase, w) => {
        if (phase === "before") return { host: "rigEffectInspect", args: { comp_id: args.comp_id, layer: args.layer } };
        const id = w?.layer?.id;
        if (id === undefined) return null;
        return stateRead({ comp_id: args.comp_id, layer: { id }, effect: { match_name: matchName }, params });
      },
      write: {
        host: "rigEffectApply",
        args: { comp_id: args.comp_id, layer: args.layer, ffx_path: hostPath(ffxPath), effect: { name: effect.name, match_name: matchName }, params, label: `Custom effect: ${effect.name}` },
      },
      check: (before, afterRaw) => {
        const m: ReceiptMismatch[] = [];
        const after = asObj<EffectState>(afterRaw);
        if (!after) return m;
        const values = new Map(params.map((p) => [p.match_name, expectedParamValue(byMatch.get(p.match_name)!, frameOf(after))] as const));
        effectMismatches(m, effect, matchName, params, after, values, asObj<Inspect>(before)?.comp?.num_layers);
        return m;
      },
      present: (_before, _after, w) => {
        const out: Record<string, unknown> = {
          effect: { index: w.effect?.index, name: effect.name, match_name: matchName },
          layer: w.layer,
          controls: params.length,
          sections: sectionsOf(effect),
          read_with: readWith(effect.name, firstInLayout(effect.controls)),
          ffx_path: ffxPath,
          selection_restored: w.selection_restored,
        };
        if (w.layers_added) out.layers_added = w.layers_added;
        if (w.moved_last) out.moved_last = true;
        if (w.name_set) out.name_set = true;
        if (saved) out.from_saved = fromSaved(saved);
        putList(out, "param_mismatches", w.param_mismatches, detail);
        if (detail) {
          out.controls_list = usage(effect, params);
          out.stray_layers_removed = w.stray_layers_removed;
        }
        return out;
      },
    });
  } catch (err) {
    if (neverSent(err)) unstore(stored);
    throw err;
  }
  const savedTo = doSave(save as SaveTarget | null, ffxPath, effect, matchName, "ae_rig_effect_build", saved?.file.sources);
  return trimReceipt({ ...result, ...(savedTo ? { saved: savedTo } : {}) }, detail, inspectCounts, stateCounts);
}

// ---------- ae_rig_effect_convert ----------

/** An existing control's name: anything AE allows (a new name must follow ParamNameSchema). */
const OldNameSchema = z.string().min(1).max(255);

export const ConvertSectionSchema = z
  .object({
    name: ParamNameSchema.optional().describe("The folding group's name; leave out for controls at the top level."),
    controls: z.array(OldNameSchema).min(1).max(MAX_PARAMS).describe("Names of existing Expression Controls on the layer, in order."),
  })
  .strict();

export const ConvertOverrideSchema = z
  .object({
    control: OldNameSchema.describe("The existing control's name."),
    name: ParamNameSchema.optional().describe("Rename it."),
    valid_min: z.number().finite().optional().describe("slider: lowest accepted value."),
    valid_max: z.number().finite().optional().describe("slider: highest accepted value."),
    slider_min: z.number().finite().optional().describe("slider: left end of the slider."),
    slider_max: z.number().finite().optional().describe("slider: right end of the slider."),
    precision: z.number().int().min(0).max(PRECISION_MAX).optional().describe("slider: decimal places."),
    percent: z.boolean().optional().describe("slider: show a %."),
    pixel: z.boolean().optional().describe("slider: a pixel value."),
    items: z.array(z.string().min(1)).min(1).max(POPUP_ITEMS_MAX).optional().describe("dropdown: its items, when AE can't read them."),
  })
  .strict();

type ConvertSection = z.infer<typeof ConvertSectionSchema>;
type ConvertOverride = z.infer<typeof ConvertOverrideSchema>;

export const AeRigEffectConvertSchema = z
  .object({
    comp_id: z.number().int(),
    layer: LayerSelectorSchema.describe("The layer with the loose controls; the new effect goes on it."),
    name: z.string().min(1).optional().describe("The new effect's name (not with `saved`)."),
    sections: z.array(ConvertSectionSchema).min(1).max(100).optional().describe("The grouping, in order (not with `saved`)."),
    overrides: z.array(ConvertOverrideSchema).max(MAX_PARAMS).optional().describe("Per-control changes: rename, slider range, precision, %, dropdown items."),
    saved: SavedSchema,
    scope: z.enum(["project", "comp"]).optional().describe("Which expressions are rewritten: the whole project (default) or this comp only."),
    dry_run: z.boolean().optional().describe("Plan only: changes nothing, writes no file."),
    save_as: SaveAsSchema,
    save_scope: SaveScopeSchema,
    detail: DetailSchema,
    expect: ExpectSchema,
  })
  .refine((a) => (a.saved !== undefined ? a.name === undefined && a.sections === undefined && a.overrides === undefined : a.name !== undefined && a.sections !== undefined), {
    message: "Give name and sections (with optional overrides), or saved alone.",
  });

type ConvertArgs = z.infer<typeof AeRigEffectConvertSchema>;

const KIND_TO_TYPE: Record<string, RigValueControl["type"]> = {
  slider: "slider",
  angle: "angle",
  checkbox: "checkbox",
  color: "color",
  point: "point",
  point3d: "point3d",
  layer: "layer",
  dropdown: "popup",
};

/** The next number of the form 1, 2 or 5 times a power of ten at or above x (x > 0). */
export function niceCeil(x: number): number {
  if (x <= 0) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(x)));
  for (const f of [1, 2, 5, 10]) if (f * p >= x - 1e-9) return f * p;
  return 10 * p;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export interface ConvertSource {
  /** The existing Expression Control's name. */
  from: string;
  /** The new control's name. */
  name: string;
  kind: string;
}

/** The grouping and overrides as a spec whose controls name their old control in `from`; types come later from the layer. Pure. */
export function sectionsToSpec(name: string, sections: ConvertSection[], overrides: ConvertOverride[] = []): { ok: true; spec: { name: string; controls: RigControlInput[] } } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const byControl = new Map<string, ConvertOverride>();
  for (const o of overrides) {
    if (byControl.has(o.control)) problems.push(`overrides: "${o.control}" is given twice.`);
    byControl.set(o.control, o);
  }
  const seen = new Set<string>();
  const used = new Set<string>();
  const controls: RigControlInput[] = [];
  sections.forEach((s, si) => {
    const list: RigControlInput[] = s.controls.map((old) => {
      if (seen.has(old)) problems.push(`sections[${si}]: "${old}" is listed twice.`);
      seen.add(old);
      const o = byControl.get(old);
      if (o) used.add(old);
      const { control: _c, name: rename, ...fields } = o ?? ({} as Partial<ConvertOverride>);
      const newName = rename ?? old;
      if (!rename && !ParamNameSchema.safeParse(old).success) {
        problems.push(`"${old}" can't be a control name in a custom effect (1-31 printable ASCII characters, no double quote or backslash): give it a new name in overrides.`);
      }
      return { name: newName, from: old, ...fields };
    });
    if (s.name !== undefined) controls.push({ type: "group", name: s.name, controls: list });
    else controls.push(...list);
  });
  for (const o of overrides) if (!used.has(o.control)) problems.push(`overrides: "${o.control}" is not in any section.`);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, spec: { name, controls } };
}

export type FillResult = { ok: true; spec: { name: string; controls: RigControlInput[] }; sources: ConvertSource[]; notes: string[] } | { ok: false; problems: string[] };

/**
 * The convert spec made whole from what is on the layer: each control's type from the existing
 * Expression Control, its default from that control's current value, a slider's range wide enough
 * for its value and keys. Fields the caller gave win. Pure, for tests.
 */
export function fillConvertSpec(spec: { name: string; controls: RigControlInput[] }, inspect: Inspect): FillResult {
  const problems: string[] = [];
  const notes: string[] = [];
  const sources: ConvertSource[] = [];
  const used = new Map<string, string>();
  // A point's default is a percent of the comp's size.
  const w = inspect.comp?.width ?? 0;
  const h = inspect.comp?.height ?? 0;

  const fill = (c: RigControlInput, at: string): RigControlInput => {
    const { from, new: isNew, ...rest } = c;
    if (c.type === "group") {
      if (from !== undefined || isNew !== undefined) problems.push(`${at}: from and new don't apply to a group.`);
      return { ...rest, controls: (c.controls ?? []).map((k) => fill(k, `"${k.from ?? k.name}"`)) };
    }
    if (c.type === "label") {
      if (from !== undefined || isNew !== undefined) problems.push(`${at}: from and new don't apply to a label.`);
      return rest;
    }
    if (isNew === true) {
      if (from !== undefined) problems.push(`${at}: a new control has no from.`);
      if (!c.type) problems.push(`${at}: a new control needs a type.`);
      return rest;
    }
    const src = from ?? c.name;
    const hits = inspect.effects.filter((e) => e.name === src);
    if (hits.length === 0) {
      problems.push(`${at}: no effect named "${src}" on layer "${inspect.layer.name}".`);
      return rest;
    }
    if (hits.length > 1) {
      problems.push(`${at}: ${hits.length} effects on "${inspect.layer.name}" are named "${src}"; rename one first.`);
      return rest;
    }
    const old = hits[0];
    const type = old.kind ? KIND_TO_TYPE[old.kind] : undefined;
    if (!type) {
      problems.push(`${at}: "${src}" is not an Expression Control (${old.match_name}).`);
      return rest;
    }
    if (c.type && c.type !== type) problems.push(`${at}: "${src}" is a ${old.kind} control, so the new one is a ${type}, not a ${c.type}.`);
    if (used.has(src)) problems.push(`${at}: "${src}" is already converted by ${used.get(src)}.`);
    used.set(src, at);
    sources.push({ from: src, name: c.name, kind: old.kind as string });
    const out: RigControlInput = { ...rest, type };
    const keyed = (old.num_keys ?? 0) > 0;
    const v = old.value;
    const nums = numbersOf(v);
    switch (type) {
      case "slider": {
        const cur = nums ? nums[0] : 0;
        if (out.default === undefined) out.default = cur;
        const lo = Math.min(cur, keyed && typeof old.key_min === "number" ? old.key_min : cur);
        const hi = Math.max(cur, keyed && typeof old.key_max === "number" ? old.key_max : cur);
        const vmin = out.valid_min ?? SLIDER_DEFAULTS.valid_min;
        const vmax = out.valid_max ?? SLIDER_DEFAULTS.valid_max;
        if (lo < vmin || hi > vmax) problems.push(`${at}: "${src}" holds values from ${lo} to ${hi}, outside the valid range ${vmin} to ${vmax}.`);
        const smin = out.slider_min ?? Math.max(SLIDER_DEFAULTS.slider_min, vmin);
        const smax = out.slider_max ?? Math.min(SLIDER_DEFAULTS.slider_max, vmax);
        if (out.slider_min === undefined && lo < smin) {
          out.slider_min = Math.max(vmin, -niceCeil(-lo));
          notes.push(`${c.name}: slider_min ${out.slider_min} so the slider reaches ${lo}.`);
        }
        if (out.slider_max === undefined && hi > smax) {
          out.slider_max = Math.min(vmax, niceCeil(hi));
          notes.push(`${c.name}: slider_max ${out.slider_max} so the slider reaches ${hi}.`);
        }
        if (Math.abs(lo) > SLIDER_LIMIT || Math.abs(hi) > SLIDER_LIMIT) problems.push(`${at}: "${src}" holds values beyond +-${SLIDER_LIMIT}.`);
        break;
      }
      case "angle":
        if (out.default === undefined) out.default = nums ? nums[0] : 0;
        break;
      case "checkbox":
        if (out.default === undefined) out.default = nums ? nums[0] !== 0 : false;
        break;
      case "color":
        if (out.default === undefined && nums && nums.length >= 3) {
          const rgb = nums.slice(0, 3).map((x) => Math.min(1, Math.max(0, x)));
          if (rgb.some((x, i) => x !== nums[i])) notes.push(`${c.name}: the default colour is clamped to 0..1 (the value itself is copied as it is).`);
          out.default = rgb;
        }
        break;
      case "point":
      case "point3d":
        if (out.default === undefined && nums && nums.length >= 2 && w > 0 && h > 0) {
          const d = [round4((nums[0] / w) * 100), round4((nums[1] / h) * 100)];
          if (type === "point3d") d.push(50);
          out.default = d;
        }
        break;
      case "layer":
        if (out.default_self === undefined) out.default_self = nums !== null && nums[0] > 0 && nums[0] === inspect.layer.index;
        break;
      case "popup": {
        const items = out.items ?? old.items;
        if (!items || items.length === 0) {
          problems.push(`${at}: the items of dropdown "${src}" can't be read on this After Effects; give them in overrides (items).`);
          break;
        }
        out.items = [...items];
        const cur = nums ? Math.round(nums[0]) : 1;
        if (out.default === undefined) out.default = cur;
        const top = keyed && typeof old.key_max === "number" ? Math.max(cur, old.key_max) : cur;
        if (top > items.length) problems.push(`${at}: "${src}" is at item ${top}, but the new popup has ${items.length} items.`);
        break;
      }
    }
    return out;
  };

  const controls = spec.controls.map((c) => fill(c, `"${c.from ?? c.name}"`));
  if (sources.length === 0 && problems.length === 0) problems.push("No control names an existing Expression Control on the layer; use ae_rig_effect_build for an effect with only new controls.");
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, spec: { name: spec.name, controls }, sources, notes };
}

/**
 * The sources of a saved effect on another layer: its recorded mapping, or (for one saved from a
 * build) each control whose name an Expression Control on the layer has. Values must fit the
 * saved ranges and items, as the definition can't change. Pure.
 */
export function savedSources(saved: { effect: RigEffect; sources?: Array<{ from: string; name: string }> }, inspect: Inspect): { ok: true; sources: ConvertSource[] } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const sources: ConvertSource[] = [];
  const flat: RigValueControl[] = [];
  const walk = (list: RigEffect["controls"]) => {
    for (const c of list) {
      if (c.type === "group") walk(c.controls);
      else if (c.type !== "label") flat.push(c);
    }
  };
  walk(saved.effect.controls);
  const mapping = saved.sources ?? flat.filter((c) => inspect.effects.some((e) => e.name === c.name && e.kind)).map((c) => ({ from: c.name, name: c.name }));
  for (const m of mapping) {
    const c = flat.find((x) => x.name === m.name);
    if (!c) {
      problems.push(`The saved effect has no control "${m.name}".`);
      continue;
    }
    const hits = inspect.effects.filter((e) => e.name === m.from);
    if (hits.length !== 1) {
      problems.push(hits.length === 0 ? `No control named "${m.from}" on layer "${inspect.layer.name}" (the saved effect takes it into "${m.name}").` : `${hits.length} effects on "${inspect.layer.name}" are named "${m.from}"; rename one first.`);
      continue;
    }
    const old = hits[0];
    const type = old.kind ? KIND_TO_TYPE[old.kind] : undefined;
    if (type !== c.type) {
      problems.push(`"${m.from}" is ${old.kind ? `a ${old.kind} control` : `not an Expression Control (${old.match_name})`}, but the saved control "${m.name}" is a ${c.type}.`);
      continue;
    }
    const nums = numbersOf(old.value);
    if (c.type === "slider") {
      const lo = Math.min(nums ? nums[0] : 0, (old.num_keys ?? 0) > 0 && typeof old.key_min === "number" ? old.key_min : Infinity);
      const hi = Math.max(nums ? nums[0] : 0, (old.num_keys ?? 0) > 0 && typeof old.key_max === "number" ? old.key_max : -Infinity);
      if (lo < c.valid_min || hi > c.valid_max) problems.push(`"${m.from}" holds values from ${lo} to ${hi}, outside the saved valid range ${c.valid_min} to ${c.valid_max}.`);
    }
    if (c.type === "popup") {
      const top = Math.max(nums ? Math.round(nums[0]) : 1, (old.num_keys ?? 0) > 0 && typeof old.key_max === "number" ? old.key_max : 0);
      if (top > c.items.length) problems.push(`"${m.from}" is at item ${top}, but the saved popup "${m.name}" has ${c.items.length} items.`);
    }
    sources.push({ from: m.from, name: m.name, kind: old.kind as string });
  }
  if (sources.length === 0 && problems.length === 0) problems.push(`No control of the saved effect "${saved.effect.name}" matches an Expression Control on layer "${inspect.layer.name}"; apply it with ae_rig_effect_build { saved } instead.`);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, sources };
}

interface ConvertWritten {
  layer?: { id: number; index: number; name: string };
  effect?: { index: number; name: string; match_name: string };
  params_found?: number;
  param_mismatches?: Array<{ index: number; match_name: string; problem: string }>;
  layers_added?: number;
  /** AE put the effect somewhere other than last, and the host moved it there. */
  moved_last?: boolean;
  selection_restored?: boolean;
  converted?: Array<{ from: string; to: string; index: number; match_name: string; kind: string; keys_copied?: number; keys_dropped?: number; attrs_failed?: number; expression_set?: string; expression_enabled?: boolean }>;
  removed?: string[];
  references_rewritten?: number;
  expressions_rewritten?: number;
  keys_copied?: number;
  touched?: Array<{ comp_id: number; comp_name?: string; layer_id: number; layer_name?: string; path: string[]; index_path?: number[]; error_before?: string | null }>;
  touched_truncated?: boolean;
  rewrite_failures?: Array<{ comp_id?: number; layer_id?: number; path?: string; reason?: string }>;
  unresolved?: Array<Record<string, unknown>>;
  unresolved_truncated?: boolean;
  index_refs?: Array<Record<string, unknown>>;
  warnings?: string[];
  scan_truncated?: boolean;
  [k: string]: unknown;
}

const sameText = (a: string, b: string) => a.replace(/\r\n?|\n/g, "\n") === b.replace(/\r\n?|\n/g, "\n");

/** The expressions that error now and did not before the rewrite, and the moved expressions that error. */
export function expressionErrors(written: ConvertWritten, after: EffectState | null, sources: ConvertSource[]): Array<{ where: string; error: string }> {
  const out: Array<{ where: string; error: string }> = [];
  if (!after) return out;
  const sent = written.touched ?? [];
  (after.touched ?? []).forEach((t, i) => {
    const w = sent[i];
    const err = t.error ?? t.thrown ?? null;
    if (err && !(w && w.error_before)) out.push({ where: `${w?.layer_name ?? `layer ${t.layer_id}`} > ${t.path.join(" > ")}`, error: err });
  });
  const names = new Set(sources.map((s) => s.name));
  for (const p of after.effect?.params ?? []) {
    if (p.found && p.error && p.name && names.has(p.name)) out.push({ where: `${after.effect?.name ?? "effect"} > ${p.name}`, error: p.error });
  }
  return out;
}

/** The read-back of a convert: the effect, each carried value, keys and expression, the old controls gone, no new expression errors. */
export function convertMismatches(
  effect: RigEffect,
  matchName: string,
  params: HostParam[],
  sources: ConvertSource[],
  beforeRaw: unknown,
  afterRaw: unknown,
  written: ConvertWritten
): ReceiptMismatch[] {
  const m: ReceiptMismatch[] = [];
  const after = asObj<EffectState>(afterRaw);
  const before = asObj<Inspect>(beforeRaw);
  if (!after) return m;
  const fromOf = new Map(sources.map((s) => [s.name, s] as const));
  const byMatch = controlsByMatch(effect, params);
  const values = new Map<string, number[] | null>();
  for (const p of params) {
    const src = fromOf.get(p.name);
    if (!src) {
      values.set(p.match_name, expectedParamValue(byMatch.get(p.match_name)!, frameOf(after)));
      continue;
    }
    const old = before?.effects.find((e) => e.name === src.from);
    values.set(p.match_name, old ? numbersOf(old.value) : null);
  }
  effectMismatches(m, effect, matchName, params, after, values, before?.comp?.num_layers);
  const got = new Map((after.effect?.params ?? []).map((p) => [p.match_name, p] as const));
  for (const p of params) {
    const src = fromOf.get(p.name);
    const now = got.get(p.match_name);
    if (!src || !now?.found) continue;
    const old = before?.effects.find((e) => e.name === src.from);
    if (!old) continue;
    const label = `params.${p.name}`;
    expectThat(m, (now.num_keys ?? 0) === (old.num_keys ?? 0), `${label}.num_keys`, old.num_keys ?? 0, now.num_keys, `"${src.from}" had ${old.num_keys ?? 0} keyframes; the new parameter has ${now.num_keys ?? 0}`);
    const wrote = written.converted?.find((c) => c.match_name === p.match_name);
    const hadExpr = (old.expression ?? "") !== "";
    if (hadExpr) {
      const want = wrote?.expression_set ?? "";
      expectThat(m, typeof now.expression === "string" && now.expression !== "" && (!want || sameText(now.expression, want)), `${label}.expression`, want || "(an expression)", now.expression, `The expression of "${src.from}" did not arrive on the new parameter`);
      expectThat(m, now.expression_enabled === (old.expression_enabled !== false), `${label}.expression_enabled`, old.expression_enabled !== false, now.expression_enabled, "The expression's on/off state differs from the old control's");
    } else {
      expectThat(m, (now.expression ?? "") === "", `${label}.expression`, "", now.expression, "The new parameter has an expression the old control did not");
    }
  }
  const left = new Set((after.layer_effects ?? []).map((e) => e.name));
  for (const s of sources) {
    if (left.has(s.from) && s.from !== effect.name) m.push({ path: `removed.${s.from}`, expected: "gone", actual: s.from, message: `The old control "${s.from}" is still on the layer` });
  }
  (after.stale_refs ?? []).forEach((st, i) => {
    if (st.count > 0) {
      m.push({
        path: `stale_refs[${i}]`,
        expected: 0,
        actual: st.count,
        message: `${st.layer_name ?? "?"} > ${st.path ?? "?"} still names an old control (${st.count}); it was left as written and needs a fix by hand`,
      });
    }
  });
  (after.touched ?? []).forEach((t, i) => {
    if (t.found === false) m.push({ path: `touched[${i}]`, expected: "the property", actual: undefined, message: `A rewritten expression's property is gone in the read-back (${t.path.join(" > ")})` });
  });
  for (const e of expressionErrors(written, after, sources)) {
    m.push({ path: `expression_error.${e.where}`, expected: null, actual: e.error, message: `AE reports an expression error after the convert: ${e.error}` });
  }
  return m;
}

/** Expression Controls on the layer that the convert leaves loose. */
const leftLoose = (inspect: Inspect, sources: ConvertSource[]) => {
  const moved = new Set(sources.map((s) => s.from));
  return inspect.effects.filter((e) => e.kind && !moved.has(e.name)).map((e) => e.name);
};

/** The index references that need a look: certain, not converted, and moving or pointing at nothing. */
const indexRefsToCheck = (refs: Array<Record<string, unknown>> | undefined) =>
  (refs ?? []).filter((r) => r.certain === true && r.converted !== true && (r.shifts === true || r.exists === false));

const shortUnresolved = (u: Record<string, unknown>) => ({ layer: u.layer_name, path: u.path, line: u.line, name: u.name, reason: u.reason });
const shortIndexRef = (r: Record<string, unknown>) => ({ layer: r.layer_name, path: r.path, line: r.line, index: r.old_index ?? r.index, new_index: r.new_index, exists: r.exists });

interface PlanResult {
  ok?: boolean;
  refusals?: Array<{ code: string; message: string }>;
  sources?: unknown[];
  references?: unknown[];
  references_count?: number;
  references_truncated?: boolean;
  unresolved?: Array<Record<string, unknown>>;
  unresolved_truncated?: boolean;
  index_refs?: Array<Record<string, unknown>>;
  warnings?: string[];
  scan_truncated?: boolean;
  scan?: unknown;
  [k: string]: unknown;
}

async function convert(args: ConvertArgs, ctx: ToolContext) {
  const detail = args.detail === true;
  const tool = "ae_rig_effect_convert";
  const save = args.dry_run === true ? null : checkSave(args, ctx);
  if (save && "problem" in save) return badArgs(save.problem);
  const saved = loadSaved(args, ctx);
  if (saved && "error" in saved) return { ok: false, error: "not_found", message: saved.error };

  // A first read outside the write, to make the spec whole; the host checks the plan again before it writes.
  const inspectRes = await ctx.bridge.callHost<Inspect>("rigEffectInspect", { comp_id: args.comp_id, layer: args.layer }, { label: `${tool} (inspect)`, mutates: false, toolName: tool });
  const inspect = inspectRes.result;

  let effect: RigEffect;
  let matchName: string;
  let sources: ConvertSource[];
  let notes: string[] = [];
  if (saved) {
    const ss = savedSources(saved.file, inspect);
    if (!ss.ok) return badArgs(`The saved effect "${saved.name}" doesn't fit this layer: ${ss.problems.slice(0, LIST_CAP).join(" ")}`, ss.problems);
    effect = saved.file.effect;
    matchName = saved.file.match_name;
    sources = ss.sources;
  } else {
    const grouped = sectionsToSpec(args.name!, args.sections!, args.overrides);
    if (!grouped.ok) return badArgs(`The grouping has ${grouped.problems.length} problem(s): ${grouped.problems.slice(0, LIST_CAP).join(" ")}`, grouped.problems);
    const filled = fillConvertSpec(grouped.spec, inspect);
    if (!filled.ok) return badArgs(`The convert has ${filled.problems.length} problem(s): ${filled.problems.slice(0, LIST_CAP).join(" ")}`, filled.problems);
    const norm = normaliseRigEffect(filled.spec);
    if (!norm.ok) return badArgs(`The effect has ${norm.problems.length} problem(s): ${norm.problems.slice(0, LIST_CAP).join(" ")}`, norm.problems);
    effect = norm.effect;
    matchName = newPseudoMatchName();
    sources = filled.sources;
    notes = filled.notes;
  }
  const params = hostParams(effect, matchName);
  const byName = new Map(params.map((p) => [p.name, p] as const));
  const hostSources = sources.map((s) => ({ from: s.from, param: byName.get(s.name)! }));
  const scope = args.scope ?? "project";
  const hostArgs = { comp_id: args.comp_id, layer: { id: inspect.layer.id }, effect: { name: effect.name, match_name: matchName }, params, sources: hostSources, scope };
  const loose = leftLoose(inspect, sources);

  if (args.dry_run === true) {
    const res = await ctx.bridge.callHost<PlanResult>("rigEffectConvertPlan", { ...hostArgs, expect: args.expect }, { label: `${tool} (dry run)`, mutates: false, toolName: tool, timeoutMs: SLOW_TIMEOUT_MS });
    const plan = res.result ?? {};
    const out: Record<string, unknown> = {
      dry_run: true,
      ok: plan.ok !== false,
      effect: effect.name,
      controls: sources.length,
      sections: sectionsOf(effect),
      expressions_to_rewrite: plan.references_count ?? 0,
      read_with: readWith(effect.name, firstInLayout(effect.controls)),
    };
    if (saved) out.from_saved = fromSaved(saved);
    putList(out, "refusals", (plan.refusals ?? []).map((r) => r.message), detail);
    putList(out, "unresolved", detail ? plan.unresolved : (plan.unresolved ?? []).map(shortUnresolved), detail);
    putList(out, "index_refs", detail ? plan.index_refs : indexRefsToCheck(plan.index_refs).map(shortIndexRef), detail);
    putList(out, "left_loose", loose, detail);
    putList(out, "warnings", plan.warnings, detail);
    putList(out, "notes", notes, detail);
    if (plan.scan_truncated) out.scan_truncated = true;
    if (detail) {
      out.spec = effect;
      out.plan = plan;
    }
    return out;
  }

  let ffxPath: string;
  let stored: Stored | null = null;
  if (saved) {
    ffxPath = saved.ffx_path;
  } else {
    let ffx: Buffer;
    try {
      ffx = encodeRigEffectFfx(effect, matchName);
    } catch (err) {
      return { ok: false, error: "unsupported", message: `The effect can't be written: ${err instanceof Error ? err.message : String(err)}` };
    }
    stored = storeEffect(ctx, effect, matchName, ffx, tool);
    ffxPath = stored.ffx;
  }
  let result: Record<string, unknown>;
  try {
    result = await runGuardedWrite<ConvertWritten>(ctx, {
      toolName: tool,
      label: `${tool}("${effect.name}", ${sources.length} controls)`,
      expect: args.expect,
      compId: args.comp_id,
      read: (phase, w) => {
        if (phase === "before") return { host: "rigEffectInspect", args: { comp_id: args.comp_id, layer: { id: inspect.layer.id } } };
        return {
          ...stateRead({
            comp_id: args.comp_id,
            layer: { id: inspect.layer.id },
            effect: { match_name: matchName },
            params,
            touched: (w?.touched ?? []).map((t) => ({ comp_id: t.comp_id, layer_id: t.layer_id, path: t.path, ...(t.index_path ? { index_path: t.index_path } : {}) })),
            scan_names: sources.map((s) => s.from),
            scope,
          }),
          timeoutMs: SLOW_TIMEOUT_MS,
        };
      },
      write: { host: "rigEffectConvert", args: { ...hostArgs, ffx_path: hostPath(ffxPath), label: `Convert controls to ${effect.name}` }, timeoutMs: SLOW_TIMEOUT_MS },
      check: (before, after, w) => convertMismatches(effect, matchName, params, sources, before, after, w),
      present: (_before, afterRaw, w) => {
        const after = asObj<EffectState>(afterRaw);
        const conv = w.converted ?? [];
        const out: Record<string, unknown> = {
          effect: { index: w.effect?.index, name: effect.name, match_name: matchName },
          layer: w.layer,
          converted: conv.length,
          keys_copied: w.keys_copied ?? 0,
          expressions_moved: conv.filter((c) => c.expression_set).length,
          expressions_rewritten: w.expressions_rewritten ?? w.references_rewritten ?? 0,
          removed: (w.removed ?? []).length,
          sections: sectionsOf(effect),
          read_with: readWith(effect.name, firstInLayout(effect.controls)),
          ffx_path: ffxPath,
          selection_restored: w.selection_restored,
        };
        if (w.moved_last) out.moved_last = true;
        if (saved) out.from_saved = fromSaved(saved);
        const failures: unknown[] = [
          ...(w.rewrite_failures ?? []).map((f) => ({ path: f.path, reason: f.reason })),
          ...conv.filter((c) => (c.keys_dropped ?? 0) > 0).map((c) => ({ control: c.from, reason: `${c.keys_dropped} keys dropped (the new control can't be keyframed)` })),
          ...conv.filter((c) => (c.attrs_failed ?? 0) > 0).map((c) => ({ control: c.from, reason: `AE refused ${c.attrs_failed} key setting(s) (ease, tangents or roving)` })),
          ...(w.param_mismatches ?? []).map((p) => ({ control: p.match_name, reason: p.problem })),
        ];
        putList(out, "failures", failures, detail);
        putList(out, "expression_errors", expressionErrors(w, after, sources), detail);
        putList(out, "still_naming_old_controls", (after?.stale_refs ?? []).map((s) => ({ layer: s.layer_name, path: s.path, count: s.count })), detail);
        putList(out, "unresolved", detail ? w.unresolved : (w.unresolved ?? []).map(shortUnresolved), detail);
        putList(out, "index_refs", detail ? w.index_refs : indexRefsToCheck(w.index_refs).map(shortIndexRef), detail);
        putList(out, "left_loose", loose, detail);
        putList(out, "warnings", w.warnings, detail);
        putList(out, "notes", notes, detail);
        if (w.scan_truncated || after?.scan_truncated) out.scan_truncated = true;
        if (detail) {
          out.converted_list = conv;
          out.touched = w.touched;
          out.controls_list = usage(effect, params);
        }
        return out;
      },
    });
  } catch (err) {
    if (neverSent(err)) unstore(stored);
    throw err;
  }
  const savedTo = doSave(
    save as SaveTarget | null,
    ffxPath,
    effect,
    matchName,
    tool,
    sources.map((s) => ({ from: s.from, name: s.name }))
  );
  return trimReceipt({ ...result, ...(savedTo ? { saved: savedTo } : {}) }, detail, inspectCounts, stateCounts);
}

// ---------- ae_rig_effect_read ----------

export const AeRigEffectReadSchema = z
  .object({
    comp_id: z.number().int().optional().describe("With layer and effect_name or effect_index: an effect applied in After Effects."),
    layer: LayerSelectorSchema.optional(),
    effect_name: z.string().min(1).optional().describe("The applied effect's name on the layer."),
    effect_index: z.number().int().positive().optional().describe("Or its 1-based index on the layer."),
    ffx_path: z.string().min(1).optional().describe("Decode this .ffx file (absolute path) without After Effects."),
    saved: SaveNameSchema.optional().describe("A saved effect by name."),
    list_saved: z.boolean().optional().describe("List the saved effects."),
    detail: DetailSchema,
  })
  .refine((a) => [a.ffx_path !== undefined, a.comp_id !== undefined, a.saved !== undefined, a.list_saved === true].filter(Boolean).length === 1, {
    message: "Give one of: comp_id (with layer and effect_name or effect_index), ffx_path, saved, list_saved.",
  })
  .refine((a) => a.comp_id === undefined || (a.layer !== undefined && (a.effect_name !== undefined) !== (a.effect_index !== undefined)), {
    message: "Reading from After Effects needs layer and one of effect_name or effect_index.",
  });

type ReadArgs = z.infer<typeof AeRigEffectReadSchema>;

function readFfxFile(p: string, detail: boolean) {
  if (!path.isAbsolute(p) || !/\.ffx$/i.test(p)) return { ok: false, error: "bad_args", message: `Not an absolute .ffx path: ${p}` };
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    return { ok: false, error: "not_found", message: `No file at ${p}` };
  }
  if (!st.isFile() || st.size > FFX_READ_MAX) return { ok: false, error: "bad_args", message: `Not a preset file of at most ${FFX_READ_MAX} bytes: ${p}` };
  let decoded: ReturnType<typeof decodeFfx>;
  try {
    decoded = decodeFfx(fs.readFileSync(p));
  } catch (err) {
    return { ok: false, error: "bad_args", message: `${p} can't be read as a preset: ${err instanceof Error ? err.message : String(err)}` };
  }
  const out: Record<string, unknown> = {
    ffx_path: p,
    effects: decoded.effects.map((e) => {
      const one: Record<string, unknown> = {
        match_name: e.match_name,
        name: e.instance_name || e.display_name,
        pseudo: e.pseudo,
        controls: e.spec ? countValueControls(e.spec) : e.params.length,
        ...(e.spec ? { sections: sectionsOf(e.spec, detail) } : {}),
      };
      putList(one, "spec_problems", e.spec_problems, detail);
      if (detail) {
        one.display_name = e.display_name;
        if (e.spec) one.spec = e.spec;
        one.params = e.params;
      }
      return one;
    }),
  };
  putList(out, "warnings", decoded.warnings, detail);
  return out;
}

async function projectPathOf(ctx: ToolContext, tool: string): Promise<{ path: string | undefined; note?: string }> {
  try {
    const res = await ctx.bridge.callHost<{ project_path?: string }>("status", {}, { label: `${tool} (project path)`, mutates: false, toolName: tool });
    return { path: res.result?.project_path };
  } catch (err) {
    return { path: undefined, note: `After Effects did not answer (${err instanceof Error ? err.message : String(err)}), so only the global saved effects are listed.` };
  }
}

interface ReadResult {
  comp?: unknown;
  layer?: unknown;
  effect?: { index?: number; name?: string; match_name?: string; kind?: string | null };
  params?: ReadParam[];
  params_truncated?: boolean;
}

async function read(args: ReadArgs, ctx: ToolContext) {
  const detail = args.detail === true;
  const tool = "ae_rig_effect_read";
  if (args.ffx_path !== undefined) return readFfxFile(args.ffx_path, detail);
  if (args.list_saved === true || args.saved !== undefined) {
    const pp = await projectPathOf(ctx, tool);
    if (args.list_saved === true) {
      const all = listSaved(pp.path, dataDirOf(ctx), detail ? 500 : 50);
      return { saved: all.saved, ...(all.total > all.saved.length ? { saved_total: all.total } : {}), ...(pp.note ? { note: pp.note } : {}) };
    }
    const hit = findSaved(pp.path, dataDirOf(ctx), args.saved!);
    if ("error" in hit) return { ok: false, error: "not_found", message: hit.error };
    const out: Record<string, unknown> = {
      saved: {
        name: hit.name,
        scope: hit.scope,
        ffx_path: hit.ffx_path,
        match_name: hit.file.match_name,
        created: hit.file.created,
        converted: !!hit.file.sources,
        ...(hit.old_folder ? { old_folder: true } : {}),
      },
      effect: hit.file.effect.name,
      controls: countValueControls(hit.file.effect),
      sections: sectionsOf(hit.file.effect, detail),
      read_with: readWith(hit.file.effect.name, firstInLayout(hit.file.effect.controls)),
    };
    if (detail) {
      out.spec = hit.file.effect;
      if (hit.file.sources) out.sources = hit.file.sources;
    }
    return out;
  }
  const res = await ctx.bridge.callHost<ReadResult>(
    "rigEffectRead",
    { comp_id: args.comp_id, layer: args.layer, effect: args.effect_name !== undefined ? { name: args.effect_name } : { index: args.effect_index } },
    { label: `${tool}(${args.effect_name ?? `#${args.effect_index}`})`, mutates: false, toolName: tool }
  );
  const r = res.result ?? {};
  const fx = r.effect;
  const params = r.params ?? [];
  const stored = fx?.match_name ? storedSpec(ctx, fx.match_name) : null;
  // The layout: the spec it was built from when this server built it, else AE's parameter list.
  const layout = layoutOfParams(params);
  const shape: { controls: readonly LayoutItem[] } = stored ? stored.effect : layout;
  const out: Record<string, unknown> = {
    effect: fx,
    layer: r.layer,
    controls: stored ? countValueControls(stored.effect) : layout.count,
    sections: sectionsOf(shape, detail),
    ...(fx?.name ? { read_with: readWith(fx.name, firstInLayout(shape.controls)) } : {}),
    built_here: !!stored,
  };
  if (!stored && layout.unbalanced) out.layout_note = "The groups in this effect's parameter list don't open and close in pairs; the sections are a best guess.";
  putList(
    out,
    "expression_errors",
    params.filter((p) => !p.group && !p.no_value && p.error).map((p) => ({ control: p.name, error: p.error })),
    detail
  );
  if (r.params_truncated) out.params_truncated = true;
  if (detail) {
    out.params = params;
    if (stored) {
      out.stored_spec = stored.effect;
      out.stored_ffx_path = stored.ffx_path;
      out.stored_at = stored.created;
    }
  }
  return out;
}

// ---------- the tools ----------

const SKILL = "Guidance (control types, layout, names, ranges): the ae-rig-effects skill.";

export const rigEffectTools: ToolDefinition<any>[] = [
  {
    name: "ae_rig_effect_build",
    description:
      "Build a custom effect (pseudo effect: one effect, controls in folding groups, real slider ranges) from a spec and add it to a layer, or re-apply a saved one by name. " +
      "The server writes an .ffx preset and applies it in one undo group; the read-back checks every control. save_as keeps it for reuse. " +
      SKILL +
      " " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeRigEffectBuildSchema,
    handler: (args: BuildArgs, ctx: ToolContext) => build(args, ctx),
  },
  {
    name: "ae_rig_effect_convert",
    description:
      "Turn a layer's loose Expression Controls into one custom effect from a grouping of their names (sections), or a saved effect. " +
      "Types, values, keyframes and expressions are read from the controls; every expression that read them is rewritten to the new effect and the old controls removed, in one undo group. Run dry_run first. " +
      SKILL +
      " " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeRigEffectConvertSchema,
    handler: (args: ConvertArgs, ctx: ToolContext) => convert(args, ctx),
  },
  {
    name: "ae_rig_effect_read",
    description: "Read a custom effect: one applied to a layer, an .ffx file, or a saved effect; or list the saved effects. Changes nothing.",
    schema: AeRigEffectReadSchema,
    handler: (args: ReadArgs, ctx: ToolContext) => read(args, ctx),
  },
];
