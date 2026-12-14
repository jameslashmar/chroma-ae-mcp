#!/usr/bin/env node
// Stdio relay for MCP clients that can only launch a command, such as
// Claude Desktop (Chat and Cowork). Each JSON-RPC line from stdin is POSTed
// to the MCP the panel serves at http://127.0.0.1:7790/mcp, so every client
// shares the panel's single-writer queue. No dependencies.
//
// - The token is read from the data dir on every request, so "Regenerate
//   token" in the panel needs no config change.
// - Requests have no timeout: renders can take minutes, and the panel must
//   never see an in-flight evalScript abandoned.
// - While AE is closed, initialize is answered here (with the panel's
//   capabilities: tools, prompts, resources) and tools/list, prompts/list and
//   resources/list come from the last lists the panel served, and prompts/get
//   and resources/read from the guidance text it served, so everything stays
//   registered and readable; a tool call tells the user to start AE.
// - The toolset. "core" is a small tool list (a few everyday tools plus ae_search_tools /
//   ae_get_tool_schema / ae_invoke_tool); "full" is every tool. The relay sends the choice on every
//   request in an X-Chroma-Toolset header (the panel's own default is core too).
//   * CHROMA_AE_MCP_TOOLSET set: it wins ("core", "full"; anything else is logged once and
//     treated as core).
//   * Unset: every client gets core, Claude Code included. It used to get full on the belief that
//     it loads MCP tool schemas on demand; measured 2026-11-27 (Claude Code 2.1.332) it sent all 136
//     schemas with every request, about 143k tokens. A missing core cache falls back to the full
//     cached list, so nothing is lost.
//   The choice is logged once on stderr (the host's MCP log) with the client name and the
//   reason. The tool list cache is kept per toolset.
// - X-Chroma-Client carries the client's name (sanitised, at most 40 characters) on every
//   request once known; the panel's usage log records it.
// - X-Chroma-Session carries a random id made once per relay process (relay-<16 hex>) on every request.
//   The panel ignores it; a fleet (fleet.cjs) uses it to keep this process's calls on one After Effects and
//   apart from other chats of the same client, which a client name alone cannot tell apart.
//   X-Chroma-Session-Shared: 1 goes with it unless the client is exactly claude-code (one relay per chat): any other
//   client may serve several chats through one relay process, and the fleet then counts the session as shared.
// - MCP revision 2026-07-28 (and the Skills extension). A request whose params carry
//   _meta["io.modelcontextprotocol/protocolVersion"] is "modern": no initialize, every request
//   stands alone. Online it is posted as is, plus the headers a 2026-07-28 HTTP client sends
//   (MCP-Protocol-Version, Mcp-Method, Mcp-Name for tools/call, prompts/get and resources/read;
//   a value that is not plain printable ASCII goes as =?base64?...?=), and never
//   X-Chroma-Elicitation. X-Chroma-Client comes from the request's _meta clientInfo when it has a
//   name. The panel's 400 and 404 JSON-RPC error bodies pass through unchanged.
//   * The first modern request with a client name fixes the client name and logs the toolset
//     choice, as the first initialize does.
//   * server/discover fills the instructions cache (core), and after the panel answers a modern
//     skills/list the relay keeps the skill entries and reads every file they list through the panel
//     into the skills cache beside the entries (once per process, serialised with the guidance prefetch;
//     the guidance contents cache is not touched, and a legacy offline resources/read never serves them).
//   * While AE is closed a modern request is answered the way the panel would, in the modern shape
//     (resultType, serverInfo in _meta, ttlMs 0, cacheScope): server/discover is built in, the lists,
//     prompts/get, resources/read, skills/list and skills/get come from the caches, and the
//     validation errors (-32022, -32602, -32601) mirror the panel. Legacy requests are unchanged.
// - Routing between several After Effects. Only when config.json has "next_free_port": true and
//   CHROMA_AE_MCP_PORT is unset; otherwise none of it runs. Services then live in <stateDir> (the configured
//   port) and <stateDir>/ports/<port>, each folder with an owner.json (panel/client/common.js lists them).
//   * Client "claude-code" (one relay per chat): the relay keeps one binding, found by the call's
//     expect.project_path, the chat's folder, or ae_status's `project` argument; if it cannot tell, the call
//     is answered with the list of open projects and nothing is sent. A closed service is replaced only
//     when the same project was reopened or After Effects was restarted.
//   * Any other client (one relay for several chats): no binding; each call names its project with
//     `project` (or expect.project_path).
//   Calls that don't touch After Effects, and everything that is not a tool call, go to the bound or the
//   first live service. A tool call is never sent twice: only a refused connection (nothing sent) is retried
//   once, on the next live service.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const readline = require("readline");

// Mirrors resolveStateDir() in panel/client/common.js, NOT defaultDataDir() in
// server/src/quarantine.ts — those two disagree on the non-Windows/non-macOS
// fallback, and it's common.js's dir that the panel actually writes token to
// (see writeTokenFile there). Mirroring the wrong one left this relay looking
// for the token in a directory the panel never writes to on that platform.
function dataDir() {
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "chroma-ae-mcp");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "chroma-ae-mcp");
  }
  return path.join(os.homedir(), ".chroma-ae-mcp");
}

// A Microsoft Store app (an MSIX package, such as the Store build of Claude Desktop) and every process
// it starts see a private overlay of AppData: a file created there lands in
// %LOCALAPPDATA%\Packages\<family>\LocalCache\Local\chroma-ae-mcp\token and from then on the packaged
// processes read that copy, not the real token. This lists such copies (Windows only, never throws).
// Mirrors findPackagedTokenCopies() in panel/client/common.js, which this file cannot require:
// the two must stay in step.
function findPackagedTokenCopies() {
  const found = [];
  try {
    if (process.platform !== "win32") return found;
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const packagesDir = path.join(localAppData, "Packages");
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      try {
        if (!entry.isDirectory()) continue;
        const tokenPath = path.join(packagesDir, entry.name, "LocalCache", "Local", "chroma-ae-mcp", "token");
        if (fs.statSync(tokenPath).isFile()) found.push({ package: entry.name, path: tokenPath });
      } catch {}
    }
  } catch {}
  return found;
}

// How long to wait for the service to rewrite a stale packaged copy (it does so when it rejects a request).
const STORE_COPY_WAIT_MS = (() => {
  const n = Number.parseInt(process.env.CHROMA_AE_MCP_STORE_COPY_WAIT_MS || "", 10);
  return Number.isFinite(n) && n >= 0 ? n : 1500;
})();

function storeAppName(packageName) {
  return /^Claude_/i.test(packageName)
    ? "Claude Desktop (Microsoft Store build)"
    : packageName + " (a Microsoft Store app)";
}

function storeCopyMessage(copy) {
  const isClaude = /^Claude_/i.test(copy.package);
  const copyDir = path.dirname(copy.path);
  return (
    storeAppName(copy.package) + " reads its own copy of the token at " + copy.path +
    ", not the file After Effects writes (" + TOKEN_PATH + "), and that copy is out of date. Quit " +
    (isClaude ? "Claude Desktop" : "that app") + " from the tray, rename the folder " + copyDir +
    " to chroma-ae-mcp.old, then reopen " + (isClaude ? "Claude Desktop" : "it") + "." +
    (isClaude
      ? " Don't remove chroma-ae from claude_desktop_config.json; Claude Desktop doesn't read Claude Code's settings."
      : "")
  );
}

function resolvePort() {
  const n = Number.parseInt((process.env.CHROMA_AE_MCP_PORT || "").trim(), 10);
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : 7790;
}

// The environment's choice: { set, toolset, note }. Unset leaves the choice to the client's name.
// A set value that is not "core" or "full" behaves as full, with one line on stderr.
function resolveToolset() {
  const raw = process.env.CHROMA_AE_MCP_TOOLSET;
  if (raw === undefined) return { set: false, toolset: "core", note: "" };
  const v = String(raw).trim().toLowerCase();
  if (v === "full") return { set: true, toolset: "full", note: "" };
  if (v === "") return { set: true, toolset: "core", note: "" };
  if (v === "core") return { set: true, toolset: "core", note: "" };
  return {
    set: true,
    toolset: "core",
    note: "CHROMA_AE_MCP_TOOLSET=" + JSON.stringify(String(raw).slice(0, 40)) + " is not 'core' or 'full'; using the core tool list.",
  };
}

// A client name that is safe in a header and a log line: printable ASCII only, one line, 40 characters.
function sanitizeClientName(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[^ -~]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
}

const PORT = resolvePort();
const ENV_TOOLSET = resolveToolset();
// The live choice. With the variable set it is fixed from the start; otherwise it starts as core
// and the client's initialize can switch it to full (see observeInitialize).
const TOOLSET = { toolset: ENV_TOOLSET.toolset };
let clientName = "";
// The client said at initialize that it handles elicitation/create: the panel may then ask it questions.
let clientElicits = false;
let toolsetDecided = false;
const TOKEN_PATH = path.join(dataDir(), "token");

