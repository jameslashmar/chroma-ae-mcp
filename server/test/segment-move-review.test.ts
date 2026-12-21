// Regressions from the independent review of the AI models folder Move (segment/move.ts): an empty target that was
// already there, a rename undone with `from` made again, a weights-only SAM install, other processes, the heartbeat,
// two moves at once, an unreadable record. Real temp folders, a fake Python environment.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancelMove, recoverMove, samMoveEnv, startMove, type MoveOptions, type MoveRecord } from "../src/segment/move.js";
import { beginRootUse } from "../src/segment/activity.js";
import type { InstallDeps } from "../src/segment/install.js";
import { fakeEnv, makeInstalled, moveOptions, sleepMs, snapshot, world, type World } from "./support/fake-move-world.js";

let w: World;
beforeEach(() => {
  w = world("review");
});
afterEach(() => w.cleanup());

const recFile = () => path.join(w.dataDir, "seg-move.json");
const copy = { sameVolume: async () => false };
const rootSetting = (): string | null => (w.settings.refreshIfChanged(), w.settings.get().segment.root);
async function run(o: MoveOptions, target: string) {
  const r = await startMove(o, { target, setting: target });
  return r.ok ? { start: r, end: await r.promise } : { start: r, end: null };
}
function writeRecord(r: Partial<MoveRecord> & Pick<MoveRecord, "from" | "to" | "mode" | "phase">): MoveRecord {
  const rec: MoveRecord = {
    schema: 1, id: "mv_test", pid: 999_999, created_target: true, created_parent: null, target_existed: false, setting_before: null,
    started_at: new Date().toISOString(), updated_at: new Date().toISOString(), envs: [{ venv: ["venv"] }], ...r,
  };
  fs.writeFileSync(recFile(), JSON.stringify(rec));
  return rec;
}
const recover = (extra: Record<string, unknown> = {}) =>
  recoverMove({ dataDir: w.dataDir, settings: w.settings, deps: { pid: 1, pidAlive: () => false, renameRetries: { tries: 2, delayMs: 5 }, ...extra } });

describe("an empty target that was there before (copy)", () => {
  beforeEach(() => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
  });

  it("a cancel before the first file leaves the folder as it was and the next move can start", async () => {
    const target = path.join(w.tmp, "Empty");
    fs.mkdirSync(target);
    const ino = fs.statSync(target).ino;
    const before = snapshot(w.root);
    const { end } = await run(moveOptions(w, fakeEnv(), { ...copy, hook: (pt) => void (pt === "copying" && cancelMove()) }), target);
    expect(end).toMatchObject({ state: "cancelled" });
    expect(fs.existsSync(recFile())).toBe(false);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fs.statSync(target).ino).toBe(ino);
    expect(snapshot(w.root)).toEqual(before);
    const next = await run(moveOptions(w, fakeEnv(), copy), path.join(w.tmp, "Other"));
    expect(next.end).toMatchObject({ state: "done" });
  });

  it("a failure before the marker is written is undone the same way", async () => {
    const target = path.join(w.tmp, "Empty");
    fs.mkdirSync(target);
    const { end } = await run(moveOptions(w, fakeEnv(), { ...copy, hook: (pt) => { if (pt === "copying") throw new Error("disk went away"); } }), target);
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/disk went away/) });
    expect(end?.error).not.toMatch(/did not finish/);
    expect(fs.existsSync(recFile())).toBe(false);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("recovery of such a record drops it and leaves the empty folder alone; a folder it made is removed", async () => {
    const target = path.join(w.tmp, "Empty");
    fs.mkdirSync(target);
    writeRecord({ from: w.root, to: target, mode: "copy", phase: "copying", created_target: false, target_existed: true });
    expect(await recover()).toMatch(/undone/);
    expect(fs.existsSync(recFile())).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
    const made = path.join(w.tmp, "Made");
    fs.mkdirSync(made);
    writeRecord({ from: w.root, to: made, mode: "copy", phase: "copying" });
    await recover();
    expect(fs.existsSync(made)).toBe(false);
  });

  it("a folder that holds something and has no marker of this move is still never touched", async () => {
    const target = path.join(w.tmp, "Busy");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "mine.txt"), "x");
    writeRecord({ from: w.root, to: target, mode: "copy", phase: "copying", created_target: false, target_existed: true });
    expect(await recover()).toMatch(/did not finish.*mine\.txt/);
    expect(fs.existsSync(recFile())).toBe(true);
    expect(fs.existsSync(path.join(target, "mine.txt"))).toBe(true);
  });
});

