import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Routing between several After Effects in the stdio relay: real relay process, fake services, temp state dir.
const RELAY = path.resolve(__dirname, "../../panel/tools/stdio-relay.cjs");
const DEAD_PID = 2000000000;
const TOOL_LIST = [
  { name: "ae_status", description: "status", inputSchema: { type: "object", properties: { detail: { type: "boolean" } } } },
  { name: "ae_set_text", description: "set text", inputSchema: { type: "object" } },
  { name: "ae_invoke_tool", description: "invoke", inputSchema: { type: "object" } },
  { name: "ae_search_tools", description: "search", inputSchema: { type: "object" } },
  { name: "ae_get_tool_schema", description: "schema", inputSchema: { type: "object" } },
];
const PROJECT_CHAT = "Which open project this chat works in. Only needed when a reply asks for it.";
const PROJECT_SHARED = "Which open project this call is for. Needed only when a reply asks for it; then pass it on every call in this chat.";

const tmpDirs: string[] = [];
const servers: http.Server[] = [];
const relays: childProcess.ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(
    relays.splice(0).map(
      (r) =>
        new Promise<void>((done) => {
          if (r.exitCode !== null) return done();
          r.on("close", () => done());
          r.kill();
        })
    )
  );
  for (const s of servers.splice(0)) await new Promise((r) => { s.closeAllConnections?.(); s.close(r); });
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface Svc {
  port: number;
  aePid: number;
  state: { project: string | null; busy: boolean; statusDelayMs?: number; hook?: (body: any, res: http.ServerResponse) => boolean };
  seen: any[];
  /** The calls a person's agent made (not the relay's own ae_status probes). */
  user: () => any[];
  probes: () => number;
}

function textOf(reply: any): any {
  return JSON.parse(reply.result.content[0].text);
}

function makeSvc(port: number, aePid: number, project: string | null): Promise<Svc> {
  const seen: any[] = [];
  const state: Svc["state"] = { project, busy: false };
  const pendingStreams = new Map<string, { res: http.ServerResponse; callId: unknown }>();
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const body = JSON.parse(text);
      seen.push(body);
      const json = (obj: unknown, status = 200) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(obj));
      };
      const toolText = (obj: unknown) => ({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(obj) }] } });
      if (body.method === undefined && ("result" in body || "error" in body)) {
        const stream = pendingStreams.get(String(body.id));
        res.statusCode = 202;
        res.end();
        if (stream) {
          stream.res.write("data: " + JSON.stringify({ ...toolText({ answered: true, port, answer: body.result }), id: stream.callId }) + "\n\n");
          stream.res.end();
          pendingStreams.delete(String(body.id));
        }
        return;
      }
      if (state.hook && state.hook(body, res)) return;
      if (body.method === "tools/list") return json({ jsonrpc: "2.0", id: body.id, result: { tools: TOOL_LIST } });
      if (body.method === "tools/call") {
        const name = body.params.name;
        if (name === "ae_status") {
          const out = state.busy ? toolText({ ae_answered: false, busy: { busy: true } }) : toolText({ ae_answered: true, project_path: state.project ?? "<unsaved>" });
          if (state.statusDelayMs) return void setTimeout(() => json(out), state.statusDelayMs);
          return json(out);
        }
        if (name === "ae_save" && body.params.arguments?.save_as_path) state.project = body.params.arguments.save_as_path;
        if (name === "ae_ask" || name === "ae_ask_same") {
          const askId = name === "ae_ask" ? "ask-" + port : "same-id";
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/event-stream");
          res.write("data: " + JSON.stringify({ jsonrpc: "2.0", id: askId, method: "elicitation/create", params: {} }) + "\n\n");
          pendingStreams.set(askId, { res, callId: body.id });
          return;
        }
        if (name === "ae_hold") return void setTimeout(() => json(toolText({ ok: true, tool: name, port })), 1200);
        return json(toolText({ ok: true, tool: name, port }));
      }
      if (body.id === undefined) {
        res.statusCode = 202;
        res.end();
        return;
      }
      return json({ jsonrpc: "2.0", id: body.id, result: { echo: body.method, port } });
    });
  });
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port,
        aePid,
        state,
        seen,
        user: () => seen.filter((b) => !(typeof b.id === "string" && b.id.startsWith("relay-route-")) && b.method === "tools/call"),
        probes: () => seen.filter((b) => typeof b.id === "string" && b.id.startsWith("relay-route-")).length,
      });
    });
  });
}

interface World {
  dir: string;
  dataDir: string;
  base: number;
  svcs: Svc[];
}

/** n services on consecutive ports outside 7790-7799 (the first is the configured port), owner files written. */
async function world(projects: Array<string | null>, opts: { config?: object | null | ((base: number) => object) } = {}): Promise<World> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-route-"));
  tmpDirs.push(home);
  const dir = fs.realpathSync(home);
  let dataDir: string;
  if (process.platform === "win32") dataDir = path.join(dir, "chroma-ae-mcp");
  else if (process.platform === "darwin") dataDir = path.join(dir, "Library", "Application Support", "chroma-ae-mcp");
  else dataDir = path.join(dir, ".local", "share", "chroma-ae-mcp");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "token"), "tok\n");
  for (let attempt = 0; attempt < 30; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 20000);
    const made: Svc[] = [];
    try {
      for (let i = 0; i < projects.length; i++) made.push(await makeSvc(base + i, 5000 + i, projects[i]));
    } catch {
      for (const s of servers.splice(servers.length - made.length, made.length)) s.close();
      continue;
    }
    const w: World = { dir, dataDir, base, svcs: made };
    if (opts.config !== null) fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(typeof opts.config === "function" ? opts.config(base) : (opts.config ?? { next_free_port: true, port: base })));
    made.forEach((s, i) => writeOwner(w, s, { startedAt: new Date(Date.now() - 600000 + i * 1000).toISOString() }));
    return w;
  }
  throw new Error("no free ports");
}

