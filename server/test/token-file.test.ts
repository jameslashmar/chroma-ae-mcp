/**
 * The shared token file (common.js initPrivateStorage). Review of #49: two services starting together could each end
 * with their own token. An exclusive create ("wx") is visible before its write, so a service that found the file
 * empty overwrote it, and the service whose token was not in the file answered 401 for the rest of its life. The token
 * is now written to a file of its own and hard-linked into place, so the token file never exists empty.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const common = require(path.join(repoRoot, "panel", "client", "common.js")) as Record<string, any>;
const cjsFs = require("fs") as typeof fs;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function storage() {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-token-"));
  dirs.push(s);
  const p = common.getPaths(s, {});
  return { p, tokenPath: p.tokenPath as string, stateDir: s };
}

const leftovers = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith("token.new-"));

describe("initPrivateStorage: the token file", () => {
  it("creates a valid token and leaves no file of its own behind", () => {
    const { p, tokenPath, stateDir } = storage();
    const r = common.initPrivateStorage(p);
    expect(r.reused).toBe(false);
    expect(common.isValidToken(r.token)).toBe(true);
    expect(fs.readFileSync(tokenPath, "utf8")).toBe(r.token);
    expect(leftovers(stateDir)).toEqual([]);
  });

  it("reuses a valid token and replaces a file with no valid token", () => {
    const { p, tokenPath } = storage();
    const first = common.initPrivateStorage(p);
    expect(common.initPrivateStorage(p)).toEqual({ token: first.token, reused: true });
    fs.writeFileSync(tokenPath, "");
    const again = common.initPrivateStorage(p);
    expect(again.reused).toBe(false);
    expect(again.token).not.toBe(first.token);
    expect(fs.readFileSync(tokenPath, "utf8")).toBe(again.token);
  });

  it("takes the token of a service that placed the file first, and never overwrites it", () => {
    const { p, tokenPath, stateDir } = storage();
    const theirs = "a".repeat(64);
    const realLink = cjsFs.linkSync;
    vi.spyOn(cjsFs, "linkSync").mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      // The other service wins the race: its complete file appears just before this one links.
      fs.writeFileSync(tokenPath, theirs);
      return realLink(from, to);
    });
    const r = common.initPrivateStorage(p);
    expect(r).toEqual({ token: theirs, reused: true });
    expect(fs.readFileSync(tokenPath, "utf8")).toBe(theirs);
    expect(leftovers(stateDir)).toEqual([]);
  });

  it("falls back to an exclusive create on a file system without hard links", () => {
    const { p, tokenPath, stateDir } = storage();
    vi.spyOn(cjsFs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    const r = common.initPrivateStorage(p);
    expect(r.reused).toBe(false);
    expect(fs.readFileSync(tokenPath, "utf8")).toBe(r.token);
    expect(leftovers(stateDir)).toEqual([]);
  });
});
