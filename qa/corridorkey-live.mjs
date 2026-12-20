#!/usr/bin/env node
// qa/corridorkey-live.mjs: ae_key (CorridorKey 2.0), live, in After Effects, on a green screen plate. For a machine that
// has CorridorKey, installed by a person from the panel (settings menu, AI models, CorridorKey, tick the licence,
// Install). No tool installs it.
//
//   node qa/corridorkey-live.mjs <plate> [--dir <work dir>]
//   CHROMA_CK_PLATE=<plate> node qa/corridorkey-live.mjs
//
// <plate> is a green or blue screen movie, or the first file of an image sequence (EXR, PNG or JPG), which is imported
// into a comp of its own. Without one the smoke test builds a plate (an orange ellipse moving over a green solid).
// It is `node qa/smoke-mcp.mjs --only corridorkey` (the smoke test's CorridorKey step, run alone in a project of its own,
// with the same isolation guard): ae_key start, then status calls with its job_id until the layers are written; it checks
// the '<plate> KEY' layer above the plate (the plate switched off), the sequence in the folder the tool names, the receipt,
// the review sheet and the picture verdict. Results go to qa/out/smoke-only.json. Exit code 1 when a check failed, and also
// when nothing was checked (CorridorKey not installed or not usable here: the step is skipped). It needs After Effects
// running with the panel and the GPU free, and never starts or restarts anything itself.
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const plate = argv.length > 0 && !argv[0].startsWith("--") ? argv.shift() : process.env.CHROMA_CK_PLATE;
const env = { ...process.env, ...(plate ? { CHROMA_CK_PLATE: path.resolve(plate) } : {}) };
const r = spawnSync(process.execPath, [path.join(here, "smoke-mcp.mjs"), "--only", "corridorkey", ...argv], { stdio: "inherit", env });
process.exit(r.status ?? 1);