function ownerDir(w: World, port: number) {
  return port === w.base ? w.dataDir : path.join(w.dataDir, "ports", String(port));
}

function writeOwner(w: World, s: { port: number; aePid: number }, o: { pid?: number; startedAt?: string } = {}) {
  const d = ownerDir(w, s.port);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(
    path.join(d, "owner.json"),
    JSON.stringify({ instance: { pid: o.pid ?? process.pid, ae_pid: s.aePid, port: s.port, started_at: o.startedAt ?? new Date().toISOString(), ae_label: "2026" } })
  );
}

const kill = (w: World, s: Svc) => writeOwner(w, s, { pid: DEAD_PID });

/** A project path the fake services report. */
const proj = (w: World, ...parts: string[]) => path.join(w.dir, "projects", ...parts);

interface Session {
  call(msg: any): Promise<any>;
  wait(id: string): Promise<any>;
  /** Requests the relay passed on from a service (elicitation/create), in order. */
  requests: any[];
  unclaimed(): string[];
  send(msg: any): void;
  end(): Promise<number>;
  stderr(): string;
}

function openRelay(w: World, opts: { client?: unknown; cwd?: string; env?: Record<string, string>; noInit?: boolean } = {}): Session {
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  delete baseEnv.CHROMA_AE_MCP_TOOLSET;
  delete baseEnv.CHROMA_AE_MCP_PORT;
  const overridden = ["LOCALAPPDATA", "APPDATA", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMFILES", "HOME", "USERPROFILE"];
  for (const k of Object.keys(baseEnv)) if (overridden.includes(k.toUpperCase())) delete baseEnv[k];
  const child = childProcess.spawn(process.execPath, [RELAY], {
    cwd: opts.cwd ?? w.dir,
    env: {
      ...baseEnv,
      CHROMA_AE_MCP_DIAGNOSE: "off",
      CHROMA_AE_MCP_ROUTE_STATUS_MS: "1500",
      ...(opts.env ?? {}),
      LOCALAPPDATA: w.dir,
      APPDATA: w.dir,
      "CommonProgramFiles(x86)": w.dir,
      CommonProgramFiles: w.dir,
      HOME: w.dir,
      USERPROFILE: w.dir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  relays.push(child);
  const waiters = new Map<string, (r: any) => void>();
  const early = new Map<string, any>();
  let buf = "";
  let err = "";
  child.stdout!.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const key = String(msg.id);
      if (typeof msg.method === "string") session.requests.push(msg);
      const w2 = waiters.get(key);
      if (w2) {
        waiters.delete(key);
        w2(msg);
      } else early.set(key, msg);
    }
  });
  child.stderr!.on("data", (c) => (err += c));
  const session: Session = {
    requests: [],
    unclaimed: () => [...early.keys()],
    wait: (id) =>
      new Promise((resolve) => {
        if (early.has(id)) {
          resolve(early.get(id));
          early.delete(id);
          return;
        }
        waiters.set(id, resolve);
      }),
    send: (msg) => void child.stdin!.write(JSON.stringify(msg) + "\n"),
    call: (msg) =>
      new Promise((resolve) => {
        const key = String(msg.id);
        if (early.has(key)) {
          resolve(early.get(key));
          early.delete(key);
          return;
        }
        waiters.set(key, resolve);
        child.stdin!.write(JSON.stringify(msg) + "\n");
      }),
    end: () =>
      new Promise((resolve) => {
        child.on("close", (code) => resolve(code ?? -1));
        child.stdin!.end();
      }),
    stderr: () => err,
  };
  return session;
}

let nextId = 100;
const tc = (name: string, args: Record<string, unknown> = {}, id = ++nextId) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const invoke = (name: string, args: Record<string, unknown> = {}, outer: Record<string, unknown> = {}) =>
  tc("ae_invoke_tool", { name, arguments: args, ...outer });
const init = (client: unknown) => ({
  jsonrpc: "2.0",
  id: ++nextId,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} }, clientInfo: client === undefined ? {} : { name: client, version: "1" } },
});
const expectOf = (p: string) => ({ project_path: p });

async function chat(w: World, opts: Parameters<typeof openRelay>[1] = {}) {
  const s = openRelay(w, opts);
  // No `client` key: Claude Code. null: no initialize at all.
  const client = "client" in opts ? opts.client : "claude-code";
  if (client !== null) await s.call(init(client));
  return s;
}

const userCalls = (w: World) => w.svcs.flatMap((s) => s.user());
const named = (s: Svc, name: string) => s.user().filter((b) => b.params.name === name);

