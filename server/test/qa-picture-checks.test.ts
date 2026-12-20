/** qa/picture-checks.mjs: the pure helpers of the smoke's picture-check steps. */
import { describe, expect, it } from "vitest";
import { inflateSync } from "node:zlib";
import {
  acceptedShortTrackProblems,
  ASK_FIRST_STAND_IN,
  askFirstGateProblems,
  callChosenCorners,
  cornerRefusalProblems,
  outlineVertexProblems,
  pictureCheckLines,
  standInNote,
  bowtieOf,
  boxCorners,
  chainFromRows,
  coveringLayers,
  encodePngRgba,
  endedEarlyRefusalProblems,
  fillStill,
  layerPointToComp,
  maxPointDistance,
  pathDeviation,
  pathPoints,
  pictureCheck,
  pictureNearTop,
  pictureProblems,
  pixelDifference,
  polygonWithTangents,
  shiftPoints,
  // @ts-expect-error plain ES module without types
} from "../../qa/picture-checks.mjs";
// The server's own conversion, to show the qa twin agrees with it where both are right.
import { layerToComp as serverLayerToComp, compToLayer } from "../src/tools/ext/comp-space.js";

describe("coveringLayers", () => {
  const stack = [
    { id: 1, name: "Screen draft outline", enabled: true, guide: true },
    { id: 2, name: "PC INSERT", enabled: true, guide: false },
    { id: 3, name: "Hidden", enabled: false, guide: false },
    { id: 4, name: "PC Draft INSERT", enabled: true, guide: false },
    { id: 5, name: "Plate", enabled: true, guide: false },
  ];
  it("names the enabled, non-guide layers above the insert: what would hide it", () => {
    expect(coveringLayers(stack, 4)).toEqual(["PC INSERT"]);
    expect(coveringLayers(stack, 2)).toEqual([]);
    expect(coveringLayers(stack, 5)).toEqual(["PC INSERT", "PC Draft INSERT"]);
  });
  it("says nothing for an insert that is not in the list", () => {
    expect(coveringLayers(stack, 99)).toEqual([]);
    expect(coveringLayers(undefined, 1)).toEqual([]);
  });
});

describe("pictureProblems", () => {
  it("accepts a well formed block and names what is wrong otherwise", () => {
    expect(pictureProblems({ verdict: "warn", checks: [{ check: "corners", verdict: "warn", summary: "x" }] })).toEqual([]);
    expect(pictureProblems(undefined)).toEqual(["there is no picture block"]);
    expect(pictureProblems({ verdict: "great", checks: [] })).toEqual(['verdict is "great"']);
    expect(pictureProblems({ verdict: "pass" })).toEqual(["checks is not a list"]);
    expect(pictureProblems({ verdict: "pass", checks: [{ verdict: "pass" }] })).toEqual(["checks[0] has no name", "checks[0] (undefined) has no summary"]);
    expect(pictureProblems({ verdict: "pass", checks: [{ check: "a", verdict: "nope", summary: "s" }] })[0]).toContain("has verdict");
  });

  it("finds a check by name and tells whether the picture keys are near the top", () => {
    const r = { ok: true, outcome: "applied", picture: { verdict: "pass", checks: [{ check: "edge", verdict: "pass", summary: "s" }] }, report_to_user: "r", zzz: 1 };
    expect(pictureCheck(r, "edge")?.verdict).toBe("pass");
    expect(pictureCheck(r, "nope")).toBeUndefined();
    expect(pictureCheck({}, "edge")).toBeUndefined();
    expect(pictureNearTop(r)).toBe(true);
    expect(pictureNearTop({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, picture: {}, report_to_user: "" })).toBe(false);
    expect(pictureNearTop(null)).toBe(false);
  });
});

describe("points", () => {
  it("measures the farthest corner and treats a broken list as infinitely far", () => {
    const want = [[0, 0], [10, 0], [10, 10], [0, 10]];
    expect(maxPointDistance(want, want)).toBe(0);
    expect(maxPointDistance(shiftPoints(want, 3, 4), want)).toBe(5);
    expect(maxPointDistance(want.slice(1), want)).toBe(Infinity);
    expect(maxPointDistance([[0, 0], [NaN, 1]], [[0, 0], [1, 1]])).toBe(Infinity);
    expect(maxPointDistance([], [])).toBe(Infinity);
  });

  it("builds box corners in the order UL UR LR LL, and a bow tie that crosses itself", () => {
    expect(boxCorners([10, 20, 30, 40])).toEqual([[10, 20], [40, 20], [40, 60], [10, 60]]);
    const c = boxCorners([0, 0, 10, 10]);
    expect(bowtieOf(c)).toEqual([c[0], c[2], c[1], c[3]]);
    // Not the same quad: the order of the points differs from a rectangle's.
    expect(bowtieOf(c)).not.toEqual(c);
  });
});

