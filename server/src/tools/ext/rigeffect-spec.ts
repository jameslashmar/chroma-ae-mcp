/**
 * server/src/tools/ext/rigeffect-spec.ts
 *
 * The JSON spec of a custom effect (an After Effects "pseudo effect"): one effect with many
 * organised controls. The tools in rigeffect.ts take it, the .ffx codec in rigeffect-ffx.ts
 * writes and reads it, and the host (panel/host/ext/rigeffect.jsx) is told where each control
 * landed by the plan made here.
 *
 * Vocabulary: AE's own PresetEffects.xml (Slider valid_min/valid_max/slider_min/slider_max,
 * precision, DISPLAY_PERCENT, DISPLAY_PIXEL, CANNOT_TIME_VARY, INVISIBLE; Popup items 'A|B|(-|C'
 * with a 1-based default; Layer default_self; Point defaults relative to the comp's size, as AE 26.3
 * reads them back, whatever the layer's size).
 * A group takes two parameters (its start and its end), and a label is a group with nothing in
 * it, so it takes two as well. Parameter 0 is the effect's hidden input layer.
 *
 * Pure: no AE, no file system.
 */

import { randomBytes } from "node:crypto";
import { z } from "zod";

// ---------- limits ----------

/** AE keeps a parameter's name in a 32-byte field (pard), NUL included. */
export const PARAM_NAME_MAX = 31;
export const EFFECT_NAME_MAX = 63;
/** Parameters in one effect, group starts and ends included (the hidden layer parameter 0 is not counted). */
export const MAX_PARAMS = 300;
export const MAX_GROUP_DEPTH = 8;
/** The popup's items joined with '|'. */
export const POPUP_TEXT_MAX = 254;
export const POPUP_ITEMS_MAX = 100;
/** AE's Slider Control takes -1,000,000 to 1,000,000; a pseudo slider is held to the same. */
export const SLIDER_LIMIT = 1_000_000;
/** Angles and point defaults are stored as 16.16 fixed point (rigeffect-ffx.ts FIXED_LIMIT). */
export const ANGLE_LIMIT = 32767;
export const PRECISION_MAX = 6;
/** A Point's default, in percent of the comp's width and height (16.16 fixed point). */
export const POINT_PERCENT_LIMIT = 32767;

export const RIG_EFFECT_TYPES = ["slider", "angle", "checkbox", "color", "point", "point3d", "popup", "layer", "group", "label"] as const;
export type RigEffectType = (typeof RIG_EFFECT_TYPES)[number];
export const VALUE_TYPES: ReadonlySet<RigEffectType> = new Set(["slider", "angle", "checkbox", "color", "point", "point3d", "popup", "layer"]);
/** The types a build spec takes: no sample shows how AE stores a 3D point in a pseudo effect, so the encoder can't write one yet. */
export const BUILD_TYPES = ["slider", "angle", "checkbox", "color", "point", "popup", "layer", "group", "label"] as const;
/** Fields of the normalised spec the encoder can't write yet (no sample shows how AE stores them); a spec that sets them is refused. */
export const NOT_YET: ReadonlySet<string> = new Set(["invisible", "collapsed", "dim"]);

// ---------- names ----------

