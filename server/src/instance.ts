/**
 * server/src/instance.ts
 *
 * Which After Effects this server runs in, when several run at once on one machine (a fleet:
 * panel/tools/fleet.cjs starts hidden After Effects, `AfterFX.exe -m -noui`, each with its own port).
 * The fleet sets two variables in each After Effects' environment, which its CEP service and this
 * server inherit:
 *
 * - CHROMA_AE_MCP_INSTANCE=<id> (the instance's port): files about one running After Effects (its
 *   log, owner.json, quarantine, session state, render job records) go in `instances/<id>/` under the
 *   data folder instead of the data folder itself. User content (token, settings, saved skills...)
 *   stays shared.
 * - CHROMA_AE_MCP_HEADLESS=1: nobody is at this After Effects (no window, no person). Anything that
 *   needs a person or a screen says so, and popups are reported to the agent instead of being left
 *   to a user who is not there.
 *
 * With neither set (a person's own After Effects) every path is exactly what it always was.
 * Keep in step with instanceIdFrom / isHeadlessEnv in panel/client/common.js.
 */

import * as path from "node:path";
import { defaultDataDir } from "./quarantine.js";

export const INSTANCE_ENV = "CHROMA_AE_MCP_INSTANCE";
export const HEADLESS_ENV = "CHROMA_AE_MCP_HEADLESS";
/** The panel service's port (panel/client/common.js resolvePort reads it first). */
export const PORT_ENV = "CHROMA_AE_MCP_PORT";
/** The subfolder of the data folder that holds one folder per instance. */
export const INSTANCES_DIR = "instances";

type Env = Record<string, string | undefined>;

/**
 * The instance id from the environment, or null. The fleet sets it to the instance's port and sets
 * CHROMA_AE_MCP_PORT to the same port, so a value that does not match the port (one left in a person's
 * environment by accident, say) is ignored and their After Effects keeps the shared files.
 */
export function instanceId(env: Env = process.env): string | null {
  const raw = String(env[INSTANCE_ENV] ?? "").trim();
  if (!/^[0-9]{1,5}$/.test(raw)) return null;
  return String(env[PORT_ENV] ?? "").trim() === raw ? raw : null;
}

/** True when the fleet started this After Effects hidden: nobody is at it. Only in a fleet instance. */
export function isHeadless(env: Env = process.env): boolean {
  return String(env[HEADLESS_ENV] ?? "").trim() === "1" && instanceId(env) !== null;
}

/**
 * Where files about this one running After Effects go: `<data>/instances/<id>` in a fleet instance,
 * else the data folder itself (unchanged). `base` defaults to defaultDataDir().
 */
export function runtimeDataDir(base: string = defaultDataDir(), env: Env = process.env): string {
  const id = instanceId(env);
  return id ? path.join(base, INSTANCES_DIR, id) : base;
}

/** What a tool that needs a person or a screen says in a hidden instance. */
export const HEADLESS_NOTE =
  "Nobody is at this After Effects: it is a hidden instance of a Chroma AE fleet (started with -noui, no window, no person watching it). " +
  "Ask the user in the chat instead, and never wait for someone to click in After Effects.";
