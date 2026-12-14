/**
 * The aerender mirror an instance leaves when its service is ended before it could take the mirror down (a fleet stop,
 * restart or crash while a job runs): the removal the fleet does once the After Effects has exited (mirrorRemover in
 * panel/tools/fleet.cjs, which calls removeIdleAerenderMirror in the shipped bundle), and the same removal at service
 * start. Real folders and, on Windows, real junctions, in temp folders only.
 */
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aerenderEnvDeps, MIRROR_DIR_NAME, prepareAerenderEnv, teardownAerenderMirror } from "../src/aerender-env.js";
import { createPanelMcp } from "../src/panel-entry.js";
import { removeIdleAerenderMirror } from "../src/tools/ext/aerender.js";

const require = createRequire(import.meta.url);
const { mirrorRemover } = require(path.resolve(__dirname, "../../panel/tools/fleet.cjs")) as Record<string, any>;

const win = process.platform === "win32";
const junctions = it.skipIf(!win);

// The test setup replaces the teardown with a no-op so no test reaches this machine; these tests use the real one on temp folders.
const setupTeardown = aerenderEnvDeps.teardown;
beforeEach(() => {
  aerenderEnvDeps.teardown = (o) => teardownAerenderMirror(o.dataDir);
});

const roots: string[] = [];
afterEach(() => {
  aerenderEnvDeps.teardown = setupTeardown;
  // Test folders only. Junctions are taken off first so that nothing is ever removed through one.
  for (const r of roots.splice(0)) {
    unlinkLinks(r);
    fs.rmSync(r, { recursive: true, force: true });
  }
});

function unlinkLinks(dir: string): void {
  let kids: fs.Dirent[] = [];
  try {
    kids = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const k of kids) {
    const p = path.join(dir, k.name);
    if (fs.lstatSync(p).isSymbolicLink()) fs.rmdirSync(p);
    else if (k.isDirectory()) unlinkLinks(p);
  }
}

