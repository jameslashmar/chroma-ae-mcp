/**
 * server/src/tools/ext/products.ts
 *
 * Product automation: other Chroma products (Gulp first) run as panels in the same After Effects and
 * publish actions chroma-ae can call (see docs/PRODUCT-AUTOMATION.md and src/products/).
 *
 * - ae_products: which products are installed, whether their panels answer, their actions and skills.
 *   Never touches After Effects through evalScript and never takes the queue.
 * - ae_product_call: runs one action of a product. Reads take the queue, so they never overlap a write.
 *   Writes get the same rails as every other write (runGuardedWrite in write-runner.ts): quarantine
 *   check, target guard, automatic checkpoint, a before and an after read of the project's items, a
 *   receipt, idempotency (callTool), and an outcome. The product's own code makes the change, so the
 *   one evalScript write of runGuardedWrite is a CEP request here, and the single-writer queue is held
 *   for the whole action.
 *
 * What chroma-ae cannot know: how many undo steps a product action made (several is normal), so no
 * result promises one Edit > Undo; the checkpoint taken before the action is the way back.
 */

import { z } from "zod";
import { BUSY_REFUSE_AFTER_MS } from "../../ae-activity.js";
import { CancelledError, checkCancelled, noteProgress } from "../../call-context.js";
import { stableStringify } from "../../idempotency.js";
import { BridgeError, NEXT_STEPS_NOT_APPLIED, withOutcome, type BridgeErrorDetail, type WriteOutcome } from "../../host.js";
import { buildJsxCall } from "../../jsx.js";
import { QuarantineBlockedError } from "../../quarantine.js";
import { QueueWaitError, type SingleWriterQueue } from "../../queue.js";
import { buildReceipt, type ReceiptMismatch } from "../../receipts.js";
import type { DiscoveredProduct } from "../../products/discovery.js";
import { validateArgs } from "../../products/args-schema.js";
import type { ProductAction } from "../../products/manifest.js";
import { productRuntime, type ProductRuntime } from "../../products/runtime.js";
import type { CallResult, LateEvent, PongInfo, ProductError } from "../../products/transport.js";
import { zodToJsonSchema } from "../../schema.js";
import { AGENT_SAFETY_GUIDANCE, ExpectSchema, type ExpectGuard, type ToolContext, type ToolDefinition } from "../common.js";
import { autoCheckpoint, verifyTargetGuard } from "../mutate.js";
import { readBackMismatch } from "../read-back.js";
import { beginInflight, endInflight, noteAfterWrite, noteBeforeWrite } from "./session.js";

const TOOL_NAME = "ae_product_call";

// ---------- the error ----------

/** A BridgeError that also carries what chroma-ae knows about the call (product, action, receipt, ...). */
export class ProductCallError extends BridgeError {
  readonly extra: Record<string, unknown>;

  constructor(detail: BridgeErrorDetail, extra: Record<string, unknown> = {}) {
    super(detail);
    this.name = "ProductCallError";
    this.extra = extra;
  }

  toJSON(): BridgeErrorDetail {
    return { ...this.extra, ...super.toJSON() } as BridgeErrorDetail;
  }
}

function productError(
  detail: BridgeErrorDetail,
  extra: Record<string, unknown> = {}
): ProductCallError {
  return new ProductCallError(detail, extra);
}

function invalidArgs(opId: string | undefined, problems: string, extra: Record<string, unknown> = {}): ProductCallError {
  return productError(
    {
      kind: "product_error",
      code: "invalid_args",
      outcome: "not_applied",
      op_id: opId,
      message: `Invalid arguments for ${TOOL_NAME}: ${problems}`,
      next_steps: ["Nothing was sent to the product. Fix the arguments and call again (ae_products shows each action's input_schema)."],
    },
    extra
  );
}

// ---------- the product-busy wait guard ----------

let busyRefuseAfterMs = BUSY_REFUSE_AFTER_MS;

/** Tests: how long a product action must have held the queue before a waiting call is refused. null restores the default (15 s). */
export function setProductBusyRefuseAfterMs(ms: number | null): void {
  busyRefuseAfterMs = ms === null ? BUSY_REFUSE_AFTER_MS : ms;
}

const guardedQueues = new WeakMap<SingleWriterQueue, () => void>();

/**
 * Once per queue: a call that has to wait for the lease is refused (nothing sent) once a product action
 * has held it for `busyRefuseAfterMs`. Shorter actions are simply waited for. The runtime is looked up
 * at each check, so a replaced runtime (tests) is followed.
 */
function ensureBusyGuard(ctx: ToolContext): void {
  const queue = ctx.queue;
  if (guardedQueues.has(queue)) return;
  const remove = queue.addWaitGuard(async (op) => {
    const active = productRuntime(ctx)?.active;
    if (!active) return null;
    const heldMs = Date.now() - active.startedAt;
    if (heldMs < busyRefuseAfterMs) return null;
    const s = Math.max(1, Math.round(heldMs / 1000));
    return new BridgeError({
      kind: "queued",
      code: "product_busy",
      message: `${active.label} (an action of ${active.product}) has held After Effects for ${s} s. ${op} was not sent; nothing ran. Try again when it finishes.`,
      next_steps: [
        `Wait for ${active.product} to finish (its panel in After Effects shows its progress), then call again.`,
        "ae_products shows whether the product's panel is busy.",
      ],
    });
  });
  guardedQueues.set(queue, remove);
}

