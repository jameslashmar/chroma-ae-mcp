/**
 * "Invalid arguments" messages under zod 4: a bounded array given a string is a type error, not also a length one
 * (deps-zod4-0).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { argIssues, formatArgIssues } from "../src/arg-issues.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { callTool } from "../src/tool-call.js";
import type { ToolContext, ToolDefinition } from "../src/tools/common.js";
import { ALL_TOOLS } from "../src/tools/registry.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const Schema = z.object({
  color: z.array(z.number()).length(3).optional(),
  points: z.array(z.array(z.number()).length(2)).min(2).max(4).optional(),
  name: z.string().min(1).max(5).optional(),
  n: z.number().min(1).optional(),
});
const issuesOf = (v: unknown) => {
  const r = Schema.safeParse(v);
  if (r.success) throw new Error("expected the arguments to be refused");
  return r.error.issues;
};

describe("argIssues", () => {
  it("drops the length issue zod 4 adds to a value of the wrong type, keeps every true problem", () => {
    // zod 4 itself reports both: the type error and "expected string to have exactly 3 characters".
    const raw = issuesOf({ color: "white" });
    expect(raw.map((i) => i.code)).toEqual(["invalid_type", "too_big"]);
    expect(formatArgIssues(raw)).toBe("color: Invalid input: expected array, received string");
    // A string too long for the array's max: still only the type error; a number's own range error stays.
    expect(formatArgIssues(issuesOf({ points: "abcdef", n: 0 }))).toBe("points: Invalid input: expected array, received string; n: Too small: expected number to be >=1");
    // Size problems of the right type stay, at every path.
    expect(formatArgIssues(issuesOf({ color: [1, 2], points: [[1, 2]], name: "toolong" }))).toBe(
      "color: Too small: expected array to have exactly 3 items; points: Too small: expected array to have >=2 items; name: Too big: expected string to have <=5 characters"
    );
    // An item of the wrong type inside an array: its type error, at its own path, and not its length.
    const item = issuesOf({ points: [[1, 2], "abc"] });
    expect(item.map((i) => [i.path.join("."), i.code])).toEqual([["points.1", "invalid_type"], ["points.1", "too_big"]]);
    expect(argIssues(item).map((i) => [i.path.join("."), i.code])).toEqual([["points.1", "invalid_type"]]);
    // The root, as before.
    expect(formatArgIssues(z.object({ a: z.number() }).safeParse("x").error!.issues)).toBe("<root>: Invalid input: expected object, received string");
  });

  it("an Invalid arguments reply names only the type error", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-args-"));
    dirs.push(d);
    const ctx: ToolContext = { bridge: {} as never, queue: new SingleWriterQueue(), quarantine: new QuarantineStore(path.join(d, "q.json")) };
    const tool: ToolDefinition<any> = { name: "ae_zz_args_color", description: "t", schema: Schema, handler: async () => ({}) };
    ALL_TOOLS.push(tool);
    try {
      const r = await callTool(tool.name, { color: "white", n: 2 }, ctx);
      const body = JSON.parse(r.content[0].text);
      expect(body).toMatchObject({ ok: false, code: "invalid_args" });
      expect(body.message).toBe("Invalid arguments for ae_zz_args_color: color: Invalid input: expected array, received string");
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(tool), 1);
    }
  });
});
