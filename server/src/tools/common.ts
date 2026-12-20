import { CancelledError } from "../call-context.js";
import { zodToJsonSchema } from "../schema.js";
import * as path from "node:path";
import { z } from "zod";
import type { AskStore } from "../asks.js";
import type { PopupCenter } from "../popups.js";
import { BridgeError, type HostTransport } from "../host.js";
import type { PeersFn } from "../instances.js";
import { defaultDataDir, QuarantineBlockedError, type QuarantineStore } from "../quarantine.js";
import { boundOutput } from "../receipts.js";
import type { ImagePart } from "../proof-image.js";
import { QueueWaitError, type SingleWriterQueue } from "../queue.js";
import type { SettingsStore } from "../settings.js";

export const AGENT_SAFETY_GUIDANCE =
  "IMPORTANT: (1) Always re-read project/comp state before writing. " +
  "(2) Long synchronous loops in ExtendScript freeze After Effects' UI. " +
  "(3) The user may be editing live in After Effects, so a target guard failure (kind: 'guard') means STOP and re-read state—do NOT retry with stale expectations.";

export const ExpectSchema = z
  .object({
    project_path: z
      .string()
      .min(1)
      .describe(
        "Expected absolute path to the open .aep project file, or '<unsaved>' if the project has not been saved yet."
      ),
    comp_id: z
      .number()
      .int()
      .optional()
      .describe(
        "Optional expected CompItem ID. If provided, app.project.itemByID(comp_id) must be a CompItem."
      ),
  })
  .describe(
    "Target guard verified before any mutation runs. Refuses with kind:'guard' on mismatch."
  );

export type ExpectGuard = z.infer<typeof ExpectSchema>;

export const LayerSelectorSchema = z
  .object({
    index: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("1-based layer index in the composition."),
    name: z.string().min(1).optional().describe("Layer name."),
    id: z.number().int().optional().describe("Unique layer ID."),
  })
  .refine(
    (val) =>
      val.index !== undefined || val.name !== undefined || val.id !== undefined,
    {
      message: "Layer selector must specify at least one of: index, name, or id.",
    }
  )
  .describe("Identifies a layer within a composition by id, index, or name.");

export type LayerSelector = z.infer<typeof LayerSelectorSchema>;

export interface CepExtensionInfo {
  id: string;
  name: string;
  mainPath?: string;
  basePath?: string;
  type?: string;
}

export interface CepBridge {
  listExtensions(): Promise<CepExtensionInfo[]> | CepExtensionInfo[];
  openExtension(id: string): Promise<boolean> | boolean;
  /** Dispatches a CEP event in APPLICATION scope with `data` (a JSON string). Absent on an older panel service. */
  dispatchEvent?(type: string, data: string): boolean;
  /** Listens for a CEP event type; the handler gets event.data as CEP delivers it. Returns a function that removes the listener. */
  addEventListener?(type: string, handler: (data: unknown) => void): () => void;
}

export interface ToolContext {
  bridge: HostTransport;
  queue: SingleWriterQueue;
  quarantine: QuarantineStore;
  cep?: CepBridge;
  /** Server settings (auto checkpoints). Without it, the defaults apply. */
  settings?: SettingsStore;
  /** Questions for the user, shown in the panel. Only the panel-hosted MCP has it. */
  asks?: AskStore;
  /** After Effects popups as they appear (popups.ts): asked about, pressed, reported on the next result. Panel only. */
  popups?: PopupCenter;
  /** Where the server keeps its files (token, settings, global skills). */
  dataDir?: string;
  /**
   * Where files about this one running After Effects go (quarantine, session state, render job records):
   * `<dataDir>/instances/<id>` in a fleet instance (instance.ts), else unset and dataDir is used.
   */
  runtimeDir?: string;
  /** The other service folders of the shared state dir (see instances.ts). Absent: nothing is shared. */
  peers?: PeersFn;
  /** The panel service's own state (versions, eval queue, log paths), for ae_diagnostics. */
  serviceInfo?: () => Record<string, unknown>;
  /** The panel service's log (service.log). The panel counts some of its lines, e.g. "Checkpoint saved". */
  log?: (level: string, msg: string) => void;
}

export function dataDirOf(ctx: ToolContext): string {
  if (ctx.dataDir) return ctx.dataDir;
  if (ctx.settings) return path.dirname(ctx.settings.path);
  return defaultDataDir();
}

/** Where files about this one running After Effects go: ctx.runtimeDir, else dataDirOf(ctx) (a single After Effects). */
export function runtimeDirOf(ctx: ToolContext): string {
  return ctx.runtimeDir ?? dataDirOf(ctx);
}

export interface ToolDefinition<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  schema: TSchema;
  /** The JSON schema to show when it is not simply `schema`'s (a tool family merges its members'). */
  inputJsonSchema?: Record<string, unknown>;
  /**
   * Whether THIS call writes to the project (a mutating evalScript, a temporary comp). Default: isWriteTool(name), which is
   * per tool and so too coarse for a tool that takes an optional `expect` for some of its calls (call-writes.ts has the
   * rule for each such tool). A read-only call never switches the screen draft off (draft-hide.ts).
   */
  writesFor?: (args: z.infer<TSchema>) => boolean;
  handler: (
    args: z.infer<TSchema>,
    ctx: ToolContext
  ) => Promise<Record<string, unknown> | unknown>;
}

/**
 * Tool output is compact JSON (no indentation): it is read by a model, and the indentation was 25-52% of the characters.
 * `images` (proofImagePart) come after the JSON text as MCP image parts.
 */
export function formatToolResponse(
  data: unknown,
  images?: ImagePart[]
): {
  content: [{ type: "text"; text: string }, ...Array<{ type: "text"; text: string } | ImagePart>];
} {
  const bounded = boundOutput(data);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(bounded),
      },
      // Proof images (see proof-image.ts) follow the text; the JSON stays first.
      ...(images ?? []),
    ],
  };
}

export function formatToolError(err: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  if (err instanceof BridgeError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(err.toJSON()),
        },
      ],
    };
  }
  if (err instanceof QuarantineBlockedError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              kind: err.kind,
              message: err.message,
              quarantine: err.entries,
            }
          ),
        },
      ],
    };
  }
  if (err instanceof CancelledError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ kind: "cancelled", code: "cancelled", message: err.message, ...(err.outcome ? { outcome: err.outcome } : {}) }) }],
    };
  }
  if (err instanceof QueueWaitError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              kind: err.kind,
              message: err.message,
              op: err.op,
              waitedMs: err.waitedMs,
              behindOp: err.behindOp,
            }
          ),
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            kind: "error",
            message,
          }
        ),
      },
    ],
  };
}

/** The JSON schema a client sees for a tool: its own, or zodToJsonSchema of its zod schema. */
export function toolInputSchema(t: ToolDefinition<any>): Record<string, unknown> {
  return t.inputJsonSchema ?? (zodToJsonSchema(t.schema) as Record<string, unknown>);
}
