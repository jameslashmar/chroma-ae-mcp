import { describe, expect, it } from "vitest";
import {
  autoPrompts,
  buildPrompts,
  coverageCheck,
  deepPoints,
  distanceInside,
  partsOfSample,
  pointInPolygon,
  type DetectionSample,
  type PromptGeometry,
  type SegPrompt,
} from "../src/tools/ext/occluder-prompts.js";
import type { Mat3 } from "../src/tools/ext/planar-math.js";

// A 320 x 240 comp; the surface is the rectangle 40..280 x 30..210 at the reference frame.
const W = 320;
const Hh = 240;
const REGION: Array<[number, number]> = [
  [40, 30],
  [280, 30],
  [280, 210],
  [40, 210],
];
const geom: PromptGeometry = { width: W, height: Hh, region: REGION };
const I: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const shift = (tx: number, ty: number): Mat3 => [1, 0, tx, 0, 1, ty, 0, 0, 1];

type Disc = { x: number; y: number; r: number };
/** A detection with discs (comp px), score 2 inside them unless given. */
function sample(frame: number, discs: Disc[], H: Mat3 | null = I, score = 2): DetectionSample {
  const matte = new Uint8Array(W * Hh);
  const sc = new Float32Array(W * Hh);
  for (const d of discs) {
    for (let y = Math.max(0, Math.floor(d.y - d.r)); y <= Math.min(Hh - 1, Math.ceil(d.y + d.r)); y++) {
      for (let x = Math.max(0, Math.floor(d.x - d.r)); x <= Math.min(W - 1, Math.ceil(d.x + d.r)); x++) {
        if ((x + 0.5 - d.x) ** 2 + (y + 0.5 - d.y) ** 2 <= d.r * d.r) {
          matte[y * W + x] = 1;
          sc[y * W + x] = score;
        }
      }
    }
  }
  return { frame, H, matte, score: sc };
}

/** Marks a comp px detected, with score 2. */
function put(s: DetectionSample, i: number) {
  (s.matte as Uint8Array)[i] = 1;
  (s.score as Float32Array)[i] = 2;
}

const inBox = (p: [number, number], b: [number, number, number, number]) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
const pos = (p: SegPrompt) => p.points.filter((_, i) => p.labels[i] === 1);
const neg = (p: SegPrompt) => p.points.filter((_, i) => p.labels[i] === 0);

describe("distanceInside / deepPoints", () => {
  it("measures the Euclidean distance to the outside, the box's border counting as outside", () => {
    const w = 9;
    const h = 7;
    const m = new Uint8Array(w * h).fill(1);
    m[3 * w + 4] = 0; // a hole in the middle
    const d = distanceInside(m, w, h);
    expect(d[0]).toBe(1); // corner: the border is outside
    expect(d[3 * w + 4]).toBe(0);
    expect(d[3 * w + 5]).toBe(1);
    expect(d[3 * w + 6]).toBeCloseTo(2, 5); // 2 from the hole, 3 from the right border
    expect(d[1 * w + 3]).toBeCloseTo(Math.min(2, Math.hypot(1, 2)), 5); // (3,1): the border 2 above, the hole at (4,3)
    expect(distanceInside(new Uint8Array(4), 2, 2).every((v) => v === 0)).toBe(true);
  });

  it("puts one point in a disc's centre and spreads up to three along a bar", () => {
    const w = 60;
    const disc = new Uint8Array(w * w);
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) if ((x - 29.5) ** 2 + (y - 29.5) ** 2 <= 25 * 25) disc[y * w + x] = 1;
    const pd = deepPoints(disc, w, w, 3);
    expect(pd).toHaveLength(1);
    expect(Math.hypot(pd[0].x - 29.5, pd[0].y - 29.5)).toBeLessThan(1.5);
    const bw = 240;
    const bh = 30;
    const bar = new Uint8Array(bw * bh).fill(1);
    const pb = deepPoints(bar, bw, bh, 3);
    expect(pb).toHaveLength(3);
    const xs = pb.map((p) => p.x).sort((a, b) => a - b);
    expect(xs[2] - xs[0]).toBeGreaterThan(150);
    for (const p of pb) expect(p.depth).toBeGreaterThanOrEqual(0.35 * 15);
    expect(deepPoints(new Uint8Array(16), 4, 4)).toEqual([]);
  });
});

