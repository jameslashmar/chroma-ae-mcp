/**
 * fleet.json outlives its fleet when the machine reboots or the fleet crashes. Whether the file is live is decided by
 * the fleet's pid AND the time that process was created, not by the image name (after a reboot any node process can
 * hold the pid). A stale file is removed with one line, start carries on, and --stop sends the token to nobody.
 * No real process is asked about: the process reads are injected.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const fleetMod = require(path.resolve(__dirname, "../../panel/tools/fleet.cjs")) as Record<string, any>;
const { fleetFileState, staleFleetProblem, main } = fleetMod;

const T0 = 1_800_000_000_000;
const dirs: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fleet-file-"));
  dirs.push(d);
  return d;
}

/** Processes by pid: { name, startMs }. Anything not listed is not running. */
function procs(table: Record<number, { name: string; startMs: number | null }>) {
  return {
    processAlive: (pid: number) => pid in table,
    processName: (pid: number) => (table[pid] ? table[pid].name : ""),
    processStartMs: (pid: number) => (table[pid] ? table[pid].startMs : null),
  };
}

function writeFile(dir: string, data: Record<string, unknown>): string {
  const p = path.join(dir, "fleet.json");
  fs.writeFileSync(p, JSON.stringify(data));
  return p;
}

const fleetFile = (over: Record<string, unknown> = {}) => ({ fleet_pid: 4242, fleet_start_ms: T0, fleet_id: "ab12cd34ab12cd34", front_port: 7800, instances: [], ...over });

describe("fleetFileState", () => {
  it("is live only when the pid is alive and was created when the file says", () => {
    expect(fleetFileState(fleetFile(), procs({ 4242: { name: "node.exe", startMs: T0 } })).state).toBe("live");
    expect(fleetFileState(fleetFile(), procs({ 4242: { name: "node.exe", startMs: T0 + 400 } })).state).toBe("live");
  });

  it("a node process that merely holds the pid after a reboot is stale", () => {
    const v = fleetFileState(fleetFile(), procs({ 4242: { name: "node.exe", startMs: T0 + 3_600_000 } }));
    expect(v.state).toBe("stale");
    expect(v.why).toMatch(/another process/);
  });

  it("a pid that is not running is stale", () => {
    const v = fleetFileState(fleetFile(), procs({}));
    expect(v).toMatchObject({ state: "stale" });
    expect(v.why).toMatch(/not running/);
  });

  it("a start time that cannot be read is unknown, not live", () => {
    expect(fleetFileState(fleetFile(), procs({ 4242: { name: "node.exe", startMs: null } })).state).toBe("unknown");
  });

  it("a file with no fleet pid is stale", () => {
    expect(fleetFileState({ front_port: 7800 }, procs({})).state).toBe("stale");
    expect(fleetFileState(null, procs({})).state).toBe("stale");
  });

  it("a file from before the start time was recorded is judged by the image name, as it was", () => {
    const old = fleetFile({ fleet_start_ms: undefined, fleet_id: undefined });
    expect(fleetFileState(old, procs({ 4242: { name: "node.exe", startMs: T0 } })).state).toBe("live");
    expect(fleetFileState(old, procs({ 4242: { name: "chrome.exe", startMs: T0 } })).state).toBe("stale");
  });
});

describe("staleFleetProblem (start)", () => {
  it("removes a stale file with one line and lets start carry on", () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile());
    const said: string[] = [];
    const problem = staleFleetProblem(p, { ...procs({ 4242: { name: "node.exe", startMs: T0 + 9_999_999 } }), say: (l: string) => said.push(l) });
    expect(problem).toBeNull();
    expect(fs.existsSync(p)).toBe(false);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Removed");
    expect(said[0]).toMatch(/not running/);
  });

  it("refuses while the fleet that wrote it is really running, and leaves the file", () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile());
    const problem = staleFleetProblem(p, { ...procs({ 4242: { name: "node.exe", startMs: T0 } }), say: () => {} });
    expect(problem).toMatch(/already running/);
    expect(problem).toContain("--stop --port 7800");
    expect(fs.existsSync(p)).toBe(true);
  });

  it("does not guess when it cannot read the start time: it says so and leaves the file", () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile());
    const problem = staleFleetProblem(p, { ...procs({ 4242: { name: "node.exe", startMs: null } }), say: () => {} });
    expect(problem).toMatch(/Could not tell/);
    expect(fs.existsSync(p)).toBe(true);
  });

  it("still warns about an AfterFX.exe the earlier fleet started and left running", () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile({ instances: [{ port: 7801, pid: 5000, started_at: new Date(T0 + 1000).toISOString() }] }));
    const problem = staleFleetProblem(p, { ...procs({ 5000: { name: "AfterFX.exe", startMs: T0 + 2000 } }), say: () => {} });
    expect(problem).toMatch(/AfterFX\.exe pid 5000/);
    expect(fs.existsSync(p)).toBe(true);
  });

  it("an AfterFX.exe that only holds an old pid (created long after the instance started) does not block start", () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile({ instances: [{ port: 7801, pid: 5000, started_at: new Date(T0 + 1000).toISOString() }] }));
    const problem = staleFleetProblem(p, { ...procs({ 5000: { name: "AfterFX.exe", startMs: T0 + 86_400_000 } }), say: () => {} });
    expect(problem).toBeNull();
    expect(fs.existsSync(p)).toBe(false);
  });

  it("does nothing when there is no file or it is not JSON", () => {
    const dir = tmp();
    expect(staleFleetProblem(path.join(dir, "fleet.json"), procs({}))).toBeNull();
    const p = path.join(dir, "fleet.json");
    fs.writeFileSync(p, "not json");
    expect(staleFleetProblem(p, procs({}))).toBeNull();
  });
});