const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-left-")));
  roots.push(d);
  return d;
};
const write = (p: string, text = "x") => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const exists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** Every path under `dir` (links not followed), for comparing before and after. */
function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const k of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, k.name);
      out.push(path.relative(dir, p));
      if (k.isDirectory() && !fs.lstatSync(p).isSymbolicLink()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** A stand-in machine with a real mirror built in <data>/instances/<port>. */
function machine(port = 47001) {
  const base = tmp();
  const profile = path.join(base, "Users", "me");
  const roaming = path.join(profile, "AppData", "Roaming");
  const data = path.join(profile, "AppData", "Local", "chroma-ae-mcp");
  const instance = path.join(data, "instances", String(port));
  write(path.join(profile, "Documents", "doc.txt"));
  write(path.join(roaming, "Adobe", "After Effects", "26.0", "prefs.txt"), "prefs");
  write(path.join(roaming, "Adobe", "CEP", "extensions", "user.ext", "CSXS", "manifest.xml"));
  write(path.join(roaming, "Adobe", "small.txt"), "small");
  const common = path.join(base, "Common Files");
  write(path.join(common, "Adobe", "CEP", "extensions", "shared.ext", "CSXS", "manifest.xml"));
  write(path.join(common, "Adobe", "Color", "profile.icc"));
  write(path.join(common, "loose.txt"), "loose");
  const env: NodeJS.ProcessEnv = { USERPROFILE: profile, APPDATA: roaming, CommonProgramFiles: common, PATH: "p" };
  fs.mkdirSync(instance, { recursive: true });
  const built = prepareAerenderEnv({ dataDir: instance, stateDir: data, baseEnv: env, platform: "win32" });
  if (!built.isolated) throw new Error("not isolated: " + built.reason);
  return { base, profile, roaming, data, instance, mirror: path.join(instance, MIRROR_DIR_NAME), common };
}

const jobsFile = (instance: string) => path.join(instance, "renders", "jobs.json");
function writeJobs(instance: string, jobs: Record<string, unknown>[]) {
  write(jobsFile(instance), JSON.stringify({ jobs }));
}
const running = (over: Record<string, unknown> = {}) => ({ job_id: "job_1", pid: 4242, state: "running", phase: "rendering", project_path: "p", ...over });

describe("removeIdleAerenderMirror", () => {
  junctions("removes a mirror with its junctions and copied files, and touches nothing real", () => {
    const m = machine();
    const realBefore = listing(m.profile).filter((p) => !p.startsWith(path.join("AppData", "Local")));
    const commonBefore = listing(m.common);
    expect(exists(m.mirror)).toBe(true);
    const r = removeIdleAerenderMirror(m.instance);
    expect(r).toEqual({ held: false, left: [] });
    expect(exists(m.mirror)).toBe(false);
    expect(listing(m.profile).filter((p) => !p.startsWith(path.join("AppData", "Local")))).toEqual(realBefore);
    expect(listing(m.common)).toEqual(commonBefore);
    expect(fs.readFileSync(path.join(m.common, "loose.txt"), "utf8")).toBe("loose");
  });

  junctions("leaves the mirror while an aerender of that folder is running, and removes it once that is gone", () => {
    const m = machine();
    writeJobs(m.instance, [running()]);
    expect(removeIdleAerenderMirror(m.instance, () => true)).toEqual({ held: true, left: [] });
    expect(exists(m.mirror)).toBe(true);
    expect(removeIdleAerenderMirror(m.instance, () => false)).toEqual({ held: false, left: [] });
    expect(exists(m.mirror)).toBe(false);
  });

  junctions("a job that never started (queued) or already ended does not hold it", () => {
    const m = machine();
    writeJobs(m.instance, [running({ phase: "queued" }), running({ job_id: "job_2", state: "succeeded" })]);
    expect(removeIdleAerenderMirror(m.instance, () => true).held).toBe(false);
    expect(exists(m.mirror)).toBe(false);
  });

  junctions("leaves what was written into the mirror and says so, and is no error when there is no mirror", () => {
    const m = machine();
    const stray = path.join(m.mirror, "profile", "AppData", "Roaming", "Adobe", "written.txt");
    fs.writeFileSync(stray, "from AE");
    const r = removeIdleAerenderMirror(m.instance);
    expect(r.held).toBe(false);
    expect(r.left).toEqual([stray]);
    expect(fs.readFileSync(stray, "utf8")).toBe("from AE");
    const none = tmp();
    expect(removeIdleAerenderMirror(none)).toEqual({ held: false, left: [] });
  });

  it("never throws", () => {
    const f = path.join(tmp(), "file");
    fs.writeFileSync(f, "x");
    expect(() => removeIdleAerenderMirror(path.join(f, "inside"))).not.toThrow();
  });
});

describe("mirrorRemover: what the fleet calls for an instance", () => {
  const real = {
    load: () => ({ removeIdleAerenderMirror }),
  };

  junctions("removes instances/<port>/aerender-mirror and no other instance's", () => {
    const m = machine(47001);
    const otherInstance = path.join(m.data, "instances", "47002");
    const other = path.join(otherInstance, MIRROR_DIR_NAME);
    fs.mkdirSync(path.join(other, "profile"), { recursive: true });
    const remove = mirrorRemover(m.data, real);
    expect(remove(47001)).toEqual({ held: false, left: [] });
    expect(exists(m.mirror)).toBe(false);
    expect(exists(other)).toBe(true);
  });

  it("does not load anything when there is no mirror", () => {
    let loads = 0;
    const remove = mirrorRemover(tmp(), { load: () => (loads++, {}) });
    expect(remove(47001)).toEqual({ held: false, left: [] });
    expect(loads).toBe(0);
  });

  it("throws, for the fleet to log, when the bundle cannot be loaded or lacks the function", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "instances", "47001", MIRROR_DIR_NAME), { recursive: true });
    expect(() =>
      mirrorRemover(dir, {
        load: () => {
          throw new Error("no bundle");
        },
      })(47001)
    ).toThrow(/no bundle/);
    expect(() => mirrorRemover(dir, { load: () => ({}) })(47001)).toThrow(/removeIdleAerenderMirror/);
    expect(exists(path.join(dir, "instances", "47001", MIRROR_DIR_NAME))).toBe(true);
  });

  junctions("with the bundle the panel ships (the default), the mirror goes and the real folders stay", () => {
    const bundle = path.resolve(__dirname, "../../panel/client/mcp-bundle.cjs");
    expect(fs.existsSync(bundle)).toBe(true);
    const m = machine(47003);
    const before = listing(m.common);
    const r = mirrorRemover(m.data)(47003);
    expect(r).toEqual({ held: false, left: [] });
    expect(exists(m.mirror)).toBe(false);
    expect(listing(m.common)).toEqual(before);
  });
});

describe("service start removes a mirror an earlier run left", () => {
  const evalScript = async () => ({ ok: true as const, result: {}, durationMs: 1 });

  it("without waiting for the first aerender call", () => {
    const dataDir = tmp();
    const mirror = path.join(dataDir, MIRROR_DIR_NAME);
    fs.mkdirSync(path.join(mirror, "profile", "AppData"), { recursive: true });
    const mcp = createPanelMcp({ dataDir, sessionTracking: false, watchAssets: false, evalScript });
    try {
      expect(exists(mirror)).toBe(false);
    } finally {
      mcp.stop();
    }
  });

  junctions("with real junctions, in an instance's own runtime folder", () => {
    const m = machine(47004);
    const mcp = createPanelMcp({ dataDir: m.data, runtimeDir: m.instance, sessionTracking: false, watchAssets: false, evalScript });
    try {
      expect(exists(m.mirror)).toBe(false);
      expect(fs.readFileSync(path.join(m.common, "loose.txt"), "utf8")).toBe("loose");
    } finally {
      mcp.stop();
    }
  });
});
