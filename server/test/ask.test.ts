import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AskStore, validCurve } from "../src/asks.js";
import type { ToolContext } from "../src/tools/common.js";
import { AeAskUserSchema, askTools, checkImagePath } from "../src/tools/ext/ask.js";
import { ALL_TOOLS } from "../src/tools/registry.js";

const tool = askTools.find((t) => t.name === "ae_ask_user")!;

const EASE_OPTIONS = [
  { id: "gentle", label: "Gentle", curve: [0.25, 0.1, 0.25, 1] },
  { id: "snappy", label: "Snappy", curve: [0.2, 0, 0, 1] },
];

function choiceQuestion(store: AskStore, extra: Record<string, unknown> = {}) {
  return store.ask({
    question: "How long?",
    kind: "choice",
    options: [
      { id: "a", label: "2 s" },
      { id: "b", label: "3 s" },
    ],
    multi_select: false,
    allow_other: true,
    ...extra,
  });
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("AskStore", () => {
  it("lists open questions oldest first and hands the answer to a waiter", async () => {
    const store = new AskStore();
    const q1 = choiceQuestion(store);
    const q2 = choiceQuestion(store, { question: "Which colour?" });
    expect(store.open().map((q) => q.id)).toEqual([q1.id, q2.id]);

    const waiting = store.wait(q1.id, 5000);
    expect(store.answer(q1.id, { choice_ids: ["b"] })).toMatchObject({ ok: true });
    await expect(waiting).resolves.toMatchObject({ status: "answered", choice_ids: ["b"] });
    expect(store.open().map((q) => q.id)).toEqual([q2.id]);
    expect(store.answer(q1.id, { choice_ids: ["a"] })).toEqual({ ok: false, error: "already answered" });
  });

  it("resolves null when the wait runs out, and keeps the question open", async () => {
    const store = new AskStore();
    const q = choiceQuestion(store);
    await expect(store.wait(q.id, 10)).resolves.toBeNull();
    expect(store.open()).toHaveLength(1);
    store.answer(q.id, { other: "4 s please" });
    await expect(store.wait(q.id, 10)).resolves.toMatchObject({ status: "answered", other: "4 s please", choice_ids: [] });
  });

  it("rejects answers the question does not allow", () => {
    const store = new AskStore();
    const q = choiceQuestion(store, { allow_other: false });
    expect(store.answer(q.id, { choice_ids: ["zzz"] })).toEqual({ ok: false, error: "unknown option zzz" });
    expect(store.answer(q.id, { choice_ids: ["a", "b"] })).toEqual({ ok: false, error: "only one option may be chosen" });
    expect(store.answer(q.id, { other: "free text" })).toEqual({ ok: false, error: "this question takes no free-text answer" });
    expect(store.answer(q.id, {})).toEqual({ ok: false, error: "empty answer" });
    expect(store.answer("nope", { choice_ids: ["a"] })).toEqual({ ok: false, error: "unknown question" });
  });

  it("records a dismissal", async () => {
    const store = new AskStore();
    const q = choiceQuestion(store);
    store.answer(q.id, { dismissed: true });
    await expect(store.wait(q.id, 10)).resolves.toMatchObject({ status: "dismissed", choice_ids: [] });
  });

  it("keeps the curve only on ease questions", () => {
    const store = new AskStore();
    const ease = store.ask({ question: "Ease?", kind: "ease", options: EASE_OPTIONS, multi_select: false, allow_other: true });
    const plain = choiceQuestion(store);
    const a = store.answer(ease.id, { choice_ids: ["snappy"], curve: [0.2, 0, 0.1, 1.1049] });
    const b = store.answer(plain.id, { choice_ids: ["a"], curve: [0.2, 0, 0.1, 1.1] });
    expect(a.ok && a.answer.curve).toEqual([0.2, 0, 0.1, 1.105]);
    expect(b.ok && b.answer.curve).toBeUndefined();
  });

  it("drops answered questions after an hour", () => {
    let now = 1_000_000;
    const store = new AskStore(() => now);
    const q = choiceQuestion(store);
    store.answer(q.id, { choice_ids: ["a"] });
    now += 61 * 60 * 1000;
    choiceQuestion(store); // asking prunes
    expect(store.get(q.id)).toBeNull();
  });

  it("validates curves", () => {
    expect(validCurve([0.2, -0.5, 0.8, 1.5])).toEqual([0.2, -0.5, 0.8, 1.5]);
    expect(validCurve([1.2, 0, 0.5, 1])).toBeUndefined();
    expect(validCurve([0.2, 0, 0.5])).toBeUndefined();
    expect(validCurve("0,0,1,1")).toBeUndefined();
  });
});

describe("ae_ask_user", () => {
  function ctxWith(store?: AskStore) {
    const opened: string[] = [];
    const ctx = {
      asks: store,
      cep: { listExtensions: () => [], openExtension: (id: string) => (opened.push(id), true) },
    } as unknown as ToolContext;
    return { ctx, opened };
  }

  it("is registered", () => {
    expect(ALL_TOOLS.some((t) => t.name === "ae_ask_user")).toBe(true);
  });

  it("never puts a question in the panel: an ease comes back to be asked in the chat, with its curves", async () => {
    const store = new AskStore();
    const { ctx, opened } = ctxWith(store);
    const args = AeAskUserSchema.parse({ question: "Ease?", kind: "ease", options: EASE_OPTIONS, context: "Box > Position" });
    const out = await tool.handler(args, ctx);
    expect(store.open()).toHaveLength(0);
    expect(opened).toEqual([]);
    expect(out).toMatchObject({
      status: "ask_in_chat",
      question: "Ease?",
      context: "Box > Position",
      kind: "ease",
      multi_select: false,
      allow_other: true,
      options: [
        { id: "gentle", label: "Gentle", curve: [0.25, 0.1, 0.25, 1] },
        { id: "snappy", label: "Snappy", curve: [0.2, 0, 0, 1] },
      ],
    });
    expect(out.message).toMatch(/question block/);
    expect(out.message).toMatch(/not in After Effects/);
    expect(out.message).toMatch(/ae_set_keyframe_ease/);
  });

  it("hands back a plain choice, several answers or pictures to ask in the chat when the client takes no questions", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ask-"));
    tmpDirs.push(dir);
    const png = path.join(dir, "variant.png");
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const store = new AskStore();
    const { ctx, opened } = ctxWith(store);
    const plain = await tool.handler(AeAskUserSchema.parse({ question: "How long?", options: [{ id: "a", label: "2 s", description: "Short" }, { id: "b", label: "3 s" }] }), ctx);
    expect(plain).toMatchObject({ status: "ask_in_chat", kind: "choice", options: [{ id: "a", label: "2 s", description: "Short" }, { id: "b", label: "3 s" }] });
    const multi = await tool.handler(AeAskUserSchema.parse({ question: "Which?", multi_select: true, options: [{ id: "a", label: "A" }, { id: "b", label: "B", image_path: png }] }), ctx);
    expect(multi).toMatchObject({ status: "ask_in_chat", multi_select: true, options: [{ id: "a" }, { id: "b", image_path: png }] });
    expect(multi.message).toMatch(/picture/);
    expect(store.open()).toHaveLength(0);
    expect(opened).toEqual([]);
  });

  // AskUserQuestion takes 2 to 4 options; ae_ask_user allows 8 and ae_variants 6.
  it("asks more than 4 options as a numbered list, keeping every option", async () => {
    const { ctx } = ctxWith(new AskStore());
    const four = Array.from({ length: 4 }, (_, i) => ({ id: `o${i}`, label: `Option ${i}` }));
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `o${i}`, label: `Option ${i}` }));
    const fits = await tool.handler(AeAskUserSchema.parse({ question: "Which?", options: four }), ctx);
    expect(fits.message).toMatch(/one question block/);
    expect(fits.message).not.toMatch(/more than a question block takes/);
    const many = await tool.handler(AeAskUserSchema.parse({ question: "Which?", options: six }), ctx);
    expect(many.options).toHaveLength(6);
    expect(many.message).toMatch(/It has 6 options, more than a question block takes \(AskUserQuestion: 2 to 4\), so ask it as a short numbered list/);
    expect(many.message).toMatch(/Do not cut options/);
    expect(many.message).not.toMatch(/one question block/);
  });

  it("answers an old ask_id call clearly: nothing is kept to wait for", async () => {
    const { ctx } = ctxWith(new AskStore());
    await expect(tool.handler(AeAskUserSchema.parse({ ask_id: "ask_missing" }), ctx)).resolves.toMatchObject({
      ok: false,
      error: "unknown_ask_id",
    });
  });

  it("works without the panel-hosted MCP too", async () => {
    const { ctx } = ctxWith(undefined);
    await expect(
      tool.handler(AeAskUserSchema.parse({ question: "Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }), ctx)
    ).resolves.toMatchObject({ status: "ask_in_chat", question: "Q?" });
  });

  it("validates the arguments", () => {
    const ok = (v: unknown) => AeAskUserSchema.safeParse(v).success;
    expect(ok({ question: "Q?" })).toBe(false); // no options
    expect(ok({ question: "Q?", options: [{ id: "a", label: "A" }] })).toBe(false); // one option
    expect(ok({ question: "Q?", kind: "ease", options: [{ id: "a", label: "A", curve: [0, 0, 1, 1] }, { id: "b", label: "B" }] })).toBe(false);
    expect(ok({ question: "Q?", options: [{ id: "a", label: "A" }, { id: "a", label: "B" }] })).toBe(false);
    expect(ok({ question: "Q?", options: [{ id: "a", label: "A", curve: [1.5, 0, 0, 1] }, { id: "b", label: "B" }] })).toBe(false);
    expect(ok({ ask_id: "ask_1" })).toBe(true);
  });

  it("checks image paths before asking", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ask-"));
    tmpDirs.push(dir);
    const png = path.join(dir, "variant.png");
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(checkImagePath(png)).toBeNull();
    expect(checkImagePath("relative.png")).toMatch(/absolute/);
    expect(checkImagePath(path.join(dir, "missing.png"))).toMatch(/does not exist/);
    expect(checkImagePath(path.join(dir, "notes.txt"))).toMatch(/PNG or JPEG/);

    const store = new AskStore();
    const { ctx } = ctxWith(store);
    const out = await tool.handler(
      AeAskUserSchema.parse({
        question: "Which look?",
        options: [{ id: "a", label: "A", image_path: path.join(dir, "missing.png") }, { id: "b", label: "B" }],
      }),
      ctx
    );
    expect(out).toMatchObject({ ok: false, error: "bad_image" });
    expect(store.open()).toHaveLength(0);
  });
});