// ---------- ae_products ----------

const AeProductsSchema = z.object({
  rescan: z.boolean().optional().describe("Scan the installed extensions again now (otherwise a cached scan is used while nothing changed)."),
  ping: z.boolean().optional().describe("Ask each product's panel whether it answers (default true; about a second at most). false skips it."),
  product: z.string().max(40).optional().describe("Only this product (its name, e.g. gulp)."),
});

const PRODUCT_SKIP_MESSAGE =
  "Product automation needs the MCP hosted by the Chroma AE MCP panel in After Effects (CEP). This server has no CEP bridge.";

type ProductStatus = "not_checked" | "not_answering" | "not_licensed" | "not_ready" | "busy" | "ready";

function statusOf(pinged: boolean, pong: PongInfo | undefined): ProductStatus {
  if (!pinged) return "not_checked";
  if (!pong) return "not_answering";
  if (pong.licensed === false) return "not_licensed";
  if (pong.ready === false) return "not_ready";
  if (pong.busy === true) return "busy";
  return "ready";
}

function actionView(p: DiscoveredProduct, a: ProductAction): Record<string, unknown> {
  return {
    name: a.name,
    tool: `${p.product}.${a.name}`,
    title: a.title,
    description: a.description,
    writes: a.writes,
    timeout_ms: a.timeout_ms,
    input_schema: a.input_schema,
    ...(a.schema_notes.length ? { schema_notes: a.schema_notes } : {}),
  };
}

async function productsHandler(args: z.infer<typeof AeProductsSchema>, ctx: ToolContext): Promise<Record<string, unknown>> {
  const rt = productRuntime(ctx);
  if (!rt) return { ok: false, error: "unavailable", message: PRODUCT_SKIP_MESSAGE, products: [] };
  let disc = await rt.discover({ force: args.rescan === true });
  const transport = rt.transport;
  const filter = args.product;
  const installedNow = (): DiscoveredProduct[] => (filter ? disc.products.filter((p) => p.product === filter) : disc.products);

  const pongs = new Map<string, PongInfo>();
  const warnings = new Map<string, string[]>();
  const warn = (product: string, text: string): void => {
    const list = warnings.get(product) ?? [];
    list.push(text);
    warnings.set(product, list);
  };
  const pinged = args.ping !== false && transport !== null;
  if (pinged && transport) {
    const wanted = installedNow().map((p) => p.product);
    const list = await transport.ping(wanted.length ? { products: wanted } : filter ? { products: [filter] } : {});
    for (const pong of list) if (!pongs.has(pong.product)) pongs.set(pong.product, pong);
    // A product updated while After Effects ran: its panel reports a version the manifest we hold does not have.
    const before = new Map(disc.products.map((p) => [p.product, p.version] as const));
    let changed = false;
    for (const [name, pong] of pongs) if (rt.noteProductVersion(name, pong.version)) changed = true;
    if (changed) {
      disc = await rt.discover({ force: true });
      for (const [name, pong] of pongs) {
        const old = before.get(name);
        const now = disc.products.find((p) => p.product === name)?.version;
        if (old === undefined || pong.version === null || old === pong.version) continue;
        if (now === pong.version) warn(name, `The panel reports version ${pong.version}; the manifest said ${old}. The product was updated while After Effects ran, so its actions were rescanned.`);
        else warn(name, `The panel reports version ${pong.version} but its actions.json says ${now ?? "nothing"}. Restart the panel (or After Effects) so the actions match the running panel.`);
      }
    }
  }

  const products = installedNow().map((p) => {
    const pong = pongs.get(p.product);
    const w = [...p.warnings, ...(warnings.get(p.product) ?? [])];
    return {
      product: p.product,
      name: p.name,
      version: p.version,
      panel_extension_id: p.panel_extension_id,
      extension_ids: p.extension_ids,
      base_path: p.base_path,
      status: statusOf(pinged, pong),
      pong: pong ?? null,
      actions: p.actions.map((a) => actionView(p, a)),
      skills: p.skills.map((s) => ({ name: s.name, uri: s.uri, description: s.frontmatter.description })),
      ...(w.length ? { warnings: w } : {}),
      ...(p.shadowed.length ? { shadowed: p.shadowed } : {}),
    };
  });

  const notes = [...disc.notes];
  if (filter && products.length === 0) {
    const names = disc.products.map((p) => p.product);
    notes.push(`Product "${filter}" is not installed${names.length ? ` (installed: ${names.join(", ")})` : " (no product with automation is installed)"}.`);
  }
  const rejected = filter ? disc.rejected.filter((r) => r.product === filter) : disc.rejected;
  const skillProblems = filter ? disc.skill_problems.filter((s) => s.product === filter) : disc.skill_problems;
  const installedNames = new Set(disc.products.map((p) => p.product));
  const answeredWithoutManifest = Array.from(pongs.values())
    .filter((pong) => !installedNames.has(pong.product) && (!filter || pong.product === filter))
    .map((pong) => ({ product: pong.product, version: pong.version }));

  return {
    ok: true,
    events: transport !== null,
    scanned_at: disc.scanned_at,
    products,
    ...(rejected.length ? { rejected } : {}),
    ...(skillProblems.length ? { skill_problems: skillProblems } : {}),
    ...(notes.length ? { notes } : {}),
    ...(answeredWithoutManifest.length ? { answered_without_manifest: answeredWithoutManifest } : {}),
    next:
      transport === null
        ? "This panel service cannot send CEP events (it is older than this server): update the Chroma AE MCP panel, then call ae_products again."
        : "Call ae_product_call { product, action, args } to run an action; an action with writes: true also needs expect { project_path } (copy it from ae_status). A closed panel is opened once for the call.",
  };
}

