#!/usr/bin/env node
// Fleet: several hidden After Effects behind one MCP front door. Windows only. No dependencies.
//
//   node fleet.cjs [--count 2] [--port 7800] [--ae 2026|<path to AfterFX.exe>]
//   node fleet.cjs --stop [--port 7800] [--force]
//
// - Starts `AfterFX.exe -m -noui` --count times, each with its own port (front port + 1..N) in
//   CHROMA_AE_MCP_PORT, plus CHROMA_AE_MCP_INSTANCE=<port> (its runtime files go in
//   instances/<port>/ of the data folder) and CHROMA_AE_MCP_HEADLESS=1 (nobody is at it). It waits
//   for each one's /health, and restarts one that exits, with backoff.
// - Serves one MCP at http://127.0.0.1:<port>/mcp with the same Bearer token as the panel, and
//   proxies each request to one instance. A session stays on one instance: the project, comp ids
//   and undo history live inside one After Effects.
//   * Legacy clients (initialize): the fleet gives each session an Mcp-Session-Id (the panel is
//     stateless and sends none) and routes by it; DELETE /mcp ends it.
//   * Revision 2026-07-28 (no sessions): pinned by X-Chroma-Session, else by the client label
//     (X-Chroma-Client, else _meta clientInfo.name).
//   * X-Chroma-Instance: <port> picks the instance (and moves the session there).
//   * A new session goes to the instance with the fewest active sessions, preferring one that is
//     ready and not busy.
//   * A session named only by its client label (no Mcp-Session-Id, no X-Chroma-Session) can be several chats of that
//     client, so it is marked shared: ae_fleet restart of its own instance needs force.
// - Responses pass through unchanged and streamed (progress events), apart from tools/list, which
//   gets the fleet's own tool ae_fleet (list, use, restart). Calls never time out: renders take
//   minutes, and After Effects must never see an evalScript abandoned (see stdio-relay.cjs).
// - A session whose After Effects died and was restarted gets one error saying so (its project is
//   gone), then carries on with the new process.
// - fleet.json in the data folder says what runs (ports, pids, state; never the token). It is
//   removed on exit. Ctrl+C, SIGTERM or --stop ends every After Effects it started, by its own
//   process handle, and nothing else, apart from the AfterFX.com engines their aerender jobs left
//   running: once an instance exits, those are ended too (leftoverEngines says which count).
// - What a stop or a restart would lose is asked first. ae_fleet restart refuses without force while a render runs,
//   a call runs, or the project has unsaved changes (or the instance cannot say). A render is After Effects' own
//   (ae_render_queue_render, the service's renderLock) or a background aerender job of that instance's service
//   (backgroundRenders on its /health). --stop and Ctrl+C list the instances that are rendering or have unsaved or
//   unknown state: --stop stops nothing without --force, and Ctrl+C asks for a second Ctrl+C within 10 s. Closing the
//   console and SIGTERM stop at once.
// Never touches port 7790 (the person's own After Effects).
"use strict";

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const PERSON_PORT = 7790;
const DEFAULT_FRONT_PORT = 7800;
const DEFAULT_COUNT = 2;
const MAX_COUNT = 8;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** How often /health is asked once an instance is up (busy, version); every second while one starts. */
const HEALTH_EVERY_MS = 5000;
const HEALTH_STARTING_EVERY_MS = 1000;
const HEALTH_TIMEOUT_MS = 4000;
/** How long the fleet waits for an instance's ae_status (it answers within 10 s by itself) before it says "could not tell". */
const STATUS_ASK_MS = 15 * 1000;
/** After a first Ctrl+C that found unsaved or unknown instances, a second one within this time stops them anyway. */
const STOP_CONFIRM_MS = 10 * 1000;
/** A start that has not answered /health by then is stopped and tried again (cold starts took 37 s). */
const START_TIMEOUT_MS = 240 * 1000;
/** How long a request waits for its instance to be ready (starting or restarting) before it gets an error. */
const WAIT_READY_MS = 180 * 1000;
const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000, 60000];
/** Starts in a row that never got ready, or died within STABLE_MS of being ready, before the fleet gives up on one. */
const MAX_FAILURES = 5;
const STABLE_MS = 60 * 1000;
/**
 * A session seen within this time counts towards an instance's load and blocks a restart without force. A session
 * that has run a tool on an instance's current After Effects keeps counting there past this time, until it is
 * forgotten (FORGET_SESSION_MS) or ends: its project is open there however long the person has been thinking. Only
 * a session that never ran anything there (it was moved there, or just looked) ages out after this.
 */
const ACTIVE_SESSION_MS = 30 * 60 * 1000;
/** A session unseen this long is forgotten (its keys and Mcp-Session-Id stop working). */
const FORGET_SESSION_MS = 24 * 60 * 60 * 1000;
/**
 * How often the engines of an exited After Effects are looked for again while one of its aerender jobs is still
 * rendering (a crash leaves aerender running: no taskkill /T reached it), so its engine is ended once it finishes.
 */
const ENGINE_RESWEEP_MS = 30 * 1000;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const MODERN_VERSIONS = ["2026-07-28"];

const INSTANCE_HEADER = "x-chroma-instance";
const SESSION_HEADER = "x-chroma-session";
const CLIENT_HEADER = "x-chroma-client";
const SHARED_HEADER = "x-chroma-session-shared";
const MCP_SESSION_HEADER = "mcp-session-id";

// Methods that read nothing from the project: when a session's instance is not ready they may be
// answered by another ready instance (every instance runs the same panel).
const STATELESS_METHODS = [
  "initialize", "ping", "tools/list", "prompts/list", "prompts/get", "resources/list",
  "resources/templates/list", "server/discover", "skills/list", "skills/get",
];

// ---------- Paths, version, token ----------

// Mirrors resolveStateDir() in panel/client/common.js (the folder the panel writes its token to).
function dataDir(env, platform) {
  const e = env || process.env;
  const p = platform || process.platform;
  if (p === "win32") return path.join(e.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "chroma-ae-mcp");
  if (p === "darwin") return path.join(os.homedir(), "Library", "Application Support", "chroma-ae-mcp");
  return path.join(os.homedir(), ".chroma-ae-mcp");
}

function readVersion() {
  const semver = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
  try {
    const v = fs.readFileSync(path.join(__dirname, "..", "..", "VERSION"), "utf8").trim();
    if (semver.test(v)) return v;
  } catch (e) {}
  try {
    const m = /ExtensionBundleVersion="([^"]+)"/.exec(fs.readFileSync(path.join(__dirname, "..", "CSXS", "manifest.xml"), "utf8"));
    if (m && semver.test(m[1])) return m[1];
  } catch (e) {}
  return "0.0.0";
}

const SERVER_INFO = { name: "chroma-ae-mcp", version: readVersion() };

/** The token file's value when it is a valid token (64 hex), else "". Never throws. */
function readTokenFile(tokenPath) {
  try {
    const t = fs.readFileSync(tokenPath, "utf8").trim();
    return /^[0-9a-fA-F]{64}$/.test(t) ? t : "";
  } catch (e) {
    return "";
  }
}

function tokensEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch (e) {
    return false;
  }
}

/** A client label safe in a log line and a map key: printable ASCII, one line, 40 characters (as the relay and panel do). */
function sanitizeLabel(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[^ -~]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
}

// ---------- Arguments ----------

const USAGE = [
  "Usage: node fleet.cjs [--count N] [--port P] [--ae 2026|<path to AfterFX.exe>]",
  "       node fleet.cjs --stop [--port P] [--force]",
  "",
  "  --count N   how many hidden After Effects to start (1 to " + MAX_COUNT + ", default " + DEFAULT_COUNT + ")",
  "  --port P    the front door's port (default " + DEFAULT_FRONT_PORT + "); instances use P+1 .. P+N",
  "  --ae X      which After Effects: a year (2026) or the full path of AfterFX.exe (default: the newest installed)",
  "  --stop      stop the running fleet (the one fleet.json names; with --port, only if it is on that port)",
  "              It stops nothing while an After Effects has unsaved changes or cannot say; it lists them.",
  "  --force     with --stop: stop anyway (unsaved work in those After Effects is lost)",
  "Windows only. Never uses port " + PERSON_PORT + " (your own After Effects).",
].join("\n");

function parsePortValue(v) {
  if (!/^\d+$/.test(String(v || ""))) return null;
  const n = parseInt(v, 10);
  return n >= 1024 && n <= 65535 ? n : null;
}

/** { ok: true, opts } or { ok: false, error }; opts.help when --help was given. */
function parseArgs(argv) {
  const opts = { count: DEFAULT_COUNT, port: DEFAULT_FRONT_PORT, portGiven: false, ae: null, stop: false, force: false, help: false };
  const args = Array.isArray(argv) ? argv.slice() : [];
  for (let i = 0; i < args.length; i++) {
    let a = String(args[i]);
    let value;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) {
      value = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => {
      if (value !== undefined) return value;
      if (i + 1 >= args.length) return undefined;
      i += 1;
      return String(args[i]);
    };
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--stop") opts.stop = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--count" || a === "-n") {
      const v = take();
      if (!/^\d+$/.test(String(v || "")) || parseInt(v, 10) < 1 || parseInt(v, 10) > MAX_COUNT) {
        return { ok: false, error: "--count must be a whole number from 1 to " + MAX_COUNT + " (got " + JSON.stringify(v === undefined ? null : v) + ")" };
      }
      opts.count = parseInt(v, 10);
    } else if (a === "--port" || a === "-p") {
      const v = take();
      const n = parsePortValue(v);
      if (n === null) return { ok: false, error: "--port must be a port number from 1024 to 65535 (got " + JSON.stringify(v === undefined ? null : v) + ")" };
      opts.port = n;
      opts.portGiven = true;
    } else if (a === "--ae") {
      const v = take();
      if (v === undefined || !String(v).trim()) return { ok: false, error: "--ae needs a year (2026) or the path of AfterFX.exe" };
      opts.ae = String(v).trim();
    } else {
      return { ok: false, error: "Unknown argument " + JSON.stringify(a) + "\n\n" + USAGE };
    }
  }
  if (opts.force && !opts.stop && !opts.help) return { ok: false, error: "--force only goes with --stop" };
  if (opts.help || opts.stop) return { ok: true, opts };
  const ports = instancePortsFor(opts.port, opts.count);
  const all = [opts.port].concat(ports);
  if (all.indexOf(PERSON_PORT) >= 0) {
    return { ok: false, error: "Port " + PERSON_PORT + " belongs to your own After Effects and the fleet never uses it; pick another --port (the fleet uses " + all[0] + " to " + all[all.length - 1] + ")" };
  }
  if (ports[ports.length - 1] > 65535) return { ok: false, error: "--port " + opts.port + " with --count " + opts.count + " runs past port 65535" };
  return { ok: true, opts };
}

/** The instances' ports: front port + 1 .. N. */
function instancePortsFor(frontPort, count) {
  const out = [];
  for (let i = 1; i <= count; i++) out.push(frontPort + i);
  return out;
}

/** null on Windows; otherwise the message the fleet refuses with. */
function platformError(platform) {
  const p = platform || process.platform;
  if (p === "win32") return null;
  if (p === "darwin") {
    return "The fleet runs on Windows only: on macOS After Effects has no -m switch to start a second copy, and no -noui to start one without a window.";
  }
  return "The fleet runs on Windows only (After Effects runs on Windows and macOS, and only Windows can start hidden copies).";
}

// ---------- Finding AfterFX.exe ----------

/**
 * { ok: true, path, label } or { ok: false, error }. `ae`: null (the newest installed), a year
 * ("2026"), "beta", or the path of AfterFX.exe. deps (tests): { fs, env }.
 */
function findAfterFx(ae, deps) {
  const d = deps || {};
  const fsx = d.fs || fs;
  const env = d.env || process.env;
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  const adobeDir = path.win32.join(programFiles, "Adobe");
  const exeIn = (folder) => path.win32.join(adobeDir, folder, "Support Files", "AfterFX.exe");
  const exists = (p) => {
    try {
      return fsx.existsSync(p);
    } catch (e) {
      return false;
    }
  };
  const want = ae === null || ae === undefined ? "" : String(ae).trim();
  if (want && (/[\\/]/.test(want) || /\.exe$/i.test(want))) {
    if (!/^afterfx\.exe$/i.test(path.win32.basename(want))) {
      return { ok: false, error: "--ae must name AfterFX.exe (got " + want + ")" };
    }
    if (!exists(want)) return { ok: false, error: "No After Effects at " + want };
    return { ok: true, path: want, label: labelFromPath(want) };
  }
  if (want) {
    let folder;
    if (/^\d{4}$/.test(want)) folder = "Adobe After Effects " + want;
    else if (/^\(?beta\)?$/i.test(want)) folder = "Adobe After Effects (Beta)";
    else return { ok: false, error: "--ae must be a year such as 2026, beta, or the path of AfterFX.exe (got " + want + ")" };
    const p = exeIn(folder);
    if (!exists(p)) return { ok: false, error: "After Effects " + want + " is not installed (no " + p + ")" };
    return { ok: true, path: p, label: labelFromPath(p) };
  }
  let names = [];
  try {
    names = fsx.readdirSync(adobeDir).map(String);
  } catch (e) {
    return { ok: false, error: "No Adobe folder at " + adobeDir + "; pass --ae with the path of AfterFX.exe" };
  }
  const years = names
    .map((n) => /^Adobe After Effects (\d{4})$/.exec(n))
    .filter(Boolean)
    .map((m) => parseInt(m[1], 10))
    .sort((a, b) => b - a);
  for (const y of years) {
    const p = exeIn("Adobe After Effects " + y);
    if (exists(p)) return { ok: true, path: p, label: String(y) };
  }
  return { ok: false, error: "No After Effects found under " + adobeDir + "; pass --ae with a year or the path of AfterFX.exe" };
}

