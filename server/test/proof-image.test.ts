/**
 * Proof images: proofImagePart limits, formatToolResponse, and that the image part travels through
 * the result envelope, idempotency, the usage log's size count and the HTTP/JSON-RPC path.
 * (The stdio relay is checked in stdio-relay.test.ts.)
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { resetIdempotency } from "../src/idempotency.js";
import { handleRpc } from "../src/mcp-rpc.js";
import { attachImages, PROOF_IMAGE_MAX_BYTES, proofImagePart, takeImages } from "../src/proof-image.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { callTool } from "../src/tool-call.js";
import { formatToolResponse, type ToolContext, type ToolDefinition } from "../src/tools/common.js";
import { ALL_TOOLS } from "../src/tools/registry.js";
import { resultCharsOf } from "../src/usage-log.js";

let dir = "";
beforeEach(() => {
  resetIdempotency();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-proof-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A PNG file: flat grey, or noise (does not compress, so it is big). */
function png(name: string, w: number, h: number, noise = false): string {
  const img = new PNG({ width: w, height: h });
  for (let i = 0; i < img.data.length; i += 4) {
    const v = noise ? crypto.randomBytes(1)[0] : 128;
    img.data[i] = v;
    img.data[i + 1] = noise ? crypto.randomBytes(1)[0] : 128;
    img.data[i + 2] = noise ? crypto.randomBytes(1)[0] : 128;
    img.data[i + 3] = 255;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, PNG.sync.write(img));
  return file;
}

describe("proofImagePart", () => {
  it("returns the PNG as a base64 image part when it is small", () => {
    const file = png("small.png", 64, 48);
    const part = proofImagePart(file);
    expect(part).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(part!.data, "base64").equals(fs.readFileSync(file))).toBe(true);
  });

  it("accepts a long edge of exactly 1024 and refuses 1025", () => {
    expect(proofImagePart(png("e1024.png", 1024, 4))).not.toBeNull();
    expect(proofImagePart(png("e1025.png", 4, 1025))).toBeNull();
  });

  it("refuses a PNG over about 300 KB", () => {
    const big = png("noise.png", 400, 400, true);
    expect(fs.statSync(big).size).toBeGreaterThan(PROOF_IMAGE_MAX_BYTES);
    expect(proofImagePart(big)).toBeNull();
  });

  it("returns null for a missing file, an empty file, a non-PNG and a bad argument, and never throws", () => {
    const empty = path.join(dir, "empty.png");
    fs.writeFileSync(empty, "");
    const text = path.join(dir, "text.png");
    fs.writeFileSync(text, "not a png at all, just text that is long enough to read a header from");
    expect(proofImagePart(path.join(dir, "nope.png"))).toBeNull();
    expect(proofImagePart(empty)).toBeNull();
    expect(proofImagePart(text)).toBeNull();
    expect(proofImagePart(undefined)).toBeNull();
    expect(proofImagePart("")).toBeNull();
    expect(proofImagePart(dir)).toBeNull();
  });
});

describe("formatToolResponse and attachImages", () => {
  it("puts the JSON text first and the images after; no images changes nothing", () => {
    const part = proofImagePart(png("a.png", 8, 8))!;
    const r = formatToolResponse({ ok: true }, [part]);
    expect(r.content).toHaveLength(2);
    expect(r.content[0]).toEqual({ type: "text", text: '{"ok":true}' });
    expect(r.content[1]).toEqual(part);
    expect(formatToolResponse({ ok: true }).content).toHaveLength(1);
    expect(formatToolResponse({ ok: true }, []).content).toHaveLength(1);
  });

  it("resultCharsOf counts text parts only", () => {
    const part = proofImagePart(png("b.png", 8, 8))!;
    const r = formatToolResponse({ ok: true }, [part]);
    expect(resultCharsOf(r)).toBe('{"ok":true}'.length);
  });

  it("attachImages returns the same object and keeps at most four parts", () => {
    const part = proofImagePart(png("c.png", 8, 8))!;
    const o = { a: 1 };
    expect(attachImages(o, [part, part, part, part, part])).toBe(o);
    expect(takeImages(o)).toHaveLength(4);
    expect(takeImages({ a: 1 })).toEqual([]);
    expect(takeImages(null)).toEqual([]);
    const none = { b: 1 };
    attachImages(none, []);
    expect(takeImages(none)).toEqual([]);
  });
});

describe("an image part through callTool and the JSON-RPC path", () => {
  let seq = 0;
  let calls = 0;
  function ctx(): ToolContext {
    return { dataDir: dir, bridge: {} as never, queue: new SingleWriterQueue(), quarantine: new QuarantineStore(path.join(dir, "q.json")) };
  }
  async function withFake<T>(fn: (name: string) => Promise<T>): Promise<T> {
    const name = `ae_zz_proof_${++seq}`;
    const file = png(`proof-${seq}.png`, 32, 32);
    const tool: ToolDefinition<any> = {
      name,
      description: "t",
      schema: z.object({ expect: z.object({ project_path: z.string() }) }),
      handler: async () => {
        calls++;
        const part = proofImagePart(file);
        return attachImages({ applied: true, proof_path: file }, part ? [part] : []);
      },
    };
    ALL_TOOLS.push(tool);
    try {
      return await fn(name);
    } finally {
      ALL_TOOLS.splice(ALL_TOOLS.indexOf(tool), 1);
    }
  }
  const E = { expect: { project_path: "<unsaved>" } };

  it("the envelope keeps the image after the text, and the text is still the envelope", async () => {
    await withFake(async (name) => {
      const r = await callTool(name, E, ctx());
      expect(r.content).toHaveLength(2);
      expect(r.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
      const body = JSON.parse((r.content[0] as { text: string }).text);
      expect(body).toMatchObject({ ok: true, applied: true, outcome: "applied" });
      expect(body.proof_path).toMatch(/proof-\d+\.png$/);
    });
  });

  it("an idempotent resend returns the image too, and writes once", async () => {
    calls = 0;
    await withFake(async (name) => {
      const c = ctx();
      const first = await callTool(name, { ...E, idempotency_key: "p1" }, c);
      const second = await callTool(name, { ...E, idempotency_key: "p1" }, c);
      expect(calls).toBe(1);
      expect(second.content[1]).toEqual(first.content[1]);
      expect(JSON.parse((second.content[0] as { text: string }).text).idempotent_replay).toBe(true);
    });
  });

  it("tools/call over JSON-RPC (the HTTP path) delivers the image part unchanged", async () => {
    await withFake(async (name) => {
      const res: any = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: E } }, ctx());
      expect(res.result.content).toHaveLength(2);
      expect(res.result.content[1].type).toBe("image");
      expect(res.result.content[1].data.length).toBeGreaterThan(10);
      // and survives being serialised as the HTTP body is
      expect(JSON.parse(JSON.stringify(res)).result.content[1]).toEqual(res.result.content[1]);
    });
  });
});
