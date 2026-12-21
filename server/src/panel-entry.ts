import type { IncomingMessage, ServerResponse } from "node:http";
import { AskStore } from "./asks.js";
import { AssetWatcher } from "./tools/ext/assets.js";
import { writeDiagnostics } from "./tools/ext/diagnostics.js";
import { aePidOf, describeBlockingDialogs, listDialogsForWatcher, markShown, respondToDialog, setOwnAePidSource, startDialogWatch } from "./tools/ext/dialogs.js";
import { instanceId, isHeadless } from "./instance.js";
import { clientRequestChannel } from "./call-context.js";
import {
  classifyRequest,
  clientLabelOf,
  bodyVersionHeaderMismatch,
  ERR_HEADER_MISMATCH,
  idOf,
  legacyBodyWithModernHeader,
  sanitizeClientLabel,
  validateModernHeaders,
} from "./mcp-modern.js";
import { PopupCenter } from "./popups.js";
import * as path from "node:path";
import { handleRpc, type JsonRpcResponse } from "./mcp-rpc.js";
import { CLIENT_HEADER, parseToolset, TOOLSET_HEADER } from "./toolsets.js";
import { PanelHost, type PanelEvalScriptFn } from "./panel-host.js";
import type { PeersFn } from "./instances.js";
import { adoptStoppedQuarantine, defaultDataDir, QuarantineStore } from "./quarantine.js";
import { SingleWriterQueue } from "./queue.js";
import { renderGate, renderGateMessage, type RenderGateInfo } from "./render-gate.js";
import { createSam2Panel, type Sam2Panel } from "./segment/sam2-panel.js";
import { createSam3Panel, type Sam3Panel } from "./segment/sam3-panel.js";
import { createSegFolderPanel, type SegFolderPanel } from "./segment/seg-folder-panel.js";
import { recoverMove, samMoveEnv } from "./segment/move.js";
import { ckMoveEnv } from "./segment/ck-move-env.js";
import { createCkPanel, type CkPanel } from "./segment/ck-panel.js";
import { shutdownSegment } from "./segment/worker.js";
import { configureAerenderStore, getDefaultAerenderRegistry, peerJobsReader, removeIdleAerenderMirror, teardownAerenderMirrorIfIdle } from "./tools/ext/aerender.js";
import { otherFolders } from "./instances.js";
import { SettingsStore } from "./settings.js";
import type { BackgroundRender } from "./tools/ext/aerender.js";
import { runningBackgroundRenders } from "./tools/ext/renderbatch.js";
import { installSessionBridgeHook, installSessionTracking } from "./tools/ext/session.js";
import type { CepBridge, ToolContext } from "./tools/common.js";

export { handleRpc, PanelHost, removeIdleAerenderMirror, type JsonRpcResponse, type PanelEvalScriptFn };

export interface CreatePanelMcpOptions {
  evalScript: PanelEvalScriptFn;
  dataDir?: string;
  /**
   * Where this service's own files go (default dataDir): the one folder for session state, in-flight ops,
   * quarantine, aerender and render-queue job records, render batches and segment jobs. The service passes
   * `<dataDir>/instances/<id>` in a fleet instance, `<dataDir>/ports/<port>` for a service that walked to
   * another port, else dataDir. The files it shares with the others stay in dataDir.
   */
  runtimeDir?: string;
  /** The pid of the After Effects process this service runs in, when the service found it (null: unknown). */
  aePid?: number | null;
  /**
   * The other service folders of dataDir (panel/client/common.js listServiceFolders): the root and ports/* only.
   * Absent: no sharing. Ignored in a fleet instance (instance.ts instanceId): a fleet instance is nobody's peer.
   */
  peers?: PeersFn;
  log?: (level: string, msg: string) => void;
  cep?: CepBridge;
  /** Start the asset watcher's timer (default true; tests turn it off). */
  watchAssets?: boolean;
  /** The service's own state for ae_diagnostics (versions, eval queue, log paths). */
  serviceInfo?: () => Record<string, unknown>;
  /** Track what the user changes between the agent's writes (ae_session_changes). Default true. */
  sessionTracking?: boolean;
  /**
   * Watch After Effects' popups as they appear (popups.ts): press a one-button popup our own operation raised,
   * ask in the chat (never in the panel) about other popups of ours, leave the rest to the user, and report on
   * the next tool result. Default false; the service turns it on.
   */
  watchPopups?: boolean;
}

