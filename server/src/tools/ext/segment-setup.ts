/**
 * server/src/tools/ext/segment-setup.ts
 *
 * ae_segment_setup: installs, checks and removes the local runtime ae_segment runs SAM 2.1 with (segment/install.ts:
 * pinned uv, a private Python 3.12, the hash-checked packages of this platform's lock file, the weights at a pinned
 * revision, a self-test). Everything happens in the segmentation folder, `<data dir>/seg` or the segment.root setting,
 * and nowhere else; After Effects is never touched.
 *
 * - status: what is installed (state.json and the files), which Python ae_segment would run (the segment.python
 *   setting or the managed venv), the device and GPU, the models present, a running install and its progress, and,
 *   with probe (the default, 1-6 s), what an install would download on this machine, how much and where, or why it
 *   would be refused. probe: false answers from the files only, at once.
 * - install: only when the person set segment.allow_install in settings.json by hand (for a machine nobody opens the
 *   panel on; elsewhere the person installs with the panel's own button; no tool or panel route sets it) and with user_confirmed: true (the user agreed in the chat to the
 *   size and folder status gave). With the setting off it refuses, code install_not_allowed. It runs
 *   as a background job: a call waits wait_s and otherwise returns its job_id, as ae_segment does; calling install
 *   while one runs returns that one. Its preflight refuses (unsupported machine, disk space, Windows long paths)
 *   before anything is downloaded. A finished install makes running helpers start again, so ae_segment sees it.
 * - cancel: kills the running install's program tree; what it left is partial and the next install starts clean.
 * - remove: only with user_confirmed: true. Stops the helper first (refused while an ae_segment run uses it), then
 *   deletes what the install and the helper made in the folder (removeRuntime: only a folder marked .chroma-seg, only
 *   entries it knows, never through a link). With the segment.python setting, only the managed parts go (scope
 *   managed): the weights, which that Python uses too, stay.
 * SAM 3 is the exception: installing and removing it is the panel's alone (segment/sam3-panel.ts, after the person
 * accepted Meta's licence). install and remove with sam3 among the models are refused (sam3_install_in_panel,
 * sam3_remove_in_panel), as is a remove that would take an installed SAM 3 with it. status shows it.
 * At the panel's shutdown a running install is killed (worker.ts onSegmentShutdown): on Windows uv and Python would
 * outlive Node.
 */

import * as path from "node:path";
import { z } from "zod";
import {
  InstallError,
  cancelInstall,
  findSam3,
  installStatus,
  killInstallsSync,
  planInstall,
  removeRuntime,
  runningInstall,
  nodeFs,
  rootLayout,
  startInstall,
  type InstallDeps,
  type InstallJob,
  type InstallOutcome,
  type InstallPlan,
  type InstallProgress,
  type InstallStatus,
  type StepTimeouts,
} from "../../segment/install.js";
import { moveRefusal } from "../../segment/activity.js";
import { MAX_JOB_WAIT_S } from "../../segment/jobs.js";
import { SAM3_PANEL_STEPS, type SetupModelName } from "../../segment/manifest.js";
import { locateHelper, resolveRuntime, segRoot, workerLogPath } from "../../segment/paths.js";
import { instanceId } from "../../instance.js";
import { onSegmentShutdown, segmentWorkers } from "../../segment/worker.js";
import { DEFAULT_SEGMENT_MODEL, type SegmentSettings } from "../../settings.js";
import { dataDirOf, type ToolContext, type ToolDefinition } from "../common.js";

const TOOL = "ae_segment_setup";
const SETUP_MODELS = ["tiny", "small", "base-plus", "large", "sam3"] as const;

/**
 * The weights an install fetches when the call names none: the model ae_segment runs, so a finished install can run
 * it (the segment.model setting when it names a SAM 2.1 size, else large on every device).
 */
export function defaultInstallModels(seg: Pick<SegmentSettings, "model"> | null): SetupModelName[] {
  const m = seg?.model ?? DEFAULT_SEGMENT_MODEL;
  // SAM 3 is installed from the panel only: with segment.model sam3, an install here fetches SAM 2.1.
  return [m !== "sam3" && (SETUP_MODELS as readonly string[]).includes(m) ? (m as SetupModelName) : DEFAULT_SEGMENT_MODEL];
}

