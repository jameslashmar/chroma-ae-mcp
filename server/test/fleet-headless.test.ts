import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HEADLESS_ENV, HEADLESS_NOTE, INSTANCE_ENV, PORT_ENV } from "../src/instance.js";
import { HEADLESS_POPUP_ASK, HEADLESS_POPUP_ONLY_IN_AE, PopupCenter } from "../src/popups.js";
import { callTool, HEADLESS_REFUSED } from "../src/tool-call.js";
import type { ToolContext } from "../src/tools/common.js";
import { resetPanelsTestOverrides, setPanelsTestOverrides } from "../src/tools/ext/panels.js";
import type { EnrichedDialog } from "../src/tools/ext/dialogs.js";
import { askTools } from "../src/tools/ext/ask.js";

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of [HEADLESS_ENV, INSTANCE_ENV, PORT_ENV]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  resetPanelsTestOverrides();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** A hidden fleet instance: the fleet sets the instance id and the port to the same value, and HEADLESS=1. */
function asHeadlessInstance(id = "7801"): void {
  process.env[INSTANCE_ENV] = id;
  process.env[PORT_ENV] = id;
  process.env[HEADLESS_ENV] = "1";
}

function dlg(over: Partial<EnrichedDialog> = {}): EnrichedDialog {
  return {
    handle: 100,
    title: "After Effects",
    class: "#32770",
    isModal: true,
    text: "Replace the footage?",
    buttons: [
      { name: "Yes", automationId: "6", enabled: true },
      { name: "No", automationId: "7", enabled: true },
    ],
    checkboxes: [],
    boundingRect: { x: 0, y: 0, width: 320, height: 140 },
    screenshot: null,
    first_seen: "2026-12-01T10:00:00.000Z",
    caused_by_op: null,
    kind: "question",
    ...over,
  };
}

function center(headless: boolean | undefined, dialogs: EnrichedDialog[]) {
  const logs: string[] = [];
  const c = new PopupCenter({
    list: async () => ({ ok: true, dialogs }),
    markShown: () => undefined,
    respond: async () => ({ ok: false }),
    log: (l, m) => logs.push(`${l} ${m}`),
    ...(headless === undefined ? {} : { headless }),
  });
  return { c, logs };
}

