import { familyMemberCall, familyTools, type FamilyTool } from "./tool-families.js";
import { formatArgIssues } from "./arg-issues.js";
import {
  formatToolError,
  formatToolResponse,
  type ToolContext,
  type ToolDefinition,
} from "./tools/common.js";
import { zodToJsonSchema } from "./schema.js";
import { HEADLESS_NOTE, isHeadless } from "./instance.js";
import { badIdempotencyKey, recordRecentOp, summariseWrite, withIdempotency } from "./idempotency.js";
import { ALL_TOOLS } from "./tools/registry.js";
import { isWriteTool } from "./write-tools.js";
import { takeImages } from "./proof-image.js";
import { PICTURE_CHECK_FAILED } from "./picture-verdict.js";
import { callWrites } from "./call-writes.js";
import { runDraftScope } from "./draft-hide.js";
import { errorKindOf, errorTextOf, pictureVerdictOf, recordUsage, resultCharsOf, resultFailureOf, runJsxFields, type UsageEntry } from "./usage-log.js";

/** Where a call came from, for the usage log only. */
export interface CallOptions {
  /** The X-Chroma-Toolset value of the request, when known. */
  toolset?: string;
  /** The X-Chroma-Client value of the request (the MCP client's name), when known. */
  client?: string;
  /** ae_invoke_tool sets "ae_invoke_tool"; a direct tools/call is "direct". */
  via?: "direct" | "ae_invoke_tool";
}

/** One line, at most 80 characters: a tool name is echoed in errors, so it must not carry line breaks. */
function oneLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim().slice(0, 80);
}

/** A tool result; structuredContent only with CHROMA_AE_MCP_STRUCTURED=1. */
export type ToolCallResult = (ReturnType<typeof formatToolResponse> | ReturnType<typeof formatToolError>) & { structuredContent?: unknown };

let toolMap = new Map<string, ToolDefinition<any>>();
let mappedKey = "";

/** What the registry looks like now: its length and last name (tests add and remove fake tools). */
export function registryKey(): string {
  return `${ALL_TOOLS.length}:${ALL_TOOLS[ALL_TOOLS.length - 1]?.name ?? ""}`;
}

/** A real tool by exact name (the meta-tools are not in ALL_TOOLS, so they are never found here). */
export function findTool(name: string): ToolDefinition<any> | undefined {
  // Rebuilt when the registry changes (tests add and remove fake tools).
  if (mappedKey !== registryKey()) {
    toolMap = new Map(ALL_TOOLS.map((t) => [t.name, t] as const));
    // A family answers under its own name, also where it shares one with a member (that member's
    // calls carry no action and run as the family's default, i.e. as before).
    for (const f of familyTools()) toolMap.set(f.name, f);
    mappedKey = registryKey();
  }
  return toolMap.get(name);
}

/** Tools that need a person or a screen at After Effects, and what to do instead in a hidden fleet instance (instance.ts). */
export const HEADLESS_REFUSED: Record<string, string> = {
  ae_ui_screenshot: "Use ae_snapshot_frame for the pixels of a comp (it renders a frame without a window); a screenshot of After Effects' own window has nothing to show here.",
  ae_open_panel: "There is no window to open a panel in. Do the work through the other ae_* tools and show the result with ae_snapshot_frame.",
  ae_view: "There is no viewer for anyone to look at, so there is nothing to hand back. Report the result to the user in the chat, with a frame from ae_snapshot_frame if a picture helps.",
};

function headlessRefusal(toolName: string): ToolCallResult {
  const message = `${toolName} is not available in a hidden instance. ${HEADLESS_NOTE} ${HEADLESS_REFUSED[toolName]}`;
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ kind: "headless", code: "headless", message, headless: HEADLESS_NOTE, instead: HEADLESS_REFUSED[toolName] }) }],
  };
}

/** The output's numeric `waited_ms` (a wait_seconds call), else undefined. */
function waitedMsOf(output: unknown): number | undefined {
  if (!output || typeof output !== "object") return undefined;
  const w = (output as { waited_ms?: unknown }).waited_ms;
  return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : undefined;
}

/**
 * The one path every tool call takes: tools/call and ae_invoke_tool both end up here, so
 * validation (against the full Zod schema), the handler, the result shape and the service-log
 * line (parseToolLine in panel/client/common.js) are the same, under the real tool's name.
 */
