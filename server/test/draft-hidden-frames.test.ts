/**
 * The screen draft (ae_screen_draft: guide layers) shows in saveFrameToPng frames, and its outline is a strong straight line
 * that does not move with the plate. A frame a tool renders to measure the picture is therefore rendered with the draft's layers
 * switched off. The draft is switched off ONCE for a whole tool call and on again ONCE when it ends (draft-hide.ts), so the
 * user's undo list gets one entry for each, not one pair per render. Only a frame made for the user to look at leaves it in
 * (showDraft). Every host call here is a fake: no After Effects.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activeDraftSessions, repairStaleDraft, runDraftScope, staleHiddenRoles, withDraftHidden } from "../src/draft-hide.js";
import { QuarantineBlockedError } from "../src/quarantine.js";
import { BridgeError } from "../src/host.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { captureCompFrame } from "../src/tools/ext/frames.js";
import { resetUnwrittenFrame } from "../src/tools/render.js";

const PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201e5274fd70000000049454e44ae426082",
  "hex"
);

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-draft-hide-"));
  resetUnwrittenFrame();
});
afterEach(() => {
  resetUnwrittenFrame();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  fn: string;
  args: Record<string, any>;
  mutates?: boolean;
}
interface AeOpts {
  stale?: boolean;
  /** Fails the n-th render (1-based). */
  failRender?: number;
  /** What the host says to a hide / show. */
  hide?: Record<string, unknown> | (() => never);
  show?: Record<string, unknown> | (() => never);
  /** What the host says to a screendraftScan. */
  scan?: Record<string, unknown>;
  /** The project is quarantined: assertClear throws. */
  quarantined?: boolean;
}

/** A bridge that writes a fresh PNG for each snapshotFrame (the first one stale when `stale`) and keeps every host call. */
function ae(opts: AeOpts = {}) {
  const sent: Sent[] = [];
  let renders = 0;
  const run = (v: Record<string, unknown> | (() => never) | undefined, dflt: Record<string, unknown>) => (typeof v === "function" ? v() : { result: v ?? dflt });
  const bridge = {
    evalRaw: async ({ script, mutates }: { script: string; mutates?: boolean }) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      sent.push({ fn, args, mutates });
      if (fn === "screendraftHide") return run(opts.hide, { found: 5, hidden: 5, stale: 0, already: 0, user_off: 0, failed: 0, layers: [1, 2, 3, 4, 5].map((id) => ({ comp_id: args.comp_id, id })) });
      if (fn === "screendraftShow") return run(opts.show, { shown: 5, failed: 0 });
      if (fn === "screendraftScan") return { result: opts.scan ?? { hits: [] } };
      renders++;
      if (opts.failRender === renders) throw new Error("render failed");
      fs.writeFileSync(args.output_path, PNG_BYTES);
      if (opts.stale && renders === 1) {
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(args.output_path, old, old);
      }
      return { result: {} };
    },
  };
  let quarantined = opts.quarantined === true;
  const quarantine = {
    assertClear: () => {
      if (quarantined) throw new QuarantineBlockedError([]);
    },
  };
  const ctx = { bridge, queue: new SingleWriterQueue(), quarantine } as unknown as ToolContext;
  const names = () => sent.map((s) => s.fn);
  return { ctx, sent, names, setQuarantined: (v: boolean) => (quarantined = v) };
}

/** A tool call that writes: its renders hide the draft. */
const writeScope = <T,>(ctx: ToolContext, name: string, fn: () => Promise<T>) => runDraftScope(ctx, name, fn, { writes: true });

const frame = (ctx: ToolContext, i: number, extra: Record<string, unknown> = {}, compId = 7) =>
  captureCompFrame({ ctx, opId: "op", compId, time: 1 + i, frameIndex: i, framesDir: dir, waitMs: 100, ...extra });

