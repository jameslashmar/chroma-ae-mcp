/**
 * panel/tools/fleet.cjs: the pure parts. Argument parsing, finding AfterFX.exe, platform check, the
 * setup command, small helpers. No sockets and no processes; the behaviour of the running fleet is
 * in fleet.test.ts.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const fleet = require(path.resolve(__dirname, "../../panel/tools/fleet.cjs")) as Record<string, any>;
const { parseArgs, instancePortsFor, platformError, findAfterFx, setupCommand, sanitizeLabel, tokensEqual, readTokenFile, dataDir, fleetCallOf, schemaAskOf, FLEET_TOOL, FLEET_SCHEMA_ENTRY, PERSON_PORT } = fleet;

describe("fleet parseArgs", () => {
  it("defaults to 2 instances behind port 7800", () => {
    const r = parseArgs([]);
    expect(r.ok).toBe(true);
    expect(r.opts).toMatchObject({ count: 2, port: 7800, portGiven: false, ae: null, stop: false, help: false });
  });

  it("reads --count, --port and --ae with a space", () => {
    const r = parseArgs(["--count", "3", "--port", "7900", "--ae", "2026"]);
    expect(r.ok).toBe(true);
    expect(r.opts).toMatchObject({ count: 3, port: 7900, portGiven: true, ae: "2026" });
  });

  it("reads --count, --port and --ae with =", () => {
    const r = parseArgs(["--count=4", "--port=7950", "--ae=C:\\Adobe\\Support Files\\AfterFX.exe"]);
    expect(r.ok).toBe(true);
    expect(r.opts).toMatchObject({ count: 4, port: 7950, ae: "C:\\Adobe\\Support Files\\AfterFX.exe" });
  });

  it("accepts the short forms -n and -p", () => {
    const r = parseArgs(["-n", "5", "-p", "8100"]);
    expect(r.ok).toBe(true);
    expect(r.opts).toMatchObject({ count: 5, port: 8100 });
  });

  it("accepts the limits 1 and 8", () => {
    expect(parseArgs(["--count", "1"]).opts.count).toBe(1);
    expect(parseArgs(["--count", "8"]).opts.count).toBe(8);
  });

  it.each(["0", "9", "x", "-1", "2.5", ""])("rejects --count %j", (v) => {
    const r = parseArgs(["--count", v]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/--count must be a whole number from 1 to 8/);
  });

  it("rejects --count with no value", () => {
    const r = parseArgs(["--count"]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/--count/);
  });

  it.each(["80", "1023", "x", "70000", "0", "-5"])("rejects --port %j", (v) => {
    const r = parseArgs(["--port", v]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/--port must be a port number from 1024 to 65535/);
  });

  it("refuses --port 7790 (the person's After Effects)", () => {
    const r = parseArgs(["--port", "7790"]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/7790/);
  });

  it("refuses a layout whose instances land on 7790", () => {
    const r = parseArgs(["--port", "7788", "--count", "3"]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/7790/);
    expect(parseArgs(["--port", "7789", "--count", "1"]).ok).toBe(false);
    // 7788 with 1 instance uses 7788 and 7789 only
    expect(parseArgs(["--port", "7788", "--count", "1"]).ok).toBe(true);
    // a layout above 7790 is fine
    expect(parseArgs(["--port", "7791", "--count", "2"]).ok).toBe(true);
  });

  it("refuses a layout that runs past port 65535", () => {
    const r = parseArgs(["--port", "65535", "--count", "2"]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/65535/);
  });

  it("lets --stop and --help through without checking the layout", () => {
    expect(parseArgs(["--stop"]).opts.stop).toBe(true);
    expect(parseArgs(["--stop", "--port", "7790"]).ok).toBe(true);
    expect(parseArgs(["--help"]).opts.help).toBe(true);
    expect(parseArgs(["-h"]).opts.help).toBe(true);
    expect(parseArgs(["--stop", "--port", "7900"]).opts).toMatchObject({ stop: true, port: 7900, portGiven: true });
  });

  it("errors on an unknown argument and shows the usage", () => {
    const r = parseArgs(["--bogus"]);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Unknown argument "--bogus"/);
    expect(r.error).toMatch(/Usage: node fleet\.cjs/);
  });

  it("needs a value for --ae", () => {
    expect(parseArgs(["--ae"]).ok).toBe(false);
    expect(parseArgs(["--ae="]).ok).toBe(false);
  });

  it("exports the person's port as 7790", () => {
    expect(PERSON_PORT).toBe(7790);
  });
});

describe("fleet instancePortsFor", () => {
  it("is front port + 1 .. N", () => {
    expect(instancePortsFor(7800, 3)).toEqual([7801, 7802, 7803]);
    expect(instancePortsFor(7800, 1)).toEqual([7801]);
    expect(instancePortsFor(7800, 0)).toEqual([]);
  });
});

describe("fleet platformError", () => {
  it("is null on win32", () => {
    expect(platformError("win32")).toBeNull();
  });
  it("explains macOS", () => {
    expect(platformError("darwin")).toMatch(/macOS/);
  });
  it("explains everything else", () => {
    expect(platformError("linux")).toMatch(/Windows only/);
  });
});

describe("fleet setupCommand", () => {
  it("is the claude mcp add command for the front door", () => {
    const token = "a".repeat(64);
    expect(setupCommand(7800, token)).toBe(
      `claude mcp add --scope user --transport http chroma-ae-fleet http://127.0.0.1:7800/mcp --header "Authorization: Bearer ${token}"`,
    );
  });
});

describe("fleet findAfterFx", () => {
  const PF = "C:\\Program Files";
  const exe = (folder: string) => `${PF}\\Adobe\\${folder}\\Support Files\\AfterFX.exe`;
  /** An injected fs: `files` exist; `adobe` is what the Adobe folder lists (null: no Adobe folder). */
  const fakeFs = (files: string[], adobe: string[] | null) => ({
    existsSync: (p: string) => files.includes(p),
    readdirSync: (p: string) => {
      if (adobe === null || p !== `${PF}\\Adobe`) throw new Error("ENOENT");
      return adobe;
    },
  });
  const env = { ProgramFiles: PF };

  it("takes the newest year that has AfterFX.exe, skipping a folder without it", () => {
    const folders = ["Adobe After Effects 2025", "Adobe After Effects 2026", "Adobe After Effects 2027", "Adobe Premiere Pro 2028", "Adobe After Effects (Beta)"];
    const f = fakeFs([exe("Adobe After Effects 2025"), exe("Adobe After Effects 2026")], folders);
    const r = findAfterFx(null, { fs: f, env });
    expect(r).toEqual({ ok: true, path: exe("Adobe After Effects 2026"), label: "2026" });
  });

  it("takes 2027 when it has the exe", () => {
    const folders = ["Adobe After Effects 2026", "Adobe After Effects 2027"];
    const f = fakeFs(folders.map(exe), folders);
    expect(findAfterFx(undefined, { fs: f, env }).label).toBe("2027");
  });

  it("finds a given year", () => {
    const f = fakeFs([exe("Adobe After Effects 2025"), exe("Adobe After Effects 2026")], []);
    const r = findAfterFx("2025", { fs: f, env });
    expect(r).toEqual({ ok: true, path: exe("Adobe After Effects 2025"), label: "2025" });
  });

  it("says when the given year is not installed", () => {
    const f = fakeFs([exe("Adobe After Effects 2026")], ["Adobe After Effects 2026"]);
    const r = findAfterFx("2024", { fs: f, env });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/After Effects 2024 is not installed/);
  });

  it("finds the beta", () => {
    const f = fakeFs([exe("Adobe After Effects (Beta)")], ["Adobe After Effects (Beta)"]);
    const r = findAfterFx("beta", { fs: f, env });
    expect(r.ok).toBe(true);
    expect(r.path).toBe(exe("Adobe After Effects (Beta)"));
    expect(r.label).toBe("Beta");
    expect(findAfterFx("(Beta)", { fs: f, env }).ok).toBe(true);
  });

  it("takes an explicit path that is named AfterFX.exe and exists", () => {
    const p = "D:\\Apps\\AE\\Support Files\\AfterFX.exe";
    const r = findAfterFx(p, { fs: fakeFs([p], null), env });
    expect(r.ok).toBe(true);
    expect(r.path).toBe(p);
  });

  it("refuses an explicit path with another file name, or that does not exist", () => {
    const other = "D:\\Apps\\AE\\Support Files\\Other.exe";
    const r1 = findAfterFx(other, { fs: fakeFs([other], null), env });
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/must name AfterFX\.exe/);
    const r2 = findAfterFx("D:\\Apps\\AE\\Support Files\\AfterFX.exe", { fs: fakeFs([], null), env });
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/No After Effects at/);
  });

  it("says clearly when nothing is installed", () => {
    const noAdobe = findAfterFx(null, { fs: fakeFs([], null), env });
    expect(noAdobe.ok).toBe(false);
    expect(noAdobe.error).toMatch(/No Adobe folder/);
    const empty = findAfterFx(null, { fs: fakeFs([], ["Adobe Premiere Pro 2026"]), env });
    expect(empty.ok).toBe(false);
    expect(empty.error).toMatch(/No After Effects found/);
    const noExe = findAfterFx(null, { fs: fakeFs([], ["Adobe After Effects 2026"]), env });
    expect(noExe.ok).toBe(false);
  });

  it("rejects a value that is neither a year, beta nor a path", () => {
    const r = findAfterFx("latest", { fs: fakeFs([], []), env });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/must be a year/);
  });

  it("treats existsSync throwing as not existing", () => {
    const f = { existsSync: () => { throw new Error("EACCES"); }, readdirSync: () => ["Adobe After Effects 2026"] };
    expect(findAfterFx(null, { fs: f, env }).ok).toBe(false);
  });
});

