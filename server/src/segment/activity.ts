/**
 * server/src/segment/activity.ts
 *
 * What is using the AI models folder (segRoot: SAM, the runtime, CorridorKey) right now, and whether that folder is
 * being moved. A move (move.ts) waits for every use to end and refuses while one runs; ae_segment, ae_key and the
 * installs refuse to start in a folder that is being moved. In memory: this one After Effects' own work.
 *
 *   const done = beginRootUse(root, "ae_key job key_abc");  ...  done();
 *   rootUses(root)          -> ["ae_key job key_abc"]
 *   setMoving({ from, to }) / movingFolder() / moveRefusal(root)
 */

import * as path from "node:path";

interface Use {
  key: string;
  what: string;
  since: number;
}

const uses = new Map<number, Use>();
let seq = 0;
let moving: { from: string; to: string } | null = null;

/** A folder's key: resolved, and without case on Windows and macOS (their file systems ignore it). */
export function folderKey(root: string, platform: NodeJS.Platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const r = p.resolve(root).replace(/[\\/]+$/, "");
  return platform === "win32" || platform === "darwin" ? r.toLowerCase() : r;
}

/** Marks `root` as in use by `what` (one plain phrase, shown to the person) until the returned function is called. */
export function beginRootUse(root: string, what: string, platform: NodeJS.Platform = process.platform): () => void {
  const id = ++seq;
  uses.set(id, { key: folderKey(root, platform), what, since: Date.now() });
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    uses.delete(id);
  };
}

/** What is using `root` now, oldest first. */
export function rootUses(root: string, platform: NodeJS.Platform = process.platform): string[] {
  const k = folderKey(root, platform);
  return [...uses.values()].filter((u) => u.key === k).sort((a, b) => a.since - b.since).map((u) => u.what);
}

/** move.ts: the folder being moved (null when no move runs). */
export function setMoving(m: { from: string; to: string } | null): void {
  moving = m ? { from: m.from, to: m.to } : null;
}

export function movingFolder(): { from: string; to: string } | null {
  return moving ? { ...moving } : null;
}

/** Why nothing may start in `root` now (a move from or to it is running), or null. */
export function moveRefusal(root: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!moving) return null;
  const k = folderKey(root, platform);
  if (k !== folderKey(moving.from, platform) && k !== folderKey(moving.to, platform)) return null;
  return `The AI models folder is being moved from ${moving.from} to ${moving.to} (the panel's settings menu shows the progress). Wait for the move to end, then try again.`;
}

/** Tests only: forget every use and any move. */
export function resetActivityForTests(): void {
  uses.clear();
  moving = null;
}
