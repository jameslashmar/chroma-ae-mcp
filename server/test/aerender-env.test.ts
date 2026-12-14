import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aerenderEnvDeps, MIRROR_DIR_NAME, PLAIN_ENV_VAR, plainEnvRequested, prepareAerenderEnv, teardownAerenderMirror, type IsolationResult } from "../src/aerender-env.js";
import { renderGate } from "../src/render-gate.js";
import { AerenderJobRegistry, cepAutostartRefusal, cepEngineExitMessage, launchAerenderJob, type SpawnLike } from "../src/tools/ext/aerender.js";

const win = process.platform === "win32";
const junctions = it.skipIf(!win);

const roots: string[] = [];
afterEach(() => {
  renderGate.reset();
  // Test folders only. A mirror's junctions are taken off first so that nothing is ever removed through one.
  for (const r of roots.splice(0)) {
    unlinkJunctions(r);
    fs.rmSync(r, { recursive: true, force: true });
  }
});

function unlinkJunctions(dir: string): void {
  let kids: fs.Dirent[] = [];
  try {
    kids = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const k of kids) {
    const p = path.join(dir, k.name);
    if (fs.lstatSync(p).isSymbolicLink()) fs.rmdirSync(p);
    else if (k.isDirectory()) unlinkJunctions(p);
  }
}

const write = (p: string, text = "x") => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const isLink = (p: string) => fs.lstatSync(p).isSymbolicLink();
const exists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** A stand-in machine: a profile with AppData, three Common Files folders, and the data folder under Local. */
function machine() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aer-env-")));
  roots.push(base);
  const profile = path.join(base, "Users", "me");
  const roaming = path.join(profile, "AppData", "Roaming");
  const local = path.join(profile, "AppData", "Local");
  const dataDir = path.join(local, "chroma-ae-mcp");
  write(path.join(profile, "NTUSER.DAT"), "locked");
  write(path.join(profile, "Documents", "doc.txt"));
  write(path.join(local, "Vendor", "cache.bin"));
  write(path.join(dataDir, "settings.json"));
  write(path.join(profile, "AppData", "LocalLow", "ll.txt"));
  write(path.join(roaming, "Adobe", "After Effects", "26.0", "prefs.txt"), "prefs");
  write(path.join(roaming, "Adobe", "CEP", "extensions", "user.ext", "CSXS", "manifest.xml"));
  write(path.join(roaming, "Adobe", "CEP", "cache", "c.txt"));
  write(path.join(roaming, "Adobe", "small.txt"), "small");
  write(path.join(roaming, "Adobe", "big.bin"), "b".repeat(1_100_000));
  write(path.join(roaming, "Other", "o.txt"));
  const commons = ["Common Files", "Common Files x86", "Common Files W6432"].map((n) => path.join(base, n));
  for (const c of commons) {
    write(path.join(c, "Adobe", "CEP", "extensions", "shared.ext", "CSXS", "manifest.xml"));
    write(path.join(c, "Adobe", "CEP", "serviceManager", "s.txt"));
    write(path.join(c, "Adobe", "Color", "profile.icc"));
    write(path.join(c, "System", "sys.dll"));
  }
  const env: NodeJS.ProcessEnv = {
    USERPROFILE: profile,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    CommonProgramFiles: commons[0],
    "CommonProgramFiles(x86)": commons[1],
    CommonProgramW6432: commons[2],
    PATH: "p",
  };
  return { base, profile, roaming, local, dataDir, commons, env };
}

function ok(r: IsolationResult) {
  if (!r.isolated) throw new Error(`not isolated: ${r.reason}`);
  return r;
}