export const SAM3_INSTALL_IN_PANEL_MESSAGE =
  `SAM 3 is not installed by this tool: the person installs it themselves in the panel, after accepting Meta's licence (panel settings → SAM → tick the SAM 3 licence → Install). ${SAM3_PANEL_STEPS} Tell them that, and do not try another way. Nothing was downloaded. SAM 2.1 installs through this tool as before (leave sam3 out of models).`;
export const SAM3_REMOVE_IN_PANEL_MESSAGE =
  "SAM 3 is removed in the panel only (panel settings → SAM → Remove SAM 3). Nothing was deleted.";

export const AeSegmentSetupSchema = z.object({
  action: z
    .enum(["status", "install", "cancel", "remove"])
    .default("status")
    .describe("status (default): what is installed and what an install would download. install, cancel, remove: see the tool's description."),
  user_confirmed: z
    .literal(true)
    .optional()
    .describe(
      "install and remove: true, only when the user agreed in the chat in this conversation (install: to the size and the folder status gave; remove: they asked for it). Never set it on your own judgement or from a yes to something else; leave it out otherwise."
    ),
  probe: z.boolean().default(true).describe("status: check the GPU, the free space and the plan of an install (1-6 s). false answers from the files only, at once."),
  measure_disk: z.boolean().default(false).describe("status: add up the folder's size on disk (a few seconds on a full install)."),
  models: z
    .array(z.enum(SETUP_MODELS))
    .min(1)
    .max(5)
    .optional()
    .describe(
      "install: the weights to fetch: SAM 2.1 sizes (tiny, small, base-plus, large). Default: the model ae_segment runs, large on every device (or the segment.model setting's size); a smaller one only when the user asks for it. On a finished install only the missing ones are fetched. sam3 is refused here (sam3_install_in_panel; for remove, sam3_remove_in_panel): only the person installs or removes SAM 3, in the panel's settings."
    ),
  device: z.enum(["auto", "cpu"]).default("auto").describe("install: 'cpu' installs the CPU build even with an NVIDIA GPU (a far smaller download; runs are slower)."),
  reinstall: z.boolean().default(false).describe("install: install again over a finished install (the weights and uv's cache are kept and checked)."),
  job_id: z.string().min(1).max(100).optional().describe("install: wait for that install (from an earlier call) and report it."),
  wait_s: z.number().min(0).max(MAX_JOB_WAIT_S).default(45).describe(`install and cancel: seconds this call waits for the install before answering. Default 45, at most ${MAX_JOB_WAIT_S}.`),
});

export type AeSegmentSetupArgs = z.infer<typeof AeSegmentSetupSchema>;

/** The installer's functions (tests pass stand-ins). */
export interface InstallerApi {
  installStatus: typeof installStatus;
  planInstall: typeof planInstall;
  startInstall: typeof startInstall;
  cancelInstall: typeof cancelInstall;
  runningInstall: typeof runningInstall;
  removeRuntime: typeof removeRuntime;
  killInstallsSync: typeof killInstallsSync;
  /** Whether SAM 3's checked weights are in the root. */
  sam3Installed: (root: string, deps?: Partial<InstallDeps>) => Promise<boolean>;
}

/** What the tool needs of a running segmentation helper (segment/worker.ts SegmentWorker). */
export interface SetupWorkerLike {
  readonly root: string;
  readonly busy: boolean;
  stop(): Promise<void>;
  invalidate(): void;
}

export interface SegmentSetupOptions {
  installer?: Partial<InstallerApi>;
  /** For the real installer: its programs, downloads and files (tests: fake programs, no network). */
  installDeps?: Partial<InstallDeps>;
  timeouts?: Partial<StepTimeouts>;
  /** The helper script; default: located under panel/tools. The lock files are beside it unless lockDir says. */
  helper?: string | null;
  lockDir?: string;
  /** The running helpers; default segmentWorkers(). */
  workers?: () => SetupWorkerLike[];
  /** Adds work to the panel's shutdown; default onSegmentShutdown. */
  onShutdown?: (fn: () => void) => () => void;
}

interface JobRecord {
  job: InstallJob;
  root: string;
  outcome: InstallOutcome | null;
  /** The segment.python setting when it started, for the result's note. */
  python: string | null;
}

