import { currentCall } from "../../call-context.js";
/**
 * server/src/tools/ext/ask.ts
 *
 * ae_ask_user: a question for the user, asked in the chat and never in the
 * After Effects panel (the user's rule: no questions in the panel). A client
 * that handles MCP elicitation asks a plain single choice in its own UI and the
 * answer comes back here; anything else comes back as `ask_in_chat`, the
 * question ready for the agent to ask as a question block in the chat.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { AskAnswer, AskQuestion } from "../../asks.js";
import type { ToolDefinition } from "../common.js";
import { EASE_CURVE_ARRAY_SCHEMA } from "./animate.js";
import { HEADLESS_NOTE, isHeadless } from "../../instance.js";

export const DEFAULT_WAIT_SECONDS = 120;
/** The most options a client's question block takes (Claude Code's AskUserQuestion: 2 to 4). */
export const QUESTION_BLOCK_MAX_OPTIONS = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const AskOptionSchema = z.object({
  id: z.string().min(1).max(40).describe("Short id returned when the user picks this option."),
  label: z.string().min(1).max(120),
  description: z.string().max(400).optional(),
  curve: EASE_CURVE_ARRAY_SCHEMA.optional().describe(
    "cubic-bezier [x1, y1, x2, y2] (CSS convention). Required on every option of an ease question."
  ),
  image_path: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Absolute path of a PNG or JPEG shown with the option, such as an ae_contact_sheet or ae_snapshot_frame of that variant."
    ),
});

export const AeAskUserSchema = z
  .object({
    ask_id: z
      .string()
      .min(1)
      .optional()
      .describe("No longer used: questions are not kept in the panel to wait for. Kept so an older call gets a clear answer."),
    question: z.string().min(1).max(500).optional(),
    kind: z
      .enum(["choice", "ease"])
      .optional()
      .describe(
        "'choice' (default): pick among the options. 'ease': each option is a cubic-bezier curve, shown with its numbers so the user can compare them."
      ),
    options: z.array(AskOptionSchema).min(2).max(8).optional(),
    multi_select: z.boolean().optional().describe("Allow several options. Default false."),
    allow_other: z.boolean().optional().describe("Let the user type their own answer. Default true."),
    context: z
      .string()
      .max(300)
      .optional()
      .describe("One line under the question, such as which layer and keys it is about."),
    wait_seconds: z
      .number()
      .int()
      .min(0)
      .max(600)
      .optional()
      .describe(
        `How long the client's own question UI (MCP elicitation) waits for the answer (default ${DEFAULT_WAIT_SECONDS}). Questions asked in the chat do not wait.`
      ),
  })
  .refine((v) => v.ask_id !== undefined || (v.question !== undefined && v.options !== undefined), {
    message: "Give a question and options, or the ask_id of an earlier question.",
  })
  .refine((v) => v.kind !== "ease" || (v.options ?? []).every((o) => o.curve !== undefined), {
    message: "Every option of an ease question needs a curve.",
  })
  .refine((v) => new Set((v.options ?? []).map((o) => o.id)).size === (v.options ?? []).length, {
    message: "Option ids must be unique.",
  });

export function checkImagePath(p: string): string | null {
  if (!path.isAbsolute(p)) return `image_path must be absolute: ${p}`;
  if (!/\.(png|jpe?g)$/i.test(p)) return `image_path must be a PNG or JPEG: ${p}`;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return `image_path is not a file: ${p}`;
    if (st.size > MAX_IMAGE_BYTES) return `image_path is over 8 MB: ${p}`;
  } catch {
    return `image_path does not exist: ${p}`;
  }
  return null;
}

/** What the agent gets back for a question and its answer, if any. */
type ElicitArgs = { question: string; options: Array<{ id: string; label: string; description?: string }>; context?: string; allow_other?: boolean };

/**
 * Asks through the client (MCP elicitation/create): an enum of the options, plus a free-text field when
 * allow_other. Null when the client refuses the request, so the question is asked in the chat instead.
 */
