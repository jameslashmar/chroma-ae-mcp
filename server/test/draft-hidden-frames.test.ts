/**
 * The screen draft (ae_screen_draft: guide layers) shows in saveFrameToPng frames, and its outline is a strong straight line
 * that does not move with the plate. A frame a tool renders to measure the picture is therefore rendered with the draft's layers
 * switched off (hide_draft); only a frame made for the user to look at leaves it in (showDraft).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

/** A bridge that writes a fresh PNG for each snapshotFrame (the first one stale when `stale`) and keeps every call's arguments. */
function ae(stale = false) {
  const sent: Array<Record<string, unknown>> = [];
  const ctx = {
    bridge: {
      evalRaw: async ({ script }: { script: string }) => {
        const args = JSON.parse(script.slice(script.indexOf("(") + 1, -1));
        const n = sent.push(args) - 1;
        fs.writeFileSync(args.output_path, PNG_BYTES);
        if (stale && n === 0) {
          const old = new Date(Date.now() - 60_000);
          fs.utimesSync(args.output_path, old, old);
        }
        return { result: {} };
      },
    },
  } as unknown as ToolContext;
  return { ctx, sent };
}

describe("captureCompFrame and the screen draft", { timeout: 20000 }, () => {
  it("renders with the draft switched off by default", async () => {
    const { ctx, sent } = ae();
    await captureCompFrame({ ctx, opId: "op", compId: 7, time: 1, frameIndex: 0, framesDir: dir });
    expect(sent).toHaveLength(1);
    expect(sent[0].hide_draft).toBe(true);
  });

  it("asks for the draft to stay in a frame made for the user to see", async () => {
    const { ctx, sent } = ae();
    await captureCompFrame({ ctx, opId: "op", compId: 7, time: 1, frameIndex: 0, framesDir: dir, showDraft: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].hide_draft).toBeUndefined();
  });

  it("keeps the draft off in the retry of a stale frame too", async () => {
    const { ctx, sent } = ae(true);
    await captureCompFrame({ ctx, opId: "op", compId: 7, time: 1, frameIndex: 0, framesDir: dir, waitMs: 100 });
    expect(sent).toHaveLength(2);
    expect(sent.map((s) => s.hide_draft)).toEqual([true, true]);
  });
});
