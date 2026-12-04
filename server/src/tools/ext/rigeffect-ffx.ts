/**
 * server/src/tools/ext/rigeffect-ffx.ts
 *
 * The .ffx codec for custom effects ("pseudo effects"). After Effects cannot create one by
 * script, but an animation preset can carry the effect's own definition (parT: the parameter
 * list, tdgp: the instance values), and Layer.applyPreset then registers it. So the server writes
 * the preset: `encodeRigEffectFfx` turns a normalised spec (rigeffect-spec.ts) into the bytes,
 * and `decodeFfx` reads any .ffx back (Adobe's own presets included).
 *
 * Everything here was derived from the presets After Effects 26 ships (Support Files/Presets) and
 * its PresetEffects.xml, where the same pseudo effects exist in both forms. The field-by-field
 * evidence is in FORMAT.md next to the research notes; the short version of the layout:
 *
 *   RIFX 'FaFX'  head(16)  LIST besc {
 *     beso(56)
 *     per effect: LIST tdsp {tdot tdpl LIST tdsi{tdix tdmn 'ADBE Effect Parade'} LIST tdsi{tdix tdmn <match name>}}
 *                 tdsn (instance name, a nested 'Utf8' chunk)
 *     LIST tdsp 'ADBE End of path sentinel'
 *     per effect: LIST sspc { fnam  LIST parT {parn, per param: tdmn pard [pdnm]}  LIST tdgp {tdsb tdsn, per param: tdmn LIST tdbs}  pgui }
 *   }
 *
 * Pure: no AE, no file system. Plain Buffer only (the panel runs this on Node 17).
 */

import {
  EFFECT_NAME_MAX,
  MAX_PARAMS,
  PARAM_NAME_MAX,
  planParams,
  paramMatchName,
  POPUP_TEXT_MAX,
  type RigControl,
  type RigEffect,
} from "./rigeffect-spec.js";

// ---------- parameter types (the pard type word) ----------

export const PARAM_TYPE = {
  layer: 0,
  slider_int: 1,
  slider_fixed: 2,
  angle: 3,
  checkbox: 4,
  color: 5,
  point: 6,
  popup: 7,
  no_data: 9,
  slider: 10,
  arbitrary: 11,
  path: 12,
  group_start: 13,
  group_end: 14,
  button: 15,
  point3d: 18,
} as const;

const KIND_OF_TYPE: Record<number, string> = {
  0: "layer",
  1: "slider_int",
  2: "slider_fixed",
  3: "angle",
  4: "checkbox",
  5: "color",
  6: "point",
  7: "popup",
  9: "no_data",
  10: "slider",
  11: "arbitrary",
  12: "path",
  13: "group_start",
  14: "group_end",
  15: "button",
  18: "point3d",
};

// ---------- constants taken from AE 26's own presets ----------

const BUILTIN_MATCH = "ADBE Effect Built In Params";
const PARADE_MATCH = "ADBE Effect Parade";
const SENTINEL_MATCH = "ADBE End of path sentinel";
const GROUP_END_MATCH = "ADBE Group End";
/** 23.976 fps' time scale, as in the presets that carry pseudo effects (beso and every tdb4 word 3). */
const TIME_SCALE = 0x5da8;
/** The hidden input-layer parameter's layer id: the id of the layer the preset was captured from. Any value works; this is Grow In's. */
const SELF_LAYER_ID = 0x11;
const TDMN_SIZE = 40;
const PARD_SIZE = 148;
const TDB4_SIZE = 124;
const CDAT_SIZE = 40;
/** Param flag bits (pard word 12): the ones this codec reads and writes. */
const FLAG_CANNOT_TIME_VARY = 0x02;
const FLAG_HOLD = 0x04;
const FLAG_MEANING = FLAG_CANNOT_TIME_VARY | FLAG_HOLD;
/** pard word 1 of a group end. */
const UI_GROUP_END = 0x08;
/** Slider display flags (pard bytes 126..127). */
const DISPLAY_PERCENT = 1;
const DISPLAY_PIXEL = 2;
/** A layer parameter whose default is "None" (pard word 32); 0 means the layer itself. */
const LAYER_DEFAULT_NONE = 0xffffffff;

/** 16.16 fixed point holds up to +-32767.99; angle defaults and point percents are stored that way. */
export const FIXED_LIMIT = 32767;

// ---------- byte helpers ----------

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

/** One chunk: tag, size, data, and a pad byte when the size is odd (the size field excludes it, as in RIFF). */
function chunk(tag: string, data: Buffer): Buffer {
  const pad = data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([Buffer.from(tag, "latin1"), u32(data.length), data, pad]);
}

/** A LIST: its size counts the 4-byte list type and every child, padding included. */
function list(type: string, children: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), ...children]);
  return Buffer.concat([Buffer.from("LIST", "latin1"), u32(body.length), body]);
}

/**
 * A text chunk (fnam, tdsn, pdnm): 'Utf8', the byte count, the bytes, then a pad byte to an even
 * length. Unlike plain RIFF the chunk's own size field includes that pad byte.
 */
function utf8Chunk(tag: string, text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  const pad = bytes.length & 1 ? 1 : 0;
  return chunk(tag, Buffer.concat([Buffer.from("Utf8", "latin1"), u32(bytes.length), bytes, Buffer.alloc(pad)]));
}