// Routing between several After Effects (see the header). null = off: the one port, as always. Without
// "next_free_port" in config.json nothing but that file is read.
const ROUTING = (function initRouting() {
  if ((process.env.CHROMA_AE_MCP_PORT || "").trim() !== "") return null;
  try {
    const configPath = path.join(dataDir(), "config.json");
    if (fs.readFileSync(configPath, "utf8").indexOf("next_free_port") < 0) return null;
    const common = require("../client/common.js");
    if (!common.readNextFreePort(configPath)) return null;
    return { common, stateDir: dataDir(), base: common.resolvePort(configPath) };
  } catch {
    return null;
  }
})();

// Keep in step with server/src/mcp-rpc.ts.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MODERN_PROTOCOL_VERSIONS = ["2026-07-28"];
const ALL_PROTOCOL_VERSIONS = MODERN_PROTOCOL_VERSIONS.concat(SUPPORTED_PROTOCOL_VERSIONS);
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const SKILL_URI_PREFIX = "skill://";
// The version comes from the repo's VERSION file (relay at panel/tools/), or, in the packaged
// extension where scripts/package.ps1 stamps CSXS/manifest.xml instead, from the manifest's
// ExtensionBundleVersion. Falls back to 0.0.0.
function readVersion() {
  const semver = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
  try {
    const v = fs.readFileSync(path.join(__dirname, "..", "..", "VERSION"), "utf8").trim();
    if (semver.test(v)) return v;
  } catch {
    // not in the repo layout
  }
  try {
    const xml = fs.readFileSync(path.join(__dirname, "..", "CSXS", "manifest.xml"), "utf8");
    const m = /ExtensionBundleVersion="([^"]+)"/.exec(xml);
    if (m && semver.test(m[1])) return m[1];
  } catch {
    // no manifest beside the relay
  }
  return "0.0.0";
}

const SERVER_INFO = { name: "chroma-ae-mcp", version: readVersion() };

// Methods the panel's MCP serves. Anything else is "method not found" even offline.
const KNOWN_METHODS = [
  "initialize", "ping", "tools/list", "tools/call", "prompts/list", "prompts/get", "resources/list", "resources/read",
];

const NOT_RUNNING =
  "After Effects is not reachable. Start After Effects and wait until " +
  "Window > Extensions > Chroma AE MCP shows Connected, then try again.";

class PanelUnavailable extends Error {}

function log(msg) {
  process.stderr.write("[chroma-ae relay] " + msg + "\n");
}

if (ENV_TOOLSET.note) log(ENV_TOOLSET.note);

// Called with each incoming message before it is handled. The first initialize fixes the toolset
// (once) and the client name, and logs the choice once.
function observeInitialize(message) {
  const list = Array.isArray(message) ? message : [message];
  for (const m of list) {
    if (toolsetDecided) return;
    if (!m || typeof m !== "object" || m.method !== "initialize") continue;
    const info = m.params && typeof m.params === "object" && m.params.clientInfo && typeof m.params.clientInfo === "object" ? m.params.clientInfo : {};
    clientName = sanitizeClientName(info.name);
    const caps = m.params && typeof m.params === "object" && m.params.capabilities && typeof m.params.capabilities === "object" ? m.params.capabilities : {};
    clientElicits = !!caps.elicitation && typeof caps.elicitation === "object";
    toolsetDecided = true;
    logToolsetOnce();
  }
}

// The toolset line goes to stderr once per process, whichever comes first: an initialize or a modern request.
let toolsetLogged = false;
function logToolsetOnce() {
  if (toolsetLogged) return;
  toolsetLogged = true;
  log("toolset " + TOOLSET.toolset + " (" + (ENV_TOOLSET.set ? "env" : "default core") + "); client " + JSON.stringify(clientName || "unknown"));
}

// A modern request has no initialize: its _meta clientInfo names the client. The first one with a
// name fixes the client name (if none is known) and logs the toolset choice once. It does not count as the
// initialize: a client that probes with server/discover and then falls back to initialize is still observed
// there (its name and whether it elicits).
function observeModern(message) {
  const info = modernInfo(message);
  if (!info || !info.client) return;
  if (!clientName) clientName = info.client;
  logToolsetOnce();
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// The request's _meta protocol version, or undefined.
function metaVersion(msg) {
  const meta = isPlainObject(msg) && isPlainObject(msg.params) ? msg.params._meta : undefined;
  return isPlainObject(meta) ? meta[META_VERSION] : undefined;
}

// What the relay needs to know about a modern request (a request with an id, whose _meta names a
// protocol version that is not one of the legacy revisions), or null. client is the sanitised
// _meta clientInfo name, "" when there is none.
function modernInfo(msg) {
  if (!isPlainObject(msg) || !hasId(msg) || typeof msg.method !== "string") return null;
  const v = metaVersion(msg);
  if (typeof v !== "string" || SUPPORTED_PROTOCOL_VERSIONS.indexOf(v) >= 0) return null;
  const info = msg.params._meta[META_CLIENT_INFO];
  let name;
  if (msg.method === "tools/call" || msg.method === "prompts/get") name = msg.params.name;
  else if (msg.method === "resources/read") name = msg.params.uri;
  return {
    version: v,
    method: msg.method,
    name: typeof name === "string" ? name : undefined,
    client: isPlainObject(info) ? sanitizeClientName(info.name) : "",
  };
}

// A header value that is not plain printable ASCII, has leading or trailing whitespace, or itself
// looks like the Base64 sentinel goes as =?base64?<base64 of UTF-8>?= (streamable HTTP, Value Encoding).
function encodeHeaderValue(v) {
  if (/[^ -~]/.test(v) || v !== v.trim() || /^=\?base64\?.*\?=$/i.test(v)) {
    return "=?base64?" + Buffer.from(v, "utf8").toString("base64") + "?=";
  }
  return v;
}

// One id per relay process, random and not derived from anything about the person or the machine. A fleet
// reads it as the session, so each relay process (each chat of a client that starts one) has its own.
const SESSION_ID = "relay-" + crypto.randomBytes(8).toString("hex");

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function readToken() {
  try {
    return fs.readFileSync(TOKEN_PATH, "utf8").trim();
  } catch (err) {
    throw new PanelUnavailable(NOT_RUNNING + " (No token at " + TOKEN_PATH + ".)");
  }
}

// modern: the modernInfo() of the request in bodyText, or null/undefined for everything else.
// port: the service's port; routing off, always PORT.
function post(bodyText, modern, port) {
  const token = readToken();
  if (port === undefined) port = ROUTING ? plainPort(null) : PORT;
  const client = modern && modern.client ? modern.client : clientName;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: Object.assign(
          {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
            // A tools/call with _meta.progressToken is answered as an event stream (progress, then the result).
            Accept: "application/json, text/event-stream",
            "Content-Length": Buffer.byteLength(bodyText),
          },
          // The panel is stateless, so the choice goes with every request, full included (the
          // panel's default is core).
          { "X-Chroma-Toolset": TOOLSET.toolset },
          { "X-Chroma-Session": SESSION_ID },
          // A client other than Claude Code may run one relay for all its chats, so the id above can cover several of
          // them: the fleet is told, and treats the session as shared. Until the name is known this is the safe side.
          client !== "claude-code" ? { "X-Chroma-Session-Shared": "1" } : {},
          client ? { "X-Chroma-Client": client } : {},
          // A 2026-07-28 server never sends the client a request, so a modern call never asks for elicitation.
          clientElicits && !modern ? { "X-Chroma-Elicitation": "1" } : {},
          modern
            ? Object.assign(
                {
                  "MCP-Protocol-Version": encodeHeaderValue(modern.version),
                  "Mcp-Method": encodeHeaderValue(modern.method),
                },
                modern.name !== undefined ? { "Mcp-Name": encodeHeaderValue(modern.name) } : {}
              )
            : {}
        ),
      },
      (res) => {
        if (/text\/event-stream/i.test(String(res.headers["content-type"] || ""))) {
          // Progress notifications go out as they arrive; the result is handled below like a JSON reply.
          let buf = "";
          let final = "";
          // Relay ids given to this call's requests from the service, dropped when the stream ends.
          const mine = [];
          res.setEncoding("utf8");
          res.on("data", (c) => {
            buf += c;
            let i;
            while ((i = buf.indexOf("\n\n")) !== -1) {
              const event = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const data = event
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(5).replace(/^ /, ""))
                .join("\n");
              if (!data) continue;
              let msg;
              try {
                msg = JSON.parse(data);
              } catch {
                continue;
              }
              // Notifications (progress) and the panel's own requests (elicitation/create) go to the client now;
              // the call's result is the reply handled below.
              if (msg && typeof msg === "object" && !Array.isArray(msg) && (msg.id === undefined || typeof msg.method === "string")) {
                if (ROUTING && typeof msg.method === "string" && msg.id !== undefined) {
                  // Two services may use the same request id: the client gets a unique one.
                  const rid = "relay-req-" + ++elicitSeq;
                  elicitMap.set(rid, { port, id: msg.id });
                  mine.push(rid);
                  msg = Object.assign({}, msg, { id: rid });
                }
                send(msg);
              } else final = data;
            }
          });
          res.on("end", () => {
            for (const rid of mine) elicitMap.delete(rid);
            resolve({ status: res.statusCode || 0, text: final, token });
          });
          res.on("error", reject);
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString("utf8"), token })
        );
        res.on("error", reject);
      }
    );
    req.on("error", (err) => {
      const e = new PanelUnavailable(NOT_RUNNING + " (" + err.message + ")");
      // A refused connection: nothing was sent, so a routed call may try another service.
      e.notSent = err.code === "ECONNREFUSED";
      reject(e);
    });
    req.end(bodyText);
  });
}