describe("prepareAerenderEnv: no change where it does not apply", () => {
  it("does nothing off Windows", () => {
    const m = machine();
    const before = JSON.stringify(m.env);
    const r = prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env, platform: "darwin" });
    expect(r.isolated).toBe(false);
    expect(JSON.stringify(m.env)).toBe(before);
    expect(exists(path.join(m.dataDir, MIRROR_DIR_NAME))).toBe(false);
  });

  it("does nothing when the switch is set, and reads the switch", () => {
    const m = machine();
    for (const v of ["1", "true", "ON"]) expect(plainEnvRequested({ [PLAIN_ENV_VAR]: v })).toBe(true);
    for (const v of [undefined, "", "0", "no"]) expect(plainEnvRequested({ [PLAIN_ENV_VAR]: v })).toBe(false);
    const r = prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: { ...m.env, [PLAIN_ENV_VAR]: "1" }, platform: "win32" });
    expect(r).toMatchObject({ isolated: false });
    expect((r as { reason: string }).reason).toContain(PLAIN_ENV_VAR);
    expect(exists(path.join(m.dataDir, MIRROR_DIR_NAME))).toBe(false);
  });
});

describe("prepareAerenderEnv: build", () => {
  junctions("builds junction mirrors with an empty extensions folder at the three places", () => {
    const m = machine();
    const r = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const root = path.join(m.dataDir, MIRROR_DIR_NAME);
    expect(r.mirror_dir).toBe(root);
    // the environment: only the five variables change; the caller's environment is untouched
    expect(r.env.PATH).toBe("p");
    expect(r.env.LOCALAPPDATA).toBe(m.local);
    expect(m.env.USERPROFILE).toBe(m.profile);
    const profileMirror = r.env.USERPROFILE!;
    expect(profileMirror.startsWith(root)).toBe(true);
    expect(r.env.APPDATA).toBe(path.join(profileMirror, "AppData", "Roaming"));
    const commons = [r.env.CommonProgramFiles!, r.env["CommonProgramFiles(x86)"]!, r.env.CommonProgramW6432!];
    expect(new Set(commons).size).toBe(3);
    for (const c of commons) {
      expect(c.startsWith(root)).toBe(true);
      const ext = path.join(c, "Adobe", "CEP", "extensions");
      expect(fs.readdirSync(ext)).toEqual([]);
      expect(isLink(ext)).toBe(false);
      expect(isLink(path.join(c, "Adobe"))).toBe(false);
      expect(isLink(path.join(c, "Adobe", "CEP"))).toBe(false);
      expect(isLink(path.join(c, "Adobe", "CEP", "serviceManager"))).toBe(true);
      expect(isLink(path.join(c, "Adobe", "Color"))).toBe(true);
      expect(isLink(path.join(c, "System"))).toBe(true);
      expect(fs.readFileSync(path.join(c, "Adobe", "Color", "profile.icc"), "utf8")).toBe("x");
    }
    const ext = path.join(r.env.APPDATA!, "Adobe", "CEP", "extensions");
    expect(fs.readdirSync(ext)).toEqual([]);
    expect(isLink(path.join(r.env.APPDATA!, "Adobe", "After Effects"))).toBe(true);
    expect(fs.readFileSync(path.join(r.env.APPDATA!, "Adobe", "After Effects", "26.0", "prefs.txt"), "utf8")).toBe("prefs");
    expect(isLink(path.join(r.env.APPDATA!, "Adobe", "CEP", "cache"))).toBe(true);
    expect(isLink(path.join(r.env.APPDATA!, "Other"))).toBe(true);
    expect(isLink(path.join(profileMirror, "Documents"))).toBe(true);
    expect(isLink(path.join(profileMirror, "AppData", "LocalLow"))).toBe(true);
    // the profile root has no files (NTUSER.DAT is locked)
    expect(exists(path.join(profileMirror, "NTUSER.DAT"))).toBe(false);
    // small files copied, a big one skipped and reported
    expect(fs.readFileSync(path.join(r.env.APPDATA!, "Adobe", "small.txt"), "utf8")).toBe("small");
    expect(exists(path.join(r.env.APPDATA!, "Adobe", "big.bin"))).toBe(false);
    expect(r.skipped_files.join("\n")).toContain("big.bin");
    // the real extensions are still there
    expect(fs.readdirSync(path.join(m.commons[0], "Adobe", "CEP", "extensions"))).toEqual(["shared.ext"]);
    expect(fs.readdirSync(path.join(m.roaming, "Adobe", "CEP", "extensions"))).toEqual(["user.ext"]);
  });

  // Review of #49: a fleet instance's (or a second port's) mirror left out only its own runtime folder, so the sibling
  // runtime folders were linked, and two mirrors built at once led into each other and back.
  junctions("leaves the whole shared data folder out of a runtime folder's mirror, so sibling mirrors are never linked", () => {
    const m = machine();
    const mine = path.join(m.dataDir, "instances", "7801");
    const sibling = path.join(m.dataDir, "instances", "7802");
    write(path.join(sibling, "aerender-mirror", "profile", "marker.txt"));
    write(path.join(m.dataDir, "ports", "7791", "owner.json"));
    const r = ok(prepareAerenderEnv({ dataDir: mine, stateDir: m.dataDir, baseEnv: m.env }));
    expect(r.mirror_dir).toBe(path.join(mine, MIRROR_DIR_NAME));
    const localMirror = path.join(r.env.USERPROFILE!, "AppData", "Local");
    expect(isLink(localMirror)).toBe(false);
    expect(isLink(path.join(localMirror, "Vendor"))).toBe(true);
    expect(exists(path.join(localMirror, "chroma-ae-mcp"))).toBe(false);
    // Without stateDir only the runtime folder is left out, and the sibling is linked (the case this fixes).
    const plain = ok(prepareAerenderEnv({ dataDir: path.join(m.dataDir, "instances", "7803"), baseEnv: m.env }));
    expect(isLink(path.join(plain.env.USERPROFILE!, "AppData", "Local", "chroma-ae-mcp", "instances", "7802"))).toBe(true);
  });

  junctions("ignores a stateDir that does not hold the data folder", () => {
    const m = machine();
    const r = ok(prepareAerenderEnv({ dataDir: m.dataDir, stateDir: path.join(m.base, "elsewhere"), baseEnv: m.env }));
    const localMirror = path.join(r.env.USERPROFILE!, "AppData", "Local");
    expect(isLink(localMirror)).toBe(false);
    expect(exists(path.join(localMirror, "chroma-ae-mcp"))).toBe(false);
    expect(isLink(path.join(localMirror, "Vendor"))).toBe(true);
  });

  junctions("keeps the mirror's own folder out of the mirror (no cycle through Local)", () => {
    const m = machine();
    const r = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const localMirror = path.join(r.env.USERPROFILE!, "AppData", "Local");
    expect(isLink(localMirror)).toBe(false);
    expect(isLink(path.join(localMirror, "Vendor"))).toBe(true);
    expect(exists(path.join(localMirror, "chroma-ae-mcp"))).toBe(false);
    // nothing in the whole mirror leads back into itself
    const seen: string[] = [];
    const walk = (d: string, depth: number) => {
      expect(depth).toBeLessThan(12);
      for (const k of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, k.name);
        if (fs.lstatSync(p).isSymbolicLink()) {
          seen.push(fs.readlinkSync(p));
          continue; // links are not followed
        }
        if (k.isDirectory()) walk(p, depth + 1);
      }
    };
    walk(r.mirror_dir, 0);
    expect(seen.length).toBeGreaterThan(5);
    for (const t of seen) expect(path.resolve(t).toLowerCase().startsWith(r.mirror_dir.toLowerCase())).toBe(false);
  });

  junctions("shares one mirror between Common Files folders that are the same folder", () => {
    const m = machine();
    const env = { ...m.env, CommonProgramW6432: m.commons[0], "CommonProgramFiles(x86)": undefined };
    const r = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: env }));
    expect(r.env.CommonProgramW6432).toBe(r.env.CommonProgramFiles);
    expect(r.env["CommonProgramFiles(x86)"]).toBeUndefined();
  });

  junctions("replaces a differently cased variable instead of adding a second one", () => {
    const m = machine();
    const env: NodeJS.ProcessEnv = { ...m.env };
    delete env.USERPROFILE;
    delete env.APPDATA;
    env.UserProfile = m.profile;
    env.AppData = m.roaming;
    const r = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: env }));
    expect(Object.keys(r.env).filter((k) => k.toLowerCase() === "userprofile")).toEqual(["USERPROFILE"]);
    expect(Object.keys(r.env).filter((k) => k.toLowerCase() === "appdata")).toEqual(["APPDATA"]);
  });
});

