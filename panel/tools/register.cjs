// One-click registration of the chroma-ae MCP with the clients on this
// machine, for the panel's Register buttons. No dependencies.
//
// - Claude Code: `claude mcp add --scope user chroma-ae -- <node> <stdio-relay.cjs>`
//   (the CLI owns .claude.json, so only a restore after a cut-off switch writes it). The relay routes
//   each chat to the right After Effects when several are open, and reads the
//   token itself, so a new token needs no change. Without Node it falls back to
//   `--transport http` with the Bearer token: one After Effects (the main port)
//   and a new token means registering again.
// - Claude Desktop, Cursor and Codex: the same relay, started with the machine's
//   Node. Their config files never hold the token.
// - An existing direct (http) Claude Code entry is switched to the relay by
//   upgradeClaudeCodeEntry, which the service calls once a second After Effects
//   binds a port past the main one; a single After Effects is never touched.
//
// Config files are backed up (<file>.chroma-bak) before they are written,
// and only the chroma-ae entry is touched.
"use strict";

const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const NAME = "chroma-ae";

// The folder in `root` named like a Node version (v20.11.1) with the highest version, compared by
// number (v9 is older than v18), or null. `sub` is added after it (nvm keeps node in <version>/bin).
function newestVersionDir(root, sub) {
  let names;
  try {
    names = fs.readdirSync(root);
  } catch (e) {
    return null;
  }
  let best = null;
  let bestParts = null;
  for (const name of names) {
    const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(name);
    if (!m) continue;
    const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
    let newer = bestParts === null;
    for (let i = 0; !newer && i < 3; i++) {
      if (parts[i] !== bestParts[i]) {
        newer = parts[i] > bestParts[i];
        break;
      }
    }
    if (newer) {
      best = name;
      bestParts = parts;
    }
  }
  return best === null ? null : path.join(root, best, sub || "");
}

