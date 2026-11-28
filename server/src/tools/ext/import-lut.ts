/**
 * server/src/tools/ext/import-lut.ts
 *
 * What After Effects does to an 8-bit PNG it imports. With colour management on (a working space other than sRGB,
 * or OCIO) a PNG without a profile is taken as sRGB and converted into the working space, so values written from a
 * snapshot of a comp (which holds working-space values) come back changed: on a Rec.709 Gamma 2.4 project a value
 * of 40 came back as 51, and an edge layer made of the plate's own pixels showed as a lighter band against the
 * plate. Measured, not guessed from the profile's name: a ramp PNG (grey, red, green and blue rows) is imported
 * into a temporary comp of its size and rendered; written through the inverse of what came back, a PNG's values
 * come back as written. Per channel: a working space with other primaries also mixes the channels, which a curve
 * per channel cannot undo (`mixing` says how much).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { buildJsxCall } from "../../jsx.js";
import type { ExpectGuard, ToolContext } from "../common.js";
import { captureCompFrame, decodePngFile } from "./frames.js";
import type { RgbaImage } from "./png-utils.js";
import { beginInflight, endInflight, type WriteInfo } from "./session.js";

export interface ImportLut {
  /** What each written value (0-255) came back as, per channel. */
  forward: [Uint8Array, Uint8Array, Uint8Array];
  /** The value to write for each wanted value, per channel. */
  inverse: [Uint8Array, Uint8Array, Uint8Array];
  /** The round trip changes nothing (to a level). */
  identity: boolean;
  /** The most one channel's ramp leaked into another, levels: a curve per channel cannot undo that. */
  mixing: number;
  /** The largest miss of a wanted value after the inverse, levels (8 bits cannot hit every value of a steep curve). */
  maxError: number;
}

const ROWS = 4;

/** The probe image: 256 x 4, rows grey, red, green, blue ramps 0-255. */
export function rampPng(): PNG {
  const png = new PNG({ width: 256, height: ROWS });
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < 256; x++) {
      const o = (y * 256 + x) * 4;
      png.data[o] = y === 0 || y === 1 ? x : 0;
      png.data[o + 1] = y === 0 || y === 2 ? x : 0;
      png.data[o + 2] = y === 0 || y === 3 ? x : 0;
      png.data[o + 3] = 255;
    }
  }
  return png;
}

/** For each wanted value the written value whose round trip lands nearest (ties: the one nearest the wanted value). */
export function invertCurve(f: ArrayLike<number>): Uint8Array {
  const inv = new Uint8Array(256);
  for (let t = 0; t < 256; t++) {
    let best = t;
    let bestD = Infinity;
    for (let v = 0; v < 256; v++) {
      const d = Math.abs(f[v] - t);
      if (d < bestD || (d === bestD && Math.abs(v - t) < Math.abs(best - t))) {
        bestD = d;
        best = v;
      }
    }
    inv[t] = best;
  }
  return inv;
}

/** The curves from a render of the ramp (the image AE rendered, the probe's size). */
export function lutFromRender(img: RgbaImage): ImportLut {
  if (img.width < 256 || img.height < ROWS) throw new Error(`the probe rendered at ${img.width} x ${img.height}, not 256 x ${ROWS}`);
  const at = (x: number, y: number, c: number) => img.data[(y * img.width + x) * 4 + c];
  const forward = [0, 1, 2].map((c) => {
    const f = new Uint8Array(256);
    for (let v = 0; v < 256; v++) f[v] = at(v, c + 1, c);
    return f;
  }) as [Uint8Array, Uint8Array, Uint8Array];
  let mixing = 0;
  for (let c = 0; c < 3; c++) {
    for (let v = 0; v < 256; v++) {
      for (let o = 0; o < 3; o++) if (o !== c) mixing = Math.max(mixing, at(v, c + 1, o));
    }
  }
  const inverse = forward.map((f) => invertCurve(f)) as [Uint8Array, Uint8Array, Uint8Array];
  let identity = true;
  let maxError = 0;
  for (let c = 0; c < 3; c++) {
    for (let v = 0; v < 256; v++) {
      if (Math.abs(forward[c][v] - v) > 1) identity = false;
      maxError = Math.max(maxError, Math.abs(forward[c][inverse[c][v]] - v));
    }
  }
  return { forward, inverse, identity, mixing, maxError };
}

