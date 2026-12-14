/**
 * panel/tools/fleet.cjs, the running fleet: the front door, session affinity, restarts, streaming.
 * Every After Effects is a FAKE: an in-process HTTP server that behaves like the panel service
 * (Host and Bearer checks, /health, POST /mcp). No process is spawned, port 7790 is never used and
 * the real token file is never read.
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 15000 });

const require = createRequire(import.meta.url);
const fleetMod = require(path.resolve(__dirname, "../../panel/tools/fleet.cjs")) as Record<string, any>;
const { Fleet } = fleetMod;

const TOKEN_A = "a1".repeat(32);
const TOKEN_B = "b2".repeat(32);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 4000, what = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what);
    await sleep(10);
  }
}

/** n distinct free ports on 127.0.0.1 (found by listening on port 0). */
async function freePorts(n: number): Promise<number[]> {
  const servers: net.Server[] = [];
  const ports: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    ports.push((s.address() as net.AddressInfo).port);
    servers.push(s);
  }
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  return ports;
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

// ---------- The fake After Effects ----------

interface Held {
  name: string;
  release: () => void;
}
interface RecordedCall {
  headers: http.IncomingHttpHeaders;
  msg: any;
}

class FakeChild extends EventEmitter {
  killed = 0;
  constructor(
    public pid: number,
    private onKill: () => void,
  ) {
    super();
  }
  kill(): boolean {
    this.killed += 1;
    this.onKill();
    return true;
  }
}

class FakeAe {
  readonly child: FakeChild;
  readonly server: http.Server;
  readonly sockets = new Set<net.Socket>();
  readonly calls: RecordedCall[] = [];
  readonly aborted: string[] = [];
  rejected = 0;
  healthHits = 0;
  busy = false;
  /** /health answers 503: the instance stays "starting". */
  unhealthy = false;
  failInit = false;
  dead = false;
  /** What /health's `instance` block says (default: the service's pid is the fake's pid). */
  healthInstance: Record<string, unknown> | null = null;
  /** More fields in /health (renderLock, popupsScoped). */
  healthExtra: Record<string, unknown> = {};
  /** What ae_status says when the fleet itself asks (X-Chroma-Client: chroma-ae-fleet). null: no answer at all (the call waits). */
  statusReply: Record<string, unknown> | "hang" = { ae_answered: true, project_path: "C:/p/job.aep", dirty: false };
  private held: Held[] = [];
  private waiters: { name: string; resolve: (h: Held) => void }[] = [];

  constructor(
    readonly port: number,
    /** The token this instance accepts: the one in the token file when it was launched. */
    public token: string,
    readonly pid: number,
  ) {
    this.child = new FakeChild(pid, () => this.shutdown());
    this.server = http.createServer((req, res) => {
      this.onRequest(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    this.server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    this.server.listen(port, "127.0.0.1");
  }

  /** The fake dies: its server closes with every open socket, and "exit" follows. Used for kill() and for crashes. */
  shutdown(): void {
    if (this.dead) return;
    this.dead = true;
    for (const h of this.held.splice(0)) h.release();
    try {
      this.server.closeAllConnections();
    } catch {}
    this.server.close();
    for (const s of this.sockets) s.destroy();
    setImmediate(() => this.child.emit("exit", 1, null));
  }
  crash(): void {
    this.shutdown();
  }

  private hold(name: string): Promise<void> {
    return new Promise<void>((resolve) => {
      const h: Held = { name, release: () => resolve() };
      const i = this.waiters.findIndex((w) => w.name === name);
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(h);
      else this.held.push(h);
    });
  }
  /** Resolves once a call named `name` is waiting inside the fake; its release() lets the call finish. */
  nextHeld(name: string): Promise<Held> {
    const i = this.held.findIndex((h) => h.name === name);
    if (i >= 0) return Promise.resolve(this.held.splice(i, 1)[0]);
    return new Promise((resolve) => this.waiters.push({ name, resolve }));
  }

  callsNamed(name: string): RecordedCall[] {
    return this.calls.filter((c) => c.msg && c.msg.params && c.msg.params.name === name);
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers });
    res.end(text);
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.headers.host !== `127.0.0.1:${this.port}`) {
      this.rejected += 1;
      return this.json(res, 403, { ok: false, error: "host" });
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      this.rejected += 1;
      return this.json(res, 401, { ok: false, error: "auth" });
    }
    if (req.method === "GET" && req.url === "/health") {
      this.healthHits += 1;
      if (this.unhealthy) return this.json(res, 503, { ok: false });
      return this.json(res, 200, {
        ok: true,
        busy: this.busy,
        queueDepth: 0,
        aeVersion: "26.3",
        instance: this.healthInstance || { pid: this.pid },
        ...this.healthExtra,
      });
    }
    if (req.method !== "POST" || req.url !== "/mcp") return this.json(res, 404, { ok: false });

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let msg: any = null;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {}
    this.calls.push({ headers: req.headers, msg });
    const first = Array.isArray(msg) ? msg[0] : msg;
    const callName = first && first.params ? String(first.params.name || first.method) : String(first && first.method);
    res.on("close", () => {
      if (!res.writableEnded) this.aborted.push(callName);
    });

    if (!Array.isArray(msg) && msg && msg.method === "initialize" && this.failInit) {
      return this.json(res, 500, { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "init failed" } });
    }

    const accept = String(req.headers.accept || "");
    if (
      !Array.isArray(msg) &&
      msg &&
      msg.method === "tools/call" &&
      msg.params &&
      msg.params.name === "stream" &&
      msg.params._meta &&
      msg.params._meta.progressToken !== undefined &&
      accept.includes("text/event-stream")
    ) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: msg.params._meta.progressToken, progress: 1, total: 2 } };
      res.write("event: message\ndata: " + JSON.stringify(progress) + "\n\n");
      await this.hold("stream");
      if (!res.destroyed) {
        res.write("event: message\ndata: " + JSON.stringify(this.toolResult(msg, "streamed port=" + this.port)) + "\n\n");
        res.end();
      }
      return;
    }

    const items: any[] = Array.isArray(msg) ? msg : [msg];
    const replies: any[] = [];
    for (const m of items) {
      const r = await this.answer(m, req.headers);
      if (r) replies.push(r);
    }
    if (res.destroyed) return;
    if (!replies.length) {
      res.writeHead(202);
      return void res.end();
    }
    this.json(res, 200, Array.isArray(msg) ? replies : replies[0]);
  }

  private isModern(m: any): boolean {
    return !!(m && m.params && m.params._meta && m.params._meta["io.modelcontextprotocol/protocolVersion"] === "2026-07-28");
  }

  private toolResult(m: any, text: string) {
    const result: any = { content: [{ type: "text", text }] };
    if (this.isModern(m)) result.resultType = "complete";
    return { jsonrpc: "2.0", id: m.id, result };
  }

  private async answer(m: any, headers: http.IncomingHttpHeaders = {}): Promise<any | null> {
    if (!m || m.id === undefined) return null; // notification
    if (m.method === "initialize") {
      return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-ae", version: "0" } } };
    }
    if (m.method === "tools/list") {
      const result: any = { tools: [{ name: "ae_status", description: "status", inputSchema: { type: "object" } }] };
      if (this.isModern(m)) result.resultType = "complete";
      return { jsonrpc: "2.0", id: m.id, result };
    }
    if (m.method === "tools/call") {
      const name = String(m.params && m.params.name);
      const args = (m.params && m.params.arguments) || {};
      if (name === "slow") {
        await this.hold("slow");
        return this.toolResult(m, "slow done port=" + this.port);
      }
      if (name === "delay") {
        await sleep(Number(args.ms) || 0);
        return this.toolResult(m, "delayed port=" + this.port);
      }
      if (name === "ae_status" && String(headers["x-chroma-client"] || "") === "chroma-ae-fleet") {
        if (this.statusReply === "hang") await this.hold("status");
        if (this.statusReply === "hang") return this.toolResult(m, JSON.stringify({ ae_answered: true, dirty: false }));
        return this.toolResult(m, JSON.stringify(this.statusReply));
      }
      if (name === "ae_get_tool_schema" || (name === "ae_invoke_tool" && args.name === "ae_get_tool_schema")) {
        const a = name === "ae_invoke_tool" ? args.arguments || {} : args;
        const names: string[] = Array.isArray(a.names) ? a.names : a.name ? [a.name] : [];
        return this.toolResult(m, JSON.stringify({ tools: names.map((n) => ({ name: n })) }));
      }
      return this.toolResult(m, "port=" + this.port);
    }
    return { jsonrpc: "2.0", id: m.id, result: {} };
  }
}

// ---------- The rig: a fleet over fake After Effects ----------

interface RigOptions {
  count?: number;
  timing?: Record<string, unknown>;
  /** Ports (by index into rig.ports) whose launch dies at once, as an After Effects that cannot start. */
  failIndexes?: number[];
  statusPath?: string | null;
  portFree?: (p: number) => Promise<boolean>;
  /** Do not wait for every instance to be ready after start(). */
  noWait?: boolean;
  /** The fleet's clock (deps.now). */
  now?: () => number;
  /** deps.endLeftoverEngines (none by default). */
  endLeftoverEngines?: (port: number, fromMs: number, toMs: number) => unknown;
  /** deps.removeMirror (none by default). */
  removeMirror?: (port: number) => unknown;
}

const TIMING = {
  healthEveryMs: 40,
  healthStartingEveryMs: 15,
  healthTimeoutMs: 300,
  startTimeoutMs: 500,
  waitReadyMs: 500,
  backoffMs: [25, 25],
  maxFailures: 3,
  stableMs: 60000,
  activeSessionMs: 60000,
  exitGraceMs: 150,
};

class Rig {
  token = TOKEN_A;
  /** The token clients send (the one when the rig was made). */
  clientToken = TOKEN_A;
  fleet: any;
  frontPort = 0;
  ports: number[] = [];
  fakes: FakeAe[] = [];
  envs: { port: number; env: Record<string, string> }[] = [];
  failPorts = new Set<number>();
  /** Launches that die at once, once each, per port (the start after that comes up normally). */
  failNext = new Map<number, number>();
  /** New fakes answer /health with 503, so their instance stays "starting". */
  startUnhealthy = false;
  /** Runs on every new fake before it answers anything (to set what its /health or ae_status says). */
  onNewFake: ((f: FakeAe) => void) | null = null;
  logs: string[] = [];
  private pidCounter = 1000;

  async init(o: RigOptions): Promise<void> {
    const count = o.count ?? 2;
    const all = await freePorts(count + 1);
    this.frontPort = all[0];
    this.ports = all.slice(1).sort((a, b) => a - b);
    for (const i of o.failIndexes || []) this.failPorts.add(this.ports[i]);
    const deps: Record<string, unknown> = {
      launch: (port: number, env: Record<string, string>) => this.launch(port, env),
      readToken: () => this.token,
      log: (l: string) => this.logs.push(l),
      statusPath: o.statusPath === undefined ? null : o.statusPath,
    };
    if (o.portFree) deps.portFree = o.portFree;
    if (o.now) deps.now = o.now;
    if (o.endLeftoverEngines) deps.endLeftoverEngines = o.endLeftoverEngines;
    if (o.removeMirror) deps.removeMirror = o.removeMirror;
    this.fleet = new Fleet({ frontPort: this.frontPort, instancePorts: this.ports, deps, timing: { ...TIMING, ...(o.timing || {}) } });
  }

  private launch(port: number, env: Record<string, string>): FakeChild {
    this.envs.push({ port, env });
    this.pidCounter += 1;
    const pending = this.failNext.get(port) || 0;
    if (pending > 0) this.failNext.set(port, pending - 1);
    if (this.failPorts.has(port) || pending > 0) {
      const child = new FakeChild(this.pidCounter, () => {});
      setImmediate(() => child.emit("exit", 1, null));
      return child;
    }
    const fake = new FakeAe(port, this.token, this.pidCounter);
    fake.unhealthy = this.startUnhealthy;
    if (this.onNewFake) this.onNewFake(fake);
    this.fakes.push(fake);
    return fake.child;
  }

  /** The newest fake on a port. */
  fakeOn(port: number): FakeAe {
    for (let i = this.fakes.length - 1; i >= 0; i--) if (this.fakes[i].port === port) return this.fakes[i];
    throw new Error("no fake on " + port);
  }
  inst(port: number): any {
    return this.fleet.instances.get(port);
  }
  allReady(): boolean {
    return Array.from(this.fleet.instances.values()).every((i: any) => i.state === "ready");
  }
  /** Every call every fake saw with this tool name. */
  backendCalls(name: string): RecordedCall[] {
    return this.fakes.flatMap((f) => f.callsNamed(name));
  }

  /** POST /mcp to the front door as a client with the rig's token. */
  post(body: unknown, headers: Record<string, string> = {}, o: { token?: string | null } = {}): Promise<Resp> {
    const h: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers };
    const tok = o.token === undefined ? this.clientToken : o.token;
    if (tok !== null) h.Authorization = "Bearer " + tok;
    return httpRequest({ port: this.frontPort, method: "POST", path: "/mcp", headers: h, body });
  }
  request(o: { method?: string; path?: string; headers?: Record<string, string>; body?: unknown; auth?: boolean }): Promise<Resp> {
    const h: Record<string, string> = { ...(o.headers || {}) };
    if (o.auth !== false && !h.Authorization) h.Authorization = "Bearer " + this.clientToken;
    return httpRequest({ port: this.frontPort, method: o.method || "GET", path: o.path || "/health", headers: h, body: o.body });
  }

  async dispose(): Promise<void> {
    try {
      await this.fleet.stop("test over");
    } catch {}
    for (const f of this.fakes) f.shutdown();
  }
}

const rigs: Rig[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const r of rigs.splice(0)) await r.dispose();
  for (const c of cleanups.splice(0)) await c();
});

async function makeRig(o: RigOptions = {}): Promise<Rig> {
  const rig = new Rig();
  rigs.push(rig);
  await rig.init(o);
  await rig.fleet.start();
  if (!o.noWait) await until(() => rig.allReady(), 4000, "every instance ready");
  return rig;
}

// ---------- HTTP client helpers ----------