describe("prepareAerenderEnv: refresh", () => {
  junctions("adds a new child, drops a removed one, and copies a changed small file", () => {
    const m = machine();
    const first = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const cf = first.env.CommonProgramFiles!;
    expect(exists(path.join(cf, "NewThing"))).toBe(false);

    write(path.join(m.commons[0], "NewThing", "n.txt"), "new");
    fs.rmSync(path.join(m.commons[0], "System"), { recursive: true });
    write(path.join(m.roaming, "Adobe", "small.txt"), "changed text");
    write(path.join(m.profile, "Videos", "v.txt"));

    const second = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    expect(second.env.CommonProgramFiles).toBe(cf);
    expect(isLink(path.join(cf, "NewThing"))).toBe(true);
    expect(fs.readFileSync(path.join(cf, "NewThing", "n.txt"), "utf8")).toBe("new");
    expect(exists(path.join(cf, "System"))).toBe(false);
    expect(fs.readFileSync(path.join(second.env.APPDATA!, "Adobe", "small.txt"), "utf8")).toBe("changed text");
    expect(isLink(path.join(second.env.USERPROFILE!, "Videos"))).toBe(true);
    expect(second.changes.linked).toBeGreaterThanOrEqual(2);
    expect(second.changes.unlinked).toBe(1);
    // a refresh with nothing changed changes nothing
    const third = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    expect(third.changes).toEqual({ linked: 0, unlinked: 0, copied: 0 });
  });

  junctions("removes a stale junction without touching its former target or the target's siblings", () => {
    const m = machine();
    const outside = path.join(m.base, "elsewhere");
    write(path.join(outside, "Ghost", "keep.txt"), "keep me");
    write(path.join(outside, "Ghost", "deep", "keep2.txt"), "keep me too");
    write(path.join(outside, "Sibling", "keep3.txt"), "and me");
    const first = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const cf = first.env.CommonProgramFiles!;
    // a junction the real folder does not have (a child that was uninstalled, say) pointing at a folder with content
    fs.symlinkSync(path.join(outside, "Ghost"), path.join(cf, "Ghost"), "junction");
    // and one in the profile, pointing at a real-looking folder next to another
    fs.symlinkSync(path.join(outside, "Sibling"), path.join(first.env.USERPROFILE!, "Sibling"), "junction");
    expect(fs.readFileSync(path.join(cf, "Ghost", "keep.txt"), "utf8")).toBe("keep me");

    const second = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    expect(exists(path.join(cf, "Ghost"))).toBe(false);
    expect(exists(path.join(second.env.USERPROFILE!, "Sibling"))).toBe(false);
    expect(second.changes.unlinked).toBe(2);
    expect(fs.readFileSync(path.join(outside, "Ghost", "keep.txt"), "utf8")).toBe("keep me");
    expect(fs.readFileSync(path.join(outside, "Ghost", "deep", "keep2.txt"), "utf8")).toBe("keep me too");
    expect(fs.readFileSync(path.join(outside, "Sibling", "keep3.txt"), "utf8")).toBe("and me");
  });

  junctions("removes a junction left in the extensions folder, never what it points at", () => {
    const m = machine();
    const first = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const ext = path.join(first.env.CommonProgramFiles!, "Adobe", "CEP", "extensions");
    fs.symlinkSync(path.join(m.commons[0], "Adobe", "CEP", "extensions", "shared.ext"), path.join(ext, "shared.ext"), "junction");
    ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    expect(fs.readdirSync(ext)).toEqual([]);
    expect(fs.readdirSync(path.join(m.commons[0], "Adobe", "CEP", "extensions", "shared.ext"))).toEqual(["CSXS"]);
  });

  it("has no recursive removal in the module", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "aerender-env.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(src).not.toMatch(/rmSync|rimraf|recursive|\brm\(/);
    expect(src).toMatch(/rmdirSync\(p\)/);
    // a file is unlinked only after lstat showed a plain file that the build made
    expect((src.match(/unlinkSync/g) ?? []).length).toBe(2);
    expect(src).not.toMatch(/rmdirSync\([^)]*,/);
  });
});

