// The folder line under the AI models (seg-folder-panel.ts): answer shape, Change, Move, Use the default, Cancel,
// what blocks a move, and the recovery message.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beginRootUse } from "../src/segment/activity.js";
import { recoverMove } from "../src/segment/move.js";
import { createSegFolderPanel, type SegFolderAnswer, type SegFolderView } from "../src/segment/seg-folder-panel.js";
import { fakeEnv, makeInstalled, sleepMs, world, type World } from "./support/fake-move-world.js";

let w: World;
beforeEach(() => {
  w = world("segfolder");
});
afterEach(() => w.cleanup());

const view = (a: SegFolderAnswer): SegFolderView => {
  expect(a).toMatchObject({ ok: true });
  return a as SegFolderView;
};
function panel(o: { hook?: (p: string) => void | Promise<void>; copy?: boolean; env?: ReturnType<typeof fakeEnv> } = {}) {
  return createSegFolderPanel({
    settings: w.settings,
    dataDir: w.dataDir,
    envs: [o.env ?? fakeEnv()],
    moveDeps: { renameRetries: { tries: 2, delayMs: 5 }, freeBytes: async () => 500e9, ...(o.copy ? { sameVolume: async () => false } : {}), ...(o.hook ? { hook: o.hook } : {}) },
  });
}
async function ended(p: ReturnType<typeof panel>): Promise<SegFolderView> {
  const until = Date.now() + 20_000;
  let v = view(await p.status());
  while (v.move?.state === "running" && Date.now() < until) {
    await sleepMs(10);
    v = view(await p.status());
  }
  return v;
}