/** Printable ASCII without the double quote and the backslash: expressions name controls in double quotes, and pard holds 31 bytes. */
const PARAM_NAME_RE = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/;
/** No quote, backslash or control character: expressions name the effect in double quotes. Any other Unicode is fine (the effect name is stored as UTF-8). */
const EFFECT_NAME_RE = /^[^"\\\u0000-\u001f\u007f]+$/;

export const ParamNameSchema = z
  .string()
  .min(1)
  .max(PARAM_NAME_MAX)
  .regex(PARAM_NAME_RE, "A control name is printable ASCII without a double quote or backslash (AE stores 31 bytes; expressions quote it).")
  .refine((s) => s.trim() === s, "A control name can't start or end with a space.");

export const EffectNameSchema = z
  .string()
  .min(1)
  .max(EFFECT_NAME_MAX)
  .regex(EFFECT_NAME_RE, "An effect name can't hold a double quote, a backslash or a control character (expressions quote it).")
  .refine((s) => s.trim() === s, "An effect name can't start or end with a space.");

// ---------- the spec as the tools take it ----------

/**
 * One control. The fields that apply depend on `type`; the others must be left out. A group holds
 * its own `controls`. Inside the server, convert fills `type` in from the existing control and
 * marks where each control comes from with `from` (or `new` for one with nothing behind it); the
 * build schema takes neither.
 */
export interface RigControlInput {
  type?: RigEffectType;
  name: string;
  default?: number | boolean | number[] | string;
  valid_min?: number;
  valid_max?: number;
  slider_min?: number;
  slider_max?: number;
  precision?: number;
  percent?: boolean;
  pixel?: boolean;
  items?: string[];
  default_self?: boolean;
  label?: string;
  dim?: boolean;
  collapsed?: boolean;
  keyframes?: boolean;
  hold?: boolean;
  invisible?: boolean;
  controls?: RigControlInput[];
  from?: string;
  new?: boolean;
}

/** A group's children: the same shape, one level down (the JSON schema shows them untyped, with this description). */
const ChildControlsSchema: z.ZodType<RigControlInput[]> = z.lazy(() => z.array(RigControlSchema));

/** A real object at the top level, so a client's JSON schema lists every field. */
export const RigControlSchema: z.ZodType<RigControlInput> = z
  .object({
    type: z.enum(BUILD_TYPES).describe("The control's kind; group folds its `controls`, label is a line of text."),
    name: ParamNameSchema.describe("Unique in the effect: 1-31 printable ASCII characters, no double quote or backslash."),
    default: z
      .union([z.number(), z.boolean(), z.array(z.number()).min(2).max(3), z.string()])
      .optional()
      .describe("Starting value: number, true/false, [r,g,b] 0..1 or '#RRGGBB', point [x,y(,z)] in % of the comp, popup item 1-based."),
    valid_min: z.number().finite().optional().describe("slider: lowest accepted value (default -1000000)."),
    valid_max: z.number().finite().optional().describe("slider: highest accepted value (default 1000000)."),
    slider_min: z.number().finite().optional().describe("slider: left end of the slider (default 0)."),
    slider_max: z.number().finite().optional().describe("slider: right end of the slider (default 100)."),
    precision: z.number().int().min(0).max(PRECISION_MAX).optional().describe("slider: decimal places (default 2)."),
    percent: z.boolean().optional().describe("slider: show a % (not with pixel)."),
    pixel: z.boolean().optional().describe("slider: a pixel value (not with percent)."),
    items: z.array(z.string().min(1)).min(1).max(POPUP_ITEMS_MAX).optional().describe("popup: the items; '(-' is a separator."),
    default_self: z.boolean().optional().describe("layer: start on its own layer (default None)."),
    label: z.string().optional().describe("checkbox: text beside the box."),
    keyframes: z.boolean().optional().describe("false: no stopwatch."),
    hold: z.boolean().optional().describe("Hold keyframes only."),
    controls: ChildControlsSchema.optional().describe("group: its controls, same fields."),
  })
  .strict() as unknown as z.ZodType<RigControlInput>;

export const RigEffectSpecSchema = z
  .object({
    name: EffectNameSchema.describe("The effect's name. Expressions read a control by both names: effect(\"Hex Rig\")(\"Size\")."),
    controls: z.array(RigControlSchema).min(1).describe("The controls in order."),
  })
  .strict();

export type RigEffectSpecInput = z.infer<typeof RigEffectSpecSchema>;

// ---------- the normalised spec ----------

interface Flags {
  keyframes: boolean;
  hold: boolean;
}

export type RigControl =
  | ({ type: "slider"; name: string; default: number; valid_min: number; valid_max: number; slider_min: number; slider_max: number; precision: number; percent: boolean; pixel: boolean; invisible: boolean } & Flags)
  | ({ type: "angle"; name: string; default: number } & Flags)
  | { type: "checkbox"; name: string; default: boolean; label: string; keyframes: boolean }
  | ({ type: "color"; name: string; default: [number, number, number] } & Flags)
  | ({ type: "point"; name: string; default: [number, number]; invisible: boolean } & Flags)
  | ({ type: "point3d"; name: string; default: [number, number, number]; invisible: boolean } & Flags)
  | ({ type: "popup"; name: string; items: string[]; default: number } & Flags)
  | { type: "layer"; name: string; default_self: boolean }
  | { type: "group"; name: string; controls: RigControl[]; collapsed: boolean; invisible: boolean }
  | { type: "label"; name: string; dim: boolean };

export type RigValueControl = Exclude<RigControl, { type: "group" } | { type: "label" }>;

export interface RigEffect {
  name: string;
  controls: RigControl[];
}

export const SLIDER_DEFAULTS = { valid_min: -SLIDER_LIMIT, valid_max: SLIDER_LIMIT, slider_min: 0, slider_max: 100, precision: 2 } as const;

const ALLOWED: Record<RigEffectType, ReadonlySet<string>> = {
  slider: new Set(["default", "valid_min", "valid_max", "slider_min", "slider_max", "precision", "percent", "pixel", "keyframes", "hold"]),
  angle: new Set(["default", "keyframes", "hold"]),
  checkbox: new Set(["default", "label", "keyframes"]),
  color: new Set(["default", "keyframes", "hold"]),
  point: new Set(["default", "keyframes", "hold"]),
  point3d: new Set(["default", "keyframes", "hold"]),
  popup: new Set(["default", "items", "keyframes", "hold"]),
  layer: new Set(["default_self"]),
  group: new Set(["controls"]),
  label: new Set([]),
};

/** Fields that never name a per-type option. */
const ALWAYS = new Set(["type", "name", "from", "new"]);

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** A float32 holds this value without turning it into another number a user would notice. */
const fitsFloat = (v: number) => Math.abs(v) <= SLIDER_LIMIT;

/** '#RRGGBB' or [r, g, b] in 0..1, as [r, g, b] in 0..1; null when it is neither. */
export function parseColor(v: unknown): [number, number, number] | null {
  if (typeof v === "string") {
    const m = /^#?([0-9a-fA-F]{6})$/.exec(v);
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  if (Array.isArray(v) && v.length === 3 && v.every((x) => finite(x) && x >= 0 && x <= 1)) return [v[0], v[1], v[2]];
  return null;
}

export type NormaliseResult = { ok: true; effect: RigEffect } | { ok: false; problems: string[] };

/**
 * Checks a spec and fills in every default. `mode: "build"` needs `type` everywhere and refuses
 * the convert-only fields; the convert tool fills types in first and then calls this in build mode.
 */
export function normaliseRigEffect(spec: { name: string; controls: RigControlInput[] }, opts: { allowConvertFields?: boolean } = {}): NormaliseResult {
  const problems: string[] = [];
  const names = new Map<string, string>();
  let params = 0;

  const walk = (list: RigControlInput[], depth: number, where: string): RigControl[] => {
    const out: RigControl[] = [];
    list.forEach((c, i) => {
      const at = `${where}[${i}] "${c.name}"`;
      const one = control(c, depth, at);
      if (one) out.push(one);
    });
    return out;
  };

  const control = (c: RigControlInput, depth: number, at: string): RigControl | null => {
    const lower = c.name;
    if (names.has(lower)) problems.push(`${at}: the name is used twice (also at ${names.get(lower)}); expressions find controls by name.`);
    else names.set(lower, at);
    if (!opts.allowConvertFields && (c.from !== undefined || c.new !== undefined)) problems.push(`${at}: from and new apply to convert only.`);
    const t = c.type;
    if (!t) {
      problems.push(`${at}: type is missing.`);
      return null;
    }
    if (t === "point3d") problems.push(`${at}: 3D point controls can't go into a custom effect yet (how AE stores one is not established); leave it out.`);
    for (const [k, v] of Object.entries(c)) {
      if (v === undefined || ALWAYS.has(k)) continue;
      if (NOT_YET.has(k)) {
        if (v !== false) problems.push(`${at}: ${k} is not supported yet (how AE stores it is not established).`);
        continue;
      }
      if (!ALLOWED[t].has(k)) problems.push(`${at}: ${k} does not apply to a ${t}.`);
    }
    const keyframes = c.keyframes !== false;
    const hold = c.hold === true;
    if (hold && !keyframes) problems.push(`${at}: hold needs keyframes (keyframes is false).`);
    params += t === "group" || t === "label" ? 2 : 1;
    switch (t) {
      case "slider": {
        const d = { ...SLIDER_DEFAULTS };
        const vmin = c.valid_min ?? d.valid_min;
        const vmax = c.valid_max ?? d.valid_max;
        let smin = c.slider_min ?? Math.max(d.slider_min, vmin);
        let smax = c.slider_max ?? Math.min(d.slider_max, vmax);
        if (c.slider_min === undefined && smin >= smax) smin = vmin;
        if (c.slider_max === undefined && smax <= smin) smax = vmax;
        const def = c.default ?? Math.min(Math.max(0, vmin), vmax);
        if (!finite(def)) problems.push(`${at}: a slider's default is a number.`);
        for (const [k, v] of [["valid_min", vmin], ["valid_max", vmax], ["slider_min", smin], ["slider_max", smax], ["default", def]] as const) {
          if (finite(v) && !fitsFloat(v)) problems.push(`${at}: ${k} must be within +-${SLIDER_LIMIT}.`);
        }
        if (c.percent === true && c.pixel === true) problems.push(`${at}: a slider shows percent or pixel, not both.`);
        if (!(vmin < vmax)) problems.push(`${at}: valid_min must be below valid_max.`);
        if (!(smin < smax)) problems.push(`${at}: slider_min must be below slider_max.`);
        if (smin < vmin || smax > vmax) problems.push(`${at}: the slider range must lie inside the valid range (${vmin} to ${vmax}).`);
        if (finite(def) && (def < vmin || def > vmax)) problems.push(`${at}: the default ${def} is outside the valid range (${vmin} to ${vmax}).`);
        return {
          type: "slider",
          name: c.name,
          default: finite(def) ? def : 0,
          valid_min: vmin,
          valid_max: vmax,
          slider_min: smin,
          slider_max: smax,
          precision: c.precision ?? d.precision,
          percent: c.percent === true,
          pixel: c.pixel === true,
          invisible: c.invisible === true,
          keyframes,
          hold,
        };
      }
      case "angle": {
        const def = c.default ?? 0;
        if (!finite(def) || Math.abs(def) > ANGLE_LIMIT) problems.push(`${at}: an angle's default is a number of degrees within +-${ANGLE_LIMIT}.`);
        return { type: "angle", name: c.name, default: finite(def) ? def : 0, keyframes, hold };
      }
      case "checkbox": {
        const def = c.default ?? false;
        if (typeof def !== "boolean") problems.push(`${at}: a checkbox's default is true or false.`);
        if (c.hold !== undefined) problems.push(`${at}: a checkbox always holds; leave hold out.`);
        const label = c.label ?? "";
        if (label !== "" && (label.length > PARAM_NAME_MAX || !PARAM_NAME_RE.test(label))) {
          problems.push(`${at}: a checkbox label is up to ${PARAM_NAME_MAX} printable ASCII characters without a double quote or backslash.`);
        }
        return { type: "checkbox", name: c.name, default: def === true, label, keyframes };
      }
      case "color": {
        const def = c.default === undefined ? ([1, 1, 1] as [number, number, number]) : parseColor(c.default);
        if (!def) problems.push(`${at}: a colour's default is [r, g, b] in 0..1 or '#RRGGBB'.`);
        return { type: "color", name: c.name, default: def ?? [1, 1, 1], keyframes, hold };
      }
      case "point":
      case "point3d": {
        const n = t === "point" ? 2 : 3;
        const def = c.default ?? new Array(n).fill(50);
        const okDef = Array.isArray(def) && def.length === n && def.every((x) => finite(x) && Math.abs(x) <= POINT_PERCENT_LIMIT);
        if (!okDef) problems.push(`${at}: a ${t}'s default is ${n} numbers, in percent of the comp's size (50 = centre).`);
        const v = (okDef ? def : new Array(n).fill(50)) as number[];
        if (t === "point") return { type: "point", name: c.name, default: [v[0], v[1]], invisible: c.invisible === true, keyframes, hold };
        return { type: "point3d", name: c.name, default: [v[0], v[1], v[2]], invisible: c.invisible === true, keyframes, hold };
      }
      case "popup": {
        const items = c.items ?? [];
        if (items.length === 0) problems.push(`${at}: a popup needs items.`);
        if (items.some((s) => s.includes("|"))) problems.push(`${at}: popup items can't hold '|'.`);
        const real = items.filter((s) => s !== "(-");
        if (new Set(real).size !== real.length) problems.push(`${at}: popup items must be unique.`);
        if (Buffer.byteLength(items.join("|"), "utf8") > POPUP_TEXT_MAX) problems.push(`${at}: the popup's items take more than ${POPUP_TEXT_MAX} bytes joined with '|'.`);
        const def = c.default ?? items.findIndex((s) => s !== "(-") + 1;
        if (!finite(def) || !Number.isInteger(def) || def < 1 || def > items.length) problems.push(`${at}: a popup's default is an item number from 1 to ${items.length}.`);
        else if (items[def - 1] === "(-") problems.push(`${at}: the default points at a separator.`);
        return { type: "popup", name: c.name, items: [...items], default: finite(def) ? def : 1, keyframes, hold };
      }
      case "layer":
        return { type: "layer", name: c.name, default_self: c.default_self === true };
      case "group": {
        if (depth >= MAX_GROUP_DEPTH) {
          problems.push(`${at}: groups nest at most ${MAX_GROUP_DEPTH} deep.`);
          return null;
        }
        const kids = walk(c.controls ?? [], depth + 1, `${at}.controls`);
        return { type: "group", name: c.name, controls: kids, collapsed: c.collapsed === true, invisible: c.invisible === true };
      }
      case "label":
        return { type: "label", name: c.name, dim: c.dim === true };
    }
  };

  const nameOk = EffectNameSchema.safeParse(spec.name);
  if (!nameOk.success) problems.push(`effect name: ${nameOk.error.issues.map((i) => i.message).join("; ")}`);
  const controls = walk(spec.controls, 0, "controls");
  if (controls.length === 0 && problems.length === 0) problems.push("The effect needs at least one control.");
  if (params > MAX_PARAMS) problems.push(`The effect would have ${params} parameters (a group or label takes 2); the most is ${MAX_PARAMS}.`);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, effect: { name: spec.name, controls } };
}

// ---------- match names and the parameter plan ----------

/**
 * A fresh match name like Adobe's own: 'Pseudo/@@' and 22 characters (16 random bytes in base64
 * without padding). AE binds a match name to one definition per session, so a rebuild must never reuse one.
 */
export function newPseudoMatchName(rand: (n: number) => Buffer = randomBytes): string {
  return `Pseudo/@@${rand(16).toString("base64").replace(/=+$/, "")}`;
}

export const PSEUDO_MATCH_RE = /^Pseudo\/@@[A-Za-z0-9+/]{22}$/;

/** A parameter's match name: the effect's and its index in four digits ('-0000' is the hidden layer parameter). */
export function paramMatchName(effectMatchName: string, index: number): string {
  return `${effectMatchName}-${String(index).padStart(4, "0")}`;
}

export interface PlannedParam {
  /** 1-based: the property index in scripting and the number in effect("X")(n). */
  index: number;
  role: "value" | "group_start" | "group_end";
  control: RigControl;
  /** The names of the groups around it, outermost first. */
  path: string[];
}

/** Every parameter of the effect in order, from 1. A group (and a label) is a start and an end. */
export function planParams(effect: RigEffect): PlannedParam[] {
  const out: PlannedParam[] = [];
  const walk = (list: RigControl[], path: string[]) => {
    for (const c of list) {
      if (c.type === "group" || c.type === "label") {
        out.push({ index: out.length + 1, role: "group_start", control: c, path });
        if (c.type === "group") walk(c.controls, [...path, c.name]);
        out.push({ index: out.length + 1, role: "group_end", control: c, path });
      } else {
        out.push({ index: out.length + 1, role: "value", control: c, path });
      }
    }
  };
  walk(effect.controls, []);
  return out;
}

/** What the host needs to find each value parameter after the preset is applied. */
export interface HostParam {
  index: number;
  match_name: string;
  name: string;
  type: RigValueControl["type"];
  path: string[];
  /** A layer control the host points at its own layer after applying: AE ignores that default in the preset. */
  self?: true;
}

export function hostParams(effect: RigEffect, effectMatchName: string): HostParam[] {
  return planParams(effect)
    .filter((p) => p.role === "value")
    .map((p) => ({
      index: p.index,
      match_name: paramMatchName(effectMatchName, p.index),
      name: p.control.name,
      type: p.control.type as RigValueControl["type"],
      path: p.path,
      ...(p.control.type === "layer" && p.control.default_self ? { self: true as const } : {}),
    }));
}

/** The expression that reads a control: by the effect's and the control's names, which AE never translates. */
export function controlExpression(effectName: string, controlName: string): string {
  return `effect("${effectName}")("${controlName}")`;
}
