/**
 * The picture verdict result shape (src/picture-verdict.ts) and how it travels: the result envelope,
 * idempotency (no quarantine, no isError, a resend returns the first answer), the usage log and the
 * service-log line.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { resetIdempotency } from "../src/idempotency.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { acceptedEcho, isPictureCheckFailed, overallVerdict, pictureFirst, requireUserInstruction, withPicture, worstVerdict, type PictureBlock } from "../src/picture-verdict.js";
import { callTool } from "../src/tool-call.js";
import type { ToolContext, ToolDefinition } from "../src/tools/common.js";
import { ALL_TOOLS } from "../src/tools/registry.js";
import { flushUsageLog, pictureVerdictOf, resetUsageLogForTests } from "../src/usage-log.js";

const dirs: string[] = [];
beforeEach(() => {
  resetIdempotency();
  resetUsageLogForTests();
  process.env.CHROMA_AE_MCP_USAGE_LOG = "on";
});
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const block = (verdict: PictureBlock["verdict"]): PictureBlock => ({
  verdict,
  checks: [{ check: "seam", verdict, summary: "s", worst_times: [1.5] }],
  range: [0, 4],
  frames_checked: 12,
  proof_path: "proof.png",
});
const written = () => ({ op_id: "op1", applied: true, outcome: "applied", layer: "L", checkpoint: "cp1", receipt: { ok: true } });
const body = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

describe("withPicture", () => {
  it("pass and warn stay ok:true and carry the picture", () => {
    for (const v of ["pass", "warn"] as const) {
      const r = withPicture(written(), block(v), "fine");
      expect(r.ok).toBe(true);
      expect(r.code).toBeUndefined();
      expect(r.outcome).toBe("applied");
      expect(r.picture).toMatchObject({ verdict: v });
      expect(r.report_to_user).toBe("fine");
      expect(r.undo).toEqual({ checkpoint: "cp1" });
    }
  });

  it("a failed message names the write's own undo entry and the checkpoint, and never promises a count of undo steps", () => {
    for (const v of ["fail", "not_verified"] as const) {
      const r = withPicture(written(), block(v), "bad", { undoLabel: "Edit masks" });
      const m = String(r.message);
      expect(m).toContain("Edit masks");
      expect(m).toContain("checkpoint");
      expect(m).toContain("ae_checkpoint_revert");
      expect(m).not.toMatch(/one undo step|one undo group|single undo/i);
      expect(r.undo).toEqual({ checkpoint: "cp1", entry: "Edit masks" });
    }
    // Without a label (no After Effects write of its own) the message still has no count.
    const plain = String(withPicture(written(), block("fail"), "bad").message);
    expect(plain).toContain("checkpoint");
    expect(plain).not.toMatch(/one undo step|one undo group/i);
  });

  it("fail and not_verified become ok:false picture_check_failed, outcome applied", () => {
    for (const v of ["fail", "not_verified"] as const) {
      const r = withPicture({ ...written(), message: "wrote it" }, block(v), "bad");
      expect(r).toMatchObject({ ok: false, code: "picture_check_failed", outcome: "applied", applied: true, report_to_user: "bad", write_message: "wrote it" });
      expect(String(r.message)).toMatch(/Do not retry/);
      expect(isPictureCheckFailed(r)).toBe(true);
    }
  });

  it("puts ok, code, outcome, applied, picture, report_to_user, undo first", () => {
    const r = withPicture(written(), block("fail"), "bad");
    expect(Object.keys(r).slice(0, 8)).toEqual(["ok", "code", "outcome", "applied", "picture", "report_to_user", "undo", "message"]);
    const w = withPicture(written(), block("warn"), "careful");
    expect(Object.keys(w).slice(0, 6)).toEqual(["ok", "outcome", "applied", "picture", "report_to_user", "undo"]);
  });

  it("a result that already failed is reordered, never turned into a success", () => {
    const r = withPicture({ foo: 1, ok: false, code: "guard" }, block("pass"), "x");
    expect(r).toEqual({ ok: false, code: "guard", foo: 1 });
    expect(Object.keys(r)[0]).toBe("ok");
  });

  it("pictureFirst skips keys the result does not have", () => {
    expect(Object.keys(pictureFirst({ z: 1, ok: true }))).toEqual(["ok", "z"]);
  });

  it("worstVerdict ranks fail over not_verified over warn over pass", () => {
    expect(worstVerdict(["pass", "warn", "not_verified"])).toBe("not_verified");
    expect(worstVerdict(["warn", "fail", "not_verified"])).toBe("fail");
    expect(worstVerdict([])).toBe("pass");
  });
});

describe("overallVerdict", () => {
  const c = (verdict: PictureBlock["verdict"], not_measurable?: boolean) => ({ check: "x", verdict, summary: "s", ...(not_measurable ? { not_measurable } : {}) });
  it("ranks the checks, leaves out the ones that could not be measured, and is not_verified when nothing is left", () => {
    expect(overallVerdict([c("pass"), c("warn")])).toBe("warn");
    expect(overallVerdict([c("pass"), c("not_verified", true)])).toBe("pass");
    expect(overallVerdict([c("pass"), c("not_verified")])).toBe("not_verified");
    expect(overallVerdict([c("fail"), c("not_verified")])).toBe("fail");
    expect(overallVerdict([c("not_verified", true)])).toBe("not_verified");
    expect(overallVerdict([])).toBe("not_verified");
  });
});

describe("requireUserInstruction", () => {
  it("refuses a set flag without a user_instruction, before writing", () => {
    const r = requireUserInstruction({ allow_corner_offset: true }, "allow_corner_offset");
    expect(r).toMatchObject({ ok: false, code: "needs_user_instruction", outcome: "not_applied", applied: false, needs_user: true });
    expect(requireUserInstruction({ allow_corner_offset: true, user_instruction: "   " }, "allow_corner_offset")).not.toBeNull();
  });
  it("lets it through with the user's words, or when the flag is not set", () => {
    expect(requireUserInstruction({ allow_weak_track: true, user_instruction: "go on, I know" }, "allow_weak_track")).toBeNull();
    expect(requireUserInstruction({ allow_weak_track: false }, "allow_weak_track")).toBeNull();
    expect(requireUserInstruction({}, "allow_weak_track")).toBeNull();
  });
  it("takes its own meaning of set (picture_check off)", () => {
    const off = (v: unknown) => v === "off";
    expect(requireUserInstruction({ picture_check: "off" }, "picture_check", off)).not.toBeNull();
    expect(requireUserInstruction({ picture_check: "quick" }, "picture_check", off)).toBeNull();
    expect(acceptedEcho(["corners"], { user_instruction: " ok " })).toEqual({ checks: ["corners"], user_instruction: "ok" });
  });
});

describe("a picture_check_failed result through callTool", () => {
  function ctx(): ToolContext {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-pv-"));
    dirs.push(d);
    return { dataDir: d, bridge: {} as never, queue: new SingleWriterQueue(), quarantine: new QuarantineStore(path.join(d, "q.json")), log: (level, msg) => logs.push(`${level}:${msg}`) };
  }
  let logs: string[] = [];
  let seq = 0;
  async function withWrite<T>(verdict: PictureBlock["verdict"], fn: (name: string, calls: () => number) => Promise<T>): Promise<T> {
    let calls = 0;
    const name = `ae_zz_picture_${++seq}`;
    const tool: ToolDefinition<any> = {
      name,
      description: "t",
      schema: z.object({ expect: z.object({ project_path: z.string() }) }),
      handler: async () => {
        calls++;
        return withPicture(written(), block(verdict), "the seam shows at 1.5 s");
      },
    };
    ALL_TOOLS.push(tool);
    try {
      return await fn(name, () => calls);
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(tool), 1);
    }
  }
  const E = { expect: { project_path: "<unsaved>" } };

  it("is ok:false with outcome applied, no isError, and logs a failed line", async () => {
    logs = [];
    await withWrite("fail", async (name) => {
      const c = ctx();
      const r = await callTool(name, E, c);
      expect((r as { isError?: boolean }).isError).toBeUndefined();
      expect(body(r)).toMatchObject({ ok: false, code: "picture_check_failed", outcome: "applied", applied: true });
      expect(Object.keys(body(r)).slice(0, 4)).toEqual(["ok", "code", "outcome", "applied"]);
      expect(logs.some((l) => /^err:tool .* failed \(\d+ms\): picture_check_failed$/.test(l))).toBe(true);
      expect(logs.some((l) => /tool .* ok \(/.test(l))).toBe(false);
    });
  });

  it("does not quarantine, and a resend with the same key returns the first answer without writing twice", async () => {
    await withWrite("not_verified", async (name, calls) => {
      const c = ctx();
      const first = await callTool(name, { ...E, idempotency_key: "k1" }, c);
      const second = await callTool(name, { ...E, idempotency_key: "k1" }, c);
      expect(calls()).toBe(1);
      expect(body(second)).toMatchObject({ code: "picture_check_failed", idempotent_replay: true, outcome: "applied" });
      expect(body(second).picture).toEqual(body(first).picture);
      expect((second as { isError?: boolean }).isError).toBeUndefined();
      expect(c.quarantine.list?.().length ?? 0).toBe(0);
    });
  });

  it("a warn stays ok and logs ok", async () => {
    logs = [];
    await withWrite("warn", async (name) => {
      const r = await callTool(name, E, ctx());
      expect(body(r)).toMatchObject({ ok: true, outcome: "applied" });
      expect(logs.some((l) => /^ok:tool .* ok \(/.test(l))).toBe(true);
    });
  });

  it("a pre-write refusal (needs_user_instruction, track_quality, corners_not_verified, refused) is not_applied and is not remembered", async () => {
    let calls = 0;
    const name = `ae_zz_refuse_${++seq}`;
    const tool: ToolDefinition<any> = {
      name,
      description: "t",
      schema: z.object({ code: z.string(), expect: z.object({ project_path: z.string() }) }),
      handler: async (a: any) => {
        calls++;
        return { ok: false, code: a.code, message: "no" };
      },
    };
    ALL_TOOLS.push(tool);
    try {
      for (const code of ["needs_user_instruction", "track_quality", "refused", "corners_not_verified"]) {
        const c = ctx();
        const r = await callTool(name, { ...E, code, idempotency_key: "r-" + code }, c);
        expect(body(r)).toMatchObject({ ok: false, code, outcome: "not_applied" });
        await callTool(name, { ...E, code, idempotency_key: "r-" + code }, c);
      }
      expect(calls).toBe(8); // a refusal is run again on a resend
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(tool), 1);
    }
  });

  it("a refused result that says it wrote something is not turned into not_applied", async () => {
    const name = `ae_zz_refwrote_${++seq}`;
    const tool: ToolDefinition<any> = { name, description: "t", schema: z.object({ expect: z.object({ project_path: z.string() }) }), handler: async () => ({ ok: false, code: "refused", applied: true, message: "m" }) };
    ALL_TOOLS.push(tool);
    try {
      const r = await callTool(name, E, ctx());
      expect(body(r).outcome).not.toBe("not_applied");
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(tool), 1);
    }
  });

  it("the usage line carries the verdict and the soft failure", async () => {
    await withWrite("fail", async (name) => {
      const c = ctx();
      await callTool(name, E, c);
      await flushUsageLog();
      const dir = path.join(c.dataDir as string, "usage");
      const line = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8").trim().split("\n")[0]);
      expect(line).toMatchObject({ ok: true, result_ok: false, result_kind: "picture_check_failed", verdict: "fail" });
      expect(JSON.stringify(line)).not.toMatch(/seam shows/);
    });
  });
});

describe("pictureVerdictOf", () => {
  it("reads only a known verdict of a picture block", () => {
    expect(pictureVerdictOf({ picture: { verdict: "warn" } })).toBe("warn");
    expect(pictureVerdictOf({ picture: { verdict: "do-not-log" } })).toBeUndefined();
    expect(pictureVerdictOf({ picture: "x" })).toBeUndefined();
    expect(pictureVerdictOf(null)).toBeUndefined();
    expect(pictureVerdictOf([])).toBeUndefined();
  });
});