describe("undoing a rename: the marker says where the folder is", () => {
  const to = () => path.join(w.tmp, "New");
  function afterRename(): Record<string, string> {
    makeInstalled(w.root);
    const before = snapshot(w.root);
    fs.renameSync(w.root, to());
    w.settings.updateSegment({ root: w.root });
    writeRecord({ from: w.root, to: to(), mode: "rename", phase: "renamed" });
    return before;
  }

  it("`from` made again with files in it: stops, names both folders, keeps the record and the folder in `to`", async () => {
    afterRename();
    fs.mkdirSync(path.join(w.root, "jobs"), { recursive: true });
    const msg = await recover();
    expect(msg).toContain(w.root);
    expect(msg).toContain(to());
    expect(msg).not.toMatch(/was undone|It was undone/);
    expect(fs.existsSync(path.join(to(), ".chroma-seg"))).toBe(true);
    expect(fs.existsSync(path.join(w.root, ".chroma-seg"))).toBe(false);
    expect(fs.existsSync(recFile())).toBe(true);
  });

  it("`from` made again but empty: it is removed and the folder is renamed back", async () => {
    const before = afterRename();
    fs.mkdirSync(w.root);
    expect(await recover()).toMatch(/undone/);
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(to())).toBe(false);
    expect(fs.existsSync(recFile())).toBe(false);
  });

  it("both folders marked: stops and guesses nothing", async () => {
    afterRename();
    makeInstalled(w.root);
    const msg = await recover();
    expect(msg).toMatch(/both .* hold an AI models folder/);
    expect(fs.existsSync(path.join(to(), ".chroma-seg"))).toBe(true);
    expect(fs.existsSync(path.join(w.root, ".chroma-seg"))).toBe(true);
    expect(fs.existsSync(recFile())).toBe(true);
  });
});

describe("SAM with no managed environment (the segment.python setting)", () => {
  const sam = (): ReturnType<typeof samMoveEnv> =>
    samMoveEnv({ helper: null, deps: { checkModel: async (_h, model) => ({ model, present: true, ok: true, problems: [] }) } as Partial<InstallDeps> });
  beforeEach(() => {
    makeInstalled(w.root);
    fs.rmSync(path.join(w.root, "venv"), { recursive: true });
    w.settings.updateSegment({ root: w.root });
  });

  for (const mode of ["rename", "copy"] as const) {
    it(`moves by ${mode}: nothing is rebuilt or swapped, the weights are checked`, async () => {
      const target = path.join(w.tmp, "Away");
      const { start, end } = await run(moveOptions(w, sam(), mode === "copy" ? copy : { sameVolume: async () => true }), target);
      expect(start.ok).toBe(true);
      expect(end).toMatchObject({ state: "done", mode, error: null });
      expect(fs.existsSync(path.join(target, "venv"))).toBe(false);
      expect(fs.existsSync(path.join(target, "venv.old"))).toBe(false);
      expect(fs.existsSync(path.join(target, "hf", "hub", "models--x", "snapshots", "r", "model.bin"))).toBe(true);
      expect(rootSetting()).toBe(target);
      expect(fs.existsSync(recFile())).toBe(false);
    });
  }
});

