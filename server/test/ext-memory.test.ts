import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import {
  AeMemoryPurgeSchema,
  AeMemoryStatusSchema,
  memoryDeps,
  memoryTools,
  parseVmStat,
  preflightWarnings,
  purgeMismatches,
  readAvailableBytes,
  readServerMemory,
  purgeWarnings,
  type MemoryRead,
} from "../src/tools/ext/memory.js";
import { installSessionTracking, resetSessionTracking } from "../src/tools/ext/session.js";
import { FakeProject, GUARD, loadHost } from "./support/fake-ae.js";
import { classifyResources, resetResourceCache, resourceDeps } from "../src/system-resources.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const tool = (name: string) => memoryTools.find((t) => t.name === name)!;
const MB = 1048576;
const expectArg = { project_path: "<unsaved>" };

// No test reads this machine's memory (a macOS runner reports 64 MB of free pages): a fixed Windows reading with plenty
// available, unless a test sets its own. The one test of the real readings puts these back.
const realMemoryDeps = { ...memoryDeps };
beforeEach(() => {
  Object.assign(memoryDeps, { platform: () => "win32" as const, freemem: () => 8000 * MB, totalmem: () => 32768 * MB, vmStat: async () => "" });
});
afterEach(() => {
  Object.assign(memoryDeps, realMemoryDeps);
});