/** A match name in its 40-byte, NUL-padded field. */
function tdmn(name: string): Buffer {
  const bytes = Buffer.from(name, "latin1");
  if (bytes.length >= TDMN_SIZE) throw new Error(`rigeffect-ffx: match name "${name}" is ${bytes.length} bytes; the field holds ${TDMN_SIZE - 1}.`);
  const b = Buffer.alloc(TDMN_SIZE);
  bytes.copy(b, 0);
  return chunk("tdmn", b);
}

const f32 = Math.fround;

// ---------- the pard record (148 bytes: one parameter's definition) ----------

interface PardInit {
  type: number;
  name: string;
  flags: number;
  ui?: number;
  /** Fills the type's own words; see the per-type cases below. */
  fill?: (b: Buffer) => void;
}

function pard(init: PardInit): Buffer {
  const b = Buffer.alloc(PARD_SIZE);
  b.writeUInt32BE(init.ui ?? 0, 4);
  b.writeUInt32BE(init.type, 12);
  const nameBytes = Buffer.from(init.name, "utf8");
  if (nameBytes.length > PARAM_NAME_MAX) throw new Error(`rigeffect-ffx: the name "${init.name}" is ${nameBytes.length} bytes; a parameter name holds ${PARAM_NAME_MAX}.`);
  if (nameBytes.includes(0)) throw new Error(`rigeffect-ffx: the name "${init.name}" holds a NUL byte.`);
  nameBytes.copy(b, 16);
  b.writeUInt32BE(init.flags >>> 0, 48);
  if (init.fill) init.fill(b);
  return b;
}

/** Degrees or percent as 16.16 fixed point, refusing what does not fit. */
function fixed(v: number, what: string): number {
  if (!Number.isFinite(v) || Math.abs(v) > FIXED_LIMIT) throw new Error(`rigeffect-ffx: ${what} ${v} does not fit AE's 16.16 fixed point (+-${FIXED_LIMIT}).`);
  return Math.round(v * 65536) | 0;
}

