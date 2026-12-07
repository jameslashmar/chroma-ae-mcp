/**
 * ae_products and ae_product_call (src/tools/ext/products.ts): the write rails around a call to another
 * Chroma product's panel, against a fake CEP bus with a fake product (test/support/fake-cep-bus.ts), the
 * fake-product fixture, a real SingleWriterQueue and QuarantineStore, and a small in-memory After Effects.
 * Calls go through callTool (the path tools/call takes) wherever the envelope, idempotency or ae_recent_ops
 * matter; a few timing tests call the handler directly with a short timeout_ms.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// noteAfterWrite stays real; the spy shows which options the product write passes it.
vi.mock("../src/tools/ext/session.js", async () => {
  const real = await vi.importActual<typeof import("../src/tools/ext/session.js")>("/src/tools/ext/session.ts");
  return { ...real, noteAfterWrite: vi.fn(real.noteAfterWrite) };
});

import { runInCall, type CallState } from "../src/call-context.js";
import { recentOps, resetIdempotency } from "../src/idempotency.js";
import { BridgeError, type HostTransport } from "../src/host.js";
import { installProductRuntime, type ProductRuntime } from "../src/products/runtime.js";
import { AUTOMATION_EVENTS, type TransportTiming } from "../src/products/transport.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import { SettingsStore } from "../src/settings.js";
import { callTool } from "../src/tool-call.js";
import type { CepBridge, ToolContext } from "../src/tools/common.js";
import { resetAutoCheckpointMemory } from "../src/tools/mutate.js";
import { ProductCallError, productsTools, setProductBusyRefuseAfterMs } from "../src/tools/ext/products.js";
import { noteAfterWrite } from "../src/tools/ext/session.js";
import { isWriteTool } from "../src/write-tools.js";
import { FakeCepBus, FakeProduct, type ActionBehavior } from "./support/fake-cep-bus.js";

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-product");
const PANEL = "com.chroma.test.fakegulp.panel";
const BACKGROUND = "com.chroma.test.fakegulp.background";
const REAL_SET_TIMEOUT = setTimeout;

const TIMING: Partial<TransportTiming> = {
  ackTimeoutMs: 50,
  openWaitMs: 150,
  pingIntervalMs: 20,
  pingTimeoutMs: 100,
  progressGraceMs: 1500,
  deadlineGraceMs: 0,
  lateWatchMs: 5000,
};

// ---------- a small After Effects ----------

interface AeItem {
  id: number;
  name: string;
  typeName: string;
  kind: string;
  parentFolderId: number | null;
  comp?: Record<string, unknown>;
}

interface AeCall {
  id: string;
  fn: string;
  args: any;
  mutates?: boolean;
  label: string;
}

/** Answers checkGuard, getProject, getComp and projectitemsReadItems from an in-memory project; records every script. */
class FakeAe implements HostTransport {
  items: AeItem[] = [];
  calls: AeCall[] = [];
  /** Throws for the matching call: `nth` is the 1-based count of calls of that function. */
  failures: Array<{ fn: string; nth: number; error: Error }> = [];
  /** A call to this function waits for the promise first (a slow checkpoint or read). */
  holds = new Map<string, Promise<void>>();
  /** getProject says it stopped at the host's item limit. */
  visitLimitHit = false;
  private seq = 0;
  private counts = new Map<string, number>();

  constructor(public projectPath: string, folders = 5) {
    for (let i = 1; i <= folders; i++) this.add("folder", `Folder ${i}`);
  }

  add(kind: "folder" | "comp" | "footage", name: string, parent: number | null = 1): AeItem {
    const id = this.items.reduce((m, i) => Math.max(m, i.id), 0) + 1;
    const item: AeItem = {
      id,
      name,
      kind,
      typeName: kind === "folder" ? "Folder" : kind === "comp" ? "Composition" : "Footage",
      parentFolderId: parent,
      ...(kind === "comp" ? { comp: { width: 1920, height: 1080, fps: 25, duration: 4, numLayers: 3 } } : {}),
    };
    this.items.push(item);
    return item;
  }

  newOpId(): string {
    return `op_${++this.seq}`;
  }

  fnCalls(fn: string): AeCall[] {
    return this.calls.filter((c) => c.fn === fn);
  }

  async evalRaw<T = unknown>(p: { id: string; script: string; label: string; mutates?: boolean }): Promise<any> {
    const m = /^__chromaAe\.([A-Za-z0-9_]+)\(([\s\S]*)\)$/.exec(p.script);
    if (!m) throw new Error(`unexpected script: ${p.script}`);
    const fn = m[1];
    const args = JSON.parse(m[2]);
    this.calls.push({ id: p.id, fn, args, mutates: p.mutates, label: p.label });
    const n = (this.counts.get(fn) ?? 0) + 1;
    this.counts.set(fn, n);
    const failure = this.failures.find((f) => f.fn === fn && f.nth === n);
    if (failure) throw failure.error;
    const hold = this.holds.get(fn);
    if (hold) await hold;
    let result: unknown;
    switch (fn) {
      case "checkGuard":
        result = { project_path: this.projectPath, comp_id: null, comp_is_valid: true, dirty: false };
        break;
      case "getProject": {
        const sorted = [...this.items].sort((a, b) => a.id - b.id);
        const offset = args.offset ?? 0;
        const limit = Math.min(args.limit ?? 500, 500);
        const page = sorted.slice(offset, offset + limit);
        result = {
          project_path: this.projectPath,
          numItems: sorted.length,
          total: sorted.length,
          offset,
          next_offset: offset + page.length < sorted.length ? offset + page.length : null,
          ...(this.visitLimitHit ? { visit_limit_hit: true } : {}),
          items: page.map((i) => ({ id: i.id, name: i.name, typeName: i.typeName, kind: i.kind, parentFolderId: i.parentFolderId })),
        };
        break;
      }
      case "getComp": {
        const c = this.items.find((i) => i.id === args.comp_id && i.kind === "comp");
        if (!c) throw new BridgeError({ kind: "evalscript_error", code: "not_found", message: `No CompItem with id ${args.comp_id}` });
        result = {
          id: c.id,
          name: c.name,
          ...c.comp,
          layers: [
            { index: 1, id: 11, name: "beauty" },
            { index: 2, id: 12, name: "depth" },
          ],
        };
        break;
      }
      case "projectitemsReadItems":
        result = {
          items: (args.ids as number[]).map((id) => {
            const it = this.items.find((i) => i.id === id);
            return it ? { id, kind: it.kind, name: it.name, parent_id: it.parentFolderId } : { id, missing: true };
          }),
        };
        break;
      default:
        throw new Error(`FakeAe does not know ${fn}`);
    }
    return { id: p.id, ok: true, result: result as T, durationMs: 1 };
  }

  async callHost(): Promise<never> {
    throw new Error("callHost is not used");
  }
}

// ---------- the harness ----------

interface Env {
  dir: string;
  projectPath: string;
  expect: { project_path: string };
  bus: FakeCepBus;
  gulp: FakeProduct;
  rt: ProductRuntime;
  ae: FakeAe;
  ctx: ToolContext;
  quarantine: QuarantineStore;
  logs: string[];
  /** Runs when the product receives a request, before the product answers (the product "changing the project"). */
  sideEffect: ((req: Record<string, any>, ae: FakeAe) => void) | null;
  /** The ae-side state of the project and the requests, at the time the request was dispatched. */
  atRequest: Array<{ aeCalls: number }>;
  call(tool: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: any }>;
}

interface EnvOptions {
  actions?: Record<string, ActionBehavior>;
  panel?: "up" | "closed";
  openDelayMs?: number;
  pong?: { licensed?: boolean; ready?: boolean; busy?: boolean; version?: string };
  pongDelayMs?: number;
  timing?: Partial<TransportTiming>;
  /** Use this folder as the product's bundle (a temp copy of the fixture) instead of the fixture itself. */
  base?: string;
  /** No CEP bridge in the tool context. */
  noCep?: boolean;
  /** A CEP bridge that cannot dispatch or listen to events (an older panel service). */
  oldPanelService?: boolean;
  /** A CEP bridge that can listen but not dispatch, or the other way round. */
  partialService?: "no_dispatch" | "no_listen";
  items?: number;
}

const cleanups: Array<() => void> = [];
const tmpDirs: string[] = [];

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-products-"));
  tmpDirs.push(d);
  return d;
}

function copyFixture(): string {
  const dest = path.join(tmpDir(), "fake-product");
  fs.cpSync(FIXTURE, dest, { recursive: true });
  return dest;
}

/** The default side effect: import_shot (not a dry run) adds comp 6 and folder 7, the ids the default result names. */
function importShotSideEffect(req: Record<string, any>, ae: FakeAe): void {
  if (req.action === "import_shot" && req.args?.dry_run !== true) {
    ae.add("comp", "Shot_010", 1);
    ae.add("folder", "Shot_010 passes", 1);
  }
}