describe("what another After Effects does in the folder", () => {
  const target = () => path.join(w.tmp, "Elsewhere");
  beforeEach(() => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
  });
  const refused = async () => startMove(moveOptions(w, fakeEnv()), { target: target(), setting: target() });

  it("a use recorded by another process refuses the move, naming it", async () => {
    const dir = path.join(w.root, ".in-use");
    fs.mkdirSync(dir);
    const pid = process.ppid;
    fs.writeFileSync(path.join(dir, `${pid}-1.json`), JSON.stringify({ pid, what: "ae_key job key_x", since: Date.now(), at: Date.now(), host: os.hostname() }));
    expect(await refused()).toMatchObject({ ok: false, kind: "folder_in_use", message: expect.stringMatching(/ae_key job key_x in another After Effects \(pid \d+\).*Nothing was moved/) });
    expect(fs.existsSync(w.root)).toBe(true);
    expect(fs.existsSync(recFile())).toBe(false);
  });

  it("an install that wrote its state in the last ten minutes refuses; an old partial one does not", async () => {
    const f = path.join(w.root, "state.json");
    const st = JSON.parse(fs.readFileSync(f, "utf8"));
    fs.writeFileSync(f, JSON.stringify({ ...st, status: "partial", updated_at: new Date().toISOString() }));
    expect(await refused()).toMatchObject({ ok: false, kind: "install_running", message: expect.stringMatching(/install.*another After Effects/) });
    fs.writeFileSync(f, JSON.stringify({ ...st, status: "partial", updated_at: new Date(Date.now() - 30 * 60_000).toISOString() }));
    const r = await refused();
    expect(r.ok).toBe(true);
    if (r.ok) await r.promise;
  });

  it("CorridorKey's install state counts too", async () => {
    fs.mkdirSync(path.join(w.root, "ck"));
    fs.writeFileSync(path.join(w.root, "ck", "state.json"), JSON.stringify({ status: "partial", updated_at: new Date().toISOString() }));
    expect(await refused()).toMatchObject({ ok: false, kind: "install_running" });
  });

  it("a job folder (or its frames) changed in the last ten minutes refuses; an old one does not", async () => {
    fs.mkdirSync(path.join(w.root, "jobs", "key_new", "frames"), { recursive: true });
    const r1 = await refused();
    expect(r1).toMatchObject({ ok: false, kind: "folder_in_use", message: expect.stringMatching(/key_new.*another After Effects/) });
    const old = new Date(Date.now() - 3600_000);
    for (const d of [path.join(w.root, "jobs", "key_new", "frames"), path.join(w.root, "jobs", "key_new")]) fs.utimesSync(d, old, old);
    const r2 = await refused();
    expect(r2.ok).toBe(true);
    if (r2.ok) await r2.promise;
  });

  it("a job folder whose time is a moment ahead of the clock (Windows: up to 1.5 ms) still refuses", async () => {
    const d = path.join(w.root, "jobs", "key_ahead");
    fs.mkdirSync(d, { recursive: true });
    const ahead = new Date(Date.now() + 5_000);
    fs.utimesSync(d, ahead, ahead);
    expect(await refused()).toMatchObject({ ok: false, kind: "folder_in_use", message: expect.stringMatching(/key_ahead/) });
  });

  it("a recently changed job folder of this After Effects' own finished job does not refuse", async () => {
    fs.mkdirSync(path.join(w.root, "jobs", "seg_mine", "frames"), { recursive: true });
    beginRootUse(w.root, "ae_segment job seg_mine")();
    const r = await refused();
    expect(r.ok).toBe(true);
    if (r.ok) await r.promise;
  });

  it("after a move, this After Effects' own jobs run in the old place are still its own in the new one (copy and rename)", async () => {
    // a job run here a minute before the move: its folder is recent, and moves with the folder
    fs.mkdirSync(path.join(w.root, "jobs", "key_before", "frames"), { recursive: true });
    beginRootUse(w.root, "ae_key job key_before")();
    const a = await run(moveOptions(w, fakeEnv(), copy), target());
    expect(a.end).toMatchObject({ state: "done", mode: "copy" });
    // the copy keeps the folder's time, so it is still recent at the new place
    expect(Date.now() - fs.statSync(path.join(target(), "jobs", "key_before")).mtimeMs).toBeLessThan(10 * 60_000);
    // a move straight after (a rename this time) is not refused for "another After Effects"
    const again = path.join(w.tmp, "Again");
    const b = await run(moveOptions(w, fakeEnv()), again);
    expect(b.end).toMatchObject({ state: "done", mode: "rename" });
    expect(rootSetting()).toBe(again);
  });

  it("the .in-use folder is not copied; an empty one is deleted with the old folder, a full one is left and reported", async () => {
    fs.mkdirSync(path.join(w.root, ".in-use"));
    const a = await run(moveOptions(w, fakeEnv(), copy), target());
    expect(a.end).toMatchObject({ state: "done", mode: "copy" });
    expect(fs.existsSync(path.join(target(), ".in-use"))).toBe(false);
    expect(a.end?.notes.join(" ")).not.toMatch(/not the installer's/);
    expect(fs.existsSync(w.root)).toBe(false);
    // a full one (an entry of another computer, which is not read as a live use)
    const again = path.join(w.tmp, "Again");
    w.settings.updateSegment({ root: target() });
    fs.mkdirSync(path.join(target(), ".in-use"));
    fs.writeFileSync(path.join(target(), ".in-use", "7-1.json"), JSON.stringify({ pid: 7, what: "x", since: 1, at: 1, host: "some-other-computer" }));
    const b = await run(moveOptions(w, fakeEnv(), copy), again);
    expect(b.end).toMatchObject({ state: "done" });
    expect(fs.existsSync(path.join(again, ".in-use"))).toBe(false);
    expect(fs.readdirSync(target())).toEqual([".in-use"]);
    expect(b.end?.notes.join(" ")).toMatch(/still holds \.in-use/);
  });
});