export interface HttpRequestLike {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  on?: (event: string, listener: (...args: any[]) => void) => unknown;
}

export interface HttpResponseLike {
  statusCode?: number;
  writableEnded?: boolean;
  setHeader?: (name: string, value: string) => void;
  writeHead?: (statusCode: number, headers?: Record<string, string>) => void;
  /** For the event-stream reply (progress notifications). */
  write?: (chunk: string) => unknown;
  end: (body?: string) => void;
  /** 'close' fires when the connection ends; a modern client cancels a tools/call by closing it. */
  on?: (event: string, listener: (...args: any[]) => void) => unknown;
}

function sendResponse(
  res: HttpResponseLike,
  statusCode: number,
  headers: Record<string, string>,
  body: string
): void {
  if (res.writableEnded) return;
  res.statusCode = statusCode;
  if (typeof res.setHeader === "function") {
    for (const [k, v] of Object.entries(headers)) {
      res.setHeader(k, v);
    }
  } else if (typeof res.writeHead === "function") {
    res.writeHead(statusCode, headers);
  }
  res.end(body);
}

function readRequestBody(req: HttpRequestLike): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (typeof req.on !== "function") {
      resolve("");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      );
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err: unknown) => {
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

export function createPanelMcp(opts: CreatePanelMcpOptions): {
  handleHttp: (
    req: IncomingMessage | HttpRequestLike,
    res: ServerResponse | HttpResponseLike,
    bodyText?: string
  ) => Promise<void>;
  ctx: ToolContext;
  host: PanelHost;
  /** Questions for the panel: service.js serves them on GET /ask and POST /ask/answer. */
  asks: AskStore;
  assetWatcher: AssetWatcher;
  /** Stops what keeps running on its own (the asset watcher's evalScript polling); the service calls it when it shuts down. */
  stop: () => void;
  /** For the panel's Save diagnostics button (POST /admin/diagnostics). */
  saveDiagnostics: () => Promise<{ path: string; summary: Record<string, unknown> }>;
  /** The render gate while it is shut (ae_render_queue_render), with the message tools get; null when open. service.js refuses POST /eval and shows the panel's "Clear render lock" button from it. */
  renderLock: () => { info: RenderGateInfo; message: string } | null;
  /** The user's way out of a render gate that will not lift (the panel's button). Returns the cleared gate, or null when it was open. */
  clearRenderLock: () => RenderGateInfo | null;
  /**
   * The background aerender jobs this server is running (ae_aerender_start, render batches), and each render batch it drives
   * that is between two items (job_id null, batch_id set). They hold no evalScript and no render gate, so After Effects
   * still answers; service.js reports them on /health so a fleet does not restart or stop the instance under them. Empty
   * when none run.
   */
  backgroundRenders: () => BackgroundRender[];
  /** The panel's "Ask first" button (GET / POST /admin/plan): whether ae_plan asks the user before a task. */
  planSettings: () => { ask_first: boolean };
  setAskFirst: (on: boolean) => { ask_first: boolean };
  /** The settings menu's SAM section, SAM 2.1 and the runtime (GET / POST /admin/sam2): the person's own Install, Cancel, Remove and folder. */
  sam2: Sam2Panel;
  /** The settings menu's SAM section, SAM 3 (GET / POST /admin/sam3): install and remove are the person's alone. */
  sam3: Sam3Panel;
  /** The folder line under the AI models (GET / POST /admin/segfolder): Change, Move, Use the default, and a running move's progress. */
  segFolder: SegFolderPanel;
  /** The settings menu's AI models section, CorridorKey's row (GET / POST /admin/corridorkey): install and remove are the person's alone. */
  ck: CkPanel;
} {
  const resolvedDataDir = opts.dataDir ?? defaultDataDir();
  // Files about this one running After Effects (quarantine, session state, job records): its own folder.
  const runtimeDir = opts.runtimeDir ?? resolvedDataDir;
  // A fleet instance is nobody's peer: it scans no sibling folders and takes over nobody's files.
  const peers: PeersFn | undefined = instanceId() !== null ? undefined : opts.peers;
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(
    path.join(runtimeDir, "quarantine.json")
  );
  // This service's aerender jobs (and the render batches beside them) live in its own folder; the peers' are read, never written.
  configureAerenderStore({ jobsFile: path.join(runtimeDir, "renders", "jobs.json"), peerJobs: peers ? peerJobsReader(peers, runtimeDir) : undefined });
  // A mirror an earlier run left (it was ended while a job ran) goes now, not at the first aerender call. Only with an
  // explicit data folder (the panel always gives one), so a bare call never reaches into the default folder.
  if (opts.dataDir !== undefined) {
    removeIdleAerenderMirror(runtimeDir);
    // The job registry is made now, not at the first aerender call: a job an earlier run of this service left rendering
    // (a reload mid-render) then counts on /health (backgroundRenders) from the start, so the fleet refuses a restart
    // or a stop without force under it. It only reads jobs.json.
    getDefaultAerenderRegistry();
  }
  // Uncertain writes left by a service that is gone move here, so they are not forgotten.
  try {
    adoptStoppedQuarantine(quarantine, otherFolders(peers, runtimeDir));
  } catch {
    // Bookkeeping only.
  }
  const host = new PanelHost({
    evalScript: opts.evalScript,
    queue,
    quarantine,
    describeDialogs: describeBlockingDialogs,
    serviceInfo: opts.serviceInfo,
  });
  const ctx: ToolContext = {
    bridge: host,
    queue,
    quarantine,
    cep: opts.cep,
    // settings.json is shared. asset_watch stays in memory in a fleet instance and in a service on another port (its own
    // runtime folder): watching that one After Effects' project folder must not switch the watcher on in the others.
    settings: new SettingsStore(path.join(resolvedDataDir, "settings.json"), {
      assetWatchInMemory: instanceId() !== null || path.resolve(runtimeDir) !== path.resolve(resolvedDataDir),
    }),
    asks: new AskStore(),
    dataDir: resolvedDataDir,
    ...(opts.runtimeDir ? { runtimeDir: opts.runtimeDir } : {}),
    peers,
    serviceInfo: opts.serviceInfo,
    log: opts.log,
  };

  // After a render call timed out the gate stays shut until the panel service has nothing in flight again.
  renderGate.setIdleProbe(() => {
    const info = opts.serviceInfo?.();
    return info !== undefined && "inFlight" in info && info.inFlight === null;
  });

  // What the user changed between the agent's writes, and a write-ahead record
  // so a write cut short by an AE crash is reported rather than retried.
  if (opts.sessionTracking !== false) {
    try {
      // The render jobs it lists are this service's own: the file configureAerenderStore gave the registry (a service on
      // another port keeps it in ports/<port>/; the default path only knows fleet instances).
      installSessionTracking({ dataDir: resolvedDataDir, runtimeDir, peers, quarantine, rendersJobsFile: path.join(runtimeDir, "renders", "jobs.json") });
      installSessionBridgeHook(host);
    } catch (err) {
      opts.log?.("WARN", `Session tracking is off: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const log = opts.log;
  // Polls only while ae_import_assets { watch: true } has turned it on.
  const assetWatcher = new AssetWatcher(ctx, { log });
  if (opts.watchAssets !== false) assetWatcher.start();

  // Popups are read, watched and answered only in this service's After Effects (null: every AfterFX, as before).
  // The pid comes from the service's own instance info (found by the Dynamic Link check, which can finish after
  // this call), else from the fixed aePid option. One mechanism: dialogs.ts ownAePid().
  const fixedAePid = typeof opts.aePid === "number" && opts.aePid > 0 ? opts.aePid : null;
  setOwnAePidSource(() => aePidOf(opts.serviceInfo?.()) ?? fixedAePid);
  const popups = new PopupCenter({
    headless: isHeadless(),
    list: listDialogsForWatcher,
    markShown,
    respond: respondToDialog,
    clientChannel: clientRequestChannel,
    log,
  });
  ctx.popups = popups;
  if (opts.watchPopups === true) popups.start((onChange) => startDialogWatch(onChange, log));

  const warnedToolsets = new Set<string>();

  async function handleHttp(
    req: IncomingMessage | HttpRequestLike,
    res: ServerResponse | HttpResponseLike,
    bodyText?: string
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();

    if (method !== "POST") {
      sendResponse(
        res,
        405,
        {
          Allow: "POST",
          "Content-Type": "application/json",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: "Method Not Allowed. Use POST /mcp.",
          },
        })
      );
      return;
    }

    let rawBody: string;
    if (typeof bodyText === "string") {
      rawBody = bodyText;
    } else {
      try {
        rawBody = await readRequestBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (log) log("err", `MCP HTTP body read error: ${msg}`);
        sendResponse(
          res,
          400,
          { "Content-Type": "application/json" },
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32700,
              message: `Parse error: ${msg}`,
            },
          })
        );
        return;
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      if (log) log("warn", "MCP received invalid JSON body");
      sendResponse(
        res,
        200,
        { "Content-Type": "application/json" },
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error",
          },
        })
      );
      return;
    }

    // The stdio relay sends X-Chroma-Toolset on every request (the service is stateless).
    // Only "full" gives the full list; a missing header, "core", and any other value give the core list.
    const headerValue = req.headers?.[TOOLSET_HEADER];
    const choice = parseToolset(headerValue);
    if (choice.invalid) {
      const shown = String(Array.isArray(headerValue) ? headerValue[0] : headerValue).slice(0, 40);
      if (!warnedToolsets.has(shown)) {
        warnedToolsets.add(shown);
        log?.("warn", `Unknown toolset "${shown}" in X-Chroma-Toolset; serving the core tool list`);
      }
    }
    // Which MCP revision a single request speaks (mcp-modern.ts). A malformed modern request, or a
    // modern-only method without its _meta, is answered here with a 400; the legacy path is untouched.
    const single = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    // A 2026-07-28 POST body is a single message ("Sending Messages"): a batch holding a 2026-07-28 request would
    // skip every header rule, so the whole POST is refused. Legacy batches are served as before.
    if (Array.isArray(parsed) && parsed.some((item) => classifyRequest(item).era === "modern")) {
      sendResponse(
        res,
        400,
        { "Content-Type": "application/json" },
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: a 2026-07-28 request must be the only message in its POST body, not part of a JSON-RPC batch" } })
      );
      return;
    }
    // "Protocol Version Header": the header must equal the body's _meta version, whatever that value is; this is
    // checked before the version itself is judged (so an unknown body version with a mismatching header is -32020).
    const versionMismatch = single && single.id !== undefined ? bodyVersionHeaderMismatch(req.headers, single) : null;
    if (versionMismatch !== null) {
      sendResponse(
        res,
        400,
        { "Content-Type": "application/json" },
        JSON.stringify({ jsonrpc: "2.0", id: idOf(single as Record<string, unknown>), error: { code: ERR_HEADER_MISMATCH, message: versionMismatch } })
      );
      return;
    }
    const era = classifyRequest(single);
    if (era.era === "error") {
      sendResponse(res, era.httpStatus, { "Content-Type": "application/json" }, JSON.stringify(era.response));
      return;
    }
    const isRequest = !!single && typeof single.method === "string" && single.method.length > 0 && single.id !== undefined;
    let headerProblem: string | null = null;
    if (era.era === "modern" && single) {
      const check = validateModernHeaders(req.headers, { method: String(single.method), params: single.params }, era.version);
      if (!check.ok) headerProblem = check.message;
    } else if (isRequest) {
      headerProblem = legacyBodyWithModernHeader(req.headers);
    }
    if (headerProblem !== null) {
      sendResponse(
        res,
        400,
        { "Content-Type": "application/json" },
        JSON.stringify({ jsonrpc: "2.0", id: idOf(single as Record<string, unknown>), error: { code: ERR_HEADER_MISMATCH, message: headerProblem } })
      );
      return;
    }
    const modern = era.era === "modern";

    const clientHeader = req.headers?.[CLIENT_HEADER];
    // The header wins; a modern request without it is labelled by its _meta clientInfo.name.
    const client =
      sanitizeClientLabel(String(Array.isArray(clientHeader) ? clientHeader[0] : clientHeader ?? "")) || (era.era === "modern" ? clientLabelOf(era) : "");
    // A tools/call that asks for progress (_meta.progressToken) from a client that takes an event stream is
    // answered as one: a notifications/progress event per After Effects eval, then the result. Everything
    // else stays a single JSON reply.
    const accept = String(req.headers?.accept ?? "");
    const p = parsed as { method?: unknown; params?: { _meta?: { progressToken?: unknown } } };
    const isCall = !!p && !Array.isArray(parsed) && p.method === "tools/call";
    const token = isCall ? p.params?._meta?.progressToken : undefined;
    // The relay says the client handles elicitation/create; a call can then ask it questions on its stream.
    // Revision 2026-07-28 has no server-to-client requests, so the header is ignored for it.
    const elicitHeader = req.headers?.["x-chroma-elicitation"];
    const elicitation = !modern && isCall && String(Array.isArray(elicitHeader) ? elicitHeader[0] : elicitHeader ?? "") === "1";
    // Streamable HTTP "Cancellation": a modern client cancels a call by closing the connection. The hook cancels
    // exactly this call (not whichever call shares its client label and id). The call is only marked; it stops at
    // its next safe point (an eval already sent to After Effects is never abandoned).
    let cancelThisCall: ((reason: string) => void) | null = null;
    let closedEarly = false;
    const onCallStart =
      modern && isCall
        ? (cancel: (reason: string) => void) => {
            cancelThisCall = cancel;
            if (closedEarly) cancel("the client closed the connection");
          }
        : undefined;
    if (onCallStart && typeof res.on === "function") {
      res.on("close", () => {
        if (res.writableEnded) return;
        closedEarly = true;
        if (cancelThisCall) cancelThisCall("the client closed the connection");
      });
    }
    if ((typeof token === "string" || typeof token === "number" || elicitation) && /text\/event-stream/i.test(accept) && typeof res.write === "function" && typeof res.setHeader === "function") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      // 2026-07-28 streamable HTTP: SHOULD, so proxies do not hold the progress events back.
      if (modern) res.setHeader("X-Accel-Buffering", "no");
      const event = (msg: unknown) => {
        if (!res.writableEnded) res.write?.(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
      };
      const streamed = await handleRpc(parsed, ctx, { toolset: choice.toolset, client: client || undefined, notify: event, elicitation, ...(onCallStart ? { onCallStart } : {}) });
      if (streamed) event(streamed);
      if (!res.writableEnded) res.end();
      return;
    }
    const rpcResponse = await handleRpc(parsed, ctx, { toolset: choice.toolset, client: client || undefined, ...(onCallStart ? { onCallStart } : {}) });

    if (
      rpcResponse === null ||
      (Array.isArray(rpcResponse) && rpcResponse.length === 0)
    ) {
      if (!res.writableEnded) {
        res.statusCode = 202;
        res.end("");
      }
      return;
    }

    // A modern request for a method this revision lacks (initialize, ping, ...) is a 404; every other answer,
    // errors included, is a 200 so a dual-era client never mistakes it for a legacy server.
    const notFound = modern && !Array.isArray(rpcResponse) && "error" in rpcResponse && rpcResponse.error.code === -32601;
    sendResponse(
      res,
      notFound ? 404 : 200,
      { "Content-Type": "application/json" },
      JSON.stringify(rpcResponse)
    );
  }

  // A move of the AI models folder that a crash or a quit cut short is undone or finished now, in the background; the
  // folder line's status waits for it and says what it did.
  void recoverMove({ dataDir: resolvedDataDir, settings: ctx.settings as SettingsStore, log });
  const segFolder = createSegFolderPanel({ settings: ctx.settings as SettingsStore, dataDir: resolvedDataDir, envs: [samMoveEnv(), ckMoveEnv()], log });

  return {
    handleHttp,
    ctx,
    host,
    asks: ctx.asks as AskStore,
    assetWatcher,
    stop: () => {
      assetWatcher.stop();
      popups.stop();
      // The segmentation helper and a running ae_segment_setup install (on Windows uv and Python outlive Node).
      shutdownSegment();
      teardownAerenderMirrorIfIdle();
    },
    saveDiagnostics: () => writeDiagnostics(ctx, opts.serviceInfo?.()),
    renderLock: () => {
      const info = renderGate.active();
      return info ? { info, message: renderGateMessage(info) } : null;
    },
    clearRenderLock: () => renderGate.clear(),
    backgroundRenders: () => runningBackgroundRenders(),
    planSettings: () => ({ ask_first: (ctx.settings as SettingsStore).get().plan.ask_first }),
    setAskFirst: (on: boolean) => ({ ask_first: (ctx.settings as SettingsStore).updatePlan({ ask_first: on }).plan.ask_first }),
    sam2: createSam2Panel({ settings: ctx.settings as SettingsStore, dataDir: resolvedDataDir, log }),
    sam3: createSam3Panel({ settings: ctx.settings as SettingsStore, dataDir: resolvedDataDir, log }),
    segFolder,
    ck: createCkPanel({ settings: ctx.settings as SettingsStore, dataDir: resolvedDataDir, log }),
  };
}
