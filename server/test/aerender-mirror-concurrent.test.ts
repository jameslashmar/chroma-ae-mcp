/**
 * teardownAerenderMirror next to another remover: the service takes the mirror down at the moment the fleet does (a crash
 * where the service outlives After Effects for some seconds). Each tolerates the other: an entry that is already gone is
 * not a problem. The other remover is run from inside the first one's folder listing, with a wrapped fs.
 */
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const hook = vi.hoisted(() => ({ onReaddir: null as null | ((dir: string) => void) }));

vi.mock("node:fs", async (orig) => {
  const actual = (await orig()) as typeof import("node:fs");
  const wrapped = {
    ...actual,
    readdirSync: ((dir: unknown, ...rest: unknown[]) => {
      const out = (actual.readdirSync as (...a: unknown[]) => unknown)(dir, ...rest);
      const h = hook.onReaddir;
      if (h) {
        hook.onReaddir = null; // once: the first listing is the mirror's top
        h(String(dir));
      }
      return out;
    }) as typeof actual.readdirSync,
  };
  return { ...wrapped, default: wrapped };
});

import * as fs from "node:fs";

// The test setup has already loaded aerender-env with the real fs: load it again so it sees the wrapped one.
let teardownAerenderMirror: typeof import("../src/aerender-env.js").teardownAerenderMirror;
const MIRROR_DIR_NAME = "aerender-mirror";
beforeAll(async () => {
  vi.resetModules();
  ({ teardownAerenderMirror } = await import("../src/aerender-env.js"));
});

const roots: string[] = [];
afterEach(() => {
  hook.onReaddir = null;
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function mirrorWithFiles() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-conc-")));
  roots.push(dir);
  const root = path.join(dir, MIRROR_DIR_NAME);
  fs.mkdirSync(path.join(root, "common-1", "Adobe", "CEP", "extensions"), { recursive: true });
  fs.mkdirSync(path.join(root, "profile", "AppData"), { recursive: true });
  return { dir, root };
}

describe("teardownAerenderMirror while another remover works on the same mirror", () => {
  it("is not troubled by entries the other one removed after it listed them", () => {
    const { dir, root } = mirrorWithFiles();
    let ran = false;
    hook.onReaddir = () => {
      // The other remover finishes the whole job between this one's listing and its removals.
      ran = true;
      expect(teardownAerenderMirror(dir).left).toEqual([]);
    };
    const res = teardownAerenderMirror(dir);
    expect(ran).toBe(true);
    expect(res.left).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("removes the rest when the other one only got part of the way", () => {
    const { dir, root } = mirrorWithFiles();
    let ran = false;
    hook.onReaddir = () => {
      ran = true;
      fs.rmdirSync(path.join(root, "profile", "AppData"));
      fs.rmdirSync(path.join(root, "profile"));
    };
    const res = teardownAerenderMirror(dir);
    expect(ran).toBe(true);
    expect(res.left).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
  });
});
