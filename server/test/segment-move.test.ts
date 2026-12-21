// Moving the AI models folder (segment/move.ts): rename on one volume, copy on another, every way it can fail or be
// cancelled, with real temp folders and a fake Python environment. No uv, no Python, no network.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beginRootUse, movingFolder } from "../src/segment/activity.js";
import { cancelMove, lastMove, nodeMoveFs, runningMove, startMove, type MoveOptions, type StartResult } from "../src/segment/move.js";
import { fakeEnv, makeCk, makeInstalled, moveOptions, relative, sleepMs, snapshot, world, type World } from "./support/fake-move-world.js";

let w: World;
beforeEach(() => {
  w = world("move");
});
afterEach(() => w.cleanup());

const record = (): string => path.join(w.dataDir, "seg-move.json");
const rootSetting = (): string | null => {
  w.settings.refreshIfChanged();
  return w.settings.get().segment.root;
};
const copyMode = { sameVolume: async () => false };

/** Starts a move to `target` and waits for it to end. */
async function run(o: MoveOptions, target: string, setting: string | null = target) {
  const r = await startMove(o, { target, setting });
  if (!r.ok) return { start: r, end: null };
  return { start: r, end: await r.promise };
}

const ok = (r: StartResult) => {
  expect(r.ok).toBe(true);
  return r as Extract<StartResult, { ok: true }>;
};

