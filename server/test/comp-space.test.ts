/**
 * comp-space.ts: the pure twin of the comp-to-layer conversion for 2D layers (checked against hand-computed
 * values), the judgement of a read-back outline (deviation, area, frame, animated transform), the outline
 * drawing on a synthetic PNG, and the proof end to end against a scripted host. No After Effects.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import {
  applyHomography,
  boxPath,
  compToLayer,
  drawProofOutlines,
  flattenPath,
  invertHomography,
  judgeMaskProof,
  layerToComp,
  mapPath,
  maxDeviation,
  outlineOutsideFrame,
  polygonArea,
  proveMasks,
  specToPath,
  MAX_DEV_PX,
  type ChainLink,
  type ChainRead,
  type PathPoints,
  type Pt,
} from "../src/tools/ext/comp-space.js";

const tmpDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  // defaultFramesDir() follows these on every platform: the proof frames go to a temp folder, never the real data folder.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-compspace-data-"));
  tmpDirs.push(dir);
  for (const k of ["LOCALAPPDATA", "HOME", "USERPROFILE", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    savedEnv[k] = process.env[k];
    process.env[k] = dir;
  }
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const close = (a: Pt | null, b: Pt, digits = 6) => {
  expect(a).not.toBeNull();
  expect(a![0]).toBeCloseTo(b[0], digits);
  expect(a![1]).toBeCloseTo(b[1], digits);
};

// anchor (50, 50), position (200, 100), scale 200 %, rotation 90 degrees.
const LAYER: ChainLink = { anchor: [50, 50], position: [200, 100], scale: [200, 200], rotation: 90 };
// a parent: anchor (0, 0), position (10, 20), no scale or rotation.
const PARENT: ChainLink = { anchor: [0, 0], position: [10, 20], scale: [100, 100], rotation: 0 };

describe("the 2D conversion twin, against hand-computed values", () => {
  it("translation only", () => {
    const link: ChainLink = { anchor: [0, 0], position: [30, 40], scale: [100, 100], rotation: 0 };
    close(layerToComp([link], [5, 6]), [35, 46]);
    close(compToLayer([link], [35, 46]), [5, 6]);
  });

  it("scale about the anchor", () => {
    const link: ChainLink = { anchor: [10, 10], position: [100, 100], scale: [200, 50], rotation: 0 };
    // (30, 30): offset (20, 20) -> (40, 10) -> (140, 110)
    close(layerToComp([link], [30, 30]), [140, 110]);
    close(compToLayer([link], [140, 110]), [30, 30]);
  });

  it("rotation of 90 degrees is clockwise on screen (y down)", () => {
    const link: ChainLink = { anchor: [0, 0], position: [0, 0], scale: [100, 100], rotation: 90 };
    // (10, 0) turns to (0, 10)
    close(layerToComp([link], [10, 0]), [0, 10]);
    close(layerToComp([link], [0, 10]), [-10, 0]);
  });

  it("anchor, position, scale and rotation together", () => {
    // (60, 50): offset (10, 0) -> scale 2 -> (20, 0) -> rotate 90 -> (0, 20) -> + (200, 100) = (200, 120)
    close(layerToComp([LAYER], [60, 50]), [200, 120]);
    // (50, 60): offset (0, 10) -> (0, 20) -> rotate 90 -> (-20, 0) -> (180, 100)
    close(layerToComp([LAYER], [50, 60]), [180, 100]);
    close(compToLayer([LAYER], [200, 120]), [60, 50]);
    close(compToLayer([LAYER], [180, 100]), [50, 60]);
  });

  it("one parent adds the parent's transform to the layer's", () => {
    // layer maps (60, 50) to (200, 120) in the parent's space; the parent moves it by (10, 20)
    close(layerToComp([LAYER, PARENT], [60, 50]), [210, 140]);
    close(compToLayer([LAYER, PARENT], [210, 140]), [60, 50]);
  });

  it("a scaled parent scales the child's position too", () => {
    const big: ChainLink = { anchor: [0, 0], position: [0, 0], scale: [50, 50], rotation: 0 };
    close(layerToComp([LAYER, big], [60, 50]), [100, 60]);
    close(compToLayer([LAYER, big], [100, 60]), [60, 50]);
  });

  it("is None for a zero scale", () => {
    expect(compToLayer([{ anchor: [0, 0], position: [0, 0], scale: [0, 100], rotation: 0 }], [1, 1])).toBeNull();
  });

  it("round-trips a grid of points through a layer and two parents", () => {
    const chain: ChainLink[] = [LAYER, PARENT, { anchor: [5, 5], position: [300, 200], scale: [75, 120], rotation: -30 }];
    for (let x = -100; x <= 500; x += 100) {
      for (let y = -100; y <= 500; y += 100) {
        const layerPt = compToLayer(chain, [x, y]);
        close(layerToComp(chain, layerPt as Pt), [x, y], 6);
      }
    }
  });
});

describe("homography helpers", () => {
  it("invert and apply", () => {
    // layer = comp / 2 + (5, 7), no perspective: h = [0.5 0 5; 0 0.5 7; 0 0]
    const h = [0.5, 0, 5, 0, 0.5, 7, 0, 0];
    const inv = invertHomography(h) as number[];
    close(applyHomography(h, [100, 40]), [55, 27]);
    close(applyHomography(inv, [55, 27]), [100, 40]);
  });

  it("inverts a perspective map", () => {
    const h = [1.1, 0.1, 3, -0.05, 0.9, 4, 0.0004, 0.0002];
    const inv = invertHomography(h) as number[];
    for (const p of [[10, 20], [300, 40], [-50, 220]] as Pt[]) {
      const there = applyHomography(h, p) as Pt;
      close(applyHomography(inv, there), p, 6);
    }
  });
});

describe("paths", () => {
  it("builds the box paths the host builds", () => {
    expect(boxPath("rect", [10, 20, 100, 50]).vertices).toEqual([[10, 20], [110, 20], [110, 70], [10, 70]]);
    const e = boxPath("ellipse", [0, 0, 200, 100]);
    expect(e.vertices).toEqual([[100, 0], [200, 50], [100, 100], [0, 50]]);
    expect(e.outTangents[0][0]).toBeCloseTo(100 * 0.5522847498, 6);
    expect(specToPath({ shape: "path", vertices: [[0, 0], [5, 5]], closed: false })).toMatchObject({ closed: false, inTangents: [[0, 0], [0, 0]] });
    expect(specToPath({ shape: "rect" })).toBeNull();
  });

  it("maps tangents as offsets: the mapped handle end minus the mapped vertex", () => {
    const p: PathPoints = { vertices: [[0, 0], [100, 0]], inTangents: [[0, 0], [-10, 0]], outTangents: [[10, 0], [0, 0]], closed: false };
    // scale 200 %, rotation 90: a tangent (10, 0) becomes (0, 20)
    const link: ChainLink = { anchor: [0, 0], position: [0, 0], scale: [200, 200], rotation: 90 };
    const m = mapPath(p, (pt) => layerToComp([link], pt)) as PathPoints;
    close(m.vertices[1], [0, 200]);
    close(m.outTangents[0], [0, 20]);
    close(m.inTangents[1], [0, -20]);
    expect(m.inTangents[0]).toEqual([0, 0]);
  });

  it("measures the deviation over vertices and handle ends, and Infinity for another vertex count", () => {
    const a = boxPath("ellipse", [0, 0, 200, 100]);
    const b: PathPoints = { ...a, vertices: a.vertices.map((v) => [v[0] + 3, v[1]] as Pt) };
    expect(maxDeviation(b, a)).toBeCloseTo(3, 9);
    const c: PathPoints = { ...b, outTangents: b.outTangents.map((t) => [t[0], t[1] + 4] as Pt) };
    expect(maxDeviation(c, a)).toBeCloseTo(5, 9);
    expect(maxDeviation(boxPath("rect", [0, 0, 1, 1]), { ...a, vertices: a.vertices.slice(0, 3) })).toBe(Infinity);
  });

  it("flattens and measures: a 10 x 10 square is 100 px squared, an ellipse is close to pi a b", () => {
    expect(polygonArea(flattenPath(boxPath("rect", [0, 0, 10, 10])))).toBeCloseTo(100, 9);
    const area = polygonArea(flattenPath(boxPath("ellipse", [0, 0, 200, 100])));
    expect(area).toBeGreaterThan(Math.PI * 100 * 50 * 0.99);
    expect(area).toBeLessThan(Math.PI * 100 * 50 * 1.001);
  });

  it("knows an outline outside the frame, one crossing it, and one that surrounds it", () => {
    const flat = (box: number[]) => flattenPath(boxPath("rect", box));
    expect(outlineOutsideFrame(flat([1000, 1000, 50, 50]), true, 640, 360)).toBe(true);
    expect(outlineOutsideFrame(flat([600, 300, 100, 100]), true, 640, 360)).toBe(false);
    expect(outlineOutsideFrame(flat([-1000, -1000, 3000, 3000]), true, 640, 360)).toBe(false);
    // a line across the frame with both ends outside
    expect(outlineOutsideFrame([[-10, 100], [700, 100]], false, 640, 360)).toBe(false);
  });
});

// ---------- the judgement ----------

const FRAME = { width: 640, height: 360 };
const CHAIN: ChainRead = { time: 1, chain: [LAYER, PARENT], is_3d: false, camera: false, transform_animated: false, pure_2d: true, comp: { ...FRAME, duration: 4, frame_rate: 25 } };

/** What the layer holds after a correct write: the comp-space input mapped to layer pixels. */
function storedFor(input: PathPoints, chain: ChainLink[] = CHAIN.chain): PathPoints {
  return mapPath(input, (p) => compToLayer(chain, p)) as PathPoints;
}