// ---------- ae_product_call: schema ----------

const AeProductCallSchema = z.object({
  product: z.string().min(1).max(40).describe("The product's name, as ae_products lists it (e.g. gulp)."),
  action: z.string().min(1).max(64).describe("The action's name, as ae_products lists it (e.g. import_shot)."),
  args: z.record(z.string(), z.unknown()).optional().describe("The action's arguments, an object that fits its input_schema (ae_products shows it). Default {}."),
  expect: ExpectSchema.optional().describe("Required for an action with writes: true: the target guard (project_path from ae_status). Ignored for a read action."),
  timeout_ms: z.number().int().min(1000).max(1_800_000).optional().describe("Overrides the action's own timeout (ms). A product that sends progress events keeps a long action alive."),
});
type ProductCallArgs = z.infer<typeof AeProductCallSchema>;

const CALL_DESCRIPTION =
  "Run an action of an installed Chroma product (ae_products lists them), for example Gulp's import_shot. The product's own panel code runs it, " +
  "including its licence check; the arguments are checked against the action's input_schema first and nothing is sent when they do not fit. " +
  "An action with writes: true needs `expect`, makes an automatic checkpoint, holds After Effects for the whole action (other calls wait, or are " +
  "refused as busy), and returns a receipt of the project items and the comp it made. One action may take several Edit > Undo steps, so the " +
  "checkpoint is the way back. outcome: applied, no_op, not_applied or unknown (a timeout or an error after changes: quarantined, do not resend). " +
  "A closed panel is opened once. ";

// ---------- helpers ----------

function progressText(label: string, p: { pct?: number; note?: string }): string {
  const parts: string[] = [];
  if (typeof p.pct === "number") parts.push(`${Math.round(p.pct)}%`);
  if (p.note) parts.push(p.note);
  return parts.length ? `${label}: ${parts.join(" ")}` : label;
}

function noPanelSteps(name: string): string[] {
  return [
    `Open ${name} in After Effects (Window > Extensions > ${name}) and check it is licensed, then call again.`,
    "ae_products shows whether its panel answers.",
  ];
}

interface ProductTarget {
  rt: ProductRuntime;
  product: DiscoveredProduct;
  action: ProductAction;
}

/** Steps 1 to 4 of the call: runtime, product, action, argument check. Throws ProductCallError, nothing sent. */
async function resolveTarget(args: ProductCallArgs, ctx: ToolContext, opId: string): Promise<ProductTarget> {
  const rt = productRuntime(ctx);
  const transport = rt?.transport ?? null;
  if (!rt || !transport) {
    const noCep = !rt;
    throw productError({
      kind: "unreachable",
      code: "unavailable",
      outcome: "not_applied",
      op_id: opId,
      message: noCep
        ? PRODUCT_SKIP_MESSAGE
        : "The Chroma AE MCP panel service in After Effects cannot send or receive CEP events, so it cannot reach other Chroma products.",
      next_steps: noCep
        ? ["Open After Effects with the Chroma AE MCP panel (Window > Extensions) and use the MCP it hosts."]
        : ["The panel service is older than this server: update the Chroma AE MCP panel and restart After Effects, then call again."],
    });
  }
  const disc = await rt.discover();
  const product = disc.products.find((p) => p.product === args.product);
  if (!product) {
    const installed = disc.products.map((p) => p.product);
    const why = disc.rejected.filter((r) => r.product === args.product);
    const parts = [`Unknown product "${args.product}". ${installed.length ? `Installed: ${installed.join(", ")}.` : "No Chroma product with automation is installed."}`];
    for (const r of why) parts.push(`A manifest for it was ignored (${r.base_path}): ${r.problems.slice(0, 3).join("; ")}.`);
    throw productError(
      {
        kind: "product_error",
        code: "unknown_product",
        outcome: "not_applied",
        op_id: opId,
        message: parts.join(" "),
        next_steps: ["ae_products lists the installed products and their actions (rescan: true looks again)."],
      },
      { product: args.product, installed }
    );
  }
  const action = product.actions.find((a) => a.name === args.action);
  if (!action) {
    const names = product.actions.map((a) => a.name);
    throw productError(
      {
        kind: "product_error",
        code: "unknown_action",
        outcome: "not_applied",
        op_id: opId,
        message: `${product.name} has no action "${args.action}". Its actions: ${names.length ? names.join(", ") : "none"}.`,
        next_steps: ["ae_products shows each action's description and input_schema."],
      },
      { product: product.product, action: args.action, actions: names }
    );
  }
  const problems = validateArgs(action.input_schema, args.args ?? {});
  if (problems.length > 0) {
    throw invalidArgs(opId, problems.join("; "), { product: product.product, action: action.name, input_schema: action.input_schema });
  }
  if (action.writes && !args.expect) {
    throw invalidArgs(
      opId,
      `expect is required for ${product.product}.${action.name}, which changes the project (writes: true): copy project_path from ae_status.`,
      { product: product.product, action: action.name }
    );
  }
  return { rt, product, action };
}

