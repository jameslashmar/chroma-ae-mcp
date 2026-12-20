/**
 * The panel's "Ask first" button: GET / POST /admin/plan on the real service.js, with a fake
 * CSInterface and a fake MCP bundle holding the setting (the harness of service-serving-toggle.test.ts).
 */
import * as fs from "node:fs";
import * as http from "node:http";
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
type Reply = { status: number; body: any };

const AE2026 = "C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files";

describe("service: the AI models routes (/admin/segfolder, /admin/corridorkey)", () => {
  let root = "";
  let extDir = "";
  let started: Handle[] = [];
  let calls: Array<{ script: string; cb: Cb }> = [];
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ["LOCALAPPDATA", "HOME", "USERPROFILE", "CHROMA_AE_MCP_PORT", "CHROMA_AE_MCP_FORCE_START"];
  const g = globalThis as Record<string, any>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-aimodels-"));
    extDir = path.join(root, "ext");
    fs.mkdirSync(path.join(extDir, "client"), { recursive: true });
    fs.mkdirSync(path.join(extDir, "host"), { recursive: true });
    fs.writeFileSync(path.join(extDir, "host", "core.jsx"), "// fake");
    fs.writeFileSync(
      path.join(extDir, "client", "mcp-bundle.cjs"),
      process.env.CHROMA_TEST_NO_AI === "1"
        ? "module.exports = { createPanelMcp: function () { return { handleHttp: function () {}, stop: function () {}, renderLock: function () { return null; } }; } };"
        : [
            "module.exports = { createPanelMcp: function () { return {",
            "handleHttp: function () {}, stop: function () {}, renderLock: function () { return null; },",
            "segFolder: {",
            "  status: function () { return Promise.resolve({ ok: true, folder: 'D', can_move: true }); },",
            "  change: function (r) { return Promise.resolve({ ok: true, called: 'change', folder: r.folder }); },",
            "  move: function (r) { return Promise.resolve(r.folder === 'bad' ? { ok: false, error: { kind: 'invalid_request', message: 'not there' } } : r.folder === 'boom' ? Promise.reject(new Error('disk gone')) : { ok: true, called: 'move', folder: r.folder }); },",
            "  useDefault: function () { return Promise.resolve({ ok: true, called: 'default' }); },",
            "  cancel: function () { return Promise.resolve({ ok: true, called: 'cancel' }); } },",
            "ck: {",
            "  status: function () { return Promise.resolve({ ok: true, installed: false }); },",
            "  install: function (r) { return Promise.resolve(r.accept_license === true ? { ok: true, called: 'install' } : { ok: false, error: { kind: 'license_not_accepted', message: 'tick the box' } }); },",
            "  cancel: function () { return Promise.resolve({ ok: true, called: 'cancel' }); },",
            "  remove: function () { return Promise.resolve({ ok: true, called: 'remove' }); } }",
            "}; } };",
          ].join("\n")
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
  const until = async (cond: () => boolean, ms = 4000) => {
    for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(cond()).toBe(true);
  };

  async function startService(port: number): Promise<Handle> {
    process.env.CHROMA_AE_MCP_PORT = String(port);
    class FakeCSInterface {
      evalScript(script: string, cb: Cb): void {
        calls.push({ script, cb });
      }
      getSystemPath(which: string): string {
        if (which === "hostApplication") return AE2026;
        return "file:///" + extDir.split(path.sep).join("/");
      }
      getHostEnvironment(): { appName: string; appVersion: string } {
        return { appName: "AEFT", appVersion: "26.0" };
      }
    }
    g.window = {
      CSInterface: FakeCSInterface,
      SystemPath: { EXTENSION: "extension", HOST_APPLICATION: "hostApplication" },
      ChromaAeCommon: require(path.join(repoRoot, "panel", "client", "common.js")),
      addEventListener: () => {},
    };
    delete require.cache[servicePath];
    const handle = require(servicePath) as Handle;
    started.push(handle);
    await until(() => calls.length >= 1);
    calls[0].cb("chroma-guard:interactive");
    await until(() => calls.length >= 2);
    calls[1].cb("26.0|ok");
    await until(() => readLog().includes("Listening on"));
    return handle;
  }

  function request(port: number, method: string, route: string, body?: unknown): Promise<Reply> {
    const token = fs.readFileSync(path.join(stateDir(), "token"), "utf8").trim();
    const payload = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: route,
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
        }
      );
      req.on("error", reject);
      req.end(payload);
    });
  }


  it("GET / POST /admin/segfolder: change, move, default and cancel reach the panel; a refusal is 409, a throw is 500, a bad body is 400", async () => {
    const port = 47961;
    await startService(port);
    expect((await request(port, "GET", "/admin/segfolder")).body).toMatchObject({ ok: true, folder: "D" });
    expect((await request(port, "POST", "/admin/segfolder", { action: "change", folder: "E" })).body).toEqual({ ok: true, called: "change", folder: "E" });
    expect((await request(port, "POST", "/admin/segfolder", { action: "move", folder: "F" })).body).toEqual({ ok: true, called: "move", folder: "F" });
    expect((await request(port, "POST", "/admin/segfolder", { action: "default" })).body.called).toBe("default");
    expect((await request(port, "POST", "/admin/segfolder", { action: "cancel" })).body.called).toBe("cancel");
    const refused = await request(port, "POST", "/admin/segfolder", { action: "move", folder: "bad" });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("not there");
    const threw = await request(port, "POST", "/admin/segfolder", { action: "move", folder: "boom" });
    expect(threw.status).toBe(500);
    expect(threw.body.error.message).toContain("disk gone");
    expect((await request(port, "POST", "/admin/segfolder", { action: "move" })).status).toBe(400);
    expect((await request(port, "POST", "/admin/segfolder", { action: "folder", folder: "E" })).status).toBe(400);
    expect((await request(port, "POST", "/admin/segfolder", "not json")).status).toBe(400);
  });

  it("GET / POST /admin/corridorkey: install needs accept_license: true, cancel and remove pass, anything else is 400", async () => {
    const port = 47962;
    await startService(port);
    expect((await request(port, "GET", "/admin/corridorkey")).body).toEqual({ ok: true, installed: false });
    const no = await request(port, "POST", "/admin/corridorkey", { action: "install" });
    expect(no.status).toBe(409);
    expect(no.body.error.kind).toBe("license_not_accepted");
    expect((await request(port, "POST", "/admin/corridorkey", { action: "install", accept_license: "yes" })).status).toBe(409);
    expect((await request(port, "POST", "/admin/corridorkey", { action: "install", accept_license: true })).body.called).toBe("install");
    expect((await request(port, "POST", "/admin/corridorkey", { action: "cancel" })).body.called).toBe("cancel");
    expect((await request(port, "POST", "/admin/corridorkey", { action: "remove" })).body.called).toBe("remove");
    expect((await request(port, "POST", "/admin/corridorkey", { action: "download" })).status).toBe(400);
  });

  it("answers 503 on both routes with a bundle that does not have them (an older panel bundle)", async () => {
    process.env.CHROMA_TEST_NO_AI = "1";
    try {
      const port = 47963;
      fs.writeFileSync(path.join(extDir, "client", "mcp-bundle.cjs"), "module.exports = { createPanelMcp: function () { return { handleHttp: function () {}, stop: function () {}, renderLock: function () { return null; } }; } };");
      await startService(port);
      expect((await request(port, "GET", "/admin/segfolder")).status).toBe(503);
      expect((await request(port, "POST", "/admin/corridorkey", { action: "cancel" })).status).toBe(503);
    } finally {
      delete process.env.CHROMA_TEST_NO_AI;
    }
  });
});