// Where Node and the Claude Code CLI usually live when PATH (which CEP may
// not share with the user's shell) doesn't have them. Existence checks only; `vars` is the
// environment (process.env). The first entries are the ones checked before any later addition.
function usualDirs(platform, home, appData, vars) {
  const v = vars || {};
  if (platform === "win32") {
    const node = ["C:\\Program Files\\nodejs", path.join(appData, "nvm", "current")];
    // nvm-windows: NVM_SYMLINK is the folder it links to the active version; NVM_HOME holds one folder per version.
    if (v.NVM_SYMLINK) node.push(v.NVM_SYMLINK);
    if (v.NVM_HOME) {
      const newest = newestVersionDir(v.NVM_HOME, "");
      if (newest) node.push(newest);
    }
    node.push(path.join(v.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Volta", "bin"));
    node.push("C:\\Program Files (x86)\\nodejs");
    node.push(path.join(home, "scoop", "shims"));
    return {
      node,
      claude: [path.join(home, ".local", "bin"), path.join(appData, "npm")],
    };
  }
  const node = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", path.join(home, ".volta", "bin")];
  const nvm = newestVersionDir(path.join(home, ".nvm", "versions", "node"), "bin");
  if (nvm) node.push(nvm);
  node.push(path.join(home, ".local", "share", "fnm", "aliases", "default", "bin"));
  node.push(path.join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"));
  node.push(path.join(home, ".asdf", "shims"));
  node.push(path.join(home, ".local", "bin"));
  return {
    node,
    claude: [path.join(home, ".local", "bin"), path.join(home, ".claude", "local"), "/opt/homebrew/bin", "/usr/local/bin"],
  };
}

function defaultEnv() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  return {
    platform: process.platform,
    home,
    appData,
    // Claude Code's own config folder (settings.json): CLAUDE_CONFIG_DIR moves it, as in Claude Code.
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
    // Where Claude Code keeps .claude.json (the user-scope MCP entries): inside CLAUDE_CONFIG_DIR when that is
    // set, else in the home folder (not in ~/.claude). "" means the home folder.
    claudeJsonDir: process.env.CLAUDE_CONFIG_DIR || "",
    pathEnv: process.env.PATH || "",
    dirs: usualDirs(process.platform, home, appData, process.env),
    relayPath: path.join(__dirname, "stdio-relay.cjs"),
    // Asynchronous, so the panel stays responsive while a CLI runs.
    // Resolves { status, stdout, stderr, error }; never rejects.
    exec: (file, args, opts) =>
      new Promise((resolve) => {
        try {
          childProcess.execFile(
            file,
            args,
            Object.assign({ encoding: "utf8", timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, opts || {}),
            (error, stdout, stderr) => {
              if (!error) {
                resolve({ status: 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
                return;
              }
              const numeric = typeof error.code === "number";
              resolve({
                status: numeric ? error.code : null,
                stdout: String(stdout || ""),
                stderr: String(stderr || ""),
                error: numeric && !error.killed ? undefined : error,
              });
            }
          );
        } catch (error) {
          resolve({ status: null, stdout: "", stderr: "", error });
        }
      }),
  };
}

function exists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

// First existing file named `names` on PATH, then in `extra` folders.
function findOnPath(env, names, extra) {
  const sep = env.platform === "win32" ? ";" : ":";
  const dirs = env.pathEnv.split(sep).filter(Boolean).concat(extra || []);
  for (const dir of dirs) {
    for (const n of names) {
      const full = path.join(dir.replace(/^"|"$/g, ""), n);
      if (exists(full)) return full;
    }
  }
  return null;
}

function findNode(env) {
  return findOnPath(env, env.platform === "win32" ? ["node.exe"] : ["node"], (env.dirs && env.dirs.node) || []);
}

function findClaude(env) {
  return findOnPath(env, env.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"], (env.dirs && env.dirs.claude) || []);
}

// ---------- config files ----------

function desktopConfigPath(env) {
  if (env.platform === "win32") return path.join(env.appData, "Claude", "claude_desktop_config.json");
  if (env.platform === "darwin") return path.join(env.home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  return path.join(env.home, ".config", "Claude", "claude_desktop_config.json");
}

function cursorConfigPath(env) {
  return path.join(env.home, ".cursor", "mcp.json");
}

function codexConfigPath(env) {
  return path.join(env.home, ".codex", "config.toml");
}

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (text.trim() === "") return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new Error(file + " isn't plain JSON (comments?); edit it by hand.");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(file + " isn't plain JSON (comments?); edit it by hand.");
  }
  return value;
}

// The first backup is kept: later writes never replace <file>.chroma-bak, so
// the user's original stays recoverable. A symlinked config is written
// through to its target instead of being replaced by a regular file.
function backupAndWrite(file, text) {
  let target = file;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) target = fs.realpathSync(file);
  } catch (e) {
    target = file;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target) && !fs.existsSync(file + ".chroma-bak")) fs.copyFileSync(target, file + ".chroma-bak");
  const tmp = target + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, target);
}

function setJsonServer(file, entry) {
  const cfg = readJson(file);
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") cfg.mcpServers = {};
  if (entry) cfg.mcpServers[NAME] = entry;
  else delete cfg.mcpServers[NAME];
  backupAndWrite(file, JSON.stringify(cfg, null, 2) + "\n");
}

// ---------- Code Mode for Claude Code (the gear menu's experimental switch) ----------
// Claude Code's Code Mode (it writes JavaScript that makes several tool calls in one step) is
// turned on by this variable in the `env` block of Claude Code's user settings.json. It is
// experimental, off by default, and only takes effect in Claude Code terminal sessions started
// after the change (not the Desktop app or VS Code). Only this one key is touched.
const CODE_MODE_VAR = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE";
const CODE_MODE_MIN_VERSION = "2.1.323";

function claudeSettingsPath(env) {
  return path.join(env.claudeConfigDir || path.join(env.home, ".claude"), "settings.json");
}

function codeModeOn(value) {
  return value === "1" || value === 1 || value === true || value === "true";
}

// { ok, enabled, file } or { ok: false, enabled: false, file, error } when settings.json can't be read.
function codeModeState(env) {
  const file = claudeSettingsPath(env);
  try {
    const cfg = readJson(file);
    const vars = cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env) ? cfg.env : {};
    return { ok: true, enabled: codeModeOn(vars[CODE_MODE_VAR]), file };
  } catch (e) {
    return { ok: false, enabled: false, file, error: e && e.message ? e.message : String(e) };
  }
}

// Turns Code Mode on or off in Claude Code's settings.json and returns the state after it. Throws
// (and writes nothing) when the file isn't plain JSON or its `env` isn't an object. Nothing is
// written when the setting is already as asked, so an untouched file stays byte for byte the same.
function setCodeMode(env, on) {
  const file = claudeSettingsPath(env);
  const cfg = readJson(file);
  if (cfg.env !== undefined && (cfg.env === null || typeof cfg.env !== "object" || Array.isArray(cfg.env))) {
    throw new Error(file + ': "env" isn\'t an object; edit it by hand.');
  }
  const current = cfg.env ? cfg.env[CODE_MODE_VAR] : undefined;
  if (on ? current === "1" : !codeModeOn(current)) return codeModeState(env);
  if (on) {
    if (!cfg.env) cfg.env = {};
    cfg.env[CODE_MODE_VAR] = "1";
  } else if (cfg.env) {
    delete cfg.env[CODE_MODE_VAR];
    if (Object.keys(cfg.env).length === 0) delete cfg.env;
  }
  backupAndWrite(file, JSON.stringify(cfg, null, 2) + "\n");
  return codeModeState(env);
}

function hasJsonServer(file) {
  try {
    const cfg = readJson(file);
    return Boolean(cfg.mcpServers && cfg.mcpServers[NAME]);
  } catch (e) {
    return false;
  }
}