describe("prepareAerenderEnv: it never throws, it answers not isolated", () => {
  it("names the missing variables", () => {
    const m = machine();
    const noProfile = { ...m.env, USERPROFILE: undefined };
    expect(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: noProfile, platform: "win32" })).toMatchObject({ isolated: false });
    const noCommon = { ...m.env, CommonProgramFiles: undefined, "CommonProgramFiles(x86)": undefined, CommonProgramW6432: undefined };
    const r = prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: noCommon, platform: "win32" });
    expect(r).toMatchObject({ isolated: false });
    expect((r as { reason: string }).reason).toContain("CommonProgramFiles");
  });

  it("refuses an APPDATA outside the profile", () => {
    const m = machine();
    const r = prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: { ...m.env, APPDATA: path.join(m.base, "redirected") }, platform: "win32" });
    expect(r).toMatchObject({ isolated: false });
    expect((r as { reason: string }).reason).toContain("APPDATA");
  });

  junctions("answers not isolated when the mirror folder cannot be made", () => {
    const m = machine();
    write(path.join(m.dataDir, MIRROR_DIR_NAME), "a file where the folder should be");
    const r = prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env });
    expect(r.isolated).toBe(false);
    expect((r as { reason: string }).reason).toContain("could not set up the mirror");
  });

  junctions("answers not isolated when the empty folder is not empty and does not delete anything in it", () => {
    const m = machine();
    const first = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const kept = path.join(first.env.CommonProgramFiles!, "Adobe", "CEP", "extensions", "stray");
    fs.mkdirSync(kept);
    const r = prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env });
    expect(r.isolated).toBe(false);
    expect((r as { reason: string }).reason).toContain("not empty");
    expect(exists(kept)).toBe(true);
  });

  junctions("puts a real folder back where a junction replaced it, so the real extensions stay out", () => {
    const m = machine();
    const first = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const adobe = path.join(first.env.CommonProgramFiles!, "Adobe");
    // a real folder replaced by a junction to the real one: the extensions would be the real ones
    const stash = path.join(m.base, "stash");
    fs.renameSync(adobe, stash);
    fs.symlinkSync(path.join(m.commons[0], "Adobe"), adobe, "junction");
    const r = prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env });
    ok(r);
    expect(isLink(adobe)).toBe(false);
    expect(fs.readdirSync(path.join(first.env.CommonProgramFiles!, "Adobe", "CEP", "extensions"))).toEqual([]);
    expect(fs.readdirSync(path.join(m.commons[0], "Adobe", "CEP", "extensions"))).toEqual(["shared.ext"]);
  });
});