const INPUT = boxPath("rect", [100, 100, 80, 40]);

describe("judgeMaskProof", () => {
  it("passes a mask that sits where the comp-pixel input asked, on a rotated, scaled, parented layer", () => {
    const j = judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: CHAIN, masks: [{ label: "Mask 1", readback: storedFor(INPUT), input: INPUT }] });
    expect(j.max_dev_px).toBeLessThan(0.01);
    expect(j.checks.map((c) => [c.check, c.verdict])).toEqual([["placement", "pass"], ["area", "pass"], ["in_frame", "pass"]]);
    expect(j.mapping).toBe("chain");
  });

  it("fails a mask that was written as if layer pixels were comp pixels (the bug this fixes)", () => {
    // the input numbers written straight into the layer
    const j = judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: CHAIN, masks: [{ label: "Mask 1", readback: INPUT, input: INPUT }] });
    expect(j.max_dev_px as number).toBeGreaterThan(MAX_DEV_PX);
    expect(j.checks.find((c) => c.check === "placement")?.verdict).toBe("fail");
  });

  it("the line is 1.5 px: 1.4 passes, 1.6 fails", () => {
    const shifted = (dx: number): PathPoints => storedFor({ ...INPUT, vertices: INPUT.vertices.map((v) => [v[0] + dx, v[1]] as Pt) });
    const run = (dx: number) => judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: CHAIN, masks: [{ label: "m", readback: shifted(dx), input: INPUT }] });
    expect(run(1.4).checks[0].verdict).toBe("pass");
    expect(run(1.6).checks[0].verdict).toBe("fail");
    expect(run(1.6).max_dev_px).toBeCloseTo(1.6, 2);
  });

  it("fails a speck (area under 4 px squared) and an outline entirely outside the frame in comp space", () => {
    const speck = boxPath("rect", [100, 100, 1.5, 1.5]);
    const a = judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: CHAIN, masks: [{ label: "m", readback: storedFor(speck), input: speck }] });
    expect(a.checks.find((c) => c.check === "area")?.verdict).toBe("fail");
    const far = boxPath("rect", [2000, 2000, 80, 40]);
    const b = judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: CHAIN, masks: [{ label: "m", readback: storedFor(far), input: far }] });
    expect(b.checks.find((c) => c.check === "in_frame")?.verdict).toBe("fail");
    expect(b.checks.find((c) => c.check === "placement")?.verdict).toBe("pass");
  });

  it("space layer: no placement verdict, and the speck and outside checks are warnings, never failures", () => {
    const speck = boxPath("rect", [100, 100, 1, 1]);
    const j = judgeMaskProof({ space: "layer", time: 1, frame: FRAME, chain: CHAIN, masks: [{ label: "m", readback: storedFor(speck) }] });
    expect(j.checks.find((c) => c.check === "placement")).toMatchObject({ verdict: "not_verified", not_measurable: true });
    expect(j.checks.find((c) => c.check === "area")?.verdict).toBe("warn");
    expect(j.max_dev_px).toBeNull();
    const far = judgeMaskProof({ space: "layer", time: 1, frame: FRAME, chain: CHAIN, masks: [{ label: "m", readback: storedFor(boxPath("rect", [3000, 3000, 80, 40])) }] });
    expect(far.checks.find((c) => c.check === "in_frame")?.verdict).toBe("warn");
    expect(far.checks.some((c) => c.verdict === "fail")).toBe(false);
  });

  it("an animated transform is a warn that says the mask matches at one time only", () => {
    const j = judgeMaskProof({ space: "comp", time: 1.5, frame: FRAME, chain: { ...CHAIN, transform_animated: true }, masks: [{ label: "m", readback: storedFor(INPUT), input: INPUT }] });
    expect(j.transform_animated).toBe(true);
    const c = j.checks.find((x) => x.check === "transform_animated");
    expect(c?.verdict).toBe("warn");
    expect(c?.summary).toMatch(/1\.5s only/);
    expect(c?.worst_times).toEqual([1.5]);
  });

  it("when the chain calculation and After Effects' own conversion disagree, it is not_verified, not a failure", () => {
    // After Effects' own (verified) map: the exact chain inverse as a homography; the chain read is told a wrong rotation.
    const wrongChain: ChainRead = { ...CHAIN, chain: [{ ...LAYER, rotation: 80 }, PARENT] };
    // h: comp -> layer, fitted from the true chain (affine): use three exact probes
    const src: Pt[] = [[0, 0], [1000, 0], [0, 1000]];
    const dst = src.map((p) => compToLayer(CHAIN.chain, p) as Pt);
    const a = (dst[1][0] - dst[0][0]) / 1000;
    const d = (dst[1][1] - dst[0][1]) / 1000;
    const b = (dst[2][0] - dst[0][0]) / 1000;
    const e = (dst[2][1] - dst[0][1]) / 1000;
    const h = [a, b, dst[0][0], d, e, dst[0][1], 0, 0];
    const j = judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: wrongChain, h, masks: [{ label: "m", readback: storedFor(INPUT), input: INPUT }] });
    const placement = j.checks.find((c) => c.check === "placement");
    expect(placement?.verdict).toBe("not_verified");
    expect(placement?.summary).toMatch(/disagree/);
  });

  it("a 3D layer is mapped with the homography the write verified; without one it is not drawn", () => {
    const threeD: ChainRead = { ...CHAIN, is_3d: true, pure_2d: false };
    // comp = layer * 2 + (10, 20)  =>  h (comp to layer) = [0.5 0 -5; 0 0.5 -10]
    const h = [0.5, 0, -5, 0, 0.5, -10, 0, 0];
    const layerPath = mapPath(INPUT, (p) => applyHomography(h, p)) as PathPoints;
    const ok = judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: threeD, h, masks: [{ label: "m", readback: layerPath, input: INPUT }] });
    expect(ok.mapping).toBe("homography");
    expect(ok.max_dev_px).toBeLessThan(1e-6);
    const none = judgeMaskProof({ space: "comp", time: 1, frame: FRAME, chain: threeD, masks: [{ label: "m", readback: layerPath, input: INPUT }] });
    expect(none.mapping).toBe("none");
    expect(none.checks.find((c) => c.check === "outline")?.verdict).toBe("not_verified");
    const layerSpace = judgeMaskProof({ space: "layer", time: 1, frame: FRAME, chain: threeD, masks: [{ label: "m", readback: layerPath }] });
    expect(layerSpace.checks.find((c) => c.check === "outline")?.verdict).toBe("warn");
  });
});

