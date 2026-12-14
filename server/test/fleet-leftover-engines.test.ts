/**
 * panel/tools/fleet.cjs: which AfterFX.com engines the aerender jobs of a fleet instance left running, and the
 * sweeper that ends them once the instance's After Effects exits. Pure: no process is listed or ended here.
 */
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const fleetMod = require(path.resolve(__dirname, "../../panel/tools/fleet.cjs")) as Record<string, any>;
const { leftoverEngines, leftoverEngineSweeper, parseEngineList, stillRenderingEngines } = fleetMod;

const T0 = Date.parse("2026-12-12T23:00:00.000Z");
const PROJECT = "C:\\Work\\Shots\\Demo.aep";
// What aerender passes its engine, as the gate tests record it: the project with doubled backslashes.
const ENGINE_COMMAND = `"C:\\Program Files\\Adobe\\Support Files\\AfterFX.com" -noui -m -s gAECommandLineRenderer.Render("'-project'","'C:\\\\Work\\\\Shots\\\\Demo.aep'")`;

function job(over: Record<string, unknown> = {}) {
  return { job_id: "job_1", pid: 46972, state: "succeeded", project_path: PROJECT, started_at: new Date(T0 + 60_000).toISOString(), ...over };
}
function engine(over: Record<string, unknown> = {}) {
  return { pid: 23460, ppid: 46972, createdMs: T0 + 61_000, parentAlive: false, command: ENGINE_COMMAND, ...over };
}
const FROM = T0;
const TO = T0 + 300_000;

describe("leftoverEngines: an engine counts only when every rule holds", () => {
  it("picks the engine of a job of this After Effects whose aerender has gone", () => {
    expect(leftoverEngines([job()], [engine()], FROM, TO)).toEqual([{ pid: 23460, job_id: "job_1" }]);
  });

  it("matches the project however the command line writes the path (case, single or doubled backslashes)", () => {
    const single = engine({ command: `AfterFX.com -project c:\\work\\shots\\DEMO.aep` });
    expect(leftoverEngines([job()], [single], FROM, TO)).toHaveLength(1);
  });

  it("leaves an engine whose aerender is still running, or whose parent cannot be told", () => {
    expect(leftoverEngines([job()], [engine({ parentAlive: true })], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job()], [engine({ parentAlive: undefined })], FROM, TO)).toEqual([]);
  });

  it("leaves an engine whose parent is no job's aerender", () => {
    expect(leftoverEngines([job()], [engine({ ppid: 1234 })], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job({ pid: null })], [engine()], FROM, TO)).toEqual([]);
  });

  it("only looks at jobs that started while that After Effects ran: not an earlier run's, not a later one's", () => {
    expect(leftoverEngines([job({ started_at: new Date(FROM - 1).toISOString() })], [engine()], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job({ started_at: new Date(TO + 1).toISOString() })], [engine()], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job({ started_at: "not a date" })], [engine()], FROM, TO)).toEqual([]);
  });

  it("leaves an engine whose command line names another project, or none it can read", () => {
    expect(leftoverEngines([job()], [engine({ command: ENGINE_COMMAND.replace("Demo", "Other") })], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job()], [engine({ command: "" })], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job({ project_path: "" })], [engine()], FROM, TO)).toEqual([]);
  });

  it("leaves an engine created before the job started (the pid was another process's), allowing for clock rounding", () => {
    const started = T0 + 60_000;
    expect(leftoverEngines([job()], [engine({ createdMs: started - 5000 })], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job()], [engine({ createdMs: null })], FROM, TO)).toEqual([]);
    expect(leftoverEngines([job()], [engine({ createdMs: started - 1000 })], FROM, TO)).toHaveLength(1);
  });

  it("ends each engine once, with the job it belongs to, and ignores junk", () => {
    const jobs = [job(), job({ job_id: "job_2", pid: 50000 }), null, "x", { job_id: "job_3" }];
    const engines = [engine(), engine({ pid: 23461, ppid: 50000 }), engine({ pid: 23462, ppid: 9 }), null, { pid: "x" }];
    expect(leftoverEngines(jobs, engines, FROM, TO)).toEqual([
      { pid: 23460, job_id: "job_1" },
      { pid: 23461, job_id: "job_2" },
    ]);
    expect(leftoverEngines(null, null, FROM, TO)).toEqual([]);
  });
});

