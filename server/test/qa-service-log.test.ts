/** qa/service-log.mjs: a QA run reads the service.log of the service it talks to. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without types
import { portFolder, portFromEnv, readBasePort, serviceLogPathFor } from "../../qa/service-log.mjs";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-service-log-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("qa/service-log.mjs", () => {
  it("reads the base port from config.json, else 7790", () => {
    expect(readBasePort(dir)).toBe(7790);
    fs.writeFileSync(path.join(dir, "config.json"), "{ not json");
    expect(readBasePort(dir)).toBe(7790);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port: 7800 }));
    expect(readBasePort(dir)).toBe(7800);
  });

  it("takes the port from CHROMA_AE_MCP_PORT only when it is a port number", () => {
    expect(portFromEnv({})).toBeNull();
    expect(portFromEnv({ CHROMA_AE_MCP_PORT: "" })).toBeNull();
    expect(portFromEnv({ CHROMA_AE_MCP_PORT: "abc" })).toBeNull();
    expect(portFromEnv({ CHROMA_AE_MCP_PORT: " 7791 " })).toBe(7791);
  });

  it("uses the folder rule of the panel: the state folder for the base port, ports/<port> otherwise", () => {
    expect(portFolder(dir, 7790, 7790)).toBe(dir);
    expect(portFolder(dir, 7790, 7791)).toBe(path.join(dir, "ports", "7791"));
  });

  it("reads <state>/service.log with no port, or the base port", () => {
    expect(serviceLogPathFor(dir, {})).toBe(path.join(dir, "service.log"));
    expect(serviceLogPathFor(dir, { CHROMA_AE_MCP_PORT: "7790" })).toBe(path.join(dir, "service.log"));
  });

  it("reads ports/<port>/service.log for another port", () => {
    expect(serviceLogPathFor(dir, { CHROMA_AE_MCP_PORT: "7791" })).toBe(path.join(dir, "ports", "7791", "service.log"));
  });

  it("measures the port against the configured base port", () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port: 7795 }));
    expect(serviceLogPathFor(dir, { CHROMA_AE_MCP_PORT: "7795" })).toBe(path.join(dir, "service.log"));
    expect(serviceLogPathFor(dir, { CHROMA_AE_MCP_PORT: "7790" })).toBe(path.join(dir, "ports", "7790", "service.log"));
  });
});
