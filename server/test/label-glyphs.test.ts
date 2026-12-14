import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";
import { drawProofOutlines } from "../src/tools/ext/comp-space.js";
import { PROOF_LABELS } from "../src/tools/ext/proof-labels.js";
import { drawGivenCornersProof } from "../src/tools/ext/screenrep.js";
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

  it("draws every fixed text the screen, draft, mask, matte, fill and patch proofs can show (the apostrophe of \"surface's\" included)", () => {
    expect(PROOF_LABELS.some((l) => l.includes("'"))).toBe(true);
    for (const l of PROOF_LABELS) expect(unsupportedChars(l), l).toEqual([]);
  });

  it("the draft's proof outline reads on a red screen: a white and a dark edge under the red", () => {
    const W = 200;
    const H = 120;
    const red = new PNG({ width: W, height: H });
    for (let i = 0; i < W * H; i++) red.data.set([255, 60, 60, 255], i * 4);
    const sink: string[] = [];
    auditGlyphs(sink);
    const out = drawGivenCornersProof(red as any, [W, H], { given: [[40, 30], [160, 30], [160, 90], [40, 90]], measured: null, givenLabel: "draft", measuredLabel: "first put here", maxSize: W });
    expect(sink).toEqual([]);
    const px = (x: number, y: number) => Array.from(out.data.subarray((y * W + x) * 4, (y * W + x) * 4 + 3));
    // On the top edge (y 30) and one pixel to each side: red line, dark inside it, white beyond; none of them the screen's own red.
    expect(px(100, 30)).toEqual([255, 60, 60]);
    expect(px(100, 31)).toEqual([0, 0, 0]);
    expect(px(100, 29)).toEqual([0, 0, 0]);
    expect(px(100, 32)).toEqual([255, 255, 255]);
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