describe("stillRenderingEngines: by the same rules, but the aerender is still running", () => {
  it("picks the engine of a job of this After Effects whose aerender still runs", () => {
    expect(stillRenderingEngines([job()], [engine({ parentAlive: true })], FROM, TO)).toEqual([{ pid: 23460, job_id: "job_1" }]);
  });

  it("leaves an engine whose aerender has gone (leftoverEngines ends it), or whose parent cannot be told", () => {
    expect(stillRenderingEngines([job()], [engine()], FROM, TO)).toEqual([]);
    expect(stillRenderingEngines([job()], [engine({ parentAlive: null })], FROM, TO)).toEqual([]);
  });

  it("keeps every other rule: the job's window, its aerender pid, its project, and the engine created after it", () => {
    const alive = (over: Record<string, unknown>) => engine({ parentAlive: true, ...over });
    expect(stillRenderingEngines([job({ started_at: new Date(TO + 1).toISOString() })], [alive({})], FROM, TO)).toEqual([]);
    expect(stillRenderingEngines([job()], [alive({ ppid: 999 })], FROM, TO)).toEqual([]);
    expect(stillRenderingEngines([job()], [alive({ command: "AfterFX.com -project D:\\Other.aep" })], FROM, TO)).toEqual([]);
    expect(stillRenderingEngines([job()], [alive({ createdMs: T0 })], FROM, TO)).toEqual([]);
  });
});

describe("parseEngineList", () => {
  it("reads each engine line, keeping tabs inside the command line", () => {
    const out = "E\t23460\t46972\t1797116719000\t0\tAfterFX.com -a\tb\r\nE\t23461\t1\t1797116719001\t1\tAfterFX.com\r\nEND\r\n";
    expect(parseEngineList(out)).toEqual([
      { pid: 23460, ppid: 46972, createdMs: 1797116719000, parentAlive: false, command: "AfterFX.com -a\tb" },
      { pid: 23461, ppid: 1, createdMs: 1797116719001, parentAlive: true, command: "AfterFX.com" },
    ]);
  });

  it("is null when the query did not run to its end (the list may be cut short)", () => {
    expect(parseEngineList("E\t1\t2\t3\t0\tx\n")).toBeNull();
    expect(parseEngineList("")).toBeNull();
    expect(parseEngineList("END\n")).toEqual([]);
  });
});

describe("leftoverEngineSweeper", () => {
  function sweeper(o: { jobs?: unknown[]; engines?: unknown[] | null; kill?: (pid: number) => boolean } = {}) {
    const seen = { files: [] as string[], listed: 0, killed: [] as number[] };
    const sweep = leftoverEngineSweeper("D:\\data", {
      readJobs: (file: string) => {
        seen.files.push(file);
        return o.jobs ?? [job()];
      },
      listEngines: async () => {
        seen.listed += 1;
        return o.engines === undefined ? [engine()] : o.engines;
      },
      kill: async (pid: number) => {
        seen.killed.push(pid);
        return o.kill ? o.kill(pid) : true;
      },
    });
    return { sweep, seen };
  }

  it("reads the instance's own job file and ends the engines its jobs left", async () => {
    const { sweep, seen } = sweeper();
    expect(await sweep(7801, FROM, TO)).toEqual({ ended: [{ pid: 23460, job_id: "job_1" }], problem: null, waiting: [] });
    expect(seen.files).toEqual([path.join("D:\\data", "instances", "7801", "renders", "jobs.json")]);
    expect(seen.killed).toEqual([23460]);
  });

  it("does not list processes when no job started while that After Effects ran", async () => {
    const { sweep, seen } = sweeper({ jobs: [job({ started_at: new Date(FROM - 60_000).toISOString() })] });
    expect(await sweep(7801, FROM, TO)).toEqual({ ended: [], problem: null, waiting: [] });
    expect(seen.listed).toBe(0);
    expect((await sweeper({ jobs: [] }).sweep(7801, FROM, TO)).ended).toEqual([]);
  });

  it("ends nothing and says so when the process list cannot be read", async () => {
    const { sweep, seen } = sweeper({ engines: null });
    const r = await sweep(7801, FROM, TO);
    expect(r.ended).toEqual([]);
    expect(r.problem).toMatch(/could not read the process list/);
    expect(seen.killed).toEqual([]);
  });

  it("reports an engine it could not end", async () => {
    const r = await sweeper({ kill: () => false }).sweep(7801, FROM, TO);
    expect(r).toEqual({ ended: [], problem: "could not end AfterFX.com engine pid 23460 left by its aerender jobs", waiting: [] });
  });

  // Review of #49's additions: after a crash, aerender goes on rendering, and the sweep at the exit left its engine.
  it("does not end an engine whose aerender is still rendering, and reports it as waiting", async () => {
    const { sweep, seen } = sweeper({ engines: [engine({ parentAlive: true })] });
    expect(await sweep(7801, FROM, TO)).toEqual({ ended: [], problem: null, waiting: [{ pid: 23460, job_id: "job_1" }] });
    expect(seen.killed).toEqual([]);
  });

  it("never rejects", async () => {
    const sweep = leftoverEngineSweeper("D:\\data", {
      readJobs: () => {
        throw new Error("disk gone");
      },
    });
    const r = await sweep(7801, FROM, TO);
    expect(r.ended).toEqual([]);
    expect(r.problem).toMatch(/disk gone/);
  });
});
