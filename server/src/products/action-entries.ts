/**
 * The actions of installed Chroma products as search / schema / invoke entries of the meta-tools
 * (meta-tools.ts, toolsets.ts). Each action is `<product>.<action>` (`gulp.scan_folder`); calling it
 * through ae_invoke_tool runs ae_product_call with the mapped arguments. These entries are never in
 * ALL_TOOLS and never in tools/list: they exist only while the product is installed.
 */
import { z } from "zod";
import { zodToJsonSchema } from "../schema.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, type ToolContext, type ToolDefinition } from "../tools/common.js";
import type { Discovery } from "./discovery.js";
import { productRuntime } from "./runtime.js";

/** A cheap shape check: the real names are validated by the manifest. */
export const PRODUCT_ACTION_NAME_RE = /^[a-z][a-z0-9_]{0,39}\.[a-z][a-z0-9_]{0,63}$/;

export function isProductActionName(name: string): boolean {
  return typeof name === "string" && PRODUCT_ACTION_NAME_RE.test(name);
}

export interface ProductActionTool extends ToolDefinition<any> {
  product: string;
  action: string;
  writes: boolean;
  /** The product's display name ("Gulp"). */
  productName: string;
  version: string;
}

/**
 * The same object as IDEMPOTENCY_KEY_PROPERTY in write-tools.ts (a test checks they match). It is
 * copied because write-tools imports the tool registry, and ae_diagnostics (loaded by the registry)
 * imports this file: importing write-tools here would make a cycle that leaves the registry half built.
 */
const IDEMPOTENCY_KEY_PROPERTY = {
  type: "string",
  maxLength: 128,
  description: "Optional: a new unique key per write. A resend with the same key and arguments returns the first answer instead of running again.",
};

const TIMEOUT_MIN = 1000;
const TIMEOUT_MAX = 1_800_000;

const AliasSchema = z
  .object({
    args: z.record(z.string(), z.unknown()).optional(),
    expect: ExpectSchema.optional(),
    timeout_ms: z.number().int().min(TIMEOUT_MIN).max(TIMEOUT_MAX).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  })
  .strict();

const EXPECT_JSON = zodToJsonSchema(ExpectSchema) as Record<string, unknown>;

function hasRequired(schema: unknown): boolean {
  const req = schema && typeof schema === "object" ? (schema as { required?: unknown }).required : undefined;
  return Array.isArray(req) && req.length > 0;
}

function describeEntry(name: string, version: string, title: string, description: string, writes: boolean): string {
  return (
    `${name} ${version}: ${title}. ${description} Runs in ${name}'s own panel through ae_product_call; ` +
    (writes
      ? "it changes the project: needs expect, makes an automatic checkpoint, may take several undo steps. " + AGENT_SAFETY_GUIDANCE
      : "read-only.")
  );
}

function jsonSchemaOf(inputSchema: Record<string, unknown>, writes: boolean, product: string, action: string): Record<string, unknown> {
  const own = typeof inputSchema.description === "string" && inputSchema.description ? ` ${inputSchema.description}` : "";
  const props: Record<string, unknown> = {
    args: { ...inputSchema, description: `Arguments of ${product}.${action}, as this schema says.${own}` },
    expect: { ...EXPECT_JSON },
    timeout_ms: {
      type: "integer",
      minimum: TIMEOUT_MIN,
      maximum: TIMEOUT_MAX,
      description: "Optional: how long to wait for the product, in ms (default: the action's own).",
    },
  };
  if (writes) props.idempotency_key = IDEMPOTENCY_KEY_PROPERTY;
  const required: string[] = [];
  if (hasRequired(inputSchema)) required.push("args");
  if (writes) required.push("expect");
  return { type: "object", properties: props, ...(required.length ? { required } : {}), additionalProperties: false };
}

function buildEntries(d: Discovery): ProductActionTool[] {
  const out: ProductActionTool[] = [];
  for (const p of d.products) {
    for (const a of p.actions) {
      const name = `${p.product}.${a.name}`;
      if (!isProductActionName(name)) continue;
      out.push({
        name,
        description: describeEntry(p.name, p.version, a.title, a.description, a.writes),
        schema: AliasSchema,
        inputJsonSchema: jsonSchemaOf(a.input_schema as Record<string, unknown>, a.writes, p.product, a.name),
        handler: async () => {
          throw new Error(`${name} is a product action: call it through ae_invoke_tool { name: "${name}", arguments: { args: { ... } } }.`);
        },
        product: p.product,
        action: a.name,
        writes: a.writes,
        productName: p.name,
        version: p.version,
      });
    }
  }
  return out;
}

/** Entries are rebuilt only when discovery produced a new result. */
const entryCache = new WeakMap<Discovery, ProductActionTool[]>();

/** One entry per action of every discovered product (cached discovery, no ping). [] without a runtime. Never throws. */
export async function productActionTools(ctx: ToolContext): Promise<ProductActionTool[]> {
  try {
    const rt = productRuntime(ctx);
    if (!rt) return [];
    const d = await rt.discover();
    let entries = entryCache.get(d);
    if (!entries) {
      entries = buildEntries(d);
      entryCache.set(d, entries);
    }
    return entries;
  } catch {
    return [];
  }
}

export async function findProductActionTool(ctx: ToolContext, name: string): Promise<ProductActionTool | undefined> {
  if (!isProductActionName(name)) return undefined;
  return (await productActionTools(ctx)).find((t) => t.name === name);
}

/** The ae_product_call arguments for an alias call, or the validation problem. */
export function productCallArguments(
  t: ProductActionTool,
  args: Record<string, unknown> | undefined
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const parsed = AliasSchema.safeParse(args ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i: z.ZodIssue) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
    const hint = ` Put the action's own arguments under \`args\`: { name: "${t.name}", arguments: { args: { ... }, expect } }.`;
    return { ok: false, message: `Invalid arguments for ${t.name}: ${issues}.${hint}`.slice(0, 700) };
  }
  const v = parsed.data;
  const out: Record<string, unknown> = { product: t.product, action: t.action };
  if (v.args !== undefined) out.args = v.args;
  if (v.expect !== undefined) out.expect = v.expect;
  if (v.timeout_ms !== undefined) out.timeout_ms = v.timeout_ms;
  if (v.idempotency_key !== undefined) out.idempotency_key = v.idempotency_key;
  return { ok: true, args: out };
}

/** For ae_diagnostics: the cached discovery (no ping), never throws. */
export async function productDiagnostics(ctx: ToolContext): Promise<Record<string, unknown>> {
  try {
    const rt = productRuntime(ctx);
    const cep = ctx.cep;
    const events = !!cep && typeof cep.dispatchEvent === "function" && typeof cep.addEventListener === "function";
    if (!rt) return { available: false, events, scanned_at: null, products: [], rejected: [], skill_problems: [], notes: ["No CEP bridge: products are not available."], active: null };
    const d = await rt.discover();
    return {
      available: true,
      events,
      scanned_at: d.scanned_at,
      products: d.products.map((p) => ({
        product: p.product,
        version: p.version,
        base_path: p.base_path,
        actions: p.actions.map((a) => a.name),
        skills: p.skills.map((s) => s.name),
        ...(p.warnings.length ? { warnings: p.warnings } : {}),
      })),
      rejected: d.rejected,
      skill_problems: d.skill_problems,
      notes: d.notes,
      active: rt.active,
    };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}
