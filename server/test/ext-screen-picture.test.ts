import { describe, expect, it } from "vitest";
import type { PictureBlock, PictureCheck } from "../src/picture-verdict.js";
import { identityH, type PlanarFrame, type PlanarTrack, type Vec2 } from "../src/tools/ext/planar-math.js";
import { TRACK_QUALITY_LIMITS, trackCoverage, trackEndedReport, trackQuality } from "../src/tools/ext/planar.js";
import {
  assessCorners,
  competingRectangles,
  CORNER_FRAMES_MAX,
  CORNER_FRAMES_MIN,
  cornersInsideComp,
  cornersPictureCheck,
  cornersProblem,
  planCornerTimes,
  mergePicture,
  screenReport,
  coveragePictureCheck,
  trackGateRefusal,
  trackPictureCheck,
  worstTrackTimes,
  type CornerFrame,
} from "../src/tools/ext/screenrep.js";

// ---------- the track gate ----------

/** A track of `n` frames at `fps`, every frame ok unless `bad` says so; `expected` gives a frame's expected error. */
function track(n: number, o: { fps?: number; bad?: number[]; expected?: Record<number, number>; height?: number; extra?: Partial<PlanarTrack> } = {}): PlanarTrack {
  const fps = o.fps ?? 10;
  const frames: PlanarFrame[] = Array.from({ length: n }, (_, k) => {
    const ok = !(o.bad ?? []).includes(k);
    return { time: k / fps, ok, H: ok ? identityH() : null, points: [], confidence: [], rms_px: 0, inliers: 4, ...(o.expected?.[k] !== undefined ? { expected_px: o.expected[k] } : {}) } as PlanarFrame;
  });
  return { version: 1, track_id: "trk_gate", comp_id: 1, comp_size: [1920, o.height ?? 1080], fps, ref_time: 0, model: "similarity", ref_points: [[100, 80], [200, 120]], frames, source: "test", created: "2026-01-01T00:00:00.000Z", ...o.extra };
}
const row = (t: ReturnType<typeof trackQuality>, name: string) => t.checks.find((c) => c.check === name)!;
const range = (n: number, from: number): number[] => Array.from({ length: n }, (_, i) => from + i);