describe("headless popups", () => {
  it("a popup no Chroma call raised needs an answer in a headless instance", async () => {
    const { c, logs } = center(true, [dlg()]);
    await c.refresh();
    const report = c.takeReport() as { open: Array<{ caused_by_us: boolean }>; next: string };
    expect(report.open).toHaveLength(1);
    expect(report.open[0].caused_by_us).toBe(false);
    expect(report.next).toContain(HEADLESS_POPUP_ASK);
    expect(report.next).toContain("Nobody is at this After Effects");
    expect(report.next).not.toContain("leave it to the user");
    expect(logs.join("\n")).not.toContain("left to you");
  });

  it("without headless it is left to the user, as before", async () => {
    for (const flag of [undefined, false]) {
      const { c } = center(flag, [dlg()]);
      await c.refresh();
      const report = c.takeReport() as { next: string };
      expect(report.next).toContain("leave it to the user and do not ask about it");
      expect(report.next).not.toContain("Nobody is at this After Effects");
    }
  });

  it("buttons nobody can press say so and offer ae_fleet restart", async () => {
    // A painted popup whose buttons were not read on their pills: nothing is pressable.
    const d = dlg({
      buttons: [{ name: "Resolve", automationId: "", enabled: true, source: "ocr" }],
      unattended: { answerable: [], default_button: null, note: "none" },
    });
    const { c } = center(true, [d]);
    await c.refresh();
    const report = c.takeReport() as { open: Array<{ buttons: Array<{ only_in_after_effects?: boolean }> }>; next: string };
    expect(report.open[0].buttons[0].only_in_after_effects).toBe(true);
    expect(report.next).toContain(HEADLESS_POPUP_ONLY_IN_AE);
    expect(report.next).toContain("ae_fleet");
    // The advice is not "offer a restart": it needs force, loses unsaved work, and is the user's call.
    expect(HEADLESS_POPUP_ONLY_IN_AE).toMatch(/force: true/);
    expect(HEADLESS_POPUP_ONLY_IN_AE).toMatch(/loses any unsaved work/);
    expect(HEADLESS_POPUP_ONLY_IN_AE).toMatch(/user's decision/);
    expect(HEADLESS_POPUP_ONLY_IN_AE).not.toMatch(/offer to restart/);
    const plain = center(false, [d]);
    await plain.c.refresh();
    const before = plain.c.takeReport() as { next: string };
    expect(before.next).toContain("the user clicks them in After Effects");
    expect(before.next).not.toContain("ae_fleet");
  });
});

describe("headless tools", () => {
  const ctx = {} as unknown as ToolContext;

  it("refuses the screen tools with kind headless, the note and the alternative", async () => {
    asHeadlessInstance();
    for (const name of Object.keys(HEADLESS_REFUSED)) {
      const res = await callTool(name, {}, ctx);
      expect((res as { isError?: boolean }).isError).toBe(true);
      const body = JSON.parse(res.content[0].text);
      expect(body).toMatchObject({ kind: "headless", code: "headless", ok: false, headless: HEADLESS_NOTE });
      expect(body.instead).toBe(HEADLESS_REFUSED[name]);
    }
    expect(HEADLESS_REFUSED.ae_ui_screenshot).toContain("ae_snapshot_frame");
  });

  const ask = askTools.find((t) => t.name === "ae_ask_user")!;
  const question = { question: "Which look?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };

  it("ae_ask_user says nobody is at After Effects, only when headless", async () => {
    const plain: any = await ask.handler(question, ctx);
    expect(plain.status).toBe("ask_in_chat");
    expect(plain.nobody_at_after_effects).toBeUndefined();
    asHeadlessInstance();
    const hidden: any = await ask.handler(question, ctx);
    expect(hidden.status).toBe("ask_in_chat");
    expect(hidden.nobody_at_after_effects).toBe(HEADLESS_NOTE);
  });

  it("HEADLESS=1 without a valid instance is not headless", async () => {
    const leaks: Array<Record<string, string>> = [
      {},
      { [INSTANCE_ENV]: "7801" },
      { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7802" },
      { [INSTANCE_ENV]: "a_b", [PORT_ENV]: "a_b" },
      { [PORT_ENV]: "7801" },
    ];
    // Never look at a real screen: the screenshot tool thinks it is on an unsupported OS.
    setPanelsTestOverrides({ platform: "linux", ps1Runner: async () => { throw new Error("must not run"); } });
    for (const extra of leaks) {
      for (const k of [INSTANCE_ENV, PORT_ENV]) delete process.env[k];
      process.env[HEADLESS_ENV] = "1";
      Object.assign(process.env, extra);
      const label = JSON.stringify(extra);
      const res = await callTool("ae_ui_screenshot", {}, ctx).catch((e) => ({ thrown: String(e) }) as any);
      const text = (res as any).content?.[0]?.text ?? "";
      expect(text, label).not.toContain('"kind":"headless"');
      const plain: any = await ask.handler(question, ctx);
      expect(plain.status, label).toBe("ask_in_chat");
      expect(plain.nobody_at_after_effects, label).toBeUndefined();
    }
    resetPanelsTestOverrides();
  });
});

describe("a leaked HEADLESS in a normal After Effects", () => {
  it("leaves PopupCenter in normal mode (the popup is left to the user)", async () => {
    const { createPanelMcp } = await import("../src/panel-entry.js");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fleet-hl-"));
    const mcp = createPanelMcp({ dataDir: tmp, evalScript: async () => ({ ok: true as const, result: {}, durationMs: 1 }), watchAssets: false });
    try {
      expect((mcp.ctx.popups as any).deps.headless).toBe(false);
    } finally {
      mcp.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.env[HEADLESS_ENV] = "1";
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fleet-hl-"));
    const mcp2 = createPanelMcp({ dataDir: tmp2, evalScript: async () => ({ ok: true as const, result: {}, durationMs: 1 }), watchAssets: false });
    try {
      expect((mcp2.ctx.popups as any).deps.headless).toBe(false);
    } finally {
      mcp2.stop();
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
    // and with a real fleet instance it is headless
    asHeadlessInstance();
    const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fleet-hl-"));
    const mcp3 = createPanelMcp({ dataDir: tmp3, evalScript: async () => ({ ok: true as const, result: {}, durationMs: 1 }), watchAssets: false });
    try {
      expect((mcp3.ctx.popups as any).deps.headless).toBe(true);
    } finally {
      mcp3.stop();
      fs.rmSync(tmp3, { recursive: true, force: true });
    }
  });
});
