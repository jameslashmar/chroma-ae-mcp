import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEAD_MS,
  HEARTBEAT_MS,
  IN_USE_DIR,
  STALE_MS,
  beginCrossProcessUse,
  beginRootUse,
  otherProcessUses,
  refreshCrossProcessUses,
  resetActivityForTests,
  rootUses,
} from "../src/segment/activity.js";
import { removeCk } from "../src/segment/ck-install.js";
import { removeRuntime, startInstall, unknownEntries, nodeFs, KNOWN_ENTRIES } from "../src/segment/install.js";
import { SegmentWorker } from "../src/segment/worker.js";
import { fakeMachine } from "./support/fake-seg-machine.js";

const FAKE = path.resolve(__dirname, "support", "fake-segment-helper.mjs");

let tmp: string;
let root: string;
const kids: ChildProcess[] = [];
const workers: SegmentWorker[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-activity-"));
  root = path.join(tmp, "seg");
  fs.mkdirSync(root);
});

afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop();
  for (const k of kids.splice(0)) k.kill();
  resetActivityForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const inUse = (r = root) => {
  try {
    return fs.readdirSync(path.join(r, IN_USE_DIR));
  } catch {
    return [];
  }
};

/** A live process that is not this one: its pid stands for another After Effects. */
function liveOther(): number {
  const k = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore", windowsHide: true });
  kids.push(k);
  return k.pid as number;
}

/** Writes an entry by hand, as another After Effects would. */
function writeOther(pid: number, what: string, at: number, extra: Record<string, unknown> = {}, name = `${pid}-1.json`): string {
  const dir = path.join(root, IN_USE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({ pid, what, since: at, at, host: os.hostname(), ...extra }));
  return file;
}

describe("the cross-process record", () => {
  it("beginRootUse writes <root>/.in-use/<pid>-<seq>.json and removes it at the end, keeping the in-memory use", () => {
    const end = beginRootUse(root, "ae_key job key_1");
    const names = inUse();
    expect(names.length).toBe(1);
    expect(names[0]).toMatch(new RegExp(`^${process.pid}-\\d+\\.json$`));
    const e = JSON.parse(fs.readFileSync(path.join(root, IN_USE_DIR, names[0]), "utf8"));
    expect(e).toMatchObject({ pid: process.pid, what: "ae_key job key_1", host: os.hostname() });
    expect(typeof e.since).toBe("number");
    expect(typeof e.at).toBe("number");
    expect(rootUses(root)).toEqual(["ae_key job key_1"]);
    end();
    end();
    expect(inUse()).toEqual([]);
    expect(rootUses(root)).toEqual([]);
  });

  it("beginCrossProcessUse writes the file only, not the in-memory registry", () => {
    const end = beginCrossProcessUse(root, "SAM helper");
    expect(inUse().length).toBe(1);
    expect(rootUses(root)).toEqual([]);
    end();
    expect(inUse()).toEqual([]);
  });

  it("the heartbeat rewrites `at` with a fake clock, and does not bring back a file that was taken away", () => {
    const end = beginCrossProcessUse(root, "x");
    const file = path.join(root, IN_USE_DIR, inUse()[0]);
    const before = JSON.parse(fs.readFileSync(file, "utf8")).at as number;
    refreshCrossProcessUses(before + HEARTBEAT_MS);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).at).toBe(before + HEARTBEAT_MS);
    fs.rmSync(file);
    refreshCrossProcessUses(before + 2 * HEARTBEAT_MS);
    expect(fs.existsSync(file)).toBe(false);
    end();
  });

  it("never throws for a missing or read-only root, and does not make a missing root", () => {
    const gone = path.join(tmp, "nope");
    const end = beginRootUse(gone, "job");
    expect(rootUses(gone)).toEqual(["job"]);
    expect(fs.existsSync(gone)).toBe(false);
    expect(() => end()).not.toThrow();
    expect(otherProcessUses(gone)).toEqual([]);
    // a file where the folder should be: the write fails quietly
    const blocked = path.join(tmp, "blocked");
    fs.mkdirSync(blocked);
    fs.writeFileSync(path.join(blocked, IN_USE_DIR), "a file");
    const end2 = beginRootUse(blocked, "job");
    expect(() => end2()).not.toThrow();
    expect(otherProcessUses(blocked)).toEqual([]);
  });
});

describe("otherProcessUses", () => {
  it("reports a live other process, as a plain phrase", () => {
    const pid = liveOther();
    writeOther(pid, "ae_segment job seg_1", Date.now());
    expect(otherProcessUses(root)).toEqual([`ae_segment job seg_1 in another After Effects (pid ${pid})`]);
  });

  it("ignores our own pid, another host and a stale entry; a stale entry of a live pid stays, a dead one goes", () => {
    const now = 10_000_000_000;
    const pid = liveOther();
    const own = writeOther(process.pid, "mine", now, {}, `${process.pid}-9.json`);
    const foreign = writeOther(pid, "elsewhere", now, { host: "some-other-computer" }, `${pid}-2.json`);
    const stale = writeOther(pid, "stale", now - STALE_MS - 1, {}, `${pid}-3.json`);
    const dead = writeOther(999999, "dead", now, {}, "999999-1.json");
    const ancient = writeOther(pid, "ancient", now - DEAD_MS - 1, {}, `${pid}-4.json`);
    const alive = (p: number) => p !== 999999;
    expect(otherProcessUses(root, process.platform, { now: () => now, pidAlive: alive })).toEqual([]);
    expect(fs.existsSync(own)).toBe(true);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(stale)).toBe(true);
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(ancient)).toBe(false);
  });

  it("ignores a file that is not an entry", () => {
    const dir = path.join(root, IN_USE_DIR);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "1-1.json"), "not json");
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    expect(otherProcessUses(root)).toEqual([]);
  });

  it("a real dead pid is ignored and cleaned", async () => {
    const k = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
    const pid = k.pid as number;
    await new Promise((r) => k.once("exit", r));
    const f = writeOther(pid, "gone", Date.now());
    expect(otherProcessUses(root)).toEqual([]);
    expect(fs.existsSync(f)).toBe(false);
  });
});