describe("the refusal depends on the isolation", () => {
  const OWN = { id: "london.chroma.aemcp.panel", folder: "chroma" };
  const others = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `vendor.tool${i}.panel`, folder: `tool${i}` }));
  const isolated: IsolationResult = { isolated: true, env: {}, mirror_dir: "m", skipped_files: [], changes: { linked: 0, unlinked: 0, copied: 0 } };
  const failed: IsolationResult = { isolated: false, reason: "could not set up the mirror: nope" };

  it("does not refuse 6 or more when the isolation is on", () => {
    const ask = vi.fn(() => isolated);
    expect(cepAutostartRefusal("ae_aerender_start", false, [OWN, ...others(9)], ask)).toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("refuses 6 or more when the isolation failed or is off, and says why", () => {
    const r = cepAutostartRefusal("ae_aerender_start", false, [OWN, ...others(5)], () => failed)!;
    expect(r).toMatchObject({ ok: false, error: "too_many_cep_extensions", cep_isolated: false, cep_isolation_reason: failed.reason });
    expect(r.message).toContain("could not start aerender with them kept out of its engine");
    expect(r.message).toContain("could not set up the mirror: nope");
    expect(cepAutostartRefusal("ae_aerender_start", false, others(6))).toMatchObject({ error: "too_many_cep_extensions" });
  });

  it("does not ask for the isolation below the limit or with the override", () => {
    const ask = vi.fn(() => failed);
    expect(cepAutostartRefusal("ae_aerender_start", false, others(5), ask)).toBeNull();
    expect(cepAutostartRefusal("ae_aerender_start", true, others(9), ask)).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });

  it("the engine exit message says whether the isolation held", () => {
    const a = cepEngineExitMessage(30, 7, 3, [OWN, ...others(7)], isolated);
    expect(a).toContain("kept out of its engine (cep_isolated: true), and they started in it anyway");
    expect(a).toContain("isolation did not hold");
    const b = cepEngineExitMessage(30, 7, 3, [OWN, ...others(7)], failed);
    expect(b).toContain("cep_isolated: false: could not set up the mirror: nope");
    expect(b).toContain(PLAIN_ENV_VAR);
  });
});