// TOML literal strings ('...') need no escaping for Windows paths; a path
// holding a single quote falls back to a basic string.
function tomlString(s) {
  if (s.indexOf("'") === -1 && !/[\r\n]/.test(s)) return "'" + s + "'";
  return JSON.stringify(s);
}

const NAME_PATTERN = "(?:" + NAME + "|\"" + NAME + "\"|'" + NAME + "')";
const TABLE_RE = new RegExp("^\\s*\\[\\s*mcp_servers\\s*\\.\\s*" + NAME_PATTERN + "\\s*\\]\\s*(?:#.*)?$");
const SUB_RE = new RegExp("^\\s*\\[\\s*mcp_servers\\s*\\.\\s*" + NAME_PATTERN + "\\s*\\.");
const MCP_SERVERS_TABLE_RE = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/;
const DOTTED_RE = new RegExp("^\\s*mcp_servers\\s*\\.\\s*" + NAME_PATTERN + "\\s*[.=]");
const KEY_UNDER_TABLE_RE = new RegExp("^\\s*" + NAME_PATTERN + "\\s*[.=]");
const INLINE_RE = new RegExp("^\\s*mcp_servers\\s*=.*" + NAME);

// chroma-ae defined some other way than its own [mcp_servers.chroma-ae] table:
// an inline table, keys under [mcp_servers], or dotted keys. Appending a table
// would duplicate it and make the file invalid, so these are left to the user.
function tomlHasOtherForm(lines) {
  let inMcpServers = false;
  for (const l of lines) {
    if (/^\s*\[/.test(l)) inMcpServers = MCP_SERVERS_TABLE_RE.test(l);
    if (DOTTED_RE.test(l) || INLINE_RE.test(l)) return true;
    if (inMcpServers && KEY_UNDER_TABLE_RE.test(l)) return true;
  }
  return false;
}

const OTHER_FORM_MESSAGE =
  "chroma-ae is defined in ~/.codex/config.toml in a form this panel doesn't edit (an inline table, keys under [mcp_servers] or dotted keys). Edit that file by hand instead.";

// Lines of the [mcp_servers.chroma-ae] table (and its subtables), as [start, end).
function tomlTableRange(lines) {
  const start = lines.findIndex((l) => TABLE_RE.test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !(/^\s*\[/.test(lines[end]) && !SUB_RE.test(lines[end]))) end++;
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  return [start, end];
}

/** Returns `toml` with the chroma-ae table replaced by `table` lines (or removed when null). Throws when chroma-ae is defined in another form. */
function upsertTomlTable(toml, table) {
  const lines = toml.replace(/\r\n/g, "\n").split("\n");
  const range = tomlTableRange(lines);
  if (!range && tomlHasOtherForm(lines)) throw new Error(OTHER_FORM_MESSAGE);
  if (range) {
    lines.splice(range[0], range[1] - range[0], ...(table || []));
    if (!table) {
      while (range[0] < lines.length && range[0] > 0 && lines[range[0]].trim() === "" && lines[range[0] - 1].trim() === "") {
        lines.splice(range[0], 1);
      }
    }
    return lines.join("\n");
  }
  if (!table) return toml;
  let body = toml.replace(/\s+$/, "");
  if (body !== "") body += "\n\n";
  return body + table.join("\n") + "\n";
}

function codexTable(nodePath, relayPath) {
  return ["[mcp_servers." + NAME + "]", "command = " + tomlString(nodePath), "args = [" + tomlString(relayPath) + "]"];
}

// ---------- clients ----------

function stdioEntry(env) {
  const node = findNode(env);
  if (!node) throw new Error("Node.js was not found on this machine. Install Node 18 or newer from nodejs.org, then try again.");
  if (!exists(env.relayPath)) throw new Error("The relay is missing at " + env.relayPath + ".");
  return { command: node, args: [env.relayPath] };
}

// Stdio clients may load every tool schema into context, so they get the small "core" toolset.
// A NEW Desktop entry gets CHROMA_AE_MCP_TOOLSET=core written into its env
// (explicit, and harmless). An entry without the variable gets core anyway: with the variable
// unset, the relay sends core for every client, Claude Code included (stdio-relay.cjs, resolveToolset).
// The panel serves core too when a request has no X-Chroma-Toolset header (toolsets.ts, parseToolset),
// so a Claude Code chat gets the same tool list over HTTP and through the relay. Only a direct entry
// with an X-Chroma-Toolset: full header differs; the upgrade carries that over as CHROMA_AE_MCP_TOOLSET=full.
// An entry the user already has keeps its env (and any other keys);
// a toolset the user set themselves, even "full", is left as it is.
const TOOLSET_ENV = "CHROMA_AE_MCP_TOOLSET";

// opts.toolset === "core" is the user's explicit choice (the panel's button): it adds the variable to an
// existing entry that has none. Without it, core is added only to a NEW entry. An existing entry without
// the variable is left alone: the relay gives Claude Desktop core by default, and "full" in the env
// opts out, so registering again never needs to write it.
function desktopEntry(env, old, opts) {
  const entry = stdioEntry(env);
  const isNew = !(old && typeof old === "object" && !Array.isArray(old));
  const prev = isNew ? {} : old;
  const prevEnv = prev.env && typeof prev.env === "object" && !Array.isArray(prev.env) ? prev.env : {};
  const mergedEnv = Object.assign({}, prevEnv);
  const explicit = Boolean(opts && opts.toolset === "core");
  if (!(TOOLSET_ENV in mergedEnv) && (isNew || explicit)) mergedEnv[TOOLSET_ENV] = "core";
  const out = Object.assign({}, prev, entry);
  if (Object.keys(mergedEnv).length > 0) out.env = mergedEnv;
  else delete out.env;
  return out;
}

// What the Claude Desktop config says now: { registered, toolset } where toolset is "core", "full",
// the user's other value, or "unset" (the entry has no CHROMA_AE_MCP_TOOLSET: Claude Desktop gets core by
// default through the relay; CHROMA_AE_MCP_TOOLSET=full gets all tools).
function desktopState(env) {
  const old = existingJsonServer(desktopConfigPath(env));
  if (!old || typeof old !== "object") return { registered: false, toolset: "unset" };
  const e = old.env && typeof old.env === "object" ? old.env : {};
  if (!(TOOLSET_ENV in e)) return { registered: true, toolset: "unset" };
  const v = String(e[TOOLSET_ENV]).trim().toLowerCase();
  return { registered: true, toolset: v === "core" || v === "full" ? v : String(e[TOOLSET_ENV]) };
}

function existingJsonServer(file) {
  try {
    const cfg = readJson(file);
    return cfg.mcpServers && typeof cfg.mcpServers === "object" ? cfg.mcpServers[NAME] : undefined;
  } catch (e) {
    return undefined;
  }
}

const CLAUDE_MISSING = "The Claude Code CLI was not found. Install Claude Code, or copy the setup command instead.";

async function runClaude(env, args) {
  const claude = findClaude(env);
  if (!claude) throw new Error(CLAUDE_MISSING);
  // .cmd shims need a shell on Windows; the arguments are fixed strings and a hex token.
  const viaShell = /\.cmd$/i.test(claude);
  const quoted = viaShell ? args.map((a) => (/[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a)) : args;
  const res = await env.exec(viaShell ? '"' + claude + '"' : claude, quoted, { shell: viaShell });
  return { status: res.status, out: String(res.stdout || "") + String(res.stderr || ""), error: res.error };
}

function redact(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (s) out = out.split(s).join("[token]");
  }
  return out;
}

// Where Claude Code's user config (.claude.json) lives: CLAUDE_CONFIG_DIR/.claude.json when that variable is
// set, else ~/.claude.json. Every read and write of the user-scope entry goes through here.
function claudeJsonPath(env) {
  return path.join(env.claudeJsonDir ? env.claudeJsonDir : env.home, ".claude.json");
}

// The user-scope entry `claude mcp add --scope user` keeps in .claude.json.
function claudeCodeEntry(env) {
  try {
    const cfg = readJson(claudeJsonPath(env));
    return (cfg.mcpServers && cfg.mcpServers[NAME]) || null;
  } catch (e) {
    return null;
  }
}

function claudeCodeRegistered(env) {
  return Boolean(claudeCodeEntry(env));
}

// What a user-scope chroma-ae entry is: { kind: "none" | "relay" | "http" | "other", port, toolset }.
// "relay": a stdio entry that starts stdio-relay.cjs. "http": the direct entry this panel used to write,
// to a port on this computer (port is its port, toolset the value of an X-Chroma-Toolset header, or "").
// "other": anything else (a remote url, a hand-written stdio entry); it is never touched.
function describeClaudeCodeEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { kind: "none", port: 0, toolset: "" };
  const args = Array.isArray(entry.args) ? entry.args.map((a) => String(a).replace(/^"|"$/g, "")) : [];
  if (typeof entry.command === "string" && args.some((a) => /stdio-relay\.cjs$/i.test(a))) return { kind: "relay", port: 0, toolset: "" };
  if (typeof entry.url === "string" && (entry.type === undefined || entry.type === "http")) {
    try {
      const u = new URL(entry.url);
      if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
        let toolset = "";
        const headers = entry.headers && typeof entry.headers === "object" ? entry.headers : {};
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === "x-chroma-toolset") toolset = String(headers[k]).trim().toLowerCase();
        }
        return { kind: "http", port: Number(u.port) || 80, toolset };
      }
    } catch (e) {
      // not a url
    }
  }
  return { kind: "other", port: 0, toolset: "" };
}