describe("a move on the same volume (rename)", () => {
  it("renames the folder, re-points the junction, rebuilds the environment, switches the setting and cleans up", async () => {
    makeInstalled(w.root, { unknown: true });
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const target = path.join(w.tmp, "Elsewhere", "models");
    const calls: string[] = [];
    const { start, end } = await run(moveOptions(w, fakeEnv({ calls })), target);
    ok(start);
    expect(end).toMatchObject({ state: "done", mode: "rename", error: null });
    expect(fs.existsSync(w.root)).toBe(false);
    // everything came along, including the person's own file
    const after = snapshot(target);
    expect(fs.readFileSync(path.join(target, "notes.txt"), "utf8")).toBe("the person's own file");
    const key = path.join("cache", "archive", "a.bin");
    expect(relative(after, target)[key]).toBe(relative(before, w.root)[key]);
    // the junction names the new place now
    const link = fs.readlinkSync(path.join(target, "py", "cpython-3.12"));
    expect(path.resolve(link).toLowerCase()).toBe(path.join(target, "py", "cpython-3.12.16").toLowerCase());
    expect(fs.existsSync(path.join(target, "py", "cpython-3.12", "python.exe"))).toBe(true);
    // the environment was rebuilt and swapped in, the old one deleted
    expect(fs.readFileSync(path.join(target, "venv", "pyvenv.cfg"), "utf8")).toContain("rebuilt = yes");
    expect(fs.existsSync(path.join(target, "venv.old"))).toBe(false);
    expect(fs.existsSync(path.join(target, "venv.move"))).toBe(false);
    // hard links survive a rename
    expect(fs.lstatSync(path.join(target, "cache", "archive", "a.bin")).nlink).toBe(2);
    // state.json's paths follow the folder
    const state = JSON.parse(fs.readFileSync(path.join(target, "state.json"), "utf8"));
    expect(state.paths.cache).toBe(path.join(target, "cache"));
    expect(rootSetting()).toBe(target);
    expect(fs.existsSync(record())).toBe(false);
    expect(movingFolder()).toBeNull();
    expect(runningMove()).toBeNull();
    expect(lastMove()).toMatchObject({ state: "done" });
    expect(calls).toEqual(["prepare", `rebuild ${target}`, `verify ${target} copied=false`]);
  });

  it("moving back to the default folder makes the setting null", async () => {
    const away = path.join(w.tmp, "Away");
    makeInstalled(away);
    w.settings.updateSegment({ root: away });
    const { end } = await run(moveOptions(w, fakeEnv()), w.root, null);
    expect(end).toMatchObject({ state: "done" });
    expect(rootSetting()).toBeNull();
    expect(fs.existsSync(path.join(w.root, ".chroma-seg"))).toBe(true);
  });

  it("an empty target folder is used (and restored when the move is undone)", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const target = path.join(w.tmp, "Empty");
    fs.mkdirSync(target);
    const before = snapshot(w.root);
    const done = await run(moveOptions(w, fakeEnv()), target);
    expect(done.end).toMatchObject({ state: "done" });
    expect(fs.existsSync(path.join(target, ".chroma-seg"))).toBe(true);
    // and now an undone one
    const back = path.join(w.tmp, "Empty2");
    fs.mkdirSync(back);
    w.settings.updateSegment({ root: target });
    const undone = await run(moveOptions(w, fakeEnv({ failVerify: true })), back);
    expect(undone.end).toMatchObject({ state: "failed" });
    expect(fs.readdirSync(back)).toEqual([]);
    expect(fs.existsSync(path.join(target, ".chroma-seg"))).toBe(true);
    expect(rootSetting()).toBe(target);
    void before;
  });

  it("a failing verify rolls everything back: folder, junction, environment, setting", async () => {
    makeInstalled(w.root, { unknown: true });
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const target = path.join(w.tmp, "Elsewhere", "models");
    const { end } = await run(moveOptions(w, fakeEnv({ failVerify: true })), target);
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/Fake runtime does not work in the new place: the helper did not answer.*Nothing was moved/) });
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "Elsewhere"))).toBe(false);
    expect(rootSetting()).toBe(w.root);
    expect(fs.existsSync(record())).toBe(false);
    expect(movingFolder()).toBeNull();
  });

  it("a failing rebuild rolls back too, and leaves no .move folder", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const { end } = await run(moveOptions(w, fakeEnv({ failRebuild: true })), path.join(w.tmp, "X"));
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/could not be rebuilt.*uv pip install exited with 2.*Nothing was moved/) });
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "X"))).toBe(false);
  });

  it("a cancel after the rename and the rebuild undoes it all", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const target = path.join(w.tmp, "Elsewhere", "models");
    const env = fakeEnv({ onRebuild: () => void cancelMove() });
    const { end } = await run(moveOptions(w, env), target);
    expect(end).toMatchObject({ state: "cancelled" });
    expect(end?.message).toMatch(/nothing was moved/);
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "Elsewhere"))).toBe(false);
    expect(rootSetting()).toBe(w.root);
    expect(fs.existsSync(record())).toBe(false);
  });

  it("when the folder cannot be renamed because a file is open, nothing moves and it says so", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const o = moveOptions(w, fakeEnv(), {
      fs: {
        rename: async (a, b) => {
          if (a === w.root) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          return fs.promises.rename(a, b);
        },
      },
    });
    const { end } = await run(o, path.join(w.tmp, "Elsewhere"));
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/A file in the folder is open \(another After Effects, or a virus scanner\): close it and try again\. Nothing was moved\./) });
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "Elsewhere"))).toBe(false);
  });

  it("a same-drive target whose parent is the drive's top folder (mkdir of it fails with EPERM, as Windows does for D:\\) still moves", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const mkdirs: string[] = [];
    const o = moveOptions(w, fakeEnv(), {
      fs: {
        mkdir: async (p) => {
          mkdirs.push(p);
          // Windows: a recursive mkdir of D:\ throws EPERM although it is there (PRISM, 2026-12-21).
          if (path.resolve(p) === path.resolve(w.tmp)) throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${p}'`), { code: "EPERM" });
          await fs.promises.mkdir(p, { recursive: true });
        },
      },
    });
    const target = path.join(w.tmp, "AI models 2");
    fs.mkdirSync(target);
    const { end } = await run(o, target);
    expect(end).toMatchObject({ state: "done", mode: "rename" });
    expect(mkdirs.map((p) => path.resolve(p))).not.toContain(path.resolve(w.tmp));
    expect(rootSetting()).toBe(target);
  });

  it("falls back to a copy when the rename crosses volumes (EXDEV)", async () => {
    makeInstalled(w.root, { unknown: true });
    w.settings.updateSegment({ root: w.root });
    const target = path.join(w.tmp, "Other", "models");
    const o = moveOptions(w, fakeEnv(), {
      fs: {
        rename: async (a, b) => {
          if (a === w.root) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          return fs.promises.rename(a, b);
        },
      },
    });
    const { end } = await run(o, target);
    expect(end).toMatchObject({ state: "done", mode: "copy" });
    expect(end?.notes.join(" ")).toMatch(/different volumes/);
    expect(fs.existsSync(path.join(target, "py", "cpython-3.12.16", "python.exe"))).toBe(true);
    expect(rootSetting()).toBe(target);
  });
});

