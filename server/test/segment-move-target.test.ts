// The target rules shared by Change and Move (move.ts resolveTarget).
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SAM_SUBFOLDER, resolveTarget } from "../src/segment/move.js";
import { LOCKS } from "../src/segment/manifest.js";
import { makeInstalled, world, type World } from "./support/fake-move-world.js";

let w: World;
let home: string;
let current: string;
beforeEach(() => {
  w = world("target");
  home = path.join(w.tmp, "home");
  fs.mkdirSync(home);
  current = path.join(w.tmp, "cur");
  makeInstalled(current);
});
afterEach(() => w.cleanup());

const r = (folder: string, mode: "change" | "move" = "move", extra = {}) => resolveTarget({ folder, mode, currentRoot: current, dataDir: w.dataDir, deps: { homedir: () => home }, ...extra });

describe("resolveTarget", () => {
  it("uses a missing or empty folder as it is", async () => {
    const missing = path.join(w.tmp, "new", "deep");
    expect(await r(missing)).toMatchObject({ ok: true, target: missing, setting: missing });
    const empty = path.join(w.tmp, "empty");
    fs.mkdirSync(empty);
    expect(await r(empty)).toMatchObject({ ok: true, target: empty });
  });

  it("puts a non-empty folder's models in chroma-ae-mcp-seg inside it, which must be missing or empty", async () => {
    const mine = path.join(w.tmp, "Models");
    fs.mkdirSync(mine);
    fs.writeFileSync(path.join(mine, "x.txt"), "x");
    expect(await r(mine)).toMatchObject({ ok: true, target: path.join(mine, SAM_SUBFOLDER) });
    fs.mkdirSync(path.join(mine, SAM_SUBFOLDER));
    fs.writeFileSync(path.join(mine, SAM_SUBFOLDER, "y"), "y");
    expect(await r(mine)).toMatchObject({ ok: false, kind: "target_not_empty", message: expect.stringMatching(/Nothing was moved/) });
  });

  it("a folder with .chroma-seg: Change adopts it, Move refuses", async () => {
    const held = path.join(w.tmp, "held");
    makeInstalled(held);
    expect(await r(held, "change")).toMatchObject({ ok: true, target: held, adopt: true });
    expect(await r(held, "move")).toMatchObject({ ok: false, kind: "target_has_models", message: expect.stringMatching(/already holds an AI models folder/) });
  });

  it("refuses the current folder, a folder inside it, and one that holds it", async () => {
    expect(await r(current)).toMatchObject({ ok: false, kind: expect.stringMatching(/target_has_models|target_is_current/) });
    expect(await r(path.join(current, "sub"))).toMatchObject({ ok: false, kind: "target_inside_current" });
    // a parent with other files in it would become parent/chroma-ae-mcp-seg: fine; the current folder's own parent, empty-looking, holds it
    expect(await r(w.tmp)).toMatchObject({ ok: true, target: path.join(w.tmp, SAM_SUBFOLDER) });
  });

  it("a drive's top folder and the home folder get a subfolder, never themselves; a relative path is refused", async () => {
    const drive = path.parse(w.tmp).root;
    expect(await r(drive)).toMatchObject({ ok: true, target: path.join(drive, SAM_SUBFOLDER) });
    expect(await r(home)).toMatchObject({ ok: true, target: path.join(home, SAM_SUBFOLDER) });
    expect(await r("relative/x")).toMatchObject({ ok: false, kind: "invalid_request" });
  });

  it("the default folder becomes the setting null", async () => {
    expect(await r(path.join(w.dataDir, "seg"))).toMatchObject({ ok: true, setting: null });
  });

  it("exact: the default folder is used itself, even when it is not empty (and then a Move refuses it)", async () => {
    fs.mkdirSync(path.join(w.dataDir, "seg"));
    fs.writeFileSync(path.join(w.dataDir, "seg", "f"), "f");
    expect(await r(path.join(w.dataDir, "seg"), "move", { exact: true })).toMatchObject({ ok: false, kind: "target_not_empty" });
    expect(await r(path.join(w.dataDir, "seg"), "change", { exact: true })).toMatchObject({ ok: true, setting: null });
  });

  it("on macOS and Windows a folder's case does not hide that the target is inside, or holds, the current one", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      const cur = platform === "win32" ? "C:\\Models\\Seg" : "/Volumes/Data/Models/Seg";
      const up = (x: string) => x.toUpperCase();
      const sep = platform === "win32" ? "\\" : "/";
      const base = { mode: "move" as const, dataDir: w.dataDir, exact: true, currentRoot: cur, deps: { homedir: () => home, platform } };
      expect(await resolveTarget({ ...base, folder: up(cur) + sep + "inner" })).toMatchObject({ ok: false, kind: "target_inside_current" });
      expect(await resolveTarget({ ...base, folder: up(cur) })).toMatchObject({ ok: false, kind: "target_is_current" });
      expect(await resolveTarget({ ...base, folder: up(cur.slice(0, cur.lastIndexOf(sep))) })).toMatchObject({ ok: false, kind: "target_contains_current" });
    }
  });

  it.skipIf(process.platform !== "win32")("on Windows CorridorKey's deeper venv can be the one that does not fit", async () => {
    fs.mkdirSync(path.join(current, "ck"));
    // Deep enough for ck\venv\Lib\site-packages + 119 and not for SAM's venv\Lib\site-packages alone.
    const deep = path.join(w.tmp, "d".repeat(100));
    const deps = { homedir: () => home, spawn: (() => { throw new Error("no reg"); }) as never };
    const sam = await r(deep, "move", { lock: LOCKS["win-cu128"], deps });
    const both = await r(deep + "dddd", "move", { lock: LOCKS["win-cu128"], deps });
    const ckOnly = await r(deep + "dddd", "move", { lock: null, deps });
    expect(ckOnly).toMatchObject({ ok: false, kind: "long_paths", message: expect.stringMatching(/CorridorKey's deepest file/) });
    expect(both).toMatchObject({ ok: false, kind: "long_paths" });
    void sam;
  });

  it.skipIf(process.platform !== "win32")("on Windows a place too deep for torch is refused unless long paths are on", async () => {
    const deep = path.join(w.tmp, "d".repeat(120));
    const res = await r(deep, "move", { lock: LOCKS["win-cu128"], deps: { homedir: () => home, spawn: (() => { throw new Error("no reg"); }) as never } });
    expect(res).toMatchObject({ ok: false, kind: "long_paths", message: expect.stringMatching(/Nothing was moved/) });
  });
});