export async function callTool(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
  ctx: ToolContext,
  opts: CallOptions = {}
): Promise<ToolCallResult> {
  if (!isWriteTool(toolName)) return await withPopupReport(await callToolOnce(toolName, rawArgs, ctx, opts), ctx);
  // A write: an idempotency_key (taken off before validation, so no schema has to declare it)
  // makes a resent call return the first answer; every write is listed for ae_recent_ops.
  const started = Date.now();
  const { idempotency_key: key, ...args } = rawArgs ?? {};
  let response: ToolCallResult;
  let replayed = false;
  if (key === undefined) {
    response = await callToolOnce(toolName, args, ctx, opts);
  } else {
    const bad = badIdempotencyKey(key);
    if (bad) {
      response = formatToolError(new Error(`Invalid arguments for ${toolName}: ${bad}`));
    } else {
      const r = await withIdempotency(toolName, key as string, args, () => callToolOnce(toolName, args, ctx, opts), Date.now, opts.client ?? "");
      response = r.response as ToolCallResult;
      replayed = r.replayed;
    }
  }
  response = withSuccessOutcome(response);
  recordRecentOp({
    at: new Date(started).toISOString(),
    tool: toolName,
    ms: Date.now() - started,
    ...summariseWrite(response),
    ...(typeof key === "string" ? { idempotency_key: key.slice(0, 128) } : {}),
    ...(replayed ? { idempotent_replay: true as const } : {}),
    ...(opts.via && opts.via !== "direct" ? { via: opts.via } : {}),
  });
  return await withPopupReport(response, ctx);
}

/**
 * After Effects popups the agent has not been told about (pressed for it, answered by the user, closed in
 * AE, or open and waiting): added once to the next result as `popups`, so the agent tells the user what AE
 * said. A JSON object result gets the key; any other result gets it as one more text block.
 */
async function withPopupReport(response: ToolCallResult, ctx: ToolContext): Promise<ToolCallResult> {
  if (!ctx.popups) return response;
  // A one-button popup this call raised may be being pressed right now: its report belongs on this result.
  await ctx.popups.settle();
  const report = ctx.popups.takeReport();
  if (!report) return response;
  const text = response.content?.[0]?.text;
  if (typeof text === "string" && text.startsWith("{")) {
    try {
      const body = JSON.parse(text) as unknown;
      if (body && typeof body === "object" && !Array.isArray(body)) {
        return { ...response, content: [{ type: "text", text: JSON.stringify({ ...(body as Record<string, unknown>), popups: report }) }, ...response.content.slice(1)] };
      }
    } catch {
      // not JSON after all: a separate block below
    }
  }
  return { ...response, content: [...(response.content ?? []), { type: "text", text: JSON.stringify({ popups: report }) }] } as ToolCallResult;
}

/**
 * Every write that succeeded says so the same way: a result with `applied: true` and no `outcome`
 * of its own (tools that do not go through runGuardedWrite) gets `outcome: "applied"`, or "no_op"
 * when it changed nothing (`no_op`; `no_undo_step` only means no Ctrl+Z step and stays "applied").
 * A result that already has an outcome is left as it is.
 */
function withSuccessOutcome(response: ToolCallResult): ToolCallResult {
  if ((response as { isError?: boolean }).isError === true) return response;
  const text = response.content?.[0]?.text;
  if (typeof text !== "string" || !text.startsWith("{")) return response;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text);
  } catch {
    return response;
  }
  if (body.outcome !== undefined || body.applied !== true) return response;
  const outcome = body.no_op === true ? "no_op" : "applied";
  return { ...response, content: [{ type: "text", text: JSON.stringify({ ...body, outcome }) }, ...response.content.slice(1)] };
}

/** Off unless CHROMA_AE_MCP_STRUCTURED=1: whether results also carry structuredContent (MCP 2025-06-18). */
export function structuredResultsOn(): boolean {
  return process.env.CHROMA_AE_MCP_STRUCTURED === "1";
}

/** The fields every result object carries (see envelope()), for outputSchema. */
export const ENVELOPE_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean", description: "The call did what was asked." },
    outcome: { type: "string", enum: ["applied", "no_op", "partial", "not_applied", "unknown"], description: "Writes: what happened to the project." },
    code: { type: "string", description: "Why it failed, machine-readable (invalid_args, guard, not_found, ...)." },
    message: { type: "string" },
    next_steps: { type: "array", items: { type: "string" } },
  },
  required: ["ok"],
  additionalProperties: true,
} as const;