describe("fleet small helpers", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("sanitizeLabel keeps printable ASCII on one line, 40 characters", () => {
    expect(sanitizeLabel("  hello\n\tworld  ")).toBe("hello world");
    expect(sanitizeLabel("caf\u00e9")).toBe("caf");
    expect(sanitizeLabel("x".repeat(100))).toHaveLength(40);
    expect(sanitizeLabel(42)).toBe("");
    expect(sanitizeLabel(undefined)).toBe("");
  });

  it("tokensEqual compares strings of the same length only", () => {
    const t = "ab".repeat(32);
    expect(tokensEqual(t, t)).toBe(true);
    expect(tokensEqual(t, "ab".repeat(31) + "ac")).toBe(false);
    expect(tokensEqual(t, t.slice(1))).toBe(false);
    expect(tokensEqual("", "")).toBe(false);
    expect(tokensEqual(t, undefined)).toBe(false);
  });

  it("readTokenFile returns a 64-hex token, else an empty string", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-token-"));
    dirs.push(dir);
    const good = "0123456789abcdef".repeat(4);
    const f = path.join(dir, "token");
    fs.writeFileSync(f, good + "\n");
    expect(readTokenFile(f)).toBe(good);
    fs.writeFileSync(f, "not-a-token");
    expect(readTokenFile(f)).toBe("");
    expect(readTokenFile(path.join(dir, "missing"))).toBe("");
  });

  it("dataDir follows the platform", () => {
    expect(dataDir({ LOCALAPPDATA: "C:\\L" }, "win32")).toBe(path.join("C:\\L", "chroma-ae-mcp"));
    expect(dataDir({}, "darwin")).toBe(path.join(os.homedir(), "Library", "Application Support", "chroma-ae-mcp"));
    expect(dataDir({}, "linux")).toBe(path.join(os.homedir(), ".chroma-ae-mcp"));
  });

  it("fleetCallOf spots ae_fleet directly and through ae_invoke_tool", () => {
    const direct = { method: "tools/call", params: { name: "ae_fleet", arguments: { action: "list" } } };
    expect(fleetCallOf(direct)).toEqual({ args: { action: "list" } });
    const via = { method: "tools/call", params: { name: "ae_invoke_tool", arguments: { name: "ae_fleet", arguments: { action: "use", port: 1 } } } };
    expect(fleetCallOf(via)).toEqual({ args: { action: "use", port: 1 } });
    expect(fleetCallOf({ method: "tools/call", params: { name: "ae_status" } })).toBeNull();
    expect(fleetCallOf({ method: "tools/list" })).toBeNull();
    expect(fleetCallOf([direct])).toBeNull();
    expect(fleetCallOf({ method: "tools/call", params: { name: "ae_fleet" } })).toEqual({ args: {} });
  });

  it("schemaAskOf tells ae_fleet only from ae_fleet mixed with others", () => {
    const ask = (a: unknown) => schemaAskOf({ method: "tools/call", params: { name: "ae_get_tool_schema", arguments: a } });
    expect(ask({ name: "ae_fleet" })).toEqual({ only: true });
    expect(ask({ names: ["ae_fleet"] })).toEqual({ only: true });
    expect(ask({ names: ["ae_fleet", "ae_status"] })).toEqual({ only: false, rest: ["ae_status"] });
    expect(ask({ name: "ae_fleet", names: ["ae_status", "ae_fleet"] })).toEqual({ only: false, rest: ["ae_status"] });
    expect(ask({ name: "ae_status" })).toBeNull();
    expect(schemaAskOf({ method: "tools/call", params: { name: "ae_status", arguments: { name: "ae_fleet" } } })).toBeNull();
  });

  it("schemaAskOf also sees ae_get_tool_schema asked through ae_invoke_tool", () => {
    const via = (a: unknown) => schemaAskOf({ method: "tools/call", params: { name: "ae_invoke_tool", arguments: { name: "ae_get_tool_schema", arguments: a } } });
    expect(via({ name: "ae_fleet" })).toEqual({ only: true });
    expect(via({ names: ["ae_fleet"] })).toEqual({ only: true });
    expect(via({ names: ["ae_fleet", "ae_status"] })).toEqual({ only: false, rest: ["ae_status"] });
    expect(via({ name: "ae_status" })).toBeNull();
    expect(schemaAskOf({ method: "tools/call", params: { name: "ae_invoke_tool", arguments: { name: "ae_status", arguments: { name: "ae_fleet" } } } })).toBeNull();
  });

  it("the fleet tool and its schema entry agree", () => {
    expect(FLEET_TOOL.name).toBe("ae_fleet");
    expect(FLEET_SCHEMA_ENTRY.name).toBe("ae_fleet");
    expect(FLEET_SCHEMA_ENTRY.inputSchema).toBe(FLEET_TOOL.inputSchema);
    expect(FLEET_TOOL.inputSchema.properties.action.enum).toEqual(["list", "use", "restart"]);
  });
});
