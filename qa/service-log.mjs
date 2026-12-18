// qa/service-log.mjs: which service.log a QA run reads. The service on the base port logs to
// <stateDir>/service.log; a service on another port logs to <stateDir>/ports/<port>/service.log
// (the folder rule of portFolder in panel/client/common.js). Plain Node, no dependencies.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const BASE_PORT = 7790;

/** The state folder of the panel service on this machine (same places as resolveStateDir in panel/client/common.js). */
export function defaultStateDir(env = process.env, platform = process.platform) {
  if (platform === "win32") return path.join(env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "chroma-ae-mcp");
  if (platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "chroma-ae-mcp");
  return path.join(os.homedir(), ".chroma-ae-mcp");
}

/** The base port: the "port" in <stateDir>/config.json, else 7790. */
export function readBasePort(stateDir) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"));
    if (cfg && typeof cfg.port === "number" && cfg.port > 0 && cfg.port <= 65535) return Math.floor(cfg.port);
  } catch {
    // no config, or not readable: the default
  }
  return BASE_PORT;
}

/** The port the run talks to: CHROMA_AE_MCP_PORT when it is a port number, else null (the base port). */
export function portFromEnv(env = process.env) {
  const n = Number(String(env.CHROMA_AE_MCP_PORT ?? "").trim());
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

/** The folder of the service on `port`: the state folder for the base port, else ports/<port>. */
export function portFolder(stateDir, basePort, port) {
  return port === basePort ? stateDir : path.join(stateDir, "ports", String(port));
}

/** Path of the service.log of the service a run talks to. */
export function serviceLogPathFor(stateDir, env = process.env) {
  const base = readBasePort(stateDir);
  const port = portFromEnv(env) ?? base;
  return path.join(portFolder(stateDir, base, port), "service.log");
}