describe("aerender is started with the isolated environment", () => {
  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aer-env-spawn-"));
    roots.push(dir);
    const calls: Array<{ cmd: string; opts: Record<string, unknown> }> = [];
    const spawn = ((cmd: string, _a: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, opts });
      const c = new EventEmitter() as EventEmitter & { pid: number; kill: () => void; unref: () => void };
      c.pid = 4000 + calls.length;
      c.kill = () => {};
      c.unref = () => {};
      return c;
    }) as unknown as SpawnLike;
    const registry = new AerenderJobRegistry(path.join(dir, "data", "renders", "jobs.json"), { engines_known: false, engine_poll_ms: 0 });
    const launch = () => launchAerenderJob({ registry, spawn, aerender_path: "aerender.exe", project_path: "C:/p/a.aep", comp_name: "Main", output_path: path.join(dir, "out", "m.mov") });
    return { dir, calls, registry, launch };
  }
  const restore = aerenderEnvDeps.prepare;
  afterEach(() => {
    aerenderEnvDeps.prepare = restore;
  });

  it("passes the mirrored environment to spawn and records cep_isolated: true", () => {
    const s = setup();
    const seen: string[] = [];
    aerenderEnvDeps.prepare = (o) => {
      seen.push(o.dataDir);
      return { isolated: true, env: { USERPROFILE: "mirror-profile" }, mirror_dir: "m", skipped_files: ["big.bin (too big)"], changes: { linked: 0, unlinked: 0, copied: 0 } };
    };
    const rec = s.launch();
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].opts.env).toEqual({ USERPROFILE: "mirror-profile" });
    expect(seen).toEqual([path.join(s.dir, "data")]);
    expect(rec).toMatchObject({ cep_isolated: true, cep_isolation_skipped: ["big.bin (too big)"] });
    // the log and output paths of the job stay the real ones
    expect(rec.log_path).toBe(path.join(s.dir, "data", "renders", `${rec.job_id}.log`));
    expect(rec.output_path).toBe(path.join(s.dir, "out", "m.mov"));
    expect(s.registry.get(rec.job_id)!.cep_isolated).toBe(true);
  });

  it("starts with the plain environment and records why when the isolation did not work", () => {
    const s = setup();
    aerenderEnvDeps.prepare = () => ({ isolated: false, reason: "switched off for the test" });
    const rec = s.launch();
    expect(s.calls[0].opts).not.toHaveProperty("env");
    expect(rec).toMatchObject({ cep_isolated: false, cep_isolation_reason: "switched off for the test" });
  });

  it("starts plainly when the setup throws", () => {
    const s = setup();
    aerenderEnvDeps.prepare = () => {
      throw new Error("boom");
    };
    const rec = s.launch();
    expect(s.calls[0].opts).not.toHaveProperty("env");
    expect(rec.cep_isolated).toBe(false);
    expect(rec.cep_isolation_reason).toContain("boom");
  });
});