describe("the record stays alive until the move ends", () => {
  const stamp = () => (JSON.parse(fs.readFileSync(recFile(), "utf8")) as MoveRecord).updated_at;
  for (const mode of ["rename", "copy"] as const) {
    it(`${mode}: it is still refreshed while the environment is checked`, async () => {
      makeInstalled(w.root);
      w.settings.updateSegment({ root: w.root });
      const seen: string[] = [];
      const o = moveOptions(w, fakeEnv(), {
        ...(mode === "copy" ? copy : { sameVolume: async () => true }),
        heartbeatMs: 10,
        hook: async (pt) => {
          if (pt !== "verify") return;
          seen.push(stamp());
          await sleepMs(120);
          seen.push(stamp());
        },
      });
      const { end } = await run(o, path.join(w.tmp, "Away"));
      expect(end).toMatchObject({ state: "done" });
      expect(seen[1] > seen[0]).toBe(true);
      expect(fs.existsSync(recFile())).toBe(false);
      await sleepMs(40);
      expect(fs.existsSync(recFile())).toBe(false);
    });
  }

  it("recovery leaves a record of a live process alone only while it is fresh (two minutes)", async () => {
    makeInstalled(w.root);
    const to = path.join(w.tmp, "T");
    writeRecord({ from: w.root, to, mode: "copy", phase: "copying", updated_at: new Date(Date.now() - 60_000).toISOString() });
    expect(await recover({ pidAlive: () => true })).toBeNull();
    expect(fs.existsSync(recFile())).toBe(true);
    writeRecord({ from: w.root, to, mode: "copy", phase: "copying", updated_at: new Date(Date.now() - 3 * 60_000).toISOString() });
    expect(await recover({ pidAlive: () => true })).toMatch(/undone/);
    expect(fs.existsSync(recFile())).toBe(false);
  });

  it("a record with this process's own pid and no move running here is recovered", async () => {
    makeInstalled(w.root);
    writeRecord({ from: w.root, to: path.join(w.tmp, "T"), mode: "copy", phase: "copying", pid: 4242 });
    expect(await recover({ pid: 4242, pidAlive: () => true })).toMatch(/undone/);
  });

  it("a live record also holds up a new move: fresh says running, stale says unfinished", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const to = path.join(w.tmp, "T");
    writeRecord({ from: w.root, to, mode: "copy", phase: "copying" });
    const o = (): MoveOptions => moveOptions(w, fakeEnv(), { pid: 1, pidAlive: () => true });
    expect(await startMove(o(), { target: path.join(w.tmp, "U"), setting: null })).toMatchObject({ ok: false, kind: "move_running" });
    writeRecord({ from: w.root, to, mode: "copy", phase: "copying", updated_at: new Date(Date.now() - 5 * 60_000).toISOString() });
    expect(await startMove(o(), { target: path.join(w.tmp, "U"), setting: null })).toMatchObject({ ok: false, kind: "move_unfinished" });
  });
});

