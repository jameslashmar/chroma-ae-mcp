import { describe, expect, it } from "vitest";
import { OcclusionCollector, occlusionCheck } from "../src/tools/ext/occlusion.js";
import type { OcclusionFrame } from "../src/tools/ext/occlusion.js";

// Synthetic frames: a textured wall with a quad on it, and a textured thing that changes from frame to frame (a person walking in) that stands
// over the quad's right edge on about 60% of the judged frames: so the per-cell median of the plate is the thing, not the empty surface.
const W = 240;
const H = 180;
const QUAD: Array<[number, number]> = [[50, 40], [170, 40], [170, 140], [50, 140]];

function texture(x: number, y: number): number {
  return 110 + 40 * Math.sin(x * 0.21) * Math.cos(y * 0.17) + 25 * Math.sin((x + y) * 0.07);
}

interface Opts {
  /** The thing's left edge (x), when it is present on this frame. */
  thingX?: number;
  /** Frame index: the thing's texture changes from frame to frame. */
  i?: number;
  /** The thing keeps one look on every frame (it does not move or change). */
  still?: boolean;
  /** A holdout above the insert shows the thing again. */
  holdout?: boolean;
}

function frame(o: Opts) {
  const plate = { width: W, height: H, data: Buffer.alloc(W * H * 4) };
  const comp = { width: W, height: H, data: Buffer.alloc(W * H * 4) };
  const i = o.i ?? 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 4;
      const inQuad = x >= 50 && x < 170 && y >= 40 && y < 140;
      const v = texture(x, y);
      let rgb = [v, v * 0.9, v * 0.8];
      const thing = o.thingX !== undefined && x >= o.thingX && x < o.thingX + 70 && y >= 60 && y < 120;
      if (thing) {
        const t = 225 + 18 * Math.sin((x - 9 * i) * 0.11) * Math.cos((y + 5 * i) * 0.09);
        rgb = [t, t * 0.95, t * 0.9];
      }
      plate.data.set([rgb[0], rgb[1], rgb[2], 255], k);
      const shown = inQuad && !(thing && o.holdout);
      comp.data.set(shown ? [150, 40, 150, 255] : [rgb[0], rgb[1], rgb[2], 255], k);
    }
  }
  return { plate, composite: comp };
}

function collect(times: number[], make: (i: number) => Opts) {
  const col = new OcclusionCollector();
  times.forEach((t, i) => {
    const f = frame({ ...make(i), i: make(i).still ? 0 : i });
    col.add({ time: t, plate: f.plate, composite: f.composite, quad: QUAD, comp: { width: W, height: H } });
  });
  return col.result();
}

const T = Array.from({ length: 20 }, (_, i) => i * 0.2);
const flagged = (frames: OcclusionFrame[]) => frames.map((f, i) => (f.covered >= 0.02 ? i : -1)).filter((i) => i >= 0);
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe("occlusion check, something over the surface on most frames", () => {
  it("names the frames where the thing is present (60% of them), not the empty ones, and fails", () => {
    const res = collect(T, (i) => ({ thingX: i >= 8 ? 120 : undefined }));
    const flags = flagged(res.frames);
    const wrong = flags.filter((i) => i < 8).length + range(8, 19).filter((i) => !flags.includes(i)).length;
    expect(wrong).toBeLessThanOrEqual(1);
    expect(flags.filter((i) => i < 8)).toEqual([]);
    expect(occlusionCheck(res).verdict).toBe("fail");
  });
  it("does so when the thing mostly rests on the rim outside the quad and reaches in a little", () => {
    const res = collect(T, (i) => ({ thingX: i >= 8 ? 150 : undefined }));
    const flags = flagged(res.frames);
    expect(flags.filter((i) => i < 8)).toEqual([]);
    expect(flags.length).toBeGreaterThanOrEqual(10);
    expect(occlusionCheck(res).verdict).toBe("fail");
  });
  it("names the frames in the middle of the run as well, when the empty frames are at both ends", () => {
    const res = collect(T, (i) => ({ thingX: i >= 4 && i <= 15 ? 120 : undefined }));
    const flags = flagged(res.frames);
    expect(flags.filter((i) => i < 4 || i > 15)).toEqual([]);
    expect(flags.length).toBeGreaterThanOrEqual(11);
  });
  it("keeps the old reading for a thing that is on fewer than half of the frames", () => {
    const res = collect(T, (i) => ({ thingX: i >= 14 ? 120 : undefined }));
    expect(flagged(res.frames)).toEqual(range(14, 19));
  });
  it("still reads a holdout above the insert as held, when the thing is there on most frames", () => {
    const res = collect(T, (i) => ({ thingX: i >= 8 ? 120 : undefined, holdout: true }));
    const c = occlusionCheck(res);
    expect(c.verdict).toBe("pass");
    expect(c.summary).toMatch(/hold/);
  });
  it("limit: a thing that does not move or change on more than half of the frames is the clean look: it is not named, and the empty frames are not named as in front either", () => {
    const res = collect(T, (i) => ({ thingX: i >= 8 ? 120 : undefined, still: true }));
    expect(flagged(res.frames).filter((i) => i >= 8)).toEqual([]);
    expect(flagged(res.frames).length).toBeLessThanOrEqual(1);
  });
});
