/**
 * server/src/tools/ext/photoshop.ts
 *
 * ae_photoshop_fill: Photoshop's Content-Aware Fill on a still, driven by script, for the clean plates and patches
 * After Effects cannot paint itself. AE's own Content-Aware Fill has no scripting API (ae_caf_prep leaves its one click
 * to the user), and ae_inpaint_plate fills in Node, by diffusion or patches: on the HD neon sign plate a flat board
 * over the old letters looked pasted on. Photoshop's fill is the one artists use for a still clean plate, and Edit >
 * Fill > Content-Aware runs from ExtendScript.
 *
 * The still is a PNG on disk (ae_cleanplate_setup with source 'still' renders one and reloads it after). The
 * selection is the polygons given, or the pixels of one colour inside them (a neon's lit tubes), grown by grow_px:
 * computed here, written as a grey mask PNG, loaded in Photoshop as the selection. The original is kept beside it.
 * Photoshop opens on the user's screen (or the running one is used), so the call needs user_confirmed: ask first.
 * It fills a private copy in a temporary folder and closes only what it opened; a still the user has open in Photoshop
 * is refused, since Photoshop would hand back that document (unsaved work and all) for the script to fill and close.
 * Windows drives it through its COM object, macOS through AppleScript's "do javascript".
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { z } from "zod";
import { overallVerdict, withPicture, type PictureBlock, type PictureCheck } from "../../picture-verdict.js";
import { attachImages, proofImagePart } from "../../proof-image.js";
import { powershellExe } from "../../win-exe.js";
import type { ToolContext, ToolDefinition } from "../common.js";
import { blit, createCanvas, cropImage, drawLabel, encodePng, resizeArea, scaleNearest, type RgbaImage } from "./png-utils.js";
import { LABELS_PHOTOSHOP_SHEET } from "./proof-labels.js";
import { rasterizePolygon } from "./region-math.js";
import { hueSat } from "./screenfg-math.js";

const r2 = (v: number): number => Math.round(v * 100) / 100;

const Point = z.array(z.number().finite()).length(2);

export const AePhotoshopFillSchema = z.object({
  file: z.string().min(1).describe("The still to fill, a PNG (ae_cleanplate_setup's still_path). It is filled in place; the original is kept as '<name>.before_fill.png' ('.before_fill-2.png', '-3' ... when that name is taken)."),
  polygons: z
    .array(z.array(Point).min(3))
    .min(1)
    .max(20)
    .describe("Where to fill, in the still's own px (a comp-sized still: comp px at its frame). Their union is the selection, unless colour narrows it."),
  colour: z
    .object({
      rgb: z.array(z.number().min(0).max(255)).length(3).describe("The colour to take out, 0-255 (a neon's lit tube, a logo)."),
      hue_deg: z.number().min(1).max(90).default(25).describe("How far in hue a pixel may be and still be that colour. Default 25."),
      min_saturation: z.number().min(0).max(1).default(0.25).describe("The least saturation (HSV) such a pixel has. Default 0.25."),
    })
    .optional()
    .describe("Only the pixels of this colour inside the polygons are filled (grown by grow_px to take their glow and edge), so the surface round them is kept for Photoshop to sample from."),
  grow_px: z.number().min(0).max(60).default(4).describe("How far the selection grows, px: a lit tube's glow on the board round it, an antialiased edge. Default 4."),
  user_confirmed: z.literal(true).describe("Photoshop opens on the user's screen (or the open one is used). Ask the user first and pass true only when they agreed."),
  timeout_seconds: z.number().min(20).max(600).default(240).describe("How long to wait for Photoshop, seconds (its first start takes about 40 s). Default 240."),
});

export type AePhotoshopFillArgs = z.infer<typeof AePhotoshopFillSchema>;

/** The selection as a 0/255 mask: the polygons, narrowed to one colour when given, grown by `grow` px. */
export function fillMask(img: { width: number; height: number; data: Uint8Array | Buffer }, a: Pick<AePhotoshopFillArgs, "polygons" | "colour" | "grow_px">): { mask: Uint8Array; px: number } {
  const { width: w, height: h } = img;
  const inside = new Uint8Array(w * h);
  for (const poly of a.polygons) {
    const m = rasterizePolygon(w, h, poly as Array<[number, number]>, 0);
    for (let i = 0; i < w * h; i++) if (m[i] >= 0.5) inside[i] = 1;
  }
  let sel = inside;
  if (a.colour) {
    const want = hueSat(a.colour.rgb[0] / 255, a.colour.rgb[1] / 255, a.colour.rgb[2] / 255).hue;
    sel = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      if (!inside[i]) continue;
      const hs = hueSat(img.data[i * 4] / 255, img.data[i * 4 + 1] / 255, img.data[i * 4 + 2] / 255);
      let dh = Math.abs(hs.hue - want) % 360;
      if (dh > 180) dh = 360 - dh;
      if (hs.sat >= a.colour.min_saturation && dh <= a.colour.hue_deg) sel[i] = 1;
    }
  }
  // Grown by a disc of grow_px (an exact distance transform, see growSelection).
  const g = Math.round(a.grow_px);
  const mask = new Uint8Array(w * h);
  let px = 0;
  if (g === 0) {
    for (let i = 0; i < w * h; i++) if (sel[i]) mask[i] = 255;
  } else {
    const grown = growSelection(sel, w, h, g);
    for (let i = 0; i < w * h; i++) if (grown[i]) mask[i] = 255;
  }
  for (let i = 0; i < w * h; i++) if (mask[i]) px++;
  return { mask, px };
}