function labelFromPath(p) {
  const m = /Adobe After Effects\s*(\(Beta\)|\d{4})/i.exec(String(p || ""));
  return m ? m[1].replace(/[()]/g, "") : null;
}

// ---------- Small HTTP helpers ----------

/** True when nothing listens on 127.0.0.1:port (a listen there succeeds). */
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/** GET a JSON route of an instance: { status, body } (body null when not JSON); status 0 when it could not be reached. */
function getJson(port, route, token, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (status, body) => {
      if (done) return;
      done = true;
      resolve({ status, body });
    };
    let req;
    try {
      req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: route,
          method: "GET",
          agent: false,
          headers: { Host: "127.0.0.1:" + port, Authorization: "Bearer " + (token || "") },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            let body = null;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch (e) {}
            finish(res.statusCode || 0, body);
          });
          res.on("error", () => finish(0, null));
        }
      );
    } catch (e) {
      finish(0, null);
      return;
    }
    req.setTimeout(timeoutMs || HEALTH_TIMEOUT_MS, () => {
      finish(0, null);
      req.destroy();
    });
    req.on("error", () => finish(0, null));
    req.end();
  });
}

/** POST a JSON body to a route of an instance: { status, body } as getJson (status 0: no answer within timeoutMs). */
function postJson(port, route, token, payload, extraHeaders, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (status, body) => {
      if (done) return;
      done = true;
      resolve({ status, body });
    };
    let req;
    try {
      req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: route,
          method: "POST",
          agent: false,
          headers: Object.assign(
            { Host: "127.0.0.1:" + port, Authorization: "Bearer " + (token || ""), "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
            extraHeaders || {}
          ),
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            let body = null;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch (e) {}
            finish(res.statusCode || 0, body);
          });
          res.on("error", () => finish(0, null));
        }
      );
    } catch (e) {
      finish(0, null);
      return;
    }
    // Only this request is dropped; the fleet never abandons a call of a client (the service finishes an eval it has started).
    req.setTimeout(timeoutMs || STATUS_ASK_MS, () => {
      finish(0, null);
      req.destroy();
    });
    req.on("error", () => finish(0, null));
    req.end(payload);
  });
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function headerOf(headers, name) {
  const v = headers ? headers[name] : undefined;
  if (Array.isArray(v)) return v[0];
  return typeof v === "string" ? v : undefined;
}

function isModernMessage(msg) {
  if (!isPlainObject(msg) || !isPlainObject(msg.params) || !isPlainObject(msg.params._meta)) return false;
  return MODERN_VERSIONS.indexOf(msg.params._meta[META_VERSION]) >= 0;
}

function idOf(msg) {
  if (!isPlainObject(msg)) return null;
  const id = msg.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

// ---------- The fleet's own tool ----------

const FLEET_TOOL_DESCRIPTION =
  "This MCP is a fleet: several hidden After Effects (no window, nobody watching them) behind one front door. " +
  "Your session always runs on one of them, so the project, comp ids and undo history you build stay put; another session gets its own After Effects with its own project. " +
  "Actions: `list` shows each instance (port, pid, After Effects version, busy, how many sessions use it) and which one is yours. " +
  "`use` {port} moves this session to another instance: its project is different, so ids from before mean nothing there. " +
  "`restart` {port} restarts an instance that is stuck or blocked by a popup nobody can answer. Without `force` it refuses while a render runs (rendering), a call runs (busy), the project has unsaved changes or cannot be asked (unsaved_changes), another session uses the instance (in_use), or this session is named only by the client's name and so may be several chats (shared_session). " +
  "`force` skips all of that: the render and its output, the unsaved work and the other sessions' projects are lost, so use it only when the user has said so. " +
  "`list` also shows rendering per instance, and warns when an instance does not read popups (restart that one).";

const FLEET_TOOL = {
  name: "ae_fleet",
  description: FLEET_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "use", "restart"], description: "list, use or restart." },
      port: { type: "integer", description: "The instance's port (from list). use: required. restart: default this session's instance." },
      force: { type: "boolean", description: "restart only: restart even while a render runs, the project has unsaved changes, or other sessions use it. All of that is lost; only when the user has said so." },
    },
    required: ["action"],
    additionalProperties: false,
  },
  annotations: { title: "Fleet of hidden After Effects", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};

/** ae_get_tool_schema's entry for ae_fleet, shaped like the panel's entries. */
const FLEET_SCHEMA_ENTRY = {
  name: FLEET_TOOL.name,
  group: "fleet",
  call: "direct",
  description: FLEET_TOOL.description,
  inputSchema: FLEET_TOOL.inputSchema,
};

/** What a request asks of the fleet tool: { args } when it is ae_fleet (directly or through ae_invoke_tool), else null. */
function fleetCallOf(msg) {
  if (!isPlainObject(msg) || msg.method !== "tools/call" || !isPlainObject(msg.params)) return null;
  const p = msg.params;
  if (p.name === FLEET_TOOL.name) return { args: isPlainObject(p.arguments) ? p.arguments : {} };
  if (p.name === "ae_invoke_tool" && isPlainObject(p.arguments) && p.arguments.name === FLEET_TOOL.name) {
    return { args: isPlainObject(p.arguments.arguments) ? p.arguments.arguments : {} };
  }
  return null;
}

/** The arguments of an ae_get_tool_schema call, asked directly or through ae_invoke_tool; null when the call is something else. */
function schemaArgsOf(msg) {
  if (!isPlainObject(msg) || msg.method !== "tools/call" || !isPlainObject(msg.params)) return null;
  const p = msg.params;
  if (p.name === "ae_get_tool_schema") return isPlainObject(p.arguments) ? p.arguments : {};
  if (p.name === "ae_invoke_tool" && isPlainObject(p.arguments) && p.arguments.name === "ae_get_tool_schema") {
    return isPlainObject(p.arguments.arguments) ? p.arguments.arguments : {};
  }
  return null;
}

/** For ae_get_tool_schema (directly or through ae_invoke_tool) naming ae_fleet: { only: true } (answer here) or { only: false, rest } (the other names, for the panel); else null. */
function schemaAskOf(msg) {
  const a = schemaArgsOf(msg);
  if (!a) return null;
  const wanted = [];
  if (typeof a.name === "string") wanted.push(a.name);
  if (Array.isArray(a.names)) for (const n of a.names) if (typeof n === "string" && wanted.indexOf(n) < 0) wanted.push(n);
  if (wanted.indexOf(FLEET_TOOL.name) < 0) return null;
  const rest = wanted.filter((n) => n !== FLEET_TOOL.name);
  return rest.length === 0 ? { only: true } : { only: false, rest };
}