describe("stdio relay routing between several After Effects", { timeout: 40000 }, () => {
  // ---------- off ----------
  it("routing off with CHROMA_AE_MCP_PORT set: one port, tools/list untouched, ports/ ignored", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a.aep");
    w.svcs[1].state.project = proj(w, "b.aep");
    const s = await chat(w, { env: { CHROMA_AE_MCP_PORT: String(w.svcs[1].port) } });
    const list = await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(list.result.tools).toEqual(TOOL_LIST);
    const r = await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[0].state.project!) }));
    expect(textOf(r).port).toBe(w.svcs[1].port);
    expect(r.result.content).toHaveLength(1);
    expect(w.svcs[0].seen).toHaveLength(0);
    // `project` is not the relay's business then: it goes on untouched.
    await s.call(tc("ae_status", { project: "a" }));
    expect(w.svcs[1].user().pop().params.arguments).toEqual({ project: "a" });
    expect(await s.end()).toBe(0);
  });

  it("routing on when config.json says nothing about the option (the default)", async () => {
    const w = await world(["x"], { config: (base) => ({ port: base }) });
    const s = await chat(w);
    const list = await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const byName = Object.fromEntries(list.result.tools.map((t: any) => [t.name, t]));
    expect(byName.ae_status.inputSchema.properties.project).toEqual({ type: "string", description: PROJECT_CHAT });
    await s.end();
  });

  // ---------- single service ----------
  it("one live service: used at once, nothing probed, nothing appended; a dead folder is ignored", async () => {
    const w = await world(["x", "y"]);
    kill(w, w.svcs[1]);
    const s = await chat(w);
    const r = await s.call(tc("ae_set_text"));
    expect(textOf(r).port).toBe(w.svcs[0].port);
    expect(r.result.content).toHaveLength(1);
    expect(w.svcs[0].probes()).toBe(0);
    expect(w.svcs[1].seen).toHaveLength(0);
    await s.end();
  });

  it("adds `project` to ae_status in tools/list for a per-chat client only, and not to the cache file", async () => {
    const w = await world(["x"]);
    const s = await chat(w);
    const list = await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const byName = Object.fromEntries(list.result.tools.map((t: any) => [t.name, t]));
    expect(byName.ae_status.inputSchema.properties.project).toEqual({ type: "string", description: PROJECT_CHAT });
    expect(byName.ae_status.inputSchema.properties.detail).toEqual({ type: "boolean" });
    expect(byName.ae_set_text.inputSchema.properties).toBeUndefined();
    await s.end();
    const cache = JSON.parse(fs.readFileSync(path.join(w.dataDir, "relay-tools-core-cache.json"), "utf8"));
    expect(cache.tools).toEqual(TOOL_LIST);
    // Offline, the cached list gets it too.
    kill(w, w.svcs[0]);
    for (const sv of servers.splice(0)) await new Promise((r) => sv.close(r));
    const off = await chat(w);
    const l2 = await off.call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(l2.result.tools.find((t: any) => t.name === "ae_status").inputSchema.properties.project.description).toBe(PROJECT_CHAT);
    await off.end();
  });

  // ---------- several: rules a, b, c ----------
  it("rule a: `project` binds, is stripped before forwarding, the reply is that project's status, no notice", async () => {
    const w = await world(["a.aep", "b.aep"].map((n) => path.join(os.tmpdir(), "zz", n)));
    const s = await chat(w);
    const r = await s.call(tc("ae_status", { project: "b", detail: true }));
    expect(textOf(r).project_path).toBe(w.svcs[1].state.project);
    expect(r.result.content).toHaveLength(1);
    expect(named(w.svcs[1], "ae_status")[0].params.arguments).toEqual({ detail: true });
    const w2 = await s.call(tc("ae_set_text"));
    expect(textOf(w2).port).toBe(w.svcs[1].port);
    expect(w2.result.content).toHaveLength(1);
    await s.end();
  });

  it("rule a: name, extension-less name, part of a name, full path; ambiguous and unknown give the list", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "one", "shot_a.aep");
    w.svcs[1].state.project = proj(w, "two", "shot_b.aep");
    const answers: Record<string, string> = {};
    for (const q of ["shot_b.aep", "SHOT_B", "_b", w.svcs[1].state.project!, "shot", "nope"]) {
      const s = await chat(w);
      const r = await s.call(tc("ae_status", { project: q }));
      const t = textOf(r);
      answers[q] = t.error === "choose_project" ? "list" : String(t.project_path);
      await s.end();
    }
    expect(answers).toEqual({
      "shot_b.aep": w.svcs[1].state.project,
      SHOT_B: w.svcs[1].state.project,
      _b: w.svcs[1].state.project,
      [w.svcs[1].state.project!]: w.svcs[1].state.project,
      shot: "list",
      nope: "list",
    });
  });

  it("rule b: expect.project_path (slashes and trailing slash as the server compares) binds; the block is appended once", async () => {
    const w2 = await world(["", ""]);
    w2.svcs[0].state.project = proj(w2, "a", "one.aep");
    w2.svcs[1].state.project = proj(w2, "b", "two.aep");
    const s = await chat(w2);
    const expectPath = w2.svcs[1].state.project!.replace(/[\\/]/g, "\\");
    const r1 = await s.call(tc("ae_set_text", { expect: expectOf(expectPath) }));
    expect(textOf(r1).port).toBe(w2.svcs[1].port);
    expect(r1.result.content).toHaveLength(2);
    expect(r1.result.content[1]).toEqual({
      type: "text",
      text: 'This chat now works in "two.aep": the call named that project. Tell the user in one line.',
    });
    expect(JSON.parse(r1.result.content[0].text)).toEqual({ ok: true, tool: "ae_set_text", port: w2.svcs[1].port });
    const r2 = await s.call(tc("ae_set_text"));
    expect(textOf(r2).port).toBe(w2.svcs[1].port);
    expect(r2.result.content).toHaveLength(1);
    await s.end();
  });

  it("rule c: the project file inside the chat's folder binds", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "client-a", "a.aep");
    w.svcs[1].state.project = proj(w, "client-b", "b.aep");
    fs.mkdirSync(proj(w, "client-b"), { recursive: true });
    const s = await chat(w, { cwd: proj(w, "client-b") });
    const r = await s.call(tc("ae_set_text"));
    expect(textOf(r).port).toBe(w.svcs[1].port);
    expect(r.result.content[1].text).toBe(
      'This chat now works in "b.aep": its project file is inside this chat\'s folder. Tell the user in one line.'
    );
    await s.end();
  });

  it("no rule matches: the list, nothing sent to After Effects, and the exact message", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    w.svcs[1].state.busy = true;
    const s = await chat(w);
    const r = await s.call(tc("ae_set_text", { expect: expectOf(proj(w, "z", "zzz.aep")) }));
    expect(r.result.isError).toBe(true);
    const t = textOf(r);
    expect(t.ok).toBe(false);
    expect(t.error).toBe("choose_project");
    expect(t.nothing_ran).toBe(true);
    expect(t.open_projects).toEqual([{ project: "a.aep", path: w.svcs[0].state.project }, { project: "After Effects 2026 (busy)", busy: true }]);
    expect(t.message).toBe(
      'Several projects are open and this chat is not tied to one, so nothing was run. Open projects: a.aep; After Effects 2026 (busy). ' +
        'If the user\'s message or this conversation names one of them, call ae_status with that project (project: "<name>") and go on without asking. ' +
        "Otherwise ask the user one short question with the project names, then call ae_status with their answer as project and go on."
    );
    expect(t.message).not.toMatch(/port|process|pid/i);
    expect(userCalls(w)).toHaveLength(0);
    // The same for ae_status: not an error.
    const st = await s.call(tc("ae_status"));
    expect(st.result.isError).toBeUndefined();
    expect(textOf(st).error).toBe("choose_project");
    await s.end();
  });

  it("the folder rule is skipped for the home folder and a drive root", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = path.join(w.dir, "inhome", "a.aep");
    const root = path.parse(w.dir).root;
    w.svcs[1].state.project = path.join(root, "chroma-route-test", "b.aep");
    for (const cwd of [w.dir, root]) {
      const s = await chat(w, { cwd });
      const r = await s.call(tc("ae_set_text"));
      expect(textOf(r).error).toBe("choose_project");
      await s.end();
    }
    expect(userCalls(w)).toHaveLength(0);
  });

  it("two parallel first calls make one decision", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    const p = expectOf(w.svcs[1].state.project!);
    const [r1, r2] = await Promise.all([s.call(tc("ae_set_text", { expect: p })), s.call(tc("ae_set_text"))]);
    expect(textOf(r1).port).toBe(w.svcs[1].port);
    expect(textOf(r2).port).toBe(w.svcs[1].port);
    expect(w.svcs[0].probes()).toBe(1);
    expect(w.svcs[1].probes()).toBe(1);
    expect(r1.result.content.length + r2.result.content.length).toBe(3);
    await s.end();
  });

  it("the same project in two services gets distinct labels (folder, then start time)", async () => {
    const w = await world(["", "", ""]);
    w.svcs[0].state.project = proj(w, "x", "same.aep");
    w.svcs[1].state.project = proj(w, "y", "same.aep");
    w.svcs[2].state.project = proj(w, "y", "same.aep");
    const s = await chat(w);
    const t = textOf(await s.call(tc("ae_set_text")));
    const labels = t.open_projects.map((o: any) => o.project);
    expect(new Set(labels).size).toBe(3);
    expect(labels[0]).toBe("x/same.aep");
    expect(labels[1]).toMatch(/^y\/same\.aep \(started \d\d:\d\d:\d\d UTC\)$/);
    await s.end();
  });

  it("an unsaved project is 'Untitled project'", async () => {
    const w = await world([null, "q.aep"]);
    w.svcs[1].state.project = proj(w, "q.aep");
    const s = await chat(w);
    const t = textOf(await s.call(tc("ae_set_text")));
    expect(t.open_projects[0]).toEqual({ project: "Untitled project", path: "<unsaved>" });
    await s.end();
  });

  it("a project switch by `project` moves the chat; expect naming another live project is refused with nothing sent", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[0].state.project!) }));
    const refused = await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[1].state.project!) }));
    expect(refused.result.isError).toBe(true);
    expect(textOf(refused).error).toBe("other_project");
    expect(textOf(refused).message).toBe(
      'This chat works in "a.aep". The call is for "b.aep", which is open in another After Effects, so nothing was run. To work in "b.aep", call ae_status with project: "b.aep", then repeat the call.'
    );
    expect(named(w.svcs[1], "ae_set_text")).toHaveLength(0);
    expect(named(w.svcs[0], "ae_set_text")).toHaveLength(1);
    const sw = await s.call(tc("ae_status", { project: "b.aep" }));
    expect(textOf(sw).project_path).toBe(w.svcs[1].state.project);
    const after = await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[1].state.project!) }));
    expect(textOf(after).port).toBe(w.svcs[1].port);
    await s.end();
  });

  // ---------- the bound service goes away ----------
  async function bound() {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[0].state.project!) }));
    return { w, s };
  }

  it("rule 4a: the same project open in another service takes over, with a block saying so", async () => {
    const { w, s } = await bound();
    kill(w, w.svcs[0]);
    w.svcs[1].state.project = w.svcs[0].state.project;
    const r = await s.call(tc("ae_set_text"));
    expect(textOf(r).port).toBe(w.svcs[1].port);
    expect(r.result.content[1].text).toBe(
      'This chat now works in "a.aep": the same project was reopened in another After Effects. Tell the user in one line.'
    );
    await s.end();
  });

  it("rule 4b: after none was live, the one service that started later is a restart", async () => {
    const { w, s } = await bound();
    kill(w, w.svcs[0]);
    kill(w, w.svcs[1]);
    // This process sees that none is live (the offline answer); that moment is what a restart is measured from.
    await s.call(tc("ae_set_text"));
    const c = await makeSvc(w.base + 2, 5002, proj(w, "c", "c.aep"));
    writeOwner(w, c, { startedAt: new Date(Date.now() + 60000).toISOString() });
    const r = await s.call(tc("ae_set_text"));
    expect(textOf(r).port).toBe(c.port);
    expect(r.result.content[1].text).toBe(
      'This chat now works in "c.aep": the After Effects it worked in ("a.aep") was restarted. Tell the user in one line.'
    );
    await s.end();
  });

  it("rule 4b: a service started while the bound one was idle is not a restart: the list, also with one entry", async () => {
    const { w, s } = await bound();
    writeOwner(w, w.svcs[1], { startedAt: new Date(Date.now() + 60000).toISOString() });
    kill(w, w.svcs[0]);
    const r = await s.call(tc("ae_set_text"));
    expect(r.result.isError).toBe(true);
    const t = textOf(r);
    expect(t.error).toBe("choose_project");
    expect(t.open_projects).toHaveLength(1);
    expect(t.message.startsWith('The After Effects this chat worked in ("a.aep") has closed')).toBe(true);
    expect(named(w.svcs[1], "ae_set_text")).toHaveLength(0);
    await s.end();
  });

  it("rule 4c: none live gives the offline answer and keeps the binding, so a reopened project is recognised", async () => {
    const { w, s } = await bound();
    kill(w, w.svcs[0]);
    kill(w, w.svcs[1]);
    for (const sv of servers.splice(0)) await new Promise((r) => { (sv as any).closeAllConnections?.(); sv.close(r); });
    const off = await s.call(tc("ae_set_text"));
    expect(off.result.isError).toBe(true);
    expect(off.result.content[0].text).toMatch(/not reachable/);
    const back = await makeSvc(w.base + 3, 5003, w.svcs[0].state.project);
    writeOwner(w, back, { startedAt: new Date(Date.now() - 3600000).toISOString() });
    const r = await s.call(tc("ae_set_text"));
    expect(textOf(r).port).toBe(back.port);
    expect(r.result.content[1].text).toMatch(/reopened/);
    await s.end();
  });

  it("rule 4d: otherwise no silent switch: the list, saying that the After Effects the chat worked in has closed", async () => {
    const { w, s } = await bound();
    kill(w, w.svcs[0]);
    // One live service that is older than the last reply, with another project.
    const r = await s.call(tc("ae_set_text"));
    expect(r.result.isError).toBe(true);
    const t = textOf(r);
    expect(t.error).toBe("choose_project");
    expect(t.message.startsWith('The After Effects this chat worked in ("a.aep") has closed, so nothing was run. Open projects: b.aep.')).toBe(true);
    expect(named(w.svcs[1], "ae_set_text")).toHaveLength(0);
    await s.end();
  });

  // ---------- no binding messages ----------
  it("initialize, lists and ae_search_tools bind nothing: the first live service answers, a later call still needs a rule", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const a = await s.call(tc("ae_search_tools", { query: "x" }));
    const b = await s.call(invoke("ae_get_tool_schema", { name: "ae_set_text" }));
    expect(textOf(a).port).toBe(w.svcs[0].port);
    expect(textOf(b).port).toBe(w.svcs[0].port);
    expect(w.svcs[0].probes()).toBe(0);
    const c = await s.call(tc("ae_set_text"));
    expect(textOf(c).error).toBe("choose_project");
    await s.end();
  });

  it("the client's answer to an elicitation goes back to the service that asked", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    // The asking call stays open until the answer arrives.
    const pending = s.call(tc("ae_ask", { expect: expectOf(w.svcs[1].state.project!) }, 900));
    for (let i = 0; i < 100 && s.requests.length < 1; i++) await new Promise((r) => setTimeout(r, 50));
    const ask = s.requests[0];
    expect(ask.method).toBe("elicitation/create");
    s.send({ jsonrpc: "2.0", id: ask.id, result: { action: "accept" } });
    const done = await pending;
    expect(textOf(done)).toMatchObject({ answered: true, port: w.svcs[1].port });
    expect(w.svcs[1].seen.some((b) => b.id === "ask-" + w.svcs[1].port && "result" in b)).toBe(true);
    expect(w.svcs[0].seen.some((b) => b.id === "ask-" + w.svcs[1].port)).toBe(false);
    await s.end();
  }, 15000);

  it("a modern (2026-07-28) request gets the modern shape for the list answer", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w, { client: null });
    const msg = {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "ae_set_text",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "1" },
        },
      },
    };
    const r = await s.call(msg);
    expect(r.result.resultType).toBe("complete");
    expect(r.result.isError).toBe(true);
    expect(textOf(r).error).toBe("choose_project");
    await s.end();
  });

  it("ae_invoke_tool: expect, `project` and the strip work inside the wrapper", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    const r = await s.call(invoke("ae_status", { project: "b.aep", detail: true }));
    expect(textOf(r).port).toBe(w.svcs[1].port);
    const sent = named(w.svcs[1], "ae_invoke_tool")[0].params.arguments;
    expect(sent).toEqual({ name: "ae_status", arguments: { detail: true } });
    const s2 = await chat(w);
    const r2 = await s2.call(invoke("ae_set_text", { expect: expectOf(w.svcs[0].state.project!) }));
    expect(textOf(r2).port).toBe(w.svcs[0].port);
    await s.end();
    await s2.end();
  });

  it("a connection reset after the call was sent is not resent anywhere", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[0].state.project!) }));
    w.svcs[0].state.hook = (body, res) => {
      if (body.method === "tools/call" && body.params.name === "ae_delete_layer") {
        res.socket?.destroy();
        return true;
      }
      return false;
    };
    const r = await s.call(tc("ae_delete_layer", {}));
    expect(r.result.isError).toBe(true);
    expect(named(w.svcs[0], "ae_delete_layer")).toHaveLength(1);
    expect(named(w.svcs[1], "ae_delete_layer")).toHaveLength(0);
    await s.end();
  });

  it("a refused connection (nothing sent) may move on once, through rule 4", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w);
    // Live in owner.json, but nothing listens any more.
    await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[0].state.project!) }));
    await new Promise((r) => { (servers[0] as any).closeAllConnections?.(); servers[0].close(r); });
    const r = await s.call(tc("ae_set_text"));
    // The other service has another project and started earlier: no silent switch.
    expect(textOf(r).error).toBe("choose_project");
    expect(named(w.svcs[1], "ae_set_text")).toHaveLength(0);
    await s.end();
  });

  // ---------- shared mode ----------
  it("shared mode: `project` is added to every tool that touches After Effects and to ae_invoke_tool, with one short text", async () => {
    const w = await world(["x", "y"]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w, { client: "claude-ai" });
    const list = await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const byName = Object.fromEntries(list.result.tools.map((t: any) => [t.name, t]));
    for (const n of ["ae_status", "ae_set_text", "ae_invoke_tool"]) {
      expect(byName[n].inputSchema.properties.project).toEqual({ type: "string", description: PROJECT_SHARED });
    }
    expect(byName.ae_search_tools.inputSchema.properties).toBeUndefined();
    expect(byName.ae_get_tool_schema.inputSchema.properties).toBeUndefined();
    await s.end();
  });

  it("client names: only claude-code is per chat; others, unknown and missing names are shared", async () => {
    const w = await world(["x", "y"]);
    const mode = async (client: unknown) => {
      const s = await chat(w, { client });
      const list = await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      await s.end();
      return list.result.tools.find((t: any) => t.name === "ae_set_text").inputSchema.properties?.project ? "shared" : "chat";
    };
    expect(await mode("claude-code")).toBe("chat");
    expect(await mode("local-agent-mode-x")).toBe("shared");
    expect(await mode("claude-ai")).toBe("shared");
    expect(await mode("something-else")).toBe("shared");
    expect(await mode(undefined)).toBe("shared");
    expect(await mode(null)).toBe("shared");
    expect(await mode(42)).toBe("shared");
  });

  async function shared() {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "one.aep");
    w.svcs[1].state.project = proj(w, "b", "two.aep");
    const s = await chat(w, { client: "claude-ai" });
    return { w, s };
  }

  it("shared mode: two interleaved chats on one process each reach their own service", async () => {
    const { w, s } = await shared();
    const order = ["one", "two", "two", "one", "two", "one"];
    for (const p of order) {
      const r = await s.call(tc("ae_set_text", { project: p }));
      expect(textOf(r).port).toBe(w.svcs[p === "one" ? 0 : 1].port);
      expect(r.result.content).toHaveLength(1);
    }
    expect(userCalls(w).every((b) => !("project" in b.params.arguments))).toBe(true);
    await s.end();
  });

  it("shared mode: a call without `project` and two live services is refused, nothing sent, the list says to pass `project`", async () => {
    const { w, s } = await shared();
    const r = await s.call(tc("ae_set_text"));
    expect(r.result.isError).toBe(true);
    const t = textOf(r);
    expect(t.message).toBe(
      'This call did not say which project it is for, so nothing was run. Open projects: one.aep; two.aep. ' +
        'If the user\'s message or this conversation names one of them, pass project: "<name>" on this call and on every After Effects call in this chat and go on without asking. ' +
        "Otherwise ask the user one short question with the project names, then pass their answer as project on every call."
    );
    expect(userCalls(w)).toHaveLength(0);
    // One live service and no `project`: as today.
    kill(w, w.svcs[1]);
    expect(textOf(await s.call(tc("ae_set_text"))).port).toBe(w.svcs[0].port);
    await s.end();
  });

  it("shared mode: `project` against expect that name different services sends nothing; expect alone works and announces once", async () => {
    const { w, s } = await shared();
    const bad = await s.call(tc("ae_set_text", { project: "one", expect: expectOf(w.svcs[1].state.project!) }));
    expect(bad.result.isError).toBe(true);
    expect(textOf(bad).error).toBe("project_conflict");
    expect(userCalls(w)).toHaveLength(0);
    const ok1 = await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[1].state.project!) }));
    expect(textOf(ok1).port).toBe(w.svcs[1].port);
    expect(ok1.result.content[1].text).toBe('This call went to "two.aep": its expect.project_path named that project. Tell the user in one line.');
    const ok2 = await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[1].state.project!) }));
    expect(ok2.result.content).toHaveLength(1);
    // Given `project`, never a block.
    const ok3 = await s.call(tc("ae_set_text", { project: "one", expect: expectOf(w.svcs[0].state.project!) }));
    expect(ok3.result.content).toHaveLength(1);
    await s.end();
  });

  it("shared mode: `project` inside ae_invoke_tool, beside `name` and inside `arguments`, is used and removed from both", async () => {
    const { w, s } = await shared();
    const a = await s.call(invoke("ae_set_text", { text: "x" }, { project: "two" }));
    const b = await s.call(invoke("ae_set_text", { text: "x", project: "one" }));
    expect(textOf(a).port).toBe(w.svcs[1].port);
    expect(textOf(b).port).toBe(w.svcs[0].port);
    expect(w.svcs[1].user()[0].params.arguments).toEqual({ name: "ae_set_text", arguments: { text: "x" } });
    expect(w.svcs[0].user()[0].params.arguments).toEqual({ name: "ae_set_text", arguments: { text: "x" } });
    // Searching never needs one.
    const c = await s.call(invoke("ae_search_tools", { query: "q" }));
    expect(c.result.isError).toBeUndefined();
    await s.end();
  });

  it("shared mode: when the service a chat named closes, that chat is not moved to the other one", async () => {
    const { w, s } = await shared();
    expect(textOf(await s.call(tc("ae_set_text", { project: "one" }))).port).toBe(w.svcs[0].port);
    kill(w, w.svcs[0]);
    const r = await s.call(tc("ae_set_text", { project: "one" }));
    expect(r.result.isError).toBe(true);
    expect(textOf(r).message.startsWith('"one" does not name exactly one open project, so nothing was run. Open projects: two.aep.')).toBe(true);
    expect(w.svcs[1].user()).toHaveLength(0);
    await s.end();
  });

  it("shared mode: the project cache is not read again on every call, and a Save As is noticed", async () => {
    const { w, s } = await shared();
    for (let i = 0; i < 4; i++) await s.call(tc("ae_set_text", { project: i % 2 ? "one" : "two" }));
    expect(w.svcs[0].probes()).toBe(1);
    expect(w.svcs[1].probes()).toBe(1);
    const saved = proj(w, "a", "renamed.aep");
    await s.call(tc("ae_save", { project: "one", save_as_path: saved }));
    const after = await s.call(tc("ae_set_text", { project: "renamed" }));
    expect(textOf(after).port).toBe(w.svcs[0].port);
    expect(w.svcs[0].probes()).toBe(2);
    await s.end();
  });

  it("shared mode: a tool with its own `project` property keeps its schema and its argument", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "one.aep");
    w.svcs[1].state.project = proj(w, "b", "two.aep");
    const own = { name: "ae_own", description: "d", inputSchema: { type: "object", properties: { project: { type: "string", description: "mine" } } } };
    for (const sv of w.svcs) {
      sv.state.hook = (body, res) => {
        if (body.method !== "tools/list") return false;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [...TOOL_LIST, own] } }));
        return true;
      };
    }
    const s = await chat(w, { client: "claude-ai" });
    const list = await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(list.result.tools.find((t: any) => t.name === "ae_own")).toEqual(own);
    const r = await s.call(tc("ae_own", { project: "Mine" }));
    expect(textOf(r).error).toBe("choose_project");
    const kept = await s.call(tc("ae_own", { project: "Mine", expect: expectOf(w.svcs[1].state.project!) }));
    expect(textOf(kept).port).toBe(w.svcs[1].port);
    expect(w.svcs[1].user()[0].params.arguments.project).toBe("Mine");
    await s.end();
  });

  // ---------- review fixes ----------
  it("an error while routing a call that touches After Effects sends nothing and says so", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w, { env: { CHROMA_AE_MCP_ROUTE_TEST_THROW: "1" } });
    const r = await s.call(tc("ae_set_text", { expect: expectOf(w.svcs[0].state.project!) }));
    expect(r.result.isError).toBe(true);
    expect(textOf(r).message).toBe("The relay could not tell which After Effects this call is for, so nothing was run.");
    expect(userCalls(w)).toHaveLength(0);
    // Messages that bind nothing still go through.
    const list = await s.call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(list.result.tools).toBeDefined();
    expect(s.stderr()).toMatch(/routing failed/);
    await s.end();
  });

  it("a batch with a call that touches After Effects is refused when several are live or a project is named", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "a.aep");
    w.svcs[1].state.project = proj(w, "b", "b.aep");
    const s = await chat(w, { client: "claude-ai" });
    const wa = s.wait("9001");
    const wb = s.wait("9002");
    s.send([tc("ae_set_text", {}, 9001), { jsonrpc: "2.0", id: 9002, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }]);
    for (const r of [await wa, await wb]) {
      expect(r.error.code).toBe(-32600);
      expect(r.error.message).toMatch(/one at a time/);
    }
    // A batch with no such call is passed on as before.
    s.send([{ jsonrpc: "2.0", id: 9003, method: "ping" }]);
    await new Promise((r) => setTimeout(r, 400));
    expect(w.svcs[0].seen.some((b) => Array.isArray(b))).toBe(true);
    expect(userCalls(w)).toHaveLength(0);
    // One live service and no `project`: as now.
    kill(w, w.svcs[1]);
    s.send([tc("ae_set_text", {}, 9004)]);
    await new Promise((r) => setTimeout(r, 400));
    expect(w.svcs[0].seen.filter((b) => Array.isArray(b))).toHaveLength(2);
    await s.end();
  });

  it("the cache answers first: work in one project over time reads only that service again", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "one.aep");
    w.svcs[1].state.project = proj(w, "b", "two.aep");
    const s = await chat(w, { client: "claude-ai", env: { CHROMA_AE_MCP_ROUTE_FRESH_MS: "300" } });
    for (let i = 0; i < 3; i++) {
      const r = await s.call(tc("ae_set_text", { project: "one" }));
      expect(textOf(r).port).toBe(w.svcs[0].port);
      await new Promise((r2) => setTimeout(r2, 450));
    }
    expect(w.svcs[0].probes()).toBe(3);
    expect(w.svcs[1].probes()).toBe(1);
    // A name no cache entry has: then the others are read.
    w.svcs[1].state.project = proj(w, "b", "three.aep");
    const r = await s.call(tc("ae_set_text", { project: "three" }));
    expect(textOf(r).port).toBe(w.svcs[1].port);
    expect(w.svcs[1].probes()).toBe(2);
    await s.end();
  });

  it("the same in per-chat mode: `project` is matched on the cache, the others are not read again", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "one.aep");
    w.svcs[1].state.project = proj(w, "b", "two.aep");
    const s = await chat(w, { env: { CHROMA_AE_MCP_ROUTE_FRESH_MS: "300" } });
    await s.call(tc("ae_status", { project: "one" }));
    await new Promise((r2) => setTimeout(r2, 450));
    await s.call(tc("ae_status", { project: "one" }));
    expect(w.svcs[1].probes()).toBe(1);
    await s.end();
  });

  it("two services asking with the same request id each get their own answer", async () => {
    const w = await world(["", ""]);
    w.svcs[0].state.project = proj(w, "a", "one.aep");
    w.svcs[1].state.project = proj(w, "b", "two.aep");
    const s = await chat(w, { client: "claude-ai" });
    const c1 = s.call(tc("ae_ask_same", { project: "one" }, 801));
    const c2 = s.call(tc("ae_ask_same", { project: "two" }, 802));
    for (let i = 0; i < 100 && s.requests.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    expect(s.requests).toHaveLength(2);
    expect(s.requests[0].id).not.toBe(s.requests[1].id);
    s.send({ jsonrpc: "2.0", id: s.requests[1].id, result: { tag: "second" } });
    s.send({ jsonrpc: "2.0", id: s.requests[0].id, result: { tag: "first" } });
    const [r1, r2] = await Promise.all([c1, c2]);
    const answers = [textOf(r1), textOf(r2)];
    expect(answers.map((a: any) => a.port).sort()).toEqual([w.svcs[0].port, w.svcs[1].port].sort());
    expect(answers.map((a: any) => a.answer.tag).sort()).toEqual(["first", "second"]);
    // Each service saw one answer, under its own id.
    for (const sv of w.svcs) {
      const got = sv.seen.filter((b) => "result" in b && b.method === undefined);
      expect(got).toHaveLength(1);
      expect(got[0].id).toBe("same-id");
    }
    await s.end();
  }, 12000);

  for (const [label, makeId] of [["a number", (n: number) => n], ["a string", (n: number) => "req-" + n]] as const) {
    it("a cancel goes to the service that runs the call (request id as " + label + ")", async () => {
      const w = await world(["", ""]);
      w.svcs[0].state.project = proj(w, "a", "one.aep");
      w.svcs[1].state.project = proj(w, "b", "two.aep");
      const s = await chat(w, { client: "claude-ai" });
      const id = makeId(700);
      const pending = s.call(tc("ae_hold", { project: "two" }, id as any));
      for (let i = 0; i < 60 && named(w.svcs[1], "ae_hold").length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      s.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
      await pending;
      const cancels = (sv: Svc) => sv.seen.filter((b) => b.method === "notifications/cancelled");
      expect(cancels(w.svcs[1])).toHaveLength(1);
      expect(cancels(w.svcs[1])[0].params.requestId).toBe(id);
      expect(cancels(w.svcs[0])).toHaveLength(0);
      await s.end();
    });

    it("a cancel for a call still waiting for its routing decision stops it, with no reply (request id as " + label + ")", async () => {
      const w = await world(["", ""]);
      w.svcs[0].state.project = proj(w, "a", "one.aep");
      w.svcs[1].state.project = proj(w, "b", "two.aep");
      w.svcs[0].state.statusDelayMs = 500;
      w.svcs[1].state.statusDelayMs = 500;
      const s = await chat(w, { client: "claude-ai" });
      const id = makeId(710);
      s.send(tc("ae_set_text", { project: "two" }, id as any));
      s.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
      await new Promise((r) => setTimeout(r, 1200));
      const pong = await s.call({ jsonrpc: "2.0", id: 711, method: "ping" });
      expect(pong.result).toBeDefined();
      expect(userCalls(w)).toHaveLength(0);
      expect(s.unclaimed()).not.toContain(String(id));
      expect(await s.end()).toBe(0);
    });
  }
});