/** The identity: what is used when the probe cannot run. */
export function identityLut(): ImportLut {
  const id = new Uint8Array(256);
  for (let v = 0; v < 256; v++) id[v] = v;
  return { forward: [id, id, id], inverse: [id, id, id], identity: true, mixing: 0, maxError: 0 };
}

const cache = new Map<string, ImportLut>();

/** Forget measured curves (tests). */
export function clearImportLutCache(): void {
  cache.clear();
}

export interface ProbeEnv {
  ctx: ToolContext;
  opId: string;
  toolName: string;
  framesDir: string;
  expect: ExpectGuard;
  /** The write the probe happens inside (its own steps are registered under it). */
  note: WriteInfo;
  /** What the curves depend on: the project, its working space, depth and linearizing. */
  key: string;
}

async function mutate<T>(env: ProbeEnv, tag: string, host: string, args: unknown): Promise<T> {
  const id = `${env.opId}_${tag}`;
  beginInflight({ ...env.note, opId: id });
  try {
    const res = await env.ctx.bridge.evalRaw<T>({ id, script: buildJsxCall(host, args), label: `${env.toolName} ${tag}`, mutates: true, toolName: env.toolName });
    return res.result;
  } finally {
    endInflight(id);
  }
}

/**
 * The curves for this project's settings, measured once per settings (a ramp imported, rendered, removed again).
 * Never throws: a probe that fails gives the identity and says why.
 */
export async function measureImportLut(env: ProbeEnv): Promise<{ lut: ImportLut; measured: boolean; error?: string; leftover?: string }> {
  const known = cache.get(env.key);
  if (known) return { lut: known, measured: true };
  const file = path.join(env.framesDir, `import_probe_${Date.now().toString(36)}.png`);
  let made: { comp_id?: number; item_id?: number } | null = null;
  let leftover: string | undefined;
  let out: { lut: ImportLut; measured: boolean; error?: string } = { lut: identityLut(), measured: false };
  try {
    fs.mkdirSync(env.framesDir, { recursive: true });
    fs.writeFileSync(file, PNG.sync.write(rampPng()));
    made = await mutate<{ comp_id: number; item_id: number }>(env, "probe", "occluderProbeBegin", { file, expect: env.expect });
    if (!made || typeof made.comp_id !== "number") throw new Error("AE returned no probe comp");
    const shot = await captureCompFrame({ ctx: env.ctx, opId: env.opId, compId: made.comp_id, time: 0, frameIndex: 900001, framesDir: env.framesDir, toolName: env.toolName });
    let img: RgbaImage;
    try {
      img = decodePngFile(shot.path);
    } finally {
      fs.rmSync(shot.path, { force: true });
    }
    const lut = lutFromRender(img);
    cache.set(env.key, lut);
    out = { lut, measured: true };
  } catch (err) {
    out = { lut: identityLut(), measured: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (made && typeof made.comp_id === "number") {
      try {
        await mutate(env, "probe_end", "occluderProbeEnd", { comp_id: made.comp_id, item_id: made.item_id, expect: env.expect });
      } catch (err) {
        leftover = `The probe comp "_chroma_import_probe_comp" (id ${made.comp_id}) and its image were not removed: ${err instanceof Error ? err.message : String(err)}. Delete them in the Project panel.`;
      }
    }
    fs.rmSync(file, { force: true });
  }
  return leftover ? { ...out, leftover } : out;
}
