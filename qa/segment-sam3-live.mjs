#!/usr/bin/env node
// qa/segment-sam3-live.mjs: ae_segment with SAM 3, live, in After Effects. For a machine that has SAM 3: a Hugging Face
// account with access to facebook/sam3 approved by Meta, `hf auth login`, and ae_segment_setup install with models ["sam3"].
//
//   node qa/segment-sam3-live.mjs [--dir <work dir>]
//
// It is `node qa/smoke-mcp.mjs --only segment-sam3` (the smoke test's SAM 3 step, run alone in a project of its own, with
// the same isolation guard): a box prompt through SAM 3 and a text prompt ("ellipse", then "circle", "oval") on the
// moving-ellipse plate, the choice rule when several instances come back, the matte against the ellipse, and per run the
// seconds a frame and the GPU memory peak. Results go to qa/out/smoke-only.json. Exit code 1 when a check failed, and also
// when nothing was checked (SAM 3 not installed or not usable here: the step is skipped): this script exists to exercise
// SAM 3. A phrase that finds nothing on a plate with no nameable object is reported as the model's answer. It needs After Effects running with the
// panel, and never starts or restarts anything itself.
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const passThrough = process.argv.slice(2);
const r = spawnSync(process.execPath, [path.join(here, "smoke-mcp.mjs"), "--only", "segment-sam3", ...passThrough], { stdio: "inherit" });
process.exit(r.status ?? 1);