interface Resp {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

function httpRequest(o: { port: number; method?: string; path?: string; headers?: Record<string, string>; body?: unknown }): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const payload = o.body === undefined ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
    const headers = { ...(o.headers || {}) } as Record<string, string | number>;
    if (payload !== undefined) headers["Content-Length"] = Buffer.byteLength(payload);
    const req = http.request({ host: "127.0.0.1", port: o.port, method: o.method || "GET", path: o.path || "/", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** An open response read as it arrives (for event streams). */
function openStream(rig: Rig, body: unknown, headers: Record<string, string>) {
  const payload = JSON.stringify(body);
  let text = "";
  let ended = false;
  let res: http.IncomingMessage | null = null;
  const req = http.request(
    {
      host: "127.0.0.1",
      port: rig.frontPort,
      method: "POST",
      path: "/mcp",
      agent: false,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + rig.clientToken, "Content-Length": Buffer.byteLength(payload), ...headers },
    },
    (r) => {
      res = r;
      r.setEncoding("utf8");
      r.on("data", (c) => (text += c));
      r.on("end", () => (ended = true));
    },
  );
  req.on("error", () => {});
  req.end(payload);
  return {
    req,
    get text() {
      return text;
    },
    get ended() {
      return ended;
    },
    get status() {
      return res ? res.statusCode : 0;
    },
    get contentType() {
      return res ? String(res.headers["content-type"] || "") : "";
    },
  };
}

let nextId = 1;
const META_V = "io.modelcontextprotocol/protocolVersion";
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_INFO = "io.modelcontextprotocol/clientInfo";

const initMsg = (client: string) => ({ jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: client } } });
const toolCall = (name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args, ...extra } });
const modernMeta = (client: string, extra: Record<string, unknown> = {}) => ({ [META_V]: "2026-07-28", [META_CAPS]: {}, [META_INFO]: { name: client }, ...extra });
const modernMsg = (method: string, params: Record<string, unknown>, client: string) => ({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: modernMeta(client, (params._meta as object) || {}) } });
const modernCall = (name: string, args: Record<string, unknown>, client: string) => modernMsg("tools/call", { name, arguments: args }, client);
const modernHeaders = (method: string, name?: string): Record<string, string> => {
  const h: Record<string, string> = { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method };
  if (name) h["Mcp-Name"] = name;
  return h;
};
const modernPost = (rig: Rig, name: string, args: Record<string, unknown>, client: string, headers: Record<string, string> = {}) =>
  rig.post(modernCall(name, args, client), { ...modernHeaders("tools/call", name), ...headers });

const textOf = (r: Resp): string => r.json.result.content[0].text;
const dataOf = (r: Resp): any => JSON.parse(textOf(r));
const servedPort = (r: Resp): number => {
  const m = /port=(\d+)/.exec(textOf(r));
  if (!m) throw new Error("no port in " + r.text);
  return Number(m[1]);
};

async function openLegacy(rig: Rig, client: string, headers: Record<string, string> = {}): Promise<string> {
  const r = await rig.post(initMsg(client), headers);
  expect(r.status).toBe(200);
  const sid = r.headers["mcp-session-id"];
  expect(typeof sid).toBe("string");
  return sid as string;
}
const legacyCall = (rig: Rig, sid: string, name: string, args: Record<string, unknown> = {}, extra: Record<string, string> = {}) =>
  rig.post(toolCall(name, args), { "Mcp-Session-Id": sid, ...extra });

// ---------- Tests ----------

describe("fleet launch and shutdown", () => {
  it("launches every instance with its port, instance and headless environment, and they become ready", async () => {
    const rig = await makeRig({ count: 3 });
    expect(rig.envs.map((e) => e.port).sort()).toEqual([...rig.ports].sort());
    for (const { port, env } of rig.envs) {
      expect(env).toMatchObject({ CHROMA_AE_MCP_PORT: String(port), CHROMA_AE_MCP_INSTANCE: String(port), CHROMA_AE_MCP_HEADLESS: "1" });
    }
    for (const p of rig.ports) {
      const i = rig.inst(p);
      expect(i.state).toBe("ready");
      expect(i.generation).toBe(1);
      expect(typeof i.pid).toBe("number");
      expect(i.aeVersion).toBe("26.3");
    }
  });
});

describe("fleet gate", () => {
  it("rejects a request with an Origin header (403)", async () => {
    const rig = await makeRig();
    const r = await rig.post(toolCall("ae_status"), { Origin: "http://evil.example" });
    expect(r.status).toBe(403);
    expect(rig.fakes.every((f) => f.callsNamed("ae_status").length === 0)).toBe(true);
  });

  it("rejects the wrong Host (403)", async () => {
    const rig = await makeRig();
    const r = await rig.post(toolCall("ae_status"), { Host: "localhost:" + rig.frontPort });
    expect(r.status).toBe(403);
    const r2 = await rig.post(toolCall("ae_status"), { Host: "127.0.0.1:1" });
    expect(r2.status).toBe(403);
  });

  it("rejects a missing or wrong Bearer token (401)", async () => {
    const rig = await makeRig();
    expect((await rig.post(toolCall("ae_status"), {}, { token: null })).status).toBe(401);
    expect((await rig.post(toolCall("ae_status"), {}, { token: TOKEN_B })).status).toBe(401);
    expect((await rig.post(toolCall("ae_status"), { Authorization: "Basic abc" }, { token: null })).status).toBe(401);
    expect(rig.backendCalls("ae_status")).toHaveLength(0);
  });

  it("rejects everything when there is no token file (readToken returns an empty string)", async () => {
    const rig = await makeRig();
    rig.token = "";
    const r = await rig.post(toolCall("ae_status"));
    expect(r.status).toBe(401);
    const empty = await rig.post(toolCall("ae_status"), {}, { token: "" });
    expect(empty.status).toBe(401);
  });

  it("answers GET /health with the instances", async () => {
    const rig = await makeRig();
    const r = await rig.request({ path: "/health" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, fleet: true, front_port: rig.frontPort });
    expect(r.json.instances.map((i: any) => i.port)).toEqual(rig.ports);
    expect(r.json.instances.every((i: any) => i.state === "ready")).toBe(true);
    expect(r.text).not.toContain(TOKEN_A);
  });

  it("answers 404 for an unknown route and 405 for GET /mcp", async () => {
    const rig = await makeRig();
    const nope = await rig.request({ path: "/nope" });
    expect(nope.status).toBe(404);
    const get = await rig.request({ path: "/mcp" });
    expect(get.status).toBe(405);
    expect(String(get.headers.allow)).toMatch(/POST/);
  });

  it("passes a body that is not JSON on to an instance (the panel decides what to say) and stays up", async () => {
    const rig = await makeRig();
    const r = await rig.post("{not json");
    expect(r.status).toBeGreaterThanOrEqual(200);
    expect(r.status).toBeLessThan(600);
    expect(rig.fakes.every((f) => f.rejected === 0)).toBe(true);
    expect((await rig.post(toolCall("ae_status"))).status).toBe(200);
  });
});

describe("fleet legacy session affinity", () => {
  it("gives each client its own Mcp-Session-Id, on different instances, and keeps every call on its own", async () => {
    const rig = await makeRig();
    const a = await openLegacy(rig, "client-a");
    const b = await openLegacy(rig, "client-b");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    const pa = servedPort(await legacyCall(rig, a, "ae_status"));
    const pb = servedPort(await legacyCall(rig, b, "ae_status"));
    expect(pa).not.toBe(pb);
    expect(new Set([pa, pb])).toEqual(new Set(rig.ports));
    for (let i = 0; i < 4; i++) {
      expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(pa);
      expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(pb);
    }
  });

  it("answers an unknown session id with 404 and a JSON-RPC error", async () => {
    const rig = await makeRig();
    const r = await legacyCall(rig, "feedfacefeedfacefeedfacefeedface", "ae_status");
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe(-32001);
    expect(r.json.error.message).toMatch(/Session not found/);
  });

  it("ends a session with DELETE /mcp, then that id is 404", async () => {
    const rig = await makeRig();
    const sid = await openLegacy(rig, "client-a");
    expect((await legacyCall(rig, sid, "ae_status")).status).toBe(200);
    const del = await rig.request({ method: "DELETE", path: "/mcp", headers: { "Mcp-Session-Id": sid } });
    expect(del.status).toBe(200);
    expect((await legacyCall(rig, sid, "ae_status")).status).toBe(404);
    expect((await rig.request({ method: "DELETE", path: "/mcp", headers: { "Mcp-Session-Id": sid } })).status).toBe(404);
    expect((await rig.request({ method: "DELETE", path: "/mcp" })).status).toBe(404);
  });

  it("gives no Mcp-Session-Id when the backend's initialize answer is not 200", async () => {
    const rig = await makeRig();
    for (const f of rig.fakes) f.failInit = true;
    const r = await rig.post(initMsg("client-a"));
    expect(r.status).toBe(500);
    expect(r.headers["mcp-session-id"]).toBeUndefined();
  });

  it("passes notifications through (202) and keeps the session id away from the backend", async () => {
    const rig = await makeRig();
    const sid = await openLegacy(rig, "client-a");
    const note = await rig.post({ jsonrpc: "2.0", method: "notifications/initialized" }, { "Mcp-Session-Id": sid });
    expect(note.status).toBe(202);
    await legacyCall(rig, sid, "ae_status");
    const seen = rig.backendCalls("ae_status")[0];
    expect(seen.headers["mcp-session-id"]).toBeUndefined();
  });

  it("gives an initialize answer from a backend with the backend's own result", async () => {
    const rig = await makeRig();
    const r = await rig.post(initMsg("client-a"));
    expect(r.json.result.serverInfo.name).toBe("fake-ae");
    expect(r.headers["mcp-session-id"]).toBeTruthy();
  });

  it("an initialize carrying X-Chroma-Session joins that session, so a reconnect stays on its instance", async () => {
    const rig = await makeRig();
    const sid1 = await openLegacy(rig, "rc", { "X-Chroma-Session": "keepme" });
    const p1 = servedPort(await legacyCall(rig, sid1, "ae_status"));
    await openLegacy(rig, "other"); // would take the other instance
    const sid2 = await openLegacy(rig, "rc", { "X-Chroma-Session": "keepme" });
    expect(sid2).not.toBe(sid1);
    expect(servedPort(await legacyCall(rig, sid2, "ae_status"))).toBe(p1);
  });
});

describe("fleet modern (2026-07-28) affinity", () => {
  it("pins by X-Chroma-Session: same client name, different sessions, different instances", async () => {
    const rig = await makeRig();
    const a = servedPort(await modernPost(rig, "ae_status", {}, "same-name", { "X-Chroma-Session": "s1" }));
    const b = servedPort(await modernPost(rig, "ae_status", {}, "same-name", { "X-Chroma-Session": "s2" }));
    expect(a).not.toBe(b);
    for (let i = 0; i < 3; i++) {
      expect(servedPort(await modernPost(rig, "ae_status", {}, "same-name", { "X-Chroma-Session": "s1" }))).toBe(a);
      expect(servedPort(await modernPost(rig, "ae_status", {}, "same-name", { "X-Chroma-Session": "s2" }))).toBe(b);
    }
  });

  it("pins by X-Chroma-Client when there is no session header", async () => {
    const rig = await makeRig();
    const a = servedPort(await modernPost(rig, "ae_status", {}, "same-info", { "X-Chroma-Client": "alpha" }));
    const b = servedPort(await modernPost(rig, "ae_status", {}, "same-info", { "X-Chroma-Client": "beta" }));
    expect(a).not.toBe(b);
    expect(servedPort(await modernPost(rig, "ae_status", {}, "same-info", { "X-Chroma-Client": "alpha" }))).toBe(a);
    expect(servedPort(await modernPost(rig, "ae_status", {}, "same-info", { "X-Chroma-Client": "beta" }))).toBe(b);
  });

  it("pins by _meta clientInfo.name as the last resort", async () => {
    const rig = await makeRig();
    const a = servedPort(await modernPost(rig, "ae_status", {}, "gamma"));
    const b = servedPort(await modernPost(rig, "ae_status", {}, "delta"));
    expect(a).not.toBe(b);
    expect(servedPort(await modernPost(rig, "ae_status", {}, "gamma"))).toBe(a);
    expect(servedPort(await modernPost(rig, "ae_status", {}, "delta"))).toBe(b);
  });

  it("forwards X-Chroma-* and MCP-* headers, drops the routing headers, rewrites Host and Authorization", async () => {
    const rig = await makeRig();
    const target = rig.ports[1];
    const r = await modernPost(rig, "ae_status", {}, "hdr", {
      "X-Chroma-Client": "hdr-client",
      "X-Chroma-Session": "hdr-session",
      "X-Chroma-Instance": String(target),
      "X-Chroma-Extra": "kept",
    });
    expect(servedPort(r)).toBe(target);
    const seen = rig.fakeOn(target).callsNamed("ae_status")[0].headers;
    expect(seen["mcp-protocol-version"]).toBe("2026-07-28");
    expect(seen["mcp-method"]).toBe("tools/call");
    expect(seen["mcp-name"]).toBe("ae_status");
    expect(seen["x-chroma-client"]).toBe("hdr-client");
    expect(seen["x-chroma-extra"]).toBe("kept");
    expect(seen["x-chroma-session"]).toBeUndefined();
    expect(seen["x-chroma-instance"]).toBeUndefined();
    expect(seen["mcp-session-id"]).toBeUndefined();
    expect(seen.host).toBe(`127.0.0.1:${target}`);
    expect(seen.authorization).toBe(`Bearer ${TOKEN_A}`);
    expect(rig.fakes.every((f) => f.rejected === 0)).toBe(true);
  });
});

