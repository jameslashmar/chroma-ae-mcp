// panel/client/service.js — Chroma AE MCP headless background CEP service.
// Owns the HTTP bridge server, token lifecycle, FIFO evalScript queue, core.jsx boot, and MCP bundle.

(function () {
  "use strict";

  var http = require("http");
  var fs = require("fs");
  var path = require("path");
  var crypto = require("crypto");

  var common = (typeof window !== "undefined" && window.ChromaAeCommon)
    ? window.ChromaAeCommon
    : require(path.join(__dirname, "common.js"));

  var PANEL_VERSION = common.PANEL_VERSION;
  var QUEUE_WAIT_LIMIT_MS = 600 * 1000; // 600 s queued limit
  var EVALSCRIPT_ERR_MESSAGE = "EvalScript error.";
  var RETRY_BIND_MS = 5000; // Retry binding port 7790 every 5 s if busy

  var host = common.createHostAdapter();
  var aeVersion = "unknown";
  // host/ext/*.jsx files that failed to load in the last boot: [{ file, line, message }].
  var extLoadFailures = [];
  var paths = common.getPaths();
  // On by default (config.json "next_free_port": false turns it off): when another After Effects holds the
  // port, take the next free one of 10 and keep this service's own files in <stateDir>/ports/<port>/.
  // Off: nothing changes.
  var nextFreeOn = common.readNextFreePort(paths.configPath);
  // Log lines written before the port is settled wait here, so they land in the log of the service that
  // ends up owning them and not in the log of the service that holds the configured port.
  var bufferedLog = nextFreeOn ? [] : null;
  var sessionToken = "";
  var serviceStartedAt = new Date().toISOString();
  // What this service is (which After Effects owns it), for /health, owner.json and ae_diagnostics.
  var hostEnvCache = null;
  var hostPathCache = null;
  // (The loser of a port conflict logs who owns the port, see probePortOwner; it has no MCP to report it through.)
  var CONFLICT_PROBE_EVERY_MS = 5 * 60 * 1000;
  var lastConflictProbeAt = 0;
  var conflictProbeRunning = false;
  var ownerWrittenPid = null;

  // The panel's Start/Stop button (POST /admin/serving). While stopped, every eval is refused before
  // it reaches After Effects, with kind "queued" like the render lock, so tools report "nothing ran".
  // The port stays held: agents get this message instead of "cannot connect", and the panel's own
  // routes keep working. Not saved anywhere: each After Effects launch starts serving.
  var serving = true;
  var stoppedAt = null;
  var STOPPED_MESSAGE =
    "The user stopped the MCP in After Effects (the Stop button at the top of the Chroma AE MCP panel). " +
    "Nothing ran. Ask them to press Start when they want you to carry on, and don't retry until they have.";

  function stoppedError(id) {
    return { id: id, ok: false, error: { kind: "queued", message: STOPPED_MESSAGE } };
  }

  function currentInstance() {
    return common.buildInstanceInfo(
      hostEnvCache || { appVersion: aeVersion === "unknown" ? "" : aeVersion },
      hostPathCache,
      boundPort,
      paths,
      {
        startedAt: serviceStartedAt,
        aePid: ownAePid()
      }
    );
  }

  function clockOf(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  // owner.json: who holds the port, for relay-diagnose.cjs (read-only for everyone else). Atomic write.
  function writeOwnerFile() {
    try {
      var instance = currentInstance();
      var tmp = paths.ownerPath + "." + process.pid + ".tmp";
      fs.writeFileSync(
        tmp,
        JSON.stringify({ instance: instance, written_at: new Date().toISOString() }),
        { encoding: "utf8", mode: 384 }
      );
      fs.renameSync(tmp, paths.ownerPath);
      ownerWrittenPid = instance.pid;
    } catch (e) {
      log("warn", "Could not write owner.json: " + (e && e.message ? e.message : String(e)));
    }
  }

  // Best effort, and only the file this service wrote (another AE may own it by now).
  function removeOwnerFile() {
    if (ownerWrittenPid === null) return;
    var mine = ownerWrittenPid;
    ownerWrittenPid = null;
    try {
      var cur = JSON.parse(fs.readFileSync(paths.ownerPath, "utf8"));
      if (cur && cur.instance && cur.instance.pid === mine) fs.unlinkSync(paths.ownerPath);
    } catch (e) {}
  }

  function log(level, msg) {
    if (msg === undefined) {
      msg = level;
      level = "";
    }
    if (bufferedLog !== null) {
      bufferedLog.push({ level: level, msg: msg, at: new Date() });
      return;
    }
    common.appendServiceLog(paths.logPath, level, msg, common.LOG_MAX_BYTES);
  }

  // Writes the waiting lines to the current log and logs directly from now on.
  function flushBufferedLog() {
    var lines = bufferedLog;
    bufferedLog = null;
    if (!lines) return;
    for (var i = 0; i < lines.length; i++) {
      common.appendServiceLog(paths.logPath, lines[i].level, lines[i].msg, common.LOG_MAX_BYTES, lines[i].at);
    }
  }

  // A Microsoft Store app keeps its own copy of AppData files; bring any stale token copy up to date.
  var STORE_COPY_SYNC_MIN_MS = 5000;
  var lastStoreCopySyncAt = 0;
  function syncStoreTokenCopies(rateLimited) {
    try {
      if (!sessionToken) return;
      var now = Date.now();
      if (rateLimited && now - lastStoreCopySyncAt < STORE_COPY_SYNC_MIN_MS) return;
      lastStoreCopySyncAt = now;
      var updated = common.syncPackagedTokenCopies(common.resolveLocalAppData(), sessionToken, log);
      for (var i = 0; i < updated.length; i++) {
        log(
          "warn",
          "Updated the out-of-date token copy that " + updated[i].package +
            " keeps (a Microsoft Store app reads its own copy of AppData): " + updated[i].path
        );
      }
    } catch (e) {}
  }

  // ---------- FIFO Serialised evalScript Queue ----------
  var queue = [];
  var inFlight = null;
  var reqCounter = 0;

  // Wrap user/server script inside:
  // (function(){ try { return JSON-encoded {ok,result} } catch(e) { return JSON-encoded {ok:false,error} } })()
  // using __chromaAe.stringify from core.jsx (never native JSON).
  var extensionDirCache = null;
  function extensionDirReal() {
    if (extensionDirCache !== null) return extensionDirCache;
    try {
      // The same folder resolveMcpBundlePath loads the bundle from, through any link.
      extensionDirCache = fs.realpathSync(common.resolveExtensionDir(host));
    } catch (e) {
      extensionDirCache = "";
    }
    return extensionDirCache;
  }

  function wrapScriptForEval(script) {
    var trimmed = String(script || "").trim();
    while (trimmed.length > 0 && trimmed.charAt(trimmed.length - 1) === ";") {
      trimmed = trimmed.slice(0, -1).trim();
    }
    var expr;
    if (/^return\b/.test(trimmed)) {
      expr = "(function(){\n" + script + "\n})()";
    } else if (trimmed.length === 0) {
      expr = "null";
    } else {
      expr = "(\n" + trimmed + "\n)";
    }
    // beginCall resets core.jsx's "touched the project" flag, which formatError reports, so the server
    // can tell a write that changed nothing (not_applied) from one that may be part-way in (unknown).
    return (
      "(function(){" +
      "try{" +
      "if(typeof __chromaAe!=='undefined'&&__chromaAe.beginCall)__chromaAe.beginCall();" +
      "var __r=" + expr + ";" +
      "if(__r&&typeof __r==='object'&&__r.__chromaError===true){" +
      "var __e=__r.error&&typeof __r.error==='object'?__r.error:{message:String(__r.error)};" +
      "if(__e.touched===undefined&&__chromaAe.wasTouched)__e.touched=__chromaAe.wasTouched();" +
      "return __chromaAe.stringify({ok:false,error:__e});" +
      "}" +
      "return __chromaAe.stringify({ok:true,result:__r});" +
      "}catch(e){" +
      "return __chromaAe.stringify({ok:false,error:__chromaAe.formatError(e)});" +
      "}" +
      "})()"
    );
  }

  function enqueueEval(id, script, label, sendResponse, raw) {
    if (!serving) {
      // Background polls ("quiet:" labels) are refused without a log line each time.
      if (String(label || "").indexOf("quiet:") !== 0) {
        log("warn", "Refused " + (label || "eval") + " [" + id + "]: the MCP is stopped in the panel");
      }
      sendResponse(200, stoppedError(id));
      return;
    }
    var item = {
      id: id,
      script: script,
      label: label || "eval",
      raw: Boolean(raw),
      enqueuedAt: Date.now(),
      expired: false,
      timer: null,
      sendResponse: sendResponse
    };

    item.timer = setTimeout(function () {
      if (item.expired) return;
      var idx = queue.indexOf(item);
      if (idx === -1) return; // Already dispatched into evalScript; never abort in-flight evalScript.
      item.expired = true;
      queue.splice(idx, 1);
      log("warn", "Queued timeout (600s) expired before turn: " + item.label + " [" + item.id + "]");
      item.sendResponse(200, {
        id: item.id,
        ok: false,
        error: {
          message: "Request waited more than 600s in panel queue before execution",
          kind: "queued"
        }
      });
    }, QUEUE_WAIT_LIMIT_MS);

    queue.push(item);
    pumpQueue();
  }

  function pumpQueue() {
    if (inFlight !== null) return;
    while (queue.length > 0) {
      var next = queue.shift();
      if (!next || next.expired) continue;
      if (next.timer !== null) {
        clearTimeout(next.timer);
        next.timer = null;
      }
      dispatchItem(next);
      return;
    }
  }

  // Stop refuses the calls still waiting their turn (they never reached After Effects). The one in
  // flight is never aborted: it finishes and its caller gets its result.
  function setServing(on) {
    if (on === serving) return;
    serving = on;
    if (on) {
      stoppedAt = null;
      log("ok", "MCP started from the panel");
      return;
    }
    stoppedAt = new Date().toISOString();
    var waiting = queue.splice(0, queue.length);
    for (var i = 0; i < waiting.length; i++) {
      var item = waiting[i];
      if (item.timer !== null) {
        clearTimeout(item.timer);
        item.timer = null;
      }
      if (item.expired) continue;
      item.expired = true;
      item.sendResponse(200, stoppedError(item.id));
    }
    log(
      "warn",
      "MCP stopped from the panel: tool calls are refused until it is started again" +
        (waiting.length ? "; " + waiting.length + " waiting call(s) refused" : "") +
        (inFlight ? "; " + inFlight.label + " is finishing" : "")
    );
  }

  // Never times out or aborts an in-flight evalScript.
  function dispatchItem(item) {
    var startedAt = Date.now();
    inFlight = {
      id: item.id,
      label: item.label,
      startedAt: startedAt
    };
    // Labels starting "quiet:" (the asset watcher's polling) log only on failure.
    var quiet = String(item.label).indexOf("quiet:") === 0;
    if (!quiet) log("", "-> " + item.label + " [" + item.id + "]");

    if (!host) {
      inFlight = null;
      item.sendResponse(200, {
        id: item.id,
        ok: false,
        error: {
          message: "CEP host interface is unavailable",
          kind: "evalscript_error"
        }
      });
      pumpQueue();
      return;
    }

    var scriptToRun = item.raw ? String(item.script || "") : wrapScriptForEval(item.script);

    try {
      host.evalScript(scriptToRun, function (rawResult) {
        var durationMs = Date.now() - startedAt;
        inFlight = null;

        var rawStr = rawResult === undefined || rawResult === null ? "" : String(rawResult);
        if (rawStr === EVALSCRIPT_ERR_MESSAGE) {
          log("err", "<- " + item.label + " [" + item.id + "] EvalScript error (" + durationMs + "ms)");
          item.sendResponse(200, {
            id: item.id,
            ok: false,
            error: {
              message: "ExtendScript returned EvalScript_ErrMessage",
              kind: "evalscript_error"
            }
          });
          pumpQueue();
          return;
        }

        if (item.raw) {
          if (!quiet) log("ok", "<- " + item.label + " [" + item.id + "] ok (" + durationMs + "ms)");
          item.sendResponse(200, {
            id: item.id,
            ok: true,
            result: rawStr,
            durationMs: durationMs
          });
          pumpQueue();
          return;
        }

        var parsed;
        try {
          parsed = JSON.parse(rawStr);
        } catch (parseErr) {
          log("err", "<- " + item.label + " [" + item.id + "] invalid JSON (" + durationMs + "ms)");
          item.sendResponse(200, {
            id: item.id,
            ok: false,
            error: {
              message: "ExtendScript returned non-JSON: " + rawStr.slice(0, 200),
              kind: "evalscript_error"
            }
          });
          pumpQueue();
          return;
        }

        if (!parsed || typeof parsed !== "object") {
          item.sendResponse(200, {
            id: item.id,
            ok: false,
            error: {
              message: "ExtendScript returned invalid payload envelope",
              kind: "evalscript_error"
            }
          });
          pumpQueue();
          return;
        }

        if (parsed.ok === true) {
          if (!quiet) log("ok", "<- " + item.label + " [" + item.id + "] ok (" + durationMs + "ms)");
          item.sendResponse(200, {
            id: item.id,
            ok: true,
            result: parsed.result,
            durationMs: durationMs
          });
        } else {
          var errObj = parsed.error && typeof parsed.error === "object"
            ? parsed.error
            : { message: String(parsed.error || "Unknown ExtendScript error"), kind: "runtime" };
          if (!errObj.kind) errObj.kind = "runtime";
          if (!errObj.message) errObj.message = "ExtendScript error";
          log("err", "<- " + item.label + " [" + item.id + "] " + errObj.kind + ": " + errObj.message);
          item.sendResponse(200, {
            id: item.id,
            ok: false,
            error: errObj,
            durationMs: durationMs
          });
        }

        pumpQueue();
      });
    } catch (invokeErr) {
      inFlight = null;
      log("err", "evalScript throw on " + item.label + ": " + invokeErr.message);
      item.sendResponse(200, {
        id: item.id,
        ok: false,
        error: {
          message: "Failed to invoke evalScript: " + invokeErr.message,
          kind: "evalscript_error"
        }
      });
      pumpQueue();
    }
  }

  // ---------- Panel MCP bundle integration ----------
  function evalScriptForMcp(script, label) {
    return new Promise(function (resolve) {
      reqCounter += 1;
      var id = "mcp_" + reqCounter;
      var lbl = typeof label === "string" && label.length > 0 ? label : "mcp";
      enqueueEval(id, String(script || ""), lbl, function (_statusCode, payload) {
        if (payload && payload.ok === true) {
          resolve({
            ok: true,
            result: payload.result,
            durationMs: typeof payload.durationMs === "number" ? payload.durationMs : 0
          });
        } else {
          resolve({
            ok: false,
            error: (payload && payload.error) || {
              message: "ExtendScript evaluation failed",
              kind: "evalscript_error"
            }
          });
        }
      });
    });
  }

  function resolveMcpBundlePath() {
    var extDir = common.resolveExtensionDir(host);
    var clientBundle = path.join(extDir, "client", "mcp-bundle.cjs");
    if (fs.existsSync(clientBundle)) return clientBundle;
    var panelClientBundle = path.join(extDir, "panel", "client", "mcp-bundle.cjs");
    if (fs.existsSync(panelClientBundle)) return panelClientBundle;
    if (typeof __dirname === "string") {
      var dirBundle = path.join(__dirname, "mcp-bundle.cjs");
      if (fs.existsSync(dirBundle)) return dirBundle;
    }
    return clientBundle;
  }

  var panelMcp = null;
  var panelMcpErrorLogged = false;

  function getPanelMcp() {
    if (panelMcp !== null) return panelMcp;
    var bundlePath = resolveMcpBundlePath();
    if (!fs.existsSync(bundlePath)) {
      if (!panelMcpErrorLogged) {
        panelMcpErrorLogged = true;
        log("err", "MCP bundle missing at " + bundlePath + " — /mcp unavailable (/eval remains working)");
      }
      return null;
    }
    try {
      var mod = require(bundlePath);
      var createPanelMcp = mod && (mod.createPanelMcp || (mod.default && mod.default.createPanelMcp));
      if (typeof createPanelMcp !== "function") {
        if (!panelMcpErrorLogged) {
          panelMcpErrorLogged = true;
          log("err", "MCP bundle at " + bundlePath + " does not export createPanelMcp");
        }
        return null;
      }
      var cepAdapter = (typeof window !== "undefined" && window.__adobe_cep__) ? {
        listExtensions: function () {
          try {
            var raw = window.__adobe_cep__.getExtensions();
            var list = typeof raw === "string" ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []);
            if (!Array.isArray(list)) list = [];
            return list.map(function (ext) {
              var item = {
                id: ext && ext.id ? String(ext.id) : "",
                name: ext && ext.name ? String(ext.name) : (ext && ext.id ? String(ext.id) : "")
              };
              if (ext && ext.mainPath) item.mainPath = String(ext.mainPath);
              if (ext && ext.basePath) item.basePath = String(ext.basePath);
              if (ext && ext.type) item.type = String(ext.type);
              return item;
            });
          } catch (e) {
            log("err", "Failed to get extensions from CEP: " + (e && e.message ? e.message : String(e)));
            return [];
          }
        },
        openExtension: function (id) {
          try {
            window.__adobe_cep__.requestOpenExtension(id, "");
            return true;
          } catch (e) {
            log("err", "Failed to open extension " + id + ": " + (e && e.message ? e.message : String(e)));
            return false;
          }
        }
      } : undefined;
      // Only claim the event methods CEP really has: without them the server sees an older panel service
      // (transport null, unavailable) instead of a transport that never hears anything.
      if (cepAdapter && typeof window.__adobe_cep__.dispatchEvent === "function") {
        cepAdapter.dispatchEvent = function (type, data) {
          try {
            var appId = "AEFT";
            if (hostEnvCache && hostEnvCache.appId) appId = String(hostEnvCache.appId);
            else if (hostEnvCache && hostEnvCache.appName) appId = String(hostEnvCache.appName);
            var extensionId = "london.chroma.aemcp.service";
            try {
              var own = window.__adobe_cep__.getExtensionId();
              if (own) extensionId = String(own);
            } catch (idErr) { /* keep the default */ }
            window.__adobe_cep__.dispatchEvent({
              type: type,
              scope: "APPLICATION",
              appId: appId,
              extensionId: extensionId,
              data: data
            });
            return true;
          } catch (e) {
            log("err", "Failed to dispatch CEP event " + type + ": " + (e && e.message ? e.message : String(e)));
            return false;
          }
        };
      } else if (cepAdapter) {
        log("warn", "CEP dispatchEvent is not available; product automation is off");
      }
      if (cepAdapter && typeof window.__adobe_cep__.addEventListener === "function") {
        cepAdapter.addEventListener = function (type, handler) {
          var wrapped = function (event) {
            try {
              handler(event && event.data);
            } catch (e) {
              log("err", "CEP event handler for " + type + " failed: " + (e && e.message ? e.message : String(e)));
            }
          };
          window.__adobe_cep__.addEventListener(type, wrapped);
          return function () {
            try {
              window.__adobe_cep__.removeEventListener(type, wrapped);
            } catch (e) {
              log("warn", "Failed to remove CEP listener " + type + ": " + (e && e.message ? e.message : String(e)));
            }
          };
        };
      } else if (cepAdapter) {
        log("warn", "CEP addEventListener is not available; product events cannot be received");
      }

      panelMcp = createPanelMcp({
        evalScript: evalScriptForMcp,
        dataDir: paths.stateDir,
        // Own files: instances/<id> in a fleet instance, stateDir/ports/<port> on another port (set after the bind), else stateDir.
        runtimeDir: paths.runtimeDir || paths.stateDir,
        // The After Effects this service runs in, found by the Dynamic Link check's walk up the parent chain (null: unknown).
        aePid: ownAePid(),
        // The sibling services (root and ports/* only). A fleet instance has none: it is nobody's peer.
        peers: function () {
          if (common.instanceIdFrom(process.env)) return [];
          return common.listServiceFolders(paths.stateDir, { basePort: basePort, selfDir: paths.runtimeDir, onlyIfPorts: true });
        },
        log: log,
        cep: cepAdapter,
        watchPopups: true,
        serviceInfo: function () {
          return {
            panelVersion: PANEL_VERSION,
            aeVersion: aeVersion,
            extLoadFailures: extLoadFailures,
            instance: currentInstance(),
            hostPath: hostPathCache,
            port: boundPort,
            serving: serving,
            evalQueueDepth: queue.length,
            inFlight: inFlight
              ? { id: inFlight.id, label: inFlight.label, runningMs: Date.now() - inFlight.startedAt }
              : null,
            logPath: paths.logPath,
            rotatedLogPath: paths.rotatedLogPath,
            tokenPath: paths.tokenPath
          };
        }
      });
      log("ok", "Loaded MCP bundle (" + path.basename(bundlePath) + ")");
      return panelMcp;
    } catch (err) {
      if (!panelMcpErrorLogged) {
        panelMcpErrorLogged = true;
        log(
          "err",
          "Failed to load MCP bundle at " + bundlePath + ": " + (err && err.message ? err.message : String(err))
        );
      }
      return null;
    }
  }

  // ---------- Security validation ----------
  // The token file is shared by every service of this state dir: when another one regenerates it, take the
  // new value (only looked at when a request fails the check, and only when the file changed).
  var tokenFileStamp = "";
  function adoptTokenFromFile() {
    try {
      var st = fs.statSync(paths.tokenPath);
      var stamp = st.mtimeMs + ":" + st.size;
      if (stamp === tokenFileStamp) return;
      tokenFileStamp = stamp;
      var fresh = common.readTokenFile(paths.tokenPath);
      if (common.isValidToken(fresh) && fresh !== sessionToken) sessionToken = fresh;
    } catch (e) {}
  }
  function verifyBearerToken(authHeader) {
    if (typeof authHeader !== "string") return false;
    var prefix = "Bearer ";
    if (authHeader.slice(0, prefix.length) !== prefix) return false;
    var candidate = authHeader.slice(prefix.length).trim();
    if (tokenMatches(candidate)) return true;
    if (!nextFreeOn) return false;
    // Another service may have regenerated the shared token file: take it up and compare once more.
    adoptTokenFromFile();
    return tokenMatches(candidate);
  }

  // The proof a service gives for a /health challenge: HMAC-SHA256, under its token, of the challenge and the port the
  // challenge arrived on, so a port holder shows it holds the token without anyone sending it. The port is part of it
  // so a proof cannot be relayed: a program on another port that forwards the challenge to a real service gets a proof
  // for that service's port, and the prober checks against the port it dialled. Null when no token is loaded.
  function isHealthChallenge(v) {
    return typeof v === "string" && /^[0-9a-f]{32,128}$/.test(v);
  }

  function healthProof(challenge, port) {
    if (!sessionToken || typeof port !== "number" || !(port > 0)) return null;
    return crypto.createHmac("sha256", sessionToken).update("chroma-ae-mcp health proof v2:" + port + ":" + challenge).digest("hex");
  }

  function proofMatches(challenge, port, proof) {
    var want = healthProof(challenge, port);
    if (!want || typeof proof !== "string" || proof.length !== want.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(proof, "utf8"), Buffer.from(want, "utf8"));
    } catch (e) {
      return false;
    }
  }

  function tokenMatches(candidate) {
    if (!sessionToken || candidate.length !== sessionToken.length) return false;
    try {
      return crypto.timingSafeEqual(
        Buffer.from(candidate, "utf8"),
        Buffer.from(sessionToken, "utf8")
      );
    } catch (e) {
      return false;
    }
  }

  // The render gate of ae_render_queue_render, read from the MCP bundle once it is loaded:
  // { info: { job_id, state, ... }, message } while the gate is shut, else null. Never throws.
  function currentRenderLock() {
    try {
      if (panelMcp && typeof panelMcp.renderLock === "function") return panelMcp.renderLock() || null;
    } catch (e) {}
    return null;
  }

  // The background aerender jobs of this server (ae_aerender_start, render batches): [{ job_id, launched_by, phase }],
  // empty when none run or the bundle is older than the field. They take no render gate (After Effects stays free),
  // so /health lists them for a fleet, which must not restart or stop this After Effects under them. Never throws.
  function currentBackgroundRenders() {
    try {
      if (panelMcp && typeof panelMcp.backgroundRenders === "function") {
        var jobs = panelMcp.backgroundRenders();
        if (Array.isArray(jobs)) return jobs;
      }
    } catch (e) {}
    return [];
  }

  function sendJson(res, statusCode, payload) {
    if (res.writableEnded) return;
    var body = JSON.stringify(payload);
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(body);
  }

  function readRequestBody(req, res, onBody) {
    var chunks = [];
    var totalBytes = 0;
    var maxBodyBytes = 10 * 1024 * 1024; // 10 MB safety limit
    var aborted = false;

    req.on("data", function (chunk) {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        aborted = true;
        sendJson(res, 413, {
          ok: false,
          error: { kind: "invalid_request", message: "Request body too large" }
        });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", function () {
      if (aborted) return;
      var rawBody = Buffer.concat(chunks).toString("utf8");
      onBody(rawBody);
    });

    req.on("error", function (err) {
      log("err", "Request stream error: " + err.message);
    });
  }

  // ---------- HTTP Server & Port Retry ----------
  var boundPort = common.resolvePort(paths.configPath);
  var basePort = boundPort;
  // Next-free-port state: which of the candidates (basePort + n) is being tried, how many unsettled
  // answers it gave, what held the configured port, whether every candidate was taken.
  var candidateIdx = 0;
  var unsettledTries = 0;
  var baseHolder = null;
  var allTakenLogged = false;
  var allTaken = false;
  var UNSETTLED_TRIES = 3;
  // "own" verdicts (this After Effects' previous listener still closing): after OWN_RETRIES_BEFORE_NOTE the
  // buffered log is written and one line says why nothing binds.
  var ownRetries = 0;
  var OWN_RETRIES_BEFORE_NOTE = 3;
  var server = null;
  var isListening = false;
  var isBinding = false;
  var isShuttingDown = false;
  var retryTimer = null;
  var lastBindErrorKey = "";

  function handleRequest(req, res) {
    var headers = req.headers || {};

    // One request per connection. On macOS this page's event loop stops while After Effects runs a long
    // ExtendScript (measured on AE 26.2.1: an 8 s eval held /health for 8.2 s, a 22 s render for 21.7 s).
    // When it resumes, Node's 5 s keep-alive timer has fired and closes the idle socket a client (Node 19+
    // keeps sockets alive by default) has just reused, so that request dies with ECONNRESET. A closed
    // connection after each reply makes every request open its own socket.
    try {
      res.setHeader("Connection", "close");
    } catch (eConn) {}

    // 1. Reject any request carrying an Origin header (browser).
    if (headers.origin !== undefined) {
      log("warn", "Rejected request with Origin header: " + String(headers.origin));
      sendJson(res, 403, {
        ok: false,
        error: { kind: "forbidden", message: "Requests carrying an Origin header are rejected" }
      });
      return;
    }

    // 2. Reject any request whose Host is not 127.0.0.1:<port>.
    var expectedHost = "127.0.0.1:" + boundPort;
    if (headers.host !== expectedHost) {
      log("warn", "Rejected request with invalid Host header: " + String(headers.host));
      sendJson(res, 403, {
        ok: false,
        error: { kind: "forbidden", message: "Host header must be " + expectedHost }
      });
      return;
    }

    // 3. Every request requires Authorization: Bearer <token>.
    if (!verifyBearerToken(headers.authorization)) {
      // Another service asking who holds this port sends a challenge and no token: the 401 carries proof that this
      // service holds the token (an HMAC of the challenge), and it sends its token only after checking that proof.
      var challenge = headers["x-chroma-health-challenge"];
      if (req.method === "GET" && (req.url || "").split("?")[0] === "/health" && isHealthChallenge(challenge)) {
        // A service that shares the token file takes up a token another service regenerated, as for a bearer.
        if (nextFreeOn) adoptTokenFromFile();
        // The port this request arrived on, never one the caller names (Host is the caller's to set).
        var proof = healthProof(challenge, req.socket ? req.socket.localPort : null);
        sendJson(res, 401, {
          ok: false,
          startedBy: "service",
          error: { kind: "auth", message: "Missing or invalid Bearer token" },
          proof: proof
        });
        return;
      }
      log("warn", "Rejected unauthorized request to " + String(req.url));
      syncStoreTokenCopies(true);
      sendJson(res, 401, {
        ok: false,
        error: { kind: "auth", message: "Missing or invalid Bearer token" }
      });
      return;
    }

    var reqUrl = (req.url || "/").split("?")[0];

    if (req.method === "GET" && reqUrl === "/health") {
      sendJson(res, 200, {
        ok: true,
        startedBy: "service",
        serving: serving,
        stoppedAt: stoppedAt,
        busy: inFlight !== null,
        queueDepth: queue.length,
        aeVersion: aeVersion,
        extLoadFailures: extLoadFailures,
        panelVersion: PANEL_VERSION,
        // The folder this service was loaded from, through any link: qa/ci-live.mjs checks it is the
        // checkout under test (CEP loads any folder in extensions/ with this id, a backup copy too).
        extensionDir: extensionDirReal(),
        instance: currentInstance(),
        inFlight: inFlight
          ? { id: inFlight.id, label: inFlight.label, startedAt: inFlight.startedAt }
          : null,
        renderLock: (function () {
          var lock = currentRenderLock();
          return lock ? { job_id: lock.info.job_id, state: lock.info.state } : null;
        })(),
        backgroundRenders: currentBackgroundRenders(),
        // A fleet instance: whether popups are read and answered (it knows its own After Effects process).
        // false: it reads none, and a restart of that instance brings them back. null: not a fleet instance.
        popupsScoped: common.instanceIdFrom(process.env) ? ownAePid() !== null : null
      });
      return;
    }

    // The panel's Start/Stop button. Body: { serving: true | false }. Answers the state after the change.
    if (req.method === "POST" && reqUrl === "/admin/serving") {
      readRequestBody(req, res, function (rawBody) {
        var wanted = null;
        try {
          wanted = JSON.parse(rawBody);
        } catch (e) {
          wanted = null;
        }
        if (!wanted || typeof wanted !== "object" || typeof wanted.serving !== "boolean") {
          sendJson(res, 400, {
            ok: false,
            error: { kind: "invalid_request", message: "POST /admin/serving requires JSON {serving: true|false}" }
          });
          return;
        }
        setServing(wanted.serving);
        sendJson(res, 200, { ok: true, serving: serving, stoppedAt: stoppedAt });
      });
      return;
    }

    // The panel's "Clear render lock" button: the user's way out of a render gate that will not lift.
    if (req.method === "POST" && reqUrl === "/admin/clear-render-lock") {
      readRequestBody(req, res, function () {
        if (!panelMcp || typeof panelMcp.clearRenderLock !== "function") {
          sendJson(res, 503, { ok: false, error: { kind: "unavailable", message: "The MCP bundle is not loaded" } });
          return;
        }
        var cleared = null;
        try {
          cleared = panelMcp.clearRenderLock();
        } catch (e) {
          sendJson(res, 500, { ok: false, error: { kind: "internal", message: e && e.message ? e.message : String(e) } });
          return;
        }
        if (cleared) log("warn", "Render lock cleared by the user (job " + String(cleared.job_id) + ")");
        sendJson(res, 200, { ok: true, cleared: cleared ? { job_id: cleared.job_id, state: cleared.state } : null });
      });
      return;
    }

    if (req.method === "POST" && reqUrl === "/admin/regenerate-token") {
      readRequestBody(req, res, function () {
        try {
          var nextToken = common.generateToken();
          common.writeTokenFile(paths.tokenPath, paths.stateDir, nextToken, function (warnMsg) {
            log("warn", warnMsg);
          });
          sessionToken = nextToken;
          log("warn", "Token regenerated. Copy and paste the setup command again.");
          syncStoreTokenCopies(false);
          sendJson(res, 200, { ok: true });
        } catch (err) {
          log("err", "Failed to regenerate token: " + (err && err.message ? err.message : String(err)));
          sendJson(res, 500, {
            ok: false,
            error: {
              kind: "internal",
              message: "Failed to regenerate token: " + (err && err.message ? err.message : String(err))
            }
          });
        }
      });
      return;
    }

    // The panel's "Ask first" button: whether ae_plan asks the user before a task (off by default).
    // GET answers { ok, ask_first }; POST takes { ask_first: true | false } and answers the state after it.
    if ((req.method === "GET" || req.method === "POST") && reqUrl === "/admin/plan") {
      var mcpPlan = getPanelMcp();
      if (!mcpPlan || typeof mcpPlan.planSettings !== "function" || typeof mcpPlan.setAskFirst !== "function") {
        sendJson(res, 503, { ok: false, error: { kind: "unavailable", message: "The MCP bundle is not loaded" } });
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { ok: true, ask_first: mcpPlan.planSettings().ask_first });
        return;
      }
      readRequestBody(req, res, function (rawBody) {
        var wanted = null;
        try {
          wanted = JSON.parse(rawBody);
        } catch (e) {
          wanted = null;
        }
        if (!wanted || typeof wanted !== "object" || typeof wanted.ask_first !== "boolean") {
          sendJson(res, 400, { ok: false, error: { kind: "invalid_request", message: "POST /admin/plan requires JSON {ask_first: true|false}" } });
          return;
        }
        var after = mcpPlan.setAskFirst(wanted.ask_first);
        log("ok", "Ask first " + (after.ask_first ? "on" : "off") + ": the agent " + (after.ask_first ? "asks before a task" : "goes ahead with its assumptions"));
        sendJson(res, 200, { ok: true, ask_first: after.ask_first });
      });
      return;
    }

    // The settings menu's SAM section, SAM 3: state, and the person's download (Install or Add SAM 3, with the
    // licence accepted), Cancel and Remove SAM 3. GET answers the state; POST takes { action: "download" | "cancel" | "remove", accept_license }.
    // No MCP tool reaches these: ae_segment_setup refuses to install or remove SAM 3.
    if ((req.method === "GET" || req.method === "POST") && reqUrl === "/admin/sam3") {
      var mcpSam3 = getPanelMcp();
      if (!mcpSam3 || !mcpSam3.sam3) {
        sendJson(res, 503, { ok: false, error: { kind: "unavailable", message: "The MCP bundle is not loaded" } });
        return;
      }
      var answerSam3 = function (promise) {
        Promise.resolve(promise)
          .then(function (out) {
            sendJson(res, out && out.ok === false ? 409 : 200, out);
          })
          .catch(function (err) {
            sendJson(res, 500, { ok: false, error: { kind: "internal", message: err && err.message ? err.message : String(err) } });
          });
      };
      if (req.method === "GET") {
        answerSam3(mcpSam3.sam3.status());
        return;
      }
      readRequestBody(req, res, function (rawBody) {
        var wantedSam3 = null;
        try {
          wantedSam3 = JSON.parse(rawBody);
        } catch (e) {
          wantedSam3 = null;
        }
        var action = wantedSam3 && typeof wantedSam3 === "object" ? wantedSam3.action : null;
        if (action !== "download" && action !== "cancel" && action !== "remove") {
          sendJson(res, 400, { ok: false, error: { kind: "invalid_request", message: "POST /admin/sam3 requires JSON {action: \"download\"|\"cancel\"|\"remove\"}" } });
          return;
        }
        if (action === "download") answerSam3(mcpSam3.sam3.download({ accept_license: wantedSam3.accept_license }));
        else if (action === "cancel") answerSam3(mcpSam3.sam3.cancel());
        else answerSam3(mcpSam3.sam3.remove());
      });
      return;
    }

    // The settings menu's SAM section, SAM 2.1 and the runtime: state, what an install would download here, and the
    // person's Install, Cancel and Remove, and the folder it goes in ({ action: "folder", folder: path | null });
    // SAM 3 is /admin/sam3. GET answers the state; POST takes { action: "install" | "cancel" | "remove" }. The person's
    // own buttons: segment.allow_install governs only the agent's ae_segment_setup.
    if ((req.method === "GET" || req.method === "POST") && reqUrl === "/admin/sam2") {
      var mcpSam2 = getPanelMcp();
      if (!mcpSam2 || !mcpSam2.sam2) {
        sendJson(res, 503, { ok: false, error: { kind: "unavailable", message: "The MCP bundle is not loaded" } });
        return;
      }
      var answerSam2 = function (promise) {
        Promise.resolve(promise)
          .then(function (out) {
            sendJson(res, out && out.ok === false ? 409 : 200, out);
          })
          .catch(function (err) {
            sendJson(res, 500, { ok: false, error: { kind: "internal", message: err && err.message ? err.message : String(err) } });
          });
      };
      if (req.method === "GET") {
        answerSam2(mcpSam2.sam2.status());
        return;
      }
      readRequestBody(req, res, function (rawBody) {
        var wantedSam2 = null;
        try {
          wantedSam2 = JSON.parse(rawBody);
        } catch (e) {
          wantedSam2 = null;
        }
        var sam2Action = wantedSam2 && typeof wantedSam2 === "object" ? wantedSam2.action : null;
        if (sam2Action !== "install" && sam2Action !== "cancel" && sam2Action !== "remove" && sam2Action !== "folder") {
          sendJson(res, 400, { ok: false, error: { kind: "invalid_request", message: "POST /admin/sam2 requires JSON {action: \"install\"|\"cancel\"|\"remove\"|\"folder\"}" } });
          return;
        }
        if (sam2Action === "install") answerSam2(mcpSam2.sam2.install());
        else if (sam2Action === "folder") answerSam2(mcpSam2.sam2.setFolder({ folder: wantedSam2.folder }));
        else if (sam2Action === "cancel") answerSam2(mcpSam2.sam2.cancel());
        else answerSam2(mcpSam2.sam2.remove());
      });
      return;
    }

    // The settings menu's AI models folder line, shared by SAM and CorridorKey: state, and the person's Change (nothing
    // installed), Move (everything installed goes to another folder), Use the default, and Cancel of a running move.
    // GET answers the state; POST takes { action: "change" | "move", folder } | { action: "default" } | { action: "cancel" }.
    // No MCP tool reaches this: agents may only report the folder.
    if ((req.method === "GET" || req.method === "POST") && reqUrl === "/admin/segfolder") {
      var mcpFolder = getPanelMcp();
      if (!mcpFolder || !mcpFolder.segFolder) {
        sendJson(res, 503, { ok: false, error: { kind: "unavailable", message: "The MCP bundle is not loaded" } });
        return;
      }
      var answerFolder = function (promise) {
        Promise.resolve(promise)
          .then(function (out) {
            sendJson(res, out && out.ok === false ? 409 : 200, out);
          })
          .catch(function (err) {
            sendJson(res, 500, { ok: false, error: { kind: "internal", message: err && err.message ? err.message : String(err) } });
          });
      };
      if (req.method === "GET") {
        try {
          answerFolder(mcpFolder.segFolder.status());
        } catch (e) {
          answerFolder(Promise.reject(e));
        }
        return;
      }
      readRequestBody(req, res, function (rawBody) {
        var wantedFolder = null;
        try {
          wantedFolder = JSON.parse(rawBody);
        } catch (e) {
          wantedFolder = null;
        }
        var folderAction = wantedFolder && typeof wantedFolder === "object" ? wantedFolder.action : null;
        var needsFolder = folderAction === "change" || folderAction === "move";
        if (!needsFolder && folderAction !== "default" && folderAction !== "cancel") {
          sendJson(res, 400, { ok: false, error: { kind: "invalid_request", message: "POST /admin/segfolder requires JSON {action: \"change\"|\"move\", folder}, {action: \"default\"} or {action: \"cancel\"}" } });
          return;
        }
        if (needsFolder && (typeof wantedFolder.folder !== "string" || !wantedFolder.folder)) {
          sendJson(res, 400, { ok: false, error: { kind: "invalid_request", message: "POST /admin/segfolder with \"" + folderAction + "\" requires a folder path" } });
          return;
        }
        try {
          if (folderAction === "change") answerFolder(mcpFolder.segFolder.change({ folder: wantedFolder.folder }));
          else if (folderAction === "move") answerFolder(mcpFolder.segFolder.move({ folder: wantedFolder.folder }));
          else if (folderAction === "default") answerFolder(mcpFolder.segFolder.useDefault());
          else answerFolder(mcpFolder.segFolder.cancel());
        } catch (e) {
          answerFolder(Promise.reject(e));
        }
      });
      return;
    }

    // The settings menu's CorridorKey row: state, what Install would download here, the licences, and the person's
    // Install (with the licences accepted), Cancel and Remove. GET answers the state; POST takes
    // { action: "install", accept_license } | { action: "cancel" } | { action: "remove" }. The licence is accepted here
    // only, by the person's tick: no MCP tool reaches this route.
    if ((req.method === "GET" || req.method === "POST") && reqUrl === "/admin/corridorkey") {
      var mcpCk = getPanelMcp();
      if (!mcpCk || !mcpCk.ck) {
        sendJson(res, 503, { ok: false, error: { kind: "unavailable", message: "The MCP bundle is not loaded" } });
        return;
      }
      var answerCk = function (promise) {
        Promise.resolve(promise)
          .then(function (out) {
            sendJson(res, out && out.ok === false ? 409 : 200, out);
          })
          .catch(function (err) {
            sendJson(res, 500, { ok: false, error: { kind: "internal", message: err && err.message ? err.message : String(err) } });
          });
      };
      if (req.method === "GET") {
        try {
          answerCk(mcpCk.ck.status());
        } catch (e) {
          answerCk(Promise.reject(e));
        }
        return;
      }
      readRequestBody(req, res, function (rawBody) {
        var wantedCk = null;
        try {
          wantedCk = JSON.parse(rawBody);
        } catch (e) {
          wantedCk = null;
        }
        var ckAction = wantedCk && typeof wantedCk === "object" ? wantedCk.action : null;
        if (ckAction !== "install" && ckAction !== "cancel" && ckAction !== "remove") {
          sendJson(res, 400, { ok: false, error: { kind: "invalid_request", message: "POST /admin/corridorkey requires JSON {action: \"install\"|\"cancel\"|\"remove\"}" } });
          return;
        }
        try {
          if (ckAction === "install") answerCk(mcpCk.ck.install({ accept_license: wantedCk.accept_license === true }));
          else if (ckAction === "cancel") answerCk(mcpCk.ck.cancel());
          else answerCk(mcpCk.ck.remove());
        } catch (e) {
          answerCk(Promise.reject(e));
        }
      });
      return;
    }

    // Save diagnostics button: the same file as the ae_diagnostics tool.
    if (req.method === "POST" && reqUrl === "/admin/diagnostics") {
      readRequestBody(req, res, function () {
        var mcpDiag = getPanelMcp();
        if (!mcpDiag || typeof mcpDiag.saveDiagnostics !== "function") {
          sendJson(res, 503, { ok: false, error: { kind: "unavailable", message: "The MCP bundle is not loaded" } });
          return;
        }
        Promise.resolve(mcpDiag.saveDiagnostics())
          .then(function (out) {
            log("ok", "Diagnostics saved to " + out.path);
            sendJson(res, 200, { ok: true, path: out.path, summary: out.summary });
          })
          .catch(function (err) {
            sendJson(res, 500, { ok: false, error: { kind: "internal", message: err && err.message ? err.message : String(err) } });
          });
      });
      return;
    }

    // Questions from ae_ask_user: the panel polls GET /ask and posts the answer.
    if (req.method === "GET" && reqUrl === "/ask") {
      var mcpAsks = getPanelMcp();
      sendJson(res, 200, {
        ok: true,
        questions: mcpAsks && mcpAsks.asks ? mcpAsks.asks.open() : []
      });
      return;
    }

    if (req.method === "POST" && reqUrl === "/ask/answer") {
      readRequestBody(req, res, function (rawBody) {
        var reply;
        try {
          reply = JSON.parse(rawBody);
        } catch (e) {
          sendJson(res, 400, {
            ok: false,
            error: { kind: "invalid_request", message: "Invalid JSON body: " + e.message }
          });
          return;
        }
        var mcpAnswer = getPanelMcp();
        if (!mcpAnswer || !mcpAnswer.asks || !reply || typeof reply !== "object") {
          sendJson(res, 503, {
            ok: false,
            error: { kind: "unavailable", message: "MCP bundle (mcp-bundle.cjs) is not loaded" }
          });
          return;
        }
        var outcome = mcpAnswer.asks.answer(String(reply.id || ""), reply);
        if (outcome.ok) {
          log("ok", (reply.dismissed ? "Question dismissed " : "Question answered ") + String(reply.id));
          sendJson(res, 200, { ok: true });
        } else {
          sendJson(res, 409, {
            ok: false,
            error: { kind: "invalid_request", message: outcome.error }
          });
        }
      });
      return;
    }

    if ((req.method === "POST" || req.method === "GET") && reqUrl === "/mcp") {
      readRequestBody(req, res, function (rawBody) {
        var mcp = getPanelMcp();
        if (!mcp || typeof mcp.handleHttp !== "function") {
          sendJson(res, 503, {
            ok: false,
            error: {
              kind: "unavailable",
              message: "MCP bundle (mcp-bundle.cjs) is not loaded"
            }
          });
          return;
        }
        try {
          Promise.resolve(mcp.handleHttp(req, res, rawBody)).catch(function (err) {
            log("err", "MCP handler error: " + (err && err.message ? err.message : String(err)));
            if (!res.writableEnded) {
              sendJson(res, 500, {
                ok: false,
                error: { kind: "internal", message: "Internal MCP handler error" }
              });
            }
          });
        } catch (syncErr) {
          log("err", "MCP handler throw: " + (syncErr && syncErr.message ? syncErr.message : String(syncErr)));
          if (!res.writableEnded) {
            sendJson(res, 500, {
              ok: false,
              error: { kind: "internal", message: "Internal MCP handler error" }
            });
          }
        }
      });
      return;
    }

    if (req.method === "POST" && reqUrl === "/eval") {
      readRequestBody(req, res, function (rawBody) {
        var parsedBody;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch (e) {
          sendJson(res, 400, {
            ok: false,
            error: { kind: "invalid_request", message: "Invalid JSON body: " + e.message }
          });
          return;
        }

        if (!parsedBody || typeof parsedBody !== "object" || typeof parsedBody.script !== "string") {
          sendJson(res, 400, {
            ok: false,
            error: {
              kind: "invalid_request",
              message: "POST /eval requires JSON {id:string, script:string, label:string}"
            }
          });
          return;
        }

        reqCounter += 1;
        var id = typeof parsedBody.id === "string" && parsedBody.id.length > 0
          ? parsedBody.id
          : "req_" + reqCounter;
        var label = typeof parsedBody.label === "string" && parsedBody.label.length > 0
          ? parsedBody.label
          : "eval";
        var raw = parsedBody.raw === true;

        // While After Effects renders for ae_render_queue_render it cannot answer: an eval sent now
        // would only sit in the queue behind the render. Refuse it at once; nothing is sent.
        var renderLock = currentRenderLock();
        if (renderLock) {
          sendJson(res, 200, {
            id: id,
            ok: false,
            error: { kind: "queued", message: renderLock.message }
          });
          return;
        }

        enqueueEval(id, parsedBody.script, label, function (statusCode, payload) {
          sendJson(res, statusCode, payload);
        }, raw);
      });
      return;
    }

    sendJson(res, 404, {
      ok: false,
      error: { kind: "not_found", message: "Route not found" }
    });
  }

  // GET /health on a port with the shared token: cb(status, body, failed). failed: no answer (error or timeout).
  var healthReqs = [];
  // GET /health of whoever holds a port. The token goes only to a holder that first proved it holds it: the first
  // request carries a fresh challenge and no token; a Chroma service answers 401 with an HMAC of it under its token
  // (healthProof), and only then is /health asked again with the token. Anything else (another program, an older
  // panel, a service with another token) gets no token and its first answer is what cb sees.
  function probeHealth(port, cb) {
    var challenge = crypto.randomBytes(16).toString("hex");
    healthRequest(port, { "X-Chroma-Health-Challenge": challenge }, function (status, body, failed) {
      if (failed || isShuttingDown) return cb(status, body, failed);
      var proven = status === 401 && body && typeof body === "object" && proofMatches(challenge, port, body.proof);
      if (!proven) return cb(status, body, false);
      healthRequest(port, { Authorization: "Bearer " + sessionToken }, cb);
    });
  }

  function healthRequest(port, extraHeaders, cb) {
    var finished = false;
    var req = null;
    function finish(status, body, failed) {
      if (finished) return;
      finished = true;
      var at = healthReqs.indexOf(req);
      if (at >= 0) healthReqs.splice(at, 1);
      cb(status, body, failed);
    }
    try {
      req = http.request(
        { hostname: "127.0.0.1", port: port, path: "/health", method: "GET", headers: Object.assign({ Host: "127.0.0.1:" + port }, extraHeaders) },
        function (res) {
          var chunks = [];
          res.on("data", function (c) { chunks.push(c); });
          res.on("end", function () {
            var parsed = null;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) { parsed = null; }
            finish(res.statusCode || 0, parsed, false);
          });
          res.on("error", function () { finish(0, null, true); });
        }
      );
      healthReqs.push(req);
      req.setTimeout(1500, function () {
        finish(0, null, true);
        try { req.destroy(); } catch (e) {}
      });
      req.on("error", function () { finish(0, null, true); });
      req.end();
    } catch (e) {
      finish(0, null, true);
    }
  }

  // Who holds the port? Asked at most once per 5 minutes (the bind retry runs every 5 s for as long
  // as the other After Effects lives). GET /health (probeHealth: the token only after the holder proved it holds it):
  // a Chroma service names its After Effects; anything else is "another program". No answer keeps the plain
  // EADDRINUSE line.
  function probePortOwner() {
    if (conflictProbeRunning || isShuttingDown) return;
    var now = Date.now();
    if (lastConflictProbeAt && now - lastConflictProbeAt < CONFLICT_PROBE_EVERY_MS) return;
    lastConflictProbeAt = now;
    conflictProbeRunning = true;
    var port = boundPort;
    probeHealth(port, function (status, body, failed) {
      conflictProbeRunning = false;
      if (isShuttingDown || isListening || failed) return;
      var mineLabel = currentInstance().ae_label || "(version unknown)";
      var inst = body && typeof body === "object" && body.instance && typeof body.instance === "object" ? body.instance : null;
      var chroma = !!(body && typeof body === "object" && (body.startedBy === "service" || (body.error && body.error.kind === "auth")));
      if (status === 200 && body && body.ok === true && chroma) {
        var theirs = inst
          ? "After Effects " + (inst.ae_label || "(version unknown)") + " (service pid " + inst.pid +
            (inst.started_at && clockOf(inst.started_at) ? ", since " + clockOf(inst.started_at) : "") + ")"
          : "another After Effects (" + (body.aeVersion ? "AE " + body.aeVersion : "an older Chroma AE MCP panel") + ")";
        log("warn", "Port " + port + " is held by " + theirs + "; this After Effects " + mineLabel + " is not serving MCP");
      } else if (status === 401 && chroma) {
        log("warn", "Port " + port + " is held by another Chroma AE MCP service that does not hold this token (or is an older version); this After Effects " + mineLabel + " is not serving MCP");
      } else if (status) {
        log("warn", "Port " + port + " is used by another program (HTTP " + status + "), not by Chroma AE MCP");
      }
    });
  }

  // ---------- Next free port (on by default) ----------
  function candidateCount() {
    return Math.max(1, Math.min(common.PORT_CANDIDATES, 65536 - basePort));
  }

  // Who holds a taken port, from the /health answer: "own" (this service's own old listener, still closing:
  // retry the same port), "other" (another After Effects or another program: try the next), or "unsettled".
  function judgeHolder(port, status, body, failed) {
    var mine = ownAePid();
    if (failed) {
      // No answer (on macOS the holder's event loop stops during a long script): the owner file may still name us.
      var o = common.readOwnerFile(common.portFolder(paths.stateDir, basePort, port));
      if (o && mine !== null && o.ae_pid === mine) return "own";
      return "unsettled";
    }
    var chroma = !!(body && typeof body === "object" && (body.startedBy === "service" || (body.error && body.error.kind === "auth")));
    if (!chroma) return "other";
    var inst = status === 200 && body.instance && typeof body.instance === "object" ? body.instance : null;
    if (!inst) return "unsettled";
    if (typeof inst.ae_pid === "number" && mine !== null) return inst.ae_pid === mine ? "own" : "other";
    if (typeof inst.pid === "number") {
      if (inst.pid === process.pid) return "own";
      // No After Effects pid to compare (an older panel, or ours unknown): a holder whose process is gone is only a closing listener.
      if (typeof inst.ae_pid !== "number" && !common.pidIsAlive(inst.pid)) return "own";
    }
    return "unsettled";
  }

  function holderName(status, body) {
    var chroma = !!(body && typeof body === "object" && (body.startedBy === "service" || (body.error && body.error.kind === "auth")));
    if (!chroma) return "another program";
    var inst = body.instance && typeof body.instance === "object" ? body.instance : null;
    if (inst && inst.ae_label) return "After Effects " + inst.ae_label;
    return "another After Effects";
  }

  function moveToNextCandidate() {
    unsettledTries = 0;
    candidateIdx++;
    if (candidateIdx >= candidateCount()) {
      candidateIdx = 0;
      allTaken = true;
      boundPort = basePort;
      if (!allTakenLogged) {
        allTakenLogged = true;
        log("warn", "Ports " + basePort + " to " + (basePort + candidateCount() - 1) + " are all in use; retrying " + basePort + " every 5s without logging again");
        flushBufferedLog();
      }
      scheduleBindRetry();
      return;
    }
    boundPort = basePort + candidateIdx;
    tryListen();
  }

  // With the option on, a service may walk past the base port only when its own After Effects was
  // positively identified (common.mayLeaveBasePort). Waits for the Dynamic Link check if it is still
  // running. Past the base port already, it was allowed. A service that may not leave logs why, once.
  var stayLogged = false;
  function decideLeaveBase(cb) {
    if (candidateIdx > 0 || allTaken) {
      cb(true);
      return;
    }
    function decide(res) {
      var may = common.mayLeaveBasePort(res);
      if (!may && !stayLogged) {
        stayLogged = true;
        flushBufferedLog();
        log("warn", "Port " + basePort + " is in use, and this service could not tell which After Effects it belongs to, so it stays on port " + basePort + " and keeps retrying it every 5s");
      }
      cb(may);
    }
    if (!dlCheck) decide(null);
    else if (dlCheck.result) decide(dlCheck.result);
    else dlCheck.waiters.push(decide);
  }

  // EADDRINUSE with the option on: decide from who holds the port.
  function handlePortTaken(port) {
    if (allTaken) {
      scheduleBindRetry();
      return;
    }
    probeHealth(port, function (status, body, failed) {
      if (isShuttingDown || isListening) return;
      var verdict = judgeHolder(port, status, body, failed);
      if (port === basePort && baseHolder === null) {
        baseHolder = failed ? "another program" : holderName(status, body);
      }
      if (verdict === "own") {
        unsettledTries = 0;
        ownRetries++;
        if (ownRetries === OWN_RETRIES_BEFORE_NOTE) {
          log("warn", "Port " + port + " is still held by this After Effects' previous service; retrying every 5s without logging again");
          flushBufferedLog();
        }
        scheduleBindRetry();
      } else if (verdict === "other") {
        moveToNextCandidate();
      } else {
        unsettledTries++;
        if (unsettledTries >= UNSETTLED_TRIES) moveToNextCandidate();
        else scheduleBindRetry();
      }
    });
  }

  // A service on another port keeps its own files in <stateDir>/ports/<port>/.
  function adoptPortFolder(port) {
    var dir = common.portFolder(paths.stateDir, basePort, port);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 448 });
      try { fs.chmodSync(dir, 448); } catch (e) {}
    } catch (e) {
      log("warn", "Could not create " + dir + ": " + (e && e.message ? e.message : String(e)));
    }
    paths = Object.assign({}, paths, {
      runtimeDir: dir,
      ownerPath: path.join(dir, "owner.json"),
      logPath: path.join(dir, "service.log"),
      rotatedLogPath: path.join(dir, "service.log.1")
    });
  }

  function scheduleBindRetry() {
    if (isShuttingDown || isListening || isBinding) return;
    if (retryTimer !== null) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      tryListen();
    }, RETRY_BIND_MS);
  }

  function tryListen() {
    if (isShuttingDown || isListening || isBinding) return;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }

    isBinding = true;
    var candidate = http.createServer(handleRequest);
    server = candidate;

    candidate.on("error", function (err) {
      if (server === candidate) {
        server = null;
      }
      isBinding = false;
      isListening = false;
      try {
        candidate.close();
      } catch (e) {}

      if (nextFreeOn && err && err.code === "EADDRINUSE") {
        decideLeaveBase(function (mayWalk) {
          if (isShuttingDown || isListening) return;
          if (mayWalk) {
            handlePortTaken(boundPort);
          } else {
            plainPortTaken(err);
          }
        });
        return;
      }
      // With the option on, a port past the base one that cannot be bound for another reason (EACCES: a reserved
      // range) is skipped like a taken one, so the service does not wait on it for ever.
      if (nextFreeOn && !allTaken && boundPort !== basePort) {
        log("warn", "Port 127.0.0.1:" + boundPort + " cannot be used (" + String((err && (err.code || err.message)) || "error") + "); trying the next");
        moveToNextCandidate();
        return;
      }
      plainPortTaken(err);
    });

    // The plain path (option off, or a service that may not leave the base port): one warning,
    // the base port retried every 5 s, and a look at who holds it.
    function plainPortTaken(err) {
      // This service stays on this port and retries it, so the lines waiting for the port to settle are written now:
      // nothing later would (a bind error other than EADDRINUSE with the option on never reaches a bind or a walk).
      flushBufferedLog();
      // Log a failure once, not on every 5 s retry (a second AE can hold the port for hours).
      var errKey = String((err && (err.code || err.message)) || "error");
      if (errKey !== lastBindErrorKey) {
        lastBindErrorKey = errKey;
        if (err && err.code === "EADDRINUSE") {
          log(
            "warn",
            "Port 127.0.0.1:" + boundPort + " is already in use (EADDRINUSE); retrying every 5s without logging again"
          );
        } else {
          log(
            "err",
            "HTTP server error on 127.0.0.1:" +
              boundPort +
              " — " +
              (err && err.message ? err.message : String(err)) +
              "; retrying every 5s without logging again"
          );
        }
      }
      // Asks who holds the port (at most once per 5 minutes, whatever the retry rate).
      if (err && err.code === "EADDRINUSE") probePortOwner();
      // Binding retries only create a new listener. They never touch evalScript.
      scheduleBindRetry();
    }

    candidate.listen(boundPort, "127.0.0.1", function () {
      if (server !== candidate) {
        try {
          candidate.close();
        } catch (e) {}
        return;
      }
      isBinding = false;
      isListening = true;
      lastBindErrorKey = "";
      lastConflictProbeAt = 0;
      var addr = candidate.address();
      if (addr && typeof addr.port === "number") {
        boundPort = addr.port;
      }
      if (nextFreeOn) {
        if (boundPort !== basePort) {
          adoptPortFolder(boundPort);
          flushBufferedLog();
          log("warn", "Port " + basePort + " is in use by " + (baseHolder || "another program") + "; using " + boundPort);
        } else {
          flushBufferedLog();
        }
      }
      log("ok", "Listening on http://127.0.0.1:" + boundPort);
      writeOwnerFile();
      // A second After Effects on this computer: Claude Code's direct entry can reach only the main port, so it
      // is moved to the relay now. After the bind, in the background; never in a fleet instance or with the option off.
      if (!common.instanceIdFrom(process.env)) upgradeClaudeCodeEntryOnce(Boolean(nextFreeOn && boundPort !== basePort));
      // Load the MCP bundle only once this instance owns the port. Creating it starts the asset
      // watcher, which polls evalScript every 5 s while asset_watch is on in the shared
      // settings.json; an instance that never got the port must not poll or import.
      if (!isShuttingDown) getPanelMcp();
    });
  }

  // ---------- Claude Code's entry, once a second After Effects is open ----------
  // tools/register.cjs does the work (one `claude mcp remove` and one `claude mcp add`, each with its own
  // timeout, the old entry put back when the add fails). Once per service, and silent when there is nothing to do.
  var claudeCodeUpgradeStarted = false;
  function upgradeClaudeCodeEntryOnce(secondAe) {
    if (claudeCodeUpgradeStarted) return;
    claudeCodeUpgradeStarted = true;
    setTimeout(function () {
      if (isShuttingDown) return;
      var reg = null;
      try {
        reg = require(path.join(common.resolveExtensionDir(host), "tools", "register.cjs"));
      } catch (e) {
        return;
      }
      if (!reg) return;
      // First put back an entry that a cut-off switch left missing (any start), then switch when this is a second After Effects.
      var repaired = typeof reg.repairClaudeCodeEntry === "function" ? reg.repairClaudeCodeEntry() : Promise.resolve(null);
      repaired.then(function (rr) {
        if (rr && rr.message) log("warn", rr.message);
        if (!secondAe || typeof reg.upgradeClaudeCodeEntry !== "function") return null;
        return reg.upgradeClaudeCodeEntry({ basePort: basePort });
      }).then(
        function (r) {
          if (!r || !r.message) return;
          log(r.status === "upgraded" ? "ok" : "warn", r.message);
        },
        function (e) {
          log("warn", "Claude Code's chroma-ae entry was not checked: " + (e && e.message ? e.message : String(e)));
        }
      );
    }, 0);
  }

  // ---------- Load host/core.jsx into ExtendScript ----------
  function ensureCoreJsxLoaded() {
    return new Promise(function (resolve, reject) {
      if (!host) {
        resolve();
        return;
      }
      var extDir = common.resolveExtensionDir(host);
      var coreJsxPath = path.join(extDir, "host", "core.jsx");
      if (!fs.existsSync(coreJsxPath)) {
        reject(new Error("host/core.jsx not found at " + coreJsxPath));
        return;
      }
      // host/ext/*.jsx add tool groups. Each attaches its functions to
      // $.global.__chromaAe, so loading from inside this function is safe.
      var extDirJsx = path.join(extDir, "host", "ext");
      var extFiles = fs.existsSync(extDirJsx)
        ? fs.readdirSync(extDirJsx).filter(function (n) { return /\.jsx$/i.test(n); }).sort()
        : [];
      // Each ext file loads in its own try/catch inside the boot script, so one file that
      // fails to parse does not stop the files after it (see common.buildBootScript).
      // ExtendScript keeps __chromaAe across a reload of this page; the stamp makes the boot
      // load core.jsx again when the file on disk is not the copy that was loaded.
      var bootScript = common.buildBootScript(coreJsxPath, extDirJsx, extFiles, common.coreJsxStamp(coreJsxPath));

      host.evalScript(bootScript, function (raw) {
        var str = String(raw || "");
        var parsed = common.parseBootResult(str);
        if (parsed) {
          if (parsed.aeVersion) {
            aeVersion = parsed.aeVersion;
          }
          extLoadFailures = parsed.failures;
          for (var i = 0; i < parsed.failures.length; i++) {
            var f = parsed.failures[i];
            log("err", "host/ext/" + f.file + " failed to load" + (f.line ? " at line " + f.line : "") + ": " + f.message);
          }
          if (parsed.failures.length > 0) {
            log("err", parsed.failures.length + " of " + extFiles.length + " host/ext files failed to load; their tools are unavailable");
          }
          resolve();
        } else {
          reject(new Error("Failed to initialize __chromaAe from host/core.jsx (got: " + str + ")"));
        }
      });
    });
  }

  // ---------- Cleanup ----------
  function shutdown() {
    isShuttingDown = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (server) {
      try {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        server.close();
      } catch (e) {}
      server = null;
    }
    // Closing the port is not enough: the MCP bundle's asset watcher polls evalScript on its own timer.
    if (panelMcp !== null) {
      try {
        if (typeof panelMcp.stop === "function") panelMcp.stop();
        else if (panelMcp.assetWatcher && typeof panelMcp.assetWatcher.stop === "function") panelMcp.assetWatcher.stop();
      } catch (e) {}
    }
    for (var hr = 0; hr < healthReqs.length; hr++) {
      try { healthReqs[hr].destroy(); } catch (e) {}
    }
    healthReqs = [];
    removeOwnerFile();
    flushBufferedLog();
    isListening = false;
    isBinding = false;
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", shutdown);
    window.addEventListener("unload", shutdown);
  }

  // ---------- Boot ----------
  var booted = false;

  // Render-engine guard. aerender's headless AfterFX.com engine loads CEP extensions, so this
  // runs before anything else: no token file, no icacls, no port, no core.jsx / host/ext boot,
  // no MCP bundle. One cheap evalScript asks app.isRenderEngine. Fail open: anything but an
  // exact "render engine" answer (empty, error, timeout, no host) starts the service as before.
  // The probe is never aborted. A late "render engine" answer after the timeout still stops us.
  var guardSettled = false;
  var guardTimer = null;

  function stopForRenderEngine(reason) {
    log("warn", "Render engine detected (" + reason + "): Chroma AE MCP service not started");
    shutdown();
  }

  function settleGuard(probe, fromTimeout) {
    var verdict = common.decideServiceStart({ probe: probe, env: process.env });
    if (guardSettled) {
      // Late answer after the timeout already let the service start.
      if (!fromTimeout && !verdict.start) stopForRenderEngine(verdict.reason + ", answered late");
      return;
    }
    guardSettled = true;
    if (guardTimer !== null) {
      clearTimeout(guardTimer);
      guardTimer = null;
    }
    if (!verdict.start) {
      stopForRenderEngine(verdict.reason);
      return;
    }
    if (verdict.kind !== "interactive") log("ok", "Render-engine check: " + verdict.reason + "; starting");
    afterDynamicLinkCheck(startService);
  }

  // Dynamic Link guard (see common.js): the hidden After Effects that Premiere Pro or Media Encoder
  // starts to render linked comps must not serve MCP, or it can take the port before the After
  // Effects on screen. Runs alongside the render-engine probe, only inside CEP, and fails open.
  var dlCheck = null; // null: not run (forced start, no CEP). Else { result, waiters }.
  // A service with no result, or one with an error or no After Effects pid, stays on the base port (mayLeaveBasePort).

  function startDynamicLinkCheck() {
    dlCheck = { result: null, waiters: [] };
    try {
      // A fleet instance without its After Effects pid reads no popups for its whole life, so it asks again when the
      // lookup fails. A person's own After Effects starts as before: one try.
      var retry = common.instanceIdFrom(process.env) ? common.DL_RETRY : undefined;
      common.checkDynamicLinkLaunch(process.pid, function (res) {
        dlCheck.result = res || { dynamicLink: false, reason: "no answer" };
        var waiters = dlCheck.waiters.splice(0);
        for (var i = 0; i < waiters.length; i++) waiters[i](dlCheck.result);
      }, undefined, retry);
    } catch (e) {
      dlCheck.result = { dynamicLink: false, reason: "check failed", error: e && e.message ? e.message : String(e) };
    }
  }

  // The pid of the After Effects process above this service, from the Dynamic Link check's walk; null when unknown.
  function ownAePid() {
    var r = dlCheck && dlCheck.result;
    return r && typeof r.aePid === "number" && r.aePid > 0 ? r.aePid : null;
  }

  function afterDynamicLinkCheck(next) {
    if (!dlCheck) {
      next();
      return;
    }
    function decide(res) {
      if (isShuttingDown) return;
      if (res.dynamicLink) {
        log("warn", "Dynamic Link copy of After Effects (" + res.reason + "): Chroma AE MCP service not started");
        shutdown();
        return;
      }
      if (res.error) log("warn", "Dynamic Link check could not run (" + res.error + (res.attempts ? ", after " + res.attempts + " tries" : "") + "); starting");
      else if (res.attempts && typeof res.aePid === "number") log("ok", "Dynamic Link check found this After Effects (pid " + res.aePid + ") on try " + res.attempts);
      next();
    }
    if (dlCheck.result) decide(dlCheck.result);
    else dlCheck.waiters.push(decide);
  }

  function boot() {
    if (booted) return;
    booted = true;

    if (!host || common.isGuardOverridden(process.env)) {
      settleGuard(null, false);
      return;
    }
    if (typeof window !== "undefined" && window.__adobe_cep__ && typeof common.checkDynamicLinkLaunch === "function") {
      startDynamicLinkCheck();
    }
    guardTimer = setTimeout(function () {
      guardTimer = null;
      settleGuard(null, true);
    }, common.GUARD_TIMEOUT_MS);
    try {
      host.evalScript(common.GUARD_PROBE_SCRIPT, function (raw) {
        settleGuard(raw, false);
      });
    } catch (probeErr) {
      settleGuard(null, false);
    }
  }

  function startService() {
    if (isShuttingDown) return;
    if (host) {
      var env = host.getHostEnvironment();
      hostEnvCache = env && typeof env === "object" ? env : null;
      if (typeof host.getHostPath === "function") hostPathCache = host.getHostPath();
      if (env && env.appVersion) {
        aeVersion = String(env.appVersion);
      }
    }

    try {
      var tokenState = common.initPrivateStorage(paths, function (warnMsg) {
        log("warn", warnMsg);
      });
      sessionToken = tokenState.token;
      log(
        "ok",
        (tokenState && tokenState.reused ? "Token loaded from " : "Token written to ") + paths.tokenPath
      );
      syncStoreTokenCopies(false);
    } catch (storageErr) {
      log("err", "Failed to initialize private token storage: " + storageErr.message);
      // This service never binds, so nothing else would write the lines that wait for the port to settle.
      flushBufferedLog();
      return;
    }

    ensureCoreJsxLoaded()
      .then(function () {
        log("ok", "Loaded host/core.jsx (__chromaAe ready)");
        tryListen();
      })
      .catch(function (err) {
        log("err", err.message);
        tryListen();
      });
  }

  boot();

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      shutdown: shutdown
    };
  }
})();