describe("a move to another volume (copy)", () => {
  it("copies the known entries, rebuilds the environment instead of copying it, keeps hard links, re-points links, then deletes the old folder's known entries and keeps the person's own file", async () => {
    makeInstalled(w.root, { unknown: true });
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const target = path.join(w.tmp, "Other", "models");
    const calls: string[] = [];
    const { end } = await run(moveOptions(w, fakeEnv({ calls }), copyMode), target);
    expect(end).toMatchObject({ state: "done", mode: "copy", error: null });
    expect(end!.bytes_total).toBeGreaterThan(400_000);
    expect(end!.bytes_done).toBe(end!.bytes_total);
    const after = snapshot(target);
    const b = relative(before, w.root);
    const a = relative(after, target);
    for (const k of ["py", "uv", "hf", "jobs", "logs", "cache"]) {
      const keys = Object.keys(b).filter((x) => x === k || x.startsWith(k + path.sep));
      expect(keys.length).toBeGreaterThan(0);
      for (const x of keys) expect(a[x], x).toEqual(b[x]);
    }
    expect(a["state.json"]).toBeDefined();
    // the venv was rebuilt, not copied; scratch was not copied
    expect(fs.readFileSync(path.join(target, "venv", "Lib", "site.txt"), "utf8")).toBe("new venv file");
    expect(fs.readdirSync(path.join(target, "tmp"))).toEqual([]);
    // the hard-linked pair is still one file
    const x = fs.lstatSync(path.join(target, "cache", "archive", "a.bin"));
    const y = fs.lstatSync(path.join(target, "cache", "archive", "a-linked.bin"));
    expect(x.nlink).toBe(2);
    expect(x.ino).toBe(y.ino);
    // the junction follows the copy
    expect(path.resolve(fs.readlinkSync(path.join(target, "py", "cpython-3.12"))).toLowerCase()).toBe(path.join(target, "py", "cpython-3.12.16").toLowerCase());
    expect(fs.existsSync(path.join(target, ".chroma-seg-move"))).toBe(false);
    expect(fs.existsSync(path.join(target, ".chroma-seg"))).toBe(true);
    // the old folder: only the person's file is left, and the move says so
    expect(fs.readdirSync(w.root)).toEqual(["notes.txt"]);
    expect(end!.notes.join(" ")).toMatch(/notes\.txt/);
    expect(rootSetting()).toBe(target);
    expect(fs.existsSync(record())).toBe(false);
    expect(calls).toEqual(["prepare", `rebuild ${target}`, `verify ${target} copied=true`]);
  });

  it("deletes the old folder itself when nothing of the person's was in it", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const { end } = await run(moveOptions(w, fakeEnv(), copyMode), path.join(w.tmp, "Other"));
    expect(end).toMatchObject({ state: "done" });
    expect(fs.existsSync(w.root)).toBe(false);
  });

  it("cancelled in the middle of the copy: the old folder is byte-identical, the setting unchanged, the partial copy gone", async () => {
    makeInstalled(w.root, { unknown: true });
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const target = path.join(w.tmp, "Other", "models");
    let n = 0;
    const o = moveOptions(w, fakeEnv(), {
      ...copyMode,
      chunkBytes: 4096,
      copyConcurrency: 1,
      fs: {
        copyFile: async (from, to, opts) => {
          if (++n === 4) cancelMove();
          return nodeMoveFs.copyFile(from, to, opts);
        },
      },
    });
    const { end } = await run(o, target);
    expect(end).toMatchObject({ state: "cancelled" });
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "Other"))).toBe(false);
    expect(rootSetting()).toBe(w.root);
    expect(fs.existsSync(record())).toBe(false);
    expect(movingFolder()).toBeNull();
  });

  it("a failing verify deletes the copy and leaves the old folder alone", async () => {
    makeInstalled(w.root, { unknown: true });
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const target = path.join(w.tmp, "Other");
    fs.mkdirSync(target);
    const { end } = await run(moveOptions(w, fakeEnv({ failVerify: true }), copyMode), target);
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/does not work in the new place/) });
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(rootSetting()).toBe(w.root);
  });

  it("a copied file of the wrong size fails the move and deletes the copy", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const o = moveOptions(w, fakeEnv(), {
      ...copyMode,
      fs: {
        copyFile: async (from, to, opts) => {
          await nodeMoveFs.copyFile(from, to, opts);
          if (path.basename(to) === "model.bin") fs.truncateSync(to, opts.size - 1);
        },
      },
    });
    const { end } = await run(o, path.join(w.tmp, "Other"));
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/model\.bin is \d+ bytes after the copy and was \d+\. Nothing was moved/) });
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(path.join(w.tmp, "Other"))).toBe(false);
  });

  it("refuses for free space, saying how much is needed on which drive and how much is free, and writes nothing", async () => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
    const before = snapshot(w.root);
    const target = path.join(w.tmp, "Other");
    const { end } = await run(moveOptions(w, fakeEnv(), { ...copyMode, freeBytes: async () => 2_000_000 }), target);
    expect(end).toMatchObject({ state: "failed", error: expect.stringMatching(/needs \d+\.\d GB free on [A-Za-z/:\\]+.*0\.0 GB is free.*Nothing was moved/) });
    expect(snapshot(w.root)).toEqual(before);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(record())).toBe(false);
  });
});