function notReadyError(
  opId: string,
  t: ProductTarget,
  res: Extract<CallResult, { kind: "not_ready" }>,
  extra: Record<string, unknown> = {}
): ProductCallError {
  // A request can sit in CEP's queue and be delivered late (on macOS a panel's event loop stops while AE runs a long
  // ExtendScript), so for a write "no ack" does not mean "nothing ran". A read changes nothing either way.
  const writes = t.action.writes;
  return productError(
    {
      kind: "unreachable",
      code: "panel_not_ready",
      outcome: "not_applied",
      op_id: opId,
      message: writes
        ? `${t.product.name} did not answer: ${res.reason} No ack was heard, but the request may still be delivered and run late, so do not treat the action as not run. ` +
          `If ${t.product.name} answers after this, ${opId} is quarantined.`
        : `${t.product.name} did not answer: ${res.reason} It never accepted the request, so nothing ran.`,
      next_steps: writes
        ? [
            `Read the project state (ae_get_project) to see whether ${t.action.name} ran, and give ${t.product.name}'s panel some time before sending it again: the request may still be delivered.`,
            ...noPanelSteps(t.product.name),
            `A repeat of the same call is sent under the same request id, so ${t.product.name} treats it as the repeat it is. If it answers late, ${opId} is quarantined: ae_acknowledge { op_id, note } clears it once you have read the state.`,
          ]
        : noPanelSteps(t.product.name),
    },
    { product: t.product.product, action: t.action.name, op_id: opId, opened_panel: res.opened, pong: res.pong, ...extra }
  );
}

function rejectedError(opId: string, t: ProductTarget, error: ProductError, extra: Record<string, unknown> = {}): ProductCallError {
  return productError(
    {
      kind: "product_error",
      code: error.code,
      outcome: "not_applied",
      op_id: opId,
      message: error.message,
      next_steps: error.next_steps.length ? error.next_steps : [`${t.product.name} refused the call before starting it. Nothing changed.`],
    },
    { product: t.product.product, action: t.action.name, op_id: opId, accepted: false, ...extra }
  );
}

/** The product's own warnings (Gulp: deduplicated lines from its log), passed through as they came. */
function productWarnings(r: { warnings?: string[] }): Record<string, unknown> {
  return r.warnings && r.warnings.length ? { product_warnings: r.warnings } : {};
}

function traceFields(res: CallResult): Record<string, unknown> {
  return {
    ...(res.opened ? { opened_panel: true } : {}),
    ...(res.progressEvents > 0 ? { progress_events: res.progressEvents } : {}),
  };
}

// ---------- read actions ----------

async function runReadAction(ctx: ToolContext, t: ProductTarget, args: ProductCallArgs, opId: string, label: string, timeoutMs: number) {
  const transport = t.rt.transport!;
  // read_only: idempotency never replays a read (callTool treats ae_product_call as a write tool): run it again.
  const readOnly = { read_only: true };
  try {
    return await ctx.queue.run(label, async () => {
      t.rt.active = { label, product: t.product.product, action: t.action.name, opId, startedAt: Date.now() };
      try {
        checkCancelled("the request was sent");
        const res = await transport.call({
          id: opId,
          product: t.product.product,
          action: t.action.name,
          args: args.args ?? {},
          timeoutMs,
          panelExtensionId: t.product.panel_extension_id,
          onProgress: (p) => noteProgress(progressText(label, p)),
          onLate: (e) => ctx.log?.("warn", `${label}: a late ${e.type} for ${opId} after ${e.after} (a read action; nothing to undo)`),
        });
        switch (res.kind) {
          case "rejected":
            throw rejectedError(opId, t, res.error, readOnly);
          case "not_ready":
            throw notReadyError(opId, t, res, readOnly);
          case "timeout":
            throw productError(
              {
                kind: "timeout",
                code: "timeout",
                outcome: "not_applied",
                op_id: opId,
                message: `${t.product.name} did not answer within ${Math.round(res.waitedMs / 1000)} s. It may still be running in After Effects: wait before sending more work to that product.`,
                next_steps: [`Check ${t.product.name}'s panel in After Effects, and call again when it is idle (ae_products shows whether it answers).`],
              },
              { product: t.product.product, action: t.action.name, waited_ms: res.waitedMs, ...readOnly }
            );
          case "response": {
            const r = res.response;
            if (!r.ok) {
              const e = r.error ?? { code: "failed", message: "The product reported an error.", next_steps: [] };
              throw productError(
                { kind: "product_error", code: e.code, outcome: "not_applied", op_id: opId, message: e.message, next_steps: e.next_steps },
                { product: t.product.product, action: t.action.name, op_id: opId, ...readOnly, ...productWarnings(r) }
              );
            }
            const warnings: string[] = [];
            if (r.wrote === true) {
              warnings.push(
                `${t.product.name} said this read action changed the project (wrote: true). It should not: check the project with ae_get_project, and tell the ${t.product.name} developers.`
              );
            }
            return {
              ok: true,
              op_id: opId,
              read_only: true,
              product: t.product.product,
              action: t.action.name,
              result: r.result ?? null,
              wrote: r.wrote === true,
              ms: res.ms,
              ...traceFields(res),
              ...(warnings.length ? { warnings } : {}),
              ...productWarnings(r),
            };
          }
        }
      } finally {
        if (t.rt.active?.opId === opId) t.rt.active = null;
      }
    });
  } catch (err) {
    if (err instanceof QueueWaitError) {
      throw productError({ kind: "queued", op_id: opId, outcome: "not_applied", message: err.message, next_steps: NEXT_STEPS_NOT_APPLIED }, readOnly);
    }
    // Nothing a read does changes the project.
    if (err instanceof CancelledError) err.outcome = "not_applied";
    throw err;
  }
}