/**
 * Codes that mean "refused before anything was written". "refused" is every pre-write refusal of the
 * planar and patch tools (planar.ts fail()); track_quality and needs_user_instruction are the gates
 * of the picture-verified tools. A result that says `applied: true` is never given not_applied.
 */
const NOT_APPLIED_CODES = new Set(["invalid_args", "unknown_tool", "quarantined", "queued", "guard", "refused", "track_quality", "needs_user_instruction", "corners_not_verified", "track_from_other_corners", "insert_exists", "no_draft", "draft_incomplete"]);

/**
 * One envelope for every result, added to what the tool returned (nothing is moved or renamed):
 * - ok: always there. False for an error, the tool's own ok when it set one, false when it named an
 *   error, else true.
 * - code: on every failure (the tool's code or error, else what kind of error it was).
 * - outcome: on a write's failure when it is certain (refused before anything was sent: not_applied;
 *   a timeout: unknown). Successful writes get theirs in withSuccessOutcome.
 * With CHROMA_AE_MCP_STRUCTURED=1 the same object is also sent as structuredContent.
 */
export function envelope(response: ToolCallResult, toolName: string): ToolCallResult {
  const text = response.content?.[0]?.text;
  let body: Record<string, unknown> | null = null;
  if (typeof text === "string" && text.startsWith("{")) {
    try {
      const v = JSON.parse(text);
      if (v && typeof v === "object" && !Array.isArray(v)) body = v as Record<string, unknown>;
    } catch {
      body = null;
    }
  }
  if (!body) {
    if (!structuredResultsOn() || typeof text !== "string") return response;
    let value: unknown = text;
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
    return { ...response, structuredContent: { ok: (response as { isError?: boolean }).isError !== true, result: value } } as ToolCallResult;
  }
  const isError = (response as { isError?: boolean }).isError === true;
  const message = typeof body.message === "string" ? body.message : "";
  let ok: boolean;
  if (isError) ok = false;
  else if (typeof body.ok === "boolean") ok = body.ok;
  else ok = !(typeof body.error === "string" && body.error.length > 0);
  const extra: Record<string, unknown> = {};
  if (!ok && typeof body.code !== "string") {
    if (/^Invalid arguments for /.test(message)) extra.code = "invalid_args";
    else if (/^Unknown tool: /.test(message)) extra.code = "unknown_tool";
    else if (typeof body.error === "string" && body.error) extra.code = body.error;
    else if (typeof body.kind === "string" && body.kind) extra.code = body.kind;
    else extra.code = "error";
  }
  const code = (extra.code ?? body.code) as string | undefined;
  if (!ok && body.outcome === undefined && isWriteTool(toolName)) {
    if (code && NOT_APPLIED_CODES.has(code) && body.applied !== true) extra.outcome = "not_applied";
    else if (code === "timeout" || body.kind === "timeout") extra.outcome = "unknown";
  }
  const out = { ok, ...extra, ...body, ...(body.ok === undefined ? {} : { ok }) };
  const next: ToolCallResult = { ...response, content: [{ type: "text", text: JSON.stringify(out) }, ...response.content.slice(1)] } as ToolCallResult;
  if (structuredResultsOn()) (next as { structuredContent?: unknown }).structuredContent = out;
  return next;
}

/** The tool takes isolate_layers (its own, or one of a family's members): rendering only the plate leaves a screen draft out. */
function hasIsolateLayers(tool: ToolDefinition<any>, args: Record<string, unknown>): boolean {
  const family = tool as FamilyTool;
  if (Array.isArray(family.members)) {
    const picked = familyMemberCall(family, args);
    return picked ? hasIsolateLayers(picked.member.tool, picked.args) : false;
  }
  const props = ((tool.inputJsonSchema ?? zodToJsonSchema(tool.schema)) as { properties?: Record<string, unknown> }).properties ?? {};
  return Object.prototype.hasOwnProperty.call(props, "isolate_layers");
}