describe("partsOfSample", () => {
  it("finds the parts over 150 px inside the region as the track carries it, with their box, area and mean score", () => {
    const s = sample(8, [{ x: 120, y: 100, r: 20 }, { x: 200, y: 150, r: 5 }]);
    // Detection outside the region does not count.
    for (let y = 0; y < 20; y++) for (let x = 0; x < 30; x++) put(s, y * W + x);
    const sp = partsOfSample(s, geom)!;
    expect(sp.frame).toBe(8);
    expect(sp.parts).toHaveLength(1);
    const p = sp.parts[0];
    expect(p.area).toBeGreaterThan(1200);
    expect(p.area).toBeLessThan(1300);
    expect(p.bbox).toEqual([100, 80, 140, 120]);
    expect(p.meanScore).toBeCloseTo(2, 5);
    expect(p.exits).toEqual({ left: false, top: false, right: false, bottom: false });
    // The small disc is detected (the clean surface keeps away from it) but is no part.
    expect(sp.detected[(150 - sp.rb.y0) * sp.rb.w + (200 - sp.rb.x0)]).toBe(1);
    // A moved region: carried by H, and the part's box carried back to the reference frame.
    const moved = partsOfSample(sample(8, [{ x: 130, y: 95, r: 20 }], shift(10, -5)), geom)!;
    expect(moved.region[0]).toEqual([50, 25]);
    expect(moved.parts[0].refBox.map(Math.round)).toEqual([100, 80, 140, 120]);
  });

  it("takes a part whose median score is under the seed level for a faint difference, not something in front", () => {
    // Light drifting over a screen: a large part seeded at a few spots, mostly just over the low threshold.
    const s = sample(0, [{ x: 120, y: 100, r: 30 }], I, 1.0);
    const sp = partsOfSample(s, geom)!;
    expect(sp.parts).toEqual([]);
    expect(sp.detected[(100 - sp.rb.y0) * sp.rb.w + (120 - sp.rb.x0)]).toBe(1); // still kept off by background points
    expect(partsOfSample(s, geom, { minMedianScore: 0.5 })!.parts).toHaveLength(1);
    // Without a score there is no floor.
    expect(partsOfSample({ ...s, score: null }, geom)!.parts).toHaveLength(1);
    // A few seeded spots do not make a faint part solid: the median, not the mean, is held against the floor.
    const seeded = sample(0, [{ x: 120, y: 100, r: 30 }], I, 1.0);
    let k = 0;
    for (let i = 0; i < seeded.matte.length; i++) if (seeded.matte[i] && k++ % 5 === 0) (seeded.score as Float32Array)[i] = 6;
    const faint = partsOfSample(seeded, geom, { minMedianScore: 0 })!.parts[0];
    expect(faint.meanScore).toBeGreaterThan(1.6);
    expect(faint.medianScore).toBeCloseTo(1, 5);
    expect(partsOfSample(seeded, geom)!.parts).toEqual([]);
  });

  it("reads a detection given in its own box, refuses a wrong size, and skips an untracked frame", () => {
    const full = sample(0, [{ x: 150, y: 120, r: 15 }]);
    const box = { x0: 100, y0: 90, w: 100, h: 60 };
    const m = new Uint8Array(box.w * box.h);
    for (let y = 0; y < box.h; y++) for (let x = 0; x < box.w; x++) m[y * box.w + x] = full.matte[(box.y0 + y) * W + box.x0 + x];
    const a = partsOfSample(full, geom)!.parts[0];
    const b = partsOfSample({ frame: 0, H: I, matte: m, box }, geom)!.parts[0];
    expect(b.bbox).toEqual(a.bbox);
    expect(b.area).toBe(a.area);
    expect(b.meanScore).toBe(1); // no score: 1
    expect(() => partsOfSample({ frame: 0, H: I, matte: new Uint8Array(10), box }, geom)).toThrow(/has 10 px/);
    expect(() => partsOfSample({ frame: 0, H: I, matte: m, score: new Float32Array(3), box }, geom)).toThrow(/score/);
    expect(partsOfSample(sample(4, [{ x: 150, y: 120, r: 15 }], null), geom)).toBeNull();
    // The region wholly off the comp: no parts.
    expect(partsOfSample(sample(4, [], shift(1000, 0)), geom)!.parts).toEqual([]);
  });

  it("says on which sides a part runs off the surface: the region's outline or the frame's edge", () => {
    // A bar coming in over the right side of the region (the matte goes on past it, as the occluder's does).
    const s = sample(0, []);
    for (let y = 100; y < 130; y++) for (let x = 200; x < 320; x++) put(s, y * W + x);
    const p = partsOfSample(s, geom)!.parts[0];
    expect(p.exits).toEqual({ left: false, top: false, right: true, bottom: false });
    expect(p.bbox).toEqual([200, 100, 280, 130]);
    // A region reaching past the frame's left edge: a part on that edge runs off the visible surface there.
    const g2: PromptGeometry = { width: W, height: Hh, region: [[-40, 30], [200, 30], [200, 210], [-40, 210]] };
    const s2 = sample(0, []);
    for (let y = 60; y < 90; y++) for (let x = 0; x < 50; x++) put(s2, y * W + x);
    expect(partsOfSample(s2, g2)!.parts[0].exits).toEqual({ left: true, top: false, right: false, bottom: false });
    // A slanted outline (a screen in perspective): the side is the outline's outward direction, not every bbox side it reaches.
    const g3: PromptGeometry = { width: W, height: Hh, region: [[40, 30], [260, 20], [300, 220], [40, 210]] };
    const s3 = sample(0, []);
    for (let y = 100; y < 160; y++) for (let x = 150; x < 320; x++) put(s3, y * W + x);
    const p3 = partsOfSample(s3, g3)!.parts[0];
    expect(p3.exits.right).toBe(true);
    expect(p3.exits.top || p3.exits.bottom || p3.exits.left).toBe(false);
  });
});

