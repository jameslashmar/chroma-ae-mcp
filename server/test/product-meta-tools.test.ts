/**
 * Product actions in the meta-tools: `<product>.<action>` entries in ae_search_tools,
 * ae_get_tool_schema and ae_invoke_tool, the `products` group, and the Products section of
 * ae_diagnostics. A FakeCepBus points at the fake-product fixture; ae_product_call is replaced by a
 * recording fake (the real one is src/tools/ext/products.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callMetaTool } from "../src/meta-tools.js";
import { productActionTools, productCallArguments, isProductActionName, findProductActionTool } from "../src/products/action-entries.js";
import { installProductRuntime, type ProductRuntime } from "../src/products/runtime.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { SettingsStore } from "../src/settings.js";
import { PanelHost } from "../src/panel-host.js";
import { rankTools, groupOf, groupCounts, TOOL_GROUPS } from "../src/toolsets.js";
import { listedTools } from "../src/tool-families.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, toolInputSchema, type ToolContext, type ToolDefinition } from "../src/tools/common.js";
import { IDEMPOTENCY_KEY_PROPERTY } from "../src/write-tools.js";
import { writeDiagnostics } from "../src/tools/ext/diagnostics.js";
import { ALL_TOOLS } from "../src/tools/registry.js";
import { FakeCepBus } from "./support/fake-cep-bus.js";

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-product");
const EXPECT = { project_path: "<unsaved>" };

const calls: Array<Record<string, unknown>> = [];
const fakeProductCall: ToolDefinition<any> = {
  name: "ae_product_call",
  description: "fake ae_product_call",
  schema: z
    .object({
      product: z.string(),
      action: z.string(),
      args: z.record(z.unknown()).optional(),
      expect: ExpectSchema.optional(),
      timeout_ms: z.number().optional(),
    })
    .strict(),
  handler: async (a) => {
    calls.push(a as Record<string, unknown>);
    return { ok: true };
  },
};

const buses: FakeCepBus[] = [];
const runtimes: ProductRuntime[] = [];
const dirs: string[] = [];
let registered = false;

function install(): void {
  if (registered) return;
  ALL_TOOLS.push(fakeProductCall);
  registered = true;
}
beforeEach(() => {
  calls.length = 0;
  install();
});
afterEach(() => {
  if (registered) {
    ALL_TOOLS.splice(ALL_TOOLS.indexOf(fakeProductCall), 1);
    registered = false;
  }
  for (const b of buses.splice(0)) b.dispose();
  for (const r of runtimes.splice(0)) r.dispose();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function plainCtx(cep?: FakeCepBus): ToolContext {
  const boom = () => {
    throw new Error("the bridge must not be called");
  };
  return {
    bridge: { newOpId: boom, evalRaw: boom, callHost: boom, health: boom } as unknown as ToolContext["bridge"],
    queue: { run: boom, acquire: boom } as unknown as ToolContext["queue"],
    quarantine: { assertClear: boom, list: boom, add: boom } as unknown as ToolContext["quarantine"],
    ...(cep ? { cep } : {}),
  };
}

function fixtureBus(): FakeCepBus {
  const mk = (id: string) => ({ id, name: id, basePath: FIXTURE });
  const bus = new FakeCepBus({ extensions: [mk("com.chroma.test.fakegulp.panel"), mk("com.chroma.test.fakegulp.background")] });
  buses.push(bus);
  runtimes.push(installProductRuntime(bus, { recheckMs: 0 }));
  return bus;
}

const body = (r: any): any => JSON.parse(r.content[0].text);
const search = async (ctx: ToolContext, args: Record<string, unknown>) => body(await callMetaTool("ae_search_tools", args, ctx));
const schemaOf = async (ctx: ToolContext, args: Record<string, unknown>) => callMetaTool("ae_get_tool_schema", args, ctx);
const invoke = (ctx: ToolContext, name: string, args?: Record<string, unknown>) =>
  callMetaTool("ae_invoke_tool", { name, ...(args ? { arguments: args } : {}) }, ctx);

describe("action entries", () => {
  it("one entry per fixture action, with the documented shape", async () => {
    const ctx = plainCtx(fixtureBus());
    const entries = await productActionTools(ctx);
    expect(entries.map((e) => e.name).sort()).toEqual(["fake_gulp.import_shot", "fake_gulp.scan_folder"]);
    const w = entries.find((e) => e.name === "fake_gulp.import_shot")!;
    expect(w).toMatchObject({ product: "fake_gulp", action: "import_shot", writes: true, productName: "Fake Gulp", version: "2.2.0" });
    expect(w.description).toContain("Fake Gulp 2.2.0: Import a shot.");
    expect(w.description).toContain("Runs in Fake Gulp's own panel through ae_product_call;");
    expect(w.description).toContain("may take several undo steps");
    expect(w.description.endsWith(AGENT_SAFETY_GUIDANCE)).toBe(true);
    const r = entries.find((e) => e.name === "fake_gulp.scan_folder")!;
    expect(r.description.endsWith("read-only.")).toBe(true);
    expect(r.description).not.toContain(AGENT_SAFETY_GUIDANCE);
    await expect(w.handler({}, ctx)).rejects.toThrow(/ae_invoke_tool/);
    // The cached discovery gives the same entry objects again.
    expect(await productActionTools(ctx)).toBe(entries);
  });

  it("is empty without a cep bridge or a runtime result, and never throws", async () => {
    expect(await productActionTools(plainCtx())).toEqual([]);
    const throwing = new FakeCepBus({ extensions: [] });
    buses.push(throwing);
    throwing.listExtensions = () => {
      throw new Error("no list");
    };
    expect(await productActionTools(plainCtx(throwing))).toEqual([]);
    expect(await findProductActionTool(plainCtx(), "fake_gulp.scan_folder")).toBeUndefined();
  });

  it("isProductActionName is a shape check", () => {
    for (const ok of ["gulp.scan_folder", "vox_mark.a1", "a.b"]) expect(isProductActionName(ok), ok).toBe(true);
    for (const bad of ["ae_status", "Gulp.x", "gulp.", ".x", "gulp.X", "a.b.c", "1a.b", "gulp. x", ""]) expect(isProductActionName(bad), bad).toBe(false);
  });

  it("productCallArguments maps the fields and refuses unknown ones with a hint", async () => {
    const ctx = plainCtx(fixtureBus());
    const t = (await findProductActionTool(ctx, "fake_gulp.import_shot"))!;
    expect(productCallArguments(t, { args: { folder: "X:/r" } })).toEqual({ ok: true, args: { product: "fake_gulp", action: "import_shot", args: { folder: "X:/r" } } });
    expect(productCallArguments(t, { args: { folder: "X:/r" }, expect: EXPECT, timeout_ms: 5000, idempotency_key: "k1" })).toEqual({
      ok: true,
      args: { product: "fake_gulp", action: "import_shot", args: { folder: "X:/r" }, expect: EXPECT, timeout_ms: 5000, idempotency_key: "k1" },
    });
    for (const bad of [{ folder: "X:/r" }, { args: "x" }, { timeout_ms: 5 }, { expect: {} }, { idempotency_key: "" }]) {
      const r = productCallArguments(t, bad as any);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) {
        expect(r.message.startsWith("Invalid arguments for fake_gulp.import_shot: ")).toBe(true);
        expect(r.message).toContain("`args`");
      }
    }
  });
});

describe("ae_search_tools", () => {
  it("ranks the fixture actions first for a query", async () => {
    const ctx = plainCtx(fixtureBus());
    const a = await search(ctx, { query: "scan a render folder" });
    expect(a.matches[0]).toMatchObject({ name: "fake_gulp.scan_folder", group: "products", call: "ae_invoke_tool", runs: "ae_product_call", writes: false });
    expect(typeof a.matches[0].score).toBe("number");
    expect(a.matches[0].summary).toContain("Fake Gulp 2.2.0");
    const b = await search(ctx, { query: "import shot" });
    expect(b.matches[0]).toMatchObject({ name: "fake_gulp.import_shot", writes: true });
  });

  it("filters by pattern and by group", async () => {
    const ctx = plainCtx(fixtureBus());
    const p = await search(ctx, { pattern: "^fake_gulp." });
    expect(p.matches.map((m: any) => m.name).sort()).toEqual(["fake_gulp.import_shot", "fake_gulp.scan_folder"]);
    const g = await search(ctx, { group: "products", limit: 20 });
    const names = g.matches.map((m: any) => m.name);
    expect(names).toEqual(expect.arrayContaining(["fake_gulp.import_shot", "fake_gulp.scan_folder", "ae_product_call"]));
    expect(await search(ctx, { query: "scan folder", group: "inspect" }).then((r) => r.matches.some((m: any) => m.name.startsWith("fake_gulp.")))).toBe(false);
  });

  it("detail schema carries the action's input schema", async () => {
    const ctx = plainCtx(fixtureBus());
    const r = await search(ctx, { pattern: "^fake_gulp.scan", detail: "schema" });
    expect(r.matches).toHaveLength(1);
    const schema = r.matches[0].inputSchema;
    expect(JSON.stringify(schema)).toContain("folder");
    expect(schema.required).toEqual(["args"]);
  });

  it("the empty call counts the actions in the products group", async () => {
    const ctx = plainCtx(fixtureBus());
    const r = await search(ctx, {});
    expect(r.product_actions).toBe(2);
    const products = r.groups.find((g: any) => g.group === "products");
    const own = listedTools().filter((t) => groupOf(t.name) === "products").length;
    expect(products.tools).toBe(own + 2);
    expect(r.groups.map((g: any) => g.group)).toEqual(Object.keys(TOOL_GROUPS));
  });

  it("rankTools with extra rebuilds the index when the extra tools change", async () => {
    const ctx = plainCtx(fixtureBus());
    const extra = await productActionTools(ctx);
    expect(rankTools("scan render folder", undefined, extra)[0].tool.name).toBe("fake_gulp.scan_folder");
    expect(rankTools("scan render folder").some((r) => r.tool.name.startsWith("fake_gulp."))).toBe(false);
    expect(rankTools("import shot", new Set(["fake_gulp.import_shot"]), extra).map((r) => r.tool.name)).toEqual(["fake_gulp.import_shot"]);
  });
});

describe("ae_get_tool_schema", () => {
  it("a write action: safety text, args schema, expect required", async () => {
    const ctx = plainCtx(fixtureBus());
    const r = body(await schemaOf(ctx, { name: "fake_gulp.import_shot" }));
    const t = r.tools[0];
    expect(t).toMatchObject({ name: "fake_gulp.import_shot", group: "products", call: "ae_invoke_tool", runs: "ae_product_call" });
    expect(t.description).toContain(AGENT_SAFETY_GUIDANCE);
    expect(t.inputSchema.required).toEqual(["args", "expect"]);
    expect(t.inputSchema.additionalProperties).toBe(false);
    expect(t.inputSchema.properties.args.properties.bit_depth.enum).toEqual(["recommended", "keep", 8, 16, 32]);
    expect(t.inputSchema.properties.args.required).toEqual(["folder"]);
    expect(t.inputSchema.properties.expect.properties.project_path).toBeDefined();
    expect(t.inputSchema.properties.idempotency_key).toEqual(IDEMPOTENCY_KEY_PROPERTY);
    expect(t.inputSchema.properties.timeout_ms.maximum).toBe(1_800_000);
  });

  it("a read action has no expect in required and no idempotency key", async () => {
    const ctx = plainCtx(fixtureBus());
    const t = body(await schemaOf(ctx, { names: ["fake_gulp.scan_folder", "ae_status"] })).tools;
    expect(t.map((x: any) => x.name)).toEqual(["fake_gulp.scan_folder", "ae_status"]);
    expect(t[0].inputSchema.required).toEqual(["args"]);
    expect(t[0].inputSchema.properties.idempotency_key).toBeUndefined();
    expect(t[0].description).not.toContain(AGENT_SAFETY_GUIDANCE);
  });

  it("an unknown product action is not found", async () => {
    const ctx = plainCtx(fixtureBus());
    const r: any = await schemaOf(ctx, { name: "fake_gulp.nope" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Unknown tool: fake_gulp.nope");
  });
});

describe("ae_invoke_tool", () => {
  it("runs ae_product_call with the mapped arguments", async () => {
    const ctx = plainCtx(fixtureBus());
    const r: any = await invoke(ctx, "fake_gulp.scan_folder", { args: { folder: "X:/r" } });
    expect(r.isError).toBeUndefined();
    expect(body(r)).toMatchObject({ ok: true });
    expect(calls).toEqual([{ product: "fake_gulp", action: "scan_folder", args: { folder: "X:/r" } }]);
  });

  it("passes expect and timeout_ms; idempotency_key makes a resend return the first answer", async () => {
    const ctx = plainCtx(fixtureBus());
    const args = { args: { folder: "X:/r" }, expect: EXPECT, timeout_ms: 5000, idempotency_key: "d2-key-1" };
    await invoke(ctx, "fake_gulp.import_shot", args);
    expect(calls).toEqual([{ product: "fake_gulp", action: "import_shot", args: { folder: "X:/r" }, expect: EXPECT, timeout_ms: 5000 }]);
    const again = body(await invoke(ctx, "fake_gulp.import_shot", args));
    expect(calls).toHaveLength(1);
    expect(again).toMatchObject({ ok: true });
  });

  it("refuses unknown fields with the hint, and calls nothing", async () => {
    const ctx = plainCtx(fixtureBus());
    const r: any = await invoke(ctx, "fake_gulp.scan_folder", { folder: "X:/r" });
    expect(r.isError).toBe(true);
    const text = r.content[0].text as string;
    expect(text).toContain("Invalid arguments for fake_gulp.scan_folder: ");
    expect(text).toContain("`args`");
    expect(calls).toEqual([]);
  });

  it("refuses an unknown product action name", async () => {
    const ctx = plainCtx(fixtureBus());
    const r: any = await invoke(ctx, "fake_gulp.nope", { args: {} });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Unknown tool: fake_gulp.nope. No installed Chroma product has that action; ae_products lists them.");
    expect(calls).toEqual([]);
    const plain: any = await invoke(ctx, "ae_no_such_tool");
    expect(plain.content[0].text).toContain("Closest names");
  });
});

describe("without a cep bridge", () => {
  it("behaves as before", async () => {
    const ctx = plainCtx();
    const r = await search(ctx, {});
    expect(r.product_actions).toBeUndefined();
    const products = r.groups.find((g: any) => g.group === "products");
    expect(products.tools).toBe(listedTools().filter((t) => groupOf(t.name) === "products").length);
    expect((await search(ctx, { query: "scan a render folder" })).matches.some((m: any) => m.name.startsWith("fake_gulp."))).toBe(false);
    const s: any = await schemaOf(ctx, { name: "fake_gulp.scan_folder" });
    expect(s.isError).toBe(true);
    const i: any = await invoke(ctx, "fake_gulp.scan_folder", { args: {} });
    expect(i.isError).toBe(true);
    expect(i.content[0].text).toContain("No installed Chroma product has that action");
  });

  it("a bridge with no products behaves the same", async () => {
    const bus = new FakeCepBus({ extensions: [] });
    buses.push(bus);
    const r = await search(plainCtx(bus), {});
    expect(r.product_actions).toBeUndefined();
  });
});

describe("groups", () => {
  it("groupOf puts a product action in products; every tool still has exactly one group", () => {
    expect(groupOf("fake_gulp.scan_folder")).toBe("products");
    expect(TOOL_GROUPS.products.blurb.length).toBeLessThan(100);
    expect(TOOL_GROUPS.products.tools).toEqual(["ae_products", "ae_product_call"]);
    const seen = new Map<string, string>();
    for (const [g, def] of Object.entries(TOOL_GROUPS)) {
      for (const n of def.tools) {
        expect(seen.has(n), `${n} in ${seen.get(n)} and ${g}`).toBe(false);
        seen.set(n, g);
      }
    }
    expect(groupCounts(3).find((g) => g.group === "products")!.tools).toBe(groupCounts().find((g) => g.group === "products")!.tools + 3);
    expect(toolInputSchema(fakeProductCall)).toBeTruthy();
  });
});

describe("ae_diagnostics Products section", () => {
  it("lists the fixture from the cached discovery and sends no event", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-d2-diag-"));
    dirs.push(dataDir);
    const bus = fixtureBus();
    const quarantine = new QuarantineStore(path.join(dataDir, "quarantine.json"));
    const queue = new SingleWriterQueue();
    const bridge = new PanelHost({ evalScript: () => new Promise(() => {}), queue, quarantine });
    const ctx: ToolContext = { bridge, queue, quarantine, dataDir, settings: new SettingsStore(path.join(dataDir, "settings.json")), cep: bus };
    const res = await writeDiagnostics(ctx, undefined, { aeWaitMs: 20, includeDialogs: false, startupCheck: false });
    const text = fs.readFileSync(res.path, "utf8");
    expect(text.indexOf("## Quarantine")).toBeLessThan(text.indexOf("## Products"));
    expect(text.indexOf("## Products")).toBeLessThan(text.indexOf("## Settings"));
    const section = text.slice(text.indexOf("## Products"), text.indexOf("## Settings"));
    expect(section).toContain('"product": "fake_gulp"');
    expect(section).toContain('"version": "2.2.0"');
    expect(section).toContain('"scan_folder"');
    expect(section).toContain('"available": true');
    expect(res.summary).toMatchObject({ products: 1, product_manifests_rejected: 0 });
    expect(bus.dispatched).toEqual([]);
  });

  it("without a bridge the section says unavailable, and the report still writes", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-d2-diag-"));
    dirs.push(dataDir);
    const quarantine = new QuarantineStore(path.join(dataDir, "quarantine.json"));
    const queue = new SingleWriterQueue();
    const bridge = new PanelHost({ evalScript: () => new Promise(() => {}), queue, quarantine });
    const ctx: ToolContext = { bridge, queue, quarantine, dataDir, settings: new SettingsStore(path.join(dataDir, "settings.json")) };
    const res = await writeDiagnostics(ctx, undefined, { aeWaitMs: 20, includeDialogs: false, startupCheck: false });
    expect(fs.readFileSync(res.path, "utf8")).toContain('"available": false');
    expect(res.summary).toMatchObject({ products: 0, product_manifests_rejected: 0 });
  });
});

describe("the search index follows the action entries, not their description length", () => {
  function copyBus(edit: (m: Record<string, any>) => void): FakeCepBus {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-idx-"));
    dirs.push(dir);
    const base = path.join(dir, "fp");
    fs.cpSync(FIXTURE, base, { recursive: true });
    const file = path.join(base, "mcp", "actions.json");
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    edit(m);
    fs.writeFileSync(file, JSON.stringify(m, null, 2));
    const mk = (id: string) => ({ id, name: id, basePath: base });
    const bus = new FakeCepBus({ extensions: [mk("com.chroma.test.fakegulp.panel"), mk("com.chroma.test.fakegulp.background")] });
    buses.push(bus);
    runtimes.push(installProductRuntime(bus, { recheckMs: 0 }));
    return bus;
  }

  it("a version bump that keeps the description length returns the new tool objects", async () => {
    const oldCtx = plainCtx(copyBus(() => undefined));
    const newCtx = plainCtx(copyBus((m) => (m.version = "2.3.0")));
    const oldExtra = await productActionTools(oldCtx);
    const newExtra = await productActionTools(newCtx);
    const find = (extra: typeof oldExtra) => extra.find((t) => t.name === "fake_gulp.import_shot")!;
    expect(find(oldExtra).description.length).toBe(find(newExtra).description.length); // the case that fooled the old key
    expect(find(oldExtra).description).not.toBe(find(newExtra).description);
    const first = rankTools("import shot", new Set(["fake_gulp.import_shot"]), oldExtra);
    expect(first[0].tool).toBe(find(oldExtra));
    expect(first[0].tool.description).toContain("2.2.0");
    const second = rankTools("import shot", new Set(["fake_gulp.import_shot"]), newExtra);
    expect(second[0].tool).toBe(find(newExtra));
    expect(second[0].tool.description).toContain("2.3.0");
    // and back: the first array is still its own index
    expect(rankTools("import shot", new Set(["fake_gulp.import_shot"]), oldExtra)[0].tool.description).toContain("2.2.0");
  });

  it("a flipped writes flag shows in the search answer", async () => {
    const readCtx = plainCtx(copyBus(() => undefined));
    const flipCtx = plainCtx(copyBus((m) => (m.actions.find((a: any) => a.name === "scan_folder").writes = true)));
    const before = body(await callMetaTool("ae_search_tools", { pattern: "^fake_gulp.scan" }, readCtx));
    expect(before.matches[0].writes).toBe(false);
    const after = body(await callMetaTool("ae_search_tools", { pattern: "^fake_gulp.scan" }, flipCtx));
    expect(after.matches[0].writes).toBe(true);
  });
});