describe("trackQuality: each limit at its boundary", () => {
  it("passes a clean track, with every limit named", () => {
    const q = trackQuality(track(100));
    expect(q.verdict).toBe("pass");
    expect(q.frames).toBe(100);
    expect(row(q, "not_ok_share")).toMatchObject({ verdict: "pass", warn_limit: 0.03, refuse_limit: 0.1, unit: "share" });
    expect(row(q, "longest_interpolated_run")).toMatchObject({ verdict: "pass", measured: 0, warn_limit: 0.2, refuse_limit: 0.5, unit: "s" });
    expect(TRACK_QUALITY_LIMITS.cornerJitterPx).toEqual({ warn: 1.5, refuse: 3 });
  });

  it("share of frames that are not ok: more than 3% warns, more than 10% refuses (strictly more)", () => {
    // 100 frames, the unsolved ones scattered so no run is long.
    const scattered = (count: number) => Array.from({ length: count }, (_, i) => 1 + i * 8);
    expect(row(trackQuality(track(100, { bad: scattered(3) })), "not_ok_share").verdict).toBe("pass");
    expect(row(trackQuality(track(100, { bad: scattered(4) })), "not_ok_share").verdict).toBe("warn");
    expect(row(trackQuality(track(100, { bad: scattered(10) })), "not_ok_share").verdict).toBe("warn");
    const eleven = trackQuality(track(100, { bad: scattered(11) }));
    expect(row(eleven, "not_ok_share")).toMatchObject({ verdict: "refuse", measured: 0.11 });
    expect(eleven.verdict).toBe("refuse");
  });

  it("the share counts the span between the first and the last solved frame: a screen leaving the frame is no weak track", () => {
    const q = trackQuality(track(50, { bad: [...range(10, 0), ...range(15, 35)] }));
    expect(row(q, "not_ok_share")).toMatchObject({ verdict: "pass", measured: 0 });
  });

  it("longest interpolated run: more than 0.2 s warns, more than 0.5 s refuses; runs at the ends are not interpolated", () => {
    const at = (k: number) => row(trackQuality(track(200, { fps: 10, bad: range(k, 50) })), "longest_interpolated_run");
    expect(at(2)).toMatchObject({ verdict: "pass", measured: 0.2 });
    expect(at(3)).toMatchObject({ verdict: "warn", measured: 0.3, from: 5, to: 5.2 });
    expect(at(5)).toMatchObject({ verdict: "warn", measured: 0.5 });
    const six = at(6);
    expect(six).toMatchObject({ verdict: "refuse", measured: 0.6, from: 5, to: 5.5, refuse_limit: 0.5, unit: "s" });
    // A long stretch at the very start or end is not between two solved frames.
    expect(row(trackQuality(track(200, { bad: range(8, 0) })), "longest_interpolated_run")).toMatchObject({ verdict: "pass", measured: 0 });
    expect(row(trackQuality(track(200, { bad: range(8, 192) })), "longest_interpolated_run")).toMatchObject({ verdict: "pass", measured: 0 });
  });

  it("worst expected error: more than 2 px warns and more than 4 px refuses at 1080 lines, scaled above it", () => {
    const worst = (px: number, height = 1080) => row(trackQuality(track(40, { height, expected: { 5: 1, 20: px } })), "worst_expected_error");
    expect(worst(2)).toMatchObject({ verdict: "pass", measured: 2 });
    expect(worst(2.01)).toMatchObject({ verdict: "warn" });
    expect(worst(4)).toMatchObject({ verdict: "warn" });
    expect(worst(4.01)).toMatchObject({ verdict: "refuse", warn_limit: 2, refuse_limit: 4, from: 2, to: 2 });
    // A 2160-line comp: limits twice as big.
    expect(worst(4.01, 2160)).toMatchObject({ verdict: "warn", warn_limit: 4, refuse_limit: 8 });
    expect(worst(8.01, 2160)).toMatchObject({ verdict: "refuse" });
    // A comp under 1080 lines is not held to smaller limits than 1080's.
    expect(worst(3, 540)).toMatchObject({ verdict: "warn", refuse_limit: 4 });
    // The reference frame has no error of its own to count.
    const refOnly = trackQuality(track(40, { expected: { 0: 99 } }));
    expect(refOnly.checks.find((c) => c.check === "worst_expected_error")).toBeUndefined();
  });

  it("only the frames inside the range are judged for share, runs and expected error", () => {
    const t = track(200, { bad: range(8, 150), expected: { 160: 9, 20: 1 } });
    expect(trackQuality(t).verdict).toBe("refuse");
    const early = trackQuality(t, { start: 0, end: 10 });
    expect(early.verdict).toBe("pass");
    expect(early.frames).toBe(101);
    const late = trackQuality(t, { start: 14, end: 17 });
    expect(row(late, "longest_interpolated_run").verdict).toBe("refuse");
  });

  it("corner jitter: more than 1.5 warns, more than 3 refuses (the whole track)", () => {
    // Third differences of a corner's path are what jitter is: an alternating offset of d on every other frame.
    const jittered = (d: number): PlanarTrack => {
      const t = track(60);
      t.frames.forEach((f, k) => {
        f.H = [1, 0, k % 2 ? d : 0, 0, 1, 0, 0, 0, 1];
      });
      t.tracking = { quad: [[100, 80], [300, 80], [300, 200], [100, 200]] } as PlanarTrack["tracking"];
      return t;
    };
    const jitter = (d: number) => row(trackQuality(jittered(d)), "corner_jitter");
    expect(jitter(0).verdict).toBe("pass");
    const small = jitter(0.3);
    expect(small.measured).toBeLessThan(1.5);
    expect(small.verdict).toBe("pass");
    const mid = jitter(2.5);
    expect(mid.measured).toBeGreaterThan(1.5);
    expect(mid.measured).toBeLessThanOrEqual(3);
    expect(mid.verdict).toBe("warn");
    expect(jitter(4.5).verdict).toBe("refuse");
  });

  it("the worst corner jump (path_check): more than 8 px at 1080 lines refuses, with no warn level", () => {
    const withJump = (px: number, height = 1080) =>
      track(40, { height, extra: { tracking: { path_check: { per_corner: { UL: { worst_jump_px: 1, worst_jump_frame: 3 }, UR: { worst_jump_px: px, worst_jump_frame: 25 } } } } as unknown as PlanarTrack["tracking"] } });
    const jump = (px: number, height?: number) => row(trackQuality(withJump(px, height)), "path_jump");
    expect(jump(8)).toMatchObject({ verdict: "pass", measured: 8, warn_limit: null });
    expect(jump(8.01)).toMatchObject({ verdict: "refuse", refuse_limit: 8, from: 2.5, to: 2.5 });
    expect(jump(12, 2160)).toMatchObject({ verdict: "pass", refuse_limit: 16 });
  });
});

