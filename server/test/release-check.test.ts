import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script without types
import { ciState, commitFromLsRemote, notesProblems, parseTag, REQUIRED_CI } from "../../scripts/release-check.mjs";

const run = (id: number, name: string, status: string, conclusion: string | null) => ({ id, name, status, conclusion });
const allPassed = () => REQUIRED_CI.map((name: string, i: number) => run(i + 1, name, "completed", "success"));

describe("release check", () => {
  it("takes vX.Y.Z tags, and a suffix as a pre-release", () => {
    expect(parseTag("v0.10.1")).toEqual({ version: "0.10.1", prerelease: false });
    expect(parseTag("v1.0.0-beta.2")).toEqual({ version: "1.0.0-beta.2", prerelease: true });
    for (const bad of ["0.10.1", "v0.10", "v0.10.1.2", "release-0.10.1", "", undefined, "v0.10.1 ", "v0.10.1;rm"]) {
      expect(parseTag(bad)).toBeNull();
    }
  });

  it("reads a tag's commit from ls-remote, peeling an annotated tag", () => {
    const tagObj = "1".repeat(40);
    const commit = "2".repeat(40);
    const annotated = `${tagObj}\trefs/tags/v0.10.0\n${commit}\trefs/tags/v0.10.0^{}\n`;
    expect(commitFromLsRemote(annotated, "refs/tags/v0.10.0")).toBe(commit);
    expect(commitFromLsRemote(`${commit}\trefs/tags/v0.10.0\n`, "refs/tags/v0.10.0")).toBe(commit);
    expect(commitFromLsRemote(`${commit}\trefs/heads/main\n`, "refs/heads/main")).toBe(commit);
    expect(commitFromLsRemote("", "refs/tags/v0.10.0")).toBeNull();
    expect(commitFromLsRemote(`${commit}\trefs/tags/v0.10.00\n`, "refs/tags/v0.10.0")).toBeNull();
  });

  it("wants release notes, without the SHA256 line the workflow adds", () => {
    expect(notesProblems("", "0.10.1")[0]).toMatch(/docs\/releases\/0\.10\.1\.md .*missing/);
    expect(notesProblems("Fixes the dialog reader on macOS.", "0.10.1")).toEqual([]);
    expect(notesProblems("Fixes.\n\n**ZXP SHA256:** `abc`", "0.10.1")[0]).toMatch(/SHA256 line/);
  });

  it("passes CI only when every required job passed", () => {
    expect(ciState(allPassed())).toEqual({ failed: [], pending: [], ok: true });
    const missing = allPassed().slice(1);
    expect(ciState(missing)).toMatchObject({ ok: false, pending: [REQUIRED_CI[0]] });
    const running = allPassed();
    running[2] = run(3, REQUIRED_CI[2], "in_progress", null);
    expect(ciState(running)).toMatchObject({ ok: false, pending: [REQUIRED_CI[2]], failed: [] });
  });

  it("fails on a failed job, but a later re-run that passed replaces it", () => {
    const runs = allPassed();
    runs[0] = run(1, REQUIRED_CI[0], "completed", "failure");
    expect(ciState(runs)).toMatchObject({ ok: false, failed: [`${REQUIRED_CI[0]}: failure`] });
    runs.push(run(99, REQUIRED_CI[0], "completed", "success"));
    expect(ciState(runs).ok).toBe(true);
  });

  it("ignores jobs it doesn't require, such as the experimental macOS one", () => {
    const runs = [...allPassed(), run(50, "macos-latest / Node 22", "completed", "cancelled")];
    expect(ciState(runs).ok).toBe(true);
  });

  it("names jobs that exist in ci.yml", () => {
    const ci = fs.readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
    for (const name of REQUIRED_CI) {
      const m = /^windows-latest \/ Node (\d+)$/.exec(name);
      if (m) {
        expect(ci).toMatch(/name: \$\{\{ matrix\.os \}\} \/ Node \$\{\{ matrix\.node \}\}/);
        expect(ci).toMatch(new RegExp(`node: \\[[^\\]]*\\b${m[1]}\\b`));
      } else {
        expect(ci).toContain(`name: ${name}\n`);
      }
    }
  });
});