/**
 * `sel` grown by a disc of radius g: a pixel is on when a selected pixel lies within Euclidean distance g (dx*dx+dy*dy <= g*g),
 * the same set as stamping a disc of offsets on every selected pixel, but in O(w*h) by the exact squared distance transform
 * of Felzenszwalb and Huttenlocher (two separable 1-D passes), not O(selected * g^2) on Node's event loop.
 */
export function growSelection(sel: Uint8Array, w: number, h: number, g: number): Uint8Array {
  const INF = 1e20;
  const d = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = sel[i] ? 0 : INF;
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const out1 = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  const pass = (len: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s: number;
      for (;;) {
        const p = v[k];
        s = (f[q] + q * q - (f[p] + p * p)) / (2 * q - 2 * p);
        if (s <= z[k] && k > 0) k--;
        else break;
      }
      if (s <= z[k]) {
        // k is 0 and the new parabola is below the first everywhere: it replaces it.
        v[0] = q;
        z[0] = -INF;
        z[1] = INF;
        continue;
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < q) k++;
      out1[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
    }
  };
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = d[y * w + x];
    pass(h);
    for (let y = 0; y < h; y++) d[y * w + x] = out1[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = d[y * w + x];
    pass(w);
    for (let x = 0; x < w; x++) d[y * w + x] = out1[x];
  }
  const out = new Uint8Array(w * h);
  const r2g = g * g;
  for (let i = 0; i < w * h; i++) if (d[i] <= r2g) out[i] = 1;
  return out;
}

/**
 * Makes sure the still's current bytes are kept beside it, and returns the path. '<name>.before_fill.png' when free or
 * already holding exactly these bytes; else '<name>.before_fill-2.png', '-3'... A backup is created exclusively ('wx') and
 * never overwritten: a still re-rendered at the same path keeps its new original, a user's own file of that name is left.
 */
export function backUpStill(file: string): string {
  const bytes = fs.readFileSync(file);
  const base = file.replace(/\.png$/i, "");
  for (let n = 1; n < 10_000; n++) {
    const cand = n === 1 ? `${base}.before_fill.png` : `${base}.before_fill-${n}.png`;
    try {
      fs.writeFileSync(cand, bytes, { flag: "wx" });
      return cand;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      if (fs.readFileSync(cand).equals(bytes)) return cand;
    } catch {
      // unreadable (a directory?): try the next name
    }
  }
  throw new Error("too many .before_fill backups beside the still");
}

/**
 * The ExtendScript Photoshop runs: refuse when the user has the still open, else open a private copy of it (`input`),
 * load the mask as the selection, Content-Aware Fill, save the result to `output`, report. It closes only the two
 * documents it opened itself: app.open of a file Photoshop already has open hands back the user's document, so the
 * user's own file is never opened here.
 */
export function fillScript(job: { still: string; input: string; mask: string; output: string; done: string }): string {
  // A path as an ExtendScript string: forward slashes, and nothing past ASCII (\uXXXX instead). The script is a file
  // without a BOM, which ExtendScript reads in the system code page (cp1252, MacRoman...), so "İşler" written as
  // UTF-8 would reach Photoshop as "Ä°ÅŸler"; U+2028 would even end the string in ES3.
  const q = (s: string) =>
    JSON.stringify(s.split(path.sep).join("/")).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return `#target photoshop
(function () {
  // A JSON string. A control character (a CR or a TAB in an error text) becomes a space: raw, it breaks the JSON.
  function str(s) {
    s = String(s);
    var out = "";
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (c === "\\\\" || c === '"') out += "\\\\" + c;
      else if (s.charCodeAt(i) < 32) out += " ";
      else out += c;
    }
    return '"' + out + '"';
  }
  var res = { ok: false, error: "", open: false };
  var prev = app.displayDialogs;
  app.displayDialogs = DialogModes.NO;
  var doc = null, mdoc = null;
  // The user's own still open in Photoshop (maybe with unsaved work) is left as it is: the fill reaches only the file.
  try {
    var still = new File(${q(job.still)}).fsName.toLowerCase();
    for (var k = 0; k < app.documents.length; k++) {
      var p = "";
      try { p = app.documents[k].fullName.fsName.toLowerCase(); } catch (e1) { p = ""; }
      if (p === still) res.open = true;
    }
  } catch (e4) {}
  if (res.open) {
    res.error = "the still is open in Photoshop";
  } else {
    try {
      mdoc = app.open(new File(${q(job.mask)}));
      if (mdoc.mode !== DocumentMode.GRAYSCALE) mdoc.changeMode(ChangeMode.GRAYSCALE);
      doc = app.open(new File(${q(job.input)}));
      if (doc.width.as("px") !== mdoc.width.as("px") || doc.height.as("px") !== mdoc.height.as("px")) throw new Error("the mask is not the still's size");
      app.activeDocument = doc;
      doc.selection.load(mdoc.channels[0], SelectionType.REPLACE, false);
      var d = new ActionDescriptor();
      d.putEnumerated(charIDToTypeID("Usng"), charIDToTypeID("FlCn"), stringIDToTypeID("contentAware"));
      d.putBoolean(stringIDToTypeID("contentAwareColorAdaptationFill"), true);
      d.putUnitDouble(charIDToTypeID("Opct"), charIDToTypeID("#Prc"), 100);
      d.putEnumerated(charIDToTypeID("Md  "), charIDToTypeID("BlnM"), charIDToTypeID("Nrml"));
      executeAction(charIDToTypeID("Fl  "), d, DialogModes.NO);
      doc.selection.deselect();
      // Saved untagged, as AE rendered it: an embedded profile would make AE read the colours otherwise.
      try { doc.colorProfileType = ColorProfile.NONE; } catch (e0) {}
      var opts = new PNGSaveOptions();
      opts.compression = 1;
      doc.saveAs(new File(${q(job.output)}), opts, true, Extension.LOWERCASE);
      res = { ok: true, width: doc.width.as("px"), height: doc.height.as("px"), version: app.version };
    } catch (e) {
      res = { ok: false, error: String(e) + " (line " + e.line + ")", open: false };
    }
  }
  // Only the copy and the mask, both opened above from the work folder.
  try { if (doc) doc.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {}
  try { if (mdoc) mdoc.close(SaveOptions.DONOTSAVECHANGES); } catch (e3) {}
  app.displayDialogs = prev;
  var f = new File(${q(job.done)});
  f.encoding = "UTF-8";
  f.open("w");
  f.write(res.ok ? '{"ok":true,"width":' + res.width + ',"height":' + res.height + ',"version":' + str(res.version) + "}" : '{"ok":false,"open_in_photoshop":' + String(res.open === true) + ',"error":' + str(res.error) + "}");
  f.close();
})();
`;
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      resolve({ code: error ? ((error as NodeJS.ErrnoException & { code?: number }).code as unknown as number) ?? 1 : 0, out: String(stdout), err: String(stderr || (error ? error.message : "")) });
    });
  });
}

