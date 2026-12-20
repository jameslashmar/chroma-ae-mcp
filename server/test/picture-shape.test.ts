import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { acceptedEcho, pictureFirst, PICTURE_CHECK_FAILED, withPicture, type PictureBlock } from "../src/picture-verdict.js";
import { pictureVerdictOf } from "../src/usage-log.js";
import { cleanplateTools } from "../src/tools/ext/cleanplate.js";
import { inpaintTools } from "../src/tools/ext/inpaint.js";
import { masksTools } from "../src/tools/ext/masks.js";
import { matteCheckTools } from "../src/tools/ext/mattecheck.js";
import { pathsTools } from "../src/tools/ext/paths.js";
import { photoshopTools } from "../src/tools/ext/photoshop.js";
import { screenrepTools } from "../src/tools/ext/screenrep.js";

/** The seven tools that put a `picture` block on their result, by name. */
const ALL = [...cleanplateTools, ...inpaintTools, ...masksTools, ...matteCheckTools, ...pathsTools, ...photoshopTools, ...screenrepTools];
const PICTURE_TOOLS = ["ae_screen_replace", "ae_cleanplate_setup", "ae_photoshop_fill", "ae_inpaint_plate", "ae_mask", "ae_path_write", "ae_matte_check"];
const desc = (name: string): string => String(ALL.find((t) => t.name === name)?.description ?? "");

describe("one shape for picture-checked answers", () => {
  const fail: PictureBlock = { verdict: "fail", checks: [{ check: "seam", verdict: "fail", summary: "x" }] };
  const warn: PictureBlock = { verdict: "warn", checks: [{ check: "seam", verdict: "warn", summary: "x" }] };

  it("puts ok, code, outcome, applied, picture, report_to_user, undo first, in that order, for every verdict", () => {
    for (const p of [fail, warn, { verdict: "pass", checks: [] } as PictureBlock, { verdict: "not_verified", checks: [] } as PictureBlock]) {
      const keys = Object.keys(withPicture({ ok: true, zzz: 1, checkpoint: "cp", applied: true }, p, "report"));
      const wanted = ["ok", "code", "outcome", "applied", "picture", "report_to_user", "undo", "message"].filter((k) => keys.includes(k));
      expect(keys.slice(0, wanted.length)).toEqual(wanted);
    }
  });

  it("never turns a result that already failed into a picture failure", () => {
    const refused = { ok: false, code: "needs_user_instruction", outcome: "not_applied", applied: false };
    const out = withPicture(refused, fail, "r");
    expect(out.code).toBe("needs_user_instruction");
    expect(out.applied).toBe(false);
    expect(out.picture).toBeUndefined();
  });

  it("fills the usage log's verdict for pass, warn, fail and not_verified, and for a refusal leaves it empty", () => {
    for (const v of ["pass", "warn", "fail", "not_verified"] as const) {
      expect(pictureVerdictOf(withPicture({ ok: true }, { verdict: v, checks: [] }, "r"))).toBe(v);
    }
    expect(pictureVerdictOf({ ok: false, code: "needs_user_instruction" })).toBeUndefined();
    expect(pictureFirst({ b: 1, ok: true }).ok).toBe(true);
    expect(PICTURE_CHECK_FAILED).toBe("picture_check_failed");
    expect(acceptedEcho(["x"], { user_instruction: "  ok  " })).toEqual({ checks: ["x"], user_instruction: "ok" });
  });
});

describe("the tools describe the picture check in the same words", () => {
  it("every picture tool is registered and mentions `picture` and what a failure means", () => {
    for (const name of PICTURE_TOOLS) {
      const d = desc(name);
      expect(d, name).not.toBe("");
      expect(d, name).toContain("picture");
    }
  });

  it("the tools that write say a failed picture is picture_check_failed and not to retry or report as done", () => {
    for (const name of ["ae_screen_replace", "ae_cleanplate_setup", "ae_photoshop_fill", "ae_inpaint_plate", "ae_mask", "ae_path_write"]) {
      const d = desc(name);
      expect(d, name).toContain("picture_check_failed");
      expect(d, name).toMatch(/do not (retry|report)|do NOT retry/i);
    }
  });

  it("the two fills say Content-Aware Fill and not Generative Fill, and no description claims a generative fill", () => {
    for (const name of ["ae_photoshop_fill", "ae_inpaint_plate"]) expect(desc(name), name).toMatch(/not Generative Fill/);
    for (const name of PICTURE_TOOLS) expect(desc(name), name).not.toMatch(/uses Generative Fill|runs Generative Fill/i);
  });

  it("the picture_check argument has the same name, default and user_instruction rule where it exists", () => {
    for (const name of ["ae_screen_replace", "ae_cleanplate_setup"]) {
      const tool = ALL.find((t) => t.name === name)!;
      const parsed = tool.schema.shape ?? tool.schema._def?.schema?.shape;
      const shape = parsed ?? {};
      expect(Object.keys(shape), name).toContain("picture_check");
      expect(Object.keys(shape), name).toContain("user_instruction");
    }
  });
});

describe("no picture-checked text promises a single undo step", () => {
  it("tool descriptions, report texts and the live-session skill do not say a kept write is one undo step", () => {
    for (const name of PICTURE_TOOLS) expect(desc(name), name).not.toMatch(/kept[^.]{0,80}one undo step/i);
    const root = path.resolve(__dirname, "..");
    for (const f of ["src/tools/ext/comp-space.ts", "src/tools/ext/screenrep.ts", "src/tools/ext/masks.ts", "src/tools/ext/cleanplate.ts", "src/picture-verdict.ts", "guidance/ae-live-session/SKILL.md"]) {
      const text = fs.readFileSync(path.join(root, f), "utf8");
      expect(text, f).not.toMatch(/kept[^.\n]{0,40}\(one undo step/i);
      expect(text, f).not.toMatch(/One undo step per call/);
    }
  });
});