/** A tools/call result in the era's envelope (2026-07-28 results carry resultType and the server's identity). */
function toolResult(id, data, isError, modern) {
  let result = { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data) }] };
  if (isError) result.isError = true;
  if (modern) result = Object.assign({}, result, { resultType: "complete", _meta: { [META_SERVER_INFO]: SERVER_INFO } });
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function clock(ms) {
  const d = new Date(ms);
  const pad = (n) => (n < 10 ? "0" + n : String(n));
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

// ---------- The fleet ----------

/**
 * The instances and the front door. Everything the outside world does goes through `deps`, so the
 * logic runs in tests with fake After Effects (local HTTP servers):
 *   launch(port, env) -> { pid, kill(), on("exit", cb) }   (an EventEmitter-like child)
 *   readToken() -> string                                     (the token file, "" when none)
 *   portFree(port) -> Promise<boolean>
 *   log(line), now(), statusPath (null: no fleet.json), and the timings in `timing`.
 */
class Fleet {
  constructor(opts) {
    this.frontPort = opts.frontPort;
    // identity: { startMs, id } of this fleet process, written to fleet.json so a later reader can tell this process
    // from another one that holds the same pid after a reboot or a crash.
    // endLeftoverEngines(port, fromMs, toMs): see leftoverEngineSweeper; null (tests, by default) looks for none.
    // removeMirror(port): see mirrorRemover; null (tests, by default) removes nothing.
    this.deps = Object.assign(
      { log: () => {}, now: Date.now, portFree, statusPath: null, aePath: null, aeLabel: null, identity: null, endLeftoverEngines: null, removeMirror: null },
      opts.deps || {}
    );
    /** Clean-ups still running after an instance exited (engine sweep, then its aerender mirror); stop() waits for them. */
    this.sweeps = new Set();
    /** Sweeps to run again because a job's aerender was still rendering: "port:fromMs" -> { timer, port, fromMs, toMs }. */
    this.resweeps = new Map();
    this.timing = Object.assign(
      {
        healthEveryMs: HEALTH_EVERY_MS,
        healthStartingEveryMs: HEALTH_STARTING_EVERY_MS,
        healthTimeoutMs: HEALTH_TIMEOUT_MS,
        statusAskMs: STATUS_ASK_MS,
        startTimeoutMs: START_TIMEOUT_MS,
        waitReadyMs: WAIT_READY_MS,
        backoffMs: BACKOFF_MS,
        maxFailures: MAX_FAILURES,
        stableMs: STABLE_MS,
        activeSessionMs: ACTIVE_SESSION_MS,
        forgetSessionMs: FORGET_SESSION_MS,
        exitGraceMs: 2000,
        engineResweepMs: ENGINE_RESWEEP_MS,
      },
      opts.timing || {}
    );
    this.instances = new Map();
    for (const port of opts.instancePorts) {
      this.instances.set(port, {
        port,
        pid: null,
        child: null,
        state: "stopped",
        generation: 0,
        startedAt: null,
        readyAt: null,
        exitedAt: null,
        lastExit: null,
        failures: 0,
        restarts: 0,
        busy: false,
        rendering: false,
        popupsScoped: null,
        queueDepth: 0,
        aeVersion: null,
        servicePid: null,
        prevServicePid: null,
        previousSeen: false,
        token: "",
        inFlight: 0,
        waiters: [],
        exitWaiters: [],
        restartTimer: null,
        manualRestart: false,
        polling: false,
      });
    }
    this.sessions = new Map();
    this.sessionCounter = 0;
    this.server = null;
    this.stopping = false;
    this.healthTimer = null;
    this.startedAt = this.deps.now();
  }

  log(msg) {
    try {
      this.deps.log("[" + clock(this.deps.now()) + "] " + msg);
    } catch (e) {}
  }

  // ----- Lifecycle -----

  /** Refuses ports in use, opens the front door, then starts every instance. Resolves once the front door listens. */
  async start() {
    const ports = [this.frontPort].concat(Array.from(this.instances.keys()));
    for (const p of ports) {
      if (p === PERSON_PORT) throw new Error("Port " + PERSON_PORT + " belongs to your own After Effects; the fleet never uses it");
      if (!(await this.deps.portFree(p))) throw new Error("Port " + p + " is already in use on 127.0.0.1; pick another --port or stop what uses it");
    }
    await this.listen();
    this.scheduleHealth(0);
    const list = Array.from(this.instances.values());
    if (!this.deps.readToken()) {
      // No token yet: the first service writes it. Start one alone so two services do not write different tokens.
      this.log("No token file yet: starting one After Effects first so it writes the token");
      this.spawn(list[0]);
      await this.waitFor(() => this.deps.readToken() !== "" || this.stopping, this.timing.startTimeoutMs);
      for (const inst of list.slice(1)) this.spawn(inst);
    } else {
      for (const inst of list) this.spawn(inst);
    }
    this.writeStatus();
  }

  listen() {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          this.log("Request failed: " + (err && err.message ? err.message : String(err)));
          if (!res.headersSent) this.sendJson(res, 500, { ok: false, error: { kind: "internal", message: "Fleet error" } });
          else if (!res.writableEnded) res.end();
        });
      });
      // Calls never time out (renders take minutes): no socket or request timeout. Only the headers must arrive
      // within 60 s, and connections are capped, so an idle client cannot hold the door open.
      srv.requestTimeout = 0;
      srv.headersTimeout = 60000;
      srv.timeout = 0;
      srv.maxConnections = 256;
      srv.once("error", reject);
      srv.listen(this.frontPort, "127.0.0.1", () => {
        srv.removeListener("error", reject);
        srv.on("error", (err) => this.log("Front door error: " + err.message));
        this.server = srv;
        this.log("Front door listening on http://127.0.0.1:" + this.frontPort + "/mcp");
        resolve();
      });
    });
  }

  waitFor(cond, ms) {
    return new Promise((resolve) => {
      const t0 = this.deps.now();
      const tick = () => {
        if (cond()) return resolve(true);
        if (this.deps.now() - t0 >= ms) return resolve(false);
        setTimeout(tick, 250);
      };
      tick();
    });
  }

  envFor(port) {
    return {
      CHROMA_AE_MCP_PORT: String(port),
      CHROMA_AE_MCP_INSTANCE: String(port),
      CHROMA_AE_MCP_HEADLESS: "1",
    };
  }

  spawn(inst) {
    if (this.stopping || inst.child) return;
    if (inst.restartTimer) {
      clearTimeout(inst.restartTimer);
      inst.restartTimer = null;
    }
    inst.generation += 1;
    inst.state = "starting";
    inst.startedAt = this.deps.now();
    inst.readyAt = null;
    inst.busy = false;
    inst.rendering = false;
    inst.popupsScoped = null;
    // The service of the generation before this one (kept across starts that never got ready): an answer on /health
    // from it is not this start's After Effects (see pollOne).
    if (inst.servicePid) inst.prevServicePid = inst.servicePid;
    inst.servicePid = null;
    inst.previousSeen = false;
    inst.token = "";
    let child;
    try {
      child = this.deps.launch(inst.port, this.envFor(inst.port));
    } catch (err) {
      this.log("Port " + inst.port + ": could not start After Effects: " + (err && err.message ? err.message : String(err)));
      this.onExit(inst, null, { code: null, signal: null, error: err });
      return;
    }
    inst.child = child;
    inst.pid = typeof child.pid === "number" ? child.pid : null;
    this.log("Port " + inst.port + ": started After Effects pid " + inst.pid + " (start " + inst.generation + ")");
    child.on("exit", (code, signal) => this.onExit(inst, child, { code, signal }));
    child.on("error", (err) => {
      // spawn failures arrive here without an exit on some Node versions.
      if (inst.child === child && (child.exitCode === null || child.exitCode === undefined) && child.pid === undefined) {
        this.onExit(inst, child, { code: null, signal: null, error: err });
      }
    });
    this.scheduleHealth(0);
    this.writeStatus();
  }

  onExit(inst, child, info) {
    if (child !== null && inst.child !== child) return;
    inst.child = null;
    const pid = inst.pid;
    inst.pid = null;
    inst.exitedAt = this.deps.now();
    // Before a restart below sets a new start time: the window is the After Effects that just exited.
    this.sweepEngines(inst.port, pid !== null ? inst.startedAt : null, pid !== null ? inst.exitedAt : null);
    inst.lastExit = { at: inst.exitedAt, code: info.code === undefined ? null : info.code, signal: info.signal || null };
    inst.busy = false;
    inst.rendering = false;
    const exitWaiters = inst.exitWaiters.splice(0);
    for (const w of exitWaiters) w();
    const why = info.error ? info.error.message : "code " + info.code + (info.signal ? ", " + info.signal : "");
    if (this.stopping || inst.state === "stopped") {
      inst.state = "stopped";
      this.settleWaiters(inst, false);
      this.writeStatus();
      return;
    }
    if (inst.manualRestart) {
      inst.manualRestart = false;
      inst.failures = 0;
      inst.restarts += 1;
      this.log("Port " + inst.port + ": After Effects pid " + pid + " stopped for a restart");
      this.spawn(inst);
      return;
    }
    const wasStable = inst.readyAt !== null && inst.exitedAt - inst.readyAt >= this.timing.stableMs;
    inst.failures = wasStable ? 1 : inst.failures + 1;
    if (inst.failures >= this.timing.maxFailures) {
      inst.state = "failed";
      this.log("Port " + inst.port + ": After Effects pid " + pid + " exited (" + why + "); " + inst.failures + " failed starts in a row, so the fleet stops restarting it (ae_fleet restart tries again)");
      this.settleWaiters(inst, false);
      this.writeStatus();
      return;
    }
    const backoff = this.timing.backoffMs[Math.min(inst.failures - 1, this.timing.backoffMs.length - 1)];
    inst.state = "restarting";
    inst.restarts += 1;
    this.log("Port " + inst.port + ": After Effects pid " + pid + " exited (" + why + "); restarting in " + Math.round(backoff / 1000) + " s");
    inst.restartTimer = setTimeout(() => {
      inst.restartTimer = null;
      this.spawn(inst);
    }, backoff);
    this.writeStatus();
  }

  settleWaiters(inst, ready) {
    const ws = inst.waiters.splice(0);
    for (const w of ws) {
      clearTimeout(w.timer);
      w.resolve(ready);
    }
  }

  /** Resolves true once the instance is ready, false when it fails, stops or `ms` passes. */
  waitReady(inst, ms) {
    if (inst.state === "ready") return Promise.resolve(true);
    if (inst.state === "failed" || this.stopping) return Promise.resolve(false);
    return new Promise((resolve) => {
      const w = { resolve, timer: null };
      w.timer = setTimeout(() => {
        const i = inst.waiters.indexOf(w);
        if (i >= 0) inst.waiters.splice(i, 1);
        resolve(inst.state === "ready");
      }, ms);
      inst.waiters.push(w);
    });
  }

  waitExit(inst, ms) {
    if (!inst.child) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const fin = (v) => {
        if (done) return;
        done = true;
        resolve(v);
      };
      inst.exitWaiters.push(() => fin(true));
      setTimeout(() => fin(!inst.child), ms);
    });
  }

  scheduleHealth(ms) {
    if (this.stopping) return;
    if (this.healthTimer) clearTimeout(this.healthTimer);
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null;
      this.pollHealth()
        .catch((err) => this.log("Health check failed: " + (err && err.message ? err.message : String(err))))
        .then(() => {
          const starting = Array.from(this.instances.values()).some((i) => i.state === "starting");
          this.scheduleHealth(starting ? this.timing.healthStartingEveryMs : this.timing.healthEveryMs);
        });
    }, ms);
  }

  async pollHealth() {
    const jobs = [];
    for (const inst of this.instances.values()) {
      if (!inst.child || inst.polling) continue;
      jobs.push(this.pollOne(inst));
    }
    await Promise.all(jobs);
  }

  async pollOne(inst) {
    inst.polling = true;
    const gen = inst.generation;
    try {
      const token = inst.state === "ready" && inst.token ? inst.token : this.deps.readToken();
      const r = await getJson(inst.port, "/health", token, this.timing.healthTimeoutMs);
      if (inst.generation !== gen || !inst.child) return;
      const b = r.body;
      let answered = r.status === 200 && !!b && b.ok === true;
      // After a crash the old CEP engine can go on answering /health for a while. Until the answer is from a service
      // that cannot be the previous one, this start is still starting and no call is forwarded to it.
      if (answered && inst.state === "starting" && this.isPreviousService(inst, b)) {
        answered = false;
        if (!inst.previousSeen) {
          inst.previousSeen = true;
          this.log("Port " + inst.port + ": /health is still answered by the service of the After Effects before this start; waiting for the new one");
        }
      }
      if (answered) {
        inst.busy = b.busy === true;
        const wasRendering = inst.rendering;
        inst.rendering = renderingFrom(b);
        inst.popupsScoped = typeof b.popupsScoped === "boolean" ? b.popupsScoped : null;
        // fleet.json shows rendering, so a change is written (a start becoming ready writes it below).
        if (inst.state === "ready" && wasRendering !== inst.rendering) this.writeStatus();
        inst.queueDepth = typeof b.queueDepth === "number" ? b.queueDepth : 0;
        if (typeof b.aeVersion === "string" && b.aeVersion !== "unknown") inst.aeVersion = b.aeVersion;
        if (b.instance && typeof b.instance.pid === "number") inst.servicePid = b.instance.pid;
        if (inst.state === "starting") {
          inst.state = "ready";
          inst.readyAt = this.deps.now();
          inst.token = token;
          this.log("Port " + inst.port + ": ready in " + Math.round((inst.readyAt - inst.startedAt) / 1000) + " s (After Effects " + (inst.aeVersion || "?") + ", pid " + inst.pid + ")");
          if (inst.popupsScoped === false) this.log("Port " + inst.port + ": this instance could not find its own After Effects process, so it neither reads nor answers popups (ae_fleet restart brings that back)");
          this.settleWaiters(inst, true);
          this.writeStatus();
        }
        return;
      }
      if (inst.state === "starting" && this.deps.now() - inst.startedAt > this.timing.startTimeoutMs) {
        this.log("Port " + inst.port + ": no answer on /health after " + Math.round(this.timing.startTimeoutMs / 1000) + " s; stopping that After Effects to try again");
        this.killChild(inst);
      }
      // A ready instance that misses a /health is not taken for dead (a long script can hold it): only its exit is.
    } finally {
      inst.polling = false;
    }
  }

  /**
   * True when a /health answer can be the service of an earlier start, not this one. /health's `instance` block
   * carries the service's own pid (a CEP engine, new with every After Effects) and its start time: the answer is
   * the previous one's when it has the pid recorded for the previous start, or a start time before this start was
   * launched (the new service starts after its After Effects does).
   */
  isPreviousService(inst, body) {
    const info = body && isPlainObject(body.instance) ? body.instance : null;
    if (!info) return false;
    if (typeof info.pid === "number" && inst.prevServicePid !== null && info.pid === inst.prevServicePid) return true;
    const at = typeof info.started_at === "string" ? Date.parse(info.started_at) : NaN;
    return Number.isFinite(at) && inst.startedAt !== null && at < inst.startedAt;
  }

  /**
   * After an instance's After Effects exited (a stop, a restart or a crash): ends the AfterFX.com engines that its
   * aerender jobs left running, which taskkill /T cannot reach (leftoverEngines says why and which), then removes its
   * aerender mirror (removeMirror). The mirror goes after the sweep because an engine that is about to be ended still
   * has it open. fromMs..toMs is when that After Effects ran (not numbers: no sweep, only the mirror). stop() waits
   * for both. An engine whose aerender is still rendering (r.waiting: a crash leaves aerender running) is looked for
   * again every engineResweepMs, until that aerender has finished; the mirror stays until then, and goes after the
   * look that finds no such engine (a stop removes it after its last look, which leaves it if an aerender still runs).
   * again: this is such a later look. Returns the tracked promise; never rejects.
   */
  sweepEngines(port, fromMs, toMs, again) {
    const sweep = this.deps.endLeftoverEngines;
    const canSweep = typeof sweep === "function" && typeof fromMs === "number" && typeof toMs === "number";
    const p = Promise.resolve()
      .then(() => (canSweep ? sweep(port, fromMs, toMs) : null))
      .then(
        (r) => {
          for (const e of (r && Array.isArray(r.ended) && r.ended) || []) {
            this.log("Port " + port + ": ended AfterFX.com engine pid " + e.pid + ", which aerender job " + e.job_id + " left running");
          }
          if (r && r.problem) this.log("Port " + port + ": " + r.problem);
          const waiting = (r && Array.isArray(r.waiting) && r.waiting) || [];
          if (waiting.length) {
            const jobs = waiting.map((w) => w.job_id).join(", ");
            if (!this.stopping) {
              if (!again) this.log("Port " + port + ": aerender job " + jobs + " is still rendering although its After Effects exited; its AfterFX.com engine is ended once it finishes");
              this.scheduleResweep(port, fromMs, toMs);
              return true;
            } else if (again) {
              this.log("Port " + port + ": aerender job " + jobs + " was still rendering when the fleet stopped, so its AfterFX.com engine was not ended");
            }
          }
          return false;
        },
        (err) => {
          this.log("Port " + port + ": looking for AfterFX.com engines its aerender jobs left failed: " + (err && err.message ? err.message : String(err)));
          return false;
        }
      )
      .then((waiting) => (waiting ? undefined : this.removeMirror(port)))
      .then((held) => {
        // An aerender of the instance still runs (it holds the mirror): look again in a while, as for a waiting engine.
        if (held === true && canSweep && !this.stopping) this.scheduleResweep(port, fromMs, toMs);
        this.sweeps.delete(p);
      });
    this.sweeps.add(p);
    return p;
  }

  /**
   * Removes the instance's aerender mirror, which the killed service could not take down. It stays when a newer After
   * Effects runs on the port (a restart: that one may be rendering in it, and its service removes it itself later), and
   * when an aerender of the instance still runs (removeMirror says so: resolves true then). The child check and the removal run in the same
   * tick, and the removal is synchronous, so a start cannot fall between them. A problem is one log line; never rejects.
   */
  removeMirror(port) {
    const remove = this.deps.removeMirror;
    if (typeof remove !== "function") return Promise.resolve(false);
    return Promise.resolve()
      .then(() => {
        const inst = this.instances.get(port);
        if (inst && inst.child) return null;
        return remove(port);
      })
      .then(
        (r) => {
          const left = r && Array.isArray(r.left) ? r.left : [];
          if (left.length) this.log("Port " + port + ": could not remove all of aerender-mirror, left: " + left[0] + (left.length > 1 ? " (and " + (left.length - 1) + " more)" : ""));
          return !!(r && r.held === true);
        },
        (err) => {
          this.log("Port " + port + ": could not remove aerender-mirror: " + (err && err.message ? err.message : String(err)));
          return false;
        }
      );
  }

  /** Looks for the engines of that exited After Effects again in engineResweepMs (once per port and start). */
  scheduleResweep(port, fromMs, toMs) {
    const key = port + ":" + fromMs;
    if (this.resweeps.has(key)) return;
    const timer = setTimeout(() => {
      this.resweeps.delete(key);
      if (!this.stopping) this.sweepEngines(port, fromMs, toMs, true);
    }, this.timing.engineResweepMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    this.resweeps.set(key, { timer, port, fromMs, toMs });
  }

  killChild(inst) {
    const child = inst.child;
    if (!child) return;
    try {
      // The real launcher ends the whole tree (After Effects and its CEP engines); otherwise the child's own handle.
      if (typeof child.killTree === "function") child.killTree();
      else child.kill();
    } catch (e) {
      this.log("Port " + inst.port + ": could not stop pid " + inst.pid + ": " + e.message);
    }
  }

  /** Stops every instance it started (by its own handle) and closes the front door. */
  async stop(reason) {
    if (this.stopping) return;
    this.stopping = true;
    this.log("Stopping the fleet" + (reason ? " (" + reason + ")" : ""));
    if (this.healthTimer) clearTimeout(this.healthTimer);
    if (this.server) {
      try {
        if (typeof this.server.closeAllConnections === "function") this.server.closeAllConnections();
        this.server.close();
      } catch (e) {}
    }
    const services = [];
    for (const inst of this.instances.values()) {
      if (inst.restartTimer) clearTimeout(inst.restartTimer);
      inst.restartTimer = null;
      this.settleWaiters(inst, false);
      if (inst.child) {
        if (inst.servicePid) services.push(inst.servicePid);
        this.log("Port " + inst.port + ": stopping After Effects pid " + inst.pid);
        this.killChild(inst);
      } else {
        inst.state = "stopped";
      }
    }
    await Promise.all(Array.from(this.instances.values()).map((inst) => this.waitExit(inst, 15000)));
    for (const inst of this.instances.values()) inst.state = "stopped";
    // Engines that aerender jobs left are ended before the fleet exits: nothing else would end them. One last look for
    // those whose aerender was still rendering at an earlier exit.
    for (const r of Array.from(this.resweeps.values())) {
      clearTimeout(r.timer);
      this.sweepEngines(r.port, r.fromMs, r.toMs, true);
    }
    this.resweeps.clear();
    if (this.sweeps.size) await Promise.all(Array.from(this.sweeps));
    // Their CEP engines exit by themselves once After Effects is gone; say so if one lingers.
    if (this.deps.processAlive && services.length) {
      await this.waitFor(() => services.every((pid) => !this.deps.processAlive(pid)), 10000);
      const left = services.filter((pid) => this.deps.processAlive(pid));
      if (left.length) this.log("CEP engine pid " + left.join(", ") + " still running after its After Effects stopped");
    }
    this.removeStatus();
    this.log("Fleet stopped");
  }

  /** Restart on request (ae_fleet restart): no backoff, failures cleared. Resolves when it is ready again (or not). */
  async restartInstance(inst) {
    const gen = inst.generation;
    if (inst.child) {
      inst.manualRestart = true;
      this.killChild(inst);
    } else {
      inst.failures = 0;
      inst.restarts += 1;
      this.spawn(inst);
    }
    // Let the old After Effects exit and the new one start (a new generation) before waiting for ready:
    // the kill lands asynchronously, so until then the old child is still set and still "ready".
    await this.waitFor(() => inst.generation !== gen || this.stopping || inst.state === "failed", 30000);
    if (inst.generation === gen) {
      // The old After Effects did not exit: a later crash must count as a crash, not as this restart.
      inst.manualRestart = false;
      return { ok: false, waitedMs: 0 };
    }
    const t0 = this.deps.now();
    const ok = await this.waitReady(inst, this.timing.waitReadyMs);
    return { ok, waitedMs: this.deps.now() - t0 };
  }

  // ----- Status file -----

  statusData() {
    const identity = this.deps.identity;
    return {
      fleet_pid: process.pid,
      fleet_start_ms: identity && typeof identity.startMs === "number" ? identity.startMs : undefined,
      fleet_id: identity && identity.id ? identity.id : undefined,
      front_port: this.frontPort,
      started_at: new Date(this.startedAt).toISOString(),
      after_effects: this.deps.aePath || null,
      instances: Array.from(this.instances.values()).map((i) => ({
        port: i.port,
        pid: i.pid,
        state: i.state,
        start: i.generation,
        restarts: i.restarts,
        rendering: i.rendering === true,
        popups_read: i.popupsScoped !== false,
        ae_version: i.aeVersion,
        started_at: i.startedAt ? new Date(i.startedAt).toISOString() : null,
        ready_at: i.readyAt ? new Date(i.readyAt).toISOString() : null,
      })),
      written_at: new Date(this.deps.now()).toISOString(),
    };
  }

  writeStatus() {
    const p = this.deps.statusPath;
    if (!p || this.stopping) return;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
      const tmp = p + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.statusData(), null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, p);
    } catch (e) {
      this.log("Could not write " + p + ": " + e.message);
    }
  }

  removeStatus() {
    const p = this.deps.statusPath;
    if (!p) return;
    try {
      const cur = JSON.parse(fs.readFileSync(p, "utf8"));
      const id = this.deps.identity && this.deps.identity.id;
      if (cur && cur.fleet_pid === process.pid && (!id || cur.fleet_id === id)) fs.unlinkSync(p);
    } catch (e) {}
  }

  // ----- Sessions -----

  uniqueSessions() {
    return Array.from(new Set(this.sessions.values()));
  }

  /**
   * Whether a session counts on an instance (its load, and the restart guard): seen recently, or one that ran a tool
   * on the instance's current After Effects (gen matches), which keeps counting until it is forgotten or ends.
   */
  sessionCounts(s, inst, now) {
    if (s.port === null || !inst || s.port !== inst.port) return false;
    if (now - s.lastSeen <= this.timing.activeSessionMs) return true;
    return s.gens[inst.port] === inst.generation && now - s.lastSeen <= this.timing.forgetSessionMs;
  }

  activeSessionsOn(port, except) {
    const now = this.deps.now();
    const inst = this.instances.get(port);
    return this.uniqueSessions().filter((s) => s !== except && this.sessionCounts(s, inst, now));
  }

  /** Forgets sessions unseen for forgetSessionMs (a client that never sends DELETE leaves its session behind). */
  forgetIdleSessions() {
    const now = this.deps.now();
    for (const s of this.uniqueSessions()) {
      if (now - s.lastSeen > this.timing.forgetSessionMs) for (const k of s.keys) this.sessions.delete(k);
    }
  }

  newSession(kind, label) {
    this.forgetIdleSessions();
    this.sessionCounter += 1;
    return { n: this.sessionCounter, kind, label: label || "", shared: false, port: null, gens: {}, keys: [], createdAt: this.deps.now(), lastSeen: this.deps.now() };
  }

  bindKey(session, key) {
    this.sessions.set(key, session);
    if (session.keys.indexOf(key) < 0) session.keys.push(key);
  }

  /** The instance for a new session: fewest active sessions, then ready and not busy, then the lowest port. */
  choose() {
    const now = this.deps.now();
    const counts = new Map();
    for (const s of this.uniqueSessions()) {
      if (s.port !== null && this.sessionCounts(s, this.instances.get(s.port), now)) counts.set(s.port, (counts.get(s.port) || 0) + 1);
    }
    const candidates = Array.from(this.instances.values()).filter((i) => i.state !== "failed" && i.state !== "stopped");
    if (!candidates.length) return null;
    const free = (i) => (i.state === "ready" && !i.busy && i.inFlight === 0 ? 0 : i.state === "ready" ? 1 : 2);
    candidates.sort((a, b) => (counts.get(a.port) || 0) - (counts.get(b.port) || 0) || free(a) - free(b) || a.port - b.port);
    return candidates[0];
  }

  /** How a request names its session: X-Chroma-Session, else the client label (header, else _meta clientInfo.name). */
  fallbackKey(headers, msg) {
    const hdr = sanitizeLabel(headerOf(headers, SESSION_HEADER) || "");
    if (hdr) return { key: "session:" + hdr, label: hdr };
    let label = sanitizeLabel(headerOf(headers, CLIENT_HEADER) || "");
    if (!label) {
      const one = Array.isArray(msg) ? msg[0] : msg;
      const meta = isPlainObject(one) && isPlainObject(one.params) && isPlainObject(one.params._meta) ? one.params._meta : null;
      const info = meta && isPlainObject(meta[META_CLIENT_INFO]) ? meta[META_CLIENT_INFO] : null;
      label = info ? sanitizeLabel(info.name) : "";
    }
    return { key: "client:" + (label || "(unnamed)"), label: label || "(unnamed)" };
  }

  // ----- HTTP -----

  sendJson(res, status, body, extraHeaders) {
    if (res.headersSent || res.writableEnded) return;
    const text = JSON.stringify(body);
    res.writeHead(status, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(text) }, extraHeaders || {}));
    res.end(text);
  }

  readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let total = 0;
      let over = false;
      req.on("data", (c) => {
        if (over) return;
        total += c.length;
        if (total > MAX_BODY_BYTES) {
          // Answered at once (413, then the connection is closed), not after reading the rest.
          over = true;
          chunks.length = 0;
          resolve(null);
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(over ? null : Buffer.concat(chunks)));
      req.on("error", () => resolve(null));
    });
  }

  async handle(req, res) {
    const headers = req.headers || {};
    // A client can go away while its call waits (for the body, or for an instance to start): nothing is then sent.
    let clientGone = false;
    res.on("close", () => {
      if (!res.writableEnded) clientGone = true;
    });
    // The same gate as the panel service: no browsers, only 127.0.0.1:<port>, and the token.
    if (headers.origin !== undefined) {
      return this.sendJson(res, 403, { ok: false, error: { kind: "forbidden", message: "Requests carrying an Origin header are rejected" } });
    }
    const expectedHost = "127.0.0.1:" + this.frontPort;
    if (headers.host !== expectedHost) {
      return this.sendJson(res, 403, { ok: false, error: { kind: "forbidden", message: "Host header must be " + expectedHost } });
    }
    const auth = headerOf(headers, "authorization") || "";
    const token = this.deps.readToken();
    const given = auth.slice(0, 7) === "Bearer " ? auth.slice(7).trim() : "";
    if (!token || !tokensEqual(given, token)) {
      return this.sendJson(res, 401, { ok: false, error: { kind: "auth", message: "Missing or invalid Bearer token" } });
    }
    const url = String(req.url || "/").split("?")[0];
    const method = String(req.method || "GET").toUpperCase();

    if (url === "/health" && method === "GET") {
      return this.sendJson(res, 200, { ok: true, fleet: true, front_port: this.frontPort, instances: this.instanceList(null) });
    }
    if (url === "/fleet/stop" && method === "POST") {
      const raw = await this.readBody(req);
      let ask = null;
      try {
        ask = raw ? JSON.parse(raw.toString("utf8")) : null;
      } catch (e) {}
      // The id --stop read from fleet.json: another fleet on this port (it has another id) is not the one asked.
      const myId = this.deps.identity && this.deps.identity.id;
      if (isPlainObject(ask) && typeof ask.fleet_id === "string" && myId && ask.fleet_id !== myId) {
        return this.sendJson(res, 409, { ok: false, stopping: false, error: { kind: "wrong_fleet", message: "This fleet is not the one fleet.json names" } });
      }
      // Without force a stop that would end a render or lose unsaved work (or that cannot tell) stops nothing and says which.
      if (!(isPlainObject(ask) && ask.force === true)) {
        const left = await this.unsavedReport();
        if (left.length) {
          this.log("Stop refused: " + left.map(unsavedLine).join("; "));
          return this.sendJson(res, 409, {
            ok: false,
            stopping: false,
            error: {
              kind: left.some((u) => u.state === "rendering") ? "rendering" : "unsaved_changes",
              message: "Nothing was stopped: " + left.map(unsavedLine).join("; ") + ". " + stopAdvice(left),
            },
            instances: left,
          });
        }
      }
      this.sendJson(res, 200, { ok: true, stopping: true });
      setImmediate(() => {
        if (typeof this.onStopRequest === "function") this.onStopRequest();
        else this.stop("stop requested");
      });
      return;
    }
    if (url !== "/mcp") {
      return this.sendJson(res, 404, { ok: false, error: { kind: "not_found", message: "Route not found" } });
    }
    if (method === "DELETE") {
      const sid = headerOf(headers, MCP_SESSION_HEADER);
      const sess = sid ? this.sessions.get("sid:" + sid) : undefined;
      if (!sess) return this.sendJson(res, 404, rpcError(null, -32001, "Session not found"));
      this.sessions.delete("sid:" + sid);
      sess.keys = sess.keys.filter((k) => k !== "sid:" + sid);
      this.log("Session " + sess.n + " ended (DELETE) on port " + sess.port);
      res.writeHead(200, { "Content-Length": 0 });
      return res.end();
    }
    if (method !== "POST") {
      return this.sendJson(res, 405, rpcError(null, -32600, "Method Not Allowed. Use POST /mcp."), { Allow: "POST, DELETE" });
    }

    const body = await this.readBody(req);
    if (body === null) {
      // The rest of the body is read and dropped, so the client sees the 413. Node closes the socket as soon as a
      // "Connection: close" reply is finished (destroySoon); with the client's body still arriving that close resets the
      // connection (always on Windows, now and then elsewhere) and the 413 is lost. So that close is held back: the socket
      // is ended once the body has been read, and one still sending 10 s later is cut off. Only a client that passed the
      // token check gets this far.
      const sock = req.socket;
      let closed = false;
      const closeNow = (hard) => {
        if (closed) return;
        closed = true;
        clearTimeout(cut);
        if (hard) req.destroy();
        else if (sock && !sock.destroyed) sock.end();
      };
      const cut = setTimeout(() => closeNow(true), 10000);
      if (sock) sock.destroySoon = function () {};
      req.on("end", () => closeNow(false));
      req.on("close", () => closeNow(true));
      req.on("error", () => closeNow(true));
      return this.sendJson(res, 413, { ok: false, error: { kind: "invalid_request", message: "Request body too large" } }, { Connection: "close" });
    }
    let msg;
    try {
      msg = JSON.parse(body.toString("utf8"));
    } catch (e) {
      msg = undefined;
    }
    const single = isPlainObject(msg) ? msg : null;
    const modern = isModernMessage(single);
    const reqId = idOf(single);

    // Which session.
    let session;
    let viaClientKey = false;
    let newSid = null;
    const sid = headerOf(headers, MCP_SESSION_HEADER);
    const isInitialize = !!single && single.method === "initialize" && single.id !== undefined && !modern;
    if (sid && !isInitialize) {
      session = this.sessions.get("sid:" + sid);
      if (!session) {
        return this.sendJson(res, 404, rpcError(reqId, -32001, "Session not found: this fleet has no session " + sanitizeLabel(sid) + " (the fleet was restarted or the session ended). Initialize again."));
      }
    } else if (isInitialize) {
      // A new legacy session. With X-Chroma-Session it joins that session (so a reconnect stays on its After Effects).
      const hdr = sanitizeLabel(headerOf(headers, SESSION_HEADER) || "");
      const label = sanitizeLabel(headerOf(headers, CLIENT_HEADER) || "") || (isPlainObject(single.params) && isPlainObject(single.params.clientInfo) ? sanitizeLabel(single.params.clientInfo.name) : "");
      session = hdr ? this.sessions.get("session:" + hdr) : undefined;
      if (!session) {
        session = this.newSession("legacy", hdr || label);
        if (hdr) this.bindKey(session, "session:" + hdr);
        // A client that never sends the Mcp-Session-Id back (the stdio relay) is then found by its label.
        else if (!this.sessions.has("client:" + (label || "(unnamed)"))) this.bindKey(session, "client:" + (label || "(unnamed)"));
      }
      newSid = crypto.randomBytes(16).toString("hex");
    } else {
      const k = this.fallbackKey(headers, msg);
      session = this.sessions.get(k.key);
      if (!session) {
        session = this.newSession(modern ? "modern" : "label", k.label);
        this.bindKey(session, k.key);
      }
      // Named by the client label alone: any number of chats of that client (or, with no name, of any client) land here.
      viaClientKey = k.key.indexOf("client:") === 0;
    }
    session.lastSeen = this.deps.now();
    // Shared: named only by the client label, or the relay says its client serves several chats through one process
    // (X-Chroma-Session-Shared: 1). It follows the latest request, so a session that began before the relay knew its
    // client's name stops being shared once requests arrive without the header.
    session.shared = viaClientKey || String(headerOf(headers, SHARED_HEADER) || "").trim() === "1";

    // An explicit pick.
    const pick = headerOf(headers, INSTANCE_HEADER);
    if (pick !== undefined && String(pick).trim() !== "") {
      const port = parsePortValue(String(pick).trim());
      const target = port !== null ? this.instances.get(port) : undefined;
      if (!target) {
        return this.sendJson(res, 400, rpcError(reqId, -32602, "X-Chroma-Instance names no instance of this fleet: " + sanitizeLabel(String(pick)) + ". Instances: " + Array.from(this.instances.keys()).join(", ")));
      }
      if (session.port !== target.port) {
        session.port = target.port;
        this.log("Session " + session.n + " moved to port " + target.port + " (X-Chroma-Instance)");
      }
    }
    if (session.port === null) {
      const inst = this.choose();
      if (!inst) {
        return this.sendJson(res, 503, rpcError(reqId, -32603, "No After Effects of this fleet is running (every instance failed to start). See the fleet's console."));
      }
      session.port = inst.port;
      this.log("Session " + session.n + (session.label ? " (" + session.label + ")" : "") + " -> port " + inst.port);
    }
    if (newSid) this.bindKey(session, "sid:" + newSid);
    const sessionHeaders = newSid ? { "Mcp-Session-Id": newSid } : {};

    // The fleet's own tool, answered here.
    if (Array.isArray(msg) && msg.some((m) => fleetCallOf(m) || schemaAskOf(m))) {
      return this.sendJson(res, 400, rpcError(null, -32600, "Send ae_fleet on its own, not in a JSON-RPC batch"));
    }
    const fleetCall = fleetCallOf(single);
    if (fleetCall && single.id === undefined) {
      // A notification gets no answer, and an ae_fleet notification does nothing.
      res.writeHead(202, sessionHeaders);
      res.end();
      return;
    }
    if (fleetCall) {
      const out = await this.fleetTool(fleetCall.args, session);
      return this.sendJson(res, 200, toolResult(reqId, out.data, out.isError, modern), sessionHeaders);
    }
    const schemaAsk = schemaAskOf(single);
    if (schemaAsk && schemaAsk.only) {
      return this.sendJson(res, 200, toolResult(reqId, { tools: [FLEET_SCHEMA_ENTRY] }, false, modern), sessionHeaders);
    }

    // Where it goes.
    const isCall = !!single && single.method === "tools/call" && single.id !== undefined;
    const stateless = !!single && STATELESS_METHODS.indexOf(single.method) >= 0;
    let inst = this.instances.get(session.port);
    if (inst.state !== "ready" && stateless) {
      const other = Array.from(this.instances.values()).find((i) => i.state === "ready");
      if (other) inst = other;
    }
    if (inst.state === "failed") {
      const text = "After Effects on port " + inst.port + " failed to start " + inst.failures + " times in a row, so the fleet stopped restarting it. Call ae_fleet { action: \"restart\", port: " + inst.port + " } to try again, or ae_fleet { action: \"use\", port: <another> } to move to another instance.";
      return this.sendJson(res, 200, isCall ? toolResult(reqId, { error: "instance_failed", message: text }, true, modern) : rpcError(reqId, -32603, text), sessionHeaders);
    }
    if (inst.state !== "ready") {
      const ok = await this.waitReady(inst, this.timing.waitReadyMs);
      if (!ok) {
        const text = "After Effects on port " + inst.port + " is not ready (" + inst.state + ") after waiting " + Math.round(this.timing.waitReadyMs / 1000) + " s. Try again shortly, or call ae_fleet { action: \"list\" }.";
        return this.sendJson(res, 200, isCall ? toolResult(reqId, { error: "instance_not_ready", message: text }, true, modern) : rpcError(reqId, -32603, text), sessionHeaders);
      }
    }
    if (clientGone || res.destroyed) {
      // Before the notice below: a client that left must not use up the session's one "restarted" message.
      this.log("Session " + session.n + ": the client left before its request was sent to port " + inst.port + "; nothing was sent");
      return;
    }
    // A session whose After Effects was restarted since its last call: told once, then it carries on. A batch with a
    // tools/call in it counts as a call: every tools/call in it gets the notice, and nothing from the batch is forwarded.
    const batchCalls = Array.isArray(msg) ? msg.filter((m) => isPlainObject(m) && m.method === "tools/call" && m.id !== undefined) : [];
    if ((isCall || batchCalls.length > 0) && inst.port === session.port) {
      if (session.gens[inst.port] !== undefined && session.gens[inst.port] !== inst.generation) {
        const text =
          "After Effects on port " + inst.port + " restarted since this session's last call" +
          (inst.lastExit ? " (it exited at " + clock(inst.lastExit.at) + ")" : "") +
          ". The project, comps and undo history this session had there are gone: ids from before mean nothing now. " +
          (isCall ? "Nothing ran for this call. " : "Nothing in this batch ran. ") +
          "Re-open or rebuild the project (ae_status shows what is open), then carry on; this message is shown once.";
        session.gens[inst.port] = inst.generation;
        this.log("Session " + session.n + ": told that port " + inst.port + " restarted");
        const notice = { error: "after_effects_restarted", message: text, port: inst.port, pid: inst.pid };
        if (isCall) return this.sendJson(res, 200, toolResult(reqId, notice, true, modern), sessionHeaders);
        const replies = [];
        for (const m of msg) {
          const id = idOf(m);
          if (id === null) continue; // a notification gets no answer
          if (m.method === "tools/call") replies.push(toolResult(id, notice, true, false));
          else replies.push(rpcError(id, -32603, "Not sent: this batch held a tool call that was refused because After Effects restarted (see its answer). Send this request again on its own."));
        }
        return this.sendJson(res, 200, replies, sessionHeaders);
      }
      session.gens[inst.port] = inst.generation;
    }

    let outBody = body;
    if (schemaAsk && !schemaAsk.only) {
      const copy = JSON.parse(JSON.stringify(single));
      const args = copy.params.name === "ae_invoke_tool" ? copy.params.arguments.arguments : copy.params.arguments;
      delete args.name;
      args.names = schemaAsk.rest;
      outBody = Buffer.from(JSON.stringify(copy), "utf8");
    }
    const rewrite = this.rewriterFor(msg, schemaAsk && !schemaAsk.only);
    return this.forward(inst, req, res, outBody, { session, sessionHeaders, rewrite, isCall, reqId, modern, single });
  }

  /** A function that edits the panel's JSON reply (tools/list gets ae_fleet; ae_get_tool_schema gets its entry), or null. */
  rewriterFor(msg, schemaMixed) {
    const listIds = [];
    const items = Array.isArray(msg) ? msg : [msg];
    for (const m of items) if (isPlainObject(m) && m.method === "tools/list" && m.id !== undefined) listIds.push(m.id);
    if (!listIds.length && !schemaMixed) return null;
    const schemaId = schemaMixed ? msg.id : undefined;
    return (reply) => {
      const replies = Array.isArray(reply) ? reply : [reply];
      for (const r of replies) {
        if (!isPlainObject(r) || !isPlainObject(r.result)) continue;
        if (listIds.indexOf(r.id) >= 0 && Array.isArray(r.result.tools) && !r.result.tools.some((t) => t && t.name === FLEET_TOOL.name)) {
          r.result.tools.push(FLEET_TOOL);
        }
        if (schemaMixed && r.id === schemaId && Array.isArray(r.result.content) && r.result.content[0] && r.result.content[0].type === "text") {
          const c = r.result.content[0];
          let data = null;
          try {
            data = JSON.parse(c.text);
          } catch (e) {}
          if (r.result.isError) {
            delete r.result.isError;
            c.text = JSON.stringify({ tools: [FLEET_SCHEMA_ENTRY], not_found: c.text });
          } else if (isPlainObject(data) && Array.isArray(data.tools)) {
            data.tools.unshift(FLEET_SCHEMA_ENTRY);
            c.text = JSON.stringify(data);
          }
        }
      }
      return reply;
    };
  }

  forward(inst, req, res, body, ctx) {
    return new Promise((resolve) => {
      const gen = inst.generation;
      const headers = {
        Host: "127.0.0.1:" + inst.port,
        Authorization: "Bearer " + (inst.token || this.deps.readToken()),
        "Content-Type": headerOf(req.headers, "content-type") || "application/json",
        Accept: headerOf(req.headers, "accept") || "application/json, text/event-stream",
        "Content-Length": body.length,
      };
      for (const name of Object.keys(req.headers || {})) {
        const lower = name.toLowerCase();
        if (lower === INSTANCE_HEADER || lower === SESSION_HEADER || lower === SHARED_HEADER || lower === MCP_SESSION_HEADER) continue;
        if (lower.startsWith("x-chroma-") || lower.startsWith("mcp-")) headers[name] = req.headers[name];
      }
      inst.inFlight += 1;
      let settled = false;
      let upRes = null;
      const done = () => {
        if (settled) return;
        settled = true;
        inst.inFlight -= 1;
        resolve();
      };
      const up = http.request({ host: "127.0.0.1", port: inst.port, path: "/mcp", method: "POST", headers, agent: false }, (r) => {
        upRes = r;
        const type = String(r.headers["content-type"] || "");
        const outHeaders = {};
        for (const k of Object.keys(r.headers)) {
          const lk = k.toLowerCase();
          if (["connection", "keep-alive", "transfer-encoding", "content-length", "date", "upgrade", "te", "trailer", "proxy-authenticate", "proxy-connection"].indexOf(lk) >= 0) continue;
          outHeaders[k] = r.headers[k];
        }
        // Only a successful initialize starts a session for the client.
        if (ctx.sessionHeaders["Mcp-Session-Id"] && (r.statusCode || 0) === 200) Object.assign(outHeaders, ctx.sessionHeaders);
        if (ctx.rewrite && /application\/json/i.test(type)) {
          const chunks = [];
          r.on("data", (c) => chunks.push(c));
          r.on("end", () => {
            let text = Buffer.concat(chunks).toString("utf8");
            try {
              text = JSON.stringify(ctx.rewrite(JSON.parse(text)));
            } catch (e) {}
            outHeaders["Content-Length"] = Buffer.byteLength(text);
            if (!res.writableEnded) {
              res.writeHead(r.statusCode || 200, outHeaders);
              res.end(text);
            }
            done();
          });
          r.on("error", () => fail(new Error("the reply broke off")));
          return;
        }
        // Everything else passes through as it comes (an event stream of progress, then the result).
        if (r.headers["content-length"] !== undefined) outHeaders["Content-Length"] = r.headers["content-length"];
        res.writeHead(r.statusCode || 200, outHeaders);
        if (typeof res.flushHeaders === "function") res.flushHeaders();
        r.on("data", (c) => {
          if (!res.writableEnded) res.write(c);
        });
        r.on("end", () => {
          if (!res.writableEnded) res.end();
          done();
        });
        r.on("aborted", () => fail(new Error("the reply broke off")));
        r.on("error", () => fail(new Error("the reply broke off")));
        r.on("close", () => {
          if (!r.complete) fail(new Error("the reply broke off"));
        });
      });
      const fail = (err) => {
        if (settled) return;
        if (upRes && upRes.complete) return;
        this.explainFailure(inst, gen, ctx, err)
          .catch(() => "Could not reach After Effects on port " + inst.port + ". The outcome of this request is unknown; ae_fleet { action: \"list\" } shows the instances.")
          .then((text) => {
            if (settled) return;
            if (!res.headersSent) {
              const payload = ctx.isCall
                ? toolResult(ctx.reqId, { error: "after_effects_unreachable", message: text, port: inst.port }, true, ctx.modern)
                : rpcError(ctx.reqId, -32603, text);
              this.sendJson(res, ctx.isCall ? 200 : 502, payload);
            } else if (!res.writableEnded) {
              if (/text\/event-stream/i.test(String(res.getHeader("content-type") || "")) && ctx.reqId !== null) {
                const payload = ctx.isCall
                  ? toolResult(ctx.reqId, { error: "after_effects_unreachable", message: text, port: inst.port }, true, ctx.modern)
                  : rpcError(ctx.reqId, -32603, text);
                res.write("event: message\ndata: " + JSON.stringify(payload) + "\n\n");
              }
              res.end();
            }
            done();
          });
      };
      up.on("error", fail);
      // A client that goes away takes its call with it (a 2026-07-28 client cancels a call by closing the
      // connection): the panel then stops the call at its next safe point; an eval in flight always finishes.
      res.on("close", () => {
        if (!res.writableEnded && !settled) {
          try {
            up.destroy();
          } catch (e) {}
          done();
        }
      });
      up.end(body);
    });
  }

  /** Why a forwarded request failed, after giving the instance a moment to be seen exiting. */
  async explainFailure(inst, gen, ctx, err) {
    await this.waitFor(() => inst.generation !== gen || !inst.child || this.stopping, this.timing.exitGraceMs);
    const died = inst.generation !== gen || !inst.child;
    if (this.stopping) return "The fleet is shutting down, so After Effects on port " + inst.port + " was stopped. The outcome of this call is unknown.";
    if (died) {
      // This session now knows its After Effects is gone: whichever process comes up next (after one or several
      // starts) is new to it, so its next call is not told again.
      if (ctx.session && ctx.session.port === inst.port) {
        delete ctx.session.gens[inst.port];
      }
      return (
        "After Effects on port " + inst.port + " stopped while this request was running" +
        (inst.lastExit ? " (exited at " + clock(inst.lastExit.at) + ")" : "") +
        ". The outcome is unknown, and the project, comps and undo history this session had there are gone. " +
        "The fleet is restarting it; once it is back, re-open or rebuild the project, then carry on."
      );
    }
    return "Could not reach After Effects on port " + inst.port + " (" + (err && err.message ? err.message : String(err)) + "). The outcome of this request is unknown; ae_fleet { action: \"list\" } shows the instances.";
  }

  // ----- ae_fleet -----

  instanceList(session) {
    return Array.from(this.instances.values()).map((i) => {
      const row = {
        port: i.port,
        pid: i.pid,
        state: i.state,
        ae_version: i.aeVersion,
        busy: i.busy || i.inFlight > 0,
        rendering: i.rendering === true,
        sessions: this.activeSessionsOn(i.port, null).length,
        restarts: i.restarts,
      };
      if (i.popupsScoped === false) row.popups_read = false;
      if (session) {
        row.yours = session.port === i.port;
        if (row.yours && session.shared) row.shared = true;
      }
      return row;
    });
  }

  /**
   * Why ae_fleet restart must not go ahead without force, or null. Looks at the instance first (a fresh /health, a
   * render, a call, unsaved changes), then at who else is on it.
   */
  async restartRefusal(inst, session, others) {
    const target = inst.port;
    // Only an instance that is up has anything to lose or to ask; a failed or starting one is restarted as before.
    if (inst.child && inst.state === "ready") {
      // The cached busy flag is up to 5 s old: ask now. No answer is the busy case (a long script can hold it).
      const h = await this.askHealth(inst);
      if (!h.answered) {
        return { error: "busy", message: "After Effects on port " + target + " did not answer /health just now (a call may be running); wait for it, or pass force: true (its outcome is then unknown)." };
      }
      if (h.rendering) {
        return {
          error: "rendering",
          message: "A render is running on port " + target + ". A restart ends it and loses its output. Wait for it to finish (ae_render_queue_render_status or ae_aerender_status), or ask the user and pass force: true to end it anyway.",
        };
      }
    }
    // inFlight counts calls whose client is still waiting; busy (from /health) also sees a call whose client left.
    if (inst.inFlight > 0 || inst.busy === true) {
      return { error: "busy", message: "A call is running on port " + target + " (or After Effects says it is busy); wait for it, or pass force: true (its outcome is then unknown)." };
    }
    if (inst.child && inst.state === "ready") {
      const u = await this.askUnsaved(inst);
      if (u.state === "unsaved") {
        return {
          error: "unsaved_changes",
          message:
            "The project" + (u.project ? " " + u.project : "") + " on port " + target + " has unsaved changes, and a restart loses them. Save it first (ae_save), or ask the user and pass force: true to restart anyway.",
          project: u.project || null,
        };
      }
      if (u.state === "unknown") {
        return {
          error: "unsaved_changes",
          message:
            "Could not tell whether the project on port " + target + " has unsaved changes (" + u.why + "), and a restart would lose them. Try again shortly, or ask the user and pass force: true to restart anyway.",
          project: null,
          unknown: true,
        };
      }
    }
    if (others.length) {
      return {
        error: "in_use",
        message: others.length + " other session(s) use port " + target + "; restarting it loses their project. Ask the user, then pass force: true, or ae_fleet use another instance.",
      };
    }
    // A failed instance runs nothing, so no other chat has a project there to lose.
    if (session.shared && session.port === target && inst.child) {
      return {
        error: "shared_session",
        message:
          "This session is named only by the client's name, so other chats of the same client may be using this After Effects (port " + target + ") too, and a restart loses their project. Ask the user, then pass force: true; or send an X-Chroma-Session header to get a session of your own.",
      };
    }
    return null;
  }

  /** A fresh look at /health: { answered, busy, rendering }. The cached flags are refreshed from it. */
  async askHealth(inst) {
    const r = await getJson(inst.port, "/health", inst.token || this.deps.readToken(), this.timing.healthTimeoutMs);
    const b = r.body;
    if (!(r.status === 200 && b && b.ok === true)) return { answered: false, busy: false, rendering: false };
    inst.busy = b.busy === true;
    const wasRendering = inst.rendering;
    inst.rendering = renderingFrom(b);
    if (inst.state === "ready" && wasRendering !== inst.rendering) this.writeStatus(); // as the health poll does
    return { answered: true, busy: inst.busy, rendering: inst.rendering };
  }

  /**
   * Whether the project open in an instance has unsaved changes, asked the way a client would: ae_status through the
   * instance's own /mcp with the fleet's token. { state: "saved" | "unsaved" | "unknown", project, why }.
   */
  async askUnsaved(inst) {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: "fleet-status", method: "tools/call", params: { name: "ae_status", arguments: {} } });
    const r = await postJson(
      inst.port,
      "/mcp",
      inst.token || this.deps.readToken(),
      payload,
      { "X-Chroma-Client": "chroma-ae-fleet", Accept: "application/json" },
      this.timing.statusAskMs
    );
    if (r.status !== 200 || !r.body) return { state: "unknown", project: null, why: r.status === 0 ? "it did not answer in time" : "it answered HTTP " + r.status };
    const res = r.body.result;
    const text = res && Array.isArray(res.content) && res.content[0] && typeof res.content[0].text === "string" ? res.content[0].text : "";
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {}
    if (!isPlainObject(data) || (res && res.isError === true)) return { state: "unknown", project: null, why: "its status was not readable" };
    const project = typeof data.project_path === "string" && data.project_path && data.project_path !== "<unsaved>" ? data.project_path : null;
    if (data.ae_answered === false) return { state: "unknown", project, why: "After Effects was busy or blocked" };
    if (data.dirty === true) return { state: "unsaved", project, why: "" };
    if (data.dirty === false) return { state: "saved", project, why: "" };
    return { state: "unknown", project, why: "its status carried no unsaved flag" };
  }

  /**
   * What stopping the ready instances would lose: those rendering (a fresh /health), then those whose project has unsaved
   * changes or whose state could not be read. [{ port, state: "rendering" | "unsaved" | "unknown", project, why }].
   */
  async unsavedReport() {
    const jobs = [];
    for (const inst of this.instances.values()) {
      if (inst.child && inst.state === "ready") jobs.push(this.lossFor(inst));
    }
    return (await Promise.all(jobs)).filter((u) => u.state !== "saved");
  }

  /** One instance's part of unsavedReport. A render is not asked about its project: it would lose the render either way. */
  async lossFor(inst) {
    const h = await this.askHealth(inst).catch(() => null);
    if (h && h.answered && h.rendering) return { port: inst.port, state: "rendering", project: null, why: "" };
    return Object.assign({ port: inst.port }, await this.askUnsaved(inst));
  }

  async fleetTool(args, session) {
    const action = typeof args.action === "string" ? args.action : "";
    const ports = Array.from(this.instances.keys());
    if (action === "list") {
      // The cached flags are up to HEALTH_EVERY_MS old: look again at every ready instance, all at once and each
      // bounded by the health timeout. One that does not answer keeps its cached flags.
      await Promise.all(Array.from(this.instances.values()).filter((i) => i.state === "ready").map((i) => this.askHealth(i).catch(() => null)));
      const rows = this.instanceList(session);
      const data = {
        fleet: { front_port: this.frontPort, instances: ports.length, hidden: true },
        yours: session.port,
        instances: rows,
        note: "Each instance is a separate hidden After Effects with its own project; nobody is at any of them, so ask the user in the chat when you need a decision.",
      };
      if (session.shared) {
        data.shared = true;
        data.shared_note =
          "This session is named only by the client's name, so other chats of the same client may be using this After Effects too. Send an X-Chroma-Session header (one value per chat) to get a session of your own.";
      }
      const noPopups = rows.filter((r) => r.popups_read === false);
      if (noPopups.length) {
        data.warnings = noPopups.map(
          (r) => "Port " + r.port + " could not find its own After Effects process, so it does not read or answer popups. A restart of that instance (ae_fleet restart, port " + r.port + ") is the way to get them back."
        );
      }
      return { data };
    }
    const portArg = args.port === undefined || args.port === null ? undefined : Number(args.port);
    if (action === "use") {
      if (portArg === undefined || !this.instances.has(portArg)) {
        return { isError: true, data: { error: "bad_port", message: "Give `port`, one of " + ports.join(", ") + "." } };
      }
      const inst = this.instances.get(portArg);
      if (inst.state === "failed") {
        return { isError: true, data: { error: "instance_failed", message: "Port " + portArg + " failed to start; ae_fleet restart it first." } };
      }
      const from = session.port;
      session.port = portArg;
      this.log("Session " + session.n + " moved from port " + from + " to " + portArg + " (ae_fleet use)");
      return {
        data: {
          ok: true,
          port: portArg,
          from,
          message:
            from === portArg
              ? "This session already uses port " + portArg + "."
              : "This session now uses After Effects on port " + portArg + ". Its project is not the one on port " + from + ": comp and layer ids from before mean nothing here, so read the project (ae_status) before writing.",
        },
      };
    }
    if (action === "restart") {
      const target = portArg === undefined ? session.port : portArg;
      const inst = this.instances.get(target);
      if (!inst) return { isError: true, data: { error: "bad_port", message: "No instance on port " + target + ". Instances: " + ports.join(", ") + "." } };
      const others = this.activeSessionsOn(target, session);
      if (args.force !== true) {
        const refused = await this.restartRefusal(inst, session, others);
        if (refused) return { isError: true, data: refused };
      }
      const oldPid = inst.pid;
      // Only a session that ran something there lost anything, so only those are told (see the notice in handle).
      const toTell = others.filter((s) => s.gens[target] !== undefined).length;
      this.log("Session " + session.n + " restarts port " + target + (args.force === true ? " (force)" : ""));
      const r = await this.restartInstance(inst);
      if (session.port === target) {
        // This session asked for it, so it is not told again, whenever the new After Effects comes up.
        delete session.gens[target];
      }
      if (!r.ok) {
        return { isError: true, data: { error: "restart_failed", message: "Port " + target + " did not come back (" + inst.state + "); see the fleet's console.", port: target } };
      }
      return {
        data: {
          ok: true,
          port: target,
          old_pid: oldPid,
          pid: inst.pid,
          ready_in_s: Math.round(r.waitedMs / 1000),
          message: "After Effects on port " + target + " was restarted: it has a new, empty project." + (toTell ? " " + toTell + " other session(s) that ran tools there will be told once." : ""),
        },
      };
    }
    return { isError: true, data: { error: "bad_action", message: "action must be list, use or restart." } };
  }
}

