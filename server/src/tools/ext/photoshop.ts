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
import { powershellExe } from "../../win-exe.js";
import type { ToolContext, ToolDefinition } from "../common.js";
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
    return {
      ok: true,
      file,
      backup,
      filled_px: px,
      selection: args.colour ? `the pixels within ${args.colour.hue_deg} degrees of the colour's hue inside the polygons, grown ${args.grow_px} px` : `the polygons, grown ${args.grow_px} px`,
      photoshop: done.version ?? null,
      seconds,
      next: "ae_cleanplate_setup with action 'reload' and the still's footage_id (or patch_comp_id) brings the filled still into AE; look at its before/after sheet.",
    };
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
      "Photoshop must be installed; it opens on the user's screen (or the running one is used), so ask the user first and pass user_confirmed: true. Photoshop works on a copy and closes only what it opened; while the user has the still itself open in Photoshop the call is refused (still_open_in_photoshop: they save it if it has changes to keep, close it, then call again). A clean plate from one frame suits a surface that does not change over the shot; a flickering light or a sliding reflection needs AE's own Content-Aware Fill over time (ae_caf_prep).",
    schema: AePhotoshopFillSchema,
    handler: async (args: AePhotoshopFillArgs, ctx: ToolContext) => photoshopFill(ctx, args),
  },
];
