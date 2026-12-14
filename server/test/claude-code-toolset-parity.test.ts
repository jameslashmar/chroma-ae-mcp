import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listTools } from "../src/mcp-rpc.js";
import { parseToolset } from "../src/toolsets.js";

// A Claude Code chat must get the same tool list through the relay (client "claude-code") as it got over the
// direct http entry. The relay runs here against a fake panel on a port of its own (CHROMA_AE_MCP_PORT), with its
// own temp state folder, so it never reaches a real service.

const RELAY = path.resolve(__dirname, "../../panel/tools/stdio-relay.cjs");
const tmpDirs: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function toolsetSentByRelay(envToolset: string | undefined): Promise<string | undefined> {
  const seen: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      seen.push(req.headers["x-chroma-toolset"] as string | undefined);
      const body = JSON.parse(text);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-ae-parity-"));
  tmpDirs.push(home);
  const dataDir =
    process.platform === "win32"
      ? path.join(home, "chroma-ae-mcp")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "chroma-ae-mcp")
        : path.join(home, ".local", "share", "chroma-ae-mcp");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "token"), "tok\n");
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CHROMA_AE_MCP_TOOLSET;
  for (const k of Object.keys(env)) if (["LOCALAPPDATA", "APPDATA", "HOME", "USERPROFILE", "CHROMA_AE_MCP_PORT"].includes(k.toUpperCase())) delete env[k];
  const child = childProcess.spawn(process.execPath, [RELAY], {
    env: {
      ...env,
      ...(envToolset !== undefined ? { CHROMA_AE_MCP_TOOLSET: envToolset } : {}),
      CHROMA_AE_MCP_DIAGNOSE: "off",
      LOCALAPPDATA: home,
      APPDATA: home,
      HOME: home,
      USERPROFILE: home,
      CHROMA_AE_MCP_PORT: String(port),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2" } } }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) +
      "\n"
  );
  await new Promise((r) => child.on("close", r));
  return seen[seen.length - 1];
}

describe("Claude Code's tool list: direct http entry against the relay", { timeout: 30000 }, () => {
  it("a direct entry sends no toolset header and the panel serves core; the relay as claude-code sends core: the same list", async () => {
    const direct = parseToolset(undefined);
    expect(direct).toEqual({ toolset: "core", invalid: false });
    const viaRelay = await toolsetSentByRelay(undefined);
    expect(viaRelay).toBe("core");
    const names = (t: string) => listTools(parseToolset(t).toolset as "core" | "full").map((x) => x.name);
    expect(names(viaRelay as string)).toEqual(listTools(direct.toolset).map((x) => x.name));
  });

  it("a direct entry with X-Chroma-Toolset: full gets the full list; the same list needs CHROMA_AE_MCP_TOOLSET=full on the relay entry", async () => {
    const viaRelay = await toolsetSentByRelay("full");
    expect(viaRelay).toBe("full");
    expect(listTools(parseToolset(viaRelay).toolset).map((x) => x.name)).toEqual(listTools(parseToolset("full").toolset).map((x) => x.name));
    expect(listTools("full").length).toBeGreaterThan(listTools("core").length);
  });
});
