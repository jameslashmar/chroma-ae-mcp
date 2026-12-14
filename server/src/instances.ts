import * as fs from "node:fs";
import * as path from "node:path";

/**
 * One service folder of the shared state dir (the root, or ports/<port>), as panel/client/common.js
 * listServiceFolders reports it. The service passes that function in (createPanelMcp `peers`), so
 * there is one implementation of "which services exist"; without it nothing is shared.
 */
export interface PeerFolder {
  dir: string;
  port: number | null;
  root: boolean;
  owner: { pid?: number; ae_pid?: number | null; port?: number; ae_label?: string | null } | null;
  live: boolean;
  self: boolean;
}

export type PeersFn = () => PeerFolder[];

/** The other services' folders (never this one). */
export function otherFolders(peers: PeersFn | undefined, selfDir: string): PeerFolder[] {
  if (!peers) return [];
  let list: PeerFolder[] = [];
  try {
    list = peers();
  } catch {
    return [];
  }
  const me = path.resolve(selfDir);
  return list.filter((f) => !f.self && path.resolve(f.dir) !== me);
}

const cache = new Map<string, { stamp: string; value: unknown }>();

/** A JSON file read again only when its mtime or size changed. Null when missing or unreadable. */
export function readJsonCached<T>(file: string): T | null {
  let stamp = "";
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    cache.delete(file);
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.stamp === stamp) return hit.value as T | null;
  let value: unknown = null;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    value = null;
  }
  cache.set(file, { stamp, value });
  return value as T | null;
}

/** For tests. */
export function clearPeerCache(): void {
  cache.clear();
}

/**
 * The state to report for a job another service keeps. Nobody updates its file once that service is gone, so a job
 * still saved as running or queued is unknown then; the saved state goes along as last_saved_state.
 */
export function foreignJobState(saved: string, serviceRunning: boolean): { state: string; last_saved_state?: string; gone: boolean } {
  if (!serviceRunning && (saved === "running" || saved === "queued")) return { state: "unknown", last_saved_state: saved, gone: true };
  return { state: saved, gone: false };
}

/** The note for a job or batch another service keeps; says when that service is gone. */
export function foreignJobNote(port: number | null, projectPath: string, gone: boolean, noun: "job" | "batch" = "job"): string {
  const where = `${port ?? "unknown"} (project ${projectPath})`;
  if (gone) {
    return `This ${noun} belongs to the After Effects that was served on port ${where}. That service is gone and nobody updates its file any more, so the state is unknown (see last_saved_state). Check whether the output file is complete. This service does not change the ${noun}.`;
  }
  return `This ${noun} belongs to the After Effects served on port ${where}. It is shown as that service last saved it; this service does not change it.`;
}