function hasId(msg) {
  return msg && typeof msg === "object" && "id" in msg && msg.id !== undefined;
}

// The last lists the panel served, one file per key so several relay processes (Claude Desktop
// can start more than one) never read-modify-write a shared file. Each holds {<key>: [...]}.
// The modern resources/list names the skill files, the legacy one the guidance resources, so each
// era has its own cache file (tools and prompts lists are the same in both eras).
const MODERN_RESOURCES_FILE = "resources-modern";
const LIST_RESULT_KEY = { "tools/list": "tools", "prompts/list": "prompts", "resources/list": "resources" };

function cachePath(key) {
  return path.join(dataDir(), "relay-" + key + "-cache.json");
}

// The file a list is cached in. The core toolset's tool list has its own file
// (relay-tools-core-cache.json), so switching toolsets never shows the other one's list;
// the full list keeps the original name, relay-tools-cache.json.
function listFileKey(key) {
  return key === "tools" && TOOLSET.toolset === "core" ? "tools-core" : key;
}

// fileKey names a cache file apart from the key's own (the modern resources list, see below).
function readListCache(key, fileKey) {
  try {
    const cached = JSON.parse(fs.readFileSync(cachePath(fileKey || listFileKey(key)), "utf8"));
    return cached && Array.isArray(cached[key]) ? cached[key] : null;
  } catch {
    return null;
  }
}

let warnedCoreCacheFallback = false;

// The full tool list's cache file, whatever the toolset (the 0.7.0 name).
function readFullToolsCache() {
  try {
    const cached = JSON.parse(fs.readFileSync(cachePath("tools"), "utf8"));
    return cached && Array.isArray(cached.tools) ? cached.tools : null;
  } catch {
    return null;
  }
}

function writeListCache(key, list, fileKey) {
  try {
    const file = cachePath(fileKey || listFileKey(key));
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ [key]: list }));
    fs.renameSync(tmp, file);
  } catch (err) {
    log("could not cache the " + key + " list: " + err.message);
  }
}

// The core toolset's initialize carries `instructions`; keep the last ones so the offline
// initialize (AE closed) can still hand them to the client.
function readInstructionsCache() {
  if (TOOLSET.toolset !== "core") return null;
  try {
    const c = JSON.parse(fs.readFileSync(cachePath("instructions-core"), "utf8"));
    return c && typeof c.instructions === "string" ? c.instructions : null;
  } catch {
    return null;
  }
}

function writeInstructionsCache(text) {
  try {
    const file = cachePath("instructions-core");
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ instructions: text }));
    fs.renameSync(tmp, file);
  } catch (err) {
    log("could not cache the instructions: " + err.message);
  }
}

// The guidance text behind the prompts and resources, so prompts/get and resources/read work
// while AE is closed too. Filled whenever the panel serves a prompt or resource list: each
// resource is read, and each prompt is fetched twice, without its argument and with
// ARG_MARK in it, so an argument given offline lands exactly where the panel would put it.
// Shape: { resources: { <uri>: contents[] }, prompts: { <name>: { arg, plain, marked } } }.
const CONTENT_CACHE = "contents";
const ARG_MARK = "\u0000chroma-relay-arg\u0000";

function readContentCache() {
  try {
    const c = JSON.parse(fs.readFileSync(cachePath(CONTENT_CACHE), "utf8"));
    if (c && typeof c === "object" && c.resources && c.prompts) return c;
  } catch {
    // no cache yet
  }
  return null;
}

function writeContentCache(c) {
  try {
    const file = cachePath(CONTENT_CACHE);
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, file);
  } catch (err) {
    log("could not cache the guidance text: " + err.message);
  }
}

// The skills cache: { skills: [entries], files: { <skill:// uri>: contents[] } }, written whole.
function writeSkillsCache(skills, files) {
  try {
    const file = cachePath("skills");
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ skills, files }));
    fs.renameSync(tmp, file);
  } catch (err) {
    log("could not cache the skills: " + err.message);
  }
}

function readSkillFiles() {
  try {
    const c = JSON.parse(fs.readFileSync(cachePath("skills"), "utf8"));
    return c && isPlainObject(c.files) ? c.files : null;
  } catch {
    return null;
  }
}

let prefetched = false;
let skillsPrefetched = false;
let warnedOldPanel = false;
let prefetchId = 0;
// Prefetches write the same cache file, so they run one after another.
let prefetchChain = Promise.resolve();
function runPrefetch(task) {
  prefetchChain = prefetchChain.then(task).catch(() => {});
  return prefetchChain;
}

async function ask(method, params) {
  const res = await post(JSON.stringify({ jsonrpc: "2.0", id: "relay-prefetch-" + ++prefetchId, method, params }));
  const body = JSON.parse(res.text);
  if (!body || !body.result) throw new Error(method + " failed: " + JSON.stringify(body && body.error));
  return body.result;
}

// The relay's own modern requests (skill files). The panel needs no initialize for them.
async function askModern(method, params) {
  const msg = {
    jsonrpc: "2.0",
    id: "relay-prefetch-" + ++prefetchId,
    method,
    params: Object.assign({}, params, {
      _meta: {
        [META_VERSION]: MODERN_PROTOCOL_VERSIONS[0],
        [META_CAPABILITIES]: {},
        [META_CLIENT_INFO]: { name: "chroma-ae-relay", version: SERVER_INFO.version },
      },
    }),
  };
  const res = await post(JSON.stringify(msg), modernInfo(msg));
  const body = JSON.parse(res.text);
  if (!body || !body.result) throw new Error(method + " failed: " + JSON.stringify(body && body.error));
  return body.result;
}

// Once per process, after the panel answered a modern skills/list: keep the skill entries and read
// every file they list (into the skills cache, by URI; the guidance contents cache is not touched),
// so skills/get and resources/read of a skill file work while AE is closed. All or nothing: one failed read keeps the old cache.
// An older panel that does not know skills/list never gets here.
async function prefetchSkills(skills) {
  if (skillsPrefetched) return;
  skillsPrefetched = true;
  try {
    const files = {};
    for (const skill of skills) {
      const resources = skill && Array.isArray(skill.resources) ? skill.resources : [];
      for (const r of resources) {
        if (r && typeof r.uri === "string" && !(r.uri in files)) files[r.uri] = (await askModern("resources/read", { uri: r.uri })).contents;
      }
    }
    writeSkillsCache(skills, files);
  } catch (err) {
    skillsPrefetched = false;
    log("could not fetch the skills: " + (err && err.message ? err.message : String(err)));
  }
}

// Once per process, after the panel answered a list: fetch every prompt and resource it serves.
async function prefetchContents() {
  if (prefetched) return;
  prefetched = true;
  try {
    const cache = { resources: {}, prompts: {} };
    const resources = (await ask("resources/list", {})).resources || [];
    for (const r of resources) {
      if (r && typeof r.uri === "string") cache.resources[r.uri] = (await ask("resources/read", { uri: r.uri })).contents;
    }
    const prompts = (await ask("prompts/list", {})).prompts || [];
    for (const p of prompts) {
      if (!p || typeof p.name !== "string") continue;
      const arg = Array.isArray(p.arguments) && p.arguments[0] ? p.arguments[0].name : null;
      const entry = { arg, plain: await ask("prompts/get", { name: p.name }), marked: null };
      if (arg) entry.marked = await ask("prompts/get", { name: p.name, arguments: { [arg]: ARG_MARK } });
      cache.prompts[p.name] = entry;
    }
    writeContentCache(cache);
  } catch (err) {
    prefetched = false;
    log("could not fetch the guidance text: " + (err && err.message ? err.message : String(err)));
  }
}

// prompts/get from the cache: the plain text, or the marked one with the argument put in.
function cachedPrompt(entry, args) {
  const value = entry.arg && args && typeof args[entry.arg] === "string" ? args[entry.arg].trim() : "";
  if (!value || !entry.marked) return entry.plain;
  return JSON.parse(JSON.stringify(entry.marked), (_k, v) => (typeof v === "string" ? v.split(ARG_MARK).join(value) : v));
}

