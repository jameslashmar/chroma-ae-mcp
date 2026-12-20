// recoverMove: a move cut short by a crash or a quit is undone (before the setting switched) or finished (after),
// from the record and what is on disk. The half-done folders are made by hand.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MOVE_MARKER, awaitRecovery, recoverMove, takeRecovered, type MoveRecord } from "../src/segment/move.js";
import { makeInstalled, snapshot, world, type World } from "./support/fake-move-world.js";

let w: World;
beforeEach(() => {
  w = world("recover");
});
afterEach(() => w.cleanup());

const recFile = () => path.join(w.dataDir, "seg-move.json");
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
const setting = () => (w.settings.refreshIfChanged(), w.settings.get().segment.root);

describe("recoverMove", () => {
  it("does nothing without a record", async () => {
    expect(await recover()).toBeNull();
  });

  it("leaves a record alone when another After Effects, alive, is moving", async () => {
    makeInstalled(w.root);
    writeRecord({ from: w.root, to: path.join(w.tmp, "T"), mode: "rename", phase: "renamed" });
    expect(await recover({ pidAlive: () => true })).toBeNull();
    expect(fs.existsSync(recFile())).toBe(true);
  });

  it("rename, phase renaming (nothing renamed yet): the record and the folders it made go", async () => {
    makeInstalled(w.root);
    const before = snapshot(w.root);
    writeRecord({ from: w.root, to: path.join(w.tmp, "A", "B", "models"), mode: "rename", phase: "renaming", created_parent: path.join(w.tmp, "A") });
    fs.mkdirSync(path.join(w.tmp, "A", "B"), { recursive: true });
    const msg = await recover();
    expect(msg).toMatch(/interrupted.*undone.*back in/);
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "A"))).toBe(false);
    expect(fs.existsSync(recFile())).toBe(false);
  });

  it("rename, phase renamed (folder at the target, junction dangling): renamed back, junction re-pointed", async () => {
    const to = path.join(w.tmp, "T", "models");
    makeInstalled(w.root);
    const before = snapshot(w.root);
    fs.mkdirSync(path.join(w.tmp, "T"));
    fs.renameSync(w.root, to);
    writeRecord({ from: w.root, to, mode: "rename", phase: "renamed", created_parent: path.join(w.tmp, "T") });
    await recover();
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "T"))).toBe(false);
  });

  it("rename, phase rebuilt and verified (the new venv is in, the old one is .old): the old venv is back, the setting untouched", async () => {
    const to = path.join(w.tmp, "T");
    makeInstalled(w.root);
    const before = snapshot(w.root);
    fs.renameSync(w.root, to);
    fs.renameSync(path.join(to, "venv"), path.join(to, "venv.old"));
    fs.mkdirSync(path.join(to, "venv"));
    fs.writeFileSync(path.join(to, "venv", "pyvenv.cfg"), "new");
    w.settings.updateSegment({ root: w.root });
    writeRecord({ from: w.root, to, mode: "rename", phase: "verified" });
    await recover();
    expect(snapshot(w.root)).toEqual(before);
    expect(setting()).toBe(w.root);
  });

  it("rename, phase switched: the .old environment is deleted, the setting stays, the record goes", async () => {
    const to = path.join(w.tmp, "T");
    makeInstalled(to);
    fs.mkdirSync(path.join(to, "venv.old"));
    w.settings.updateSegment({ root: to });
    writeRecord({ from: w.root, to, mode: "rename", phase: "switched" });
    expect(await recover()).toMatch(/interrupted at its last step.*finished/);
    expect(fs.existsSync(path.join(to, "venv.old"))).toBe(false);
    expect(setting()).toBe(to);
    expect(fs.existsSync(recFile())).toBe(false);
  });

  it("copy, phase copying: the partial copy with this move's marker is deleted, the old folder untouched", async () => {
    const to = path.join(w.tmp, "Other", "models");
    makeInstalled(w.root, { unknown: true });
    const before = snapshot(w.root);
    makeInstalled(to);
    fs.writeFileSync(path.join(to, MOVE_MARKER), JSON.stringify({ move_id: "mv_test", from: w.root }));
    writeRecord({ from: w.root, to, mode: "copy", phase: "copying", created_parent: path.join(w.tmp, "Other") });
    await recover();
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "Other"))).toBe(false);
    expect(fs.existsSync(recFile())).toBe(false);
  });

  it("copy: a folder with another move's marker (or none, and not empty) is never deleted", async () => {
    const to = path.join(w.tmp, "Other");
    makeInstalled(w.root);
    makeInstalled(to);
    fs.writeFileSync(path.join(to, MOVE_MARKER), JSON.stringify({ move_id: "someone_else" }));
    writeRecord({ from: w.root, to, mode: "copy", phase: "copying" });
    expect(await recover()).toMatch(/did not finish/);
    expect(fs.existsSync(path.join(to, "state.json"))).toBe(true);
    expect(fs.existsSync(recFile())).toBe(true);
  });

  it("copy, phase verified but the setting already names the copy: rolled forward, the old known entries deleted", async () => {
    const to = path.join(w.tmp, "Other");
    makeInstalled(w.root, { unknown: true });
    makeInstalled(to);
    fs.writeFileSync(path.join(to, MOVE_MARKER), JSON.stringify({ move_id: "mv_test" }));
    w.settings.updateSegment({ root: to });
    writeRecord({ from: w.root, to, mode: "copy", phase: "verified" });
    expect(await recover()).toMatch(/finished.*old copy/);
    expect(fs.readdirSync(w.root)).toEqual(["notes.txt"]);
    expect(fs.existsSync(path.join(to, MOVE_MARKER))).toBe(false);
    expect(setting()).toBe(to);
  });

  it("an unreadable record is reported and left alone; the message is shown once", async () => {
    fs.writeFileSync(recFile(), "{ not json");
    const msg = await recover();
    expect(msg).toMatch(/cannot be read/);
    expect(fs.existsSync(recFile())).toBe(true);
    await awaitRecovery();
    expect(takeRecovered()).toBe(msg);
    expect(takeRecovered()).toBeNull();
  });
});