/**
 * Whether a /health body says a render runs: After Effects' own (ae_render_queue_render holds the render gate) or a
 * background aerender job of that service, which holds neither the gate nor an evalScript, so busy stays false.
 */
function renderingFrom(b) {
  if (b.renderLock && typeof b.renderLock === "object") return true;
  return Array.isArray(b.backgroundRenders) && b.backgroundRenders.length > 0;
}

/** The message ending of a stop refused for these instances: what to do about each kind of loss. */
function stopAdvice(left) {
  const rendering = left.some((u) => u.state === "rendering");
  const unsaved = left.some((u) => u.state !== "rendering");
  if (rendering && unsaved) return "Let the render finish and save the work, or stop anyway with --force.";
  if (rendering) return "Let the render finish, or stop anyway with --force (the render is lost).";
  return "Save the work, or stop anyway with --force.";
}

/** One instance of an unsavedReport, in a line. */
function unsavedLine(u) {
  if (u.state === "rendering") return "port " + u.port + " (a render is running)";
  if (u.state === "unsaved") return "port " + u.port + " (" + (u.project ? "project " + u.project : "its project") + " has unsaved changes)";
  return "port " + u.port + " (could not tell whether its project has unsaved changes: " + (u.why || "no answer") + ")";
}

/**
 * Ctrl+C: stops at once when every After Effects is saved and none renders. Otherwise it says which and waits for a
 * second Ctrl+C within confirmMs (one pressed while it is still asking counts too). o: { fleet, say, now, shutdown, confirmMs }.
 * SIGTERM, SIGHUP (the console closing) and --stop use their own paths and are not asked.
 */