export async function askByElicitation(
  request: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown> | null>,
  args: ElicitArgs,
  timeoutMs: number
): Promise<Record<string, unknown> | null> {
  const allowOther = args.allow_other ?? true;
  const ids = args.options.map((o) => o.id);
  const lines = [args.question, ...(args.context ? [args.context] : []), ...args.options.filter((o) => o.description).map((o) => `${o.label}: ${o.description}`)];
  const requestedSchema = {
    type: "object",
    properties: {
      choice: { type: "string", title: "Answer", enum: ids, enumNames: args.options.map((o) => o.label) },
      ...(allowOther ? { other: { type: "string", title: "Or your own answer" } } : {}),
    },
    required: allowOther ? [] : ["choice"],
  };
  const res = await request("elicitation/create", { message: lines.join("\n"), requestedSchema }, timeoutMs);
  if (!res) {
    return {
      status: "no_answer",
      via: "elicitation",
      question: args.question,
      message: "The user did not answer in the client in time. Ask again later, or go on with a sensible default and say which.",
    };
  }
  if (res.error) return null;
  const result = (res.result ?? {}) as { action?: string; content?: { choice?: unknown; other?: unknown } };
  const q: AskQuestion = {
    id: `elicit_${Date.now()}`,
    question: args.question,
    kind: "choice",
    options: args.options as AskQuestion["options"],
    multi_select: false,
    allow_other: allowOther,
    ...(args.context ? { context: args.context } : {}),
    asked_at: Date.now(),
  };
  const choice = typeof result.content?.choice === "string" && ids.includes(result.content.choice) ? [result.content.choice] : [];
  const other = typeof result.content?.other === "string" && result.content.other.trim() ? result.content.other.trim().slice(0, 2000) : undefined;
  if (result.action === "accept" && (choice.length || other)) {
    return { ...presentAnswer(q, { status: "answered", choice_ids: choice, ...(other ? { other } : {}), answered_at: Date.now() }), via: "elicitation" };
  }
  return { ...presentAnswer(q, { status: "dismissed", choice_ids: [], answered_at: Date.now() }), via: "elicitation" };
}

export function presentAnswer(q: AskQuestion, a: AskAnswer | undefined | null) {
  if (!a) {
    return {
      status: "waiting" as const,
      ask_id: q.id,
      question: q.question,
      message:
        "No answer yet. Ask it in the chat, or carry on with a sensible default and say which.",
    };
  }
  if (a.status === "dismissed") {
    return {
      status: "dismissed" as const,
      ask_id: q.id,
      question: q.question,
      message: "The user dismissed the question. Don't ask it again unprompted; go on with a sensible default and say which.",
    };
  }
  const byId = new Map(q.options.map((o) => [o.id, o]));
  return {
    status: "answered" as const,
    ask_id: q.id,
    question: q.question,
    chosen: a.choice_ids.map((id) => ({ id, label: byId.get(id)?.label ?? id })),
    ...(a.other ? { other: a.other } : {}),
    ...(a.curve
      ? {
          curve: a.curve,
          edited: !a.choice_ids.some((id) => sameCurve(byId.get(id)?.curve, a.curve)),
          next: "Apply it with ae_set_keyframe_ease { ease: { curve } }. Ask whether it should become the user's default; if so, save it with ae_taste.",
        }
      : {}),
    answered_after_s: Math.round((a.answered_at - q.asked_at) / 100) / 10,
  };
}

function sameCurve(a: number[] | undefined, b: number[] | undefined): boolean {
  return !!a && !!b && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-3);
}

/** How an option is shown in the chat: its label, what it means, and (for an ease) its curve in numbers. */
function chatOption(o: { id: string; label: string; description?: string; curve?: number[]; image_path?: string }) {
  return {
    id: o.id,
    label: o.label,
    ...(o.description ? { description: o.description } : {}),
    ...(o.curve ? { curve: o.curve } : {}),
    ...(o.image_path ? { image_path: o.image_path } : {}),
  };
}