const IMPORT_OK: ActionBehavior = {
  result: { comp_id: 6, comp_name: "Shot_010", items: [{ id: 6 }, { id: 7 }], warnings: [] },
  wrote: true,
  undoSteps: 4,
};

function makeEnv(opts: EnvOptions = {}): Env {
  const dir = tmpDir();
  const projectPath = path.join(dir, "proj.aep");
  fs.writeFileSync(projectPath, "AEP-FILE");
  const base = opts.base ?? FIXTURE;
  const bus = new FakeCepBus({
    extensions: [
      { id: PANEL, name: "Fake Gulp", basePath: base },
      { id: BACKGROUND, name: "Fake Gulp background", basePath: base },
    ],
  });
  const gulp = new FakeProduct(bus, {
    product: "fake_gulp",
    panelExtensionId: PANEL,
    version: "2.2.0",
    panel: opts.panel,
    openDelayMs: opts.openDelayMs,
    pong: opts.pong,
    pongDelayMs: opts.pongDelayMs,
    actions: { scan_folder: { result: { shots: [], passes: ["beauty"] }, wrote: false }, import_shot: IMPORT_OK, ...opts.actions },
  });
  const base2: CepBridge = { listExtensions: () => bus.listExtensions(), openExtension: (id) => bus.openExtension(id) };
  let cep: CepBridge = bus;
  if (opts.oldPanelService) cep = base2;
  else if (opts.partialService === "no_dispatch") cep = { ...base2, addEventListener: (t, h) => bus.addEventListener(t, h) };
  else if (opts.partialService === "no_listen") cep = { ...base2, dispatchEvent: (t, d) => bus.dispatchEvent(t, d) };
  const rt = installProductRuntime(cep, { timing: { ...TIMING, ...opts.timing }, recheckMs: 0 });
  const ae = new FakeAe(projectPath, opts.items ?? 5);
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const logs: string[] = [];
  const ctx: ToolContext = {
    bridge: ae,
    queue: new SingleWriterQueue(),
    quarantine,
    settings: new SettingsStore(path.join(dir, "settings.json")),
    log: (level, msg) => logs.push(`${level}: ${msg}`),
    ...(opts.noCep ? {} : { cep }),
  };
  const env: Env = {
    dir,
    projectPath,
    expect: { project_path: projectPath },
    bus,
    gulp,
    rt,
    ae,
    ctx,
    quarantine,
    logs,
    sideEffect: importShotSideEffect,
    atRequest: [],
    async call(tool, args) {
      const res = await callTool(tool, args, ctx);
      return { isError: res.isError === true, body: JSON.parse(res.content[0].text) };
    },
  };
  // The product "changes the project" at the moment it receives the request.
  const dispatch = bus.dispatchEvent.bind(bus);
  bus.dispatchEvent = (type: string, data: string) => {
    if (type === AUTOMATION_EVENTS.request) {
      const req = JSON.parse(data);
      env.atRequest.push({ aeCalls: ae.calls.length });
      env.sideEffect?.(req, ae);
    }
    return dispatch(type, data);
  };
  cleanups.push(() => {
    gulp.dispose();
    bus.dispose();
    rt.dispose();
  });
  return env;
}

/** A tool's handler called directly: the result, or the thrown error's JSON. */
async function direct(env: Env, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; body: any; err?: unknown }> {
  const def = productsTools.find((t) => t.name === tool)!;
  try {
    return { ok: true, body: await def.handler(args, env.ctx) };
  } catch (err) {
    const body = err instanceof BridgeError ? err.toJSON() : { message: String(err) };
    return { ok: false, body, err };
  }
}

/** Advances fake timers until `p` settles (real I/O such as the checkpoint copy needs real ticks in between). */
async function drive<T>(p: Promise<T>, stepMs = 100, maxMs = 120_000): Promise<T> {
  let done = false;
  let value: T | undefined;
  let error: unknown;
  p.then(
    (v) => {
      done = true;
      value = v;
    },
    (e) => {
      done = true;
      error = e;
    }
  );
  for (let t = 0; !done && t < maxMs; t += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise<void>((r) => REAL_SET_TIMEOUT(r, 1));
  }
  if (!done) throw new Error("the call did not settle");
  if (error !== undefined) throw error;
  return value as T;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

beforeEach(() => {
  resetIdempotency();
  resetAutoCheckpointMemory();
  vi.mocked(noteAfterWrite).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  setProductBusyRefuseAfterMs(null);
  for (const c of cleanups.splice(0).reverse()) c();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const GOOD_FOLDER = { folder: "D:/renders/shot_010" };

// ---------- the tools ----------

describe("tool definitions", () => {
  it("registers ae_products (not a write tool) and ae_product_call (a write tool: its schema has expect)", () => {
    expect(productsTools.map((t) => t.name)).toEqual(["ae_products", "ae_product_call"]);
    expect(isWriteTool("ae_products")).toBe(false);
    expect(isWriteTool("ae_product_call")).toBe(true);
  });

  it("ae_product_call's description is short and carries the safety text; its JSON schema says args is an object", () => {
    const call = productsTools[1];
    expect(call.description).toContain("IMPORTANT:");
    expect(call.description.split("IMPORTANT:")[0].length).toBeLessThan(900);
    const props = (call.inputJsonSchema as any).properties;
    expect(props.args.type).toBe("object");
    expect(Object.keys(props).sort()).toEqual(["action", "args", "expect", "product", "timeout_ms"]);
  });
});

describe("ae_products", () => {
  it("lists the fixture product with its actions and skills, ready, and never touches After Effects", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_products", {});
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    expect(body.events).toBe(true);
    expect(body.products).toHaveLength(1);
    const p = body.products[0];
    expect(p).toMatchObject({ product: "fake_gulp", name: "Fake Gulp", version: "2.2.0", panel_extension_id: PANEL, status: "ready" });
    expect(p.pong).toMatchObject({ product: "fake_gulp", licensed: true, ready: true, busy: false });
    expect(p.extension_ids.sort()).toEqual([BACKGROUND, PANEL].sort());
    expect(p.actions.map((a: any) => a.tool)).toEqual(["fake_gulp.scan_folder", "fake_gulp.import_shot"]);
    const imp = p.actions[1];
    expect(imp).toMatchObject({ name: "import_shot", title: "Import a shot", writes: true, timeout_ms: 300000 });
    expect(imp.input_schema.properties.folder.type).toBe("string");
    expect(p.skills).toEqual([expect.objectContaining({ name: "fake-gulp-import-shot", uri: "skill://fake-gulp-import-shot/SKILL.md" })]);
    expect(body.rejected).toBeUndefined();
    expect(body.skill_problems).toBeUndefined();
    expect(body.next).toContain("ae_product_call");
    expect(body.next).toContain("expect");
    expect(env.ae.calls).toEqual([]);
    expect(env.ctx.queue.inFlight).toBeNull();
  });

  it("says not_answering when the panel does not pong, with pong null", async () => {
    const env = makeEnv({ panel: "closed", openDelayMs: 100000 });
    const { body } = await env.call("ae_products", {});
    expect(body.products[0].status).toBe("not_answering");
    expect(body.products[0].pong).toBeNull();
    expect(env.bus.opened).toEqual([]); // ae_products never opens a panel
  });

  it("maps the pong to not_licensed, not_ready and busy", async () => {
    const env = makeEnv();
    env.gulp.pong.licensed = false;
    expect((await env.call("ae_products", {})).body.products[0].status).toBe("not_licensed");
    env.gulp.pong.licensed = true;
    env.gulp.pong.ready = false;
    expect((await env.call("ae_products", {})).body.products[0].status).toBe("not_ready");
    env.gulp.pong.ready = true;
    env.gulp.pong.busy = true;
    expect((await env.call("ae_products", {})).body.products[0].status).toBe("busy");
    env.gulp.pong.busy = false;
    expect((await env.call("ae_products", {})).body.products[0].status).toBe("ready");
  });

  it("ping: false sends no ping and says not_checked", async () => {
    const env = makeEnv();
    const { body } = await env.call("ae_products", { ping: false });
    expect(body.products[0].status).toBe("not_checked");
    expect(env.bus.sent(AUTOMATION_EVENTS.ping)).toHaveLength(0);
    const again = await env.call("ae_products", {});
    expect(again.body.products[0].status).toBe("ready");
    expect(env.bus.sent(AUTOMATION_EVENTS.ping)).toHaveLength(1);
  });

  it("a pong with another version than the manifest rescans once and says so", async () => {
    const base = copyFixture();
    const file = path.join(base, "mcp", "actions.json");
    const stamp = new Date(1_700_000_000_000);
    fs.utimesSync(file, stamp, stamp);
    const env = makeEnv({ base });
    expect((await env.call("ae_products", { ping: false })).body.products[0].version).toBe("2.2.0");
    // The product was updated while AE ran: the manifest on disk now says 2.3.0 (same size and mtime, so the cheap fingerprint does not notice).
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"version": "2.2.0"', '"version": "2.3.0"'));
    fs.utimesSync(file, stamp, stamp);
    env.gulp.pong.version = "2.3.0";
    const { body } = await env.call("ae_products", {});
    expect(body.products[0].version).toBe("2.3.0");
    expect(body.products[0].warnings.join(" ")).toMatch(/2\.3\.0.*2\.2\.0.*rescanned/);
    // And the cache now holds 2.3.0: the next call does not warn.
    expect((await env.call("ae_products", {})).body.products[0].warnings).toBeUndefined();
  });

  it("a pong whose version the manifest still disagrees with warns to restart the panel", async () => {
    const env = makeEnv();
    env.gulp.pong.version = "9.9.9";
    const { body } = await env.call("ae_products", {});
    expect(body.products[0].version).toBe("2.2.0");
    expect(body.products[0].warnings.join(" ")).toMatch(/9\.9\.9.*actions\.json says 2\.2\.0.*Restart/);
  });

  it("lists a rejected manifest with its problems, and the product filter finds it by name", async () => {
    const base = copyFixture();
    const file = path.join(base, "mcp", "actions.json");
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    m.schema = 2;
    fs.writeFileSync(file, JSON.stringify(m));
    const env = makeEnv({ base });
    const all = (await env.call("ae_products", {})).body;
    expect(all.ok).toBe(true);
    expect(all.products).toEqual([]);
    expect(all.rejected).toHaveLength(1);
    expect(all.rejected[0].problems.join(" ")).toMatch(/schema 2/);
    const filtered = (await env.call("ae_products", { product: "fake_gulp" })).body;
    expect(filtered.products).toEqual([]);
    expect(filtered.rejected).toHaveLength(1);
    expect(filtered.notes.join(" ")).toContain('"fake_gulp" is not installed');
    const other = (await env.call("ae_products", { product: "nothing" })).body;
    expect(other.rejected).toBeUndefined();
  });

  it("the product filter keeps only that product; an unknown one gives an empty list and a note", async () => {
    const env = makeEnv();
    const same = (await env.call("ae_products", { product: "fake_gulp" })).body;
    expect(same.products).toHaveLength(1);
    const none = (await env.call("ae_products", { product: "gulp" })).body;
    expect(none.ok).toBe(true);
    expect(none.products).toEqual([]);
    expect(none.notes.join(" ")).toContain('Product "gulp" is not installed (installed: fake_gulp)');
    expect(env.ae.calls).toEqual([]);
  });

  it("rescan: true scans again (a product installed after the first call shows up)", async () => {
    const env = makeEnv();
    expect((await env.call("ae_products", { ping: false })).body.products).toHaveLength(1);
    env.bus.extensions = [];
    // recheckMs is 0 in these tests, so the fingerprint already notices; force still returns a fresh scan time.
    const forced = (await env.call("ae_products", { ping: false, rescan: true })).body;
    expect(forced.products).toEqual([]);
  });

  it("reports a ping answer from a product that has no manifest", async () => {
    const env = makeEnv({ pongDelayMs: 30 });
    const ghost = new FakeProduct(env.bus, { product: "ghost", panelExtensionId: "x.ghost", pong: { version: "0.1.0" } });
    cleanups.push(() => ghost.dispose());
    const { body } = await env.call("ae_products", {});
    expect(body.answered_without_manifest).toEqual([{ product: "ghost", version: "0.1.0" }]);
  });

  it("without a CEP bridge it answers ok: false, error: unavailable, and an empty list", async () => {
    const env = makeEnv({ noCep: true });
    const { isError, body } = await env.call("ae_products", {});
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: false, error: "unavailable", products: [] });
    expect(body.message).toContain("no CEP bridge");
    expect(env.ae.calls).toEqual([]);
  });

  it("with a panel service that cannot send events it lists the products, says events: false and not_checked", async () => {
    const env = makeEnv({ oldPanelService: true });
    const { body } = await env.call("ae_products", {});
    expect(body.events).toBe(false);
    expect(body.products[0].status).toBe("not_checked");
    expect(body.next).toContain("update");
  });
});