function claudeCodeState(env) {
  return describeClaudeCodeEntry(claudeCodeEntry(env));
}

// The relay as `claude mcp add` takes it ({ command, relayPath }), or null when Node or the relay
// file can't be found: Claude Code then keeps the direct http entry.
function claudeCodeRelay(env) {
  try {
    const entry = stdioEntry(env);
    return { command: entry.command, relayPath: entry.args[0] };
  } catch (e) {
    return null;
  }
}

// The Authorization header's token of an http entry, so an error text can be cleaned of it.
function entryToken(entry) {
  const headers = entry && typeof entry === "object" && entry.headers && typeof entry.headers === "object" ? entry.headers : {};
  for (const k of Object.keys(headers)) {
    const m = /^Bearer\s+(\S+)/i.exec(String(headers[k]));
    if (k.toLowerCase() === "authorization" && m) return m[1];
  }
  return "";
}

// Writes the exact old entry straight back into ~/.claude.json, through the same backup-first,
// atomic-rename path the other hosts use (backupAndWrite), instead of reconstructing a
// `claude mcp add` command. That reconstruction only ever covered the http shape; restoring the
// raw JSON is shape-agnostic. Returns whether it worked.
function restoreClaudeCodeEntry(env, old) {
  try {
    const file = claudeJsonPath(env);
    const cfg = readJson(file);
    if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") cfg.mcpServers = {};
    cfg.mcpServers[NAME] = old;
    backupAndWrite(file, JSON.stringify(cfg, null, 2) + "\n");
    return true;
  } catch (e) {
    return false;
  }
}

