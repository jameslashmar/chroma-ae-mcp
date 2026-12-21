import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cardMatches, eligibleCards, GpuQueue, GpuQueueError, processAlive, type GpuLease, type GpuQueueOptions } from "../src/segment/gpu-queue.js";
import type { GpuInfo } from "../src/segment/install.js";

// The queue runs against real lock files in a temp folder and a stand-in for nvidia-smi (the probe option).
const U1 = "GPU-11111111-1111-1111-1111-111111111111";
const U2 = "GPU-22222222-2222-2222-2222-222222222222";
const U3 = "GPU-33333333-3333-3333-3333-333333333333";
const U4 = "GPU-44444444-4444-4444-4444-444444444444";
const RTX5090: GpuInfo = { name: "NVIDIA GeForce RTX 5090", memory_mb: 32607, compute_capability: "12.0", driver: "590.1", uuid: U1 };
const RTX4090: GpuInfo = { name: "NVIDIA GeForce RTX 4090", memory_mb: 24564, compute_capability: "8.9", driver: "590.1", uuid: U2 };
const SMALL: GpuInfo = { name: "NVIDIA GeForce RTX 3050 3GB", memory_mb: 3000, compute_capability: "8.6", driver: "590.1", uuid: U3 };
const OLD: GpuInfo = { name: "NVIDIA GeForce GTX 1080 Ti", memory_mb: 11264, compute_capability: "6.1", driver: "590.1", uuid: U4 };

const tmpDirs: string[] = [];
const queues: GpuQueue[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-gpuq-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  queues.length = 0;
});

function queue(gpus: GpuInfo[], o: Partial<GpuQueueOptions> = {}, dir = tmp()) {
  const q = new GpuQueue({ dataDir: dir, probe: async () => gpus, pollMs: 20, ...o });
  queues.push(q);
  return { q, dir, locks: path.join(dir, "gpu-locks") };
}

const lockFile = (locks: string, uuid: string): string => path.join(locks, `${uuid}.json`);
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};
/** A promise's state without waiting for it. */
const peek = async <T>(p: Promise<T>): Promise<"pending" | "resolved" | "rejected"> =>
  Promise.race([p.then(() => "resolved" as const, () => "rejected" as const), settle(30).then(() => "pending" as const)]);

describe("eligibleCards", () => {
  it("keeps cards with a UUID, 8000 MiB and compute capability 8.0, fastest first", () => {
    const cards = eligibleCards([OLD, RTX4090, SMALL, RTX5090, { ...RTX4090, uuid: undefined }]);
    expect(cards.map((c) => c.uuid)).toEqual([U1, U2]);
  });

  it("drops a 6 GB card and keeps an 8 GB one (8192 MiB)", () => {
    const six: GpuInfo = { ...SMALL, name: "NVIDIA GeForce RTX 3050 6GB", memory_mb: 6144 };
    const eight: GpuInfo = { ...SMALL, name: "NVIDIA GeForce RTX 3070", memory_mb: 8192, uuid: U4 };
    expect(eligibleCards([six, eight]).map((c) => c.uuid)).toEqual([U4]);
  });

  it("matches a card by UUID or part of its name, in any case", () => {
    const [c] = eligibleCards([RTX4090]);
    expect(cardMatches(c, U2.toLowerCase())).toBe(true);
    expect(cardMatches(c, "4090")).toBe(true);
    expect(cardMatches(c, "rtx 4090")).toBe(true);
    expect(cardMatches(c, "5090")).toBe(false);
    expect(cardMatches(c, " ")).toBe(false);
  });

  it("knows its own process is alive and a made-up one is not", () => {
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(0)).toBe(false);
    expect(processAlive(2 ** 31 - 2)).toBe(false);
  });
});