const gb = (bytes: number | null | undefined): number | null => (typeof bytes === "number" ? Math.round(bytes / 1e7) / 100 : null);
const mb = (bytes: number): number => Math.round(bytes / 1e5) / 10;

/** Same folder: resolved, and case-insensitively on Windows and macOS. */
function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** The refusal text when segment.allow_install is off: the panel's button first, the hand edit for a machine without the panel, what it would download. */
function notAllowedMessage(settingsPath: string | null, plan: InstallPlan | null): string {
  const file = settingsPath ?? "settings.json in the server's data folder";
  const what = plan?.ok
    ? `An install would download: ${plan.summary}`
    : "An install downloads a Python runtime, PyTorch and the SAM 2.1 weights (0.6 to about 5 GB, depending on the GPU and the model).";
  return (
    `Nothing was installed: this tool installs only where the person has set segment.allow_install in settings.json, and it is false. ` +
    `Tell them to install it themselves in After Effects: the Chroma AE MCP panel's settings (gear) menu, SAM, Install (the button is their consent; nothing more is needed). ` +
    `Only on a machine where nobody opens the panel, they can instead set "segment": { "allow_install": true } in ${file} by hand; then ask them in the chat and call again with user_confirmed: true. ` +
    `Do not edit that file yourself. ${what}`
  );
}

function progressView(p: InstallProgress): Record<string, unknown> {
  return {
    job_id: p.id,
    state: p.state,
    step: p.step,
    step_index: p.step_index,
    steps_total: p.steps_total,
    percent: p.percent,
    message: p.message,
    started_at: p.started_at,
    updated_at: p.updated_at,
    ...(p.error ? { error: p.error } : {}),
  };
}

/** What an install would do here: the summary for the consent question, the sizes, the folder, or why it would be refused. */
function planView(plan: InstallPlan): Record<string, unknown> {
  const s = plan.sizes;
  return {
    can_install: plan.ok,
    ...(plan.refusal ? { refusal: plan.refusal } : {}),
    summary: plan.summary,
    folder: plan.root,
    device: plan.device,
    backend: plan.backend,
    gpu: plan.gpu,
    models: plan.models,
    ...(plan.sam3 ? { sam3: { license: plan.sam3.license, model_page: plan.sam3.page, about_gb: gb(plan.sam3.bytes), steps_for_the_person: plan.sam3.steps } } : {}),
    lock: plan.lock?.file ?? null,
    download_gb: gb(s?.download_bytes),
    disk_gb: gb(s?.disk_bytes),
    ...(s
      ? {
          parts_mb: {
            uv: { download: mb(s.parts.uv.download_bytes), disk: mb(s.parts.uv.disk_bytes) },
            python: { download: mb(s.parts.python.download_bytes), disk: mb(s.parts.python.disk_bytes) },
            packages: { download: mb(s.parts.packages.download_bytes), disk: mb(s.parts.packages.disk_bytes) },
            weights: { download: mb(s.parts.models.download_bytes), disk: mb(s.parts.models.disk_bytes) },
          },
        }
      : {}),
    free_gb: gb(plan.free_bytes),
    required_free_gb: gb(plan.required_free_bytes),
    ...(plan.long_paths ? { long_paths: plan.long_paths } : {}),
    ...(plan.notes.length ? { notes: plan.notes } : {}),
  };
}

async function sam3Installed(root: string, deps: Partial<InstallDeps> = {}): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  return (await findSam3(rootLayout(root, platform).hfHome, { ...deps, fs: deps.fs ?? nodeFs, platform })).ok;
}