describe("the transform chain", () => {
  const rows = [
    { anchor: [150, 100, 0], position: [120, 60, 0], scale: [80, 80, 100], rotation: 25 },
    { anchor: [50, 50, 0], position: [300, 150, 0], scale: [100, 100, 100], rotation: 0 },
  ];

  it("reads rows from ExtendScript and refuses unusable ones", () => {
    const chain = chainFromRows(rows);
    expect(chain).toHaveLength(2);
    expect(chain![0].anchor).toEqual([150, 100]);
    expect(chainFromRows([])).toBeNull();
    expect(chainFromRows([{ anchor: [0, 0], position: [0, 0], scale: [100], rotation: 0 }])).toBeNull();
    expect(chainFromRows([{ anchor: [0, 0], position: [0, 0], scale: [100, 100], rotation: "a" }])).toBeNull();
  });

  it("puts the anchor at the position through the parent", () => {
    const chain = chainFromRows(rows)!;
    // The layer's anchor sits at its position in the null's space (120, 60), and the null's (50, 50) sits at (300, 150).
    expect(layerPointToComp(chain, [150, 100])).toEqual([370, 160]);
  });

  it("agrees with the server's own conversion, in both directions", () => {
    const chain = chainFromRows(rows)!;
    for (const p of [[0, 0], [300, 200], [150, 100], [42.5, 17.25]] as Array<[number, number]>) {
      const here = layerPointToComp(chain, p);
      const there = serverLayerToComp(chain as never, p);
      expect(here[0]).toBeCloseTo(there[0], 9);
      expect(here[1]).toBeCloseTo(there[1], 9);
      const back = compToLayer(chain as never, here)!;
      expect(back[0]).toBeCloseTo(p[0], 9);
      expect(back[1]).toBeCloseTo(p[1], 9);
    }
  });

  it("scales and rotates: a point 100 px right of the anchor goes down-right when turned 90 degrees clockwise", () => {
    const chain = chainFromRows([{ anchor: [0, 0], position: [10, 10], scale: [50, 50], rotation: 90 }])!;
    const p = layerPointToComp(chain, [100, 0]);
    expect(p[0]).toBeCloseTo(10, 9);
    expect(p[1]).toBeCloseTo(60, 9);
  });
});

describe("paths", () => {
  it("lists vertices and handle ends, mapped through a chain or as they are", () => {
    const path = { vertices: [[0, 0], [10, 0]], inTangents: [[-1, 0], [-2, 0]], outTangents: [[1, 0], [2, 0]] };
    expect(pathPoints(path, null)).toEqual([[0, 0], [-1, 0], [1, 0], [10, 0], [8, 0], [12, 0]]);
    const shifted = chainFromRows([{ anchor: [0, 0], position: [5, 5], scale: [100, 100], rotation: 0 }]);
    expect(pathPoints(path, shifted)[0]).toEqual([5, 5]);
  });

  it("measures how far a layer path, mapped to comp pixels, is from the comp-pixel input", () => {
    const chain = chainFromRows([{ anchor: [0, 0], position: [100, 50], scale: [200, 200], rotation: 0 }])!;
    const layerPath = { vertices: [[0, 0], [10, 0], [10, 5]], inTangents: [[0, 0], [0, 0], [-1, 0]], outTangents: [[0, 0], [1, 0], [0, 0]] };
    const input = { vertices: [[100, 50], [120, 50], [120, 60]], inTangents: [[0, 0], [0, 0], [-2, 0]], outTangents: [[0, 0], [2, 0], [0, 0]] };
    expect(pathDeviation(layerPath, chain, input)).toBeCloseTo(0, 9);
    const off = { ...input, vertices: [[100, 50], [120, 50], [121.5, 60]] };
    expect(pathDeviation(layerPath, chain, off)).toBeCloseTo(1.5, 9);
    expect(pathDeviation({ ...layerPath, vertices: layerPath.vertices.slice(1) }, chain, input)).toBe(Infinity);
  });

  it("makes a closed path of n vertices with handles along the outline", () => {
    const hex = polygonWithTangents([100, 100], 50, 6, 14);
    expect(hex.vertices).toHaveLength(6);
    expect(hex.closed).toBe(true);
    expect(hex.vertices[0]).toEqual([150, 100]);
    // At angle 0 the direction of travel is straight down the screen.
    expect(hex.outTangents[0]).toEqual([0, 14]);
    expect(hex.inTangents[0]).toEqual([0, -14]);
    for (let i = 0; i < 6; i++) expect(Math.hypot(hex.outTangents[i][0], hex.outTangents[i][1])).toBeCloseTo(14, 1);
  });
});