// ---------- the project's items, before and after ----------

interface ItemState {
  id: number;
  name: string;
  typeName: string;
  kind: string;
  parentFolderId: number | null;
}
interface ProjectState {
  total: number;
  max_id: number;
  items: ItemState[];
  partial: boolean;
}

const STATE_PAGE = 500;

function toItemState(v: unknown): ItemState | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== "number") return null;
  return {
    id: o.id,
    name: typeof o.name === "string" ? o.name : "",
    typeName: typeof o.typeName === "string" ? o.typeName : "",
    kind: typeof o.kind === "string" ? o.kind : "",
    parentFolderId: typeof o.parentFolderId === "number" ? o.parentFolderId : null,
  };
}

/** Separate evalScript calls (a read in the write's own script returns stale values). Ids are ascending, so new items are at the end. */
async function readProjectState(ctx: ToolContext, opId: string, phase: "before" | "after", label: string): Promise<ProjectState> {
  const ask = async (suffix: string, offset: number) => {
    const res = await ctx.bridge.evalRaw<{ total?: unknown; items?: unknown; visit_limit_hit?: unknown }>({
      id: `${opId}_${phase}${suffix}`,
      script: buildJsxCall("getProject", { depth: 20, sort: "id", offset, limit: STATE_PAGE }),
      label: `${label} (${phase})`,
      mutates: false,
      toolName: TOOL_NAME,
    });
    const r = res.result;
    if (!r || typeof r.total !== "number" || !Array.isArray(r.items)) throw new Error("getProject returned no item list");
    // The host stops at 20,000 items and says so: the list is then not the whole project.
    return { total: r.total, items: r.items.map(toItemState).filter((x): x is ItemState => x !== null), limitHit: r.visit_limit_hit === true };
  };
  let page = await ask("", 0);
  const total = page.total;
  let partial = page.limitHit;
  if (total > STATE_PAGE) {
    partial = true;
    page = await ask("_tail", total - STATE_PAGE);
    if (page.limitHit) partial = true;
  }
  const maxId = page.items.reduce((m, it) => Math.max(m, it.id), 0);
  return { total, max_id: maxId, items: page.items, partial };
}

function itemRef(it: ItemState): Record<string, unknown> {
  return { id: it.id, name: it.name, kind: it.kind || it.typeName, parent_id: it.parentFolderId };
}

const CHANGE_LIST_MAX = 50;

function diffStates(before: ProjectState, after: ProjectState): { changes: Record<string, unknown>; added: number; removed: number } {
  const beforeById = new Map(before.items.map((i) => [i.id, i] as const));
  const afterById = new Map(after.items.map((i) => [i.id, i] as const));
  const added = after.items.filter((i) => !beforeById.has(i.id) && (!before.partial || i.id > before.max_id));
  const partial = before.partial || after.partial;
  const removed = partial ? [] : before.items.filter((i) => !afterById.has(i.id));
  const renamed: Array<{ id: number; from: string; to: string }> = [];
  const moved: Array<{ id: number; from: number | null; to: number | null }> = [];
  for (const a of after.items) {
    const b = beforeById.get(a.id);
    if (!b) continue;
    if (b.name !== a.name) renamed.push({ id: a.id, from: b.name, to: a.name });
    if (b.parentFolderId !== a.parentFolderId) moved.push({ id: a.id, from: b.parentFolderId, to: a.parentFolderId });
  }
  const changes: Record<string, unknown> = {
    items_before: before.total,
    items_after: after.total,
    added: added.slice(0, CHANGE_LIST_MAX).map(itemRef),
    added_total: added.length,
    ...(partial ? {} : { removed: removed.slice(0, CHANGE_LIST_MAX).map(itemRef) }),
    renamed: renamed.slice(0, CHANGE_LIST_MAX),
    moved: moved.slice(0, CHANGE_LIST_MAX),
    ...(partial ? { partial: true } : {}),
  };
  return { changes, added: added.length, removed: removed.length };
}

const ITEM_CHECK_MAX = 100;