/** Whether Photoshop can be driven here: its COM class on Windows, its app on macOS. */
async function photoshopThere(): Promise<boolean> {
  if (process.platform === "win32") {
    const r = await run("reg", ["query", "HKCR\\Photoshop.Application"], 15_000);
    return r.code === 0;
  }
  if (process.platform === "darwin") {
    const r = await run("mdfind", ["kMDItemCFBundleIdentifier == 'com.adobe.Photoshop'"], 15_000);
    return r.out.trim().length > 0;
  }
  return false;
}

/** An fs error's code only (its message carries paths). */
function fsCode(e: unknown): string {
  const c = (e as NodeJS.ErrnoException | null)?.code;
  return typeof c === "string" ? c : "an error";
}

// ---------- what the fill did, measured on the returned still ----------
//
// Photoshop hands back a still; nothing says the hole now looks like the surroundings or that the object is gone.
// Four checks, all in Node on the PNG (no Photoshop, no AE): the seam along the hole's boundary, the fill's colour and
// grain against a ring round it, and how much of the ORIGINAL pixels' structure is still inside the hole. The limits
// below are first guesses to be tuned on real fills, not measured ones.

/** Pixels outside the hole before the ring starts, and where it ends. */
export const FILL_RING_NEAR_PX = 3;
export const FILL_RING_FAR_PX = 16;
/** The seam is compared with the plate's own pixel-to-pixel change in the band FILL_REF_NEAR_PX..FILL_REF_FAR_PX outside the hole. */
export const FILL_REF_NEAR_PX = 4;
export const FILL_REF_FAR_PX = 10;
/** Across-boundary change over the plate's own change: a seam above the warn ratio shows, above the fail ratio is plain. */
export const FILL_SEAM_WARN_RATIO = 1.8;
export const FILL_SEAM_FAIL_RATIO = 3.5;
/** The plate's own change is never taken as less than this (levels, 0-255), so a flat wall does not turn a 1-level step into a seam. */
export const FILL_SEAM_REF_FLOOR = 1.5;
/** An across-boundary change under this many levels is never called a seam. */
export const FILL_SEAM_MIN_LEVELS = 4;
/** Mean absolute difference per channel (levels) between the fill and the ring. */
export const FILL_COLOUR_WARN_LEVELS = 12;
export const FILL_COLOUR_FAIL_LEVELS = 28;
/** Grain (local residual, RMS) of the fill over the ring's: under the low limits the fill is too flat, over the high limits too busy. */
export const FILL_GRAIN_LOW_WARN = 0.6;
export const FILL_GRAIN_LOW_FAIL = 0.35;
export const FILL_GRAIN_HIGH_WARN = 1.8;
export const FILL_GRAIN_HIGH_FAIL = 3;
/** A ring grain under this (levels) is a plate with no grain to compare: the check is listed as not measurable. */
export const FILL_GRAIN_MIN_RING_LEVELS = 1;
/**
 * Texture: the same ratio at a coarser scale (residual of the pixel against its 7 x 7 mean). Soft footage (an upscaled
 * SD plate, a lawn) has almost no 3 x 3 grain but plenty of texture a few pixels wide, so a smooth fill reads as flat
 * only at this scale. Same limits as the grain; the ring needs at least FILL_TEXTURE_MIN_RING_LEVELS of it.
 */
export const FILL_TEXTURE_RADIUS = 3;
export const FILL_TEXTURE_MIN_RING_LEVELS = 1;
/** Correlation of the before and after structure inside the hole at or above which the object is still there (fail) or mostly there (warn). */
export const FILL_ORIGINAL_FAIL_CORR = 0.85;
export const FILL_ORIGINAL_WARN_CORR = 0.6;
/** Share of the hole that must have changed by more than FILL_CHANGED_LEVELS: under it the hole is left as it was. */
export const FILL_MIN_CHANGED_SHARE = 0.2;
export const FILL_CHANGED_LEVELS = 3;
/** Pixels a region needs to be measured at all. */
const FILL_MIN_PIXELS = 16;

const lumaOf = (img: RgbaImage): Float32Array => {
  const n = img.width * img.height;
  const g = new Float32Array(n);
  for (let i = 0; i < n; i++) g[i] = 0.2126 * img.data[i * 4] + 0.7152 * img.data[i * 4 + 1] + 0.0722 * img.data[i * 4 + 2];
  return g;
};

