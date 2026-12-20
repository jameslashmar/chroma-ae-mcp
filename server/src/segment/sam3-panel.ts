/**
 * server/src/segment/sam3-panel.ts
 *
 * SAM 3 in the panel's SAM section (settings menu): state, licence, the download (Install with the licence ticked,
 * or Add SAM 3), Cancel and Remove SAM 3. SAM 3 is installed and removed from here only, by the person; no MCP tool
 * reaches this module (ae_segment_setup refuses both). It runs the same install job ae_segment_setup runs
 * (install.ts startInstall), with models ["sam3"]; SAM 2.1 and the runtime are sam2-panel.ts's.
 *
 * Download is refused until the request says the person ticked "I accept Meta's SAM License"; the acceptance (time and
 * licence) is then written to settings.json, which no tool changes.
 */

import { instanceId } from "../instance.js";
import type { SettingsStore, SegmentSettings } from "../settings.js";
import {
  SAM3_PAGE_URL,
  SAM3_LICENSE,
  SAM3_LICENSE_LIMITS,
  SAM3_BYTES,
  SAM3_MIRROR_REPO,
  DEFAULT_MODEL,
  MODELS,
} from "./manifest.js";
import {
  InstallError,
  cancelInstall,
  installStatus,
  killInstallsSync,
  planInstall,
  removeSam3,
  runningInstall,
  startInstall,
  type InstallDeps,
  type InstallJob,
  type InstallStatus,
  type StepTimeouts,
} from "./install.js";
import { moveRefusal } from "./activity.js";
import { locateHelper, segRoot } from "./paths.js";
import { onSegmentShutdown, segmentWorkers } from "./worker.js";

export interface Sam3PanelView {
  ok: true;
  installed: boolean;
  /** False when the installed weights failed their self-test. */
  usable: boolean;
  bytes: number;
  source: InstallStatus["sam3"]["source"];
  selftest_message: string | null;
  size: { sam3_bytes: number; extra_bytes: number };
  /** Why Download cannot work here; null when it can. */
  blocked: { code: string; message: string } | null;
  /** This panel's latest download: running, or how it ended. */
  job: { state: "running" | "done" | "failed" | "cancelled"; step: string; percent: number; download_percent: number | null; error: string | null } | null;
  license: { name: string; url: string; limits: string[] };
  model_page: string;
  copy: { repo: string; url: string };
  accepted_at: string | null;
}

export type Sam3PanelAnswer = Sam3PanelView | { ok: false; error: { kind: string; message: string } };

export interface Sam3PanelOptions {
  settings: SettingsStore;
  dataDir: string;
  installDeps?: Partial<InstallDeps>;
  timeouts?: Partial<StepTimeouts>;
  helper?: string | null;
  lockDir?: string;
  log?: (level: string, message: string) => void;
}

export interface Sam3Panel {
  status(): Promise<Sam3PanelAnswer>;
  download(request: { accept_license?: unknown }): Promise<Sam3PanelAnswer>;
  cancel(): Promise<Sam3PanelAnswer>;
  remove(): Promise<Sam3PanelAnswer>;
}

const refuse = (kind: string, message: string): Sam3PanelAnswer => ({ ok: false, error: { kind, message } });