describe("fleet X-Chroma-Instance", () => {
  it("routes to that instance and keeps the session there for later calls without the header", async () => {
    const rig = await makeRig();
    const [p1, p2] = rig.ports;
    const h = { "X-Chroma-Client": "picker" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    expect(servedPort(await rig.post(toolCall("ae_status"), { ...h, "X-Chroma-Instance": String(p2) }))).toBe(p2);
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p2);
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p2);
  });

  it("answers 400 for a port that is not an instance", async () => {
    const rig = await makeRig();
    const h = { "X-Chroma-Client": "picker" };
    const bad = await rig.post(toolCall("ae_status"), { ...h, "X-Chroma-Instance": "65000" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toMatch(/names no instance/);
    expect(bad.json.error.message).toContain(String(rig.ports[0]));
    const junk = await rig.post(toolCall("ae_status"), { ...h, "X-Chroma-Instance": "abc" });
    expect(junk.status).toBe(400);
    expect(rig.backendCalls("ae_status")).toHaveLength(0);
  });
});

describe("fleet tools/list and ae_fleet", () => {
  const names = (r: any) => r.result.tools.map((t: any) => t.name);

  it("adds ae_fleet once to a legacy tools/list, leaving the other tools", async () => {
    const rig = await makeRig();
    const sid = await openLegacy(rig, "c");
    const r = await rig.post({ jsonrpc: "2.0", id: nextId++, method: "tools/list" }, { "Mcp-Session-Id": sid });
    expect(r.status).toBe(200);
    expect(names(r.json)).toEqual(["ae_status", "ae_fleet"]);
    expect(String(r.headers["content-length"])).toBe(String(Buffer.byteLength(r.text)));
  });

  it("adds ae_fleet once to a modern tools/list", async () => {
    const rig = await makeRig();
    const r = await rig.post(modernMsg("tools/list", {}, "m"), modernHeaders("tools/list"));
    expect(names(r.json)).toEqual(["ae_status", "ae_fleet"]);
    expect(r.json.result.resultType).toBe("complete");
  });

  it("adds ae_fleet to a tools/list inside a legacy batch", async () => {
    const rig = await makeRig();
    const list = { jsonrpc: "2.0", id: 701, method: "tools/list" };
    const call = { jsonrpc: "2.0", id: 702, method: "tools/call", params: { name: "ae_status", arguments: {} } };
    const r = await rig.post([list, call]);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.json)).toBe(true);
    const listReply = r.json.find((x: any) => x.id === 701);
    const callReply = r.json.find((x: any) => x.id === 702);
    expect(names(listReply)).toEqual(["ae_status", "ae_fleet"]);
    expect(callReply.result.content[0].text).toMatch(/port=\d+/);
  });

  it("does not add ae_fleet twice when the panel already lists it", async () => {
    const rig = await makeRig();
    // A reply that already has ae_fleet: patch the fake's answer by listing twice through the fleet is not possible,
    // so check the rewriter on a reply made by the first pass: ask the fleet for the list again and count.
    const r1 = await rig.post({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
    const r2 = await rig.post({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
    expect(names(r1.json).filter((n: string) => n === "ae_fleet")).toHaveLength(1);
    expect(names(r2.json).filter((n: string) => n === "ae_fleet")).toHaveLength(1);
  });

  it("ae_fleet list is answered by the front door and shows the instances with yours", async () => {
    const rig = await makeRig();
    const sid = await openLegacy(rig, "me");
    const mine = servedPort(await legacyCall(rig, sid, "ae_status"));
    const before = rig.fakes.reduce((n, f) => n + f.calls.length, 0);
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "list" });
    expect(r.json.result.isError).toBeUndefined();
    const d = dataOf(r);
    expect(d.fleet).toMatchObject({ front_port: rig.frontPort, instances: 2 });
    expect(d.yours).toBe(mine);
    expect(d.instances.map((i: any) => i.port)).toEqual(rig.ports);
    expect(d.instances.filter((i: any) => i.yours).map((i: any) => i.port)).toEqual([mine]);
    expect(d.instances.find((i: any) => i.port === mine).sessions).toBe(1);
    expect(d.instances.every((i: any) => i.state === "ready" && i.ae_version === "26.3")).toBe(true);
    expect(rig.fakes.reduce((n, f) => n + f.calls.length, 0)).toBe(before);
    expect(rig.backendCalls("ae_fleet")).toHaveLength(0);
  });

  it("ae_fleet use moves the session, and refuses a bad port", async () => {
    const rig = await makeRig();
    const [p1, p2] = rig.ports;
    const sid = await openLegacy(rig, "me");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p1);
    const used = await legacyCall(rig, sid, "ae_fleet", { action: "use", port: p2 });
    expect(dataOf(used)).toMatchObject({ ok: true, port: p2, from: p1 });
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p2);
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p2);

    const bad = await legacyCall(rig, sid, "ae_fleet", { action: "use", port: 65000 });
    expect(bad.json.result.isError).toBe(true);
    expect(dataOf(bad).error).toBe("bad_port");
    const none = await legacyCall(rig, sid, "ae_fleet", { action: "use" });
    expect(dataOf(none).error).toBe("bad_port");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p2);
    expect(rig.backendCalls("ae_fleet")).toHaveLength(0);
  });

  it("ae_fleet refuses an unknown action", async () => {
    const rig = await makeRig();
    const r = await rig.post(toolCall("ae_fleet", { action: "explode" }));
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("bad_action");
  });

  it("ae_fleet restart refuses with in_use while another active session is on that instance, and force restarts it", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const a = await openLegacy(rig, "client-a");
    expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(p1);
    const b = await openLegacy(rig, "client-b");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    const gen0 = rig.inst(p1).generation;
    const pid0 = rig.inst(p1).pid;

    const refused = await legacyCall(rig, b, "ae_fleet", { action: "restart" });
    expect(refused.json.result.isError).toBe(true);
    expect(dataOf(refused).error).toBe("in_use");
    expect(rig.inst(p1).generation).toBe(gen0);

    const forced = await legacyCall(rig, b, "ae_fleet", { action: "restart", force: true });
    expect(forced.json.result.isError).toBeUndefined();
    const d = dataOf(forced);
    expect(d).toMatchObject({ ok: true, port: p1, old_pid: pid0 });
    expect(d.message).toMatch(/other session/);
    await until(() => rig.inst(p1).generation === gen0 + 1 && rig.inst(p1).state === "ready", 4000, "p1 restarted");

    // The other session is told once. (That the restarting session itself carries on is in the test below.)
    const told = await legacyCall(rig, a, "ae_status");
    expect(told.json.result.isError).toBe(true);
    expect(dataOf(told).error).toBe("after_effects_restarted");
    expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(p1);
    expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(p1);
  });

  it("ae_fleet restart of your own instance needs no force when nobody else is on it", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const sid = await openLegacy(rig, "solo");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p1);
    const pid0 = rig.inst(p1).pid;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBeUndefined();
    expect(dataOf(r).old_pid).toBe(pid0);
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "ready", 4000, "p1 restarted");
    expect(rig.inst(p1).pid).not.toBe(pid0);
    expect(rig.fakes.filter((f) => f.port === p1)).toHaveLength(2);
    expect(rig.fakes.filter((f) => f.port === p1)[0].child.killed).toBe(1);
  });

  // restartInstance waits for a new generation before waiting for ready: kill() lands asynchronously, so until
  // the old child exits it is still set and still "ready". Without that wait the reply came at once with the old
  // pid, and the restarting session was itself told "After Effects restarted" on its next call.
  it("ae_fleet restart answers only once the new instance is ready (new pid, new generation)", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const sid = await openLegacy(rig, "solo");
    await legacyCall(rig, sid, "ae_status");
    const pid0 = rig.inst(p1).pid;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    const d = dataOf(r);
    expect(d.pid).not.toBe(pid0);
    expect(rig.inst(p1).generation).toBe(2);
    expect(rig.inst(p1).state).toBe("ready");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p1);
  });

  // A session that only sat on the instance (moved there, never ran a tool) ages out after activeSessionMs. One that
  // ran a tool there does not (see "idle sessions keep their claim" below); this test used to run a tool for it.
  it("ae_fleet restart of a port with an activity of another session ignores sessions idle past activeSessionMs", async () => {
    const rig = await makeRig({ timing: { activeSessionMs: 80 } });
    const [p1] = rig.ports;
    const a = await openLegacy(rig, "client-a");
    await legacyCall(rig, a, "ae_fleet", { action: "use", port: p1 });
    const b = await openLegacy(rig, "client-b");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    await sleep(150);
    const r = await legacyCall(rig, b, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBeUndefined();
  });

  it("works through ae_invoke_tool", async () => {
    const rig = await makeRig();
    const r = await rig.post(toolCall("ae_invoke_tool", { name: "ae_fleet", arguments: { action: "list" } }));
    expect(r.json.result.isError).toBeUndefined();
    expect(dataOf(r).instances).toHaveLength(2);
    expect(rig.backendCalls("ae_invoke_tool")).toHaveLength(0);
  });

  it("answers ae_get_tool_schema for ae_fleet alone locally", async () => {
    const rig = await makeRig();
    const r = await rig.post(toolCall("ae_get_tool_schema", { name: "ae_fleet" }));
    const d = dataOf(r);
    expect(d.tools).toHaveLength(1);
    expect(d.tools[0]).toMatchObject({ name: "ae_fleet", group: "fleet", call: "direct" });
    expect(d.tools[0].inputSchema.properties.action).toBeTruthy();
    expect(rig.backendCalls("ae_get_tool_schema")).toHaveLength(0);
  });

  it("sends only the other names to the backend for ae_get_tool_schema and adds the fleet entry to the reply", async () => {
    const rig = await makeRig();
    const r = await rig.post(toolCall("ae_get_tool_schema", { names: ["ae_fleet", "ae_status"] }));
    const sent = rig.backendCalls("ae_get_tool_schema");
    expect(sent).toHaveLength(1);
    expect(sent[0].msg.params.arguments).toEqual({ names: ["ae_status"] });
    const d = dataOf(r);
    expect(d.tools.map((t: any) => t.name)).toEqual(["ae_fleet", "ae_status"]);
    expect(d.tools[0].group).toBe("fleet");
  });

  it("refuses a batch containing an ae_fleet call (400)", async () => {
    const rig = await makeRig();
    const r = await rig.post([toolCall("ae_fleet", { action: "list" }), toolCall("ae_status")]);
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(/batch/);
    expect(rig.backendCalls("ae_status")).toHaveLength(0);
  });

  it("a modern ae_fleet result carries resultType complete and the server info", async () => {
    const rig = await makeRig();
    const r = await rig.post(modernCall("ae_fleet", { action: "list" }, "m"), modernHeaders("tools/call", "ae_fleet"));
    expect(r.json.result.resultType).toBe("complete");
    expect(r.json.result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "chroma-ae-mcp" });
    expect(dataOf(r).instances).toHaveLength(2);
    // A legacy result has neither.
    const legacy = await rig.post(toolCall("ae_fleet", { action: "list" }));
    expect(legacy.json.result.resultType).toBeUndefined();
    expect(legacy.json.result._meta).toBeUndefined();
  });
});

describe("fleet when an instance dies", () => {
  async function untilRestarted(rig: Rig, port: number, generation: number) {
    await until(() => rig.inst(port).generation === generation && rig.inst(port).state === "ready", 4000, `port ${port} ready at start ${generation}`);
  }

  it("restarts it, tells the session once that its After Effects restarted, then carries on", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "victim" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const old = rig.fakeOn(p1);
    old.crash();
    await untilRestarted(rig, p1, 2);
    const fresh = rig.fakeOn(p1);
    expect(fresh).not.toBe(old);

    const told = await rig.post(toolCall("ae_status"), h);
    expect(told.status).toBe(200);
    expect(told.json.result.isError).toBe(true);
    const d = dataOf(told);
    expect(d.error).toBe("after_effects_restarted");
    expect(d.message).toMatch(/restarted/);
    expect(d.message).toMatch(/project/);
    expect(d.message).toMatch(/shown once/);
    expect(fresh.callsNamed("ae_status")).toHaveLength(0); // "Nothing ran for this call"

    const next = await rig.post(toolCall("ae_status"), h);
    expect(next.json.result.isError).toBeUndefined();
    expect(servedPort(next)).toBe(p1);
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
  });

  it("a session that never called on the restarted instance is not told anything", async () => {
    const rig = await makeRig();
    const [p1, p2] = rig.ports;
    rig.fakeOn(p1).crash();
    await untilRestarted(rig, p1, 2);
    // A new session after the restart goes straight through, and so does one on the untouched instance.
    const r = await rig.post(toolCall("ae_status"), { "X-Chroma-Client": "newcomer", "X-Chroma-Instance": String(p1) });
    expect(servedPort(r)).toBe(p1);
    expect(servedPort(await rig.post(toolCall("ae_status"), { "X-Chroma-Client": "other", "X-Chroma-Instance": String(p2) }))).toBe(p2);
  });

  it("a call in flight when the instance dies gets an error result, and the session is not told a second time", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "victim" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const fake = rig.fakeOn(p1);
    const pending = rig.post(toolCall("slow"), h);
    await fake.nextHeld("slow");
    fake.crash();
    const r = await pending;
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBe(true);
    const d = dataOf(r);
    expect(d.error).toBe("after_effects_unreachable");
    expect(d.message).toMatch(/stopped while this request was running/);
    expect(d.message).toMatch(/project/);

    await untilRestarted(rig, p1, 2);
    const next = await rig.post(toolCall("ae_status"), h);
    expect(next.json.result.isError).toBeUndefined();
    expect(servedPort(next)).toBe(p1);
  });

  it("a non-call (tools/list) pinned to a dead instance is answered by another ready instance", async () => {
    const rig = await makeRig({ timing: { backoffMs: [400, 400], waitReadyMs: 1000 } });
    const [p1, p2] = rig.ports;
    const h = { "X-Chroma-Client": "lister" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).state === "restarting", 2000, "p1 restarting");
    const r = await rig.post({ jsonrpc: "2.0", id: nextId++, method: "tools/list" }, h);
    expect(r.status).toBe(200);
    expect(r.json.result.tools.map((t: any) => t.name)).toContain("ae_fleet");
    expect(rig.fakeOn(p2).calls.some((c) => c.msg && c.msg.method === "tools/list")).toBe(true);
  });
});

describe("fleet restart with backoff and giving up", () => {
  it("ends in failed after maxFailures, answers instance_failed to a pinned call, and ae_fleet restart revives it", async () => {
    const rig = await makeRig({ failIndexes: [0], noWait: true });
    const [p1, p2] = rig.ports;
    await until(() => rig.inst(p1).state === "failed" && rig.inst(p2).state === "ready", 4000, "p1 failed, p2 ready");
    expect(rig.inst(p1).failures).toBe(3);
    expect(rig.envs.filter((e) => e.port === p1)).toHaveLength(3);

    const h = { "X-Chroma-Client": "pinned", "X-Chroma-Instance": String(p1) };
    const r = await rig.post(toolCall("ae_status"), h);
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("instance_failed");
    expect(dataOf(r).message).toMatch(/ae_fleet/);

    const use = await rig.post(toolCall("ae_fleet", { action: "use", port: p1 }), h);
    expect(dataOf(use).error).toBe("instance_failed");

    rig.failPorts.delete(p1);
    const restart = await rig.post(toolCall("ae_fleet", { action: "restart", port: p1 }), h);
    expect(restart.json.result.isError).toBeUndefined();
    expect(dataOf(restart)).toMatchObject({ ok: true, port: p1 });
    expect(rig.inst(p1).state).toBe("ready");
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
  });

  it("answers 503 to a new session when every instance has failed", async () => {
    const rig = await makeRig({ count: 1, failIndexes: [0], noWait: true });
    await until(() => rig.inst(rig.ports[0]).state === "failed", 4000, "failed");
    const r = await rig.post(toolCall("ae_status"), { "X-Chroma-Client": "late" });
    expect(r.status).toBe(503);
    expect(r.json.error.message).toMatch(/No After Effects of this fleet is running/);
  });

  it("waits for a restarting instance to be ready within waitReadyMs, else answers instance_not_ready", async () => {
    const rig = await makeRig({ timing: { backoffMs: [2000, 2000], waitReadyMs: 150 } });
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "waiter", "X-Chroma-Instance": String(p1) };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).state === "restarting", 2000, "restarting");
    const r = await rig.post(toolCall("ae_status"), h);
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("instance_not_ready");
  });
});

describe("fleet streaming", () => {
  it("passes the progress event through before the backend sends the result, then the result", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const body = toolCall("stream", {}, { _meta: { progressToken: "tok-1" } });
    const s = openStream(rig, body, { "X-Chroma-Client": "streamer" });
    const held = await rig.fakeOn(p1).nextHeld("stream");
    await until(() => s.text.includes("notifications/progress"), 3000, "the progress event at the client");
    expect(s.status).toBe(200);
    expect(s.contentType).toMatch(/text\/event-stream/);
    expect(s.text).toContain('"progressToken":"tok-1"');
    expect(s.text).not.toContain("streamed port=");
    expect(s.ended).toBe(false);
    held.release();
    await until(() => s.ended, 3000, "the end of the stream");
    expect(s.text).toContain(`streamed port=${p1}`);
    expect(s.text.indexOf("notifications/progress")).toBeLessThan(s.text.indexOf("streamed port="));
  });
});