describe("the refusal and the check the gate gives", () => {
  it("names the check, the value, the limit and the time, and lets the user decide", () => {
    const q = trackQuality(track(200, { bad: range(7, 50) }));
    const r = trackGateRefusal(q) as Record<string, any>;
    expect(r).toMatchObject({ ok: false, code: "track_quality", outcome: "not_applied", applied: false, needs_user: true });
    expect(r.gate).toMatchObject({ check: "longest_interpolated_run", measured: 0.7, limit: 0.5, unit: "s", measured_s: 0.7, limit_s: 0.5, from: 5, to: 5.6 });
    expect(r.next_steps.join(" ")).toMatch(/allow_weak_track: true and user_instruction/);
    expect(r.message).toMatch(/Nothing was written/);
  });

  it("picks the check furthest over its limit as the gate and lists the others", () => {
    const q = trackQuality(track(100, { bad: [...range(6, 10), ...range(6, 40), ...range(6, 70)] }));
    const r = trackGateRefusal(q) as Record<string, any>;
    expect(r.gate.check).toBe("not_ok_share");
    expect(r.also_over).toEqual([expect.objectContaining({ check: "longest_interpolated_run" })]);
  });

  it("is one track check in the picture: warn with the worst times, or pass", () => {
    expect(trackPictureCheck(trackQuality(track(100)), false)).toMatchObject({ check: "track", verdict: "pass" });
    const warn = trackPictureCheck(trackQuality(track(200, { bad: range(3, 50) })), false);
    expect(warn).toMatchObject({ check: "track", verdict: "warn", worst_times: [5, 5.2] });
    const accepted = trackPictureCheck(trackQuality(track(200, { bad: range(7, 50) })), true);
    expect(accepted.verdict).toBe("warn");
    expect(accepted.summary).toMatch(/user accepted this weak track/);
  });
});

// ---------- a track that ends before the shot does ----------

type Stop = { time: number; reason: "end" | "lost" | "cut" | "degenerate"; why?: string } | null;
const QUAD: Vec2[] = [[100, 80], [300, 80], [300, 200], [100, 200]];
/**
 * A stored ae_track_multi track of fps 10: frames 0..n-1 (the ones in `bad` not solved, a `shift` moving the surface by
 * that many px from the frame on), range 0..rangeEnd s, the reference at `ref`, and how each direction ended.
 */
function stopped(n: number, o: { bad?: number[]; ref?: number; rangeEnd?: number; forward?: Stop; backward?: Stop; shiftFrom?: number; shiftPx?: number; quad?: Vec2[] } = {}): PlanarTrack {
  const base = track(n, { bad: o.bad });
  const ref = o.ref ?? 0;
  const frames = base.frames.map((f, k) => {
    const H = f.H && o.shiftFrom !== undefined && k >= o.shiftFrom ? ([1, 0, (o.shiftPx ?? 0) * (k - o.shiftFrom + 1), 0, 1, 0, 0, 0, 1] as PlanarFrame["H"]) : f.H;
    // A frame the tracker could not solve still keeps the motion it had a guess for when a shift is asked.
    const kept = !f.ok && o.shiftFrom !== undefined && k >= o.shiftFrom ? ([1, 0, (o.shiftPx ?? 0) * (k - o.shiftFrom + 1), 0, 1, 0, 0, 0, 1] as PlanarFrame["H"]) : H;
    return { ...f, H: kept };
  });
  const dir = (stop: Stop) => ({ done: stop !== null, next_time: null, stop, last_points: [], last_H: identityH() });
  return {
    ...base,
    ref_time: ref / 10,
    frames,
    tracking: {
      options: {},
      range: { start: 0, end: o.rangeEnd ?? 9.9 },
      quad: o.quad ?? QUAD,
      forward: dir(o.forward === undefined ? { time: (o.rangeEnd ?? 9.9), reason: "end" } : o.forward),
      backward: dir(o.backward === undefined ? { time: 0, reason: "end" } : o.backward),
      dropped: [],
    },
  } as PlanarTrack;
}

