/**
 * The background aerender jobs a service reports on /health (backgroundRenders), so that a fleet does not restart or
 * stop an instance under one. Found live on PRISM (2026-12-12): an ae_aerender_start job holds no render gate, so the
 * fleet saw nothing and a restart without force ended the render.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AerenderJobRegistry, runningAerenderJobs, type AerenderJobRecord } from "../src/tools/ext/aerender.js";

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

  it("leaves out a running record read back from disk: its aerender belonged to an earlier server", () => {
    const file = jobsFile();
    const first = new AerenderJobRegistry(file);
    first.register(record("job_old"));
    expect(first.activeJobs()).toHaveLength(1);
    const again = new AerenderJobRegistry(file);
    expect(again.get("job_old")?.state).toBe("running");
    expect(again.activeJobs()).toEqual([]);
    // A job the new server starts counts.
    again.register(record("job_new"));
    expect(again.activeJobs().map((j) => j.job_id)).toEqual(["job_new"]);
  });
});

describe("runningAerenderJobs", () => {
  it("is empty and creates nothing when no aerender tool has made the registry", () => {
    expect(runningAerenderJobs()).toEqual([]);
  });
});