/** Mean of a (2r+1)^2 window, edges clamped, by summed rows and columns. */
function boxMean(g: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += g[y * w + Math.min(w - 1, Math.max(0, x + k))];
      tmp[y * w + x] = sum / (2 * r + 1);
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += tmp[Math.min(h - 1, Math.max(0, y + k)) * w + x];
      out[y * w + x] = sum / (2 * r + 1);
    }
  }
  return out;
}

const countOf = (m: Uint8Array): number => {
  let n = 0;
  for (let i = 0; i < m.length; i++) if (m[i]) n++;
  return n;
};

/** Pixels of `a` that are not in `b`. */
const minus = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const o = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) if (a[i] && !b[i]) o[i] = 1;
  return o;
};

const invert = (a: Uint8Array): Uint8Array => {
  const o = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) o[i] = a[i] ? 0 : 1;
  return o;
};

/** `region` without the pixels whose 3 x 3 window leaves it (for a residual that stays inside the region). */
const eroded = (region: Uint8Array, w: number, h: number, r = 1): Uint8Array => minus(region, growSelection(invert(region), w, h, r));

/** RMS of the 3 x 3 residual (pixel minus its window's mean) over `region`, in levels; null under FILL_MIN_PIXELS pixels. */
function grainOf(g: Float32Array, mean3: Float32Array, region: Uint8Array): number | null {
  let n = 0;
  let sum = 0;
  for (let i = 0; i < region.length; i++) {
    if (!region[i]) continue;
    const d = g[i] - mean3[i];
    sum += d * d;
    n++;
  }
  return n < FILL_MIN_PIXELS ? null : Math.sqrt(sum / n);
}

export interface FillMeasure {
  hole_px: number;
  /** Mean |change| across the hole boundary in the filled still, levels. */
  seam_levels: number;
  /** The plate's own mean |change| between neighbouring pixels a few px outside the hole, levels. */
  reference_levels: number;
  seam_ratio: number;
  /** Mean per-channel |fill mean - ring mean|, levels; null when there is no ring. */
  colour_diff_levels: number | null;
  fill_grain: number | null;
  ring_grain: number | null;
  grain_ratio: number | null;
  /** Local detail at the coarser scale (residual against the 7 x 7 mean, levels) of the fill and of the ring round it. */
  fill_texture: number | null;
  ring_texture: number | null;
  texture_ratio: number | null;
  /** Correlation of the before and after structure inside the hole (-1..1); null when the original had no structure there. */
  original_correlation: number | null;
  changed_share: number;
}

/**
 * Measures a fill: `before` and `after` are the still as it was and as Photoshop returned it (same size), `hole` is
 * the selection as 0/1 per pixel. Pure; throws on a size mismatch.
 */