function color8(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

function flagsOf(c: { keyframes?: boolean; hold?: boolean }): number {
  return (c.keyframes === false ? FLAG_CANNOT_TIME_VARY : 0) | (c.hold === true ? FLAG_HOLD : 0);
}

// ---------- the tdb4 record (124 bytes: the property's stream header) ----------

type StreamKind = "hidden_layer" | "layer" | "group" | "slider" | "angle" | "checkbox" | "popup" | "color" | "point" | "mask_popup";

function tdb4(kind: StreamKind): Buffer {
  const b = Buffer.alloc(TDB4_SIZE);
  const w = (i: number, v: number) => b.writeUInt32BE(v >>> 0, i * 4);
  // word 0: magic 0xdb99 and the number of channels (colour 4, point 2, the rest 1)
  const channels = kind === "color" ? 4 : kind === "point" ? 2 : 1;
  w(0, 0xdb990000 | channels);
  // word 1: "static value, no keyframes"
  w(1, kind === "color" ? 0x00070001 : kind === "point" ? 0x000f0003 : 0x00010000);
  // word 2: value kind
  let w2 = 0xffffffff;
  if (kind === "hidden_layer" || kind === "layer" || kind === "group") w2 = 0x00010000;
  else if (kind === "checkbox" || kind === "popup") w2 = 0x00010004;
  else if (kind === "mask_popup") w2 = 0x00020004;
  else if (kind === "color") w2 = 0x0002ffff;
  w(2, w2);
  w(3, TIME_SCALE);
  // words 4..5: a tolerance (0.0001 as a double; points carry a much smaller one)
  if (kind === "point") {
    w(4, 0x3d9b7cdf);
    w(5, 0xd9d7bdbc);
  } else {
    w(4, 0x3f1a36e2);
    w(5, 0xeb1c432d);
  }
  // words 6..13: four doubles of 1.0
  for (let i = 0; i < 4; i++) w(6 + i * 2, 0x3ff00000);
  // words 14..15: value size and class
  if (kind === "slider" || kind === "group") {
    w(14, 8);
    w(15, 0x09000000);
  } else if (kind === "color") {
    w(14, 1);
    w(15, 0x01000000);
  } else if (kind === "angle" || kind === "point") {
    w(14, 4);
    w(15, 0x06000000);
  } else {
    w(14, 4);
    w(15, 0x04000000);
  }
  if (kind === "color" || kind === "point") w(19, 1);
  return b;
}

function cdatDoubles(...v: number[]): Buffer {
  const b = Buffer.alloc(CDAT_SIZE);
  v.forEach((x, i) => b.writeDoubleBE(x, i * 8));
  return b;
}

function dbl(v: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(v, 0);
  return b;
}

interface ValueInit {
  sb: number;
  name: string;
  kind: StreamKind;
  cdat: Buffer;
  /** slider: [slider_min, slider_max] */
  range?: [number, number];
  /** layer parameters: the layer id and the stream selector */
  layer?: { id: number; sel: number };
}

function tdbs(v: ValueInit): Buffer {
  const kids: Buffer[] = [chunk("tdsb", u32(v.sb)), utf8Chunk("tdsn", v.name), chunk("tdb4", tdb4(v.kind)), chunk("cdat", v.cdat)];
  if (v.range) kids.push(chunk("tdum", dbl(v.range[0])), chunk("tduM", dbl(v.range[1])));
  if (v.layer) kids.push(chunk("tdpi", u32(v.layer.id)), chunk("tdps", u32(v.layer.sel)));
  return list("tdbs", kids);
}

/** AE appends this to every effect: the Compositing Options group (mask parade, mask opacity, force CPU/GPU). */
function builtinValueGroup(): Buffer {
  const dash = "-_0_/-";
  return list("tdgp", [
    chunk("tdsb", u32(1)),
    utf8Chunk("tdsn", "Compositing Options"),
    tdmn("ADBE Effect Mask Parade"),
    list("tdgp", [chunk("tdsb", u32(1)), utf8Chunk("tdsn", dash), tdmn(GROUP_END_MATCH)]),
    tdmn("ADBE Effect Mask Opacity"),
    tdbs({ sb: 1, name: dash, kind: "slider", cdat: cdatDoubles(100), range: [0, 100] }),
    tdmn("ADBE Force CPU GPU"),
    tdbs({ sb: 1, name: dash, kind: "mask_popup", cdat: cdatDoubles(1) }),
    tdmn(GROUP_END_MATCH),
  ]);
}

// ---------- the encoder ----------

function fail(where: string, what: string): never {
  throw new Error(`rigeffect-ffx: ${where}: ${what}`);
}

/** Every parameter's pard (+ pdnm text) and tdgp value record. */
interface Encoded {
  pard: Buffer;
  pdnm?: string;
  value: Buffer;
}

function encodeControl(c: RigControl, role: "value" | "group_start" | "group_end"): Encoded {
  const at = `"${c.name}" (${c.type})`;
  if (c.name.length === 0 && role !== "group_end") fail(at, "a control needs a name.");
  switch (c.type) {
    case "slider": {
      if (c.invisible) fail(at, "invisible: no sample shows how AE stores an invisible parameter, so it cannot be encoded.");
      if (c.percent && c.pixel) fail(at, "percent and pixel together: no sample shows both display flags.");
      for (const [k, v] of [["default", c.default], ["valid_min", c.valid_min], ["valid_max", c.valid_max], ["slider_min", c.slider_min], ["slider_max", c.slider_max]] as const) {
        if (!Number.isFinite(v) || !Number.isFinite(f32(v))) fail(at, `${k} ${v} is not a float32 number.`);
      }
      if (!Number.isInteger(c.precision) || c.precision < 0 || c.precision > 6) fail(at, `precision ${c.precision} must be 0..6.`);
      const def = f32(c.default);
      const p = pard({
        type: PARAM_TYPE.slider,
        name: c.name,
        flags: flagsOf(c),
        fill: (b) => {
          b.writeDoubleBE(def, 56);
          b.writeFloatBE(c.valid_min, 104);
          b.writeFloatBE(c.valid_max, 108);
          b.writeFloatBE(c.slider_min, 112);
          b.writeFloatBE(c.slider_max, 116);
          b.writeFloatBE(def, 120);
          b.writeUInt16BE(c.precision, 124);
          b.writeUInt16BE((c.percent ? DISPLAY_PERCENT : 0) | (c.pixel ? DISPLAY_PIXEL : 0), 126);
        },
      });
      return { pard: p, value: tdbs({ sb: 1, name: c.name, kind: "slider", cdat: cdatDoubles(def), range: [f32(c.slider_min), f32(c.slider_max)] }) };
    }
    case "angle": {
      const fx = fixed(c.default, "the angle default");
      const p = pard({
        type: PARAM_TYPE.angle,
        name: c.name,
        flags: flagsOf(c),
        fill: (b) => {
          b.writeInt32BE(fx, 56);
          b.writeInt32BE(fx, 60);
        },
      });
      return { pard: p, value: tdbs({ sb: 1, name: c.name, kind: "angle", cdat: cdatDoubles(c.default) }) };
    }
    case "checkbox": {
      if (Buffer.byteLength(c.label, "utf8") > POPUP_TEXT_MAX) fail(at, `the label is longer than ${POPUP_TEXT_MAX} bytes.`);
      const on = c.default ? 1 : 0;
      const p = pard({
        type: PARAM_TYPE.checkbox,
        name: c.name,
        flags: flagsOf(c),
        fill: (b) => {
          b.writeInt32BE(on, 56);
          b[60] = on;
        },
      });
      return { pard: p, pdnm: c.label, value: tdbs({ sb: 1, name: c.name, kind: "checkbox", cdat: cdatDoubles(on) }) };
    }
    case "color": {
      const [r, g, b8] = c.default;
      for (const v of c.default) if (!Number.isFinite(v) || v < 0 || v > 1) fail(at, "a colour default is [r, g, b] in 0..1.");
      const argb = ((0xff << 24) | (color8(r) << 16) | (color8(g) << 8) | color8(b8)) >>> 0;
      const p = pard({
        type: PARAM_TYPE.color,
        name: c.name,
        flags: flagsOf(c),
        fill: (b) => {
          b.writeUInt32BE(argb, 56);
          b.writeUInt32BE(argb, 60);
        },
      });
      return { pard: p, value: tdbs({ sb: 1, name: c.name, kind: "color", cdat: cdatDoubles(255, r * 255, g * 255, b8 * 255) }) };
    }
    case "point": {
      if (c.invisible) fail(at, "invisible: no sample shows how AE stores an invisible parameter, so it cannot be encoded.");
      const [x, y] = c.default;
      const fx = fixed(x / 100, "the point x default (a fraction of the comp)");
      const fy = fixed(y / 100, "the point y default (a fraction of the comp)");
      const px = fixed(x, "the point x default (percent)");
      const py = fixed(y, "the point y default (percent)");
      const p = pard({
        type: PARAM_TYPE.point,
        name: c.name,
        flags: flagsOf(c),
        fill: (b) => {
          b.writeInt32BE(fx, 56);
          b.writeInt32BE(fy, 60);
          b.writeInt32BE(px, 68);
          b.writeInt32BE(py, 72);
        },
      });
      return { pard: p, value: tdbs({ sb: 1, name: c.name, kind: "point", cdat: cdatDoubles(x / 100, y / 100) }) };
    }
    case "point3d":
      return fail(at, "point3d: no preset in AE 26 shows a 3D point parameter written by AE 26, so it cannot be encoded.");
    case "popup": {
      if (c.items.length === 0) fail(at, "a popup needs items.");
      if (c.items.some((s) => s.includes("|"))) fail(at, "popup items can't hold '|'.");
      const text = c.items.join("|");
      if (Buffer.byteLength(text, "utf8") > POPUP_TEXT_MAX) fail(at, `the items take more than ${POPUP_TEXT_MAX} bytes joined with '|'.`);
      if (!Number.isInteger(c.default) || c.default < 1 || c.default > c.items.length) fail(at, `the default ${c.default} is not an item number from 1 to ${c.items.length}.`);
      const p = pard({
        type: PARAM_TYPE.popup,
        name: c.name,
        flags: flagsOf(c),
        fill: (b) => {
          b.writeInt32BE(c.default, 56);
          b.writeUInt16BE(c.items.length, 60);
          b.writeUInt16BE(c.default, 62);
        },
      });
      return { pard: p, pdnm: text, value: tdbs({ sb: 1, name: c.name, kind: "popup", cdat: cdatDoubles(c.default) }) };
    }
    case "layer": {
      const p = pard({
        type: PARAM_TYPE.layer,
        name: c.name,
        flags: FLAG_CANNOT_TIME_VARY,
        fill: (b) => b.writeUInt32BE(c.default_self ? 0 : LAYER_DEFAULT_NONE, 128),
      });
      return { pard: p, value: tdbs({ sb: 1, name: c.name, kind: "layer", cdat: Buffer.alloc(CDAT_SIZE), layer: { id: 0, sel: 0 } }) };
    }
    case "group":
    case "label": {
      if (c.type === "group" && (c.collapsed || c.invisible)) fail(at, `${c.collapsed ? "collapsed" : "invisible"}: no sample shows how AE stores it, so it cannot be encoded.`);
      if (c.type === "label" && c.dim) fail(at, "dim: no sample shows how AE stores it, so it cannot be encoded.");
      if (role === "group_end") {
        return { pard: pard({ type: PARAM_TYPE.group_end, name: "", flags: FLAG_CANNOT_TIME_VARY, ui: UI_GROUP_END }), value: tdbs({ sb: 1, name: "", kind: "group", cdat: Buffer.alloc(CDAT_SIZE) }) };
      }
      return { pard: pard({ type: PARAM_TYPE.group_start, name: c.name, flags: FLAG_CANNOT_TIME_VARY }), value: tdbs({ sb: 1, name: c.name, kind: "group", cdat: Buffer.alloc(CDAT_SIZE) }) };
    }
  }
  return fail(at, "unknown control type.");
}

function checkMatchName(matchName: string): void {
  if (!/^Pseudo\/[\x20-\x7e]+$/.test(matchName)) fail("match name", `"${matchName}" must start with "Pseudo/" and be printable ASCII.`);
  // the parameters' names add "-0000"; the 40-byte field keeps a NUL
  if (matchName.length + 5 > TDMN_SIZE - 1) fail("match name", `"${matchName}" is ${matchName.length} characters; with "-0000" it must fit ${TDMN_SIZE - 1}.`);
}

const BESO = Buffer.from(
  // one layer, 23.976 fps time scale, a 1920x1080 comp and layer, pixel aspect 1: what the Adobe Express presets carry
  "00000001 00000001 00000000 00005da8 001df852 00000000 07800438 07800438 3ff00000 00000000 3ff00000 00000000 00000000 ffffffff".replace(/ /g, ""),
  "hex"
);

/** head: format 3, AE 26 (0x5f), "effects only, no keyframes". */
const HEAD = Buffer.from("00000003 0000005f 00000001 01020000".replace(/ /g, ""), "hex");

/**
 * The .ffx for one custom effect. `effect` is the normalised spec, `matchName` the effect's match
 * name ('Pseudo/@@...'; each build needs a fresh one). Throws a plain Error naming the field when a
 * control cannot be encoded.
 */
export function encodeRigEffectFfx(effect: RigEffect, matchName: string): Buffer {
  checkMatchName(matchName);
  const nameBytes = Buffer.from(effect.name, "utf8");
  if (effect.name.length === 0 || effect.name.length > EFFECT_NAME_MAX || nameBytes.includes(0)) fail("effect name", `"${effect.name}" must be 1 to ${EFFECT_NAME_MAX} characters without NUL.`);

  const plan = planParams(effect);
  if (plan.length === 0) fail("controls", "the effect needs at least one control.");
  if (plan.length > MAX_PARAMS) fail("controls", `${plan.length} parameters; the most is ${MAX_PARAMS}.`);

  const names = new Set<string>();
  for (const p of plan) {
    if (p.role === "group_end") continue;
    if (names.has(p.control.name)) fail(`"${p.control.name}"`, "the name is used twice; expressions find controls by name.");
    names.add(p.control.name);
  }

  const encoded = plan.map((p) => encodeControl(p.control, p.role));
  const instanceName = `\t${effect.name}`;

  // parT: parameter 0 (the hidden input layer), the controls, then the built-in params record
  const parKids: Buffer[] = [chunk("parn", u32(plan.length + 2))];
  const hiddenPard = pard({ type: PARAM_TYPE.layer, name: "", flags: FLAG_CANNOT_TIME_VARY, fill: (b) => b.writeUInt32BE(LAYER_DEFAULT_NONE, 128) });
  parKids.push(tdmn(paramMatchName(matchName, 0)), chunk("pard", hiddenPard));
  plan.forEach((p, i) => {
    parKids.push(tdmn(paramMatchName(matchName, p.index)), chunk("pard", encoded[i].pard));
    if (encoded[i].pdnm !== undefined) parKids.push(utf8Chunk("pdnm", encoded[i].pdnm as string));
  });
  parKids.push(tdmn(BUILTIN_MATCH), chunk("pard", pard({ type: PARAM_TYPE.no_data, name: "", flags: 0 })));

  // tdgp: the instance values AE applies (they equal the defaults)
  const valKids: Buffer[] = [chunk("tdsb", u32(1)), utf8Chunk("tdsn", instanceName)];
  valKids.push(
    tdmn(paramMatchName(matchName, 0)),
    tdbs({ sb: 3, name: "", kind: "hidden_layer", cdat: Buffer.alloc(CDAT_SIZE), layer: { id: SELF_LAYER_ID, sel: 0 } })
  );
  plan.forEach((p, i) => valKids.push(tdmn(paramMatchName(matchName, p.index)), encoded[i].value));
  valKids.push(tdmn(BUILTIN_MATCH), builtinValueGroup(), tdmn(GROUP_END_MATCH));

  const tdsp = list("tdsp", [
    chunk("tdot", u32(0xffffffff)),
    chunk("tdpl", u32(2)),
    list("tdsi", [chunk("tdix", u32(0xffffffff)), tdmn(PARADE_MATCH)]),
    list("tdsi", [chunk("tdix", u32(0)), tdmn(matchName)]),
  ]);
  const sentinel = list("tdsp", [chunk("tdot", u32(0xffffffff)), chunk("tdpl", u32(1)), list("tdsi", [chunk("tdix", u32(0xffffffff)), tdmn(SENTINEL_MATCH)])]);
  const sspc = list("sspc", [utf8Chunk("fnam", effect.name), list("parT", parKids), list("tdgp", valKids), chunk("pgui", Buffer.alloc(16))]);

  const besc = list("besc", [chunk("beso", BESO), tdsp, utf8Chunk("tdsn", instanceName), sentinel, sspc]);
  const body = Buffer.concat([Buffer.from("FaFX", "latin1"), chunk("head", HEAD), besc]);
  return Buffer.concat([Buffer.from("RIFX", "latin1"), u32(body.length), body]);
}

// ---------- the decoder ----------

export interface DecodedValue {
  /** tdsb: 1 normal, 3 on the hidden input layer */
  sb: number;
  /** tdsn: the parameter's name as the value record carries it */
  name: string;
  /** a keyframed stream has no cdat (its tdb4 static bit is clear) */
  keyframed: boolean;
  /** cdat as five doubles (undefined when the record has none) */
  cdat?: number[];
  slider_min?: number;
  slider_max?: number;
  layer_id?: number;
  layer_sel?: number;
  /** the stream header, hex */
  tdb4: string;
}

export interface DecodedParam {
  index: number;
  match_name: string;
  /** the pard type word: 0 layer, 3 angle, 4 checkbox, 5 color, 6 point, 7 popup, 10 slider, 13/14 group start/end, 18 point3d ... */
  type: number;
  kind: string;
  name: string;
  param_flags: number;
  ui_flags: number;
  /** param flag 0x02: no stopwatch */
  cannot_time_vary: boolean;
  /** param flag 0x04: keyframes hold */
  hold: boolean;
  /** the control's value in the spec's units (slider number, angle degrees, checkbox boolean, colour [r,g,b] 0..1, point percent, popup 1-based) */
  value?: number | boolean | number[];
  default?: number | boolean | number[];
  valid_min?: number;
  valid_max?: number;
  slider_min?: number;
  slider_max?: number;
  precision?: number;
  percent?: boolean;
  pixel?: boolean;
  /** the slider display word as stored (1 percent, 2 pixel) */
  display_flags?: number;
  /** popup items (pdnm split on '|') */
  items?: string[];
  /** the pdnm text as stored: the popup's items joined, or a checkbox's label */
  pdnm?: string;
  /** checkbox label (the pdnm text) */
  label?: string;
  default_self?: boolean;
  /** the tdgp record for this parameter, when the file has one */
  instance?: DecodedValue;
  /** the 148 pard bytes (hex) */
  pard: string;
}

export interface DecodedEffect {
  match_name: string;
  instance_name: string;
  display_name: string;
  pseudo: boolean;
  /** tdix of the effect's tdsp */
  index: number;
  /** the parn count (parameters including the hidden layer and the built-in record) */
  param_count?: number;
  params: DecodedParam[];
  spec?: RigEffect;
  spec_problems?: string[];
}

export interface DecodedFfx {
  effects: DecodedEffect[];
  warnings: string[];
  /** head chunk, hex */
  head?: string;
  /** bytes after the RIFX size (an XMP packet in AE-saved files) */
  trailing_bytes: number;
}

interface Chunk {
  tag: string;
  /** LIST type */
  ltype?: string;
  /** data range (for a LIST: after the 4-byte type) */
  start: number;
  end: number;
}

function readChunks(buf: Buffer, start: number, end: number, warnings: string[], where: string): Chunk[] {
  const out: Chunk[] = [];
  let off = start;
  while (off + 8 <= end) {
    const tag = buf.toString("latin1", off, off + 4);
    const size = buf.readUInt32BE(off + 4);
    const body = off + 8;
    if (body + size > end) {
      warnings.push(`${where}: chunk ${tag} at ${off} claims ${size} bytes but only ${end - body} remain; stopped.`);
      break;
    }
    if (tag === "LIST") {
      if (size < 4) {
        warnings.push(`${where}: LIST at ${off} is shorter than its type word; stopped.`);
        break;
      }
      out.push({ tag, ltype: buf.toString("latin1", body, body + 4), start: body + 4, end: body + size });
    } else {
      out.push({ tag, start: body, end: body + size });
    }
    off = body + size + (size & 1);
  }
  return out;
}

function cstr(b: Buffer): string {
  const i = b.indexOf(0);
  return b.toString("latin1", 0, i < 0 ? b.length : i);
}

/** A name chunk: 'Utf8' + length + bytes (AE 2023+), or a plain C string (older files). */
function readName(data: Buffer): string {
  if (data.length >= 8 && data.toString("latin1", 0, 4) === "Utf8") {
    const n = data.readUInt32BE(4);
    if (8 + n <= data.length) return data.toString("utf8", 8, 8 + n);
  }
  return cstr(data);
}

function flt(b: Buffer, off: number): number {
  return b.readFloatBE(off);
}

function decodeParamBytes(index: number, mn: string, pd: Buffer, pdnm: string | undefined): DecodedParam {
  const type = pd.readUInt32BE(12);
  const flags = pd.readUInt32BE(48);
  const nameEnd = pd.indexOf(0, 16);
  const name = pd.toString("utf8", 16, nameEnd < 0 || nameEnd > 47 ? 47 : nameEnd);
  const p: DecodedParam = {
    index,
    match_name: mn,
    type,
    kind: KIND_OF_TYPE[type] ?? `type_${type}`,
    name,
    param_flags: flags,
    ui_flags: pd.readUInt32BE(4),
    cannot_time_vary: (flags & FLAG_CANNOT_TIME_VARY) !== 0,
    hold: (flags & FLAG_HOLD) !== 0,
    pard: pd.toString("hex"),
  };
  if (pdnm !== undefined) p.pdnm = pdnm;
  switch (type) {
    case PARAM_TYPE.slider: {
      p.value = pd.readDoubleBE(56);
      p.default = flt(pd, 120);
      p.valid_min = flt(pd, 104);
      p.valid_max = flt(pd, 108);
      p.slider_min = flt(pd, 112);
      p.slider_max = flt(pd, 116);
      p.precision = pd.readUInt16BE(124);
      const disp = pd.readUInt16BE(126);
      p.display_flags = disp;
      p.percent = (disp & DISPLAY_PERCENT) !== 0;
      p.pixel = (disp & DISPLAY_PIXEL) !== 0;
      break;
    }
    case PARAM_TYPE.angle:
      p.value = pd.readInt32BE(56) / 65536;
      p.default = pd.readInt32BE(60) / 65536;
      break;
    case PARAM_TYPE.checkbox:
      p.value = pd.readInt32BE(56) !== 0;
      p.default = pd[60] !== 0;
      p.label = pdnm ?? "";
      break;
    case PARAM_TYPE.color: {
      const argb = (v: number): number[] => [((v >>> 16) & 255) / 255, ((v >>> 8) & 255) / 255, (v & 255) / 255];
      p.value = argb(pd.readUInt32BE(56));
      p.default = argb(pd.readUInt32BE(60));
      break;
    }
    case PARAM_TYPE.point:
      p.value = [(pd.readInt32BE(56) / 65536) * 100, (pd.readInt32BE(60) / 65536) * 100];
      p.default = [pd.readInt32BE(68) / 65536, pd.readInt32BE(72) / 65536];
      break;
    case PARAM_TYPE.popup:
      p.value = pd.readInt32BE(56);
      p.default = pd.readUInt16BE(62);
      if (pdnm !== undefined) p.items = pdnm.split("|");
      break;
    case PARAM_TYPE.layer:
      p.default_self = pd.readUInt32BE(128) === 0;
      break;
    default:
      break;
  }
  return p;
}

function decodeValue(buf: Buffer, c: Chunk, warnings: string[], where: string): DecodedValue | undefined {
  const kids = readChunks(buf, c.start, c.end, warnings, where);
  const get = (tag: string) => kids.find((k) => k.tag === tag);
  const sb = get("tdsb");
  const b4 = get("tdb4");
  if (!sb || !b4 || sb.end - sb.start < 4) return undefined;
  const sn = get("tdsn");
  const cd = get("cdat");
  const um = get("tdum");
  const uM = get("tduM");
  const pi = get("tdpi");
  const ps = get("tdps");
  const v: DecodedValue = {
    sb: buf.readUInt32BE(sb.start),
    name: sn ? readName(buf.subarray(sn.start, sn.end)) : "",
    keyframed: b4.end - b4.start >= 8 ? (buf.readUInt32BE(b4.start + 4) & 0x00010000) === 0 : false,
    tdb4: buf.subarray(b4.start, b4.end).toString("hex"),
  };
  if (cd) {
    v.cdat = [];
    for (let o = cd.start; o + 8 <= cd.end && v.cdat.length < 5; o += 8) v.cdat.push(buf.readDoubleBE(o));
  }
  if (um && um.end - um.start >= 8) v.slider_min = buf.readDoubleBE(um.start);
  if (uM && uM.end - uM.start >= 8) v.slider_max = buf.readDoubleBE(uM.start);
  if (pi && pi.end - pi.start >= 4) v.layer_id = buf.readUInt32BE(pi.start);
  if (ps && ps.end - ps.start >= 4) v.layer_sel = buf.readUInt32BE(ps.start);
  return v;
}

interface TdspInfo {
  entries: { ix: number; mn: string }[];
  pl: number;
  name?: string;
}

function decodeSspc(buf: Buffer, s: Chunk, warnings: string[], where: string): { display: string; params: DecodedParam[]; count?: number } {
  const kids = readChunks(buf, s.start, s.end, warnings, where);
  const fn = kids.find((k) => k.tag === "fnam");
  const display = fn ? readName(buf.subarray(fn.start, fn.end)) : "";
  const parT = kids.find((k) => k.tag === "LIST" && k.ltype === "parT");
  const tdgp = kids.find((k) => k.tag === "LIST" && k.ltype === "tdgp");

  const params: DecodedParam[] = [];
  let count: number | undefined;
  const pending: { mn: string; pard?: Buffer; pdnm?: string }[] = [];
  if (parT) {
    for (const k of readChunks(buf, parT.start, parT.end, warnings, `${where}/parT`)) {
      if (k.tag === "parn" && k.end - k.start >= 4) count = buf.readUInt32BE(k.start);
      else if (k.tag === "tdmn") pending.push({ mn: cstr(buf.subarray(k.start, k.end)) });
      else if (k.tag === "pard" && pending.length > 0) {
        if (k.end - k.start >= PARD_SIZE) pending[pending.length - 1].pard = buf.subarray(k.start, k.start + PARD_SIZE);
        else warnings.push(`${where}: pard of ${pending[pending.length - 1].mn} is ${k.end - k.start} bytes, expected ${PARD_SIZE}.`);
      } else if (k.tag === "pdnm" && pending.length > 0) pending[pending.length - 1].pdnm = readName(buf.subarray(k.start, k.end));
    }
  }

  const values = new Map<string, DecodedValue>();
  if (tdgp) {
    let cur = "";
    for (const k of readChunks(buf, tdgp.start, tdgp.end, warnings, `${where}/tdgp`)) {
      if (k.tag === "tdmn") cur = cstr(buf.subarray(k.start, k.end));
      else if (k.tag === "LIST" && k.ltype === "tdbs" && cur) {
        const v = decodeValue(buf, k, warnings, `${where}/tdgp/${cur}`);
        if (v) values.set(cur, v);
      }
    }
  }

  pending.forEach((p, i) => {
    if (!p.pard) {
      warnings.push(`${where}: parameter ${p.mn} has no pard.`);
      return;
    }
    const d = decodeParamBytes(i, p.mn, p.pard, p.pdnm);
    const inst = values.get(p.mn);
    if (inst) d.instance = inst;
    params.push(d);
  });
  return { display, params, count };
}

/** Build a spec from a pseudo effect's decoded parameters when they all map onto the vocabulary. */
function specOf(display: string, params: DecodedParam[]): { spec?: RigEffect; problems: string[] } {
  const problems: string[] = [];
  type Frame = { name: string; controls: RigControl[] };
  const root: Frame = { name: "", controls: [] };
  const stack: Frame[] = [root];
  let bad = false;
  const note = (p: DecodedParam, msg: string) => problems.push(`parameter ${p.index} "${p.name}": ${msg}`);
  const extraFlags = (p: DecodedParam, mask: number) => {
    // 0x20 (twirly), 0x40 (supervise), 0x80 and 0x200 turn up on AE's own parameters and mean nothing to this vocabulary
    const extra = p.param_flags & ~mask & ~0x20 & ~0x40;
    if (extra !== 0) note(p, `flag bits 0x${extra.toString(16)} are not part of the vocabulary and were left out.`);
  };

  for (const p of params) {
    if (p.index === 0 || p.match_name.endsWith(BUILTIN_MATCH)) continue;
    const top = stack[stack.length - 1];
    const kf = { keyframes: !p.cannot_time_vary, hold: p.hold };
    switch (p.type) {
      case PARAM_TYPE.slider:
        extraFlags(p, FLAG_MEANING);
        if (((p.display_flags ?? 0) & ~(DISPLAY_PERCENT | DISPLAY_PIXEL)) !== 0) note(p, "display flags other than percent and pixel were left out.");
        top.controls.push({
          type: "slider",
          name: p.name,
          default: p.default as number,
          valid_min: p.valid_min as number,
          valid_max: p.valid_max as number,
          slider_min: p.slider_min as number,
          slider_max: p.slider_max as number,
          precision: p.precision as number,
          percent: p.percent === true,
          pixel: p.pixel === true,
          invisible: false,
          ...kf,
        });
        break;
      case PARAM_TYPE.angle:
        extraFlags(p, FLAG_MEANING);
        top.controls.push({ type: "angle", name: p.name, default: p.default as number, ...kf });
        break;
      case PARAM_TYPE.checkbox:
        extraFlags(p, FLAG_CANNOT_TIME_VARY);
        top.controls.push({ type: "checkbox", name: p.name, default: p.default as boolean, label: p.label ?? "", keyframes: kf.keyframes });
        break;
      case PARAM_TYPE.color:
        extraFlags(p, FLAG_MEANING);
        top.controls.push({ type: "color", name: p.name, default: p.default as [number, number, number], ...kf });
        break;
      case PARAM_TYPE.point:
        extraFlags(p, FLAG_MEANING);
        top.controls.push({ type: "point", name: p.name, default: p.default as [number, number], invisible: false, ...kf });
        break;
      case PARAM_TYPE.popup:
        extraFlags(p, FLAG_MEANING);
        if (!p.items) {
          bad = true;
          note(p, "a popup without its pdnm text.");
          break;
        }
        top.controls.push({ type: "popup", name: p.name, items: p.items, default: p.default as number, ...kf });
        break;
      case PARAM_TYPE.layer:
        top.controls.push({ type: "layer", name: p.name, default_self: p.default_self === true });
        break;
      case PARAM_TYPE.group_start:
        stack.push({ name: p.name, controls: [] });
        break;
      case PARAM_TYPE.group_end: {
        if (stack.length < 2) {
          bad = true;
          note(p, "a group end with no start.");
          break;
        }
        const f = stack.pop() as Frame;
        const parent = stack[stack.length - 1];
        // a group with nothing in it is how AE draws a label
        if (f.controls.length === 0) parent.controls.push({ type: "label", name: f.name, dim: false });
        else parent.controls.push({ type: "group", name: f.name, controls: f.controls, collapsed: false, invisible: false });
        break;
      }
      default:
        bad = true;
        note(p, `${p.kind} (type ${p.type}) is not part of the vocabulary.`);
    }
  }
  if (stack.length !== 1) {
    bad = true;
    problems.push("a group start has no end.");
  }
  if (root.controls.length === 0 && !bad) {
    bad = true;
    problems.push("no controls.");
  }
  if (bad) return { problems };
  return { spec: { name: display, controls: root.controls }, problems };
}

/** Read any .ffx. Never throws on a damaged file: what could not be read becomes a warning. */
export function decodeFfx(buf: Buffer): DecodedFfx {
  const warnings: string[] = [];
  const out: DecodedFfx = { effects: [], warnings, trailing_bytes: 0 };
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "RIFX") {
    warnings.push("not a RIFX file.");
    return out;
  }
  let end = 8 + buf.readUInt32BE(4);
  if (end > buf.length) {
    warnings.push(`the RIFX size ${end - 8} is larger than the file (${buf.length - 8}); read what is there.`);
    end = buf.length;
  }
  out.trailing_bytes = buf.length - end;
  const form = buf.toString("latin1", 8, 12);
  if (form !== "FaFX") warnings.push(`form type is "${form}", not FaFX.`);

  const top = readChunks(buf, 12, end, warnings, "file");
  const head = top.find((c) => c.tag === "head");
  if (head) out.head = buf.subarray(head.start, head.end).toString("hex");
  const besc = top.find((c) => c.tag === "LIST" && c.ltype === "besc");
  if (!besc) {
    warnings.push("no besc list: nothing to read.");
    return out;
  }

  const kids = readChunks(buf, besc.start, besc.end, warnings, "besc");
  const effects: { tdsp: TdspInfo }[] = [];
  const sspcs: Chunk[] = [];
  kids.forEach((k, i) => {
    if (k.tag !== "LIST") return;
    if (k.ltype === "sspc") sspcs.push(k);
    else if (k.ltype === "tdsp") {
      const parts = readChunks(buf, k.start, k.end, warnings, "tdsp");
      const entries: TdspInfo["entries"] = [];
      for (const s of parts) {
        if (s.tag !== "LIST" || s.ltype !== "tdsi") continue;
        const sub = readChunks(buf, s.start, s.end, warnings, "tdsi");
        const ix = sub.find((c) => c.tag === "tdix");
        const mn = sub.find((c) => c.tag === "tdmn");
        if (ix && mn && ix.end - ix.start >= 4) entries.push({ ix: buf.readUInt32BE(ix.start), mn: cstr(buf.subarray(mn.start, mn.end)) });
      }
      const pl = parts.find((c) => c.tag === "tdpl");
      const info: TdspInfo = { entries, pl: pl && pl.end - pl.start >= 4 ? buf.readUInt32BE(pl.start) : entries.length };
      const next = kids[i + 1];
      if (next && next.tag === "tdsn") info.name = readName(buf.subarray(next.start, next.end));
      if (entries.length === 2 && entries[0].mn === PARADE_MATCH) effects.push({ tdsp: info });
    }
  });

  if (effects.length !== sspcs.length) warnings.push(`${effects.length} effect entries but ${sspcs.length} parameter blocks.`);
  const n = Math.min(effects.length, sspcs.length);
  for (let i = 0; i < n; i++) {
    const info = effects[i].tdsp;
    const mn = info.entries[1].mn;
    const s = decodeSspc(buf, sspcs[i], warnings, `effect ${i} (${mn})`);
    const pseudo = mn.startsWith("Pseudo/");
    const first = s.params[0]?.match_name ?? "";
    if (s.params.length > 0 && !first.startsWith(mn)) warnings.push(`effect ${i}: the parameter block belongs to "${first}", not "${mn}".`);
    const instance = (info.name ?? "").replace(/^\t/, "");
    const e: DecodedEffect = {
      match_name: mn,
      instance_name: instance,
      display_name: s.display,
      pseudo,
      index: info.entries[1].ix,
      params: s.params.filter((p) => !p.match_name.endsWith(BUILTIN_MATCH)),
    };
    if (s.count !== undefined) e.param_count = s.count;
    if (pseudo) {
      const r = specOf(s.display, s.params);
      if (r.spec) e.spec = r.spec;
      if (r.problems.length > 0) e.spec_problems = r.problems;
    }
    out.effects.push(e);
  }
  return out;
}