const EXISTS_NOTE = "If Claude Code says the entry already exists, run claude mcp remove chroma-ae --scope user first.";
const DIRECT_NOTE = "Claude Code is connected directly and reaches only the After Effects on the main port.";
const UPGRADED_MESSAGE =
  "Claude Code now reaches every open After Effects (its chroma-ae entry goes through the relay). Start a new Claude Code session to use it.";

// ---------- Claude Code's entry: lock and journal ----------
// The switch is a `claude mcp remove` then a `claude mcp add`, a second or more apart. Two things guard it:
//  - a lock file next to .claude.json (created exclusively; owner pid and time inside; stale after a timeout
//    or when the owner is gone), so two After Effects or a Register click never run it at once;
//  - a journal file next to it holding the old entry, written before anything is removed and deleted when the
//    switch ends, so an After Effects that closes mid-switch cannot leave Claude Code with no entry: the next
//    service start puts the old entry back (repairClaudeCodeEntry).
// A file edit of .claude.json while the CLI runs could lose a write of a running Claude Code, so the normal
// path stays with the CLI; only a restore writes the file (as it already did).
const LOCK_STALE_MS = 120000;

function lockPath(env) {
  return claudeJsonPath(env) + ".chroma-lock";
}
function journalPath(env) {
  return claudeJsonPath(env) + ".chroma-switch";
}

function pidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === "EPERM");
  }
}

// A lock file with no readable owner is normally one being created this instant (it is opened, then
// written), so it counts as stale only after this grace, not at once; a crash between the two leaves an
// empty file that the grace still clears.
const LOCK_UNREADABLE_GRACE_MS = 10000;

// Takes the lock; returns a release function, or null when another live switch holds it.
// Each holder writes its own id, and its release removes the file only while that id is still in it: a lock
// taken over as stale (a switch that ran past the timeout) belongs to the new holder.
function acquireSwitchLock(env) {
  const file = lockPath(env);
  const staleMs = typeof env.lockStaleMs === "number" ? env.lockStaleMs : LOCK_STALE_MS;
  const graceMs = Math.min(staleMs, LOCK_UNREADABLE_GRACE_MS);
  const id = process.pid + "-" + Date.now() + "-" + Math.random().toString(16).slice(2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), id }));
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          const owner = JSON.parse(fs.readFileSync(file, "utf8"));
          if (owner && owner.id === id) fs.unlinkSync(file);
        } catch (e) {
          // already gone, or no longer ours
        }
      };
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
      let seen;
      let stale = false;
      try {
        seen = fs.readFileSync(file, "utf8");
        let owner = null;
        try {
          owner = JSON.parse(seen);
        } catch (err) {
          owner = null;
        }
        const age = Date.now() - fs.statSync(file).mtimeMs;
        if (owner && typeof owner.pid === "number") stale = age > staleMs || !pidAlive(owner.pid);
        else stale = age > graceMs;
      } catch (err) {
        continue; // vanished meanwhile: try again
      }
      if (!stale) return null;
      // Remove it only while it is still the file judged stale: another contender may have replaced it.
      try {
        if (fs.readFileSync(file, "utf8") === seen) fs.unlinkSync(file);
      } catch (err) {
        // someone else removed it
      }
    }
  }
  return null;
}

