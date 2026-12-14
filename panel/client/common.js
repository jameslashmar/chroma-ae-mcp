// panel/client/common.js — Shared helpers for Chroma AE MCP service and panel extensions.
// Runs inside the CEP 12 mixed-context environment (Chromium DOM + Node.js).

(function () {
  "use strict";

  var fs = require("fs");
  var path = require("path");
  var os = require("os");
  var crypto = require("crypto");
  var childProcess = require("child_process");

  // The version comes from the manifest, which scripts/package.ps1 stamps from VERSION,
  // so /health reports what is actually installed.
  var PANEL_VERSION = readBundleVersion();
  var DEFAULT_PORT = 7790;
  var LOG_MAX_BYTES = 1024 * 1024; // 1 MB rotation threshold
  var MAX_LOG_LINES = 200;

  function readBundleVersion() {
    try {
      var here = fileUrlToNativePath(String(window.location.href).split("#")[0].split("?")[0]);
      var manifest = path.join(path.dirname(path.dirname(here)), "CSXS", "manifest.xml");
      var m = /ExtensionBundleVersion="([^"]+)"/.exec(fs.readFileSync(manifest, "utf8"));
      if (m) return m[1];
    } catch (e) {}
    return "unknown";
  }

  // ---------- CEP Host Interface adapter ----------
  function fileUrlToNativePath(raw) {
    if (!raw || typeof raw !== "string") return "";
    var p = raw;
    if (p.indexOf("file://") === 0) {
      try {
        p = decodeURIComponent(p.replace(/^file:\/\//i, ""));
      } catch (e) {
        p = p.replace(/^file:\/\//i, "");
      }
    }
    // On Windows CEP returns "/C:/Users/..." — strip the leading slash before drive letter.
    if (/^\/[A-Za-z]:[\\/]/.test(p)) {
      p = p.substring(1);
    }
    return path.normalize(p);
  }

  function normaliseHostPath(raw) {
    var p = fileUrlToNativePath(raw);
    return p ? p : null;
  }

  // "Adobe After Effects 2026" / "(Beta)" in a path -> "2026" / "Beta"; null when the path says neither.
  function aeLabelFromPath(p) {
    var m = /Adobe After Effects\s*(\(Beta\)|Beta|\d{4})/i.exec(String(p || ""));
    if (!m) return null;
    return /beta/i.test(m[1]) ? "Beta" : m[1];
  }

  // AE 26.x -> "2026", 25.x -> "2025"; null for anything else.
  function aeLabelFromVersion(v) {
    var m = /^(\d{2})\./.exec(String(v || "").trim());
    return m ? String(2000 + parseInt(m[1], 10)) : null;
  }

  // Who this service is, for /health, owner.json and ae_diagnostics. Pure. env: getHostEnvironment()'s
  // result; hostPath: getHostPath() (may be null). pid is the service's own process (the CEP engine
  // that runs this extension), an instance id. ae_pid is the After Effects process above it, from
  // decideDynamicLink (null when unknown). No user or machine names.
  function buildInstanceInfo(env, hostPath, port, paths, extra) {
    var e = env && typeof env === "object" ? env : {};
    var x = extra && typeof extra === "object" ? extra : {};
    var label = aeLabelFromPath(hostPath) || aeLabelFromVersion(e.appVersion);
    var info = {
      pid: typeof x.pid === "number" ? x.pid : process.pid,
      started_at: x.startedAt || new Date().toISOString(),
      ae_version: e.appVersion ? String(e.appVersion) : null,
      ae_label: label,
      host_path: hostPath || null,
      host_name: e.appName ? String(e.appName) : null,
      panel_version: PANEL_VERSION,
      port: port,
      state_dir: paths && paths.stateDir ? paths.stateDir : null
    };
    // Known only once the Dynamic Link check has found the After Effects process above this service.
    if (typeof x.aePid === "number") info.ae_pid = x.aePid;
    // Only a fleet instance adds these two; a person's own After Effects reports exactly what it always did.
    var fleetId = instanceIdFrom(process.env);
    if (fleetId) {
      info.fleet_instance = fleetId;
      info.headless = isHeadlessEnv(process.env);
    }
    return info;
  }

  function createHostAdapter() {
    if (typeof window !== "undefined" && typeof window.CSInterface === "function") {
      var csInst = new window.CSInterface();
      return {
        evalScript: function (script, cb) {
          csInst.evalScript(script, cb);
        },
        getExtensionPath: function () {
          var sysPath = (typeof window.SystemPath !== "undefined" && window.SystemPath.EXTENSION)
            ? window.SystemPath.EXTENSION
            : "extension";
          return fileUrlToNativePath(csInst.getSystemPath(sysPath));
        },
        getHostEnvironment: function () {
          try {
            return csInst.getHostEnvironment();
          } catch (e) {
            return null;
          }
        },
        // Where the hosting After Effects is installed (SystemPath.HOST_APPLICATION); null on error.
        getHostPath: function () {
          try {
            var which = (typeof window.SystemPath !== "undefined" && window.SystemPath.HOST_APPLICATION)
              ? window.SystemPath.HOST_APPLICATION
              : "hostApplication";
            return normaliseHostPath(csInst.getSystemPath(which));
          } catch (e) {
            return null;
          }
        }
      };
    }

    if (typeof window !== "undefined" && window.__adobe_cep__) {
      var cep = window.__adobe_cep__;
      return {
        evalScript: function (script, cb) {
          cep.evalScript(script, cb);
        },
        getExtensionPath: function () {
          return fileUrlToNativePath(cep.getSystemPath("extension"));
        },
        getHostEnvironment: function () {
          try {
            var raw = cep.getHostEnvironment();
            return typeof raw === "string" ? JSON.parse(raw) : raw;
          } catch (e) {
            return null;
          }
        },
        getHostPath: function () {
          try {
            return normaliseHostPath(cep.getSystemPath("hostApplication"));
          } catch (e) {
            return null;
          }
        }
      };
    }

    return null;
  }

  function resolveExtensionDir(host) {
    if (host && typeof host.getExtensionPath === "function") {
      try {
        var extPath = host.getExtensionPath();
        if (extPath && fs.existsSync(extPath)) return extPath;
      } catch (e) {}
    }
    // Fallback relative to __dirname (which CEP anchors at extension root or client/).
    if (typeof __dirname === "string") {
      if (fs.existsSync(path.join(__dirname, "host", "core.jsx"))) {
        return __dirname;
      }
      var parent = path.resolve(__dirname, "..");
      if (fs.existsSync(path.join(parent, "host", "core.jsx"))) {
        return parent;
      }
    }
    return process.cwd();
  }

  // ---------- State folder, ACL & Bearer token ----------
  function resolveLocalAppData() {
    return process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  }

  function resolveStateDir() {
    if (process.platform === "win32") {
      return path.join(resolveLocalAppData(), "chroma-ae-mcp");
    }
    if (process.platform === "darwin") {
      return path.join(os.homedir(), "Library", "Application Support", "chroma-ae-mcp");
    }
    return path.join(os.homedir(), ".chroma-ae-mcp");
  }

  // A fleet (panel/tools/fleet.cjs) starts several hidden After Effects on one machine, each with its
  // own CHROMA_AE_MCP_INSTANCE (its port). Files about one running After Effects go in
  // <state>/instances/<id>/ then. Keep in step with instance.ts in server/src.
  var INSTANCE_ENV = "CHROMA_AE_MCP_INSTANCE";
  var HEADLESS_ENV = "CHROMA_AE_MCP_HEADLESS";
  var INSTANCES_DIR = "instances";

  // The instance id from env, or null (no fleet, or a value that is not a safe folder name).
  // The fleet sets it to the instance's port and sets CHROMA_AE_MCP_PORT to the same port, so a value that does
  // not match the port (left in a person's environment by accident, say) is ignored: their files stay shared.
  function instanceIdFrom(env) {
    var raw = String((env && env[INSTANCE_ENV]) || "").trim();
    if (!/^[0-9]{1,5}$/.test(raw)) return null;
    return String((env && env.CHROMA_AE_MCP_PORT) || "").trim() === raw ? raw : null;
  }

  // True when the fleet started this After Effects hidden: nobody is at it. Only in a fleet instance.
  function isHeadlessEnv(env) {
    return String((env && env[HEADLESS_ENV]) || "").trim() === "1" && instanceIdFrom(env) !== null;
  }

  function getPaths(customStateDir, env) {
    var sDir = customStateDir || resolveStateDir();
    var id = instanceIdFrom(env || process.env);
    var rDir = id ? path.join(sDir, INSTANCES_DIR, id) : sDir;
    return {
      stateDir: sDir,
      // Where this service's own files live: instances/<id> in a fleet instance, stateDir/ports/<port> for a
      // service that took a port other than the configured one (service.js adoptPortFolder), else stateDir.
      // The one folder every reader uses (session state, quarantine, job records, owner.json, service.log).
      runtimeDir: rDir,
      instanceId: id,
      framesDir: path.join(sDir, "frames"),
      tokenPath: path.join(sDir, "token"),
      configPath: path.join(sDir, "config.json"),
      ownerPath: path.join(rDir, "owner.json"),
      logPath: path.join(rDir, "service.log"),
      rotatedLogPath: path.join(rDir, "service.log.1")
    };
  }

  function isValidToken(candidate) {
    return typeof candidate === "string" && /^[0-9a-fA-F]{64}$/.test(candidate);
  }

  function generateToken() {
    return crypto.randomBytes(32).toString("hex");
  }

  function hardenWindowsFolderAcl(folderPath, onWarn) {
    if (process.platform !== "win32") return;
    var username = process.env.USERNAME || "";
    if (!username) {
      try {
        username = os.userInfo().username;
      } catch (e) {}
    }
    if (!username) return;
    var domain = process.env.USERDOMAIN || "";
    var candidates = [];
    if (domain) candidates.push(domain + "\\" + username);
    candidates.push(username);

    var applied = false;
    for (var i = 0; i < candidates.length; i++) {
      try {
        childProcess.execFileSync(
          "icacls",
          [folderPath, "/inheritance:r", "/grant:r", candidates[i] + ":(OI)(CI)F"],
          { windowsHide: true, stdio: "ignore" }
        );
        applied = true;
        break;
      } catch (e) {}
    }
    if (!applied && typeof onWarn === "function") {
      onWarn("icacls ACL restriction could not be applied to " + folderPath);
    }
  }

  function writeTokenFile(tokenPath, stateDir, token, onWarn) {
    var dir = stateDir || path.dirname(tokenPath);
    fs.mkdirSync(dir, { recursive: true, mode: 448 }); // 0o700 = 448
    try { fs.chmodSync(dir, 448); } catch (e) {}
    hardenWindowsFolderAcl(dir, onWarn);
    fs.writeFileSync(tokenPath, token, { encoding: "utf8", mode: 384 }); // 0o600 = 384
    try { fs.chmodSync(tokenPath, 384); } catch (e) {}
  }

  function readTokenFile(tokenPath) {
    try {
      if (fs.existsSync(tokenPath)) {
        return fs.readFileSync(tokenPath, "utf8").trim();
      }
    } catch (e) {}
    return "";
  }

  // A Microsoft Store app (MSIX package) gets a private overlay of AppData: a file it creates under
  // %LOCALAPPDATA% lands in %LOCALAPPDATA%\Packages\<family>\LocalCache\Local\ and from then on the
  // packaged processes read that copy instead of the real file. These two helpers find such token
  // copies and bring them up to date. Keep them in step with findPackagedTokenCopies in
  // panel/tools/stdio-relay.cjs, which cannot require this file.
  // opts (tests only): { platform, fs }.
  function findPackagedTokenCopies(localAppData, opts) {
    var found = [];
    try {
      var platform = (opts && opts.platform) || process.platform;
      var fsImpl = (opts && opts.fs) || fs;
      if (platform !== "win32" || !localAppData) return found;
      var packagesDir = path.join(localAppData, "Packages");
      var entries = fsImpl.readdirSync(packagesDir, { withFileTypes: true });
      for (var i = 0; i < entries.length; i++) {
        try {
          if (!entries[i].isDirectory()) continue;
          var name = entries[i].name;
          var tokenPath = path.join(packagesDir, name, "LocalCache", "Local", "chroma-ae-mcp", "token");
          if (fsImpl.statSync(tokenPath).isFile()) {
            found.push({ package: name, path: tokenPath });
          }
        } catch (e) {}
      }
    } catch (e) {}
    return found;
  }

  // Only overwrites a copy that already exists and differs. Never creates anything, never throws.
  function syncPackagedTokenCopies(localAppData, token, onLog, opts) {
    var updated = [];
    try {
      if (!isValidToken(token)) return updated;
      var fsImpl = (opts && opts.fs) || fs;
      var copies = findPackagedTokenCopies(localAppData, opts);
      for (var i = 0; i < copies.length; i++) {
        try {
          var current = String(fsImpl.readFileSync(copies[i].path, "utf8")).trim();
          if (current === token) continue;
          fsImpl.writeFileSync(copies[i].path, token, { encoding: "utf8", mode: 384 }); // 0o600
          updated.push(copies[i]);
        } catch (e) {
          if (typeof onLog === "function") {
            try {
              onLog("warn", "Could not update the token copy that " + copies[i].package +
                " keeps: " + copies[i].path + " (" + (e && e.message ? e.message : String(e)) + ")");
            } catch (e2) {}
          }
        }
      }
    } catch (e) {}
    return updated;
  }

  // Creates the token file with its content in one step: written to a file of this process, then hard-linked to the
  // token path (which fails if the path exists). "placed": the file is ours; "theirs": another process created it
  // first; "unlinkable": this file system has no hard links (the caller falls back to an exclusive create).
  function placeTokenFile(tokenPath, token) {
    var tmp = tokenPath + ".new-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    try {
      fs.writeFileSync(tmp, token, { encoding: "utf8", mode: 384, flag: "wx" });
      try {
        fs.linkSync(tmp, tokenPath);
        return "placed";
      } catch (e) {
        if (e && e.code === "EEXIST") return "theirs";
        return "unlinkable";
      }
    } catch (e) {
      return "unlinkable";
    } finally {
      try { fs.unlinkSync(tmp); } catch (e) {}
    }
  }

  function initPrivateStorage(paths, onWarn) {
    var p = paths || getPaths();
    fs.mkdirSync(p.stateDir, { recursive: true, mode: 448 }); // 0o700 = 448
    try { fs.chmodSync(p.stateDir, 448); } catch (e) {}
    fs.mkdirSync(p.framesDir, { recursive: true, mode: 448 });
    try { fs.chmodSync(p.framesDir, 448); } catch (e) {}

    hardenWindowsFolderAcl(p.stateDir, onWarn);

    // A fleet instance keeps its own files one level down. hardenWindowsFolderAcl sets (OI)(CI) full
    // control and removes inheritance on stateDir, so a subfolder created now inherits it: no icacls here.
    if (p.runtimeDir && p.runtimeDir !== p.stateDir) {
      fs.mkdirSync(p.runtimeDir, { recursive: true, mode: 448 });
      try { fs.chmodSync(p.runtimeDir, 448); } catch (e) {}
    }

    var existing = readTokenFile(p.tokenPath);
    if (isValidToken(existing)) {
      try { fs.chmodSync(p.tokenPath, 384); } catch (e) {}
      return { token: existing, reused: true };
    }

    var fresh = generateToken();
    // Two services starting together: the first to create the file wins, the other reads it. The token is written to a
    // file of this process and linked into place, so the token file never exists empty: an exclusive create ("wx") is
    // visible before its write, and a service that read it then overwrote it with its own token.
    var placed = placeTokenFile(p.tokenPath, fresh);
    if (placed === "theirs") {
      var theirs = readTokenFile(p.tokenPath);
      if (isValidToken(theirs)) return { token: theirs, reused: true };
      // The file exists but holds no valid token (damaged or emptied by hand): replaced.
      fs.writeFileSync(p.tokenPath, fresh, { encoding: "utf8", mode: 384 }); // 0o600 = 384
    } else if (placed === "unlinkable") {
      try {
        fs.writeFileSync(p.tokenPath, fresh, { encoding: "utf8", mode: 384, flag: "wx" });
      } catch (e) {
        var other = readTokenFile(p.tokenPath);
        if (isValidToken(other)) return { token: other, reused: true };
        fs.writeFileSync(p.tokenPath, fresh, { encoding: "utf8", mode: 384 });
      }
    }
    try { fs.chmodSync(p.tokenPath, 384); } catch (e) {}
    return { token: fresh, reused: false };
  }

  function resolvePort(configPath) {
    var envPort = process.env.CHROMA_AE_MCP_PORT;
    if (envPort) {
      var parsedEnv = parseInt(envPort, 10);
      if (Number.isFinite(parsedEnv) && parsedEnv > 0 && parsedEnv <= 65535) {
        return parsedEnv;
      }
    }
    if (typeof window !== "undefined" && window.localStorage) {
      try {
        var saved = window.localStorage.getItem("chroma_ae_mcp_port");
        if (saved) {
          var parsedSaved = parseInt(saved, 10);
          if (Number.isFinite(parsedSaved) && parsedSaved > 0 && parsedSaved <= 65535) {
            return parsedSaved;
          }
        }
      } catch (e) {}
    }
    var cfgFile = configPath || getPaths().configPath;
    try {
      if (cfgFile && fs.existsSync(cfgFile)) {
        var cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
        if (cfg && typeof cfg.port === "number" && cfg.port > 0 && cfg.port <= 65535) {
          return Math.floor(cfg.port);
        }
      }
    } catch (e) {}
    return DEFAULT_PORT;
  }

  // On by default: when another After Effects on the same computer holds the port, take the next free one.
  // Only an exact false in config.json ("next_free_port": false) turns it off; a missing, unreadable or
  // malformed file, or any other value, leaves it on. An explicit CHROMA_AE_MCP_PORT means that port only, so
  // it is off then too. settings.json is not used because SettingsStore rewrites it.
  var PORT_CANDIDATES = 10;
  // A fleet instance (instanceIdFrom) never walks: it binds the port it was given and keeps retrying it.
  function readNextFreePort(configPath, env) {
    var e = env || process.env;
    if (instanceIdFrom(e)) return false;
    if (String((e && e.CHROMA_AE_MCP_PORT) || "").trim() !== "") return false;
    try {
      var cfgFile = configPath || getPaths().configPath;
      if (cfgFile && fs.existsSync(cfgFile)) {
        var cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
        return !(cfg && cfg.next_free_port === false);
      }
    } catch (err) {}
    return true;
  }

  function portFolder(stateDir, basePort, port) {
    return port === basePort ? stateDir : path.join(stateDir, "ports", String(port));
  }

  function pidIsAlive(pid) {
    if (typeof pid !== "number" || !(pid > 0)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return !!e && e.code === "EPERM";
    }
  }

  function readOwnerFile(dir) {
    try {
      var o = JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"));
      return o && o.instance && typeof o.instance === "object" ? o.instance : null;
    } catch (e) {
      return null;
    }
  }

  // The service folders of this state dir: the root (the configured port) and ports/<n> for n within the
  // 10 candidates. One cheap existsSync when there is no ports/ folder. opts: { basePort, selfDir,
  // isPidAlive }. Each entry: { dir, port, root, owner (the instance block of owner.json or null),
  // live (owner.json names a running service pid), self }. Never throws.
  function listServiceFolders(stateDir, opts) {
    var o = opts || {};
    var alive = typeof o.isPidAlive === "function" ? o.isPidAlive : pidIsAlive;
    var base = typeof o.basePort === "number" ? o.basePort : null;
    var out = [];
    function entry(dir, port, root) {
      var inst = readOwnerFile(dir);
      return {
        dir: dir,
        port: typeof port === "number" ? port : (inst && typeof inst.port === "number" ? inst.port : null),
        root: root,
        owner: inst,
        live: !!inst && typeof inst.pid === "number" && alive(inst.pid),
        self: !!o.selfDir && path.resolve(dir) === path.resolve(o.selfDir)
      };
    }
    try {
      var portsDir = path.join(stateDir, "ports");
      var hasPorts = fs.existsSync(portsDir);
      // onlyIfPorts: callers that want the other services skip all disk work when no ports/ folder exists.
      if (o.onlyIfPorts && !hasPorts) return out;
      out.push(entry(stateDir, base, true));
      if (!hasPorts) return out;
      var nums = [];
      fs.readdirSync(portsDir).forEach(function (n) {
        if (!/^\d+$/.test(n)) return;
        var v = parseInt(n, 10);
        if (v < 1 || v > 65535) return;
        if (base !== null && (v <= base || v >= base + PORT_CANDIDATES)) return;
        nums.push(v);
      });
      nums.sort(function (a, b) { return a - b; });
      nums.slice(0, PORT_CANDIDATES - 1).forEach(function (v) {
        out.push(entry(path.join(portsDir, String(v)), v, false));
      });
    } catch (e) {}
    return out;
  }

  // Which service folder (if any) belongs to this After Effects process.
  function findOwnFolder(stateDir, aePid, opts) {
    if (typeof aePid !== "number") return null;
    var list = listServiceFolders(stateDir, opts);
    for (var i = 0; i < list.length; i++) {
      if (list[i].owner && list[i].owner.ae_pid === aePid && list[i].live) return list[i];
    }
    return null;
  }

  // ---------- Setup command & clipboard helpers ----------
  function maskToken(token) {
    if (typeof token !== "string" || token.length < 12) return "••••••••";
    return token.slice(0, 4) + "••••••••" + token.slice(-4);
  }

  function buildSetupCommand(port, token) {
    return (
      "claude mcp add --scope user --transport http chroma-ae http://127.0.0.1:" +
      port +
      '/mcp --header "Authorization: Bearer ' +
      token +
      '"'
    );
  }

  function copyViaHiddenTextarea(text) {
    if (typeof document === "undefined" || !document.body) return false;
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "readonly");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    var ok = false;
    try {
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      ok = Boolean(document.execCommand("copy"));
    } catch (e) {
      ok = false;
    }
    try {
      document.body.removeChild(ta);
    } catch (e) {}
    return ok;
  }

  function copyTextToClipboard(text, callback) {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      try {
        navigator.clipboard.writeText(text).then(
          function () {
            callback(true);
          },
          function () {
            callback(copyViaHiddenTextarea(text));
          }
        );
        return;
      } catch (e) {
        // Fall through to hidden textarea + document.execCommand('copy')
      }
    }
    callback(copyViaHiddenTextarea(text));
  }

  // ---------- Service log formatting, rotation & parsing ----------
  function formatLogLine(level, msg, at) {
    var ts = (at instanceof Date ? at : new Date()).toISOString().substring(11, 19);
    var normLevel = typeof level === "string" ? level.trim().toLowerCase() : "";
    if (normLevel === "ok" || normLevel === "warn" || normLevel === "err") {
      return "[" + ts + "] [" + normLevel.toUpperCase() + "] " + String(msg || "");
    }
    return "[" + ts + "] " + String(msg || "");
  }

  function parseLogLine(rawLine) {
    var line = String(rawLine || "");
    var match = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[(OK|WARN|ERR)\]\s+(.*)$/.exec(line);
    if (match) {
      return {
        level: match[2].toLowerCase(),
        text: "[" + match[1] + "] " + match[3]
      };
    }
    return {
      level: "",
      text: line
    };
  }

  function rotateLogIfNeeded(logPath, incomingBytes, maxBytes) {
    var limit = typeof maxBytes === "number" && maxBytes > 0 ? maxBytes : LOG_MAX_BYTES;
    try {
      if (!fs.existsSync(logPath)) return;
      var st = fs.statSync(logPath);
      if (st.size + (incomingBytes || 0) < limit && st.size < limit) return;
      var backupPath = logPath + ".1";
      try {
        if (fs.existsSync(backupPath)) {
          fs.unlinkSync(backupPath);
        }
      } catch (e) {}
      try {
        fs.renameSync(logPath, backupPath);
      } catch (renameErr) {
        try {
          fs.copyFileSync(logPath, backupPath);
          fs.writeFileSync(logPath, "", { encoding: "utf8", mode: 384 });
        } catch (copyErr) {}
      }
    } catch (e) {}
  }

  function appendServiceLog(logPath, level, msg, maxBytes, at) {
    var line = formatLogLine(level, msg, at);
    var payload = line + "\n";
    try {
      var dir = path.dirname(logPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 448 });
      }
      var byteLen = Buffer.byteLength(payload, "utf8");
      rotateLogIfNeeded(logPath, byteLen, maxBytes);
      fs.appendFileSync(logPath, payload, { encoding: "utf8", mode: 384 });
    } catch (e) {}
    return line;
  }

  // ---------- Session stats for the panel's tiles, chart and Log ----------
  // Built from service.log lines written by the MCP server (server/src/mcp-rpc.ts
  // and server/src/tools/mutate.ts):
  //   [hh:mm:ss] [OK] tool <name> ok (<ms>ms)
  //   [hh:mm:ss] [ERR] tool <name> failed (<ms>ms): <why>
  //   [hh:mm:ss] [OK] Checkpoint saved before <tool>: <file>
  // A session starts at the service's "Listening on" line.
  var TOOL_LINE = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[(OK|ERR)\]\s+tool\s+(\S+)\s+(ok|failed)\s+\((\d+)ms\)(?::\s*(.*))?$/;
  // A render job that ended failed (or unknown): one ERR line, counted as an error but not as a call.
  //   [hh:mm:ss] [ERR] job <tool> <job id> (failed|ended unknown): <why>
  var JOB_LINE = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[ERR\]\s+job\s+(\S+)\s+(\S+)\s+(failed|ended unknown):\s*(.*)$/;
  var CHECKPOINT_LINE = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[OK\]\s+Checkpoint saved before\s+(\S+):\s*(.*)$/;
  var SESSION_START_LINE = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[OK\]\s+Listening on \S*?:(\d+)/;
  var EVENT_LINE = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[(OK|WARN|ERR)\]\s+(.*)$/;

  // Service lines other than tool calls, in plain words for the Log. Per-evalScript
  // lines ("<- label [id] ...") stay in the raw log only: each tool call has its own row.
  function describeEvent(text) {
    var m;
    if (/^<- /.test(text)) return null;
    if (/^Token loaded from /.test(text)) return { title: "Token loaded", detail: text.replace(/^Token loaded from /, "") };
    if (/^Token written to /.test(text)) return { title: "New token saved", detail: text.replace(/^Token written to /, "") };
    m = /^Loaded MCP bundle \((.*)\)$/.exec(text);
    if (m) return { title: "MCP tools loaded", detail: m[1] };
    if (/^Loaded host\/core\.jsx/.test(text)) return { title: "After Effects scripting ready", detail: "" };
    m = /^Diagnostics saved to (.*)$/.exec(text);
    if (m) return { title: "Diagnostics saved", detail: m[1] };
    return { title: text, detail: "" };
  }

  function parseToolLine(rawLine) {
    var line = String(rawLine || "").replace(/\r$/, "");
    var m = TOOL_LINE.exec(line);
    if (m) {
      return { kind: "tool", time: m[1], tool: m[3], ok: m[4] === "ok", ms: parseInt(m[5], 10), error: m[6] || "" };
    }
    m = JOB_LINE.exec(line);
    if (m) {
      return { kind: "event", time: m[1], level: "err", title: "Render job " + (m[4] === "failed" ? "failed" : "ended unknown") + ": " + m[2], detail: m[3] + (m[5] ? " - " + m[5] : ""), job: true };
    }
    m = CHECKPOINT_LINE.exec(line);
    if (m) {
      return { kind: "checkpoint", time: m[1], tool: m[2], file: m[3] };
    }
    m = SESSION_START_LINE.exec(line);
    if (m) {
      return { kind: "session", time: m[1], level: "ok", title: "Server started", detail: "port " + m[2] };
    }
    m = EVENT_LINE.exec(line);
    if (m) {
      var d = describeEvent(m[3]);
      if (!d) return null;
      return { kind: "event", time: m[1], level: m[2].toLowerCase(), title: d.title, detail: d.detail };
    }
    return null;
  }

  function toSeconds(t) {
    var parts = String(t).split(":");
    return parseInt(parts[0], 10) * 3600 + parseInt(parts[1], 10) * 60 + parseInt(parts[2], 10);
  }

  // Seconds from a to b, allowing for midnight.
  function secondsBetween(a, b) {
    var d = toSeconds(b) - toSeconds(a);
    return d < 0 ? d + 86400 : d;
  }

  function median(values) {
    if (!values.length) return null;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2) return sorted[mid];
    return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }

  // maxEntries bounds the Log; the counters cover the whole session.
  function createSessionStats(maxEntries) {
    var limit = typeof maxEntries === "number" && maxEntries > 0 ? maxEntries : MAX_LOG_LINES;
    var s = { calls: 0, errors: 0, checkpoints: 0, recent: [], entries: [] };

    function reset() {
      s.calls = 0;
      s.errors = 0;
      s.checkpoints = 0;
      s.recent = [];
      s.entries = [];
    }

    function ingest(rawLine) {
      var p = parseToolLine(rawLine);
      if (!p) return null;
      if (p.kind === "session") {
        // Keep the start-up lines written just before "Listening on" (token, bundle,
        // core.jsx) with the new session.
        var keep = [];
        for (var k = s.entries.length - 1; k >= 0; k--) {
          var prev = s.entries[k];
          if (prev.kind !== "event" || secondsBetween(prev.time, p.time) > 60) break;
          keep.unshift(prev);
        }
        reset();
        s.entries = keep;
        s.entries.push(p);
        return p;
      }
      if (p.kind === "event") {
        if (p.job) s.errors += 1;
        s.entries.push(p);
        if (s.entries.length > limit) s.entries.shift();
        return p;
      }
      if (p.kind === "tool") {
        s.calls += 1;
        if (!p.ok) s.errors += 1;
        s.recent.push(p);
        if (s.recent.length > 20) s.recent.shift();
      } else {
        s.checkpoints += 1;
      }
      s.entries.push(p);
      if (s.entries.length > limit) s.entries.shift();
      return p;
    }

    function snapshot() {
      // The chart and its "Slowest" line cover the last 20 tool calls.
      var slowest = null;
      var recentMs = [];
      for (var i = 0; i < s.recent.length; i++) {
        recentMs.push(s.recent[i].ms);
        if (!slowest || s.recent[i].ms > slowest.ms) slowest = s.recent[i];
      }
      return {
        calls: s.calls,
        errors: s.errors,
        checkpoints: s.checkpoints,
        medianMs: median(recentMs),
        recentMs: recentMs,
        slowest: slowest ? slowest.tool : null,
        entries: s.entries.slice()
      };
    }

    return { ingest: ingest, snapshot: snapshot, reset: reset };
  }

  // ---------- Updates from GitHub releases ----------
  var RELEASES_API = "https://api.github.com/repos/jameslashmar/chroma-ae-mcp/releases/latest";

  // "v0.4.1" or "0.4.1" -> [0, 4, 1]; anything else -> null.
  function parseVersion(v) {
    var m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || "").trim());
    return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)] : null;
  }

  // 1 when a is newer than b, -1 when older, 0 when equal or either is not x.y.z.
  function compareVersions(a, b) {
    var pa = parseVersion(a);
    var pb = parseVersion(b);
    if (!pa || !pb) return 0;
    for (var i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
    }
    return 0;
  }

  // The GitHub "latest release" JSON -> what the panel needs, or null when the
  // release has no .zxp. The SHA256 comes from the asset's digest, or failing that
  // from the release notes (package.ps1 prints it and the notes carry it).
  function parseLatestRelease(json) {
    if (!json || typeof json !== "object") return null;
    var version = String(json.tag_name || "").replace(/^v/, "");
    if (!parseVersion(version) || json.draft || json.prerelease) return null;
    var assets = json.assets || [];
    var zxp = null;
    for (var i = 0; i < assets.length; i++) {
      if (/\.zxp$/i.test(String(assets[i].name || ""))) { zxp = assets[i]; break; }
    }
    if (!zxp || !zxp.browser_download_url) return null;
    var sha = null;
    var dm = /^sha256:([0-9a-f]{64})$/i.exec(String(zxp.digest || ""));
    if (dm) {
      sha = dm[1].toLowerCase();
    } else {
      var bm = /\b([0-9a-f]{64})\b/i.exec(String(json.body || ""));
      if (bm) sha = bm[1].toLowerCase();
    }
    return {
      version: version,
      notesUrl: String(json.html_url || ""),
      fileName: String(zxp.name),
      url: String(zxp.browser_download_url),
      size: typeof zxp.size === "number" ? zxp.size : 0,
      sha256: sha
    };
  }

  // ---------- Host boot script (core.jsx plus host/ext/*.jsx) ----------
  // The boot script runs as ExtendScript (ES3). Every ext file is loaded in its own
  // try/catch so one file that fails to parse cannot stop the files after it. The result
  // is "<aeVersion>|ok" and, when ext files failed, "<aeVersion>|ok|<records>" where each
  // record is "file<TAB>line<TAB>message" and records are joined with a newline.
  //
  // ExtendScript's globals outlive a reload of the service page, so __chromaAe from an
  // earlier boot can still be there. The ext files are evaluated on every boot; core.jsx is
  // evaluated again when coreStamp (see coreJsxStamp) differs from the stamp of the copy that
  // was loaded, so a panel reload or update picks up a changed core.jsx. The boot clears
  // __chromaAe first, because core.jsx returns early when a loaded copy is there; the ext
  // files that follow attach to the new object. If the new core.jsx throws, the old object is
  // put back and the error is rethrown (the boot fails, as a broken core.jsx always did). With
  // no stamp (null), core.jsx is evaluated only when __chromaAe is missing.
  function buildBootScript(coreJsxPath, extDirJsx, extFiles, coreStamp) {
    var stamp = null;
    if (typeof coreStamp === "string" && coreStamp) stamp = coreStamp;
    var loads = (extFiles || []).map(function (n) {
      return (
        "try{$.evalFile(" + JSON.stringify(path.join(extDirJsx, n)) + ");}catch(e){" +
        "__f.push(" + JSON.stringify(n) + "+'\\t'+(e&&e.line?e.line:'')+'\\t'+" +
        "String((e&&e.message)?e.message:e).replace(/[\\t\\r\\n]+/g,' '));}"
      );
    }).join("");
    return (
      "(function(){" +
      "var __f=[];" +
      "var __s=" + JSON.stringify(stamp) + ";" +
      "var __o=null;" +
      "if(typeof __chromaAe==='undefined'||!__chromaAe||(__s!==null&&__chromaAe.__coreStamp!==__s)){" +
      "if(typeof __chromaAe!=='undefined'&&__chromaAe){__o=__chromaAe;$.global.__chromaAe=null;}" +
      "try{$.evalFile(" + JSON.stringify(coreJsxPath) + ");}" +
      "catch(e){if(__o){$.global.__chromaAe=__o;}throw e;}" +
      "if(__s!==null&&typeof __chromaAe==='object'&&__chromaAe){__chromaAe.__coreStamp=__s;}" +
      "}" +
      loads +
      "if(typeof __chromaAe==='object'&&__chromaAe){" +
      "return String(app.version||'')+'|ok'+(__f.length?'|'+__f.join('\\n'):'');" +
      "}" +
      "return 'missing';" +
      "})()"
    );
  }

  // The stamp of core.jsx on disk for buildBootScript: "<size>:<mtime in ms>". Null when the
  // file cannot be stat'ed; the boot then loads core.jsx only when __chromaAe is missing.
  function coreJsxStamp(coreJsxPath, fsImpl) {
    try {
      var st = (fsImpl || fs).statSync(coreJsxPath);
      var ms = st.mtimeMs;
      if (typeof ms !== "number" && st.mtime && typeof st.mtime.getTime === "function") {
        ms = st.mtime.getTime();
      }
      if (typeof ms !== "number" || !isFinite(ms) || typeof st.size !== "number") return null;
      return String(st.size) + ":" + String(Math.floor(ms));
    } catch (e) {
      return null;
    }
  }

  // Parses the boot script result. Returns null when core did not load, otherwise
  // { aeVersion, failures: [{ file, line, message }] }.
  function parseBootResult(raw) {
    var str = String(raw || "");
    var m = /^([^|]*)\|ok(?:\|([\s\S]*))?$/.exec(str);
    if (!m) return null;
    var failures = [];
    if (m[2]) {
      m[2].split("\n").forEach(function (rec) {
        if (!rec) return;
        var parts = rec.split("\t");
        failures.push({
          file: parts[0],
          line: parts[1] ? Number(parts[1]) : null,
          message: parts.slice(2).join(" ")
        });
      });
    }
    return { aeVersion: m[1], failures: failures };
  }

  // ---------- Render-engine guard ----------
  // The service extension starts on ApplicationActivate, and aerender's headless AfterFX.com
  // engine loads CEP extensions too. In a render engine the service must do nothing: no token
  // file, no port, no core.jsx / host/ext/*.jsx boot, no MCP bundle (whose asset watcher polls
  // evalScript). CSInterface has no render-engine flag (getHostEnvironment returns only the
  // app name, id, version and skin), so the check is one cheap evalScript of app.isRenderEngine.
  //
  // The probe is ES3 text. It answers one of three fixed strings and never throws.
  var GUARD_PROBE_SCRIPT =
    "(function(){try{" +
    "if(typeof app==='undefined'||!app){return 'chroma-guard:unknown';}" +
    "var v=app.isRenderEngine;" +
    "if(v===true||v==='true'){return 'chroma-guard:render-engine';}" +
    "if(v===false||v==='false'){return 'chroma-guard:interactive';}" +
    "return 'chroma-guard:unknown';" +
    "}catch(e){return 'chroma-guard:unknown';}})()";
  // Longest the service waits for the probe before carrying on as before (fail open). The
  // probe is never aborted; a late answer of "render engine" still stops the service.
  var GUARD_TIMEOUT_MS = 30 * 1000;
  var GUARD_FORCE_ENV = "CHROMA_AE_MCP_FORCE_START";

  // True when the user forced the service to start (escape hatch if the guard ever misfires).
  function isGuardOverridden(env) {
    return Boolean(env) && String(env[GUARD_FORCE_ENV] || "") === "1";
  }

  // Pure decision. input: { probe: raw evalScript result or null/undefined, env: process.env }.
  // Returns { start: boolean, kind: "render-engine"|"interactive"|"unknown"|"forced", reason }.
  // Only the exact render-engine answer stops the service: anything else (empty, undefined,
  // "EvalScript error.", an unknown string) means the check told us nothing, so it starts.
  function decideServiceStart(input) {
    var inp = input || {};
    if (isGuardOverridden(inp.env)) {
      return { start: true, kind: "forced", reason: GUARD_FORCE_ENV + "=1 set, guard skipped" };
    }
    var raw = "";
    if (inp.probe !== undefined && inp.probe !== null) raw = String(inp.probe).trim();
    if (raw === "chroma-guard:render-engine") {
      return { start: false, kind: "render-engine", reason: "app.isRenderEngine is true" };
    }
    if (raw === "chroma-guard:interactive") {
      return { start: true, kind: "interactive", reason: "app.isRenderEngine is false" };
    }
    if (raw === "") {
      return { start: true, kind: "unknown", reason: "the render-engine check returned nothing" };
    }
    return { start: true, kind: "unknown", reason: "the render-engine check was inconclusive (" + raw.slice(0, 60) + ")" };
  }

  // ---------- Dynamic Link guard ----------
  // Premiere Pro and Media Encoder render linked comps in a hidden After Effects that their
  // dynamiclinkmanager starts ("AfterFX.exe -m" on Windows, no window). It loads CEP extensions
  // like any After Effects and its app.isRenderEngine is false, so the render-engine guard lets it
  // through. Started before the real After Effects, it took port 7790 and agents drove an After
  // Effects nobody could see (seen 2026-11-24). The parent of its After Effects process gives it away.
  var DL_CHECK_TIMEOUT_MS = 15 * 1000;
  var DL_MAX_HOPS = 8;

  function processBaseName(name) {
    var s = String(name || "").trim();
    var cut = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    return cut >= 0 ? s.slice(cut + 1) : s;
  }

  function isAeProcessName(name) {
    return /^(afterfx(\.exe)?|after effects)$/i.test(processBaseName(name));
  }

  function isDynamicLinkParentName(name) {
    return /^dynamiclinkmanager(\.exe)?$/i.test(processBaseName(name));
  }

  // Lines "pid ppid name" (the name may hold spaces, and is a full path from macOS ps).
  function parseProcessRows(text) {
    var rows = [];
    String(text || "").split(/\r?\n/).forEach(function (line) {
      var m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3] });
    });
    return rows;
  }

  // Walks up from startPid to the nearest After Effects process. Pure.
  // Returns { dynamicLink, reason, aePid? } where reason names the processes and aePid is that After
  // Effects' pid; no After Effects above us (or a table that says nothing) is not Dynamic Link, no aePid.
  function decideDynamicLink(rows, startPid) {
    var byPid = {};
    for (var i = 0; i < rows.length; i++) byPid[rows[i].pid] = rows[i];
    var pid = startPid;
    for (var hop = 0; hop < DL_MAX_HOPS; hop++) {
      var row = byPid[pid];
      if (!row) break;
      if (isAeProcessName(row.name)) {
        var parent = byPid[row.ppid];
        var parentName = parent ? processBaseName(parent.name) : "";
        var who = processBaseName(row.name) + " pid " + row.pid + " was started by " +
          (parentName || "an exited process") + " pid " + row.ppid;
        // aePid: the After Effects this service runs in (ae-dialogs.ps1 watches only its windows).
        if (parent && isDynamicLinkParentName(parent.name)) {
          return { dynamicLink: true, reason: who + ", the Dynamic Link of Premiere Pro or Media Encoder", aePid: row.pid };
        }
        return { dynamicLink: false, reason: who, aePid: row.pid };
      }
      if (row.ppid === pid) break;
      pid = row.ppid;
    }
    return { dynamicLink: false, reason: "no After Effects process found above pid " + startPid };
  }

  // The rows decideDynamicLink needs, from the OS: cb(err, text). Windows walks the parent chain
  // with CIM (Windows PowerShell 5.1 is always there); macOS reads ps. Other platforms: no rows.
  function readProcessChain(startPid, cb) {
    var done = false;
    function finish(err, text) {
      if (done) return;
      done = true;
      cb(err, text);
    }
    try {
      var cp = childProcess;
      if (process.platform === "win32") {
        var script =
          "$ProgressPreference='SilentlyContinue'; $p=" + Number(startPid) + "; " +
          "for($i=0;$i -lt " + DL_MAX_HOPS + " -and $p -gt 0;$i++){ " +
          "$x=Get-CimInstance Win32_Process -Filter \"ProcessId=$p\" -Property ProcessId,ParentProcessId,Name; " +
          "if(-not $x){break}; \"$($x.ProcessId) $($x.ParentProcessId) $($x.Name)\"; $p=$x.ParentProcessId }";
        var encoded = Buffer.from(script, "utf16le").toString("base64");
        var ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        cp.execFile(
          ps,
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
          { timeout: DL_CHECK_TIMEOUT_MS, windowsHide: true },
          function (err, stdout) { finish(err || null, String(stdout || "")); }
        );
        return;
      }
      if (process.platform === "darwin") {
        cp.execFile("/bin/ps", ["-A", "-o", "pid=,ppid=,comm="], { timeout: DL_CHECK_TIMEOUT_MS }, function (err, stdout) {
          finish(err || null, String(stdout || ""));
        });
        return;
      }
      finish(null, "");
    } catch (e) {
      finish(e, "");
    }
  }

  // How a fleet instance asks again when the lookup itself failed (see checkDynamicLinkLaunch).
  var DL_RETRY = { tries: 3, pauseMs: 2000 };

  // cb({ dynamicLink, reason, error?, aePid?, attempts? }). Fails open: an error or an unreadable table is not Dynamic Link, so the service starts (mayLeaveBasePort keeps such a service on the base port).
  // retry ({ tries, pauseMs, wait? }, a fleet instance only): when the lookup fails (an error or the timeout) and
  // finds no After Effects, it is asked again up to `tries` more times after pauseMs, and the pid found by a later
  // try is used. A lookup that answered cleanly is final, with an After Effects or without one. It is one
  // PowerShell call, so a retry is cheap, and an instance that never finds its pid reads no popups at all.
  function checkDynamicLinkLaunch(startPid, cb, reader, retry) {
    var read = reader || readProcessChain;
    var left = retry && typeof retry.tries === "number" && retry.tries > 0 ? retry.tries : 0;
    var pauseMs = retry && typeof retry.pauseMs === "number" ? retry.pauseMs : 0;
    var wait = retry && typeof retry.wait === "function" ? retry.wait : function (ms, fn) { setTimeout(fn, ms); };
    var attempts = 0;
    function attempt() {
      attempts += 1;
      read(startPid, function (err, text) {
        var rows = parseProcessRows(text);
        var verdict = decideDynamicLink(rows, startPid);
        if (err && !verdict.dynamicLink) verdict.error = err && err.message ? err.message : String(err);
        if (err && !verdict.dynamicLink && typeof verdict.aePid !== "number" && left > 0) {
          left -= 1;
          wait(pauseMs, attempt);
          return;
        }
        if (attempts > 1) verdict.attempts = attempts;
        cb(verdict);
      });
    }
    attempt();
  }

  // May a service whose base port is taken move on to the next port (the next_free_port option)?
  // Only when its own After Effects was positively identified: the Dynamic Link check ran, gave no
  // error, said this is not a Dynamic Link copy, and found the After Effects process. Pure.
  // dlResult: the checkDynamicLinkLaunch result, or null/undefined when no check ran (guard
  // overridden, no CEP). Anything less than that stays on the base port, like the option off.
  function mayLeaveBasePort(dlResult) {
    if (!dlResult || typeof dlResult !== "object") return false;
    if (dlResult.error) return false;
    if (dlResult.dynamicLink !== false) return false;
    return typeof dlResult.aePid === "number";
  }

  function samePath(a, b) {
    var norm = function (x) { return String(x || "").split("\\").join("/").replace(/\/+$/, "").toLowerCase(); };
    return norm(a) === norm(b);
  }

  // Does the service that answered /health (its instance block) belong to another After Effects
  // than this panel's? Pure. own: { aePid, hostPath }, both may be null/undefined. When both
  // After Effects pids are known they decide (two copies of one version share an install folder);
  // otherwise the install folders do; when either is unknown, "same".
  function isOtherInstance(inst, own) {
    if (!inst || typeof inst !== "object") return false;
    var mine = own && typeof own === "object" ? own : {};
    if (typeof inst.ae_pid === "number" && typeof mine.aePid === "number") {
      return inst.ae_pid !== mine.aePid;
    }
    if (!inst.host_path || !mine.hostPath) return false;
    return !samePath(inst.host_path, mine.hostPath);
  }

  // The open project, read by the panel with its own evalScript. ES3, no write, no undo group.
  // Answers "F:<fsName>" for a saved project, "N:" for one never saved, "E:" on any error.
  var PROJECT_SCRIPT =
    "(function(){try{var f=app.project.file;if(f){return 'F:'+f.fsName;}return 'N:';}catch(e){return 'E:';}})()";
  var PROJECT_UNTITLED = "Untitled project";

  // PROJECT_SCRIPT's answer -> { name, path } (path null for an unsaved project), or null when it
  // cannot be read (error, no answer, anything unexpected). Handles / and \ paths.
  function parseProjectReply(raw) {
    if (typeof raw !== "string") return null;
    if (raw === "N:") return { name: PROJECT_UNTITLED, path: null };
    if (raw.indexOf("F:") !== 0) return null;
    var full = raw.slice(2);
    if (!full) return null;
    var cut = Math.max(full.lastIndexOf("/"), full.lastIndexOf("\\"));
    var name = full.slice(cut + 1);
    if (!name) return null;
    return { name: name, path: full };
  }

  var api = {
    DL_CHECK_TIMEOUT_MS: DL_CHECK_TIMEOUT_MS,
    isAeProcessName: isAeProcessName,
    isDynamicLinkParentName: isDynamicLinkParentName,
    parseProcessRows: parseProcessRows,
    decideDynamicLink: decideDynamicLink,
    mayLeaveBasePort: mayLeaveBasePort,
    isOtherInstance: isOtherInstance,
    PROJECT_SCRIPT: PROJECT_SCRIPT,
    PROJECT_UNTITLED: PROJECT_UNTITLED,
    parseProjectReply: parseProjectReply,
    readProcessChain: readProcessChain,
    checkDynamicLinkLaunch: checkDynamicLinkLaunch,
    DL_RETRY: DL_RETRY,
    GUARD_PROBE_SCRIPT: GUARD_PROBE_SCRIPT,
    GUARD_TIMEOUT_MS: GUARD_TIMEOUT_MS,
    GUARD_FORCE_ENV: GUARD_FORCE_ENV,
    isGuardOverridden: isGuardOverridden,
    decideServiceStart: decideServiceStart,
    PANEL_VERSION: PANEL_VERSION,
    RELEASES_API: RELEASES_API,
    parseVersion: parseVersion,
    compareVersions: compareVersions,
    parseLatestRelease: parseLatestRelease,
    parseToolLine: parseToolLine,
    createSessionStats: createSessionStats,
    DEFAULT_PORT: DEFAULT_PORT,
    LOG_MAX_BYTES: LOG_MAX_BYTES,
    MAX_LOG_LINES: MAX_LOG_LINES,
    fileUrlToNativePath: fileUrlToNativePath,
    createHostAdapter: createHostAdapter,
    resolveExtensionDir: resolveExtensionDir,
    resolveStateDir: resolveStateDir,
    resolveLocalAppData: resolveLocalAppData,
    findPackagedTokenCopies: findPackagedTokenCopies,
    syncPackagedTokenCopies: syncPackagedTokenCopies,
    getPaths: getPaths,
    INSTANCE_ENV: INSTANCE_ENV,
    HEADLESS_ENV: HEADLESS_ENV,
    INSTANCES_DIR: INSTANCES_DIR,
    instanceIdFrom: instanceIdFrom,
    isHeadlessEnv: isHeadlessEnv,
    isValidToken: isValidToken,
    generateToken: generateToken,
    hardenWindowsFolderAcl: hardenWindowsFolderAcl,
    writeTokenFile: writeTokenFile,
    readTokenFile: readTokenFile,
    initPrivateStorage: initPrivateStorage,
    resolvePort: resolvePort,
    readNextFreePort: readNextFreePort,
    PORT_CANDIDATES: PORT_CANDIDATES,
    portFolder: portFolder,
    pidIsAlive: pidIsAlive,
    readOwnerFile: readOwnerFile,
    listServiceFolders: listServiceFolders,
    findOwnFolder: findOwnFolder,
    maskToken: maskToken,
    buildSetupCommand: buildSetupCommand,
    copyViaHiddenTextarea: copyViaHiddenTextarea,
    copyTextToClipboard: copyTextToClipboard,
    formatLogLine: formatLogLine,
    parseLogLine: parseLogLine,
    rotateLogIfNeeded: rotateLogIfNeeded,
    appendServiceLog: appendServiceLog,
    aeLabelFromPath: aeLabelFromPath,
    aeLabelFromVersion: aeLabelFromVersion,
    buildInstanceInfo: buildInstanceInfo,
    buildBootScript: buildBootScript,
    coreJsxStamp: coreJsxStamp,
    parseBootResult: parseBootResult
  };

  if (typeof window !== "undefined") {
    window.ChromaAeCommon = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
