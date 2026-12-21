/**
 * server/src/segment/seg-folder-panel.ts
 *
 * The panel's "Folder" line under the AI models (SAM and, later, CorridorKey): where the folder is, Change while
 * nothing is installed in it, Move while something is, Use the default, and the progress of a running move with its
 * Cancel. The person's own buttons; no MCP tool moves the folder (an agent can only be told where it is).
 * The route (service.js) is GET / POST /admin/segfolder; every answer has the same shape (SegFolderView), so the panel
 * redraws from one object whatever it asked for.
 *
 * The moving itself, and the rules for the folder a person picks, are move.ts's.
 */

import * as path from "node:path";
import { instanceId } from "../instance.js";
import type { SettingsStore } from "../settings.js";
import { rootUses } from "./activity.js";
import { nodeFs, readState, runningInstall, type InstallDeps } from "./install.js";
import { LOCKS } from "./manifest.js";
import { cancelMove, awaitRecovery, clearLastMove, lastMove, moveBlock, resolveTarget, runningMove, samMoveEnv, startMove, takeRecovered, type MoveDeps, type MoveEnv, type MoveProgress } from "./move.js";
import { segRoot } from "./paths.js";

export interface SegFolderView {
  ok: true;
  /** The folder in use now (the segment.root setting, else <data dir>/seg). */
  folder: string;
  folder_default: boolean;
  default_folder: string;
  installed: { sam: boolean; corridorkey: boolean; any: boolean };
  /** Nothing is installed, no install or move runs, and this is not a fleet instance: Change is offered. */
  can_change: boolean;
  /** Something is installed, no move runs, and this is not a fleet instance: Move (and Use the default) is offered. */
  can_move: boolean;
  /** Why Move would be refused right now (shown under the line), or null. */
  blocked: { code: string; message: string } | null;
  /** The running move, or how the last one ended (until the next Change or Move). */
  move: { id: string; state: MoveProgress["state"]; phase: string; mode: "rename" | "copy"; from: string; to: string; bytes_done: number; bytes_total: number; message: string; error: string | null; notes: string[] } | null;
  /** What an interrupted move did when the panel started: shown once. */
  recovered: string | null;
  /** The weights live in a folder outside the AI models folder (state.json paths.hf_home): a move leaves them there. */
  hf_home_outside: string | null;
}

export type SegFolderAnswer = SegFolderView | { ok: false; error: { kind: string; message: string } };

export interface SegFolderPanelOptions {
  settings: SettingsStore;
  dataDir: string;
  installDeps?: Partial<InstallDeps>;
  moveDeps?: MoveDeps;
  helper?: string | null;
  lockDir?: string;
  /** The Python environments a move rebuilds. Default: SAM's. CorridorKey's is added by the panel's wiring. */
  envs?: MoveEnv[];
  log?: (level: string, message: string) => void;
}

export interface SegFolderPanel {
  status(): Promise<SegFolderAnswer>;
  /** Chooses the folder while nothing is installed (null: the default). */
  change(request: { folder?: unknown }): Promise<SegFolderAnswer>;
  /** Moves what is installed to another folder. */
  move(request: { folder?: unknown }): Promise<SegFolderAnswer>;
  /** Nothing installed: the setting is cleared. Installed: the folder moves back to <data dir>/seg. */
  useDefault(): Promise<SegFolderAnswer>;
  cancel(): Promise<SegFolderAnswer>;
}

const refuse = (kind: string, message: string): SegFolderAnswer => ({ ok: false, error: { kind, message } });
const FLEET = "This is a hidden instance of a Chroma AE fleet, and the AI models folder is shared by every After Effects on this machine. Change or move it from your own After Effects. Nothing was changed.";