describe("autoPrompts", () => {
  it("prompts a moving disc once, on the sample with the largest area x mean score", () => {
    // Frame 12's disc is the largest but its score is only at the seed level: area x score picks another frame.
    const samples = [0, 4, 8, 12, 16].map((f, k) => sample(f, [{ x: 80 + 30 * k, y: 120, r: k === 3 ? 22 : 20 }], I, k === 3 ? 1.6 : 2));
    const plan = autoPrompts(samples, geom);
    expect(plan.objects).toHaveLength(1);
    expect(plan.dropped).toEqual([]);
    const ob = plan.prompts.objects[0];
    expect(ob).toMatchObject({ id: 1, name: "occluder 1" });
    expect(ob.prompts).toHaveLength(1);
    const pr = ob.prompts[0];
    expect(pr.frame).not.toBe(12);
    const k = [0, 4, 8, 12, 16].indexOf(pr.frame);
    const cx = 80 + 30 * k;
    expect(pr.box).toEqual([cx - 20 - 4, 120 - 20 - 4, cx + 20 + 4, 120 + 20 + 4]);
    expect(pos(pr)).toHaveLength(1);
    expect(Math.hypot(pos(pr)[0][0] - cx, pos(pr)[0][1] - 120)).toBeLessThan(2);
    // Background: 2-4 points just outside the box, inside the region, away from the disc.
    const ns = neg(pr);
    expect(ns.length).toBeGreaterThanOrEqual(2);
    expect(ns.length).toBeLessThanOrEqual(4);
    for (const q of ns) {
      expect(inBox(q, pr.box!)).toBe(false);
      expect(pointInPolygon(REGION, q[0], q[1])).toBe(true);
      expect(Math.hypot(q[0] - cx, q[1] - 120)).toBeGreaterThan(28);
      expect(Math.hypot(q[0] - cx, q[1] - 120)).toBeLessThan(120);
    }
    expect(ob.prompts[0].labels).toEqual([...pos(pr).map(() => 1), ...ns.map(() => 0)]);
    expect(plan.objects[0].frames).toEqual([0, 4, 8, 12, 16]);
  });

  it("finds an object entering mid-shot, and leaves untracked samples out", () => {
    const samples = [0, 4, 8, 12, 16, 20].map((f, k) => sample(f, k < 3 ? [] : [{ x: 200, y: 100 + 10 * k, r: 15 + 3 * k }], k === 1 ? null : I));
    const plan = autoPrompts(samples, geom);
    expect(plan.objects).toHaveLength(1);
    expect(plan.objects[0].frames).toEqual([12, 16, 20]);
    expect(plan.prompts.objects[0].prompts[0].frame).toBe(20);
    expect(plan.notes.some((n) => /1 sampled frame\(s\) have no track/.test(n))).toBe(true);
    expect(plan.samples).toHaveLength(5);
  });

  it("keeps two objects at once apart, the larger first", () => {
    const samples = [0, 4, 8, 12].map((f, k) =>
      sample(f, [
        { x: 80 + 10 * k, y: 80, r: 18 },
        { x: 230 - 10 * k, y: 160, r: 24 },
      ]),
    );
    const plan = autoPrompts(samples, geom);
    expect(plan.prompts.objects.map((o) => o.id)).toEqual([1, 2]);
    const [big, small] = plan.prompts.objects.map((o) => o.prompts[0]);
    expect(pos(big)[0][1]).toBeGreaterThan(140);
    expect(pos(small)[0][1]).toBeLessThan(100);
    // Neither box holds the other's centre, and no background point lands on the other disc.
    expect(inBox([80, 80], big.box!)).toBe(false);
    expect(inBox([230, 160], small.box!)).toBe(false);
    for (const pr of [big, small]) {
      const k = [0, 4, 8, 12].indexOf(pr.frame);
      for (const q of neg(pr)) {
        expect(Math.hypot(q[0] - (80 + 10 * k), q[1] - 80)).toBeGreaterThan(18);
        expect(Math.hypot(q[0] - (230 - 10 * k), q[1] - 160)).toBeGreaterThan(24);
      }
    }
    expect(plan.owner.every((row) => row.length === 2 && row.includes(1) && row.includes(2))).toBe(true);
  });

  it("keeps an object that leaves and comes back as one object, with a prompt per appearance", () => {
    // In at the right (frames 0-8), off the surface (12-24), back in at the right (28-36); a second disc elsewhere meanwhile.
    const at = (f: number): Disc[] => {
      if (f <= 8) return [{ x: 250 - 5 * (f / 4), y: 120, r: 20 }];
      if (f <= 24) return f === 16 ? [{ x: 100, y: 60, r: 16 }] : [];
      return [{ x: 248 + 2 * ((f - 28) / 4), y: 125, r: 22 }];
    };
    const samples = [0, 4, 8, 12, 16, 20, 24, 28, 32, 36].map((f) => sample(f, at(f)));
    const plan = autoPrompts(samples, geom);
    const back = plan.prompts.objects.find((o) => o.prompts.length === 2)!;
    expect(back).toBeDefined();
    expect(back.prompts.map((p) => p.frame).every((f) => f <= 8 || f >= 28)).toBe(true);
    expect(back.prompts[0].frame).toBeLessThanOrEqual(8);
    expect(back.prompts[1].frame).toBeGreaterThanOrEqual(28);
    // The disc at frame 16, far from where the first one left, is an object of its own.
    expect(plan.prompts.objects).toHaveLength(2);
    expect(plan.objects.find((o) => o.id !== back.id)!.frames).toEqual([16]);
  });

  it("counts a short dropout of the detection as the same appearance (one prompt)", () => {
    const samples = [0, 4, 8, 12, 16, 20].map((f, k) => sample(f, k === 2 ? [] : [{ x: 120 + 4 * k, y: 120, r: 20 }]));
    const plan = autoPrompts(samples, geom);
    expect(plan.prompts.objects).toHaveLength(1);
    expect(plan.prompts.objects[0].prompts).toHaveLength(1);
    const long = autoPrompts(samples, geom, { shortGapSamples: 0 });
    expect(long.prompts.objects).toHaveLength(1);
    expect(long.prompts.objects[0].prompts).toHaveLength(2);
  });

  it("carries the box to the frame's edge where the part runs off the surface; or keeps it, or drops it", () => {
    // An arm over the right side of the surface, on to the frame's edge.
    const s = sample(0, []);
    for (let y = 100; y < 140; y++) for (let x = 150; x < 320; x++) put(s, y * W + x);
    const pr = autoPrompts([s], geom).prompts.objects[0].prompts[0];
    expect(pr.box).toEqual([146, 96, 320, 144]);
    for (const q of pos(pr)) expect(q[0]).toBeLessThan(280); // inside the surface
    for (const q of neg(pr)) expect(pointInPolygon(REGION, q[0], q[1])).toBe(true);
    expect(autoPrompts([s], geom, { exitBox: "part" }).prompts.objects[0].prompts[0].box).toEqual([146, 96, 284, 144]);
    const none = autoPrompts([s], geom, { exitBox: "none" }).prompts.objects[0].prompts[0];
    expect(none.box).toBeUndefined();
    expect(pos(none).length).toBeGreaterThanOrEqual(1);
    expect(neg(none).length).toBeGreaterThanOrEqual(2);
    // A body below the surface's bottom edge: the box goes down to the frame's bottom.
    const b = sample(0, []);
    for (let y = 120; y < 240; y++) for (let x = 120; x < 180; x++) if (y > 150 || (x - 150) ** 2 + (y - 150) ** 2 < 900) put(b, y * W + x);
    const pb = autoPrompts([b], geom).prompts.objects[0].prompts[0];
    expect(pb.box).toEqual([116, 117, 184, 240]);
  });

  it("carries the box on only where most of the part's outline meets the surface's edge", () => {
    // A body over the bottom edge, its shoulder just touching the right edge: the box goes down, not across the frame.
    const s = sample(0, []);
    for (let y = 100; y < 240; y++) for (let x = 180; x < 283; x++) if (y > 190 || x < 270) put(s, y * W + x);
    const p = partsOfSample(s, geom)!.parts[0];
    expect(p.exits.bottom && p.exits.right).toBe(true);
    expect(p.exitPx[3]).toBeGreaterThan(p.exitPx[2]);
    const major = autoPrompts([s], geom).prompts.objects[0].prompts[0];
    expect(major.box).toEqual([176, 96, 284, 240]);
    const every = autoPrompts([s], geom, { exitBox: "frame" }).prompts.objects[0].prompts[0];
    expect(every.box).toEqual([176, 96, 320, 240]);
  });

  it("finds background points inside the box when the surface outside it is taken", () => {
    // A thick diagonal band reaching every side of the region: little clean surface outside its box.
    const s = sample(0, []);
    for (let y = 30; y < 210; y++) for (let x = 40; x < 280; x++) if (Math.abs((x - 40) * 0.75 - (y - 30)) < 28) put(s, y * W + x);
    const plan = autoPrompts([s], geom);
    const pr = plan.prompts.objects[0].prompts[0];
    expect(neg(pr).length).toBeGreaterThanOrEqual(2);
    for (const q of neg(pr)) {
      expect(s.matte[Math.floor(q[1]) * W + Math.floor(q[0])]).toBe(0);
      expect(pointInPolygon(REGION, q[0], q[1])).toBe(true);
    }
    const inside = autoPrompts([s], geom, { negatives: "inside" }).prompts.objects[0].prompts[0];
    expect(neg(inside).length).toBeGreaterThanOrEqual(2);
    for (const q of neg(inside)) expect(inBox(q, inside.box!)).toBe(true);
  });

  it("keeps at most maxObjects, the largest first, and says what was dropped", () => {
    const discs: Disc[] = [];
    for (let k = 0; k < 8; k++) discs.push({ x: 70 + (k % 4) * 60, y: k < 4 ? 75 : 165, r: 10 + k });
    const plan = autoPrompts([sample(0, discs), sample(4, discs)], geom);
    expect(plan.prompts.objects).toHaveLength(6);
    expect(plan.objects.map((o) => o.area)).toEqual([...plan.objects.map((o) => o.area)].sort((a, b) => b - a));
    expect(plan.dropped).toHaveLength(2);
    expect(plan.dropped.every((d) => d.area < plan.objects[5].area && d.reason.includes("6"))).toBe(true);
    expect(plan.notes.some((n) => n.includes("2 more object(s) left out"))).toBe(true);
    expect(plan.owner[0].filter((v) => v < 0)).toHaveLength(2);
    expect(autoPrompts([sample(0, discs)], geom, { maxObjects: 2 }).prompts.objects).toHaveLength(2);
  });

  it("links parts in the reference frame: a part still on the surface while the camera pans stays one object", () => {
    // The surface pans 30 px a sample; the part stays on the same spot of it.
    const samples = [0, 4, 8, 12].map((f, k) => sample(f, [{ x: 150 + 30 * k, y: 120, r: 15 }], shift(30 * k, 0)));
    expect(autoPrompts(samples, geom).objects).toHaveLength(1);
    // Without the pan in H, parts that far apart on the surface are objects of their own.
    const still = [0, 4, 8].map((f, k) => sample(f, [{ x: 70 + 80 * k, y: 120, r: 15 }]));
    expect(autoPrompts(still, geom).objects).toHaveLength(3);
    // A fast one, a box's width or less from where it was: still one object.
    const fast = [0, 4, 8, 12].map((f, k) => sample(f, [{ x: 100 + 40 * k, y: 120, r: 15 }]));
    expect(autoPrompts(fast, geom).objects).toHaveLength(1);
  });

  it("builds nothing from nothing", () => {
    const plan = autoPrompts([sample(0, []), sample(4, [{ x: 100, y: 100, r: 5 }])], geom);
    expect(plan.prompts.objects).toEqual([]);
    expect(buildPrompts([], geom).objects).toEqual([]);
  });
});

