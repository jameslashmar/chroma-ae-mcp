/**
 * The background aerender jobs a service reports on /health (backgroundRenders), so that a fleet does not restart or
 * stop an instance under one. Found live on PRISM (2026-12-12): an ae_aerender_start job holds no render gate, so the
 * fleet saw nothing and a restart without force ended the render.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AerenderJobRegistry, INHERITED_RECHECK_MS, runningAerenderJobs, type AerenderJobRecord } from "../src/tools/ext/aerender.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function jobsFile(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-aerender-guard-"));
  dirs.push(d);
  return path.join(d, "renders", "jobs.json");
}

function record(jobId: string, patch: Partial<AerenderJobRecord> = {}): AerenderJobRecord {
  return {
    job_id: jobId,
    pid: 4242,
    state: "running",
    exit_code: null,
    signal: null,
    cancelled: false,
    project_path: "C:/jobs/spot.aep",
    comp_name: "Main",
    output_path: "C:/jobs/out/main.mp4",
    aerender_path: "C:/aerender.exe",
    args: [],
    log_path: "C:/jobs/out/job.log",
    started_at: new Date().toISOString(),
    finished_at: null,
    phase: "spawned",
    ...patch,
  };
}

describe("AerenderJobRegistry.activeJobs", () => {
  it("lists the running jobs this server registered, queued ones included, until they end", () => {
    const reg = new AerenderJobRegistry(jobsFile());
    reg.register(record("job_a"));
    reg.register(record("job_b", { phase: "queued", pid: null }));
    reg.register(record("job_c", { state: "succeeded", exit_code: 0, finished_at: new Date().toISOString() }));
    expect(reg.activeJobs().map((j) => j.job_id).sort()).toEqual(["job_a", "job_b"]);
    reg.update("job_a", { state: "failed", finished_at: new Date().toISOString(), error: "x" });
    expect(reg.activeJobs().map((j) => j.job_id)).toEqual(["job_b"]);
  });

  it("leaves out a running record read back from disk whose aerender is gone (its After Effects was ended)", () => {
    const file = jobsFile();
    const first = new AerenderJobRegistry(file);
    first.register(record("job_old"));
    expect(first.activeJobs()).toHaveLength(1);
    const again = new AerenderJobRegistry(file, undefined, () => false);
    expect(again.get("job_old")?.state).toBe("running");
    expect(again.activeJobs()).toEqual([]);
    // A job the new server starts counts.
    again.register(record("job_new"));
    expect(again.activeJobs().map((j) => j.job_id)).toEqual(["job_new"]);
  });

  // Emre's question on #51: after a service reload, a still-running aerender was read back from disk and no longer counted,
  // so a fleet could restart or stop the instance under it.
  it("counts a running record read back from disk while its aerender is still alive (the service reloaded, the render went on)", () => {
    const file = jobsFile();
    new AerenderJobRegistry(file).register(record("job_live", { pid: 5150 }));
    const asked: number[] = [];
    let alive = true;
    const again = new AerenderJobRegistry(file, undefined, (pid) => {
      asked.push(pid);
      return alive;
    });
    asked.length = 0; // the constructor's mirror check asks too
    expect(again.activeJobs().map((j) => j.job_id)).toEqual(["job_live"]);
    expect(asked).toEqual([5150]);
    // A live answer is reused for a few seconds, so /health does not ask the OS on every poll.
    expect(again.activeJobs()).toHaveLength(1);
    expect(asked).toEqual([5150]);
    // Once the process is found gone, the record is left out and never asked about again.
    alive = false;
    const t0 = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(t0 + INHERITED_RECHECK_MS + 1);
    try {
      expect(again.activeJobs()).toEqual([]);
      expect(asked).toEqual([5150, 5150]);
      alive = true;
      expect(again.activeJobs()).toEqual([]);
      expect(asked).toEqual([5150, 5150]);
    } finally {
      spy.mockRestore();
    }
  });

  it("counts an inherited record when the lookup throws, and never one with no usable pid", () => {
    const file = jobsFile();
    const first = new AerenderJobRegistry(file);
    first.register(record("job_unclear", { pid: 6000 }));
    first.register(record("job_nopid", { pid: null }));
    const again = new AerenderJobRegistry(file, undefined, () => {
      throw new Error("tasklist timed out");
    });
    expect(again.activeJobs().map((j) => j.job_id)).toEqual(["job_unclear"]);
  });
});

describe("runningAerenderJobs", () => {
  it("is empty and creates nothing when no aerender tool has made the registry", () => {
    expect(runningAerenderJobs()).toEqual([]);
  });
});