describe("the SAM helper", () => {
  it("writes its entry when the helper starts and removes it when it stops, without joining the in-memory uses", async () => {
    const w = new SegmentWorker({ python: process.execPath, helper: FAKE, pythonArgs: [], root, startTimeoutMs: 10_000, stopGraceMs: 2000 });
    workers.push(w);
    await w.start();
    expect(inUse().length).toBe(1);
    const e = JSON.parse(fs.readFileSync(path.join(root, IN_USE_DIR, inUse()[0]), "utf8"));
    expect(e.what).toBe("SAM helper");
    expect(rootUses(root)).toEqual([]);
    await w.stop();
    expect(inUse()).toEqual([]);
  });
});

describe("Remove and install refuse for another process", () => {
  const marker = () => fs.writeFileSync(path.join(root, ".chroma-seg"), "{}");

  it("removeRuntime refuses with in_use and deletes nothing", async () => {
    marker();
    fs.mkdirSync(path.join(root, "venv"));
    const pid = liveOther();
    writeOther(pid, "SAM helper", Date.now());
    const m = fakeMachine(tmp);
    const out = await removeRuntime(root, { deps: m.deps });
    expect(out).toMatchObject({ ok: false, error: { code: "in_use" } });
    expect(out.error?.message).toContain("SAM helper in another After Effects");
    expect(fs.existsSync(path.join(root, "venv"))).toBe(true);
  });

  it("removeRuntime deletes .in-use too once nothing else is using the folder", async () => {
    marker();
    fs.mkdirSync(path.join(root, IN_USE_DIR));
    fs.writeFileSync(path.join(root, IN_USE_DIR, "1-1.json"), "{}");
    expect((KNOWN_ENTRIES as readonly string[]).includes(IN_USE_DIR)).toBe(true);
    expect(await unknownEntries(root, nodeFs)).toEqual([]);
    const m = fakeMachine(tmp);
    const out = await removeRuntime(root, { deps: m.deps });
    expect(out.ok).toBe(true);
    expect(fs.existsSync(path.join(root, IN_USE_DIR))).toBe(false);
  });

  it("removeCk refuses up front when SAM is absent and another process works in the folder (ck/ stays)", async () => {
    marker();
    fs.mkdirSync(path.join(root, "ck"));
    const pid = liveOther();
    writeOther(pid, "ae_segment job seg_9", Date.now());
    const m = fakeMachine(tmp);
    const out = await removeCk(root, { deps: m.deps });
    expect(out).toMatchObject({ ok: false, error: { code: "in_use" } });
    expect(fs.existsSync(path.join(root, "ck"))).toBe(true);
  });

  it("removeCk refuses up front when SAM is absent and an ae_segment job runs here (ck/ stays)", async () => {
    marker();
    fs.mkdirSync(path.join(root, "ck"));
    const end = beginRootUse(root, "ae_segment job seg_1");
    const m = fakeMachine(tmp);
    expect(await removeCk(root, { deps: m.deps })).toMatchObject({ ok: false, error: { code: "in_use" } });
    expect(fs.existsSync(path.join(root, "ck"))).toBe(true);
    end();
  });

  it("removeCk with SAM present looks only at CorridorKey uses: another process's ae_key stops it, its SAM helper does not", async () => {
    marker();
    fs.mkdirSync(path.join(root, "ck"));
    fs.mkdirSync(path.join(root, "venv"));
    const pid = liveOther();
    const m = fakeMachine(tmp);
    writeOther(pid, "ae_key job key_3", Date.now());
    expect(await removeCk(root, { deps: m.deps })).toMatchObject({ ok: false, error: { code: "in_use" } });
    expect(fs.existsSync(path.join(root, "ck"))).toBe(true);
    fs.rmSync(path.join(root, IN_USE_DIR), { recursive: true });
    writeOther(pid, "SAM helper", Date.now());
    const out = await removeCk(root, { deps: m.deps });
    expect(out).toMatchObject({ ok: true, runtime_removed: false });
    expect(fs.existsSync(path.join(root, "ck"))).toBe(false);
  });

  it("a SAM install refuses while another process installs in the folder", () => {
    const pid = liveOther();
    writeOther(pid, "CorridorKey install", Date.now());
    const m = fakeMachine(tmp);
    expect(() => startInstall(root, null, { deps: m.deps })).toThrow(/install/i);
  });
});
