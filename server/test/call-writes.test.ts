/**
 * Which calls write (call-writes.ts), and what a tool call does about the screen draft because of it: a read-only call of a
 * tool that can write (ae_scrub_check on a comp, ae_track_point without apply, ...) never hides the draft, a write call does,
 * and the screen_draft_visible warning reaches the result. The host is a fake: no After Effects.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callWrites } from "../src/call-writes.js";
import { callTool, findTool } from "../src/tool-call.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { z } from "zod";
import { ALL_TOOLS } from "../src/tools/registry.js";
import { ExpectSchema, type ToolContext, type ToolDefinition } from "../src/tools/common.js";
import { captureCompFrame } from "../src/tools/ext/frames.js";
import { resetUnwrittenFrame } from "../src/tools/render.js";

const writes = (name: string, args: Record<string, unknown>): boolean => callWrites(findTool(name)!, args);
const EXPECT = { project_path: "/p.aep" };

describe("callWrites: the rule for each tool that writes only for some calls", () => {
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ["ae_scrub_check", { comp_id: 1 }, false],
    ["ae_scrub_check", { path: "/x.mov", expect: EXPECT }, true],
    ["ae_track_point", { comp_id: 1, layer: { index: 1 }, point: [1, 1] }, false],
    ["ae_track_point", { comp_id: 1, layer: { index: 1 }, point: [1, 1], apply: { expect: EXPECT, target: "null" } }, true],
    ["ae_track_multi", { comp_id: 1, layer: { index: 1 }, points: [[1, 1]] }, false],
    ["ae_track_multi", { comp_id: 1, layer: { index: 1 }, points: [[1, 1]], isolate_layers: [{ index: 1 }], expect: EXPECT }, true],
    ["ae_track_multi", { comp_id: 1, layer: { index: 1 }, points: [[1, 1]], holdout_layers: [{ index: 2 }], expect: EXPECT }, true],
    ["ae_matte_check", { comp_id: 1 }, false],
    ["ae_matte_check", { comp_id: 1, layer: { index: 1 }, expect: EXPECT }, true],
    ["ae_matte_check", { comp_id: 1, plate: { index: 1 }, expect: EXPECT }, true],
    ["ae_screen_corners", { comp_id: 1 }, false],
    ["ae_screen_corners", { comp_id: 1, isolate_layers: [{ index: 1 }], expect: EXPECT }, true],
    ["ae_track_edges", { comp_id: 1 }, false],
    ["ae_track_edges", { comp_id: 1, isolate_layers: [{ index: 1 }], expect: EXPECT }, true],
    ["ae_region_stats", { comp_id: 1 }, false],
    ["ae_region_stats", { comp_id: 1, hide_layers: [{ index: 1 }], expect: EXPECT }, true],
    ["ae_cleanplate_pick", { comp_id: 1 }, false],
    ["ae_cleanplate_pick", { comp_id: 1, isolate: true, plate: { index: 1 }, expect: EXPECT }, true],
    ["ae_key_greenscreen", { comp_id: 1, check_only: true }, false],
    ["ae_key_greenscreen", { comp_id: 1, expect: EXPECT }, true],
    ["ae_color_match_element", { comp_id: 1, dry_run: true, expect: EXPECT }, false],
    ["ae_color_match_element", { comp_id: 1, expect: EXPECT }, true],
    ["ae_variants", { comp_id: 1, dry_run: true, expect: EXPECT }, false],
    ["ae_variants", { comp_id: 1, expect: EXPECT }, true],
    ["ae_screen_draft", { action: "read", comp_id: 1 }, false],
    ["ae_screen_draft", { action: "create", comp_id: 1, expect: EXPECT }, true],
    ["ae_screen_draft", { action: "remove", comp_id: 1, expect: EXPECT }, true],
    // Tools that write in every call keep the default.
    ["ae_patch_check", { comp_id: 1, expect: EXPECT }, true],
    ["ae_check_legibility", { comp_id: 1, expect: EXPECT }, true],
    ["ae_screen_replace", { comp_id: 1, expect: EXPECT }, true],
  ];
  for (const [name, args, want] of cases) {
    it(`${name} ${JSON.stringify(args).slice(0, 70)} -> ${want ? "write" : "read-only"}`, () => {
      expect(writes(name, args)).toBe(want);
    });
  }

  it("a family call uses its member's rule, with the member's own action field", () => {
    expect(writes("ae_track", { action: "point", comp_id: 1 })).toBe(false);
    expect(writes("ae_track", { action: "point", comp_id: 1, apply: { expect: EXPECT, target: "null" } })).toBe(true);
    expect(writes("ae_track", { action: "multi", comp_id: 1 })).toBe(false);
    expect(writes("ae_screen", { action: "draft", draft_action: "read", comp_id: 1 })).toBe(false);
    expect(writes("ae_screen", { action: "draft", draft_action: "create", comp_id: 1, expect: EXPECT })).toBe(true);
    expect(writes("ae_screen", { action: "corners", comp_id: 1 })).toBe(false);
    expect(writes("ae_screen", { action: "replace", comp_id: 1, expect: EXPECT })).toBe(true);
  });
});

describe("a tool call and the screen draft", () => {
  const dirs: string[] = [];
  afterEach(() => {
    resetUnwrittenFrame();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201e5274fd70000000049454e44ae426082", "hex");

  function setup(scanHits: unknown[]) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-call-writes-"));
    dirs.push(d);
    const sent: Array<{ fn: string; mutates?: boolean }> = [];
    const bridge = {
      newOpId: () => "op",
      evalRaw: async ({ script, mutates }: { script: string; mutates?: boolean }) => {
        const fn = script.slice("__chromaAe.".length, script.indexOf("("));
        sent.push({ fn, mutates });
        if (fn === "screendraftHide") return { result: { found: 1, hidden: 1, layers: [{ comp_id: 7, id: 1 }] } };
        if (fn === "screendraftShow") return { result: { shown: 1 } };
        if (fn === "screendraftScan") return { result: { hits: scanHits } };
        const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
        fs.writeFileSync(args.output_path, PNG);
        return { result: {} };
      },
    };
    const ctx = { bridge, queue: new SingleWriterQueue(), quarantine: new QuarantineStore(path.join(d, "q.json")) } as unknown as ToolContext;
    return { ctx, sent, dir: d };
  }
  const fake = (name: string, dir: string, ctxOf: () => ToolContext, result: () => Record<string, unknown>): ToolDefinition<any> => ({
    name,
    description: "t",
    schema: z.object({ expect: ExpectSchema.optional(), measure: z.boolean().optional() }),
    writesFor: (a: { measure?: boolean }) => a.measure !== true,
    handler: async () => {
      await captureCompFrame({ ctx: ctxOf(), opId: "op", compId: 7, time: 1, frameIndex: 0, framesDir: dir, waitMs: 100 });
      return result();
    },
  });

  it("a call whose tool says it is read-only hides nothing and warns in `warnings`; a write call hides and shows with mutating evalScripts", async () => {
    const { ctx, sent, dir } = setup([{ comp_id: 70, comp_name: "Inner", root_comp_id: 7, layers: [] }]);
    const tool = fake("ae_zz_draft_calls", dir, () => ctx, () => ({ ok: true, warnings: ["an old one"] }));
    ALL_TOOLS.push(tool);
    try {
      const ro = JSON.parse((await callTool(tool.name, { measure: true }, ctx)).content[0].text);
      expect(sent.map((s) => s.fn)).toEqual(["screendraftScan", "snapshotFrame"]);
      expect(sent.filter((s) => s.mutates === true)).toEqual([]);
      expect(ro.warnings).toHaveLength(2);
      expect(ro.warnings[0]).toBe("an old one");
      // `warnings` stays a list of strings, as in every other result; the comps are under `screen_draft_visible`.
      expect(ro.warnings[1]).toMatch(/^screen_draft_visible: A screen draft \(ae_screen_draft\) is in the frames/);
      expect(ro.screen_draft_visible).toEqual({ comps: [expect.objectContaining({ comp_id: 70 })] });
      sent.length = 0;
      const w = JSON.parse((await callTool(tool.name, {}, ctx)).content[0].text);
      expect(sent.map((s) => [s.fn, s.mutates])).toEqual([
        ["screendraftHide", true],
        ["snapshotFrame", false],
        ["screendraftShow", true],
      ]);
      expect(w.warnings).toEqual(["an old one"]);
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(tool), 1);
    }
  });

  it("the warning goes into `notes` when the result's `warnings` is not a list, and makes `warnings` when there is none", async () => {
    const { ctx, dir } = setup([{ comp_id: 70, comp_name: "Inner", root_comp_id: 7, layers: [] }]);
    const odd = fake("ae_zz_draft_odd", dir, () => ctx, () => ({ ok: true, warnings: "careful", notes: ["n1"] }));
    const none = fake("ae_zz_draft_none", dir, () => ctx, () => ({ ok: true }));
    ALL_TOOLS.push(odd, none);
    try {
      const a = JSON.parse((await callTool(odd.name, { measure: true }, ctx)).content[0].text);
      expect(a.warnings).toBe("careful");
      expect(a.notes[0]).toBe("n1");
      expect(a.notes[1]).toMatch(/screen draft/);
      const b = JSON.parse((await callTool(none.name, { measure: true }, ctx)).content[0].text);
      expect(b.warnings).toEqual([expect.stringMatching(/^screen_draft_visible: /)]);
      expect(a.screen_draft_visible).toEqual({ comps: [expect.objectContaining({ comp_id: 70 })] });
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(odd), 2);
    }
  });
});