/** The question handed back for the agent to ask in the chat. */
export function askInChat(args: {
  question: string;
  options: Array<{ id: string; label: string; description?: string; curve?: number[]; image_path?: string }>;
  kind?: "choice" | "ease";
  multi_select?: boolean;
  allow_other?: boolean;
  context?: string;
}) {
  const ease = args.kind === "ease";
  const pictures = args.options.some((o) => o.image_path);
  const fitsBlock = args.options.length <= QUESTION_BLOCK_MAX_OPTIONS;
  const how = [
    "Ask this in the chat, not in After Effects (the user's rule: no questions in the Chroma panel).",
    fitsBlock
      ? "Use your client's question tool if it has one (in Claude Code, AskUserQuestion): one question block with this question, these options as its choices (label and description; multiSelect as given), in the user's language; the user can always type their own answer. Without such a tool, ask it as a short numbered list."
      : `It has ${args.options.length} options, more than a question block takes (AskUserQuestion: 2 to ${QUESTION_BLOCK_MAX_OPTIONS}), so ask it as a short numbered list (label and description, in the user's language; several picks allowed when multi_select is true) and let the user answer by number or in their own words. Do not cut options to fit a question block.`,
    ...(ease ? ["Each option is an ease: put its cubic-bezier numbers in the option's description so the user can compare them; the picked curve (or the numbers the user types) goes straight into ae_set_keyframe_ease { ease: { curve } }."] : []),
    ...(pictures ? ["Show each option's picture (image_path) before asking, if you can show images; otherwise say where they are."] : []),
    "Then go on with the answer: there is no need to call ae_ask_user again for it.",
  ];
  return {
    status: "ask_in_chat" as const,
    question: args.question,
    ...(args.context ? { context: args.context } : {}),
    kind: args.kind ?? "choice",
    options: args.options.map(chatOption),
    multi_select: args.multi_select ?? false,
    allow_other: args.allow_other ?? true,
    message: how.join(" "),
  };
}

/** In a hidden fleet instance the answer can only come from the chat: the result says nobody is at After Effects. Unchanged otherwise. */
function withHeadlessNote<T extends object>(result: T): T | (T & { nobody_at_after_effects: string }) {
  return isHeadless() ? { ...result, nobody_at_after_effects: HEADLESS_NOTE } : result;
}

export const askTools: ToolDefinition<any>[] = [
  {
    name: "ae_ask_user",
    description:
      "Ask the user a question in the chat. Questions never appear in the Chroma panel inside After Effects (the user's rule). " +
      "When the client handles MCP elicitation and the question is a plain single choice without pictures, it is asked in the client's own UI and the answer comes back here (via: 'elicitation'; 'no_answer' when it was not answered in time; 'dismissed'). " +
      "Otherwise the result is status 'ask_in_chat' with the question ready to ask: ask it in the chat as a question block (your client's question tool, such as AskUserQuestion, with the options as its choices), or as a short numbered list without one, then go on with the answer. " +
      "Use it when a choice is the user's to make (a look, a timing, which variant), and show rather than describe: give each option an image (an ae_contact_sheet of that variant) or, with kind 'ease', a curve. " +
      "For eases, offer 3 or 4 distinct curves (for example gentle [0.25,0.1,0.25,1], snappy [0.2,0,0,1], expo out [0.16,1,0.3,1], anticipate [0.6,-0.28,0.74,0.05] on non-spatial properties); the chosen curve goes straight into ae_set_keyframe_ease. " +
      "Ask one thing at a time. Never touches the project.",
    schema: AeAskUserSchema,
    handler: async (args) => {
      if (args.ask_id) {
        return {
          ok: false,
          error: "unknown_ask_id",
          message: "Questions are no longer kept in the Chroma panel, so there is nothing to wait for under an ask_id. Ask the question in the chat instead.",
        };
      }
      for (const o of args.options) {
        if (o.image_path) {
          const problem = checkImagePath(o.image_path);
          if (problem) return { ok: false, error: "bad_image", message: problem };
        }
      }
      // A client that handles elicitation asks in its own UI: a plain choice, one answer, no pictures.
      const call = currentCall();
      if (call?.request && (args.kind ?? "choice") === "choice" && !args.multi_select && !args.options.some((o: { image_path?: string }) => o.image_path)) {
        const viaClient = await askByElicitation(call.request, { ...args, question: args.question, options: args.options }, (args.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000);
        if (viaClient) return withHeadlessNote(viaClient);
      }
      return withHeadlessNote(askInChat({ ...args, question: args.question, options: args.options }));
    },
  },
];