function makeInterruptHandler(o) {
  let askedAt = 0;
  let checking = false;
  let confirmed = false;
  return async function onInterrupt() {
    if (checking) {
      confirmed = true;
      return;
    }
    if (askedAt && o.now() - askedAt <= o.confirmMs) {
      askedAt = 0;
      o.shutdown("SIGINT");
      return;
    }
    checking = true;
    confirmed = false;
    let left;
    try {
      left = await o.fleet.unsavedReport();
    } catch (e) {
      left = [{ port: 0, state: "unknown", project: null, why: e && e.message ? e.message : String(e) }];
    }
    checking = false;
    if (!left.length || confirmed) {
      o.shutdown("SIGINT");
      return;
    }
    askedAt = o.now();
    o.say(
      "Not stopped yet: " + left.map(unsavedLine).join("; ") + ". Press Ctrl+C again within " + Math.round(o.confirmMs / 1000) + " s to stop them anyway and lose that work."
    );
  };
}

/** The Claude Code command that registers the fleet (the panel's buildSetupCommand, under another name and port). */
function setupCommand(port, token) {
  return "claude mcp add --scope user --transport http chroma-ae-fleet http://127.0.0.1:" + port + '/mcp --header "Authorization: Bearer ' + token + '"';
}

// ---------- Real processes ----------