// ---------- ae_product_call: before anything is sent ----------

describe("ae_product_call: refused before anything is sent", () => {
  it("no CEP bridge: unavailable, kind unreachable, not_applied, with a next step", async () => {
    const env = makeEnv({ noCep: true });
    for (const args of [
      { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER },
      { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect },
    ]) {
      const { isError, body } = await env.call("ae_product_call", args);
      expect(isError).toBe(true);
      expect(body).toMatchObject({ ok: false, kind: "unreachable", code: "unavailable", outcome: "not_applied" });
      expect(body.next_steps.join(" ")).toContain("Chroma AE MCP panel");
    }
    expect(env.ae.calls).toEqual([]);
  });

  it("an older panel service that cannot send events: unavailable with an update step", async () => {
    const env = makeEnv({ oldPanelService: true });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "unreachable", code: "unavailable", outcome: "not_applied" });
    expect(body.next_steps.join(" ")).toContain("update");
  });

  it("a panel service that can listen but not dispatch, or dispatch but not listen, is unavailable too (no transport that never hears anything)", async () => {
    for (const partialService of ["no_dispatch", "no_listen"] as const) {
      const env = makeEnv({ partialService });
      const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ kind: "unreachable", code: "unavailable", outcome: "not_applied" });
      expect(body.next_steps.join(" ")).toContain("update");
      expect(env.bus.dispatched).toEqual([]);
      expect((await env.call("ae_products", {})).body.events).toBe(false);
    }
  });

  it("an unknown product: lists what is installed", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_product_call", { product: "gulp", action: "scan_folder" });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ ok: false, kind: "product_error", code: "unknown_product", outcome: "not_applied" });
    expect(body.message).toContain("Installed: fake_gulp");
    expect(body.next_steps.join(" ")).toContain("ae_products");
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
  });

  it("an unknown product whose manifest was rejected says why it was ignored", async () => {
    const base = copyFixture();
    const file = path.join(base, "mcp", "actions.json");
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    m.actions[0].writes = "yes";
    fs.writeFileSync(file, JSON.stringify(m));
    const env = makeEnv({ base });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder" });
    expect(body.code).toBe("unknown_product");
    expect(body.message).toContain("was ignored");
    expect(body.message).toContain("writes");
  });

  it("an unknown action: lists the product's actions", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "explode" });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "product_error", code: "unknown_action", outcome: "not_applied" });
    expect(body.message).toContain("scan_folder, import_shot");
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
  });

  it("arguments that do not fit the input_schema: invalid_args with the schema, nothing sent, and idempotency forgets the call", async () => {
    const env = makeEnv();
    const args = { product: "fake_gulp", action: "scan_folder", args: { depth: "deep", bogus: 1 }, idempotency_key: "bad-1" };
    const first = await env.call("ae_product_call", args);
    expect(first.isError).toBe(true);
    expect(first.body.message.startsWith("Invalid arguments for ae_product_call: ")).toBe(true);
    expect(first.body).toMatchObject({ code: "invalid_args", outcome: "not_applied", ok: false });
    expect(first.body.message).toContain("args.folder: is required");
    expect(first.body.message).toContain("args.depth");
    expect(first.body.message).toContain("args.bogus");
    expect(first.body.input_schema.required).toEqual(["folder"]);
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
    const second = await env.call("ae_product_call", args);
    expect(second.body.idempotent_replay).toBeUndefined();
    expect(env.ae.calls).toEqual([]);
  });

  it("a non-object args value is refused by the tool's own schema", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: "folder" });
    expect(isError).toBe(true);
    expect(body.code).toBe("invalid_args");
  });

  it("a write action without expect: invalid_args naming ae_status; no checkpoint, no read, nothing sent", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ code: "invalid_args", outcome: "not_applied" });
    expect(body.message).toContain("expect is required for fake_gulp.import_shot");
    expect(body.message).toContain("ae_status");
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
    expect(env.ae.calls).toEqual([]);
    expect(fs.existsSync(path.join(env.dir, "Chroma", "MCP", "checkpoints"))).toBe(false);
  });

  it("a read action ignores expect", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_product_call", {
      product: "fake_gulp",
      action: "scan_folder",
      args: GOOD_FOLDER,
      expect: { project_path: "C:/wrong.aep" },
    });
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    expect(env.ae.calls).toEqual([]);
  });
});

// ---------- read actions ----------

