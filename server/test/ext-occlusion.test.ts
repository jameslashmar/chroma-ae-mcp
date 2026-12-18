import { describe, expect, it } from "vitest";
import { OcclusionCollector, occlusionCheck, squareToQuad } from "../src/tools/ext/occlusion.js";

// Synthetic frames only: a textured wall with a quad on it, a dark blob that comes in over its right edge, an insert painted in the quad.
const W = 240;
const H = 180;
const QUAD: Array<[number, number]> = [[50, 40], [170, 40], [170, 140], [50, 140]];

function texture(x: number, y: number): number {
  return 110 + 40 * Math.sin(x * 0.21) * Math.cos(y * 0.17) + 25 * Math.sin((x + y) * 0.07);
}

interface Opts {
  blobX?: number;
  holdout?: boolean;
  /** The share of the plate's blob that the comp shows over the insert (a glare layer for a reflection: 0 = nothing, 1 = all). */
  carry?: number;
  /** The holdout only reaches up to this x (a partial holdout). */
  holdUntil?: number;
  /** A bright band instead of a dark blob (a reflection of a door). */
  bright?: boolean;
  /** The blob only exists inside the quad (a reflection on glass stops at the rim). */
  clip?: boolean;
  /** Per frame: replaces the picture inside the quad (a screen showing video). */
  content?: (t: number, x: number, y: number) => number;
  gain?: number;
  /** Per frame index: the insert is itself a moving picture (the comp inside the quad), instead of one flat colour. */
  insert?: (i: number, x: number, y: number) => number;
}

function frame(t: number, o: Opts, i = 0) {
  const plate = { width: W, height: H, data: Buffer.alloc(W * H * 4) };
  const comp = { width: W, height: H, data: Buffer.alloc(W * H * 4) };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 4;
      const inQuad = x >= 50 && x < 170 && y >= 40 && y < 140;
      let v = texture(x, y) * (o.gain ?? 1);
      if (inQuad && o.content) v = o.content(t, x, y);
      let rgb = [v, v * 0.9, v * 0.8];
      const blob = o.blobX !== undefined && x >= o.blobX && x < o.blobX + 70 && y >= 70 && y < 110 && (!o.clip || inQuad);
      if (blob) rgb = o.bright ? [235, 235, 240] : [20, 20, 25];
      plate.data.set([rgb[0], rgb[1], rgb[2], 255], k);
      let c = rgb;
      if (inQuad) {
        if (o.insert) {
          const sv = o.insert(i, x, y);
          c = [sv, sv * 0.8 + 20, 255 - sv];
        } else c = [150, 40, 150];
        if (blob && o.holdout && (o.holdUntil === undefined || x < o.holdUntil)) c = rgb;
        else if (blob && o.carry) c = [0, 1, 2].map((q) => Math.max(0, Math.min(255, [150, 40, 150][q] + o.carry! * (rgb[q] - [v, v * 0.9, v * 0.8][q]))));
      }
      comp.data.set([c[0], c[1], c[2], 255], k);
    }
  }
  return { plate, composite: comp };
}

function run(times: number[], make: (i: number) => Opts) {
  const dbg = process.env.DBG;
  const col = new OcclusionCollector();
  times.forEach((t, i) => {
    const f = frame(t, make(i), i);
    col.add({ time: t, plate: f.plate, composite: f.composite, quad: QUAD, comp: { width: W, height: H } });
  });
  const r = col.result();
  if (dbg) console.log(JSON.stringify(r.frames.map((f) => [f.time, f.state, +f.present.toFixed(3), +f.covered.toFixed(3), +f.inside_only.toFixed(3)])));
  return occlusionCheck(r);
}

const T = Array.from({ length: 12 }, (_, i) => i * 0.2);

