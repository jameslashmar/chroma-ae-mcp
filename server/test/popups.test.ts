import { afterEach, describe, expect, it } from "vitest";
import { followUpFor, PopupCenter, popupButtons, popupSaid, type PopupDeps } from "../src/popups.js";
import { callTool } from "../src/tool-call.js";
import type { ToolContext } from "../src/tools/common.js";
import { resetDialogsState, setDialogsTestOverrides, unattendedAnswers, type EnrichedDialog } from "../src/tools/ext/dialogs.js";

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

function dlg(over: Partial<EnrichedDialog> = {}): EnrichedDialog {
  return {
    handle: 100,
    title: "After Effects",
    class: "#32770",
    isModal: true,
    text: "The font Inter-Bold is missing. It was replaced with a default font.",
    buttons: [{ name: "OK", automationId: "2", enabled: true }],
    checkboxes: [],
    boundingRect: { x: 0, y: 0, width: 320, height: 140 },
    screenshot: "C:\\data\\dialogs\\dialog_100.png",
    first_seen: "2026-11-27T13:00:00.000Z",
    caused_by_op: null,
    kind: "info",
    ...over,
  };
}

type Channel = NonNullable<PopupDeps["clientChannel"]>;

/** A client that answers every question with `answer` (or never, with null), recording what it was asked. */
function client(answer: Record<string, unknown> | null) {
  const requests: Array<Record<string, unknown>> = [];
  const channel: Channel = () => async (method: string, params: Record<string, unknown>) => {
    requests.push({ method, ...params });
    return answer;
  };
  return { channel, requests };
}

/** A popup center with a scripted list and a respond that closes whatever it is asked to press. */
function rig(opts: { respondResult?: Record<string, unknown>; channel?: PopupDeps["clientChannel"]; now?: () => number } = {}) {
  let current: EnrichedDialog[] = [];
  const responded: Array<Record<string, unknown>> = [];
  const shown: number[] = [];
  const logs: string[] = [];
  const center = new PopupCenter({
    list: async () => ({ ok: true, dialogs: current }),
    markShown: (ds) => shown.push(...ds.map((d) => d.handle)),
    respond: async (args) => {
      responded.push(args);
      const r = opts.respondResult ?? { ok: true, closed: true, pressed: args.button };
      if (r.ok === true && r.closed === true) current = current.filter((d) => d.handle !== args.handle);
      return r;
    },
    clientChannel: opts.channel,
    ...(opts.now ? { now: opts.now } : {}),
    log: (level, msg) => logs.push(`${level} ${msg}`),
  });
  return {
    center,
    responded,
    shown,
    logs,
    set: (ds: EnrichedDialog[]) => {
      current = ds;
    },
    refresh: async () => {
      await center.refresh();
      await flush();
    },
  };
}

const yesNo = (over: Partial<EnrichedDialog> = {}) =>
  dlg({
    text: "Apply the change to 3 layers?",
    buttons: [
      { name: "Yes", automationId: "6", enabled: true },
      { name: "No", automationId: "7", enabled: true },
    ],
    kind: "question",
    caused_by_op: "op_8",
    ...over,
  });