describe("ae_product_call: read actions", () => {
  it("returns the product's result; args reach it unchanged, deadline_ms is the action's timeout; no guard, checkpoint or receipt", async () => {
    const env = makeEnv();
    const args = { folder: "D:/renders/shot_010", depth: 2, read_headers: true };
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, product: "fake_gulp", action: "scan_folder", result: { passes: ["beauty"] }, wrote: false });
    expect(typeof body.ms).toBe("number");
    expect(body.receipt).toBeUndefined();
    expect(body.checkpoint).toBeUndefined();
    expect(body.opened_panel).toBeUndefined();
    const req = env.gulp.requests[0];
    expect(req).toMatchObject({ v: 1, id: body.op_id, product: "fake_gulp", action: "scan_folder", args, deadline_ms: 120000 });
    expect(env.ae.calls).toEqual([]);
    expect(env.rt.active).toBeNull();
    expect(env.ctx.queue.inFlight).toBeNull();
  });

  it("timeout_ms overrides the deadline", async () => {
    const env = makeEnv();
    await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER, timeout_ms: 5000 });
    expect(env.gulp.requests[0].deadline_ms).toBe(5000);
  });

  it("a timeout_ms outside 1000..1800000 is refused", async () => {
    const env = makeEnv();
    for (const timeout_ms of [999, 1_800_001, 1.5]) {
      const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER, timeout_ms });
      expect(isError).toBe(true);
      expect(body.code).toBe("invalid_args");
    }
  });

  it("the product's error: kind product_error with its code, message and next steps, not_applied", async () => {
    const env = makeEnv({
      actions: { scan_folder: { respond: "error", wrote: false, error: { code: "folder_missing", message: "That folder does not exist.", next_steps: ["Check the path."] } } },
    });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ ok: false, kind: "product_error", code: "folder_missing", outcome: "not_applied", message: "That folder does not exist.", next_steps: ["Check the path."] });
    expect(body.product).toBe("fake_gulp");
  });

  it("an ack that rejects the call: its error, not_applied, accepted: false", async () => {
    const env = makeEnv({
      actions: { scan_folder: { ack: "reject", error: { code: "not_licensed", message: "Fake Gulp is not licensed.", next_steps: ["Activate it in the panel."] } } },
    });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "product_error", code: "not_licensed", outcome: "not_applied", accepted: false });
    expect(body.next_steps).toEqual(["Activate it in the panel."]);
  });

  it("a panel that never comes up: panel_not_ready, the panel opened once, next steps name the Window menu", async () => {
    const env = makeEnv({ panel: "closed", openDelayMs: 100000 });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "unreachable", code: "panel_not_ready", outcome: "not_applied", opened_panel: true });
    expect(body.next_steps[0]).toBe("Open Fake Gulp in After Effects (Window > Extensions > Fake Gulp) and check it is licensed, then call again.");
    expect(body.next_steps[1]).toContain("ae_products");
    expect(body).toHaveProperty("pong");
    expect(env.bus.opened).toEqual([PANEL]);
    expect(env.rt.active).toBeNull();
  });

  it("a closed panel that opens: the call goes through and says opened_panel", async () => {
    const env = makeEnv({ panel: "closed", openDelayMs: 10 });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, opened_panel: true });
    expect(env.bus.opened).toEqual([PANEL]);
  });

  it("a timeout: kind timeout, not_applied (a read changes nothing), not quarantined", async () => {
    const env = makeEnv({ actions: { scan_folder: { respond: "never" } } });
    const r = await direct(env, "ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER, timeout_ms: 80 });
    expect(r.ok).toBe(false);
    expect(r.err).toBeInstanceOf(ProductCallError);
    expect(r.body).toMatchObject({ kind: "timeout", code: "timeout", outcome: "not_applied", product: "fake_gulp" });
    expect(r.body.message).toContain("may still be running");
    expect(env.quarantine.isQuarantined).toBe(false);
    expect(env.rt.active).toBeNull();
    expect(env.ctx.queue.inFlight).toBeNull();
  });

  it("a read that says it wrote carries a warning", async () => {
    const env = makeEnv({ actions: { scan_folder: { result: { shots: [] }, wrote: true } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(body.ok).toBe(true);
    expect(body.wrote).toBe(true);
    expect(body.warnings.join(" ")).toContain("changed the project");
    expect(body.warnings.join(" ")).toContain("ae_get_project");
  });

  it("reports progress events", async () => {
    const env = makeEnv({ actions: { scan_folder: { progress: [{ pct: 20, note: "scanning" }, { pct: 80 }], wrote: false } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(body.progress_events).toBe(2);
  });

  it("holds the queue while it runs: a concurrent call waits for it", async () => {
    const env = makeEnv({ actions: { scan_folder: { responseDelayMs: 200, wrote: false } } });
    const a = env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    while (env.gulp.requests.length === 0) await sleep(5);
    expect(env.ctx.queue.inFlight).toBe("Fake Gulp: Scan a render folder");
    expect(env.rt.active).toMatchObject({ product: "fake_gulp", action: "scan_folder" });
    const queuedAt = Date.now();
    const b = await env.ctx.queue.run("probe", async () => Date.now() - queuedAt);
    expect(b).toBeGreaterThanOrEqual(150);
    expect((await a).body.ok).toBe(true);
  });

  it("a short action is simply waited for: a waiting call is not refused before the busy threshold", async () => {
    const env = makeEnv({ actions: { scan_folder: { responseDelayMs: 150, wrote: false } } });
    const a = env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    while (env.gulp.requests.length === 0) await sleep(5);
    const b = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: { folder: "D:/other" } });
    expect(b.body.ok).toBe(true);
    expect((await a).body.ok).toBe(true);
  });
});

// ---------- write actions ----------

describe("ae_product_call: write actions, refused before anything is sent", () => {
  it("a target guard mismatch: kind guard, not_applied, no checkpoint, nothing sent", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_product_call", {
      product: "fake_gulp",
      action: "import_shot",
      args: GOOD_FOLDER,
      expect: { project_path: path.join(env.dir, "other.aep") },
    });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "guard", outcome: "not_applied", ok: false });
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
    expect(env.ae.calls.map((c) => c.fn)).toEqual(["checkGuard"]);
    expect(fs.existsSync(path.join(env.dir, "Chroma", "MCP", "checkpoints"))).toBe(false);
    expect(env.rt.active).toBeNull();
  });

  it("a comp_id that is not a comp: kind guard", async () => {
    const env = makeEnv();
    env.ae.evalRaw = new Proxy(env.ae.evalRaw.bind(env.ae), {
      apply: async (target, _this, argv: any[]) => {
        const r = await target(...(argv as [any]));
        if (/checkGuard/.test(argv[0].script)) r.result.comp_is_valid = false;
        return r;
      },
    });
    const { body } = await env.call("ae_product_call", {
      product: "fake_gulp",
      action: "import_shot",
      args: GOOD_FOLDER,
      expect: { ...env.expect, comp_id: 42 },
    });
    expect(body).toMatchObject({ kind: "guard", outcome: "not_applied" });
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
  });

  it("a quarantine entry refuses it before anything runs", async () => {
    const env = makeEnv();
    env.quarantine.add({ op_id: "old_op", tool: "ae_batch_set", label: "something" });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "quarantined", code: "quarantined", outcome: "not_applied" });
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
    expect(env.ae.calls).toEqual([]);
  });

  it("a before-read that fails stops it as not_applied: nothing sent", async () => {
    const env = makeEnv();
    env.ae.failures.push({ fn: "getProject", nth: 1, error: new BridgeError({ kind: "timeout", message: "AE did not answer" }) });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(isError).toBe(true);
    expect(body.outcome).toBe("not_applied");
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
    expect(env.quarantine.isQuarantined).toBe(false);
  });
});