describe("trackCoverage: how a direction ended", () => {
  it("reaching the end of the asked range is not ended early", () => {
    expect(trackCoverage(stopped(100))).toBeNull();
    expect(trackQuality(stopped(100)).checks.find((c) => c.check === "ended_early")).toBeUndefined();
  });

  it("lost before the end of the asked range: from when to when it covers, and how much is missing", () => {
    // Frames 60..79 were not solved (two seconds), then the direction stopped as lost at 8 s.
    const t = stopped(80, { bad: range(20, 60), forward: { time: 8, reason: "lost" } });
    const c = trackCoverage(t)!;
    expect(c).toMatchObject({ asked: [0, 9.9], covered: [0, 5.9], missing_s: 4, missing_share: 0.404 });
    expect(c.ends).toEqual([expect.objectContaining({ direction: "forward", reason: "lost", kind: "lost", at: 8, last_solved: 5.9, missing_s: 4 })]);
    const q = trackQuality(t);
    expect(q.verdict).toBe("refuse");
    expect(row(q, "ended_early")).toMatchObject({ verdict: "refuse", measured: 4, unit: "s", from: 0, to: 5.9 });
    expect(row(q, "ended_early").summary).toMatch(/covers 0-5\.9 s of the 0-9\.9 s asked.*missing/);
  });

  it("lost backwards: the covered range starts later", () => {
    const t = stopped(100, { ref: 80, bad: range(40, 0), backward: { time: 1.9, reason: "lost" } });
    const c = trackCoverage(t)!;
    expect(c.covered[0]).toBe(4);
    expect(c.ends[0]).toMatchObject({ direction: "backward", kind: "lost", missing_s: 4 });
    expect(trackQuality(t).verdict).toBe("refuse");
  });

  it("a range the caller shortened on purpose, or one that ends where the track stopped, is not refused", () => {
    const t = stopped(80, { bad: range(20, 60), forward: { time: 8, reason: "lost" } });
    expect(trackCoverage(t, { start: 0, end: 5.9 })).toBeNull();
    expect(trackQuality(t, { start: 0, end: 5 }).checks.find((c) => c.check === "ended_early")).toBeUndefined();
    expect(trackQuality(t, { start: 0, end: 7 }).verdict).toBe("refuse");
    // The track's own range was short (the caller asked for 0-5.9 s from the start): it reached its end.
    expect(trackCoverage(stopped(60, { rangeEnd: 5.9 }))).toBeNull();
  });

  it("the surface leaving the frame is a warning with the covered range, not a refusal", () => {
    // From frame 40 the surface slides 60 px to the right each frame: its right edge leaves a 1920 px comp.
    const t = stopped(60, { forward: { time: 6, reason: "lost" }, bad: range(20, 40), shiftFrom: 20, shiftPx: 100 });
    const c = trackCoverage(t)!;
    expect(c.ends[0].kind).toBe("left_frame");
    const q = trackQuality(t);
    expect(q.verdict).toBe("warn");
    expect(row(q, "ended_early")).toMatchObject({ verdict: "warn" });
    expect(row(q, "ended_early").summary).toMatch(/surface left the frame/);
  });

  it("a detected cut before the end of the range is a loud warning, never a refusal, with the covered range", () => {
    const t = stopped(25, { forward: { time: 2.5, reason: "cut" }, rangeEnd: 9.9 });
    expect(trackCoverage(t)!.ends[0].kind).toBe("cut");
    const q = trackQuality(t);
    expect(q.verdict).toBe("warn");
    expect(q.checks.find((c) => c.check === "ended_early")).toBeUndefined();
    expect(row(q, "ended_at_cut")).toMatchObject({ verdict: "warn", from: 0, to: 2.4 });
    expect(row(q, "ended_at_cut").summary).toMatch(/stops at a cut at 2\.5 s; the insert covers 0 to 2\.4 s of 0 to 9\.9 s.*if that is not a cut, track the rest and join it/);
    const c = coveragePictureCheck(q, false)!;
    expect(c).toMatchObject({ check: "ended_at_cut", verdict: "warn", worst_times: [0, 2.4] });
    expect(screenReport(block("warn", [c]), undefined)).toMatch(/ended_at_cut: The track stops at a cut at 2\.5 s; the insert covers 0 to 2\.4 s/);
    expect(screenReport(block("pass", [chk("track", "pass"), c]), undefined)).toMatch(/stops at a cut at 2\.5 s/);
    expect(trackEndedReport(trackCoverage(t)!)).toMatch(/^The track stops at a cut at 2\.5 s; the insert covers 0 to 2\.4 s of 0 to 9\.9 s/);
  });

  it("a cut that ends the range is not reported, and lost beside a cut still refuses", () => {
    expect(trackCoverage(stopped(100, { forward: { time: 9.9, reason: "cut" } }))).toBeNull();
    const t = stopped(60, { ref: 30, bad: [...range(10, 0)], forward: { time: 6, reason: "cut" }, backward: { time: 0.9, reason: "lost" }, rangeEnd: 9.9 });
    expect(trackQuality(t).verdict).toBe("refuse");
  });

  it("a track without the stop (read from the project, or stored before it) is judged as before", () => {
    const old = track(50);
    expect(trackCoverage(old)).toBeNull();
    expect(trackQuality(old).checks.find((c) => c.check === "ended_early")).toBeUndefined();
    const noStop = stopped(80, { bad: range(20, 60) });
    (noStop.tracking as any).forward = { done: false, next_time: 8, stop: null, last_points: [], last_H: identityH() };
    expect(trackCoverage(noStop)).toBeNull();
    delete (noStop.tracking as any).forward.stop;
    expect(trackCoverage(noStop)).toBeNull();
  });

  it("the refusal says from when to when the track covers, what is missing and what to do", () => {
    const t = stopped(80, { bad: range(20, 60), forward: { time: 8, reason: "lost" } });
    const r = trackGateRefusal(trackQuality(t)) as Record<string, any>;
    expect(r).toMatchObject({ ok: false, code: "track_quality", outcome: "not_applied", applied: false, needs_user: true });
    expect(r.gate).toMatchObject({ check: "ended_early", missing_s: 4, missing_share: 0.404, covered: { from: 0, to: 5.9 }, asked: { from: 0, to: 9.9 } });
    expect(r.gate.ended[0]).toMatchObject({ direction: "forward", reason: "lost", at: 8 });
    expect(r.message).toMatch(/Nothing was written/);
    expect(r.report_to_user).toMatch(/missed for the last 4 s \(40\.4%\).*0-5\.9 s/);
    const steps = r.next_steps.join(" ");
    expect(steps).toMatch(/ae_track_join/);
    expect(steps).toMatch(/shorten the range/);
    expect(steps).toMatch(/allow_weak_track: true and user_instruction/);
  });

  it("the accepted track is a warn check that says how much of the shot the insert covers", () => {
    const t = stopped(80, { bad: range(20, 60), forward: { time: 8, reason: "lost" } });
    const c = coveragePictureCheck(trackQuality(t), true)!;
    expect(c).toMatchObject({ check: "coverage", verdict: "warn", worst_times: [0, 5.9] });
    expect(c.summary).toMatch(/insert covers 0-5\.9 s of the shot/);
    expect(c.summary).toMatch(/user accepted/);
    expect(coveragePictureCheck(trackQuality(stopped(100)), false)).toBeNull();
    // The one sentence for the user carries it, also on a pass.
    const text = screenReport(block("pass", [chk("track", "pass"), c], { frames_checked: 16 }), undefined);
    expect(text).toMatch(/The insert covers 0-5\.9 s of the shot/);
    expect(trackPictureCheck(trackQuality(t), true).summary).not.toMatch(/covers/);
  });

  it("ae_track_multi's sentence for the top of its result", () => {
    const lost = trackEndedReport(trackCoverage(stopped(80, { bad: range(20, 60), forward: { time: 8, reason: "lost" } }))!);
    expect(lost).toMatch(/covers 0-5\.9 s of the 0-9\.9 s asked; 4 s \(40\.4%\) is missing.*ae_track_join/);
    const left = trackEndedReport(trackCoverage(stopped(60, { forward: { time: 6, reason: "lost" }, bad: range(20, 40), shiftFrom: 20, shiftPx: 100 }))!);
    expect(left).toMatch(/out of the frame/);
    expect(left).not.toMatch(/ae_track_join/);
  });
});