describe("what stops a move before it starts (nothing changes)", () => {
  const untouched = (before: Record<string, string>) => {
    // .in-use is the cross-process record of what uses the folder (activity.ts), not part of the folder's contents.
    const now = Object.fromEntries(Object.entries(snapshot(w.root)).filter(([k]) => !k.startsWith(".in-use")));
    expect(now).toEqual(before);
    expect(rootSetting()).toBe(w.root);
    expect(movingFolder()).toBeNull();
    expect(fs.existsSync(record())).toBe(false);
  };
  const target = () => path.join(w.tmp, "Elsewhere");

  beforeEach(() => {
    makeInstalled(w.root);
    w.settings.updateSegment({ root: w.root });
  });

  it("an ae_segment or ae_key job holds the folder", async () => {
    const before = snapshot(w.root);
    const done = beginRootUse(w.root, "ae_key job key_1");
    const r = await startMove(moveOptions(w, fakeEnv()), { target: target(), setting: target() });
    expect(r).toMatchObject({ ok: false, kind: "folder_in_use", message: expect.stringMatching(/ae_key job key_1.*Nothing was moved/) });
    done();
    untouched(before);
  });

  it("a busy helper refuses; an idle one is stopped first", async () => {
    const before = snapshot(w.root);
    const busy = { root: w.root, busy: true, stop: async () => undefined };
    expect(await startMove(moveOptions(w, fakeEnv(), { workers: () => [busy] }), { target: target(), setting: target() })).toMatchObject({ ok: false, kind: "segment_running" });
    untouched(before);
    let stopped = 0;
    const idle = { root: w.root, busy: false, stop: async () => void stopped++ };
    const r = ok(await startMove(moveOptions(w, fakeEnv(), { workers: () => [idle] }), { target: target(), setting: target() }));
    await r.promise;
    expect(stopped).toBe(1);
  });

  it("a fleet instance cannot move the folder", async () => {
    const before = snapshot(w.root);
    process.env.CHROMA_AE_MCP_INSTANCE = "4711";
    process.env.CHROMA_AE_MCP_PORT = "4711";
    try {
      expect(await startMove(moveOptions(w, fakeEnv()), { target: target(), setting: target() })).toMatchObject({ ok: false, kind: "fleet_instance" });
    } finally {
      delete process.env.CHROMA_AE_MCP_INSTANCE;
      delete process.env.CHROMA_AE_MCP_PORT;
    }
    untouched(before);
  });

  it("a folder that was not made by the installer, or holds nothing, is not moved", async () => {
    fs.rmSync(path.join(w.root, ".chroma-seg"));
    expect(await startMove(moveOptions(w, fakeEnv()), { target: target(), setting: target() })).toMatchObject({ ok: false, kind: "root_not_ours" });
    fs.writeFileSync(path.join(w.root, ".chroma-seg"), "x");
    for (const n of ["uv", "py", "cache", "hf", "venv", "state.json"]) fs.rmSync(path.join(w.root, n), { recursive: true, force: true });
    expect(await startMove(moveOptions(w, fakeEnv()), { target: target(), setting: target() })).toMatchObject({ ok: false, kind: "nothing_installed", message: expect.stringMatching(/Change instead/) });
    expect(movingFolder()).toBeNull();
  });

  it("an environment that cannot be rebuilt offline stops it before anything moves", async () => {
    const before = snapshot(w.root);
    const refuse = { code: "env_not_rebuildable", message: "The uv cache is empty. Nothing was moved." };
    expect(await startMove(moveOptions(w, fakeEnv({ refuse })), { target: target(), setting: target() })).toMatchObject({ ok: false, kind: "env_not_rebuildable", message: "The uv cache is empty. Nothing was moved." });
    untouched(before);
  });

  it("CorridorKey installed with no environment to rebuild it is refused rather than copied with its old paths", async () => {
    makeCk(w.root);
    const r = await startMove(moveOptions(w, fakeEnv()), { target: target(), setting: target() });
    expect(r).toMatchObject({ ok: false, kind: "env_not_rebuildable", message: expect.stringMatching(/CorridorKey/) });
  });

  it("a second move while one runs, and a target inside the current folder, are refused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    const first = ok(await startMove(moveOptions(w, fakeEnv(), { hook: async (p) => (p === "renaming" ? (reached(), gate) : undefined) }), { target: target(), setting: target() }));
    await at;
    expect(runningMove()).toMatchObject({ state: "running", from: w.root, to: target() });
    expect(await startMove(moveOptions(w, fakeEnv()), { target: path.join(w.tmp, "Third"), setting: null })).toMatchObject({ ok: false, kind: "move_running" });
    release();
    expect(await first.promise).toMatchObject({ state: "done" });
    w.settings.updateSegment({ root: target() });
    expect(await startMove(moveOptions(w, fakeEnv()), { target: path.join(target(), "inner"), setting: null })).toMatchObject({ ok: false, kind: "target_invalid" });
  });

  it("a .old folder an earlier move left is not deleted, and holds the move up", async () => {
    fs.mkdirSync(path.join(w.root, "venv.old"));
    const r = await startMove(moveOptions(w, fakeEnv()), { target: target(), setting: target() });
    expect(r).toMatchObject({ ok: false, kind: "leftover_folder" });
    expect(fs.existsSync(path.join(w.root, "venv.old"))).toBe(true);
  });

  it("an ae_segment or install refused while the move runs: moveRefusal names it; a cancel after the switch is too late", async () => {
    const { moveRefusal } = await import("../src/segment/activity.js");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    const first = ok(await startMove(moveOptions(w, fakeEnv(), { hook: async (p) => (p === "switched" ? (reached(), gate) : undefined) }), { target: target(), setting: target() }));
    expect(moveRefusal(w.root)).toMatch(/being moved from .* to /);
    await at;
    expect(cancelMove()).toMatchObject({ cancelled: false, message: expect.stringMatching(/too late|past the point/) });
    release();
    expect(await first.promise).toMatchObject({ state: "done" });
    expect(moveRefusal(w.root)).toBeNull();
    await sleepMs(0);
  });
});
