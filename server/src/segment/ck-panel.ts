/**
 * server/src/segment/ck-panel.ts
 *
 * CorridorKey's row in the panel's AI models section (settings menu): its state, what an install would download and
 * where, the licences, Install (with the licences ticked), Cancel and Remove. The person's own buttons: no MCP tool
 * installs or removes CorridorKey (ae_key only refuses with CK_PANEL_STEPS when it is missing).
 *
 * Install is refused until the request says the person ticked the box; the acceptance (time and licence) is then
 * written to settings.json, which no tool changes. Not offered on a Mac, without an NVIDIA GPU of compute capability
 * 8.0 or newer with 4000 MiB or more, or in a fleet instance: the view's `blocked` says which, and the panel hides the
 * row for those. The install itself is ck-install.ts.
 */

import { instanceId } from "../instance.js";
import type { SettingsStore, SegmentSettings } from "../settings.js";
import { CK_ACCEPT_TEXT, CK_LICENSES, ckLayout, locateCkScript, type CkLicense, type CkManifest } from "./ck-manifest.js";
import {
  cancelCkInstall,
  ckStatus,
  killCkInstallsSync,
  planCkInstall,
  removeCk,
  runningCkInstall,
  samInstalled,
  startCkInstall,
  type CkInstallJob,
} from "./ck-install.js";
import { InstallError, diskUsage, nodeFs, rootLayout, runningInstall, type InstallDeps, type StepTimeouts } from "./install.js";
import { segRoot } from "./paths.js";
import { onSegmentShutdown } from "./worker.js";

export interface CkPanelView {
  ok: true;
  /** Complete, venv in place, no install running. */
  installed: boolean;
  /** Installed and the self-test passed. Installed but not usable: Install again to test again, or Remove. */
  usable: boolean;
  selftest_message: string | null;
  /** What CorridorKey takes on disk (code, venv, weights); null when not installed. */
  disk_bytes: number | null;
  /** What Install would download and use here (the venv is mostly hard links); null when installed or when it cannot be worked out. */
  size: { download_bytes: number; disk_bytes: number } | null;
  /** The card CorridorKey is installed for, or would be. */
  gpu: string | null;
  gpus: Array<{ name: string; memory_mb: number | null; uuid: string | null }>;
  /** Why Install cannot work here; null when it can. Codes: unsupported_platform, no_gpu, gpu_too_old, gpu_too_small, fleet_instance, install_running, folder_moving, disk_space, long_paths, root_not_empty. */
  blocked: { code: string; message: string } | null;
  job: { state: "running" | "done" | "failed" | "cancelled"; step: string; percent: number; download_percent: number | null; error: string | null } | null;
  /** CorridorKey's first, then C-RADIO, MoGe-2 and RVM. */
  licenses: CkLicense[];
  accept_text: string;
  accepted_at: string | null;
  folder: string;
  sam_installed: boolean;
  /** uv, Python and the package cache are in the folder already (SAM's), so Install downloads less and Remove keeps them while SAM is there. */
  runtime_shared: boolean;
}

export type CkPanelAnswer = CkPanelView | { ok: false; error: { kind: string; message: string } };

export interface CkPanelOptions {
  settings: SettingsStore;
  dataDir: string;
  installDeps?: Partial<InstallDeps>;
  timeouts?: Partial<StepTimeouts>;
  /** chroma_key.py; default: located under panel/tools. */
  helper?: string | null;
  lockDir?: string;
  /** The pins; default CK_MANIFEST (tests pass small ones). */
  manifest?: CkManifest;
  log?: (level: string, message: string) => void;
}

export interface CkPanel {
  status(): Promise<CkPanelAnswer>;
  install(request: { accept_license?: unknown }): Promise<CkPanelAnswer>;
  cancel(): Promise<CkPanelAnswer>;
  remove(): Promise<CkPanelAnswer>;
}

const refuse = (kind: string, message: string): CkPanelAnswer => ({ ok: false, error: { kind, message } });
const FLEET = "This is a hidden instance of a Chroma AE fleet. Install or remove CorridorKey from your own After Effects.";