describe("GpuQueue", () => {
  it("runs two jobs at once on two cards, the fastest first, and a third waits for the first card to free", async () => {
    const { q, locks } = queue([RTX4090, RTX5090, SMALL]);
    const a = q.request("job-a");
    const b = q.request("job-b");
    const c = q.request("job-c");
    const la = await a.promise;
    const lb = await b.promise;
    expect([la.uuid, lb.uuid]).toEqual([U1, U2]);
    expect(la.name).toContain("5090");
    expect(await peek(c.promise)).toBe("pending");
    expect([a.position(), b.position(), c.position()]).toEqual([0, 0, 1]);
    expect(q.position("job-c")).toBe(1);
    expect(q.position("job-a")).toBe(0);
    expect(q.position("nobody")).toBeNull();
    expect(fs.existsSync(lockFile(locks, U1))).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockFile(locks, U2), "utf8"))).toMatchObject({ pid: process.pid, job: "job-b" });

    const states = await q.cards();
    expect(states.map((s) => [s.uuid, s.state, s.job, s.holder])).toEqual([
      [U1, "busy", "job-a", "this"],
      [U2, "busy", "job-b", "this"],
    ]);
    expect(states[0].waiting).toBe(1);

    // the second card frees first: the waiting job takes that one
    lb.release();
    const lc = await c.promise;
    expect(lc.uuid).toBe(U2);
    expect(c.position()).toBe(0);
    la.release();
    lc.release();
    await settle();
    expect(fs.readdirSync(locks)).toEqual([]);
    expect((await q.cards()).every((s) => s.state === "free")).toBe(true);
  });

  it("tells a job its place once the cards were looked at: 0 for a free card, never a false 1", async () => {
    const { q } = queue([RTX5090]);
    const a = q.request("a");
    const b = q.request("b");
    expect(await a.placed).toBe(0);
    expect(await b.placed).toBe(1);
    b.cancel();
    const c = q.request("c");
    expect(await c.placed).toBe(1);
    c.cancel();
    expect(await c.placed).toBe(1); // already told
    const none = queue([]).q.request("d");
    expect(await none.placed).toBeNull();
    (await a.promise).release();
  });

  it("serves waiting jobs in the order they came (one card)", async () => {
    const { q } = queue([RTX5090]);
    const order: string[] = [];
    const tickets = ["one", "two", "three", "four"].map((id) => q.request(id));
    const done = tickets.map(async (t) => {
      const l = await t.promise;
      order.push(t.jobId);
      await settle(15);
      l.release();
    });
    await Promise.all(done);
    expect(order).toEqual(["one", "two", "three", "four"]);
  });

  it("gives a job that wants one card that card, and lets later jobs pass while it waits", async () => {
    const { q } = queue([RTX5090, RTX4090]);
    const hog = await q.request("hog", { prefer: "4090" }).promise;
    expect(hog.uuid).toBe(U2);
    const wants4090 = q.request("wants-4090", { prefer: U2.toLowerCase() });
    const anyCard = q.request("any");
    const la = await anyCard.promise;
    // the job behind took the free card instead of queueing behind one that waits for the busy card
    expect(la.uuid).toBe(U1);
    expect(await peek(wants4090.promise)).toBe("pending");
    expect(wants4090.position()).toBe(1);
    hog.release();
    expect((await wants4090.promise).uuid).toBe(U2);
  });

  it("fails a job that prefers a card that is not there, naming the cards", async () => {
    const { q } = queue([RTX5090, RTX4090]);
    const t = q.request("x", { prefer: "A100" });
    await expect(t.promise).rejects.toMatchObject({ code: "gpu_not_found", message: expect.stringContaining("RTX 4090") });
    expect(t.position()).toBeNull();
    // a preference for a card that exists but does not qualify is not found either
    const { q: q2 } = queue([RTX5090, SMALL]);
    await expect(q2.request("y", { prefer: "3050" }).promise).rejects.toMatchObject({ code: "gpu_not_found" });
  });

  it("fails every waiting job with no_gpu when no card qualifies", async () => {
    const { q } = queue([SMALL, OLD]);
    const a = q.request("a");
    const b = q.request("b");
    await expect(a.promise).rejects.toBeInstanceOf(GpuQueueError);
    await expect(b.promise).rejects.toMatchObject({ code: "no_gpu" });
    const { q: q2 } = queue([]);
    await expect(q2.request("c").promise).rejects.toMatchObject({ code: "no_gpu" });
    const { q: q3 } = queue([], {
      probe: async () => {
        throw new Error("nvidia-smi not found");
      },
    });
    await expect(q3.request("d").promise).rejects.toMatchObject({ code: "no_gpu", message: expect.stringContaining("nvidia-smi not found") });
  });

  it("does not use a card another live process holds, and takes it once that process is gone", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(lockFile(locks, U1), JSON.stringify({ pid: 4242, job: "elsewhere", at: new Date().toISOString() }));
    let alive = true;
    const { q } = queue([RTX5090, RTX4090], { pid: 1111, pidAlive: (pid) => (pid === 4242 ? alive : true) }, dir);
    const a = await q.request("a").promise;
    expect(a.uuid).toBe(U2); // the faster card is held by the other process
    const states = await q.cards();
    expect(states[0]).toMatchObject({ uuid: U1, state: "busy", holder: "other", pid: 4242, job: "elsewhere" });
    const b = q.request("b");
    expect(await peek(b.promise)).toBe("pending");
    // the other process exits without cleaning up: its lock is stale and the poll finds out
    alive = false;
    const lb = await b.promise;
    expect(lb.uuid).toBe(U1);
    expect(JSON.parse(fs.readFileSync(lockFile(locks, U1), "utf8"))).toMatchObject({ pid: 1111, job: "b" });
    a.release();
    lb.release();
  });

  it("takes over a stale lock at once", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(lockFile(locks, U1), JSON.stringify({ pid: 999999, job: "crashed", at: "2026-01-01T00:00:00Z" }));
    const { q } = queue([RTX5090], { pid: 1111, pidAlive: (pid) => pid !== 999999 }, dir);
    const l = await q.request("fresh").promise;
    expect(l.uuid).toBe(U1);
    expect(JSON.parse(fs.readFileSync(lockFile(locks, U1), "utf8")).job).toBe("fresh");
    l.release();
    expect(fs.existsSync(lockFile(locks, U1))).toBe(false);
  });

  it("takes over a lock whose pid is alive but whose `at` is old (a reused pid after a crash or reboot)", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(lockFile(locks, U1), JSON.stringify({ pid: 4242, job: "crashed", at: new Date(Date.now() - 5 * 60_000).toISOString() }));
    const { q } = queue([RTX5090], { pid: 1111, pidAlive: () => true }, dir);
    const l = await q.request("fresh").promise;
    expect(JSON.parse(fs.readFileSync(lockFile(locks, U1), "utf8"))).toMatchObject({ pid: 1111, job: "fresh" });
    l.release();
    // a recently refreshed lock of a live pid is still a lock
    fs.writeFileSync(lockFile(locks, U1), JSON.stringify({ pid: 4242, job: "busy", at: new Date().toISOString() }));
    const t = q.request("blocked");
    expect(await peek(t.promise)).toBe("pending");
    expect((await q.cards())[0]).toMatchObject({ state: "busy", holder: "other" });
    t.cancel();
  });

  it("refreshes the `at` of a lock it holds, and only while the file is still its own", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    const { q } = queue([RTX5090], { pid: 1111, pidAlive: () => true, refreshMs: 15, verifyMs: 1 }, dir);
    const l = await q.request("long").promise;
    const first = JSON.parse(fs.readFileSync(lockFile(locks, U1), "utf8")).at as string;
    await waitFor(() => JSON.parse(fs.readFileSync(lockFile(locks, U1), "utf8")).at !== first);
    // another process took the card over: the refresh must not overwrite its lock
    const theirs = JSON.stringify({ pid: 2222, job: "theirs", at: "2026-12-01T00:00:00.000Z" });
    fs.writeFileSync(lockFile(locks, U1), theirs);
    await settle(80);
    expect(fs.readFileSync(lockFile(locks, U1), "utf8")).toBe(theirs);
    l.release();
    expect(fs.readFileSync(lockFile(locks, U1), "utf8")).toBe(theirs); // and releasing deletes only our own
  });

  it("backs off, deleting nothing, when another process took over the same stale lock at the same moment", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(lockFile(locks, U1), JSON.stringify({ pid: 999999, job: "crashed", at: "2026-01-01T00:00:00Z" }));
    const { q } = queue([RTX5090], { pid: 1111, pidAlive: (pid) => pid !== 999999, verifyMs: 120 }, dir);
    const t = q.request("loser");
    await waitFor(() => JSON.parse(fs.readFileSync(lockFile(locks, U1), "utf8")).pid === 1111);
    // the other process overwrites it before our check
    const theirs = JSON.stringify({ pid: 2222, job: "winner", at: new Date().toISOString() });
    fs.writeFileSync(lockFile(locks, U1), theirs);
    expect(await peek(t.promise)).toBe("pending");
    await settle(200);
    expect(fs.readFileSync(lockFile(locks, U1), "utf8")).toBe(theirs);
    expect(await peek(t.promise)).toBe("pending");
    t.cancel();
  });

  it("does not delete a lock that changed between judging it stale and deleting it", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(lockFile(locks, U1), JSON.stringify({ pid: 999999, job: "crashed", at: "2026-01-01T00:00:00Z" }));
    const theirs = JSON.stringify({ pid: 2222, job: "winner", at: new Date().toISOString() });
    let swapped = false;
    const pidAlive = (pid: number): boolean => {
      if (pid === 999999) {
        // judged stale; before we re-read it, another process replaces it with a live lock
        if (!swapped) {
          swapped = true;
          fs.writeFileSync(lockFile(locks, U1), theirs);
        }
        return false;
      }
      return true;
    };
    const { q } = queue([RTX5090], { pid: 1111, pidAlive, verifyMs: 1 }, dir);
    const t = q.request("careful");
    expect(await peek(t.promise)).toBe("pending");
    expect(fs.readFileSync(lockFile(locks, U1), "utf8")).toBe(theirs);
    t.cancel();
  });

  it("treats an old garbage lock file as no lock and a fresh one as a lock being written", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(lockFile(locks, U1), "{not json");
    const { q } = queue([RTX5090], { pid: 1111, pidAlive: () => true }, dir);
    const t = q.request("a");
    expect(await peek(t.promise)).toBe("pending");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile(locks, U1), old, old);
    expect((await t.promise).uuid).toBe(U1);
  });

  it("keeps two queues of two processes from putting two jobs on one card", async () => {
    const dir = tmp();
    const a = queue([RTX5090], { pid: 1, pidAlive: () => true }, dir).q;
    const b = queue([RTX5090], { pid: 2, pidAlive: () => true }, dir).q;
    const la = await a.request("a-job").promise;
    const tb = b.request("b-job");
    expect(await peek(tb.promise)).toBe("pending");
    expect((await b.cards())[0]).toMatchObject({ state: "busy", holder: "other", pid: 1 });
    la.release();
    const lb = await tb.promise;
    expect(lb.uuid).toBe(U1);
    // a lock is only deleted by the job that made it
    expect(JSON.parse(fs.readFileSync(lockFile(path.join(dir, "gpu-locks"), U1), "utf8"))).toMatchObject({ pid: 2, job: "b-job" });
    la.release();
    expect(fs.existsSync(lockFile(path.join(dir, "gpu-locks"), U1))).toBe(true);
    lb.release();
  });

  it("cancels a job that is waiting, without touching the others", async () => {
    const { q, locks } = queue([RTX5090]);
    const a = q.request("a");
    const la = await a.promise;
    const b = q.request("b");
    const c = q.request("c");
    await settle();
    expect(c.position()).toBe(2);
    b.cancel();
    await expect(b.promise).rejects.toMatchObject({ code: "cancelled" });
    expect(b.position()).toBeNull();
    expect(c.position()).toBe(1);
    expect(q.position("b")).toBeNull();
    la.release();
    const lc = await c.promise;
    expect(lc.uuid).toBe(U1);
    lc.release();
    expect(fs.readdirSync(locks)).toEqual([]);
  });

  it("gives the card back when a running job is cancelled, and when a lease is released twice", async () => {
    const { q, locks } = queue([RTX5090]);
    const a = q.request("a");
    const la = await a.promise;
    const b = q.request("b");
    a.cancel();
    const lb = await b.promise;
    expect(lb.uuid).toBe(U1);
    expect(JSON.parse(fs.readFileSync(lockFile(locks, U1), "utf8")).job).toBe("b");
    la.release(); // a second release of a's lease must not free b's card
    expect((await q.cards())[0]).toMatchObject({ state: "busy", job: "b" });
    lb.release();
    lb.release();
    expect((await q.cards())[0].state).toBe("free");
  });

  it("asks nvidia-smi once and again after refresh()", async () => {
    let probes = 0;
    const { q } = queue([], {
      probe: async () => {
        probes++;
        return [RTX5090];
      },
    });
    (await q.request("a").promise).release();
    (await q.request("b").promise).release();
    expect(probes).toBe(1);
    q.refresh();
    (await q.request("c").promise).release();
    expect(probes).toBe(2);
  });

  it("releases its lock files when the process exits (the exit hook is installed once a card is leased)", async () => {
    const { q } = queue([RTX5090]);
    const l: GpuLease = await q.request("a").promise;
    expect(process.listenerCount("exit")).toBeGreaterThan(0);
    l.release();
  });

  it("waits for a card with waitFor-style polling when the only card is held by another process", async () => {
    const dir = tmp();
    const locks = path.join(dir, "gpu-locks");
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(lockFile(locks, U1), JSON.stringify({ pid: 4242, job: "elsewhere", at: new Date().toISOString() }));
    const { q } = queue([RTX5090], { pid: 1, pidAlive: () => true }, dir);
    const t = q.request("a");
    await settle(80);
    expect(t.position()).toBe(1);
    fs.unlinkSync(lockFile(locks, U1));
    await waitFor(() => t.position() === 0);
    (await t.promise).release();
  });
});