/** The one variable (panel/client/common.js, GUARD_FORCE_ENV) that makes a service skip its startup checks. */
const SKIP_CHECKS_ENV = "CHROMA_AE_MCP_FORCE_START";

/**
 * The environment of a hidden After Effects: the fleet's own plus `extra`, minus whatever would make its service skip
 * the startup checks (CHROMA_AE_MCP_FORCE_START). With the checks skipped an instance cannot find its own After
 * Effects process and reads no popups for its whole life. Windows names are case-insensitive, so a base name that
 * differs from an extra name only by case is dropped too.
 */
function childEnv(base, extra) {
  const ex = extra || {};
  const taken = new Set(Object.keys(ex).map((k) => k.toUpperCase()));
  const env = {};
  for (const k of Object.keys(base || {})) {
    const up = k.toUpperCase();
    if (up === SKIP_CHECKS_ENV || taken.has(up)) continue;
    env[k] = base[k];
  }
  for (const k of Object.keys(ex)) {
    if (k.toUpperCase() === SKIP_CHECKS_ENV) continue;
    env[k] = ex[k];
  }
  return env;
}

function launcherFor(aePath, deps) {
  const spawn = (deps && deps.spawn) || childProcess.spawn;
  const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  return (port, extraEnv) => {
    const child = spawn(aePath, ["-m", "-noui"], {
      env: childEnv(process.env, extraEnv),
      stdio: "ignore",
      windowsHide: true,
      detached: false,
    });
    // Stopping ends the whole tree: After Effects and the CEP engines it started, which otherwise outlive it by
    // about 15 s (measured). taskkill /T follows parent pids, so it runs while After Effects is still alive, and the
    // pid is still this child's: until the exit event Node holds its process handle, so Windows cannot reuse it.
    child.killTree = () => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
        child.kill();
        return;
      }
      childProcess.execFile(taskkill, ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, timeout: 15000 }, () => {
        try {
          child.kill();
        } catch (e) {
          // Already gone.
        }
      });
    };
    return child;
  };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