export function measureFill(before: RgbaImage, after: RgbaImage, hole: Uint8Array): FillMeasure {
  const w = after.width;
  const h = after.height;
  if (before.width !== w || before.height !== h || hole.length !== w * h) throw new Error("the still changed size");
  const gb = lumaOf(before);
  const ga = lumaOf(after);
  const holePx = countOf(hole);
  // (a) The seam: across the boundary in the filled still, against the plate's own change a few px outside.
  let seamSum = 0;
  let seamN = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!hole[i]) continue;
      if (x > 0 && !hole[i - 1]) (seamSum += Math.abs(ga[i] - ga[i - 1])), seamN++;
      if (x < w - 1 && !hole[i + 1]) (seamSum += Math.abs(ga[i] - ga[i + 1])), seamN++;
      if (y > 0 && !hole[i - w]) (seamSum += Math.abs(ga[i] - ga[i - w])), seamN++;
      if (y < h - 1 && !hole[i + w]) (seamSum += Math.abs(ga[i] - ga[i + w])), seamN++;
    }
  }
  const band = minus(growSelection(hole, w, h, FILL_REF_FAR_PX), growSelection(hole, w, h, FILL_REF_NEAR_PX));
  let refSum = 0;
  let refN = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!band[i]) continue;
      if (x < w - 1 && band[i + 1]) (refSum += Math.abs(ga[i] - ga[i + 1])), refN++;
      if (y < h - 1 && band[i + w]) (refSum += Math.abs(ga[i] - ga[i + w])), refN++;
    }
  }
  const seam = seamN > 0 ? seamSum / seamN : 0;
  const ref = refN > 0 ? refSum / refN : 0;
  // (b) Colour and grain of the fill against the ring round it.
  const ring = minus(growSelection(hole, w, h, FILL_RING_FAR_PX), growSelection(hole, w, h, FILL_RING_NEAR_PX));
  let colour: number | null = null;
  const ringPx = countOf(ring);
  if (ringPx >= FILL_MIN_PIXELS && holePx >= FILL_MIN_PIXELS) {
    const fm = [0, 0, 0];
    const rm = [0, 0, 0];
    for (let i = 0; i < hole.length; i++) {
      for (let c = 0; c < 3; c++) {
        if (hole[i]) fm[c] += after.data[i * 4 + c];
        if (ring[i]) rm[c] += after.data[i * 4 + c];
      }
    }
    colour = (Math.abs(fm[0] / holePx - rm[0] / ringPx) + Math.abs(fm[1] / holePx - rm[1] / ringPx) + Math.abs(fm[2] / holePx - rm[2] / ringPx)) / 3;
  }
  const mean3 = boxMean(ga, w, h, 1);
  let fillRegion = eroded(hole, w, h);
  if (countOf(fillRegion) < FILL_MIN_PIXELS) fillRegion = hole;
  let ringRegion = eroded(ring, w, h);
  if (countOf(ringRegion) < FILL_MIN_PIXELS) ringRegion = ring;
  const fillGrain = grainOf(ga, mean3, fillRegion);
  const ringGrain = grainOf(ga, mean3, ringRegion);
  const meanT = boxMean(ga, w, h, FILL_TEXTURE_RADIUS);
  let fillRegionT = eroded(hole, w, h, FILL_TEXTURE_RADIUS);
  if (countOf(fillRegionT) < FILL_MIN_PIXELS) fillRegionT = fillRegion;
  let ringRegionT = eroded(ring, w, h, FILL_TEXTURE_RADIUS);
  if (countOf(ringRegionT) < FILL_MIN_PIXELS) ringRegionT = ringRegion;
  const fillTexture = grainOf(ga, meanT, fillRegionT);
  const ringTexture = grainOf(ga, meanT, ringRegionT);
  const textureRatio = fillTexture !== null && ringTexture !== null && ringTexture >= FILL_TEXTURE_MIN_RING_LEVELS ? fillTexture / ringTexture : null;
  const grainRatio = fillGrain !== null && ringGrain !== null && ringGrain >= FILL_GRAIN_MIN_RING_LEVELS ? fillGrain / ringGrain : null;
  // (c) How much of the original's structure is still in the hole: correlation of both stills' detail (pixel minus its 9 x 9 mean).
  const hb = boxMean(gb, w, h, 4);
  const ha = boxMean(ga, w, h, 4);
  let n = 0;
  let sb = 0;
  let sa = 0;
  let changed = 0;
  for (let i = 0; i < hole.length; i++) {
    if (!hole[i]) continue;
    n++;
    sb += gb[i] - hb[i];
    sa += ga[i] - ha[i];
    const dr = Math.max(Math.abs(after.data[i * 4] - before.data[i * 4]), Math.abs(after.data[i * 4 + 1] - before.data[i * 4 + 1]), Math.abs(after.data[i * 4 + 2] - before.data[i * 4 + 2]));
    if (dr > FILL_CHANGED_LEVELS) changed++;
  }
  let corr: number | null = null;
  if (n >= FILL_MIN_PIXELS) {
    const mb = sb / n;
    const ma = sa / n;
    let cov = 0;
    let vb = 0;
    let va = 0;
    for (let i = 0; i < hole.length; i++) {
      if (!hole[i]) continue;
      const db = gb[i] - hb[i] - mb;
      const da = ga[i] - ha[i] - ma;
      cov += db * da;
      vb += db * db;
      va += da * da;
    }
    // Detail under 1 level (RMS) in the original is a flat object: nothing to correlate with.
    if (Math.sqrt(vb / n) >= 1 && va > 0) corr = cov / Math.sqrt(vb * va);
    else if (Math.sqrt(vb / n) >= 1 && va === 0) corr = 0;
  }
  const r3 = (v: number): number => Math.round(v * 1000) / 1000;
  return {
    hole_px: holePx,
    seam_levels: r3(seam),
    reference_levels: r3(ref),
    seam_ratio: r3(seam / Math.max(ref, FILL_SEAM_REF_FLOOR)),
    colour_diff_levels: colour === null ? null : r3(colour),
    fill_grain: fillGrain === null ? null : r3(fillGrain),
    ring_grain: ringGrain === null ? null : r3(ringGrain),
    grain_ratio: grainRatio === null ? null : r3(grainRatio),
    fill_texture: fillTexture === null ? null : r3(fillTexture),
    ring_texture: ringTexture === null ? null : r3(ringTexture),
    texture_ratio: textureRatio === null ? null : r3(textureRatio),
    original_correlation: corr === null ? null : r3(corr),
    changed_share: n > 0 ? r3(changed / n) : 0,
  };
}