/** The comp and items the product named in its result, read back; every failure is a mismatch, never a throw. */
async function checkNamedThings(
  ctx: ToolContext,
  opId: string,
  label: string,
  result: unknown
): Promise<{ comp?: unknown; items?: unknown[]; mismatches: ReceiptMismatch[]; readFailed: boolean }> {
  const out: { comp?: unknown; items?: unknown[]; mismatches: ReceiptMismatch[]; readFailed: boolean } = { mismatches: [], readFailed: false };
  if (!result || typeof result !== "object") return out;
  const r = result as Record<string, unknown>;
  if (typeof r.comp_id === "number") {
    try {
      const res = await ctx.bridge.evalRaw<Record<string, unknown>>({
        id: `${opId}_after_comp`,
        script: buildJsxCall("getComp", { comp_id: r.comp_id, limit: 20 }),
        label: `${label} (after: comp)`,
        mutates: false,
        toolName: TOOL_NAME,
      });
      const c = res.result ?? {};
      const layers = Array.isArray(c.layers) ? (c.layers as Array<Record<string, unknown>>).slice(0, 20).map((l) => ({ index: l.index, id: l.id, name: l.name })) : [];
      out.comp = { id: c.id, name: c.name, width: c.width, height: c.height, fps: c.fps, duration: c.duration, num_layers: c.numLayers, layers };
    } catch (err) {
      const code = err instanceof BridgeError ? err.code : undefined;
      if (code === "not_found" || /not found|no compitem|not a compitem/i.test(err instanceof Error ? err.message : "")) {
        out.mismatches.push({
          path: "result.comp_id",
          expected: `a comp with id ${r.comp_id}`,
          actual: null,
          message: `The product reported comp_id ${r.comp_id}, but After Effects has no comp with that id.`,
        });
      } else {
        out.readFailed = true;
        out.mismatches.push(readBackMismatch(opId, "reading the comp the product reported failed", err));
      }
    }
  }
  if (Array.isArray(r.items) && !out.readFailed) {
    const named = r.items
      .map((x) => (x && typeof x === "object" && typeof (x as { id?: unknown }).id === "number" ? ((x as { id: number }).id) : null))
      .filter((x): x is number => x !== null);
    const ids = Array.from(new Set(named)).slice(0, ITEM_CHECK_MAX);
    if (ids.length > 0) {
      try {
        const res = await ctx.bridge.evalRaw<{ items?: unknown }>({
          id: `${opId}_after_items`,
          script: buildJsxCall("projectitemsReadItems", { ids }),
          label: `${label} (after: items)`,
          mutates: false,
          toolName: TOOL_NAME,
        });
        const got = Array.isArray(res.result?.items) ? (res.result!.items as Array<Record<string, unknown>>) : [];
        const byId = new Map<number, Record<string, unknown>>();
        for (const g of got) if (typeof g.id === "number") byId.set(g.id, g);
        out.items = ids.map((id) => {
          const g = byId.get(id);
          return g && g.missing !== true ? { id, kind: g.kind, name: g.name, parent_id: g.parent_id } : { id, missing: true };
        });
        for (const id of ids) {
          const g = byId.get(id);
          if (!g || g.missing === true) {
            out.mismatches.push({
              path: `result.items[id=${id}]`,
              expected: `a project item with id ${id}`,
              actual: null,
              message: `The product reported project item ${id}, but After Effects has no item with that id.`,
            });
          }
        }
      } catch (err) {
        out.readFailed = true;
        out.mismatches.push(readBackMismatch(opId, "reading the items the product reported failed", err));
      }
    }
  }
  return out;
}

// ---------- write actions ----------

/** `request_id` when the request went out under an earlier call's id (a repeat after panel_not_ready). */
function requestIdFields(opId: string, requestId: string): Record<string, unknown> {
  return requestId !== opId ? { request_id: requestId } : {};
}

function nextStepsProductUnknown(opId: string, checkpoint: string | null, first: string[] = []): string[] {
  return [
    ...first,
    "Do not resend this action: read the state first (ae_get_project, and ae_get_comp on the comp it names).",
    "The action may have made several undo steps, so Edit > Undo is not a reliable way back. " +
      (checkpoint
        ? `The checkpoint taken just before it holds the project as it was: ${checkpoint}`
        : "No checkpoint was made for this call (the project is unsaved, too large or checkpoints are off); ae_checkpoint_list shows the earlier ones."),
    `When you know what state the project is in, ae_acknowledge { op_id: "${opId}", note } clears the quarantine. Tell the user before doing anything else.`,
  ];
}

const UNDO_SENTENCE = (undoSteps: number | undefined): string =>
  `This action may take several Edit > Undo steps${undoSteps !== undefined ? ` (the product reported ${undoSteps})` : ""}; the checkpoint taken before it is the way back.`;