describe("the folder line", () => {
  it("nothing installed: the default folder, Change offered, Move not", async () => {
    const v = view(await panel().status());
    expect(v).toEqual({
      ok: true, folder: w.root, folder_default: true, default_folder: w.root,
      installed: { sam: false, corridorkey: false, any: false }, can_change: true, can_move: false, blocked: null, move: null, recovered: null, hf_home_outside: null,
    });
  });

  it("Change sets the folder (a non-empty one gets a subfolder) and Use the default clears it", async () => {
    const p = panel();
    const mine = path.join(w.tmp, "Models");
    fs.mkdirSync(mine);
    fs.writeFileSync(path.join(mine, "x"), "x");
    expect(view(await p.change({ folder: mine })).folder).toBe(path.join(mine, "chroma-ae-mcp-seg"));
    expect(view(await p.useDefault())).toMatchObject({ folder: w.root, folder_default: true });
    expect(await p.change({ folder: "rel" })).toMatchObject({ ok: false, error: { kind: "invalid_request" } });
    w.settings.refreshIfChanged();
    expect(w.settings.get().segment.root).toBeNull();
  });

  it("installed: Move offered, Change refused with a pointer to Move", async () => {
    makeInstalled(w.root, { ck: true });
    const p = panel();
    const v = view(await p.status());
    expect(v).toMatchObject({ installed: { sam: true, corridorkey: true, any: true }, can_change: false, can_move: true, blocked: null });
    expect(await p.change({ folder: path.join(w.tmp, "X") })).toMatchObject({ ok: false, error: { kind: "installed_here", message: expect.stringMatching(/Use Move/) } });
  });

  it("Move runs, shows its progress and the new folder, and Use the default moves it back", async () => {
    makeInstalled(w.root);
    const p = panel();
    const target = path.join(w.tmp, "Fast", "models");
    const first = view(await p.move({ folder: target }));
    expect(first.move).toMatchObject({ from: w.root, to: target });
    const v = await ended(p);
    expect(v).toMatchObject({ folder: target, folder_default: false, can_move: true, installed: { sam: true }, move: { state: "done", mode: "rename", from: w.root, to: target, error: null } });
    const back = view(await p.useDefault());
    expect(back.move).toMatchObject({ to: w.root });
    expect(await ended(p)).toMatchObject({ folder: w.root, folder_default: true, move: { state: "done" } });
    expect(fs.existsSync(path.join(w.root, ".chroma-seg"))).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("a copy shows bytes copied and total while it runs, and Cancel stops it with everything as before", async () => {
    makeInstalled(w.root);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let at!: () => void;
    const reached = new Promise<void>((r) => (at = r));
    const p = panel({ copy: true, hook: async (pt) => (pt === "files-copied" ? (at(), gate) : undefined) });
    const target = path.join(w.tmp, "Other");
    await p.move({ folder: target });
    await reached;
    const mid = view(await p.status());
    expect(mid).toMatchObject({ can_move: false, can_change: false, blocked: null, move: { state: "running", phase: "copying", mode: "copy" } });
    expect(mid.move!.bytes_total).toBeGreaterThan(0);
    expect(mid.move!.bytes_done).toBeGreaterThan(400_000);
    expect(mid.move!.bytes_done).toBeLessThanOrEqual(mid.move!.bytes_total);
    await p.cancel();
    release();
    const v = await ended(p);
    expect(v).toMatchObject({ folder: w.root, move: { state: "cancelled" } });
    expect(fs.existsSync(target)).toBe(false);
  });

  it("says why a move cannot start: a job holds the folder, a fleet instance", async () => {
    makeInstalled(w.root);
    const p = panel();
    const done = beginRootUse(w.root, "ae_key job key_9");
    expect(view(await p.status()).blocked).toMatchObject({ code: "folder_in_use" });
    expect(await p.move({ folder: path.join(w.tmp, "X") })).toMatchObject({ ok: false, error: { kind: "folder_in_use" } });
    done();
    process.env.CHROMA_AE_MCP_INSTANCE = "4712";
    process.env.CHROMA_AE_MCP_PORT = "4712";
    try {
      expect(view(await p.status())).toMatchObject({ can_move: false, can_change: false });
      expect(await p.move({ folder: path.join(w.tmp, "X") })).toMatchObject({ ok: false, error: { kind: "fleet_instance" } });
    } finally {
      delete process.env.CHROMA_AE_MCP_INSTANCE;
      delete process.env.CHROMA_AE_MCP_PORT;
    }
    expect(view(await p.status()).blocked).toBeNull();
  });

  it("an unreadable record: the blocked line says where the AI models folder is and what the setting points at", async () => {
    makeInstalled(w.root);
    fs.writeFileSync(path.join(w.dataDir, "seg-move.json"), "{ half a record");
    const b = view(await panel().status()).blocked;
    expect(b).toMatchObject({ code: "move_record_unreadable", message: expect.stringContaining(`The setting points at ${w.root}`) });
    expect(b?.message).toContain(`The AI models folder is ${w.root}`);
    expect(b?.message).toMatch(/Nothing was moved or deleted/);
  });

  it("refuses a move with nothing installed, and a target that is the current folder", async () => {
    const p = panel();
    expect(await p.move({ folder: path.join(w.tmp, "X") })).toMatchObject({ ok: false, error: { kind: "nothing_installed" } });
    makeInstalled(w.root);
    expect(await p.move({ folder: w.root })).toMatchObject({ ok: false });
    expect(await p.move({ folder: 5 })).toMatchObject({ ok: false, error: { kind: "invalid_request" } });
  });

  it("shows what an interrupted move did, once", async () => {
    makeInstalled(w.root);
    fs.writeFileSync(
      path.join(w.dataDir, "seg-move.json"),
      JSON.stringify({ schema: 1, id: "m", pid: 999999, from: w.root, to: path.join(w.tmp, "T"), mode: "rename", phase: "renaming", created_target: true, created_parent: null, target_existed: false, setting_before: null, started_at: new Date().toISOString(), updated_at: new Date().toISOString(), envs: [] })
    );
    void recoverMove({ dataDir: w.dataDir, settings: w.settings, deps: { pidAlive: () => false } });
    const p = panel();
    expect(view(await p.status()).recovered).toMatch(/was interrupted.*undone/);
    expect(view(await p.status()).recovered).toBeNull();
  });

  it("an install of the SAM panel refuses while the folder moves", async () => {
    const { createSam2Panel } = await import("../src/segment/sam2-panel.js");
    makeInstalled(w.root);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let at!: () => void;
    const reached = new Promise<void>((r) => (at = r));
    const p = panel({ hook: async (pt) => (pt === "renaming" ? (at(), gate) : undefined) });
    await p.move({ folder: path.join(w.tmp, "T") });
    await reached;
    const sam2 = createSam2Panel({ settings: w.settings, dataDir: w.dataDir, helper: null });
    expect(await sam2.install()).toMatchObject({ ok: false, error: { kind: "folder_moving", message: expect.stringMatching(/Nothing was installed/) } });
    expect(await sam2.remove()).toMatchObject({ ok: false, error: { kind: "folder_moving" } });
    release();
    await ended(p);
  });
});
