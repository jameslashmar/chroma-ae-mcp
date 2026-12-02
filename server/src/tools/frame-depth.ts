/**
 * server/src/tools/frame-depth.ts
 *
 * At 32 bpc, After Effects' saveFrameToPng writes every colour channel at a tenth of its value (alpha is right):
 * white comes out as 6553 of 65535, a 0.5 grey as 0.05, a colour channel by channel. It is a fixed linear factor,
 * with or without a working space, and values above 1.0 (up to 10) fit under it: measured on AE 26.2.1 (Windows)
 * and reported on AE 26.3 on Windows and macOS (issue #25). Fully transparent pixels are the exception: they hold
 * the comp's background colour at its full value at every depth ((2569, 2569, 5139, 0) for a #0a0a14 background at
 * 16 and at 32 bpc, issue #25). Every frame grab goes through here after the PNG is written, so the files the agent
 * looks at and every measurement made on them get the comp's real values back: the colour channels of every pixel
 * that is not fully transparent are multiplied by 10 and clipped at 1.0, as a 16 bpc render clips them.
 */

import * as fs from "node:fs";
import { PNG } from "pngjs";

/** saveFrameToPng's factor on colour channels at 32 bpc. */
export const FLOAT_GRAB_FACTOR = 10;

/** What snapshotFrame reports as the project's bits per channel, or null. */
export function bpcOf(hostResult: unknown): number | null {
  const b = (hostResult as { bpc?: unknown } | null | undefined)?.bpc;
  return typeof b === "number" ? b : null;
}

export const RANGE_RESTORED_NOTE =
  "32 bpc project: After Effects' saveFrameToPng writes each colour channel at a tenth of its value, so the frame was multiplied back by 10 (values above 1.0 clipped, as a 16 bpc render clips them; fully transparent pixels, which it writes at full value, are left as they are).";

/**
 * Restores a frame AE grabbed in a 32 bpc project, in place. Returns true when the file was changed. Never throws:
 * a file that cannot be read or written is left as it is (the caller's checks see what is there).
 */
export function restoreFloatGrab(pngPath: string, bpc: number | null): boolean {
  if (bpc !== 32) return false;
  try {
    const png = PNG.sync.read(fs.readFileSync(pngPath), { skipRescale: true });
    const d = png.data as unknown as Uint8Array | Uint16Array;
    const max = png.depth === 16 ? 65535 : 255;
    // The tenth of full scale AE writes for 1.0 (6553 of 65535, 25 of 255): from there up, full white.
    const top = Math.floor(max / FLOAT_GRAB_FACTOR);
    for (let i = 0; i + 3 < d.length; i += 4) {
      // Alpha 0: the comp's background colour, which AE writes unscaled at 32 bpc too.
      if (d[i + 3] === 0) continue;
      for (let c = i; c < i + 3; c++) {
        const v = d[c];
        d[c] = v >= top ? max : Math.round(v * FLOAT_GRAB_FACTOR);
      }
    }
    const out = PNG.sync.write(png as PNG, { bitDepth: png.depth === 16 ? 16 : 8, inputHasAlpha: true, colorType: 6 });
    fs.writeFileSync(pngPath, out);
    return true;
  } catch {
    return false;
  }
}