export function createCkPanel(options: CkPanelOptions): CkPanel {
  let job: CkInstallJob | null = null;
  let shutdownHooked = false;
  /** The disk use, measured once per install (a walk of some 5 GB of files), keyed by folder. */
  let disk: { key: string; bytes: number } | null = null;
  const platform = (): NodeJS.Platform => options.installDeps?.platform ?? process.platform;
  const helperPath = (): string | null => (options.helper !== undefined ? options.helper : locateCkScript());
  const common = () => ({ deps: options.installDeps, lockDir: options.lockDir, timeouts: options.timeouts, helper: helperPath(), manifest: options.manifest });

  function segment(): SegmentSettings {
    options.settings.refreshIfChanged();
    return options.settings.get().segment;
  }
  const rootNow = (): string => segRoot(segment(), options.dataDir);
  const installing = (): boolean => job !== null && job.progress().state === "running";

  async function status(): Promise<CkPanelAnswer> {
    const seg = segment();
    const root = segRoot(seg, options.dataDir);
    // The job's state once: read again after the awaits below, a job that ended meanwhile would show done beside a
    // view taken while it ran.
    const p = job?.progress() ?? null;
    const running = p?.state === "running";
    const st = await ckStatus(root, { deps: options.installDeps, helper: helperPath() });
    const installed = st.installed && !running;
    const otherRunning = runningInstall(root, platform())?.state === "running";
    // The plan (GPU, disk, long paths: 1-6 s) only when there is something to decide, and not while an install runs
    // (the panel asks every second then).
    const plan = !installed && !running && !otherRunning ? await planCkInstall(root, { ...common(), requireLicense: false }) : null;
    const ck = ckLayout(root, platform(), null);
    const diskKey = `${root}|${st.accepted_at ?? ""}`;
    if (installed && (!disk || disk.key !== diskKey)) disk = { key: diskKey, bytes: await diskUsage(ck.dir, options.installDeps?.fs ?? nodeFs) };
    let blocked: CkPanelView["blocked"] = null;
    if (instanceId(options.installDeps?.env ?? process.env) !== null) blocked = { code: "fleet_instance", message: FLEET };
    else if (!installed && !running && otherRunning) blocked = { code: "install_running", message: "A SAM install is running in this folder; it shares its Python and cache. Wait for it to end." };
    else if (plan?.refusal) blocked = { code: plan.refusal.code, message: plan.refusal.message };
    const fsx = options.installDeps?.fs ?? nodeFs;
    const layout = rootLayout(root, platform());
    const gpus = (plan?.gpus ?? (st.gpu ? [st.gpu] : [])).map((g) => ({ name: g.name, memory_mb: g.memory_mb, uuid: g.uuid ?? null }));
    const gpu = st.gpu ?? plan?.gpu ?? null;
    return {
      ok: true,
      installed,
      usable: st.usable && !running,
      selftest_message: installed && st.selftest && !st.selftest.ok ? (st.selftest.message ?? "the self-test did not pass") : null,
      disk_bytes: installed && disk ? disk.bytes : null,
      size: !installed && plan?.sizes ? { download_bytes: plan.sizes.download_bytes, disk_bytes: plan.sizes.disk_bytes } : null,
      gpu: gpu ? gpu.name : null,
      gpus,
      blocked,
      job: p ? { state: p.state, step: p.step, percent: p.percent, download_percent: p.download_percent ?? null, error: p.error?.message ?? null } : null,
      licenses: CK_LICENSES.map((l) => ({ ...l })),
      accept_text: CK_ACCEPT_TEXT,
      accepted_at: seg.corridorkey_license_accepted?.accepted_at ?? st.accepted_at,
      folder: root,
      sam_installed: await samInstalled(root, { fs: fsx, platform: platform() }),
      runtime_shared: fsx.existsSync(layout.uvExe) && fsx.existsSync(layout.pyDir),
    };
  }

  async function install(request: { accept_license?: unknown }): Promise<CkPanelAnswer> {
    if (request?.accept_license !== true) return refuse("license_not_accepted", "Install needs CorridorKey's licence and the model licences accepted first: tick the box. Nothing was downloaded.");
    if (instanceId(options.installDeps?.env ?? process.env) !== null) return refuse("fleet_instance", FLEET);
    const root = rootNow();
    if (installing()) return status();
    if (runningCkInstall(root, platform()) || runningInstall(root, platform())?.state === "running") return refuse("install_running", "Another install into this folder is running. Wait for it to end.");
    const now = options.installDeps?.now?.() ?? Date.now();
    const acceptedAt = new Date(now).toISOString();
    try {
      job = startCkInstall(root, { ...common(), licenseAccepted: true, acceptedAt });
    } catch (e) {
      if (e instanceof InstallError) return refuse(e.code, e.message);
      throw e;
    }
    options.settings.recordCkLicenseAcceptance({ license: CK_LICENSES[0].name, url: CK_LICENSES[0].url, accepted_at: acceptedAt });
    disk = null;
    if (!shutdownHooked) {
      shutdownHooked = true;
      onSegmentShutdown(() => {
        killCkInstallsSync();
      });
    }
    options.log?.("ok", "CorridorKey install started (licences accepted)");
    void job.promise.then((o) => {
      options.log?.(o.ok ? "ok" : "err", o.ok ? "CorridorKey installed" : `CorridorKey not installed: ${o.error?.code}: ${o.error?.message}`);
    });
    return status();
  }

  async function cancel(): Promise<CkPanelAnswer> {
    // Only the install this row started.
    if (job && installing()) {
      await cancelCkInstall(job.root, { platform: platform() });
      options.log?.("warn", "CorridorKey install cancelled");
    }
    return status();
  }

  async function remove(): Promise<CkPanelAnswer> {
    if (instanceId(options.installDeps?.env ?? process.env) !== null) return refuse("fleet_instance", FLEET);
    const root = rootNow();
    const out = await removeCk(root, { deps: options.installDeps });
    if (!out.ok) return refuse(out.error?.code ?? "failed", out.error?.message ?? "Nothing was deleted.");
    job = null;
    disk = null;
    options.log?.("ok", out.runtime_removed ? "CorridorKey removed, with the shared runtime (SAM is not installed)" : "CorridorKey removed (SAM's runtime kept)");
    return status();
  }

  return { status, install, cancel, remove };
}