describe("occlusion check", () => {
  it("still fails when the insert is a panning picture", () => {
    const pan = (i: number, x: number, y: number) => 128 + 90 * Math.sin((x + i * 9) * 0.12) * Math.cos(y * 0.09);
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined, insert: pan }));
    expect(c.verdict).toBe("fail");
  });
  it("still fails when the insert is noisy video", () => {
    const noise = (i: number, x: number, y: number) => 128 + 100 * Math.sin(x * 0.37 * (i + 1) + y * 0.23 * (i + 2));
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined, insert: noise }));
    expect(c.verdict).toBe("fail");
  });
  it("fails a blob that crosses the quad's edge on several frames, and names the times", () => {
    // Frames 3 to 8 have the blob at x 120..190, crossing the right edge (170).
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined }));
    expect(c.verdict).toBe("fail");
    expect(c.summary).toMatch(/0\.6/);
    expect(c.worst_times?.length).toBeGreaterThan(0);
    // the flagged frames come as stretches, not one range from the first to the last
    expect(c.samples?.filter((x) => x[1] > 0.08)).toHaveLength(4);
    expect(c.samples?.[0][1]).toBe(0);
    expect(c.fixes?.map((f) => f.tool)).toContain("ae_occluder_matte");
  });
  it("names two separate stretches as two, not as one range that takes in the clean frames between", () => {
    const c = run(T, (i) => ({ blobX: i === 1 || i === 2 || i === 9 || i === 10 ? 120 : undefined }));
    expect(c.verdict).toBe("fail");
    expect(c.summary).toMatch(/over 0\.2 to 0\.4, 1\.8 to 2 s/);
    expect(c.summary).not.toMatch(/0\.2 to 2 s/);
  });
  it("warns for a small share on one frame", () => {
    const c = run(T, (i) => ({ blobX: i === 4 ? 160 : undefined }));
    expect(["warn", "pass"]).toContain(c.verdict);
    expect(c.verdict).not.toBe("fail");
  });
  it("passes a static scene", () => {
    const c = run(T, () => ({}));
    expect(c.verdict).toBe("pass");
    // every judged frame as [time, covered share], on a pass as well as on a fail
    expect(c.samples).toHaveLength(T.length);
    expect(c.samples?.[0]).toEqual([0, 0]);
  });
  it("passes a picture whose brightness changes over time", () => {
    expect(run(T, (i) => ({ gain: 0.8 + 0.04 * i })).verdict).toBe("pass");
  });
  it("does not alarm for a screen whose whole picture changes: pass or not measured, never warn or fail", () => {
    const c = run(T, (i) => ({ content: (_t, x, y) => 100 + 80 * Math.sin(x * 0.3 * (i + 1) + y * 0.11 * i) }));
    expect(["pass", "not_verified"]).toContain(c.verdict);
    if (c.verdict === "not_verified") expect(c.not_measurable).toBe(true);
  });
  it("passes when a holdout above the insert shows the blob again", () => {
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined, holdout: true }));
    expect(c.verdict).toBe("pass");
    expect(c.summary).toMatch(/hold/);
  });
  it("passes a reflection the glare layer carries over the insert (a bright band across the edge, the comp shows most of it)", () => {
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined, bright: true, carry: 0.7 }));
    expect(c.verdict).toBe("pass");
  });
  it("fails the same reflection when nothing carries it", () => {
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined, bright: true }));
    expect(c.verdict).toBe("fail");
  });
  it("passes a reflection on the glass that runs to the quad's edge but stops at the rim, even when the glare layer carries none of it", () => {
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined, bright: true, clip: true }));
    expect(c.verdict).toBe("pass");
  });
  it("a partial holdout leaves what it does not reach as covered: a warn, not a pass and not a fail", () => {
    const c = run(T, (i) => ({ blobX: i >= 3 && i <= 6 ? 120 : undefined, holdout: true, holdUntil: 150 }));
    expect(c.verdict).toBe("warn");
  });
  it("is not verified with too few frames", () => {
    const c = run(T.slice(0, 3), () => ({ blobX: 120 }));
    expect(c.verdict).toBe("not_verified");
    expect(c.not_measurable).toBe(true);
  });
  it("maps the unit square onto the quad", () => {
    const m = squareToQuad(QUAD) as number[];
    expect(m[2]).toBeCloseTo(50);
    expect(m[5]).toBeCloseTo(40);
  });
});
