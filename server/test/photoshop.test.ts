import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { AePhotoshopFillSchema, fillMask, fillScript, photoshopTools } from "../src/tools/ext/photoshop.js";

describe("ae_photoshop_fill", () => {
  const W = 40;
  const H = 30;
  // A dark board with a red bar across its middle (rows 12-17, columns 8-31).
  const img = { width: W, height: H, data: new Uint8Array(W * H * 4) };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const red = y >= 12 && y < 18 && x >= 8 && x < 32;
      img.data.set(red ? [220, 30, 40, 255] : [50, 50, 55, 255], (y * W + x) * 4);
    }
  }
  const box = [[[4, 4], [36, 4], [36, 26], [4, 26]]];

  it("selects the polygons, or only one colour inside them, grown by grow_px", () => {
    const all = fillMask(img, { polygons: box, grow_px: 0 });
    expect(all.px).toBe(32 * 22);
    const red = fillMask(img, { polygons: box, colour: { rgb: [230, 20, 30], hue_deg: 20, min_saturation: 0.25 }, grow_px: 0 });
    expect(red.px).toBe(24 * 6);
    const grown = fillMask(img, { polygons: box, colour: { rgb: [230, 20, 30], hue_deg: 20, min_saturation: 0.25 }, grow_px: 2 });
    // The bar grown by a disc of 2 px: 28 x 10 less its four corners' missing pixels.
    expect(grown.px).toBeGreaterThan(24 * 6);
    expect(grown.mask[10 * W + 20]).toBe(255);
    expect(grown.mask[9 * W + 20]).toBe(0);
    // Outside the polygons nothing is taken, whatever its colour.
    const narrow = fillMask(img, { polygons: [[[0, 0], [12, 0], [12, 30], [0, 30]]], colour: { rgb: [230, 20, 30], hue_deg: 20, min_saturation: 0.25 }, grow_px: 0 });
    expect(narrow.px).toBe(4 * 6);
  });

  it("writes a script that loads the mask as the selection and fills it content-aware, without dialogs", () => {
    // Real Windows paths, backslashes and all ("C:\a\still.png" in a JS string has none: \a is a, \t a TAB).
    const s = fillScript({ input: "C:\\a\\still.png", mask: "C:\\t\\mask.png", output: "C:\\t\\filled.png", done: "C:\\t\\done.json" });
    expect(s).toContain("selection.load(mdoc.channels[0]");
    expect(s).toContain('stringIDToTypeID("contentAware")');
    expect(s).toContain("DialogModes.NO");
    expect(s).toContain("ColorProfile.NONE");
    // A backslash pasted raw into an ExtendScript string is an escape, and the path breaks.
    expect(s).not.toContain("\\a\\still");
    if (process.platform === "win32") expect(s).toContain('new File("C:/a/still.png")');
  });

  it("asks for the user's yes, and refuses a missing still or one that is not a PNG before starting Photoshop", async () => {
    expect(() => AePhotoshopFillSchema.parse({ file: "x.png", polygons: box })).toThrow();
    const tool = photoshopTools[0];
    const missing = (await tool.handler(AePhotoshopFillSchema.parse({ file: path.join(os.tmpdir(), "no-such-still.png"), polygons: box, user_confirmed: true }), {} as any)) as any;
    expect(missing.ok).toBe(false);
    expect(missing.error).toBe("not_found");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ps-"));
    const jpg = path.join(dir, "still.jpg");
    fs.writeFileSync(jpg, "x");
    const notPng = (await tool.handler(AePhotoshopFillSchema.parse({ file: jpg, polygons: box, user_confirmed: true }), {} as any)) as any;
    expect(notPng.error).toBe("bad_args");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
