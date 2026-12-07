import { describe, expect, it } from "vitest";
import { HOLD_MAX_MS, SegmentJobs } from "../src/segment/jobs.js";

// A finished run that is not written yet is held: its result is the only way to its sequences and review sheet.
describe("SegmentJobs hold", () => {
  it("keeps a done job that is held past the finished-jobs limit, until it is released", () => {
    let t = 1000;
    const jobs = new SegmentJobs(2, () => t++);
    const held = jobs.create("segment", {}, "held");
    jobs.finish("held", "done", { result: {}, hold: true });
    for (let k = 0; k < 6; k++) {
      jobs.create("segment", {}, `j${k}`);
      jobs.finish(`j${k}`, "done", { result: {} });
    }
    expect(jobs.get("held")).toBe(held);
    expect(jobs.isHeld("held")).toBe(true);
    // the others went down to the limit
    expect(jobs.list().filter((j) => j.id !== "held").length).toBe(2);
    jobs.release("held");
    expect(jobs.isHeld("held")).toBe(false);
    jobs.create("segment", {}, "next");
    jobs.finish("next", "done", { result: {} });
    expect(jobs.get("held")).toBeUndefined();
  });

  it("lets a held job go once it is older than the hold limit", () => {
    let t = 1000;
    const jobs = new SegmentJobs(1, () => t);
    jobs.create("segment", {}, "held");
    jobs.finish("held", "done", { result: {}, hold: true });
    t += HOLD_MAX_MS - 1;
    expect(jobs.isHeld("held")).toBe(true);
    t += 2;
    expect(jobs.isHeld("held")).toBe(false);
    jobs.create("segment", {}, "a");
    jobs.finish("a", "done", { result: {} });
    jobs.create("segment", {}, "b");
    jobs.finish("b", "done", { result: {} });
    expect(jobs.get("held")).toBeUndefined();
  });

  it("holds a done job only: a failed or cancelled one is an ordinary finished job, and a running one is never evicted", () => {
    const jobs = new SegmentJobs(0);
    jobs.create("segment", {}, "run");
    jobs.create("segment", {}, "bad");
    jobs.finish("bad", "failed", { error: { code: "x", message: "y" } });
    expect(jobs.isHeld("bad")).toBe(false);
    expect(jobs.get("bad")).toBeUndefined();
    expect(jobs.isHeld("run")).toBe(false);
    expect(jobs.get("run")?.state).toBe("running");
  });
});