// ---------- the corner check over the whole shot ----------

const frame = (time: number, max_px: number, source: CornerFrame["source"] = "edges"): CornerFrame => ({ time, source, max_px, per_corner: [max_px, 0, 0, 0], measured: [null, null, null, null] });

describe("planCornerTimes", () => {
  const times = (seconds: number, fps: number) => Array.from({ length: Math.round(seconds * fps) + 1 }, (_, k) => k / fps);
  it("a 5 s shot: one frame per 0.5 s, 10 frames, the reference among them", () => {
    const t = planCornerTimes({ times: times(5, 24), refTime: 2.3, everyS: 0.5 });
    expect(t).toHaveLength(11);
    expect(t[0]).toBe(0);
    expect(t[t.length - 1]).toBeCloseTo(5, 6);
    expect(t.some((x) => Math.abs(x - 2.3) < 1 / 24)).toBe(true);
  });
  it("a 20 s shot: capped at 24 frames (and the reference)", () => {
    const t = planCornerTimes({ times: times(20, 24), refTime: 0, everyS: 0.5 });
    expect(t.length).toBe(CORNER_FRAMES_MAX);
    expect(t[t.length - 1]).toBeCloseTo(20, 6);
  });
  it("a short shot: at least 8 frames, never more than there are", () => {
    expect(planCornerTimes({ times: times(1, 24), refTime: 0.5, everyS: 0.5 }).length).toBeGreaterThanOrEqual(CORNER_FRAMES_MIN);
    expect(planCornerTimes({ times: [0, 0.1, 0.2], refTime: 0, everyS: 0.5 })).toEqual([0, 0.1, 0.2]);
    expect(planCornerTimes({ times: [], refTime: 0, everyS: 0.5 })).toEqual([]);
  });
  it("check_every_s changes the count between the bounds", () => {
    expect(planCornerTimes({ times: times(20, 24), refTime: 0, everyS: 2 }).length).toBe(10);
    expect(planCornerTimes({ times: times(20, 24), refTime: 0, everyS: 10 }).length).toBe(CORNER_FRAMES_MIN);
  });
});