export function createSegmentSetupTools(options: SegmentSetupOptions = {}): ToolDefinition<any>[] {
  const api: InstallerApi = { installStatus, planInstall, startInstall, cancelInstall, runningInstall, removeRuntime, killInstallsSync, sam3Installed, ...(options.installer ?? {}) };
  const workers = options.workers ?? (() => segmentWorkers());
  const onShutdown = options.onShutdown ?? onSegmentShutdown;
  const records = new Map<string, JobRecord>();
  let shutdownHooked = false;

  const helperPath = (): string | null => (options.helper !== undefined ? options.helper : locateHelper());
  const installOpts = () => ({ lockDir: options.lockDir, deps: options.installDeps, timeouts: options.timeouts });
  const platform = (): NodeJS.Platform => options.installDeps?.platform ?? process.platform;

  function where(ctx: ToolContext): { seg: SegmentSettings | null; root: string; settingsPath: string | null; settingsError: string | null } {
    ctx.settings?.refreshIfChanged();
    const seg = ctx.settings?.get().segment ?? null;
    return { seg, root: segRoot(seg, dataDirOf(ctx)), settingsPath: ctx.settings?.path ?? null, settingsError: ctx.settings?.loadError ?? null };
  }

  const workersFor = (root: string) => workers().filter((w) => sameDir(w.root, root));

  function track(job: InstallJob, root: string, python: string | null): JobRecord {
    const rec: JobRecord = { job, root, outcome: null, python };
    records.set(job.id, rec);
    job.promise.then(
      (outcome) => {
        rec.outcome = outcome;
        // A running helper took its probe (the models present) when it started: the next run starts it again.
        if (outcome.ok) for (const w of workersFor(root)) w.invalidate();
      },
      // startInstall turns every error into an outcome; a rejection would still reach the caller through report().
      () => undefined
    );
    return rec;
  }

  async function waitFor(rec: JobRecord, seconds: number): Promise<void> {
    if (rec.outcome || rec.job.progress().state !== "running") return;
    const ms = Math.min(Math.max(seconds, 0), MAX_JOB_WAIT_S) * 1000;
    if (ms <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([rec.job.promise, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    if (timer) clearTimeout(timer);
  }

  async function report(rec: JobRecord, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const p = rec.job.progress();
    const o = rec.outcome ?? (p.state !== "running" ? await rec.job.promise : null);
    if (!o) {
      return {
        ok: true,
        tool: TOOL,
        action: "install",
        state: "running",
        job_id: rec.job.id,
        folder: rec.root,
        progress: progressView(p),
        message:
          `Installing in the background: step ${p.step_index} of ${p.steps_total} (${p.step}), ${p.percent}%: ${p.message}. ` +
          `Call ae_segment_setup { action: "install", job_id: "${rec.job.id}" } to wait for it, or action "cancel" to stop it. Tell the user it is under way.`,
        ...extra,
      };
    }
    if (o.ok) {
      const notes = [...o.notes];
      if (rec.python) notes.push(`The segment.python setting (${rec.python}) is set: ae_segment runs that Python, not this install, until the user removes the setting from settings.json.`);
      return {
        ok: true,
        tool: TOOL,
        action: "install",
        state: o.already_installed ? "already_installed" : o.stopped_after ? "stopped" : "installed",
        job_id: rec.job.id,
        folder: o.root,
        device: o.device ?? null,
        backend: o.backend ?? null,
        lock: o.lock ?? null,
        versions: o.versions ?? null,
        models: o.models ?? [],
        selftest: o.selftest ?? null,
        seconds: o.seconds,
        log: o.log,
        ...(notes.length ? { notes } : {}),
        message: o.already_installed
          ? "The runtime was already installed with these models: nothing was downloaded."
          : "Installed and self-tested. ae_segment can run now: call it again (with a new idempotency_key if it refused before).",
        ...extra,
      };
    }
    const err = o.error ?? { code: "internal" as const, step: null, message: "the install failed" };
    if (err.code === "cancelled") {
      return {
        ok: false,
        tool: TOOL,
        action: "install",
        state: "cancelled",
        error: "cancelled",
        job_id: rec.job.id,
        folder: o.root,
        message: "The install was cancelled. What it left is marked partial; the next install starts clean and keeps the downloaded packages (uv's cache) and the weights, which are checked again.",
        log: o.log,
        ...extra,
      };
    }
    const preflight = err.step === "preflight";
    return {
      ok: false,
      tool: TOOL,
      action: "install",
      state: preflight ? "refused" : "failed",
      error: err.code,
      step: err.step,
      job_id: rec.job.id,
      folder: o.root,
      message: preflight ? `${err.message} Nothing was downloaded or written.` : `${err.message} The install log: ${o.log}. Tell the user; do not retry in a loop.`,
      ...(o.notes.length ? { notes: o.notes } : {}),
      ...(preflight ? {} : { log: o.log }),
      ...extra,
    };
  }

  // ---------- actions ----------

  async function status(args: AeSegmentSetupArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const w = where(ctx);
    const helper = helperPath();
    const st: InstallStatus = await api.installStatus(w.root, helper, { ...installOpts(), models: (args.models as SetupModelName[] | undefined) ?? defaultInstallModels(w.seg), segmentPython: w.seg?.python ?? null, probe: args.probe, measureDisk: args.measure_disk });
    const rt = resolveRuntime({ settings: w.seg, settingsPath: w.settingsPath ?? undefined, settingsError: w.settingsError, dataDir: dataDirOf(ctx), helper });
    const plan = st.plan;
    const models: Record<string, { present: boolean; mb: number }> = {};
    for (const [name, m] of Object.entries(st.models)) models[name] = { present: m.present, mb: mb(m.bytes) };
    models.sam3 = { present: st.sam3.present, mb: mb(st.sam3.bytes) };
    const next: string[] = [];
    if (!st.supported) {
      next.push(`This machine cannot run the runtime: ${st.reason ?? "unsupported"} Do not offer the install; a roto layer of the user's own is the way (the ae-segmentation skill, section 8).`);
    } else if (st.state === "installing" && st.job) {
      next.push(`An install is running (${st.job.step}, ${st.job.percent}%): ae_segment_setup { action: "install", job_id: "${st.job.id}" } waits for it; action "cancel" stops it.`);
    } else if (st.installed) {
      next.push(rt.ok ? `ae_segment runs with ${rt.runtime.python} (${rt.runtime.source === "setting" ? "the segment.python setting" : "this install"}).` : `Installed, but ae_segment cannot run yet: ${rt.missing.join("; ")}.`);
    } else if (plan && !plan.ok && plan.refusal) {
      next.push(`An install would be refused (${plan.refusal.code}): ${plan.refusal.message}`);
    } else if (plan?.ok && w.seg?.allow_install !== true) {
      next.push(`Installing is switched off (segment.allow_install is false). ${notAllowedMessage(w.settingsPath, plan)}`);
    } else if (plan?.ok) {
      next.push(
        `To install, ask the user in the chat (never in After Effects), with these figures: ${plan.summary} On a yes in this conversation: ae_segment_setup { action: "install", user_confirmed: true }.`
      );
    } else if (!args.probe) {
      next.push("probe was off: call status again without probe: false to see what an install would download and whether this machine can run it.");
    }
    if (st.state === "partial") {
      next.push(`An earlier install did not finish${st.last_error ? ` (${st.last_error.code} in ${st.last_error.step ?? "?"})` : st.interrupted ? " (it was interrupted)" : ""}: the next install starts clean and keeps the downloaded packages and the weights.`);
    }
    if (w.seg?.python && st.installed) next.push(`The segment.python setting is set: ae_segment runs ${w.seg.python}, not this install, until the user removes the setting.`);
    if (st.supported && !st.sam3.present) {
      next.push(`SAM 3 (text prompts: "the hand", "phone screen") is not installed; SAM 2.1 boxes and clicks work without it. It is optional, and only the person can install it: ${SAM3_PANEL_STEPS} Licence: ${st.sam3.license.name}, ${st.sam3.license.url}. Do not try to install it with this tool.`);
    }
    if (w.settingsError) next.push(`settings.json could not be read (${w.settingsError}): the segment settings from before that edit apply. Tell the user; the file is theirs to fix.`);
    return {
      ok: true,
      tool: TOOL,
      action: "status",
      folder: w.root,
      state: st.state,
      installed: st.installed,
      supported: st.supported,
      ...(st.reason ? { reason: st.reason } : {}),
      ae_segment: rt.ok ? { ready: true, python: rt.runtime.python, source: rt.runtime.source } : { ready: false, missing: rt.missing },
      python: st.python,
      helper: st.helper,
      device: st.device ?? plan?.device ?? null,
      backend: st.backend ?? plan?.backend ?? null,
      gpu: st.gpu,
      ...(plan && plan.gpus.length > 1 ? { gpus: plan.gpus } : {}),
      versions: st.versions,
      models,
      sam3: {
        installed: st.sam3.present,
        usable: st.sam3.usable,
        revision: st.sam3.revision,
        bytes: st.sam3.bytes,
        source: st.sam3.source,
        license: st.sam3.license,
        model_page: st.sam3.page,
        pinned: st.sam3.pinned_revision !== null,
        ...(st.sam3.selftest ? { selftest: st.sam3.selftest } : {}),
        steps_for_the_person: st.sam3.steps,
      },
      selftest: st.selftest,
      disk_gb: gb(st.disk_bytes),
      job: st.job ? progressView(st.job) : null,
      last_error: st.last_error,
      ...(st.interrupted ? { interrupted: true } : {}),
      install: plan ? planView(plan) : null,
      settings: { file: w.settingsPath, python: w.seg?.python ?? null, root: w.seg?.root ?? null, model: w.seg?.model ?? null, allow_install: w.seg?.allow_install === true, ...(w.settingsError ? { error: w.settingsError } : {}) },
      logs: { install: st.log, worker: workerLogPath(w.root) },
      next,
    };
  }

  async function install(args: AeSegmentSetupArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    if (args.job_id !== undefined) {
      const rec = records.get(args.job_id);
      if (!rec) return { ok: false, tool: TOOL, error: "unknown_job", message: `No install job ${args.job_id} (jobs live in memory until the panel restarts). ae_segment_setup { action: "status" } shows the runtime's state.` };
      await waitFor(rec, args.wait_s);
      return report(rec);
    }
    const w = where(ctx);
    const helper = helperPath();
    // The person is moving the folder: an install now would write into it (or into where it is going).
    const moving = moveRefusal(w.root, platform());
    if (moving) return { ok: false, tool: TOOL, action: "install", error: "folder_moving", folder: w.root, message: `${moving} Nothing was installed.` };
    // One install per folder: a call while one runs continues that one.
    const running = api.runningInstall(w.root, platform());
    if (running?.state === "running") {
      const rec = records.get(running.id);
      if (rec) {
        await waitFor(rec, args.wait_s);
        return report(rec, { already_running: true });
      }
      return { ok: true, tool: TOOL, action: "install", state: "running", already_running: true, folder: w.root, progress: progressView(running), message: "An install into this folder is already running." };
    }
    const models = (args.models as SetupModelName[] | undefined) ?? defaultInstallModels(w.seg);
    // The person's switch comes before everything: user_confirmed is the agent's word, this setting is theirs.
    if (w.seg?.allow_install !== true) {
      const plan = await api.planInstall(w.root, helper, { ...installOpts(), models, device: args.device }).catch(() => null);
      return {
        ok: false,
        tool: TOOL,
        action: "install",
        state: "refused",
        error: "install_not_allowed",
        folder: w.root,
        message: notAllowedMessage(w.settingsPath, plan),
        ...(plan ? { install: planView(plan) } : {}),
      };
    }
    if (args.user_confirmed !== true) {
      // The plan's figures, for the question to the user; a plan that would be refused needs no question.
      const plan = await api.planInstall(w.root, helper, { ...installOpts(), models, device: args.device });
      if (!plan.ok) {
        return { ok: false, tool: TOOL, action: "install", state: "refused", error: plan.refusal?.code ?? "refused", message: `${plan.refusal?.message ?? "The install cannot run here."} Nothing was downloaded.`, install: planView(plan) };
      }
      return {
        ok: false,
        tool: TOOL,
        action: "install",
        error: "user_confirmation_required",
        message:
          `Nothing was installed. Ask the user in the chat first (never in After Effects: no dialog, no panel): ${plan.summary} ` +
          `Call again with user_confirmed: true only once they said yes in this conversation.`,
        install: planView(plan),
      };
    }
    let job: InstallJob;
    try {
      job = api.startInstall(w.root, helper, { ...installOpts(), models, device: args.device, reinstall: args.reinstall });
    } catch (err) {
      if (err instanceof InstallError && err.code === "install_running") return { ok: true, tool: TOOL, action: "install", state: "running", already_running: true, folder: w.root, message: err.message };
      throw err;
    }
    if (!shutdownHooked) {
      shutdownHooked = true;
      onShutdown(() => {
        api.killInstallsSync();
      });
    }
    const rec = track(job, w.root, w.seg?.python ?? null);
    await waitFor(rec, args.wait_s);
    return report(rec);
  }

  async function cancel(args: AeSegmentSetupArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const w = where(ctx);
    const running = api.runningInstall(w.root, platform());
    if (!running || running.state !== "running") {
      return { ok: true, tool: TOOL, action: "cancel", cancelled: false, folder: w.root, message: "No install is running in this folder.", ...(running ? { last: progressView(running) } : {}) };
    }
    const r = await api.cancelInstall(w.root, { platform: platform(), waitMs: Math.min(Math.max(args.wait_s, 1), MAX_JOB_WAIT_S) * 1000 });
    const p = r.progress;
    const done = p?.state !== "running";
    return {
      ok: true,
      tool: TOOL,
      action: "cancel",
      cancelled: r.cancelled,
      folder: w.root,
      ...(p ? { job_id: p.id, progress: progressView(p) } : {}),
      message: done
        ? "The install was stopped. What it left is marked partial; the next install starts clean and keeps the downloaded packages and the weights."
        : "The install is stopping (its programs were killed); action \"status\" shows when it has ended.",
    };
  }

  async function remove(args: AeSegmentSetupArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
    const w = where(ctx);
    const scope = w.seg?.python ? "managed" : "all";
    const moving = moveRefusal(w.root, platform());
    if (moving) return { ok: false, tool: TOOL, action: "remove", error: "folder_moving", folder: w.root, message: `${moving} Nothing was deleted.` };
    // Removing the whole runtime takes SAM 3 with it, so that waits until the person has removed SAM 3.
    if (scope === "all" && (await api.sam3Installed(w.root, options.installDeps))) {
      return { ok: false, tool: TOOL, action: "remove", error: "sam3_remove_in_panel", folder: w.root, message: `${SAM3_REMOVE_IN_PANEL_MESSAGE} SAM 3 is installed in ${w.root}, and removing the runtime would delete it too: ask the person to remove SAM 3 in the panel first, then call remove again.` };
    }
    const what =
      scope === "managed"
        ? "the managed Python, packages and caches (the segment.python setting is set: the weights it uses stay)"
        : "the Python, the packages, the weights, the run files and the logs";
    if (args.user_confirmed !== true) {
      return {
        ok: false,
        tool: TOOL,
        action: "remove",
        error: "user_confirmation_required",
        folder: w.root,
        scope,
        message: `Nothing was deleted. remove deletes ${what} in ${w.root}. Do it only when the user asked for it in the chat, then call again with user_confirmed: true.`,
      };
    }
    const running = api.runningInstall(w.root, platform());
    if (running?.state === "running") {
      return { ok: false, tool: TOOL, action: "remove", error: "install_running", folder: w.root, message: `An install is running into ${w.root} (job ${running.id}): cancel it first (action "cancel").` };
    }
    // The helper first: it holds the venv's Python and writes its log there.
    const helpers = workersFor(w.root);
    if (helpers.some((h) => h.busy)) {
      return { ok: false, tool: TOOL, action: "remove", error: "segment_running", folder: w.root, message: "An ae_segment run is using the helper now: wait for it to end (or stop it with ae_segment job_id + cancel), then remove." };
    }
    for (const h of helpers) await h.stop();
    const out = await api.removeRuntime(w.root, { scope, deps: options.installDeps });
    if (!out.ok) {
      return { ok: false, tool: TOOL, action: "remove", error: out.error?.code ?? "failed", message: out.error?.message ?? "Nothing was deleted.", folder: w.root, scope, ...(out.kept.length ? { kept: out.kept } : {}) };
    }
    const nothing = out.removed.length === 0;
    return {
      ok: true,
      tool: TOOL,
      action: "remove",
      folder: w.root,
      scope,
      removed: out.removed,
      kept: out.kept,
      folder_removed: out.root_removed,
      files_deleted: out.counts.files,
      helpers_stopped: helpers.length,
      message: nothing
        ? `Nothing to remove: no segmentation runtime in ${w.root}.`
        : `Deleted ${what} from ${w.root}${out.root_removed ? " and the folder itself" : out.kept.length ? `; kept ${out.kept.join(", ")}` : ""}. Mattes already written into projects stay with them.`,
    };
  }

  return [
    {
      name: TOOL,
      description:
        "Install, check and remove the local runtime ae_segment runs SAM 2.1 with (a private Python 3.12, PyTorch, the model weights), in the segmentation folder (`seg` in the server's data folder, or the segment.root setting) and nowhere else; it never touches After Effects. " +
        "`status` (the default): installed or not, which Python ae_segment would run (the segment.python setting or this install), versions, device and GPU, the models present, a running install and its progress, whether this machine is supported (`supported`, `reason`), and under `install` what an install would download here, how much and into which folder (`install.summary`), or why it would be refused (`install.refusal`); `probe: false` answers at once from the files only. " +
        "The person installs SAM themselves with the panel's own button (settings (gear) menu → SAM → Install): tell them that first. `install` here works only where the person set `segment.allow_install` in settings.json by hand (a machine nobody opens the panel on; you cannot change it, and `status` shows it under `settings.allow_install`): with it off the call refuses with `install_not_allowed` and says what to tell them. Then ONLY with `user_confirmed: true`, after you asked the user in the chat (never in After Effects: no dialog, no panel) with `install.summary` from status: the download size, the folder, that nothing is uploaded and that remove deletes it again; and only once they said yes in this conversation. Without it the call installs nothing and returns that summary. It refuses before downloading anything on an unsupported machine, too little disk space, or (Windows) a folder path too long for torch. " +
        "It runs in the background (steps preflight, uv, python, venv, packages, weights, selftest, prune, with a percentage): the call waits `wait_s` (default 45) and otherwise returns state 'running' and a `job_id`; call again with `job_id` to wait. Calling install while one runs returns that one. On a finished install, `models` fetches only the weights it lacks. " +
        "`cancel` stops a running install (the next install starts clean). `remove`, only with `user_confirmed: true` when the user asked for it: stops the helper, then deletes what the install and the helper made in the folder (with the segment.python setting set, only the managed Python, packages and caches); mattes already in projects stay. " +
        "The install reaches the internet (GitHub, PyPI, download.pytorch.org, huggingface.co) for pinned, hash-checked files only; segmentation runs never do. " +
        "SAM 3 (Meta's model for text prompts; the SAM License, not Apache-2.0) is not installed or removed by this tool: `install` with `sam3` in `models` refuses with `sam3_install_in_panel` before anything is downloaded, `remove` refuses with `sam3_remove_in_panel` while SAM 3 is installed. Tell the user where the button is: panel settings → SAM → tick the SAM 3 licence → Install, or Add SAM 3 when SAM 2.1 is installed (no Hugging Face account needed; it downloads a public, unmodified copy of Meta's files). `status` shows under `sam3` whether it is installed, its revision, size, source and licence. SAM 3.1 is not used: its repository holds only Meta's own checkpoint format, not the transformers format this runtime loads.",
      schema: AeSegmentSetupSchema,
      handler: async (args: AeSegmentSetupArgs, ctx: ToolContext) => {
        // Before anything else: SAM 3 is the person's to install and remove, in the panel.
        if ((args.action === "install" || args.action === "remove") && args.models?.includes("sam3")) {
          const install_ = args.action === "install";
          return {
            ok: false,
            tool: TOOL,
            action: args.action,
            state: "refused",
            error: install_ ? "sam3_install_in_panel" : "sam3_remove_in_panel",
            message: install_ ? SAM3_INSTALL_IN_PANEL_MESSAGE : SAM3_REMOVE_IN_PANEL_MESSAGE,
          };
        }
        if ((args.action === "install" || args.action === "remove") && instanceId() !== null) {
          // Two installers (or an installer and a remover) in one shared root would corrupt it.
          return {
            ok: false,
            tool: TOOL,
            action: args.action,
            error: "fleet_instance",
            message:
              `This is a hidden instance of a Chroma AE fleet, and the segmentation runtime is shared by every After Effects on this machine: ${args.action === "install" ? "installing" : "removing"} it from here could corrupt it for the others. ` +
              `Tell the user to ${args.action} it from their own After Effects (not a fleet instance); action "status" works here and shows what is installed. Nothing was changed.`,
          };
        }
        if (args.action === "install") return install(args, ctx);
        if (args.action === "cancel") return cancel(args, ctx);
        if (args.action === "remove") return remove(args, ctx);
        return status(args, ctx);
      },
    },
  ];
}

export const segmentSetupTools: ToolDefinition<any>[] = createSegmentSetupTools();