// The tool list for tools/list while the panel cannot answer: the toolset's cache, or for core the
// full cache; null when there is none.
function cachedToolList() {
  let list = readListCache("tools");
  if (!list && TOOLSET.toolset === "core") {
    // An upgrader from 0.7.0 has only the full cache. A full list beats a session with no
    // tools (listChanged is false, so Desktop would not ask again).
    list = readFullToolsCache();
    if (list && !warnedCoreCacheFallback) {
      warnedCoreCacheFallback = true;
      log("no core tools cache yet; answering tools/list from the full cache until AE has served the core list once");
    }
  }
  return list;
}

// Keep in step with server/src/mcp-modern.ts: the panel's modern error codes.
function rpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: Object.assign({ code, message }, data !== undefined ? { data } : {}) };
}

// How the panel classifies a request (server/src/mcp-modern.ts): "modern", "legacy", or an error reply.
function classifyOffline(msg, params) {
  const meta = isPlainObject(params._meta) ? params._meta : {};
  const v = meta[META_VERSION];
  if (v === undefined) {
    if (msg.method === "server/discover" || msg.method === "skills/list" || msg.method === "skills/get") {
      return rpcError(
        msg.id, -32602,
        "Invalid params: " + msg.method + " needs _meta[\"" + META_VERSION + "\"] (" + MODERN_PROTOCOL_VERSIONS[0] + ")",
        { supported: ALL_PROTOCOL_VERSIONS }
      );
    }
    return "legacy";
  }
  if (typeof v === "string" && MODERN_PROTOCOL_VERSIONS.indexOf(v) >= 0) {
    if (!isPlainObject(meta[META_CAPABILITIES])) {
      return rpcError(msg.id, -32602, "Invalid params: missing _meta[\"" + META_CAPABILITIES + "\"]");
    }
    return "modern";
  }
  if (typeof v === "string" && SUPPORTED_PROTOCOL_VERSIONS.indexOf(v) >= 0) return "legacy";
  return rpcError(msg.id, -32022, "Unsupported protocol version", { supported: ALL_PROTOCOL_VERSIONS, requested: v });
}

// A modern result: the payload plus resultType and the server's identity. cache: "private" or
// "public" for the answers a client may cache; the relay's own answers are never fresh for long, so ttlMs is 0.
function modernResult(id, payload, cache) {
  return {
    jsonrpc: "2.0",
    id,
    result: Object.assign({}, payload, cache ? { ttlMs: 0, cacheScope: cache } : {}, {
      resultType: "complete",
      _meta: { [META_SERVER_INFO]: SERVER_INFO },
    }),
  };
}

// The modern reply while the panel cannot answer (the panel's own shapes, from the caches).
function modernOfflineReply(msg, params, reason) {
  const id = msg.id;
  switch (msg.method) {
    case "server/discover": {
      const instructions = readInstructionsCache();
      return modernResult(
        id,
        Object.assign(
          {
            supportedVersions: ALL_PROTOCOL_VERSIONS,
            capabilities: {
              tools: { listChanged: false },
              prompts: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              extensions: { [SKILLS_EXTENSION]: {} },
            },
          },
          instructions ? { instructions } : {}
        ),
        "private"
      );
    }
    case "tools/list": {
      const tools = cachedToolList();
      return tools ? modernResult(id, { tools: ROUTING ? decorateTools(tools, sharedMode(msg)) : tools }, "private") : rpcError(id, -32603, reason);
    }
    case "prompts/list":
      return modernResult(id, { prompts: readListCache("prompts") || [] }, "public");
    case "resources/list":
      return modernResult(id, { resources: readListCache("resources", MODERN_RESOURCES_FILE) || [] }, "public");
    case "resources/templates/list":
      return modernResult(id, { resourceTemplates: [] }, "public");
    case "tools/call":
      return modernResult(id, { content: [{ type: "text", text: reason }], isError: true });
    case "resources/read":
    case "prompts/get": {
      if (msg.method === "resources/read" && typeof params.uri === "string" && params.uri.startsWith(SKILL_URI_PREFIX)) {
        const files = readSkillFiles();
        if (!files) return rpcError(id, -32603, reason);
        if (Object.prototype.hasOwnProperty.call(files, params.uri) && files[params.uri]) return modernResult(id, { contents: files[params.uri] }, "public");
        return rpcError(id, -32602, "Resource not found: " + params.uri, { uri: params.uri });
      }
      const cache = readContentCache();
      if (!cache) return rpcError(id, -32603, reason);
      if (msg.method === "resources/read") {
        const contents = typeof params.uri === "string" && Object.prototype.hasOwnProperty.call(cache.resources, params.uri) ? cache.resources[params.uri] : undefined;
        if (contents) return modernResult(id, { contents }, "public");
        return rpcError(id, -32602, "Resource not found: " + String(params.uri), { uri: params.uri });
      }
      const entry = typeof params.name === "string" && Object.prototype.hasOwnProperty.call(cache.prompts, params.name) ? cache.prompts[params.name] : undefined;
      if (entry) return modernResult(id, cachedPrompt(entry, params.arguments));
      return rpcError(id, -32602, "Invalid params: unknown prompt " + JSON.stringify(params.name) + ". Available: " + Object.keys(cache.prompts).join(", "));
    }
    case "skills/list":
      return modernResult(id, { skills: readListCache("skills") || [] }, "public");
    case "skills/get": {
      if (typeof params.uri !== "string") return rpcError(id, -32602, "Invalid params: uri is required");
      const skills = readListCache("skills");
      if (!skills) return rpcError(id, -32603, reason);
      const skill = skills.find((s) => s && s.uri === params.uri);
      if (!skill) return rpcError(id, -32602, "No skill is served at " + params.uri);
      return modernResult(id, { skill }, "public");
    }
    default:
      return rpcError(id, -32601, "Method not found: " + String(msg.method));
  }
}

// The reply for one message while the panel cannot answer, or null to send nothing.
function offlineReply(msg, reason) {
  if (!hasId(msg)) return null;
  const id = msg.id;
  const params = (msg.params && typeof msg.params === "object") ? msg.params : {};
  // Keep in step with server/src/mcp-rpc.ts (era classification): a request that names a 2026-07-28
  // protocol version in _meta is answered in the modern shape; everything else as before.
  const era = classifyOffline(msg, params);
  if (typeof era === "object") return era;
  if (era === "modern") return modernOfflineReply(msg, params, reason);
  switch (msg.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.indexOf(asked) >= 0 ? asked : SUPPORTED_PROTOCOL_VERSIONS[0];
      const instructions = readInstructionsCache();
      return {
        jsonrpc: "2.0",
        id,
        // The same capabilities as the panel, so a client that starts before AE still
        // asks for prompts and resources (their lists come from the cache below).
        result: Object.assign(
          {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              prompts: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
          },
          instructions ? { instructions } : {}
        ),
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
    case "prompts/list":
    case "resources/list": {
      const key = LIST_RESULT_KEY[msg.method];
      let list = readListCache(key);
      if (!list && key === "tools" && TOOLSET.toolset === "core") {
        // An upgrader from 0.7.0 has only the full cache. A full list beats a session with no
        // tools (listChanged is false, so Desktop would not ask again).
        list = readFullToolsCache();
        if (list && !warnedCoreCacheFallback) {
          warnedCoreCacheFallback = true;
          log("no core tools cache yet; answering tools/list from the full cache until AE has served the core list once");
        }
      }
      if (list) return { jsonrpc: "2.0", id, result: { [key]: ROUTING && key === "tools" ? decorateTools(list, sharedMode(msg)) : list } };
      // Before the panel has ever been reached, an empty list beats an error for these two.
      if (key !== "tools") return { jsonrpc: "2.0", id, result: { [key]: [] } };
      return { jsonrpc: "2.0", id, error: { code: -32000, message: reason } };
    }
    case "tools/call":
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: reason }], isError: true } };
    case "resources/read":
    case "prompts/get": {
      const cache = readContentCache();
      if (!cache) return { jsonrpc: "2.0", id, error: { code: -32000, message: reason } };
      if (msg.method === "resources/read") {
        const contents = typeof params.uri === "string" ? cache.resources[params.uri] : undefined;
        if (contents) return { jsonrpc: "2.0", id, result: { contents } };
        return { jsonrpc: "2.0", id, error: { code: -32002, message: "Resource not found: " + JSON.stringify(params.uri) + ". Use resources/list." } };
      }
      const entry = typeof params.name === "string" ? cache.prompts[params.name] : undefined;
      if (entry) return { jsonrpc: "2.0", id, result: cachedPrompt(entry, params.arguments) };
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: unknown prompt " + JSON.stringify(params.name) + ". Available: " + Object.keys(cache.prompts).join(", ") } };
    }
    default:
      if (KNOWN_METHODS.indexOf(msg.method) < 0) {
        return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + String(msg.method) } };
      }
      return { jsonrpc: "2.0", id, error: { code: -32000, message: reason } };
  }
}

function replyOffline(message, reason) {
  const messages = Array.isArray(message) ? message : [message];
  for (const msg of messages) {
    const reply = offlineReply(msg, reason);
    if (reply) send(reply);
  }
}