describe("assessCorners: the 25% and 12 px rules", () => {
  const frames = (n: number, over: number, px = 5): CornerFrame[] => Array.from({ length: n }, (_, k) => frame(k / 10, k < over ? px : 1));
  it("passes when every judged frame is within 4 px (4 itself is within)", () => {
    expect(assessCorners({ frames: frames(8, 0), unjudged: 0, unrendered: 0 }).verdict).toBe("pass");
    expect(assessCorners({ frames: [frame(0, 4), frame(0.1, 4)], unjudged: 0, unrendered: 0 }).verdict).toBe("pass");
  });
  it("warns with some frames over 4 px and refuses over 25% of the judged frames", () => {
    expect(assessCorners({ frames: frames(8, 1), unjudged: 0, unrendered: 0 }).verdict).toBe("warn");
    expect(assessCorners({ frames: frames(8, 2), unjudged: 0, unrendered: 0 })).toMatchObject({ verdict: "warn" });
    const three = assessCorners({ frames: frames(8, 3), unjudged: 0, unrendered: 0 });
    expect(three).toMatchObject({ verdict: "refuse", reason: "share", judged: 8 });
    expect(three.over).toHaveLength(3);
  });
  it("refuses a single frame over 12 px, not one at 12", () => {
    expect(assessCorners({ frames: [...frames(20, 0), frame(2, 12)], unjudged: 0, unrendered: 0 }).verdict).toBe("warn");
    expect(assessCorners({ frames: [...frames(20, 0), frame(2, 12.01)], unjudged: 0, unrendered: 0 })).toMatchObject({ verdict: "refuse", reason: "max_px" });
  });
  it("unjudged frames: more than half is not_verified, half is not", () => {
    expect(assessCorners({ frames: frames(4, 0), unjudged: 4, unrendered: 0 }).verdict).toBe("pass");
    expect(assessCorners({ frames: frames(4, 0), unjudged: 5, unrendered: 0 }).verdict).toBe("not_verified");
    expect(assessCorners({ frames: [], unjudged: 6, unrendered: 0 }).verdict).toBe("not_verified");
    // Nothing to check at all (every corner outside the comp) is not a pass either.
    expect(assessCorners({ frames: [], unjudged: 0, unrendered: 0 }).verdict).toBe("not_verified");
  });
  it("frames the check could not render make it not_verified, but a refusal still refuses", () => {
    expect(assessCorners({ frames: frames(8, 0), unjudged: 0, unrendered: 2 }).verdict).toBe("not_verified");
    expect(assessCorners({ frames: frames(8, 4), unjudged: 0, unrendered: 2 }).verdict).toBe("refuse");
  });
  it("where the corners run with the surface's own lines, an edges frame is texture and does not count", () => {
    const f = frames(8, 8, 9);
    expect(assessCorners({ frames: f, unjudged: 0, unrendered: 0 }).verdict).toBe("refuse");
    expect(assessCorners({ frames: f, unjudged: 0, unrendered: 0, linesAgree: true }).verdict).toBe("pass");
    expect(assessCorners({ frames: f.map((x) => ({ ...x, source: "lines" as const })), unjudged: 0, unrendered: 0, linesAgree: true }).verdict).toBe("refuse");
  });
  it("a corner outside the comp is not checked", () => {
    expect(cornersInsideComp([[0, 0], [320, 0], [320, 200], [0, 200]], 320, 200)).toBe(true);
    expect(cornersInsideComp([[-0.5, 10], [100, 10], [100, 100], [10, 100]], 320, 200)).toBe(false);
    expect(cornersInsideComp([[10, 10], [321, 10], [100, 100], [10, 100]], 320, 200)).toBe(false);
  });
});