describe("ae_product_call: write actions, applied", () => {
  it("applied: checkpoint, receipt of the new items and comp, undo_steps passed through, calls in the right order", async () => {
    const env = makeEnv();
    const { isError, body } = await env.call("ae_product_call", {
      product: "fake_gulp",
      action: "import_shot",
      args: { folder: "D:/renders/shot_010", comp_name: "Shot_010" },
      expect: env.expect,
      idempotency_key: "applied-1",
    });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, applied: true, outcome: "applied", wrote: true, undo_steps: 4, product: "fake_gulp", action: "import_shot" });
    expect(body.undo).toMatch(/several Edit > Undo steps.*reported 4.*checkpoint/);
    expect(body.warnings).toBeUndefined();
    expect(body.result.comp_id).toBe(6);
    // the checkpoint
    expect(body.checkpoint.status).toBe("created");
    expect(fs.existsSync(body.checkpoint.path)).toBe(true);
    expect(path.basename(body.checkpoint.path)).toMatch(/_auto-fake_gulp_import_shot\.aep$/);
    // the receipt
    expect(body.receipt.matches).toBe(true);
    expect(body.receipt.before).toEqual({ num_items: 5, max_id: 5 });
    expect(body.receipt.after).toMatchObject({ num_items: 7, max_id: 7 });
    expect(body.receipt.after.comp).toMatchObject({ id: 6, name: "Shot_010", width: 1920, num_layers: 3 });
    expect(body.receipt.after.comp.layers).toHaveLength(2);
    expect(body.receipt.after.items).toEqual([
      { id: 6, kind: "comp", name: "Shot_010", parent_id: 1 },
      { id: 7, kind: "folder", name: "Shot_010 passes", parent_id: 1 },
    ]);
    // the changes
    expect(body.changes).toMatchObject({ items_before: 5, items_after: 7, added_total: 2, removed: [], renamed: [], moved: [] });
    expect(body.changes.added.map((i: any) => i.id)).toEqual([6, 7]);
    expect(body.changes.partial).toBeUndefined();
    // the reads are separate, non-mutating evalScripts, and the before read comes before the request
    expect(env.ae.calls.map((c) => c.fn)).toEqual(["checkGuard", "getProject", "getProject", "getComp", "projectitemsReadItems"]);
    expect(env.ae.calls.every((c) => c.mutates === false)).toBe(true);
    expect(env.ae.calls[1].id).toBe(`${body.op_id}_before`);
    expect(env.ae.calls[2].id).toBe(`${body.op_id}_after`);
    expect(env.atRequest).toEqual([{ aeCalls: 2 }]);
    expect(env.ae.calls[1].args).toEqual({ depth: 20, sort: "id", offset: 0, limit: 500 });
    expect(env.ae.calls[3].args).toEqual({ comp_id: 6, limit: 20 });
    expect(env.ae.calls[4].args).toEqual({ ids: [6, 7] });
    // the request itself
    expect(env.gulp.requests).toHaveLength(1);
    expect(env.gulp.requests[0]).toMatchObject({ id: body.op_id, action: "import_shot", deadline_ms: 300000, args: { folder: "D:/renders/shot_010", comp_name: "Shot_010" } });
    // the queue is free again; ae_recent_ops lists the call
    expect(env.rt.active).toBeNull();
    expect(env.ctx.queue.inFlight).toBeNull();
    expect(env.quarantine.isQuarantined).toBe(false);
    const op = recentOps({ tool: "ae_product_call" })[0];
    expect(op).toMatchObject({ tool: "ae_product_call", outcome: "applied", ok: true, op_id: body.op_id, idempotency_key: "applied-1" });
  });

  it("a second write reuses the checkpoint of the unchanged project file", async () => {
    const env = makeEnv();
    const first = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    env.sideEffect = null;
    const second = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: { folder: "D:/two" }, expect: env.expect });
    expect(first.body.checkpoint.status).toBe("created");
    expect(second.body.checkpoint).toMatchObject({ status: "reused", path: first.body.checkpoint.path });
  });

  it("dry_run: wrote false is no_op, applied, with a clean receipt", async () => {
    const env = makeEnv({ actions: { import_shot: { result: { would_create: 2 }, wrote: false } } });
    const { isError, body } = await env.call("ae_product_call", {
      product: "fake_gulp",
      action: "import_shot",
      args: { ...GOOD_FOLDER, dry_run: true },
      expect: env.expect,
    });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, applied: true, outcome: "no_op", wrote: false });
    expect(body.receipt.matches).toBe(true);
    expect(body.changes.added_total).toBe(0);
    expect(body.undo_steps).toBeUndefined();
    expect(recentOps({ tool: "ae_product_call" })[0].outcome).toBe("no_op");
  });

  it("wrote: false but items appeared: a receipt mismatch at wrote", async () => {
    const env = makeEnv({ actions: { import_shot: { result: { comp_id: 6 }, wrote: false } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.outcome).toBe("no_op");
    expect(body.receipt.matches).toBe(false);
    expect(body.receipt.mismatches.map((m: any) => m.path)).toEqual(["wrote"]);
    expect(body.receipt.mismatches[0].message).toContain("2 new");
  });

  it("an ok response without wrote counts as a write, with a warning", async () => {
    const env = makeEnv({ actions: { import_shot: { ...IMPORT_OK, wrote: "omit", undoSteps: undefined } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body).toMatchObject({ outcome: "applied", wrote: true });
    expect(body.warnings.join(" ")).toContain("wrote is missing");
    expect(body.undo_steps).toBeUndefined();
    expect(body.undo).toContain("several Edit > Undo steps");
  });

  it("a comp id the product returned that does not exist is a receipt mismatch, not an error", async () => {
    const env = makeEnv({ actions: { import_shot: { ...IMPORT_OK, result: { comp_id: 99, items: [{ id: 6 }, { id: 98 }] } } } });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(isError).toBe(false);
    expect(body.outcome).toBe("applied");
    expect(body.receipt.matches).toBe(false);
    expect(body.receipt.mismatches.map((m: any) => m.path)).toEqual(["result.comp_id", "result.items[id=98]"]);
    expect(body.receipt.after.items).toEqual([expect.objectContaining({ id: 6, kind: "comp" }), { id: 98, missing: true }]);
    expect(body.receipt.after.comp).toBeUndefined();
  });

  it("a failing read-back after the action is a mismatch that says not to resend; the call still reports applied", async () => {
    const env = makeEnv();
    env.ae.failures.push({ fn: "getProject", nth: 2, error: new BridgeError({ kind: "timeout", message: "AE stopped answering" }) });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(isError).toBe(false);
    expect(body.outcome).toBe("applied");
    expect(body.receipt.matches).toBe(false);
    expect(body.receipt.mismatches[0].path).toBe("read_back");
    expect(body.receipt.mismatches[0].message).toContain("Do not resend");
    expect(body.receipt.after).toBeNull();
    expect(env.ae.calls.map((c) => c.fn)).toEqual(["checkGuard", "getProject", "getProject"]); // no comp or item reads behind a dead read
  });

  it("a project over 500 items: the tail of the item list is read, and the changes say partial", async () => {
    const env = makeEnv({ items: 600, actions: { import_shot: { ...IMPORT_OK, result: { comp_id: 601, items: [{ id: 601 }] } } } });
    env.sideEffect = (req, ae) => {
      if (req.action === "import_shot") ae.add("comp", "Big_Shot", 1);
    };
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.outcome).toBe("applied");
    expect(body.receipt.matches).toBe(true);
    expect(body.receipt.before).toEqual({ num_items: 600, max_id: 600 });
    expect(body.receipt.after).toMatchObject({ num_items: 601, max_id: 601 });
    expect(body.changes).toMatchObject({ items_before: 600, items_after: 601, added_total: 1, partial: true });
    expect(body.changes.removed).toBeUndefined();
    expect(env.ae.fnCalls("getProject").map((c) => c.args.offset)).toEqual([0, 100, 0, 101]);
  });

  it("caps the lists of changes at 50", async () => {
    const env = makeEnv();
    env.sideEffect = (_req, ae) => {
      for (let i = 0; i < 80; i++) ae.add("footage", `pass_${i}`, 1);
    };
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.changes.added).toHaveLength(50);
    expect(body.changes.added_total).toBe(80);
  });

  it("reports items the product renamed or moved", async () => {
    const env = makeEnv();
    env.sideEffect = (_req, ae) => {
      ae.items[1].name = "Renamed";
      ae.items[2].parentFolderId = 4;
    };
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.changes.renamed).toEqual([{ id: 2, from: "Folder 2", to: "Renamed" }]);
    expect(body.changes.moved).toEqual([{ id: 3, from: 1, to: 4 }]);
  });
});

