import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Two or more real service.js boots in one state dir (fake CSInterface, fake MCP bundle, real sockets).
// Ports come from a probed free range, never 7790 to 7799.

const repoRoot = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const servicePath = path.join(repoRoot, "panel", "client", "service.js");
const realCommon = require(path.join(repoRoot, "panel", "client", "common.js")) as Record<string, any>;

type Cb = (raw: string) => void;
type Handle = { shutdown: () => void };

function stateDirUnder(home: string): string {
  if (process.platform === "win32") return path.join(home, "chroma-ae-mcp");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "chroma-ae-mcp");
  return path.join(home, ".chroma-ae-mcp");
}

const canBind = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

/** A base port whose next 10 ports are all free (outside 7790 to 7799). */
async function freeBase(): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const base = 41000 + Math.floor(Math.random() * 18000);
    let ok = true;
    for (let k = 0; k < 10 && ok; k++) ok = await canBind(base + k);
    if (ok) return base;
  }
  throw new Error("no free port range");
}

describe("service: next free port (on by default)", () => {
  let root = "";
  let extDir = "";
  let base = 0;
  let started: Array<{ handle: Handle; opts: () => any }> = [];
  const blockers: Array<{ close: (cb: () => void) => void }> = [];
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ["LOCALAPPDATA", "HOME", "USERPROFILE", "CHROMA_AE_MCP_PORT", "CHROMA_AE_MCP_INSTANCE", "CHROMA_AE_MCP_HEADLESS", "CHROMA_AE_MCP_FORCE_START"];
  const g = globalThis as Record<string, any>;

  beforeEach(async () => {
    base = await freeBase();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-ports-"));
    extDir = path.join(root, "ext");
    fs.mkdirSync(path.join(extDir, "client"), { recursive: true });
    fs.mkdirSync(path.join(extDir, "host"), { recursive: true });
    fs.writeFileSync(path.join(extDir, "host", "core.jsx"), "// fake");
    fs.writeFileSync(
      path.join(extDir, "client", "mcp-bundle.cjs"),
      "module.exports = { createPanelMcp: function (opts) { (globalThis.__fakeMcpOpts = globalThis.__fakeMcpOpts || []).push(opts); return { handleHttp: function () {}, stop: function () {}, renderLock: function () { return null; } }; } };"
    );
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env.LOCALAPPDATA = root;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.CHROMA_AE_MCP_FORCE_START;
    delete process.env.CHROMA_AE_MCP_INSTANCE;
    delete process.env.CHROMA_AE_MCP_HEADLESS;
    g.__fakeMcpOpts = [];
    started = [];
  });

  afterEach(async () => {
    for (const s of started.splice(0)) {
      try {
        s.handle.shutdown();
      } catch {
        /* ignore */
      }
    }
    for (const b of blockers.splice(0)) await new Promise<void>((r) => b.close(r));
    vi.useRealTimers();
    delete g.window;
    delete g.__fakeMcpOpts;
    delete g.__upgradeCalls;
    delete g.__upgradeAnswer;
    delete require.cache[servicePath];
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const stateDir = () => stateDirUnder(root);
  const portDir = (p: number) => path.join(stateDir(), "ports", String(p));
  const readFile = (f: string) => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  const until = async (cond: () => boolean, ms = 6000) => {
    for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(cond()).toBe(true);
  };
  const spin = async (ms: number, cond: () => boolean = () => false) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !cond()) await new Promise((r) => setImmediate(r));
  };
  // The test port goes in config.json ("port"), not in CHROMA_AE_MCP_PORT: an explicit environment port turns the
  // option off, so a service booted with it set never walks. A config without "next_free_port" leaves it on.
  const writeConfig = (cfg: Record<string, unknown>) => {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(path.join(stateDir(), "config.json"), JSON.stringify({ port: base, ...cfg }));
  };
  // A stand-in for tools/register.cjs in the fake extension folder: the service only calls upgradeClaudeCodeEntry,
  // so nothing here reads ~/.claude.json or starts the claude CLI. g.__upgradeAnswer is what it resolves with
  // (a function answer is called, "never" never resolves).
  const installRegisterStub = () => {
    fs.mkdirSync(path.join(extDir, "tools"), { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "tools", "register.cjs"),
      "module.exports = { upgradeClaudeCodeEntry: function (o) { (globalThis.__upgradeCalls = globalThis.__upgradeCalls || []).push(o);" +
        " var a = globalThis.__upgradeAnswer; if (a === 'never') return new Promise(function () {}); return Promise.resolve(a); } };"
    );
    g.__upgradeCalls = [];
  };
  const AE2026 = "C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files";
  const AE2025 = "C:\\Program Files\\Adobe\\Adobe After Effects 2025\\Support Files";

  /** Starts one service as the After Effects with this process id; resolves when its core is loaded. */
  function boot(o: { aePid: number | null; version?: string; hostPath?: string; check?: unknown; noCheck?: boolean; fleet?: boolean; envPort?: boolean; late?: { resolve?: (r: unknown) => void } }): { ready: Promise<void>; entry: { handle: Handle; opts: () => any } } {
    if (o.fleet || o.envPort) {
      // The fleet sets the port and, for an instance, the instance id to the same number.
      process.env.CHROMA_AE_MCP_PORT = String(base);
      if (o.fleet) process.env.CHROMA_AE_MCP_INSTANCE = String(base);
    } else {
      delete process.env.CHROMA_AE_MCP_PORT;
      if (!fs.existsSync(path.join(stateDir(), "config.json"))) writeConfig({});
    }
    const calls: Array<{ script: string; cb: Cb }> = [];
    const version = o.version ?? "26.0";
    class FakeCSInterface {
      evalScript(script: string, cb: Cb): void {
        calls.push({ script, cb });
      }
      getSystemPath(which: string): string {
        if (which === "hostApplication") return o.hostPath ?? AE2026;
        return "file:///" + extDir.split(path.sep).join("/");
      }
      getHostEnvironment(): { appName: string; appVersion: string } {
        return { appName: "AEFT", appVersion: version };
      }
    }
    g.window = {
      CSInterface: FakeCSInterface,
      SystemPath: { EXTENSION: "extension", HOST_APPLICATION: "hostApplication" },
      ...(o.noCheck ? {} : { __adobe_cep__: {} }),
      ChromaAeCommon: Object.assign({}, realCommon, {
        // Stands in for the process walk: this service's After Effects has process id o.aePid.
        // o.check replaces the whole answer (an error, a Dynamic Link copy, no pid).
        checkDynamicLinkLaunch: (_pid: number, cb: (r: unknown) => void) => {
          const answer = o.check ?? { dynamicLink: false, reason: "test", aePid: o.aePid };
          // late: the answer comes when the test says so (a lookup still being retried).
          if (o.late) o.late.resolve = () => cb(answer);
          else cb(answer);
        },
      }),
      addEventListener: () => {},
    };
    delete require.cache[servicePath];
    const before = g.__fakeMcpOpts.length;
    const handle = require(servicePath) as Handle;
    const entry = { handle, opts: () => g.__fakeMcpOpts[before] };
    started.push(entry);
    const ready = (async () => {
      await until(() => calls.length >= 1);
      if (process.env.CHROMA_AE_MCP_FORCE_START === "1") {
        calls[0].cb(`${version}|ok`); // forced: no render-engine probe, straight to the core boot
        return;
      }
      calls[0].cb("chroma-guard:interactive");
      await until(() => calls.length >= 2);
      calls[1].cb(`${version}|ok`);
    })();
    return { ready, entry };
  }

  const getHealth = (port: number, token?: string) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const t = token ?? readFile(path.join(stateDir(), "token")).trim();
      http
        .get({ host: "127.0.0.1", port, path: "/health", headers: { Authorization: `Bearer ${t}` } }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
        })
        .on("error", reject);
    });

  const block = async (port: number, handler?: http.RequestListener) => {
    const s = handler ? http.createServer(handler) : http.createServer(); // no handler: accepts, never answers
    blockers.push(s as unknown as { close: (cb: () => void) => void });
    await new Promise<void>((r) => s.listen(port, "127.0.0.1", () => r()));
    return s;
  };

  it("no config.json (nothing about the option): the second After Effects takes the next port", async () => {
    // Only the port is in config.json (the tests cannot use 7790); next_free_port is absent.
    const a = boot({ aePid: 1101 });
    await a.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    expect(JSON.parse(readFile(path.join(stateDir(), "config.json")))).toEqual({ port: base });
    const b = boot({ aePid: 1102, version: "25.2", hostPath: AE2025 });
    await b.ready;
    await until(() => readFile(path.join(portDir(base + 1), "service.log")).includes("Listening on"));
    expect((await getHealth(base + 1)).body.instance).toMatchObject({ port: base + 1, ae_pid: 1102 });
  });

  it("option off (next_free_port false): the second After Effects never binds and nothing appears under ports/", async () => {
    writeConfig({ next_free_port: false });
    const a = boot({ aePid: 1001 });
    await a.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const b = boot({ aePid: 1002, version: "25.2", hostPath: AE2025 });
    await b.ready;
    await spin(4000, () => readFile(path.join(stateDir(), "service.log")).includes("is held by"));
    vi.advanceTimersByTime(5001);
    await spin(500);
    vi.useRealTimers();
    expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
    expect(g.__fakeMcpOpts).toHaveLength(1);
    expect(readFile(path.join(stateDir(), "service.log"))).toContain("is held by After Effects 2026");
    expect(readFile(path.join(stateDir(), "service.log"))).not.toContain("using ");
  });

  it("CHROMA_AE_MCP_PORT set: the option is off, the second After Effects never binds and nothing appears under ports/", async () => {
    writeConfig({ next_free_port: true });
    const a = boot({ aePid: 1001, envPort: true });
    await a.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const b = boot({ aePid: 1002, version: "25.2", hostPath: AE2025, envPort: true });
    await b.ready;
    await spin(4000, () => readFile(path.join(stateDir(), "service.log")).includes("is held by"));
    vi.advanceTimersByTime(5001);
    await spin(500);
    vi.useRealTimers();
    expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
    expect(g.__fakeMcpOpts).toHaveLength(1);
    expect(readFile(path.join(stateDir(), "service.log"))).toContain("is held by After Effects 2026");
    expect(readFile(path.join(stateDir(), "service.log"))).not.toContain("using ");
  });

  it("option on: the second binds the next port, keeps its files in ports/<port>/, and says so once", async () => {
    writeConfig({ next_free_port: true });
    const a = boot({ aePid: 1001 });
    await a.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    const rootLogBefore = readFile(path.join(stateDir(), "service.log"));
    const b = boot({ aePid: 1002, version: "25.2", hostPath: AE2025 });
    await b.ready;
    await until(() => fs.existsSync(path.join(portDir(base + 1), "service.log")) && readFile(path.join(portDir(base + 1), "service.log")).includes("Listening on"));
    const ownLog = readFile(path.join(portDir(base + 1), "service.log"));
    expect(ownLog).toContain(`Port ${base} is in use by After Effects 2026; using ${base + 1}`);
    expect(ownLog).toContain(`Listening on http://127.0.0.1:${base + 1}`);
    expect(ownLog).toContain("Token loaded from");
    // Nothing of the second service reached the first one's log.
    expect(readFile(path.join(stateDir(), "service.log"))).toBe(rootLogBefore);
    const ownerB = JSON.parse(readFile(path.join(portDir(base + 1), "owner.json")));
    expect(ownerB.instance).toMatchObject({ port: base + 1, ae_pid: 1002 });
    const ownerA = JSON.parse(readFile(path.join(stateDir(), "owner.json")));
    expect(ownerA.instance).toMatchObject({ port: base, ae_pid: 1001 });
    const health = await getHealth(base + 1);
    expect(health.status).toBe(200);
    expect(health.body.instance).toMatchObject({ port: base + 1, ae_pid: 1002, state_dir: stateDir() });
    // The bundle is created after the bind with this service's own folder and the peer lister.
    const optsB = b.entry.opts();
    expect(optsB.runtimeDir).toBe(portDir(base + 1));
    expect(optsB.dataDir).toBe(stateDir());
    const folders = optsB.peers() as Array<{ dir: string; self: boolean; root: boolean; live: boolean }>;
    expect(folders.map((f) => [f.root, f.self, f.live])).toEqual([
      [true, false, true],
      [false, true, true],
    ]);
    expect(a.entry.opts().runtimeDir).toBe(stateDir());
    // The shared token file is the only token: a token the other service regenerates is taken up on the next request.
    const fresh = "f".repeat(64);
    fs.writeFileSync(path.join(stateDir(), "token"), fresh);
    expect((await getHealth(base + 1, fresh)).status).toBe(200);
    expect((await getHealth(base, fresh)).status).toBe(200);
  });

  it("two services started together end on different ports", async () => {
    writeConfig({ next_free_port: true });
    const a = boot({ aePid: 2001 });
    const b = boot({ aePid: 2002 });
    await Promise.all([a.ready, b.ready]);
    await until(() => g.__fakeMcpOpts.length === 2);
    const portOfPid = (aePid: number) => (g.__fakeMcpOpts as any[]).find((o) => o.serviceInfo().instance.ae_pid === aePid).serviceInfo().port as number;
    const ports = [portOfPid(2001), portOfPid(2002)];
    expect(new Set(ports).size).toBe(2);
    expect([...ports].sort()).toEqual([base, base + 1]);
    expect(a.entry.handle).toBeTruthy();
    expect(b.entry.handle).toBeTruthy();
  });

  // Review of #49: with the option on, lines wait in a buffer until the port is settled. A bind error other than
  // EADDRINUSE and a token storage failure settled nothing, so those lines were never written anywhere.
  it("option on: a port past the base one that cannot be bound for another reason (EACCES) is skipped, and says so", async () => {
    writeConfig({ next_free_port: true });
    const a = boot({ aePid: 4101 });
    await a.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    const realListen = http.Server.prototype.listen;
    const spy = vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server, ...args: any[]) {
      if (args[0] === base + 1) {
        process.nextTick(() => this.emit("error", Object.assign(new Error(`listen EACCES: permission denied 127.0.0.1:${base + 1}`), { code: "EACCES" })));
        return this;
      }
      return (realListen as any).apply(this, args);
    });
    try {
      const b = boot({ aePid: 4102, version: "25.2", hostPath: AE2025 });
      await b.ready;
      await until(() => readFile(path.join(portDir(base + 2), "service.log")).includes("Listening on"));
    } finally {
      spy.mockRestore();
    }
    const ownLog = readFile(path.join(portDir(base + 2), "service.log"));
    expect(ownLog).toContain(`Port 127.0.0.1:${base + 1} cannot be used (EACCES); trying the next`);
    expect(ownLog).toContain(`Listening on http://127.0.0.1:${base + 2}`);
  });

  it("option on: a token storage failure is written to the log although the service never binds", async () => {
    writeConfig({ next_free_port: true });
    fs.mkdirSync(path.join(stateDir(), "token"), { recursive: true }); // a folder where the token file goes
    boot({ aePid: 4201 });
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Failed to initialize private token storage"));
    expect(g.__fakeMcpOpts).toHaveLength(0);
  });

  describe("Claude Code's chroma-ae entry (moved to the relay when a second After Effects binds a later port)", () => {
    const LINE = "Claude Code now reaches every open After Effects (its chroma-ae entry goes through the relay). Start a new Claude Code session to use it.";

    it("the second After Effects asks for the upgrade once, with the main port, and logs the line; the first asks for nothing", async () => {
      writeConfig({ next_free_port: true });
      installRegisterStub();
      g.__upgradeAnswer = { status: "upgraded", reason: "", message: LINE };
      const a = boot({ aePid: 1201 });
      await a.ready;
      await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
      await spin(100);
      expect(g.__upgradeCalls).toEqual([]);
      expect(readFile(path.join(stateDir(), "service.log"))).not.toContain("Claude Code");
      const b = boot({ aePid: 1202, version: "25.2", hostPath: AE2025 });
      await b.ready;
      await until(() => readFile(path.join(portDir(base + 1), "service.log")).includes(LINE));
      expect(g.__upgradeCalls).toEqual([{ basePort: base }]);
      expect(readFile(path.join(portDir(base + 1), "service.log")).split(LINE).length - 1).toBe(1);
      expect(readFile(path.join(stateDir(), "service.log"))).not.toContain("Claude Code");
    });

    it("a failed upgrade is one warning line, and a skipped one writes nothing", async () => {
      writeConfig({ next_free_port: true });
      installRegisterStub();
      const a = boot({ aePid: 1211 });
      await a.ready;
      await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
      g.__upgradeAnswer = { status: "failed", reason: "add_failed", message: "Claude Code's chroma-ae entry could not be switched to the relay (boom). Claude Code still reaches only the After Effects on port " + base + "." };
      const b = boot({ aePid: 1212, version: "25.2", hostPath: AE2025 });
      await b.ready;
      await until(() => readFile(path.join(portDir(base + 1), "service.log")).includes("could not be switched to the relay"));
      const line = readFile(path.join(portDir(base + 1), "service.log")).split("\n").filter((l) => l.includes("could not be switched"));
      expect(line).toHaveLength(1);
      expect(line[0]).toContain("[WARN]");
      expect(g.__upgradeCalls).toHaveLength(1);
    });

    it("a skipped upgrade (no entry, already the relay) logs nothing", async () => {
      writeConfig({ next_free_port: true });
      installRegisterStub();
      g.__upgradeAnswer = { status: "skipped", reason: "no_entry", message: "" };
      const a = boot({ aePid: 1221 });
      await a.ready;
      await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
      const b = boot({ aePid: 1222, version: "25.2", hostPath: AE2025 });
      await b.ready;
      await until(() => g.__upgradeCalls.length === 1);
      await spin(100);
      expect(readFile(path.join(portDir(base + 1), "service.log"))).not.toContain("Claude Code");
    });

    it("does not hold up the start: a register helper that never answers still leaves the service listening", async () => {
      writeConfig({ next_free_port: true });
      installRegisterStub();
      g.__upgradeAnswer = "never";
      const a = boot({ aePid: 1231 });
      await a.ready;
      await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
      const b = boot({ aePid: 1232, version: "25.2", hostPath: AE2025 });
      await b.ready;
      await until(() => g.__upgradeCalls.length === 1);
      expect((await getHealth(base + 1)).status).toBe(200);
      expect(g.__fakeMcpOpts).toHaveLength(2);
    });

    it("option off, or the port set by the environment: the second never binds and nothing is asked", async () => {
      writeConfig({ next_free_port: false });
      installRegisterStub();
      g.__upgradeAnswer = { status: "upgraded", reason: "", message: LINE };
      const a = boot({ aePid: 1241 });
      await a.ready;
      await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const b = boot({ aePid: 1242, version: "25.2", hostPath: AE2025 });
      await b.ready;
      await spin(4000, () => readFile(path.join(stateDir(), "service.log")).includes("is held by"));
      vi.advanceTimersByTime(5001);
      await spin(500);
      vi.useRealTimers();
      expect(g.__upgradeCalls).toEqual([]);
      expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
    });

    it("a fleet instance asks for nothing", async () => {
      installRegisterStub();
      g.__upgradeAnswer = { status: "upgraded", reason: "", message: LINE };
      const f = boot({ aePid: 1251, fleet: true });
      await f.ready;
      await until(() => g.__fakeMcpOpts.length === 1);
      await spin(100);
      expect(g.__upgradeCalls).toEqual([]);
    });
  });

  it("a holder with this service's own After Effects pid is an old listener closing: the same port is retried", async () => {
    writeConfig({ next_free_port: true });
    const old = boot({ aePid: 3001 });
    await old.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reloaded = boot({ aePid: 3001 });
    await reloaded.ready;
    for (let i = 0; i < 3; i++) {
      await spin(300);
      vi.advanceTimersByTime(5001);
    }
    await spin(300);
    expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
    expect(g.__fakeMcpOpts).toHaveLength(1);
    // The old listener goes; the retry takes the configured port.
    old.entry.handle.shutdown();
    await spin(200);
    vi.advanceTimersByTime(5001);
    await spin(4000, () => g.__fakeMcpOpts.length === 2);
    vi.useRealTimers();
    expect(g.__fakeMcpOpts).toHaveLength(2);
    expect(reloaded.entry.opts().runtimeDir).toBe(stateDir());
    expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
  });

  it("a token another service regenerated is accepted after a constant-time compare; a wrong one is refused", async () => {
    writeConfig({ next_free_port: true });
    const a = boot({ aePid: 3501 });
    await a.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    const cjsCrypto = require("node:crypto");
    const spy = vi.spyOn(cjsCrypto, "timingSafeEqual");
    const fresh = "e".repeat(64);
    fs.writeFileSync(path.join(stateDir(), "token"), fresh);
    expect((await getHealth(base, fresh)).status).toBe(200);
    // The first compare fails (old token), the second one, after reading the file, matches: both are timing-safe.
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    spy.mockClear();
    expect((await getHealth(base, "d".repeat(64))).status).toBe(401);
    expect(spy).toHaveBeenCalled();
    expect((await getHealth(base, fresh)).status).toBe(200);
    // A candidate of another length is refused without a compare, the old token no longer works.
    expect((await getHealth(base, "short")).status).toBe(401);
    spy.mockRestore();
  });

  it("the own-listener wait logs once after 3 retries, flushing what was held back, then stays quiet", async () => {
    writeConfig({ next_free_port: true });
    const old = boot({ aePid: 3101 });
    await old.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    const logPath = path.join(stateDir(), "service.log");
    const count = (needle: string) => readFile(logPath).split("\n").filter((l) => l.includes(needle)).length;
    const NOTE = "is still held by this After Effects' previous service; retrying every 5s without logging again";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reloaded = boot({ aePid: 3101 });
    await reloaded.ready;
    await spin(400);
    // One "own" verdict so far: the new service's lines are still held back.
    expect(count(NOTE)).toBe(0);
    expect(count("Token loaded from")).toBe(0);
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(5001);
      await spin(400);
    }
    expect(count(NOTE)).toBe(1);
    expect(readFile(logPath)).toContain(`Port ${base}` + " " + NOTE);
    expect(count("Token loaded from")).toBe(1);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(5001);
      await spin(400);
    }
    vi.useRealTimers();
    expect(count(NOTE)).toBe(1);
    expect(g.__fakeMcpOpts).toHaveLength(1);
  }, 30000);

  it("another program on the port: the next port is taken", async () => {
    writeConfig({ next_free_port: true });
    await block(base, (_req, res) => {
      res.statusCode = 404;
      res.end("nope");
    });
    const b = boot({ aePid: 4001 });
    await b.ready;
    await until(() => readFile(path.join(portDir(base + 1), "service.log")).includes("Listening on"));
    expect(readFile(path.join(portDir(base + 1), "service.log"))).toContain(`Port ${base} is in use by another program; using ${base + 1}`);
  });

  // Review of #49's additions: the health proof once covered only the challenge, so a program on a candidate port
  // could forward the challenge to the real service on another port and hand its proof back, and was then sent the
  // token. The proof now covers the port the challenge arrived on, and the prober checks it against the port it dialled.
  it("a program that relays the health challenge to the real service is never sent the token", async () => {
    writeConfig({ next_free_port: true });
    const a = boot({ aePid: 6001 });
    await a.ready;
    await until(() => readFile(path.join(stateDir(), "service.log")).includes("Listening on"));
    const seen: Array<Record<string, unknown>> = [];
    await block(base + 1, (req, res) => {
      seen.push({ ...req.headers });
      const fwd = http.request(
        { hostname: "127.0.0.1", port: base, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${base}` } },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        }
      );
      fwd.on("error", () => res.end());
      req.pipe(fwd);
    });
    // An unproven 401 is a holder like a service with another token: 3 tries 5 s apart, then the next port.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const b = boot({ aePid: 6002, version: "25.2", hostPath: AE2025 });
    await b.ready;
    for (let round = 0; round < 4 && !fs.existsSync(path.join(portDir(base + 2), "owner.json")); round++) {
      await spin(1500, () => false);
      vi.advanceTimersByTime(5001);
    }
    await spin(4000, () => fs.existsSync(path.join(portDir(base + 2), "owner.json")));
    vi.useRealTimers();
    expect(fs.existsSync(path.join(portDir(base + 2), "owner.json"))).toBe(true);
    // The relay got the challenge (so the real service was asked through it) but never a token.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((h) => typeof h["x-chroma-health-challenge"] === "string")).toBe(true);
    expect(seen.some((h) => h.authorization !== undefined)).toBe(false);
  });

  it("a holder that never answers is given 3 tries, then the next port is taken", async () => {
    writeConfig({ next_free_port: true });
    await block(base); // accepts, never answers
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const b = boot({ aePid: 5001 });
    await b.ready;
    for (let round = 0; round < 3; round++) {
      await spin(2500, () => false); // the probe gives up after 1.5 s
      vi.advanceTimersByTime(5001);
    }
    await spin(4000, () => fs.existsSync(path.join(portDir(base + 1), "owner.json")));
    vi.useRealTimers();
    expect(fs.existsSync(path.join(portDir(base + 1), "owner.json"))).toBe(true);
  }, 30000);

  it("a holder that never answers but whose owner.json names this After Effects stays the same port", async () => {
    writeConfig({ next_free_port: true });
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(path.join(stateDir(), "owner.json"), JSON.stringify({ instance: { pid: process.pid, ae_pid: 6001, port: base } }));
    await block(base);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const b = boot({ aePid: 6001 });
    await b.ready;
    for (let round = 0; round < 4; round++) {
      await spin(2200);
      vi.advanceTimersByTime(5001);
    }
    await spin(300);
    vi.useRealTimers();
    expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
    expect(g.__fakeMcpOpts).toHaveLength(0);
  }, 30000);

  it("every candidate taken: the configured port is retried every 5 s, logged once, and taken when it frees", async () => {
    writeConfig({ next_free_port: true });
    const servers: http.Server[] = [];
    for (let k = 0; k < 10; k++) {
      servers.push(
        await block(base + k, (_req, res) => {
          res.statusCode = 404;
          res.end("nope");
        })
      );
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const b = boot({ aePid: 7001 });
    await b.ready;
    await spin(6000, () => readFile(path.join(stateDir(), "service.log")).includes("are all in use"));
    expect(readFile(path.join(stateDir(), "service.log"))).toContain(`Ports ${base} to ${base + 9} are all in use`);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(5001);
      await spin(300);
    }
    expect(readFile(path.join(stateDir(), "service.log")).split("\n").filter((l) => l.includes("are all in use"))).toHaveLength(1);
    expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
    await new Promise<void>((r) => servers[0].close(() => r()));
    vi.advanceTimersByTime(5001);
    await spin(4000, () => g.__fakeMcpOpts.length === 1);
    vi.useRealTimers();
    expect(g.__fakeMcpOpts).toHaveLength(1);
    expect(b.entry.opts().runtimeDir).toBe(stateDir());
  }, 30000);

  describe("a service whose After Effects was not identified stays on the base port", () => {
    const NOTE = "could not tell which After Effects it belongs to, so it stays on port";

    async function holdBaseAndBoot(o: Parameters<typeof boot>[0]) {
      writeConfig({ next_free_port: true });
      await block(base, (_req, res) => {
        res.statusCode = 404;
        res.end("nope");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const b = boot(o);
      await b.ready;
      const log = () => readFile(path.join(stateDir(), "service.log"));
      await spin(4000, () => log().includes(NOTE));
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(5001);
        await spin(500);
      }
      vi.useRealTimers();
      return { b, log };
    }

    const staysPut = (log: () => string) => {
      expect(log()).toContain(NOTE + " " + base);
      expect(log().split("\n").filter((l) => l.includes(NOTE))).toHaveLength(1);
      expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
      expect(g.__fakeMcpOpts).toHaveLength(0);
      expect(log()).not.toContain("using ");
    };

    it("the check errored: no walk, said once", async () => {
      const { log } = await holdBaseAndBoot({ aePid: null, check: { dynamicLink: false, reason: "x", aePid: 9001, error: "spawn EACCES" } });
      staysPut(log);
    }, 30000);

    it("the check found no After Effects pid (timeout, unreadable table): no walk", async () => {
      const { log } = await holdBaseAndBoot({ aePid: null, check: { dynamicLink: false, reason: "no answer", aePid: null } });
      staysPut(log);
    }, 30000);

    it("the guard is overridden (no check ran): no walk", async () => {
      process.env.CHROMA_AE_MCP_FORCE_START = "1";
      writeConfig({ next_free_port: true });
      await block(base, (_req, res) => {
        res.statusCode = 404;
        res.end("nope");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const b = boot({ aePid: 9002 });
      await b.ready;
      const log = () => readFile(path.join(stateDir(), "service.log"));
      await spin(4000, () => log().includes(NOTE));
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(5001);
        await spin(500);
      }
      vi.useRealTimers();
      staysPut(log);
    }, 30000);

    it("a clean check with a pid walks on as before", async () => {
      writeConfig({ next_free_port: true });
      await block(base, (_req, res) => {
        res.statusCode = 404;
        res.end("nope");
      });
      const b = boot({ aePid: 9003 });
      await b.ready;
      await until(() => readFile(path.join(portDir(base + 1), "service.log")).includes("Listening on"));
      expect(readFile(path.join(stateDir(), "service.log"))).not.toContain(NOTE);
    });

    it("a service that stayed binds the base port when it frees up", async () => {
      writeConfig({ next_free_port: true });
      const holder = await block(base, (_req, res) => {
        res.statusCode = 404;
        res.end("nope");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const b = boot({ aePid: null, check: { dynamicLink: false, reason: "x", aePid: null, error: "boom" } });
      await b.ready;
      const log = () => readFile(path.join(stateDir(), "service.log"));
      await spin(4000, () => log().includes(NOTE));
      await new Promise<void>((r) => holder.close(() => r()));
      vi.advanceTimersByTime(5001);
      await spin(4000, () => g.__fakeMcpOpts.length === 1);
      vi.useRealTimers();
      expect(g.__fakeMcpOpts).toHaveLength(1);
      expect(b.entry.opts().runtimeDir).toBe(stateDir());
    }, 30000);
  });

  describe("together with the fleet", () => {
    it("a fleet instance never walks: with next_free_port on and its port held, it retries that port, then binds it in instances/<port>/", async () => {
      writeConfig({ next_free_port: true });
      const holder = await block(base, (_req, res) => {
        res.statusCode = 404;
        res.end("nope");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const b = boot({ aePid: 4001, fleet: true });
      await b.ready;
      await spin(1500);
      vi.advanceTimersByTime(5001);
      await spin(500);
      vi.advanceTimersByTime(5001);
      await spin(500);
      expect(g.__fakeMcpOpts).toHaveLength(0);
      expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
      await new Promise<void>((r) => holder.close(() => r()));
      vi.advanceTimersByTime(5001);
      await spin(4000, () => g.__fakeMcpOpts.length === 1);
      vi.useRealTimers();
      expect(g.__fakeMcpOpts).toHaveLength(1);
      const own = path.join(stateDir(), "instances", String(base));
      expect(b.entry.opts().runtimeDir).toBe(own);
      await until(() => readFile(path.join(own, "service.log")).includes(`Listening on http://127.0.0.1:${base}`));
      const owner = JSON.parse(readFile(path.join(own, "owner.json")));
      expect(owner.instance.port).toBe(base);
      // The files of the instance are in its folder only: nothing of it in the root.
      expect(fs.existsSync(path.join(stateDir(), "owner.json"))).toBe(false);
      expect(readFile(path.join(stateDir(), "service.log"))).not.toContain("Listening on");
    }, 30000);

    it("a fleet instance has no peers, a person's service sees the root and ports/* but not instances/*", async () => {
      writeConfig({ next_free_port: true });
      fs.mkdirSync(path.join(stateDir(), "ports", String(base + 1)), { recursive: true });
      fs.writeFileSync(
        path.join(stateDir(), "ports", String(base + 1), "owner.json"),
        JSON.stringify({ instance: { pid: process.pid, port: base + 1, ae_pid: 5 } })
      );
      const inst = path.join(stateDir(), "instances", String(base + 2));
      fs.mkdirSync(inst, { recursive: true });
      fs.writeFileSync(path.join(inst, "owner.json"), JSON.stringify({ instance: { pid: process.pid, port: base + 2, ae_pid: 6 } }));
      const person = boot({ aePid: 4002 });
      await person.ready;
      await until(() => g.__fakeMcpOpts.length === 1);
      const dirs = (person.entry.opts().peers() as Array<{ dir: string }>).map((f) => f.dir);
      expect(dirs).toContain(path.join(stateDir(), "ports", String(base + 1)));
      expect(dirs.some((d) => d.includes("instances"))).toBe(false);
      person.entry.handle.shutdown();
      const fleetOne = boot({ aePid: 4003, fleet: true });
      await fleetOne.ready;
      await until(() => g.__fakeMcpOpts.length === 2);
      expect(fleetOne.entry.opts().peers()).toEqual([]);
    }, 30000);

    it("the port walk waits for the final Dynamic Link result (a lookup still being retried binds nothing)", async () => {
      writeConfig({ next_free_port: true });
      const holder = await block(base, (_req, res) => {
        res.statusCode = 404;
        res.end("nope");
      });
      const late: { resolve?: (r: unknown) => void } = {};
      const b = boot({ aePid: 4004, late });
      await spin(1500);
      expect(g.__fakeMcpOpts).toHaveLength(0);
      expect(fs.existsSync(path.join(stateDir(), "ports"))).toBe(false);
      late.resolve!(undefined);
      await b.ready;
      await until(() => g.__fakeMcpOpts.length === 1);
      expect(b.entry.opts().runtimeDir).toBe(portDir(base + 1));
      expect(holder.listening).toBe(true);
    }, 30000);
  });
});
