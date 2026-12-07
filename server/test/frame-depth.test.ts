/**
 * Frames grabbed in a 32 bpc project: AE's saveFrameToPng writes a tenth of each colour channel (issue #25).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { bpcOf, restoreFloatGrab } from "../src/tools/frame-depth.js";
import { AeCompareFramesSchema, compareDecodedFrames, framesTools } from "../src/tools/ext/frames.js";
import { renderTools } from "../src/tools/render.js";

const tmp: string[] = [];
const origLocal = process.env.LOCALAPPDATA;
const origHome = process.env.HOME;
beforeEach(() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-depth-"));
  tmp.push(d);
  process.env.LOCALAPPDATA = d;
  process.env.HOME = d;
});
afterEach(() => {
  process.env.LOCALAPPDATA = origLocal;
  process.env.HOME = origHome;
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A 16-bit RGBA PNG of one colour, as saveFrameToPng writes in a 16 or 32 bpc project. */
function write16(file: string, w: number, h: number, rgba: [number, number, number, number]): void {
  const png = new PNG({ width: w, height: h, bitDepth: 16, colorType: 6, inputHasAlpha: true });
  const d = new Uint16Array(w * h * 4);
  for (let i = 0; i < w * h; i++) d.set(rgba, i * 4);
  (png as unknown as { data: Uint16Array }).data = d;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG.sync.write(png, { bitDepth: 16, colorType: 6, inputHasAlpha: true }));
}
const read16 = (file: string) => PNG.sync.read(fs.readFileSync(file), { skipRescale: true });
const px = (file: string) => Array.from((read16(file).data as unknown as Uint16Array).slice(0, 4));

type Rgba = [number, number, number, number];
/** A 16-bit RGBA PNG of the pixels given, row by row. */
function write16Pixels(file: string, w: number, h: number, pixels: Rgba[]): void {
  const png = new PNG({ width: w, height: h, bitDepth: 16, colorType: 6, inputHasAlpha: true });
  const d = new Uint16Array(w * h * 4);
  pixels.forEach((p, i) => d.set(p, i * 4));
  (png as unknown as { data: Uint16Array }).data = d;
  fs.writeFileSync(file, PNG.sync.write(png, { bitDepth: 16, colorType: 6, inputHasAlpha: true }));
}

describe("restoreFloatGrab", () => {
  it("multiplies the colour channels of a 32 bpc grab by 10, white to full white, alpha untouched", () => {
    const f = path.join(tmp[0], "a.png");
    // AE 26.2.1 at 32 bpc: white 6553, a 0.5 grey 3277, a 0.1 channel 655.
    write16(f, 2, 2, [6553, 3277, 655, 65535]);
    expect(restoreFloatGrab(f, 32)).toBe(true);
    expect(px(f)).toEqual([65535, 32770, 6550, 65535]);
    expect(read16(f).depth).toBe(16);
  });

  it("leaves fully transparent pixels alone: AE writes the comp's background there at full value at 32 bpc too (fixes-32-34-35-1)", () => {
    // Issue #25, AE 26.3: white text over a #0a0a14 comp background, whose pixels read (2569, 2569, 5139, 0) at both depths.
    const bg: Rgba = [2569, 2569, 5139, 0];
    const f16 = path.join(tmp[0], "at16.png");
    const f32 = path.join(tmp[0], "at32.png");
    write16Pixels(f16, 2, 2, [[65535, 65535, 65535, 65535], bg, [32768, 0, 0, 32768], bg]);
    write16Pixels(f32, 2, 2, [[6553, 6553, 6553, 65535], bg, [3277, 0, 0, 32768], bg]);
    expect(restoreFloatGrab(f32, 32)).toBe(true);
    expect(Array.from(read16(f32).data as unknown as Uint16Array)).toEqual([65535, 65535, 65535, 65535, ...bg, 32770, 0, 0, 32768, ...bg]);
    // The same picture grabbed at 16 and at 32 bpc compares as the same (ae_compare_frames counts alpha-0 colour too).
    const cmp = compareDecodedFrames(PNG.sync.read(fs.readFileSync(f16)), PNG.sync.read(fs.readFileSync(f32)));
    expect(cmp.pct_pixels_changed).toBe(0);
  });

  it("leaves 8 and 16 bpc grabs and unreadable files alone", () => {
    const f = path.join(tmp[0], "b.png");
    write16(f, 2, 2, [6553, 3277, 655, 65535]);
    expect(restoreFloatGrab(f, 16)).toBe(false);
    expect(restoreFloatGrab(f, null)).toBe(false);
    expect(px(f)).toEqual([6553, 3277, 655, 65535]);
    expect(restoreFloatGrab(path.join(tmp[0], "missing.png"), 32)).toBe(false);
  });

  it("reads the bit depth the host reports", () => {
    expect(bpcOf({ bpc: 32 })).toBe(32);
    expect(bpcOf({ path: "x" })).toBeNull();
    expect(bpcOf(null)).toBeNull();
  });
});

function fakeHost(bpc: number, value: [number, number, number, number]) {
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(tmp[0], "q.json"));
  const bridge = new PanelHost({
    evalScript: async (script) => {
      const m = /"output_path":"([^"]+)"/.exec(script);
      if (!m) return { ok: true, result: { name: "C", fps: 25, duration: 2, width: 4, height: 4 }, durationMs: 1 };
      const out = JSON.parse(`"${m[1]}"`) as string;
      write16(out, 4, 4, value);
      return { ok: true, result: { path: out, time: 0, width: 4, height: 4, bpc }, durationMs: 1 };
    },
    queue,
    quarantine,
  });
  return { bridge, queue, quarantine };
}

describe("frame grabs in a 32 bpc project", () => {
  it("ae_snapshot_frame gives the comp's real values back and says so", async () => {
    const ctx = fakeHost(32, [6553, 6553, 6553, 65535]);
    const tool = renderTools.find((t) => t.name === "ae_snapshot_frame")!;
    const res = (await tool.handler({ comp_id: 3, time: 0, scale: 1 }, ctx)) as Record<string, any>;
    expect(res.ok).toBe(true);
    expect(px(res.full_path)).toEqual([65535, 65535, 65535, 65535]);
    expect(res.range_restored).toMatch(/tenth/);
  });

  it("ae_snapshot_frame leaves a 16 bpc grab as it is", async () => {
    const ctx = fakeHost(16, [6553, 6553, 6553, 65535]);
    const tool = renderTools.find((t) => t.name === "ae_snapshot_frame")!;
    const res = (await tool.handler({ comp_id: 3, time: 0, scale: 1 }, ctx)) as Record<string, any>;
    expect(px(res.full_path)).toEqual([6553, 6553, 6553, 65535]);
    expect(res.range_restored).toBeUndefined();
  });

  it("measurements see a white frame, not a near-black one (captureCompFrame)", async () => {
    const ctx = fakeHost(32, [6553, 6553, 6553, 65535]);
    const tool = framesTools.find((t) => t.name === "ae_compare_frames")!;
    const res = (await tool.handler(AeCompareFramesSchema.parse({ comp_id: 3, times: [0, 1] }), ctx)) as Record<string, any>;
    expect(res.ok).toBe(true);
    expect(res.flagged_frames.some((f: { flags: string[] }) => f.flags.includes("black"))).toBe(false);
    expect(res.frames[0].mean_rgba[0]).toBeGreaterThan(0.9);
  });
});