/** The five checks of a measured fill (seam, colour, grain, texture, original_remains), as picture checks. */
export function fillChecks(m: FillMeasure): PictureCheck[] {
  const checks: PictureCheck[] = [];
  const unmeasurable = (check: string, summary: string): PictureCheck => ({ check, verdict: "not_verified", summary, not_measurable: true });
  // seam
  if (m.hole_px < FILL_MIN_PIXELS) {
    checks.push(unmeasurable("seam", "The filled region is too small to measure a seam."));
  } else {
    const v = m.seam_levels < FILL_SEAM_MIN_LEVELS ? "pass" : m.seam_ratio > FILL_SEAM_FAIL_RATIO ? "fail" : m.seam_ratio > FILL_SEAM_WARN_RATIO ? "warn" : "pass";
    checks.push({ check: "seam", verdict: v, summary: `The change across the fill's boundary is ${m.seam_levels} levels against ${m.reference_levels} levels between neighbouring pixels just outside it (ratio ${m.seam_ratio}${v === "pass" ? "" : `, limit ${v === "fail" ? FILL_SEAM_FAIL_RATIO : FILL_SEAM_WARN_RATIO}`}).` });
  }
  // colour
  if (m.colour_diff_levels === null) {
    checks.push(unmeasurable("colour", "There is no ring round the fill to compare its colour with."));
  } else {
    const v = m.colour_diff_levels > FILL_COLOUR_FAIL_LEVELS ? "fail" : m.colour_diff_levels > FILL_COLOUR_WARN_LEVELS ? "warn" : "pass";
    checks.push({ check: "colour", verdict: v, summary: `The fill's mean colour is ${m.colour_diff_levels} levels from the ring round it (warn above ${FILL_COLOUR_WARN_LEVELS}, fail above ${FILL_COLOUR_FAIL_LEVELS}).` });
  }
  // grain (the finest scale, 3 x 3)
  if (m.grain_ratio === null) {
    const fine = m.ring_grain !== null && m.ring_grain < FILL_GRAIN_MIN_RING_LEVELS;
    checks.push(unmeasurable("grain", fine ? `The surroundings have almost no pixel-level grain (${m.ring_grain} levels) to compare the fill with${m.texture_ratio !== null ? "; the texture check compares the coarser detail" : ""}.` : "The fill or its ring is too small to measure grain."));
  } else {
    const g = m.grain_ratio;
    const v = g < FILL_GRAIN_LOW_FAIL || g > FILL_GRAIN_HIGH_FAIL ? "fail" : g < FILL_GRAIN_LOW_WARN || g > FILL_GRAIN_HIGH_WARN ? "warn" : "pass";
    checks.push({ check: "grain", verdict: v, summary: `The fill's grain is ${g} times the surroundings' (${m.fill_grain} against ${m.ring_grain} levels)${v === "pass" ? "" : g < 1 ? ": too flat for this plate" : ": busier than this plate"}.` });
  }
  // texture (the coarser scale, 7 x 7)
  if (m.texture_ratio === null) {
    checks.push(unmeasurable("texture", m.ring_texture !== null && m.ring_texture < FILL_TEXTURE_MIN_RING_LEVELS ? "The surroundings have no grain or texture to compare the fill with." : "The fill or its ring is too small to measure texture."));
  } else {
    const t = m.texture_ratio;
    const v = t < FILL_GRAIN_LOW_FAIL || t > FILL_GRAIN_HIGH_FAIL ? "fail" : t < FILL_GRAIN_LOW_WARN || t > FILL_GRAIN_HIGH_WARN ? "warn" : "pass";
    const what = t < 1 ? "smoother" : "busier";
    checks.push({
      check: "texture",
      verdict: v,
      summary: v === "pass" ? `The fill's local detail is ${t} times the surroundings' (${m.fill_texture} against ${m.ring_texture} levels).` : `The fill is ${what} than its surroundings (${m.fill_texture} vs ${m.ring_texture} levels of local detail, ratio ${t}).`,
    });
  }
  // original remains
  if (m.changed_share < FILL_MIN_CHANGED_SHARE) {
    checks.push({ check: "original_remains", verdict: "fail", summary: `Only ${Math.round(m.changed_share * 100)}% of the hole changed: the original object is still there.` });
  } else if (m.original_correlation === null) {
    checks.push({ check: "original_remains", verdict: "pass", summary: `${Math.round(m.changed_share * 100)}% of the hole changed; the original had no detail inside it to compare.` });
  } else {
    const c = m.original_correlation;
    const v = c >= FILL_ORIGINAL_FAIL_CORR ? "fail" : c >= FILL_ORIGINAL_WARN_CORR ? "warn" : "pass";
    checks.push({ check: "original_remains", verdict: v, summary: `The fill's detail matches the original object's by ${c} (fail at ${FILL_ORIGINAL_FAIL_CORR}, warn at ${FILL_ORIGINAL_WARN_CORR}); ${Math.round(m.changed_share * 100)}% of the hole changed${v === "pass" ? "" : ": the object is still mostly in place"}.` });
  }
  return checks;
}

/**
 * The part of a fill's answer that says what was checked, built from the checks themselves: the ones that passed are
 * named, the ones that could not be measured are named as not measured. Never claims a match a check did not make.
 */
export function fillPassedPhrase(checks: PictureCheck[]): string {
  const label: Record<string, string> = { seam: "seam", colour: "colour", grain: "grain", texture: "texture", original_remains: "the original object's detail gone from the hole" };
  const name = (c: PictureCheck): string => label[c.check] ?? c.check;
  const list = (xs: string[]): string => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const passed = checks.filter((c) => c.verdict === "pass" && c.not_measurable !== true).map(name);
  const skipped = checks.filter((c) => c.not_measurable === true).map((c) => c.check);
  const parts: string[] = [];
  parts.push(passed.length > 0 ? `these checks passed: ${list(passed)}` : "no check passed");
  if (skipped.length > 0) parts.push(`not measured: ${list(skipped)}`);
  return parts.join("; ");
}

/** The picture block of a measured fill. */
export function fillPicture(m: FillMeasure, proofPath?: string): PictureBlock {
  const checks = fillChecks(m);
  return { verdict: overallVerdict(checks), checks, ...(proofPath ? { proof_path: proofPath } : {}) };
}

/** Before, after and after with the hole's outline side by side, cropped round the hole; written to `outPath` (a PNG at most 1024 px wide). */
export function writeFillProof(before: RgbaImage, after: RgbaImage, hole: Uint8Array, outPath: string): string {
  const w = after.width;
  const h = after.height;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!hole[y * w + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) {
    x0 = 0;
    y0 = 0;
    x1 = w - 1;
    y1 = h - 1;
  }
  const margin = Math.max(24, Math.round(0.5 * Math.max(x1 - x0 + 1, y1 - y0 + 1)));
  const cx0 = Math.max(0, x0 - margin);
  const cy0 = Math.max(0, y0 - margin);
  const cx1 = Math.min(w, x1 + 1 + margin);
  const cy1 = Math.min(h, y1 + 1 + margin);
  const cw = cx1 - cx0;
  const ch = cy1 - cy0;
  // The outline: hole pixels with a neighbour outside the hole, in magenta, on a copy of the filled still.
  const outlined = new PNG({ width: w, height: h });
  Buffer.from(after.data.buffer, after.data.byteOffset, w * h * 4).copy(outlined.data);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!hole[i]) continue;
      const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 || !hole[i - 1] || !hole[i + 1] || !hole[i - w] || !hole[i + w];
      if (edge) outlined.data.set([255, 0, 255, 255], i * 4);
    }
  }
  const TILE = 330;
  const tiles = [before, after, outlined].map((img) => {
    const crop = cropImage(img, cx0, cy0, cw, ch);
    const up = Math.min(4, Math.floor(TILE / Math.max(cw, ch)));
    if (up >= 2) return scaleNearest(crop, cw * up, ch * up);
    const k = Math.min(1, TILE / Math.max(cw, ch));
    return resizeArea(crop, Math.max(1, Math.round(cw * k)), Math.max(1, Math.round(ch * k)));
  });
  const gap = 6;
  const label = 14;
  const tw = tiles[0].width;
  const th = tiles[0].height;
  const sheet = createCanvas(tw * 3 + gap * 4, th + label + gap * 2, [24, 24, 24, 255]);
  const names = LABELS_PHOTOSHOP_SHEET;
  tiles.forEach((t, i) => {
    blit(sheet, t, gap + i * (tw + gap), gap + label);
    drawLabel(sheet, names[i], gap + i * (tw + gap), gap, 1, [255, 255, 255, 255], [24, 24, 24, 255]);
  });
  fs.writeFileSync(outPath, encodePng(sheet));
  return outPath;
}