// A tool call that cannot reach the panel gets the exact reason (relay-diagnose.cjs: AE closed, an
// unsupported AE, no PlayerDebugMode, service down, another AE holds the port, token rejected...)
// instead of one text for everything. Never for initialize, ping or the list calls: they are
// answered offline at once and must stay instant. Any failure of the check, or CHROMA_AE_MCP_DIAGNOSE=off,
// keeps the old text.
// CHROMA_AE_MCP_DIAGNOSE_BUDGET_MS lowers it (a test knob); the default is 6 s.
const DIAGNOSE_BUDGET_MS = (() => {
  const n = Number.parseInt(process.env.CHROMA_AE_MCP_DIAGNOSE_BUDGET_MS || "", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 6000) : 6000;
})();

function involvesToolCall(message) {
  const list = Array.isArray(message) ? message : [message];
  return list.some((m) => m && typeof m === "object" && hasId(m) && m.method === "tools/call");
}

async function reasonFor(message, fallback, port) {
  if (!involvesToolCall(message)) return fallback;
  if (String(process.env.CHROMA_AE_MCP_DIAGNOSE || "").trim().toLowerCase() === "off") return fallback;
  let timer;
  try {
    const diag = require("./relay-diagnose.cjs");
    const res = await Promise.race([
      diag.diagnose({ port: port === undefined ? PORT : port, dataDir: dataDir() }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("diagnosis timed out")), DIAGNOSE_BUDGET_MS);
      }),
    ]);
    // ok means the service answers after all (the failed call was a race): keep the old text then.
    if (!res || res.ok || typeof res.message !== "string" || !res.message) return fallback;
    log(res.code + ": " + res.message);
    return res.message + (res.fix && res.fix[0] ? " " + res.fix[0] : "");
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Routing between several After Effects ----------
// Only with ROUTING on (see the header). Per-chat mode ("claude-code") keeps one binding; shared mode (any
// other client) names the project on each call.

const ROUTE_STATUS_MS = (() => {
  const n = Number.parseInt(process.env.CHROMA_AE_MCP_ROUTE_STATUS_MS || "", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 5000) : 5000;
})();
// A project read younger than this is trusted for matching in shared mode.
const PROJECT_FRESH_MS = (() => {
  const n = Number.parseInt(process.env.CHROMA_AE_MCP_ROUTE_FRESH_MS || "", 10);
  return Number.isFinite(n) && n > 0 ? n : 10000;
})();
const PROJECT_DESC_CHAT = "Which open project this chat works in. Only needed when a reply asks for it.";
const PROJECT_DESC_SHARED = "Which open project this call is for. Needed only when a reply asks for it; then pass it on every call in this chat.";
// These two never touch After Effects.
const NO_AE_TOOLS = ["ae_search_tools", "ae_get_tool_schema"];
// A call that may open, save as or close a project: the cached project of its service is stale after it.
const CHANGES_PROJECT = /save|session|run_jsx|skill_run|revert|collect|open|close|new_project|relink|version|import|replace/i;

// { port, ae_pid, project_path, label, boundAt, lastOkAt, notice } (per-chat mode only)
let binding = null;
// service key -> { path, at }: the open project last read from each After Effects.
const projectCache = new Map();
// relay-made id of a service's request (elicitation/create) -> { port, id } of the service that asked
const elicitMap = new Map();
let elicitSeq = 0;
// tools/call request key -> { port (null while the routing decision is pending), cancelled }
const inflight = new Map();
const callKey = (id) => typeof id + ":" + id;
// projects already announced after a match by expect alone (shared mode)
const announced = new Set();
// tools whose own schema already has a `project` property: left alone
const ownProject = new Set();
let ownProjectFromFull = false;
let routeId = 0;
let decideChain = Promise.resolve();

function sharedMode(message) {
  const m = modernInfo(message);
  const name = m && m.client ? m.client : clientName;
  return name !== "claude-code";
}

function noteOwnProject(tools) {
  for (const t of tools) {
    if (t && typeof t.name === "string" && isPlainObject(t.inputSchema) && isPlainObject(t.inputSchema.properties) && "project" in t.inputSchema.properties) {
      ownProject.add(t.name);
    }
  }
}

function ownsProject(name) {
  if (!ownProjectFromFull) {
    ownProjectFromFull = true;
    const full = readFullToolsCache();
    if (full) noteOwnProject(full);
  }
  return ownProject.has(name);
}

// The tool list with the optional `project` property added: ae_status only (per-chat), or every tool that
// touches After Effects and ae_invoke_tool (shared).
function decorateTools(tools, shared) {
  return tools.map((t) => {
    if (!t || typeof t.name !== "string") return t;
    if (shared ? NO_AE_TOOLS.indexOf(t.name) >= 0 : t.name !== "ae_status") return t;
    const schema = isPlainObject(t.inputSchema) ? t.inputSchema : { type: "object" };
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    if ("project" in props) return t;
    const property = { type: "string", description: shared ? PROJECT_DESC_SHARED : PROJECT_DESC_CHAT };
    return Object.assign({}, t, { inputSchema: Object.assign({}, schema, { properties: Object.assign({}, props, { project: property }) }) });
  });
}

// Mirrors normalizeGuardPath() in server/src/jsx.ts.
function normGuard(p) {
  const t = String(p).trim();
  if (t === "<unsaved>") return t;
  let n = t.replace(/\\/g, "/");
  if (n.length > 1 && n.endsWith("/")) n = n.slice(0, -1);
  return process.platform === "win32" ? n.toLowerCase() : n;
}

function sameProject(a, b) {
  return normGuard(a) === normGuard(b);
}

function realPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// The chat's folder for the folder rule, or null when it says nothing (a drive root, the home folder or
// an ancestor of it, the relay's own folder).
function chatFolder() {
  let cwd;
  try {
    cwd = realPath(process.cwd());
  } catch {
    return null;
  }
  if (path.parse(cwd).root === cwd) return null;
  const c = normGuard(cwd);
  const home = normGuard(realPath(os.homedir()));
  if (c === home || home.startsWith(c + "/")) return null;
  const here = normGuard(realPath(__dirname));
  if (c === here || c.startsWith(here + "/")) return null;
  return cwd;
}

function insideFolder(dir, file) {
  const d = normGuard(dir);
  return normGuard(file).startsWith(d.endsWith("/") ? d : d + "/");
}

function baseName(p) {
  const s = String(p).replace(/\\/g, "/");
  return s.slice(s.lastIndexOf("/") + 1);
}

function parentName(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  return parts.length >= 2 ? parts[parts.length - 2] : "";
}

// "After Effects 2026" from owner.json's ae_label ("2026", "Beta", ...).
function aeName(label) {
  if (!label) return "After Effects";
  return /^after effects/i.test(label) ? label : "After Effects " + label;
}

function startedText(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toISOString().slice(11, 19) + " UTC";
}

function svcKey(svc) {
  return svc.ae_pid !== null ? "ae" + svc.ae_pid : "port" + svc.port;
}

// Live services: folders whose owner.json names a running pid (the configured port first). exclude: a port
// to leave out (one that just refused the connection).
function liveServices(exclude) {
  const out = [];
  let list = [];
  try {
    list = ROUTING.common.listServiceFolders(ROUTING.stateDir, { basePort: ROUTING.base });
  } catch {
    return out;
  }
  for (const f of list) {
    if (!f.live || !f.owner || typeof f.port !== "number" || f.port === exclude) continue;
    out.push({
      port: f.port,
      ae_pid: typeof f.owner.ae_pid === "number" ? f.owner.ae_pid : null,
      started_at: f.owner.started_at,
      ae_label: typeof f.owner.ae_label === "string" ? f.owner.ae_label : "",
    });
  }
  return out;
}

// Where a message that binds nothing goes: the bound service, else the first live one, else the base port.
function plainPort(exclude) {
  const live = liveServices(exclude);
  if (binding && live.some((s) => s.port === binding.port)) return binding.port;
  return live.length ? live[0].port : ROUTING.base;
}

// Gives every item a unique label: the file name; then the parent folder before it; then the start time.
function assignLabels(items) {
  const base = items.map((it) => {
    if (it.path === "<unsaved>") return "Untitled project";
    if (it.path) return baseName(it.path);
    return aeName(it.aeLabel) + " (busy)";
  });
  const dups = (arr) => arr.map((l) => arr.filter((x) => x === l).length > 1);
  let labels = base.slice();
  let d = dups(labels);
  labels = labels.map((l, i) => (d[i] && items[i].path && items[i].path !== "<unsaved>" && parentName(items[i].path) ? parentName(items[i].path) + "/" + base[i] : l));
  d = dups(labels);
  labels = labels.map((l, i) => (d[i] ? l + " (started " + startedText(items[i].startedAt) + ")" : l));
  d = dups(labels);
  labels = labels.map((l, i) => (d[i] ? l + " #" + (i + 1) : l));
  items.forEach((it, i) => {
    it.label = labels[i];
    it.fileName = it.path && it.path !== "<unsaved>" ? baseName(it.path) : labels[i];
    it.stem = it.fileName.replace(/\.[^.]*$/, "");
  });
}