function writeJournal(env, old) {
  const file = journalPath(env);
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ old, pid: process.pid, at: Date.now() }), "utf8");
  fs.renameSync(tmp, file);
}
function readJournal(env) {
  try {
    const j = JSON.parse(fs.readFileSync(journalPath(env), "utf8"));
    return j && j.old && typeof j.old === "object" ? j : null;
  } catch (e) {
    return null;
  }
}
function dropJournal(env) {
  try {
    fs.unlinkSync(journalPath(env));
  } catch (e) {
    // already gone
  }
}

const BUSY_MESSAGE = "Another After Effects is changing Claude Code's chroma-ae entry right now; try again in a minute.";

/**
 * Repairs a switch that was cut off (the After Effects closed between `claude mcp remove` and `claude mcp add`):
 * entry missing and a journal present means the old entry goes back. Resolves { status, message }:
 * "repaired" (message is the line for the panel log), or "skipped" (nothing to do, or a live switch is running).
 * Never rejects.
 */
async function repairClaudeCodeEntry(env) {
  const e = env || defaultEnv();
  try {
    if (!fs.existsSync(journalPath(e))) return { status: "skipped", message: "" };
    const release = acquireSwitchLock(e);
    if (!release) return { status: "skipped", message: "" };
    try {
      const j = readJournal(e);
      if (!j) {
        dropJournal(e);
        return { status: "skipped", message: "" };
      }
      if (claudeCodeEntry(e)) {
        dropJournal(e); // the switch finished, or another entry is there: nothing to put back
        return { status: "skipped", message: "" };
      }
      if (!restoreClaudeCodeEntry(e, j.old)) return { status: "skipped", message: "" };
      dropJournal(e);
      return { status: "repaired", message: "Claude Code's chroma-ae entry was missing after an interrupted switch; the old registration was put back." };
    } finally {
      release();
    }
  } catch (err) {
    return { status: "skipped", message: "" };
  }
}

// The switch itself; the caller holds the lock. The old entry goes into the journal first, so a process that
// dies after the remove leaves what repairClaudeCodeEntry needs. A failed add puts the old entry back only
// when there is no entry at all: an entry that appeared meanwhile (another switch's relay) is never overwritten.
// The journal is deleted only once an entry is in place: when the old one cannot be put back it stays, so the
// next service start restores it, and the error then carries entryMissing.
async function registerClaudeCodeLocked(env, opts) {
  // Checked before the journal is written: one left behind by a switch that never ran could later put back
  // an entry the user has removed since.
  if (!findClaude(env)) throw new Error(CLAUDE_MISSING);
  const old = claudeCodeEntry(env);
  const relay = opts.direct ? null : claudeCodeRelay(env);
  if (old) writeJournal(env, old);
  try {
    await runClaude(env, ["mcp", "remove", NAME, "--scope", "user"]);
  } catch (err) {
    if (claudeCodeEntry(env)) dropJournal(env);
    throw err;
  }
  let args;
  if (relay) {
    args = ["mcp", "add", "--scope", "user", NAME];
    if (String(opts.toolset || "").toLowerCase() === "full") args.push("-e", TOOLSET_ENV + "=full");
    args.push("--", relay.command, relay.relayPath);
  } else {
    const url = "http://127.0.0.1:" + opts.port + "/mcp";
    args = ["mcp", "add", "--scope", "user", "--transport", "http", NAME, url, "--header", "Authorization: Bearer " + opts.token];
  }
  const res = await runClaude(env, args);
  if (res.error || res.status !== 0) {
    const secrets = [opts.token, entryToken(old)];
    let note = "";
    let missing = false;
    if (old) {
      if (claudeCodeEntry(env)) {
        note = " Claude Code's chroma-ae entry was left as it is now.";
        dropJournal(env);
      } else if (restoreClaudeCodeEntry(env, old)) {
        note = " The old registration was restored.";
        dropJournal(env);
      } else {
        note = " The old registration could not be restored now; it is put back the next time After Effects starts the service.";
        missing = true;
      }
    }
    const failure = new Error("claude mcp add failed: " + redact(res.out.trim() || String(res.error), secrets) + note);
    if (missing) failure.entryMissing = true;
    throw failure;
  }
  dropJournal(env);
  if (relay) return "Registered at user scope through the relay, so each chat reaches the right After Effects. New Claude Code sessions get the ae_* tools.";
  return "Registered at user scope. " + DIRECT_NOTE + " New Claude Code sessions get the ae_* tools.";
}

