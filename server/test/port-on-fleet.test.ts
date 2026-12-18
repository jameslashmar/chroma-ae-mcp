/**
 * The port fallback (next_free_port, ports/<port>/ folders, peers) together with the fleet (instances/<id>/
 * folders, no peers): one folder per service, a fleet instance never walks and is nobody's peer.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HEADLESS_ENV, INSTANCE_ENV, PORT_ENV } from "../src/instance.js";
import { createPanelMcp } from "../src/panel-entry.js";
import type { PeerFolder } from "../src/instances.js";
import type { ToolContext } from "../src/tools/common.js";
import { getDefaultAerenderRegistry } from "../src/tools/ext/aerender.js";
import {
  aePidArgs,
  dialogsTools,
  dialogsUnscopedInFleet,
  ownAePid,
  recordDialogSeenForTest,
  resetDialogsState,
  setDialogsAePid,
  setDialogsTestOverrides,
  setOwnAePidSource,
} from "../src/tools/ext/dialogs.js";
import { jobsFileFor } from "../src/tools/ext/rqrender.js";
import { getSessionTracker } from "../src/tools/ext/session.js";

const repoRoot = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const common = require(path.join(repoRoot, "panel", "client", "common.js")) as Record<string, any>;

const DEAD_PID = 99999999;
const evalScript = async () => ({ ok: true as const, result: {}, durationMs: 1 });

let tmp: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-port-on-fleet-"));
  for (const k of [INSTANCE_ENV, HEADLESS_ENV, PORT_ENV, "LOCALAPPDATA", "HOME"]) saved[k] = process.env[k];
  delete process.env[INSTANCE_ENV];
  delete process.env[HEADLESS_ENV];
  delete process.env[PORT_ENV];
  process.env.LOCALAPPDATA = tmp;
  process.env.HOME = tmp;
});

afterEach(() => {
  resetDialogsState();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function asInstance(id: string): void {
  process.env[INSTANCE_ENV] = id;
  process.env[PORT_ENV] = id;
}

function writeOwner(dir: string, port: number, pid: number): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ instance: { pid, port, ae_pid: 1000 + port % 1000 } }));
}

function writeQuarantine(dir: string, opId: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "quarantine.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ entries: [{ op_id: opId, tool: "ae_set_property", label: "x", quarantined_at: new Date().toISOString(), reason: "timeout" }] })
  );
  return file;
}

describe("one folder per service: where each kind of file lands", () => {
  // The kinds: (a) a plain service, (b) one that walked to another port, (c) a fleet instance.
  const kinds = (dataDir: string) => [
    { kind: "plain", env: null as string | null, runtimeDir: dataDir, expected: dataDir },
    { kind: "walked", env: null, runtimeDir: path.join(dataDir, "ports", "41001"), expected: path.join(dataDir, "ports", "41001") },
    { kind: "fleet", env: "41002", runtimeDir: path.join(dataDir, "instances", "41002"), expected: path.join(dataDir, "instances", "41002") },
  ];

  for (const k of ["plain", "walked", "fleet"]) {
    it(`${k}: quarantine, session state, in-flight ops, aerender jobs, render-queue jobs and render batches share one folder`, () => {
      const dataDir = path.join(tmp, "data");
      const spec = kinds(dataDir).find((x) => x.kind === k)!;
      if (spec.env) asInstance(spec.env);
      let peerCalls = 0;
      const mcp = createPanelMcp({
        dataDir,
        runtimeDir: spec.runtimeDir,
        peers: () => {
          peerCalls++;
          return [];
        },
        evalScript,
        watchAssets: false,
      });
      try {
        expect(mcp.ctx.dataDir).toBe(dataDir);
        expect(mcp.ctx.quarantine.path).toBe(path.join(spec.expected, "quarantine.json"));
        const t = getSessionTracker()!;
        expect(t.statePath).toBe(path.join(spec.expected, "session-state.json"));
        expect(t.inflightPath).toBe(path.join(spec.expected, "inflight-ops.json"));
        const reg = getDefaultAerenderRegistry();
        expect(reg.path).toBe(path.join(spec.expected, "renders", "jobs.json"));
        expect(reg.rendersDir).toBe(path.join(spec.expected, "renders"));
        expect(jobsFileFor(mcp.ctx)).toBe(path.join(spec.expected, "renders", "rq-render-jobs.json"));
        // Shared user content stays in the data folder in every kind.
        expect(mcp.ctx.settings!.path).toBe(path.join(dataDir, "settings.json"));
        // Fleet instances are nobody's peer: no peers on their context, and the peers function is never asked.
        if (k === "fleet") expect(mcp.ctx.peers).toBeUndefined();
        else expect(mcp.ctx.peers).toBeDefined();
        if (k === "fleet") expect(peerCalls).toBe(0);
      } finally {
        mcp.stop();
      }
    });
  }

  it("the service's own paths (common.getPaths) agree with the server's folder in a fleet instance and on a walked port", () => {
    const fleetPaths = common.getPaths(path.join(tmp, "st"), { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7801" });
    expect(fleetPaths.runtimeDir).toBe(path.join(tmp, "st", "instances", "7801"));
    expect(fleetPaths.ownerPath).toBe(path.join(fleetPaths.runtimeDir, "owner.json"));
    expect(fleetPaths.logPath).toBe(path.join(fleetPaths.runtimeDir, "service.log"));
    expect(fleetPaths.instanceDir).toBeUndefined();
    const plain = common.getPaths(path.join(tmp, "st"), {});
    expect(plain.runtimeDir).toBe(path.join(tmp, "st"));
    expect(common.portFolder(plain.stateDir, 7790, 7790)).toBe(plain.stateDir);
    expect(common.portFolder(plain.stateDir, 7790, 7792)).toBe(path.join(plain.stateDir, "ports", "7792"));
  });
});

describe("a fleet instance never walks ports", () => {
  it("readNextFreePort is false in a fleet instance even with the option on, true for a person's After Effects", () => {
    const cfg = path.join(tmp, "config.json");
    fs.writeFileSync(cfg, JSON.stringify({ next_free_port: true }));
    expect(common.readNextFreePort(cfg, {})).toBe(true);
    expect(common.readNextFreePort(cfg, { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7801" })).toBe(false);
    // An instance id that does not match the port is not a fleet instance (the fleet always sets both alike), but
    // the explicit port still means that port only.
    expect(common.readNextFreePort(cfg, { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7790" })).toBe(false);
    expect(common.readNextFreePort(cfg, { [INSTANCE_ENV]: "7801" })).toBe(true);
    // With no config file the default is on for a person's After Effects, and still off in an instance.
    const none = path.join(tmp, "none.json");
    expect(common.readNextFreePort(none, {})).toBe(true);
    expect(common.readNextFreePort(none, { [INSTANCE_ENV]: "7801", [PORT_ENV]: "7801" })).toBe(false);
    // "next_free_port": false turns it off for a person's After Effects too.
    const off = path.join(tmp, "off.json");
    fs.writeFileSync(off, JSON.stringify({ next_free_port: false }));
    expect(common.readNextFreePort(off, {})).toBe(false);
    asInstance("7801");
    expect(common.readNextFreePort(cfg)).toBe(false);
  });
});

describe("peers: the root and ports/* only, never a fleet instance", () => {
  function layout(): string {
    const state = path.join(tmp, "state");
    writeOwner(state, 41000, process.pid);
    writeOwner(path.join(state, "ports", "41001"), 41001, DEAD_PID);
    writeOwner(path.join(state, "instances", "41002"), 41002, process.pid);
    writeOwner(path.join(state, "instances", "41001"), 41001, DEAD_PID);
    return state;
  }

  it("listServiceFolders (and with it the relay's service discovery) lists no instances/ folder", () => {
    const state = layout();
    const list = common.listServiceFolders(state, { basePort: 41000, selfDir: state }) as PeerFolder[];
    expect(list.map((f) => f.dir)).toEqual([state, path.join(state, "ports", "41001")]);
    expect(list.some((f) => f.dir.includes("instances"))).toBe(false);
    // Only instances/ present: nothing to scan at all.
    const only = path.join(tmp, "only");
    writeOwner(path.join(only, "instances", "41002"), 41002, process.pid);
    expect(common.listServiceFolders(only, { basePort: 41000, selfDir: only, onlyIfPorts: true })).toEqual([]);
  });

  it("a person's service takes over a stopped sibling's quarantine from ports/ but never touches an instance's", () => {
    const state = layout();
    const portFile = writeQuarantine(path.join(state, "ports", "41001"), "op_from_port");
    const instFile = writeQuarantine(path.join(state, "instances", "41001"), "op_from_instance");
    const peers = () => common.listServiceFolders(state, { basePort: 41000, selfDir: state, onlyIfPorts: true });
    const mcp = createPanelMcp({ dataDir: state, runtimeDir: state, peers, evalScript, watchAssets: false, sessionTracking: false });
    try {
      expect(mcp.ctx.quarantine.get("op_from_port")).toBeDefined();
      expect(fs.existsSync(portFile)).toBe(false);
      expect(mcp.ctx.quarantine.get("op_from_instance")).toBeUndefined();
      expect(fs.existsSync(instFile)).toBe(true);
    } finally {
      mcp.stop();
    }
  });

  it("a fleet instance scans no siblings and takes over nobody's files, even when handed a peers function", () => {
    const state = layout();
    const portFile = writeQuarantine(path.join(state, "ports", "41001"), "op_from_port");
    asInstance("41002");
    let asked = 0;
    const peers = () => {
      asked++;
      return common.listServiceFolders(state, { basePort: 41000, selfDir: state });
    };
    const mcp = createPanelMcp({
      dataDir: state,
      runtimeDir: path.join(state, "instances", "41002"),
      peers,
      evalScript,
      watchAssets: false,
      sessionTracking: false,
    });
    try {
      expect(asked).toBe(0);
      expect(mcp.ctx.quarantine.get("op_from_port")).toBeUndefined();
      expect(fs.existsSync(portFile)).toBe(true);
      expect((mcp.ctx as ToolContext).peers).toBeUndefined();
    } finally {
      mcp.stop();
    }
  });
});

describe("one pid mechanism for popups", () => {
  it("setDialogsAePid and setOwnAePidSource feed the same ownAePid(); resetDialogsState clears both", () => {
    expect(ownAePid()).toBeNull();
    setDialogsAePid(77);
    expect(ownAePid()).toBe(77);
    expect(aePidArgs()).toEqual(["-AePid", "77"]);
    setOwnAePidSource(() => 88);
    expect(ownAePid()).toBe(88);
    setDialogsAePid(null);
    expect(ownAePid()).toBeNull();
    setOwnAePidSource(() => 99);
    resetDialogsState();
    expect(ownAePid()).toBeNull();
    setOwnAePidSource(() => {
      throw new Error("boom");
    });
    expect(ownAePid()).toBeNull();
  });

  it("createPanelMcp takes the pid from the service's instance info, else from the aePid option", () => {
    const withInfo = createPanelMcp({
      dataDir: path.join(tmp, "d1"),
      evalScript,
      watchAssets: false,
      sessionTracking: false,
      aePid: 5,
      serviceInfo: () => ({ instance: { ae_pid: 4242 } }),
    });
    expect(ownAePid()).toBe(4242);
    withInfo.stop();
    const fixed = createPanelMcp({ dataDir: path.join(tmp, "d2"), evalScript, watchAssets: false, sessionTracking: false, aePid: 5, serviceInfo: () => ({ instance: {} }) });
    expect(ownAePid()).toBe(5);
    fixed.stop();
  });

  for (const platform of ["win32", "darwin"] as const) {
    it(`an unscoped fleet instance reads and presses nothing (${platform}), before any script runs`, async () => {
      asInstance("7801");
      const ran: string[][] = [];
      setDialogsTestOverrides({
        platform,
        dialogsDir: tmp,
        ps1Runner: async (a) => {
          ran.push(a);
          return JSON.stringify({ ok: true, dialogs: [] });
        },
        macRunner: async (a) => {
          ran.push(a);
          return JSON.stringify({ ok: true, dialogs: [] });
        },
      } as never);
      recordDialogSeenForTest({ handle: 1, caused_by_op: "op_1", title: "After Effects", text: "x" });
      expect(dialogsUnscopedInFleet()).toBe(true);
      const ctx = {} as ToolContext;
      const list: any = await dialogsTools.find((t) => t.name === "ae_dialogs")!.handler({ screenshots: false }, ctx);
      expect(list.error).toBe("fleet_instance_unscoped");
      const res: any = await dialogsTools
        .find((t) => t.name === "ae_dialog_respond")!
        .handler({ handle: 1, button: "OK", reason: "t", user_instruction: "press OK" }, ctx);
      expect(res.error).toBe("fleet_instance_unscoped");
      expect(ran).toEqual([]);
    });
  }

  it("outside a fleet an unknown pid keeps today's behaviour: every After Effects", () => {
    expect(dialogsUnscopedInFleet()).toBe(false);
    expect(aePidArgs()).toEqual([]);
  });
});

describe("the Dynamic Link retry and the base-port guard", () => {
  const rows = "30 20 AfterFX.exe\n20 10 explorer.exe";
  it("the decision reads the final result: a lookup that failed once and then found the pid may leave the base port", async () => {
    let n = 0;
    const reader = (_pid: number, cb: (err: Error | null, text: string) => void) => {
      n++;
      if (n === 1) cb(new Error("powershell timed out"), "");
      else cb(null, rows);
    };
    const verdict: any = await new Promise((resolve) =>
      common.checkDynamicLinkLaunch(30, resolve, reader, { tries: 3, pauseMs: 0, wait: (_ms: number, fn: () => void) => fn() })
    );
    expect(n).toBe(2);
    expect(verdict.aePid).toBe(30);
    expect(verdict.error).toBeUndefined();
    expect(common.mayLeaveBasePort(verdict)).toBe(true);
  });

  it("a lookup that never found the pid, even after the retries, stays on the base port", async () => {
    const reader = (_pid: number, cb: (err: Error | null, text: string) => void) => cb(new Error("powershell timed out"), "");
    const verdict: any = await new Promise((resolve) =>
      common.checkDynamicLinkLaunch(30, resolve, reader, { tries: 2, pauseMs: 0, wait: (_ms: number, fn: () => void) => fn() })
    );
    expect(verdict.attempts).toBe(3);
    expect(common.mayLeaveBasePort(verdict)).toBe(false);
  });
});