describe("drawing the outline", () => {
  it("puts yellow on the read-back outline and green on the input, in picture pixels (factor 0.5)", () => {
    const png = new PNG({ width: 320, height: 180 });
    png.data.fill(0);
    for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
    const readback = boxPath("rect", [100, 100, 100, 60]);
    const input = boxPath("rect", [100, 110, 100, 60]);
    drawProofOutlines(png, [{ label: "Mask 1", comp: readback, input, dev_px: 10 }], 0.5);
    const px = (x: number, y: number) => Array.from(png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3));
    // the read-back's top edge at comp y = 100 is picture y = 50, between x = 50 and 100 (away from vertex crosses)
    expect(px(75, 50)[0]).toBeGreaterThan(200);
    expect(px(75, 50)[2]).toBe(0);
    // the input's top edge: comp y = 110 -> picture y = 55, green
    expect(px(75, 55)).toEqual([40, 220, 80]);
    // a vertex cross (red) at the read-back's corner
    expect(px(50, 50)).toEqual([255, 40, 40]);
    // untouched pixel
    expect(px(250, 120)).toEqual([0, 0, 0]);
  });
});

// ---------- the proof, against a scripted host ----------

function writePng(file: string, w: number, h: number) {
  const p = new PNG({ width: w, height: h });
  for (let i = 0; i < p.data.length; i += 4) {
    p.data[i] = 30;
    p.data[i + 1] = 60;
    p.data[i + 2] = 90;
    p.data[i + 3] = 255;
  }
  fs.writeFileSync(file, PNG.sync.write(p));
}

