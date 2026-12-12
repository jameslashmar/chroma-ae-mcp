import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolContext } from "../src/tools/common.js";
import {
  aePidArgs,
  dialogsTools,
  dialogsUnscopedInFleet,
  listDialogsForWatcher,
  recordDialogSeenForTest,
  resetDialogsState,
  setDialogsAePid,
  setDialogsTestOverrides,
  startDialogWatch,
  UNSCOPED_IN_FLEET,
  watchSpawnArgs,
} from "../src/tools/ext/dialogs.js";
import { panelsTools, resetPanelsTestOverrides, setPanelsTestOverrides } from "../src/tools/ext/panels.js";

const ctx = {} as unknown as ToolContext;
const dtool = (name: string) => dialogsTools.find((t) => t.name === name)!;
const ptool = (name: string) => panelsTools.find((t) => t.name === name)!;

const rawDialog = {
  handle: 700100,
  title: "After Effects",
  class: "#32770",
  isModal: true,
  text: "The queue finished.",
  buttons: [{ name: "OK", automationId: "1", enabled: true }],
  checkboxes: [],
  boundingRect: { x: 0, y: 0, width: 300, height: 120 },
};

describe("popups are scoped to the service's own After Effects (-AePid)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-aepid-"));
  });
  afterEach(() => {
    resetDialogsState();
    resetPanelsTestOverrides();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("aePidArgs and watchSpawnArgs add -AePid only for a known positive pid", () => {
    expect(aePidArgs(null)).toEqual([]);
    expect(aePidArgs(0)).toEqual([]);
    expect(aePidArgs(4321)).toEqual(["-AePid", "4321"]);
    const known = watchSpawnArgs("C:/x/ae-dialogs.ps1", 99, 1000, 4321);
    expect(known.slice(-2)).toEqual(["-AePid", "4321"]);
    expect(known).toContain("watch");
    expect(known).toContain("99");
    expect(watchSpawnArgs("C:/x/ae-dialogs.ps1", 99, 1000, null)).not.toContain("-AePid");
    // Module state is the default.
    setDialogsAePid(77);
    expect(watchSpawnArgs("s.ps1", 1, 1000).slice(-2)).toEqual(["-AePid", "77"]);
    setDialogsAePid(null);
    expect(watchSpawnArgs("s.ps1", 1, 1000)).not.toContain("-AePid");
    setDialogsAePid(-5);
    expect(aePidArgs()).toEqual([]);
  });

  async function runList(known: boolean): Promise<string[][]> {
    const calls: string[][] = [];
    setDialogsTestOverrides({
      platform: "win32",
      dialogsDir: dir,
      ps1Runner: async (args) => {
        calls.push(args);
        if (args.includes("list")) return JSON.stringify({ ok: true, ae_pid: 4321, dialogs: [rawDialog] });
        return JSON.stringify({ ok: true, handle: rawDialog.handle, pressed: "OK", closed: true });
      },
    });
    if (known) setDialogsAePid(4321);
    await dtool("ae_dialogs").handler({ screenshots: false }, ctx);
    const res: any = await dtool("ae_dialog_respond").handler(
      { handle: rawDialog.handle, button: "OK", reason: "test", user_instruction: "Jay: press OK" },
      ctx
    );
    expect(res.ok).toBe(true);
    return calls;
  }

  it("list and respond pass -AePid when known", async () => {
    const calls = await runList(true);
    const list = calls.find((a) => a.includes("list"))!;
    const respond = calls.find((a) => a.includes("respond"))!;
    expect(list.slice(list.indexOf("-AePid"), list.indexOf("-AePid") + 2)).toEqual(["-AePid", "4321"]);
    expect(respond.slice(respond.indexOf("-AePid"), respond.indexOf("-AePid") + 2)).toEqual(["-AePid", "4321"]);
  });

  it("list and respond leave -AePid out when the pid is unknown", async () => {
    const calls = await runList(false);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const a of calls) expect(a).not.toContain("-AePid");
  });

  it("resetDialogsState forgets the pid", async () => {
    setDialogsAePid(4321);
    resetDialogsState();
    expect(aePidArgs()).toEqual([]);
  });

  async function runShot(known: boolean): Promise<string[]> {
    let seen: string[] = [];
    setPanelsTestOverrides({
      platform: "win32",
      uiDir: dir,
      ps1Runner: async (args) => {
        seen = args;
        return JSON.stringify({ ok: true, path: "C:/ui/a.png", width: 10, height: 10 });
      },
    });
    if (known) setDialogsAePid(4321);
    await ptool("ae_ui_screenshot").handler({}, ctx);
    return seen;
  }

  it("screenshot-main passes -AePid when known and not otherwise", async () => {
    const withPid = await runShot(true);
    expect(withPid).toContain("screenshot-main");
    expect(withPid.slice(withPid.indexOf("-AePid"), withPid.indexOf("-AePid") + 2)).toEqual(["-AePid", "4321"]);
    resetDialogsState();
    const without = await runShot(false);
    expect(without).toContain("screenshot-main");
    expect(without).not.toContain("-AePid");
  });

  it("ae-dialogs.ps1: watch and respond both honour $AePid", () => {
    const ps1 = fs.readFileSync(path.resolve(__dirname, "../../panel/tools/ae-dialogs.ps1"), "utf8");
    const watch = ps1.slice(ps1.indexOf('if ($Mode -eq "watch")'), ps1.indexOf('if ($Mode -eq "list")'));
    expect(watch).toMatch(/\$AePid -gt 0/);
    expect(watch).toMatch(/\$aePids = @\(\$AePid\)/);
    const respond = ps1.slice(ps1.indexOf('if ($Mode -eq "respond")'));
    expect(respond).toMatch(/\$AePid -gt 0/);
    expect(respond).toMatch(/-ne \$AePid/);
  });
});

