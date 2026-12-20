import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import type { Vec2 } from "../src/tools/ext/planar-math.js";
import { insertOnly } from "../src/tools/ext/patchcheck.js";
import type { PictureBlock, PictureCheck } from "../src/picture-verdict.js";
import { cornerFrameAt, snapCornerFrame } from "../src/tools/ext/screenrep.js";
import { toGray } from "../src/tools/ext/track.js";

const W = 640;
const H = 400;
/** The screen (UL, UR, LR, LL), seen from a slight angle. */
const SCREEN: Vec2[] = [
  [160, 100],
  [480, 112],
  [472, 300],
  [168, 292],
];

function signedDistance(q: Vec2[], x: number, y: number): number {
  const area = q.reduce((s, p, i) => s + (p[0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * p[1]), 0);
  const sgn = area > 0 ? 1 : -1;
  let d = Infinity;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    d = Math.min(d, (sgn * ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]))) / len);
  }
  return d;
}

/** A plate with a dark rectangular screen on a textured, grey-brown background (no green or blue). */
function texturedPlate(quad: Vec2[] = SCREEN): PNG {
  const png = new PNG({ width: W, height: H });
  let seed = 12345;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = signedDistance(quad, x + 0.5, y + 0.5);
      const cover = Math.min(1, Math.max(0, 0.5 + d / 1.2));
      const bg = 150 + 22 * Math.sin(x * 0.31 + y * 0.12) * Math.cos(y * 0.27) + 26 * rnd();
      const screen = 24 + 4 * rnd();
      const v = bg + (screen - bg) * cover;
      const i = (y * W + x) * 4;
      png.data[i] = Math.round(v);
      png.data[i + 1] = Math.round(v * 0.96);
      png.data[i + 2] = Math.round(v * 0.9);
      png.data[i + 3] = 255;
    }
  }
  return png;
}

const shift = (q: Vec2[], dx: number, dy: number): Vec2[] => q.map((p) => [p[0] + dx, p[1] + dy] as Vec2);

describe("snapCornerFrame: the corner check of a screen with no key colour", () => {
  const snap = (png: PNG, quad: Vec2[]) => snapCornerFrame(toGray(png), quad, 1, 0);

  it("measures how far the tracked corners are from the edges the sides snap to", () => {
    const plate = texturedPlate();
    expect(snap(plate, SCREEN)!.max_px).toBeLessThan(1);
    expect(snap(plate, shift(SCREEN, 2, 2))!.max_px).toBeGreaterThan(2.5);
    const off = snap(plate, shift(SCREEN, 8, 9))!;
    expect(off.source).toBe("edges");
    expect(off.max_px).toBeGreaterThan(11.5);
    expect(off.max_px).toBeLessThan(12.6);
    expect(off.sides).toEqual(["off", "off", "off", "off"]);
    // Where the screen's own corners are: the corner to pin to.
    off.measured.forEach((m, k) => expect(Math.hypot((m as Vec2)[0] - SCREEN[k][0], (m as Vec2)[1] - SCREEN[k][1])).toBeLessThan(1));
  });

  it("goes through cornerFrameAt when no side lies on its edge", () => {
    const got = cornerFrameAt(texturedPlate(), shift(SCREEN, 8, 9), 1, 0, true);
    expect(got.entry).toMatchObject({ source: "edges" });
    expect(got.entry!.max_px).toBeGreaterThan(11.5);
  });

  it("leaves a frame unjudged (null) where there is no clear single edge: a plain wall, rows of windows", () => {
    const wall = new PNG({ width: W, height: H });
    let seed = 5;
    for (let i = 0; i < W * H; i++) {
      seed = (seed * 16807) % 2147483647;
      const v = 118 + Math.round((seed / 2147483647 - 0.5) * 4);
      wall.data.set([v, v, v, 255], i * 4);
    }
    expect(snap(wall, SCREEN)).toBeNull();
    const facade = new PNG({ width: W, height: H });
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = y % 14 < 6 && x % 20 < 14 ? 60 : 170;
        facade.data.set([v, v, v, 255], (y * W + x) * 4);
      }
    }
    expect(snap(facade, [[120, 73], [360, 73], [360, 213], [120, 213]])).toBeNull();
  });
});

describe("insertOnly: the checks that mean something for a screen insert", () => {
  const c = (check: string, verdict: PictureCheck["verdict"], extra: Partial<PictureCheck> = {}): PictureCheck => ({ check, verdict, summary: `${check} summary`, ...extra });

  it("drops seam, frozen grain, sharpness, flicker and drift without listing them as pending", () => {
    const picture: PictureBlock = {
      verdict: "fail",
      checks: [c("leakage", "pass"), c("effect", "pass"), c("seam", "fail"), c("flicker", "warn"), c("drift", "warn"), c("frozen_grain", "fail"), c("slip", "pass"), c("sharpness", "warn"), c("pops", "pass")],
      proof_path: "sheet.png",
      frames_checked: 20,
    };
    const out = insertOnly(picture);
    expect(out.checks.map((x) => x.check)).toEqual(["leakage", "effect", "slip", "pops"]);
    expect(out.verdict).toBe("pass");
    expect(out.pending_finish).toBeUndefined();
    expect(out).toMatchObject({ proof_path: "sheet.png", frames_checked: 20 });
  });

  it("keeps leakage, slip and a gap in the range as failures; a pop is a warning at most", () => {
    expect(insertOnly({ verdict: "fail", checks: [c("leakage", "fail")] }).verdict).toBe("fail");
    expect(insertOnly({ verdict: "fail", checks: [c("slip", "fail")] }).verdict).toBe("fail");
    expect(insertOnly({ verdict: "fail", checks: [c("coverage", "fail")] }).verdict).toBe("fail");
    const pop = insertOnly({ verdict: "fail", checks: [c("pops", "fail")] });
    expect(pop.verdict).toBe("warn");
    expect(pop.checks[0].summary).toMatch(/cut in the insert's own picture/);
  });

  it("stays not_verified when the check as a whole was not verified", () => {
    expect(insertOnly({ verdict: "not_verified", checks: [c("slip", "pass"), c("seam", "pass")] }).verdict).toBe("not_verified");
  });
});
