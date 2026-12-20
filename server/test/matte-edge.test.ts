/**
 * The edge check of ae_matte_check: does the matte's outline sit on an edge in the picture? Pure part on synthetic frames,
 * then the handler against a scripted host (renders, the isolated copies, the budget). No After Effects.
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
import {
  EDGE_FAIL_SHARE,
  EDGE_MIN_POINTS,
  EDGE_ON_FRACTION,
  EDGE_PASS_SHARE,
  edgeAlignment,
  edgeVerdict,
  lumaOfRgba,
  matteContour,
} from "../src/tools/ext/matte-edge.js";
import { AeMatteCheckSchema, DEFAULT_SAMPLES, matteCheckTools, matteDeps } from "../src/tools/ext/mattecheck.js";

const W = 160;
const H = 120;

/** A disc of radius r (alpha 1 inside, 0 outside, `soft` px linear edge). */
function disc(r: number, soft = 1, cx = 80, cy = 60): Float32Array {
  const a = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a[y * W + x] = Math.max(0, Math.min(1, (r + soft / 2 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)) / soft));
  return a;
}

/** A picture: a bright disc of radius r on a dark ground, with a 2 px soft edge. */
function picture(r: number | null, cx = 80, cy = 60) {
  const luma = new Float32Array(W * H).fill(0.2);
  if (r !== null) {
    const d = disc(r, 2, cx, cy);
    for (let k = 0; k < luma.length; k++) luma[k] = 0.2 + 0.6 * d[k];
  }
  return { width: W, height: H, luma };
}

describe("edgeAlignment", () => {
  it("a matte on a real edge of the picture passes", () => {
    const r = edgeAlignment(disc(40), picture(40));
    expect(r.verdict).toBe("pass");
    expect(r.share as number).toBeGreaterThan(0.9);
    expect(r.on_vs_side as number).toBeGreaterThan(1);
    expect(r.marks.some((m) => m.hit === true)).toBe(true);
  });

  it("a matte shifted 10 px outwards into flat colour fails", () => {
    const r = edgeAlignment(disc(50), picture(40));
    expect(r.verdict).toBe("fail");
    expect(r.share as number).toBeLessThan(EDGE_FAIL_SHARE);
  });

  it("a matte shifted 10 px inwards into flat colour fails too", () => {
    expect(edgeAlignment(disc(30), picture(40)).verdict).toBe("fail");
  });

  it("a flat graphic has no gradient anywhere near: not_measurable", () => {
    const r = edgeAlignment(disc(40), picture(null));
    expect(r.verdict).toBe("not_measurable");
    expect(r.judged).toBe(0);
    expect(r.share).toBeNull();
  });

  it("a matte 3 px off is told apart from one on the edge (the gradient beside the outline is stronger)", () => {
    const on = edgeAlignment(disc(40), picture(40));
    const off = edgeAlignment(disc(44), picture(40));
    expect(off.share as number).toBeLessThan(on.share as number);
  });

  it("a soft, feathered matte is judged on its 50% contour", () => {
    const r = edgeAlignment(disc(40, 12), picture(40));
    expect(r.verdict).toBe("pass");
    // the contour of a feathered matte is where alpha crosses 0.5: a ring of radius about 40
    const pts = matteContour(disc(40, 12), W, H);
    const radii = pts.map((p) => Math.hypot(p.x - 80, p.y - 60));
    expect(Math.min(...radii)).toBeGreaterThan(38);
    expect(Math.max(...radii)).toBeLessThan(41.5);
    // normals point outwards
    const p = pts.find((q) => q.x > 100 && Math.abs(q.y - 60) < 2)!;
    expect(p.nx).toBeGreaterThan(0.9);
  });

  it("the verdict follows named thresholds and needs enough judged points", () => {
    expect(edgeVerdict(100, 100, EDGE_PASS_SHARE)).toBe("pass");
    expect(edgeVerdict(100, 100, EDGE_PASS_SHARE - 0.01)).toBe("warn");
    expect(edgeVerdict(100, 100, EDGE_FAIL_SHARE)).toBe("warn");
    expect(edgeVerdict(100, 100, EDGE_FAIL_SHARE - 0.01)).toBe("fail");
    expect(edgeVerdict(100, EDGE_MIN_POINTS - 1, 1)).toBe("not_measurable");
    // most of the outline has no gradient near it
    expect(edgeVerdict(1000, 100, 1)).toBe("not_measurable");
    expect(EDGE_ON_FRACTION).toBeGreaterThan(0);
  });

  it("luma is Rec. 709 over black", () => {
    const l = lumaOfRgba(Uint8Array.from([255, 255, 255, 255, 255, 0, 0, 255, 255, 255, 255, 0]), 3, 1);
    expect(l[0]).toBeCloseTo(1, 5);
    expect(l[1]).toBeCloseTo(0.2126, 4);
    expect(l[2]).toBe(0);
  });
});