describe("two moves at the same moment", () => {
  it("the second to write its record stops, and the first one's record is not overwritten or deleted", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const other = { schema: 1, id: "mv_other", pid: 777, from: w.root, to: path.join(w.tmp, "Theirs"), mode: "copy", phase: "copying", created_target: true, created_parent: null, target_existed: false, setting_before: null, started_at: "t", updated_at: "t", envs: [] };
    const o = moveOptions(w, fakeEnv(), {
      ...copy,
      // Between the checks and the record: the other move writes its record now.
      hook: (pt) => void (pt === "planning" && fs.writeFileSync(recFile(), JSON.stringify(other))),
    });
    const { end } = await run(o, path.join(w.tmp, "Mine"));
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/Theirs.*process 777.*Nothing was moved/) });
    expect(JSON.parse(fs.readFileSync(recFile(), "utf8")).id).toBe("mv_other");
    expect(fs.existsSync(path.join(w.tmp, "Mine"))).toBe(false);
    expect(fs.existsSync(path.join(w.root, ".chroma-seg"))).toBe(true);
  });
});

describe("the record and state.json are written durably", () => {
  it("every record write and state.json's rewrite go through an fsynced write; the first is exclusive", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const calls: string[] = [];
    const real = (await import("../src/segment/move.js")).nodeMoveFs.writeDurable;
    const o = moveOptions(w, fakeEnv(), {
      ...copy,
      fs: { writeDurable: async (p, t, exclusive) => (calls.push(`${path.basename(p)}${exclusive ? " wx" : ""}`), real(p, t, exclusive)) },
    });
    const { end } = await run(o, path.join(w.tmp, "Away"));
    expect(end).toMatchObject({ state: "done" });
    expect(calls[0]).toBe("seg-move.json wx");
    expect(calls).toContain("seg-move.json.tmp");
    expect(calls).toContain("state.json.tmp");
  });
});

describe("an unreadable record", () => {
  it("says where the folder is by its marker, what the setting points at, and moves nothing", async () => {
    const to = path.join(w.tmp, "New");
    makeInstalled(to);
    w.settings.updateSegment({ root: w.root });
    fs.writeFileSync(recFile(), `{"schema":1,"id":"mv_x","from":${JSON.stringify(w.root)},"to":${JSON.stringify(to)},"mode":"ren`);
    const msg = await recover();
    expect(msg).toContain(`The setting points at ${w.root}`);
    expect(msg).toContain(`The AI models folder is ${to}`);
    expect(msg).toMatch(/Nothing was moved or deleted/);
    expect(fs.existsSync(recFile())).toBe(true);
    expect(fs.existsSync(path.join(to, ".chroma-seg"))).toBe(true);
  });
});