/** Every file and folder under a folder with sizes, links shown as links and never followed. */
function listing(dir: string, skip: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const k of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, k.name);
      if (p === skip) continue;
      const st = fs.lstatSync(p);
      out.push(`${p} ${st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.size}`);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(p);
    }
  };
  walk(dir);
  return out;
}

describe("teardownAerenderMirror", () => {
  junctions("removes everything it built and leaves the real folders exactly as they were", () => {
    const m = machine();
    const mirror = path.join(m.dataDir, MIRROR_DIR_NAME);
    const before = listing(m.base, mirror);
    ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    expect(exists(mirror)).toBe(true);
    const t0 = Date.now();
    const res = teardownAerenderMirror(m.dataDir);
    expect(res.left).toEqual([]);
    expect(exists(mirror)).toBe(false);
    expect(listing(m.base, mirror)).toEqual(before);
    expect(Date.now() - t0).toBeLessThan(5000);
    // nothing to remove is not a problem
    expect(teardownAerenderMirror(m.dataDir).left).toEqual([]);
  });

  junctions("builds again after a teardown", () => {
    const m = machine();
    ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    teardownAerenderMirror(m.dataDir);
    const r = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    expect(fs.readdirSync(path.join(r.env.APPDATA!, "Adobe", "CEP", "extensions"))).toEqual([]);
    expect(fs.readFileSync(path.join(r.env.APPDATA!, "Adobe", "small.txt"), "utf8")).toBe("small");
  });

  junctions("leaves and reports what was written into the mirror, and deletes nothing real", () => {
    const m = machine();
    const mirror = path.join(m.dataDir, MIRROR_DIR_NAME);
    const before = listing(m.base, mirror);
    const r = ok(prepareAerenderEnv({ dataDir: m.dataDir, baseEnv: m.env }));
    const written = path.join(r.env.APPDATA!, "Adobe", "written-during-render.txt");
    fs.writeFileSync(written, "from AE");
    const newDir = path.join(r.env.APPDATA!, "NewVendor");
    fs.mkdirSync(newDir);
    fs.writeFileSync(path.join(newDir, "n.txt"), "n");
    const edited = path.join(r.env.APPDATA!, "Adobe", "small.txt");
    fs.writeFileSync(edited, "edited by AE, longer");
    const res = teardownAerenderMirror(m.dataDir);
    expect(res.left.sort()).toEqual([edited, path.join(newDir, "n.txt"), written].sort());
    expect(fs.readFileSync(written, "utf8")).toBe("from AE");
    expect(exists(path.join(r.env.APPDATA!, "Adobe", "After Effects"))).toBe(false); // junctions are gone
    expect(listing(m.base, mirror)).toEqual(before);
  });
});