describe("the corners as a picture check", () => {
  it("passes, warns with times, and is a warn (accepted) when the user accepted a refusal", () => {
    const pass = assessCorners({ frames: [frame(0, 1), frame(0.5, 2)], unjudged: 1, unrendered: 0 });
    expect(cornersPictureCheck(pass, { accepted: false, outside: 0 })).toMatchObject({ check: "corners", verdict: "pass" });
    const warn = assessCorners({ frames: [frame(0, 1), frame(0.5, 6), frame(1, 1), frame(1.5, 1), frame(2, 1)], unjudged: 0, unrendered: 0 });
    const w = cornersPictureCheck(warn, { accepted: false, outside: 2 });
    expect(w).toMatchObject({ check: "corners", verdict: "warn", worst_times: [0.5] });
    expect(w.summary).toMatch(/1 of 5 judged frames/);
    expect(w.summary).toMatch(/2 frames skipped: a pinned corner lies outside the comp/);
    const refuse = assessCorners({ frames: [frame(0, 9), frame(0.5, 9)], unjudged: 0, unrendered: 0 });
    expect(cornersPictureCheck(refuse, { accepted: true, outside: 0 })).toMatchObject({ verdict: "warn" });
    expect(cornersPictureCheck(refuse, { accepted: true, outside: 0 }).summary).toMatch(/user accepted these corners/);
  });
  it("not_verified: unjudged frames are not_measurable (listed, not counted), frames not rendered are", () => {
    const unjudged = cornersPictureCheck(assessCorners({ frames: [], unjudged: 7, unrendered: 0 }), { accepted: false, outside: 0 });
    expect(unjudged).toMatchObject({ verdict: "not_verified", not_measurable: true });
    const cut = cornersPictureCheck(assessCorners({ frames: [frame(0, 1)], unjudged: 0, unrendered: 5 }), { accepted: false, outside: 0 });
    expect(cut.verdict).toBe("not_verified");
    expect(cut.not_measurable).toBeUndefined();
    expect(cut.summary).toMatch(/5 of the frames to check were not rendered/);
  });
});

// ---------- the corners tool: size and two rectangles ----------

describe("cornersProblem", () => {
  const quad = (s: number): Vec2[] => [[100, 100], [100 + s, 100], [100 + s, 100 + s], [100, 100 + s]];
  it("accepts a convex quad of sensible size", () => {
    expect(cornersProblem(quad(100), 320, 200)).toBeNull();
  });
  it("refuses a crossed or folded quad, a tiny one and one with a very short side", () => {
    expect(cornersProblem([[100, 100], [200, 200], [200, 100], [100, 200]], 320, 200)).toMatch(/do not make a convex quad/);
    expect(cornersProblem(quad(40), 3200, 2000)).toMatch(/under 0\.05% of the comp/);
    expect(cornersProblem([[100, 100], [300, 100], [300, 105], [100, 105]], 1000, 500)).toMatch(/side of 5 px/);
  });
});

describe("competingRectangles", () => {
  const snap = (pts: Vec2[], method = "edge_intersection") => pts.map((p, i) => ({ index: i, guess: p, snapped: p, method, shift_px: 0, edge_strength: 10, competing_share: 0.5, line_share: 1, corner_score: 1, corner_agrees: true, template_std: 10, trackable: true, confidence: 0.8 })) as any[];
  const outer: Vec2[] = [[80, 50], [240, 50], [240, 150], [80, 150]];
  const inner: Vec2[] = [[90, 60], [230, 60], [230, 140], [90, 140]];
  it("two rectangles: the inner one inside the outer, 3 or more corners apart", () => {
    expect(competingRectangles(snap(outer), snap(inner), 1)).toMatchObject({ two: true });
  });
  it("one rectangle seen twice, an inner that is not inside, or corners found by response only: not two", () => {
    expect(competingRectangles(snap(outer), snap(outer), 1).two).toBe(false);
    expect(competingRectangles(snap(outer), snap(inner.map((p) => [p[0] + 40, p[1]] as Vec2)), 1).two).toBe(false);
    expect(competingRectangles(snap(outer), snap(inner, "corner_response"), 1).two).toBe(false);
    // Only one corner apart (a rounded corner): not two.
    expect(competingRectangles(snap(outer), snap([[90, 60], [240, 50], [240, 150], [80, 150]]), 1).two).toBe(false);
  });
  it("measures the distance in comp px, whatever the image scale", () => {
    // 8 image px apart at scale 4 is 2 comp px: under 3.
    expect(competingRectangles(snap(outer), snap(outer.map((p, i) => [p[0] + (i % 2 ? -8 : 8), p[1] + (i < 2 ? 8 : -8)] as Vec2)), 4).two).toBe(false);
  });
});

// ---------- the picture block of a replacement ----------

const chk = (check: string, verdict: PictureCheck["verdict"], extra: Partial<PictureCheck> = {}): PictureCheck => ({ check, verdict, summary: `${check} summary.`, ...extra });
const block = (verdict: PictureBlock["verdict"], checks: PictureCheck[], extra: Partial<PictureBlock> = {}): PictureBlock => ({ verdict, checks, ...extra });

