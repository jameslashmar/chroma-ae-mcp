/**
 * server/src/segment/jobs.ts
 *
 * The background jobs of ae_segment, in memory (they end with the panel, as the helper does): state, progress, the
 * helper's result or error. A tool call waits on one with `wait` (wait-for-change.ts: one timer, woken at once by
 * every update, no polling of AE), so a run outlasting one call is picked up by the next one with its job_id.
 */

import * as crypto from "node:crypto";
import { waitForChange } from "../wait-for-change.js";

export type SegJobState = "running" | "done" | "failed" | "cancelled";

export interface SegJobProgress {
  phase: string;
  done: number;
  total: number;
}

export interface SegJobError {
  code: string;
  message: string;
}

export interface SegJob<D = unknown, R = unknown> {
  id: string;
  kind: string;
  state: SegJobState;
  progress: SegJobProgress | null;
  result: R | null;
  error: SegJobError | null;
  started: number;
  updated: number;
  /** What the tool keeps with the job to finish it (the write's inputs, the folders). */
  data: D;
  /** A finished job whose result is not used up yet (done, not written): kept, not evicted, until released or HOLD_MAX_MS. */
  hold?: boolean;
}

/** The longest one call waits for a job. */
export const MAX_JOB_WAIT_S = 60;
/** Finished jobs kept (the newest); running ones, and held ones (see `hold`), are always kept. */
const KEEP_FINISHED = 20;
/** The longest a finished job is held for a call to write it: its sequences and folders are as old as that. */
export const HOLD_MAX_MS = 24 * 3600_000;

export function newSegJobId(): string {
  return `seg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

export class SegmentJobs {
  private readonly jobs = new Map<string, SegJob<any, any>>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly keepFinished = KEEP_FINISHED, private readonly now: () => number = Date.now) {}

  create<D, R = unknown>(kind: string, data: D, id: string = newSegJobId()): SegJob<D, R> {
    const t = this.now();
    const job: SegJob<D, R> = { id, kind, state: "running", progress: null, result: null, error: null, started: t, updated: t, data };
    this.jobs.set(id, job);
    this.prune();
    this.notify();
    return job;
  }

  get<D = unknown, R = unknown>(id: string): SegJob<D, R> | undefined {
    return this.jobs.get(id) as SegJob<D, R> | undefined;
  }

  list(): SegJob[] {
    return [...this.jobs.values()];
  }

  /** A running job's progress; ignored once it has finished. */
  progress(id: string, p: SegJobProgress): void {
    const job = this.jobs.get(id);
    if (!job || job.state !== "running") return;
    job.progress = { phase: String(p.phase), done: Number(p.done) || 0, total: Number(p.total) || 0 };
    job.updated = this.now();
    this.notify();
  }

  /**
   * Ends a running job (the first end wins: a late result after a cancel is dropped). `hold`: a done job that is not
   * written yet stays in memory (and its folder on disk, see isHeld) until `release` or HOLD_MAX_MS, however many
   * other jobs finish: dropping it would leave an unknown_job and an orphan sequence folder.
   */
  finish<R>(id: string, state: Exclude<SegJobState, "running">, out: { result?: R; error?: SegJobError; hold?: boolean } = {}): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== "running") return false;
    job.state = state;
    if (out.hold) job.hold = true;
    job.result = out.result ?? null;
    job.error = out.error ?? null;
    job.updated = this.now();
    this.prune();
    this.notify();
    return true;
  }

  /** The job's result is used up (written, cancelled): it is kept or dropped like any finished job from now on. */
  release(id: string): void {
    const job = this.jobs.get(id);
    if (job) job.hold = false;
  }

  /** A finished job still held for its write (and younger than HOLD_MAX_MS). */
  isHeld(id: string): boolean {
    const job = this.jobs.get(id);
    return !!job && job.state !== "running" && job.hold === true && this.now() - job.updated < HOLD_MAX_MS;
  }

  /** Calls `wake` after every update; returns the function that stops it. */
  onUpdate(wake: () => void): () => void {
    this.listeners.add(wake);
    return () => {
      this.listeners.delete(wake);
    };
  }

  /** Waits up to `seconds` (at most MAX_JOB_WAIT_S) for the job to leave "running". A finished or unknown job is not waited for. */
  async wait(id: string, seconds: number, tickMs?: number): Promise<{ waited_ms: number; changed: boolean }> {
    const job = this.jobs.get(id);
    if (!job || job.state !== "running") return { waited_ms: 0, changed: false };
    return waitForChange({
      seconds,
      maxSeconds: MAX_JOB_WAIT_S,
      tickMs,
      subscribe: (wake) => this.onUpdate(wake),
      changed: () => this.jobs.get(id)?.state !== "running",
    });
  }

  private notify(): void {
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        // a listener's failure is its own
      }
    }
  }

  private prune(): void {
    const done = [...this.jobs.values()].filter((j) => j.state !== "running" && !this.isHeld(j.id)).sort((a, b) => b.updated - a.updated);
    for (const j of done.slice(this.keepFinished)) this.jobs.delete(j.id);
  }
}