/** The image name of a running pid (Windows tasklist), or "". */
function processName(pid) {
  try {
    const out = childProcess.execFileSync("tasklist", ["/FI", "PID eq " + Number(pid), "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    const m = /^"([^"]+)"/.exec(String(out).trim());
    return m ? m[1] : "";
  } catch (e) {
    return "";
  }
}

/**
 * The creation time of a running process, in ms since the epoch, or null when it cannot be read. Windows only: the
 * same Get-CimInstance Win32_Process read common.js uses to walk up from the service to its After Effects, through
 * Windows PowerShell 5.1.
 */
function processStartMs(pid) {
  try {
    const script =
      "$ProgressPreference='SilentlyContinue'; $x=Get-CimInstance Win32_Process -Filter \"ProcessId=" + Number(pid) + "\" -Property CreationDate; " +
      "if($x){ ([DateTimeOffset]$x.CreationDate).ToUnixTimeMilliseconds() }";
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const out = childProcess.execFileSync(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    const n = parseInt(String(out).trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (e) {
    return null;
  }
}

/** How much earlier than its job's recorded start an engine may have been created (clock rounding). */
const ENGINE_START_SLACK_MS = 2000;

/** A path for comparing, as a command line may write it (doubled backslashes). The same as normPath in aerender.ts. */
function normPath(s) {
  return String(s).toLowerCase().split("\\\\").join("/").split("\\").join("/");
}

/** The job records with an aerender pid and a project that started from fromMs to toMs. */
function jobsInWindow(jobs, fromMs, toMs) {
  return (Array.isArray(jobs) ? jobs : []).filter((j) => {
    if (!isPlainObject(j) || typeof j.pid !== "number" || j.pid <= 0) return false;
    if (typeof j.project_path !== "string" || j.project_path === "") return false;
    const at = typeof j.started_at === "string" ? Date.parse(j.started_at) : NaN;
    return Number.isFinite(at) && at >= fromMs && at <= toMs;
  });
}

/**
 * Which AfterFX.com engines the aerender jobs of one instance left running. aerender often exits and leaves its engine
 * idle (about 3 GB). The instance's service ends such an engine 10 s later (ENGINE_EXIT_GRACE_MS in
 * server/src/tools/ext/aerender.ts), but a stop or a restart within those 10 s ends the service first, and taskkill /T
 * misses the engine: its aerender has exited, so it is no longer in After Effects' process tree. Left running, it also
 * holds up the restarted instance's next aerender job, which waits 120 s for it and then fails.
 *
 * An engine is the instance's only when all of these hold: its parent pid is the aerender pid of one of the instance's
 * jobs that started while that After Effects ran (fromMs to toMs); that aerender is not running any more (parentAlive
 * false: no aerender.exe created before the engine holds the pid); its command line names the job's project; and it
 * was created after the job started. Pure, for tests.
 *   jobs: the records in the instance's renders/jobs.json.
 *   engines: [{ pid, ppid, createdMs, parentAlive, command }], as listEngineProcesses reads them.
 * Returns [{ pid, job_id }].
 */
function leftoverEngines(jobs, engines, fromMs, toMs) {
  return enginesOfJobs(jobs, engines, fromMs, toMs, false);
}

/**
 * The engines that pass every rule of leftoverEngines but one: their job's aerender is still running (parentAlive
 * true). After a crash, aerender goes on rendering with no After Effects behind it; once it finishes, its engine is
 * left like any other, so the fleet looks again. Pure, for tests. Returns [{ pid, job_id }].
 */
function stillRenderingEngines(jobs, engines, fromMs, toMs) {
  return enginesOfJobs(jobs, engines, fromMs, toMs, true);
}

function enginesOfJobs(jobs, engines, fromMs, toMs, parentAlive) {
  const mine = jobsInWindow(jobs, fromMs, toMs);
  const out = [];
  for (const e of Array.isArray(engines) ? engines : []) {
    if (!isPlainObject(e) || e.parentAlive !== parentAlive || typeof e.pid !== "number" || e.pid <= 0) continue;
    for (const j of mine) {
      if (j.pid !== e.ppid) continue;
      if (typeof e.createdMs !== "number" || e.createdMs < Date.parse(j.started_at) - ENGINE_START_SLACK_MS) continue;
      if (!normPath(e.command || "").includes(normPath(j.project_path))) continue;
      out.push({ pid: e.pid, job_id: String(j.job_id || "") });
      break;
    }
  }
  return out;
}

/**
 * Every AfterFX.com process as { pid, ppid, createdMs, parentAlive, command }, or null when the list cannot be read.
 * parentAlive: an aerender.exe created before the engine still holds its parent pid. Windows PowerShell 5.1, as
 * processStartMs; asynchronous, so the front door keeps answering meanwhile.
 */
function listEngineProcesses() {
  const script =
    "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $t=[char]9; " +
    "foreach($x in @(Get-CimInstance Win32_Process -Filter \"Name='AfterFX.com'\")){ " +
    "$p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $x.ParentProcessId); $a=0; " +
    "if($p -and $p.Name -eq 'aerender.exe' -and $p.CreationDate -le $x.CreationDate){ $a=1 }; " +
    "'E' + $t + $x.ProcessId + $t + $x.ParentProcessId + $t + ([DateTimeOffset]$x.CreationDate).ToUnixTimeMilliseconds() + $t + $a + $t + $x.CommandLine }; " +
    "'END'";
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    childProcess.execFile(
      ps,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { encoding: "utf8", windowsHide: true, timeout: 15000 },
      (err, stdout) => resolve(err ? null : parseEngineList(stdout))
    );
  });
}

/** listEngineProcesses' output; null unless it ran to its END line. */
function parseEngineList(text) {
  const lines = String(text || "").split(/\r?\n/);
  if (!lines.some((l) => l.trim() === "END")) return null;
  const out = [];
  for (const l of lines) {
    const f = l.split("\t");
    if (f[0] !== "E" || f.length < 6) continue;
    const pid = parseInt(f[1], 10);
    const ppid = parseInt(f[2], 10);
    const createdMs = parseInt(f[3], 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    out.push({ pid, ppid, createdMs: Number.isFinite(createdMs) ? createdMs : null, parentAlive: f[4] !== "0", command: f.slice(5).join("\t") });
  }
  return out;
}

/** Ends a process and its children (taskkill /T /F). Resolves true when taskkill reports success. */
function killPidTree(pid) {
  const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  return new Promise((resolve) => {
    childProcess.execFile(taskkill, ["/T", "/F", "/PID", String(Number(pid))], { windowsHide: true, timeout: 15000 }, (err) => resolve(!err));
  });
}

/** The job records of a renders/jobs.json, or [] when it is missing or unreadable. */
function readJobsFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && Array.isArray(parsed.jobs) ? parsed.jobs : [];
  } catch (e) {
    return [];
  }
}

/**
 * The Fleet's deps.endLeftoverEngines for the data folder `dir`: (port, fromMs, toMs) ends the engines that
 * leftoverEngines picks from instances/<port>/renders/jobs.json (the instance's runtime folder, INSTANCES_DIR in
 * server/src/instance.ts) and resolves to { ended: [{ pid, job_id }], problem, waiting }. waiting: the engines whose
 * aerender is still rendering (stillRenderingEngines), for the fleet to look at again. The process list is read only
 * when a job started in the window. Never rejects. deps (tests): { readJobs, listEngines, kill }.
 */
function leftoverEngineSweeper(dir, deps) {
  const d = Object.assign({ readJobs: readJobsFile, listEngines: listEngineProcesses, kill: killPidTree }, deps || {});
  return async (port, fromMs, toMs) => {
    try {
      const jobs = d.readJobs(path.join(dir, "instances", String(port), "renders", "jobs.json"));
      if (jobsInWindow(jobs, fromMs, toMs).length === 0) return { ended: [], problem: null, waiting: [] };
      const engines = await d.listEngines();
      if (!engines) return { ended: [], problem: "could not read the process list, so AfterFX.com engines its aerender jobs may have left running were not looked for", waiting: [] };
      const ended = [];
      const failed = [];
      for (const f of leftoverEngines(jobs, engines, fromMs, toMs)) {
        if (await d.kill(f.pid)) ended.push(f);
        else failed.push(f.pid);
      }
      return {
        ended,
        problem: failed.length ? "could not end AfterFX.com engine pid " + failed.join(", ") + " left by its aerender jobs" : null,
        waiting: stillRenderingEngines(jobs, engines, fromMs, toMs),
      };
    } catch (e) {
      return { ended: [], problem: "looking for AfterFX.com engines its aerender jobs left failed: " + (e && e.message ? e.message : String(e)), waiting: [] };
    }
  };
}

/** The mirror folder inside an instance's runtime folder (MIRROR_DIR_NAME in server/src/aerender-env.ts). */
const MIRROR_DIR_NAME = "aerender-mirror";

/**
 * The Fleet's deps.removeMirror for the data folder `dir`: (port) removes instances/<port>/aerender-mirror with the
 * service's own code (removeIdleAerenderMirror in the MCP bundle the panel ships, next to this tools folder), so the
 * rules for what the mirror made and what is left alone exist once. It leaves the mirror when a job of that
 * instance still runs. The bundle (6 MB) is loaded only when a mirror is on disk. Resolves { held, left }; throws when
 * the bundle cannot be loaded (the Fleet logs it). deps (tests): { exists, load }.
 */
function mirrorRemover(dir, deps) {
  const d = Object.assign(
    {
      exists: (p) => {
        try {
          fs.lstatSync(p);
          return true;
        } catch (e) {
          return !(e && e.code === "ENOENT");
        }
      },
      load: () => require(path.join(__dirname, "..", "client", "mcp-bundle.cjs")),
    },
    deps || {}
  );
  return (port) => {
    const folder = path.join(dir, "instances", String(port));
    if (!d.exists(path.join(folder, MIRROR_DIR_NAME))) return { held: false, left: [] };
    const mod = d.load();
    if (!mod || typeof mod.removeIdleAerenderMirror !== "function") throw new Error("the MCP bundle has no removeIdleAerenderMirror");
    return mod.removeIdleAerenderMirror(folder);
  };
}

/** How far a recorded process start may differ from the one read now (clock rounding, not another process). */
const START_MATCH_MS = 1000;
/** After Effects is created just after the fleet records its start; a process created much later than that is not it. */
const CHILD_START_SLACK_MS = 15 * 1000;

/**
 * Whether the fleet that wrote a fleet.json is still running: { state: "live" | "stale" | "unknown", why }. Live only
 * when its pid is alive and that process was created when the file says the fleet was (fleet_start_ms): the image name
 * alone is no proof, since after a reboot or a crash any node process can hold the pid. "unknown": the creation time
 * could not be read. A file from before the start time was recorded is judged by the image name, as it was.
 * deps (tests): { processAlive, processName, processStartMs }.
 */
function fleetFileState(cur, deps) {
  const d = Object.assign({ processAlive, processName, processStartMs }, deps || {});
  if (!cur || typeof cur.fleet_pid !== "number") return { state: "stale", why: "it names no fleet process" };
  const pid = cur.fleet_pid;
  if (!d.processAlive(pid)) return { state: "stale", why: "pid " + pid + " is not running" };
  if (typeof cur.fleet_start_ms !== "number") {
    return /^node/i.test(d.processName(pid))
      ? { state: "live", why: "pid " + pid + " is a node process (this file records no start time)" }
      : { state: "stale", why: "pid " + pid + " is not a node process" };
  }
  const now = d.processStartMs(pid);
  if (now === null) return { state: "unknown", why: "could not read when pid " + pid + " was started" };
  if (Math.abs(now - cur.fleet_start_ms) > START_MATCH_MS) return { state: "stale", why: "pid " + pid + " now belongs to another process (started at a different time)" };
  return { state: "live", why: "pid " + pid + " is the fleet that wrote it" };
}

/**
 * An earlier fleet.json at start: null when nothing is in the way (a stale file is removed with one line saying so),
 * else the message to refuse with. deps (tests): fleetFileState's, plus say(line).
 */
function staleFleetProblem(statusPath, deps) {
  const d = deps || {};
  let cur;
  try {
    cur = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  } catch (e) {
    return null;
  }
  if (!cur || typeof cur !== "object") return null;
  const st = cur.fleet_pid === process.pid ? { state: "stale", why: "it is this process's own" } : fleetFileState(cur, d);
  if (st.state === "live") {
    return "A fleet is already running (pid " + cur.fleet_pid + ", port " + cur.front_port + "). Stop it first: node fleet.cjs --stop --port " + cur.front_port;
  }
  if (st.state === "unknown") {
    return "Could not tell whether the fleet that wrote " + statusPath + " is still running (" + st.why + "). If it is not, delete that file and start again.";
  }
  const left = leftoverAfterEffects(cur, d);
  if (left.length) {
    return (
      "An earlier fleet (pid " + cur.fleet_pid + ") ended without stopping its After Effects: AfterFX.exe pid " + left.join(", ") +
      " may still be running hidden. Check them in Task Manager (Details, AfterFX.exe, no window) and end them, then delete " + statusPath + " and start again."
    );
  }
  try {
    fs.unlinkSync(statusPath);
    (d.say || (() => {}))("Removed " + statusPath + ": it was left by a fleet that is not running (" + st.why + ").");
  } catch (e) {}
  return null;
}

/** The After Effects pids a stale fleet.json lists that still run as AfterFX.exe and were started when the fleet started them. */
function leftoverAfterEffects(cur, deps) {
  const d = Object.assign({ processAlive, processName, processStartMs }, deps || {});
  return (Array.isArray(cur.instances) ? cur.instances : [])
    .filter((i) => i && typeof i.pid === "number" && d.processAlive(i.pid) && /^afterfx\.exe$/i.test(d.processName(i.pid)))
    .filter((i) => {
      // After a reboot the pid can belong to the person's own After Effects: it is the fleet's only if it was created
      // when the fleet launched that instance.
      const at = typeof i.started_at === "string" ? Date.parse(i.started_at) : NaN;
      if (!Number.isFinite(at)) return true;
      const made = d.processStartMs(i.pid);
      return made === null || made - at <= CHILD_START_SLACK_MS;
    })
    .map((i) => i.pid);
}

/** Asks the fleet on `port` to stop. Resolves { error } (null when it is stopping) and, when it refused for unsaved work, { refused: [...] }. */
function stopRemote(port, statusPath, force, fleetId) {
  return new Promise((resolve) => {
    const token = readTokenFile(path.join(path.dirname(statusPath), "token"));
    const payload = JSON.stringify(typeof fleetId === "string" ? { force: force === true, fleet_id: fleetId } : { force: force === true });
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/fleet/stop",
        method: "POST",
        agent: false,
        headers: { Host: "127.0.0.1:" + port, Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode === 200) return resolve({ error: null });
          let body = null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch (e) {}
          if (res.statusCode === 409 && body && body.error && (body.error.kind === "unsaved_changes" || body.error.kind === "rendering") && Array.isArray(body.instances)) {
            return resolve({ error: body.error.message, refused: body.instances });
          }
          resolve({ error: "the fleet on port " + port + " answered HTTP " + res.statusCode });
        });
        res.on("error", () => resolve({ error: "the fleet on port " + port + " broke off its answer" }));
      }
    );
    // 10 s plus what the fleet needs to ask every instance about its project.
    req.setTimeout(10000 + STATUS_ASK_MS, () => req.destroy(new Error("no answer")));
    req.on("error", (e) => resolve({ error: "no fleet answered on port " + port + " (" + e.message + ")" }));
    req.end(payload);
  });
}