describe("ae_product_call: write actions, failures", () => {
  it("an error with wrote: false is not_applied: no after-read, no quarantine", async () => {
    const env = makeEnv({
      actions: { import_shot: { respond: "error", wrote: false, error: { code: "no_passes", message: "No passes found.", next_steps: ["Check the folder."] } } },
    });
    env.sideEffect = null;
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "product_error", code: "no_passes", outcome: "not_applied", message: "No passes found.", wrote: false });
    expect(body.next_steps).toEqual(["Check the folder."]);
    expect(body.checkpoint.status).toBe("created"); // the checkpoint was taken before the call
    expect(env.ae.fnCalls("getProject")).toHaveLength(1);
    expect(env.quarantine.isQuarantined).toBe(false);
    expect(recentOps({ tool: "ae_product_call" })[0]).toMatchObject({ outcome: "not_applied", ok: false, code: "no_passes" });
  });

  it("an error after changes (wrote: true): unknown, quarantined, with the receipt, changes, checkpoint and acknowledge steps", async () => {
    const env = makeEnv({
      actions: { import_shot: { respond: "error", wrote: true, error: { code: "pass_failed", message: "Pass 3 of 6 failed.", next_steps: ["Look at the comp."] } } },
    });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, idempotency_key: "err-wrote" });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "product_error", code: "pass_failed", outcome: "unknown", message: "Pass 3 of 6 failed.", quarantined: true, wrote: true });
    expect(body.receipt.after.num_items).toBe(7);
    expect(body.changes.added_total).toBe(2);
    expect(body.checkpoint.status).toBe("created");
    expect(body.next_steps[0]).toBe("Look at the comp.");
    expect(body.next_steps.join(" ")).toContain("Do not resend");
    expect(body.next_steps.join(" ")).toContain(body.checkpoint.path);
    expect(body.next_steps.join(" ")).toContain(`ae_acknowledge { op_id: "${body.op_id}"`);
    expect(body.next_steps.join(" ")).not.toContain("one Edit > Undo");
    expect(env.quarantine.get(body.op_id)).toMatchObject({ tool: "ae_product_call", label: "fake_gulp.import_shot" });
    expect(env.quarantine.get(body.op_id)!.reason).toContain("reported an error");
    // the unknown outcome is kept by idempotency: a resend replays instead of running again
    const again = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, idempotency_key: "err-wrote" });
    expect(again.body.idempotent_replay).toBe(true);
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(1);
  });

  it("an error with wrote missing is unknown too", async () => {
    const env = makeEnv({ actions: { import_shot: { respond: "error", wrote: "omit" } } });
    env.sideEffect = null;
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body).toMatchObject({ kind: "product_error", outcome: "unknown", quarantined: true });
    expect(env.quarantine.isQuarantined).toBe(true);
  });

  it("an ack that rejects (busy, not_licensed): not_applied, nothing quarantined, no after-read", async () => {
    for (const code of ["busy", "not_licensed"]) {
      const env = makeEnv({ actions: { import_shot: { ack: "reject", error: { code, message: `Fake Gulp says ${code}.`, next_steps: ["Wait."] } } } });
      env.sideEffect = null;
      const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ kind: "product_error", code, outcome: "not_applied", accepted: false });
      expect(env.quarantine.isQuarantined).toBe(false);
      expect(env.ae.fnCalls("getProject")).toHaveLength(1);
      expect(env.rt.active).toBeNull();
    }
  });

  it("not_ready is not_applied; a late ack for it then quarantines the op once", async () => {
    // The product ignores the request and its resend, so the call ends as panel_not_ready.
    const env = makeEnv({ timing: { ackTimeoutMs: 30, openWaitMs: 100 }, actions: { import_shot: { ...IMPORT_OK, silentRequests: 2 } } });
    const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "unreachable", code: "panel_not_ready", outcome: "not_applied", opened_panel: true });
    expect(body).toHaveProperty("pong");
    expect(env.bus.opened).toEqual([PANEL]);
    expect(env.quarantine.isQuarantined).toBe(false);
    expect(env.ae.fnCalls("getProject")).toHaveLength(1);
    expect(env.rt.active).toBeNull();
    // The product answers after all: its ack, then its response.
    env.bus.emit(AUTOMATION_EVENTS.ack, { v: 1, id: body.op_id, product: "fake_gulp", accepted: true });
    const deadline = Date.now() + 3000;
    while (!env.quarantine.isQuarantined && Date.now() < deadline) await sleep(10);
    expect(env.quarantine.isQuarantined).toBe(true);
    const entry = env.quarantine.list()[0];
    expect(entry).toMatchObject({ op_id: body.op_id, tool: "ae_product_call", label: "fake_gulp.import_shot" });
    expect(entry.reason).toContain("answered after chroma-ae reported panel_not_ready");
    env.bus.emit(AUTOMATION_EVENTS.response, { v: 1, id: body.op_id, product: "fake_gulp", ok: true, result: {}, wrote: true });
    await sleep(100);
    expect(env.quarantine.list()).toHaveLength(1); // once
    expect(env.logs.join("\n")).toContain("late");
    // and the next write is refused by the quarantine
    const next = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: { folder: "D:/x" }, expect: env.expect });
    expect(next.body.kind).toBe("quarantined");
  });

  it("a late ack that rejects the call for a not_ready call does not quarantine it", async () => {
    const env = makeEnv({ timing: { ackTimeoutMs: 30, openWaitMs: 100 }, actions: { import_shot: { silentRequests: 2 } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.code).toBe("panel_not_ready");
    env.bus.emit(AUTOMATION_EVENTS.ack, { v: 1, id: body.op_id, product: "fake_gulp", accepted: false, error: { code: "busy", message: "Busy." } });
    await sleep(150);
    expect(env.quarantine.isQuarantined).toBe(false);
    expect(env.logs.join("\n")).toContain("late ack");
  });

  it("a timeout: unknown, quarantined, no after-read; the next write is refused until ae_acknowledge", async () => {
    const env = makeEnv({ actions: { import_shot: { respond: "never" } } });
    vi.useFakeTimers();
    const { isError, body } = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, timeout_ms: 1000 }));
    expect(isError).toBe(true);
    expect(body).toMatchObject({ ok: false, kind: "timeout", code: "timeout", outcome: "unknown", quarantined: true });
    expect(body.checkpoint.status).toBe("created");
    expect(body.next_steps.join(" ")).toContain("Do not resend");
    expect(body.next_steps.join(" ")).toContain("ae_acknowledge");
    expect(body.next_steps.join(" ")).not.toContain("one Edit > Undo");
    expect(env.ae.fnCalls("getProject")).toHaveLength(1); // no after-read: the product may still be running
    const entry = env.quarantine.get(body.op_id)!;
    expect(entry).toMatchObject({ tool: "ae_product_call", label: "fake_gulp.import_shot" });
    expect(entry.reason).toContain("did not answer");
    expect(env.rt.active).toBeNull();
    expect(env.ctx.queue.inFlight).toBeNull();
    expect(recentOps({ tool: "ae_product_call" })[0]).toMatchObject({ outcome: "unknown", ok: false, code: "timeout" });

    // The next write is refused by the quarantine until the timed-out op is acknowledged.
    const blocked = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: { folder: "D:/two" }, expect: env.expect }));
    expect(blocked.body).toMatchObject({ kind: "quarantined", outcome: "not_applied" });
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(1);
    // A read action is not blocked by it.
    const read = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER }));
    expect(read.body.ok).toBe(true);
    const ack = await drive(env.call("ae_acknowledge", { op_id: body.op_id, note: "checked the project" }));
    expect(ack.body.acknowledged).toBe(true);
    expect(env.quarantine.isQuarantined).toBe(false);
  });

  it("a late response after a timeout is only logged (the op stays quarantined, nothing more)", async () => {
    const env = makeEnv({ actions: { import_shot: { ...IMPORT_OK, responseDelayMs: 1500 } } });
    vi.useFakeTimers();
    const { body } = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, timeout_ms: 1000 }));
    expect(body.outcome).toBe("unknown");
    await drive(Promise.resolve(vi.advanceTimersByTimeAsync(3000)));
    expect(env.quarantine.list()).toHaveLength(1);
    expect(env.logs.join("\n")).toContain("a late response");
  });

  it("progress events keep a long action alive past its timeout", async () => {
    const env = makeEnv({ actions: { import_shot: { ...IMPORT_OK, progress: [{ pct: 10, afterMs: 600 }, { pct: 60, afterMs: 600 }] } } });
    vi.useFakeTimers();
    const { isError, body } = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, timeout_ms: 1000 }));
    expect(isError).toBe(false);
    expect(body).toMatchObject({ outcome: "applied", progress_events: 2 });
    expect(body.ms).toBeGreaterThan(1000);
  });

  it("progress events cannot extend past the hard cap (twice the timeout): timeout, unknown, quarantined", async () => {
    const progress = Array.from({ length: 20 }, (_, i) => ({ pct: i, afterMs: 300 }));
    const env = makeEnv({ actions: { import_shot: { respond: "never", progress } } });
    vi.useFakeTimers();
    const { isError, body } = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, timeout_ms: 1000 }));
    expect(isError).toBe(true);
    expect(body).toMatchObject({ kind: "timeout", outcome: "unknown", quarantined: true });
    expect(body.waited_ms).toBeGreaterThanOrEqual(1900);
    expect(body.waited_ms).toBeLessThanOrEqual(2400);
    expect(body.progress_events).toBeGreaterThan(3);
  });
});