describe("fleet client disconnects", () => {
  it("destroys the upstream request when the client closes mid-call", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const s = openStream(rig, toolCall("slow"), { "X-Chroma-Client": "quitter" });
    const held = await rig.fakeOn(p1).nextHeld("slow");
    expect(rig.fakeOn(p1).aborted).toHaveLength(0);
    s.req.destroy();
    await until(() => rig.fakeOn(p1).aborted.includes("slow"), 3000, "the backend to see its request closed");
    held.release();
    // The fleet is not wedged: the instance has no call in flight and serves the next one.
    await until(() => rig.inst(p1).inFlight === 0, 2000, "no call in flight");
    expect(servedPort(await rig.post(toolCall("ae_status"), { "X-Chroma-Client": "quitter" }))).toBe(p1);
  });
});

describe("fleet never times out a call", () => {
  it("delivers a reply that takes longer than every configured timing", async () => {
    const timing = { healthTimeoutMs: 120, startTimeoutMs: 300, waitReadyMs: 300, exitGraceMs: 100, healthEveryMs: 40 };
    const rig = await makeRig({ timing });
    const t0 = Date.now();
    const r = await rig.post(toolCall("delay", { ms: 700 }), { "X-Chroma-Client": "patient" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(650);
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBeUndefined();
    expect(textOf(r)).toMatch(/delayed port=/);
    expect(rig.inst(rig.ports[0]).generation).toBe(1);
    expect(rig.inst(rig.ports[1]).generation).toBe(1);
  });
});

describe("fleet.json", () => {
  const tmpStatus = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-status-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, "fleet.json");
  };

  it("is written with ports, pids and state, never the token, and removed by stop()", async () => {
    const statusPath = tmpStatus();
    const rig = await makeRig({ statusPath });
    await until(() => {
      try {
        return JSON.parse(fs.readFileSync(statusPath, "utf8")).instances.every((i: any) => i.state === "ready");
      } catch {
        return false;
      }
    }, 3000, "fleet.json to show ready");
    const raw = fs.readFileSync(statusPath, "utf8");
    const data = JSON.parse(raw);
    expect(data.front_port).toBe(rig.frontPort);
    expect(data.instances.map((i: any) => i.port)).toEqual(rig.ports);
    for (const i of data.instances) {
      expect(i.state).toBe("ready");
      expect(typeof i.pid).toBe("number");
      expect(i.start).toBe(1);
      expect(i.ae_version).toBe("26.3");
    }
    expect(raw).not.toContain(TOKEN_A);
    expect(raw.toLowerCase()).not.toContain("token");
    await rig.fleet.stop("test");
    expect(fs.existsSync(statusPath)).toBe(false);
  });

  it("stop() kills every child it started and leaves no listening front door", async () => {
    const rig = await makeRig({ count: 3 });
    expect(rig.fakes).toHaveLength(3);
    await rig.fleet.stop("test");
    expect(rig.fakes.every((f) => f.child.killed === 1)).toBe(true);
    expect(rig.fakes.every((f) => f.dead)).toBe(true);
    expect(Array.from(rig.fleet.instances.values()).every((i: any) => i.state === "stopped" && i.child === null)).toBe(true);
    expect(await isPortFree(rig.frontPort)).toBe(true);
    for (const p of rig.ports) expect(await isPortFree(p)).toBe(true);
    // Idempotent.
    await rig.fleet.stop("again");
  });

  it("stop() does not restart instances whose exit it caused", async () => {
    const rig = await makeRig();
    await rig.fleet.stop("test");
    await sleep(120);
    expect(rig.envs).toHaveLength(2);
  });
});