/** x (tests): { platform, dir, deps (fleetFileState's), stopRemote, stdout(line), stderr(line) }. */
async function main(argv, x) {
  const inj = x || {};
  const out = inj.stdout || ((line) => process.stdout.write(line + "\n"));
  const err = inj.stderr || ((line) => process.stderr.write(line + "\n"));
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    err(parsed.error);
    return 2;
  }
  const opts = parsed.opts;
  if (opts.help) {
    out(USAGE);
    return 0;
  }
  const bad = platformError(inj.platform || process.platform);
  if (bad) {
    err(bad);
    return 1;
  }
  const dir = inj.dir || dataDir();
  const statusPath = path.join(dir, "fleet.json");
  const tokenPath = path.join(dir, "token");

  if (opts.stop) {
    // The token goes only to a fleet that fleet.json names, that is still running, and that is the one that wrote it
    // (its pid is alive and that process was created when the file says): after a reboot or a crash any other process
    // can hold the pid or the port.
    let cur = null;
    try {
      cur = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    } catch (e) {}
    if (!cur || typeof cur.front_port !== "number") {
      err("No fleet is running: there is no " + statusPath + ".");
      return 1;
    }
    if (opts.portGiven && opts.port !== cur.front_port) {
      err("The fleet that is running listens on port " + cur.front_port + ", not " + opts.port + ": node fleet.cjs --stop --port " + cur.front_port);
      return 1;
    }
    const st = fleetFileState(cur, inj.deps);
    if (st.state === "unknown") {
      err("Could not tell whether a fleet is running (" + st.why + "), so nothing was sent to port " + cur.front_port + ". If none is, delete " + statusPath + ".");
      return 1;
    }
    if (st.state === "stale") {
      const left = staleFleetProblem(statusPath, Object.assign({ say: () => {} }, inj.deps));
      err(left || "No fleet is running: " + statusPath + " was left by a fleet that is gone (" + st.why + "); the file was removed. Nothing was sent.");
      return left ? 1 : 0;
    }
    const port = cur.front_port;
    const asked = await (inj.stopRemote || stopRemote)(port, statusPath, opts.force, cur.fleet_id);
    if (asked.error) {
      err((asked.refused ? "" : "Could not stop: ") + asked.error);
      return 1;
    }
    out("Asked the fleet on port " + port + " to stop; waiting for it to stop its After Effects...");
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      if (!fs.existsSync(statusPath)) {
        out("Stopped.");
        return 0;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    err("The fleet has not removed " + statusPath + " after 60 s; check its console.");
    return 1;
  }

  const ae = findAfterFx(opts.ae);
  if (!ae.ok) {
    process.stderr.write(ae.error + "\n");
    return 1;
  }
  const stale = staleFleetProblem(statusPath, Object.assign({ say: out }, inj.deps));
  if (stale) {
    err(stale);
    return 1;
  }
  const identity = { startMs: processStartMs(process.pid), id: crypto.randomBytes(8).toString("hex") };
  if (identity.startMs === null) out("Could not read when this process started, so fleet.json will be judged by its image name alone.");
  if (Object.keys(process.env).some((k) => k.toUpperCase() === SKIP_CHECKS_ENV)) {
    out("Note: " + SKIP_CHECKS_ENV + " is set here. The fleet does not pass it to its After Effects: it would stop them finding their own process, and they would read no popups.");
  }
  const fleet = new Fleet({
    frontPort: opts.port,
    instancePorts: instancePortsFor(opts.port, opts.count),
    deps: {
      launch: launcherFor(ae.path),
      readToken: () => readTokenFile(tokenPath),
      log: out,
      statusPath,
      processAlive,
      endLeftoverEngines: leftoverEngineSweeper(dir),
      removeMirror: mirrorRemover(dir),
      identity,
      aePath: ae.path,
      aeLabel: ae.label,
    },
  });
  let exiting = false;
  const shutdown = (why) => {
    if (exiting) {
      // A second Ctrl+C: stop now.
      for (const inst of fleet.instances.values()) fleet.killChild(inst);
      fleet.removeStatus();
      process.exit(1);
    }
    exiting = true;
    fleet.stop(why).then(() => process.exit(0));
  };
  fleet.onStopRequest = () => shutdown("stop requested");
  const onInterrupt = makeInterruptHandler({ fleet, say: out, now: Date.now, shutdown, confirmMs: STOP_CONFIRM_MS });
  // A bug must not leave hidden After Effects behind: a stray rejection is logged, an exception stops the fleet.
  process.on("unhandledRejection", (err) => out("Internal error (the fleet carries on): " + (err && err.message ? err.message : String(err))));
  process.on("uncaughtException", (err) => {
    out("Internal error: " + (err && err.message ? err.message : String(err)) + "; stopping the fleet");
    shutdown("internal error");
  });
  // Ctrl+C asks about unsaved work first; the console closing (SIGHUP, SIGBREAK) and SIGTERM stop at once.
  for (const sig of ["SIGTERM", "SIGBREAK", "SIGHUP"]) {
    try {
      process.on(sig, () => shutdown(sig));
    } catch (e) {}
  }
  try {
    process.on("SIGINT", () => {
      if (exiting) shutdown("SIGINT"); // a Ctrl+C while it is already stopping: stop now
      else onInterrupt();
    });
  } catch (e) {}
  out("Chroma AE fleet: " + opts.count + " hidden After Effects " + (ae.label || "") + " (" + ae.path + ")");
  try {
    await fleet.start();
  } catch (err) {
    process.stderr.write((err && err.message ? err.message : String(err)) + "\n");
    await fleet.stop("could not start");
    return 1;
  }
  out("Ports " + instancePortsFor(opts.port, opts.count).join(", ") + ". Register it in Claude Code (token from " + tokenPath + "):");
  out("  " + setupCommand(opts.port, "<token>"));
  out("Ctrl+C (or node fleet.cjs --stop) stops every After Effects it started; with unsaved work in one it asks first (Ctrl+C twice, or --stop --force).");
  return null; // keeps running
}

module.exports = {
  PERSON_PORT,
  DEFAULT_FRONT_PORT,
  DEFAULT_COUNT,
  MAX_COUNT,
  FLEET_TOOL,
  FLEET_SCHEMA_ENTRY,
  USAGE,
  Fleet,
  dataDir,
  findAfterFx,
  fleetCallOf,
  childEnv,
  fleetFileState,
  instancePortsFor,
  launcherFor,
  leftoverEngines,
  leftoverEngineSweeper,
  stillRenderingEngines,
  listEngineProcesses,
  makeInterruptHandler,
  mirrorRemover,
  parseEngineList,
  stopRemote,
  parseArgs,
  platformError,
  readTokenFile,
  sanitizeLabel,
  schemaAskOf,
  processStartMs,
  setupCommand,
  staleFleetProblem,
  tokensEqual,
  unsavedLine,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (typeof code === "number") process.exit(code);
    },
    (err) => {
      process.stderr.write((err && err.stack ? err.stack : String(err)) + "\n");
      process.exit(1);
    }
  );
}