describe("the small PNG", () => {
  it("writes a valid RGBA PNG whose pixels read back", () => {
    const png: Buffer = encodePngRgba(3, 2, (x: number, y: number) => [x * 50, y * 100, 7, 255]);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(3);
    expect(png.readUInt32BE(20)).toBe(2);
    // The IDAT chunk: after IHDR (8 + 25 bytes), length, "IDAT", data.
    const len = png.readUInt32BE(33);
    expect(png.subarray(37, 41).toString("ascii")).toBe("IDAT");
    const raw = inflateSync(png.subarray(41, 41 + len));
    expect(raw.length).toBe((3 * 4 + 1) * 2);
    expect([...raw.subarray(1, 5)]).toEqual([0, 0, 7, 255]);
    expect([...raw.subarray(13 + 1 + 4, 13 + 1 + 8)]).toEqual([50, 100, 7, 255]);
  });

  it("makes the fill still with a dark object inside its polygon", () => {
    const s = fillStill();
    expect(s.size).toBe(256);
    expect(s.polygon).toHaveLength(4);
    expect(s.png.readUInt32BE(16)).toBe(256);
    const xs = s.polygon.map((p: number[]) => p[0]);
    expect(Math.min(...xs)).toBeLessThan(108);
    expect(Math.max(...xs)).toBeGreaterThan(148);
  });
});

describe("the ended-early steps", () => {
  const refusal = { ok: false, code: "track_quality", outcome: "not_applied", gate: { check: "ended_early", missing_s: 3, covered: { from: 0, to: 0.9 }, asked: { from: 0, to: 3.9 } }, next_steps: ["track again and join with ae_track_join"] };
  it("accepts the refusal of a short track and names what is missing from it", () => {
    expect(endedEarlyRefusalProblems(refusal)).toEqual([]);
    expect(endedEarlyRefusalProblems({ ...refusal, gate: { ...refusal.gate, check: "not_ok_share" } })).toEqual(["gate.check is \"not_ok_share\""]);
    expect(endedEarlyRefusalProblems({ ...refusal, outcome: "applied", next_steps: [] })).toEqual(["outcome is \"applied\"", "next_steps do not name ae_track_join"]);
    expect(endedEarlyRefusalProblems({ ok: false, code: "track_quality", outcome: "not_applied" })).toEqual(["there is no gate"]);
    expect(endedEarlyRefusalProblems(null)).toEqual(["there is no result"]);
  });
  it("accepts a written short track with the coverage warn, the echo and the report", () => {
    const written = { applied: true, accepted: { checks: ["weak_track"], user_instruction: "go on, it may stop" }, report_to_user: "Screen replaced. The insert covers 0-0.9 s of the shot.", picture: { verdict: "warn", checks: [{ check: "coverage", verdict: "warn", summary: "x" }] } };
    expect(acceptedShortTrackProblems(written, "go on")).toEqual([]);
    expect(acceptedShortTrackProblems({ ...written, picture: { verdict: "pass", checks: [] } }, "go on")).toEqual(["the picture has no coverage check"]);
    expect(acceptedShortTrackProblems({ ...written, accepted: undefined, report_to_user: "ok" }, "go on")).toEqual(["accepted echo undefined", "report_to_user does not say what the insert covers"]);
  });
});