function scriptedHost(answers: Record<string, (args: any) => unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-compspace-q-"));
  tmpDirs.push(dir);
  const calls: string[] = [];
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      calls.push(fn);
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")) || "{}");
      if (fn === "snapshotFrame") {
        writePng(args.output_path, 320, 180);
        return { ok: true, result: { path: args.output_path, width: 640, height: 360 }, durationMs: 1 };
      }
      const a = answers[fn];
      if (!a) throw new Error(`Unexpected script: ${fn}`);
      return { ok: true, result: a(args), durationMs: 1 };
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls };
}

const readout = (p: PathPoints) => ({ path: { vertices: p.vertices, inTangents: p.inTangents, outTangents: p.outTangents, closed: p.closed, truncated: false } });

describe("proveMasks", () => {
  it("renders the comp at the write's time, draws the read-back and returns a passing picture with an image", async () => {
    const { ctx, calls } = scriptedHost({ compSpaceChain: () => CHAIN, pathsRead: () => readout(storedFor(INPUT)) });
    const proof = await proveMasks({ ctx, toolName: "ae_mask", compId: 1, layer: { index: 1 }, space: "comp", time: 1, masks: [{ index: 1, label: "Mask 1", input: INPUT }] });
    expect(calls).toEqual(["compSpaceChain", "pathsRead", "snapshotFrame"]);
    expect(proof.picture.verdict).toBe("pass");
    expect(proof.picture.range).toEqual([1, 1]);
    expect(proof.max_dev_px).toBeLessThan(0.01);
    expect(proof.image?.mimeType).toBe("image/png");
    expect(proof.proof_path && fs.existsSync(proof.proof_path)).toBe(true);
    expect(proof.picture.proof_path).toBe(proof.proof_path);
    const drawn = PNG.sync.read(fs.readFileSync(proof.proof_path as string));
    expect(drawn.width).toBe(320);
    // the picture is not the blank synthetic frame any more: some pixel is yellow
    let yellow = 0;
    for (let i = 0; i < drawn.data.length; i += 4) if (drawn.data[i] === 255 && drawn.data[i + 1] === 220) yellow++;
    expect(yellow).toBeGreaterThan(50);
    expect(proof.outline_comp[0].vertices[0][0]).toBeCloseTo(100, 1);
  });

  it("a mask 5 px off in comp pixels is a fail with max_dev_px", async () => {
    const off: PathPoints = { ...INPUT, vertices: INPUT.vertices.map((v) => [v[0] + 5, v[1]] as Pt) };
    const { ctx } = scriptedHost({ compSpaceChain: () => CHAIN, pathsRead: () => readout(storedFor(off)) });
    const proof = await proveMasks({ ctx, toolName: "ae_mask", compId: 1, layer: { index: 1 }, space: "comp", time: 1, masks: [{ index: 1, label: "Mask 1", input: INPUT }] });
    expect(proof.picture.verdict).toBe("fail");
    expect(proof.max_dev_px).toBeCloseTo(5, 1);
    expect(proof.reportToUser).toMatch(/failed/);
  });

  it("with space layer the same 5 px shift cannot fail: there is no comp-pixel input", async () => {
    const { ctx } = scriptedHost({ compSpaceChain: () => CHAIN, pathsRead: () => readout(storedFor(INPUT)) });
    const proof = await proveMasks({ ctx, toolName: "ae_mask", compId: 1, layer: { index: 1 }, space: "layer", masks: [{ index: 1, label: "Mask 1" }] });
    expect(proof.picture.verdict).toBe("pass");
    expect(proof.max_dev_px).toBeNull();
    expect(proof.image).not.toBeNull();
    expect(proof.outline_comp).toHaveLength(1);
  });

  it("a proof that cannot be made is not_verified in comp space and a warn in layer space; it never throws", async () => {
    const run = async (space: "comp" | "layer") => {
      const { ctx } = scriptedHost({});
      return proveMasks({ ctx, toolName: "ae_mask", compId: 1, layer: { index: 1 }, space, time: 1, masks: [{ index: 1, label: "Mask 1" }] });
    };
    expect((await run("comp")).picture.verdict).toBe("not_verified");
    expect((await run("layer")).picture.verdict).toBe("warn");
  });
});