// ---------- the handler ----------

const tmpDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const realNow = matteDeps.now;
beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-matteedge-data-"));
  tmpDirs.push(dir);
  for (const k of ["LOCALAPPDATA", "HOME", "USERPROFILE", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    savedEnv[k] = process.env[k];
    process.env[k] = dir;
  }
});
afterEach(() => {
  matteDeps.now = realNow;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const tool = matteCheckTools.find((t) => t.name === "ae_matte_check")!;
const expectArg = { project_path: "<unsaved>" };

const COMP = {
  width: W,
  height: H,
  fps: 25,
  workAreaStart: 0,
  workAreaDuration: 4,
  duration: 4,
  layers: [
    { index: 1, id: 11, name: "Roto", type: "ShapeLayer", inPoint: 0.5, outPoint: 1.7, enabled: true },
    { index: 2, id: 12, name: "Plate", type: "AVLayer", sourceId: 70, inPoint: 0, outPoint: 4, enabled: true },
  ],
};

function writeMattePng(file: string, alpha: Float32Array) {
  const p = new PNG({ width: W, height: H });
  for (let k = 0; k < alpha.length; k++) {
    p.data[k * 4] = 255;
    p.data[k * 4 + 1] = 255;
    p.data[k * 4 + 2] = 255;
    p.data[k * 4 + 3] = Math.round(alpha[k] * 255);
  }
  fs.writeFileSync(file, PNG.sync.write(p));
}

function writePicturePng(file: string, pic: { luma: Float32Array }) {
  const p = new PNG({ width: W, height: H });
  for (let k = 0; k < pic.luma.length; k++) {
    const v = Math.round(pic.luma[k] * 255);
    p.data[k * 4] = v;
    p.data[k * 4 + 1] = v;
    p.data[k * 4 + 2] = v;
    p.data[k * 4 + 3] = 255;
  }
  fs.writeFileSync(file, PNG.sync.write(p));
}

function scripted(matte: Float32Array, pic: { luma: Float32Array }, opts: { comp?: unknown; solidIds?: number[] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-matteedge-q-"));
  tmpDirs.push(dir);
  const calls: Array<{ fn: string; args: any }> = [];
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  let isolates = 0;
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")) || "{}");
      calls.push({ fn, args });
      const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
      switch (fn) {
        case "checkGuard":
          return ok({ ok: true, project_path: "<unsaved>", comp_id: 1, comp_is_valid: true, dirty: false });
        case "getComp":
          return ok(opts.comp ?? COMP);
        case "getProject":
          return ok({ items: (opts.solidIds ?? []).map((id) => ({ id, kind: "solid" })), next_offset: null, truncated: false });
        case "planarComp":
          return ok({ layers: args.layers.map((l: any, i: number) => ({ index: l.index ?? (l.name === "Plate" ? 2 : 1), id: l.id ?? (l.name === "Plate" ? 12 : 11), name: l.name ?? `L${i}` })) });
        case "planarIsolateBegin":
          isolates++;
          return ok({ copy_id: isolates === 1 ? 50 : 99 });
        case "planarIsolateEnd":
          return ok({ removed: true });
        case "snapshotFrame":
          // the matte copy (50) or the comp itself (1) gives alpha; the picture copy (99) gives colour
          if (args.comp_id === 99) writePicturePng(args.output_path, pic);
          else writeMattePng(args.output_path, matte);
          return ok({ path: args.output_path, width: W, height: H });
        default:
          throw new Error(`Unexpected script: ${fn}`);
      }
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls };
}

const parse = (extra: Record<string, unknown> = {}) => AeMatteCheckSchema.parse({ comp_id: 1, layer: { name: "Roto" }, expect: expectArg, ...extra });

describe("ae_matte_check edge check", () => {
  it("a matte on the picture's edge passes: ok, a pass picture, a proof image, the layer's in and out as the range, 8 samples", async () => {
    const { ctx, calls } = scripted(disc(40), picture(40));
    const out = (await tool.handler(parse(), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.picture.verdict).toBe("pass");
    expect(out.picture.checks.map((c: any) => [c.check, c.verdict])).toEqual([["edge", "pass"]]);
    expect(out.verdict).toBe("clean");
    expect(out.frames).toHaveLength(DEFAULT_SAMPLES);
    expect(DEFAULT_SAMPLES).toBeGreaterThan(4);
    expect(out.frames[0].edge_verdict).toBe("pass");
    expect(out.range_checked.default_from).toBe("layer in and out");
    // the first sample is at the layer's in point (0.5 s), the last two frames before its out point (1.7 s)
    const times = calls.filter((c) => c.fn === "snapshotFrame" && c.args.comp_id === 50).map((c) => c.args.time);
    expect(Math.min(...times)).toBeCloseTo(0.5, 6);
    expect(Math.max(...times)).toBeLessThanOrEqual(1.7);
    expect(calls.filter((c) => c.fn === "snapshotFrame")).toHaveLength(DEFAULT_SAMPLES * 4);
    expect(out.picture.proof_path && fs.existsSync(out.picture.proof_path)).toBe(true);
    expect(takeImages(out)).toHaveLength(1);
    // both temporary copies were made and removed
    expect(calls.filter((c) => c.fn === "planarIsolateBegin")).toHaveLength(2);
    expect(calls.filter((c) => c.fn === "planarIsolateEnd")).toHaveLength(2);
    // the picture is every other enabled layer
    expect(calls.filter((c) => c.fn === "planarIsolateBegin")[1].args.show_layers).toEqual([{ index: 2, id: 12 }]);
  });

  it("a matte shifted 10 px into flat colour fails, but the check itself ran: ok stays true, no write code", async () => {
    const { ctx } = scripted(disc(50), picture(40));
    const out = (await tool.handler(parse(), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.code).toBeUndefined();
    expect(out.applied).toBeUndefined();
    expect(out.picture.verdict).toBe("fail");
    expect(out.picture.checks[0].worst_times.length).toBeGreaterThan(0);
    expect(out.verdict).toBe("needs work");
    expect(out.findings.join(" ")).toMatch(/not on an edge/);
    expect(out.report_to_user).toMatch(/does not follow the picture/);
    expect(Object.keys(out).slice(0, 3)).toEqual(["ok", "picture", "report_to_user"]);
    expect(takeImages(out)).toHaveLength(1);
  });

  it("a flat graphic is not_measurable: the check is listed, not counted, and the picture is not_verified", async () => {
    const { ctx } = scripted(disc(40), picture(null));
    const out = (await tool.handler(parse(), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.picture.checks[0]).toMatchObject({ check: "edge", verdict: "not_verified", not_measurable: true });
    expect(out.picture.verdict).toBe("not_verified");
    expect(out.frames[0].edge_verdict).toBe("not_measurable");
    expect(takeImages(out)).toHaveLength(0);
  });

  it("a budget cut is not_verified, and only the frames done are judged", async () => {
    let t = 0;
    matteDeps.now = () => (t += 40_000);
    const { ctx } = scripted(disc(40), picture(40));
    const out = (await tool.handler(parse({ max_seconds: 90 }), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.frames.length).toBeGreaterThanOrEqual(1);
    expect(out.frames.length).toBeLessThan(DEFAULT_SAMPLES);
    expect(out.picture.verdict).toBe("not_verified");
    expect(out.picture.checks.map((c: any) => c.check)).toEqual(["edge", "budget"]);
    expect(out.picture.checks[1].summary).toMatch(/budget/);
    expect(out.picture.frames_checked).toBe(out.frames.length);
  });

  it("edge off is the old alpha-only check: no picture, no picture render, no second copy", async () => {
    const { ctx, calls } = scripted(disc(40), picture(40));
    const out = (await tool.handler(parse({ edge: "off" }), ctx)) as any;
    expect(out.picture).toBeUndefined();
    expect(out.ok).toBe(true);
    expect(calls.filter((c) => c.fn === "snapshotFrame")).toHaveLength(DEFAULT_SAMPLES * 3);
    expect(calls.filter((c) => c.fn === "planarIsolateBegin")).toHaveLength(1);
  });

  it("without a layer and a plate the edge check is skipped with a note to pass `plate`: no picture block, no not_verified", async () => {
    const { ctx, calls } = scripted(disc(40), picture(40));
    const out = (await tool.handler(AeMatteCheckSchema.parse({ comp_id: 1 }), ctx)) as any;
    expect(out.ok).toBe(true);
    expect(out.picture).toBeUndefined();
    expect(out.verdict).toBe("clean");
    expect(out.notes.join(" ")).toMatch(/edge check was skipped.*plate/s);
    expect(out.edge_check).toMatchObject({ skipped: true });
    expect(calls.map((c) => c.fn)).not.toContain("planarIsolateBegin");
    // with a plate the comp's alpha is compared with it
    const b = scripted(disc(40), picture(40));
    const withPlate = (await tool.handler(AeMatteCheckSchema.parse({ comp_id: 1, plate: { name: "Plate" }, expect: expectArg, samples: 2 }), b.ctx)) as any;
    expect(withPlate.picture.verdict).toBe("pass");
    expect(withPlate.range_checked.default_from).toBe("work area");
    expect(b.calls.filter((c) => c.fn === "planarIsolateBegin")).toHaveLength(1);
  });

  const footageComp = (matteLayer: Record<string, unknown>) => ({ ...COMP, layers: [{ index: 1, id: 11, name: "Roto", inPoint: 0.5, outPoint: 1.7, enabled: true, ...matteLayer }, COMP.layers[1]] });

  it("a keyed footage layer without `plate` skips the edge check: the other layers show the new background, not the subject", async () => {
    for (const layer of [{ type: "AVLayer", sourceId: 7 }]) {
      const { ctx, calls } = scripted(disc(40), picture(40), { comp: footageComp(layer), solidIds: [8] });
      const out = (await tool.handler(parse(), ctx)) as any;
      expect(out.ok).toBe(true);
      expect(out.picture).toBeUndefined();
      expect(out.verdict).toBe("clean");
      expect(out.edge_check.skipped).toBe(true);
      expect(out.notes.join(" ")).toMatch(/plate/);
      expect(out.frames[0].edge_verdict).toBeUndefined();
      expect(calls.filter((c) => c.fn === "snapshotFrame")).toHaveLength(DEFAULT_SAMPLES * 3);
      expect(calls.filter((c) => c.fn === "planarIsolateBegin")).toHaveLength(1);
    }
  });

  it("a shape layer or a masked solid has no picture of its own: the edge check runs against the other layers", async () => {
    for (const [layer, solidIds] of [[{ type: "ShapeLayer" }, []], [{ type: "AVLayer", sourceId: 8 }, [8]]] as const) {
      const { ctx, calls } = scripted(disc(40), picture(40), { comp: footageComp(layer), solidIds: [...solidIds] });
      const out = (await tool.handler(parse(), ctx)) as any;
      expect(out.picture.verdict).toBe("pass");
      expect(out.edge_check).toBeUndefined();
      expect(calls.filter((c) => c.fn === "planarIsolateBegin")).toHaveLength(2);
      expect(calls.filter((c) => c.fn === "planarIsolateBegin")[1].args.show_layers).toEqual([{ index: 2, id: 12 }]);
    }
  });

  it("a keyed footage layer with `plate` runs the edge check against the plate", async () => {
    const { ctx } = scripted(disc(40), picture(40), { comp: footageComp({ type: "AVLayer", sourceId: 7 }) });
    const out = (await tool.handler(parse({ plate: { name: "Plate" } }), ctx)) as any;
    expect(out.picture.verdict).toBe("pass");
    expect(out.edge_check).toBeUndefined();
  });

  it("a layer longer than the comp is limited to the comp: every frame of every sample is inside it, spread over its range", async () => {
    const fd = 1 / 25;
    const comp = { ...COMP, workAreaDuration: 10, duration: 10, layers: [{ index: 1, id: 11, name: "Roto", type: "ShapeLayer", inPoint: 0, outPoint: 60, enabled: true }, COMP.layers[1]] };
    const { ctx, calls } = scripted(disc(40), picture(40), { comp });
    const out = (await tool.handler(parse({ edge: "off" }), ctx)) as any;
    const times = calls.filter((c) => c.fn === "snapshotFrame").map((c) => c.args.time as number);
    expect(times).toHaveLength(DEFAULT_SAMPLES * 3);
    expect(Math.min(...times)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...times)).toBeLessThanOrEqual(10 - fd + 1e-9);
    // spread over the comp, not bunched at its end
    const firsts = times.filter((_, i) => i % 3 === 0);
    expect(new Set(firsts.map((t) => t.toFixed(4))).size).toBe(DEFAULT_SAMPLES);
    expect(firsts[1] - firsts[0]).toBeGreaterThan(1);
    expect(out.range_checked.start).toBe(0);
    expect(out.range_checked.end).toBeCloseTo(10 - fd, 3);
    // the caller's own start and end are kept inside the comp too
    const b = scripted(disc(40), picture(40), { comp });
    await tool.handler(parse({ edge: "off", start: 2, end: 30 }), b.ctx);
    const given = b.calls.filter((c) => c.fn === "snapshotFrame").map((c) => c.args.time as number);
    expect(Math.min(...given)).toBeGreaterThanOrEqual(2);
    expect(Math.max(...given)).toBeLessThanOrEqual(10 - fd + 1e-9);
  });

  it("asks for expect when a plate or layer needs a temporary copy", async () => {
    const { ctx } = scripted(disc(40), picture(40));
    expect(await tool.handler(AeMatteCheckSchema.parse({ comp_id: 1, plate: { name: "Plate" } }), ctx)).toMatchObject({ ok: false, error: "bad_args" });
  });

  it("the description names the edge check, the default range and the budget", () => {
    expect(tool.description).toMatch(/edge check/);
    expect(tool.description).toMatch(/in and out point/);
    expect(tool.description).toMatch(/not_verified/);
  });
});
