// panel/client/panel.js — Chroma AE MCP UI-only CEP panel.
// Polls GET /health on the background service, tails <stateDir>/service.log,
// shows session tiles, a reply-time chart and a Log built from the service's
// "tool ..." lines, and provides Copy setup command + Regenerate token controls.
// Never starts a server.

(function () {
  "use strict";

  var http = require("http");
  var https = require("https");
  var crypto = require("crypto");
  var os = require("os");
  var childProcess = require("child_process");
  var fs = require("fs");
  var path = require("path");

  var common = (typeof window !== "undefined" && window.ChromaAeCommon)
    ? window.ChromaAeCommon
    : require(path.join(__dirname, "common.js"));

  var POLL_INTERVAL_MS = 1000;
  var HTTP_TIMEOUT_MS = 3000;
  var MAX_LOG_LINES = common.MAX_LOG_LINES || 200;
  var INITIAL_TAIL_BYTES = 256 * 1024; // Read last 256 KB on initial tail load (enough for a session's tiles)
  var LOG_VIEW_KEY = "chroma-ae-mcp.logView";

  // ---------- DOM references & UI helpers ----------
  var $badge = typeof document !== "undefined" ? document.getElementById("status-badge") : null;
  var $statusText = typeof document !== "undefined" ? document.getElementById("status-text") : null;
  var $port = typeof document !== "undefined" ? document.getElementById("port-value") : null;
  var $ae = typeof document !== "undefined" ? document.getElementById("ae-version") : null;
  var $inflight = typeof document !== "undefined" ? document.getElementById("inflight-label") : null;
  var $queueDepth = typeof document !== "undefined" ? document.getElementById("queue-depth") : null;
  var $setupCommand = typeof document !== "undefined" ? document.getElementById("setup-command") : null;
  var $copySetupBtn = typeof document !== "undefined" ? document.getElementById("copy-setup-btn") : null;
  var $writeDesktopBtn = typeof document !== "undefined" ? document.getElementById("write-desktop-btn") : null;
  var $regenTokenBtn = typeof document !== "undefined" ? document.getElementById("regen-token-btn") : null;
  var $log = typeof document !== "undefined" ? document.getElementById("log") : null;
  var $serveBtn = typeof document !== "undefined" ? document.getElementById("serve-btn") : null;
  var $askFirstBtn = typeof document !== "undefined" ? document.getElementById("ask-first-btn") : null;
  var $serveLabel = typeof document !== "undefined" ? document.getElementById("serve-label") : null;

  var host = common.createHostAdapter();
  var paths = common.getPaths();
  // The configured port: what "Copy setup command", the register buttons and the config snippets use.
  var boundPort = common.resolvePort(paths.configPath);
  // The port and log of the service this panel talks to. The configured ones, unless another After
  // Effects holds the configured port and this one's service took another (see findOwnService).
  var servicePort = boundPort;
  var serviceLogPath = paths.logPath;
  var sessionToken = "";

  function setBadge(text, stateClass) {
    if (!$badge) return;
    if ($statusText) $statusText.textContent = text;
    $badge.className = "badge" + (stateClass ? " " + stateClass : "");
  }

  function appendLogRow(level, text) {
    if (!$log || typeof document === "undefined") return;
    var row = document.createElement("div");
    row.className = "log-entry" + (level ? " " + level : "");
    row.textContent = text;
    $log.appendChild(row);
    while ($log.childNodes.length > MAX_LOG_LINES) {
      $log.removeChild($log.firstChild);
    }
    if ($rawCount) $rawCount.textContent = String($log.childNodes.length);
  }

  function logUi(level, msg) {
    if (msg === undefined) {
      msg = level;
      level = "";
    }
    renderLogLine(common.formatLogLine(level, msg));
  }

  // ---------- Token file reading & setup command display ----------
  function updateSetupUi() {
    if ($setupCommand) {
      $setupCommand.textContent = common.buildSetupCommand(
        boundPort,
        common.maskToken(sessionToken)
      );
    }
  }

  function refreshTokenFromDisk() {
    var diskToken = common.readTokenFile(paths.tokenPath);
    if (common.isValidToken(diskToken) && diskToken !== sessionToken) {
      sessionToken = diskToken;
      updateSetupUi();
    }
    return sessionToken;
  }

  // ---------- Tail <stateDir>/service.log ----------
  var lastLogSize = -1;
  var logCarryover = "";

  function renderLogLine(rawLine) {
    var trimmed = String(rawLine || "").replace(/\r$/, "");
    if (!trimmed) return;
    if (stats && stats.ingest(trimmed)) statsDirty = true;
    var parsed = common.parseLogLine(trimmed);
    appendLogRow(parsed.level, parsed.text);
  }

  function pollServiceLog() {
    try {
      if (!fs.existsSync(serviceLogPath)) {
        return;
      }
      var st = fs.statSync(serviceLogPath);
      if (lastLogSize === -1) {
        // Initial read: load tail of existing service.log
        var startOffset = st.size > INITIAL_TAIL_BYTES ? st.size - INITIAL_TAIL_BYTES : 0;
        var readLen = st.size - startOffset;
        if (readLen > 0) {
          var fdInit = fs.openSync(serviceLogPath, "r");
          try {
            var bufInit = Buffer.alloc(readLen);
            var bytesReadInit = fs.readSync(fdInit, bufInit, 0, readLen, startOffset);
            var textInit = bufInit.slice(0, bytesReadInit).toString("utf8");
            var linesInit = textInit.split("\n");
            // If we started mid-file, drop the first potentially partial line
            if (startOffset > 0 && linesInit.length > 0) {
              linesInit.shift();
            }
            // Keep trailing incomplete line in carryover if file didn't end with newline
            logCarryover = linesInit.length > 0 ? linesInit.pop() : "";
            var startIdx = linesInit.length > MAX_LOG_LINES ? linesInit.length - MAX_LOG_LINES : 0;
            for (var i = startIdx; i < linesInit.length; i++) {
              renderLogLine(linesInit[i]);
            }
          } finally {
            try { fs.closeSync(fdInit); } catch (e) {}
          }
        }
        lastLogSize = st.size;
        return;
      }

      if (st.size < lastLogSize) {
        // Log file was rotated or truncated
        lastLogSize = 0;
        logCarryover = "";
      }

      if (st.size > lastLogSize) {
        var delta = st.size - lastLogSize;
        var fd = fs.openSync(serviceLogPath, "r");
        try {
          var buf = Buffer.alloc(delta);
          var bytesRead = fs.readSync(fd, buf, 0, delta, lastLogSize);
          lastLogSize += bytesRead;
          var chunkText = logCarryover + buf.slice(0, bytesRead).toString("utf8");
          var lines = chunkText.split("\n");
          logCarryover = lines.length > 0 ? lines.pop() : "";
          for (var j = 0; j < lines.length; j++) {
            renderLogLine(lines[j]);
            // The log is shared: lines written by another After Effects are not our calls.
            var seen = controlsLocked() ? null : common.parseToolLine(lines[j]);
            if (seen && seen.kind === "tool") projectRead.wanted = true;
          }
          maybeReadProject();
        } finally {
          try { fs.closeSync(fd); } catch (e) {}
        }
      }
    } catch (e) {}
  }

  // ---------- Session tiles, reply-time chart and Log ----------
  var stats = common.createSessionStats(MAX_LOG_LINES);
  var statsDirty = false;

  function el(id) {
    return typeof document !== "undefined" ? document.getElementById(id) : null;
  }

  var $statCalls = el("stat-calls");
  var $statErrors = el("stat-errors");
  var $tileErrors = el("tile-errors");
  var $statMedian = el("stat-median");
  var $statCheckpoints = el("stat-checkpoints");
  var $chart = el("chart");
  var $chartMax = el("chart-max");
  var $chartNote = el("chart-note");
  var $logEntries = el("log-entries");
  var $logCount = el("log-count");
  var $rawCount = el("raw-count");
  var $logToggle = el("log-toggle");
  var $logFull = el("log-full");
  var $logBody = el("log-body");
  var $top = el("top");

  // ---------- Settings menu (gear in the header) ----------
  var $settingsBtn = el("settings-btn");
  var $settingsMenu = el("settings-menu");
  var $settingsStatus = el("settings-status");
  var $settingsVersion = el("settings-version");

  function setSettingsStatus(text, isErr) {
    if (!$settingsStatus) return;
    $settingsStatus.textContent = text || "";
    $settingsStatus.classList.toggle("err", !!isErr);
  }

  function settingsItems() {
    var out = [];
    if (!$settingsMenu) return out;
    var all = $settingsMenu.querySelectorAll("[role=menuitem], [role=menuitemcheckbox]");
    for (var i = 0; i < all.length; i++) if (!all[i].disabled && !all[i].hidden) out.push(all[i]);
    return out;
  }

  function settingsOpen() {
    return !!($settingsMenu && !$settingsMenu.hidden);
  }

  function openSettings() {
    if (!$settingsMenu || !$settingsBtn) return;
    setSettingsStatus("");
    refreshCodeMode();
    samRefused = "";
    $settingsMenu.hidden = false;
    $settingsBtn.setAttribute("aria-expanded", "true");
    var items = settingsItems();
    if (items.length) items[0].focus();
    refreshSam();
  }

  function closeSettings(returnFocus) {
    if (!$settingsMenu || !$settingsBtn) return;
    $settingsMenu.hidden = true;
    $settingsBtn.setAttribute("aria-expanded", "false");
    hideInfo();
    if (returnFocus) $settingsBtn.focus();
  }

  function bindSettings() {
    if (typeof document === "undefined" || !$settingsBtn || !$settingsMenu) return;
    if ($settingsVersion && common && common.PANEL_VERSION) {
      $settingsVersion.textContent = "Chroma AE MCP v" + common.PANEL_VERSION;
    }
    $settingsBtn.addEventListener("click", function () {
      if (settingsOpen()) closeSettings(false);
      else openSettings();
    });
    document.addEventListener("mousedown", function (ev) {
      if (!settingsOpen()) return;
      var t = ev.target;
      if ($settingsMenu.contains(t) || $settingsBtn.contains(t)) return;
      closeSettings(false);
    });
    document.addEventListener("keydown", function (ev) {
      if (!settingsOpen()) return;
      if (ev.key === "Escape" || ev.key === "Esc") {
        ev.preventDefault();
        closeSettings(true);
        return;
      }
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
      var items = settingsItems();
      if (!items.length) return;
      ev.preventDefault();
      var idx = items.indexOf(document.activeElement);
      if (ev.key === "ArrowDown") idx = idx < 0 ? 0 : (idx + 1) % items.length;
      else idx = idx <= 0 ? items.length - 1 : idx - 1;
      items[idx].focus();
    });
  }

  // ---------- In-panel confirm dialog (the native window.confirm clips long text and ignores the theme) ----------
  var $confirm = el("confirm-dialog");
  var $confirmTitle = el("confirm-title");
  var $confirmBody = el("confirm-body");
  var $confirmYes = el("confirm-yes");
  var $confirmCancel = el("confirm-cancel");
  var confirmYesFn = null;
  var confirmBackTo = null;

  function confirmIsOpen() {
    return !!($confirm && !$confirm.hidden);
  }

  function closeConfirm(run) {
    if (!$confirm) return;
    var yes = confirmYesFn;
    var back = confirmBackTo;
    confirmYesFn = null;
    confirmBackTo = null;
    $confirm.hidden = true;
    if (back && typeof back.focus === "function") {
      try { back.focus(); } catch (e) {}
    }
    if (run && typeof yes === "function") yes();
  }

  // opts: { title, body, yes, focusBack }. Cancel, Escape and a click on the backdrop do nothing.
  function confirmInPanel(opts, onYes) {
    opts = opts || {};
    if (!$confirm || !$confirmYes || !$confirmCancel) {
      if (typeof window !== "undefined" && typeof window.confirm === "function" &&
          window.confirm(String(opts.body || opts.title || ""))) onYes();
      return;
    }
    confirmYesFn = onYes;
    confirmBackTo = opts.focusBack || document.activeElement;
    if ($confirmTitle) $confirmTitle.textContent = opts.title || "";
    if ($confirmBody) $confirmBody.textContent = opts.body || "";
    $confirmYes.textContent = opts.yes || "OK";
    $confirm.hidden = false;
    $confirmCancel.focus();
  }

  function bindConfirm() {
    if (typeof document === "undefined" || !$confirm || !$confirmYes || !$confirmCancel) return;
    $confirmYes.addEventListener("click", function () { closeConfirm(true); });
    $confirmCancel.addEventListener("click", function () { closeConfirm(false); });
    $confirm.addEventListener("click", function (ev) {
      if (ev.target === $confirm) closeConfirm(false);
    });
    document.addEventListener("keydown", function (ev) {
      if (!confirmIsOpen()) return;
      if (ev.key === "Escape" || ev.key === "Esc") {
        ev.preventDefault();
        ev.stopPropagation();
        closeConfirm(false);
        return;
      }
      if (ev.key !== "Tab") return;
      var active = document.activeElement;
      ev.preventDefault();
      ev.stopPropagation();
      // Two buttons: Tab and Shift+Tab both just go to the other one.
      if (active === $confirmCancel) $confirmYes.focus();
      else $confirmCancel.focus();
    }, true);
  }

  // "26.0.0x45" -> "26.0"
  function shortVersion(v) {
    var m = /^(\d+\.\d+)/.exec(String(v || ""));
    return m ? m[1] : String(v || "");
  }

  function renderChart(snap) {
    if (!$chart) return;
    while ($chart.firstChild) $chart.removeChild($chart.firstChild);
    var ms = snap.recentMs;
    if (!ms.length) {
      $chart.setAttribute("aria-label", "No tool calls yet");
      if ($chartMax) $chartMax.textContent = "";
      if ($chartNote) $chartNote.textContent = "No tool calls yet.";
      return;
    }
    var max = Math.max.apply(null, ms);
    var maxAt = ms.lastIndexOf(max);
    for (var i = 0; i < ms.length; i++) {
      var bar = document.createElement("div");
      bar.className = "chart-bar" + (i === maxAt ? " max" : "");
      bar.style.height = Math.max(4, Math.round((ms[i] / (max || 1)) * 100)) + "%";
      bar.title = ms[i] + " ms";
      $chart.appendChild(bar);
    }
    $chart.setAttribute("aria-label", "Reply times of the last " + ms.length + " tool calls, median " + snap.medianMs + " ms, slowest " + max + " ms");
    if ($chartMax) $chartMax.textContent = "max " + max + " ms";
    if ($chartNote) $chartNote.textContent = snap.slowest ? "Slowest: " + snap.slowest : "";
  }

  function entryNode(e) {
    var row = document.createElement("div");
    var failed = (e.kind === "tool" && !e.ok) || e.level === "err";
    var cls = "entry";
    if (e.kind === "checkpoint") cls += " checkpoint";
    if (e.kind === "event" || e.kind === "session") cls += " event";
    if (e.level === "warn") cls += " warn";
    if (failed) cls += " failed";
    row.className = cls;
    var rail = document.createElement("div");
    rail.className = "entry-rail";
    var dot = document.createElement("span");
    dot.className = "entry-dot";
    var line = document.createElement("span");
    line.className = "entry-line";
    rail.appendChild(dot);
    rail.appendChild(line);
    var text = document.createElement("div");
    text.className = "entry-text";
    var title = document.createElement("div");
    title.className = "entry-title";
    var meta = document.createElement("div");
    meta.className = "entry-meta";
    if (e.kind === "event" || e.kind === "session") {
      title.textContent = e.title;
      meta.textContent = e.time.substring(0, 5) + (e.detail ? " · " + e.detail : "");
      if (e.detail) meta.title = e.detail;
    } else if (e.kind === "checkpoint") {
      title.textContent = "Checkpoint saved";
      meta.textContent = e.time.substring(0, 5) + " · before " + e.tool;
      meta.title = e.file;
    } else {
      title.textContent = e.tool;
      meta.textContent = e.time.substring(0, 5) + " · " + (e.ok ? e.ms + " ms" : "failed: " + e.error);
    }
    text.appendChild(title);
    text.appendChild(meta);
    row.appendChild(rail);
    row.appendChild(text);
    return row;
  }

  function renderStats() {
    statsDirty = false;
    var snap = stats.snapshot();
    if ($statCalls) $statCalls.textContent = String(snap.calls);
    if ($statErrors) $statErrors.textContent = String(snap.errors);
    if ($tileErrors) $tileErrors.classList.toggle("has-errors", snap.errors > 0);
    if ($statMedian) $statMedian.textContent = snap.medianMs === null ? "–" : String(snap.medianMs);
    if ($statCheckpoints) $statCheckpoints.textContent = String(snap.checkpoints);
    renderChart(snap);
    if ($logCount) $logCount.textContent = String(snap.entries.length);
    if (!$logEntries) return;
    while ($logEntries.firstChild) $logEntries.removeChild($logEntries.firstChild);
    if (!snap.entries.length) {
      var empty = document.createElement("div");
      empty.className = "log-empty";
      empty.textContent = "Nothing yet. Tool calls from Claude show up here.";
      $logEntries.appendChild(empty);
      return;
    }
    // Newest first.
    for (var i = snap.entries.length - 1; i >= 0; i--) {
      $logEntries.appendChild(entryNode(snap.entries[i]));
    }
  }

  // The Log is "closed", "open" (below the tiles) or "full" (fills the panel).
  var logView = "closed";

  function readLogView() {
    try {
      var v = window.localStorage.getItem(LOG_VIEW_KEY);
      if (v === "open" || v === "full" || v === "closed") return v;
    } catch (e) {}
    return "closed";
  }

  // In the two-column layout (panel at least 600 px wide) the Log is always shown open;
  // the stored choice is kept for when the panel gets narrow again.
  var wideMq = null;
  try {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      wideMq = window.matchMedia("(min-width: 600px)");
    }
  } catch (e) { wideMq = null; }

  function isWideLayout() {
    return !!(wideMq && wideMq.matches);
  }

  // The Log shows open (display only, the stored choice is untouched) when the panel is wide
  // or, in one column, when there is plenty of free height below the content.
  var tallForced = false;
  var FORCE_OPEN_MIN = 120;
  var FORCE_OPEN_KEEP = 100;

  function logForcedOpen() {
    return isWideLayout() || tallForced;
  }

  function applyLogView() {
    var forced = logForcedOpen();
    var open = logView !== "closed" || forced;
    var full = logView === "full";
    document.body.classList.toggle("log-open", open);
    document.body.classList.toggle("log-full", full);
    document.body.classList.toggle("log-forced", forced);
    if ($logBody) $logBody.hidden = !open;
    if ($logToggle) {
      $logToggle.setAttribute("aria-expanded", open ? "true" : "false");
      $logToggle.tabIndex = forced ? -1 : 0;
    }
    if ($logFull) {
      $logFull.setAttribute("aria-pressed", full ? "true" : "false");
      $logFull.setAttribute("aria-label", full ? "Exit full panel" : "Fill the panel");
      $logFull.title = full ? "Exit full panel" : "Fill the panel";
    }
  }

  function setLogView(v) {
    logView = v;
    try { window.localStorage.setItem(LOG_VIEW_KEY, v); } catch (e) {}
    applyLogView();
    relayout();
  }

  // Free height below the content in the single-column layout, from numbers that do not
  // depend on the Log's own state: the body's inner height, minus the header block, minus the
  // top's scrollHeight (its full content, not its shrunk height), minus the Log bar (toggle
  // row plus the bar's own padding and the section border), minus the two gaps between them.
  // Height the top has to live in: body inner height minus the header block, the Log bar
  // (+2 for its border) and the two gaps around the top. Closed-Log baseline.
  function measureAvailable() {
    var cs = window.getComputedStyle(document.body);
    var padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    var gap = parseFloat(cs.rowGap) || 0;
    var head = document.querySelector(".head-stack");
    var bar = $logToggle.parentNode;
    return document.body.clientHeight - padV - (head ? head.offsetHeight : 0) -
      (bar.offsetHeight + 2) - 2 * gap;
  }

  function measureFreeHeight() {
    return measureAvailable() - $top.scrollHeight;
  }

  // The chart is the lowest-priority block: it shows whenever the top's content with the chart
  // fits in the available height. It is measured with the chart shown (the class is dropped for
  // the read; layout is not painted in between), so the number never depends on the Log or on the
  // previous decision except for CHART_HYST pixels of hysteresis at the edge.
  var CHART_HYST = 6;

  function decideChart() {
    var cls = document.body.classList;
    var wasHidden = cls.contains("no-chart");
    if (wasHidden) cls.remove("no-chart");
    var need = $top.scrollHeight;
    var avail = measureAvailable();
    var fits = wasHidden ? need + CHART_HYST <= avail : need <= avail;
    if (!fits) cls.add("no-chart");
  }

  // Fade the bottom of the top when it has more below its visible part.
  function updateMore() {
    if (!$top) return;
    var more = $top.scrollHeight - $top.scrollTop - $top.clientHeight > 2;
    $top.classList.toggle("more-below", more);
  }

  // Called when the panel size or anything that changes content height changes.
  // Opening the Log does not change the measurement, so it cannot loop.
  function relayout() {
    if (typeof document === "undefined" || !document.body || !$top || !$logToggle) return;
    if (typeof window.getComputedStyle !== "function") return;
    var before = logForcedOpen();
    if (isWideLayout()) {
      tallForced = false;
      document.body.classList.remove("no-chart");
    } else if (logView !== "full" && !document.body.classList.contains("asking")) {
      decideChart();
      var free = measureFreeHeight();
      tallForced = tallForced ? free >= FORCE_OPEN_KEEP : free >= FORCE_OPEN_MIN;
    }
    if (logForcedOpen() !== before) applyLogView();
    updateMore();
  }

  function bindLogView() {
    if (typeof document === "undefined" || !$logToggle) return;
    setLogView(readLogView());
    if (wideMq) {
      if (typeof wideMq.addEventListener === "function") wideMq.addEventListener("change", function () { applyLogView(); relayout(); });
      else if (typeof wideMq.addListener === "function") wideMq.addListener(function () { applyLogView(); relayout(); });
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", relayout);
    }
    if ($top) $top.addEventListener("scroll", updateMore);
    $logToggle.addEventListener("click", function () {
      if (logForcedOpen()) return;
      setLogView(logView === "closed" ? "open" : "closed");
    });
    if ($logFull) {
      $logFull.addEventListener("click", function () {
        setLogView(logView === "full" ? "open" : "full");
      });
    }
  }

  // ---------- HTTP client to service ----------
  // body is optional: requestService(method, path, callback) sends none.
  function requestService(method, routePath, body, callback, timeoutMs) {
    if (typeof body === "function") {
      timeoutMs = callback;
      callback = body;
      body = null;
    }
    requestServiceAt(servicePort, method, routePath, body, callback, timeoutMs);
  }

  function requestServiceAt(port, method, routePath, body, callback, timeoutMs) {
    var payload = body === null || body === undefined ? "" : JSON.stringify(body);
    refreshTokenFromDisk();
    if (!common.isValidToken(sessionToken)) {
      callback(new Error("Token file not ready at " + paths.tokenPath), 0, null);
      return;
    }

    var done = false;
    function finish(err, statusCode, body) {
      if (done) return;
      done = true;
      callback(err, statusCode, body);
    }

    var headers = {
      Host: "127.0.0.1:" + port,
      Authorization: "Bearer " + sessionToken
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }

    var req = http.request(
      {
        hostname: "127.0.0.1",
        port: port,
        path: routePath,
        method: method,
        headers: headers
      },
      function (res) {
        var chunks = [];
        res.on("data", function (c) {
          chunks.push(c);
        });
        res.on("end", function () {
          var raw = Buffer.concat(chunks).toString("utf8");
          var parsed = null;
          if (raw) {
            try {
              parsed = JSON.parse(raw);
            } catch (e) {
              parsed = null;
            }
          }
          finish(null, res.statusCode || 0, parsed);
        });
      }
    );

    req.setTimeout(timeoutMs || HTTP_TIMEOUT_MS, function () {
      req.destroy(new Error("Request timed out"));
    });

    req.on("error", function (err) {
      finish(err, 0, null);
    });

    req.end(payload);
  }

  // ---------- Poll GET /health ----------
  var healthInFlight = false;
  var healthBusy = false; // /health says this After Effects is busy, running a call or render-locked

  function ownAeLabel() {
    var label = common.aeLabelFromPath(ownHostPathOnce());
    if (label) return label;
    try {
      var env = host ? host.getHostEnvironment() : null;
      return env && env.appVersion ? common.aeLabelFromVersion(env.appVersion) : null;
    } catch (e) {
      return null;
    }
  }

  // Where this panel's own After Effects is installed, read once. null when the host cannot say.
  var ownHostPath;
  function ownHostPathOnce() {
    if (ownHostPath === undefined) {
      ownHostPath = null;
      try {
        if (host && typeof host.getHostPath === "function") ownHostPath = host.getHostPath() || null;
      } catch (e) {}
    }
    return ownHostPath;
  }

  // This panel's own After Effects process, resolved once at boot with the same walk the service
  // uses (it starts PowerShell or ps, so never per poll). pending until the lookup ends; pid stays
  // null when it found nothing or failed, and the install folder decides then.
  var ownAe = { pending: true, pid: null };

  function resolveOwnAePid() {
    function done(pid) {
      if (!ownAe.pending) return;
      ownAe.pending = false;
      ownAe.pid = typeof pid === "number" ? pid : null;
      pollHealth();
    }
    try {
      if (typeof window !== "undefined" && window.__adobe_cep__ && typeof common.checkDynamicLinkLaunch === "function") {
        common.checkDynamicLinkLaunch(process.pid, function (res) {
          done(res && typeof res.aePid === "number" ? res.aePid : null);
        });
        return;
      }
    } catch (e) {}
    done(null);
  }

  // The service answering on the port belongs to another After Effects than this panel's:
  // returns its instance block, else null (see common.isOtherInstance).
  function otherAeInstance(body) {
    var inst = body && body.instance && typeof body.instance === "object" ? body.instance : null;
    if (!inst) return null;
    return common.isOtherInstance(inst, { aePid: ownAe.pid, hostPath: ownHostPathOnce() }) ? inst : null;
  }

  // Start/Stop and Ask first stay hidden while the panel's own After Effects pid is still being
  // looked up, and while another After Effects holds the port: a click could reach the wrong one.
  var otherAeHolds = false;
  // The look for this After Effects' own service on another port (see findOwnService).
  var ownLookup = { inFlight: false, skipUntil: 0 };
  function controlsLocked() {
    return ownAe.pending || otherAeHolds || ownLookup.inFlight;
  }

  // ---------- Header title: the project open in this After Effects ----------
  // Read with the panel's own evalScript (read only, no undo group). Never while /health says this
  // After Effects is busy, never two at once, at most one every PROJECT_MIN_GAP_MS, and no timer
  // that polls: a read is asked for at start, when a tool call has finished, and when the pointer
  // or focus comes back to the panel. An answer is never abandoned: a new read waits for it.
  var PROJECT_MIN_GAP_MS = 3000;
  var $title = typeof document !== "undefined" ? document.querySelector(".title") : null;
  var projectRead = { inFlight: false, lastAt: 0, wanted: true, timer: null, sawRealBusy: false };

  function renderProjectTitle(info) {
    if (!$title) return;
    $title.textContent = info ? info.name : "This session";
    if (info && info.path) $title.title = info.path;
    else $title.removeAttribute("title");
  }

  function wantProjectRead() {
    projectRead.wanted = true;
    maybeReadProject();
  }

  function maybeReadProject() {
    if (!projectRead.wanted || projectRead.inFlight || !host || !$title) return;
    if (healthBusy || healthUnknown) return;
    var wait = projectRead.lastAt + PROJECT_MIN_GAP_MS - Date.now();
    if (wait > 0) {
      if (projectRead.timer === null) {
        projectRead.timer = setTimeout(function () {
          projectRead.timer = null;
          maybeReadProject();
        }, wait);
      }
      return;
    }
    projectRead.wanted = false;
    projectRead.inFlight = true;
    projectRead.lastAt = Date.now();
    var finished = false;
    function finish(raw) {
      if (finished) return;
      finished = true;
      projectRead.inFlight = false;
      projectRead.lastAt = Date.now();
      renderProjectTitle(common.parseProjectReply(raw));
    }
    try {
      host.evalScript(common.PROJECT_SCRIPT, finish);
    } catch (e) {
      finish(null);
    }
  }

  // Called after a good /health answer for this After Effects (or "connection refused": nothing is
  // serving, so nothing is busy). healthUnknown covers the time before the first answer; a failed
  // answer that is not a refusal (a timeout while a long script runs) calls nothing and keeps what
  // was known. quiet: the only call running is a background "quiet:" one (the asset watcher), which
  // blocks a read while it runs but is not a finished tool call.
  var healthUnknown = true;
  function projectAfterHealth(busy, quiet) {
    healthUnknown = false;
    healthBusy = busy;
    if (!busy) {
      if (projectRead.sawRealBusy) projectRead.wanted = true;
      projectRead.sawRealBusy = false;
    } else if (!quiet) {
      projectRead.sawRealBusy = true;
    }
    maybeReadProject();
  }

  // The answer came from another After Effects: nothing here is busy, and its calls are not ours.
  function projectAfterOtherHealth() {
    healthUnknown = false;
    healthBusy = false;
    projectRead.sawRealBusy = false;
    maybeReadProject();
  }

  function bindProjectTitle() {
    if (typeof document === "undefined") return;
    document.documentElement.addEventListener("mouseenter", wantProjectRead);
    if (typeof window !== "undefined") window.addEventListener("focus", wantProjectRead);
  }

  // ---------- Start / Stop button (left of the badge) ----------
  // serveState: "serving", "stopped", or null (hidden: service offline, another After Effects holds
  // the port, or a service too old to have POST /admin/serving).
  var serveState = null;
  var serveBusy = false;

  function renderServe(state) {
    if (controlsLocked()) state = null;
    serveState = state;
    if (!$serveBtn) return;
    if (state === null) {
      $serveBtn.hidden = true;
      return;
    }
    var stopped = state === "stopped";
    $serveBtn.hidden = false;
    $serveBtn.disabled = serveBusy;
    $serveBtn.setAttribute("data-state", state);
    if ($serveLabel) $serveLabel.textContent = stopped ? "Start" : "Stop";
    $serveBtn.setAttribute("aria-label", stopped ? "Start the MCP" : "Stop the MCP");
    $serveBtn.title = stopped
      ? "Start the MCP: agents can use After Effects again."
      : "Stop the MCP: agents' tool calls are refused until you press Start. A call already running finishes first.";
  }

  // ---------- Ask first (ae_plan) ----------
  // Whether the agent asks the user before a task. The service keeps it (GET / POST /admin/plan); off by default.
  var askFirst = null;
  var askFirstBusy = false;

  function renderAskFirst() {
    if (!$askFirstBtn) return;
    if (askFirst === null || controlsLocked()) {
      $askFirstBtn.hidden = true;
      return;
    }
    $askFirstBtn.hidden = false;
    $askFirstBtn.disabled = askFirstBusy;
    $askFirstBtn.setAttribute("aria-pressed", askFirst ? "true" : "false");
    $askFirstBtn.setAttribute("aria-label", askFirst ? "Ask first is on" : "Ask first is off");
    $askFirstBtn.title = askFirst
      ? "Ask first is on: before a task the agent asks what would change the work. Click to let it go ahead and tell you what it assumed."
      : "Ask first is off: the agent goes ahead and tells you what it assumed. Click to have it ask before a task.";
  }

  function loadAskFirst() {
    requestService("GET", "/admin/plan", function (err, statusCode, body) {
      if (!err && statusCode === 200 && body && body.ok === true) askFirst = body.ask_first === true;
      renderAskFirst();
    });
  }

  function bindAskFirst() {
    if (!$askFirstBtn) return;
    $askFirstBtn.addEventListener("click", function () {
      if (askFirstBusy || askFirst === null || controlsLocked()) return;
      var want = !askFirst;
      askFirstBusy = true;
      renderAskFirst();
      requestService("POST", "/admin/plan", { ask_first: want }, function (err, statusCode, body) {
        askFirstBusy = false;
        if (err || statusCode !== 200 || !body || body.ok !== true) {
          var why = err ? err.message : (body && body.error && body.error.message) || "HTTP " + statusCode;
          logUi("err", "Ask first could not be switched: " + why);
          renderAskFirst();
          return;
        }
        askFirst = body.ask_first === true;
        renderAskFirst();
        logUi("ok", askFirst ? "Ask first on: the agent asks before a task" : "Ask first off: the agent goes ahead and says what it assumed");
      });
    });
  }

  function bindServe() {
    if (!$serveBtn) return;
    $serveBtn.addEventListener("click", function () {
      if (serveBusy || serveState === null || controlsLocked()) return;
      var want = serveState === "stopped";
      serveBusy = true;
      renderServe(serveState);
      requestService("POST", "/admin/serving", { serving: want }, function (err, statusCode, body) {
        serveBusy = false;
        if (err || statusCode !== 200 || !body || body.ok !== true) {
          var why = err ? err.message : (body && body.error && body.error.message) || "HTTP " + statusCode;
          logUi("err", (want ? "Starting" : "Stopping") + " the MCP failed: " + why);
          renderServe(serveState);
          return;
        }
        renderServe(body.serving === false ? "stopped" : "serving");
        pollHealth();
      });
    });
  }

  // Points the panel at a service (port and log). A different log starts with a fresh tail and session
  // stats; the same port and log (the same service found again after a lookup) keeps what is shown.
  var ownFailures = 0;
  var OWN_FAILURES_BEFORE_LEAVING = 5;
  function useService(port, logPath) {
    var portChanged = port !== servicePort;
    servicePort = port;
    ownFailures = 0;
    if (portChanged) {
      askFirst = null;
      renderAskFirst();
    }
    if (logPath === serviceLogPath) return;
    serviceLogPath = logPath;
    lastLogSize = -1;
    logCarryover = "";
    if ($log) {
      while ($log.firstChild) $log.removeChild($log.firstChild);
    }
    if (stats) stats.reset();
    statsDirty = true;
  }

  // The service this panel moved to is gone or belongs to another After Effects: poll the configured port
  // again. The log stays as shown until a service on the configured port answers (or the own one is found again).
  function leaveOwnService() {
    servicePort = boundPort;
    ownFailures = 0;
    askFirst = null;
    renderAskFirst();
  }

  // The configured port belongs to another After Effects: is there a service of this one on another port?
  // Looked up from owner.json of the root and ports/* (one existsSync while no ports/ folder exists), then
  // confirmed by its /health naming this After Effects' pid. Returns true when a check is under way.
  function findOwnService() {
    if (ownLookup.inFlight || ownAe.pending || typeof ownAe.pid !== "number" || Date.now() < ownLookup.skipUntil) return false;
    var found = common.findOwnFolder(paths.stateDir, ownAe.pid, { basePort: boundPort, onlyIfPorts: true });
    if (!found || found.root || typeof found.port !== "number") return false;
    ownLookup.inFlight = true;
    requestServiceAt(found.port, "GET", "/health", null, function (err, statusCode, body) {
      ownLookup.inFlight = false;
      var inst = body && body.instance && typeof body.instance === "object" ? body.instance : null;
      if (err || statusCode !== 200 || !inst || inst.ae_pid !== ownAe.pid) {
        // Not (yet) answering: show the Other AE state now and look again in a few seconds.
        ownLookup.skipUntil = Date.now() + 10000;
        pollHealth();
        return;
      }
      useService(found.port, path.join(found.dir, "service.log"));
      pollHealth();
    });
    return true;
  }

  function pollHealth() {
    if (healthInFlight) return;
    healthInFlight = true;

    requestService("GET", "/health", function (err, statusCode, body) {
      healthInFlight = false;

      var good = !(err || statusCode !== 200 || !body || body.ok !== true);
      var otherAe = good ? otherAeInstance(body) : null;

      if (servicePort !== boundPort) {
        // On the own port. A timeout (a long script can stop the service's event loop) shows Offline and stays;
        // the service is given up on ECONNREFUSED, after 5 failures in a row, or when a good answer names
        // another After Effects.
        if (good && !otherAe) {
          ownFailures = 0;
        } else if (good) {
          leaveOwnService();
          pollHealth();
          return;
        } else if (err && err.code === "ECONNREFUSED") {
          leaveOwnService();
        } else if (++ownFailures >= OWN_FAILURES_BEFORE_LEAVING) {
          leaveOwnService();
        }
      }

      if (!good) {
        // Anything but a good answer from this After Effects' service on the configured port: is its own
        // service on another port? (Closed first After Effects, another program, a service that does not answer.)
        if (servicePort === boundPort && findOwnService()) return;
        renderServe(null);
        setBadge("Offline", "err");
        if (err && err.code === "ECONNREFUSED") projectAfterHealth(false, false);
        if ($inflight) $inflight.textContent = "";
        if ($queueDepth) $queueDepth.textContent = "0";
        return;
      }

      // Another After Effects holds the port: say so instead of showing its version as this one's.
      // No Start/Stop then: it would switch that After Effects, not this one.
      // otherAeHolds is set before the lookup, so the controls stay locked while it is under way.
      otherAeHolds = !!otherAe;
      if (otherAe && servicePort === boundPort && findOwnService()) return;
      if (otherAe) {
        renderServe(null);
        // Its Ask first value is not this After Effects's: hide the button until the port is ours.
        askFirst = null;
        renderAskFirst();
        var otherLabel = otherAe.ae_label || shortVersion(otherAe.ae_version || body.aeVersion);
        var sameLabel = otherLabel === ownAeLabel();
        if ($ae) $ae.textContent = "AE " + otherLabel + " (not this AE)";
        if ($inflight) $inflight.textContent = "";
        if ($queueDepth) $queueDepth.textContent = "0";
        setLockHidden(true);
        setBadge("Other AE has the connection (" + otherLabel + ")", "err");
        if ($badge) {
          $badge.title = "The MCP service on 127.0.0.1:" + servicePort + " belongs to " +
            (sameLabel ? "another After Effects " + otherLabel : "After Effects " + otherLabel) +
            ". This After Effects is not serving MCP.";
        }
        projectAfterOtherHealth();
        return;
      }

      if (serviceLogPath !== paths.logPath && servicePort === boundPort) useService(boundPort, paths.logPath);
      var hasSwitch = typeof body.serving === "boolean";
      if (!serveBusy) renderServe(hasSwitch ? (body.serving ? "serving" : "stopped") : null);
      // Ask first shows once the service answers (an older service without /admin/plan keeps it hidden).
      if (askFirst === null && !askFirstBusy && !controlsLocked()) loadAskFirst();

      if (body.aeVersion && body.aeVersion !== "unknown" && $ae) {
        $ae.textContent = "AE " + shortVersion(body.aeVersion);
      }

      if ($inflight) {
        if (body.inFlight && typeof body.inFlight === "object") {
          var lbl = body.inFlight.label
            ? body.inFlight.label + " (" + body.inFlight.id + ")"
            : String(body.inFlight.id || "busy");
          $inflight.textContent = "Running " + lbl;
          $inflight.title = "After Effects is running " + lbl;
        } else {
          $inflight.textContent = "";
        }
      }

      if ($queueDepth) {
        $queueDepth.textContent = String(
          typeof body.queueDepth === "number" ? body.queueDepth : 0
        );
      }

      // "Clear render lock" shows only while the render gate is shut.
      if ($clearLockBtn) {
        var locked = !!(body.renderLock && typeof body.renderLock === "object");
        setLockHidden(!locked);
        if (!locked) $clearLockBtn.textContent = "Clear render lock";
      }

      var working = !!(body.busy || body.inFlight);
      var renderLocked = !!(body.renderLock && typeof body.renderLock === "object");
      var quietOnly = working && !renderLocked && !!body.inFlight && typeof body.inFlight === "object" &&
        typeof body.inFlight.label === "string" && body.inFlight.label.indexOf("quiet:") === 0;
      projectAfterHealth(working || renderLocked, quietOnly);
      if (hasSwitch && body.serving === false) {
        if (working) {
          setBadge("Stopping", "busy");
          if ($badge) $badge.title = "Stopped: the call already running finishes, then nothing else runs until you press Start.";
        } else {
          setBadge("Stopped", "off");
          if ($badge) $badge.title = "The MCP is stopped: agents' tool calls are refused. Press Start to let them use After Effects again.";
        }
        return;
      }
      if ($badge) $badge.title = "Listening on 127.0.0.1:" + servicePort;
      if (working) {
        setBadge("Working", "busy");
      } else {
        setBadge("Connected", "ok");
      }
    });
  }

  // ---------- Setup command & Regenerate token buttons ----------
  function bindSetupActions() {
    if ($copySetupBtn) {
      $copySetupBtn.addEventListener("click", function () {
        refreshTokenFromDisk();
        if (!common.isValidToken(sessionToken)) {
          logUi("err", "Token file is unavailable at " + paths.tokenPath);
          return;
        }
        var setup = chosenSetup(sessionToken);
        if (!setup) return;
        var label = chosenLabel();
        common.copyTextToClipboard(setup.text, function (copied) {
          if (copied) {
            logUi("ok", "Copied the " + label + " setup " + (setup.kind === "command" ? "command" : "config entry"));
            flashCopied();
          } else {
            logUi("err", "Failed to copy the " + label + " setup to the clipboard");
          }
        });
      });
    }

    if ($regenTokenBtn) {
      $regenTokenBtn.addEventListener("click", function () {
        closeSettings(false);
        confirmInPanel({
          title: "Make a new token?",
          body: "A Claude Code entry that holds the token (a direct one) is registered again automatically. Entries that go through the relay (Claude Code, Claude Desktop, Cursor, Codex) need nothing.",
          yes: "Make new token",
          focusBack: $settingsBtn
        }, regenerateToken);
      });
    }
  }

  function regenerateToken() {
        requestService("POST", "/admin/regenerate-token", function (err, statusCode, body) {
          if (err) {
            logUi("err", "Failed to regenerate token: " + err.message);
            setSettingsStatus("New token failed: " + err.message, true);
            return;
          }
          if (statusCode !== 200 || !body || body.ok !== true) {
            var errMsg = (body && body.error && body.error.message)
              ? body.error.message
              : "HTTP " + statusCode;
            logUi("err", "Failed to regenerate token: " + errMsg);
            setSettingsStatus("New token failed: " + errMsg, true);
            return;
          }
          setSettingsStatus("New token made");
          refreshTokenFromDisk();
          updateSetupUi();
          reregisterClaudeCode();
          pollServiceLog();
          pollHealth();
        });
  }

  // ---------- Register with clients, and Save diagnostics ----------
  // tools/register.cjs adds or removes the chroma-ae entry for Claude Code
  // (its CLI), Claude Desktop, Cursor and Codex (the stdio relay).
  var $registerClients = typeof document !== "undefined" ? document.getElementById("register-clients") : null;
  var $diagnosticsBtn = typeof document !== "undefined" ? document.getElementById("diagnostics-btn") : null;
  var $clearLockBtn = typeof document !== "undefined" ? document.getElementById("clear-render-lock-btn") : null;
  var $lockBar = typeof document !== "undefined" ? document.getElementById("lock-bar") : null;

  // The warning strip and its button show and hide together.
  function setLockHidden(hide) {
    if ($clearLockBtn) $clearLockBtn.hidden = !!hide;
    if ($lockBar) $lockBar.hidden = !!hide;
    relayout();
  }
  var register = null;

  function loadRegister() {
    if (register) return register;
    try {
      register = require(path.join(common.resolveExtensionDir(host), "tools", "register.cjs"));
    } catch (e) {
      logUi("err", "Register helper unavailable: " + (e && e.message ? e.message : String(e)));
    }
    return register;
  }

  // ---------- Code Mode for Claude Code (gear menu, experimental, off by default) ----------
  // tools/register.cjs adds or removes CLAUDE_CODE_EXPERIMENTAL_CODE_MODE in the `env` block of
  // Claude Code's settings.json. It takes effect in Claude Code terminal sessions started afterwards.
  var $codeModeBtn = el("code-mode-btn");
  var codeModeBusy = false;

  // Hidden when the helper can't be loaded; disabled (with the reason on hover) when settings.json can't be read.
  function renderCodeMode(state) {
    if (!$codeModeBtn) return;
    if (!state) {
      $codeModeBtn.hidden = true;
      return;
    }
    $codeModeBtn.hidden = false;
    $codeModeBtn.disabled = codeModeBusy || !state.ok;
    $codeModeBtn.setAttribute("aria-checked", state.enabled ? "true" : "false");
    if (!state.ok && state.error) $codeModeBtn.title = state.error;
  }

  function refreshCodeMode() {
    if (!$codeModeBtn) return null;
    if (!loadRegister() || typeof register.codeModeState !== "function") {
      renderCodeMode(null);
      return null;
    }
    var state = register.codeModeState(register.defaultEnv());
    renderCodeMode(state);
    return state;
  }

  function bindCodeMode() {
    if (!$codeModeBtn) return;
    $codeModeBtn.addEventListener("click", function () {
      if (codeModeBusy) return;
      var state = refreshCodeMode();
      if (!state) return;
      if (!state.ok) {
        setSettingsStatus(state.error, true);
        return;
      }
      codeModeBusy = true;
      var msg = "";
      try {
        var after = register.setCodeMode(register.defaultEnv(), !state.enabled);
        codeModeBusy = false;
        renderCodeMode(after);
        msg = after.enabled
          ? "Code Mode on (experimental): Claude Code terminal sessions you start from now use it. Needs Claude Code " + register.CODE_MODE_MIN_VERSION + " or later."
          : "Code Mode off: new Claude Code sessions call tools one at a time.";
        setSettingsStatus(msg);
        logUi("ok", msg + " (" + after.file + ")");
      } catch (e) {
        codeModeBusy = false;
        refreshCodeMode();
        msg = e && e.message ? e.message : String(e);
        setSettingsStatus(msg, true);
        logUi("err", "Code Mode not changed: " + msg);
      }
    });
  }

  // ---------- SAM (gear menu) ----------
  // One section for segmentation. SAM 2.1 (Apache-2.0) works from boxes and clicks on most computers; SAM 3 (Meta's
  // SAM License, an NVIDIA GPU) adds text prompts. Install puts in SAM 2.1 and the runtime, or SAM 3 with them when the
  // person ticks its licence; Add SAM 3 adds it later. The service keeps two routes, GET / POST /admin/sam2 (SAM 2.1
  // and the runtime) and /admin/sam3 (SAM 3, only with the licence accepted), and no MCP tool reaches either: these
  // buttons are the person's consent. (The agent's ae_segment_setup installs only where segment.allow_install was set
  // by hand in settings.json, for a machine nobody opens the panel on; the menu no longer has a switch for it.)
  var $sam = el("sam-section");
  var sam2View = null;
  var sam3View = null;
  var samOpen = false;
  var samBusy = false;
  var samLoading = 0;
  var samTimer = null;
  var samRefused = "";
  // The AI models heading, the CorridorKey row and the shared folder line (routes /admin/corridorkey, /admin/segfolder).
  var ckView = null;
  var segView = null;
  var aiOpen = false;
  var ckOpen = false;
  var ckRefused = "";
  var folderRefused = "";
  var recoveredNote = "";
  // CorridorKey cannot run here at all for these reasons: its row is not shown, the heading's "i" says why instead.
  var CK_HIDDEN_CODES = ["unsupported_platform", "no_gpu", "gpu_too_old", "gpu_too_small", "fleet_instance"];

  /** "898 MB", "3.8 GB". */
  function aboutGb(bytes) {
    if (bytes < 1e9) return Math.round(bytes / 1e6) + " MB";
    return (bytes / 1e9).toFixed(1) + " GB";
  }

  function jobRunning(v) {
    return !!(v && v.job && v.job.state === "running");
  }

  function samRunning() {
    return jobRunning(sam2View) || jobRunning(sam3View);
  }

  /** An install neither button started (the agent's) holds the folder. */
  function samBusyElsewhere() {
    if (samRunning()) return false;
    var b2 = sam2View && sam2View.blocked;
    var b3 = sam3View && sam3View.blocked;
    return !!((b2 && b2.code === "install_running") || (b3 && b3.code === "install_running"));
  }

  function ckRunning() {
    return jobRunning(ckView);
  }

  /** The folder is being moved: no install or remove until it ends. */
  function moveRunning() {
    return !!(segView && segView.move && segView.move.state === "running");
  }

  /** Why CorridorKey is not offered here, or "" when its row shows. */
  function ckHiddenReason() {
    if (!ckView) return "";
    var b = ckView.blocked;
    if (b && CK_HIDDEN_CODES.indexOf(b.code) >= 0) return b.message;
    return "";
  }

  function ckVisible() {
    return !!ckView && !ckHiddenReason();
  }

  /** An install the agent started (or another After Effects) holds the folder; neither button started it. */
  function ckBusyElsewhere() {
    if (ckRunning() || !ckView) return false;
    return !!(ckView.blocked && ckView.blocked.code === "install_running");
  }

  /** Where SAM 3 cannot run at all (a Mac, no NVIDIA GPU, a GPU too small, a fleet instance): no licence box. */
  function sam3Unavailable() {
    if (!sam3View) return true;
    var b = sam3View.blocked;
    if (!b) return false;
    return b.code.indexOf("sam3_") === 0 || b.code === "unsupported_platform" || b.code === "fleet_instance";
  }

  function samProgress() {
    var job = jobRunning(sam3View) ? sam3View.job : sam2View.job;
    if (job.step === "weights" && job.download_percent !== null) return { text: "Downloading " + job.download_percent + "%", value: job.download_percent };
    if (job.step === "weights") return { text: "Downloading and checking the weights", value: null };
    if (job.step === "selftest") return { text: "Testing", value: null };
    if (job.step === "prune") return { text: "Finishing", value: null };
    return { text: "Installing the runtime: " + job.step + ", " + Math.round(job.percent) + "%", value: job.percent };
  }

  /** The "i": what SAM is, what each model does, and how big each is on this computer. */
  function samInfoText() {
    var s2 = sam2View;
    var s3 = sam3View;
    if (!s2) return "";
    var t = "Segment Anything: Meta's models that cut a person or object out of a layer and follow it through the shot " +
      "as a matte (ae_segment). They run on this computer" + (s2.gpu ? ", on the " + s2.gpu : "") + "; nothing is uploaded.";
    t += "\n\nSAM 2.1 (Apache-2.0, free to use) works from a box or a few clicks, also on a Mac or without a GPU. ";
    if (s2.installed) t += "Installed.";
    else if (s2.size && s2.runtime) t += "Install fetches its " + s2.model + " weights, " + aboutGb(s2.size.download_bytes) + ".";
    else if (s2.size) t += "Install downloads about " + aboutGb(s2.size.download_bytes) + " (Python, PyTorch and the weights) and uses about " + aboutGb(s2.size.disk_bytes) + ".";
    t += "\n\nSAM 3 also takes a text prompt (\"the hand\", \"phone screen\"). It needs an NVIDIA GPU and Meta's SAM License, which you accept here. ";
    if (s3 && s3.installed) t += "Installed, " + aboutGb(s3.bytes) + ".";
    else if (s3 && sam3Unavailable() && s3.blocked) t += "Not on this computer: " + s3.blocked.message;
    else if (s3) t += "It adds " + aboutGb(s3.size.sam3_bytes) + "; SAM 2.1 comes with it as the fallback.";
    t += "\n\nEverything goes in " + s2.folder + ". Remove deletes it.";
    return t;
  }

  function renderSamRow() {
    if (!$sam) return;
    var s2 = sam2View;
    var s3 = sam3View;
    $sam.hidden = !s2;
    if (!s2) return;
    var running = samRunning();
    var elsewhere = samBusyElsewhere();
    var has2 = s2.installed === true;
    var has3 = !!(s3 && s3.installed);
    var offer3 = !has3 && !running && !elsewhere && !sam3Unavailable();
    var accepted = el("sam3-accept").checked;
    var progress = running ? samProgress() : null;
    var failedJob = null;
    if (!running && s3 && s3.job && s3.job.state === "failed" && !has3) failedJob = s3.job;
    else if (!running && s2.job && s2.job.state === "failed" && !has2) failedJob = s2.job;
    var cancelled = !running && ((s3 && s3.job && s3.job.state === "cancelled" && !has3) || (s2.job && s2.job.state === "cancelled" && !has2));

    var state;
    if (running) state = progress.text;
    else if (elsewhere) state = "installing";
    else if (has3) state = "installed: SAM 3";
    else if (has2) state = "installed: SAM 2.1";
    else if (failedJob) state = "failed";
    else state = "not installed";
    el("sam-state").textContent = state;
    el("sam-toggle").setAttribute("aria-expanded", samOpen ? "true" : "false");
    el("sam-body").hidden = !samOpen;

    var detail;
    if (running) detail = progress.text + ". You can close this menu.";
    else if (elsewhere) detail = "An install the agent started is running. Wait for it to end.";
    else if (has2 || has3) {
      detail = "Installed: " + (has3 && has2 ? "SAM 3 and SAM 2.1" : has3 ? "SAM 3" : "SAM 2.1 (" + s2.model + ")") + (s2.disk_bytes !== null ? ", " + aboutGb(s2.disk_bytes) + " on disk" : "") + ".";
      if (has3 && !s3.usable) detail += " SAM 3's self-test failed, so it is used only when asked for: " + s3.selftest_message;
    } else detail = (cancelled ? "Cancelled. " : "") + "Not installed.";
    el("sam-detail").textContent = detail;

    var bar = el("sam-bar");
    bar.hidden = !running;
    if (running) {
      if (progress.value === null) bar.removeAttribute("value");
      else bar.value = progress.value;
    }

    var error = samRefused;
    if (!error && failedJob) error = "Failed: " + failedJob.error;
    if (!error && !running && !elsewhere && !has2 && s2.blocked) error = s2.blocked.message;
    el("sam-error").textContent = error || "";
    el("sam-error").hidden = !error;

    el("sam3-offer").hidden = !offer3;
    el("sam3-accept-label").textContent = (has2 ? "Add SAM 3" : "Include SAM 3") + " (text prompts): I accept Meta's SAM License";
    if (s3) {
      var list = el("sam3-limits");
      if (!list.childNodes.length) {
        for (var i = 0; i < s3.license.limits.length; i++) {
          var li = document.createElement("li");
          li.textContent = s3.license.limits[i];
          list.appendChild(li);
        }
      }
      el("sam3-copy-link").textContent = s3.copy.repo;
    }

    var size = "";
    if (!running && !elsewhere) {
      if (!has2 && !has3 && offer3 && accepted) size = "Install downloads about " + aboutGb(s3.size.sam3_bytes + s3.size.extra_bytes) + ": SAM 3 (" + aboutGb(s3.size.sam3_bytes) + "), the runtime and SAM 2.1.";
      else if (!has2 && s2.size && s2.runtime) size = "Install fetches SAM 2.1 " + s2.model + ": " + aboutGb(s2.size.download_bytes) + ".";
      else if (!has2 && s2.size) size = "Install downloads about " + aboutGb(s2.size.download_bytes) + " and uses about " + aboutGb(s2.size.disk_bytes) + (offer3 ? ". SAM 3 adds " + aboutGb(s3.size.sam3_bytes) + "." : ".");
      else if (has2 && offer3) size = "SAM 3 adds " + aboutGb(s3.size.sam3_bytes) + ".";
    }
    el("sam-size").textContent = size;
    el("sam-size").hidden = !size;

    // The folder line is shared with CorridorKey (renderFolder).
    // Install: SAM 2.1 and the runtime, or SAM 3 with them when its licence is ticked. Add SAM 3: SAM 2.1 is there.
    var add3 = has2 && offer3;
    var use3 = offer3 && accepted;
    var install = el("sam-install");
    install.hidden = running || elsewhere || (has2 && !add3);
    install.textContent = add3 ? "Add SAM 3" : "Install";
    if (add3) install.disabled = samBusy || !accepted || !!s3.blocked;
    else if (use3) install.disabled = samBusy || !!s3.blocked;
    else install.disabled = samBusy || !!s2.blocked;
    el("sam-cancel").hidden = !running;
    el("sam-cancel").disabled = samBusy;
    el("sam3-remove").hidden = running || !has3;
    el("sam3-remove").disabled = samBusy;
    var remove = el("sam-remove");
    remove.hidden = running || elsewhere || !(has2 || has3 || s2.runtime);
    remove.textContent = has3 ? "Remove all" : "Remove";
    remove.disabled = samBusy;
    // A move holds the folder: SAM's buttons wait for it.
    if (moveRunning()) {
      install.disabled = true;
      el("sam3-remove").disabled = true;
      remove.disabled = true;
    }
    refreshInfo("sam-info");
  }

  /** "SAM 3, CorridorKey" / "not installed": what the heading's summary says is installed. */
  function aiSummary() {
    var parts = [];
    var s3 = sam3View;
    var s2 = sam2View;
    if (s3 && s3.installed) parts.push("SAM 3");
    else if (s2 && s2.installed === true) parts.push("SAM 2.1");
    if (ckVisible() && ckView.installed) parts.push("CorridorKey");
    if (parts.length) return parts.join(", ");
    if (samRunning() || ckRunning()) return "installing";
    return "not installed";
  }

  function aiInfoText() {
    var t = "The AI models that ae_segment (SAM) and ae_key (CorridorKey) use. They run on this computer; nothing is uploaded.";
    var folder = segView ? segView.folder : (sam2View ? sam2View.folder : "");
    if (folder) t += "\n\nThey share one folder, " + folder + ". Move\u2026 takes everything in it to another drive or folder.";
    var why = ckHiddenReason();
    if (why) t += "\n\nCorridorKey is not offered here: " + why;
    return t;
  }

  /** "Copying 3.2 of 9.8 GB", "Rebuilding the Python environments", ... */
  function movePhaseText(m) {
    var ph = String(m.phase || "");
    if (ph.indexOf("copy") >= 0) {
      if (m.bytes_total > 0) return "Copying " + (m.bytes_done / 1e9).toFixed(1) + " of " + aboutGb(m.bytes_total);
      return "Copying the files";
    }
    if (ph.indexOf("renam") >= 0) return "Moving the folder";
    if (ph.indexOf("rebuild") >= 0) return "Rebuilding the Python environments";
    if (ph.indexOf("verif") >= 0 || ph.indexOf("check") >= 0) return "Checking the new folder";
    if (ph.indexOf("delet") >= 0 || ph.indexOf("remov") >= 0 || ph.indexOf("clean") >= 0) return "Removing the old folder";
    return m.message || ph || "Moving";
  }

  function renderFolder() {
    var v = segView;
    var any = !!(sam2View || ckView);
    el("ai-folder").hidden = !any;
    if (!any) return;
    var folder = v ? v.folder : (sam2View ? sam2View.folder : "");
    el("ai-folder-path").textContent = folder;
    var m = v && v.move ? v.move : null;
    var moving = moveRunning();
    var installing = samRunning() || ckRunning() || samBusyElsewhere() || ckBusyElsewhere();
    var idle = !!v && !moving && !installing && !samBusy && !folderBusy && !!folderPicker();
    el("ai-folder-change").hidden = !(idle && v.can_change);
    el("ai-folder-move").hidden = !(idle && v.can_move);
    el("ai-folder-default").hidden = !(idle && (v.can_move || v.can_change) && !v.folder_default);

    var notes = [];
    if (v && v.recovered) recoveredNote = v.recovered;
    if (recoveredNote) notes.push(recoveredNote);
    if (v && v.installed && v.installed.any && !moving && v.blocked && !v.can_move) notes.push(v.blocked.message);
    if (v && v.hf_home_outside) notes.push("The model weights in " + v.hf_home_outside + " stay where they are.");
    el("ai-folder-note").textContent = notes.join(" ");
    el("ai-folder-note").hidden = !notes.length;

    var text = "";
    var bar = el("ai-move-bar");
    bar.hidden = true;
    if (m && moving) {
      text = movePhaseText(m);
      if (m.bytes_total > 0 && String(m.phase || "").indexOf("copy") >= 0) {
        bar.hidden = false;
        bar.value = Math.min(100, Math.round(100 * m.bytes_done / m.bytes_total));
      } else {
        bar.hidden = false;
        bar.removeAttribute("value");
      }
    } else if (m && m.state === "done") text = "Moved to " + m.to + "." + (m.notes && m.notes.length ? " " + m.notes.join(" ") : "");
    else if (m && m.state === "failed") text = "The move failed: " + (m.error || m.message || "unknown error") + " Nothing was changed.";
    else if (m && m.state === "cancelled") text = "Cancelled: nothing was moved.";
    el("ai-move-text").textContent = text;
    el("ai-move").hidden = !text;
    el("ai-move-cancel").hidden = !moving;
    el("ai-move-cancel").disabled = folderBusy;

    el("ai-folder-error").textContent = folderRefused;
    el("ai-folder-error").hidden = !folderRefused;
  }

  function ckProgress() {
    var job = ckView.job;
    if (job.step === "weights" && job.download_percent !== null && job.download_percent !== undefined) return { text: "Downloading " + job.download_percent + "%", value: job.download_percent };
    if (job.step === "weights") return { text: "Downloading and checking the weights", value: null };
    if (job.step === "selftest") return { text: "Testing", value: null };
    if (job.step === "prune") return { text: "Finishing", value: null };
    return { text: "Installing: " + job.step + ", " + Math.round(job.percent) + "%", value: job.percent };
  }

  function ckInfoText() {
    var c = ckView;
    if (!c) return "";
    var t = "CorridorKey is Corridor Digital's AI keyer for green and blue screen footage (ae_key). It runs on this computer's NVIDIA GPU; nothing is uploaded.";
    if (c.gpu) t += "\n\nIt would use the " + c.gpu + ".";
    if (c.installed) t += "\n\nInstalled" + (c.disk_bytes !== null && c.disk_bytes !== undefined ? ", " + aboutGb(c.disk_bytes) + " on disk" : "") + ".";
    else if (c.size) t += "\n\nInstall downloads about " + aboutGb(c.size.download_bytes) + " and uses about " + aboutGb(c.size.disk_bytes) + " on disk.";
    t += "\n\nEverything goes in " + c.folder + ".";
    var names = [];
    for (var i = 0; c.licenses && i < c.licenses.length; i++) names.push(c.licenses[i].name);
    if (names.length) t += "\n\nLicences you accept: " + names.join("; ") + ". CorridorKey's own may be used commercially, but a company over US $20 million revenue needs a paid seat for each person; the other models carry their own terms (listed under the tick box).";
    return t;
  }

  function renderCk() {
    var c = ckView;
    var shown = ckVisible();
    el("ck-section").hidden = !shown;
    if (!shown) return;
    var running = ckRunning();
    var elsewhere = ckBusyElsewhere();
    var has = c.installed === true;
    var progress = running ? ckProgress() : null;
    var failed = !running && !has && c.job && c.job.state === "failed" ? c.job : null;
    var cancelled = !running && !has && c.job && c.job.state === "cancelled";
    var moving = moveRunning();

    var state;
    if (running) state = progress.text;
    else if (elsewhere) state = "installing";
    else if (has) state = c.usable === false ? "installed, self-test failed" : "installed";
    else if (failed) state = "failed";
    else state = "not installed";
    el("ck-state").textContent = state;
    el("ck-toggle").setAttribute("aria-expanded", ckOpen ? "true" : "false");
    el("ck-body").hidden = !ckOpen;

    var detail;
    if (running) detail = progress.text + ". You can close this menu.";
    else if (elsewhere) detail = "An install is running in this folder. Wait for it to end.";
    else if (has) {
      detail = "Installed" + (c.disk_bytes !== null && c.disk_bytes !== undefined ? ", " + aboutGb(c.disk_bytes) + " on disk" : "") + ".";
      if (c.usable === false) detail += " Its self-test failed, so ae_key will not use it: " + (c.selftest_message || "see the log");
    } else detail = (cancelled ? "Cancelled. " : "") + "Not installed.";
    el("ck-detail").textContent = detail;

    var bar = el("ck-bar");
    bar.hidden = !running;
    if (running) {
      if (progress.value === null || progress.value === undefined) bar.removeAttribute("value");
      else bar.value = progress.value;
    }

    var error = ckRefused;
    if (!error && failed) error = "Failed: " + failed.error;
    if (!error && !running && !elsewhere && !has && c.blocked) error = c.blocked.message;
    el("ck-error").textContent = error || "";
    el("ck-error").hidden = !error;

    var offer = !has && !running && !elsewhere;
    el("ck-offer").hidden = !offer;
    var list = el("ck-licenses");
    if (c.licenses && list.childNodes.length !== c.licenses.length) {
      while (list.firstChild) list.removeChild(list.firstChild);
      for (var i = 0; i < c.licenses.length; i++) {
        (function (lic) {
          var box = document.createElement("div");
          box.className = "sam3-text ck-license";
          var link = document.createElement("button");
          link.className = "btn-link";
          link.type = "button";
          link.textContent = lic.name;
          link.addEventListener("click", function () {
            openLink(lic.url);
          });
          box.appendChild(link);
          var summary = lic.summary;
          if (Object.prototype.toString.call(summary) === "[object Array]") summary = summary.join("\n");
          var sum = document.createElement("div");
          sum.className = "ck-license-summary";
          sum.textContent = String(summary || "");
          box.appendChild(sum);
          list.appendChild(box);
        })(c.licenses[i]);
      }
    }

    var size = "";
    if (offer && c.size) size = "Install downloads about " + aboutGb(c.size.download_bytes) + " and uses about " + aboutGb(c.size.disk_bytes) + ".";
    el("ck-size").textContent = size;
    el("ck-size").hidden = !size;

    var install = el("ck-install");
    install.hidden = !offer;
    install.disabled = samBusy || !el("ck-accept").checked || !!c.blocked || moving || samRunning();
    el("ck-cancel").hidden = !running;
    el("ck-cancel").disabled = samBusy;
    var remove = el("ck-remove");
    remove.hidden = running || elsewhere || !has;
    remove.disabled = samBusy || moving;
    refreshInfo("ck-info");
  }

  function renderAi() {
    var anything = !!(sam2View || ckVisible());
    el("ai-section").hidden = !anything && !ckView;
    el("ai-toggle").setAttribute("aria-expanded", aiOpen ? "true" : "false");
    el("ai-body").hidden = !aiOpen;
    el("ai-state").textContent = aiSummary();
    refreshInfo("ai-info");
  }

  function renderSam() {
    renderSamRow();
    renderCk();
    renderFolder();
    renderAi();
  }

  function scheduleSam() {
    if (samTimer) clearTimeout(samTimer);
    samTimer = null;
    if (settingsOpen() && (samRunning() || samBusyElsewhere() || ckRunning() || ckBusyElsewhere() || moveRunning())) samTimer = setTimeout(refreshSam, 1000);
  }

  /** Reads both routes, then draws once. */
  function refreshSam() {
    if (!$sam || samLoading > 0) return;
    samLoading = 4;
    var wasRunning = samRunning() || ckRunning() || moveRunning();
    var done = function () {
      samLoading -= 1;
      if (samLoading > 0) return;
      if (samRunning() && !wasRunning) {
        samOpen = true;
        aiOpen = true;
      }
      if (ckRunning() && !wasRunning) {
        ckOpen = true;
        aiOpen = true;
      }
      if (moveRunning() && !wasRunning) aiOpen = true;
      renderSam();
      scheduleSam();
    };
    requestService("GET", "/admin/sam2", function (err, statusCode, body) {
      if (!err && body && body.ok === true) sam2View = body;
      done();
    }, 30000);
    requestService("GET", "/admin/sam3", function (err, statusCode, body) {
      if (!err && body && body.ok === true) sam3View = body;
      done();
    }, 30000);
    requestService("GET", "/admin/corridorkey", function (err, statusCode, body) {
      if (!err && body && body.ok === true) ckView = body;
      done();
    }, 30000);
    requestService("GET", "/admin/segfolder", function (err, statusCode, body) {
      if (!err && body && body.ok === true) segView = body;
      done();
    }, 30000);
  }

  var folderBusy = false;

  /** Each row shows its own refusal: SAM's, CorridorKey's, or the folder line's. */
  function setRefused(route, message) {
    if (route === "/admin/corridorkey") ckRefused = message;
    else if (route === "/admin/segfolder") folderRefused = message;
    else samRefused = message;
  }

  /** One button's request; then() runs after a success (Remove all: SAM 3 first, then the rest). */
  function postSam(route, request, then) {
    if (samBusy) return;
    samBusy = true;
    setRefused(route, "");
    renderSam();
    requestService("POST", route, request, function (err, statusCode, body) {
      samBusy = false;
      var refused = "";
      if (err) refused = err.message;
      else if (body && body.ok === false && body.error) refused = body.error.message;
      else if (body && body.ok === true) {
        if (route === "/admin/sam3") sam3View = body;
        else if (route === "/admin/corridorkey") ckView = body;
        else if (route === "/admin/segfolder") segView = body;
        else sam2View = body;
      }
      setRefused(route, refused);
      if (route === "/admin/sam3" && request.action === "remove") el("sam3-accept").checked = false;
      if (route === "/admin/corridorkey" && request.action === "remove") el("ck-accept").checked = false;
      if (refused) logUi("err", (route === "/admin/corridorkey" ? "CorridorKey: " : route === "/admin/segfolder" ? "AI models folder: " : "SAM: ") + refused);
      if (!refused && then) {
        then();
        return;
      }
      if (samRunning()) samOpen = true;
      if (ckRunning()) ckOpen = true;
      renderSam();
      refreshSam();
    }, 60000);
  }

  /** CEP's own folder dialog; null outside After Effects. */
  function folderPicker() {
    var fsx = typeof window !== "undefined" && window.cep && window.cep.fs;
    if (!fsx) return null;
    return fsx.showOpenDialogEx || fsx.showOpenDialog || null;
  }

  /** CEP's folder dialog, then the shared folder route: "change" while nothing is installed, "move" with it. */
  function chooseFolder(action) {
    var pick = folderPicker();
    if (!pick || !segView) return;
    var title = action === "move" ? "Move the AI models to" : "Where to keep the AI models";
    var r = pick.call(window.cep.fs, false, true, title, segView.folder);
    if (!r || r.err || !r.data || !r.data.length || !r.data[0]) return;
    var picked = String(r.data[0]);
    if (action === "change") {
      postSam("/admin/segfolder", { action: "change", folder: picked });
      return;
    }
    askMove(picked, "into the folder you chose (or a chroma-ae-mcp-seg folder inside it if it already holds files): " + picked, picked);
  }

  /** What Move would carry, in words: "SAM and CorridorKey (9.8 GB)". */
  function moveWhat() {
    var inst = segView && segView.installed ? segView.installed : {};
    var names = [];
    if (inst.sam) names.push("SAM");
    if (inst.corridorkey) names.push("CorridorKey");
    var text = names.length ? names.join(" and ") : "The AI models";
    var bytes = 0;
    var known = false;
    if (inst.sam && sam2View && typeof sam2View.disk_bytes === "number") {
      bytes += sam2View.disk_bytes;
      known = true;
    }
    if (inst.corridorkey && ckView && typeof ckView.disk_bytes === "number") {
      bytes += ckView.disk_bytes;
      known = true;
    }
    return text + (known ? " (" + aboutGb(bytes) + ")" : "");
  }

  /** Moving is confirmed in the panel; the server answers with the real target. */
  function askMove(picked, where, request) {
    var body = "Moves " + moveWhat() + " " + (picked === null ? "to the default folder (" + segView.default_folder + ")" : where) +
      ". The old folder is deleted once the new one is checked. You can cancel while it copies, and nothing changes then. " +
      "Do not close After Effects meanwhile.";
    closeSettings(false);
    confirmInPanel({
      title: "Move the AI models?",
      body: body,
      yes: "Move",
      focusBack: $settingsBtn
    }, function () {
      if (picked === null) postSam("/admin/segfolder", { action: "default" });
      else postSam("/admin/segfolder", { action: "move", folder: request });
    });
  }

  function openLink(url) {
    if (typeof cep !== "undefined" && cep.util && cep.util.openURLInDefaultBrowser) cep.util.openURLInDefaultBrowser(url);
    else if (typeof window !== "undefined") window.open(url);
  }

  function bindSam() {
    if (!$sam) return;
    el("sam-toggle").addEventListener("click", function () {
      samOpen = !samOpen;
      renderSam();
    });
    el("sam3-accept").addEventListener("change", renderSam);
    el("ai-toggle").addEventListener("click", function () {
      aiOpen = !aiOpen;
      renderSam();
    });
    el("ck-toggle").addEventListener("click", function () {
      ckOpen = !ckOpen;
      renderSam();
    });
    el("ck-accept").addEventListener("change", renderSam);
    el("ai-folder-change").addEventListener("click", function () {
      chooseFolder("change");
    });
    el("ai-folder-move").addEventListener("click", function () {
      chooseFolder("move");
    });
    el("ai-folder-default").addEventListener("click", function () {
      if (segView && segView.can_move) askMove(null, "", null);
      else postSam("/admin/segfolder", { action: "default" });
    });
    el("ai-move-cancel").addEventListener("click", function () {
      postSam("/admin/segfolder", { action: "cancel" });
    });
    el("ck-install").addEventListener("click", function () {
      postSam("/admin/corridorkey", { action: "install", accept_license: el("ck-accept").checked === true });
    });
    el("ck-cancel").addEventListener("click", function () {
      postSam("/admin/corridorkey", { action: "cancel" });
    });
    el("ck-remove").addEventListener("click", function () {
      var c = ckView;
      if (!c) return;
      var size = c.disk_bytes !== null && c.disk_bytes !== undefined ? " (" + aboutGb(c.disk_bytes) + ")" : "";
      var rest = c.sam_installed
        ? " SAM and the Python runtime it shares stay."
        : " SAM is not installed, so the shared Python runtime goes too.";
      closeSettings(false);
      confirmInPanel({
        title: "Remove CorridorKey?",
        body: "Deletes CorridorKey, its code, packages and model weights" + size + " from " + c.folder + "." + rest + " ae_key will not run until it is installed again.",
        yes: "Remove",
        focusBack: $settingsBtn
      }, function () {
        postSam("/admin/corridorkey", { action: "remove" });
      });
    });
    el("sam3-license-link").addEventListener("click", function () {
      if (sam3View) openLink(sam3View.license.url);
    });
    el("sam3-copy-link").addEventListener("click", function () {
      if (sam3View) openLink(sam3View.copy.url);
    });
    el("sam-install").addEventListener("click", function () {
      var accepted = el("sam3-accept").checked === true;
      if (!el("sam3-offer").hidden && accepted) postSam("/admin/sam3", { action: "download", accept_license: accepted });
      else postSam("/admin/sam2", { action: "install" });
    });
    el("sam-cancel").addEventListener("click", function () {
      postSam(jobRunning(sam3View) ? "/admin/sam3" : "/admin/sam2", { action: "cancel" });
    });
    el("sam3-remove").addEventListener("click", function () {
      closeSettings(false);
      confirmInPanel({
        title: "Remove SAM 3?",
        body: "Deletes SAM 3's weights (" + (sam3View ? aboutGb(sam3View.bytes) : "3.4 GB") + "). SAM 2.1 and the runtime stay.",
        yes: "Remove",
        focusBack: $settingsBtn
      }, function () {
        postSam("/admin/sam3", { action: "remove" });
      });
    });
    el("sam-remove").addEventListener("click", function () {
      var s2 = sam2View;
      if (!s2) return;
      var has3 = !!(sam3View && sam3View.installed);
      var size = s2.disk_bytes !== null ? " (" + aboutGb(s2.disk_bytes) + ")" : "";
      closeSettings(false);
      confirmInPanel({
        title: has3 ? "Remove SAM 3 and SAM 2.1?" : "Remove SAM?",
        body: s2.python_setting
          ? "Deletes the managed Python, packages and caches in " + s2.folder + (has3 ? ", and SAM 3" : "") + ". SAM 2.1's weights stay: your segment.python setting uses them."
          : "Deletes " + (has3 ? "SAM 3, SAM 2.1" : "SAM 2.1") + " and the segmentation runtime" + size + " from " + s2.folder + ". ae_segment will not run until SAM is installed again.",
        yes: "Remove",
        focusBack: $settingsBtn
      }, function () {
        var rest = function () {
          postSam("/admin/sam2", { action: "remove" });
        };
        if (has3) postSam("/admin/sam3", { action: "remove" }, rest);
        else rest();
      });
    });
  }

  // ---------- The "i" beside a section: what it is and how big it is, on hover or focus ----------
  // One tooltip element outside the menu, because the menu's scroll box would clip one inside it. Hover or focus
  // shows it; a click keeps it open until the pointer or focus leaves.
  var $infoTip = el("info-tip");
  var infoFor = null;
  var infoPinned = false;

  function infoText(id) {
    if (id === "sam-info") return samInfoText();
    if (id === "ck-info") return ckInfoText();
    if (id === "ai-info") return aiInfoText();
    return "";
  }

  function placeInfo(btn) {
    var r = btn.getBoundingClientRect();
    var w = $infoTip.offsetWidth;
    var h = $infoTip.offsetHeight;
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var left = Math.max(8, Math.min(r.right - w, vw - w - 8));
    var top = r.bottom + 6;
    if (top + h > vh - 8) top = Math.max(8, r.top - h - 6);
    $infoTip.style.left = left + "px";
    $infoTip.style.top = top + "px";
  }

  function showInfo(btn) {
    if (!$infoTip) return;
    var text = infoText(btn.id);
    if (!text) return;
    if (infoFor && infoFor !== btn) infoFor.setAttribute("aria-expanded", "false");
    infoFor = btn;
    $infoTip.textContent = text;
    $infoTip.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    placeInfo(btn);
  }

  function hideInfo() {
    if (!$infoTip) return;
    $infoTip.hidden = true;
    if (infoFor) infoFor.setAttribute("aria-expanded", "false");
    infoFor = null;
    infoPinned = false;
  }

  /** A section re-rendered (an install's progress): keep its open tooltip current. */
  function refreshInfo(id) {
    if (infoFor && infoFor.id === id && !$infoTip.hidden) showInfo(infoFor);
  }

  function bindInfo() {
    if (!$infoTip) return;
    var ids = ["ai-info", "sam-info", "ck-info"];
    for (var i = 0; i < ids.length; i++) {
      (function (btn) {
        if (!btn) return;
        btn.addEventListener("mouseenter", function () {
          showInfo(btn);
        });
        btn.addEventListener("mouseleave", function () {
          if (!infoPinned && document.activeElement !== btn) hideInfo();
        });
        btn.addEventListener("focus", function () {
          showInfo(btn);
        });
        btn.addEventListener("blur", function () {
          hideInfo();
        });
        btn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          if (infoFor === btn && infoPinned) hideInfo();
          else {
            showInfo(btn);
            infoPinned = true;
          }
        });
      })(el(ids[i]));
    }
  }

  // One AI is chosen at a time; Copy puts that AI's setup on the clipboard.
  var CLIENT_KEY = "chroma-ae-mcp.client";
  var $setupWhere = el("setup-where");
  var chosenClient = "claude-code";
  var clientList = [];
  try {
    chosenClient = window.localStorage.getItem(CLIENT_KEY) || "claude-code";
  } catch (e) {}

  function chosenLabel() {
    for (var i = 0; i < clientList.length; i++) {
      if (clientList[i].id === chosenClient) return clientList[i].label;
    }
    return "Claude Code";
  }

  // { kind, text, where } for the chosen AI, or null (and the reason shown) when it can't be built.
  function chosenSetup(token) {
    if (!loadRegister()) return null;
    try {
      return register.setupText(chosenClient, { port: boundPort, token: token });
    } catch (e) {
      if ($setupWhere) {
        $setupWhere.textContent = e && e.message ? e.message : String(e);
        $setupWhere.classList.add("err");
      }
      return null;
    }
  }

  var copiedTimer = null;
  function flashCopied() {
    if (!$copySetupBtn) return;
    $copySetupBtn.textContent = "Copied";
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(function () { copiedTimer = null; renderSetupHint(); }, 1500);
  }

  // What the last "Add to Claude Desktop" click said (cleared when another AI is chosen).
  var desktopNote = "";

  function renderSetupHint() {
    var setup = chosenSetup(common.maskToken(sessionToken));
    var label = chosenLabel();
    var already = false;
    var entry = null;
    for (var i = 0; i < clientList.length; i++) {
      if (clientList[i].id === chosenClient) {
        already = clientList[i].registered;
        entry = clientList[i];
      }
    }
    if ($copySetupBtn && !copiedTimer) {
      $copySetupBtn.textContent = setup && setup.kind === "config" ? "Copy config for " + label : "Copy setup command";
    }
    // Claude Desktop: the panel can write the entry itself (with a backup), including the core toolset.
    // An existing entry without CHROMA_AE_MCP_TOOLSET should get core from the relay, but the client
    // name it relies on is unconfirmed, so the button stays as the one-click way to pin core.
    var desktopAction = "";
    if (chosenClient === "claude-desktop" && entry) {
      if (!entry.registered) desktopAction = "Add to Claude Desktop (core toolset)";
      else if (entry.toolset === "unset") desktopAction = "Use the core toolset in Claude Desktop";
    }
    if ($writeDesktopBtn) {
      $writeDesktopBtn.hidden = !desktopAction;
      if (desktopAction) $writeDesktopBtn.textContent = desktopAction;
    }
    if (!setup || !$setupWhere) return;
    $setupWhere.classList.remove("err");
    var text = setup.where;
    if (chosenClient === "claude-desktop" && already) {
      if (entry && entry.toolset === "unset") {
        text = "Claude Desktop has chroma-ae with no CHROMA_AE_MCP_TOOLSET. It should get the core toolset (short list plus search) by default; the button pins core in the config to be sure and backs up the config first, then quit Claude Desktop from the tray and reopen it. CHROMA_AE_MCP_TOOLSET=full in the entry's env lists all tools.";
      } else if (entry && entry.toolset === "core") {
        text = "Claude Desktop has chroma-ae with the core toolset. To list all tools, set CHROMA_AE_MCP_TOOLSET=full in the entry's env in claude_desktop_config.json and restart Claude Desktop.";
      } else {
        text = "Claude Desktop already has chroma-ae (CHROMA_AE_MCP_TOOLSET is set by you and is kept).";
      }
    } else if (already) {
      text = label + " already has chroma-ae. " + text;
    }
    if (chosenClient === "claude-desktop" && desktopNote) text = desktopNote + " " + text;
    $setupWhere.textContent = text;
  }

  function bindDesktopAction() {
    if (!$writeDesktopBtn) return;
    $writeDesktopBtn.addEventListener("click", function () {
      if (!loadRegister()) return;
      register.setRegistered("claude-desktop", true, { toolset: "core" }).then(
        function (message) {
          desktopNote = message;
          logUi("ok", "Claude Desktop config written (core toolset). Restart Claude Desktop.");
          renderRegister();
        },
        function (err) {
          desktopNote = "";
          logUi("err", "Claude Desktop was not changed: " + (err && err.message ? err.message : String(err)));
          if ($setupWhere) {
            $setupWhere.textContent = "Claude Desktop was not changed: " + (err && err.message ? err.message : String(err));
            $setupWhere.classList.add("err");
          }
        }
      );
    });
  }

  // The section twirls closed once it has done its job. Until the user chooses,
  // it starts closed when any AI is already set up and open when none is.
  var REGISTER_OPEN_KEY = "chroma-ae-mcp.registerOpen";
  var $registerToggle = el("register-toggle");
  var $registerBody = el("register-body");
  var $registerSummary = el("register-summary");
  var registerOpenSet = false;

  function setRegisterOpen(open, remember) {
    registerOpenSet = true;
    if ($registerBody) $registerBody.hidden = !open;
    if ($registerToggle) $registerToggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (remember) {
      try { window.localStorage.setItem(REGISTER_OPEN_KEY, open ? "1" : "0"); } catch (e) {}
    }
  }

  function bindRegisterToggle() {
    if (!$registerToggle) return;
    var stored = null;
    try { stored = window.localStorage.getItem(REGISTER_OPEN_KEY); } catch (e) {}
    if (stored === "1" || stored === "0") setRegisterOpen(stored === "1", false);
    $registerToggle.addEventListener("click", function () {
      setRegisterOpen($registerToggle.getAttribute("aria-expanded") !== "true", true);
      relayout();
    });
  }

  function renderRegister() {
    if (!$registerClients || !loadRegister()) return;
    clientList = register.status();
    var setUp = clientList.filter(function (c) { return c.registered; }).map(function (c) {
      return String(c.label).replace(/^Claude\s+/, "");
    });
    if ($registerSummary) $registerSummary.textContent = setUp.length ? "Set up: " + setUp.join(", ") : "Nothing set up";
    if (!registerOpenSet) setRegisterOpen(setUp.length === 0, false);
    var known = clientList.some(function (c) { return c.id === chosenClient; });
    if (!known) chosenClient = "claude-code";
    $registerClients.innerHTML = "";
    clientList.forEach(function (c) {
      var chip = document.createElement("button");
      var on = c.id === chosenClient;
      chip.type = "button";
      chip.className = "register-chip" + (on ? " on" : "");
      chip.textContent = String(c.label).replace(/^Claude\s+/, "");
      chip.setAttribute("role", "radio");
      chip.setAttribute("aria-checked", on ? "true" : "false");
      chip.tabIndex = on ? 0 : -1;
      chip.title = "Set up chroma-ae in " + c.label;
      chip.addEventListener("click", function () { chooseClient(c.id, true); });
      chip.addEventListener("keydown", function (ev) {
        var step = 0;
        if (ev.key === "ArrowRight" || ev.key === "ArrowDown") step = 1;
        if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") step = -1;
        if (!step) return;
        ev.preventDefault();
        var idx = 0;
        for (var i = 0; i < clientList.length; i++) if (clientList[i].id === c.id) idx = i;
        var next = clientList[(idx + step + clientList.length) % clientList.length];
        chooseClient(next.id, true);
      });
      $registerClients.appendChild(chip);
    });
    renderSetupHint();
  }

  function chooseClient(id, focus) {
    if (id !== chosenClient) desktopNote = "";
    chosenClient = id;
    try { window.localStorage.setItem(CLIENT_KEY, id); } catch (e) {}
    renderRegister();
    if (focus && $registerClients) {
      var on = $registerClients.querySelector(".register-chip.on");
      if (on) on.focus();
    }
  }

  // A direct Claude Code entry holds the token itself, so a new token means registering again (as a direct
  // entry: a single After Effects is never moved to the relay by a new token). An entry that goes through the
  // relay holds no token and needs nothing.
  function reregisterClaudeCode() {
    if (!loadRegister()) return;
    var cc = register.status().filter(function (c) { return c.id === "claude-code"; })[0];
    if (!cc || !cc.registered) return;
    if (cc.entry === "relay") {
      logUi("ok", "Claude Code needs nothing: its chroma-ae entry goes through the relay, which reads the new token itself");
      return;
    }
    if (!common.isValidToken(sessionToken)) {
      logUi("err", "Claude Code was not registered again: the new token could not be read from " + paths.tokenPath + ". Copy the setup command instead.");
      return;
    }
    register.setRegistered("claude-code", true, { port: boundPort, token: sessionToken, direct: true }).then(
      function () {
        logUi("ok", "Claude Code registered again with the new token");
        renderRegister();
      },
      function (e) {
        logUi("err", "Claude Code: " + (e && e.message ? e.message : String(e)) + " Copy the setup command instead.");
        renderRegister();
      }
    );
  }

  // The button asks first (in-panel dialog). Only the user can press it; no tool can.
  function clearRenderLock() {
    $clearLockBtn.disabled = true;
    requestService("POST", "/admin/clear-render-lock", function (err, statusCode, body) {
      $clearLockBtn.disabled = false;
      $clearLockBtn.textContent = "Clear render lock";
      if (err || statusCode !== 200 || !body || body.ok !== true) {
        var why = err ? err.message : (body && body.error && body.error.message) || "HTTP " + statusCode;
        logUi("err", "Clearing the render lock failed: " + why);
        return;
      }
      logUi("ok", body.cleared ? "Render lock cleared (job " + body.cleared.job_id + ")" : "There was no render lock");
      pollHealth();
    });
  }

  function bindClearRenderLock() {
    if (!$clearLockBtn) return;
    $clearLockBtn.addEventListener("click", function () {
      confirmInPanel({
        title: "Clear the render lock?",
        body: "Only do this if After Effects is not rendering. It lets the other tools reach After Effects again.",
        yes: "Clear render lock",
        focusBack: $clearLockBtn
      }, clearRenderLock);
    });
  }

  function bindDiagnostics() {
    if (!$diagnosticsBtn) return;
    $diagnosticsBtn.addEventListener("click", function () {
      $diagnosticsBtn.disabled = true;
      requestService("POST", "/admin/diagnostics", function (err, statusCode, body) {
        $diagnosticsBtn.disabled = false;
        if (err || statusCode !== 200 || !body || body.ok !== true) {
          var why = err ? err.message : (body && body.error && body.error.message) || "HTTP " + statusCode;
          logUi("err", "Diagnostics failed: " + why);
          setSettingsStatus("Diagnostics failed: " + why, true);
          return;
        }
        common.copyTextToClipboard(body.path, function () {});
        logUi("ok", "Diagnostics saved (path copied): " + body.path);
        setSettingsStatus("Diagnostics saved, path copied");
      }, 30000);
    });
  }

  // ---------- Questions from the agent (ae_ask_user) ----------
  // The service keeps the questions; this polls GET /ask, shows the oldest,
  // and posts the answer to POST /ask/answer. Ease questions draw each
  // option's cubic-bezier with a moving dot, and the chosen curve can be
  // reshaped in the editor before sending.
  var SVG_NS = "http://www.w3.org/2000/svg";
  var MAX_IMAGE_BYTES = 8 * 1024 * 1024;
  var PREVIEW_MS = 1400;
  var PREVIEW_PAUSE_MS = 500;
  // Editor viewBox is 200x200: time 0..1 spans x 20..180, progress 0..1
  // spans y 160..40, which leaves room for overshooting handles.
  var ED_X0 = 20;
  var ED_W = 160;
  var ED_Y0 = 160;
  var ED_H = 120;
  var ED_Y_MIN = -0.33;
  var ED_Y_MAX = 1.33;

  function byId(id) {
    return typeof document !== "undefined" ? document.getElementById(id) : null;
  }

  var $ask = byId("ask");
  var $askMore = byId("ask-more");
  var $askQuestion = byId("ask-question");
  var $askContext = byId("ask-context");
  var $askTitle = byId("ask-title");
  var $askImage = byId("ask-image");
  var $askOptions = byId("ask-options");
  var $askEditor = byId("ask-editor");
  var $askEditorSvg = byId("ask-editor-svg");
  var $askCurveValue = byId("ask-curve-value");
  var $askEditorDot = byId("ask-editor-dot");
  var $askOther = byId("ask-other");
  var $askSend = byId("ask-send");
  var $askDismiss = byId("ask-dismiss");
  var $askStatus = byId("ask-status");

  var currentAsk = null;
  var askSelected = [];
  var askCurve = null;
  var askSending = false;
  var askPollInFlight = false;
  var previewDots = [];
  var previewTimer = null;
  var dragHandle = -1;
  var imageCache = {};
  var imageCacheOrder = [];
  // Bounds imageCache's growth: entries are base64 data URLs up to MAX_IMAGE_BYTES
  // each, and a long AE session calling ae_ask_user with distinct preview images
  // (tracking/keying frames) would otherwise grow this unboundedly for the life of
  // the panel process.
  var MAX_IMAGE_CACHE_ENTRIES = 24;

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function round3(n) {
    return Math.round(n * 1000) / 1000;
  }

  // CSS cubic-bezier: progress at normalized time x (x(s) is monotonic for x1, x2 in 0..1).
  function bezierProgress(curve, x) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    function axis(a, b, s) {
      var u = 1 - s;
      return 3 * a * s * u * u + 3 * b * s * s * u + s * s * s;
    }
    var lo = 0;
    var hi = 1;
    for (var i = 0; i < 40; i++) {
      var mid = (lo + hi) / 2;
      if (axis(curve[0], curve[2], mid) < x) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return axis(curve[1], curve[3], (lo + hi) / 2);
  }

  function svgEl(name, attrs) {
    var el = document.createElementNS(SVG_NS, name);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) {
        el.setAttribute(k, String(attrs[k]));
      }
    }
    return el;
  }

  function curvePath(curve, px, py) {
    return "M" + px(0) + "," + py(0) +
      " C" + px(curve[0]) + "," + py(curve[1]) +
      " " + px(curve[2]) + "," + py(curve[3]) +
      " " + px(1) + "," + py(1);
  }

  function curveThumb(curve) {
    var svg = svgEl("svg", { viewBox: "0 0 100 54", preserveAspectRatio: "none" });
    function px(x) { return 6 + x * 88; }
    function py(y) { return 44 - y * 34; }
    svg.appendChild(svgEl("line", {
      x1: px(0), y1: py(0), x2: px(1), y2: py(1),
      stroke: "#3a3a3a", "stroke-width": 1, "vector-effect": "non-scaling-stroke"
    }));
    svg.appendChild(svgEl("path", {
      d: curvePath(curve, px, py),
      fill: "none", stroke: "#8cc4ff", "stroke-width": 2, "vector-effect": "non-scaling-stroke"
    }));
    return svg;
  }

  function imageDataUrl(p) {
    if (Object.prototype.hasOwnProperty.call(imageCache, p)) return imageCache[p];
    var url = null;
    try {
      var st = fs.statSync(p);
      if (st.isFile() && st.size <= MAX_IMAGE_BYTES) {
        var mime = /\.png$/i.test(p) ? "image/png" : "image/jpeg";
        url = "data:" + mime + ";base64," + fs.readFileSync(p).toString("base64");
      }
    } catch (e) {}
    imageCache[p] = url;
    imageCacheOrder.push(p);
    while (imageCacheOrder.length > MAX_IMAGE_CACHE_ENTRIES) {
      delete imageCache[imageCacheOrder.shift()];
    }
    return url;
  }

  function buildOption(q, opt) {
    var card = document.createElement("button");
    card.type = "button";
    card.className = "ask-option";
    card.setAttribute("data-id", opt.id);
    if (q.kind === "ease" && opt.curve) {
      card.appendChild(curveThumb(opt.curve));
      var track = document.createElement("div");
      track.className = "ask-track";
      var dot = document.createElement("span");
      dot.className = "ask-dot";
      track.appendChild(dot);
      card.appendChild(track);
      previewDots.push({ el: dot, curve: opt.curve });
    }
    if (opt.image_path) {
      var src = imageDataUrl(opt.image_path);
      if (src) {
        var img = document.createElement("img");
        img.src = src;
        img.alt = opt.label;
        card.appendChild(img);
      }
    }
    var label = document.createElement("div");
    label.className = "ask-option-label";
    label.textContent = opt.label;
    card.appendChild(label);
    if (opt.description) {
      var desc = document.createElement("div");
      desc.className = "ask-option-desc";
      desc.textContent = opt.description;
      card.appendChild(desc);
    }
    card.addEventListener("click", function () {
      chooseOption(opt);
    });
    return card;
  }

  function chooseOption(opt) {
    if (!currentAsk) return;
    var idx = askSelected.indexOf(opt.id);
    if (currentAsk.multi_select) {
      if (idx >= 0) {
        askSelected.splice(idx, 1);
      } else {
        askSelected.push(opt.id);
      }
    } else {
      askSelected = [opt.id];
    }
    if (currentAsk.kind === "ease" && opt.curve && askSelected.indexOf(opt.id) >= 0) {
      askCurve = opt.curve.slice();
      renderEditor();
    }
    refreshAskState();
  }

  function refreshAskState() {
    if (!$askOptions || !$askSend) return;
    var cards = $askOptions.querySelectorAll(".ask-option");
    for (var i = 0; i < cards.length; i++) {
      var on = askSelected.indexOf(cards[i].getAttribute("data-id")) >= 0;
      cards[i].classList.toggle("selected", on);
    }
    var hasOther = !!($askOther && !$askOther.hidden && $askOther.value.trim().length > 0);
    $askSend.disabled = askSending || (askSelected.length === 0 && !hasOther);
    if ($askDismiss) $askDismiss.disabled = askSending;
  }

  function edX(x) { return ED_X0 + x * ED_W; }
  function edY(y) { return ED_Y0 - y * ED_H; }

  function renderEditor() {
    if (!$askEditor || !$askEditorSvg) return;
    var svg = $askEditorSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!askCurve) {
      $askEditor.hidden = true;
      return;
    }
    $askEditor.hidden = false;
    var c = askCurve;
    svg.appendChild(svgEl("rect", {
      x: edX(0), y: edY(1), width: ED_W, height: ED_H, fill: "none", stroke: "#2f2f2f"
    }));
    svg.appendChild(svgEl("line", { x1: edX(0), y1: edY(0), x2: edX(1), y2: edY(1), stroke: "#2a2a2a" }));
    svg.appendChild(svgEl("line", { x1: edX(0), y1: edY(0), x2: edX(c[0]), y2: edY(c[1]), stroke: "#6a6a6a" }));
    svg.appendChild(svgEl("line", { x1: edX(1), y1: edY(1), x2: edX(c[2]), y2: edY(c[3]), stroke: "#6a6a6a" }));
    svg.appendChild(svgEl("path", { d: curvePath(c, edX, edY), fill: "none", stroke: "#8cc4ff", "stroke-width": 2.5 }));
    addHandle(0, c[0], c[1]);
    addHandle(1, c[2], c[3]);
    if ($askCurveValue) {
      $askCurveValue.textContent = "cubic-bezier(" + round3(c[0]) + ", " + round3(c[1]) + ", " +
        round3(c[2]) + ", " + round3(c[3]) + ")";
    }
  }

  function addHandle(which, x, y) {
    var h = svgEl("circle", {
      cx: edX(x), cy: edY(y), r: 7, fill: "#f5c065", stroke: "#1e1e1e", "stroke-width": 1.5, "class": "ask-handle"
    });
    h.addEventListener("mousedown", function (ev) {
      ev.preventDefault();
      dragHandle = which;
    });
    $askEditorSvg.appendChild(h);
  }

  function onDragMove(ev) {
    if (dragHandle < 0 || !askCurve || !$askEditorSvg) return;
    var r = $askEditorSvg.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var sx = (ev.clientX - r.left) * (200 / r.width);
    var sy = (ev.clientY - r.top) * (200 / r.height);
    askCurve[dragHandle * 2] = round3(clamp((sx - ED_X0) / ED_W, 0, 1));
    askCurve[dragHandle * 2 + 1] = round3(clamp((ED_Y0 - sy) / ED_H, ED_Y_MIN, ED_Y_MAX));
    renderEditor();
  }

  // Progress 0..1 spans the middle 84% of the track, so anticipation and
  // overshoot stay visible inside it.
  function trackLeft(progress) {
    return clamp(8 + progress * 84, 0, 100) + "%";
  }

  function animatePreviews() {
    var t = (Date.now() % (PREVIEW_MS + PREVIEW_PAUSE_MS)) / PREVIEW_MS;
    if (t > 1) t = 1;
    for (var i = 0; i < previewDots.length; i++) {
      previewDots[i].el.style.left = trackLeft(bezierProgress(previewDots[i].curve, t));
    }
    if ($askEditorDot && askCurve) {
      $askEditorDot.style.left = trackLeft(bezierProgress(askCurve, t));
    }
  }

  function startPreviews() {
    if (previewTimer === null && currentAsk && currentAsk.kind === "ease") {
      previewTimer = setInterval(animatePreviews, 33);
    }
  }

  function stopPreviews() {
    if (previewTimer !== null) {
      clearInterval(previewTimer);
      previewTimer = null;
    }
  }

  function showAsk(q) {
    if (!$ask) return;
    stopPreviews();
    currentAsk = q;
    askSelected = [];
    askCurve = null;
    askSending = false;
    previewDots = [];
    $askQuestion.textContent = q.question;
    $askContext.textContent = q.context || "";
    // A popup After Effects shows (the service's popup watcher): titled so, with its screenshot.
    var fromPopup = q.source === "popup";
    if ($askTitle) $askTitle.textContent = fromPopup ? "After Effects asks" : "Claude asks";
    if ($askImage) {
      // A popup's screenshot file is rewritten for each popup behind the same window: never the cached copy.
      if (q.image_path) delete imageCache[q.image_path];
      var shot = q.image_path ? imageDataUrl(q.image_path) : null;
      if (shot) {
        $askImage.src = shot;
        $askImage.hidden = false;
      } else {
        $askImage.removeAttribute("src");
        $askImage.hidden = true;
      }
    }
    while ($askOptions.firstChild) $askOptions.removeChild($askOptions.firstChild);
    for (var i = 0; i < q.options.length; i++) {
      $askOptions.appendChild(buildOption(q, q.options[i]));
    }
    $askOther.value = "";
    $askOther.hidden = !q.allow_other;
    $askStatus.textContent = "";
    renderEditor();
    $ask.hidden = false;
    document.body.classList.add("asking");
    relayout();
    $ask.classList.remove("ask-new");
    void $ask.offsetWidth; // restart the flash animation
    $ask.classList.add("ask-new");
    logUi("", (fromPopup ? "" : "Claude asks: ") + q.question);
    refreshAskState();
    startPreviews();
  }

  function hideAsk() {
    stopPreviews();
    currentAsk = null;
    askCurve = null;
    if ($ask) $ask.hidden = true;
    if (typeof document !== "undefined") document.body.classList.remove("asking");
    relayout();
  }

  function pollAsks() {
    if (askPollInFlight || !$ask) return;
    // Questions on the port may belong to another After Effects (or to one not known yet): never show them.
    if (controlsLocked()) {
      if (currentAsk) hideAsk();
      return;
    }
    askPollInFlight = true;
    requestService("GET", "/ask", function (err, statusCode, body) {
      askPollInFlight = false;
      if (controlsLocked()) {
        if (currentAsk) hideAsk();
        return;
      }
      if (err || statusCode !== 200 || !body || body.ok !== true) return;
      var qs = Array.isArray(body.questions) ? body.questions : [];
      if (qs.length === 0) {
        if (currentAsk) hideAsk();
        return;
      }
      if ($askMore) $askMore.textContent = qs.length > 1 ? "+" + (qs.length - 1) + " more" : "";
      if (!currentAsk || currentAsk.id !== qs[0].id) {
        showAsk(qs[0]);
      }
    });
  }

  function sendAnswer(dismissed) {
    if (!currentAsk || askSending) return;
    if (controlsLocked()) {
      hideAsk();
      return;
    }
    var q = currentAsk;
    var body = { id: q.id };
    if (dismissed) {
      body.dismissed = true;
    } else {
      body.choice_ids = askSelected.slice();
      var other = $askOther && !$askOther.hidden ? $askOther.value.trim() : "";
      if (other) body.other = other;
      if (q.kind === "ease" && askCurve) body.curve = askCurve.slice();
    }
    askSending = true;
    $askStatus.textContent = "";
    refreshAskState();
    requestService("POST", "/ask/answer", body, function (err, statusCode, resp) {
      askSending = false;
      if (err || statusCode !== 200 || !resp || resp.ok !== true) {
        var msg = resp && resp.error && resp.error.message
          ? resp.error.message
          : (err ? err.message : "HTTP " + statusCode);
        $askStatus.textContent = msg;
        refreshAskState();
        if (msg === "already answered" || msg === "unknown question") {
          hideAsk();
          pollAsks();
        }
        return;
      }
      logUi("ok", dismissed ? "Skipped the question" : "Answer sent");
      hideAsk();
      pollAsks();
    });
  }

  function bindAskActions() {
    if (!$ask) return;
    $askSend.addEventListener("click", function () { sendAnswer(false); });
    $askDismiss.addEventListener("click", function () { sendAnswer(true); });
    $askOther.addEventListener("input", refreshAskState);
    $askOther.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && !$askSend.disabled) sendAnswer(false);
    });
    document.addEventListener("mousemove", onDragMove);
    document.addEventListener("mouseup", function () { dragHandle = -1; });
  }

  // ---------- Lifecycle & Boot ----------
  var pollTimer = null;

  function tick() {
    refreshTokenFromDisk();
    pollServiceLog();
    if (statsDirty) renderStats();
    pollHealth();
    pollAsks();
    relayout();
  }

  function shutdown() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    stopPreviews();
  }

  // ---------- Update from the latest GitHub release ----------
  // Checks once at start-up and on "Check for updates". "Update" downloads the
  // release's .zxp to Downloads, checks its SHA256, and opens it, so the ZXP
  // installer that is registered for .zxp installs it. AE then needs a restart.
  // A dev install (panel/ junctioned into CEP) never updates this way: an installer
  // could delete through the junction into the repo.
  var $updateBar = el("update-bar");
  var $updateTitle = el("update-title");
  var $updateStatus = el("update-status");
  var $updateBtn = el("update-btn");
  var $updateNotes = el("update-notes");
  var $updateCheckBtn = el("update-check-btn");
  var latestRelease = null;
  var updating = false;
  var UPDATE_FIRST_CHECK_MS = 8000;

  function setUpdateStatus(text, isErr) {
    if (!$updateStatus) return;
    $updateStatus.textContent = text || "";
    $updateStatus.classList.toggle("err", !!isErr);
  }

  function isDevInstall() {
    try {
      return fs.lstatSync(common.resolveExtensionDir(host)).isSymbolicLink();
    } catch (e) {
      return false;
    }
  }

  // GET with redirects (release downloads redirect to GitHub's object store).
  function httpsGet(url, onResponse, onError, hops) {
    hops = hops || 0;
    var req = https.get(url, {
      headers: { "User-Agent": "chroma-ae-mcp/" + common.PANEL_VERSION, "Accept": "application/vnd.github+json" },
      timeout: 20000
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) {
        res.resume();
        httpsGet(res.headers.location, onResponse, onError, hops + 1);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        onError(new Error("GitHub answered " + res.statusCode));
        return;
      }
      onResponse(res);
    });
    req.on("timeout", function () { req.destroy(new Error("timed out")); });
    req.on("error", onError);
  }

  function checkForUpdate(manual) {
    if ($updateCheckBtn) {
      $updateCheckBtn.disabled = true;
      $updateCheckBtn.textContent = "Checking…";
    }
    function done(label) {
      if (!$updateCheckBtn) return;
      $updateCheckBtn.disabled = false;
      $updateCheckBtn.textContent = label || "Check for updates";
      if (label) setTimeout(function () { $updateCheckBtn.textContent = "Check for updates"; }, 4000);
    }
    httpsGet(common.RELEASES_API, function (res) {
      var body = "";
      res.setEncoding("utf8");
      res.on("data", function (d) { body += d; });
      res.on("end", function () {
        var rel = null;
        try { rel = common.parseLatestRelease(JSON.parse(body)); } catch (e) {}
        if (!rel) {
          if (manual) {
            logUi("warn", "Update check: the latest release has no installable .zxp");
            setSettingsStatus("No update found");
          }
          done(manual ? "No update found" : "");
          return;
        }
        if (common.compareVersions(rel.version, common.PANEL_VERSION) > 0) {
          showUpdate(rel);
          if (manual) setSettingsStatus("Update available: v" + rel.version);
          done("");
        } else {
          if (manual) {
            logUi("ok", "Up to date (v" + common.PANEL_VERSION + ")");
            setSettingsStatus("Up to date (v" + common.PANEL_VERSION + ")");
          }
          done(manual ? "Up to date" : "");
        }
      });
    }, function (err) {
      if (manual) {
        logUi("warn", "Update check failed: " + err.message);
        setSettingsStatus("Update check failed", true);
      }
      done(manual ? "Check failed" : "");
    });
  }

  function showUpdate(rel) {
    latestRelease = rel;
    if (!$updateBar) return;
    $updateTitle.textContent = "v" + rel.version + " is out";
    if (isDevInstall()) {
      $updateBtn.hidden = true;
      setUpdateStatus("Dev install: update with git pull.");
    } else {
      $updateBtn.hidden = false;
      setUpdateStatus("You have v" + common.PANEL_VERSION + ".");
    }
    $updateBar.hidden = false;
    relayout();
  }

  function downloadDir() {
    var dl = path.join(os.homedir(), "Downloads");
    try {
      if (fs.statSync(dl).isDirectory()) return dl;
    } catch (e) {}
    return path.dirname(paths.logPath);
  }

  function openFile(file) {
    var cmd = process.platform === "win32" ? "explorer.exe" : "open";
    var child = childProcess.spawn(cmd, [file], { detached: true, stdio: "ignore" });
    child.on("error", function () {});
    child.unref();
  }

  function runUpdate() {
    var rel = latestRelease;
    if (!rel || updating) return;
    if (!rel.sha256) {
      setUpdateStatus("The release has no SHA256 to check against.", true);
      logUi("err", "Update: v" + rel.version + " has no SHA256, not installing");
      return;
    }
    updating = true;
    $updateBtn.disabled = true;
    var target = path.join(downloadDir(), rel.fileName);
    var partial = target + ".part";
    setUpdateStatus("Downloading…");
    function fail(msg) {
      updating = false;
      $updateBtn.disabled = false;
      try { fs.unlinkSync(partial); } catch (e) {}
      setUpdateStatus(msg, true);
      logUi("err", "Update: " + msg);
    }
    httpsGet(rel.url, function (res) {
      var total = parseInt(res.headers["content-length"], 10) || rel.size || 0;
      var got = 0;
      var hash = crypto.createHash("sha256");
      var out;
      try {
        out = fs.createWriteStream(partial);
      } catch (e) {
        res.resume();
        fail("Can't write " + partial);
        return;
      }
      res.on("data", function (d) {
        got += d.length;
        hash.update(d);
        if (total) setUpdateStatus("Downloading… " + Math.round((got / total) * 100) + "%");
      });
      res.on("error", function (e) { out.destroy(); fail("Download failed: " + e.message); });
      out.on("error", function (e) { fail("Can't save the file: " + e.message); });
      out.on("finish", function () {
        var sha = hash.digest("hex");
        if (sha !== rel.sha256) {
          fail("Download didn't match the release's SHA256. Nothing was installed.");
          return;
        }
        try {
          try { fs.unlinkSync(target); } catch (e) {}
          fs.renameSync(partial, target);
        } catch (e) {
          fail("Can't save " + target);
          return;
        }
        updating = false;
        $updateBtn.disabled = false;
        $updateBtn.textContent = "Open again";
        setUpdateStatus("Installer opened. Restart After Effects when it's done.");
        logUi("ok", "Update v" + rel.version + " downloaded to " + target);
        openFile(target);
      });
      res.pipe(out);
    }, function (err) {
      fail("Download failed: " + err.message);
    });
  }

  function bindUpdate() {
    if ($updateCheckBtn) $updateCheckBtn.addEventListener("click", function () { checkForUpdate(true); });
    if ($updateBtn) $updateBtn.addEventListener("click", function () {
      if ($updateBtn.textContent === "Open again" && latestRelease) {
        openFile(path.join(downloadDir(), latestRelease.fileName));
        return;
      }
      runUpdate();
    });
    if ($updateNotes) $updateNotes.addEventListener("click", function () {
      if (!latestRelease || !latestRelease.notesUrl) return;
      try {
        if (typeof cep !== "undefined" && cep.util && cep.util.openURLInDefaultBrowser) {
          cep.util.openURLInDefaultBrowser(latestRelease.notesUrl);
          return;
        }
      } catch (e) {}
      openFile(latestRelease.notesUrl);
    });
    setTimeout(function () { checkForUpdate(false); }, UPDATE_FIRST_CHECK_MS);
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", shutdown);
    window.addEventListener("unload", shutdown);
  }

  function boot() {
    setBadge("Starting", "");
    if ($badge) $badge.title = "Listening on 127.0.0.1:" + boundPort;

    if (host) {
      var env = host.getHostEnvironment();
      if (env && env.appVersion && $ae) {
        $ae.textContent = "AE " + shortVersion(env.appVersion);
      }
    }
    bindLogView();
    bindSettings();
    bindConfirm();
    bindServe();
    bindAskFirst();
    bindProjectTitle();
    resolveOwnAePid();

    refreshTokenFromDisk();
    updateSetupUi();
    bindSetupActions();
    bindDesktopAction();
    bindAskActions();
    bindDiagnostics();
    bindClearRenderLock();
    bindUpdate();
    bindRegisterToggle();
    renderRegister();
    bindCodeMode();
    bindSam();
    bindInfo();
    refreshCodeMode();
    relayout();

    tick();
    pollTimer = setInterval(tick, POLL_INTERVAL_MS);
  }

  boot();
})();