describe("Ask first stand-in", () => {
  const refusal = { ok: false, code: "ask_first_draft", outcome: "not_applied" };
  const fake = (answers: any[]) => {
    const calls: any[] = [];
    return { calls, fn: async (_n: string, a: any) => (calls.push(a), answers.shift()) };
  };
  it("off: one plain call; on and learnt from the refusal: a second call with the user's words, marked and said once", async () => {
    const off = fake([{ ok: true }]);
    const st = { askFirst: false as boolean | null };
    expect(standInNote(await callChosenCorners(off.fn, "t", { a: 1 }, st))).toBe("");
    expect(off.calls).toEqual([{ a: 1 }]);
    const said: string[] = [];
    const learn = fake([{ ...refusal }, { ok: true }]);
    const un = { askFirst: null as boolean | null };
    const r = await callChosenCorners(learn.fn, "t", { a: 1 }, un, (l: string) => said.push(l));
    expect(learn.calls).toEqual([{ a: 1 }, { a: 1, accept_corners: true, user_instruction: ASK_FIRST_STAND_IN }]);
    expect(un.askFirst).toBe(true);
    expect(said).toHaveLength(1);
    expect(standInNote(r)).toMatch(/stood in for the user/);
  });
  it("known on: the words and accept_corners go with the first call; an own user_instruction is never replaced, only accept_corners is added", async () => {
    const on = fake([{ ok: true }, { ok: true }]);
    await callChosenCorners(on.fn, "t", { a: 1 }, { askFirst: true });
    await callChosenCorners(on.fn, "t", { a: 1, user_instruction: "mine" }, { askFirst: true });
    expect(on.calls).toEqual([{ a: 1, accept_corners: true, user_instruction: ASK_FIRST_STAND_IN }, { a: 1, user_instruction: "mine", accept_corners: true }]);
  });
  it("a corner refusal is not the Ask first gate, and the gate step wants ask_first_draft and ae_screen_draft", () => {
    expect(cornerRefusalProblems({ ok: false, error: "refused", outcome: "not_applied" }, 1, 1)).toEqual([]);
    expect(cornerRefusalProblems({ ok: false, code: "ask_first_draft", outcome: "not_applied" }, 1, 1)[0]).toMatch(/Ask first gate/);
    expect(cornerRefusalProblems({ ok: false, error: "refused", outcome: "not_applied" }, 1, 2)[0]).toMatch(/layers 1 -> 2/);
    expect(askFirstGateProblems({ ...refusal, next_steps: ["Make the draft: ae_screen_draft (action create)"] }, 1, 1)).toEqual([]);
    expect(askFirstGateProblems({ ...refusal, next_steps: [] }, 1, 1)[0]).toMatch(/ae_screen_draft/);
  });
});

describe("outline vertex and check lines", () => {
  const rows = [{ anchor: [0, 0], position: [0, 0], scale: [100, 100], rotation: 0 }];
  it("maps the first vertex to comp pixels and says why a read is wrong", () => {
    const ok = { count: 4, vertices: [[200, 100], [320, 90], [320, 180], [160, 180]], rows };
    expect(outlineVertexProblems(ok, [200, 100])).toEqual([]);
    expect(outlineVertexProblems({ ...ok, rows: [{ ...rows[0], position: [10, 0] }] }, [200, 100])[0]).toMatch(/10\.00 px from the null/);
    expect(outlineVertexProblems({ count: 0, vertices: [], rows, expressionEnabled: false, expressionError: "" }, [200, 100])[0]).toMatch(/0 vertices, not 4 \(expression off/);
    expect(outlineVertexProblems({ returned: null }, [1, 1])).toEqual(["the script returned nothing"]);
  });
  it("prints every check", () => {
    expect(pictureCheckLines({ verdict: "warn", checks: [{ check: "grain", verdict: "warn", summary: "flat" }, { check: "seam", verdict: "pass", summary: "ok" }] })).toBe("warn: grain=warn (flat) | seam=pass (ok)");
    expect(pictureCheckLines(undefined)).toBe("no picture block");
  });
});

describe("pixelDifference", () => {
  const image = (width: number, height: number, set: Record<string, number> = {}) => {
    const data = Buffer.alloc(width * height * 3, 100);
    for (const [at, v] of Object.entries(set)) {
      const [x, y] = at.split(",").map(Number);
      data[(y * width + x) * 3 + 1] = v;
    }
    return { width, height, channels: 3, data };
  };
  const quad = [[2, 2], [18, 2], [18, 18], [2, 18]];
  it("reports the largest difference, the pixels that differ and those over the tolerance near the outline", () => {
    const got = pixelDifference(image(30, 30), image(30, 30, { "5,2": 101, "6,2": 180, "28,28": 90 }), { tolerance: 1, quad, band: 3 });
    expect(got).toEqual({ comparable: true, max: 80, differing: 3, over: 2, nearOutline: 1 });
  });
  it("says identical images are identical", () => {
    expect(pixelDifference(image(4, 4), image(4, 4))).toEqual({ comparable: true, max: 0, differing: 0, over: 0, nearOutline: 0 });
  });
  it("does not compare images of different sizes", () => {
    expect(pixelDifference(image(4, 4), image(5, 4)).comparable).toBe(false);
  });
});
