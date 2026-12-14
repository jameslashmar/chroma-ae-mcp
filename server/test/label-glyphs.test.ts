import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";
import { drawProofOutlines } from "../src/tools/ext/comp-space.js";
import { auditGlyphs, drawLabel, textWidth, unsupportedChars } from "../src/tools/ext/png-utils.js";

afterEach(() => auditGlyphs(null));

describe("the label font", () => {
  it("draws every character of the proof labels (a missing glyph leaves a hole in the text)", () => {
    const labels = [
      "yellow = mask as stored, green = input (comp pixels)",
      "yellow = mask as stored (comp pixels)",
      "PC Box: 0.25 px off",
      "0.16s: 83% of the outline on an edge (green on, red off)",
      "BEFORE t=0.5 AFTER + HOLE OUTLINE",
      "#3 f30 1.20s UL UR LR LL SNAPPED",
    ];
    for (const l of labels) expect(unsupportedChars(l), l).toEqual([]);
  });

  it("reports a character the font cannot draw, and draws lowercase as capitals", () => {
    expect(unsupportedChars("a~b")).toEqual(["~"]);
    const lower = new PNG({ width: 80, height: 14 });
    const upper = new PNG({ width: 80, height: 14 });
    drawLabel(lower, "mask px", 0, 0, 1, [255, 255, 255, 255], [0, 0, 0, 255]);
    drawLabel(upper, "MASK PX", 0, 0, 1, [255, 255, 255, 255], [0, 0, 0, 255]);
    expect(Buffer.compare(lower.data, upper.data)).toBe(0);
    expect(textWidth("abc", 1)).toBe(textWidth("ABC", 1));
  });

  it("the mask proof draws only characters the font has", () => {
    const sink: string[] = [];
    auditGlyphs(sink);
    const png = new PNG({ width: 320, height: 180 });
    const path = { vertices: [[10, 10], [60, 10], [60, 40]] as number[][], inTangents: [[0, 0], [0, 0], [0, 0]] as number[][], outTangents: [[0, 0], [0, 0], [0, 0]] as number[][], closed: true };
    drawProofOutlines(png, [{ label: "PC Box", comp: path as any, input: path as any, dev_px: 0.2 }], 1);
    expect(sink).toEqual([]);
  });
});