describe("coverageCheck", () => {
  const frames = [0, 4, 8, 12, 16, 20];
  const discAt = (k: number): Disc => ({ x: 90 + 20 * k, y: 120, r: 22 });
  const fill = (d: Disc) => sample(0, [d]).matte as Uint8Array;

  it("covers the parts a SAM object meets; an object SAM lost for a while gets one extra prompt there", () => {
    const plan = autoPrompts(
      frames.map((f, k) => sample(f, [discAt(k)])),
      geom,
    );
    expect(plan.prompts.objects).toHaveLength(1);
    // SAM follows the disc, a little fatter (it takes more than the detection: still covered).
    const good = coverageCheck(plan.samples, plan, (id, f) => fill({ ...discAt(frames.indexOf(f)), r: 26 }), geom);
    expect(good.added).toEqual([]);
    expect(good.covered).toBe(6);
    expect(good.checked).toBe(6);
    expect(good.parts).toHaveLength(6);
    for (const r of good.parts) {
      expect(r.covered).toBe(true);
      expect(r.share).toBe(1);
      expect(r.iou).toBeGreaterThan(0.6);
      expect(r.iou).toBeLessThan(0.8); // SAM is fatter than the detection: IoU drops, the share does not
      expect(r).toMatchObject({ nearest: 1, owner: 1 });
    }
    // SAM loses it on frames 12 and 16: one extra prompt for object 1 on one of them.
    const lost = coverageCheck(plan.samples, plan, (id, f) => (f === 12 || f === 16 ? null : fill(discAt(frames.indexOf(f)))), geom);
    expect(lost.uncovered.map((u) => u.frame)).toEqual([12, 16]);
    expect(lost.added).toHaveLength(1);
    expect(lost.added[0]).toMatchObject({ id: 1, kind: "extra" });
    expect([12, 16]).toContain(lost.added[0].frame);
    const ob = lost.prompts.objects[0];
    expect(ob.prompts).toHaveLength(2);
    expect(ob.prompts.map((p) => p.frame)).toEqual([...ob.prompts.map((p) => p.frame)].sort((a, b) => a - b));
    // The input is not changed.
    expect(plan.prompts.objects[0].prompts).toHaveLength(1);
    // A SAM mask somewhere else on the surface does not cover it either.
    const off = coverageCheck(plan.samples, plan, (id, f) => (f === 20 ? fill({ x: 100, y: 60, r: 15 }) : fill(discAt(frames.indexOf(f)))), geom);
    expect(off.uncovered.map((u) => u.frame)).toEqual([20]);
    expect(off.uncovered[0]).toMatchObject({ iou: 0, share: 0, covered: false });
    // SAM's object overlapping a fifth of the part, most of it beside it: uncovered at the default share, covered at a lower one.
    const beside = (id: number, f: number) => {
      const d = discAt(frames.indexOf(f));
      return fill({ ...d, x: d.x + 1.4 * d.r });
    };
    const b = coverageCheck(plan.samples, plan, beside, geom);
    expect(b.uncovered).toHaveLength(6);
    for (const r of b.parts) {
      expect(r.share).toBeGreaterThan(0.12);
      expect(r.share).toBeLessThan(0.3);
    }
    expect(coverageCheck(plan.samples, plan, beside, geom, { minShare: 0.1 }).uncovered).toEqual([]);
    // A mask of another size is refused, not read as empty.
    expect(() => coverageCheck(plan.samples, plan, () => new Uint8Array(10), geom)).toThrow(/SAM mask of object 1 on frame 0 has 10 px/);
    // A fifth of the part, all of SAM's object inside it: SAM has the object there, the detection is larger (covered).
    const slice = (id: number, f: number) => {
      const d = discAt(frames.indexOf(f));
      const m = fill(d);
      for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) if (x > d.x - d.r + 0.52 * d.r) m[y * W + x] = 0;
      return m;
    };
    const s = coverageCheck(plan.samples, plan, slice, geom);
    expect(s.parts.every((r) => r.share < 0.3 && r.covered)).toBe(true);
    expect(s.added).toEqual([]);
  });

  it("leaves a detection larger than the object alone when SAM's object lies inside it", () => {
    // Light drifting over the surface next to a hand: the detection is a big blob holding the hand; SAM has the hand.
    const blob = (k: number): Disc => ({ x: 160, y: 120, r: 70 + k });
    const samples = frames.map((f, k) => sample(f, [blob(k)]));
    const plan = autoPrompts(samples, geom);
    const hand = (id: number, f: number) => fill({ x: 140 + frames.indexOf(f), y: 110, r: 30 });
    const res = coverageCheck(plan.samples, plan, hand, geom);
    expect(res.parts.every((r) => r.share < 0.3)).toBe(true); // a fifth of the blob or less
    expect(res.added).toEqual([]);
    expect(res.uncovered).toEqual([]);
    // A hand too small to say where the object is does not count as inside.
    const speck = coverageCheck(plan.samples, plan, () => fill({ x: 160, y: 120, r: 5 }), geom);
    expect(speck.uncovered).toHaveLength(6);
  });

  it("makes a new object of what no SAM object covers and no prompt was for, within the cap", () => {
    // Two objects; the cap keeps one; SAM covers only that one.
    const two = frames.map((f, k) => sample(f, [discAt(k), { x: 240, y: 60, r: 12 }]));
    const plan = autoPrompts(two, geom, { maxObjects: 1 });
    expect(plan.prompts.objects).toHaveLength(1);
    expect(plan.dropped).toHaveLength(1);
    const res = coverageCheck(plan.samples, plan, (id, f) => fill(discAt(frames.indexOf(f))), geom, { maxObjects: 2 });
    expect(res.uncovered).toHaveLength(6);
    expect(res.added).toHaveLength(1);
    expect(res.added[0]).toMatchObject({ id: 2, kind: "new" });
    expect(res.prompts.objects.map((o) => o.name)).toEqual(["occluder 1", "occluder 2"]);
    const pr = res.prompts.objects[1].prompts[0];
    expect(inBox([240, 60], pr.box!)).toBe(true);
    // At the cap nothing is added, and it says so.
    const full = coverageCheck(plan.samples, plan, (id, f) => fill(discAt(frames.indexOf(f))), geom, { maxObjects: 1 });
    expect(full.added).toEqual([]);
    expect(full.notes.some((n) => n.includes("left out"))).toBe(true);
  });

  it("does not hand an object a second thing to follow: a part far from where SAM has it becomes a new object", () => {
    // One object over the shot whose detection, on the last samples, also shows a second disc linked to it.
    const samples = frames.map((f, k) => sample(f, k < 4 ? [{ x: 150, y: 120, r: 25 }] : [{ x: 150, y: 120, r: 25 }, { x: 150, y: 175, r: 14 }]));
    // Linked through overlapping boxes: one object, owner of both parts.
    const plan = autoPrompts(samples, geom);
    const res = coverageCheck(plan.samples, plan, () => fill({ x: 150, y: 120, r: 25 }), geom);
    expect(res.added.length).toBeGreaterThanOrEqual(1);
    expect(res.added.every((a) => a.kind === (a.id === 1 ? "extra" : "new"))).toBe(true);
  });
});