async function runWriteAction(ctx: ToolContext, t: ProductTarget, args: ProductCallArgs, opId: string, label: string, timeoutMs: number) {
  const expect: ExpectGuard = { project_path: args.expect!.project_path, comp_id: args.expect!.comp_id };
  const transport = t.rt.transport!;
  const toolLabel = `${t.product.product}.${t.action.name}`;
  // The checkpoint's file name is `<project>_<stamp>_auto-<tool>.aep`; ae_checkpoint_list only recognises letters, digits and `_` there.
  const checkpointTool = `${t.product.product}_${t.action.name}`;
  ctx.quarantine.assertClear();
  let sent = false;
  let checkpointPath: string | null = null;
  let lateQuarantined = false;
  // The write's identity: a repeat after panel_not_ready goes out under the first call's request id.
  const identity = stableStringify({ product: t.product.product, action: t.action.name, args: args.args ?? {}, project_path: expect.project_path });
  let requestId = opId;
  try {
    return await ctx.queue.run(label, async () => {
      // First thing in the lease: a waiting call is refused as product_busy while the checkpoint copy and the before-read run too.
      t.rt.active = { label, product: t.product.product, action: t.action.name, opId, startedAt: Date.now() };
      try {
        ctx.quarantine.assertClear();
        const guard = await verifyTargetGuard(ctx, expect, opId);
        const checkpoint = await autoCheckpoint(ctx, guard, checkpointTool);
        checkpointPath = checkpoint?.path ?? null;
        const note = { opId, toolName: TOOL_NAME, label, expect, checkpoint: checkpointPath };
        const sessionFields = await noteBeforeWrite(ctx, note);
        const before = await readProjectState(ctx, opId, "before", label);
        beginInflight(note);
        let res: CallResult;
        try {
          checkCancelled("the request was sent");
          sent = true;
          requestId = t.rt.notReadyRequestId(identity) ?? opId;
          res = await transport.call({
            id: requestId,
            product: t.product.product,
            action: t.action.name,
            args: args.args ?? {},
            timeoutMs,
            panelExtensionId: t.product.panel_extension_id,
            onProgress: (p) => noteProgress(progressText(label, p)),
            onLate: (e: LateEvent) => {
              ctx.log?.("warn", `${label}: a late ${e.type} for ${opId} after ${e.after}`);
              // A late ack/progress/response of a call reported as panel_not_ready: the product may have run it after all.
              if (e.after !== "not_ready" || lateQuarantined) return;
              if (e.type === "ack" && e.data.accepted === false) return;
              lateQuarantined = true;
              try {
                ctx.quarantine.add({
                  op_id: opId,
                  tool: TOOL_NAME,
                  label: toolLabel,
                  reason: `${t.product.name} answered after chroma-ae reported panel_not_ready; the action may have run.`,
                });
                ctx.log?.("warn", `${label}: quarantined ${opId}: ${t.product.name} answered after panel_not_ready`);
              } catch {
                // The quarantine file could not be written; the log line above is all that is left.
              }
            },
          });
        } finally {
          endInflight(opId);
        }
        if (res.kind === "not_ready") t.rt.noteNotReady(identity, requestId);
        else t.rt.forgetNotReady(identity);

        // From here on, what the product did is only known through its answer.
        const extraBase = { product: t.product.product, action: t.action.name, op_id: opId, ...requestIdFields(opId, requestId), checkpoint };
        switch (res.kind) {
          case "rejected":
            throw rejectedError(opId, t, res.error, { checkpoint });
          case "not_ready":
            throw notReadyError(opId, t, res, { checkpoint, ...requestIdFields(opId, requestId) });
          case "timeout": {
            const s = Math.round(res.waitedMs / 1000);
            ctx.quarantine.add({
              op_id: opId,
              tool: TOOL_NAME,
              label: toolLabel,
              reason: `${t.product.name} accepted ${t.action.name} but did not answer within ${s} s; whether it changed the project is unknown.`,
            });
            throw productError(
              {
                kind: "timeout",
                code: "timeout",
                outcome: "unknown",
                op_id: opId,
                message: `${t.product.name} accepted ${t.action.name} but gave no answer within ${s} s. It may still be running in After Effects, and the project may be partly changed.`,
                next_steps: nextStepsProductUnknown(opId, checkpointPath, [`Wait until ${t.product.name}'s panel is idle before reading the state.`]),
              },
              { ...extraBase, waited_ms: res.waitedMs, quarantined: true, ...traceFields(res) }
            );
          }
          case "response":
            break;
        }
        const response = res.response;
        const warnings: string[] = [];
        let wrote: boolean | null = response.wrote;
        if (!response.ok && wrote === false) {
          const e = response.error ?? { code: "failed", message: "The product reported an error.", next_steps: [] };
          throw productError(
            { kind: "product_error", code: e.code, outcome: "not_applied", op_id: opId, message: e.message, next_steps: e.next_steps.length ? e.next_steps : NEXT_STEPS_NOT_APPLIED },
            { ...extraBase, wrote: false, ...traceFields(res), ...productWarnings(response) }
          );
        }
        if (response.ok && wrote === null) {
          wrote = true;
          warnings.push(`${t.product.name} did not say whether it changed the project (wrote is missing), so it was treated as a write.`);
        }
        // An error with wrote true (or not said): the project may be part changed. Quarantined before any read, which may fail.
        if (!response.ok) {
          ctx.quarantine.add({
            op_id: opId,
            tool: TOOL_NAME,
            label: toolLabel,
            reason: `${t.product.name} reported an error from ${t.action.name} after ${wrote === true ? "changing" : "possibly changing"} the project.`,
          });
        }

        // The read-back, in separate evalScript calls. A failure here is a mismatch: the action ran, so nothing may throw.
        let after: ProjectState | null = null;
        let readFailed = false;
        const custom: ReceiptMismatch[] = [];
        try {
          after = await readProjectState(ctx, opId, "after", label);
        } catch (err) {
          readFailed = true;
          custom.push(readBackMismatch(opId, "the read-back failed", err));
        }
        let named: Awaited<ReturnType<typeof checkNamedThings>> = { mismatches: [], readFailed: false };
        if (!readFailed) {
          named = await checkNamedThings(ctx, opId, label, response.result);
          custom.push(...named.mismatches);
          if (named.readFailed) readFailed = true;
        }
        let changes: Record<string, unknown> = {};
        if (after) {
          try {
            const d = diffStates(before, after);
            changes = d.changes;
            if (response.ok && wrote === false && (d.added > 0 || d.removed > 0)) {
              custom.push({
                path: "wrote",
                expected: "no project items added or removed (the product said wrote: false)",
                actual: { added: d.added, removed: d.removed },
                message: `${t.product.name} said it changed nothing (wrote: false), but the project has ${d.added} new and ${d.removed} removed items. Check the project before going on.`,
              });
            }
          } catch (err) {
            custom.push(readBackMismatch(opId, "comparing the items failed", err));
          }
        }
        const receipt = buildReceipt({
          before: { num_items: before.total, max_id: before.max_id },
          after: after
            ? {
                num_items: after.total,
                max_id: after.max_id,
                ...(named.comp !== undefined ? { comp: named.comp } : {}),
                ...(named.items !== undefined ? { items: named.items } : {}),
              }
            : null,
          customMismatches: custom,
        });
        const wroteFinal = wrote === true;
        // undoable: false: one action may take several Ctrl+Z steps, so no single undo step is listed (still logged as an agent write).
        await noteAfterWrite(ctx, note, { skipRead: readFailed, addStep: wroteFinal, undoable: false });

        if (!response.ok) {
          const e = response.error ?? { code: "failed", message: "The product reported an error.", next_steps: [] };
          throw productError(
            {
              kind: "product_error",
              code: e.code,
              outcome: "unknown",
              op_id: opId,
              message: e.message,
              next_steps: nextStepsProductUnknown(opId, checkpointPath, e.next_steps),
            },
            { ...extraBase, wrote, receipt, changes, quarantined: true, ...traceFields(res), ...productWarnings(response) }
          );
        }
        return {
          ok: true,
          op_id: opId,
          ...requestIdFields(opId, requestId),
          applied: true as const,
          outcome: wroteFinal ? ("applied" as const) : ("no_op" as const),
          product: t.product.product,
          action: t.action.name,
          result: response.result ?? null,
          wrote: wroteFinal,
          ...(response.undo_steps !== undefined ? { undo_steps: response.undo_steps } : {}),
          undo: UNDO_SENTENCE(response.undo_steps),
          checkpoint,
          receipt,
          changes,
          ms: res.ms,
          ...traceFields(res),
          ...(warnings.length ? { warnings } : {}),
          ...productWarnings(response),
          ...sessionFields,
        };
      } finally {
        if (t.rt.active?.opId === opId) t.rt.active = null;
      }
    });
  } catch (err) {
    if (err instanceof QueueWaitError) {
      throw productError({ kind: "queued", op_id: opId, outcome: "not_applied", message: err.message, next_steps: NEXT_STEPS_NOT_APPLIED });
    }
    if (err instanceof QuarantineBlockedError) throw err;
    if (err instanceof ProductCallError) throw err;
    const outcome: WriteOutcome = sent ? "unknown" : "not_applied";
    if (err instanceof CancelledError) {
      err.outcome = outcome;
      throw err;
    }
    if (err instanceof BridgeError) throw withOutcome(err, outcome, label, checkpointPath);
    const message = err instanceof Error ? err.message : String(err);
    throw withOutcome(new BridgeError({ kind: "evalscript_error", op_id: opId, message }), outcome, label, checkpointPath);
  }
}