const CLIENTS = {
  "claude-code": {
    label: "Claude Code",
    registered: claudeCodeRegistered,
    // opts: { port, token } for the direct form; { toolset: "full" } carries a full tool list onto the relay entry;
    // { direct: true } keeps (or writes) the direct form even when Node is found (a new token for a direct entry).
    async register(env, opts) {
      const release = acquireSwitchLock(env);
      if (!release) throw new Error(BUSY_MESSAGE);
      try {
        return await registerClaudeCodeLocked(env, opts);
      } finally {
        release();
      }
    },
    async unregister(env) {
      const res = await runClaude(env,["mcp", "remove", NAME, "--scope", "user"]);
      if (res.error || res.status !== 0) throw new Error("claude mcp remove failed: " + res.out.trim());
      dropJournal(env);
      return "Removed from Claude Code.";
    },
  },
  "claude-desktop": {
    label: "Claude Desktop",
    registered: (env) => hasJsonServer(desktopConfigPath(env)),
    register(env, opts) {
      const file = desktopConfigPath(env);
      const old = existingJsonServer(file);
      const entry = desktopEntry(env, old, opts);
      setJsonServer(file, entry);
      const toolset = entry.env && entry.env[TOOLSET_ENV] !== undefined ? String(entry.env[TOOLSET_ENV]).trim().toLowerCase() : "unset";
      const verb = old ? "Updated" : "Added to";
      const restart = " Quit Claude Desktop from the tray and reopen it to load it (the config was backed up as claude_desktop_config.json.chroma-bak).";
      if (toolset === "core") {
        return verb + " Claude Desktop with the core toolset (a short tool list plus search; set CHROMA_AE_MCP_TOOLSET=full in the entry's env to list all tools)." + restart;
      }
      if (toolset === "unset") {
        return verb + " Claude Desktop; with no CHROMA_AE_MCP_TOOLSET in its env it gets the core toolset by default (set CHROMA_AE_MCP_TOOLSET=full to list all tools)." + restart;
      }
      return verb + " Claude Desktop; CHROMA_AE_MCP_TOOLSET=" + toolset + " kept." + restart;
    },
    unregister(env) {
      setJsonServer(desktopConfigPath(env), null);
      return "Removed from Claude Desktop. Quit and reopen it.";
    },
  },
  cursor: {
    label: "Cursor",
    registered: (env) => hasJsonServer(cursorConfigPath(env)),
    register(env) {
      setJsonServer(cursorConfigPath(env), stdioEntry(env));
      return "Added to Cursor (~/.cursor/mcp.json). Reload Cursor's MCP settings.";
    },
    unregister(env) {
      setJsonServer(cursorConfigPath(env), null);
      return "Removed from Cursor.";
    },
  },
  codex: {
    label: "Codex",
    registered(env) {
      try {
        const lines = fs.readFileSync(codexConfigPath(env), "utf8").split(/\r?\n/);
        return tomlTableRange(lines) !== null || tomlHasOtherForm(lines);
      } catch (e) {
        return false;
      }
    },
    register(env) {
      const entry = stdioEntry(env);
      const file = codexConfigPath(env);
      const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      backupAndWrite(file, upsertTomlTable(before, codexTable(entry.command, entry.args[0])));
      return "Added to Codex (~/.codex/config.toml). Start a new Codex session.";
    },
    unregister(env) {
      const file = codexConfigPath(env);
      if (!fs.existsSync(file)) return "Codex has no config file.";
      backupAndWrite(file, upsertTomlTable(fs.readFileSync(file, "utf8"), null));
      return "Removed from Codex.";
    },
  },
};