describe("node fleet.cjs --stop", () => {
  async function run(dir: string, argv: string[], table: Record<number, { name: string; startMs: number | null }>) {
    const sent: unknown[][] = [];
    const out: string[] = [];
    const errs: string[] = [];
    const code = await main(argv, {
      platform: "win32",
      dir,
      deps: procs(table),
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => errs.push(l),
      stopRemote: async (...a: unknown[]) => {
        sent.push(a);
        return { error: null };
      },
    });
    return { code, sent, out, errs };
  }

  it("with a stale file reports that no fleet is running, removes the file, and sends nothing", async () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile());
    const r = await run(dir, ["--stop"], { 4242: { name: "node.exe", startMs: T0 + 5_000_000 } });
    expect(r.code).toBe(0);
    expect(r.sent).toHaveLength(0);
    expect(r.errs.join("\n")).toMatch(/No fleet is running/);
    expect(fs.existsSync(p)).toBe(false);
  });

  it("with the file of a fleet that is gone sends nothing either", async () => {
    const dir = tmp();
    writeFile(dir, fleetFile());
    const r = await run(dir, ["--stop"], {});
    expect(r.code).toBe(0);
    expect(r.sent).toHaveLength(0);
  });

  it("when the start time cannot be read it sends nothing and keeps the file", async () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile());
    const r = await run(dir, ["--stop"], { 4242: { name: "node.exe", startMs: null } });
    expect(r.code).toBe(1);
    expect(r.sent).toHaveLength(0);
    expect(r.errs.join("\n")).toMatch(/Could not tell/);
    expect(fs.existsSync(p)).toBe(true);
  });

  it("asks the fleet to stop only when the file passed the check, handing over its id", async () => {
    const dir = tmp();
    const p = writeFile(dir, fleetFile());
    const sent: unknown[][] = [];
    const out: string[] = [];
    const code = await main(["--stop", "--force"], {
      platform: "win32",
      dir,
      deps: procs({ 4242: { name: "node.exe", startMs: T0 } }),
      stdout: (l: string) => out.push(l),
      stderr: () => {},
      stopRemote: async (...a: unknown[]) => {
        sent.push(a);
        fs.unlinkSync(p); // the fleet removes its file as it stops
        return { error: null };
      },
    });
    expect(code).toBe(0);
    expect(sent).toEqual([[7800, p, true, "ab12cd34ab12cd34"]]);
    expect(out.join("\n")).toMatch(/Stopped/);
  });

  it("never connects to whatever listens on the recorded port when the file is stale (a real socket)", async () => {
    const stranger = http.createServer((req, res) => {
      hits.push(String(req.headers.authorization));
      res.end("{}");
    });
    const hits: string[] = [];
    servers.push(stranger);
    await new Promise<void>((r) => stranger.listen(0, "127.0.0.1", () => r()));
    const port = (stranger.address() as net.AddressInfo).port;
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "token"), "a1".repeat(32));
    writeFile(dir, fleetFile({ front_port: port }));
    const errs: string[] = [];
    // The real stopRemote, with a table in which the pid now belongs to another process.
    const code = await main(["--stop"], { platform: "win32", dir, deps: procs({ 4242: { name: "node.exe", startMs: T0 + 1 + 3_600_000 } }), stdout: () => {}, stderr: (l: string) => errs.push(l) });
    expect(code).toBe(0);
    expect(hits).toEqual([]);
  });
});

describe("the identity a fleet writes to fleet.json", () => {
  const { Fleet } = fleetMod;
  function fleetWith(statusPath: string, identity: { startMs: number | null; id: string } | null) {
    return new Fleet({ frontPort: 17999, instancePorts: [18000], deps: { statusPath, identity, log: () => {} } });
  }

  it("writes its process start time and random id", () => {
    const dir = tmp();
    const p = path.join(dir, "fleet.json");
    fleetWith(p, { startMs: T0, id: "0123456789abcdef" }).writeStatus();
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(data).toMatchObject({ fleet_pid: process.pid, fleet_start_ms: T0, fleet_id: "0123456789abcdef" });
    expect(JSON.stringify(data)).not.toMatch(/token/i);
  });

  it("leaves the start time out when it could not be read", () => {
    const dir = tmp();
    const p = path.join(dir, "fleet.json");
    fleetWith(p, { startMs: null, id: "0123456789abcdef" }).writeStatus();
    expect(JSON.parse(fs.readFileSync(p, "utf8")).fleet_start_ms).toBeUndefined();
  });

  it("removes only its own file: the same pid with another id is someone else's", () => {
    const dir = tmp();
    const p = path.join(dir, "fleet.json");
    const f = fleetWith(p, { startMs: T0, id: "0123456789abcdef" });
    f.writeStatus();
    f.removeStatus();
    expect(fs.existsSync(p)).toBe(false);
    fs.writeFileSync(p, JSON.stringify({ fleet_pid: process.pid, fleet_id: "ffffffffffffffff" }));
    f.removeStatus();
    expect(fs.existsSync(p)).toBe(true);
  });

  it.runIf(process.platform === "win32")("processStartMs reads this test's own start time from Windows", () => {
    const made = fleetMod.processStartMs(process.pid);
    expect(made).not.toBeNull();
    expect(Math.abs((made as number) - (Date.now() - process.uptime() * 1000))).toBeLessThan(10_000);
    expect(fleetMod.processStartMs(2_147_000_000)).toBeNull();
  });
});