describe("popups: seen, asked about in the chat only, and reported", () => {
  it("presses a one-button popup our own operation raised at once, and reports what it said (a missing font: check_files)", async () => {
    const r = rig();
    r.set([dlg({ caused_by_op: "op_7" })]);
    await r.refresh();
    expect(r.responded).toHaveLength(1);
    expect(r.responded[0]).toMatchObject({ handle: 100, button: "OK" });
    expect(r.responded[0].user_instruction).toBeUndefined();
    expect(r.shown).toEqual([100]);
    const report = r.center.takeReport() as any;
    expect(report.pressed_for_you).toEqual([expect.objectContaining({ pressed: "OK", said: expect.stringContaining("Inter-Bold is missing") })]);
    expect(report.next).toContain("Tell the user");
    expect(report.next).toContain("ae_fonts check_files");
    expect(r.logs.some((l) => /pressed "OK" \(automatically/.test(l))).toBe(true);
    // Once only.
    expect(r.center.takeReport()).toBeNull();
  });

  it("leaves a popup no call of ours raised to the user: nobody is asked, nothing is pressed, and it is told only while open", async () => {
    // The user's own work or another plug-in (a Cinema 4D bridge running its script): the Chroma panel and the client stay out of it.
    const c = client({ result: { action: "accept", content: { choice: "b0" } } });
    const r = rig({ channel: c.channel });
    r.set([dlg({ text: "Attempt was made to run a second script while another script was already running. Second script was not run." })]);
    await r.refresh();
    expect(c.requests).toHaveLength(0);
    expect(r.responded).toHaveLength(0);
    expect(r.logs.some((l) => l.includes("no Chroma call raised it; left to you"))).toBe(true);
    const open = r.center.takeReport() as any;
    expect(open.open[0]).toMatchObject({ handle: 100, caused_by_us: false });
    expect(open.open[0].asked_in).toBeUndefined();
    expect(open.next).toContain("leave it to the user and do not ask about it");
    expect(open.next).not.toContain("question block");
    // The user answers it in After Effects: not worth a word to the agent.
    r.set([]);
    await r.refresh();
    expect(r.center.takeReport()).toBeNull();
  });

  it("asks about a popup of ours in the chat only: without a client that takes questions, the report says to ask with a question block", async () => {
    const r = rig();
    const save = dlg({
      title: "After Effects",
      text: "Save changes to Untitled Project.aep before closing?",
      buttons: [
        { name: "Save", automationId: "6", enabled: true },
        { name: "Don't Save", automationId: "7", enabled: true },
        { name: "Cancel", automationId: "2", enabled: true },
      ],
      kind: "destructive",
      caused_by_op: "op_9",
    });
    r.set([save]);
    await r.refresh();
    // Ours, but a question: never pressed by the rule, and never put in the panel.
    expect(r.responded).toHaveLength(0);
    const report = r.center.takeReport() as any;
    expect(report.open[0]).toMatchObject({ handle: 100, caused_by_us: true });
    expect(report.open[0].buttons.map((b: { name: string; destructive?: boolean }) => [b.name, b.destructive === true])).toEqual([
      ["Save", true],
      ["Don't Save", true],
      ["Cancel", false],
    ]);
    expect(report.next).toContain("question block");
    expect(report.next).toContain("never in the Chroma panel");
    expect(report.next).toContain("ae_dialog_respond");
  });

  it("asks in the client's own UI while a call can take questions, and presses the user's pick (Don't Save only with their word)", async () => {
    const c = client({ result: { action: "accept", content: { choice: "b1" } } });
    const r = rig({ channel: c.channel });
    r.set([
      dlg({
        text: "Save changes to Untitled Project.aep before closing?",
        buttons: [
          { name: "Save", automationId: "6", enabled: true },
          { name: "Don't Save", automationId: "7", enabled: true },
          { name: "Cancel", automationId: "2", enabled: true },
        ],
        kind: "destructive",
        caused_by_op: "op_9",
      }),
    ]);
    await r.refresh();
    expect(c.requests[0]).toMatchObject({ method: "elicitation/create" });
    expect(String(c.requests[0].message)).toContain("After Effects asks");
    expect((c.requests[0].requestedSchema as any).properties.choice.enumNames).toEqual(["Save", "Don't Save", "Cancel", "Leave it"]);
    expect(r.responded[0]).toMatchObject({ button: "Don't Save", allow_destructive: true });
    expect(String(r.responded[0].user_instruction)).toContain("in the chat");
    expect((r.center.takeReport() as any).answered_by_user[0]).toMatchObject({ pressed: "Don't Save", where: "chat" });
  });

  it("offers only the buttons Claude can press on a popup AE painted itself, and names the others", async () => {
    const c = client(null); // the user does not answer in the client
    const r = rig({ channel: c.channel });
    const crash = dlg({
      title: "",
      text: "Crash Repair Options We detected a crash in your last session.",
      buttons: [
        { name: "Start in Safe Mode", automationId: "", enabled: true, source: "ocr" },
        { name: "Continue", automationId: "", enabled: true, source: "ocr", default: true },
      ],
      unattended: { answerable: ["Continue"], default_button: "Continue", note: "" },
      default_button: "Continue",
      kind: "question",
      caused_by_op: "op_4",
    });
    r.set([crash]);
    await r.refresh();
    expect((c.requests[0].requestedSchema as any).properties.choice.enumNames).toEqual(["Continue", "Leave it"]);
    expect(String(c.requests[0].message)).toContain('Click "Start in Safe Mode" in After Effects yourself');
    expect(r.responded).toHaveLength(0);
    const report = r.center.takeReport() as any;
    expect(report.open[0].buttons).toEqual([
      { name: "Start in Safe Mode", only_in_after_effects: true },
      { name: "Continue", default: true },
    ]);
    expect(report.open[0].asked_in).toEqual(["client"]);
    expect(report.next).toContain("only_in_after_effects");
  });

  it("reports a popup of ours that closed before anyone answered here (the user clicked it in After Effects)", async () => {
    const r = rig();
    r.set([yesNo()]);
    await r.refresh();
    r.center.takeReport();
    r.set([]);
    await r.refresh();
    const report = r.center.takeReport() as any;
    expect(report.closed_in_after_effects).toEqual([expect.objectContaining({ said: expect.stringContaining("3 layers") })]);
    expect(r.responded).toHaveLength(0);
  });

  it("leaves progress windows alone (only Cancel / Stop): no question, no report", async () => {
    const r = rig();
    r.set([dlg({ title: "Saving", text: "Saving project 42%", buttons: [{ name: "Cancel", automationId: "2", enabled: true }], caused_by_op: "op_1" })]);
    await r.refresh();
    r.set([dlg({ title: "Saving", text: "Saving project 87%", buttons: [{ name: "Cancel", automationId: "2", enabled: true }], caused_by_op: "op_1" })]);
    await r.refresh();
    expect(r.responded).toHaveLength(0);
    expect(r.center.takeReport()).toBeNull();
  });

  it("does not report a popup the agent answered itself with ae_dialog_respond", async () => {
    const r = rig();
    r.set([yesNo()]);
    await r.refresh();
    r.center.takeReport();
    r.center.noteAnswered(100, "Yes", "agent");
    r.set([]);
    await r.refresh();
    expect(r.center.takeReport()).toBeNull();
  });

  it("puts the question in the chat after all when the one-button press fails, and says why", async () => {
    const r = rig({ respondResult: { ok: false, error: "dialog_changed", message: "this dialog is not the one shown" } });
    r.set([dlg({ caused_by_op: "op_3" })]);
    await r.refresh();
    expect(r.responded).toHaveLength(1);
    const report = r.center.takeReport() as any;
    expect(report.open[0].problem).toContain("could not be pressed");
    expect(report.next).toContain("question block");
  });

  it("treats new content behind the same window as a new popup", async () => {
    const r = rig();
    r.set([yesNo({ text: "First warning about a missing effect plug-in. Go on?" })]);
    await r.refresh();
    r.set([yesNo({ text: "Second warning: 3 files are missing. Go on?" })]);
    await r.refresh();
    const report = r.center.takeReport() as any;
    expect(report.closed_in_after_effects).toHaveLength(1);
    expect(report.open).toHaveLength(1);
    expect(report.open[0].said).toContain("3 files are missing");
    expect(report.next).toContain("ae_collect_relink");
  });

  it("ignores a window with no button while an operation of ours runs, and one of the user's that comes and goes", async () => {
    let t = 1_000_000;
    let current: EnrichedDialog[] = [];
    const center = new PopupCenter({ list: async () => ({ ok: true, dialogs: current }), markShown: () => {}, respond: async () => ({ ok: true, closed: true }), now: () => t });
    current = [dlg({ title: "Save Project", text: "Saving project complete", buttons: [], caused_by_op: "op_5" })];
    await center.refresh();
    current = [dlg({ handle: 101, title: "Save Project", text: "Saving project", buttons: [], caused_by_op: null })];
    await center.refresh();
    expect(center.takeReport()).toBeNull(); // too young to tell
    t += 1000;
    current = [];
    await center.refresh();
    expect(center.takeReport()).toBeNull();
    // One that stays is reported while it is open (the user answers it in After Effects).
    current = [dlg({ handle: 102, title: "Something", text: "A message AE painted whose buttons OCR missed", buttons: [] })];
    await center.refresh();
    t += 3000;
    expect((center.takeReport() as any).open[0]).toMatchObject({ handle: 102, buttons: [], caused_by_us: false });
  });

  it("lets the result of the call that raised a one-button popup carry its report (waits for the press under way)", async () => {
    let release: () => void = () => {};
    let current = [dlg({ caused_by_op: "op_2" })];
    const center = new PopupCenter({
      list: async () => ({ ok: true, dialogs: current }),
      markShown: () => {},
      respond: () =>
        new Promise((resolve) => {
          release = () => {
            current = [];
            resolve({ ok: true, closed: true, pressed: "OK" });
          };
        }),
    });
    await center.refresh();
    expect(center.takeReport()).toBeNull(); // the press has not landed yet
    // The key closed the window before the press returned: the watch sees it gone. That is our press, not the user.
    current = [];
    await center.refresh();
    setTimeout(() => release(), 20);
    await center.settle(1000);
    const report = center.takeReport() as any;
    expect(report.pressed_for_you).toEqual([expect.objectContaining({ pressed: "OK" })]);
    expect(report.closed_in_after_effects).toBeUndefined();
  });

  it("says what the popup said without its title read again in front", () => {
    expect(popupSaid("Script Alert", "Script Alert\nThe font Inter-Bold is missing.")).toBe("The font Inter-Bold is missing.");
    expect(popupSaid("After Effects", "After Effects After Effects: 1 file is missing")).toBe("1 file is missing");
    expect(popupSaid("", "1 file is missing")).toBe("1 file is missing");
    expect(popupSaid("Only a title", "")).toBe("Only a title");
  });

  it("names the next step for fonts, missing files and missing effects", () => {
    expect(followUpFor("Unknown BIB Error. cannot access font")).toContain("ae_fonts check_files");
    expect(followUpFor("2 files are missing from the project")).toContain("ae_collect_relink");
    expect(followUpFor("The effect 'Foo' is missing: the plug-in is not installed")).toContain("install");
    expect(followUpFor("Save changes?")).toBeUndefined();
  });

  it("offers only the painted buttons Claude can press, whatever script their labels are in", () => {
    // 保存しない was read but its place was not (no box): the user clicks it in After Effects.
    const buttons = [
      { name: "保存", automationId: "", enabled: true, source: "ocr", default: true, box: { x: 110, y: 250, w: 28, h: 14 } },
      { name: "保存しない", automationId: "", enabled: true, source: "ocr" },
      { name: "キャンセル", automationId: "", enabled: true, source: "ocr", box: { x: 330, y: 250, w: 70, h: 14 } },
    ];
    const d = dlg({ buttons, unattended: unattendedAnswers(buttons), kind: "question", caused_by_op: "op_ja" });
    expect(popupButtons(d).map((b) => [b.name, b.pressable])).toEqual([
      ["保存", true],
      ["保存しない", false],
      ["キャンセル", true],
    ]);
  });

  it("marks OK as destructive on a popup with several buttons that talks about replacing", () => {
    const b = popupButtons(dlg({ text: "A file with this name exists. Replace it?", buttons: [{ name: "OK", automationId: "1", enabled: true }, { name: "Cancel", automationId: "2", enabled: true }] }));
    expect(b.map((x) => [x.name, x.destructive])).toEqual([
      ["OK", true],
      ["Cancel", false],
    ]);
  });
});

describe("popups: the report rides on the agent's next tool result", () => {
  afterEach(() => {
    setDialogsTestOverrides({});
    resetDialogsState();
  });

  it("adds `popups` once to a JSON result", async () => {
    setDialogsTestOverrides({ platform: "win32", ps1Runner: async () => JSON.stringify({ ok: true, ae_pid: 1, dialogs: [] }) });
    const r = rig();
    r.set([dlg({ caused_by_op: "op_1" })]);
    await r.refresh();
    const ctx = { popups: r.center } as unknown as ToolContext;
    const first = await callTool("ae_dialogs", { screenshots: false }, ctx);
    const body = JSON.parse(first.content[0].text);
    expect(body.ok).toBe(true);
    expect(body.popups.pressed_for_you[0]).toMatchObject({ pressed: "OK" });
    const second = await callTool("ae_dialogs", { screenshots: false }, ctx);
    expect(JSON.parse(second.content[0].text).popups).toBeUndefined();
  });
});

describe("popups: save questions and unreadable popups", () => {
  it("a Yes / No / Cancel question about saving changes is never pressed by the watcher, and Yes and No are marked destructive", async () => {
    const r = rig();
    const q = dlg({
      text: "Do you want to save changes before closing?",
      buttons: [
        { name: "Yes", automationId: "6", enabled: true },
        { name: "No", automationId: "7", enabled: true },
        { name: "Cancel", automationId: "2", enabled: true },
      ],
      kind: "question",
      caused_by_op: "op_9",
    });
    expect(popupButtons(q).map((b) => [b.name, b.destructive])).toEqual([["Yes", true], ["No", true], ["Cancel", false]]);
    r.set([q]);
    await r.refresh();
    expect(r.responded).toHaveLength(0);
    expect(r.center.open()).toHaveLength(1);
  });

  it("other English wording of a save question ('Close without saving?', 'modified ... anyway?') marks Yes and No destructive; 'Project was saved.' marks nothing", () => {
    const yn = (text: string) =>
      dlg({
        text,
        buttons: [
          { name: "Yes", automationId: "6", enabled: true },
          { name: "No", automationId: "7", enabled: true },
          { name: "Cancel", automationId: "2", enabled: true },
        ],
        kind: "question",
        caused_by_op: "op_9",
      });
    for (const text of ["Close without saving?", "The project has been modified. Close anyway?"]) {
      expect(popupButtons(yn(text)).map((b) => [b.name, b.destructive]), text).toEqual([["Yes", true], ["No", true], ["Cancel", false]]);
    }
    expect(popupButtons(yn("Project was saved.")).map((b) => b.destructive)).toEqual([false, false, false]);
  });

  it("a save question that is only in the title marks Yes and No destructive; a CJK Cancel with a mnemonic is not", () => {
    const q = dlg({
      title: "Save changes?",
      text: "Close the project?",
      buttons: [
        { name: "Yes", automationId: "6", enabled: true },
        { name: "No", automationId: "7", enabled: true },
        { name: "取消(C)", automationId: "2", enabled: true },
      ],
      kind: "question",
      caused_by_op: "op_9",
    });
    expect(popupButtons(q).map((b) => b.destructive)).toEqual([true, true, false]);
  });

  it("a popup with no readable button raised during an operation is reported as unreadable, nothing is pressed, and it is not stuck once it reads", async () => {
    let t = 1_000_000;
    const r = rig({ now: () => t });
    r.set([dlg({ buttons: [], text: "Something went wrong while", caused_by_op: "op_5", kind: "question" })]);
    await r.refresh();
    expect(r.responded).toHaveLength(0);
    // Just appeared: may be a progress window, not told yet.
    expect(r.center.takeReport()).toBeNull();
    t += 5000;
    await r.refresh();
    const rep = r.center.takeReport() as any;
    expect(rep.open).toHaveLength(1);
    expect(rep.open[0]).toMatchObject({ unreadable: true, buttons: [], caused_by_us: true });
    expect(rep.open[0].said).toContain("Something went wrong");
    expect(rep.next).toContain("ae_dialogs");
    // only the unreadable advice: no "ask the user which button ... ae_dialog_respond" for a popup with no button
    expect(rep.next).not.toContain("ae_dialog_respond");
    expect(rep.next).not.toContain("question block");
    // Its buttons read on the next refresh: the record is replaced by a normal popup, not reported as closed.
    r.set([dlg({ buttons: [{ name: "OK", automationId: "2", enabled: true }, { name: "Cancel", automationId: "3", enabled: true }], text: "Something went wrong while saving.", caused_by_op: "op_5", kind: "question" })]);
    await r.refresh();
    const rep2 = r.center.takeReport() as any;
    expect(rep2.closed_in_after_effects).toBeUndefined();
    expect(rep2.open).toHaveLength(1);
    expect(rep2.open[0].unreadable).toBeUndefined();
    expect(rep2.open[0].buttons.map((b: any) => b.name)).toEqual(["OK", "Cancel"]);
  });

  it("a no-button window that goes away within a moment is still not reported", async () => {
    let t = 1_000_000;
    const r = rig({ now: () => t });
    r.set([dlg({ buttons: [], text: "Saving project", caused_by_op: "op_5" })]);
    await r.refresh();
    t += 800;
    r.set([]);
    await r.refresh();
    expect(r.center.takeReport()).toBeNull();
  });
});
