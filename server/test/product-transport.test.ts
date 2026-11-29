/**
 * ProductTransport: the CEP-event protocol (ack, progress, response, ping/pong, the open-and-retry
 * path, deadlines, late events) against the fake bus and fake product. Vitest fake timers drive every
 * wait, so the tests are exact and do not depend on machine load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTOMATION_EVENTS as EV,
  DEFAULT_TIMING,
  EVENT_DATA_MAX_CHARS,
  ProductTransport,
  type CallRequest,
  type CallResult,
  type LateEvent,
  type TransportTiming
} from "../src/products/transport.js";
import { FakeCepBus, FakeProduct, type FakeProductOptions } from "./support/fake-cep-bus.js";

const EXT = "london.chroma.gulp.panel";
const T: TransportTiming = {
  ackTimeoutMs: 100,
  openWaitMs: 1000,
  pingIntervalMs: 100,
  progressGraceMs: 5000,
  hardCapMaxMs: 1_800_000,
  deadlineGraceMs: 0,
  lateWatchMs: 10_000,
  pingTimeoutMs: 300
};

let bus: FakeCepBus;
let transport: ProductTransport;
let products: FakeProduct[] = [];
let logs: string[] = [];

function setup(timing: Partial<TransportTiming> = {}, busOpts: ConstructorParameters<typeof FakeCepBus>[0] = {}): void {
  bus = new FakeCepBus({ extensions: [{ id: EXT, name: "Gulp" }], ...busOpts });
  transport = new ProductTransport(bus.asBus(), { timing: { ...T, ...timing }, log: (l, m) => logs.push(`${l}: ${m}`) });
}
function gulp(actions: FakeProductOptions["actions"] = {}, extra: Partial<FakeProductOptions> = {}): FakeProduct {
  const p = new FakeProduct(bus, { product: "gulp", panelExtensionId: EXT, actions, ...extra });
  products.push(p);
  return p;
}
let seq = 0;
function req(over: Partial<CallRequest> = {}): CallRequest {
  seq += 1;
  return {
    id: `call-${seq}`,
    product: "gulp",
    action: "scan_folder",
    args: { folder: "D:/shots" },
    timeoutMs: 1000,
    panelExtensionId: EXT,
    ...over
  };
}
const adv = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const ack = (id: string, over: Record<string, unknown> = {}) =>
  bus.emit(EV.ack, { v: 1, id, product: "gulp", accepted: true, ...over });
const respond = (id: string, over: Record<string, unknown> = {}) =>
  bus.emit(EV.response, { v: 1, id, product: "gulp", ok: true, result: { n: 1 }, wrote: false, ...over });
const requestsFor = (id: string) => bus.sent(EV.request).filter((r) => r.id === id);

beforeEach(() => {
  vi.useFakeTimers();
  products = [];
  logs = [];
  setup();
});
afterEach(() => {
  for (const p of products) p.dispose();
  transport.dispose();
  bus.dispose();
  vi.useRealTimers();
});

describe("a normal call", () => {
  it("sends the contract request, gets ack then response", async () => {
    const g = gulp({ scan_folder: { result: { files: 3 }, wrote: false } });
    const r = req();
    const p = transport.call(r);
    await adv(50);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.kind).toBe("response");
    expect(res.response).toEqual({ ok: true, wrote: false, result: { files: 3 } });
    expect(res.acked).toBe(true);
    expect(res.opened).toBe(false);
    expect(res.retried).toBe(false);
    expect(g.requests).toHaveLength(1);
    expect(g.requests[0]).toEqual({
      v: 1,
      id: r.id,
      product: "gulp",
      action: "scan_folder",
      args: { folder: "D:/shots" },
      deadline_ms: 1000
    });
    expect(bus.dispatched.map((d) => d.type)).toEqual([EV.request]);
    expect(bus.opened).toEqual([]);
  });

  it("reports progress and passes wrote and undo_steps through", async () => {
    gulp({
      import_shot: { progress: [{ pct: 25, note: "scanning" }, { pct: 80 }], wrote: true, undoSteps: 5, result: { comp: "x" } }
    });
    const seen: Array<{ pct?: number; note?: string }> = [];
    const p = transport.call(req({ action: "import_shot", onProgress: (e) => seen.push({ pct: e.pct, note: e.note }) }));
    await adv(100);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response).toEqual({ ok: true, wrote: true, result: { comp: "x" }, undo_steps: 5 });
    expect(res.progressEvents).toBe(2);
    expect(res.lastProgress?.pct).toBe(80);
    expect(seen).toEqual([{ pct: 25, note: "scanning" }, { pct: 80, note: undefined }]);
  });

  it("returns an error response with wrote and normalised fields", async () => {
    gulp({
      import_shot: {
        respond: "error",
        wrote: true,
        error: { code: "disk_full", message: "No space.", next_steps: ["Free space", "Retry"] }
      }
    });
    const p = transport.call(req({ action: "import_shot" }));
    await adv(50);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response).toEqual({
      ok: false,
      wrote: true,
      error: { code: "disk_full", message: "No space.", next_steps: ["Free space", "Retry"] }
    });
  });

  it("reads data delivered as an already-parsed object", async () => {
    setup({}, { objectData: true });
    gulp({ scan_folder: { result: 7 } });
    const p = transport.call(req());
    await adv(50);
    expect(((await p) as Extract<CallResult, { kind: "response" }>).response.result).toBe(7);
  });

  it("leaves no timers and no listeners behind after a response, except none for late watching", async () => {
    gulp();
    const p = transport.call(req());
    await adv(50);
    await p;
    expect(vi.getTimerCount()).toBe(0);
    transport.dispose();
    expect(bus.listenerCount()).toBe(0);
  });
});

describe("races at the start", () => {
  it("a response before any ack counts as the ack", async () => {
    const r = req();
    const p = transport.call(r);
    respond(r.id, { wrote: true });
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.kind).toBe("response");
    expect(res.acked).toBe(true);
    expect(res.response.wrote).toBe(true);
    expect(bus.opened).toEqual([]);
  });

  it("a progress event before any ack counts as the ack and starts the deadline", async () => {
    const r = req({ timeoutMs: 1000 });
    const p = transport.call(r);
    await adv(50);
    bus.emit(EV.progress, { v: 1, id: r.id, pct: 10 });
    await adv(1000);
    await adv(0);
    // no ack ever came, but the 100 ms ack timer must not have fired after the progress
    expect(bus.opened).toEqual([]);
    expect(requestsFor(r.id)).toHaveLength(1);
    respond(r.id);
    await adv(10);
    expect((await p).kind).toBe("response");
  });

  it("accepted:false resolves from the ack and no response is awaited", async () => {
    const g = gulp({ import_shot: { ack: "reject", error: { code: "not_licensed", message: "No licence.", next_steps: ["Activate"] } } });
    const p = transport.call(req({ action: "import_shot" }));
    await adv(50);
    const res = (await p) as Extract<CallResult, { kind: "rejected" }>;
    expect(res.kind).toBe("rejected");
    expect(res.error).toEqual({ code: "not_licensed", message: "No licence.", next_steps: ["Activate"] });
    expect(res.acked).toBe(true);
    expect(g.requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("duplicate acks and duplicate responses are ignored (first wins)", async () => {
    const r = req();
    const p = transport.call(r);
    ack(r.id);
    ack(r.id, { accepted: false, error: { code: "late_reject", message: "x" } });
    respond(r.id, { result: "first" });
    respond(r.id, { result: "second", ok: false });
    await adv(50);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.result).toBe("first");
    expect(res.response.ok).toBe(true);
  });

  it("ignores events for other ids, other products, v:2, garbage and oversized data", async () => {
    gulp({ scan_folder: { result: "real", responseDelayMs: 200 }, }, { noise: true });
    const r = req();
    const p = transport.call(r);
    bus.emit(EV.response, "not json");
    bus.emit(EV.response, "[1,2]");
    bus.emit(EV.response, "null");
    bus.emit(EV.response, JSON.stringify({ v: 1, id: 5, ok: true }));
    bus.emit(EV.response, JSON.stringify({ v: 1, id: "x".repeat(129), ok: true }));
    bus.emit(EV.response, '{"v":1,"id":"' + r.id + '","product":"gulp","ok":true,"result":"' + "a".repeat(EVENT_DATA_MAX_CHARS) + '","wrote":true}');
    await adv(400);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.result).toBe("real");
  });

  it("a response with the wrong product is ignored, one with no product is accepted", async () => {
    const r = req();
    const p = transport.call(r);
    respond(r.id, { product: "other", result: "no" });
    await adv(10);
    bus.emit(EV.response, { v: 1, id: r.id, ok: true, result: "yes", wrote: false });
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.result).toBe("yes");
  });

  it("refuses a second call with an id already in flight, without disturbing the first", async () => {
    const r = req();
    const first = transport.call(r);
    const second = await transport.call({ ...r });
    expect(second.kind).toBe("not_ready");
    respond(r.id);
    await adv(10);
    expect((await first).kind).toBe("response");
  });
});

describe("no ack: open the panel and retry once", () => {
  it("opens a closed panel, waits for a ready pong, resends the same id, and gets the response", async () => {
    const g = gulp({ scan_folder: { result: "ok" } }, { panel: "closed", openDelayMs: 300 });
    const r = req();
    const p = transport.call(r);
    await adv(2000);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.kind).toBe("response");
    expect(res.opened).toBe(true);
    expect(res.retried).toBe(true);
    expect(bus.opened).toEqual([EXT]);
    expect(requestsFor(r.id)).toHaveLength(2);
    expect(bus.sent(EV.ping).length).toBeGreaterThan(1);
    expect(g.requests).toHaveLength(1); // the first one went to a closed panel
  });

  it("an ack that arrives late, during the open wait, counts: no resend happens", async () => {
    const r = req({ timeoutMs: 100_000 });
    const p = transport.call(r);
    await adv(150);
    expect(bus.opened).toEqual([EXT]);
    ack(r.id);
    await adv(5000);
    respond(r.id, { result: "done" });
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.result).toBe("done");
    expect(res.retried).toBe(false);
    expect(requestsFor(r.id)).toHaveLength(1);
    expect(bus.opened).toEqual([EXT]);
  });

  it("an ack that arrives after the resend counts, and the call goes on to the response", async () => {
    const r = req({ timeoutMs: 100_000 });
    const p = transport.call(r);
    await adv(1150); // open wait ends at 1100, the request is resent
    expect(requestsFor(r.id)).toHaveLength(2);
    ack(r.id);
    await adv(5000);
    respond(r.id);
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.kind).toBe("response");
    expect(res.retried).toBe(true);
    expect(requestsFor(r.id)).toHaveLength(2);
  });

  it("never sends the request a third time, opens once, and reports not_ready with no pong", async () => {
    const r = req();
    const p = transport.call(r);
    await adv(5000);
    const res = (await p) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.kind).toBe("not_ready");
    expect(res.pong).toBeNull();
    expect(res.reason).toMatch(/no answer to pings/);
    expect(res.reason).toMatch(/sent again/);
    expect(res.opened).toBe(true);
    expect(res.retried).toBe(true);
    expect(res.acked).toBe(false);
    expect(requestsFor(r.id)).toHaveLength(2);
    expect(bus.opened).toEqual([EXT]);
    // pings stop once the open wait is over
    const pings = bus.sent(EV.ping).length;
    await adv(5000);
    expect(bus.sent(EV.ping).length).toBe(pings);
  });

  it("not_ready carries the last pong and says why: licensed:false", async () => {
    gulp({ scan_folder: { ack: "silent" } }, { pong: { licensed: false, ready: false } });
    const p = transport.call(req());
    await adv(5000);
    const res = (await p) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.kind).toBe("not_ready");
    expect(res.pong).toMatchObject({ product: "gulp", licensed: false, ready: false, busy: false });
    expect(res.reason).toContain("licensed:false");
    expect(res.reason).toContain("ready:false");
  });

  it("busy:true with ready:true resends at once and the reason names busy", async () => {
    gulp({ scan_folder: { ack: "silent" } }, { pong: { busy: true } });
    const r = req();
    const p = transport.call(r);
    await adv(5000);
    const res = (await p) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.reason).toContain("busy:true");
    expect(res.pong?.busy).toBe(true);
    expect(requestsFor(r.id)).toHaveLength(2);
  });

  it("a ready product that never acks: reason says so", async () => {
    gulp({ scan_folder: { ack: "silent" } });
    const p = transport.call(req());
    await adv(5000);
    const res = (await p) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.pong?.ready).toBe(true);
    expect(res.reason).toMatch(/never acknowledged/);
  });

  it("a product that ignores the first delivery but acks the resend", async () => {
    const g = gulp({ scan_folder: { silentRequests: 1, result: "second" } });
    const p = transport.call(req());
    await adv(2000);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.result).toBe("second");
    expect(res.retried).toBe(true);
    expect(g.requests).toHaveLength(2);
  });

  it("a bus without openExtension still pings and retries, and never claims it opened", async () => {
    bus = new FakeCepBus();
    transport = new ProductTransport(bus.asBusWithoutOpen(), { timing: T });
    const r = req();
    const p = transport.call(r);
    await adv(5000);
    const res = (await p) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.opened).toBe(false);
    expect(res.retried).toBe(true);
    expect(bus.opened).toEqual([]);
  });

  it("an openExtension that rejects or throws does not break the call", async () => {
    const b = bus.asBus();
    b.openExtension = () => Promise.reject(new Error("no way"));
    transport = new ProductTransport(b, { timing: T, log: (l, m) => logs.push(`${l}: ${m}`) });
    const r = req();
    const p = transport.call(r);
    await adv(5000);
    expect((await p).kind).toBe("not_ready");
    expect(logs.join("\n")).toContain("no way");
    b.openExtension = () => {
      throw new Error("sync boom");
    };
    const p2 = transport.call(req());
    await adv(5000);
    expect((await p2).kind).toBe("not_ready");
  });
});

describe("deadlines", () => {
  it("times out timeoutMs after the ack, not after the send", async () => {
    gulp({ scan_folder: { ack: "accept", ackDelayMs: 80, respond: "never" } });
    const p = transport.call(req({ timeoutMs: 1000 }));
    await adv(1000);
    let settled = false;
    void p.then(() => (settled = true));
    await adv(0);
    expect(settled).toBe(false); // ack at ~80 ms, so the deadline is ~1080 ms
    await adv(200);
    const res = (await p) as Extract<CallResult, { kind: "timeout" }>;
    expect(res.kind).toBe("timeout");
    expect(res.acked).toBe(true);
    expect(res.waitedMs).toBeGreaterThanOrEqual(995);
    expect(res.waitedMs).toBeLessThanOrEqual(1005);
  });

  it("a progress event pushes the deadline to at least now + progressGraceMs, up to the hard cap", async () => {
    setup({ progressGraceMs: 1000 });
    const r = req({ timeoutMs: 1000 });
    const p = transport.call(r);
    ack(r.id);
    await adv(900);
    bus.emit(EV.progress, { v: 1, id: r.id, pct: 50 });
    await adv(600); // 1500 after the ack: the plain deadline (1000) has passed
    respond(r.id, { result: "made it" });
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.result).toBe("made it");
  });

  it("the hard cap is 2 x timeoutMs after the ack however many progress events arrive", async () => {
    setup({ progressGraceMs: 10_000 });
    const r = req({ timeoutMs: 1000 });
    const p = transport.call(r);
    ack(r.id);
    for (let i = 0; i < 30; i++) {
      await adv(100);
      bus.emit(EV.progress, { v: 1, id: r.id, pct: i });
    }
    const res = (await p) as Extract<CallResult, { kind: "timeout" }>;
    expect(res.kind).toBe("timeout");
    expect(res.waitedMs).toBeGreaterThanOrEqual(1995);
    expect(res.waitedMs).toBeLessThanOrEqual(2010);
    expect(res.progressEvents).toBeGreaterThanOrEqual(19);
  });

  it("hardCapMaxMs bounds the cap", async () => {
    setup({ progressGraceMs: 10_000, hardCapMaxMs: 1500 });
    const r = req({ timeoutMs: 1000 });
    const p = transport.call(r);
    ack(r.id);
    for (let i = 0; i < 20; i++) {
      await adv(100);
      bus.emit(EV.progress, { v: 1, id: r.id });
    }
    const res = (await p) as Extract<CallResult, { kind: "timeout" }>;
    expect(res.waitedMs).toBeGreaterThanOrEqual(1495);
    expect(res.waitedMs).toBeLessThanOrEqual(1510);
  });

  it("normalises progress fields", async () => {
    const r = req();
    const got: Array<{ pct?: number; note?: string }> = [];
    const p = transport.call({ ...r, onProgress: (e) => got.push({ pct: e.pct, note: e.note }) });
    ack(r.id);
    bus.emit(EV.progress, { v: 1, id: r.id, pct: 150, note: "n".repeat(500) });
    bus.emit(EV.progress, { v: 1, id: r.id, pct: "50", note: 5 });
    bus.emit(EV.progress, { v: 1, id: r.id, pct: 0 });
    await adv(10);
    respond(r.id);
    await adv(10);
    await p;
    expect(got[0].pct).toBeUndefined();
    expect(got[0].note).toHaveLength(200);
    expect(got[1]).toEqual({ pct: undefined, note: undefined });
    expect(got[2].pct).toBe(0);
  });

  it("a throwing onProgress does not break the call", async () => {
    const r = req();
    const p = transport.call({
      ...r,
      onProgress: () => {
        throw new Error("boom");
      }
    });
    ack(r.id);
    bus.emit(EV.progress, { v: 1, id: r.id, pct: 1 });
    await adv(10);
    respond(r.id);
    await adv(10);
    expect((await p).kind).toBe("response");
  });
});

describe("late events", () => {
  it("a response after timeout goes to onLate and the log, and a late one is not an error", async () => {
    gulp({ import_shot: { responseDelayMs: 3000, wrote: true, result: "late" } });
    const late: LateEvent[] = [];
    const r = req({ action: "import_shot", timeoutMs: 500, onLate: (e) => late.push(e) });
    const p = transport.call(r);
    await adv(700);
    expect((await p).kind).toBe("timeout");
    await adv(4000);
    expect(late.map((e) => e.type)).toEqual(["response"]);
    expect(late[0].after).toBe("timeout");
    expect(late[0].id).toBe(r.id);
    expect(late[0].data.result).toBe("late");
    expect(logs.some((l) => l.startsWith("warn") && l.includes("Late response"))).toBe(true);
  });

  it("an ack after not_ready goes to onLate", async () => {
    const late: LateEvent[] = [];
    const r = req({ onLate: (e) => late.push(e) });
    const p = transport.call(r);
    await adv(2000);
    expect((await p).kind).toBe("not_ready");
    ack(r.id);
    respond(r.id);
    await adv(10);
    expect(late.map((e) => e.type)).toEqual(["ack", "response"]);
    expect(late[0].after).toBe("not_ready");
  });

  it("stops reporting after lateWatchMs and ignores wrong-product late events", async () => {
    const late: LateEvent[] = [];
    const r = req({ onLate: (e) => late.push(e) });
    const p = transport.call(r);
    await adv(2000);
    await p;
    respond(r.id, { product: "someone_else" });
    await adv(T.lateWatchMs + 100);
    respond(r.id);
    await adv(10);
    expect(late).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("watches at most 200 ids, dropping the oldest", async () => {
    setup({ ackTimeoutMs: 10, openWaitMs: 20, pingIntervalMs: 10, lateWatchMs: 100_000 });
    const late: string[] = [];
    const rs: CallRequest[] = [];
    for (let i = 0; i < 205; i++) rs.push(req({ id: `bulk-${i}`, onLate: (e) => late.push(e.id) }));
    const ps = rs.map((r) => transport.call(r));
    await adv(200);
    await Promise.all(ps);
    respond("bulk-0");
    respond("bulk-204");
    await adv(10);
    expect(late).toEqual(["bulk-204"]);
  });
});

describe("a retry that reuses the id of a not_ready call", () => {
  it("the new call owns the id: a late ack goes to it, and a duplicate after it settled is not routed to the old call", async () => {
    const lateOld: LateEvent[] = [];
    const lateNew: LateEvent[] = [];
    const first = req({ onLate: (e) => lateOld.push(e) });
    const p1 = transport.call(first);
    await adv(2000);
    expect((await p1).kind).toBe("not_ready");
    // The same id again, while the old call's late watch is still running.
    const p2 = transport.call({ ...first, onLate: (e) => lateNew.push(e) });
    ack(first.id);
    await adv(10);
    respond(first.id);
    await adv(10);
    const res = await p2;
    expect(res.kind).toBe("response");
    expect(lateOld).toEqual([]);
    expect(lateNew).toEqual([]);
    // A duplicate re-ack and response after the new call settled: ignored, and not logged as a late event.
    logs = [];
    ack(first.id);
    respond(first.id);
    await adv(10);
    expect(lateOld).toEqual([]);
    expect(lateNew).toEqual([]);
    expect(logs.filter((l) => l.includes("Late"))).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a second not_ready call watches late events for itself only", async () => {
    const lateOld: LateEvent[] = [];
    const lateNew: LateEvent[] = [];
    const first = req({ onLate: (e) => lateOld.push(e) });
    const p1 = transport.call(first);
    await adv(2000);
    await p1;
    const p2 = transport.call({ ...first, onLate: (e) => lateNew.push(e) });
    await adv(2000);
    expect((await p2).kind).toBe("not_ready");
    ack(first.id);
    await adv(10);
    expect(lateOld).toEqual([]);
    expect(lateNew.map((e) => e.type)).toEqual(["ack"]);
  });
});

describe("normalising the product's answers", () => {
  it("fixes a bad error code, trims the message and next steps, drops a bad undo_steps", async () => {
    const r = req();
    const p = transport.call(r);
    respond(r.id, {
      ok: false,
      wrote: "yes",
      undo_steps: -1,
      error: { code: "Bad Code!", message: "m".repeat(3000), next_steps: ["a".repeat(900), 5, ...new Array(20).fill("s")] }
    });
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.wrote).toBeNull();
    expect(res.response.undo_steps).toBeUndefined();
    expect(res.response.error?.code).toBe("failed");
    expect(res.response.error?.message).toHaveLength(2000);
    expect(res.response.error?.next_steps).toHaveLength(10);
    expect(res.response.error?.next_steps[0]).toHaveLength(500);
  });

  it("an error response with no error object gets a default; a non-boolean ok is bad_response", async () => {
    const a = req();
    const pa = transport.call(a);
    bus.emit(EV.response, { v: 1, id: a.id, ok: false, wrote: false });
    await adv(10);
    const ra = (await pa) as Extract<CallResult, { kind: "response" }>;
    expect(ra.response.error).toEqual({ code: "failed", message: "The product reported an error.", next_steps: [] });
    const b = req();
    const pb = transport.call(b);
    bus.emit(EV.response, { v: 1, id: b.id, ok: "true", wrote: true });
    await adv(10);
    const rb = (await pb) as Extract<CallResult, { kind: "response" }>;
    expect(rb.response).toMatchObject({ ok: false, wrote: null, error: { code: "bad_response" } });
  });

  it("a missing wrote is null, a fractional undo_steps is dropped", async () => {
    const r = req();
    const p = transport.call(r);
    bus.emit(EV.response, { v: 1, id: r.id, ok: true, result: 1, undo_steps: 2.5 });
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response).toEqual({ ok: true, wrote: null, result: 1 });
  });
});

describe("a repeated request id", () => {
  it("is re-acked with the stored response, so a retry with the same id is safe", async () => {
    const g = gulp({ import_shot: { wrote: true, result: "once", undoSteps: 3 } });
    const r = req({ action: "import_shot" });
    const first = transport.call(r);
    await adv(50);
    expect((await first).kind).toBe("response");
    const again = transport.call({ ...r });
    await adv(50);
    const res = (await again) as Extract<CallResult, { kind: "response" }>;
    expect(res.response).toEqual({ ok: true, wrote: true, result: "once", undo_steps: 3 });
    expect(g.requests).toHaveLength(2);
  });
});

describe("ping", () => {
  it("collects pongs, one per product, last one wins", async () => {
    gulp({}, { pong: { version: "2.1.0" } });
    const other = new FakeProduct(bus, { product: "vox_mark", panelExtensionId: "x.vox", pong: { ready: false, licensed: false } });
    products.push(other);
    const p = transport.ping({ timeoutMs: 300 });
    await adv(400);
    const pongs = await p;
    expect(pongs.map((x) => x.product).sort()).toEqual(["gulp", "vox_mark"]);
    expect(pongs.find((x) => x.product === "gulp")).toEqual({ product: "gulp", version: "2.1.0", licensed: true, ready: true, busy: false });
    expect(pongs.find((x) => x.product === "vox_mark")).toMatchObject({ licensed: false, ready: false });
    expect(bus.sent(EV.ping)).toHaveLength(1);
  });

  it("resolves early when every wanted product answered, and uses a new id per call", async () => {
    gulp();
    const p = transport.ping({ timeoutMs: 10_000, products: ["gulp"] });
    await adv(20);
    expect((await p).map((x) => x.product)).toEqual(["gulp"]);
    expect(vi.getTimerCount()).toBe(0);
    const p2 = transport.ping({ timeoutMs: 10_000, products: ["gulp"] });
    await adv(20);
    await p2;
    const ids = bus.sent(EV.ping).map((x) => x.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("waits the full timeout when a wanted product is missing, and ignores pongs for other ping ids", async () => {
    gulp();
    bus.emit(EV.pong, { v: 1, id: "stale-ping", product: "ghost", version: "1", licensed: true, ready: true, busy: false });
    const p = transport.ping({ timeoutMs: 500, products: ["gulp", "ghost"] });
    await adv(100);
    let settled = false;
    void p.then(() => (settled = true));
    await adv(0);
    expect(settled).toBe(false);
    await adv(500);
    expect((await p).map((x) => x.product)).toEqual(["gulp"]);
  });

  it("uses pingTimeoutMs by default and keeps unknown fields null", async () => {
    bus.emit(EV.pong, { v: 1, id: "nope", product: "x" });
    const p = transport.ping();
    const sent = bus.sent(EV.ping)[0]?.id as string;
    expect(sent).toBeDefined();
    bus.emit(EV.pong, { v: 1, id: sent, product: "sparse" });
    bus.emit(EV.pong, { v: 1, id: sent, product: 5 });
    await adv(T.pingTimeoutMs + 10);
    expect(await p).toEqual([{ product: "sparse", version: null, licensed: null, ready: null, busy: null }]);
  });

  it("resolves [] when the dispatch throws", async () => {
    bus.dispatchError = new Error("cep down");
    expect(await transport.ping()).toEqual([]);
  });
});

describe("never throws", () => {
  it("a dispatch that throws resolves not_ready", async () => {
    bus.dispatchError = new Error("cep down");
    const res = (await transport.call(req())) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.kind).toBe("not_ready");
    expect(res.reason).toContain("cep down");
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // only the late-watch timer
  });

  it("a dispatch that starts failing at the resend resolves not_ready", async () => {
    const r = req();
    const p = transport.call(r);
    await adv(500);
    bus.dispatchError = new Error("gone");
    await adv(1000);
    const res = (await p) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.kind).toBe("not_ready");
    expect(res.reason).toContain("gone");
    expect(res.retried).toBe(true);
  });

  it("a bus that cannot listen resolves not_ready and tries again next time", async () => {
    bus.listenError = new Error("no listeners");
    const res = (await transport.call(req())) as Extract<CallResult, { kind: "not_ready" }>;
    expect(res.kind).toBe("not_ready");
    expect(res.reason).toContain("no listeners");
    expect(await transport.ping()).toEqual([]);
    bus.listenError = null;
    gulp();
    const p = transport.call(req());
    await adv(50);
    expect((await p).kind).toBe("response");
  });

  it("dispose settles in-flight calls and pings and removes every listener and timer", async () => {
    const p = transport.call(req());
    const pg = transport.ping({ timeoutMs: 5000 });
    await adv(50);
    transport.dispose();
    const res = await p;
    // The request was sent: it may be running, so this is unknown for a write (timeout), not "nothing ran" (not_ready).
    expect(res).toMatchObject({ kind: "timeout", waitedMs: 0 });
    expect(await pg).toEqual([]);
    expect(bus.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect((await transport.call(req())).kind).toBe("not_ready");
  });
});

describe("defaults", () => {
  it("DEFAULT_TIMING matches the contract", () => {
    expect(DEFAULT_TIMING).toEqual({
      ackTimeoutMs: 2000,
      openWaitMs: 15000,
      pingIntervalMs: 500,
      progressGraceMs: 60000,
      hardCapMaxMs: 1_800_000,
      deadlineGraceMs: 10_000,
      lateWatchMs: 600_000,
      pingTimeoutMs: 1500
    });
  });
});

describe("Gulp's final protocol details (fb60a00)", () => {
  it("waits deadlineGraceMs past deadline_ms, so a product's own cancelled answer (5 s early) arrives before a timeout", async () => {
    setup({ deadlineGraceMs: 10_000, progressGraceMs: 60_000 });
    const r = req({ timeoutMs: 20_000 });
    const p = transport.call(r);
    await adv(10);
    ack(r.id);
    await adv(10);
    // Gulp gives up 5 s before deadline_ms and answers cancelled, wrote false.
    await adv(15_000);
    respond(r.id, { ok: false, wrote: false, error: { code: "cancelled", message: "Deadline reached before the build started." } });
    await adv(10);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.kind).toBe("response");
    expect(res.response).toMatchObject({ ok: false, wrote: false, error: { code: "cancelled" } });
    expect(requestsFor(r.id)[0].deadline_ms).toBe(20_000);
  });

  it("with the grace the timeout comes deadline_ms + deadlineGraceMs after the ack, and the hard cap is never below that", async () => {
    setup({ deadlineGraceMs: 10_000, hardCapMaxMs: 1000 });
    const r = req({ timeoutMs: 5000 });
    const p = transport.call(r);
    await adv(5);
    ack(r.id);
    await adv(14_900);
    let settled = false;
    void p.then(() => (settled = true));
    await adv(0);
    expect(settled).toBe(false);
    await adv(200);
    const res = (await p) as Extract<CallResult, { kind: "timeout" }>;
    expect(res.kind).toBe("timeout");
    expect(res.waitedMs).toBeGreaterThanOrEqual(14_990);
    expect(res.waitedMs).toBeLessThanOrEqual(15_100);
  });

  it("matches ids with their type kept: a number echo of the string id is ignored", async () => {
    const r = req({ id: "12345" });
    const p = transport.call(r);
    await adv(5);
    bus.emit(EV.ack, { v: 1, id: 12345, product: "gulp", accepted: true });
    bus.emit(EV.response, { v: 1, id: 12345, product: "gulp", ok: true, result: {}, wrote: false });
    await adv(5);
    let settled = false;
    void p.then(() => (settled = true));
    await adv(0);
    expect(settled).toBe(false);
    ack(r.id);
    respond(r.id, { result: { ok: 1 } });
    await adv(5);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.kind).toBe("response");
    expect(res.response.result).toEqual({ ok: 1 });
  });

  it("takes warnings and undo_steps from the result too, deduplicated, and keeps an error response's result", async () => {
    const r = req({ action: "import_shot" });
    const p = transport.call(r);
    await adv(5);
    ack(r.id);
    respond(r.id, {
      wrote: true,
      warnings: ["top level", "same"],
      result: { comp_id: 12, undo_steps: 4, warnings: ["same", "Missing frames 1001-1003 in beauty", 7, ""] },
    });
    await adv(5);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.undo_steps).toBe(4);
    expect(res.response.warnings).toEqual(["top level", "same", "Missing frames 1001-1003 in beauty"]);

    const r2 = req({ action: "import_shot" });
    const p2 = transport.call(r2);
    await adv(5);
    ack(r2.id);
    respond(r2.id, { ok: false, wrote: false, error: { code: "not_found", message: "No sequence" }, result: { warnings: ["Folder is empty"] } });
    await adv(5);
    const res2 = (await p2) as Extract<CallResult, { kind: "response" }>;
    expect(res2.response).toMatchObject({ ok: false, wrote: false, error: { code: "not_found" }, result: { warnings: ["Folder is empty"] }, warnings: ["Folder is empty"] });
  });

  it("caps warnings at 50 lines of 500 characters", async () => {
    const r = req();
    const p = transport.call(r);
    await adv(5);
    ack(r.id);
    respond(r.id, { result: { warnings: Array.from({ length: 80 }, (_, i) => `w${i} ` + "x".repeat(600)) } });
    await adv(5);
    const res = (await p) as Extract<CallResult, { kind: "response" }>;
    expect(res.response.warnings).toHaveLength(50);
    expect(res.response.warnings![0].length).toBe(500);
  });

  it("progress without pct keeps the call alive and is reported with its note only", async () => {
    setup({ progressGraceMs: 1000 });
    const seen: Array<{ pct?: number; note?: string }> = [];
    const r = req({ timeoutMs: 1000, onProgress: (e) => seen.push({ pct: e.pct, note: e.note }) }); // without progress it would time out at 1000
    const p = transport.call(r);
    await adv(5);
    ack(r.id);
    for (let i = 0; i < 3; i++) {
      await adv(400);
      bus.emit(EV.progress, { v: 1, id: r.id, note: `Building comp (${i})` });
    }
    await adv(10);
    respond(r.id, { wrote: true });
    await adv(5);
    const res = await p;
    expect(res.kind).toBe("response");
    expect(seen).toEqual([0, 1, 2].map((i) => ({ pct: undefined, note: `Building comp (${i})` })));
  });
});