describe("the registry removes the mirror when the last job ends", () => {
  const restore = { ...aerenderEnvDeps };
  afterEach(() => {
    Object.assign(aerenderEnvDeps, restore);
  });
  const rec = (id: string, state: "running" | "succeeded" = "running") =>
    ({ job_id: id, pid: null, state, exit_code: null, signal: null, cancelled: false, project_path: "p", comp_name: "c", output_path: "o", aerender_path: "a", args: [], log_path: "l", started_at: "t", finished_at: null }) as never;
  const mk = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aer-env-reg-"));
    roots.push(dir);
    return { dir, file: path.join(dir, "data", "renders", "jobs.json") };
  };

  it("keeps the mirror until the second of two overlapping jobs ends", () => {
    const calls: string[] = [];
    aerenderEnvDeps.teardown = (o) => (calls.push(o.dataDir), { left: [] });
    const { dir, file } = mk();
    const reg = new AerenderJobRegistry(file, { engines_known: false });
    expect(calls).toHaveLength(1); // the start-up look
    calls.length = 0;
    reg.register(rec("a"));
    reg.register(rec("b"));
    reg.update("a", { state: "succeeded" });
    expect(calls).toHaveLength(0);
    reg.update("b", { state: "failed" });
    expect(calls).toEqual([path.join(dir, "data")]);
  });

  it("removes a leftover at start, but not while an earlier run's job still has a live process", () => {
    const calls: string[] = [];
    aerenderEnvDeps.teardown = () => (calls.push("t"), { left: [] });
    const { file } = mk();
    new AerenderJobRegistry(file, { engines_known: false });
    expect(calls).toEqual(["t"]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ jobs: [{ ...(rec("old") as object), pid: process.pid }] }));
    calls.length = 0;
    new AerenderJobRegistry(file, { engines_known: false }, () => true);
    expect(calls).toEqual([]);
  });

  it("a stale 'running' record whose process is gone does not keep the mirror (old-format record, no phase)", () => {
    const calls: string[] = [];
    aerenderEnvDeps.teardown = (o) => (calls.push(o.dataDir), { left: [] });
    const { dir, file } = mk();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const old = { ...(rec("old") as object), pid: 2147483000, started_at: "2026-01-01T00:00:00.000Z" };
    const nopid = { ...(rec("old2") as object), pid: null };
    fs.writeFileSync(file, JSON.stringify({ jobs: [old, nopid, rec("done", "succeeded")] }));
    const alive = (pid: number) => pid === process.pid;
    const reg = new AerenderJobRegistry(file, { engines_known: false }, alive);
    expect(calls).toEqual([path.join(dir, "data")]); // start-up look removes the leftover
    calls.length = 0;
    reg.register(rec("live"));
    reg.update("live", { state: "succeeded" });
    expect(calls).toEqual([path.join(dir, "data")]); // and so does the end of the last real job
    expect(reg.get("old")!.state).toBe("running"); // the record itself is left alone
  });

  it("a job of this run keeps the mirror even with no pid yet", () => {
    const calls: string[] = [];
    aerenderEnvDeps.teardown = () => (calls.push("t"), { left: [] });
    const { file } = mk();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ jobs: [rec("old")] }));
    const reg = new AerenderJobRegistry(file, { engines_known: false }, () => false);
    calls.length = 0;
    reg.register(rec("a"));
    reg.teardownIfIdle();
    expect(calls).toEqual([]);
  });

  it("records what was left on the job that ended last", () => {
    aerenderEnvDeps.teardown = () => ({ left: ["X:/mirror/Adobe/new.txt"] });
    const { file } = mk();
    const reg = new AerenderJobRegistry(file, { engines_known: false });
    reg.register(rec("a"));
    reg.update("a", { state: "succeeded" });
    const job = reg.get("a")!;
    expect(job.cep_isolation_left).toEqual(["X:/mirror/Adobe/new.txt"]);
    expect(job.cep_isolation_left_note).toContain("written during the render");
  });

  it("never lets a failing teardown reach the job", () => {
    aerenderEnvDeps.teardown = () => {
      throw new Error("boom");
    };
    const { file } = mk();
    const reg = new AerenderJobRegistry(file, { engines_known: false });
    reg.register(rec("a"));
    expect(reg.update("a", { state: "succeeded" })!.state).toBe("succeeded");
  });
});