export function createSegFolderPanel(options: SegFolderPanelOptions): SegFolderPanel {
  const platform = (): NodeJS.Platform => options.installDeps?.platform ?? process.platform;
  const pp = (): path.PlatformPath => (platform() === "win32" ? path.win32 : path.posix);
  const fsx = () => options.installDeps?.fs ?? nodeFs;
  const envs: MoveEnv[] = options.envs ?? [samMoveEnv({ lockDir: options.lockDir, helper: options.helper, deps: options.installDeps })];
  const moveOptions = () => ({ settings: options.settings, dataDir: options.dataDir, installDeps: options.installDeps, deps: options.moveDeps, envs, log: options.log });

  function rootNow(): { root: string; isDefault: boolean } {
    options.settings.refreshIfChanged();
    const seg = options.settings.get().segment;
    return { root: segRoot(seg, options.dataDir), isDefault: !seg.root };
  }

  /** What is in the folder: the SAM state, CorridorKey's, and whether anything is installed. */
  async function inspect(root: string) {
    const p = pp();
    const f = fsx();
    const names = await f.readdir(root).catch(() => [] as string[]);
    const marker = names.includes(".chroma-seg");
    const state = marker ? await readState(p.join(root, "state.json"), f) : null;
    let ck = false;
    if (marker && names.includes("ck")) {
      try {
        const j = JSON.parse((await f.readFile(p.join(root, "ck", "state.json"))).toString("utf8")) as { status?: string };
        ck = j.status === "complete";
      } catch {
        ck = false;
      }
    }
    const sam = state?.status === "complete";
    const data = ["uv", "py", "cache", "hf", "venv", "ck", "bin", "state.json"].some((n) => names.includes(n));
    return { marker, state, sam, ck, any: marker && (sam || ck || data) };
  }

  async function status(): Promise<SegFolderAnswer> {
    await awaitRecovery();
    const { root, isDefault } = rootNow();
    const info = await inspect(root);
    const running = runningMove()?.state === "running";
    const fleet = instanceId() !== null;
    const installing = runningInstall(root, platform())?.state === "running" || rootUses(root, platform()).length > 0;
    const blocked = info.any && !running ? await moveBlock(moveOptions(), root) : null;
    const m = lastMove();
    const hf = info.state?.paths?.hf_home;
    const own = pp().join(root, "hf");
    const outside = hf && pp().resolve(hf).toLowerCase() !== pp().resolve(own).toLowerCase() && !pp().resolve(hf).toLowerCase().startsWith(`${pp().resolve(root).toLowerCase()}${pp().sep}`) ? hf : null;
    return {
      ok: true,
      folder: root,
      folder_default: isDefault,
      default_folder: pp().join(options.dataDir, "seg"),
      installed: { sam: info.sam, corridorkey: info.ck, any: info.any },
      can_change: !info.any && !running && !installing && !fleet,
      can_move: info.any && !running && !fleet,
      blocked: blocked ? { code: blocked.code, message: blocked.message } : null,
      move: m ? { id: m.id, state: m.state, phase: m.phase, mode: m.mode, from: m.from, to: m.to, bytes_done: m.bytes_done, bytes_total: m.bytes_total, message: m.message, error: m.error, notes: m.notes } : null,
      recovered: takeRecovered(),
      hf_home_outside: outside,
    };
  }

  /** The install's lock, for the long-path check of a new place. */
  async function lockOf(root: string) {
    const st = await readState(pp().join(root, "state.json"), fsx());
    return Object.values(LOCKS).find((l) => l.file === st?.lock?.file) ?? null;
  }

  async function change(request: { folder?: unknown }): Promise<SegFolderAnswer> {
    if (instanceId() !== null) return refuse("fleet_instance", FLEET);
    const want = request?.folder;
    if (want !== null && (typeof want !== "string" || !want.trim())) return refuse("invalid_request", "folder must be a folder's path, or null for the default.");
    await awaitRecovery();
    const { root } = rootNow();
    if (runningMove()?.state === "running") return refuse("move_running", "A move of the AI models folder is running. Wait for it to end. Nothing was changed.");
    if (runningInstall(root, platform())?.state === "running") return refuse("install_running", "An install is running. Cancel it or wait for it to end, then choose the folder. Nothing was changed.");
    if ((await inspect(root)).any) return refuse("installed_here", `The AI models are installed in ${root}. Use Move to take them to another folder: nothing was changed.`);
    let next: string | null = null;
    if (typeof want === "string") {
      const t = await resolveTarget({ folder: want, mode: "change", currentRoot: root, dataDir: options.dataDir, deps: options.installDeps });
      if (!t.ok) return refuse(t.kind, t.message);
      next = t.setting;
    }
    options.settings.updateSegment({ root: next });
    clearLastMove();
    options.log?.("ok", `AI models folder: ${segRoot(options.settings.get().segment, options.dataDir)}${next === null ? " (the default)" : ""}`);
    return status();
  }

  async function begin(target: { folder: string; exact: boolean }): Promise<SegFolderAnswer> {
    await awaitRecovery();
    const { root } = rootNow();
    const info = await inspect(root);
    if (!info.any) return refuse("nothing_installed", `Nothing is installed in ${root}: choose the folder with Change instead. Nothing was moved.`);
    const t = await resolveTarget({ folder: target.folder, mode: "move", currentRoot: root, dataDir: options.dataDir, exact: target.exact, lock: await lockOf(root), deps: options.installDeps });
    if (!t.ok) return refuse(t.kind, t.message);
    const started = await startMove(moveOptions(), { target: t.target, setting: t.setting });
    if (!started.ok) return refuse(started.kind, started.message);
    // The move runs on; this answer shows it started. Its end is for status to show.
    void started.promise.then(
      (p) => options.log?.(p.state === "done" ? "ok" : "warn", `AI models move ${p.state}: ${p.message}`),
      () => undefined
    );
    return status();
  }

  async function move(request: { folder?: unknown }): Promise<SegFolderAnswer> {
    if (instanceId() !== null) return refuse("fleet_instance", FLEET.replace("Nothing was changed.", "Nothing was moved."));
    const want = request?.folder;
    if (typeof want !== "string" || !want.trim()) return refuse("invalid_request", "folder must be the full path of the folder to move to. Nothing was moved.");
    return begin({ folder: want, exact: false });
  }

  async function useDefault(): Promise<SegFolderAnswer> {
    if (instanceId() !== null) return refuse("fleet_instance", FLEET);
    await awaitRecovery();
    const { root, isDefault } = rootNow();
    if (isDefault) return status();
    const info = await inspect(root);
    if (!info.any) return change({ folder: null });
    return begin({ folder: pp().join(options.dataDir, "seg"), exact: true });
  }

  async function cancel(): Promise<SegFolderAnswer> {
    const r = cancelMove();
    if (!r.cancelled && runningMove()?.state === "running") return refuse("too_late", r.message);
    return status();
  }

  return { status, change, move, useDefault, cancel };
}