describe("fleet start refusals", () => {
  it("refuses when a port is busy", async () => {
    const rigOpts: RigOptions = { noWait: true };
    const rig = new Rig();
    rigs.push(rig);
    await rig.init(rigOpts);
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(rig.ports[1], "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
    await expect(rig.fleet.start()).rejects.toThrow(new RegExp(`Port ${rig.ports[1]} is already in use`));
    expect(rig.envs).toHaveLength(0);
    expect(rig.fleet.server).toBeNull();
  });

  it("refuses when the front port is busy (stubbed portFree)", async () => {
    const rig = new Rig();
    rigs.push(rig);
    let front = 0;
    await rig.init({ portFree: async (p) => p !== front });
    front = rig.frontPort;
    await expect(rig.fleet.start()).rejects.toThrow(/already in use/);
    expect(rig.envs).toHaveLength(0);
  });

  it("refuses port 7790 as the front door or an instance, without launching or binding anything", async () => {
    const launched: number[] = [];
    const deps = { launch: (p: number) => { launched.push(p); throw new Error("must not launch"); }, readToken: () => TOKEN_A, portFree: async () => true };
    const asFront = new Fleet({ frontPort: 7790, instancePorts: [7791], deps });
    await expect(asFront.start()).rejects.toThrow(/7790/);
    const asInstance = new Fleet({ frontPort: 7788, instancePorts: [7789, 7790], deps });
    await expect(asInstance.start()).rejects.toThrow(/7790/);
    expect(launched).toHaveLength(0);
    expect(asFront.server).toBeNull();
    expect(asInstance.server).toBeNull();
  });
});

describe("fleet token", () => {
  it("accepts only the new token at the front door after the token file changes, and keeps forwarding with the token an instance became ready with", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "tok" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);

    rig.token = TOKEN_B; // the token file now holds a new token; the fake instances still expect the old one
    expect((await rig.post(toolCall("ae_status"), h, { token: TOKEN_A })).status).toBe(401);
    expect((await rig.post(toolCall("ae_status"), h, { token: TOKEN_B })).status).toBe(200);
    expect((await rig.request({ path: "/health" })).status).toBe(401);
    expect((await rig.request({ path: "/health", headers: { Authorization: "Bearer " + TOKEN_B } })).status).toBe(200);

    await sleep(150); // several health polls
    const r = await rig.post(toolCall("ae_status"), h, { token: TOKEN_B });
    expect(r.json.result.isError).toBeUndefined();
    expect(servedPort(r)).toBe(p1);
    for (const f of rig.fakes) {
      expect(f.rejected).toBe(0);
      expect(f.dead).toBe(false);
    }
    for (const p of rig.ports) expect(rig.inst(p).state).toBe("ready");
    const seen = rig.fakeOn(p1).callsNamed("ae_status").pop()!;
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN_A}`);
  });
});

describe("fleet assignment", () => {
  it("with no sessions, a new session prefers an instance that is not busy", async () => {
    const rig = await makeRig();
    const [p1, p2] = rig.ports;
    rig.fakeOn(p1).busy = true;
    await until(() => rig.inst(p1).busy === true, 2000, "the fleet to see p1 busy");
    const sid = await openLegacy(rig, "newbie");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p2);
  });

  it("with equal idle instances and no sessions, the lowest port wins", async () => {
    const rig = await makeRig({ count: 3 });
    const sid = await openLegacy(rig, "first");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(rig.ports[0]);
  });

  it("with sessions present, the fewest active sessions wins even over an idle instance", async () => {
    const rig = await makeRig();
    const [p1, p2] = rig.ports;
    rig.fakeOn(p1).busy = true;
    await until(() => rig.inst(p1).busy === true, 2000, "p1 busy");
    const s1 = await openLegacy(rig, "one"); // p2: idle
    expect(servedPort(await legacyCall(rig, s1, "ae_status"))).toBe(p2);
    const s2 = await openLegacy(rig, "two"); // p1 has no sessions, p2 has one
    expect(servedPort(await legacyCall(rig, s2, "ae_status"))).toBe(p1);
  });

  it("spreads sessions over instances by active count", async () => {
    const rig = await makeRig({ count: 3 });
    const got: number[] = [];
    for (const name of ["a", "b", "c", "d", "e", "f"]) {
      const sid = await openLegacy(rig, name);
      got.push(servedPort(await legacyCall(rig, sid, "ae_status")));
    }
    for (const p of rig.ports) expect(got.filter((x) => x === p)).toHaveLength(2);
  });

  // The old session used to run a tool on p1; one that ran a tool keeps its claim now (see "idle sessions keep their
  // claim" below), so it only sits on p1 here: that is the kind of session that still ages out.
  it("does not count a session idle past activeSessionMs (one that never ran a tool there)", async () => {
    const rig = await makeRig({ timing: { activeSessionMs: 80 } });
    const [p1, p2] = rig.ports;
    const s1 = await openLegacy(rig, "old");
    await legacyCall(rig, s1, "ae_fleet", { action: "use", port: p1 });
    await sleep(150);
    // p1's only session is idle now, so p1 (lowest port, count 0 each) is chosen again rather than p2.
    const s2 = await openLegacy(rig, "new");
    expect(servedPort(await legacyCall(rig, s2, "ae_status"))).toBe(p1);
    expect(p2).not.toBe(p1);
  });
});

// ---------- Review round: edge cases of the front door and ae_fleet restart ----------

describe("fleet review: a client that leaves while its call waits for an instance", () => {
  /** A session that ran a tool on p1, then p1 dies and restarts but stays "starting" (/health 503); the client sends a call and leaves. */
  async function abandonedCall(rig: Rig, h: Record<string, string>) {
    const [p1] = rig.ports;
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const old = rig.fakeOn(p1);
    rig.startUnhealthy = true;
    old.crash();
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "starting", 4000, "p1 starting again");
    const fresh = rig.fakeOn(p1);
    expect(fresh).not.toBe(old);
    const s = openStream(rig, toolCall("ae_status"), h);
    await sleep(200); // the call is now waiting in waitReady
    expect(rig.inst(p1).state).toBe("starting");
    s.req.destroy();
    await sleep(100);
    fresh.unhealthy = false;
    await until(() => rig.inst(p1).state === "ready", 4000, "p1 ready");
    await sleep(200);
    return fresh;
  }
  const timing = { startTimeoutMs: 20000, waitReadyMs: 5000, healthTimeoutMs: 1000 };

  it("sends nothing to the instance when it becomes ready after the client closed", async () => {
    const rig = await makeRig({ timing });
    const fresh = await abandonedCall(rig, { "X-Chroma-Client": "leaver" });
    expect(fresh.callsNamed("ae_status")).toHaveLength(0);
    expect(fresh.calls.filter((c) => c.msg && c.msg.method === "tools/call")).toHaveLength(0);
  });

  // handle() checks for a client that left BEFORE the "told once" notice: an abandoned call must not use up the
  // session's one message, so its next call is still told that its After Effects restarted.
  it("the notice an abandoned call would have got is still shown on the session's next call", async () => {
    const rig = await makeRig({ timing });
    const h = { "X-Chroma-Client": "leaver" };
    await abandonedCall(rig, h);
    const next = await rig.post(toolCall("ae_status"), h);
    expect(dataOf(next).error).toBe("after_effects_restarted");
  });
});

describe("fleet review: ae_fleet restart and busy", () => {
  it("refuses without force when /health says busy, with no call in flight through the fleet", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const sid = await openLegacy(rig, "solo");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p1);
    rig.fakeOn(p1).busy = true;
    await until(() => rig.inst(p1).busy === true, 3000, "busy seen on /health");
    expect(rig.inst(p1).inFlight).toBe(0);
    const gen0 = rig.inst(p1).generation;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("busy");
    expect(rig.inst(p1).generation).toBe(gen0);
    expect(rig.fakeOn(p1).child.killed).toBe(0);
    // Not busy any more: the same restart goes through.
    rig.fakeOn(p1).busy = false;
    await until(() => rig.inst(p1).busy === false, 3000, "busy cleared");
    const ok = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(ok.json.result.isError).toBeUndefined();
    expect(rig.inst(p1).generation).toBe(gen0 + 1);
  });

  it("force restarts a busy instance", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const sid = await openLegacy(rig, "solo");
    await legacyCall(rig, sid, "ae_status");
    rig.fakeOn(p1).busy = true;
    await until(() => rig.inst(p1).busy === true, 3000, "busy seen");
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart", force: true });
    expect(r.json.result.isError).toBeUndefined();
    expect(dataOf(r)).toMatchObject({ ok: true, port: p1 });
  });

  it("after a call in flight lost its instance and the next start failed too, the session is not told again", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "victim" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const fake = rig.fakeOn(p1);
    rig.failNext.set(p1, 1); // the start after the crash dies at once; the one after that comes up
    const pending = rig.post(toolCall("slow"), h);
    await fake.nextHeld("slow");
    fake.crash();
    const r = await pending;
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("after_effects_unreachable");
    expect(dataOf(r).message).toMatch(/stopped while this request was running/);

    await until(() => rig.inst(p1).generation === 3 && rig.inst(p1).state === "ready", 6000, "third start ready");
    expect(rig.envs.filter((e) => e.port === p1)).toHaveLength(3);
    const next = await rig.post(toolCall("ae_status"), h);
    expect(next.json.result.isError).toBeUndefined();
    expect(servedPort(next)).toBe(p1);
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
  });

  it("a restart whose old process never exits returns ok false and leaves manualRestart off", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const inst = rig.inst(p1);
    const real = rig.fakeOn(p1);
    // The instance's child is one whose kill() does nothing and which never emits exit.
    const stubborn = new FakeChild(4242, () => {});
    inst.child = stubborn;
    // The source waits 30 s for the old process; stub the wait so the test is quick.
    rig.fleet.waitFor = async () => false;
    const gen0 = inst.generation;
    const r = await rig.fleet.restartInstance(inst);
    expect(r.ok).toBe(false);
    expect(stubborn.killed).toBe(1);
    expect(inst.manualRestart).toBe(false);
    expect(inst.generation).toBe(gen0);

    // A later real crash is a crash: failures count, and it restarts after a backoff, not as a manual restart.
    real.shutdown(); // its own exit is for a child the fleet no longer holds, and is ignored
    const restartsBefore = inst.restarts;
    rig.fleet.onExit(inst, stubborn, { code: 1, signal: null }); // what its "exit" listener would do
    expect(inst.failures).toBe(1);
    expect(inst.state).toBe("restarting");
    expect(inst.restarts).toBe(restartsBefore + 1);
    await until(() => inst.generation === gen0 + 1 && inst.state === "ready", 4000, "restarted after the crash");
  });

  it("ae_fleet restart reports restart_failed when the old process never exits", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const inst = rig.inst(p1);
    const real = rig.fakeOn(p1);
    const sid = await openLegacy(rig, "solo");
    await legacyCall(rig, sid, "ae_status");
    const stubborn = new FakeChild(4243, () => {});
    inst.child = stubborn;
    rig.fleet.waitFor = async () => false;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("restart_failed");
    expect(inst.manualRestart).toBe(false);
    // Put the real child back so the rig can stop cleanly.
    inst.child = real.child;
  });

  it("the restarting session carries on without a notice; a session that ran a tool there is told once; one that only sat there is not counted or told", async () => {
    const rig = await makeRig({ count: 2 });
    const [p1] = rig.ports;
    const a = await openLegacy(rig, "asker");
    expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(p1);
    const mk = async (name: string, runTool: boolean) => {
      const sid = await openLegacy(rig, name);
      await legacyCall(rig, sid, "ae_fleet", { action: "use", port: p1 });
      if (runTool) expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p1);
      return sid;
    };
    const ran = await mk("ran-a-tool", true);
    const sat = await mk("only-sat-there", false);

    const r = await legacyCall(rig, a, "ae_fleet", { action: "restart", force: true });
    expect(r.json.result.isError).toBeUndefined();
    const d = dataOf(r);
    expect(d.ok).toBe(true);
    expect(d.message).toContain("1 other session(s) that ran tools there will be told once");

    // The asker carries on at once.
    const own = await legacyCall(rig, a, "ae_status");
    expect(own.json.result.isError).toBeUndefined();
    expect(servedPort(own)).toBe(p1);
    // The one that ran a tool is told once.
    const told = await legacyCall(rig, ran, "ae_status");
    expect(dataOf(told).error).toBe("after_effects_restarted");
    expect(servedPort(await legacyCall(rig, ran, "ae_status"))).toBe(p1);
    // The one that never ran a tool there has nothing to lose.
    expect(servedPort(await legacyCall(rig, sat, "ae_status"))).toBe(p1);
  });

  it("the reply does not mention other sessions when the only other one never ran a tool there", async () => {
    const rig = await makeRig({ count: 2 });
    const [p1] = rig.ports;
    const a = await openLegacy(rig, "asker");
    await legacyCall(rig, a, "ae_status");
    const b = await openLegacy(rig, "only-sat-there");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    const r = await legacyCall(rig, a, "ae_fleet", { action: "restart", force: true });
    const d = dataOf(r);
    expect(d.ok).toBe(true);
    expect(d.message).not.toMatch(/other session/);
    expect(d.message).not.toMatch(/told once/);
  });
});

describe("fleet review: the front door", () => {
  it("answers a JSON-RPC notification that calls ae_fleet with 202 and an empty body, and does nothing", async () => {
    const rig = await makeRig();
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "notifier" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const gen0 = rig.inst(p1).generation;
    const callsBefore = rig.fakes.reduce((n, f) => n + f.calls.length, 0);
    for (const args of [{ action: "restart", port: p1, force: true }, { action: "use", port: rig.ports[1] }]) {
      const r = await rig.post({ jsonrpc: "2.0", method: "tools/call", params: { name: "ae_fleet", arguments: args } }, h);
      expect(r.status).toBe(202);
      expect(r.text).toBe("");
    }
    await sleep(100);
    expect(rig.inst(p1).generation).toBe(gen0);
    expect(rig.fakeOn(p1).child.killed).toBe(0);
    expect(rig.fakes.reduce((n, f) => n + f.calls.length, 0)).toBe(callsBefore);
    // The session was not moved by the ignored "use".
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
  });

  /** POSTs `sent` bytes of a body declared as `declared` bytes; with `end` the request is finished. */
  async function postBig(rig: Rig, sent: number, declared: number, end: boolean) {
    const req = http.request({
      host: "127.0.0.1",
      port: rig.frontPort,
      method: "POST",
      path: "/mcp",
      agent: false,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + rig.clientToken, "Content-Length": declared, "X-Chroma-Client": "big" },
    });
    let err: string | null = null;
    req.on("error", (e) => (err = e.message));
    const got = new Promise<http.IncomingMessage | null>((resolve) => {
      req.on("response", resolve);
      req.on("error", () => resolve(null));
    });
    req.write(Buffer.alloc(sent, 0x20));
    if (end) req.end();
    const res = await Promise.race([got, sleep(5000).then(() => "timeout" as const)]);
    return { req, res, error: () => err };
  }

  // After the 413 the fleet reads and drops the rest of the body and cuts the connection only after a 10 s grace:
  // closing a socket with unread data makes Windows send RST, which would throw away the 413 before the client read it.
  it("a client still sending a body over 10 MB can read the 413", async () => {
    const rig = await makeRig();
    const { req, res } = await postBig(rig, 11 * 1024 * 1024, 20 * 1024 * 1024, false);
    expect(res).not.toBeNull();
    expect(res).not.toBe("timeout");
    expect((res as http.IncomingMessage).statusCode).toBe(413);
    req.destroy();
  });

  it("answers a complete body just over 10 MB with 413 Request body too large", async () => {
    const rig = await makeRig();
    const size = 10 * 1024 * 1024 + 1024;
    const { res, error } = await postBig(rig, size, size, true);
    if (!res || res === "timeout") throw new Error("no response: " + error());
    expect(res.statusCode).toBe(413);
    res.resume();
  });

  it("closes the connection promptly on a body over 10 MB, before the client has finished sending, and keeps serving", async () => {
    const rig = await makeRig();
    const t0 = Date.now();
    const { req, res, error } = await postBig(rig, 11 * 1024 * 1024, 20 * 1024 * 1024, false);
    // Either the 413 or a reset: never a wait for the rest of the body.
    expect(res).not.toBe("timeout");
    if (res && res !== "timeout") {
      expect(res.statusCode).toBe(413);
      expect(String(res.headers.connection).toLowerCase()).toBe("close");
    } else {
      expect(error()).toMatch(/ECONNRESET|socket hang up|EPIPE/);
    }
    expect(Date.now() - t0).toBeLessThan(4000);
    req.destroy();
    expect((await rig.request({ path: "/health" })).status).toBe(200);
  });

  it("forgets a session idle past forgetSessionMs when a new session is created, and keeps a recent one", async () => {
    const clock = { offset: 0 };
    const rig = await makeRig({ now: () => Date.now() + clock.offset, timing: { forgetSessionMs: 1000 } });
    const stale = await openLegacy(rig, "stale");
    await legacyCall(rig, stale, "ae_status");
    const kept = await openLegacy(rig, "kept");
    await legacyCall(rig, kept, "ae_status");
    clock.offset += 5000;
    expect(servedPort(await legacyCall(rig, kept, "ae_status"))).toBeGreaterThan(0); // refreshes lastSeen
    // Nothing is forgotten until a session is created.
    expect((await legacyCall(rig, stale, "ae_status")).status).toBe(200);
    clock.offset += 5000;
    expect((await legacyCall(rig, kept, "ae_status")).status).toBe(200);
    clock.offset += 500;
    await openLegacy(rig, "newcomer");
    const gone = await legacyCall(rig, stale, "ae_status");
    expect(gone.status).toBe(404);
    expect(gone.json.error.code).toBe(-32001);
    expect((await legacyCall(rig, kept, "ae_status")).status).toBe(200);
  });

  it("sets the server limits: headersTimeout 60000, requestTimeout 0, timeout 0, maxConnections 256", async () => {
    const rig = await makeRig();
    const srv = rig.fleet.server as http.Server;
    expect(srv.headersTimeout).toBe(60000);
    expect(srv.requestTimeout).toBe(0);
    expect(srv.timeout).toBe(0);
    expect(srv.maxConnections).toBe(256);
  });
});

// ---------- Fleet review: idle sessions keep their claim (activeSessionMs) ----------

describe("fleet review: idle sessions keep their claim", () => {
  it("a session that ran a tool on the instance still blocks a restart long after activeSessionMs", async () => {
    const rig = await makeRig({ timing: { activeSessionMs: 80 } });
    const [p1] = rig.ports;
    const a = await openLegacy(rig, "client-a");
    expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(p1);
    const b = await openLegacy(rig, "client-b");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    await sleep(200);
    const gen0 = rig.inst(p1).generation;
    const r = await legacyCall(rig, b, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("in_use");
    expect(rig.inst(p1).generation).toBe(gen0);
    // It still counts in the list: a (idle, ran a tool) and b (moved there just now).
    const list = dataOf(await legacyCall(rig, b, "ae_fleet", { action: "list" }));
    expect(list.instances.find((i: any) => i.port === p1).sessions).toBe(2);
  });

  it("a new session goes to the instance whose idle session ran a tool, not past it", async () => {
    const rig = await makeRig({ timing: { activeSessionMs: 80 } });
    const [p1, p2] = rig.ports;
    const a = await openLegacy(rig, "client-a");
    expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(p1);
    await sleep(200);
    // p1 holds a's project, so the next session is not put beside it while p2 is empty.
    const b = await openLegacy(rig, "client-b");
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p2);
  });

  it("a session that only sat on the instance still ages out after activeSessionMs when choosing", async () => {
    const rig = await makeRig({ timing: { activeSessionMs: 80 } });
    const [p1, p2] = rig.ports;
    const a = await openLegacy(rig, "client-a");
    await legacyCall(rig, a, "ae_fleet", { action: "use", port: p2 });
    await sleep(200);
    const b = await openLegacy(rig, "client-b");
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p1);
    const c = await openLegacy(rig, "client-c");
    expect(servedPort(await legacyCall(rig, c, "ae_status"))).toBe(p2);
  });

  it("the claim ends with the After Effects it was made on: after a restart the idle session no longer blocks", async () => {
    const rig = await makeRig({ timing: { activeSessionMs: 80 } });
    const [p1] = rig.ports;
    const a = await openLegacy(rig, "client-a");
    await legacyCall(rig, a, "ae_status");
    const gen0 = rig.inst(p1).generation;
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === gen0 + 1 && rig.inst(p1).state === "ready", 4000, "restarted");
    await sleep(200);
    const b = await openLegacy(rig, "client-b");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    const r = await legacyCall(rig, b, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBeUndefined();
  });

  it("an idle session is dropped once it is past forgetSessionMs even though it ran a tool", async () => {
    const clock = { offset: 0 };
    const rig = await makeRig({ now: () => Date.now() + clock.offset, timing: { activeSessionMs: 1000, forgetSessionMs: 100000 } });
    const [p1] = rig.ports;
    const a = await openLegacy(rig, "client-a");
    await legacyCall(rig, a, "ae_status");
    const b = await openLegacy(rig, "client-b");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    clock.offset += 50000;
    expect((await legacyCall(rig, b, "ae_fleet", { action: "restart" })).json.result.isError).toBe(true);
    clock.offset += 80000;
    const ok = await legacyCall(rig, b, "ae_fleet", { action: "restart" });
    expect(ok.json.result.isError).toBeUndefined();
  });
});

// ---------- Fleet review: an answer from the previous After Effects' service is not the new one ----------

describe("fleet review: the old service answering /health after a crash", () => {
  const timing = { startTimeoutMs: 20000, waitReadyMs: 5000, healthTimeoutMs: 1000 };

  it("stays starting while /health carries the previous start's service pid, forwards nothing, and is ready once the pid changes", async () => {
    const rig = await makeRig({ count: 1, timing });
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "victim" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const oldPid = rig.fakeOn(p1).pid;
    expect(rig.inst(p1).servicePid).toBe(oldPid);
    // The next After Effects starts, but its port is still answered by the old CEP engine's service.
    rig.onNewFake = (f) => (f.healthInstance = { pid: oldPid });
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2, 4000, "second start");
    const fresh = rig.fakeOn(p1);
    await until(() => fresh.healthHits >= 4, 3000, "several /health asks");
    expect(rig.inst(p1).state).toBe("starting");
    // A call waits (nothing is sent to it) ...
    const pending = rig.post(toolCall("ae_status"), h);
    await sleep(150);
    expect(fresh.callsNamed("ae_status")).toHaveLength(0);
    expect(rig.logs.some((l) => /before this start/.test(l))).toBe(true);
    // ... until the new service answers with its own pid.
    fresh.healthInstance = { pid: oldPid + 500 };
    await until(() => rig.inst(p1).state === "ready", 4000, "ready");
    expect(rig.inst(p1).servicePid).toBe(oldPid + 500);
    const r = await pending;
    expect(dataOf(r).error).toBe("after_effects_restarted"); // the notice, as for any restarted instance
    expect(fresh.callsNamed("ae_status")).toHaveLength(0);
  });

  it("an answer whose service started before this start was launched is the previous one's, with no pid to compare", async () => {
    const rig = await makeRig({ count: 1, timing });
    const [p1] = rig.ports;
    // The first start never got to record a service pid: its service answered ok only after the start was over.
    rig.inst(p1).prevServicePid = null;
    rig.onNewFake = (f) => (f.healthInstance = { pid: 31337, started_at: new Date(Date.now() - 60000).toISOString() });
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2, 4000, "second start");
    const fresh = rig.fakeOn(p1);
    await until(() => fresh.healthHits >= 4, 3000, "several /health asks");
    expect(rig.inst(p1).state).toBe("starting");
    fresh.healthInstance = { pid: 31338, started_at: new Date(Date.now() + 1000).toISOString() };
    await until(() => rig.inst(p1).state === "ready", 4000, "ready");
  });

  it("a first start with a service that reports nothing about itself is accepted as before", async () => {
    const rig = await makeRig({ count: 1, timing });
    const [p1] = rig.ports;
    expect(rig.inst(p1).state).toBe("ready");
    rig.onNewFake = (f) => (f.healthInstance = {});
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "ready", 4000, "ready again");
  });
});

// ---------- Fleet review: a restart must not end a render or lose unsaved work ----------

function newStatusPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-status-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "fleet.json");
}

describe("fleet review: ae_fleet restart looks before it kills", () => {
  /** Health is asked rarely, so the fleet's cached flags are stale and only a fresh look can see the state. */
  const SLOW_POLL = { healthEveryMs: 60000 };

  async function soloOn(rig: Rig, name = "solo") {
    const [p1] = rig.ports;
    const sid = await openLegacy(rig, name);
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p1);
    return { sid, p1 };
  }
  /** Calls the fleet made itself to ask about the project. */
  const fleetAsks = (f: FakeAe) => f.callsNamed("ae_status").filter((c) => c.headers["x-chroma-client"] === "chroma-ae-fleet");

  it("refuses with rendering when /health reports a render lock, even though the cached state is 5 s old", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    expect(rig.inst(p1).rendering).toBe(false);
    rig.fakeOn(p1).healthExtra = { renderLock: { job_id: "job-7", state: "rendering" } };
    const gen0 = rig.inst(p1).generation;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBe(true);
    const d = dataOf(r);
    expect(d.error).toBe("rendering");
    expect(d.message).toMatch(/render is running/);
    expect(d.message).toMatch(/force/);
    expect(d.message).toMatch(/output/);
    expect(rig.inst(p1).generation).toBe(gen0);
    expect(rig.fakeOn(p1).child.killed).toBe(0);
    // Not asked about the project while a render runs.
    expect(fleetAsks(rig.fakeOn(p1))).toHaveLength(0);
  });

  it("force restarts through a render lock", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    rig.fakeOn(p1).healthExtra = { renderLock: { job_id: "job-7", state: "rendering" } };
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart", force: true });
    expect(r.json.result.isError).toBeUndefined();
    expect(dataOf(r)).toMatchObject({ ok: true, port: p1 });
  });

  it("takes a fresh /health: a busy instance is refused although the cached flag says idle", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    expect(rig.inst(p1).busy).toBe(false);
    rig.fakeOn(p1).busy = true;
    const gen0 = rig.inst(p1).generation;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(dataOf(r).error).toBe("busy");
    expect(rig.inst(p1).generation).toBe(gen0);
  });

  it("an instance that does not answer /health just now is the busy case", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    rig.fakeOn(p1).unhealthy = true;
    const gen0 = rig.inst(p1).generation;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(dataOf(r).error).toBe("busy");
    expect(dataOf(r).message).toMatch(/did not answer/);
    expect(rig.inst(p1).generation).toBe(gen0);
    const forced = await legacyCall(rig, sid, "ae_fleet", { action: "restart", force: true });
    expect(forced.json.result.isError).toBeUndefined();
  });

  it("ae_fleet list and fleet.json show rendering per instance", async () => {
    const statusPath = newStatusPath();
    const rig = await makeRig({ statusPath });
    const [p1, p2] = rig.ports;
    const sid = await openLegacy(rig, "me");
    await legacyCall(rig, sid, "ae_status");
    rig.fakeOn(p1).healthExtra = { renderLock: { job_id: "job-9", state: "rendering" } };
    await until(() => rig.inst(p1).rendering === true, 3000, "render seen");
    const list = dataOf(await legacyCall(rig, sid, "ae_fleet", { action: "list" }));
    expect(list.instances.find((i: any) => i.port === p1).rendering).toBe(true);
    expect(list.instances.find((i: any) => i.port === p2).rendering).toBe(false);
    await until(() => JSON.parse(fs.readFileSync(statusPath, "utf8")).instances.find((i: any) => i.port === p1).rendering === true, 3000, "fleet.json rendering");
    expect(JSON.parse(fs.readFileSync(statusPath, "utf8")).instances.find((i: any) => i.port === p2).rendering).toBe(false);
    rig.fakeOn(p1).healthExtra = {};
    await until(() => rig.inst(p1).rendering === false, 3000, "render over");
  });

  it("refuses with unsaved_changes, naming the project, and asks through the instance's own /mcp with the fleet's token", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    const fake = rig.fakeOn(p1);
    fake.statusReply = { ae_answered: true, project_path: "C:/jobs/spot.aep", dirty: true };
    const gen0 = rig.inst(p1).generation;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBe(true);
    const d = dataOf(r);
    expect(d.error).toBe("unsaved_changes");
    expect(d.message).toContain("C:/jobs/spot.aep");
    expect(d.message).toMatch(/force/);
    expect(rig.inst(p1).generation).toBe(gen0);
    expect(fake.child.killed).toBe(0);
    expect(fleetAsks(fake)).toHaveLength(1);
    expect(fake.rejected).toBe(0); // the instance accepted the fleet's token and Host
  });

  it("refuses when the instance cannot say (no answer in time, busy, or no flag), and force skips the question", async () => {
    const rig = await makeRig({ timing: { ...SLOW_POLL, statusAskMs: 200 } });
    const { sid, p1 } = await soloOn(rig);
    const fake = rig.fakeOn(p1);
    fake.statusReply = "hang";
    const gen0 = rig.inst(p1).generation;
    let r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(dataOf(r).error).toBe("unsaved_changes");
    expect(dataOf(r).message).toMatch(/could not tell/i);
    expect(rig.inst(p1).generation).toBe(gen0);
    (await fake.nextHeld("status")).release();

    fake.statusReply = { ae_answered: false, busy: { message: "a popup" } };
    r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(dataOf(r).error).toBe("unsaved_changes");
    expect(dataOf(r).message).toMatch(/could not tell/i);

    fake.statusReply = { ae_answered: true, project_path: "C:/x.aep" }; // no dirty flag
    r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(dataOf(r).error).toBe("unsaved_changes");
    expect(dataOf(r).message).toMatch(/could not tell/i);

    const before = fleetAsks(fake).length;
    r = await legacyCall(rig, sid, "ae_fleet", { action: "restart", force: true });
    expect(r.json.result.isError).toBeUndefined();
    expect(fleetAsks(fake)).toHaveLength(before); // force asks nothing
  });

  it("a saved project restarts without force", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    rig.fakeOn(p1).statusReply = { ae_answered: true, project_path: "C:/jobs/spot.aep", dirty: false };
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBeUndefined();
  });

  it("POST /fleet/stop lists unsaved and unknown instances and stops nothing, unless force is sent", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1, p2] = rig.ports;
    rig.fakeOn(p1).statusReply = { ae_answered: true, project_path: "C:/jobs/spot.aep", dirty: true };
    rig.fakeOn(p2).statusReply = { ae_answered: false };
    const refused = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: {} });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ ok: false, stopping: false, error: { kind: "unsaved_changes" } });
    expect(refused.json.instances.map((i: any) => [i.port, i.state])).toEqual([[p1, "unsaved"], [p2, "unknown"]]);
    expect(refused.json.error.message).toContain("C:/jobs/spot.aep");
    expect(rig.fleet.stopping).toBe(false);
    expect(rig.fakes.every((f) => f.child.killed === 0)).toBe(true);

    const stopped = new Promise<void>((resolve) => (rig.fleet.onStopRequest = () => resolve()));
    const forced = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: { force: true } });
    expect(forced.status).toBe(200);
    expect(forced.json).toMatchObject({ ok: true, stopping: true });
    await stopped;
  });

  it("POST /fleet/stop with every project saved stops at once", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const stopped = new Promise<void>((resolve) => (rig.fleet.onStopRequest = () => resolve()));
    const r = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: {} });
    expect(r.status).toBe(200);
    await stopped;
  });

  it("stopRemote (what --stop uses) reports the refused instances, and sends force when asked", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1] = rig.ports;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fleet-stop-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "token"), TOKEN_A);
    rig.fakeOn(p1).statusReply = { ae_answered: true, project_path: "C:/jobs/spot.aep", dirty: true };
    const refused = await fleetMod.stopRemote(rig.frontPort, path.join(dir, "fleet.json"), false);
    expect(refused.error).toMatch(/Nothing was stopped/);
    expect(refused.refused.map((i: any) => i.port)).toEqual([p1]);
    expect(rig.fleet.stopping).toBe(false);
    const stopped = new Promise<void>((resolve) => (rig.fleet.onStopRequest = () => resolve()));
    const ok = await fleetMod.stopRemote(rig.frontPort, path.join(dir, "fleet.json"), true);
    expect(ok.error).toBeNull();
    await stopped;
  });
});

// Found live on PRISM (2026-12-12): an ae_aerender_start job holds no render gate and no evalScript, so /health said
// renderLock null and busy false, and ae_fleet restart without force ended the aerender and its engine mid-render.
describe("fleet: a background aerender job counts as a render", () => {
  const SLOW_POLL = { healthEveryMs: 60000 };
  const AERENDER = { backgroundRenders: [{ job_id: "job_1", launched_by: "ae_aerender_start", phase: "spawned" }] };
  const fleetAsks = (f: FakeAe) => f.callsNamed("ae_status").filter((c) => c.headers["x-chroma-client"] === "chroma-ae-fleet");

  async function soloOn(rig: Rig) {
    const [p1] = rig.ports;
    const sid = await openLegacy(rig, "solo");
    expect(servedPort(await legacyCall(rig, sid, "ae_status"))).toBe(p1);
    return { sid, p1 };
  }

  it("ae_fleet restart refuses with rendering while /health lists an aerender job, and force still restarts", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    rig.fakeOn(p1).healthExtra = AERENDER;
    const gen0 = rig.inst(p1).generation;
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("rendering");
    expect(dataOf(r).message).toMatch(/ae_aerender_status/);
    expect(rig.inst(p1).generation).toBe(gen0);
    expect(rig.fakeOn(p1).child.killed).toBe(0);
    expect(fleetAsks(rig.fakeOn(p1))).toHaveLength(0);
    const forced = await legacyCall(rig, sid, "ae_fleet", { action: "restart", force: true });
    expect(forced.json.result.isError).toBeUndefined();
    expect(dataOf(forced)).toMatchObject({ ok: true, port: p1 });
  });

  it("an empty backgroundRenders list is not a render", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const { sid, p1 } = await soloOn(rig);
    rig.fakeOn(p1).healthExtra = { backgroundRenders: [] };
    rig.fakeOn(p1).statusReply = { ae_answered: true, project_path: "C:/jobs/spot.aep", dirty: false };
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r.json.result.isError).toBeUndefined();
    expect(dataOf(r)).toMatchObject({ ok: true, port: p1 });
  });

  it("ae_fleet list and fleet.json show rendering for an aerender job", async () => {
    const statusPath = newStatusPath();
    const rig = await makeRig({ timing: SLOW_POLL, statusPath });
    const [p1, p2] = rig.ports;
    const sid = await openLegacy(rig, "me");
    await legacyCall(rig, sid, "ae_status");
    rig.fakeOn(p1).healthExtra = AERENDER;
    const d = dataOf(await legacyCall(rig, sid, "ae_fleet", { action: "list" }));
    expect(d.instances.find((i: any) => i.port === p1).rendering).toBe(true);
    expect(d.instances.find((i: any) => i.port === p1).busy).toBe(false);
    expect(d.instances.find((i: any) => i.port === p2).rendering).toBe(false);
    await until(() => JSON.parse(fs.readFileSync(statusPath, "utf8")).instances.find((i: any) => i.port === p1).rendering === true, 3000, "fleet.json rendering");
  });

  it("POST /fleet/stop refuses with rendering, naming the instance, and stops nothing unless force is sent", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1, p2] = rig.ports;
    rig.fakeOn(p1).healthExtra = AERENDER;
    rig.fakeOn(p1).statusReply = { ae_answered: true, project_path: "C:/jobs/spot.aep", dirty: false };
    rig.fakeOn(p2).statusReply = { ae_answered: true, project_path: "C:/jobs/other.aep", dirty: false };
    const refused = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: {} });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ ok: false, stopping: false, error: { kind: "rendering" } });
    expect(refused.json.instances.map((i: any) => [i.port, i.state])).toEqual([[p1, "rendering"]]);
    expect(refused.json.error.message).toContain(`port ${p1} (a render is running)`);
    expect(refused.json.error.message).toMatch(/Let the render finish/);
    expect(rig.fleet.stopping).toBe(false);
    expect(rig.fakes.every((f) => f.child.killed === 0)).toBe(true);
    // The rendering instance is not asked about its project; the other one is.
    expect(fleetAsks(rig.fakeOn(p1))).toHaveLength(0);
    expect(fleetAsks(rig.fakeOn(p2))).toHaveLength(1);

    const stopped = new Promise<void>((resolve) => (rig.fleet.onStopRequest = () => resolve()));
    const forced = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: { force: true } });
    expect(forced.status).toBe(200);
    await stopped;
  });

  it("a render and unsaved work together: kind rendering, both listed, advice for both", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1, p2] = rig.ports;
    rig.fakeOn(p1).healthExtra = AERENDER;
    rig.fakeOn(p2).statusReply = { ae_answered: true, project_path: "C:/jobs/other.aep", dirty: true };
    const refused = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: {} });
    expect(refused.json.error.kind).toBe("rendering");
    expect(refused.json.instances.map((i: any) => [i.port, i.state])).toEqual([[p1, "rendering"], [p2, "unsaved"]]);
    expect(refused.json.error.message).toMatch(/Let the render finish and save the work/);
  });

  it("stopRemote (what --stop uses) reports a refusal for a render", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1] = rig.ports;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fleet-stop-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "token"), TOKEN_A);
    rig.fakeOn(p1).healthExtra = AERENDER;
    const refused = await fleetMod.stopRemote(rig.frontPort, path.join(dir, "fleet.json"), false);
    expect(refused.error).toMatch(/a render is running/);
    expect(refused.refused.map((i: any) => [i.port, i.state])).toEqual([[p1, "rendering"]]);
    expect(rig.fleet.stopping).toBe(false);
  });

  it("Ctrl+C names a rendering instance and waits for a second press", async () => {
    const said: string[] = [];
    const stops: string[] = [];
    const t = { now: 1000 };
    const fleet = { unsavedReport: async () => [{ port: 7801, state: "rendering", project: null, why: "" }] };
    const h = fleetMod.makeInterruptHandler({ fleet, say: (l: string) => said.push(l), now: () => t.now, shutdown: (w: string) => stops.push(w), confirmMs: 10000 });
    await h();
    expect(stops).toEqual([]);
    expect(said[0]).toContain("port 7801 (a render is running)");
    t.now += 2000;
    await h();
    expect(stops).toEqual(["SIGINT"]);
  });
});

describe("fleet review: Ctrl+C asks about unsaved work", () => {
  const { makeInterruptHandler } = fleetMod;
  function setup(reports: any[][]) {
    const t = { now: 1000 };
    const said: string[] = [];
    const stops: string[] = [];
    let asks = 0;
    const fleet = { unsavedReport: async () => reports[Math.min(asks++, reports.length - 1)] };
    const h = makeInterruptHandler({ fleet, say: (l: string) => said.push(l), now: () => t.now, shutdown: (w: string) => stops.push(w), confirmMs: 10000 });
    return { t, said, stops, h, asks: () => asks };
  }
  const unsaved = [{ port: 7801, state: "unsaved", project: "C:/jobs/spot.aep", why: "" }, { port: 7802, state: "unknown", project: null, why: "it did not answer in time" }];

  it("stops at once when nothing is unsaved", async () => {
    const s = setup([[]]);
    await s.h();
    expect(s.stops).toEqual(["SIGINT"]);
    expect(s.said).toEqual([]);
  });

  it("with unsaved or unknown instances it says which, does not stop, and a second Ctrl+C within 10 s stops", async () => {
    const s = setup([unsaved]);
    await s.h();
    expect(s.stops).toEqual([]);
    expect(s.said).toHaveLength(1);
    expect(s.said[0]).toContain("port 7801");
    expect(s.said[0]).toContain("C:/jobs/spot.aep");
    expect(s.said[0]).toContain("port 7802");
    expect(s.said[0]).toMatch(/could not tell/);
    expect(s.said[0]).toMatch(/Ctrl\+C again within 10 s/);
    s.t.now += 9000;
    await s.h();
    expect(s.stops).toEqual(["SIGINT"]);
    expect(s.asks()).toBe(1);
  });

  it("a second Ctrl+C after 10 s asks again instead of stopping", async () => {
    const s = setup([unsaved]);
    await s.h();
    s.t.now += 11000;
    await s.h();
    expect(s.stops).toEqual([]);
    expect(s.said).toHaveLength(2);
    expect(s.asks()).toBe(2);
  });

  it("a Ctrl+C pressed while it is still asking counts as the second one", async () => {
    const s = setup([unsaved]);
    const first = s.h();
    await s.h(); // pressed again before the answer is in
    await first;
    expect(s.stops).toEqual(["SIGINT"]);
  });
});

// ---------- Fleet review: sessions that may be several chats ----------

describe("fleet review: shared sessions", () => {
  const SLOW_POLL = { healthEveryMs: 60000 };

  it("a session named only by the client label is shared: restart of its own instance needs force (shared_session)", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "some-client" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const gen0 = rig.inst(p1).generation;
    const r = await rig.post(toolCall("ae_fleet", { action: "restart" }), h);
    expect(r.json.result.isError).toBe(true);
    expect(dataOf(r).error).toBe("shared_session");
    expect(dataOf(r).message).toMatch(/other chats of the same client may be using this After Effects/);
    expect(rig.inst(p1).generation).toBe(gen0);
    const forced = await rig.post(toolCall("ae_fleet", { action: "restart", force: true }), h);
    expect(forced.json.result.isError).toBeUndefined();
    expect(dataOf(forced)).toMatchObject({ ok: true, port: p1 });
  });

  it("ae_fleet list shows shared: true for such a session and nothing for the others", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1] = rig.ports;
    const h = { "X-Chroma-Client": "some-client" };
    await rig.post(toolCall("ae_status"), h);
    const list = dataOf(await rig.post(toolCall("ae_fleet", { action: "list" }), h));
    expect(list.shared).toBe(true);
    expect(list.instances.find((i: any) => i.port === p1).shared).toBe(true);
    expect(list.instances.filter((i: any) => i.shared)).toHaveLength(1);
    const sid = await openLegacy(rig, "legacy-one");
    await legacyCall(rig, sid, "ae_status");
    const own = dataOf(await legacyCall(rig, sid, "ae_fleet", { action: "list" }));
    expect(own.shared).toBeUndefined();
    expect(own.instances.some((i: any) => i.shared)).toBe(false);
  });

  it("the unnamed client (no label, no session header) is shared too", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    await rig.post(toolCall("ae_status"));
    const r = await rig.post(toolCall("ae_fleet", { action: "restart" }));
    expect(dataOf(r).error).toBe("shared_session");
  });

  it("a modern client named by _meta clientInfo alone is shared", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    await rig.post(modernCall("ae_status", {}, "meta-client"), modernHeaders("tools/call", "ae_status"));
    const r = await rig.post(modernCall("ae_fleet", { action: "restart" }, "meta-client"), modernHeaders("tools/call", "ae_fleet"));
    expect(dataOf(r).error).toBe("shared_session");
  });

  it("a session with its own X-Chroma-Session, or a legacy Mcp-Session-Id, is not shared and restarts without force", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const mine = { "X-Chroma-Client": "some-client", "X-Chroma-Session": "chat-1" };
    await rig.post(toolCall("ae_status"), mine);
    const r = await rig.post(toolCall("ae_fleet", { action: "restart" }), mine);
    expect(r.json.result.isError).toBeUndefined();
    const sid = await openLegacy(rig, "legacy-two");
    await legacyCall(rig, sid, "ae_status");
    const r2 = await legacyCall(rig, sid, "ae_fleet", { action: "restart" });
    expect(r2.json.result.isError).toBeUndefined();
  });

  it("a legacy session that the client reaches by its label alone (no Mcp-Session-Id sent back) is shared", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    await rig.post(initMsg("relay-like"));
    const h = { "X-Chroma-Client": "relay-like" };
    await rig.post(toolCall("ae_status"), h);
    const r = await rig.post(toolCall("ae_fleet", { action: "restart" }), h);
    expect(dataOf(r).error).toBe("shared_session");
  });

  it("a shared session may restart an instance it is not on only for the usual reasons (no shared_session there)", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1, p2] = rig.ports;
    const h = { "X-Chroma-Client": "some-client" };
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    const r = await rig.post(toolCall("ae_fleet", { action: "restart", port: p2 }), h);
    expect(r.json.result.isError).toBeUndefined();
  });
});

// ---------- Fleet review: batches, and the schema asked through ae_invoke_tool ----------

describe("fleet review: batches after a restart", () => {
  const timing = { healthEveryMs: 60000 };
  /** A session that ran a tool on p1, whose After Effects then crashed and came back. */
  async function restarted(rig: Rig, h: Record<string, string>) {
    const [p1] = rig.ports;
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(p1);
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "ready", 4000, "restarted");
    return rig.fakeOn(p1);
  }

  it("gives every tools/call in a batch the restarted error, forwards nothing, and shows it once", async () => {
    const rig = await makeRig({ timing });
    const h = { "X-Chroma-Client": "batcher", "X-Chroma-Session": "batch-1" };
    const fresh = await restarted(rig, h);
    const batch = [
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "ae_status", arguments: {} } },
      { jsonrpc: "2.0", id: 12, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "ae_get_comp", arguments: {} } },
    ];
    const told = await rig.post(batch, h);
    expect(told.status).toBe(200);
    expect(Array.isArray(told.json)).toBe(true);
    expect(told.json.map((r: any) => r.id)).toEqual([11, 12, 13]);
    for (const id of [11, 13]) {
      const r = told.json.find((x: any) => x.id === id);
      expect(r.result.isError).toBe(true);
      const d = JSON.parse(r.result.content[0].text);
      expect(d.error).toBe("after_effects_restarted");
      expect(d.message).toMatch(/Nothing in this batch ran/);
    }
    expect(told.json.find((r: any) => r.id === 12).error.code).toBe(-32603);
    // Nothing from the batch reached After Effects.
    expect(fresh.calls).toHaveLength(0);

    // The notice is consumed: the same batch now goes through, and so do single calls.
    const again = await rig.post(batch, h);
    expect(again.json.map((r: any) => r.id).sort()).toEqual([11, 12, 13]);
    expect(fresh.calls).toHaveLength(1);
    expect(servedPort(await rig.post(toolCall("ae_status"), h))).toBe(rig.ports[0]);
  });

  it("a batch uses up the notice a single call would have got, and a single call uses up a batch's", async () => {
    const rig = await makeRig({ timing });
    const h = { "X-Chroma-Client": "batcher", "X-Chroma-Session": "batch-2" };
    await restarted(rig, h);
    const told = await rig.post([toolCall("ae_status")], h);
    expect(JSON.parse(told.json[0].result.content[0].text).error).toBe("after_effects_restarted");
    const single = await rig.post(toolCall("ae_status"), h);
    expect(single.json.result.isError).toBeUndefined();
  });

  it("a batch without a tools/call is forwarded and does not use the notice", async () => {
    const rig = await makeRig({ timing });
    const h = { "X-Chroma-Client": "batcher", "X-Chroma-Session": "batch-3" };
    const fresh = await restarted(rig, h);
    const r = await rig.post([{ jsonrpc: "2.0", id: 5, method: "tools/list" }, { jsonrpc: "2.0", id: 6, method: "ping" }], h);
    expect(r.status).toBe(200);
    expect(fresh.calls).toHaveLength(1);
    const told = await rig.post(toolCall("ae_status"), h);
    expect(dataOf(told).error).toBe("after_effects_restarted");
  });

  it("a batch from a session that never ran a tool there is forwarded", async () => {
    const rig = await makeRig({ timing });
    const [p1] = rig.ports;
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "ready", 4000, "restarted");
    const r = await rig.post([toolCall("ae_status"), toolCall("ae_status")], { "X-Chroma-Client": "new", "X-Chroma-Session": "batch-4", "X-Chroma-Instance": String(p1) });
    expect(r.json).toHaveLength(2);
    expect(r.json.every((x: any) => x.result && !x.result.isError)).toBe(true);
  });
});

describe("fleet review: ae_get_tool_schema through ae_invoke_tool finds ae_fleet", () => {
  const viaInvoke = (a: Record<string, unknown>) => toolCall("ae_invoke_tool", { name: "ae_get_tool_schema", arguments: a });

  it("answers ae_fleet alone locally, as the direct call does", async () => {
    const rig = await makeRig();
    const r = await rig.post(viaInvoke({ name: "ae_fleet" }));
    const d = dataOf(r);
    expect(d.tools).toHaveLength(1);
    expect(d.tools[0]).toMatchObject({ name: "ae_fleet", group: "fleet", call: "direct" });
    expect(rig.backendCalls("ae_invoke_tool")).toHaveLength(0);
  });

  it("sends only the other names to the panel, inside the invoke, and adds the fleet entry first", async () => {
    const rig = await makeRig();
    const r = await rig.post(viaInvoke({ names: ["ae_fleet", "ae_status"] }));
    const sent = rig.backendCalls("ae_invoke_tool");
    expect(sent).toHaveLength(1);
    expect(sent[0].msg.params.arguments).toEqual({ name: "ae_get_tool_schema", arguments: { names: ["ae_status"] } });
    const d = dataOf(r);
    expect(d.tools.map((t: any) => t.name)).toEqual(["ae_fleet", "ae_status"]);
    expect(d.tools[0].group).toBe("fleet");
  });

  it("passes an ordinary schema ask through untouched", async () => {
    const rig = await makeRig();
    const r = await rig.post(viaInvoke({ name: "ae_status" }));
    expect(rig.backendCalls("ae_invoke_tool")[0].msg.params.arguments).toEqual({ name: "ae_get_tool_schema", arguments: { name: "ae_status" } });
    expect(dataOf(r).tools.map((t: any) => t.name)).toEqual(["ae_status"]);
  });
});

// ---------- Fleet review: an instance that could not find its own After Effects ----------

describe("fleet review: popups that are not being read", () => {
  it("ae_fleet list marks an instance whose /health says popups are not scoped, with a line about restarting it", async () => {
    const rig = await makeRig({ timing: { healthEveryMs: 40 } });
    const [p1, p2] = rig.ports;
    const sid = await openLegacy(rig, "me");
    await legacyCall(rig, sid, "ae_status");
    const before = dataOf(await legacyCall(rig, sid, "ae_fleet", { action: "list" }));
    expect(before.warnings).toBeUndefined();
    expect(before.instances.some((i: any) => i.popups_read !== undefined)).toBe(false);

    rig.fakeOn(p2).healthExtra = { popupsScoped: false };
    rig.fakeOn(p1).healthExtra = { popupsScoped: true };
    await until(() => rig.inst(p2).popupsScoped === false, 3000, "popups scope seen");
    const list = dataOf(await legacyCall(rig, sid, "ae_fleet", { action: "list" }));
    expect(list.instances.find((i: any) => i.port === p2).popups_read).toBe(false);
    expect(list.instances.find((i: any) => i.port === p1).popups_read).toBeUndefined();
    expect(list.warnings).toHaveLength(1);
    expect(list.warnings[0]).toContain("Port " + p2);
    expect(list.warnings[0]).toMatch(/does not read or answer popups/);
    expect(list.warnings[0]).toMatch(/restart of that instance/);
  });

  it("an instance that starts with unscoped popups says so in the log and in fleet.json", async () => {
    const statusPath = newStatusPath();
    const rig = new Rig();
    rigs.push(rig);
    await rig.init({ statusPath, count: 1 });
    rig.onNewFake = (f) => (f.healthExtra = { popupsScoped: false });
    await rig.fleet.start();
    await until(() => rig.allReady(), 4000, "ready");
    expect(rig.logs.some((l) => /neither reads nor answers popups/.test(l))).toBe(true);
    await until(() => JSON.parse(fs.readFileSync(statusPath, "utf8")).instances[0].popups_read === false, 3000, "fleet.json popups_read");
  });
});

describe("fleet review: POST /fleet/stop and the fleet's id", () => {
  it("refuses a stop meant for another fleet (a different fleet_id) and accepts the right one", async () => {
    const rig = await makeRig({ timing: { healthEveryMs: 60000 } });
    rig.fleet.deps.identity = { startMs: 1, id: "aaaaaaaaaaaaaaaa" };
    const wrong = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: { force: true, fleet_id: "bbbbbbbbbbbbbbbb" } });
    expect(wrong.status).toBe(409);
    expect(wrong.json.error.kind).toBe("wrong_fleet");
    expect(rig.fleet.stopping).toBe(false);
    const stopped = new Promise<void>((resolve) => (rig.fleet.onStopRequest = () => resolve()));
    const right = await rig.request({ method: "POST", path: "/fleet/stop", headers: { "Content-Type": "application/json" }, body: { force: true, fleet_id: "aaaaaaaaaaaaaaaa" } });
    expect(right.status).toBe(200);
    await stopped;
  });
});

describe("fleet review: the relay's shared header", () => {
  const timing = { healthEveryMs: 60000 };
  const own = { "X-Chroma-Client": "claude-ai", "X-Chroma-Session": "relay-aaaaaaaaaaaaaaaa" };

  it("a session with X-Chroma-Session plus the shared header needs force to restart its own instance, and list shows shared", async () => {
    const rig = await makeRig({ timing });
    const h = { ...own, "X-Chroma-Session-Shared": "1" };
    await rig.post(toolCall("ae_status"), h);
    const list = dataOf(await rig.post(toolCall("ae_fleet", { action: "list" }), h));
    expect(list.shared).toBe(true);
    const r = await rig.post(toolCall("ae_fleet", { action: "restart" }), h);
    expect(dataOf(r).error).toBe("shared_session");
    const forced = await rig.post(toolCall("ae_fleet", { action: "restart", force: true }), h);
    expect(forced.json.result.isError).toBeUndefined();
  });

  it("the flag follows the latest request: the same session without the header is no longer shared", async () => {
    const rig = await makeRig({ timing });
    await rig.post(toolCall("ae_status"), { ...own, "X-Chroma-Session-Shared": "1" });
    const r = await rig.post(toolCall("ae_fleet", { action: "restart" }), own);
    expect(r.json.result.isError).toBeUndefined();
  });

  it("a header-less X-Chroma-Session session stays unshared, and the header is not forwarded to the instance", async () => {
    const rig = await makeRig({ timing });
    await rig.post(toolCall("ae_status"), own);
    const list = dataOf(await rig.post(toolCall("ae_fleet", { action: "list" }), own));
    expect(list.shared).toBeUndefined();
    await rig.post(toolCall("ae_status"), { ...own, "X-Chroma-Session-Shared": "1" });
    const seen = rig.backendCalls("ae_status").pop()!;
    expect(seen.headers["x-chroma-session-shared"]).toBeUndefined();
  });

  it("only the value 1 counts", async () => {
    const rig = await makeRig({ timing });
    const r = await rig.post(toolCall("ae_fleet", { action: "list" }), { ...own, "X-Chroma-Session-Shared": "0" });
    expect(dataOf(r).shared).toBeUndefined();
  });
});

// ---------- Fleet review: list is fresh, and the restart notice follows the session across moves ----------

describe("fleet review: ae_fleet list takes a fresh look", () => {
  const SLOW_POLL = { healthEveryMs: 60000 };
  const rowOf = (d: any, port: number) => d.instances.find((i: any) => i.port === port);

  it("shows a render that started after the last health poll, and writes it to fleet.json", async () => {
    const statusPath = newStatusPath();
    const rig = await makeRig({ timing: SLOW_POLL, statusPath });
    const [p1, p2] = rig.ports;
    const sid = await openLegacy(rig, "me");
    await legacyCall(rig, sid, "ae_status");
    rig.fakeOn(p1).healthExtra = { renderLock: { job_id: "job-1", state: "rendering" } };
    rig.fakeOn(p2).busy = true;
    expect(rig.inst(p1).rendering).toBe(false);
    const d = dataOf(await legacyCall(rig, sid, "ae_fleet", { action: "list" }));
    expect(rowOf(d, p1).rendering).toBe(true);
    expect(rowOf(d, p2).busy).toBe(true);
    expect(rowOf(d, p2).rendering).toBe(false);
    await until(() => JSON.parse(fs.readFileSync(statusPath, "utf8")).instances.find((i: any) => i.port === p1).rendering === true, 3000, "fleet.json rendering");
    // And back again.
    rig.fakeOn(p1).healthExtra = {};
    expect(rowOf(dataOf(await legacyCall(rig, sid, "ae_fleet", { action: "list" })), p1).rendering).toBe(false);
  });

  it("an instance that does not answer keeps its cached flags, and list does not fail", async () => {
    const rig = await makeRig({ timing: SLOW_POLL });
    const [p1, p2] = rig.ports;
    const sid = await openLegacy(rig, "me");
    await legacyCall(rig, sid, "ae_status");
    rig.inst(p1).rendering = true;
    rig.fakeOn(p1).unhealthy = true;
    rig.fakeOn(p2).healthExtra = { renderLock: { job_id: "job-2", state: "rendering" } };
    const t0 = Date.now();
    const r = await legacyCall(rig, sid, "ae_fleet", { action: "list" });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.json.result.isError).toBeUndefined();
    const d = dataOf(r);
    expect(rowOf(d, p1).rendering).toBe(true);
    expect(rowOf(d, p2).rendering).toBe(true);
  });
});

describe("fleet review: the restart notice follows what the session ran, not where it is now", () => {
  const killAndRestart = async (rig: Rig, port: number) => {
    const gen = rig.inst(port).generation;
    rig.fakeOn(port).crash();
    await until(() => rig.inst(port).generation === gen + 1 && rig.inst(port).state === "ready", 4000, `port ${port} restarted`);
  };

  it("a session that moved away and back is told once when it calls after the restart", async () => {
    const rig = await makeRig({ count: 2 });
    const [p1, p2] = rig.ports;
    const a = await openLegacy(rig, "a");
    expect(servedPort(await legacyCall(rig, a, "ae_status"))).toBe(p1);
    const b = await openLegacy(rig, "b");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p2 });
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p2);
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p1);
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p2 });
    await killAndRestart(rig, p2);
    expect(dataOf(await legacyCall(rig, b, "ae_status")).error).toBe("after_effects_restarted");
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p2);
  });

  it("a session that was away while its instance restarted is told once when it comes back and calls", async () => {
    const rig = await makeRig({ count: 2 });
    const [p1, p2] = rig.ports;
    const a = await openLegacy(rig, "a");
    await legacyCall(rig, a, "ae_status");
    const b = await openLegacy(rig, "b");
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p2 });
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p2);
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    await killAndRestart(rig, p2);
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p2 });
    expect(dataOf(await legacyCall(rig, b, "ae_status")).error).toBe("after_effects_restarted");
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p2);
  });

  it("a session that never ran a tool on the instance is not told, even after moving there and back", async () => {
    const rig = await makeRig({ count: 2 });
    const [p1, p2] = rig.ports;
    const b = await openLegacy(rig, "b");
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p1);
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p2 });
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p1 });
    await legacyCall(rig, b, "ae_fleet", { action: "use", port: p2 });
    await killAndRestart(rig, p2);
    expect(servedPort(await legacyCall(rig, b, "ae_status"))).toBe(p2);
  });
});

describe("fleet: engines that aerender jobs left, once an instance exits", () => {
  type Sweep = { port: number; fromMs: number; toMs: number };
  function recorder(result: (s: Sweep) => unknown = () => ({ ended: [], problem: null })) {
    const sweeps: Sweep[] = [];
    const fn = (port: number, fromMs: number, toMs: number) => {
      const s = { port, fromMs, toMs };
      sweeps.push(s);
      return result(s);
    };
    return { sweeps, fn };
  }

  it("a stop sweeps every instance for the time its After Effects ran, and waits for the sweep before it ends", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const rec = recorder(async (s) => {
      await held;
      return { ended: [{ pid: 4242, job_id: "job_" + s.port }], problem: null };
    });
    const rig = await makeRig({ endLeftoverEngines: rec.fn });
    const started = new Map(rig.ports.map((p) => [p, rig.inst(p).startedAt as number]));
    let stopped = false;
    const stopping = rig.fleet.stop("test").then(() => (stopped = true));
    await until(() => rec.sweeps.length === 2, 4000, "both instances swept");
    await sleep(50);
    expect(stopped).toBe(false);
    release();
    await stopping;
    for (const s of rec.sweeps) {
      expect(s.fromMs).toBe(started.get(s.port));
      expect(s.toMs).toBeGreaterThanOrEqual(s.fromMs);
    }
    expect(rec.sweeps.map((s) => s.port).sort()).toEqual([...rig.ports].sort());
    const ended = rig.logs.findIndex((l) => l.includes("ended AfterFX.com engine pid 4242, which aerender job job_" + rig.ports[0] + " left running"));
    expect(ended).toBeGreaterThanOrEqual(0);
    expect(rig.logs.findIndex((l) => l.includes("Fleet stopped"))).toBeGreaterThan(ended);
  });

  it("a restart sweeps the After Effects that exited, not the one that replaces it", async () => {
    const rec = recorder();
    const rig = await makeRig({ count: 1, endLeftoverEngines: rec.fn });
    const [p1] = rig.ports;
    const firstStart = rig.inst(p1).startedAt as number;
    const r = await rig.fleet.restartInstance(rig.inst(p1));
    expect(r.ok).toBe(true);
    expect(rec.sweeps).toHaveLength(1);
    expect(rec.sweeps[0]).toMatchObject({ port: p1, fromMs: firstStart });
    expect(rec.sweeps[0].toMs).toBeLessThanOrEqual(rig.inst(p1).startedAt);
  });

  it("a crash sweeps too, and the instance still restarts", async () => {
    const rec = recorder();
    const rig = await makeRig({ count: 1, endLeftoverEngines: rec.fn });
    const [p1] = rig.ports;
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "ready", 4000, "restarted");
    expect(rec.sweeps.map((s) => s.port)).toEqual([p1]);
  });

  // Review of #49's additions: a crash leaves aerender rendering, and its engine was never looked for again.
  it("after a crash, an aerender job still rendering is looked for again until it finishes, then its engine is ended", async () => {
    const waiting = [{ pid: 5151, job_id: "job_late" }];
    let calls = 0;
    const rec = recorder(() => {
      calls += 1;
      if (calls <= 2) return { ended: [], problem: null, waiting };
      return { ended: waiting, problem: null, waiting: [] };
    });
    const rig = await makeRig({ count: 1, endLeftoverEngines: rec.fn, timing: { engineResweepMs: 30 } });
    const [p1] = rig.ports;
    const firstStart = rig.inst(p1).startedAt as number;
    rig.fakeOn(p1).crash();
    await until(() => rec.sweeps.length >= 3, 4000, "swept three times");
    await sleep(150);
    expect(rec.sweeps).toHaveLength(3);
    expect(new Set(rec.sweeps.map((s) => s.fromMs + ":" + s.toMs)).size).toBe(1);
    expect(rec.sweeps[0].fromMs).toBe(firstStart);
    expect(rig.logs.filter((l) => l.includes("aerender job job_late is still rendering although its After Effects exited"))).toHaveLength(1);
    expect(rig.logs.some((l) => l.includes("ended AfterFX.com engine pid 5151, which aerender job job_late left running"))).toBe(true);
    await rig.fleet.stop("test");
  });

  it("a stop takes one last look for a job still rendering, and says its engine was left", async () => {
    let firstStart = 0;
    const rec = recorder((s) =>
      s.fromMs === firstStart ? { ended: [], problem: null, waiting: [{ pid: 6161, job_id: "job_long" }] } : { ended: [], problem: null, waiting: [] }
    );
    const rig = await makeRig({ count: 1, endLeftoverEngines: rec.fn, timing: { engineResweepMs: 60000 } });
    const [p1] = rig.ports;
    firstStart = rig.inst(p1).startedAt as number;
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "ready", 4000, "restarted");
    await rig.fleet.stop("test");
    const firstWindow = rec.sweeps.filter((s) => s.fromMs === firstStart);
    expect(firstWindow).toHaveLength(2); // at the crash, and the stop's last look
    expect(rec.sweeps.filter((s) => s.fromMs !== firstStart)).toHaveLength(1); // the second After Effects, at the stop
    expect(rig.logs.some((l) => l.includes("aerender job job_long was still rendering when the fleet stopped, so its AfterFX.com engine was not ended"))).toBe(true);
    expect(rig.fleet.resweeps.size).toBe(0);
  });

  it("a sweep that fails or reports a problem is logged, and the stop still completes", async () => {
    const rig = await makeRig({
      endLeftoverEngines: (port: number) => (port === rig.ports[0] ? Promise.reject(new Error("boom")) : { ended: [], problem: "could not read the process list" }),
    });
    await rig.fleet.stop("test");
    expect(rig.logs.some((l) => l.includes("Port " + rig.ports[0] + ": looking for AfterFX.com engines its aerender jobs left failed: boom"))).toBe(true);
    expect(rig.logs.some((l) => l.includes("Port " + rig.ports[1] + ": could not read the process list"))).toBe(true);
    expect(rig.logs.some((l) => l.includes("Fleet stopped"))).toBe(true);
  });
});

describe("fleet: the aerender mirror of an instance whose After Effects exited", () => {
  function remover(result: (port: number) => unknown = () => ({ held: false, left: [] })) {
    const calls: number[] = [];
    const fn = (port: number) => {
      calls.push(port);
      return result(port);
    };
    return { calls, fn };
  }

  it("a stop removes every instance's mirror after its engine sweep, and waits for both", async () => {
    const events: string[] = [];
    let releaseSweep: () => void = () => {};
    const sweepHeld = new Promise<void>((r) => (releaseSweep = r));
    let releaseRemove: () => void = () => {};
    const removeHeld = new Promise<void>((r) => (releaseRemove = r));
    const rig = await makeRig({
      endLeftoverEngines: async (port: number) => {
        events.push("sweep-start " + port);
        await sweepHeld;
        events.push("sweep-end " + port);
        return { ended: [], problem: null };
      },
      removeMirror: async (port: number) => {
        events.push("remove " + port);
        await removeHeld;
        events.push("removed " + port);
        return { held: false, left: [] };
      },
    });
    const [p1, p2] = rig.ports;
    let stopped = false;
    const stopping = rig.fleet.stop("test").then(() => (stopped = true));
    await until(() => events.filter((e) => e.startsWith("sweep-start")).length === 2, 4000, "both swept");
    await sleep(60);
    // The engines are still being ended: nothing may take the mirror away from them yet.
    expect(events.some((e) => e.startsWith("remove"))).toBe(false);
    releaseSweep();
    await until(() => events.filter((e) => e.startsWith("remove ")).length === 2, 4000, "both mirrors asked to go");
    await sleep(60);
    expect(stopped).toBe(false); // the stop waits for the removal too
    releaseRemove();
    await stopping;
    for (const p of [p1, p2]) {
      expect(events.indexOf("sweep-end " + p)).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("remove " + p)).toBeGreaterThan(events.indexOf("sweep-end " + p));
      expect(events).toContain("removed " + p);
    }
  });

  it("a crash removes the mirror, and the instance still restarts", async () => {
    const rm = remover();
    const rig = await makeRig({ count: 1, removeMirror: rm.fn });
    const [p1] = rig.ports;
    rig.fakeOn(p1).crash();
    await until(() => rig.inst(p1).generation === 2 && rig.inst(p1).state === "ready", 4000, "restarted");
    expect(rm.calls).toEqual([p1]);
  });

  it("a restart does not remove the mirror while the new After Effects of that port runs, only the stop after it does", async () => {
    // The old exit's clean-up is slow (its engine sweep is held): by the time it would remove the mirror, the new
    // After Effects is up and may be rendering in it.
    let releaseSweep: () => void = () => {};
    const sweepHeld = new Promise<void>((r) => (releaseSweep = r));
    let sweeps = 0;
    const rm = remover();
    const rig = await makeRig({
      count: 1,
      endLeftoverEngines: async () => {
        sweeps += 1;
        if (sweeps === 1) await sweepHeld;
        return { ended: [], problem: null };
      },
      removeMirror: rm.fn,
    });
    const [p1] = rig.ports;
    const r = await rig.fleet.restartInstance(rig.inst(p1));
    expect(r.ok).toBe(true);
    expect(rig.inst(p1).generation).toBe(2);
    releaseSweep();
    await sleep(100);
    expect(rm.calls).toEqual([]);
    await rig.fleet.stop("test");
    // The new After Effects ended with the stop: now its mirror goes, once.
    expect(rm.calls).toEqual([p1]);
  });

  it("a restart whose sweep is quick leaves the mirror to the new After Effects too", async () => {
    const rm = remover();
    const rig = await makeRig({ count: 1, removeMirror: rm.fn });
    const [p1] = rig.ports;
    await rig.fleet.restartInstance(rig.inst(p1));
    await sleep(100);
    expect(rm.calls).toEqual([]);
    await rig.fleet.stop("test");
    expect(rm.calls).toEqual([p1]);
  });

  it("a problem is one log line and the stop still completes", async () => {
    const rig = await makeRig({
      removeMirror: (port: number) => {
        if (port === rig.ports[0]) throw new Error("access denied");
        return { held: false, left: ["C:\\data\\a.txt", "C:\\data\\b.txt", "C:\\data\\c.txt"] };
      },
    });
    await rig.fleet.stop("test");
    const mine = rig.logs.filter((l) => l.includes("aerender-mirror"));
    expect(mine).toHaveLength(2);
    expect(mine.some((l) => l.includes("Port " + rig.ports[0] + ": could not remove aerender-mirror: access denied"))).toBe(true);
    expect(mine.some((l) => l.includes("Port " + rig.ports[1] + ": could not remove all of aerender-mirror, left: C:\\data\\a.txt (and 2 more)"))).toBe(true);
    expect(rig.logs.some((l) => l.includes("Fleet stopped"))).toBe(true);
  });

  it("after a crash the mirror stays while an aerender job still renders, and goes after the look that finds its engine gone", async () => {
    const waiting = [{ pid: 5151, job_id: "job_late" }];
    let looks = 0;
    const events: string[] = [];
    const rm = remover();
    const rig = await makeRig({
      count: 1,
      timing: { engineResweepMs: 30, backoffMs: [60000] },
      endLeftoverEngines: () => {
        looks += 1;
        events.push("look " + looks);
        return looks <= 2 ? { ended: [], problem: null, waiting } : { ended: waiting, problem: null, waiting: [] };
      },
      removeMirror: (port: number) => {
        events.push("remove");
        return rm.fn(port);
      },
    });
    const [p1] = rig.ports;
    rig.fakeOn(p1).crash();
    await until(() => rm.calls.length === 1, 4000, "mirror removed");
    await sleep(100);
    expect(events).toEqual(["look 1", "look 2", "look 3", "remove"]);
    expect(rm.calls).toEqual([p1]);
    await rig.fleet.stop("test");
  });

  it("a mirror still held by a running aerender is tried again later, and removed once it has finished", async () => {
    let asked = 0;
    const rig = await makeRig({
      count: 1,
      timing: { engineResweepMs: 30, backoffMs: [60000] },
      endLeftoverEngines: () => ({ ended: [], problem: null, waiting: [] }),
      removeMirror: () => {
        asked += 1;
        return { held: asked < 3, left: [] };
      },
    });
    const [p1] = rig.ports;
    rig.fakeOn(p1).crash();
    await until(() => asked >= 3, 4000, "asked three times");
    await sleep(120);
    expect(asked).toBe(3); // no further look once it was removed
    await rig.fleet.stop("test");
    expect(asked).toBe(3);
  });

  it("an instance whose aerender still runs keeps its mirror without a word", async () => {
    const rig = await makeRig({ count: 1, removeMirror: () => ({ held: true, left: [] }) });
    await rig.fleet.stop("test");
    expect(rig.logs.some((l) => l.includes("aerender-mirror"))).toBe(false);
    expect(rig.logs.some((l) => l.includes("Fleet stopped"))).toBe(true);
  });
});