/** vm_stat on an Apple Silicon Mac with 32 GB: 16 KB pages, few free, most of the cache inactive. */
const VM_STAT_ARM = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                3946.
Pages active:                            317009.
Pages inactive:                          314216.
Pages speculative:                         2539.
Pages throttled:                              0.
Pages wired down:                        151240.
Pages purgeable:                           8418.
"Translation faults":                 548408412.
Pages copy-on-write:                   18853180.
Pages zero filled:                    259004853.
Pages reactivated:                      9015813.
Pages purged:                           4253093.
File-backed pages:                       201004.
Anonymous pages:                         432760.
Pages stored in compressor:             1201584.
Pages occupied by compressor:            365095.
Decompressions:                        11797329.
Compressions:                          23116632.
Pageins:                               17617578.
Pageouts:                                 98567.
Swapins:                                 140412.
Swapouts:                                250815.
`;
const ARM_AVAILABLE = (3946 + 2539 + 314216) * 16384; // about 5011 MB
const ARM_FREE_LIST = (3946 + 2539) * 16384; // what os.freemem() reports there: about 101 MB

/** A PanelHost whose AE answers from a script of results, recording each call. */
function fakeAe(results: Record<string, unknown[]>) {
  const calls: Array<{ fn: string; script: string }> = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-memory-q-"));
  tmpDirs.push(dir);
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      calls.push({ fn, script });
      if (fn === "checkGuard") {
        return { ok: true, result: { ok: true, project_path: "<unsaved>", comp_id: null, comp_is_valid: true }, durationMs: 1 };
      }
      const next = results[fn]?.shift();
      if (next === undefined) throw new Error(`Unexpected script: ${script}`);
      return { ok: true, result: next, durationMs: 1 };
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls };
}

const read = (bytes: number | null, extra: Partial<MemoryRead> = {}): MemoryRead => ({
  ae_version: "26.2.1",
  memory_in_use_bytes: bytes,
  project_path: "<unsaved>",
  dirty: false,
  purge_targets_available: { image: true, snapshot: true, ram: true, undo: true, all: true },
  prefs: [],
  ...extra,
});

describe("schemas", () => {
  it("status takes optional prefs and thresholds, and bounds the prefs list", () => {
    expect(AeMemoryStatusSchema.safeParse({}).success).toBe(true);
    expect(AeMemoryStatusSchema.safeParse({ prefs: [{ section: "S", key: "K", type: "string" }], warn_above_mb: 8000 }).success).toBe(true);
    expect(AeMemoryStatusSchema.safeParse({ prefs: [{ section: "S", key: "K", type: "double" }] }).success).toBe(false);
    expect(AeMemoryStatusSchema.safeParse({ prefs: Array.from({ length: 21 }, () => ({ section: "S", key: "K" })) }).success).toBe(false);
    expect(AeMemoryStatusSchema.safeParse({ warn_above_mb: 0 }).success).toBe(false);
  });

  it("purge needs expect, a known target, and the confirm flag for undo and all", () => {
    expect(AeMemoryPurgeSchema.safeParse({ target: "ram" }).success).toBe(false);
    expect(AeMemoryPurgeSchema.safeParse({ target: "image", expect: expectArg }).success).toBe(true);
    expect(AeMemoryPurgeSchema.safeParse({ target: "ram", expect: expectArg }).success).toBe(false);
    expect(AeMemoryPurgeSchema.safeParse({ target: "ram", confirm_undo_purge: true, expect: expectArg }).success).toBe(true);
    expect(AeMemoryPurgeSchema.safeParse({ target: "gpu", expect: expectArg }).success).toBe(false);
    expect(AeMemoryPurgeSchema.safeParse({ target: "undo", expect: expectArg }).success).toBe(false);
    expect(AeMemoryPurgeSchema.safeParse({ target: "undo", confirm_undo_purge: true, expect: expectArg }).success).toBe(true);
    expect(AeMemoryPurgeSchema.safeParse({ target: "all", confirm_undo_purge: true, expect: expectArg }).success).toBe(false);
    expect(AeMemoryPurgeSchema.safeParse({ target: "all", confirm_disk_cache_wipe: true, expect: expectArg }).success).toBe(false);
    expect(AeMemoryPurgeSchema.safeParse({ target: "all", confirm_undo_purge: true, confirm_disk_cache_wipe: true, expect: expectArg }).success).toBe(true);
  });

  it("exports the two tools, with the safety guidance on the write", () => {
    expect(memoryTools.map((t) => t.name)).toEqual(["ae_memory_status", "ae_memory_purge"]);
    expect(tool("ae_memory_purge").description).toContain("IMPORTANT");
  });
});

describe("pure logic", () => {
  it("warns on low available RAM by default and on AE memory above the threshold", () => {
    expect(preflightWarnings({ aeBytes: 2000 * MB, availableBytes: 8000 * MB })).toEqual({ ready: true, warnings: [] });
    expect(preflightWarnings({ aeBytes: 2000 * MB, availableBytes: 500 * MB })).toEqual({
      ready: false,
      warnings: ["The system has 500 MB of available RAM, below 1024 MB. Close other apps or purge before a heavy batch or render."],
    });
    expect(preflightWarnings({ aeBytes: 2000 * MB, availableBytes: 500 * MB, minFreeMb: 256 }).ready).toBe(true);
    const w = preflightWarnings({ aeBytes: 9000 * MB, availableBytes: 8000 * MB, warnAboveMb: 8000 });
    expect(w.ready).toBe(false);
    expect(w.warnings[0]).toContain("9000 MB");
  });

  it("says so when the available RAM could not be read, without making the pre-flight not ready", () => {
    expect(preflightWarnings({ aeBytes: 2000 * MB, availableBytes: null })).toEqual({
      ready: true,
      warnings: ["The system's available RAM could not be read, so it was not checked against 1024 MB."],
    });
    // The other checks still count.
    const w = preflightWarnings({ aeBytes: 9000 * MB, availableBytes: null, warnAboveMb: 8000, minFreeMb: 2048 });
    expect(w.ready).toBe(false);
    expect(w.warnings).toHaveLength(2);
    expect(w.warnings[0]).toContain("9000 MB");
    expect(w.warnings[1]).toContain("not checked against 2048 MB");
  });

  it("reads macOS's available RAM from vm_stat: free, speculative and inactive pages, at the page size it prints", () => {
    expect(parseVmStat(VM_STAT_ARM)).toBe(ARM_AVAILABLE);
    const intel = VM_STAT_ARM.replace("page size of 16384 bytes", "page size of 4096 bytes");
    expect(parseVmStat(intel)).toBe(ARM_AVAILABLE / 4);
    expect(parseVmStat(VM_STAT_ARM.replace(/\n/g, "\r\n"))).toBe(ARM_AVAILABLE);
    // Anything missing: no reading rather than a wrong one.
    expect(parseVmStat("")).toBeNull();
    expect(parseVmStat(VM_STAT_ARM.replace(/^Pages inactive:.*$/m, ""))).toBeNull();
    expect(parseVmStat(VM_STAT_ARM.replace("page size of 16384 bytes", "page size unknown"))).toBeNull();
  });

  it("adds the GPU warnings: ready only below level high, and unchanged when there is no report", () => {
    const raw = (usedGb: number) => ({ ok: true, adapters: [{ luid: "a", used_mb: usedGb * 1024 }], totals: [{ name: "x", total_mb: 24 * 1024 }], processes: [] });
    const high = classifyResources(raw(22.5));
    const warn = classifyResources(raw(20.5));
    const calm = classifyResources(raw(8));
    const base = { aeBytes: 2000 * MB, availableBytes: 8000 * MB };
    const h = preflightWarnings({ ...base, resources: high });
    expect(h.ready).toBe(false);
    expect(h.warnings).toHaveLength(1);
    const w = preflightWarnings({ ...base, resources: warn });
    expect(w.ready).toBe(true); // level warn adds the text only
    expect(w.warnings).toHaveLength(1);
    expect(preflightWarnings({ ...base, resources: calm })).toEqual({ ready: true, warnings: [] });
    expect(preflightWarnings(base)).toEqual({ ready: true, warnings: [] });
    // a RAM problem still counts, and comes first
    const both = preflightWarnings({ aeBytes: 2000 * MB, availableBytes: 500 * MB, resources: warn });
    expect(both.ready).toBe(false);
    expect(both.warnings[0]).toContain("available RAM");
  });

  it("is still ready when After Effects itself holds the VRAM, and says so when the GPU could not be read", () => {
    const base = { aeBytes: 2000 * MB, availableBytes: 8000 * MB };
    const aeHolds = classifyResources({ ok: true, adapters: [{ luid: "a", used_mb: 22.5 * 1024 }], totals: [{ name: "x", total_mb: 24 * 1024 }], processes: [{ pid: 1, name: "AfterFX", gpu_mb: 20 * 1024 }] });
    expect(aeHolds.level).toBe("high");
    const w = preflightWarnings({ ...base, resources: aeHolds });
    expect(w.ready).toBe(true);
    expect(w.warnings[0]).toMatch(/After Effects itself holds most of it/);
    // an unreadable GPU: a warning line, not a silent ready
    const none = classifyResources({ ok: true, counters: false, error: "no such counter", adapters: [], totals: [], processes: [] });
    const u = preflightWarnings({ ...base, resources: none });
    expect(u.warnings.join(" ")).toMatch(/GPU memory could not be read \(no such counter\)/);
    expect(u.ready).toBe(true);
    expect(preflightWarnings({ ...base, resources: classifyResources(null) }).warnings.join(" ")).toMatch(/could not be read on this system/);
  });

  it("says so when AE gave no reading to check the threshold against", () => {
    const w = preflightWarnings({ aeBytes: null, availableBytes: 8000 * MB, warnAboveMb: 8000 });
    expect(w.ready).toBe(false);
    expect(w.warnings[0]).toContain("no app.memoryInUse");
  });

  it("builds the undo, disk cache and RAM preview warnings from the write's own result", () => {
    expect(purgeWarnings({ target: "undo", purged: true, undo_history_cleared: true })[0]).toContain("Ctrl+Z");
    expect(purgeWarnings({ target: "ram", purged: true, undo_history_cleared: null, undo_history_may_be_cleared: true }).join(" ")).toContain("may also have cleared");
    expect(purgeWarnings({ target: "all", purged: true, disk_cache_cleared: true, undo_history_may_be_cleared: true }).join(" ")).toContain("disk cache");
    expect(purgeWarnings({ target: "snapshot", purged: true, undo_history_cleared: false })).toEqual([]);
    expect(purgeWarnings({ target: "ram", purged: false, undo_history_may_be_cleared: false })).toEqual([]);
  });

  it("reads the server's own memory and the system's (the real readings: vm_stat on a Mac)", async () => {
    Object.assign(memoryDeps, realMemoryDeps);
    const m = readServerMemory();
    expect(m.panel_rss_bytes).toBeGreaterThan(0);
    expect(m.system_total_bytes).toBeGreaterThanOrEqual(m.system_free_bytes);
    const available = await readAvailableBytes();
    expect(available).not.toBeNull();
    expect(available!).toBeGreaterThan(0);
    expect(available!).toBeLessThanOrEqual(m.system_total_bytes);
  });

  it("on macOS takes vm_stat's figure, and none at all when vm_stat gives nothing usable", async () => {
    Object.assign(memoryDeps, { platform: () => "darwin" as const, freemem: () => ARM_FREE_LIST, totalmem: () => 32768 * MB, vmStat: async () => VM_STAT_ARM });
    expect(await readAvailableBytes()).toBe(ARM_AVAILABLE);
    memoryDeps.vmStat = async () => "";
    expect(await readAvailableBytes()).toBeNull();
    memoryDeps.vmStat = async () => {
      throw new Error("spawn failed");
    };
    expect(await readAvailableBytes()).toBeNull();
    // A figure above the machine's memory is a misreading.
    memoryDeps.vmStat = async () => VM_STAT_ARM;
    memoryDeps.totalmem = () => 4096 * MB;
    expect(await readAvailableBytes()).toBeNull();
    // Windows and Linux: os.freemem() is already what the system can hand out; vm_stat is not run.
    Object.assign(memoryDeps, { platform: () => "linux" as const, freemem: () => 3000 * MB, vmStat: async () => { throw new Error("must not run"); } });
    expect(await readAvailableBytes()).toBe(3000 * MB);
  });

  it("flags a changed project and a purge the host did not do", () => {
    const args = AeMemoryPurgeSchema.parse({ target: "ram", confirm_undo_purge: true, expect: expectArg });
    expect(purgeMismatches(args, read(1), read(1), { target: "ram", purged: true })).toEqual([]);
    expect(purgeMismatches(args, read(1), read(1, { project_path: "C:/x.aep", dirty: true }), { target: "ram", purged: false }).map((m) => m.path)).toEqual([
      "project_path",
      "dirty",
      "purged",
    ]);
    const watchdog = AeMemoryPurgeSchema.parse({ target: "image", only_above_mb: 1000, expect: expectArg });
    expect(purgeMismatches(watchdog, read(1), read(1), { target: "image", purged: false })).toEqual([]);
  });
});

describe("tools with a fake bridge", () => {
  it("ae_memory_status reads AE once and adds the panel's numbers and the pre-flight", async () => {
    const { ctx, calls } = fakeAe({ memoryRead: [read(6000 * MB)] });
    const args = AeMemoryStatusSchema.parse({ warn_above_mb: 5000, prefs: [{ section: "S", key: "K" }] });
    const out = (await tool("ae_memory_status").handler(args, ctx)) as any;
    expect(calls.map((c) => c.fn)).toEqual(["memoryRead"]);
    expect(calls[0].script).toContain('"section":"S"');
    expect(out.ae.memory_in_use_bytes).toBe(6000 * MB);
    expect(out.server.panel_rss_bytes).toBeGreaterThan(0);
    // Windows: os.freemem() is already what the system can hand out.
    expect(out.server).toMatchObject({ system_free_bytes: 8000 * MB, system_available_bytes: 8000 * MB, system_total_bytes: 32768 * MB });
    expect(out.preflight.warnings.some((w: string) => w.includes("6000 MB"))).toBe(true);
  });

  it("ae_memory_status: the pre-flight carries the GPU warning and is not ready at level high", async () => {
    const saved = { ...resourceDeps };
    try {
      resetResourceCache();
      Object.assign(resourceDeps, {
        platform: () => "win32" as const,
        run: async () => ({ ok: true, adapters: [{ luid: "a", used_mb: 22.5 * 1024 }], totals: [{ name: "RTX 4090", total_mb: 24 * 1024 }], processes: [{ pid: 41264, name: "Cinema 4D", gpu_mb: 9000 }] }),
      });
      // The memory reading is the fixed 8000 MB of the beforeEach, not this machine's (a macOS runner read 64 MB free and put
      // its RAM warning first), so the GPU alone makes it not ready.
      const { ctx } = fakeAe({ memoryRead: [read(2000 * MB)] });
      const out = (await tool("ae_memory_status").handler(AeMemoryStatusSchema.parse({ min_free_mb: 100 }), ctx)) as any;
      expect(out.preflight.ready).toBe(false);
      expect(out.preflight.warnings).toHaveLength(1);
      expect(out.preflight.warnings[0]).toMatch(/94 % full.*Cinema 4D \(pid 41264\)/);
      expect(tool("ae_memory_status").description).toMatch(/GPU memory/);
    } finally {
      Object.assign(resourceDeps, saved);
      resetResourceCache();
    }
  });

  it("ae_memory_status runs no GPU probe unless a pre-flight check was asked for", async () => {
    const saved = { ...resourceDeps };
    let probes = 0;
    try {
      resetResourceCache();
      Object.assign(resourceDeps, { platform: () => "win32" as const, run: async () => (probes++, null) });
      const plain = fakeAe({ memoryRead: [read(2000 * MB)] });
      const out = (await tool("ae_memory_status").handler(AeMemoryStatusSchema.parse({}), plain.ctx)) as any;
      expect(probes).toBe(0);
      // No GPU warning without a probe, and no RAM warning with the fixed reading of the beforeEach.
      expect(out.preflight).toEqual({ ready: true, warnings: [] });
      const asked = fakeAe({ memoryRead: [read(2000 * MB)] });
      await tool("ae_memory_status").handler(AeMemoryStatusSchema.parse({ warn_above_mb: 8000 }), asked.ctx);
      expect(probes).toBe(1);
    } finally {
      Object.assign(resourceDeps, saved);
      resetResourceCache();
    }
  });

  it("ae_memory_status on a Mac checks the RAM vm_stat counts as available, not the free page list", async () => {
    // What CI's macOS runner had: os.freemem() about 100 MB (the kernel keeps few pages free), most of the cache inactive.
    Object.assign(memoryDeps, { platform: () => "darwin" as const, freemem: () => ARM_FREE_LIST, totalmem: () => 32768 * MB, vmStat: async () => VM_STAT_ARM });
    const mac = fakeAe({ memoryRead: [read(2000 * MB)] });
    const out = (await tool("ae_memory_status").handler(AeMemoryStatusSchema.parse({}), mac.ctx)) as any;
    expect(out.server).toMatchObject({ system_free_bytes: ARM_FREE_LIST, system_available_bytes: ARM_AVAILABLE, system_total_bytes: 32768 * MB });
    expect(out.preflight).toEqual({ ready: true, warnings: [] });
    // A Mac that really is short: little inactive either.
    memoryDeps.vmStat = async () => VM_STAT_ARM.replace(/^Pages inactive:\s+\d+\./m, "Pages inactive:                           20000.");
    const short = fakeAe({ memoryRead: [read(2000 * MB)] });
    const tight = (await tool("ae_memory_status").handler(AeMemoryStatusSchema.parse({}), short.ctx)) as any;
    expect(tight.preflight.ready).toBe(false);
    expect(tight.preflight.warnings).toEqual([
      `The system has ${Math.round(((3946 + 2539 + 20000) * 16384) / MB)} MB of available RAM, below 1024 MB. Close other apps or purge before a heavy batch or render.`,
    ]);
    // vm_stat gave nothing: the free page list is still reported, but not judged.
    memoryDeps.vmStat = async () => "";
    const blind = fakeAe({ memoryRead: [read(2000 * MB)] });
    const unread = (await tool("ae_memory_status").handler(AeMemoryStatusSchema.parse({}), blind.ctx)) as any;
    expect(unread.server).toMatchObject({ system_free_bytes: ARM_FREE_LIST, system_available_bytes: null });
    expect(unread.preflight).toEqual({ ready: true, warnings: ["The system's available RAM could not be read, so it was not checked against 1024 MB."] });
  });

  it("ae_memory_purge guards, reads, purges, and reads back in a separate call", async () => {
    const { ctx, calls } = fakeAe({
      memoryRead: [read(6000 * MB), read(2000 * MB)],
      memoryPurge: [{ target: "ram", purge_constant: "ALL_MEMORY_CACHES", purged: true, skipped_reason: null, undo_history_cleared: false, disk_cache_cleared: false }],
    });
    const args = AeMemoryPurgeSchema.parse({ target: "ram", confirm_undo_purge: true, expect: expectArg });
    const out = (await tool("ae_memory_purge").handler(args, ctx)) as any;
    expect(calls.map((c) => c.fn)).toEqual(["checkGuard", "memoryRead", "memoryPurge", "memoryRead"]);
    expect(out.checkpoint.status).toBe("skipped");
    expect(out.checkpoint.reason).toContain("no checkpoint");
    expect(calls[2].script).toContain('"expect"');
    expect(out.receipt.matches).toBe(true);
    expect(out.memory_in_use_bytes).toEqual({ before: 6000 * MB, after: 2000 * MB, freed: 4000 * MB });
    expect(out.warnings.some((w: string) => w.includes("RAM preview"))).toBe(true);
  });

  it("an undo purge says Ctrl+Z is gone, and memory not dropping is not a mismatch", async () => {
    const { ctx } = fakeAe({
      memoryRead: [read(1000 * MB), read(1000 * MB)],
      memoryPurge: [{ target: "undo", purge_constant: "UNDO_CACHES", purged: true, skipped_reason: null, undo_history_cleared: true, disk_cache_cleared: false }],
    });
    const args = AeMemoryPurgeSchema.parse({ target: "undo", confirm_undo_purge: true, expect: expectArg });
    const out = (await tool("ae_memory_purge").handler(args, ctx)) as any;
    expect(out.undo_history_cleared).toBe(true);
    expect(out.warnings[0]).toContain("Ctrl+Z");
    expect(out.receipt.matches).toBe(true);
  });

  it("a failed read-back still carries the undo warning from the write's own result", async () => {
    const { ctx } = fakeAe({
      memoryRead: [read(1000 * MB)],
      memoryPurge: [{ target: "undo", purge_constant: "UNDO_CACHES", purged: true, skipped_reason: null, undo_history_cleared: true, disk_cache_cleared: false }],
    });
    const args = AeMemoryPurgeSchema.parse({ target: "undo", confirm_undo_purge: true, expect: expectArg });
    const out = (await tool("ae_memory_purge").handler(args, ctx)) as any;
    expect(out.receipt.matches).toBe(false);
    expect(out.undo_history_cleared).toBe(true);
    expect(out.warnings.some((w: string) => w.includes("Ctrl+Z"))).toBe(true);
  });

  it("a purge adds no undo step, moves the baseline once, and records a purge that cleared or may have cleared undo", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-memory-s-"));
    tmpDirs.push(dir);
    const tracker = installSessionTracking({ dataDir: dir });
    try {
      const snap = {
        project_path: "<unsaved>", dirty: false, revision: null, num_items: 0, item_ids: [], items_truncated: false,
        active_item: null, ae_version: "26.2.1", build: null, render_queue: null, comps: [],
      };
      tracker.record(snap as any, { op_id: null, tool: "seed" });
      const baselineBefore = tracker.steps().length;
      const { ctx, calls } = fakeAe({
        memoryRead: [read(1000 * MB), read(1000 * MB), read(1000 * MB), read(1000 * MB), read(1000 * MB), read(1000 * MB)],
        sessionSnapshot: [snap, snap, snap, snap, snap],
        memoryPurge: [
          { target: "image", purge_constant: "IMAGE_CACHES", purged: true, skipped_reason: null, undo_history_cleared: false, undo_history_may_be_cleared: false, disk_cache_cleared: false },
          { target: "undo", purge_constant: "UNDO_CACHES", purged: true, skipped_reason: null, undo_history_cleared: true, undo_history_may_be_cleared: false, disk_cache_cleared: false },
          { target: "ram", purge_constant: "ALL_MEMORY_CACHES", purged: true, skipped_reason: null, undo_history_cleared: null, undo_history_may_be_cleared: true, disk_cache_cleared: false },
        ],
      });
      const out1 = (await tool("ae_memory_purge").handler(AeMemoryPurgeSchema.parse({ target: "image", expect: expectArg }), ctx)) as any;
      const base1 = tracker.lastBaseline();
      expect(base1?.op_id).toBe(out1.op_id);
      expect(base1?.tool).toBe("ae_memory_purge");
      expect(calls.filter((c) => c.fn === "sessionSnapshot").length).toBe(2); // before the write, and the baseline move after it
      expect(tracker.steps().length).toBe(baselineBefore);
      expect(tracker.steps()).toEqual([]);
      expect(tracker.undoPurge()).toEqual({ purgedAt: null, maybePurgedAt: null });
      await tool("ae_memory_purge").handler(AeMemoryPurgeSchema.parse({ target: "undo", confirm_undo_purge: true, expect: expectArg }), ctx);
      expect(tracker.steps()).toEqual([]);
      expect(tracker.undoPurge().purgedAt).not.toBeNull();
      expect(tracker.undoPurge().maybePurgedAt).toBeNull();
      expect(tracker.reopenedAt()).toBeNull();
    } finally {
      resetSessionTracking();
    }
  });

  it("a ram purge that may have cleared undo is recorded too", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-memory-s-"));
    tmpDirs.push(dir);
    const tracker = installSessionTracking({ dataDir: dir });
    try {
      const { ctx } = fakeAe({
        memoryRead: [read(1000 * MB), read(1000 * MB)],
        memoryPurge: [{ target: "ram", purge_constant: "ALL_MEMORY_CACHES", purged: true, skipped_reason: null, undo_history_cleared: null, undo_history_may_be_cleared: true, disk_cache_cleared: false }],
      });
      await tool("ae_memory_purge").handler(AeMemoryPurgeSchema.parse({ target: "ram", confirm_undo_purge: true, expect: expectArg }), ctx);
      expect(tracker.steps()).toEqual([]);
      expect(tracker.undoPurge().maybePurgedAt).not.toBeNull();
      expect(tracker.undoPurge().purgedAt).toBeNull();
      expect(tracker.reopenedAt()).toBeNull();
    } finally {
      resetSessionTracking();
    }
  });

  it("a failed read-back goes into the receipt instead of throwing", async () => {
    const { ctx } = fakeAe({
      memoryRead: [read(1000 * MB)],
      memoryPurge: [{ target: "image", purge_constant: "IMAGE_CACHES", purged: true, skipped_reason: null, undo_history_cleared: false, disk_cache_cleared: false }],
    });
    const args = AeMemoryPurgeSchema.parse({ target: "image", expect: expectArg });
    const out = (await tool("ae_memory_purge").handler(args, ctx)) as any;
    expect(out.applied).toBe(true);
    expect(out.receipt.matches).toBe(false);
    expect(out.purged).toBe(true);
  });
});

// ---------- host functions under node:vm ----------

const SAVED = { project_path: "C:/Work/job.aep" };

function host(opts: { saved?: boolean; withRam?: boolean; memory?: number | null } = {}) {
  const project = new FakeProject();
  if (opts.saved) project.file = { fsName: SAVED.project_path };
  const purged: number[] = [];
  const prefs: Record<string, unknown> = { "Mem|Cache": 4096, "Mem|Path": "D:/cache", "Mem|On": 1 };
  const h = loadHost(project, ["memory.jsx"], {
    memoryInUse: opts.memory === undefined ? 3000 * MB : opts.memory,
    purge: (v: number) => purged.push(v),
    preferences: {
      havePref: (s: string, k: string) => `${s}|${k}` in prefs,
      getPrefAsLong: (s: string, k: string) => Number(prefs[`${s}|${k}`]),
      getPrefAsString: (s: string, k: string) => String(prefs[`${s}|${k}`]),
      getPrefAsBool: (s: string, k: string) => Boolean(prefs[`${s}|${k}`]),
      getPrefAsFloat: (s: string, k: string) => Number(prefs[`${s}|${k}`]),
    },
  });
  const consts: Record<string, number> = { IMAGE_CACHES: 1, SNAPSHOT_CACHES: 2, UNDO_CACHES: 3, ALL_CACHES: 4 };
  if (opts.withRam !== false) consts.ALL_MEMORY_CACHES = 5;
  h.G.PurgeTarget = consts;
  return { ...h, project, purged };
}

describe("memory.jsx", () => {
  it("reports memory, the project state, and which purge targets exist", () => {
    const { A } = host({ withRam: false });
    const r = A.memoryRead({});
    expect(r.memory_in_use_bytes).toBe(3000 * MB);
    expect(r.project_path).toBe("<unsaved>");
    expect(r.dirty).toBe(false);
    expect(r.purge_targets_available).toMatchObject({ image: true, ram: false, undo: true });
  });

  it("gives null for a memory reading AE does not give", () => {
    const { A } = host({ memory: null });
    expect(A.memoryRead({}).memory_in_use_bytes).toBeNull();
  });

  it("reads named preferences by type and reports a missing key as exists: false", () => {
    const { A } = host();
    const r = A.memoryRead({
      prefs: [
        { section: "Mem", key: "Cache" },
        { section: "Mem", key: "Path", type: "string" },
        { section: "Mem", key: "On", type: "bool" },
        { section: "Mem", key: "Nope" },
      ],
    });
    expect(r.prefs.map((p: any) => [p.exists, p.value])).toEqual([
      [true, 4096],
      [true, "D:/cache"],
      [true, true],
      [false, null],
    ]);
  });

  it("refuses bad preference requests before reading", () => {
    const { A } = host();
    expect(() => A.memoryRead({ prefs: [{ section: "", key: "k" }] })).toThrow(/needs a section and a key/);
    expect(() => A.memoryRead({ prefs: [{ section: "S", key: "k", type: "double" }] })).toThrow(/type must be/);
    expect(() => A.memoryRead({ prefs: new Array(21).fill({ section: "S", key: "k" }) })).toThrow(/at most 20/);
  });

  it("purges RAM caches without an undo group and says undo may be cleared", () => {
    const { A, undo, purged } = host({ saved: true });
    const r = A.memoryPurge({ target: "ram", confirm_undo_purge: true, expect: SAVED });
    expect(r).toMatchObject({ purged: true, purge_constant: "ALL_MEMORY_CACHES", undo_history_cleared: null, undo_history_may_be_cleared: true, disk_cache_cleared: false });
    expect(purged).toEqual([5]);
    expect(undo.begun).toBe(0);
    const img = A.memoryPurge({ target: "image", expect: SAVED });
    expect(img).toMatchObject({ undo_history_cleared: false, undo_history_may_be_cleared: false });
    expect(undo.begun).toBe(0);
  });

  it("treats an unreadable dirty flag as not clean", () => {
    const { A, project, purged } = host({ saved: true });
    (project as any).dirty = undefined;
    expect(A.memoryRead({}).dirty).toBeNull();
    expect(() => A.memoryPurge({ target: "undo", confirm_undo_purge: true, expect: SAVED })).toThrow(/unsaved changes/);
    expect(purged).toEqual([]);
  });

  it("reads a preference from a named pref file and refuses an unknown one", () => {
    const { A, G } = host();
    G.PREFType = { PREF_Type_MACHINE_INDEPENDENT: 7 };
    const seen: unknown[][] = [];
    const base = G.app.preferences;
    G.app.preferences = { ...base, havePref: (...a: unknown[]) => (seen.push(a), true), getPrefAsLong: () => 9 };
    const r = A.memoryRead({ prefs: [{ section: "S", key: "K", pref_file: "machine_independent" }, { section: "S", key: "K", pref_file: "machine_independent_output" }] });
    expect(seen[0]).toEqual(["S", "K", 7]);
    expect(r.prefs[0]).toMatchObject({ exists: true, value: 9, pref_file: "machine_independent" });
    expect(r.prefs[1].error).toMatch(/no PREFType/);
    expect(() => A.memoryRead({ prefs: [{ section: "S", key: "K", pref_file: "bogus" }] })).toThrow(/pref_file must be/);
  });

  it("gates ram like undo: a confirm flag, a saved project and no unsaved changes", () => {
    const { A, project, purged } = host({ saved: true });
    expect(() => A.memoryPurge({ target: "ram", expect: SAVED })).toThrow(/confirm_undo_purge/);
    expect(() => A.memoryPurge({ target: "ram", only_above_mb: 1, confirm_undo_purge: false, expect: SAVED })).toThrow(/confirm_undo_purge/);
    project.dirty = true;
    expect(() => A.memoryPurge({ target: "ram", confirm_undo_purge: true, expect: SAVED })).toThrow(/unsaved changes/);
    expect(purged).toEqual([]);
    const fresh = host();
    expect(() => fresh.A.memoryPurge({ target: "ram", confirm_undo_purge: true, expect: GUARD })).toThrow(/never been saved/);
    expect(fresh.purged).toEqual([]);
    // snapshot keeps needing nothing.
    expect(fresh.A.memoryPurge({ target: "snapshot", expect: GUARD })).toMatchObject({ purged: true });
  });

  it("refuses ram on an AE without ALL_MEMORY_CACHES before purging", () => {
    const { A, purged, undo } = host({ withRam: false, saved: true });
    expect(() => A.memoryPurge({ target: "ram", confirm_undo_purge: true, expect: SAVED })).toThrow(/AE 24\.3\+/);
    expect(purged).toEqual([]);
    expect(undo.begun).toBe(0);
  });

  it("refuses a bad target, a bad threshold and a guard mismatch", () => {
    const { A, purged } = host();
    expect(() => A.memoryPurge({ target: "gpu", expect: GUARD })).toThrow(/target must be/);
    expect(() => A.memoryPurge({ target: "image", only_above_mb: -1, expect: GUARD })).toThrow(/only_above_mb/);
    expect(() => A.memoryPurge({ target: "image", expect: { project_path: "C:/other.aep" } })).toThrow(/Target guard refused/);
    expect(purged).toEqual([]);
  });

  it("purges undo only with the confirm flag, a saved project and no unsaved changes", () => {
    const { A, project, purged, undo } = host({ saved: true });
    expect(() => A.memoryPurge({ target: "undo", expect: SAVED })).toThrow(/confirm_undo_purge/);
    project.dirty = true;
    expect(() => A.memoryPurge({ target: "undo", confirm_undo_purge: true, expect: SAVED })).toThrow(/unsaved changes/);
    expect(purged).toEqual([]);
    project.dirty = false;
    const r = A.memoryPurge({ target: "undo", confirm_undo_purge: true, expect: SAVED });
    expect(r).toMatchObject({ purged: true, undo_history_cleared: true });
    expect(purged).toEqual([3]);
    expect(undo.begun).toBe(0);
  });

  it("refuses undo and all on a project that was never saved", () => {
    const { A, purged } = host();
    expect(() => A.memoryPurge({ target: "undo", confirm_undo_purge: true, expect: GUARD })).toThrow(/never been saved/);
    expect(() => A.memoryPurge({ target: "all", confirm_undo_purge: true, confirm_disk_cache_wipe: true, expect: GUARD })).toThrow(/never been saved/);
    expect(purged).toEqual([]);
  });

  it("wipes all caches only with its own confirm flag", () => {
    const { A, purged } = host({ saved: true });
    expect(() => A.memoryPurge({ target: "all", confirm_undo_purge: true, expect: SAVED })).toThrow(/confirm_disk_cache_wipe/);
    expect(() => A.memoryPurge({ target: "all", confirm_disk_cache_wipe: true, expect: SAVED })).toThrow(/confirm_undo_purge/);
    const r = A.memoryPurge({ target: "all", confirm_undo_purge: true, confirm_disk_cache_wipe: true, expect: SAVED });
    expect(r).toMatchObject({ purged: true, disk_cache_cleared: true, undo_history_cleared: null });
    expect(purged).toEqual([4]);
  });

  it("only_above_mb skips below the threshold and when AE gives no reading", () => {
    const low = host();
    expect(low.A.memoryPurge({ target: "image", only_above_mb: 4000, expect: GUARD })).toMatchObject({ purged: false, skipped_reason: "below_threshold" });
    expect(low.purged).toEqual([]);
    expect(low.undo.begun).toBe(0);
    const none = host({ memory: null });
    expect(none.A.memoryPurge({ target: "image", only_above_mb: 1, expect: GUARD })).toMatchObject({ purged: false, skipped_reason: "memory_unavailable" });
    const high = host();
    expect(high.A.memoryPurge({ target: "image", only_above_mb: 1000, expect: GUARD })).toMatchObject({ purged: true });
    expect(high.purged).toEqual([1]);
  });
});