describe("ae_product_call: idempotency and recent ops", () => {
  it("the same key and arguments twice run once: the second answer is a replay", async () => {
    const env = makeEnv();
    const args = { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, idempotency_key: "once" };
    const first = await env.call("ae_product_call", args);
    const second = await env.call("ae_product_call", { ...args });
    expect(first.body.outcome).toBe("applied");
    expect(second.body).toMatchObject({ outcome: "applied", idempotent_replay: true, op_id: first.body.op_id });
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(1);
    expect(env.gulp.requests).toHaveLength(1);
    expect(env.ae.items).toHaveLength(7);
    const ops = recentOps({ tool: "ae_product_call" });
    expect(ops).toHaveLength(2);
    expect(ops[0]).toMatchObject({ idempotent_replay: true, idempotency_key: "once" });
  });

  it("the same key with other arguments is refused as idempotency_key_reused", async () => {
    const env = makeEnv();
    await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, idempotency_key: "k" });
    const other = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: { folder: "D:/different" }, expect: env.expect, idempotency_key: "k" });
    expect(other.isError).toBe(true);
    expect(other.body).toMatchObject({ code: "idempotency_key_reused", outcome: "not_applied" });
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(1);
  });

  it("a call that changed nothing is not kept: the same key runs again after the cause is fixed", async () => {
    const env = makeEnv({ actions: { import_shot: { ack: "reject", error: { code: "busy", message: "Busy." } } } });
    const args = { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, idempotency_key: "retry" };
    expect((await env.call("ae_product_call", args)).body.code).toBe("busy");
    expect((await env.call("ae_product_call", args)).body.idempotent_replay).toBeUndefined();
    expect(env.bus.sent(AUTOMATION_EVENTS.request).length).toBe(2);
  });

  it("ae_recent_ops lists a refused call with outcome not_applied", async () => {
    const env = makeEnv();
    await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER });
    const listed = await env.call("ae_recent_ops", { tool: "ae_product_call" });
    expect(listed.body.ops[0]).toMatchObject({ tool: "ae_product_call", outcome: "not_applied", ok: false, code: "invalid_args" });
  });
});

// ---------- review fixes ----------

describe("ae_product_call: a read action is never replayed by idempotency", () => {
  it("the same key twice on a read action sends two requests; the second answer is not a replay", async () => {
    const env = makeEnv();
    const args = { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER, idempotency_key: "scan-1" };
    const first = await env.call("ae_product_call", args);
    const second = await env.call("ae_product_call", { ...args });
    expect(first.body).toMatchObject({ ok: true, read_only: true });
    expect(second.isError).toBe(false);
    expect(second.body.idempotent_replay).toBeUndefined();
    expect(second.body.op_id).not.toBe(first.body.op_id);
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(2);
  });

  it("a read error carries read_only too, and a failed read is run again as well", async () => {
    const env = makeEnv({ actions: { scan_folder: { respond: "error", error: { code: "not_found", message: "No such folder." }, wrote: false } } });
    const args = { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER, idempotency_key: "scan-err" };
    const first = await env.call("ae_product_call", args);
    expect(first.body).toMatchObject({ code: "not_found", read_only: true, outcome: "not_applied" });
    await env.call("ae_product_call", args);
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(2);
  });

  it("a write with the same key still replays", async () => {
    const env = makeEnv();
    const args = { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, idempotency_key: "w1" };
    await env.call("ae_product_call", args);
    const again = await env.call("ae_product_call", { ...args });
    expect(again.body.idempotent_replay).toBe(true);
    expect(again.body.read_only).toBeUndefined();
    expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(1);
  });
});

describe("ae_product_call: a retry after panel_not_ready on a write", () => {
  const TIMING_NR = { ackTimeoutMs: 30, openWaitMs: 100 };
  const importCalls = (env: Env) => env.bus.sent(AUTOMATION_EVENTS.request).filter((r) => r.action === "import_shot");

  it("does not say nothing ran; reads keep their wording; outcome stays not_applied", async () => {
    const env = makeEnv({ timing: TIMING_NR, actions: { import_shot: { ...IMPORT_OK, silentRequests: 2 }, scan_folder: { silentRequests: 2 } } });
    const w = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(w.body).toMatchObject({ code: "panel_not_ready", outcome: "not_applied" });
    expect(w.body.message).not.toContain("nothing ran");
    expect(w.body.message).toContain("may still be delivered");
    expect(w.body.message).toContain(`${w.body.op_id} is quarantined`);
    const steps = w.body.next_steps.join(" ");
    expect(steps).toContain("ae_get_project");
    expect(steps).toContain("some time before sending it again");
    expect(steps).toContain("quarantined");
    const r = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(r.body).toMatchObject({ code: "panel_not_ready", outcome: "not_applied", read_only: true });
    expect(r.body.message).toContain("never accepted the request, so nothing ran");
  });

  it("the same write again goes out under the first request id; the new op id keeps the bookkeeping", async () => {
    const beh: ActionBehavior = { ...IMPORT_OK, silentRequests: 2 };
    const env = makeEnv({ timing: TIMING_NR, actions: { import_shot: beh } });
    env.sideEffect = null;
    const first = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(first.body.code).toBe("panel_not_ready");
    expect(first.body.request_id).toBeUndefined();
    env.sideEffect = importShotSideEffect;
    const second = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: { ...GOOD_FOLDER }, expect: { ...env.expect } });
    expect(second.isError).toBe(false);
    expect(second.body).toMatchObject({ outcome: "applied", request_id: first.body.op_id });
    expect(second.body.op_id).not.toBe(first.body.op_id);
    const ids = importCalls(env).map((r) => r.id);
    expect(ids).toEqual([first.body.op_id, first.body.op_id, first.body.op_id]); // two sends of the first call, one of the second
    expect(env.gulp.requestIds).toEqual([first.body.op_id]);
    // a result other than not_ready removed the entry: the next call gets a fresh id
    const third = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(third.body.request_id).toBeUndefined();
    expect(importCalls(env).pop()!.id).toBe(third.body.op_id);
  });

  it("a late ack for the id while the repeat runs belongs to the repeat; a duplicate re-ack after it settled quarantines nothing", async () => {
    const beh: ActionBehavior = { ...IMPORT_OK, silentRequests: 2 };
    const env = makeEnv({ timing: TIMING_NR, actions: { import_shot: beh } });
    const first = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(first.body.code).toBe("panel_not_ready");
    const second = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(second.body.outcome).toBe("applied");
    env.logs.length = 0;
    env.bus.emit(AUTOMATION_EVENTS.ack, { v: 1, id: first.body.op_id, product: "fake_gulp", accepted: true });
    env.bus.emit(AUTOMATION_EVENTS.response, { v: 1, id: first.body.op_id, product: "fake_gulp", ok: true, result: {}, wrote: true });
    await sleep(100);
    expect(env.quarantine.isQuarantined).toBe(false);
    expect(env.logs.filter((l) => l.includes("late"))).toEqual([]);
  });

  it("another not_ready refreshes the entry; different arguments get a fresh id", async () => {
    const beh: ActionBehavior = { ...IMPORT_OK, silentRequests: 2 };
    const env = makeEnv({ timing: TIMING_NR, actions: { import_shot: beh } });
    const a1 = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    // the product still ignores requests of that id (count 3, 4 beyond silentRequests 2 would answer): keep it deaf
    beh.silentRequests = 99;
    const a2 = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(a2.body).toMatchObject({ code: "panel_not_ready", request_id: a1.body.op_id });
    const a3 = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(a3.body).toMatchObject({ code: "panel_not_ready", request_id: a1.body.op_id });
    const other = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: { folder: "D:/other" }, expect: env.expect });
    expect(other.body.code).toBe("panel_not_ready");
    expect(other.body.request_id).toBeUndefined();
    expect(importCalls(env).pop()!.id).toBe(other.body.op_id);
    expect(other.body.op_id).not.toBe(a1.body.op_id);
  });

  it("the runtime keeps at most 50 identities, each for lateWatchMs", () => {
    const env = makeEnv({ timing: { lateWatchMs: 1000 } });
    for (let i = 0; i < 60; i++) env.rt.noteNotReady(`k${i}`, `id${i}`);
    expect(env.rt.notReadyRequestId("k0")).toBeUndefined();
    expect(env.rt.notReadyRequestId("k9")).toBeUndefined();
    expect(env.rt.notReadyRequestId("k10")).toBe("id10");
    expect(env.rt.notReadyRequestId("k59")).toBe("id59");
    const real = Date.now;
    try {
      Date.now = () => real() + 1500;
      expect(env.rt.notReadyRequestId("k59")).toBeUndefined();
    } finally {
      Date.now = real;
    }
  });
});

describe("ae_product_call: the session tracker", () => {
  it("a product write is logged as an agent write but not as one undo step (undoable: false)", async () => {
    const env = makeEnv();
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.outcome).toBe("applied");
    const calls = vi.mocked(noteAfterWrite).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ opId: body.op_id, toolName: "ae_product_call" });
    expect(calls[0][2]).toMatchObject({ addStep: true, undoable: false });
  });

  it("a dry run (wrote: false) adds no step either", async () => {
    const env = makeEnv({ actions: { import_shot: { result: { would_create: 2 }, wrote: false } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: { ...GOOD_FOLDER, dry_run: true }, expect: env.expect });
    expect(body.outcome).toBe("no_op");
    expect(vi.mocked(noteAfterWrite).mock.calls[0][2]).toMatchObject({ addStep: false, undoable: false });
  });
});