async function callToolOnce(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
  ctx: ToolContext,
  opts: CallOptions = {}
): Promise<ToolCallResult> {
  const via = opts.via ?? "direct";
  const usage = (e: Pick<UsageEntry, "ms" | "ok" | "errorKind" | "error" | "resultOk" | "resultKind" | "resultError" | "waitedMs" | "verdict">, extra?: Partial<UsageEntry>, response?: ToolCallResult) =>
    recordUsage(ctx, { tool: toolName, toolset: opts.toolset, client: opts.client, via, ...extra, ...e, resultChars: resultCharsOf(response) });
  const tool = findTool(toolName);
  if (!tool) {
    const response = envelope(formatToolError(new Error(`Unknown tool: ${oneLine(toolName)}`)), toolName);
    usage({ ms: 0, ok: false, errorKind: "unknown_tool", error: "Unknown tool" }, undefined, response);
    return response;
  }

  // A hidden fleet instance has no window and no person: tools that need either say so, and nothing runs.
  if (isHeadless() && HEADLESS_REFUSED[toolName]) {
    const response = envelope(headlessRefusal(toolName), toolName);
    usage({ ms: 0, ok: false, errorKind: "headless", error: "Headless instance" }, undefined, response);
    return response;
  }

  const parsed = tool.schema.safeParse(rawArgs ?? {});
  const extra = toolName === "ae_run_jsx" ? runJsxFields(parsed.success ? parsed.data : rawArgs) : undefined;
  if (!parsed.success) {
    const why = `Invalid arguments for ${toolName}: ${formatArgIssues(parsed.error.issues)}`;
    const response = envelope(formatToolError(new Error(why)), toolName);
    usage({ ms: 0, ok: false, errorKind: "invalid_args", error: why }, extra, response);
    return response;
  }

  // One line per tool call in the service log. The panel's tiles, reply-time
  // chart and Log are built from these lines (panel/client/common.js, parseToolLine).
  const started = Date.now();
  try {
    // One hide and one show of the screen draft for the whole call, whatever the number of renders (draft-hide.ts).
    // Only a call that writes hides it; a read-only call leaves it and warns when it is in the frames measured.
    const scoped = await runDraftScope(ctx, toolName, () => tool.handler(parsed.data, ctx), { writes: callWrites(tool, parsed.data as Record<string, unknown>), isolate: hasIsolateLayers(tool, parsed.data as Record<string, unknown>) });
    const output = scoped.value;
    if (output && typeof output === "object" && !Array.isArray(output)) {
      const o = output as { notes?: unknown; warnings?: unknown };
      if (scoped.notes.length > 0) o.notes = Array.isArray(o.notes) ? [...o.notes, ...scoped.notes] : scoped.notes;
      // The warning goes in `warnings` when the result has none or has a list; a result whose `warnings` is something else gets it as a note.
      for (const w of scoped.warnings) {
        if (o.warnings === undefined || Array.isArray(o.warnings)) o.warnings = [...(Array.isArray(o.warnings) ? o.warnings : []), w];
        else o.notes = [...(Array.isArray(o.notes) ? o.notes : []), w.message];
      }
    }
    // A write that was kept but whose picture check failed is logged as failed, so the panel counts it
    // (its TOOL_LINE regex reads "failed"); it is still not an MCP error (the usage line keeps ok:true).
    const pictureFailed = (output as { code?: unknown } | null)?.code === PICTURE_CHECK_FAILED && (output as { ok?: unknown }).ok === false;
    if (pictureFailed) ctx.log?.("err", `tool ${toolName} failed (${Date.now() - started}ms): ${PICTURE_CHECK_FAILED}`);
    else ctx.log?.("ok", `tool ${toolName} ok (${Date.now() - started}ms)`);
    // `ok` means no MCP error. A handler that returns { ok: false } without throwing is a failure the report must see.
    const failure = resultFailureOf(output);
    const verdict = pictureVerdictOf(output);
    const waitedMs = waitedMsOf(output);
    const response = envelope(formatToolResponse(output, takeImages(output)), toolName);
    usage(
      failure
        ? { ms: Date.now() - started, ok: true, resultOk: false, resultKind: failure.kind, resultError: failure.error, waitedMs, verdict }
        : { ms: Date.now() - started, ok: true, waitedMs, verdict },
      extra,
      response
    );
    return response;
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 200);
    ctx.log?.("err", `tool ${toolName} failed (${Date.now() - started}ms): ${why}`);
    const response = envelope(formatToolError(err), toolName);
    usage({ ms: Date.now() - started, ok: false, errorKind: errorKindOf(err), error: errorTextOf(err) }, extra, response);
    return response;
  }
}
