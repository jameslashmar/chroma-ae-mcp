/**
 * server/src/segment/sam2-panel.ts
 *
 * The panel's SAM 2.1 section (settings menu): state, what an install would download here and where, Install, Cancel
 * and Remove. The person's own buttons, so the segment.allow_install switch (which only governs ae_segment_setup, the
 * agent's tool) does not apply. It runs the same install job ae_segment_setup runs (install.ts startInstall), with the
 * SAM 2.1 size ae_segment runs: the segment.model setting when it names one, else large.
 *
 * Remove deletes the runtime with the weights, so it waits while SAM 3 is installed (SAM 3 runs on that runtime: the
 * person removes it in its own section first). With the segment.python setting, only the managed parts go.
 */

import { instanceId } from "../instance.js";
import { DEFAULT_SEGMENT_MODEL, type SettingsStore, type SegmentSettings } from "../settings.js";
import { MODELS, MODEL_NAMES, type ModelName } from "./manifest.js";
import {
  InstallError,
  cancelInstall,
  diskUsage,
  installStatus,
  killInstallsSync,
  planInstall,
  removeRuntime,
  runningInstall,
  startInstall,
  type InstallDeps,
  type InstallJob,
  type StepTimeouts,
} from "./install.js";
import { locateHelper, segRoot } from "./paths.js";
import { onSegmentShutdown, segmentWorkers } from "./worker.js";

/** SAM 2.1's code and checkpoints are Apache-2.0: nothing to accept. */
export const SAM2_LICENSE = { name: "Apache-2.0", url: "https://www.apache.org/licenses/LICENSE-2.0" } as const;

export interface Sam2PanelView {
  ok: true;
  /** The SAM 2.1 size Install fetches: the one ae_segment runs. */
  model: ModelName;
  /** The runtime is complete and that size's weights are present. */
  installed: boolean;
  /** The runtime (Python, PyTorch) is in place, so Install fetches only the weights. */
  runtime: boolean;
  /** What Install would download and the disk it would take; null when installed. */
  size: { download_bytes: number; disk_bytes: number } | null;
  /** What the segmentation folder takes on disk (the runtime, the weights, SAM 3 when it is there); null when not installed. */
  disk_bytes: number | null;
  folder: string;
  device: string | null;
  gpu: string | null;
  /** Why Install cannot work here; null when it can. */
  blocked: { code: string; message: string } | null;
  /** This section's latest install: running, or how it ended. */
  job: { state: "running" | "done" | "failed" | "cancelled"; step: string; percent: number; download_percent: number | null; error: string | null } | null;
  /** Remove waits for SAM 3 to be removed first: it runs on this runtime. */
  sam3_installed: boolean;
  /** The segment.python setting is set: Remove takes only the managed Python, packages and caches. */
  python_setting: boolean;
  license: { name: string; url: string };
  model_page: string;
}

export type Sam2PanelAnswer = Sam2PanelView | { ok: false; error: { kind: string; message: string } };

export interface Sam2PanelOptions {
  settings: SettingsStore;
  dataDir: string;
  installDeps?: Partial<InstallDeps>;
  timeouts?: Partial<StepTimeouts>;
  helper?: string | null;
  lockDir?: string;
  log?: (level: string, message: string) => void;
}

export interface Sam2Panel {
  status(): Promise<Sam2PanelAnswer>;
  install(): Promise<Sam2PanelAnswer>;
  cancel(): Promise<Sam2PanelAnswer>;
  remove(): Promise<Sam2PanelAnswer>;
}

const refuse = (kind: string, message: string): Sam2PanelAnswer => ({ ok: false, error: { kind, message } });
const FLEET = "This is a hidden instance of a Chroma AE fleet. Install or remove SAM 2.1 from your own After Effects.";

/** The SAM 2.1 size ae_segment runs: the segment.model setting when it names one, else large. */
export function panelSam2Model(seg: Pick<SegmentSettings, "model"> | null): ModelName {
  const m = seg?.model;
  return m && (MODEL_NAMES as readonly string[]).includes(m) ? (m as ModelName) : (DEFAULT_SEGMENT_MODEL as ModelName);
}