describe("a fleet instance that does not know its After Effects pid reads and answers no popups", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-unscoped-"));
    for (const k of ["CHROMA_AE_MCP_INSTANCE", "CHROMA_AE_MCP_PORT"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    resetDialogsState();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const asInstance = (id = "7801") => {
    process.env.CHROMA_AE_MCP_INSTANCE = id;
    process.env.CHROMA_AE_MCP_PORT = id;
  };

  function stub(calls: string[][]): void {
    setDialogsTestOverrides({
      platform: "win32",
      dialogsDir: dir,
      scriptPath: path.join(dir, "ae-dialogs.ps1"),
      ps1Runner: async (args) => {
        calls.push(args);
        if (args.includes("list")) return JSON.stringify({ ok: true, ae_pid: 4321, dialogs: [rawDialog] });
        return JSON.stringify({ ok: true, handle: rawDialog.handle, pressed: "OK", closed: true });
      },
    });
  }

  it("dialogsUnscopedInFleet is true only with an instance and no pid", () => {
    expect(dialogsUnscopedInFleet()).toBe(false);
    asInstance();
    expect(dialogsUnscopedInFleet()).toBe(true);
    setDialogsAePid(4321);
    expect(dialogsUnscopedInFleet()).toBe(false);
    setDialogsAePid(null);
    expect(dialogsUnscopedInFleet()).toBe(true);
    // a leaked instance id with no matching port is not an instance
    process.env.CHROMA_AE_MCP_PORT = "7790";
    expect(dialogsUnscopedInFleet()).toBe(false);
  });

  it("ae_dialogs returns fleet_instance_unscoped without running PowerShell", async () => {
    const calls: string[][] = [];
    stub(calls);
    asInstance();
    const res: any = await dtool("ae_dialogs").handler({ screenshots: false }, ctx);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("fleet_instance_unscoped");
    expect(res.message).toBe(UNSCOPED_IN_FLEET);
    expect(calls).toHaveLength(0);
    const internal: any = await listDialogsForWatcher();
    expect(internal).toMatchObject({ ok: false, error: "fleet_instance_unscoped", message: UNSCOPED_IN_FLEET });
    expect(calls).toHaveLength(0);
  });

  it("ae_dialog_respond says the button was NOT pressed and runs no PowerShell", async () => {
    const calls: string[][] = [];
    stub(calls);
    recordDialogSeenForTest({ handle: rawDialog.handle, caused_by_op: "op_1", title: "After Effects", text: "The queue finished." });
    asInstance();
    const res: any = await dtool("ae_dialog_respond").handler(
      { handle: rawDialog.handle, button: "OK", reason: "test", user_instruction: "Jay: press OK" },
      ctx
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe("fleet_instance_unscoped");
    expect(res.message.startsWith('"OK" was NOT pressed')).toBe(true);
    expect(res.message).toContain(UNSCOPED_IN_FLEET);
    expect(calls).toHaveLength(0);
  });

  it("startDialogWatch returns null and logs a warning, with no watch process", () => {
    const calls: string[][] = [];
    stub(calls);
    asInstance();
    const logs: string[] = [];
    const watch = startDialogWatch(() => undefined, (level, msg) => logs.push(`${level} ${msg}`));
    expect(watch).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn Popup watch is off: /);
    expect(logs[0]).toContain("does not know its own After Effects process");
  });

  it("with the pid known, or outside an instance, list and respond run as before", async () => {
    for (const mode of ["pid", "plain"] as const) {
      resetDialogsState();
      const calls: string[][] = [];
      stub(calls);
      if (mode === "pid") {
        asInstance();
        setDialogsAePid(4321);
      } else {
        delete process.env.CHROMA_AE_MCP_INSTANCE;
        delete process.env.CHROMA_AE_MCP_PORT;
      }
      const list: any = await dtool("ae_dialogs").handler({ screenshots: false }, ctx);
      expect(list.ok, mode).toBe(true);
      const res: any = await dtool("ae_dialog_respond").handler(
        { handle: rawDialog.handle, button: "OK", reason: "test", user_instruction: "Jay: press OK" },
        ctx
      );
      expect(res.ok, mode).toBe(true);
      expect(calls.some((a) => a.includes("list")), mode).toBe(true);
      expect(calls.some((a) => a.includes("respond")), mode).toBe(true);
    }
  });
});

describe("the unscoped-instance advice does not push a restart", () => {
  it("says a restart needs force, loses unsaved work, and is the user's decision", () => {
    expect(UNSCOPED_IN_FLEET).toMatch(/force: true/);
    expect(UNSCOPED_IN_FLEET).toMatch(/loses any unsaved work/);
    expect(UNSCOPED_IN_FLEET).toMatch(/user's decision/);
  });
});

// ---- A fleet instance that cannot find its own After Effects process ----

describe("the fleet does not pass the variable that skips the service's startup checks", () => {
  const req = createRequire(import.meta.url);
  const fleetMod = req(path.resolve(__dirname, "../../panel/tools/fleet.cjs")) as Record<string, any>;
  const common = req(path.resolve(__dirname, "../../panel/client/common.js")) as Record<string, any>;

  it("childEnv drops CHROMA_AE_MCP_FORCE_START in any spelling, keeps the rest, and lets the fleet's own values win", () => {
    const env = fleetMod.childEnv(
      { PATH: "x", chroma_ae_mcp_force_start: "1", CHROMA_AE_MCP_FORCE_START: "1", Chroma_Ae_Mcp_Port: "7790", KEEP: "y" },
      { CHROMA_AE_MCP_PORT: "7801", CHROMA_AE_MCP_INSTANCE: "7801", CHROMA_AE_MCP_HEADLESS: "1", CHROMA_AE_MCP_FORCE_START: "1" }
    );
    expect(Object.keys(env).some((k) => k.toUpperCase() === "CHROMA_AE_MCP_FORCE_START")).toBe(false);
    expect(env).toMatchObject({ PATH: "x", KEEP: "y", CHROMA_AE_MCP_PORT: "7801", CHROMA_AE_MCP_INSTANCE: "7801", CHROMA_AE_MCP_HEADLESS: "1" });
    expect(env.Chroma_Ae_Mcp_Port).toBeUndefined();
    // So the service's own test says the guard is not overridden.
    expect(common.isGuardOverridden(env)).toBe(false);
  });

  it("the launcher spawns After Effects with that environment, even when the fleet's own has the variable", () => {
    const seen: any[] = [];
    const prior = process.env.CHROMA_AE_MCP_FORCE_START;
    process.env.CHROMA_AE_MCP_FORCE_START = "1";
    try {
      const launch = fleetMod.launcherFor("C:/x/AfterFX.exe", {
        spawn: (exe: string, args: string[], o: any) => {
          seen.push({ exe, args, env: o.env });
          return { pid: 1, kill() {}, on() {} };
        },
      });
      launch(7801, { CHROMA_AE_MCP_PORT: "7801", CHROMA_AE_MCP_INSTANCE: "7801", CHROMA_AE_MCP_HEADLESS: "1" });
    } finally {
      if (prior === undefined) delete process.env.CHROMA_AE_MCP_FORCE_START;
      else process.env.CHROMA_AE_MCP_FORCE_START = prior;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].args).toEqual(["-m", "-noui"]);
    expect(Object.keys(seen[0].env).some((k) => k.toUpperCase() === "CHROMA_AE_MCP_FORCE_START")).toBe(false);
    expect(seen[0].env.CHROMA_AE_MCP_HEADLESS).toBe("1");
  });
});

describe("the Dynamic Link lookup asks again when it failed (a fleet instance)", () => {
  const req = createRequire(import.meta.url);
  const common = req(path.resolve(__dirname, "../../panel/client/common.js")) as Record<string, any>;
  const OWN = ["11204 5312 CEPHtmlEngine.exe", "5312 59548 CEPHtmlEngine.exe", "59548 15288 AfterFX.exe", "15288 15236 explorer.exe"].join("\r\n");
  const run = (answers: Array<Error | string>, retry: unknown) =>
    new Promise<{ v: any; reads: number }>((resolve) => {
      let reads = 0;
      const reader = (_pid: number, done: (e: Error | null, t: string) => void) => {
        const a = answers[Math.min(reads++, answers.length - 1)];
        setImmediate(() => (a instanceof Error ? done(a, "") : done(null, a)));
      };
      common.checkDynamicLinkLaunch(11204, (v: any) => resolve({ v, reads }), reader, retry);
    });
  const fast = { tries: 3, pauseMs: 0, wait: (_ms: number, fn: () => void) => setImmediate(fn) };

  it("uses the pid a later try finds", async () => {
    const { v, reads } = await run([new Error("powershell timed out"), new Error("powershell timed out"), OWN], fast);
    expect(reads).toBe(3);
    expect(v).toMatchObject({ dynamicLink: false, aePid: 59548, attempts: 3 });
    expect(v.error).toBeUndefined();
  });

  it("gives up after the retries and still fails open, with the error", async () => {
    const { v, reads } = await run([new Error("powershell timed out")], fast);
    expect(reads).toBe(4); // the first try and three more
    expect(v).toMatchObject({ dynamicLink: false, error: "powershell timed out", attempts: 4 });
    expect(v.aePid).toBeUndefined();
  });

  it("does not ask again after a clean answer, with an After Effects or without one", async () => {
    const found = await run([OWN], fast);
    expect(found.reads).toBe(1);
    expect(found.v.aePid).toBe(59548);
    const none = await run(["10 5 node.exe\n5 1 explorer.exe"], fast);
    expect(none.reads).toBe(1);
    expect(none.v.aePid).toBeUndefined();
    expect(none.v.error).toBeUndefined();
  });

  it("does not ask again without a retry option (a person's own After Effects: one try, as before)", async () => {
    const { v, reads } = await run([new Error("spawn EACCES"), OWN], undefined);
    expect(reads).toBe(1);
    expect(v).toMatchObject({ dynamicLink: false, error: "spawn EACCES" });
  });

  it("exposes the retry the service uses: a few tries with a pause", () => {
    expect(common.DL_RETRY.tries).toBeGreaterThanOrEqual(2);
    expect(common.DL_RETRY.pauseMs).toBeGreaterThan(0);
  });
});