/** The selection as 0/1 per pixel. */
const holeOf = (mask: Uint8Array): Uint8Array => {
  const o = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) if (mask[i]) o[i] = 1;
  return o;
};

const FILL_KIND = "content_aware";

/** Measures the fill on the still Photoshop returned, writes the proof next to it, and returns the result through withPicture. Never throws: a failed measurement is `not_verified`. */
function measuredFill(result: Record<string, unknown>, before: PNG, file: string, mask: Uint8Array, px: number, backup: string): Record<string, unknown> {
  let picture: PictureBlock;
  try {
    const after = PNG.sync.read(fs.readFileSync(file));
    const hole = holeOf(mask);
    const measure = measureFill(before, after, hole);
    let proof: string | undefined;
    try {
      proof = writeFillProof(before, after, hole, `${file.replace(/\.png$/i, "")}.fill_check.png`);
    } catch {
      proof = undefined;
    }
    picture = fillPicture(measure, proof);
    result.fill_measure = measure;
  } catch (e) {
    picture = { verdict: "not_verified", checks: [{ check: "fill_measure", verdict: "not_verified", summary: `The filled still could not be measured: ${e instanceof Error ? e.message : String(e)}` }] };
  }
  const first = picture.checks.find((c) => c.verdict === "fail") ?? picture.checks.find((c) => c.verdict === "not_verified" && c.not_measurable !== true) ?? picture.checks.find((c) => c.verdict === "warn");
  const head = `Photoshop's Content-Aware Fill (not Generative Fill) filled ${px} px of the still`;
  const report =
    picture.verdict === "pass"
      ? `${head}; measured on the still, ${fillPassedPhrase(picture.checks)}. Look at the proof image before calling the removal done.`
      : picture.verdict === "warn"
        ? `${head}; the measurement found a warning: ${first ? first.summary : "see picture.checks"} Look at the proof image.`
        : `${head}, but the measurement did not pass: ${first ? first.summary : "see picture.checks"} The original is kept at ${backup}; do not report the removal as done.`;
  const out = withPicture(result, picture, report);
  if (out.ok === false) out.message = `The still was filled (Photoshop's Content-Aware Fill) and its original is kept at ${backup}, but the measurement of the fill did not pass. Do not report the removal as done: tell the user what report_to_user says, then fill again with other polygons or paint the still, or stop.`;
  const part = proofImagePart(picture.proof_path);
  return attachImages(out, part ? [part] : []);
}

