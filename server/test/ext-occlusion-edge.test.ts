import { describe, expect, it } from "vitest";
import { OcclusionCollector, occlusionCheck } from "../src/tools/ext/occlusion.js";

// Synthetic frames: a textured wall with a quad on it that runs off the bottom of the frame (a phone screen cut by the frame), and a thumb
// that comes in from the bottom of the frame across the screen.
const W = 240;
const H = 180;
const QUAD: Array<[number, number]> = [[50, 40], [170, 40], [170, 240], [50, 240]];

function texture(x: number, y: number): number {
  return 110 + 40 * Math.sin(x * 0.21) * Math.cos(y * 0.17) + 25 * Math.sin((x + y) * 0.07);
}

interface Opts {
  /** A thumb from the frame's bottom edge up to this y, x 90 to 130. */
  thumbTop?: number;
  /** A bright blob that exists only inside the quad and does not touch the frame's edge (a reflection on the glass). */
  reflection?: boolean;
  /** The screen's own changing picture where the thumb would be (x 90 to 130, from y 90 to the frame's bottom edge): 6 px blocks of dark and
   * light, no one colour for more than two cells (scrolling text, a busy video). */
  busyPicture?: boolean;
}

function frame(o: Opts) {
  const plate = { width: W, height: H, data: Buffer.alloc(W * H * 4) };
  const comp = { width: W, height: H, data: Buffer.alloc(W * H * 4) };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 4;
      const inQuad = x >= 50 && x < 170 && y >= 40;
      const v = texture(x, y);
      let rgb = [v, v * 0.9, v * 0.8];
      const thumb = o.thumbTop !== undefined && x >= 90 && x < 130 && y >= o.thumbTop;
      const refl = o.reflection && x >= 80 && x < 140 && y >= 70 && y < 110;
      const busy = o.busyPicture && x >= 90 && x < 130 && y >= 90;
      if (thumb) rgb = [20, 20, 25];
      if (busy) rgb = (Math.floor(x / 6) + Math.floor(y / 6)) % 2 === 0 ? [25, 30, 35] : [235, 230, 220];
      if (refl) rgb = [235, 235, 240];
      plate.data.set([rgb[0], rgb[1], rgb[2], 255], k);
      const c = inQuad ? [150, 40, 150] : rgb;
      comp.data.set([c[0], c[1], c[2], 255], k);
    }
  }
  return { plate, composite: comp };
}

function run(times: number[], make: (i: number) => Opts) {
  const col = new OcclusionCollector();
  times.forEach((t, i) => {
    const f = frame(make(i));
    col.add({ time: t, plate: f.plate, composite: f.composite, quad: QUAD, comp: { width: W, height: H } });
  });
  return occlusionCheck(col.result());
}

const T = Array.from({ length: 12 }, (_, i) => i * 0.2);

describe("occlusion check, a quad cut by the frame", () => {
  it("finds a thumb that comes in from the frame's bottom edge across the screen, and names its frames", () => {
    const c = run(T, (i) => ({ thumbTop: i >= 3 && i <= 6 ? 90 : undefined }));
    expect(c.verdict).toBe("fail");
    expect(c.samples?.filter((x) => x[1] > 0.02).map((x) => x[0])).toEqual([0.6, 0.8, 1, 1.2]);
  });
  it("still passes a static scene", () => {
    expect(run(T, () => ({})).verdict).toBe("pass");
  });
  // A control for the cut rule, not a change of it: a busy picture breaks into pieces with too few cells beside the cut to count.
  it("does not count a busy picture of the screen's own that changes where it touches the frame's edge", () => {
    expect(run(T, (i) => ({ busyPicture: i >= 3 && i <= 6 })).verdict).toBe("pass");
  });
  it("does not count a reflection that stays inside the quad and does not touch the frame's edge", () => {
    expect(run(T, (i) => ({ reflection: i >= 3 && i <= 6 })).verdict).toBe("pass");
  });
});