function buildItems(live) {
  const items = live.map((svc) => {
    const e = projectCache.get(svcKey(svc));
    return { svc, path: e ? e.path : null, startedAt: svc.started_at, aeLabel: svc.ae_label };
  });
  assignLabels(items);
  return items;
}

// The `project` argument against the items: the label, the full path, the file name with or without its
// extension; else a unique part of the name. An item, "ambiguous" or null.
function matchProject(arg, items) {
  const q = arg.trim().toLowerCase();
  const qp = normGuard(arg).toLowerCase();
  const exact = items.filter(
    (it) =>
      it.label.toLowerCase() === q ||
      (it.path && normGuard(it.path).toLowerCase() === qp) ||
      it.fileName.toLowerCase() === q ||
      it.stem.toLowerCase() === q
  );
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return "ambiguous";
  const part = items.filter((it) => it.label.toLowerCase().includes(q) || it.fileName.toLowerCase().includes(q));
  if (part.length === 1) return part[0];
  return part.length > 1 ? "ambiguous" : null;
}

function parseToolJson(result) {
  try {
    const o = JSON.parse(result.content[0].text);
    return isPlainObject(o) ? o : null;
  } catch {
    return null;
  }
}

// ae_status on one service, at most ROUTE_STATUS_MS: its parsed reply, or null. A late reply is left to
// finish on its own (the request is not aborted).
async function askStatus(svc) {
  const msg = { jsonrpc: "2.0", id: "relay-route-" + ++routeId, method: "tools/call", params: { name: "ae_status", arguments: {} } };
  const work = post(JSON.stringify(msg), null, svc.port).then((res) => parseToolJson(JSON.parse(res.text).result));
  work.catch(() => {});
  let timer;
  try {
    return await Promise.race([work, new Promise((resolve) => { timer = setTimeout(() => resolve(null), ROUTE_STATUS_MS); })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function refreshProject(svc) {
  const st = await askStatus(svc);
  if (st && st.ae_answered !== false && typeof st.project_path === "string") {
    projectCache.set(svcKey(svc), { path: st.project_path || "<unsaved>", at: Date.now() });
    return true;
  }
  return false;
}

// The open project of each live service. A read is made for the ones with none or older than
// PROJECT_FRESH_MS (all of them with force). allFresh: every one was read just now.
async function projectItems(live, force) {
  const now = Date.now();
  const need = live.filter((svc) => {
    const e = projectCache.get(svcKey(svc));
    return force || !e || now - e.at > PROJECT_FRESH_MS;
  });
  if (need.length) await Promise.all(need.map(refreshProject));
  return { items: buildItems(live), allFresh: need.length === live.length };
}

// The items from the cache, whatever its age; a service never read is read now.
async function cachedItems(live) {
  const never = live.filter((s) => !projectCache.has(svcKey(s)));
  if (never.length) await Promise.all(never.map(refreshProject));
  return buildItems(live);
}

// Matches on the cache first. A match whose own entry is old is read again alone and must still match;
// the other services are read only when nothing (or more than one) matches, or one was never read.
// resolve(items) gives { kind: "ok", item, ... } or another kind. Returns { items, r }.
async function resolveCached(live, resolve) {
  const readNow = new Set();
  const read = async (list) => {
    list.forEach((s) => readNow.add(svcKey(s)));
    await Promise.all(list.map(refreshProject));
  };
  const never = live.filter((s) => !projectCache.has(svcKey(s)));
  if (never.length) await read(never);
  let items = buildItems(live);
  let r = resolve(items);
  if (r.kind === "ok") {
    const svc = r.item.svc;
    const e = projectCache.get(svcKey(svc));
    if (readNow.has(svcKey(svc)) || (e && Date.now() - e.at <= PROJECT_FRESH_MS)) return { items, r };
    await read([svc]);
    items = buildItems(live);
    const r2 = resolve(items);
    if (r2.kind === "ok" && r2.item.svc === svc) return { items, r: r2 };
    r = r2;
  }
  const rest = live.filter((s) => !readNow.has(svcKey(s)));
  if (rest.length) {
    await read(rest);
    items = buildItems(live);
    r = resolve(items);
  }
  return { items, r };
}

// The tool call of a message when it touches After Effects (ae_search_tools and ae_get_tool_schema, also
// inside ae_invoke_tool, do not), else null. { name, args, wrapped }
function aeCallOf(message) {
  if (!isPlainObject(message) || message.method !== "tools/call" || !hasId(message)) return null;
  const p = isPlainObject(message.params) ? message.params : {};
  let name = p.name;
  let args = isPlainObject(p.arguments) ? p.arguments : {};
  let wrapped = false;
  if (name === "ae_invoke_tool") {
    wrapped = true;
    name = args.name;
    args = isPlainObject(args.arguments) ? args.arguments : {};
  }
  if (typeof name !== "string" || !name || NO_AE_TOOLS.indexOf(name) >= 0) return null;
  return { name, args, wrapped };
}

function stringArg(o) {
  return isPlainObject(o) && typeof o.project === "string" && o.project.trim() ? o.project.trim() : "";
}

function projectArgOf(eff, outer, shared) {
  if (!shared) return eff.name === "ae_status" ? stringArg(eff.args) : "";
  if (ownsProject(eff.name)) return "";
  return stringArg(eff.args) || (eff.wrapped ? stringArg(outer) : "");
}

function hasOwn(o, k) {
  return isPlainObject(o) && Object.prototype.hasOwnProperty.call(o, k);
}

// The message without the relay's `project` argument (everywhere it may stand).
function stripProject(message, eff, outer, shared) {
  let inner = false;
  let top = false;
  if (shared) {
    if (!ownsProject(eff.name)) {
      inner = hasOwn(eff.args, "project");
      top = eff.wrapped && hasOwn(outer, "project");
    }
  } else if (eff.name === "ae_status") {
    inner = hasOwn(eff.args, "project");
  }
  if (!inner && !top) return message;
  const copy = JSON.parse(JSON.stringify(message));
  const co = copy.params.arguments;
  if (inner) delete (eff.wrapped ? co.arguments : co).project;
  if (top) delete co.project;
  return copy;
}

// A tool result as the service would shape it (legacy, or modern for a 2026-07-28 request).
function toolReply(message, payload, isError) {
  const result = { content: [{ type: "text", text: JSON.stringify(payload) }] };
  if (isError) result.isError = true;
  const m = modernInfo(message);
  if (m && MODERN_PROTOCOL_VERSIONS.indexOf(m.version) >= 0) return modernResult(message.id, result);
  return { jsonrpc: "2.0", id: message.id, result };
}

// o: { shared, asked (the project that matched nothing or several), closed (label of a closed one) }
function listPayload(items, o) {
  const names = items.map((it) => it.label).join("; ");
  let lead;
  if (o.asked) lead = '"' + o.asked + '" does not name exactly one open project, so nothing was run.';
  else if (o.closed) lead = 'The After Effects this chat worked in ("' + o.closed + '") has closed, so nothing was run.';
  else if (o.shared) lead = "This call did not say which project it is for, so nothing was run.";
  else lead = "Several projects are open and this chat is not tied to one, so nothing was run.";
  const how = o.shared
    ? 'pass project: "<name>" on this call and on every After Effects call in this chat'
    : 'call ae_status with that project (project: "<name>")';
  const after = o.shared ? "then pass their answer as project on every call" : "then call ae_status with their answer as project and go on";
  const message =
    lead + " Open projects: " + names + ". If the user's message or this conversation names one of them, " + how +
    " and go on without asking. Otherwise ask the user one short question with the project names, " + after + ".";
  return {
    ok: false,
    error: "choose_project",
    nothing_ran: true,
    open_projects: items.map((it) => Object.assign({ project: it.label }, it.path ? { path: it.path } : { busy: true })),
    message,
  };
}

function noticeFor(why, label, previous) {
  const lead = 'This chat now works in "' + label + '"';
  let reason;
  if (why === "folder") reason = "its project file is inside this chat's folder";
  else if (why === "expect") reason = "the call named that project";
  else if (why === "reopened") reason = "the same project was reopened in another After Effects";
  else if (why === "restarted") reason = "the After Effects it worked in" + (previous ? ' ("' + previous + '")' : "") + " was restarted";
  else return null;
  return lead + ": " + reason + ". Tell the user in one line.";
}

function bindTo(item, why, previous) {
  binding = {
    port: item.svc.port,
    ae_pid: item.svc.ae_pid,
    project_path: item.path,
    label: item.label,
    boundAt: Date.now(),
    lastOkAt: 0,
    lostAt: 0,
    notice: noticeFor(why, item.label, previous),
  };
}

function bindSingle(svc) {
  const e = projectCache.get(svcKey(svc));
  binding = {
    port: svc.port,
    ae_pid: svc.ae_pid,
    project_path: e ? e.path : null,
    label: e ? (e.path === "<unsaved>" ? "Untitled project" : baseName(e.path)) : aeName(svc.ae_label),
    boundAt: Date.now(),
    lastOkAt: 0,
    lostAt: 0,
    notice: null,
  };
}

// Shared mode: the item the call is for. { kind: "ok", item, by } | { kind: "conflict", a, b } | { kind: "none" }
function resolveShared(items, projectArg, expectPath) {
  let byProject = null;
  let byExpect = null;
  if (projectArg) {
    const m = matchProject(projectArg, items);
    if (!m || m === "ambiguous") return { kind: "none" };
    byProject = m;
  }
  if (expectPath) {
    const m = items.filter((it) => it.path && sameProject(expectPath, it.path));
    if (m.length === 1) byExpect = m[0];
  }
  if (byProject && byExpect && byProject !== byExpect) return { kind: "conflict", a: byProject, b: byExpect };
  if (byProject) return { kind: "ok", item: byProject, by: "project" };
  if (byExpect) return { kind: "ok", item: byExpect, by: "expect" };
  return { kind: "none" };
}

// The routing decision for a call that touches After Effects: { port, bodyText, ... } to send, or
// { answer } to reply with and send nothing.
async function decideCall(message, eff, exclude) {
  if (process.env.CHROMA_AE_MCP_ROUTE_TEST_THROW) throw new Error("routing test failure");
  const shared = sharedMode(message);
  const outer = message.params.arguments;
  const live = liveServices(exclude);
  const projectArg = projectArgOf(eff, outer, shared);
  const expectPath = isPlainObject(eff.args.expect) && typeof eff.args.expect.project_path === "string" && eff.args.expect.project_path.trim() ? eff.args.expect.project_path : "";
  const bodyText = JSON.stringify(stripProject(message, eff, outer, shared));
  const isError = eff.name !== "ae_status";
  const answer = (payload, err) => ({ answer: toolReply(message, payload, err === undefined ? isError : err) });
  const changes = CHANGES_PROJECT.test(eff.name);
  const forward = (svc, extra) => {
    const key = svcKey(svc);
    if (changes) {
      const e = projectCache.get(key);
      if (e) e.at = 0;
    }
    return Object.assign({ port: svc.port, bodyText, eff, invalidateKey: changes ? key : null }, extra || {});
  };

  if (shared) {
    if (!live.length) return { port: ROUTING.base, bodyText, eff };
    if (live.length === 1 && !projectArg) return forward(live[0]);
    if (!projectArg && !expectPath) return answer(listPayload(await cachedItems(live), { shared: true }));
    const got = await resolveCached(live, (items) => resolveShared(items, projectArg, expectPath));
    const r = got.r;
    if (r.kind === "ok") {
      let notice = null;
      const key = r.item.path ? normGuard(r.item.path) : "";
      if (r.by === "expect" && live.length > 1 && key && !announced.has(key)) {
        announced.add(key);
        notice = 'This call went to "' + r.item.label + '": its expect.project_path named that project. Tell the user in one line.';
      }
      return forward(r.item.svc, { notice });
    }
    if (r.kind === "conflict") {
      return answer({
        ok: false,
        error: "project_conflict",
        nothing_ran: true,
        message:
          'The call names two projects: project "' + projectArg + '" is "' + r.a.label + '" and expect.project_path is "' + r.b.label +
          '", which are open in different After Effects, so nothing was run. Pass one project.',
      });
    }
    return answer(listPayload(got.items, { shared: true, asked: projectArg }));
  }

  // Per-chat mode.
  if (projectArg && live.length) {
    const got = await resolveCached(live, (items) => {
      const m = matchProject(projectArg, items);
      return m && m !== "ambiguous" ? { kind: "ok", item: m } : { kind: "none" };
    });
    if (got.r.kind === "ok") {
      bindTo(got.r.item, "explicit");
      return forward(got.r.item.svc);
    }
    return answer(listPayload(got.items, { asked: projectArg }));
  }
  if (binding) {
    const cur = live.find((s) => s.port === binding.port && s.ae_pid === binding.ae_pid);
    if (cur) return chatBound(cur, live, expectPath, forward, answer);
    return chatGone(live, bodyText, eff, forward, answer);
  }
  if (!live.length) return { port: ROUTING.base, bodyText, eff };
  if (live.length === 1) {
    bindSingle(live[0]);
    return forward(live[0]);
  }
  const got = await projectItems(live, true);
  let pick = null;
  let why = "";
  if (expectPath) {
    const m = got.items.filter((it) => it.path && sameProject(expectPath, it.path));
    if (m.length === 1) {
      pick = m[0];
      why = "expect";
    }
  }
  if (!pick) {
    const folder = chatFolder();
    if (folder) {
      const m = got.items.filter((it) => it.path && it.path !== "<unsaved>" && insideFolder(folder, it.path));
      if (m.length === 1) {
        pick = m[0];
        why = "folder";
      }
    }
  }
  if (pick) {
    bindTo(pick, why);
    return forward(pick.svc);
  }
  return answer(listPayload(got.items, {}));
}

// Rule 1: the bound service is still there.
async function chatBound(cur, live, expectPath, forward, answer) {
  if (expectPath) {
    const known = (svc) => {
      const e = projectCache.get(svcKey(svc));
      return e ? e.path : null;
    };
    const mine = () => known(cur);
    if (mine() === null || !sameProject(expectPath, mine())) {
      const unknown = live.filter((s) => known(s) === null);
      if (unknown.length) await Promise.all(unknown.map(refreshProject));
      if (mine() === null || !sameProject(expectPath, mine())) {
        const hits = live.filter((s) => s !== cur && known(s) !== null && sameProject(expectPath, known(s)));
        if (hits.length === 1) {
          const items = buildItems(live);
          const here = items.find((it) => it.svc === cur);
          const there = items.find((it) => it.svc === hits[0]);
          return answer({
            ok: false,
            error: "other_project",
            nothing_ran: true,
            message:
              'This chat works in "' + here.label + '". The call is for "' + there.label + '", which is open in another After Effects, so nothing was run. ' +
              'To work in "' + there.label + '", call ae_status with project: "' + there.label + '", then repeat the call.',
          }, true);
        }
      }
    }
  }
  return forward(cur);
}

// Rule 4: the bound service is gone.
async function chatGone(live, bodyText, eff, forward, answer) {
  const old = binding;
  if (!live.length) {
    // The moment none was live: a restart is a service that started after it.
    if (!old.lostAt) old.lostAt = Date.now();
    return { port: old.port, bodyText, eff };
  }
  const got = await projectItems(live, true);
  if (old.project_path && old.project_path !== "<unsaved>") {
    const m = got.items.filter((it) => it.path && sameProject(old.project_path, it.path));
    if (m.length === 1) {
      bindTo(m[0], "reopened");
      return forward(m[0].svc);
    }
  }
  if (live.length === 1 && old.lostAt) {
    const started = Date.parse(live[0].started_at);
    if (Number.isFinite(started) && started > old.lostAt) {
      bindTo(got.items[0], "restarted", old.label);
      return forward(live[0]);
    }
  }
  return answer(listPayload(got.items, { closed: old.label }));
}

// A batch with a call that touches After Effects is routed only when it cannot be wrong: one live service
// and no `project` in it. Otherwise every request in it is answered with an error and nothing is sent.
function routeBatch(batch, exclude, plain) {
  const calls = batch.filter((m) => aeCallOf(m));
  if (!calls.length) return plain();
  const named = calls.some((m) => {
    const args = isPlainObject(m.params) ? m.params.arguments : null;
    return hasOwn(args, "project") || (isPlainObject(args) && hasOwn(args.arguments, "project"));
  });
  if (liveServices(exclude).length <= 1 && !named) return plain();
  const answers = batch
    .filter((m) => isPlainObject(m) && hasId(m))
    .map((m) => rpcError(m.id, -32600, "A batch with a call that touches After Effects can't be routed here. Send the calls one at a time. Nothing was run."));
  return { answers };
}

// What to send for one message: { port, bodyText, eff?, notice?, invalidateKey? }, { answer } or { answers }.
function routeMessage(message, exclude) {
  const plain = () => ({ port: plainPort(exclude), bodyText: JSON.stringify(message) });
  if (Array.isArray(message)) return Promise.resolve(routeBatch(message, exclude, plain));
  const eff = aeCallOf(message);
  if (!eff) return Promise.resolve(plain());
  // Decisions run one after another, so parallel first calls choose once.
  const run = () => decideCall(message, eff, exclude).catch((err) => {
    // A call that touches After Effects is never sent on a guess.
    log("routing failed: " + (err && err.stack ? err.stack : String(err)));
    return {
      answer: toolReply(
        message,
        { ok: false, error: "routing_failed", nothing_ran: true, message: "The relay could not tell which After Effects this call is for, so nothing was run." },
        true
      ),
    };
  });
  const p = decideChain.then(run, run);
  decideChain = p.then(() => {}, () => {});
  return p;
}

// Bookkeeping after a service answered: last reply time, the open project, a pending notice.
function afterReply(route, port, body) {
  if (binding && port === binding.port) binding.lastOkAt = Date.now();
  const eff = route.eff;
  if (!eff) return;
  if (route.invalidateKey) {
    const e = projectCache.get(route.invalidateKey);
    if (e) e.at = 0;
  }
  if (eff.name === "ae_status" && body && body.result) {
    const st = parseToolJson(body.result);
    if (st && st.ae_answered !== false && typeof st.project_path === "string") {
      const p = st.project_path || "<unsaved>";
      const svc = liveServices(null).find((s) => s.port === port);
      if (svc) projectCache.set(svcKey(svc), { path: p, at: Date.now() });
      if (binding && binding.port === port) {
        binding.project_path = p;
        binding.label = p === "<unsaved>" ? "Untitled project" : baseName(p);
      }
    }
  }
  const own = !!route.notice;
  const notice = route.notice || (binding && port === binding.port ? binding.notice : null);
  if (notice && body && body.result && Array.isArray(body.result.content)) {
    body.result.content.push({ type: "text", text: notice });
    if (own) route.notice = null;
    else binding.notice = null;
  }
}

// A notifications/cancelled goes to the service that runs the call, or the one that sent the request it names.
// A call still waiting for its routing decision is stopped there instead, and gets no reply.
async function handleCancel(message) {
  const rid = isPlainObject(message.params) ? message.params.requestId : undefined;
  let out = message;
  let port;
  const asked = rid !== undefined ? elicitMap.get(String(rid)) : undefined;
  if (asked) {
    port = asked.port;
    out = Object.assign({}, message, { params: Object.assign({}, message.params, { requestId: asked.id }) });
  } else {
    const entry = typeof rid === "string" || typeof rid === "number" ? inflight.get(callKey(rid)) : undefined;
    if (entry && entry.port === null) {
      entry.cancelled = true;
      return;
    }
    port = entry ? entry.port : plainPort(null);
  }
  try {
    await post(JSON.stringify(out), undefined, port);
  } catch (err) {
    log("could not pass a cancel to the panel: " + (err && err.message ? err.message : String(err)));
  }
}

async function relay(message) {
  let key = null;
  let entry = null;
  if (ROUTING && isPlainObject(message)) {
    if (message.method === "notifications/cancelled" && !hasId(message)) return handleCancel(message);
    if (message.method === "tools/call" && hasId(message)) {
      key = callKey(message.id);
      entry = { port: null, cancelled: false };
      inflight.set(key, entry);
    }
  }
  try {
    await relayMessage(message, entry);
  } finally {
    if (key !== null && inflight.get(key) === entry) inflight.delete(key);
  }
}

async function relayMessage(message, entry) {
  // The client's answer to a request the panel sent (elicitation/create): pass it on; there is nothing to reply.
  if (message && typeof message === "object" && !Array.isArray(message) && message.method === undefined && ("result" in message || "error" in message)) {
    let answerPort;
    let answer = message;
    if (ROUTING) {
      const asked = elicitMap.get(String(message.id));
      if (asked) {
        elicitMap.delete(String(message.id));
        answerPort = asked.port;
        answer = Object.assign({}, message, { id: asked.id });
      } else {
        answerPort = plainPort(null);
      }
    }
    try {
      await post(JSON.stringify(answer), undefined, answerPort);
    } catch (err) {
      log("could not pass a client answer to the panel: " + (err && err.message ? err.message : String(err)));
    }
    return;
  }
  const modern = modernInfo(message);
  let res;
  let route = null;
  let port = PORT;
  let text = JSON.stringify(message);
  let exclude = null;
  for (;;) {
    if (ROUTING) {
      route = await routeMessage(message, exclude);
      // Cancelled while waiting for the decision: nothing is sent and nothing is answered.
      if (entry && entry.cancelled) return;
      if (route.answer) {
        send(route.answer);
        return;
      }
      if (route.answers) {
        for (const a of route.answers) send(a);
        return;
      }
      port = route.port;
      text = route.bodyText;
      if (entry) entry.port = port;
    }
    try {
      res = await post(text, modern, port);
      break;
    } catch (err) {
      if (!(err instanceof PanelUnavailable)) throw err;
      // Nothing was sent to a refused connection: the next live service may take it, once.
      if (ROUTING && err.notSent && exclude === null) {
        exclude = port;
        continue;
      }
      replyOffline(message, await reasonFor(message, err.message, port));
      return;
    }
  }
  let storeCopies = [];
  if (res.status === 401) {
    storeCopies = findPackagedTokenCopies();
    if (storeCopies.length) {
      // The service rewrites a stale packaged copy when it rejects a request. Give it a moment, and if
      // the token we read has changed, send the same request once more. The retry is safe because a 401
      // means the service did nothing with the request: auth is checked before any routing.
      await new Promise((resolve) => setTimeout(resolve, STORE_COPY_WAIT_MS));
      let after = "";
      try { after = readToken(); } catch {}
      if (after && after !== res.token) {
        try {
          res = await post(text, modern, port);
        } catch (err) {
          if (!(err instanceof PanelUnavailable)) throw err;
          replyOffline(message, await reasonFor(message, err.message, port));
          return;
        }
      }
    }
  }
  if (res.status === 202) return;
  if (res.status === 401) {
    if (storeCopies.length) {
      // Not diagnosed: inside the package the "real" token path is the stale copy too, so the check
      // could not see the difference.
      replyOffline(message, storeCopyMessage(storeCopies[0]));
      return;
    }
    replyOffline(
      message,
      await reasonFor(
        message,
        "The Chroma AE MCP panel rejected the token in " + TOKEN_PATH +
          ". Another After Effects, or an old Chroma service, may hold the port with a different token. " +
          "Quit After Effects, make sure no AfterFX.exe is left in Task Manager, and start it again. " +
          'Running node "' + path.join(__dirname, "relay-diagnose.cjs") + '" tells which.',
        port
      )
    );
    return;
  }
  let body;
  try {
    body = JSON.parse(res.text);
  } catch {
    replyOffline(message, "The Chroma AE MCP panel sent an unreadable reply (HTTP " + res.status + ").");
    return;
  }
  const listKey = !Array.isArray(message) ? LIST_RESULT_KEY[message.method] : undefined;
  if (listKey && body.result && Array.isArray(body.result[listKey])) {
    const olderPanel =
      listKey === "tools" &&
      TOOLSET.toolset === "core" &&
      !body.result.tools.some((t) => t && t.name === "ae_search_tools");
    if (olderPanel) {
      // An older panel ignores the header and serves the full list. Pass it on, but do not
      // file it under the core toolset.
      if (!warnedOldPanel) {
        warnedOldPanel = true;
        log("the panel does not know the core toolset (no ae_search_tools in its list); showing its full list.");
      }
    } else {
      writeListCache(listKey, body.result[listKey], modern && listKey === "resources" ? MODERN_RESOURCES_FILE : undefined);
    }
  }
  if (
    !Array.isArray(message) &&
    message.method === "initialize" &&
    TOOLSET.toolset === "core" &&
    body.result &&
    typeof body.result.instructions === "string"
  ) {
    writeInstructionsCache(body.result.instructions);
  }
  // A modern server/discover carries the same instructions as initialize.
  if (
    modern &&
    message.method === "server/discover" &&
    TOOLSET.toolset === "core" &&
    body.result &&
    typeof body.result.instructions === "string"
  ) {
    writeInstructionsCache(body.result.instructions);
  }
  let reply = body;
  if (ROUTING) {
    afterReply(route, port, body);
    // The cache above holds the list as the panel served it; the client gets it with `project` added.
    if (listKey === "tools" && body.result && Array.isArray(body.result.tools)) {
      noteOwnProject(body.result.tools);
      reply = Object.assign({}, body, { result: Object.assign({}, body.result, { tools: decorateTools(body.result.tools, sharedMode(message)) }) });
    }
  }
  send(reply);
  // After the reply, so the client never waits on it; the process stays up until it is written.
  if (listKey === "prompts" || listKey === "resources") await runPrefetch(prefetchContents);
  if (modern && message.method === "skills/list" && body.result && Array.isArray(body.result.skills)) {
    await runPrefetch(() => prefetchSkills(body.result.skills));
  }
}

let pending = 0;
let stdinClosed = false;

// Exits once stdin has closed and every reply is out. On macOS a pipe is written asynchronously, so a
// process.exit straight after a large reply cut it at 64 KB; an empty write's callback runs only after
// every earlier write has been handed to the OS.
let exiting = false;
function maybeExit() {
  if (!stdinClosed || pending !== 0 || exiting) return;
  exiting = true;
  process.stdout.write("", () => process.exit(0));
}

process.stdout.on("error", () => process.exit(0));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (message === null || typeof message !== "object") {
    send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  observeInitialize(message);
  observeModern(message);
  pending++;
  relay(message)
    .catch((err) => {
      log("relay failed: " + (err && err.stack ? err.stack : String(err)));
      replyOffline(message, "Relay error: " + (err && err.message ? err.message : String(err)));
    })
    .finally(() => {
      pending--;
      maybeExit();
    });
});
rl.on("close", () => {
  stdinClosed = true;
  maybeExit();
});