describe("the screen draft and the frames a tool measures", { timeout: 20000 }, () => {
  it("hides once and shows once for a call that renders many frames", async () => {
    const { ctx, names, sent } = ae();
    const { value } = await writeScope(ctx, "ae_test", async () => {
      for (let i = 0; i < 12; i++) await frame(ctx, i);
      return "done";
    });
    expect(value).toBe("done");
    expect(names().filter((n) => n === "screendraftHide")).toHaveLength(1);
    expect(names().filter((n) => n === "screendraftShow")).toHaveLength(1);
    expect(names().filter((n) => n === "snapshotFrame")).toHaveLength(12);
    // Hide first, show last, every render between them with nothing per-render to switch.
    expect(names()[0]).toBe("screendraftHide");
    expect(names()[names().length - 1]).toBe("screendraftShow");
    expect(sent.filter((s) => s.fn === "snapshotFrame").every((s) => s.args.hide_draft === undefined)).toBe(true);
    // Hide and show are the same session, named for the Edit menu.
    expect(sent[0].args).toMatchObject({ comp_id: 7, label: "Hide screen draft while measuring" });
    expect(sent[sent.length - 1].args).toMatchObject({ comp_id: 7, session: sent[0].args.session, label: "Show screen draft again" });
    expect(activeDraftSessions(ctx)).toEqual([]);
  });

  it("a stale frame's retry is the same hide: no second pair", async () => {
    const { ctx, names } = ae({ stale: true });
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
    });
    expect(names()).toEqual(["screendraftHide", "snapshotFrame", "snapshotFrame", "screendraftShow"]);
  });

  it("a call that renders nothing hides nothing and shows nothing", async () => {
    const { ctx, names } = ae();
    await writeScope(ctx, "ae_test", async () => 1);
    expect(names()).toEqual([]);
  });

  it("a frame made for the user to look at leaves the draft in: no hide, no show", async () => {
    const { ctx, names } = ae();
    await writeScope(ctx, "ae_snapshot_frame", async () => {
      await frame(ctx, 0, { showDraft: true });
      await frame(ctx, 1, { showDraft: true });
    });
    expect(names()).toEqual(["snapshotFrame", "snapshotFrame"]);
  });

  it("each comp the call renders is hidden once and shown once", async () => {
    const { ctx, sent } = ae();
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0, {}, 7);
      await frame(ctx, 1, {}, 8);
      await frame(ctx, 2, {}, 7);
      await frame(ctx, 3, {}, 8);
    });
    const hides = sent.filter((s) => s.fn === "screendraftHide").map((s) => s.args.comp_id);
    const shows = sent.filter((s) => s.fn === "screendraftShow").map((s) => s.args.comp_id);
    expect(hides.sort()).toEqual([7, 8]);
    expect(shows.sort()).toEqual([7, 8]);
  });

  it("shows the draft again when a render throws", async () => {
    const { ctx, names } = ae({ failRender: 3 });
    await expect(
      writeScope(ctx, "ae_test", async () => {
        for (let i = 0; i < 5; i++) await frame(ctx, i);
      })
    ).rejects.toThrow(/render failed/);
    expect(names().filter((n) => n === "screendraftHide")).toHaveLength(1);
    expect(names().filter((n) => n === "screendraftShow")).toHaveLength(1);
    expect(names()[names().length - 1]).toBe("screendraftShow");
    expect(activeDraftSessions(ctx)).toEqual([]);
  });

  it("shows the draft again when the tool throws after its renders", async () => {
    const { ctx, names } = ae();
    await expect(
      writeScope(ctx, "ae_test", async () => {
        await frame(ctx, 0);
        throw new Error("the tool failed");
      })
    ).rejects.toThrow(/the tool failed/);
    expect(names()).toEqual(["screendraftHide", "snapshotFrame", "screendraftShow"]);
  });

  it("shows the draft again when a render times out, and when the call was cancelled", async () => {
    const { ctx, names } = ae({ failRender: 2 });
    const timeout = new BridgeError({ kind: "timeout", message: "timed out" });
    const bridge = ctx.bridge as unknown as { evalRaw: (p: { script: string }) => Promise<unknown> };
    const inner = bridge.evalRaw;
    let renders = 0;
    bridge.evalRaw = async (p) => {
      if (p.script.includes("snapshotFrame") && ++renders === 2) throw timeout;
      return inner(p);
    };
    await expect(
      writeScope(ctx, "ae_test", async () => {
        for (let i = 0; i < 4; i++) await frame(ctx, i);
      })
    ).rejects.toBe(timeout);
    expect(names().filter((n) => n === "screendraftShow")).toHaveLength(1);
  });

  it("sends no show when the host found nothing to hide (no draft in the comp tree)", async () => {
    const { ctx, names } = ae({ hide: { found: 0, hidden: 0, stale: 0, already: 0, user_off: 0, failed: 0 } });
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
      await frame(ctx, 1);
    });
    expect(names()).toEqual(["screendraftHide", "snapshotFrame", "snapshotFrame"]);
  });

  it("sends no show when only a layer the user switched off was found", async () => {
    const { ctx, names } = ae({ hide: { found: 5, hidden: 0, stale: 0, already: 0, user_off: 5, failed: 0 } });
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
    });
    expect(names()).toEqual(["screendraftHide", "snapshotFrame"]);
  });

  it("outside a tool call nothing is hidden", async () => {
    const { ctx, names } = ae();
    await frame(ctx, 0);
    expect(names()).toEqual(["snapshotFrame"]);
  });

  it("a call that has returned and renders on (a background job) hides and shows around each render", async () => {
    const { ctx, names } = ae();
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let job!: Promise<void>;
    await writeScope(ctx, "ae_job", async () => {
      // Started inside the call, it runs on after the call returned.
      job = (async () => {
        await gate;
        await frame(ctx, 0);
      })();
    });
    go();
    await job;
    expect(names()).toEqual(["screendraftHide", "snapshotFrame", "screendraftShow"]);
  });

  it("two calls that render the same comp at once share one hide, and the last one shows", async () => {
    const { ctx, names } = ae();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = writeScope(ctx, "ae_a", async () => {
      await frame(ctx, 0);
      await gate;
    });
    const b = writeScope(ctx, "ae_b", async () => {
      await frame(ctx, 1);
    });
    await b;
    expect(names().filter((n) => n === "screendraftShow")).toHaveLength(0);
    release();
    await a;
    expect(names().filter((n) => n === "screendraftHide")).toHaveLength(1);
    expect(names().filter((n) => n === "screendraftShow")).toHaveLength(1);
  });

  it("a hide the host reports as stale is taken over and said in the call's notes", async () => {
    const { ctx } = ae({ hide: { found: 5, hidden: 0, stale: 5, already: 0, user_off: 0, failed: 0 } });
    const { notes } = await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
    });
    expect(notes.join(" ")).toMatch(/left switched off by an earlier call/);
  });

  it("a hide that fails in the host does not stop the render, and says so; a hide that times out does", async () => {
    const host = new BridgeError({ kind: "evalscript_error", message: "No such function" });
    const a = ae({
      hide: () => {
        throw host;
      },
    });
    const { notes } = await writeScope(a.ctx, "ae_test", async () => {
      await frame(a.ctx, 0);
    });
    expect(a.names()).toContain("snapshotFrame");
    expect(notes.join(" ")).toMatch(/could not be switched off/);
    const t = ae({
      hide: () => {
        throw new BridgeError({ kind: "timeout", message: "timed out" });
      },
    });
    await expect(
      writeScope(t.ctx, "ae_test", async () => {
        await frame(t.ctx, 0);
      })
    ).rejects.toThrow(/timed out/);
    expect(t.names()).not.toContain("snapshotFrame");
  });

  it("a show that fails is said in the notes and logged, and does not fail the call", async () => {
    const logged: string[] = [];
    const a = ae({
      show: () => {
        throw new BridgeError({ kind: "evalscript_error", message: "no layer" });
      },
    });
    (a.ctx as { log?: (l: string, m: string) => void }).log = (_l, m) => logged.push(m);
    const { value, notes } = await writeScope(a.ctx, "ae_test", async () => {
      await frame(a.ctx, 0);
      return 5;
    });
    expect(value).toBe(5);
    expect(notes.join(" ")).toMatch(/could not be switched on again/);
    expect(logged.join(" ")).toMatch(/could not be switched on again/);
  });

  it("repairStaleDraft sends the sessions that are running now, and says what it did", async () => {
    const { ctx, sent } = ae({ show: { shown: 5, failed: 0 } });
    let during: string | null = null;
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
      during = await repairStaleDraft(ctx, "op2", 7, "ae_screen_draft");
    });
    const repair = sent.find((s) => s.fn === "screendraftShow" && s.args.label?.startsWith("Show screen draft again (left"))!;
    expect(repair.args.session).toBeUndefined();
    expect(repair.args.active_sessions).toHaveLength(1);
    expect(during).toMatch(/left switched off by an earlier call that did not finish/);
    const none = ae({ show: { shown: 0, failed: 0 } });
    expect(await repairStaleDraft(none.ctx, "op3", 7, "ae_screen_draft")).toBeNull();
  });

  it("withDraftHidden hides before the render it wraps", async () => {
    const { ctx, names } = ae();
    let hidBefore = false;
    await writeScope(ctx, "ae_test", async () => {
      await withDraftHidden(ctx, 7, "ae_test", "op", async () => {
        hidBefore = names().includes("screendraftHide");
      });
    });
    expect(hidBefore).toBe(true);
  });

  it("a write call's hide and show are mutating evalScripts; the scan and the renders are not", async () => {
    const { ctx, sent } = ae();
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
    });
    expect(sent.filter((s) => s.fn === "screendraftHide" || s.fn === "screendraftShow").map((s) => s.mutates)).toEqual([true, true]);
    expect(sent.find((s) => s.fn === "snapshotFrame")!.mutates).toBe(false);
    expect(sent.some((s) => s.fn === "screendraftScan")).toBe(false);
  });

  it("repairStaleDraft is a write: its evalScript is mutating", async () => {
    const { ctx, sent } = ae();
    await repairStaleDraft(ctx, "op2", 7, "ae_screen_draft");
    expect(sent.map((s) => [s.fn, s.mutates])).toEqual([["screendraftShow", true]]);
  });

  it("the show is given the layers the hide returned, and the session", async () => {
    const hidden = [
      { comp_id: 70, id: 3 },
      { comp_id: 71, id: 9 },
    ];
    const { ctx, sent } = ae({ hide: { found: 2, hidden: 2, stale: 0, already: 0, user_off: 0, failed: 0, layers: hidden } });
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
    });
    const hide = sent.find((s) => s.fn === "screendraftHide")!;
    const show = sent.find((s) => s.fn === "screendraftShow")!;
    expect(show.args.layers).toEqual(hidden);
    expect(show.args.session).toBe(hide.args.session);
  });

  it("a hide that failed sends the show without a list, so the host walks the comp", async () => {
    const a = ae({
      hide: () => {
        throw new BridgeError({ kind: "evalscript_error", message: "boom" });
      },
    });
    await writeScope(a.ctx, "ae_test", async () => {
      await frame(a.ctx, 0);
    });
    expect(a.sent.find((s) => s.fn === "screendraftShow")!.args.layers).toBeUndefined();
  });

  it("a write call under quarantine refuses at the hide: nothing is rendered or sent after it", async () => {
    const { ctx, names } = ae({ quarantined: true });
    await expect(
      writeScope(ctx, "ae_test", async () => {
        await frame(ctx, 0);
      })
    ).rejects.toBeInstanceOf(QuarantineBlockedError);
    expect(names()).toEqual([]);
  });

  it("the show never asks the quarantine: a call that was quarantined after its hide still switches the draft on", async () => {
    const { ctx, names, setQuarantined } = ae();
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
      setQuarantined(true);
    });
    expect(names()).toEqual(["screendraftHide", "snapshotFrame", "screendraftShow"]);
  });

  describe("a read-only call", () => {
    const hit = { comp_id: 70, comp_name: "Inner", root_comp_id: 7, layers: [] };

    it("sends no hide, no show and no mutating evalScript, and looks once per comp", async () => {
      const { ctx, sent } = ae({ scan: { hits: [] } });
      await runDraftScope(ctx, "ae_test", async () => {
        await frame(ctx, 0, {}, 7);
        await frame(ctx, 1, {}, 7);
        await frame(ctx, 2, {}, 8);
        await frame(ctx, 3, {}, 7);
      });
      expect(sent.filter((s) => s.fn === "screendraftScan").map((s) => s.args.comp_ids)).toEqual([[7], [8]]);
      expect(sent.some((s) => s.fn === "screendraftHide" || s.fn === "screendraftShow")).toBe(false);
      expect(sent.filter((s) => s.mutates === true)).toEqual([]);
      expect(sent.filter((s) => s.fn === "snapshotFrame")).toHaveLength(4);
    });

    it("carries the screen_draft_visible warning when the scan finds a draft, and none when it finds none", async () => {
      const found = ae({ scan: { hits: [hit] } });
      const r = await runDraftScope(found.ctx, "ae_test", async () => {
        await frame(found.ctx, 0);
        await frame(found.ctx, 1);
      });
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]).toMatchObject({ code: "screen_draft_visible", comps: [{ comp_id: 70, comp_name: "Inner", measured_comp_id: 7 }] });
      expect(r.warnings[0].message).toMatch(/ae_screen_draft with action remove \(comp_id 70\)/);
      expect(r.warnings[0].message).toMatch(/corners_from_draft/);
      expect(r.warnings[0].message).not.toMatch(/isolate_layers/);
      const none = ae({ scan: { hits: [] } });
      expect((await runDraftScope(none.ctx, "ae_test", async () => frame(none.ctx, 0))).warnings).toEqual([]);
    });

    it("says that rendering only the plate leaves the draft out when the tool has isolate_layers", async () => {
      const { ctx } = ae({ scan: { hits: [hit] } });
      const r = await runDraftScope(ctx, "ae_test", async () => frame(ctx, 0), { isolate: true });
      expect(r.warnings[0].message).toMatch(/isolate_layers/);
    });

    it("a frame made for the user to look at is not scanned", async () => {
      const { ctx, names } = ae();
      await runDraftScope(ctx, "ae_snapshot_frame", async () => frame(ctx, 0, { showDraft: true }));
      expect(names()).toEqual(["snapshotFrame"]);
    });

    it("a render after the call returned (a background job) sends nothing extra", async () => {
      const { ctx, names } = ae({ scan: { hits: [hit] } });
      let job!: Promise<unknown>;
      await runDraftScope(ctx, "ae_job", async () => {
        job = (async () => {
          await Promise.resolve();
          await new Promise((r) => setTimeout(r, 5));
          await frame(ctx, 0);
        })();
      });
      await job;
      expect(names()).toEqual(["snapshotFrame"]);
    });

    it("a scan that fails does not stop the render and is said in the notes; a scan that times out does stop it", async () => {
      const a = ae();
      const bridge = a.ctx.bridge as unknown as { evalRaw: (p: { script: string }) => Promise<unknown> };
      const inner = bridge.evalRaw;
      bridge.evalRaw = async (p) => {
        if (p.script.includes("screendraftScan")) throw new BridgeError({ kind: "evalscript_error", message: "no function" });
        return inner(p);
      };
      const r = await runDraftScope(a.ctx, "ae_test", async () => frame(a.ctx, 0));
      expect(r.notes.join(" ")).toMatch(/could not be checked/);
      bridge.evalRaw = async (p) => {
        if (p.script.includes("screendraftScan")) throw new BridgeError({ kind: "timeout", message: "timed out" });
        return inner(p);
      };
      await expect(runDraftScope(a.ctx, "ae_test", async () => frame(a.ctx, 0))).rejects.toThrow(/timed out/);
    });
  });

  it("staleHiddenRoles lists the switched-off layers marked by a session that is not running", async () => {
    const { ctx } = ae();
    const mark = (by: string) => `Chroma AE MCP: ae_screen_draft UL {"at":[1,2],"hidden_by_tool":{"at":5,"by":"${by}","was_locked":false}}`;
    const layers = {
      UL: { enabled: false, comment: mark("old-1") },
      UR: { enabled: true, comment: mark("old-1") },
      LR: { enabled: false, comment: "Chroma AE MCP: ae_screen_draft LR {}" },
    };
    expect(staleHiddenRoles(ctx, layers)).toEqual(["UL"]);
    let during: string[] = [];
    await writeScope(ctx, "ae_test", async () => {
      await frame(ctx, 0);
      const live = activeDraftSessions(ctx)[0];
      during = staleHiddenRoles(ctx, { UL: { enabled: false, comment: mark(live) } });
    });
    expect(during).toEqual([]);
  });
});
