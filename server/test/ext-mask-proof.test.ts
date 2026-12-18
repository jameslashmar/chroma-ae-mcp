/**
 * ae_mask and ae_path_write with space "comp": what is sent to the host, the refusals, and the proof that follows
 * the write (picture verdict, max_dev_px, transform_animated, proof image). The host is scripted: no After Effects.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { takeImages } from "../src/proof-image.js";
import type { ToolContext } from "../src/tools/common.js";
import type { ChainLink, ChainRead } from "../src/tools/ext/comp-space.js";
import { AeMaskSchema, masksTools } from "../src/tools/ext/masks.js";
import { AePathWriteSchema, pathsTools } from "../src/tools/ext/paths.js";

const tmpDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-maskproof-data-"));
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

const expectArg = { project_path: "<unsaved>" };
const mask = masksTools.find((t) => t.name === "ae_mask")!;
const pathWrite = pathsTools.find((t) => t.name === "ae_path_write")!;

const LINK: ChainLink = { anchor: [0, 0], position: [100, 50], scale: [50, 50], rotation: 0 };
const chainRead = (animated = false): ChainRead => ({ time: 1, chain: [LINK], is_3d: false, camera: false, transform_animated: animated, pure_2d: true, comp: { width: 1920, height: 1080, duration: 4, frame_rate: 25 } });

// comp box [300, 150, 200, 100] on that layer is layer box [400, 200, 400, 200]
const RECT_LAYER = [[400, 200], [800, 200], [800, 400], [400, 400]];

function scripted(answer: (fn: string, args: any) => unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-maskproof-q-"));
  tmpDirs.push(dir);
  const calls: Array<{ fn: string; args: any }> = [];
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")) || "{}");
      calls.push({ fn, args });
      if (fn === "checkGuard") return { ok: true, result: { ok: true, project_path: "<unsaved>", comp_id: 1, comp_is_valid: true, dirty: false }, durationMs: 1 };
      if (fn === "snapshotFrame") {
        const p = new PNG({ width: 320, height: 180 });
        p.data.fill(60);
        fs.writeFileSync(args.output_path, PNG.sync.write(p));
        return { ok: true, result: { path: args.output_path, width: 1920, height: 1080 }, durationMs: 1 };
      }
      return { ok: true, result: answer(fn, args), durationMs: 1 };
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls };
}

const maskState = (verts: number[][]) => ({
  count: 1,
  masks: [{ index: 1, name: "Window", mode: "add", inverted: false, feather: [0, 0], opacity: 100, expansion: 0, vertices: 4, closed: true, box: [Math.min(...verts.map((v) => v[0])), Math.min(...verts.map((v) => v[1])), Math.max(...verts.map((v) => v[0])), Math.max(...verts.map((v) => v[1]))] }],
});

const readout = (verts: number[][]) => ({ path: { vertices: verts, inTangents: verts.map(() => [0, 0]), outTangents: verts.map(() => [0, 0]), closed: true, truncated: false } });

function maskScript(opts: { stored?: number[][]; animated?: boolean; space?: "comp" | "layer" } = {}) {
  const stored = opts.stored ?? RECT_LAYER;
  const comp = opts.space !== "layer";
  let wrote = false;
  const s = scripted((fn) => {
    if (fn === "maskList") return wrote ? maskState(stored) : { count: 0, masks: [] };
    if (fn === "maskEdit") {
      wrote = true;
      return {
        added: [{ index: 1, name: "Window" }],
        changed: [],
        removed: [],
        duplicated: [],
        moved: [],
        unsupported: [],
        warnings: [],
        count: 1,
        ...(comp ? { space: "comp", space_time: 1, transform_animated: opts.animated === true, converted: { add: [{ shape: "rect", box: [400, 200, 400, 200] }], set: [] }, conversion: { model: "affine", probes: 20, probe_batches: 2, round_trip_max_px: 0, h: [2, 0, -200, 0, 2, -100, 0, 0] } } : {}),
      };
    }
    if (fn === "compSpaceChain") return chainRead(opts.animated);
    if (fn === "pathsRead") return readout(stored);
    return {};
  });
  return s;
}

const args = (extra: Record<string, unknown> = {}) => AeMaskSchema.parse({ comp_id: 1, layer: { index: 1 }, add: [{ shape: "rect", box: [300, 150, 200, 100], name: "Window" }], space: "comp", time: 1, expect: expectArg, ...extra });

describe("ae_mask space comp", () => {
  it("sends space and time to the host, then proves the placement and returns the image", async () => {
    const { ctx, calls } = maskScript();
    const out = (await mask.handler(args(), ctx)) as any;
    const edit = calls.find((c) => c.fn === "maskEdit")!;
    expect(edit.args).toMatchObject({ space: "comp", time: 1 });
    // the read-back for the receipt comes before the proof, in a separate call
    expect(calls.map((c) => c.fn).filter((f) => ["maskList", "maskEdit", "compSpaceChain", "pathsRead", "snapshotFrame"].includes(f))).toEqual(["maskList", "maskEdit", "maskList", "compSpaceChain", "pathsRead", "snapshotFrame"]);
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("pass");
    expect(out.max_dev_px).toBeLessThan(0.01);
    expect(out.space).toBe("comp");
    expect(out.proof_time).toBe(1);
    expect(out.transform_animated).toBe(false);
    expect(out.picture.checks.map((c: any) => c.check)).toEqual(["placement", "area", "in_frame"]);
    expect(fs.existsSync(out.proof_path)).toBe(true);
    expect(out.picture.proof_path).toBe(out.proof_path);
    expect(takeImages(out)).toHaveLength(1);
    expect(out.receipt.matches).toBe(true);
    expect(out.outline_comp[0].vertices[0]).toEqual([300, 150]);
    // the picture keys come first
    expect(Object.keys(out).slice(0, 4)).toEqual(["ok", "outcome", "applied", "picture"]);
  });

  it("a mask that landed 5 comp pixels off is picture_check_failed, applied, with the checkpoint", async () => {
    const off = RECT_LAYER.map((v) => [v[0] + 10, v[1]]);
    const { ctx } = maskScript({ stored: off });
    const out = (await mask.handler(args(), ctx)) as any;
    expect(out).toMatchObject({ ok: false, code: "picture_check_failed", outcome: "applied", applied: true });
    expect(out.picture.verdict).toBe("fail");
    expect(out.max_dev_px).toBeCloseTo(5, 1);
    expect(out.picture.checks.find((c: any) => c.check === "placement").verdict).toBe("fail");
    expect(out.report_to_user).toMatch(/failed/);
    expect(takeImages(out)).toHaveLength(1);
  });

  it("an animated transform is a warn, ok stays true and the result says transform_animated", async () => {
    const { ctx } = maskScript({ animated: true });
    const out = (await mask.handler(args(), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.transform_animated).toBe(true);
    expect(out.picture.verdict).toBe("warn");
    expect(out.picture.checks.find((c: any) => c.check === "transform_animated").summary).toMatch(/1s only/);
  });

  it("the write itself comes back as an after-write check: a wrong read-back box is in the receipt, not thrown", async () => {
    const { ctx } = maskScript({ stored: RECT_LAYER.map((v) => [v[0] * 2, v[1] * 2]) });
    const out = (await mask.handler(args(), ctx)) as any;
    expect(out.receipt.matches).toBe(false);
    expect(out.receipt.mismatches[0].path).toMatch(/box/);
  });
});

describe("ae_mask in layer pixels (the default)", () => {
  it("sends no space, still draws the outline in comp pixels, and a deviation cannot fail it", async () => {
    const { ctx, calls } = maskScript({ space: "layer" });
    const out = (await mask.handler(AeMaskSchema.parse({ comp_id: 1, layer: { index: 1 }, add: [{ shape: "rect", box: [400, 200, 400, 200], name: "Window" }], expect: expectArg }), ctx)) as any;
    expect(calls.find((c) => c.fn === "maskEdit")!.args.space).toBeUndefined();
    expect(out.ok).toBe(true);
    expect(out.space).toBe("layer");
    expect(out.max_dev_px).toBeUndefined();
    expect(out.picture.verdict).toBe("pass");
    expect(out.outline_comp[0].vertices[0]).toEqual([300, 150]);
    expect(takeImages(out)).toHaveLength(1);
  });

  it("a speck or an outline outside the frame is a warn", async () => {
    const speck = [[400, 200], [401, 200], [401, 201], [400, 201]];
    const { ctx } = maskScript({ space: "layer", stored: speck });
    const out = (await mask.handler(AeMaskSchema.parse({ comp_id: 1, layer: { index: 1 }, add: [{ shape: "rect", box: [400, 200, 1, 1], name: "Window" }], expect: expectArg }), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("warn");
    expect(out.picture.checks.find((c: any) => c.check === "area").verdict).toBe("warn");
  });

  it("a call that changes no shape has no proof", async () => {
    const { ctx, calls } = scripted((fn) => {
      if (fn === "maskList") return { count: 1, masks: [{ index: 1, name: "A", mode: "add", inverted: false, feather: [0, 0], opacity: 100, expansion: 0, vertices: 4, closed: true, box: [0, 0, 1, 1] }] };
      if (fn === "maskEdit") return { added: [], changed: [{ index: 1, name: "A", final_index: 1 }], removed: [], duplicated: [], moved: [], unsupported: [], warnings: [], count: 1 };
      return {};
    });
    const out = (await mask.handler(AeMaskSchema.parse({ comp_id: 1, layer: { index: 1 }, set: [{ mask: { index: 1 }, opacity: 50 }], expect: expectArg }), ctx)) as any;
    expect(out.picture).toBeUndefined();
    expect(calls.map((c) => c.fn)).not.toContain("snapshotFrame");
  });

  it("a proof that fails to render is a warn in layer space and never an error", async () => {
    const { ctx } = scripted((fn) => {
      if (fn === "maskList") return { count: 0, masks: [] };
      if (fn === "maskEdit") return { added: [{ index: 1, name: "Window" }], changed: [], removed: [], duplicated: [], moved: [], unsupported: [], warnings: [], count: 1 };
      throw new Error("host went away");
    });
    const out = (await mask.handler(AeMaskSchema.parse({ comp_id: 1, layer: { index: 1 }, add: [{ shape: "rect", box: [0, 0, 10, 10] }], expect: expectArg }), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("warn");
  });
});

describe("descriptions and schemas", () => {
  it("say layer pixels versus comp pixels, the snapshot scale, and which space to use for coordinates read off a picture", () => {
    for (const t of [mask, pathWrite]) {
      expect(t.description).toMatch(/LAYER pixels|layer pixels/);
      expect(t.description).toMatch(/COMP/);
      expect(t.description).toMatch(/`scale`/);
      expect(t.description).toMatch(/space "comp"/);
      expect(t.description).toMatch(/ae_snapshot_frame/);
      expect(t.description).toMatch(/picture_check_failed/);
    }
    expect(JSON.stringify((AeMaskSchema as any).toJSONSchema?.() ?? {})).toBeTruthy();
  });

  it("space defaults to layer (absent) and only layer or comp are accepted", () => {
    expect(AeMaskSchema.parse({ comp_id: 1, layer: { index: 1 }, add: [{ shape: "rect", box: [0, 0, 1, 1] }], expect: expectArg }).space).toBeUndefined();
    expect(AeMaskSchema.safeParse({ comp_id: 1, layer: { index: 1 }, add: [{ shape: "rect", box: [0, 0, 1, 1] }], space: "screen", expect: expectArg }).success).toBe(false);
  });
});

describe("ae_path_write space comp", () => {
  const target = { layer: { index: 1 }, mask: { index: 1 } };
  const SQUARE_COMP = { vertices: [[300, 150], [500, 150], [500, 250], [300, 250]], closed: true };

  it("is refused for a shape target, for any operation but set, and for a dry run: nothing is sent", async () => {
    const base = { comp_id: 1, expect: expectArg, space: "comp" };
    expect(AePathWriteSchema.safeParse({ ...base, target: { layer: { index: 1 }, shape: {} }, operation: "set", path: SQUARE_COMP }).success).toBe(false);
    expect(AePathWriteSchema.safeParse({ ...base, target, operation: "reverse" }).success).toBe(false);
    expect(AePathWriteSchema.safeParse({ ...base, target, operation: "set", path: SQUARE_COMP, dry_run: true }).success).toBe(false);
    expect(AePathWriteSchema.safeParse({ ...base, target, operation: "set", path: SQUARE_COMP }).success).toBe(true);
    expect(AePathWriteSchema.safeParse({ comp_id: 1, expect: expectArg, target: { layer: { index: 1 }, shape: {} }, operation: "reverse" }).success).toBe(true);
  });

  function pathScript(stored: number[][]) {
    let wrote = false;
    return scripted((fn) => {
      if (fn === "pathsRead") {
        return { kind: "mask", layer: { index: 1, id: 7, name: "Plate" }, mask: { index: 1, name: "Mask 1" }, path: { closed: true, vertexCount: 4, vertices: wrote ? stored : [[0, 0], [1, 0], [1, 1], [0, 1]], inTangents: [[0, 0], [0, 0], [0, 0], [0, 0]], outTangents: [[0, 0], [0, 0], [0, 0], [0, 0]], truncated: false }, feather_points: 0, numKeys: wrote ? 1 : 0, key_times: wrote ? [1] : [], expression: { enabled: false, text: "", error: "" } };
      }
      if (fn === "pathsApply") {
        wrote = true;
        return {
          kind: "mask",
          layer: { index: 1, id: 7, name: "Plate" },
          mask: { index: 1, name: "Mask 1" },
          wrote: "value",
          previous_vertex_count: 4,
          vertex_count: 4,
          closed: true,
          space: "comp",
          space_time: 1,
          transform_animated: false,
          converted_path: { vertices: RECT_LAYER, inTangents: RECT_LAYER.map(() => [0, 0]), outTangents: RECT_LAYER.map(() => [0, 0]), closed: true },
          conversion: { model: "affine", probes: 12, probe_batches: 2, h: [2, 0, -200, 0, 2, -100, 0, 0] },
        };
      }
      if (fn === "compSpaceChain") return chainRead();
      return {};
    });
  }

  it("the receipt compares with the layer-pixel path the host wrote, and the proof compares with the comp-pixel input", async () => {
    const { ctx, calls } = pathScript(RECT_LAYER);
    const out = (await pathWrite.handler(AePathWriteSchema.parse({ comp_id: 1, target, operation: "set", path: { vertices: [[300, 150], [500, 150], [500, 250], [300, 250]] }, space: "comp", time: 1, expect: expectArg }), ctx)) as any;
    const apply = calls.find((c) => c.fn === "pathsApply")!;
    expect(apply.args).toMatchObject({ space: "comp", time: 1 });
    expect(apply.args.path.vertices[0]).toEqual([300, 150]);
    expect(out.receipt.matches).toBe(true);
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("pass");
    expect(out.max_dev_px).toBeLessThan(0.01);
    expect(takeImages(out)).toHaveLength(1);
  });

  it("a path that landed in the wrong place is picture_check_failed", async () => {
    const wrong = RECT_LAYER.map((v) => [v[0] + 40, v[1]]);
    const { ctx } = pathScript(wrong);
    const out = (await pathWrite.handler(AePathWriteSchema.parse({ comp_id: 1, target, operation: "set", path: { vertices: [[300, 150], [500, 150], [500, 250], [300, 250]] }, space: "comp", time: 1, expect: expectArg }), ctx)) as any;
    expect(out).toMatchObject({ ok: false, code: "picture_check_failed", outcome: "applied" });
    expect(out.max_dev_px).toBeCloseTo(20, 1);
  });

  it("a shape-layer write keeps today's behaviour: no proof, no extra host calls", async () => {
    const shapeTarget = { layer: { index: 1 }, shape: { group: { index: 1 }, path: { index: 1 } } };
    const SQ = { vertices: [[0, 0], [10, 0], [10, 10]], inTangents: [[0, 0], [0, 0], [0, 0]], outTangents: [[0, 0], [0, 0], [0, 0]], closed: true };
    const { ctx, calls } = scripted((fn) => {
      if (fn === "pathsRead") return { kind: "shape", layer: { index: 1, id: 7, name: "S" }, group: { index: 1, name: "G" }, path: { ...SQ, vertexCount: 3, truncated: false }, feather_points: 0, numKeys: 0, key_times: [], expression: { enabled: false, text: "", error: "" } };
      if (fn === "pathsApply") return { kind: "shape", wrote: "value" };
      return {};
    });
    const out = (await pathWrite.handler(AePathWriteSchema.parse({ comp_id: 1, target: shapeTarget, operation: "set", path: { vertices: SQ.vertices }, expect: expectArg }), ctx)) as any;
    expect(out.picture).toBeUndefined();
    expect(calls.map((c) => c.fn)).not.toContain("snapshotFrame");
    expect(calls.map((c) => c.fn)).not.toContain("compSpaceChain");
  });
});