// What the panel's Copy button puts on the clipboard for one client, with a line
// saying where it goes. Claude Code and Codex get a CLI command; Claude Desktop and
// Cursor get the entry to add under "mcpServers" in their JSON config.
// opts: { port, token }. Throws when Node or the relay can't be found.
function setupText(id, opts, env) {
  const e = env || defaultEnv();
  const o = opts || {};
  const quote = (s) => '"' + String(s).replace(/"/g, '\\"') + '"';
  if (id === "claude-code") {
    const relay = claudeCodeRelay(e);
    if (relay) {
      return {
        kind: "command",
        via: "relay",
        text: "claude mcp add --scope user " + NAME + " -- " + quote(relay.command) + " " + quote(relay.relayPath),
        where: "Paste it into a terminal, then start a new Claude Code session. " + EXISTS_NOTE,
      };
    }
    // No Node: the direct entry, as before.
    return {
      kind: "command",
      via: "direct",
      text:
        "claude mcp add --scope user --transport http " + NAME + " http://127.0.0.1:" + o.port +
        '/mcp --header "Authorization: Bearer ' + o.token + '"',
      where: "Paste it into a terminal, then start a new Claude Code session. Node.js was not found, so " + DIRECT_NOTE + " " + EXISTS_NOTE,
    };
  }
  const entry = stdioEntry(e);
  if (id === "codex") {
    return {
      kind: "command",
      text: "codex mcp add " + NAME + " -- " + quote(entry.command) + " " + quote(entry.args[0]),
      where: "Paste it into a terminal, then start a new Codex session.",
    };
  }
  const shown = id === "claude-desktop" ? desktopEntry(e, null) : entry;
  const json = JSON.stringify({ [NAME]: shown }, null, 2);
  // The entry alone, without the outer braces, so it pastes into an existing "mcpServers".
  const text = json.slice(1, -1).replace(/^\n/, "").replace(/\n$/, "").replace(/^ {2}/gm, "");
  if (id === "claude-desktop") {
    return {
      kind: "config",
      text,
      where: 'Add it inside "mcpServers" in claude_desktop_config.json (Settings > Developer > Edit Config), then quit and reopen Claude Desktop.',
    };
  }
  if (id === "cursor") {
    return {
      kind: "config",
      text,
      where: 'Add it inside "mcpServers" in ~/.cursor/mcp.json, then reload Cursor\'s MCP settings.',
    };
  }
  throw new Error("Unknown client " + id);
}

function status(env) {
  const e = env || defaultEnv();
  return Object.keys(CLIENTS).map((id) => {
    let registered = false;
    try {
      registered = CLIENTS[id].registered(e);
    } catch (err) {
      registered = false;
    }
    const row = { id, label: CLIENTS[id].label, registered };
    if (id === "claude-code" && registered) {
      try {
        row.entry = claudeCodeState(e).kind;
      } catch (err) {
        row.entry = "other";
      }
    }
    if (id === "claude-desktop") {
      try {
        row.toolset = desktopState(e).toolset;
      } catch (err) {
        row.toolset = "unset";
      }
    }
    return row;
  });
}

/** Registers (on: true) or removes (on: false) one client. Returns a Promise of a message; rejects with a readable error. */
async function setRegistered(id, on, opts, env) {
  const client = CLIENTS[id];
  if (!client) throw new Error("Unknown client " + id);
  const e = env || defaultEnv();
  return on ? client.register(e, opts || {}) : client.unregister(e, opts || {});
}

/**
 * Switches an existing direct (http) Claude Code entry to the relay, once a second After Effects is open.
 * The service calls it after it binds a port past the main one. opts: { basePort } (the main port of this
 * computer). Resolves { status, message }:
 *   "upgraded": the entry now goes through the relay (message is the line for the panel log);
 *   "failed": the change did not work (message is the warning line); the old entry was put back, or, when even
 *     that failed, its journal stays for the next service start;
 *   "skipped": nothing was touched (reason says why: no_entry, already_relay, other_entry, other_port,
 *     no_node, no_claude).
 * Only the user-scope entry is read or changed. Never rejects.
 */
async function upgradeClaudeCodeEntry(opts, env) {
  const e = env || defaultEnv();
  const o = opts || {};
  const skipped = (reason) => ({ status: "skipped", reason, message: "" });
  let release = null;
  try {
    const first = describeClaudeCodeEntry(claudeCodeEntry(e));
    if (first.kind === "none") return skipped("no_entry");
    if (first.kind === "relay") return skipped("already_relay");
    if (first.kind !== "http") return skipped("other_entry");
    if (first.port !== o.basePort) return skipped("other_port");
    if (!claudeCodeRelay(e)) return skipped("no_node");
    if (!findClaude(e)) return skipped("no_claude");
    release = acquireSwitchLock(e);
    if (!release) return skipped("busy"); // another After Effects (or a Register click) is doing it
    // Read again under the lock: the other switch may have finished just before.
    const old = claudeCodeEntry(e);
    const state = describeClaudeCodeEntry(old);
    if (state.kind === "relay") return skipped("already_relay");
    if (state.kind !== "http" || state.port !== o.basePort) return skipped("other_entry");
    try {
      await registerClaudeCodeLocked(e, { toolset: state.toolset === "full" ? "full" : "" });
    } catch (err) {
      if (describeClaudeCodeEntry(claudeCodeEntry(e)).kind === "relay") return skipped("already_relay");
      const why = err && err.message ? String(err.message) : String(err);
      // With the entry gone the "still reaches" line would be false; the error already says when it comes back.
      const still = err && err.entryMissing ? "" : " Claude Code still reaches only the After Effects on port " + state.port + ".";
      return {
        status: "failed",
        reason: "add_failed",
        message: "Claude Code's chroma-ae entry could not be switched to the relay (" + redact(why, [entryToken(old)]) + ")." + still,
      };
    }
    return { status: "upgraded", reason: "", message: UPGRADED_MESSAGE };
  } catch (err) {
    return { status: "failed", reason: "error", message: "Claude Code's chroma-ae entry was not checked: " + (err && err.message ? err.message : String(err)) };
  } finally {
    if (release) release();
  }
}

module.exports = {
  NAME,
  describeClaudeCodeEntry,
  claudeCodeState,
  upgradeClaudeCodeEntry,
  repairClaudeCodeEntry,
  claudeJsonPath,
  UPGRADED_MESSAGE,
  DIRECT_NOTE,
  status,
  setRegistered,
  setupText,
  desktopState,
  upsertTomlTable,
  codexTable,
  tomlString,
  findNode,
  usualDirs,
  defaultEnv,
  CODE_MODE_VAR,
  CODE_MODE_MIN_VERSION,
  claudeSettingsPath,
  codeModeState,
  setCodeMode,
};