async function photoshopFill(_ctx: ToolContext, args: AePhotoshopFillArgs): Promise<Record<string, unknown>> {
  const file = path.resolve(args.file);
  if (!fs.existsSync(file)) return { ok: false, error: "not_found", message: `No file at ${file}.` };
  if (path.extname(file).toLowerCase() !== ".png") return { ok: false, error: "bad_args", message: "The still must be a PNG (ae_cleanplate_setup's still is one)." };
  if (!(await photoshopThere())) return { ok: false, error: "unavailable", message: "Photoshop is not installed here (no COM class on Windows, no app on macOS): fill with ae_inpaint_plate, or paint the still by hand and reload it." };
  const png = PNG.sync.read(fs.readFileSync(file));
  const { mask, px } = fillMask(png, args);
  if (px === 0) return { ok: false, error: "bad_args", message: args.colour ? "No pixel of that colour inside the polygons: nothing to fill." : "The polygons cover no pixel of the still." };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-psfill-"));
  try {
    const maskPath = path.join(work, "mask.png");
    const mpng = new PNG({ width: png.width, height: png.height });
    for (let i = 0; i < mask.length; i++) mpng.data.set([mask[i], mask[i], mask[i], 255], i * 4);
    fs.writeFileSync(maskPath, PNG.sync.write(mpng));
    // Photoshop opens this private copy, never the user's file (see fillScript).
    const inputPath = path.join(work, "still.png");
    fs.copyFileSync(file, inputPath);
    const outPath = path.join(work, "filled.png");
    const donePath = path.join(work, "done.json");
    const jsxPath = path.join(work, "fill.jsx");
    fs.writeFileSync(jsxPath, fillScript({ still: file, input: inputPath, mask: maskPath, output: outPath, done: donePath }), "utf8");
    const t0 = Date.now();
    const timeoutMs = args.timeout_seconds * 1000;
    let ran: { code: number | null; out: string; err: string };
    if (process.platform === "win32") {
      const ps = `$ErrorActionPreference = 'Stop'; $ps = New-Object -ComObject Photoshop.Application; $null = $ps.DoJavaScriptFile('${jsxPath.replace(/'/g, "''")}')`;
      ran = await run(powershellExe(), ["-NoProfile", "-NonInteractive", "-Command", ps], timeoutMs);
    } else {
      // AppleScript gives up on an app's reply after 2 minutes unless told otherwise (error -1712; Photoshop goes on
      // filling): it waits as long as the call does, as the COM call on Windows does.
      ran = await run(
        "osascript",
        [
          "-e",
          `with timeout of ${Math.ceil(args.timeout_seconds)} seconds`,
          "-e",
          `tell application id "com.adobe.Photoshop" to do javascript (file (POSIX file ${JSON.stringify(jsxPath)}))`,
          "-e",
          "end timeout",
        ],
        timeoutMs
      );
    }
    const seconds = r2((Date.now() - t0) / 1000);
    let done: { ok: boolean; error?: string; open_in_photoshop?: boolean; width?: number; height?: number; version?: string } | null = null;
    try {
      done = JSON.parse(fs.readFileSync(donePath, "utf8"));
    } catch {
      done = null;
    }
    if (done?.open_in_photoshop === true) {
      return {
        ok: false,
        error: "still_open_in_photoshop",
        message: `The still is open in Photoshop (${path.basename(file)}), maybe with unsaved work, so it was left alone: ask the user to save it there if it has changes the fill should keep, close it, then call again. Nothing was changed.`,
        seconds,
      };
    }
    if (!done || !done.ok || !fs.existsSync(outPath)) {
      return { ok: false, error: "photoshop_failed", message: `Photoshop did not fill the still${done?.error ? `: ${done.error}` : ran.err ? `: ${ran.err.trim().slice(0, 400)}` : ""}. Nothing was changed.`, seconds };
    }
    // The still's current bytes kept beside it (never over an existing backup), then the filled one over it.
    // Photoshop has finished by now; its output is in the work folder, which is removed below whatever happens here.
    let backup: string;
    try {
      backup = backUpStill(file);
    } catch (e) {
      return {
        ok: false,
        error: "backup_failed",
        message: `Photoshop filled the copy, but the original could not be kept beside the still (${fsCode(e)}), so the still was NOT replaced: it is as it was, and no backup was made. Photoshop's result was removed with its work folder. Call again once the still's folder is writable.`,
        seconds,
      };
    }
    // Written beside the still, then renamed over it: a copy that fails half way never leaves a partial still.
    const incoming = `${file}.chroma-fill-tmp`;
    try {
      fs.copyFileSync(outPath, incoming);
      fs.renameSync(incoming, file);
    } catch (e) {
      try {
        fs.rmSync(incoming, { force: true });
      } catch {
        // left behind: named in the message
      }
      return {
        ok: false,
        error: "write_failed",
        message: `Photoshop filled the copy, but the filled still could not be put in place (${fsCode(e)}), so the still was NOT replaced: it is as it was. Its original is also kept at ${backup}. Photoshop's result was removed with its work folder. Call again.`,
        backup,
        seconds,
      };
    }
    const result: Record<string, unknown> = {
      ok: true,
      file,
      backup,
      fill_kind: FILL_KIND,
      filled_px: px,
      selection: args.colour ? `the pixels within ${args.colour.hue_deg} degrees of the colour's hue inside the polygons, grown ${args.grow_px} px` : `the polygons, grown ${args.grow_px} px`,
      photoshop: done.version ?? null,
      seconds,
      undo: { backup_file: backup },
      next: "ae_cleanplate_setup with action 'reload' and the still's footage_id (or patch_comp_id) brings the filled still into AE; look at its before/after sheet.",
    };
    return measuredFill(result, png, file, mask, px, backup);
  } finally {
    // Gone whatever happened (it holds a copy of the still). A Photoshop still busy after a timeout may hold a file in it.
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch {
      // left for the system to clear
    }
  }
}

export const photoshopTools: ToolDefinition<any>[] = [
  {
    name: "ae_photoshop_fill",
    description:
      "This runs Content-Aware Fill, not Generative Fill. There is no generative fill in this server. " +
      "Fills part of a still with Photoshop's Content-Aware Fill, driven by script (Edit > Fill > Content-Aware, colour adaptation on), for a clean plate After Effects cannot paint: AE's own Content-Aware Fill has no scripting, and ae_inpaint_plate's fill in Node can look pasted on over a textured surface. " +
      "The still is a PNG on disk, usually ae_cleanplate_setup's (source 'still'); the selection is the polygons in its px, or only the pixels of one colour inside them (a neon's lit tubes, a logo), grown by grow_px for a glow or an edge. It is filled in place, the original kept as '<name>.before_fill.png' ('.before_fill-2.png', '-3' ... when that name is taken); then ae_cleanplate_setup action 'reload' brings it into AE, tracked as the patch is. " +
      "Photoshop must be installed; it opens on the user's screen (or the running one is used), so ask the user first and pass user_confirmed: true. Photoshop works on a copy and closes only what it opened; while the user has the still itself open in Photoshop the call is refused (still_open_in_photoshop: they save it if it has changes to keep, close it, then call again). The result says fill_kind: \"content_aware\". After the fill comes back it is measured on the returned still, in Node: the seam along the hole's boundary against the plate's own pixel-to-pixel change just outside it, the fill's mean colour and grain against a ring round it, and how much of the original object's detail is still inside the hole. The answer carries `picture` (verdict, checks, proof_path) and `report_to_user`, and the proof (before, after, after with the hole outlined) is also returned as an image; a failed or unverified measurement gives ok:false, code picture_check_failed with the filled still kept and its original at `backup` (undo.backup_file): do not report the removal as done. A pass means the numbers were fine, not that it looks right: look at the proof. The limits are first guesses. A clean plate from one frame suits a surface that does not change over the shot; a flickering light or a sliding reflection needs AE's own Content-Aware Fill over time (ae_caf_prep).",
    schema: AePhotoshopFillSchema,
    handler: async (args: AePhotoshopFillArgs, ctx: ToolContext) => photoshopFill(ctx, args),
  },
];