export function createSam3Panel(options: Sam3PanelOptions): Sam3Panel {
  let job: InstallJob | null = null;
  let shutdownHooked = false;
  const platform = (): NodeJS.Platform => options.installDeps?.platform ?? process.platform;
  const helperPath = (): string | null => (options.helper !== undefined ? options.helper : locateHelper());

  function segment(): SegmentSettings {
    options.settings.refreshIfChanged();
    return options.settings.get().segment;
  }
  const rootNow = (): string => segRoot(segment(), options.dataDir);
  const downloading = (): boolean => job !== null && job.progress().state === "running";
  const workersIn = (root: string) => segmentWorkers().filter((w) => w.root.toLowerCase() === root.toLowerCase());

  async function status(): Promise<Sam3PanelAnswer> {
    const seg = segment();
    const root = segRoot(seg, options.dataDir);
    // The job's state once, here: read again after the awaits below, a download that ended meanwhile would show done
    // beside a view taken while it ran ("not installed").
    const p = job?.progress() ?? null;
    const running = p?.state === "running";
    // The plan (GPU, disk, long paths: 1-6 s) only when there is something to decide: not while any install runs
    // (the panel asks every second then).
    const probe = runningInstall(root, platform())?.state !== "running";
    const st = await installStatus(root, helperPath(), { deps: options.installDeps, lockDir: options.lockDir, timeouts: options.timeouts, models: ["sam3"], probe: false });
    let plan = st.plan;
    if (probe && !st.sam3.present) {
      // installStatus plans only for an unfinished runtime; SAM 3 is added to a finished one too.
      plan = await planInstall(root, helperPath(), { deps: options.installDeps, lockDir: options.lockDir, timeouts: options.timeouts, models: ["sam3"] });
    }
    const large = DEFAULT_MODEL.cuda;
    const extra = st.installed ? (st.models[large].present ? 0 : MODELS[large].bytes) : plan?.sizes ? Math.max(0, plan.sizes.download_bytes - SAM3_BYTES) : 0;
    const other = runningInstall(root, platform());
    let blocked: Sam3PanelView["blocked"] = null;
    if (instanceId() !== null) blocked = { code: "fleet_instance", message: "This is a hidden instance of a Chroma AE fleet. Install SAM 3 from your own After Effects." };
    else if (!st.supported) blocked = { code: "unsupported_platform", message: st.reason ?? "This computer cannot run the segmentation runtime." };
    else if (!st.sam3.present && other?.state === "running" && !running) blocked = { code: "install_running", message: "Another segmentation install is running. Wait for it to end." };
    else if (!st.sam3.present && plan?.refusal) blocked = { code: plan.refusal.code, message: plan.refusal.message };
    return {
      ok: true,
      installed: st.sam3.present && !running,
      usable: st.sam3.usable,
      bytes: st.sam3.bytes,
      source: st.sam3.source,
      selftest_message: st.sam3.selftest && !st.sam3.selftest.ok ? (st.sam3.selftest.message ?? "the self-test failed") : null,
      size: { sam3_bytes: SAM3_BYTES, extra_bytes: extra },
      blocked,
      job: p ? { state: p.state, step: p.step, percent: p.percent, download_percent: p.download_percent ?? null, error: p.error?.message ?? null } : null,
      license: { name: SAM3_LICENSE.name, url: SAM3_LICENSE.url, limits: [...SAM3_LICENSE_LIMITS] },
      model_page: SAM3_PAGE_URL,
      copy: { repo: SAM3_MIRROR_REPO, url: `https://huggingface.co/${SAM3_MIRROR_REPO}` },
      accepted_at: seg.sam3_license_accepted?.accepted_at ?? null,
    };
  }

  async function download(request: { accept_license?: unknown }): Promise<Sam3PanelAnswer> {
    if (request?.accept_license !== true) return refuse("license_not_accepted", `Download needs Meta's ${SAM3_LICENSE.name} accepted first: tick the box. Nothing was downloaded.`);
    if (instanceId() !== null) return refuse("fleet_instance", "This is a hidden instance of a Chroma AE fleet. Install SAM 3 from your own After Effects.");
    const root = rootNow();
    if (downloading()) return status();
    const moving = moveRefusal(root, platform());
    if (moving) return refuse("folder_moving", `${moving} Nothing was downloaded.`);
    if (runningInstall(root, platform())?.state === "running") return refuse("install_running", "Another segmentation install is running. Wait for it to end.");
    const now = options.installDeps?.now?.() ?? Date.now();
    options.settings.recordSam3LicenseAcceptance({ license: SAM3_LICENSE.name, url: SAM3_LICENSE.url, accepted_at: new Date(now).toISOString() });
    try {
      job = startInstall(root, helperPath(), { deps: options.installDeps, lockDir: options.lockDir, timeouts: options.timeouts, models: ["sam3"] });
    } catch (e) {
      if (e instanceof InstallError) return refuse(e.code, e.message);
      throw e;
    }
    if (!shutdownHooked) {
      shutdownHooked = true;
      onSegmentShutdown(() => {
        killInstallsSync();
      });
    }
    options.log?.("ok", `SAM 3 download started (${SAM3_LICENSE.name} accepted)`);
    void job.promise.then((o) => {
      // A running helper took its probe (the models present) when it started: the next run starts it again.
      if (o.ok) for (const w of workersIn(root)) w.invalidate();
      options.log?.(o.ok ? "ok" : "err", o.ok ? "SAM 3 installed" : `SAM 3 not installed: ${o.error?.code}: ${o.error?.message}`);
    });
    return status();
  }

  async function cancel(): Promise<Sam3PanelAnswer> {
    // Only the download this section started.
    if (job && downloading()) {
      await cancelInstall(job.root, { platform: platform() });
      options.log?.("warn", "SAM 3 download cancelled");
    }
    return status();
  }

  async function remove(): Promise<Sam3PanelAnswer> {
    if (instanceId() !== null) return refuse("fleet_instance", "This is a hidden instance of a Chroma AE fleet. Remove SAM 3 from your own After Effects.");
    const root = rootNow();
    const moving = moveRefusal(root, platform());
    if (moving) return refuse("folder_moving", `${moving} Nothing was deleted.`);
    const helpers = workersIn(root);
    if (helpers.some((h) => h.busy)) return refuse("segment_running", "An ae_segment run is using the model now. Wait for it to end.");
    for (const h of helpers) await h.stop();
    const out = await removeSam3(root, { deps: options.installDeps });
    if (!out.ok) return refuse(out.error?.code ?? "failed", out.error?.message ?? "Nothing was deleted.");
    job = null;
    options.log?.("ok", "SAM 3 removed");
    return status();
  }

  return { status, download, cancel, remove };
}
