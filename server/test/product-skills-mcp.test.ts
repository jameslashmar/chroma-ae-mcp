/**
 * Product skills over MCP: the modern revision serves them next to the built-in skills; the legacy
 * revisions never see them. Through handleRpc, with a ToolContext whose cep is a FakeCepBus.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { getMcpSkill, listMcpSkillResources, listMcpSkills } from "../src/guidance/mcp-skills.js";
import { CACHE_TTL_MS } from "../src/mcp-modern.js";
import { handleRpc } from "../src/mcp-rpc.js";
import { createPanelMcp } from "../src/panel-entry.js";
import { getProductSkill, productSkillEntries, productSkillResources, readProductSkillFile } from "../src/products/skills.js";
import { installProductRuntime, productRuntime, type ProductRuntime } from "../src/products/runtime.js";
import type { CepExtensionInfo, ToolContext } from "../src/tools/common.js";
import { FakeCepBus } from "./support/fake-cep-bus.js";

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-product");
const PANEL = "com.chroma.test.fakegulp.panel";
const BACKGROUND = "com.chroma.test.fakegulp.background";
const SKILL = "fake-gulp-import-shot";
const SKILL_URI = `skill://${SKILL}/SKILL.md`;
const REF_URI = `skill://${SKILL}/references/aovs.md`;

const V = "io.modelcontextprotocol/protocolVersion";
const CAPS = "io.modelcontextprotocol/clientCapabilities";
const INFO = "io.modelcontextprotocol/clientInfo";

const dirs: string[] = [];
const buses: FakeCepBus[] = [];
const runtimes: ProductRuntime[] = [];
afterEach(() => {
  for (const b of buses.splice(0)) b.dispose();
  for (const r of runtimes.splice(0)) r.dispose();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-pskills-"));
  dirs.push(d);
  return d;
};

function modern(id: number, method: string, params: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: { ...params, _meta: { [V]: "2026-07-28", [CAPS]: {}, [INFO]: { name: "Test Client", version: "1" } } },
  };
}
const legacy = (id: number, method: string, params?: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

function exts(base: string): CepExtensionInfo[] {
  return [PANEL, BACKGROUND].map((id) => ({ id, name: id, basePath: base }));
}

function makeCtx(opts: { base?: string | null; recheckMs?: number } = {}): { ctx: ToolContext; bus: FakeCepBus | null } {
  const base = opts.base === undefined ? FIXTURE : opts.base;
  const bus = base === null ? null : new FakeCepBus({ extensions: exts(base) });
  if (bus) buses.push(bus);
  const mcp = createPanelMcp({
    dataDir: tmp(),
    watchAssets: false,
    sessionTracking: false,
    evalScript: async () => ({ ok: true, result: {}, durationMs: 1 }),
    ...(bus ? { cep: bus } : {}),
  });
  if (bus && opts.recheckMs !== undefined) runtimes.push(installProductRuntime(bus, { recheckMs: opts.recheckMs }));
  return { ctx: mcp.ctx, bus };
}

async function rpc(ctx: ToolContext, msg: unknown): Promise<any> {
  return await handleRpc(msg, ctx, {});
}

const fixtureText = (rel: string): string => fs.readFileSync(path.join(FIXTURE, "mcp", "skills", SKILL, rel), "utf8");

describe("modern skills/list", () => {
  it("lists the seven built-ins and the product skill, sorted by name", async () => {
    const { ctx } = makeCtx();
    const res = await rpc(ctx, modern(1, "skills/list"));
    const names: string[] = res.result.skills.map((s: any) => s.frontmatter.name);
    const builtin = listMcpSkills().map((s) => s.frontmatter.name);
    expect(builtin).toHaveLength(7);
    expect(names).toEqual([...builtin, SKILL].sort());
    expect(names).toContain(SKILL);
    expect(res.result.resultType).toBe("complete");
    expect(res.result.cacheScope).toBe("public");
  });

  it("carries the product frontmatter unchanged and a manifest of both files that matches what resources/read returns", async () => {
    const { ctx } = makeCtx();
    const res = await rpc(ctx, modern(1, "skills/list"));
    const entry = res.result.skills.find((s: any) => s.uri === SKILL_URI);
    expect(entry.frontmatter).toEqual({
      name: SKILL,
      description: expect.stringContaining("Import a rendered shot into After Effects with Fake Gulp"),
    });
    expect(entry.resources.map((r: any) => r.uri)).toEqual([SKILL_URI, REF_URI]);
    for (const r of entry.resources) {
      const read = await rpc(ctx, modern(2, "resources/read", { uri: r.uri }));
      const text: string = read.result.contents[0].text;
      expect(r.size).toBe(Buffer.byteLength(text, "utf8"));
      const { createHash } = await import("node:crypto");
      expect(r.digest).toBe(`sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`);
    }
  });

  it("keeps the built-in entries exactly as the built-in functions return them", async () => {
    const { ctx } = makeCtx();
    const res = await rpc(ctx, modern(1, "skills/list"));
    const builtinOnly = res.result.skills.filter((s: any) => s.uri !== SKILL_URI);
    expect(builtinOnly).toEqual(listMcpSkills());
  });

  it("caches a list that holds product skills only briefly", async () => {
    const { ctx } = makeCtx();
    const res = await rpc(ctx, modern(1, "skills/list"));
    expect(res.result.ttlMs).toBeLessThan(CACHE_TTL_MS);
    expect(res.result.ttlMs).toBeGreaterThan(0);
  });
});

describe("modern skills/get and resources/read", () => {
  it("serves the product skill and its reference file", async () => {
    const { ctx } = makeCtx();
    const get = await rpc(ctx, modern(1, "skills/get", { uri: SKILL_URI }));
    expect(get.result.skill.uri).toBe(SKILL_URI);
    expect(get.result.skill.frontmatter.name).toBe(SKILL);
    expect(get.result.skill.resources).toHaveLength(2);

    const skillFile = await rpc(ctx, modern(2, "resources/read", { uri: SKILL_URI }));
    expect(skillFile.result.contents).toEqual([{ uri: SKILL_URI, mimeType: "text/markdown", text: fixtureText("SKILL.md") }]);
    const ref = await rpc(ctx, modern(3, "resources/read", { uri: REF_URI }));
    expect(ref.result.contents).toEqual([{ uri: REF_URI, mimeType: "text/markdown", text: fixtureText("references/aovs.md") }]);
  });

  it("a product file the manifest does not list is -32602", async () => {
    const { ctx } = makeCtx();
    for (const uri of [`skill://${SKILL}/references/nope.md`, `skill://${SKILL}/SKILL.md/`, `skill://${SKILL}/../x.md`, "skill://fake-gulp/SKILL.md", `skill://${SKILL}`]) {
      const res = await rpc(ctx, modern(1, "resources/read", { uri }));
      expect(res.error).toMatchObject({ code: -32602, data: { uri } });
    }
    const get = await rpc(ctx, modern(2, "skills/get", { uri: `skill://${SKILL}/references/aovs.md` }));
    expect(get.error.code).toBe(-32602); // only a SKILL.md uri names a skill
    const missing = await rpc(ctx, modern(3, "skills/get", { uri: "skill://nope/SKILL.md" }));
    expect(missing.error).toMatchObject({ code: -32602, data: { uri: "skill://nope/SKILL.md" } });
  });

  it("built-in files still read as before", async () => {
    const { ctx } = makeCtx();
    const first = listMcpSkills()[0];
    const res = await rpc(ctx, modern(1, "resources/read", { uri: first.uri }));
    expect(res.result.contents[0].uri).toBe(first.uri);
    expect(getMcpSkill(first.uri)).toBeDefined();
  });
});

describe("modern resources/list", () => {
  it("ends with the product skill files: SKILL.md named and described from the frontmatter, the reference titled from its heading", async () => {
    const { ctx } = makeCtx();
    const res = await rpc(ctx, modern(1, "resources/list"));
    const all = res.result.resources;
    const builtin = listMcpSkillResources();
    expect(all.slice(0, builtin.length)).toEqual(builtin);
    const tail = all.slice(builtin.length);
    expect(tail.map((r: any) => r.uri)).toEqual([SKILL_URI, REF_URI]);
    expect(tail[0]).toMatchObject({
      name: SKILL,
      description: expect.stringContaining("Fake Gulp"),
      mimeType: "text/markdown",
      size: Buffer.byteLength(fixtureText("SKILL.md"), "utf8"),
    });
    expect(tail[1]).toEqual({
      uri: REF_URI,
      name: "references/aovs.md",
      title: "Passes and AOVs",
      mimeType: "text/markdown",
      size: Buffer.byteLength(fixtureText("references/aovs.md"), "utf8"),
    });
    expect(res.result.ttlMs).toBeLessThan(CACHE_TTL_MS);
  });
});

describe("the legacy revisions", () => {
  it("see no product skill anywhere", async () => {
    const { ctx } = makeCtx();
    const { ctx: bare } = makeCtx({ base: null });
    const list = await rpc(ctx, legacy(1, "resources/list"));
    const listBare = await rpc(bare, legacy(1, "resources/list"));
    expect(list.result).toEqual(listBare.result);
    expect(JSON.stringify(list.result)).not.toContain("skill://");

    const read = await rpc(ctx, legacy(2, "resources/read", { uri: SKILL_URI }));
    expect(read.error).toMatchObject({ code: -32002 });
    const readRef = await rpc(ctx, legacy(3, "resources/read", { uri: REF_URI }));
    expect(readRef.error).toMatchObject({ code: -32002 });

    // the modern-only methods are refused without the modern _meta, whatever the skills are
    const sl = await rpc(ctx, legacy(4, "skills/list"));
    expect(sl.error).toBeDefined();
    expect(JSON.stringify(sl)).not.toContain(SKILL);
  });

  it("a legacy _meta version is legacy too", async () => {
    const { ctx } = makeCtx();
    const msg = { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: SKILL_URI, _meta: { [V]: "2025-06-18" } } };
    const res = await rpc(ctx, msg);
    expect(res.error).toBeDefined();
  });
});

describe("without ctx.cep", () => {
  it("everything is exactly as before", async () => {
    const { ctx } = makeCtx({ base: null });
    expect(ctx.cep).toBeUndefined();
    const list = await rpc(ctx, modern(1, "skills/list"));
    expect(list.result.skills).toEqual(listMcpSkills());
    expect(list.result.ttlMs).toBe(CACHE_TTL_MS);
    const resources = await rpc(ctx, modern(2, "resources/list"));
    expect(resources.result.resources).toEqual(listMcpSkillResources());
    expect(resources.result.ttlMs).toBe(CACHE_TTL_MS);
    const get = await rpc(ctx, modern(3, "skills/get", { uri: SKILL_URI }));
    expect(get.error.code).toBe(-32602);
    const read = await rpc(ctx, modern(4, "resources/read", { uri: SKILL_URI }));
    expect(read.error.code).toBe(-32602);
  });

  it("the skills.ts functions answer empty", async () => {
    const { ctx } = makeCtx({ base: null });
    expect(await productSkillEntries(ctx)).toEqual([]);
    expect(await productSkillResources(ctx)).toEqual([]);
    expect(await getProductSkill(ctx, SKILL_URI)).toBeUndefined();
    expect(await readProductSkillFile(ctx, SKILL_URI)).toBeUndefined();
    expect(productRuntime(ctx)).toBeNull();
  });

  it("they never throw on a bridge that throws", async () => {
    const { ctx, bus } = makeCtx();
    bus!.listExtensions = () => {
      throw new Error("boom");
    };
    expect(await productSkillEntries(ctx)).toEqual([]);
    const res = await rpc(ctx, modern(1, "skills/list"));
    expect(res.result.skills).toEqual(listMcpSkills());
  });
});

describe("a product that changes while the server runs", () => {
  it("re-reads the skills after recheckMs when the product's version changes", async () => {
    const parent = tmp();
    const base = path.join(parent, "fake-product");
    fs.cpSync(FIXTURE, base, { recursive: true });
    const { ctx } = makeCtx({ base, recheckMs: 0 });

    const before = await rpc(ctx, modern(1, "skills/list"));
    const e1 = before.result.skills.find((s: any) => s.uri === SKILL_URI);

    // The product is updated: new version in actions.json and an edited SKILL.md.
    const manifestPath = path.join(base, "mcp", "actions.json");
    const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...m, version: "2.3.10" }, null, 2));
    const skillPath = path.join(base, "mcp", "skills", SKILL, "SKILL.md");
    fs.appendFileSync(skillPath, "\nNew in 2.3.10.\n");

    const after = await rpc(ctx, modern(2, "skills/list"));
    const e2 = after.result.skills.find((s: any) => s.uri === SKILL_URI);
    expect(e2.resources[0].digest).not.toBe(e1.resources[0].digest);
    const read = await rpc(ctx, modern(3, "resources/read", { uri: SKILL_URI }));
    expect(read.result.contents[0].text).toContain("New in 2.3.10.");

    // The product's skill is removed: it disappears from every modern answer.
    fs.rmSync(path.join(base, "mcp", "skills", SKILL), { recursive: true });
    const gone = await rpc(ctx, modern(4, "skills/list"));
    expect(gone.result.skills).toEqual(listMcpSkills());
    expect(gone.result.ttlMs).toBe(CACHE_TTL_MS);
  });

  it("does not re-read inside recheckMs (default 2 s)", async () => {
    const parent = tmp();
    const base = path.join(parent, "fake-product");
    fs.cpSync(FIXTURE, base, { recursive: true });
    const { ctx } = makeCtx({ base });
    const a = await rpc(ctx, modern(1, "resources/read", { uri: SKILL_URI }));
    fs.appendFileSync(path.join(base, "mcp", "skills", SKILL, "SKILL.md"), "\nLater.\n");
    const b = await rpc(ctx, modern(2, "resources/read", { uri: SKILL_URI }));
    expect(b.result.contents[0].text).toBe(a.result.contents[0].text);
  });
});

describe("hostile product text", () => {
  it("titles a reference from its first heading without a quadratic regex on a long line of spaces", async () => {
    const base = path.join(tmp(), "bundle");
    fs.cpSync(FIXTURE, base, { recursive: true });
    const ref = path.join(base, "mcp", "skills", SKILL, "references", "aovs.md");
    fs.writeFileSync(ref, "# " + " ".repeat(1_500_000) + "x\n");
    const { ctx } = makeCtx({ base });
    const started = Date.now();
    const list = await productSkillResources(ctx);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(list.find((r) => r.uri === REF_URI)?.title).toBe("x");
  });
});

describe("one ttl for everything that comes from a product skill", () => {
  it("skills/get and resources/read of a product skill use the ttl of skills/list and resources/list", async () => {
    const { ctx } = makeCtx();
    const list = await rpc(ctx, modern(1, "skills/list"));
    const resources = await rpc(ctx, modern(2, "resources/list"));
    expect(list.result.ttlMs).toBeLessThan(CACHE_TTL_MS);
    expect(resources.result.ttlMs).toBe(list.result.ttlMs);
    const get = await rpc(ctx, modern(3, "skills/get", { uri: SKILL_URI }));
    expect(get.result.skill.uri).toBe(SKILL_URI);
    expect(get.result.ttlMs).toBe(list.result.ttlMs);
    for (const uri of [SKILL_URI, REF_URI]) {
      const read = await rpc(ctx, modern(4, "resources/read", { uri }));
      expect(read.result.contents[0].uri).toBe(uri);
      expect(read.result.ttlMs).toBe(list.result.ttlMs);
    }
  });

  it("a built-in skill keeps the default ttl on skills/get and resources/read", async () => {
    const { ctx } = makeCtx();
    const uri = listMcpSkills()[0].uri;
    const get = await rpc(ctx, modern(1, "skills/get", { uri }));
    expect(get.result.ttlMs).toBe(CACHE_TTL_MS);
    const read = await rpc(ctx, modern(2, "resources/read", { uri }));
    expect(read.result.ttlMs).toBe(CACHE_TTL_MS);
  });
});