describe("ae_product_call: the queue is held from the start of the lease", () => {
  it("a waiter during a slow before-read is refused as product_busy after the threshold", async () => {
    const env = makeEnv();
    setProductBusyRefuseAfterMs(1000);
    let release!: () => void;
    env.ae.holds.set("getProject", new Promise<void>((r) => (release = r)));
    vi.useFakeTimers();
    const slow = env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    for (let i = 0; i < 300 && env.rt.active === null; i++) {
      await vi.advanceTimersByTimeAsync(10);
      await new Promise<void>((r) => REAL_SET_TIMEOUT(r, 1));
    }
    expect(env.rt.active).toMatchObject({ product: "fake_gulp", action: "import_shot" });
    expect(env.gulp.requests).toHaveLength(0); // still in the before-read: nothing sent yet
    const waiting = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER }));
    expect(waiting.body).toMatchObject({ kind: "queued", code: "product_busy" });
    release();
    const done = await drive(slow);
    expect(done.body.outcome).toBe("applied");
    expect(env.rt.active).toBeNull();
  });

  it("active is cleared when a write fails before the send", async () => {
    const env = makeEnv();
    env.ae.failures.push({ fn: "getProject", nth: 1, error: new Error("read failed") });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.outcome).toBe("not_applied");
    expect(env.rt.active).toBeNull();
  });
});

describe("ae_product_call: a truncated project list", () => {
  it("visit_limit_hit from the host marks the change list partial (no removed list)", async () => {
    const env = makeEnv();
    env.ae.visitLimitHit = true;
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.outcome).toBe("applied");
    expect(body.changes.partial).toBe(true);
    expect(body.changes.removed).toBeUndefined();
  });

  it("without it the list is complete", async () => {
    const env = makeEnv();
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body.changes.partial).toBeUndefined();
    expect(body.changes.removed).toEqual([]);
  });
});

describe("ae_product_call: cancelled by the client", () => {
  const state = (): CallState => ({ requestId: 1, client: "test", cancelled: false, progress: 0 });

  it("cancelled before the request: not_applied, nothing on the bus or in After Effects (write and read)", async () => {
    for (const a of [
      { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: undefined as unknown },
      { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER },
    ]) {
      const env = makeEnv();
      const s = state();
      s.cancelled = true;
      const args = { ...a, ...(a.action === "import_shot" ? { expect: env.expect } : {}) };
      const { isError, body } = await runInCall(s, () => env.call("ae_product_call", args));
      expect(isError).toBe(true);
      expect(body).toMatchObject({ kind: "cancelled", outcome: "not_applied" });
      expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
      expect(env.ae.calls).toEqual([]);
      expect(env.quarantine.isQuarantined).toBe(false);
    }
  });

  it("cancelled while waiting in the queue: not_applied, nothing sent (write and read)", async () => {
    for (const action of ["import_shot", "scan_folder"]) {
      const env = makeEnv();
      const holder = await env.ctx.queue.acquire("holder");
      const s = state();
      const args = { product: "fake_gulp", action, args: GOOD_FOLDER, ...(action === "import_shot" ? { expect: env.expect } : {}) };
      const running = runInCall(s, () => env.call("ae_product_call", args));
      const deadline = Date.now() + 3000;
      while (env.ctx.queue.depth < 1 && Date.now() < deadline) await sleep(5);
      expect(env.ctx.queue.depth).toBe(1);
      s.cancelled = true;
      holder.release();
      const { isError, body } = await running;
      expect(isError).toBe(true);
      expect(body).toMatchObject({ kind: "cancelled", outcome: "not_applied" });
      expect(env.bus.sent(AUTOMATION_EVENTS.request)).toHaveLength(0);
      expect(env.ae.calls).toEqual([]);
      expect(env.rt.active).toBeNull();
    }
  });
});

describe("ae_product_call: other calls while an action runs", () => {
  it("a call waiting for the queue is refused as product_busy after the threshold; the action itself finishes", async () => {
    const env = makeEnv({ actions: { import_shot: { ...IMPORT_OK, responseDelayMs: 12_000 } } });
    setProductBusyRefuseAfterMs(1000);
    vi.useFakeTimers();
    const slow = env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect, timeout_ms: 60_000 });
    let slowDone = false;
    slow.then(() => {
      slowDone = true;
    });
    // Wait until the action holds the queue.
    for (let i = 0; i < 200 && env.rt.active === null; i++) {
      await vi.advanceTimersByTimeAsync(10);
      await new Promise<void>((r) => REAL_SET_TIMEOUT(r, 1));
    }
    expect(env.rt.active).toMatchObject({ product: "fake_gulp", action: "import_shot" });
    const waiting = await drive(env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER }));
    expect(waiting.isError).toBe(true);
    expect(waiting.body).toMatchObject({ kind: "queued", code: "product_busy" });
    expect(waiting.body.message).toContain("Fake Gulp: Import a shot (an action of fake_gulp) has held After Effects for");
    expect(waiting.body.message).toContain("was not sent; nothing ran");
    expect(slowDone).toBe(false);
    expect(env.gulp.requests.map((r) => r.action)).toEqual(["import_shot"]); // the refused call never reached the product
    // The refused call is also refused for ordinary AE calls waiting behind it.
    await expect(env.ctx.queue.run("ae_get_project", async () => 1).catch((e) => e)).resolves.toMatchObject({ code: "product_busy" });
    const done = await drive(slow);
    expect(done.body.outcome).toBe("applied");
  });
});

describe("ae_product_call: Gulp's final protocol details (fb60a00)", () => {
  it("refusals after an accept (not_found, invalid_args, cancelled, failed) with wrote: false are not_applied", async () => {
    for (const code of ["not_found", "invalid_args", "cancelled", "failed"]) {
      resetIdempotency();
      const env = makeEnv({ actions: { import_shot: { respond: "error", wrote: false, error: { code, message: `Gulp: ${code}.` } } } });
      env.sideEffect = null;
      const { isError, body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
      expect(isError, code).toBe(true);
      expect(body, code).toMatchObject({ kind: "product_error", code, outcome: "not_applied", wrote: false });
      expect(env.quarantine.isQuarantined, code).toBe(false);
    }
  });

  it("a refusal after an accept with wrote: true is unknown and quarantined", async () => {
    const env = makeEnv({ actions: { import_shot: { respond: "error", wrote: true, error: { code: "cancelled", message: "Deadline reached part-way." } } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body).toMatchObject({ code: "cancelled", outcome: "unknown", quarantined: true });
  });

  it("refusals by ack (unsupported_version too) are not_applied with no response awaited", async () => {
    const env = makeEnv({ actions: { scan_folder: { ack: "reject", error: { code: "unsupported_version", message: "Contract v2 needed." } } } });
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(body).toMatchObject({ code: "unsupported_version", outcome: "not_applied", accepted: false });
  });

  it("passes the product's warnings and an undo_steps inside the result through to the tool result", async () => {
    const env = makeEnv({
      actions: {
        import_shot: { ...IMPORT_OK, undoSteps: undefined, result: { comp_id: 6, items: [{ id: 6 }, { id: 7 }], undo_steps: 5, warnings: ["Missing frames 1001-1003 in beauty", "Missing frames 1001-1003 in beauty"] } },
        scan_folder: { wrote: false, result: { shots: [], warnings: ["Two versions of the folder; using v002"] } },
      },
    });
    const write = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(write.body).toMatchObject({ outcome: "applied", undo_steps: 5, product_warnings: ["Missing frames 1001-1003 in beauty"] });
    expect(write.body.result.warnings).toHaveLength(2); // the result itself is passed through unchanged
    expect(write.body.undo).toMatch(/reported 5/);
    const read = await env.call("ae_product_call", { product: "fake_gulp", action: "scan_folder", args: GOOD_FOLDER });
    expect(read.body.product_warnings).toEqual(["Two versions of the folder; using v002"]);
  });

  it("an error response's warnings come back with the error", async () => {
    const env = makeEnv({ actions: { import_shot: { respond: "error", wrote: false, error: { code: "not_found", message: "Nothing buildable." }, result: { warnings: ["Folder holds no sequences"] } } } });
    env.sideEffect = null;
    const { body } = await env.call("ae_product_call", { product: "fake_gulp", action: "import_shot", args: GOOD_FOLDER, expect: env.expect });
    expect(body).toMatchObject({ code: "not_found", outcome: "not_applied", product_warnings: ["Folder holds no sequences"] });
  });
});
