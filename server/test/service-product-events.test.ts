/**
 * The panel service's CEP adapter (cepAdapter in panel/client/service.js) as the MCP bundle sees it:
 * basePath in listExtensions, dispatchEvent, addEventListener and its remover. Runs the real
 * service.js with a fake CSInterface, a fake window.__adobe_cep__ and a fake MCP bundle that records
 * the options it is given (the harness of service-plan-toggle.test.ts).
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const servicePath = path.join(repoRoot, "panel", "client", "service.js");

function stateDirUnder(home: string): string {
  if (process.platform === "win32") return path.join(home, "chroma-ae-mcp");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "chroma-ae-mcp");
  return path.join(home, ".chroma-ae-mcp");
}

type Cb = (raw: string) => void;
type Handle = { shutdown: () => void };
type Handler = (event: unknown) => void;

const AE2026 = "C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files";

interface FakeCep {
  extensions: unknown;
  opened: Array<[string, string]>;
  dispatched: any[];
  added: Array<{ type: string; fn: Handler }>;
  removed: Array<{ type: string; fn: Handler }>;
  api: Record<string, unknown>;
}

function fakeCep(
  over: { noListen?: boolean; noDispatch?: boolean; idThrows?: boolean; dispatchThrows?: boolean; removeThrows?: boolean; rawExtensions?: unknown } = {}
): FakeCep {
  const cep: FakeCep = {
    extensions:
      over.rawExtensions ??
      JSON.stringify([
        { id: "london.chroma.gulp.panel", name: "Gulp", mainPath: "C:/ext/gulp/panel/index.html", basePath: "C:/ext/gulp", type: "Panel" },
        { id: "london.chroma.other", name: "Other" }
      ]),
    opened: [],
    dispatched: [],
    added: [],
    removed: [],
    api: {}
  };
  cep.api = {
    getExtensions: () => cep.extensions,
    requestOpenExtension: (id: string, params: string) => cep.opened.push([id, params]),
    getExtensionId: () => {
      if (over.idThrows) throw new Error("no id");
      return "london.chroma.aemcp.panel";
    },
    getHostEnvironment: () => JSON.stringify({ appName: "AEFT" })
  };
  if (!over.noDispatch) {
    cep.api.dispatchEvent = (event: unknown) => {
      if (over.dispatchThrows) throw new Error("dispatch refused");
      cep.dispatched.push(event);
    };
  }
  if (!over.noListen) {
    cep.api.addEventListener = (type: string, fn: Handler) => cep.added.push({ type, fn });
    cep.api.removeEventListener = (type: string, fn: Handler) => {
      if (over.removeThrows) throw new Error("remove refused");
      cep.removed.push({ type, fn });
    };
  }
  return cep;
}

describe("service: the CEP adapter handed to the MCP bundle", () => {
  let root = "";
  let extDir = "";
  let started: Handle[] = [];
  let calls: Array<{ script: string; cb: Cb }> = [];
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ["LOCALAPPDATA", "HOME", "USERPROFILE", "CHROMA_AE_MCP_PORT", "CHROMA_AE_MCP_FORCE_START"];
  const g = globalThis as Record<string, any>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-cep-events-"));
    extDir = path.join(root, "ext");
    fs.mkdirSync(path.join(extDir, "client"), { recursive: true });
    fs.mkdirSync(path.join(extDir, "host"), { recursive: true });
    fs.writeFileSync(path.join(extDir, "host", "core.jsx"), "// fake");
    fs.writeFileSync(
      path.join(extDir, "client", "mcp-bundle.cjs"),
      "module.exports = { createPanelMcp: function (opts) { (globalThis.__fakeMcpOpts = globalThis.__fakeMcpOpts || []).push(opts); return { handleHttp: function () {}, stop: function () {}, renderLock: function () { return null; } }; } };"
    );
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env.LOCALAPPDATA = root;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.CHROMA_AE_MCP_FORCE_START;
    g.__fakeMcpOpts = [];
    started = [];
    calls = [];
  });

  afterEach(() => {
    for (const s of started.splice(0)) {
      try {
        s.shutdown();
      } catch {
        /* ignore */
      }
    }
    delete g.window;
    delete g.__fakeMcpOpts;
    delete require.cache[servicePath];
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const stateDir = () => stateDirUnder(root);
  const readLog = () => {
    try {
      return fs.readFileSync(path.join(stateDir(), "service.log"), "utf8");
    } catch {
      return "";
    }
  };
  const until = async (cond: () => boolean, ms = 15000) => {
    for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(cond()).toBe(true);
  };

  /** Starts service.js; resolves with the `opts` the (fake) MCP bundle received. */
  async function startService(
    port: number,
    cep: FakeCep | null,
    hostEnv: Record<string, unknown> = { appName: "AEFT", appVersion: "26.0" }
  ): Promise<any> {
    process.env.CHROMA_AE_MCP_PORT = String(port);
    class FakeCSInterface {
      evalScript(script: string, cb: Cb): void {
        calls.push({ script, cb });
      }
      getSystemPath(which: string): string {
        if (which === "hostApplication") return AE2026;
        return "file:///" + extDir.split(path.sep).join("/");
      }
      getHostEnvironment(): Record<string, unknown> {
        return hostEnv;
      }
    }
    g.window = {
      CSInterface: FakeCSInterface,
      SystemPath: { EXTENSION: "extension", HOST_APPLICATION: "hostApplication" },
      ChromaAeCommon: require(path.join(repoRoot, "panel", "client", "common.js")),
      addEventListener: () => {}
    };
    if (cep) g.window.__adobe_cep__ = cep.api;
    delete require.cache[servicePath];
    const handle = require(servicePath) as Handle;
    started.push(handle);
    await until(() => calls.length >= 1);
    calls[0].cb("chroma-guard:interactive");
    await until(() => calls.length >= 2);
    calls[1].cb("26.0|ok");
    await until(() => readLog().includes("Listening on"));
    // the service loads the bundle once it is listening
    await until(() => g.__fakeMcpOpts.length >= 1);
    return g.__fakeMcpOpts[0];
  }

  it("has no cep adapter without window.__adobe_cep__", async () => {
    const opts = await startService(47961, null);
    expect(opts.cep).toBeUndefined();
  });

  it("listExtensions carries basePath, mainPath and type when present", async () => {
    const opts = await startService(47962, fakeCep());
    expect(opts.cep.listExtensions()).toEqual([
      { id: "london.chroma.gulp.panel", name: "Gulp", mainPath: "C:/ext/gulp/panel/index.html", basePath: "C:/ext/gulp", type: "Panel" },
      { id: "london.chroma.other", name: "Other" }
    ]);
  });

  it("listExtensions accepts an already-parsed array and survives garbage", async () => {
    const cep = fakeCep({ rawExtensions: [{ id: "a", name: "A", basePath: "/x" }] });
    const opts = await startService(47963, cep);
    expect(opts.cep.listExtensions()).toEqual([{ id: "a", name: "A", basePath: "/x" }]);
    cep.extensions = "not json";
    expect(opts.cep.listExtensions()).toEqual([]);
    expect(readLog()).toContain("Failed to get extensions from CEP");
  });

  it("openExtension still calls requestOpenExtension", async () => {
    const cep = fakeCep();
    const opts = await startService(47964, cep);
    expect(opts.cep.openExtension("london.chroma.gulp.panel")).toBe(true);
    expect(cep.opened).toEqual([["london.chroma.gulp.panel", ""]]);
  });

  it("dispatchEvent sends an APPLICATION-scope event from this extension", async () => {
    const cep = fakeCep();
    const opts = await startService(47965, cep);
    expect(opts.cep.dispatchEvent("london.chroma.automation.ping", '{"v":1,"id":"p1"}')).toBe(true);
    expect(cep.dispatched).toEqual([
      {
        type: "london.chroma.automation.ping",
        scope: "APPLICATION",
        appId: "AEFT",
        extensionId: "london.chroma.aemcp.panel",
        data: '{"v":1,"id":"p1"}'
      }
    ]);
  });

  it("dispatchEvent uses the host's appId when it has one, and a default extension id when getExtensionId throws", async () => {
    const cep = fakeCep({ idThrows: true });
    const opts = await startService(47966, cep, { appId: "AEFT", appName: "After Effects", appVersion: "26.0" });
    expect(opts.cep.dispatchEvent("t", "d")).toBe(true);
    expect(cep.dispatched[0]).toMatchObject({ appId: "AEFT", extensionId: "london.chroma.aemcp.service", scope: "APPLICATION" });
  });

  it("dispatchEvent returns false and logs when CEP throws", async () => {
    const opts = await startService(47967, fakeCep({ dispatchThrows: true }));
    expect(opts.cep.dispatchEvent("t", "d")).toBe(false);
    expect(readLog()).toContain("Failed to dispatch CEP event t: dispatch refused");
  });

  it("addEventListener delivers event.data, never throws into CEP, and the remover removes the same function", async () => {
    const cep = fakeCep();
    const opts = await startService(47968, cep);
    const got: unknown[] = [];
    const remove = opts.cep.addEventListener("london.chroma.automation.pong", (d: unknown) => got.push(d));
    expect(cep.added).toHaveLength(1);
    expect(cep.added[0].type).toBe("london.chroma.automation.pong");
    const fn = cep.added[0].fn;
    fn({ data: '{"v":1}' });
    fn({ data: { v: 1 } });
    fn(undefined);
    expect(got).toEqual(['{"v":1}', { v: 1 }, undefined]);

    const bad = opts.cep.addEventListener("london.chroma.automation.ack", () => {
      throw new Error("handler blew up");
    });
    expect(() => cep.added[1].fn({ data: "x" })).not.toThrow();
    expect(readLog()).toContain("handler blew up");

    remove();
    expect(cep.removed).toHaveLength(1);
    expect(cep.removed[0].type).toBe("london.chroma.automation.pong");
    expect(cep.removed[0].fn).toBe(fn);
    bad();
    expect(cep.removed[1].fn).toBe(cep.added[1].fn);
  });

  it("a remover that CEP refuses does not throw", async () => {
    const cep = fakeCep({ removeThrows: true });
    const opts = await startService(47969, cep);
    const remove = opts.cep.addEventListener("t", () => {});
    expect(() => remove()).not.toThrow();
    expect(readLog()).toContain("remove refused");
  });

  it("an __adobe_cep__ without addEventListener gives an adapter without addEventListener (so the server sees an older panel service), and logs it", async () => {
    const cep = fakeCep({ noListen: true });
    const opts = await startService(47970, cep);
    expect(opts.cep).toBeDefined();
    expect("addEventListener" in opts.cep).toBe(false);
    expect(typeof opts.cep.dispatchEvent).toBe("function");
    expect(typeof opts.cep.listExtensions).toBe("function");
    expect(cep.added).toHaveLength(0);
    expect(readLog()).toContain("addEventListener is not available");
  });

  it("an __adobe_cep__ without dispatchEvent gives an adapter without dispatchEvent, and logs it", async () => {
    const cep = fakeCep({ noDispatch: true });
    const opts = await startService(47971, cep);
    expect(opts.cep).toBeDefined();
    expect("dispatchEvent" in opts.cep).toBe(false);
    expect(typeof opts.cep.addEventListener).toBe("function");
    expect(typeof opts.cep.openExtension).toBe("function");
    expect(readLog()).toContain("dispatchEvent is not available");
  });
});
