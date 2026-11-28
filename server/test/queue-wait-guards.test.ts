/**
 * SingleWriterQueue.addWaitGuard: extra wait guards next to the primary one (setWaitGuard).
 * The first refusal wins, in the order primary, then the added ones; a remover takes one away.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SingleWriterQueue, type QueueWaitGuard } from "../src/queue.js";

afterEach(() => {
  vi.useRealTimers();
});

const refuse = (text: string): QueueWaitGuard => async () => new Error(text);
const keepWaiting: QueueWaitGuard = async () => null;

/** A queue whose lease is held by "holder"; returns the queue and the release function. */
async function held(): Promise<{ q: SingleWriterQueue; release: () => void }> {
  const q = new SingleWriterQueue();
  const lease = await q.acquire("holder");
  return { q, release: () => lease.release() };
}

describe("addWaitGuard", () => {
  it("a waiter with no guard just waits for its turn", async () => {
    const { q, release } = await held();
    const waiting = q.acquire("next");
    release();
    const lease = await waiting;
    expect(lease.op).toBe("next");
    lease.release();
  });

  it("refuses a waiter when an added guard refuses, drops it from the queue and leaves the holder alone", async () => {
    const { q, release } = await held();
    q.addWaitGuard(refuse("busy with a product"));
    await expect(q.acquire("next")).rejects.toThrow("busy with a product");
    expect(q.depth).toBe(0);
    expect(q.inFlight).toBe("holder");
    release();
  });

  it("asks the guards in order and the first refusal wins; later guards are not asked", async () => {
    const { q, release } = await held();
    const asked: string[] = [];
    q.addWaitGuard(async () => (asked.push("a"), null));
    q.addWaitGuard(async () => (asked.push("b"), new Error("from b")));
    q.addWaitGuard(async () => (asked.push("c"), new Error("from c")));
    await expect(q.acquire("next")).rejects.toThrow("from b");
    expect(asked).toEqual(["a", "b"]);
    release();
  });

  it("the primary guard (setWaitGuard) is asked before the added ones", async () => {
    const { q, release } = await held();
    q.addWaitGuard(refuse("added"));
    q.setWaitGuard(refuse("primary"));
    await expect(q.acquire("next")).rejects.toThrow("primary");
    release();
  });

  it("setWaitGuard replaces only the primary guard: the added ones stay, null removes just the primary", async () => {
    const { q, release } = await held();
    q.setWaitGuard(refuse("primary one"));
    q.addWaitGuard(refuse("added"));
    q.setWaitGuard(refuse("primary two"));
    await expect(q.acquire("a")).rejects.toThrow("primary two");
    q.setWaitGuard(null);
    await expect(q.acquire("b")).rejects.toThrow("added");
    release();
  });

  it("the function addWaitGuard returns removes that guard only", async () => {
    const { q, release } = await held();
    const removeFirst = q.addWaitGuard(refuse("first"));
    q.addWaitGuard(refuse("second"));
    await expect(q.acquire("a")).rejects.toThrow("first");
    removeFirst();
    removeFirst(); // twice is harmless
    await expect(q.acquire("b")).rejects.toThrow("second");
    release();
  });

  it("with every guard removed a waiter waits as before", async () => {
    const { q, release } = await held();
    const remove = q.addWaitGuard(refuse("gone"));
    remove();
    const waiting = q.acquire("next");
    release();
    const lease = await waiting;
    expect(lease.op).toBe("next");
    lease.release();
  });

  it("a guard that throws or rejects counts as keep waiting, and the next guard is still asked", async () => {
    const { q, release } = await held();
    q.addWaitGuard(async () => {
      throw new Error("guard bug");
    });
    q.addWaitGuard(() => {
      throw new Error("sync guard bug");
    });
    q.addWaitGuard(refuse("the real refusal"));
    await expect(q.acquire("next")).rejects.toThrow("the real refusal");
    release();
  });

  it("guards that keep it waiting let the waiter through when the holder releases", async () => {
    const { q, release } = await held();
    q.addWaitGuard(keepWaiting);
    q.addWaitGuard(keepWaiting);
    const waiting = q.acquire("next");
    release();
    const lease = await waiting;
    expect(lease.op).toBe("next");
    lease.release();
  });

  it("asks again while the waiter waits: a guard that refuses only later still refuses it", async () => {
    vi.useFakeTimers();
    const { q, release } = await held();
    let refusing = false;
    q.addWaitGuard(async () => (refusing ? new Error("now busy") : null));
    const waiting = q.acquire("next");
    const outcome = waiting.then(
      () => "got the lease",
      (e: Error) => e.message
    );
    await vi.advanceTimersByTimeAsync(4_000);
    refusing = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await outcome).toBe("now busy");
    expect(q.depth).toBe(0);
    release();
  });

  it("a guard added after a waiter started waiting is used by the next waiter", async () => {
    const { q, release } = await held();
    const early = q.acquire("early");
    q.addWaitGuard(refuse("late guard"));
    await expect(q.acquire("later")).rejects.toThrow("late guard");
    release();
    const lease = await early;
    expect(lease.op).toBe("early");
    lease.release();
  });
});