export function createSam2Panel(options: Sam2PanelOptions): Sam2Panel {
  let job: InstallJob | null = null;
  let shutdownHooked = false;
  /** The folder's disk use, measured once per install (a walk of some 5 GB of files), keyed by folder. */
  let disk: { root: string; bytes: number } | null = null;
  const platform = (): NodeJS.Platform => options.installDeps?.platform ?? process.platform;
  const helperPath = (): string | null => (options.helper !== undefined ? options.helper : locateHelper());
  const fsOps = () => options.installDeps?.fs;

  function segment(): SegmentSettings {
    options.settings.refreshIfChanged();
    return options.settings.get().segment;
  }
  const rootNow = (): string => segRoot(segment(), options.dataDir);
  const installing = (): boolean => job !== null && job.progress().state === "running";
  const workersIn = (root: string) => segmentWorkers().filter((w) => w.root.toLowerCase() === root.toLowerCase());
  const common = () => ({ deps: options.installDeps, lockDir: options.lockDir, timeouts: options.timeouts });

  async function status(): Promise<Sam2PanelAnswer> {
    const seg = segment();
    const root = segRoot(seg, options.dataDir);
    const model = panelSam2Model(seg);
    const running = installing();
    const st = await installStatus(root, helperPath(), { ...common(), models: [model], probe: false, segmentPython: seg.python ?? undefined });
    const installed = st.installed && st.models[model].present && !running;
    // The plan (GPU, disk, long paths: 1-6 s) only when there is something to decide.
    const plan = !installed && !running && !st.installed && st.supported ? await planInstall(root, helperPath(), { ...common(), models: [model] }) : null;
    let size: Sam2PanelView["size"] = null;
    if (!installed) {
      if (st.installed) size = { download_bytes: MODELS[model].bytes, disk_bytes: MODELS[model].bytes };
      else if (plan?.sizes) size = { download_bytes: plan.sizes.download_bytes, disk_bytes: plan.sizes.disk_bytes };
    }
    if (installed && (!disk || disk.root !== root)) disk = { root, bytes: await diskUsage(root, fsOps()) };
    const other = runningInstall(root, platform());
    let blocked: Sam2PanelView["blocked"] = null;
    if (instanceId() !== null) blocked = { code: "fleet_instance", message: FLEET };
    else if (!st.supported) blocked = { code: "unsupported_platform", message: st.reason ?? "This computer cannot run the segmentation runtime." };
    else if (!installed && other?.state === "running" && !running) blocked = { code: "install_running", message: "Another segmentation install is running (SAM 3's, or one the agent started). Wait for it to end." };
    else if (!installed && plan?.refusal) blocked = { code: plan.refusal.code, message: plan.refusal.message };
    const p = job?.progress() ?? null;
    const gpu = st.gpu ?? plan?.gpu ?? null;
    return {
      ok: true,
      model,
      installed,
      runtime: st.installed,
      size,
      disk_bytes: installed && disk ? disk.bytes : null,
      folder: root,
      device: st.device ?? plan?.device ?? null,
      gpu: gpu ? gpu.name : null,
      blocked,
      job: p ? { state: p.state, step: p.step, percent: p.percent, download_percent: p.download_percent ?? null, error: p.error?.message ?? null } : null,
      sam3_installed: st.sam3.present,
      python_setting: !!seg.python,
      license: { ...SAM2_LICENSE },
      model_page: `https://huggingface.co/${MODELS[model].repo}`,
    };
  }

  async function install(): Promise<Sam2PanelAnswer> {
    if (instanceId() !== null) return refuse("fleet_instance", FLEET);
    const seg = segment();
    const root = segRoot(seg, options.dataDir);
    const model = panelSam2Model(seg);
    if (installing()) return status();
    if (runningInstall(root, platform())?.state === "running") return refuse("install_running", "Another segmentation install is running (SAM 3's, or one the agent started). Wait for it to end.");
    try {
      job = startInstall(root, helperPath(), { ...common(), models: [model] });
    } catch (e) {
      if (e instanceof InstallError) return refuse(e.code, e.message);
      throw e;
    }
    disk = null;
    if (!shutdownHooked) {
      shutdownHooked = true;
      onSegmentShutdown(() => {
        killInstallsSync();
      });
    }
    options.log?.("ok", `SAM 2.1 install started (${model})`);
    void job.promise.then((o) => {
      // A running helper took its probe (the models present) when it started: the next run starts it again.
      if (o.ok) for (const w of workersIn(root)) w.invalidate();
      options.log?.(o.ok ? "ok" : "err", o.ok ? `SAM 2.1 installed (${model})` : `SAM 2.1 not installed: ${o.error?.code}: ${o.error?.message}`);
    });
    return status();
  }

  async function cancel(): Promise<Sam2PanelAnswer> {
    // Only the install this section started.
    if (job && installing()) {
      await cancelInstall(job.root, { platform: platform() });
      options.log?.("warn", "SAM 2.1 install cancelled");
    }
    return status();
  }

  async function remove(): Promise<Sam2PanelAnswer> {
    if (instanceId() !== null) return refuse("fleet_instance", FLEET);
    const seg = segment();
    const root = segRoot(seg, options.dataDir);
    const scope = seg.python ? "managed" : "all";
    if (runningInstall(root, platform())?.state === "running") return refuse("install_running", "An install is running into the segmentation folder. Cancel it or wait for it to end.");
    const st = await installStatus(root, helperPath(), { ...common(), probe: false });
    if (scope === "all" && st.sam3.present) return refuse("sam3_installed", "SAM 3 runs on this runtime, so removing it would delete SAM 3 too. Remove SAM 3 in its section first. Nothing was deleted.");
    const helpers = workersIn(root);
    if (helpers.some((h) => h.busy)) return refuse("segment_running", "An ae_segment run is using the model now. Wait for it to end.");
    for (const h of helpers) await h.stop();
    const out = await removeRuntime(root, { scope, deps: options.installDeps });
    if (!out.ok) return refuse(out.error?.code ?? "failed", out.error?.message ?? "Nothing was deleted.");
    job = null;
    disk = null;
    options.log?.("ok", scope === "managed" ? "SAM 2.1's managed runtime removed (the segment.python setting's weights stay)" : "SAM 2.1 and the segmentation runtime removed");
    return status();
  }

  return { status, install, cancel, remove };
}