describe("mergePicture", () => {
  it("full: the checks made before the write, then the patch check's; the worst verdict wins and the patch check's range and proof are kept", () => {
    const patch = block("pass", [chk("slip", "pass")], { range: [0, 4], frames_checked: 20, proof_path: "p.png" });
    const m = mergePicture({ checks: [chk("track", "pass"), chk("corners", "warn", { worst_times: [1] })], patch, mode: "full" });
    expect(m).toMatchObject({ verdict: "warn", range: [0, 4], frames_checked: 20, proof_path: "p.png" });
    expect(m.checks.map((c) => c.check)).toEqual(["track", "corners", "slip"]);
    expect(mergePicture({ checks: [chk("track", "pass")], patch: block("fail", [chk("seam", "fail")]), mode: "full" }).verdict).toBe("fail");
    expect(mergePicture({ checks: [chk("track", "pass")], patch: block("not_verified", [chk("patch_check", "not_verified")]), mode: "full" }).verdict).toBe("not_verified");
    expect(mergePicture({ checks: [chk("corners", "not_verified")], patch: block("pass", [chk("slip", "pass")]), mode: "full" }).verdict).toBe("not_verified");
  });
  it("a check that cannot be measured is listed and does not count against a passing patch check", () => {
    const m = mergePicture({ checks: [chk("corners", "not_verified", { not_measurable: true })], patch: block("pass", [chk("slip", "pass")]), mode: "full" });
    expect(m.verdict).toBe("pass");
    expect(m.checks).toHaveLength(2);
  });
  it("quick: no patch check, a warn check says so, never better than warn, failures still win", () => {
    const q = mergePicture({ checks: [chk("track", "pass"), chk("corners", "pass")], patch: null, mode: "quick" });
    expect(q.verdict).toBe("warn");
    expect(q.checks[q.checks.length - 1]).toMatchObject({ check: "patch_check", verdict: "warn" });
    expect(q.checks[q.checks.length - 1].summary).toMatch(/skipped \(picture_check quick\)/);
    expect(mergePicture({ checks: [chk("corners", "not_verified")], patch: null, mode: "quick" }).verdict).toBe("not_verified");
    expect(mergePicture({ checks: [chk("corners", "not_verified", { not_measurable: true })], patch: null, mode: "quick" }).verdict).toBe("warn");
  });
  it("off: warn at best, never pass, with a check that quotes the user", () => {
    const o = mergePicture({ checks: [chk("corners", "not_verified")], patch: null, mode: "off", instruction: "skip it" });
    expect(o.verdict).toBe("warn");
    expect(o.checks[o.checks.length - 1].summary).toMatch(/switched off on the user's instruction \("skip it"\)/);
  });
});

describe("screenReport: one sentence for the user", () => {
  it("says what passed, what warns, what failed and where, and that a failed write is kept", () => {
    expect(screenReport(block("pass", [chk("slip", "pass")], { range: [0, 4.5], frames_checked: 20 }))).toBe("Screen replaced and the picture check passed over 20 frames (0-4.5 s).");
    expect(screenReport(block("warn", [chk("seam", "warn", { summary: "A faint seam. More words.", worst_times: [1.25] })]))).toBe("Screen replaced; the picture check passed with a warning: seam: A faint seam (at 1.25 s).");
    const failed = screenReport(block("fail", [chk("slip", "fail", { summary: "The insert slides 3 px.", worst_times: [2, 3] })]), { path: "c" });
    expect(failed).toBe("The insert is written and kept, but the picture check failed: slip: The insert slides 3 px (at 2, 3 s). Undo goes through the checkpoint.");
    expect(screenReport(block("not_verified", [chk("corners", "not_verified", { summary: "5 frames were not rendered." })]))).toBe("The insert is written and kept, but the picture could not be verified: corners: 5 frames were not rendered.");
  });
});

describe("worstTrackTimes", () => {
  const Q: Vec2[] = [[0, 0], [10, 0], [10, 10], [0, 10]];
  it("the frames with the largest expected error, ascending, inside the range", () => {
    const tr = track(50, { expected: { 5: 1, 10: 3, 20: 2, 30: 4, 40: 9 } });
    expect(worstTrackTimes(tr, Q, 0, 3.5, 3)).toEqual([1, 2, 3]);
    expect(worstTrackTimes(tr, Q, 0, 3.5, 4)).toEqual([0.5, 1, 2, 3]);
    expect(worstTrackTimes(tr, Q, 0, 5, 2)).toEqual([3, 4]);
  });
  it("without expected errors, the largest steps of the screen's centre", () => {
    const tr = track(30, { fps: 10 });
    tr.frames.forEach((f, k) => {
      f.H = [1, 0, k >= 12 ? 30 : 0, 0, 1, 0, 0, 0, 1];
    });
    expect(worstTrackTimes(tr, Q, 0, 3, 2)).toContain(1.2);
  });
});