// ---------- the tool ----------

async function productCallHandler(args: ProductCallArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
  const opId = ctx.bridge.newOpId();
  const target = await resolveTarget(args, ctx, opId);
  ensureBusyGuard(ctx);
  const timeoutMs = args.timeout_ms ?? target.action.timeout_ms;
  const label = `${target.product.name}: ${target.action.title}`;
  return target.action.writes
    ? ((await runWriteAction(ctx, target, args, opId, label, timeoutMs)) as Record<string, unknown>)
    : ((await runReadAction(ctx, target, args, opId, label, timeoutMs)) as Record<string, unknown>);
}

const productCallJsonSchema = (() => {
  const base = zodToJsonSchema(AeProductCallSchema) as { properties?: Record<string, Record<string, unknown>> };
  const props = base.properties ?? {};
  // The converter has no record type: say it is an object.
  if (props.args) props.args = { ...props.args, type: "object", additionalProperties: true };
  return { ...base, properties: props } as Record<string, unknown>;
})();

export const productsTools: ToolDefinition<any>[] = [
  {
    name: "ae_products",
    description:
      "READ-ONLY, never touches the project and does not wait for the write queue. Lists the other Chroma products installed next to this panel (Gulp and others) that publish actions to call: " +
      "each product's name, version, whether its panel answers (status: ready, busy, not_ready, not_licensed, not_answering), its actions with their input_schema and whether they write, and its skills. " +
      "Then call an action with ae_product_call. rescan: true looks for newly installed products; ping: false skips the panel check; product limits it to one product. " +
      "Without the Chroma AE MCP panel in After Effects (CEP) it answers ok: false, error: unavailable. " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeProductsSchema,
    handler: productsHandler,
  },
  {
    name: "ae_product_call",
    description: CALL_DESCRIPTION + AGENT_SAFETY_GUIDANCE,
    schema: AeProductCallSchema,
    inputJsonSchema: productCallJsonSchema,
    handler: productCallHandler,
  },
];
