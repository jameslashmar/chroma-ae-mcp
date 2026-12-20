/**
 * ae_screen_draft create with follow_track: the time the draft is made at is on the comp's frame grid, and the nulls have a
 * key at that time, so the receipt's "within 0.5 px of the given corners at that time" holds between the track's solved frames.
 */
import { describe, expect, it } from "vitest";
import type { Mat3, PlanarFrame, PlanarTrack, Vec2 } from "../src/tools/ext/planar-math.js";
import { followKeys } from "../src/tools/ext/screendraft.js";
import { snapToFrame } from "../src/tools/ext/screendraft-core.js";

const frame = (time: number, tx: number): PlanarFrame => ({ time, ok: true, H: [1, 0, tx, 0, 1, 0, 0, 0, 1] as Mat3, points: [], confidence: [], rms_px: 0, inliers: 4 });

/** A track solved every `step` frames at 25 fps, moving 100 px a second to the right. */
function track(step: number): PlanarTrack {
  const frames: PlanarFrame[] = [];
  for (let i = 0; i <= 50; i += step) frames.push(frame(i / 25, (i / 25) * 100));
  return { version: 1, track_id: "t", comp_id: 1, comp_size: [480, 270], fps: 25, ref_time: 0, model: "translate", ref_points: [], frames, source: "test", created: "" };
}
const CORNERS: Vec2[] = [[160, 90], [320, 90], [320, 180], [160, 180]];

describe("snapToFrame", () => {
  it("rounds to the nearest frame and clamps to the comp", () => {
    expect(snapToFrame(1.23, 25, 4)).toBeCloseTo(1.24, 9);
    expect(snapToFrame(1.231, 25, 4)).toBeCloseTo(1.24, 9);
    expect(snapToFrame(1.218, 25, 4)).toBeCloseTo(1.2, 9);
    expect(snapToFrame(-1, 25, 4)).toBe(0);
    expect(snapToFrame(9, 25, 4)).toBeCloseTo(4 - 1 / 25, 9);
    expect(snapToFrame(3.995, 25, 4)).toBeCloseTo(3.96, 9);
  });
  it("uses 25 fps when the comp's rate is unusable", () => {
    expect(snapToFrame(1.23, 0, 4)).toBeCloseTo(1.24, 9);
  });
});

describe("followKeys", () => {
  it("has a key at the time itself, equal to the corners, when a track solved every second frame skips it", () => {
    const t = 0.49; // between the solved frames 0.48 and 0.56, within half a frame of the first
    const k = followKeys(track(2), CORNERS, t, 2)!;
    const i = k.times.findIndex((x) => Math.abs(x - t) < 1e-6);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(k.corners[i]).toEqual(CORNERS);
    expect(k.times).toEqual([...k.times].sort((a, b) => a - b));
    expect(new Set(k.times).size).toBe(k.times.length);
  });
  it("adds no second key when a solved frame already is at the time", () => {
    const k = followKeys(track(1), CORNERS, 0.52, 2)!;
    expect(k.times.filter((x) => Math.abs(x - 0.52) < 1e-6)).toHaveLength(1);
    expect(k.corners[k.times.findIndex((x) => Math.abs(x - 0.52) < 1e-6)]).toEqual(CORNERS);
  });
  it("stays within the host's 3000 keys when 3000 frames are solved and the time falls between them", () => {
    const frames: PlanarFrame[] = [];
    for (let i = 0; i < 3000; i++) frames.push(frame(i * 0.04, i));
    const t: PlanarTrack = { ...track(1), frames };
    const k = followKeys(t, CORNERS, 0.05, 200)!;
    expect(k.times.length).toBeLessThanOrEqual(3000);
    expect(k.times.some((x) => Math.abs(x - 0.05) < 1e-6)).toBe(true);
  });
});
