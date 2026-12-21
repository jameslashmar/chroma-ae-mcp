#!/usr/bin/env node
// qa/smoke-mcp.mjs — live smoke test of every chroma-ae-mcp tool, through the
// panel's MCP endpoint (POST /mcp), against the After Effects on this machine.
//
//   node qa/smoke-mcp.mjs [--dir <work dir>] [--only segment | segment-sam3 | corridorkey | pictures]
//
// It follows the harness's isolation rules: it refuses to start unless AE has
// an unsaved empty project, a QA-owned one, or one under /_work/qa open, and
// it builds its own project. The work dir defaults to
// <tmp>/_work/qa/mcp-smoke/<stamp>, so the project it leaves open passes the
// guard on the next run. Writes qa/out/smoke.json and exits 1 on any failure.
// --only <step> runs one step by itself in a project of its own (ONLY_STEPS:
// segment, segment-sam3, corridorkey, pictures), for working on that step: its results go to qa/out/smoke-only.json,
// it exits 1 when that step was skipped as well, and the evidence a pull request
// needs still takes the whole run.
// Plain Node 20, no dependencies.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readPng } from "./bench/png.mjs";
import { writePsd } from "./psd-writer.mjs";
import { acceptedShortTrackProblems, askFirstGateProblems, bowtieOf, boxCorners, callChosenCorners, chainFromRows, coveringLayers, compPositionOf, cornerRefusalProblems, endedEarlyRefusalProblems, fillStill, maxPointDistance, outlineVertexProblems, pathDeviation, pictureCheck, pictureCheckLines, pictureNearTop, pictureProblems, pixelDifference, polygonWithTangents, shiftPoints, standInNote } from "./picture-checks.mjs";
import { createClient, DEFAULT_HOST, DEFAULT_PORT, readToken } from "./client.js";
import { assertSafeInitialProject, resetQaProject } from "./runner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dirArg = process.argv.indexOf("--dir");
const onlyArg = process.argv.indexOf("--only");
/** The one step to run (a key of ONLY_STEPS), or null for the whole test. */
const ONLY = onlyArg > 0 ? String(process.argv[onlyArg + 1] ?? "") : null;
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
const ROOT = path.resolve(
  dirArg > 0 ? process.argv[dirArg + 1] : path.join(os.tmpdir(), "_work", "qa", "mcp-smoke", stamp)
);
const AEP = path.join(ROOT, "Smoke.aep");
const MEDIA = path.join(ROOT, "media");
const RENDER = path.join(ROOT, "render");

// 8x8 solid PNGs for the footage import and replace checks.
const RED_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAJUlEQVR4AYXBAQEAIAyAMCTN++exizY427kzj4UECRIkSJAg4QNAHgI7oUX6cwAAAABJRU5ErkJggg==";
const BLUE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAJklEQVR4AYXBAREAIBCAMCSNcex/dvEbyLb2uY8PCRIkSJAgQcIAZ6YCY4Mbu2IAAAAASUVORK5CYII=";

const token = readToken();
let seq = 0;

function postMcp(body, route = "/mcp") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: DEFAULT_HOST,
        port: Number(process.env.CHROMA_AE_MCP_PORT) || DEFAULT_PORT,
        method: "POST",
        path: route,
        timeout: 600_000,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve(data ? JSON.parse(data) : null));
      }
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** GET a service route with the token (the panel's admin routes). */
function getRoute(route) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: DEFAULT_HOST, port: Number(process.env.CHROMA_AE_MCP_PORT) || DEFAULT_PORT, method: "GET", path: route, timeout: 30_000, headers: { authorization: `Bearer ${token}` } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve(data ? JSON.parse(data) : null));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function call(name, args = {}) {
  const r = await postMcp({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } });
  if (r.error) return { __error: r.error.message };
  const text = r.result.content.find((c) => c.type === "text")?.text ?? "";
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { __text: text };
  }
  if (r.result.isError) parsed.__isError = true;
  return parsed;
}

const CLICKS_WAV = path.join(MEDIA, "clicks.wav");

/** A 48 kHz 16-bit mono WAV of short noise bursts on every beat at `bpm`, starting a quarter beat in. */
function clickWav(bpm, seconds) {
  const sr = 48000;
  const n = Math.round(seconds * sr);
  const data = Buffer.alloc(n * 2);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 31 - 1);
  for (let t = (60 / bpm) / 4; t < seconds; t += 60 / bpm) {
    const start = Math.round(t * sr);
    for (let i = 0; i < 0.03 * sr && start + i < n; i++) {
      data.writeInt16LE(Math.round(rnd() * 0.8 * Math.exp(-i / (0.006 * sr)) * 32767), (start + i) * 2);
    }
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(sr, 24);
  head.writeUInt32LE(sr * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const results = [];
// A 64x32 Cryptomatte EXR (uncompressed scanlines) for the Cryptomatte steps: "box" fills the left of the
// frame, "ball" the right, and columns 30-33 are half of each (two ranks). The picture is red over the box
// and blue over the ball. The ids are MurmurHash3_32 of the names (their exponents are neither 0 nor 255).
const CRYPTO_IDS = { box: 0x0a4a777b, ball: 0x645d3bc4 };
function writeCryptoExr(file) {
  const W = 64;
  const H = 32;
  const cstr = (t) => Buffer.concat([Buffer.from(t, "latin1"), Buffer.alloc(1)]);
  const i32 = (...v) => {
    const b = Buffer.alloc(4 * v.length);
    v.forEach((x, k) => b.writeInt32LE(x, 4 * k));
    return b;
  };
  const f32 = (...v) => {
    const b = Buffer.alloc(4 * v.length);
    v.forEach((x, k) => b.writeFloatLE(x, 4 * k));
    return b;
  };
  const attr = (name, type, value) => Buffer.concat([cstr(name), cstr(type), i32(value.length), value]);
  // Channels in the order EXR keeps them (sorted by name): FLOAT, linear 0, sampling 1x1.
  const names = ["A", "B", "CryptoObject00.A", "CryptoObject00.B", "CryptoObject00.G", "CryptoObject00.R", "G", "R"];
  const chlist = Buffer.concat([...names.map((n) => Buffer.concat([cstr(n), i32(2, 0, 1, 1)])), Buffer.alloc(1)]);
  const hex = (id) => id.toString(16).padStart(8, "0");
  const header = Buffer.concat([
    i32(20000630, 2),
    attr("channels", "chlist", chlist),
    attr("compression", "compression", Buffer.from([0])),
    attr("dataWindow", "box2i", i32(0, 0, W - 1, H - 1)),
    attr("displayWindow", "box2i", i32(0, 0, W - 1, H - 1)),
    attr("lineOrder", "lineOrder", Buffer.from([0])),
    attr("pixelAspectRatio", "float", f32(1)),
    attr("screenWindowCenter", "v2f", f32(0, 0)),
    attr("screenWindowWidth", "float", f32(1)),
    attr("cryptomatte/3ae39a5/name", "string", Buffer.from("CryptoObject")),
    attr("cryptomatte/3ae39a5/hash", "string", Buffer.from("MurmurHash3_32")),
    attr("cryptomatte/3ae39a5/conversion", "string", Buffer.from("uint32_to_float32")),
    attr("cryptomatte/3ae39a5/manifest", "string", Buffer.from(JSON.stringify({ box: hex(CRYPTO_IDS.box), ball: hex(CRYPTO_IDS.ball) }))),
    Buffer.alloc(1),
  ]);
  const idFloat = (id) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(id >>> 0, 0);
    return b.readFloatLE(0);
  };
  const lineBytes = names.length * W * 4;
  const table = Buffer.alloc(8 * H);
  const blocks = [];
  let at = header.length + table.length;
  for (let y = 0; y < H; y++) {
    table.writeBigUInt64LE(BigInt(at), 8 * y);
    const line = Buffer.alloc(8 + lineBytes);
    line.writeInt32LE(y, 0);
    line.writeInt32LE(lineBytes, 4);
    const px = (c, x, v) => line.writeFloatLE(v, 8 + (c * W + x) * 4);
    for (let x = 0; x < W; x++) {
      const ball = x >= 34 ? 1 : x >= 30 ? 0.5 : 0;
      const box = 1 - ball;
      const ballFirst = ball >= 0.5;
      const r0 = Math.max(ball, box);
      const r1 = Math.min(ball, box);
      px(0, x, 1); // A
      px(1, x, ball); // B
      px(2, x, r1); // rank 1 coverage
      px(3, x, r1 > 0 ? idFloat(ballFirst ? CRYPTO_IDS.box : CRYPTO_IDS.ball) : 0); // rank 1 id
      px(4, x, r0); // rank 0 coverage
      px(5, x, idFloat(ballFirst ? CRYPTO_IDS.ball : CRYPTO_IDS.box)); // rank 0 id
      px(6, x, 0); // G
      px(7, x, box); // R
    }
    blocks.push(line);
    at += line.length;
  }
  fs.writeFileSync(file, Buffer.concat([header, table, ...blocks]));
}

function check(tool, ok, note = "") {
  results.push({ tool, ok: Boolean(ok), note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${tool.padEnd(30)} ${note}`);
}
const cpNote = (r) =>
  r.checkpoint
    ? `checkpoint ${r.checkpoint.status}${r.checkpoint.unsaved_changes_not_included ? " (unsaved changes left out)" : ""}`
    : "no checkpoint field";

// ---- helpers for the waves 1-3 steps ----
// A step that cannot run here (no font, no video footage, no matching template) is logged, not failed.
const skipped = [];
function skip(tool, why) {
  skipped.push({ tool, why });
  console.log(`SKIP  ${tool.padEnd(30)} ${why}`);
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- video fixtures (made with ffmpeg when it is on PATH; without it the video steps are skipped) ----
const FFMPEG = (() => {
  try {
    return spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
})();
/**
 * Three short ProRes clips in MEDIA: `alpha` (4444, 60% alpha, three 1 s shots), `opaque` (the same three
 * shots without alpha: AE's Scene Edit Detection misses the cut after a semi-transparent shot, measured on
 * AE 26.2.1, so the cut steps use this one) and `interlaced` (29.97 fps, for fields and pulldown). Null without ffmpeg.
 */
function makeVideoFixtures() {
  if (!FFMPEG) return null;
  const out = { alpha: path.join(MEDIA, "shots_alpha.mov"), opaque: path.join(MEDIA, "shots_opaque.mov"), interlaced: path.join(MEDIA, "clip_2997.mov") };
  const run = (args) => spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "ignore" }).status === 0;
  const three = (alpha) => {
    const fmt = alpha ? ",format=yuva444p10le" : "";
    const a = alpha ? "@0.6" : "";
    return ["-f", "lavfi", "-i", `color=c=red${a}:s=320x180:r=25:d=1${fmt}`, "-f", "lavfi", "-i", `testsrc2=s=320x180:r=25:d=1${fmt}`, "-f", "lavfi", "-i", `color=c=blue${a}:s=320x180:r=25:d=1${fmt}`, "-filter_complex", `[0][1][2]concat=n=3:v=1:a=0${fmt}`];
  };
  const ok =
    run([...three(true), "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", out.alpha]) &&
    run([...three(false), "-c:v", "prores_ks", "-profile:v", "2", "-pix_fmt", "yuv422p10le", out.opaque]) &&
    run(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30000/1001:d=2", "-c:v", "prores_ks", "-profile:v", "2", "-pix_fmt", "yuv422p10le", out.interlaced]);
  return ok ? out : null;
}
/** Item ids of the imported video fixtures, set by the footage interpretation steps. */
let VIDEO = null;
/** A comp's id by its exact name. */
async function compIdByName(name) {
  return ((await call("ae_get_project", { type: "comp", name_contains: name })).items ?? []).find((i) => i.name === name)?.id;
}
const brief = (r) => String(JSON.stringify(r) ?? "none").slice(0, 220);
/** A guarded write that was applied and read back clean. */
const okWrite = (r) => r.applied === true && r.receipt?.matches === true;
/** The tool refused: a schema error, a typed refusal (ok false) or a call that applied nothing. */
const refused = (r) => r.__isError === true || Boolean(r.__error) || r.ok === false || r.applied === false;
/** Why a call failed, for the note column. */
const why = (r) =>
  String(r.message ?? r.__error ?? r.__text ?? ((r.receipt?.mismatches ?? []).slice(0, 2).map((m) => m.message).join("; ") || r.error || ""));
// ---- Ask first (the panel's setting) ----
/** The setting of this computer's panel, read once at the start (GET /admin/plan, read-only) or learnt from the first ask_first_draft refusal. */
const ASK_FIRST = { askFirst: null, original: null };
/** The setting as the panel reports it now, or null when it cannot be read. */
async function readAskFirst() {
  try {
    const plan = await getRoute("/admin/plan");
    return typeof plan?.ask_first === "boolean" ? plan.ask_first : null;
  } catch {
    return null;
  }
}
/** Switches the setting like the panel button; true when the panel then reports the value asked for. */
async function setAskFirst(value) {
  try {
    await postMcp({ ask_first: value }, "/admin/plan");
  } catch {
    // read back below
  }
  return (await readAskFirst()) === value;
}
/**
 * Puts the setting back to the value the run found at its start (nothing when that was never read: a setting that could not be
 * read is never written). Runs at the end of the run, when it stops early, and on Ctrl+C; says so when it could not.
 */
async function restoreAskFirst() {
  if (ASK_FIRST.original === null) return;
  const now = await readAskFirst();
  if (now === ASK_FIRST.original) return;
  const ok = await setAskFirst(ASK_FIRST.original);
  console.log(ok ? `Ask first was ${now === null ? "unreadable" : now ? "on" : "off"}: put back to ${ASK_FIRST.original ? "on" : "off"}, as the run found it` : `WARNING: Ask first could not be put back to ${ASK_FIRST.original ? "on" : "off"}: set it in the panel`);
}
async function learnAskFirst() {
  ASK_FIRST.askFirst = await readAskFirst();
  ASK_FIRST.original = ASK_FIRST.askFirst;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      restoreAskFirst().finally(() => process.exit(130));
    });
  }
  console.log(ASK_FIRST.askFirst === true ? "Ask first is on" : ASK_FIRST.askFirst === false ? "Ask first is off" : "Ask first is unknown (the setting could not be read; it is learnt from the first ask_first_draft refusal)");
}
/**
 * ae_screen_replace with corners the TEST chose. With Ask first on, the call is repeated with a user_instruction that stands
 * in for the user, so no step passes or fails because of the setting; the line says so (standInNote). A step whose point is a
 * refusal asserts the refusal's own code after this gate (cornerRefusalProblems), never ask_first_draft.
 */
/** After a failed effect check: the enabled layers above the insert (they can hide it), read from the comp. Empty text when the effect check did not fail. */
/**
 * When the slip check of a screen replace is not pass: what it was measured against, every sample as time:px, the insert layer's in and out, what the
 * track covers, and the comp's duration, in one compact list (so a failed line explains itself). "" when slip passed or was not part of the answer.
 */
const slipNote = (r) => {
  const slip = r?.picture?.checks?.find((c) => c?.check === "slip");
  if (!slip || slip.verdict === "pass") return "";
  const samples = Array.isArray(slip.samples) ? slip.samples.map((p) => `${p[0]}s:${p[1]}px`).join(" ") : "none given";
  const cov = r?.coverage ?? {};
  const pair = (a) => (Array.isArray(a) ? `${a[0]}-${a[1]}s` : "?");
  return `; slip detail: against ${slip.reference ?? "?"}; samples ${samples}; insert in/out ${pair(cov.insert)}; track covers ${pair(cov.track_covers)}; plate layer ${pair(cov.plate_layer)}; comp duration ${cov.comp_duration ?? "?"}s`;
};
const coverNote = async (compId, r) => {
  const effect = r?.picture?.checks?.find((c) => c?.check === "effect");
  const insertId = r?.insert?.layer?.id;
  if (effect?.verdict !== "fail" || typeof insertId !== "number") return "";
  const q = await call("ae_run_jsx", { mutates: false, label: "qa smoke: layers above the insert", code: `var c = app.project.itemByID(${compId}); var o = []; for (var i = 1; i <= c.numLayers; i++) { var l = c.layer(i); o.push({ id: l.id, name: l.name, index: i, enabled: l.enabled === true, guide: l.guideLayer === true }); } return o;` });
  const above = coveringLayers(q.result, insertId);
  return above.length ? `; the effect check failed and these enabled layers sit above the insert: ${above.join(", ")}` : "; the effect check failed and no enabled layer sits above the insert";
};
const replaceChosen = (args) => callChosenCorners(call, "ae_screen_replace", args, ASK_FIRST, (line) => console.log(line));

/** Thrown to leave a block that was skipped; caught by the block itself. */
class SkipBlock extends Error {}

/** A refusal of an unknown font names it and lists near matches (core.jsx checkTextFont, findFont, captions.jsx). */
const FONT_REFUSAL = /No installed font|not available|candidates|Near matches/i;
/** The code a refusal carries, for comparing a family's refusal with its member's. */
const refusalCode = (x) => String(x.code ?? x.error ?? x.kind ?? (x.__isError || x.__error ? "error" : ""));
/**
 * A tool family answered like its member: both refused with the same code, or both answered and `pick(answer)` is the same.
 * (The caller also checks that the answer is the one it expects, so two matching refusals never pass by accident.)
 */
const sameAnswer = (fam, mem, pick) => {
  if (refused(fam) || refused(mem)) return refused(fam) && refused(mem) && refusalCode(fam) === refusalCode(mem);
  return JSON.stringify(pick(fam)) === JSON.stringify(pick(mem));
};

// ---- helpers for the waves 4-5 steps ----
/**
 * A step that only some After Effects builds can do (a version-gated API, a font, a plug-in). It passes when `ok(r)` holds,
 * is logged as SKIP when the tool or AE refused and the refusal TEXT matches `reason` (the host's own words for a missing version or API;
 * keep each pattern narrow, or a real bug reads as SKIP), and FAILS otherwise.
 */
function reasonText(r) {
  const strings = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string");
  return [...strings(r.message), ...strings(r.__error), ...strings(r.__text), ...strings(r.error), ...strings(r.reason), ...(r.receipt?.mismatches ?? []).flatMap((m) => strings(m?.message)), ...strings(r.warnings)].join(" | ");
}
function gated(tool, r, ok, reason, note = "") {
  if (ok(r)) check(tool, true, note || brief(r).slice(0, 160));
  else if (refused(r) && reason.test(reasonText(r))) skip(tool, `refused on this AE: ${(why(r) || brief(r)).slice(0, 150)}`);
  else check(tool, false, `${note}${note ? "; " : ""}${why(r) || brief(r).slice(0, 160)}`);
}

/** JSON for a note column, safe on undefined. */
const js = (v, n = 160) => String(JSON.stringify(v) ?? "none").slice(0, n);

/** A minimal Adobe Swatch Exchange file with one global RGB colour per entry ([r, g, b] in 0..1), for ae_brief import_swatches. */
function aseFile(colors) {
  const head = Buffer.alloc(12);
  head.write("ASEF", 0, "latin1");
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(0, 6);
  head.writeUInt32BE(colors.length, 8);
  const parts = [head];
  colors.forEach((c, i) => {
    const name = `Colour ${i + 1}`;
    const nameBuf = Buffer.alloc((name.length + 1) * 2);
    for (let k = 0; k < name.length; k++) nameBuf.writeUInt16BE(name.charCodeAt(k), k * 2);
    const body = Buffer.alloc(2 + nameBuf.length + 4 + 12 + 2);
    let o = 0;
    body.writeUInt16BE(name.length + 1, o);
    o += 2;
    nameBuf.copy(body, o);
    o += nameBuf.length;
    body.write("RGB ", o, "latin1");
    o += 4;
    for (const v of c) {
      body.writeFloatBE(v, o);
      o += 4;
    }
    body.writeUInt16BE(0, o);
    const block = Buffer.alloc(6);
    block.writeUInt16BE(0x0001, 0);
    block.writeUInt32BE(body.length, 2);
    parts.push(block, body);
  });
  return Buffer.concat(parts);
}

const FONT_WARNING_RE = /BIB Error|cannot access font/i;

/** AE's font warnings that are open now, answered with OK. Only these: any other popup is left to the step that caused it. */
async function answerFontWarnings() {
  const d = await call("ae_dialogs", {});
  const out = { answered: 0, open: 0, notOurs: 0, texts: [] };
  for (const x of d.dialogs ?? []) {
    const text = `${x.title ?? ""} ${x.text ?? ""}`;
    if (!FONT_WARNING_RE.test(text)) continue;
    out.open++;
    if (out.texts.length < 2) out.texts.push(text.replace(/\s+/g, " ").trim().slice(0, 120));
    // AE raises the same warnings again when Windows fonts change while it is open (Jay, PRISM, 2026-11-28). Those
    // came from no call of ours (caused_by_op null), and ae_dialog_respond rightly refuses them without the user's
    // instruction: they are counted apart and left for the user, not tried and reported as a failed answer.
    if (x.caused_by_op === null) {
      out.notOurs++;
      continue;
    }
    // `reason` is required by ae_dialog_respond: without it every answer was refused (invalid_args), so a PC that shows these warnings kept them open.
    const r = await call("ae_dialog_respond", { handle: x.handle, button: "OK", reason: "smoke test: AE's font warning (Unknown BIB Error) during the ae_fonts scan; OK lets AE carry on" });
    if (!refused(r)) out.answered++;
  }
  return out;
}

/** The note for font warnings AE raised on its own, left for the user (empty when there were none). */
const notOursNote = (n) => (n > 0 ? `; ${n} font warning(s) AE raised on its own (no call of ours: caused_by_op null, as after a Windows font change while AE is open), left for the user to press OK in AE, as ae_dialog_respond refuses them without the user's instruction` : "");

/** ae_fonts with AE's font warnings answered while the scan runs and for a few quiet seconds after it. */
async function fontSearchAnsweringWarnings(args) {
  const started = Date.now();
  let done = false;
  const pending = call("ae_fonts", args).finally(() => {
    done = true;
  });
  let answered = 0;
  const texts = [];
  const sweep = async () => {
    const s = await answerFontWarnings();
    answered += s.answered;
    for (const t of s.texts) if (texts.length < 2 && !texts.includes(t)) texts.push(t);
    return s;
  };
  while (!done && Date.now() - started < 5 * 60_000) {
    await sleep(1500);
    if (!done) await sweep();
  }
  // Warnings can still come after the scan's last call returns: wait for 6 quiet seconds (at most 2 more minutes).
  let quietSince = Date.now();
  const tailUntil = Date.now() + 2 * 60_000;
  while (Date.now() - quietSince < 6000 && Date.now() < tailUntil) {
    await sleep(1500);
    const s = await sweep();
    if (s.open > 0) quietSince = Date.now();
  }
  const last = await answerFontWarnings();
  answered += last.answered;
  // Warnings of our own that stayed open are a failure; AE's own ones are reported apart (notOurs).
  return { result: await pending, answered, leftOpen: last.open - last.answered - last.notOurs, notOurs: last.notOurs, texts, seconds: Math.round((Date.now() - started) / 1000) };
}

// ---- helpers for the ae_segment step ----
/** The IoU a SEG matte must reach with the ellipse it was made from, on every frame checked. */
const SEG_MIN_IOU = 0.9;
/** The longest one ae_segment run may take, from its first call to its written layers, before the smoke cancels it. */
const SEG_MAX_MS = 3 * 60_000;
/** After Effects' own Auto-Save folder beside a project (the pattern of projectsession.ts): not the MCP's doing. */
const AE_AUTO_SAVE_FOLDER = /^Adobe After Effects.*Auto-Save$/i;

/** The names in a folder; none when it is not there. */
function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
const isPng = (name) => /\.png$/i.test(name);
/** An error in a few words with any path taken out: the notes of failed checks go into the evidence report. */
const shortErr = (e) => String(e?.message ?? e).replace(/[A-Za-z]:[\\/][^'"]*|\/[^'" ]*\/[^'"]*/g, "<path>").slice(0, 90);
/** A path as the file system has it (8.3 short names, links and letter case resolved), or as written when nothing is there. */
function realPath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}
const samePath = (a, b) => path.relative(realPath(a), realPath(b)) === "";
/** True when `file` is somewhere inside `dir`. */
function insideDir(dir, file) {
  const rel = path.relative(realPath(dir), realPath(file));
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * A matte against an ellipse: intersection over union. The matte is the alpha of a decoded RGBA PNG at half or more
 * (its 50% edge); the ellipse { cx, cy, rx, ry } is in the pixels of a `compW` x `compH` comp (a pixel's centre is at
 * +0.5), scaled to the PNG when that is another size.
 */
function ellipseIou(png, e, compW, compH) {
  if (png.channels !== 4) throw new Error(`the matte PNG has ${png.channels} channels, so no alpha`);
  const sx = png.width / compW;
  const sy = png.height / compH;
  let inter = 0;
  let union = 0;
  for (let y = 0; y < png.height; y++) {
    const dy = ((y + 0.5) / sy - e.cy) / e.ry;
    for (let x = 0; x < png.width; x++) {
      const dx = ((x + 0.5) / sx - e.cx) / e.rx;
      const inEllipse = dx * dx + dy * dy <= 1;
      const inMatte = png.data[(y * png.width + x) * 4 + 3] >= 128;
      if (inEllipse && inMatte) inter++;
      if (inEllipse || inMatte) union++;
    }
  }
  return union ? inter / union : 0;
}

/**
 * When ae_segment's answer is its typed refusal for a machine without a segmentation runtime (segment_runtime_missing:
 * no Python for the helper, a Python without the helper's packages, or no helper script), what is missing in a few
 * words with no path in them (it is the reason of the SKIP, which goes into the evidence report). Null for any other
 * answer: model_missing (a runtime without the weights) and every other refusal are failures.
 */
function segmentRuntimeGap(r) {
  if (!r || r.ok !== false || r.error !== "segment_runtime_missing") return null;
  const text = [...(Array.isArray(r.missing) ? r.missing : []), String(r.message ?? "")].join(" | ");
  const what = [
    [/no segment\.python setting and no managed Python/, "no segment.python setting and no managed Python"],
    [/segment\.python setting \(.*\) does not exist/, "the segment.python setting names a Python that is not there"],
    [/is not in this install/, "the helper script is not in this install"],
    [/could not be imported|; the helper needs/, "the configured Python lacks a package the helper needs"],
    [/could not be started/, "the configured Python could not be started"],
  ]
    .filter(([re]) => re.test(text))
    .map(([, say]) => say);
  return what.length ? what.join("; ") : "the tool's message says what is missing";
}

/**
 * One ae_segment run: the first call, then calls with its job_id until the layers are written, the run has failed, or
 * SEG_MAX_MS has passed. A run still going then is cancelled, so it does not run on under the steps after this one.
 */
async function segmentRun(args, expect) {
  const started = Date.now();
  const first = await call("ae_segment", args);
  let last = first;
  let polls = 0;
  while (last.ok === true && last.state === "running" && typeof last.job_id === "string" && Date.now() - started < SEG_MAX_MS) {
    polls++;
    last = await call("ae_segment", { job_id: last.job_id, wait_s: 30, expect });
  }
  let cancelled = false;
  if (last.ok === true && last.state === "running" && typeof last.job_id === "string") {
    cancelled = true;
    last = await call("ae_segment", { job_id: last.job_id, cancel: true, expect });
  }
  return { first, last, polls, cancelled, seconds: Math.round((Date.now() - started) / 1000) };
}

/**
 * ExtendScript (a read): the comp's layers, the layers named `label` with their footage, the ids of every project item
 * (one string: a list stops at 500 entries), the render's temporary comps left (planar.jsx's "_chroma_plate_" copies)
 * and the footage items named `label`.
 */
const segStateCode = (compId, label) =>
  [
    `var c = app.project.itemByID(${compId});`,
    `var label = ${JSON.stringify(label)};`,
    'var out = { num_layers: c.numLayers, layers: [], seg: [], item_ids: "", temp_comps: 0, footage_named: 0 };',
    "for (var i = 1; i <= c.numLayers; i++) {",
    "  var l = c.layer(i);",
    "  out.layers.push({ index: l.index, id: l.id, name: l.name });",
    "  if (l.name !== label) continue;",
    "  var row = { index: l.index, id: l.id, enabled: l.enabled === true, start_time: l.startTime, in_point: l.inPoint, out_point: l.outPoint, stretch: l.stretch, source: null };",
    "  var s = l.source;",
    "  if (s && s instanceof FootageItem) {",
    "    var fp = null;",
    "    try { fp = s.file ? s.file.fsName : null; } catch (eF) { fp = null; }",
    "    var ms = s.mainSource;",
    "    row.source = { id: s.id, width: s.width, height: s.height, duration: s.duration, frame_rate: s.frameRate, is_still: ms.isStill === true, has_alpha: ms.hasAlpha === true, straight: ms.alphaMode === AlphaMode.STRAIGHT, file: fp, bin: s.parentFolder ? s.parentFolder.name : null };",
    "  }",
    "  out.seg.push(row);",
    "}",
    "var ids = [];",
    "for (var k = 1; k <= app.project.numItems; k++) {",
    "  var it = app.project.item(k);",
    "  ids.push(it.id);",
    '  if (it instanceof CompItem && String(it.name).indexOf("_chroma_plate_") === 0) out.temp_comps++;',
    "  if (it instanceof FootageItem && it.name === label) out.footage_named++;",
    "}",
    'out.item_ids = ids.join(",");',
    "return out;",
  ].join("\n");

/**
 * ae_segment, live: a SAM 2.1 matte of an ellipse moving over a noise plate, in a comp of its own (640 x 360, 1 s at
 * 24 fps), from a box round it at mid-time. It needs a segmentation runtime (the segment settings group in the server's
 * settings.json, or the managed venv); without one the tool's typed refusal is logged as SKIP "no segmentation
 * runtime", never as a pass. The first run covers frames 7 to 19 and is picked up by its job_id; the second
 * (replace_existing) covers the whole work area. Checked: the '<name> SEG <obj>' layer (on top, video off, exactly on
 * the run's first frame, its length), its footage (a numbered PNG sequence under Chroma/MCP, nothing new beside the
 * .aep), the matte against the ellipse on five frames (IoU of the PNG files' alpha), the receipts, and that the second
 * run gives the first's layer its new sequence in place (the same layer), removes the first's footage item, keeps the
 * first's folder on disk (undo and saved versions may read it) and deletes nothing else.
 */
async function segmentStep(expect) {
  const CW = 640;
  const CH = 360;
  const FPS = 24;
  const SECONDS = 1;
  const N = FPS * SECONDS;
  const RX = 80;
  const RY = 55;
  // About 8.5 px a frame: the ellipse of the frame before or after overlaps the right one by an IoU of about 0.87, under
  // SEG_MIN_IOU, so a matte sequence that is a frame out fails.
  const FROM = [210, 150];
  const TO = [410, 195];
  const RUN = "Shape";
  const OBJ = "ellipse";
  const LABEL = `${RUN} SEG ${OBJ}`;
  // The first run starts on frame 7. At 24 fps that is 0.291666... s, which four decimals (0.2917) put 33 millionths of
  // a second after the frame: a layer starting there is not on yet at frame 7 and shows every matte a frame late. So
  // this run tells a start time that sits on the frame from one that was rounded. The second run starts at 0.
  const F0 = 7;
  const F1 = 19;
  const n1 = F1 - F0 + 1;
  // The prompt's frame in both runs: mid-time.
  const MID = N / 2;
  const step = (what) => `ae_segment (${what})`;
  const f4 = (v) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(4) : "none");

  const scene = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: segment scene",
    expect,
    code: [
      `var c = app.project.items.addComp("W8 Seg", ${CW}, ${CH}, 1, ${SECONDS}, ${FPS});`,
      `var bg = c.layers.addSolid([0.5, 0.5, 0.5], "Seg Plate", ${CW}, ${CH}, 1);`,
      // Without Fractal Noise the plate stays plain grey, which SAM tells from the ellipse as well.
      'try { bg.property("ADBE Effect Parade").addProperty("ADBE Fractal Noise"); } catch (e0) {}',
      'var s = c.layers.addShape(); s.name = "Seg Ellipse";',
      'var g = s.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group").property("ADBE Vectors Group");',
      `g.addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([${2 * RX}, ${2 * RY}]);`,
      'g.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue([0.95, 0.3, 0.1, 1]);',
      // A straight, linear move across the plate, the whole of it inside the frame.
      'var p = s.property("ADBE Transform Group").property("ADBE Position");',
      `p.setValueAtTime(0, [${FROM.join(", ")}]); p.setValueAtTime(${SECONDS}, [${TO.join(", ")}]);`,
      "p.setInterpolationTypeAtKey(1, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "p.setInterpolationTypeAtKey(2, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "return { comp_id: c.id };",
    ].join("\n"),
  });
  const SG = scene.result?.comp_id;
  if (typeof SG !== "number") {
    check(step("the scene for it: an ellipse moving over a noise plate"), false, `could not be built: ${why(scene) || brief(scene)}`);
    return;
  }

  // Where the ellipse is on each frame, as After Effects has it (a read of its own); its keyed line if that read fails.
  const truth = await call("ae_run_jsx", {
    mutates: false,
    label: "qa smoke: segment truth",
    code: [
      `var p = app.project.itemByID(${SG}).layer("Seg Ellipse").property("ADBE Transform Group").property("ADBE Position");`,
      "var pos = [];",
      `for (var f = 0; f < ${N}; f++) { var v = p.valueAtTime(f / ${FPS}, false); pos.push([v[0], v[1]]); }`,
      "return pos;",
    ].join("\n"),
  });
  const aePos = Array.isArray(truth.result) && truth.result.length === N ? truth.result : null;
  const keyed = (f) => [FROM[0] + ((TO[0] - FROM[0]) * f) / N, FROM[1] + ((TO[1] - FROM[1]) * f) / N];
  const ellipseAt = (f) => {
    const [cx, cy] = aePos?.[f] ?? keyed(f);
    return { cx, cy, rx: RX, ry: RY };
  };
  const truthNote = aePos ? "the ellipse where After Effects has it" : "the ellipse on its keyed line (After Effects' positions could not be read)";

  const state = async (label) => (await call("ae_run_jsx", { mutates: false, label, code: segStateCode(SG, LABEL) })).result ?? null;
  const itemIds = (st) => String(st?.item_ids ?? "").split(",").filter(Boolean).map(Number);
  const mcp = path.join(ROOT, "Chroma", "MCP");
  const plates = path.join(mcp, `${path.basename(AEP, path.extname(AEP))} plates`);
  // What is on disk before the tool is called: only what is new afterwards is this step's.
  const besideBefore = new Set(listDir(ROOT));
  const chromaBefore = new Set(listDir(path.join(ROOT, "Chroma")));
  const runFolders = () => listDir(plates).filter((x) => new RegExp(`^${RUN} seg( \\d+)?$`, "i").test(x));
  const runFoldersBefore = runFolders();

  const at = ellipseAt(MID);
  const r2 = (v) => Math.round(v * 100) / 100;
  const prompt = { name: OBJ, time: MID / FPS, box: { left: r2(at.cx - RX - 4), top: r2(at.cy - RY - 4), right: r2(at.cx + RX + 4), bottom: r2(at.cy + RY + 4) } };
  const common = { comp_id: SG, prompts: [prompt], name: RUN, max_seconds: 120, expect };

  // ---- the first run: frames 7 to 19, wait_s 0, so the first answer is "running" and the run is picked up by its job_id ----
  const one = await segmentRun({ ...common, start: F0 / FPS, end: F1 / FPS, wait_s: 0 }, expect);

  // No runtime on this machine: the tool's own refusal, naming the setting to fill and leaving nothing behind, is a SKIP.
  const gap = segmentRuntimeGap(one.first);
  if (gap) {
    const st = await state("qa smoke: segment read (no runtime)");
    const left = [];
    if (!st) left.push("the comp could not be read back");
    else {
      if (st.num_layers !== 2 || st.footage_named !== 0) left.push(`${st.num_layers} layers in the comp (2 before), ${st.footage_named} footage item(s) named '${LABEL}'`);
      if (st.temp_comps !== 0) left.push(`${st.temp_comps} temporary plate comp(s)`);
    }
    const newFolders = runFolders().filter((x) => !runFoldersBefore.includes(x));
    if (newFolders.length) left.push(`sequence folder(s) ${newFolders.join(", ")}`);
    const told = /segment\.python/.test(String(one.first.message ?? ""));
    if (told && left.length === 0) {
      skip(step("a SAM 2.1 matte of a moving ellipse: SEG layer, sequence, IoU, replace_existing"), `no segmentation runtime: ${gap} (segment_runtime_missing; the refusal names the segment.python setting and left nothing behind)`);
    } else {
      check(step("no segmentation runtime: the refusal names the setting to fill and leaves nothing behind"), false, `${gap}; names segment.python: ${told}; left behind: ${left.join(", ") || "nothing"}`);
    }
    return;
  }

  const done = one.last;
  const obj = done.objects?.[0];
  const written = done.ok === true && done.state === "written";
  check(
    step("a moving ellipse over noise: rendered, segmented in the background, picked up by its job_id, written"),
    written &&
      one.first.ok === true &&
      one.first.state === "running" &&
      typeof one.first.job_id === "string" &&
      one.polls >= 1 &&
      done.frames === n1 &&
      done.objects?.length === 1 &&
      obj?.layer === LABEL &&
      obj?.frames_present === n1 &&
      Math.round(obj?.first_time * FPS) === F0 &&
      Math.round(obj?.last_time * FPS) === F1,
    written
      ? `${done.frames} frames ${js(done.range, 30)}, the ellipse on ${obj?.frames_present} (${f4(obj?.first_time)} to ${f4(obj?.last_time)} s); ${done.model} on ${done.device}; first answer ${one.first.state ?? one.first.error}, then ${one.polls} call(s) with its job_id, ${one.seconds} s in all; render ${js(one.first.render, 80)}; flags ${js(obj?.flag_counts, 60)}`
      : `${[done.state, done.error].filter(Boolean).join(" ") || "no answer"}${one.cancelled ? ` (still running after ${one.seconds} s: cancelled)` : ""}; first answer ${one.first.state ?? one.first.error ?? "none"}, then ${one.polls} call(s) with its job_id; ${why(done)}`
  );
  // Without layers there is nothing more to look at.
  if (!written) return;

  const s1 = await state("qa smoke: segment read (after the first run)");
  const L1 = s1?.seg?.length === 1 ? s1.seg[0] : null;
  const src1 = L1?.source ?? null;
  check(
    step("the SEG layer: on top, video off, the run's length; its footage a sequence at the comp's rate and size, straight alpha"),
    L1 !== null &&
      L1.index === 1 &&
      L1.enabled === false &&
      L1.stretch === 100 &&
      Math.round((L1.out_point - L1.in_point) * FPS) === n1 &&
      s1.num_layers === 3 &&
      s1.footage_named === 1 &&
      src1 !== null &&
      src1.is_still === false &&
      Math.abs(src1.frame_rate - FPS) < 1e-6 &&
      Math.round(src1.duration * FPS) === n1 &&
      src1.width === CW &&
      src1.height === CH &&
      src1.has_alpha === true &&
      src1.straight === true,
    L1
      ? `#${L1.index} of ${s1.num_layers}, video ${L1.enabled ? "on" : "off"}, ${f4(L1.in_point)} to ${f4(L1.out_point)} s, stretch ${L1.stretch}; footage ${js(src1 && { frames: Math.round(src1.duration * FPS), fps: src1.frame_rate, size: [src1.width, src1.height], still: src1.is_still, alpha: src1.has_alpha, straight: src1.straight }, 140)}`
      : `${s1 ? s1.seg.length : "no read of the comp, so ?"} layer(s) named '${LABEL}'`
  );
  // To a millionth of a second: a start rounded to four decimals is within any looser limit.
  const offUs = L1 ? Math.round((L1.start_time - F0 / FPS) * 1e6) : null;
  check(
    step("the SEG layer starts exactly on the run's first frame (frame 7 at 24 fps)"),
    L1 !== null && Math.abs(L1.start_time - F0 / FPS) < 1e-6,
    L1
      ? `starts at ${L1.start_time} s; frame ${F0} is at ${(F0 / FPS).toFixed(6)} s: ${offUs === 0 ? "on it" : `${Math.abs(offUs)} microseconds ${offUs > 0 ? "late (the layer is not on yet at that frame, and shows each matte a frame late)" : "early"}`}`
      : "no SEG layer to read"
  );

  const seq1 = String(done.sequence_folder ?? "");
  const dir1 = String(obj?.folder ?? "");
  const pngs1 = listDir(dir1).filter(isPng).sort();
  const numbered = (names, n) => names.length === n && names.every((f, i) => f.endsWith(`_${String(i).padStart(5, "0")}.png`));
  const newBeside = listDir(ROOT).filter((x) => !besideBefore.has(x) && x !== "Chroma" && !AE_AUTO_SAVE_FOLDER.test(x));
  const newInChroma = listDir(path.join(ROOT, "Chroma")).filter((x) => !chromaBefore.has(x) && x !== "MCP");
  check(
    step("its footage: a numbered PNG sequence under Chroma/MCP beside the project, in the project folder 'Chroma MCP'; nothing new beside the .aep"),
    // Which frame's file a sequence's FootageItem.file names is not measured yet (LIVE-CHECKLIST F): one of this folder's.
    typeof src1?.file === "string" &&
      isPng(src1.file) &&
      insideDir(dir1, src1.file) &&
      insideDir(seq1, dir1) &&
      insideDir(plates, seq1) &&
      numbered(pngs1, n1) &&
      src1.bin === "Chroma MCP" &&
      newBeside.length === 0 &&
      newInChroma.length === 0,
    `${pngs1.length} PNG(s) in Chroma/MCP/${path.relative(mcp, dir1).split(path.sep).join("/")}, ${pngs1[0] ?? "none"} first; the footage reads ${src1?.file ? path.basename(src1.file) : "no file"}, in '${src1?.bin}'; new beside the .aep: ${[...newBeside, ...newInChroma.map((x) => `Chroma/${x}`)].join(", ") || "nothing"}`
  );

  /** IoU of a run's matte files with the ellipse, on five frames spread over the run (its first and last among them). */
  const measure = (dir, f0, n) => {
    const files = listDir(dir).filter(isPng).sort();
    const rows = [...new Set([0, 0.25, 0.5, 0.75, 1].map((u) => Math.round(u * (n - 1))))].map((i) => {
      try {
        return { frame: f0 + i, iou: ellipseIou(readPng(path.join(dir, files[i])), ellipseAt(f0 + i), CW, CH) };
      } catch (e) {
        return { frame: f0 + i, iou: null, err: shortErr(e) };
      }
    });
    return {
      ok: rows.length === 5 && rows.every((r) => typeof r.iou === "number" && r.iou >= SEG_MIN_IOU),
      note: `frame ${rows.map((r) => `${r.frame} ${r.iou === null ? `unread (${r.err})` : r.iou.toFixed(3)}`).join(", ")}; against ${truthNote}`,
    };
  };
  const m1 = measure(dir1, F0, n1);
  check(step(`the matte is the ellipse: IoU of ${SEG_MIN_IOU} or more on 5 frames (the PNG files' alpha, at 50%)`), m1.ok, m1.note);

  check(
    step("the receipts: the render's temporary comp removed, the layer write read back clean, the review sheet and stats written"),
    one.first.receipt?.matches === true &&
      one.first.temp_comp?.copy_removed === true &&
      s1?.temp_comps === 0 &&
      done.write?.applied === true &&
      done.write?.receipt?.matches === true &&
      fs.existsSync(String(done.review_path)) &&
      fs.existsSync(String(done.stats_path)),
    `render: receipt ${one.first.receipt?.matches}, copy removed ${one.first.temp_comp?.copy_removed}, ${s1?.temp_comps ?? "?"} left; write: applied ${done.write?.applied}, receipt ${done.write?.receipt?.matches}${(done.write?.receipt?.mismatches ?? []).length ? ` (${done.write.receipt.mismatches.slice(0, 2).map((x) => x.message).join("; ")})` : ""}; ${cpNote(one.first)}; review sheet ${fs.existsSync(String(done.review_path)) ? "written" : "missing"}, stats ${fs.existsSync(String(done.stats_path)) ? "written" : "missing"}`
  );

  // ---- the second run: the whole work area, replace_existing ----
  // A folder named like a run's but without the tool's marker file is not the tool's to delete: it must still be there afterwards.
  const decoy = path.join(plates, `${RUN} seg 9`);
  try {
    fs.mkdirSync(decoy, { recursive: true });
    fs.writeFileSync(path.join(decoy, "keep.txt"), "not ae_segment's: the smoke test put this here");
  } catch {
    // the check below says so
  }
  const before2 = await state("qa smoke: segment read (before the second run)");
  const platesBefore = listDir(plates);
  const two = await segmentRun({ ...common, replace_existing: true }, expect);
  const d2 = two.last;
  const s2 = await state("qa smoke: segment read (after the second run)");
  const L2 = s2?.seg?.length === 1 ? s2.seg[0] : null;
  const others = (before2?.layers ?? []).filter((l) => l.name !== LABEL);
  const othersKept = others.length === 2 && others.every((l) => (s2?.layers ?? []).some((x) => x.id === l.id && x.name === l.name));
  const lostItems = itemIds(before2).filter((id) => id !== src1?.id && !itemIds(s2).includes(id));
  check(
    step("replace_existing: the earlier SEG layer gets the new sequence in place, its old footage goes, none stale, nothing else removed"),
    d2.ok === true &&
      d2.state === "written" &&
      d2.frames === N &&
      two.first.receipt?.matches === true &&
      d2.write?.replaced === true &&
      d2.write?.receipt?.matches === true &&
      js(d2.write?.removed_layers) === js([]) &&
      d2.write?.layers?.[0]?.reused === true &&
      d2.write?.removed_items?.length === 1 &&
      L1 !== null &&
      src1 !== null &&
      L2 !== null &&
      L2.id === L1.id &&
      L2.index === 1 &&
      L2.enabled === false &&
      Math.abs(L2.start_time) < 1e-6 &&
      Math.round((L2.out_point - L2.in_point) * FPS) === N &&
      typeof L2.source?.id === "number" &&
      L2.source.id !== src1.id &&
      !itemIds(s2).includes(src1.id) &&
      s2.footage_named === 1 &&
      s2.num_layers === 3 &&
      s2.temp_comps === 0 &&
      before2 !== null &&
      othersKept &&
      lostItems.length === 0,
    `${d2.state ?? d2.error ?? "no answer"}${two.cancelled ? ` (still running after ${two.seconds} s: cancelled)` : ""}, ${d2.frames} frames, ${two.seconds} s; render receipt ${two.first.receipt?.matches}; replaced ${d2.write?.replaced}, layer reused ${d2.write?.layers?.[0]?.reused}, removed ${js(d2.write?.removed_layers, 60)} and ${d2.write?.removed_items?.length ?? "?"} item(s), write receipt ${d2.write?.receipt?.matches}; now ${s2?.seg?.length ?? "?"} layer(s) and ${s2?.footage_named ?? "?"} footage item(s) named '${LABEL}', ${s2?.num_layers ?? "?"} layers${L2 ? `, layer ${L1?.id} -> ${L2.id} from ${f4(L2.start_time)} s` : ""}; the first footage ${s2 && src1 && !itemIds(s2).includes(src1.id) ? "removed" : "still there"}; other layers kept: ${othersKept}; other items lost: ${lostItems.length}; ${why(d2)}`
  );

  const seq2 = String(d2.sequence_folder ?? "");
  const dir2 = String(d2.objects?.[0]?.folder ?? "");
  const pngs2 = listDir(dir2).filter(isPng).sort();
  // Nothing in the plates folder goes: earlier run folders stay (undo, the checkpoint and saved versions of the
  // project may read them), and the result's notes name them for the user to delete by hand.
  const platesLost = platesBefore.filter((x) => !listDir(plates).includes(x));
  const decoyKept = fs.existsSync(path.join(decoy, "keep.txt"));
  const keptNote = (d2.notes ?? []).some((x) => /earlier sequence folders are kept/.test(String(x)) && String(x).includes(path.basename(seq1)));
  check(
    step("replace_existing on disk: a fresh sequence folder, the earlier one kept and named in the notes, nothing deleted"),
    d2.ok === true &&
      seq2 !== "" &&
      insideDir(plates, seq2) &&
      !samePath(seq2, seq1) &&
      insideDir(seq2, dir2) &&
      numbered(pngs2, N) &&
      fs.existsSync(seq1) &&
      keptNote &&
      decoyKept &&
      platesLost.length === 0,
    `new ${path.basename(seq2) || "none"} with ${pngs2.length} PNG(s); earlier ${path.basename(seq1)} ${fs.existsSync(seq1) ? "kept" : "DELETED"}, named in the notes: ${keptNote}; a look-alike folder without the tool's marker ${decoyKept ? "kept" : "DELETED"}; anything else deleted: ${platesLost.join(", ") || "nothing"}`
  );

  if (d2.ok === true && d2.state === "written") {
    const m2 = measure(dir2, 0, N);
    check(step(`the new matte over the whole work area: IoU of ${SEG_MIN_IOU} or more on 5 frames`), m2.ok, m2.note);
  }
  try {
    fs.rmSync(decoy, { recursive: true, force: true });
  } catch {
    // the smoke's own folder; leaving it does no harm
  }
}

/** The most a mask may sit from the comp-pixel input (the tool's own limit, server/src/tools/ext/comp-space.ts MAX_DEV_PX). */
const MAX_DEV_LIMIT_PX = 1.5;

/**
 * The picture checks of the tools that put a `picture` block on their answer (ae_screen_replace, ae_cleanplate_setup,
 * ae_photoshop_fill, ae_mask and ae_path_write in comp pixels, ae_matte_check's edge check; ae_inpaint_plate's is read in
 * its own steps). NONE of this has run in a live After Effects yet: it was written from the tools' schemas and tests, so a
 * FAIL here is first a lead (the tool, or this step) to look at, and the notes say what was measured.
 *
 * It builds its own scenes (comps named "PC ..."): a textured 640 x 360 plate with a dark 160 x 90 "screen" panel that
 * pans 24 px right and 12 px down over 3 s inside a 480 x 270 shot (the panel's corners at time 0 are the known rectangle),
 * a second copy of that plate with a flat grey solid over everything from 1.0 to 1.9 s (the track that stops at a cut), a
 * third one where only the screen and a margin are covered, wiped in from the left (the track that loses its surface), and masks on a
 * layer that is scaled, rotated and parented to a moved null. Every item it made is removed again at the end, so the
 * project is as it was (the last step says so); the files the tools wrote under Chroma/MCP stay, as after any other step.
 * Also runs alone: --only pictures.
 */
async function pictureChecksStep(expect) {
  const step = (what) => `picture checks: ${what}`;
  const items = async () => {
    const q = await call("ae_run_jsx", { mutates: false, label: "qa smoke: picture checks item ids", code: 'var ids = []; for (var k = 1; k <= app.project.numItems; k++) ids.push(app.project.item(k).id); return ids.join(",");' });
    return typeof q.result === "string" ? q.result.split(",").filter(Boolean).map(Number) : null;
  };
  const layerCount = async (compId) => {
    const q = await call("ae_run_jsx", { mutates: false, label: "qa smoke: picture checks layer count", code: `return app.project.itemByID(${compId}).numLayers;` });
    return typeof q.result === "number" ? q.result : null;
  };
  const layerThere = async (compId, layerId) => {
    const q = await call("ae_run_jsx", { mutates: false, label: "qa smoke: picture checks layer exists", code: `var c = app.project.itemByID(${compId}); for (var i = 1; i <= c.numLayers; i++) { if (c.layer(i).id === ${layerId}) return true; } return false;` });
    return q.result === true;
  };
  /** Where each direction of a track stopped, and why. */
  const stopsOf = (t) => ["forward", "backward"].map((d) => t.directions?.[d]?.stop).filter(Boolean);
  const stopText = (stops) => stops.map((x) => `${x.reason} at ${x.time}`).join(", ") || "none";
  const maskCount = async (compId, layerName) => {
    const q = await call("ae_run_jsx", { mutates: false, label: "qa smoke: picture checks mask count", code: `return app.project.itemByID(${compId}).layer(${JSON.stringify(layerName)}).property("ADBE Mask Parade").numProperties;` });
    return typeof q.result === "number" ? q.result : null;
  };
  /** One track of a screen: auto points on its rectangle, continued until it is complete (a few times at most). */
  const trackScreen = async (compId, rect, end) => {
    let t = await call("ae_track_multi", { comp_id: compId, auto_points: { region: { rect }, count: 5 }, ref_time: 0, start: 0, end, model: "similarity", preview: false });
    for (let i = 0; i < 6 && t.ok === true && t.complete === false && typeof t.continue_track_id === "string"; i++) {
      t = await call("ae_track_multi", { comp_id: compId, continue_track_id: t.continue_track_id, preview: false });
    }
    return t;
  };
  const verdictLine = (x) => `${pictureCheckLines(x.picture, 160)}${x.code ? `, code ${x.code}` : ""}${x.outcome ? `, outcome ${x.outcome}` : ""}${slipNote(x)}`;
  // A write goes directly above its plate, so an insert written earlier on the same screen sits above it and hides it (and the effect check is right to say so): switch the earlier ones off while the next is written.
  const setLayersEnabled = async (compId, names, on) =>
    call("ae_run_jsx", { mutates: true, label: `qa smoke: switch ${on ? "on" : "off"} the earlier inserts`, expect, code: `var c = app.project.itemByID(${compId}); var want = ${JSON.stringify(names)}; var n = 0; for (var i = 1; i <= c.numLayers; i++) { var l = c.layer(i); for (var k = 0; k < want.length; k++) { if (l.name === want[k]) { l.enabled = ${on ? "true" : "false"}; n++; } } } return n;` });
  /**
   * One frame (time 0) of a comp rendered by After Effects itself through the render queue tools, Best Settings (Guide Layers:
   * All Off) unless `renderSettings` says otherwise, into a PNG of its own. The queue item is removed again. Returns
   * { file, guide } when the frame is on disk, newer than the request and not empty; { refused } when the render tool started
   * nothing; { error } otherwise.
   */
  const renderFrame = async (compId, tag, renderSettings) => {
    const stamp = `pc_${tag}_${Date.now()}`;
    fs.mkdirSync(RENDER, { recursive: true });
    const add = await call("ae_render_queue_add", { comp_id: compId, output_path: path.join(RENDER, `${stamp}.mov`), expect });
    if (add.applied !== true || typeof add.index !== "number") return { error: `ae_render_queue_add: ${why(add) || brief(add)}` };
    const index = add.index;
    try {
      const t = await call("ae_run_jsx", { mutates: false, label: "qa smoke: output module templates", code: `var t = app.project.renderQueue.item(${index}).outputModule(1).templates; var out = []; for (var i = 0; i < t.length; i++) out.push(t[i]); return out;` });
      const template = (t.result ?? []).find((n) => /png/i.test(n));
      if (!template) return { error: "no PNG sequence output module template" };
      const edit = await call("ae_render_queue_edit", { item_index: index, comp_id: compId, render_settings_template: "Best Settings", time_span: { start: 0, duration: 0.04 }, output_modules: [{ index: 1, template, file: path.join(RENDER, `${stamp}_[#####].png`) }], ...(renderSettings ? { render_settings: renderSettings } : {}), queued: true, expect });
      if (!okWrite(edit)) return { error: `ae_render_queue_edit: ${why(edit) || brief(edit)}` };
      const seen = await call("ae_render_queue_inspect", { item_index: index, settings: true });
      const guide = String(seen.items?.[0]?.render_settings?.["Guide Layers"] ?? "");
      const asked = Date.now();
      let st = await call("ae_render_queue_render", { item_indexes: [index], expect });
      if (st.started !== true) return { refused: st, guide };
      const jobId = st.job_id;
      for (let i = 0; i < 150; i++) {
        st = await call("ae_render_queue_render_status", { job_id: jobId });
        if (st.state && st.state !== "running") break;
        await sleep(2000);
      }
      if (st.state !== "finished" || st.render_ok !== true) return { error: `the render ended ${st.state}: ${st.summary ?? st.error ?? why(st)}` };
      const file = path.join(RENDER, `${stamp}_00000.png`);
      const info = fs.existsSync(file) ? fs.statSync(file) : null;
      // The file system's clock and this process's can differ by a little.
      if (!info || info.size === 0 || info.mtimeMs < asked - 2000) return { error: info ? `the frame is ${info.size} bytes, written ${Math.round(asked - info.mtimeMs)} ms before the request` : "the frame was not written" };
      return { file, guide };
    } finally {
      await call("ae_render_queue_edit", { remove: [{ index, comp_id: compId }], expect });
    }
  };
  const itemsBefore = await items();
  /** Removes every item this step made. Never throws. */
  const cleanup = async () => {
    try {
      const now = await items();
      if (itemsBefore === null || now === null) {
        skip(step("clean up"), "the project's items could not be listed, so nothing was removed");
        return;
      }
      const mine = now.filter((id) => !itemsBefore.includes(id));
      if (mine.length > 0) {
        await call("ae_run_jsx", {
          mutates: true,
          label: "qa smoke: picture checks clean up",
          expect,
          code: `var ids = ${JSON.stringify(mine)}; for (var i = ids.length - 1; i >= 0; i--) { try { var it = app.project.itemByID(ids[i]); if (it) it.remove(); } catch (e) {} } return true;`,
        });
      }
      const left = await items();
      const extra = left === null ? null : left.filter((id) => !itemsBefore.includes(id));
      check(step("every item the step made was removed again (the project is as it was)"), extra !== null && extra.length === 0 && left.length === itemsBefore.length, `${itemsBefore.length} items before, ${left?.length ?? "?"} after; ${extra?.length ?? "?"} left over`);
    } catch (e) {
      check(step("clean up"), false, shortErr(e));
    }
  };
  let r;

  // ---------- the scenes ----------
  const scene = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: picture checks scene",
    expect,
    code: [
      "function mk(n, w, h, d) { return app.project.items.addComp(n, w, h, 1, d, 25); }",
      "var ids = {};",
      // Marks stay clear of the panel's zone (x 220 to 420, y 115 to 245), so nothing hides one of its edges.
      "var MARKS = [[60, 50], [200, 60], [420, 70], [560, 60], [80, 180], [150, 300], [300, 320], [470, 300], [560, 190], [580, 300], [100, 110], [500, 120]];",
      "function plateSrc(name, flat, covered) {",
      "  var s = mk(name, 640, 360, 3);",
      '  var tex = s.layers.addSolid([0.5, 0.5, 0.5], "Texture", 640, 360, 1);',
      '  try { var nz = tex.property("ADBE Effect Parade").addProperty("ADBE Fractal Noise"); try { nz.property("Contrast").setValue(120); } catch (e1) {} try { nz.property("Scale").setValue(30); } catch (e2) {} try { nz.property("Complexity").setValue(6); } catch (e3) {} } catch (e0) {}',
      "  for (var i = 0; i < MARKS.length; i++) {",
      "    var bright = (i % 2) === 0;",
      '    var sq = s.layers.addSolid(bright ? [1, 1, 1] : [0.05, 0.05, 0.05], "Mark" + i, 28, 28, 1);',
      '    sq.property("ADBE Transform Group").property("ADBE Position").setValue(MARKS[i]);',
      "  }",
      // The screen: a dark panel with four light dots inside it (something to track on the panel itself).
      '  var pn = s.layers.addSolid([0.03, 0.03, 0.04], "Panel", 160, 90, 1);',
      '  pn.property("ADBE Transform Group").property("ADBE Position").setValue([320, 180]);',
      "  var DOTS = [[270, 158], [370, 158], [270, 202], [370, 202]];",
      "  for (var j = 0; j < DOTS.length; j++) {",
      '    var dt = s.layers.addSolid([0.9, 0.9, 0.95], "PanelDot" + j, 14, 14, 1);',
      '    dt.property("ADBE Transform Group").property("ADBE Position").setValue(DOTS[j]);',
      "  }",
      // The weak plate: a flat grey solid over everything from 1.0 to 1.9 s, so nothing there can be tracked.
      "  if (flat) {",
      '    var fl = s.layers.addSolid([0.5, 0.5, 0.5], "Flat", 640, 360, 1);',
      "    fl.inPoint = 1.0; fl.outPoint = 1.9;",
      "  }",
      // The covered plate: a grey solid over the panel and a margin around it only (220 x 150, the panel is 160 x 90), wiped in by a
      // mask from 1.0 to 1.8 s and held to 1.9 s. Its edge is slanted, so the tracked points go a few at a time (all of them on one
      // frame would read as a cut), and the rest of the frame stays as it is.
      "  if (covered) {",
      '    var cv = s.layers.addSolid([0.5, 0.5, 0.5], "Cover", 220, 150, 1);',
      '    cv.property("ADBE Transform Group").property("ADBE Position").setValue([320, 180]);',
      '    var mp = cv.property("ADBE Mask Parade").addProperty("ADBE Mask Atom").property("ADBE Mask Shape");',
      "    var wipe = function (x) { var sh = new Shape(); sh.vertices = [[-100, 0], [x, 0], [x - 80, 150], [-100, 150]]; sh.closed = true; return sh; };",
      "    mp.setValueAtTime(1.0, wipe(0)); mp.setValueAtTime(1.8, wipe(310));",
      "    cv.inPoint = 1.0; cv.outPoint = 1.9;",
      "  }",
      "  return s;",
      "}",
      // A 480 x 270 shot: the plate pans [240,135] -> [264,147] in 3 s (linear keys). At time 0 the panel's corners are [160,90] [320,90] [320,180] [160,180].
      "function shot(n, src) {",
      "  var c = mk(n, 480, 270, 3);",
      '  var p = c.layers.add(src); p.name = "Plate";',
      '  var pos = p.property("ADBE Transform Group").property("ADBE Position");',
      "  pos.setValueAtTime(0, [240, 135]); pos.setValueAtTime(3, [264, 147]);",
      "  pos.setInterpolationTypeAtKey(1, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "  pos.setInterpolationTypeAtKey(2, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "  return c;",
      "}",
      'var src = plateSrc("PC Plate Src", false); ids.src = src.id;',
      'ids.shot_a = shot("PC Shot A", src).id;',
      'ids.shot_b = shot("PC Shot B", src).id;',
      'ids.shot_c = shot("PC Shot C", src).id;',
      'var wsrc = plateSrc("PC Weak Src", true); ids.weak_src = wsrc.id;',
      'ids.weak = shot("PC Weak Shot", wsrc).id;',
      'var lsrc = plateSrc("PC Lost Src", false, true); ids.lost_src = lsrc.id;',
      'ids.lost = shot("PC Lost Shot", lsrc).id;',
      // A shot of its own for the patch that cannot follow its plate.
      'ids.shot_d = shot("PC Shot D", src).id;',
      // The insert is a picture, not a flat fill: a red field with a dark checkerboard over it (cells of a few pixels once scaled to the screen) and a white mark, so the patch check has texture to follow (slip is measured).
      'var ins = mk("PC Insert", 640, 360, 3); var ifill = ins.layers.addSolid([0.9, 0.2, 0.2], "Insert Fill", 640, 360, 1); try { var ck = ifill.property("ADBE Effect Parade").addProperty("ADBE Checkerboard"); try { ck.property("Color").setValue([0.3, 0.04, 0.04, 1]); } catch (e1) {} } catch (e0) {} ins.layers.addSolid([1, 1, 1], "Insert Mark", 120, 60, 1); ids.insert = ins.id;',
      "return ids;",
    ].join("\n"),
  });
  const S = scene.result ?? {};
  if (typeof S.shot_a !== "number" || typeof S.insert !== "number" || typeof S.weak !== "number" || typeof S.shot_b !== "number" || typeof S.shot_c !== "number" || typeof S.shot_d !== "number" || typeof S.lost !== "number") {
    check(step("the screen scene"), false, `could not be built: ${why(scene) || brief(scene)}`);
    await cleanup();
    return;
  }
  const A = S.shot_a;
  const B = S.shot_b;
  const trueCorners = [[160, 90], [320, 90], [320, 180], [160, 180]];
  const off12 = shiftPoints(trueCorners, 12, 12);
  const screenArgs = (comp, trackId) => ({ comp_id: comp, track: { track_id: trackId }, ref_time: 0, insert: { item_id: S.insert }, plate: { name: "Plate" }, name: "PC", insert_aspect: 16 / 9, match_look: false, contact_sheet: false, max_samples: 4, expect });
  let written = null;
  let writtenWhy = "the screen could not be tracked, so the right-corners replace did not run";

  try {
    // ---------- 1 and 2: ae_screen_corners ----------
    r = await call("ae_screen_corners", { comp_id: A, ref_time: 0, corners: [[164, 86], [324, 93], [322, 184], [157, 177]], search_px: 14, preview: true });
    const snapped = r.corners_snapped;
    const off1 = maxPointDistance(snapped, trueCorners);
    check(
      step("ae_screen_corners with rough guesses: a quad, a proof_path on disk, corners within 3 px of the known rectangle"),
      r.ok === true && Array.isArray(snapped) && snapped.length === 4 && r.quad?.convex === true && typeof r.proof_path === "string" && fs.existsSync(r.proof_path) && off1 <= 3,
      `worst corner ${Number.isFinite(off1) ? off1.toFixed(2) : "none"} px; proof ${String(r.proof_path ?? "none").slice(-40)}; ${why(r)}`
    );
    r = await call("ae_screen_corners", { comp_id: A, ref_time: 0, corners: bowtieOf(trueCorners), search_px: 2, preview: false });
    // Folded GUESSES are caught by the input check (bad_args); corners_not_a_quad is for corners that were snapped to a bad quad. Either is a refusal.
    check(step("ae_screen_corners with guesses that cannot form a quad is refused (bad_args for the guesses, corners_not_a_quad for snapped corners)"), r.ok === false && (r.code === "bad_args" || r.code === "corners_not_a_quad"), `ok ${r.ok}, code ${r.code ?? r.error}; ${why(r).slice(0, 120)}`);

    // ---------- the track ----------
    const trackA = await trackScreen(A, [160, 90, 160, 90], 2.5);
    const haveTrack = trackA.ok === true && typeof trackA.track_id === "string";
    check(step("ae_track_multi on the screen (the track the replacements use)"), haveTrack && trackA.frames >= 50 && trackA.frames_ok >= trackA.frames - 2, `${trackA.frames_ok}/${trackA.frames} frames; complete ${trackA.complete}; ${why(trackA)}`);
    const tid = haveTrack ? trackA.track_id : "trk_picture_checks_none";

    // ---------- 4: corners 12 px off, refused before anything is written ----------
    if (haveTrack) {
      const before = await layerCount(A);
      r = await replaceChosen({ ...screenArgs(A, tid), corners: off12 });
      const after = await layerCount(A);
      const cc12 = pictureCheck(r, "corners");
      const problems = cornerRefusalProblems(r, before, after);
      check(step("ae_screen_replace with corners 12 px off is refused by the corner check before writing (not_applied, no insert layer)"), problems.length === 0, `${standInNote(r)}code ${r.code ?? r.error}; corner check method ${cc12?.method ?? r.reference?.method ?? "none"}, unjudged_reasons ${js(cc12?.unjudged_reasons ?? r.unjudged_reasons, 120)}; proof ${String(r.corners_proof_path ?? "none").split(/[\\/]/).pop()}; layers ${before} -> ${after}; ${why(r).slice(0, 140)}${problems.length ? `; PROBLEMS: ${problems.join("; ")}` : ""}`);
    } else {
      skip(step("ae_screen_replace with corners 12 px off"), "the screen could not be tracked, so there is no track to replace on");
    }

    // ---------- 5a, 6 and the weak-track flag: the user's words are needed (refused before anything is read or written) ----------
    {
      const before = await layerCount(A);
      r = await call("ae_screen_replace", { ...screenArgs(A, tid), corners: off12, allow_corner_offset: true });
      check(step("allow_corner_offset without user_instruction is refused (needs_user_instruction)"), r.ok === false && r.code === "needs_user_instruction" && r.outcome === "not_applied" && (await layerCount(A)) === before, `ok ${r.ok}, code ${r.code}, outcome ${r.outcome}`);
      r = await call("ae_screen_replace", { ...screenArgs(A, tid), corners: trueCorners, picture_check: "off" });
      check(step("picture_check off without user_instruction is refused (needs_user_instruction)"), r.ok === false && r.code === "needs_user_instruction" && r.outcome === "not_applied" && (await layerCount(A)) === before, `ok ${r.ok}, code ${r.code}, outcome ${r.outcome}`);
      r = await call("ae_screen_replace", { ...screenArgs(A, tid), corners: trueCorners, allow_weak_track: true });
      check(step("allow_weak_track without user_instruction is refused (needs_user_instruction)"), r.ok === false && r.code === "needs_user_instruction" && r.outcome === "not_applied" && (await layerCount(A)) === before, `ok ${r.ok}, code ${r.code}, outcome ${r.outcome}`);
    }

    // ---------- 3: the right corners, replaced, picture checked ----------
    if (haveTrack) {
      const before = await layerCount(A);
      const t0 = Date.now();
      r = await replaceChosen({ ...screenArgs(A, tid), corners: trueCorners });
      const secs = Math.round((Date.now() - t0) / 1000);
      const layerId = r.insert?.layer?.id;
      const problems = [];
      if (r.code === "corners_not_verified") {
        // Part 1 did not work live: the corner check could not judge the right corners. The draft path below still runs.
        check(step("ae_screen_replace with the right corners is judged (not corners_not_verified)"), false, `unjudged_reasons ${js(r.unjudged_reasons, 160)}; reference ${js(r.reference, 300)}`);
      }
      const pp = pictureProblems(r.picture);
      if (pp.length) problems.push(`picture block: ${pp.join(", ")}`);
      else if (!["pass", "warn"].includes(r.picture.verdict)) problems.push(`verdict ${r.picture.verdict}: ${String(r.report_to_user ?? "").slice(0, 200)}`);
      if (r.outcome !== "applied") problems.push(`outcome ${r.outcome}`);
      if (typeof r.report_to_user !== "string" || r.report_to_user === "") problems.push("no report_to_user");
      if (!pictureNearTop(r)) problems.push("picture and report_to_user are not among the first keys");
      const after = await layerCount(A);
      if (typeof layerId !== "number" || !(await layerThere(A, layerId))) problems.push("the insert layer is not in the comp");
      if (before === null || after !== before + 1) problems.push(`layer count ${before} -> ${after}`);
      check(step("ae_screen_replace with the right corners: a picture block (pass or warn), outcome applied, the insert layer exists"), problems.length === 0, `${standInNote(r)}verdict ${r.picture?.verdict}; checks ${(r.picture?.checks ?? []).map((c) => `${c.check}:${c.verdict}`).join(" ")}; proof ${String(r.picture?.proof_path ?? "none").slice(-40)}; ${secs} s${slipNote(r)}; ${problems.join("; ")}`);
      if (typeof layerId === "number") written = layerId;
      else writtenWhy = `the right-corners replace wrote no insert layer (${r.code ?? r.error ?? "no code"}: ${why(r).slice(0, 100)})`;
    } else {
      skip(step("ae_screen_replace with the right corners"), "the screen could not be tracked, so there is no track to replace on");
    }

    // ---------- the draft rectangle: nulls the user seats, then the corners come from there ----------
    if (haveTrack) {
      const draftJsx = async (label, code, mutates = false) => call("ae_run_jsx", { mutates, label: `qa smoke: ${label}`, ...(mutates ? { expect } : {}), code });
      const listDraft = async (compId) => (await draftJsx("list draft layers", `var c = app.project.itemByID(${compId}); var o = []; for (var i = 1; i <= c.numLayers; i++) { var l = c.layer(i); if (String(l.comment).indexOf("Chroma AE MCP: ae_screen_draft") === 0) o.push({ name: l.name, guide: l.guideLayer === true, locked: l.locked === true, shy: l.shy === true, id: l.id }); } return o;`)).result;
      const setNull = async (compId, role, x, y) => draftJsx(`move the ${role} null`, `var c = app.project.itemByID(${compId}); c.layer("Screen draft ${role}").property("ADBE Transform Group").property("ADBE Position").setValue([${x}, ${y}]); return true;`, true);
      const ROLES = ["UL", "UR", "LR", "LL"];
      const none = await call("ae_screen_draft", { action: "remove", comp_id: B, expect });
      check(step("ae_screen_draft remove in a comp without a draft is no_op"), none.ok === true && none.outcome === "no_op", `outcome ${none.outcome}; ${why(none).slice(0, 100)}`);
      const before = await layerCount(A);
      r = await call("ae_screen_draft", { action: "create", comp_id: A, layer: { name: "Plate" }, corners: off12, time: 0, expect });
      const made = await listDraft(A);
      const createProblems = [];
      if (r.ok !== true) createProblems.push(`ok ${r.ok}: ${why(r).slice(0, 120) || r.code || r.error}`);
      if (!Array.isArray(made) || made.length !== 5) createProblems.push(`${Array.isArray(made) ? made.length : "no"} draft layers, not 5`);
      else if (!made.every((l) => l.guide === true && l.locked === false && l.shy === false)) createProblems.push("a draft layer is not a guide layer, or is locked or shy");
      if (typeof r.report_to_user !== "string" || !/TOP/.test(r.report_to_user)) createProblems.push("report_to_user does not name the TOP edge");
      const afterCreate = await layerCount(A);
      if (afterCreate !== before + 5) createProblems.push(`layer count ${before} -> ${afterCreate}, not +5`);
      check(step("ae_screen_draft create at corners 12 px off: five layers, all guide layers, not locked, not shy; a report for the user"), createProblems.length === 0, `${js((made ?? []).map((l) => l.name), 120)}; ${createProblems.join("; ")}`);
      r = await call("ae_screen_draft", { action: "read", comp_id: A, time: 0 });
      check(step("ae_screen_draft read right after create warns that nothing was moved"), r.ok === true && r.all_unmoved === true && Array.isArray(r.warn) && r.warn.length > 0, `all_unmoved ${r.all_unmoved}; warn ${js(r.warn, 140)}; ${why(r).slice(0, 100)}`);
      // The outline follows the nulls: move one by script, then read the outline path (post-expression) in a call of its own and map its
      // first vertex to comp pixels through the outline layer's transform. The script returns an object, so a path with no vertices is
      // told apart from a script that returned nothing.
      await setNull(A, "UL", 200, 100);
      const vert = await draftJsx(
        "read the outline path",
        `var c = app.project.itemByID(${A}); var l = c.layer("Screen draft outline"); var t = l.property("ADBE Transform Group"); var prop = l.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").property(1).property("ADBE Vector Shape"); var sh = prop.valueAtTime(0, false); var vs = []; for (var i = 0; i < sh.vertices.length; i++) { vs.push([sh.vertices[i][0], sh.vertices[i][1]]); } var an = t.property("ADBE Anchor Point").value; var po = t.property("ADBE Position").value; var sc = t.property("ADBE Scale").value; return { count: vs.length, vertices: vs, expressionEnabled: prop.expressionEnabled === true, expressionError: String(prop.expressionError), rows: [{ anchor: [an[0], an[1]], position: [po[0], po[1]], scale: [sc[0], sc[1]], rotation: t.property("ADBE Rotate Z").value }] };`
      );
      const vertProblems = outlineVertexProblems(vert.result ?? vert, [200, 100], 1);
      check(step("the outline follows a null: its first vertex moved with Screen draft UL"), vertProblems.length === 0, `vertices ${js(vert.result?.vertices, 100)}; ${vertProblems.join("; ")}${vert.__error || vert.__isError ? `; ${why(vert).slice(0, 100)}` : ""}`);
      // The user's part, by script: the four nulls onto the true corners.
      for (let i = 0; i < 4; i++) await setNull(A, ROLES[i], trueCorners[i][0], trueCorners[i][1]);
      r = await call("ae_screen_draft", { action: "read", comp_id: A, time: 0 });
      const seated = r.ok === true && maxPointDistance(r.corners, trueCorners) <= 1 && Array.isArray(r.moved) && r.moved.every((m) => m === true);
      check(step("ae_screen_draft read after the nulls were moved: the corners within 1 px of the true ones, all four reported moved"), seated, `worst ${maxPointDistance(r.corners, trueCorners).toFixed?.(2)} px; moved ${js(r.moved, 40)}; ${why(r).slice(0, 100)}`);
      const beforeRep = await layerCount(A);
      await setLayersEnabled(A, ["PC INSERT"], false);
      r = await call("ae_screen_replace", { ...screenArgs(A, tid), name: "PC Draft", corners: undefined, corners_from_draft: true });
      const cd = pictureCheck(r, "corners");
      const left = await listDraft(A);
      const afterRep = await layerCount(A);
      const fromDraftProblems = [];
      if (r.applied !== true) fromDraftProblems.push(`applied is ${r.applied}: ${r.code ?? r.error ?? "?"} ${why(r).slice(0, 100)}`);
      if (cd?.method !== "user_draft") fromDraftProblems.push(`corners method is ${cd?.method}, not user_draft`);
      if (!["pass", "warn"].includes(r.picture?.verdict)) fromDraftProblems.push(`picture verdict ${r.picture?.verdict}`);
      if (!Array.isArray(left) || left.length !== 0) fromDraftProblems.push(`${Array.isArray(left) ? left.length : "an unreadable list of"} draft layers left (${js((left ?? []).map((l) => l.name), 100)})`);
      if (beforeRep === null || afterRep === null || afterRep !== beforeRep - 5 + 1) fromDraftProblems.push(`layer count ${beforeRep} -> ${afterRep}, expected ${beforeRep === null ? "?" : beforeRep - 5 + 1} (the draft's 5 layers out, the insert in); draft removal: ${js(r.draft, 140)}`);
      check(step("ae_screen_replace with corners_from_draft: written, method user_draft at the reference frame, pass or warn, the draft gone afterwards"), fromDraftProblems.length === 0, `corners method ${cd?.method}; draft layers left ${left?.length}; layers ${beforeRep} -> ${afterRep}; ${verdictLine(r)}; report: ${String(r.report_to_user ?? "").slice(0, 200)}${await coverNote(A, r)}${fromDraftProblems.length ? `; PROBLEMS: ${fromDraftProblems.join("; ")}` : ""}`);
    } else {
      skip(step("the draft rectangle (create, read, replace from it, remove)"), "the screen could not be tracked, so there is no track to replace on");
    }
    if (haveTrack) {
      // allow_unverified_corners is the user's to give: refused alone, written with their words and echoed.
      const beforeAcc = await layerCount(A);
      r = await call("ae_screen_replace", { ...screenArgs(A, tid), name: "PC Accepted", corners: trueCorners, allow_unverified_corners: true });
      check(step("allow_unverified_corners without user_instruction is refused (needs_user_instruction, nothing written)"), r.ok === false && r.code === "needs_user_instruction" && (await layerCount(A)) === beforeAcc, `code ${r.code}`);
      await setLayersEnabled(A, ["PC INSERT", "PC Draft INSERT"], false);
      r = await replaceChosen({ ...screenArgs(A, tid), name: "PC Accepted", corners: trueCorners, allow_unverified_corners: true, user_instruction: "smoke test: the corners are right as they are" });
      // The acceptance is echoed, and a correct replace on this plate also passes its picture check (a failed one says which check in the line).
      check(step("allow_unverified_corners with user_instruction is written and accepted is echoed"), r.applied === true && Array.isArray(r.accepted?.checks) && r.accepted.checks.includes("unverified_corners") && ["pass", "warn"].includes(r.picture?.verdict), `accepted ${js(r.accepted, 120)}; ${verdictLine(r)}; ${why(r).slice(0, 100)}${await coverNote(A, r)}`);
      await setLayersEnabled(A, ["PC INSERT", "PC Draft INSERT"], true);
    }

    // ---------- the draft must never reach a render ----------
    if (haveTrack) {
      await call("ae_screen_draft", { action: "create", comp_id: B, corners: trueCorners, time: 0, expect });
      const pf = await call("ae_preflight", { comp_names: ["PC Shot B"] });
      const found = Array.isArray(pf.findings) && pf.findings.some((f) => f.code === "screen_draft_left");
      check(step("ae_preflight reports a screen draft left in a comp that is to be delivered"), found, `found ${found}; verdict ${pf.verdict}; ${why(pf).slice(0, 100)}`);
      const renderStep = step("a frame rendered like a final render does not show the draft outline (guide layers off)");
      const controlStep = step("the same comparison does see the outline once it reaches the render (control: the outline made a normal layer for one render)");
      const refusedStep = step("ae_render_queue_render refuses a comp with a screen draft when the render settings include guide layers (screen_draft_in_render)");
      if (process.env.CHROMA_SMOKE_RENDER_IN_AE !== "1") {
        for (const name of [renderStep, controlStep, refusedStep]) skip(name, "opt-in: set CHROMA_SMOKE_RENDER_IN_AE=1 (After Effects is busy for the render)");
        await call("ae_screen_draft", { action: "remove", comp_id: B, expect });
      } else {
        const setOutlineGuide = (on) =>
          call("ae_run_jsx", { mutates: true, label: `qa smoke: make the draft outline a ${on ? "guide" : "normal"} layer`, expect, code: `var l = app.project.itemByID(${B}).layer("Screen draft outline"); l.guideLayer = ${on}; return l.guideLayer === true;` });
        const withDraft = await renderFrame(B, "draft");
        let control = { error: "the outline could not be made a normal layer" };
        try {
          const off = await setOutlineGuide(false);
          if (off.result === false) control = await renderFrame(B, "control");
        } finally {
          await setOutlineGuide(true);
        }
        const guided = await renderFrame(B, "guides_on", { "Guide Layers": "Current Settings" });
        const code = guided.refused?.refused?.[0]?.code;
        check(refusedStep, code === "screen_draft_in_render" && guided.refused.started === false, `guide layers ${guided.guide}; ${code ? `code ${code}` : guided.file ? "it rendered" : guided.error ?? brief(guided.refused)}`);
        await call("ae_screen_draft", { action: "remove", comp_id: B, expect });
        const clean = await renderFrame(B, "clean");
        const failed = (x) => x.error ?? (x.refused ? `refused: ${brief(x.refused)}` : null);
        const read = (x) => (x.file ? readPng(x.file) : null);
        const name = (x) => (x.file ? path.basename(x.file) : "none");
        const same = pixelDifference(read(withDraft), read(clean), { tolerance: 1 });
        check(renderStep, same.comparable && same.max <= 1 && /all off/i.test(withDraft.guide) && /all off/i.test(clean.guide), same.comparable ? `guide layers ${withDraft.guide} / ${clean.guide}; largest difference ${same.max} level(s), ${same.differing} pixel(s) differ; ${name(withDraft)} against ${name(clean)}` : `no comparison: draft ${failed(withDraft) ?? "rendered"}; clean ${failed(clean) ?? "rendered"}`);
        const seenBy = pixelDifference(read(control), read(clean), { tolerance: 1, quad: trueCorners, band: 6 });
        check(controlStep, seenBy.comparable && seenBy.nearOutline >= 100, seenBy.comparable ? `largest difference ${seenBy.max} level(s), ${seenBy.over} pixel(s) over 1, ${seenBy.nearOutline} of them within 6 px of the outline's path; ${name(control)}` : `no comparison: control ${failed(control) ?? "rendered"}; clean ${failed(clean) ?? "rendered"}`);
      }
    }
    // ---------- the Ask first gate itself ----------
    // The other steps run under whatever the setting is (replaceChosen stands in for the user when it is on). This one needs it on: when
    // the run found it off, it is switched on for this step alone, like the panel button, and put back at once (restoreAskFirst; also at
    // the end of the run and on Ctrl+C). A setting that could not be read at the start is never written.
    if (haveTrack) {
      let switched = false;
      if (ASK_FIRST.askFirst !== true && ASK_FIRST.original === false) switched = await setAskFirst(true);
      if (ASK_FIRST.askFirst === true || switched) {
        try {
          const before = await layerCount(A);
          r = await call("ae_screen_replace", { ...screenArgs(A, tid), name: "PC Gate", corners: trueCorners });
          const problems = askFirstGateProblems(r, before, await layerCount(A));
          check(step("Ask first is on: ae_screen_replace refuses corners the test chose, with no user_instruction (ask_first_draft, next_steps name ae_screen_draft, nothing written)"), problems.length === 0, `${switched ? "[Ask first was off: switched on for this step and put back] " : ""}code ${r.code ?? r.error}, outcome ${r.outcome}; next_steps ${js(r.next_steps, 120)}${problems.length ? `; PROBLEMS: ${problems.join("; ")}` : ""}`);
        } finally {
          if (switched) await restoreAskFirst();
        }
      } else {
        skip(step("Ask first is on: ae_screen_replace refuses corners the test chose (ask_first_draft)"), ASK_FIRST.askFirst === false ? "Ask first is off and could not be switched on for this step (covered in ext-screenrep.test.ts, Ask first)" : "the Ask first setting could not be read, so the smoke does not switch it");
      }
    } else {
      skip(step("Ask first is on: ae_screen_replace refuses corners the test chose (ask_first_draft)"), "the screen could not be tracked, so there is no track to replace on");
    }

    // ---------- ae_matte_check: the edge check ----------
    if (written !== null) {
      // The insert carries a picture of its own, so the other layers show a different one: without `plate` the edge check is
      // skipped and says to pass one (it used to judge the outline against whatever was under the insert).
      r = await call("ae_matte_check", { comp_id: A, layer: { id: written }, samples: 3, expect });
      const skipped = r.edge_check?.skipped === true && /`plate`/.test(String(r.edge_check?.reason ?? ""));
      check(
        step("ae_matte_check on a footage layer without plate: the edge check is skipped with a reason that names plate"),
        r.ok === true && skipped && pictureCheck(r, "edge") === undefined,
        `edge_check ${js(r.edge_check, 160)}; picture ${r.picture?.verdict}; ${why(r)}`
      );
      r = await call("ae_matte_check", { comp_id: A, layer: { id: written }, plate: { name: "Plate" }, samples: 3, expect });
      const edge = pictureCheck(r, "edge");
      const edgeOk = edge !== undefined && (edge.verdict !== "not_verified" || (edge.not_measurable === true && typeof edge.summary === "string" && edge.summary !== ""));
      check(
        step("ae_matte_check with plate: the edge check is there, measured or not_measurable with a reason"),
        r.ok === true && pictureProblems(r.picture).length === 0 && edgeOk && typeof r.report_to_user === "string",
        `edge ${edge?.verdict}${edge?.not_measurable ? " (not measurable)" : ""}: ${String(edge?.summary ?? "no edge check").slice(0, 110)}; picture ${r.picture?.verdict}; ${why(r)}`
      );
    } else {
      skip(step("ae_matte_check: the edge check"), `no insert layer to check: ${writtenWhy}`);
    }

    // ---------- 5b: corners the user accepted ----------
    if (haveTrack) {
      const words = "qa smoke: the user said these corners may stay as they are";
      const before = await layerCount(B);
      r = await replaceChosen({ ...screenArgs(B, tid), corners: off12, allow_corner_offset: true, user_instruction: words, picture_check: "quick" });
      const problems = [];
      if (r.applied !== true) problems.push(`not applied: ${r.code ?? r.error ?? "?"}`);
      if (!r.accepted || typeof r.accepted.user_instruction !== "string" || !r.accepted.user_instruction.includes(words)) problems.push(`accepted echo ${js(r.accepted, 80)}`);
      else if (!Array.isArray(r.accepted.checks) || r.accepted.checks.length === 0) problems.push("accepted.checks is empty");
      const pp = pictureProblems(r.picture);
      if (pp.length) problems.push(`picture block: ${pp.join(", ")}`);
      if ((await layerCount(B)) !== (before ?? -9) + 1) problems.push("no insert layer was added");
      check(step("allow_corner_offset with user_instruction is accepted and the result echoes accepted"), problems.length === 0, `verdict ${verdictLine(r)}; accepted ${js(r.accepted, 120)}; ${problems.join("; ")}`);
    } else {
      skip(step("allow_corner_offset with user_instruction"), "the screen could not be tracked, so there is no track to replace on");
    }

    // ---------- 7: a track that ends in the middle of the shot ----------
    {
      const wt = await trackScreen(S.weak, [160, 90, 160, 90], 2.5);
      const lost = typeof wt.frames === "number" && typeof wt.frames_ok === "number" ? wt.frames - wt.frames_ok : null;
      if (!(wt.ok === true && typeof wt.track_id === "string")) {
        skip(step("a track that ends in the middle of the shot makes ae_screen_replace refuse (track_quality, ended_early)"), `the tracker gave no track over the flat range (${why(wt).slice(0, 100) || "no message"}), so there is nothing to replace on`);
      } else {
        // The flat solid is inside the plate's own comp ("PC Weak Src"), and it covers everything at once: the tracker takes that
        // for a CUT and stops there ("complete" does not hide it). The insert is written and the picture says so (ended_at_cut,
        // warn, with the covered range).
        const stops = stopsOf(wt);
        const cutStop = stops.find((x) => x.reason === "cut");
        const where = `${wt.frames} frames, ${lost} not solved, complete ${wt.complete}, stops: ${stopText(stops)}`;
        if (cutStop && !stops.some((x) => x.reason === "lost")) {
          const before = await layerCount(S.weak);
          r = await replaceChosen({ ...screenArgs(S.weak, wt.track_id), corners: trueCorners, picture_check: "quick" });
          const problems = [];
          if (r.applied !== true) problems.push(`not applied: ${r.code ?? r.error ?? "?"}`);
          const c = pictureCheck(r, "ended_at_cut");
          if (!c) problems.push("the picture has no ended_at_cut check");
          else if (c.verdict !== "warn") problems.push(`ended_at_cut verdict ${c.verdict}`);
          if (r.picture?.verdict !== "warn") problems.push(`picture verdict ${r.picture?.verdict}`);
          if (typeof r.report_to_user !== "string" || !/stops at a cut at/.test(r.report_to_user) || !/insert covers/.test(r.report_to_user)) problems.push(`report_to_user ${js(r.report_to_user, 160)}`);
          if ((await layerCount(S.weak)) !== (before ?? -9) + 1) problems.push("no insert layer was added");
          check(step("a track that stops at a cut is written with an ended_at_cut warn, the covered range and a report_to_user"), problems.length === 0, `${standInNote(r)}${where}; ${js(c, 220)}; ${problems.join("; ")}`);
        } else {
          skip(step("a track that stops at a cut is written with an ended_at_cut warn"), `the tracker did not stop at a cut on the flat plate (${where})`);
        }
      }
    }

    // ---------- 7b: a surface lost in the middle of the shot ----------
    {
      // "PC Lost Src" covers only the screen, a few points at a time, so the tracker loses the surface and stops ("lost"): the
      // frames after are not in the track, which ae_screen_replace refuses as ended_early unless the user accepts the short one.
      const lt = await trackScreen(S.lost, [160, 90, 160, 90], 2.5);
      const stops = stopsOf(lt);
      const where = `${lt.frames ?? "?"} frames, ${lt.frames_ok ?? "?"} solved, complete ${lt.complete}, stops: ${stopText(stops)}`;
      const refusal = step("a track lost in the middle of the shot makes ae_screen_replace refuse (track_quality, ended_early, not_applied, no insert layer)");
      const acceptance = step("the short track accepted with allow_weak_track and user_instruction is written with a coverage warn and the covered range");
      if (lt.ok === true && typeof lt.track_id === "string" && stops.some((x) => x.reason === "lost")) {
        const before = await layerCount(S.lost);
        r = await replaceChosen({ ...screenArgs(S.lost, lt.track_id), corners: trueCorners });
        const problems = endedEarlyRefusalProblems(r);
        if ((r.code ?? r.error) === "ask_first_draft") problems.push("refused at the Ask first gate, not by the track gate");
        if ((await layerCount(S.lost)) !== before) problems.push("an insert layer was added");
        check(refusal, problems.length === 0, `${standInNote(r)}${where}; gate ${js(r.gate, 200)}; ${problems.join("; ")}`);
        const words = "qa smoke: the user said the insert may stop where the track stops";
        r = await replaceChosen({ ...screenArgs(S.lost, lt.track_id), corners: trueCorners, allow_weak_track: true, user_instruction: words, picture_check: "quick" });
        // The step needs a track that stays on the surface until it stops. On After Effects 26.3 (PRISM, 2026-12-20) the tracker
        // drifts about 28 px off the surface's left edge at 1.2 s before it stops, so the corner check refuses the corners, which is
        // right: the acceptance cannot be reached on this plate there, and the step is skipped with the tool's own reason.
        const drifted = refusalCode(r) === "refused" && r.applied !== true && /corners are more than \d+ px off/.test(why(r));
        if (drifted) skip(acceptance, `the track left the surface before it stopped, so the corner check refused the corners (right): ${why(r).slice(0, 200)}`);
        else {
          const accepted = acceptedShortTrackProblems(r, words);
          if ((await layerCount(S.lost)) !== (before ?? -9) + 1) accepted.push("no insert layer was added");
          check(acceptance, accepted.length === 0, `verdict ${verdictLine(r)}; ${js(pictureCheck(r, "coverage"), 200)}; ${accepted.join("; ")}${accepted.length ? `; ${why(r).slice(0, 300)}` : ""}`);
        }
      } else {
        const reason = `the tracker did not stop with "lost" on the covered plate (${why(lt).slice(0, 100) || where})`;
        skip(refusal, reason);
        skip(acceptance, reason);
      }
    }

    // ---------- clean plate: picture, needs_fix_reason, report_to_user ----------
    {
      r = await call("ae_cleanplate_setup", { comp_id: S.shot_c, plate: { name: "Plate" }, source: "freeze", ref_time: 0, region: { rect: [160, 90, 80, 60] }, clean_frame: true, name: "PC Patch", expect });
      const verdict = r.picture?.verdict;
      const measuredBad = verdict === "fail" || verdict === "not_verified";
      const problems = [];
      if (r.applied !== true) problems.push(`not applied: ${r.code ?? r.error ?? "?"}`);
      const pp = pictureProblems(r.picture);
      if (pp.length) problems.push(`picture block: ${pp.join(", ")}`);
      if (typeof r.report_to_user !== "string" || r.report_to_user === "") problems.push("no report_to_user");
      if (typeof r.needs_fix !== "boolean") problems.push("needs_fix is not a boolean");
      if (measuredBad && r.needs_fix !== true) problems.push(`clean_frame cleared a measured ${verdict}`);
      if (!measuredBad && r.needs_fix === true) problems.push(`needs_fix with a ${verdict} picture and clean_frame: ${r.needs_fix_reason}`);
      if (r.needs_fix === true && !/picture_check/.test(String(r.needs_fix_reason))) problems.push(`needs_fix_reason ${r.needs_fix_reason}`);
      check(step("ae_cleanplate_setup with clean_frame: picture, report_to_user, and needs_fix only from a measured fail or not_verified"), problems.length === 0, `verdict ${verdict}; needs_fix ${r.needs_fix} (${r.needs_fix_reason ?? "no reason"}); pending ${(r.picture?.pending_finish ?? []).map((c) => c.check).join(",")}; ${problems.join("; ")}`);
    }

    // ---------- clean plate: a patch that cannot follow its plate, so the measured fail stays ----------
    {
      // A frozen patch with no track on a textured area of a panning shot: it stays put while the picture under it moves
      // 24 px, so it slips. clean_frame: true speaks only for what the frozen frame shows, never for the measured picture.
      r = await call("ae_cleanplate_setup", { comp_id: S.shot_d, plate: { name: "Plate" }, source: "freeze", ref_time: 0, region: { rect: [20, 30, 120, 90] }, clean_frame: true, name: "PC Slip", expect });
      const verdict = r.picture?.verdict;
      const problems = [];
      if (r.applied !== true) problems.push(`not applied: ${r.code ?? r.error ?? "?"} ${why(r).slice(0, 100)}`);
      if (verdict !== "fail" && verdict !== "not_verified") problems.push(`the picture verdict is ${verdict}, not fail or not_verified`);
      if (r.needs_fix !== true) problems.push(`needs_fix is ${r.needs_fix}`);
      if (r.needs_fix_reason !== "picture_check") problems.push(`needs_fix_reason is ${r.needs_fix_reason}, not picture_check`);
      check(step("clean_frame true does not clear a measured fail (forced)"), problems.length === 0, `verdict ${verdict}; needs_fix ${r.needs_fix} (${r.needs_fix_reason ?? "no reason"}); ${pictureCheckLines(r.picture, 110)}; ${problems.join("; ")}`);
    }

    // ---------- masks and paths in comp pixels ----------
    const mk3 = await call("ae_run_jsx", {
      mutates: true,
      label: "qa smoke: picture checks mask scene",
      expect,
      code: [
        "function mk(n, w, h, d) { return app.project.items.addComp(n, w, h, 1, d, 25); }",
        "var ids = {};",
        // A solid scaled to 80 percent, turned 25 degrees and parented to a null that was moved.
        'var c = mk("PC Mask", 640, 360, 2); c.time = 0; ids.mask = c.id;',
        'c.layers.addSolid([0.2, 0.2, 0.25], "PC BG", 640, 360, 1);',
        'var nl = c.layers.addNull(2); nl.name = "PC Null";',
        'nl.property("ADBE Transform Group").property("ADBE Position").setValue([300, 150]);',
        'var sl = c.layers.addSolid([0.8, 0.5, 0.2], "PC Solid", 300, 200, 1);',
        'var tg = sl.property("ADBE Transform Group");',
        'tg.property("ADBE Anchor Point").setValue([150, 100]);',
        'tg.property("ADBE Position").setValue([120, 60]);',
        'tg.property("ADBE Scale").setValue([80, 80]);',
        'tg.property("ADBE Rotate Z").setValue(25);',
        "sl.parent = nl;",
        // Collapse Transformations on a precomp layer.
        'var inner = mk("PC Inner", 320, 180, 2); inner.layers.addSolid([0.3, 0.6, 0.9], "Inner Fill", 320, 180, 1); ids.inner = inner.id;',
        'var oc = mk("PC Mask Collapse", 640, 360, 2); oc.time = 0; ids.collapse = oc.id;',
        'var cl = oc.layers.add(inner); cl.name = "PC Collapsed"; cl.collapseTransformation = true;',
        // A 3D layer turned 20 degrees about Y, with a camera.
        'var d3 = mk("PC Mask 3D", 640, 360, 2); d3.time = 0; ids.three_d = d3.id;',
        'd3.layers.addSolid([0.2, 0.2, 0.25], "PC BG3", 640, 360, 1);',
        'var s3 = d3.layers.addSolid([0.8, 0.5, 0.2], "PC Solid 3D", 300, 200, 1); s3.threeDLayer = true;',
        's3.property("ADBE Transform Group").property("ADBE Position").setValue([320, 180, 0]);',
        'try { s3.property("ADBE Transform Group").property("ADBE Rotate Y").setValue(20); } catch (eR) {}',
        'try { d3.layers.addCamera("PC Cam", [320, 180]); } catch (eC) {}',
        "return ids;",
      ].join("\n"),
    });
    const M = mk3.result ?? {};
    if (typeof M.mask !== "number" || typeof M.collapse !== "number" || typeof M.three_d !== "number") {
      check(step("the mask scene"), false, `could not be built: ${why(mk3) || brief(mk3)}`);
    } else {
      // The layer's own transform and its parent's, as After Effects reports them at time 0 (not from the tool).
      const rows = await call("ae_run_jsx", {
        mutates: false,
        label: "qa smoke: picture checks transform chain",
        code: `var c = app.project.itemByID(${M.mask}); var cur = c.layer("PC Solid"); var out = []; var guard = 0; while (cur && guard++ < 8) { var tg = cur.property("ADBE Transform Group"); out.push({ name: cur.name, anchor: tg.property("ADBE Anchor Point").valueAtTime(0, false), position: tg.property("ADBE Position").valueAtTime(0, false), scale: tg.property("ADBE Scale").valueAtTime(0, false), rotation: tg.property("ADBE Rotate Z").valueAtTime(0, false) }); cur = cur.parent; } return out;`,
      });
      const chain = chainFromRows(rows.result);
      if (!chain || chain.length < 2) {
        check(step("the layer's transform chain read from After Effects"), false, `${js(rows.result, 200)}; ${why(rows)}`);
      } else {
        const here = compPositionOf(chain);
        const box = [Math.round(here[0] - 40), Math.round(here[1] - 25), 80, 50];
        const boxPath = { vertices: boxCorners(box), inTangents: [], outTangents: [] };
        const layer = { name: "PC Solid" };
        const target = (mask) => ({ layer, mask: { name: mask } });
        const proofThere = (x) => typeof x.proof_path === "string" && fs.existsSync(x.proof_path);

        // ae_mask, a box read in comp pixels.
        r = await call("ae_mask", { comp_id: M.mask, layer, add: [{ name: "PC Box", shape: "rect", box }], space: "comp", time: 0, expect });
        const problems = [];
        if (r.applied !== true) problems.push(`not applied: ${r.code ?? r.error ?? "?"}`);
        if (r.space !== "comp") problems.push(`space ${r.space}`);
        if (!(typeof r.max_dev_px === "number" && r.max_dev_px < MAX_DEV_LIMIT_PX)) problems.push(`max_dev_px ${r.max_dev_px} (limit ${MAX_DEV_LIMIT_PX})`);
        if (!proofThere(r)) problems.push("the proof image is not on disk");
        const pp = pictureProblems(r.picture);
        if (pp.length) problems.push(`picture block: ${pp.join(", ")}`);
        else if (r.picture.verdict === "fail" || r.picture.verdict === "not_verified") problems.push(`picture ${r.picture.verdict}: ${String(r.report_to_user ?? "").slice(0, 160)}`);
        if (r.transform_animated !== false) problems.push(`transform_animated ${r.transform_animated}`);
        check(step("ae_mask in comp pixels on a scaled, rotated, parented layer: max_dev_px under the limit, the proof image on disk"), problems.length === 0, `max_dev_px ${r.max_dev_px}; verdict ${r.picture?.verdict}; box ${js(box, 40)}; ${problems.join("; ")}`);

        // The part that has never run in After Effects: the mask's vertices as it holds them, mapped to comp pixels with the layer's own transform.
        const rd = await call("ae_path_read", { comp_id: M.mask, target: target("PC Box") });
        const dev = rd.path ? pathDeviation(rd.path, chain, boxPath) : Infinity;
        check(step("ae_mask in comp pixels: the mask's vertices read back (ae_path_read) and mapped to comp pixels match the input"), dev < MAX_DEV_LIMIT_PX, `worst vertex ${Number.isFinite(dev) ? dev.toFixed(3) : "none"} px (limit ${MAX_DEV_LIMIT_PX}); ${rd.path?.vertexCount} vertices; ${rd.path ? "" : why(rd)}`);

        // ae_path_write in comp pixels: a mask made in layer pixels first, then a 6-vertex path with tangents written in comp pixels.
        r = await call("ae_mask", { comp_id: M.mask, layer, add: [{ name: "PC Hex", shape: "rect", box: [0, 0, 40, 40] }], expect });
        if (r.applied !== true) {
          check(step("ae_path_write in comp pixels"), false, `the mask to write into could not be made: ${why(r) || brief(r)}`);
        } else {
          const hex = polygonWithTangents(here, 50, 6, 14);
          r = await call("ae_path_write", { comp_id: M.mask, target: target("PC Hex"), operation: "set", path: hex, space: "comp", expect });
          const pw = [];
          if (r.applied !== true) pw.push(`not applied: ${r.code ?? r.error ?? "?"}`);
          if (!(typeof r.max_dev_px === "number" && r.max_dev_px < MAX_DEV_LIMIT_PX)) pw.push(`max_dev_px ${r.max_dev_px} (limit ${MAX_DEV_LIMIT_PX})`);
          if (!proofThere(r)) pw.push("the proof image is not on disk");
          const pq = pictureProblems(r.picture);
          if (pq.length) pw.push(`picture block: ${pq.join(", ")}`);
          else if (r.picture.verdict === "fail" || r.picture.verdict === "not_verified") pw.push(`picture ${r.picture.verdict}: ${String(r.report_to_user ?? "").slice(0, 160)}`);
          check(step("ae_path_write in comp pixels, 6 vertices with tangents: max_dev_px under the limit, the proof image on disk"), pw.length === 0, `max_dev_px ${r.max_dev_px}; verdict ${r.picture?.verdict}; ${pw.join("; ")}`);
          const rh = await call("ae_path_read", { comp_id: M.mask, target: target("PC Hex") });
          const devHex = rh.path ? pathDeviation(rh.path, chain, hex) : Infinity;
          check(step("ae_path_write in comp pixels: the vertices and tangents read back and mapped to comp pixels match the input"), devHex < MAX_DEV_LIMIT_PX && rh.path?.vertexCount === 6, `worst point ${Number.isFinite(devHex) ? devHex.toFixed(3) : "none"} px (limit ${MAX_DEV_LIMIT_PX}); ${rh.path?.vertexCount} vertices; ${rh.path ? "" : why(rh)}`);
        }
      }

      // Collapse Transformations: refused, nothing written.
      r = await call("ae_mask", { comp_id: M.collapse, layer: { name: "PC Collapsed" }, add: [{ name: "PC Box", shape: "rect", box: [100, 100, 80, 50] }], space: "comp", time: 0, expect });
      const nMasks = await maskCount(M.collapse, "PC Collapsed");
      check(step("a layer with Collapse Transformations on is refused in comp pixels (not_applied, no mask)"), refused(r) && r.outcome === "not_applied" && r.applied !== true && nMasks === 0, `outcome ${r.outcome}, code ${r.code ?? r.error}; masks ${nMasks}; ${why(r).slice(0, 140)}`);

      // A 3D layer with a camera: accepted or refused cleanly, never a script error.
      // A rect box is rightly refused under perspective: a 4-vertex path through ae_path_write is what a 3D layer takes.
      const mk3 = await call("ae_mask", { comp_id: M.three_d, layer: { name: "PC Solid 3D" }, add: [{ name: "PC Quad 3D", shape: "rect", box: [0, 0, 40, 40] }], expect });
      const quad3 = { vertices: [[290, 160], [350, 160], [350, 200], [290, 200]], inTangents: [[0, 0], [0, 0], [0, 0], [0, 0]], outTangents: [[0, 0], [0, 0], [0, 0], [0, 0]], closed: true };
      r = mk3.applied === true ? await call("ae_path_write", { comp_id: M.three_d, target: { layer: { name: "PC Solid 3D" }, mask: { name: "PC Quad 3D" } }, operation: "set", path: quad3, space: "comp", time: 0, expect }) : mk3;
      const took = r.applied === true && mk3.applied === true;
      const scriptError = /ReferenceError|TypeError|SyntaxError|is not a function|undefined is not|Error in script|evalScript/i.test(`${why(r)} ${r.error ?? ""}`);
      // A refusal for bad arguments is the test's fault, not a clean refusal by the tool: it never reached the conversion.
      const badArgs = /^(invalid_args|bad_args)$/.test(String(r.code ?? r.error ?? "")) || /Invalid arguments/i.test(why(r));
      const clean = took ? pictureProblems(r.picture).length === 0 : refused(r) && r.outcome === "not_applied" && !scriptError && !badArgs;
      // Accepted: the tool's own round trip put every vertex within the limit of the comp-pixel input (the read-back mapped to comp pixels). Otherwise a clean refusal.
      const devOk = !took || (typeof r.max_dev_px === "number" && r.max_dev_px < MAX_DEV_LIMIT_PX);
      check(step("a 3D layer with a camera, a 4-vertex path in comp pixels (ae_path_write): accepted with the read-back within the limit, or refused cleanly (never a script error)"), clean && devOk, took ? `ACCEPTED: max_dev_px ${r.max_dev_px}, verdict ${r.picture?.verdict}` : `${badArgs ? "BAD ARGUMENTS (the test's own): " : "REFUSED cleanly: "}outcome ${r.outcome}, code ${r.code ?? r.error}; ${why(r).slice(0, 160)}`);
    }

    // ---------- ae_photoshop_fill (ae_inpaint_plate's picture is read in its own steps) ----------
    if (process.env.CHROMA_SMOKE_PHOTOSHOP !== "1") {
      skip(step("ae_photoshop_fill: Content-Aware Fill, fill_kind and the picture block"), "opt-in: it opens Photoshop on the user's screen; set CHROMA_SMOKE_PHOTOSHOP=1 to run it on a machine that has Photoshop");
    } else {
      const still = fillStill();
      const file = path.join(MEDIA, `pc_fill_${Date.now()}.png`);
      fs.writeFileSync(file, still.png);
      r = await call("ae_photoshop_fill", { file, polygons: [still.polygon], user_confirmed: true });
      if (r.error === "unavailable") {
        skip(step("ae_photoshop_fill: Content-Aware Fill, fill_kind and the picture block"), "Photoshop is not installed on this machine");
      } else {
        const problems = [];
        if (r.fill_kind !== "content_aware") problems.push(`fill_kind ${r.fill_kind}`);
        const pp = pictureProblems(r.picture);
        if (pp.length) problems.push(`picture block: ${pp.join(", ")}`);
        if (typeof r.report_to_user !== "string" || r.report_to_user === "") problems.push("no report_to_user");
        if (typeof r.undo?.backup_file !== "string" || !fs.existsSync(r.undo.backup_file)) problems.push("the backup of the original is not on disk");
        if (r.ok !== true && r.code !== "picture_check_failed") problems.push(`ok ${r.ok}, ${r.code ?? r.error}: ${why(r).slice(0, 120)}`);
        check(step("ae_photoshop_fill: Content-Aware Fill, fill_kind content_aware and the picture block"), problems.length === 0, `verdict ${r.picture?.verdict}; checks ${(r.picture?.checks ?? []).map((c) => `${c.check}:${c.verdict}`).join(" ")}; ${problems.join("; ")}`);
      }
    }
  } finally {
    await cleanup();
  }
}

/**
 * ae_segment with SAM 3, live: an ellipse moving over a noise plate (the same scene as segmentStep's), a box prompt run
 * through SAM 3 (model sam3) and a TEXT prompt for it. It is one extra step: only a person installs SAM 3, from the panel
 * (after accepting Meta's licence), so without SAM 3 installed and usable
 * the step is logged as SKIP with what is missing, and the smoke test goes on with SAM 2.1 as before. Run alone on a machine
 * that has access: `node qa/segment-sam3-live.mjs` (= --only segment-sam3).
 *
 * The plate has no nameable object, so the text run tries "ellipse", then "circle" and "oval": a phrase that finds nothing
 * is reported as it is (the model's answer, not a failure of the tool); a phrase that finds several instances must end in
 * needs_choice with nothing written (checked), and a run again with select best is written and measured. Timings and the
 * GPU memory peak (the helper's own) are printed for each run.
 */
async function segmentSam3Step(expect) {
  const CW = 640;
  const CH = 360;
  const FPS = 24;
  const N = FPS;
  const RX = 80;
  const RY = 55;
  const FROM = [210, 150];
  const TO = [410, 195];
  const step = (what) => `ae_segment sam3 (${what})`;
  const status = await call("ae_segment_setup", { action: "status", probe: false });
  const s3 = status.sam3 ?? null;
  if (!s3 || s3.installed !== true || s3.usable !== true) {
    const why3 = !s3 ? "ae_segment_setup status gave no sam3 block" : s3.installed !== true ? "SAM 3 is not installed (a person installs it in the panel: settings menu, SAM, tick the SAM 3 licence, Install)" : "SAM 3 is installed but its self-test failed";
    skip(step("a box and a text prompt through SAM 3"), why3);
    return;
  }
  const scene = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: segment sam3 scene",
    expect,
    code: [
      `var c = app.project.items.addComp("W8 Seg3", ${CW}, ${CH}, 1, 1, ${FPS});`,
      `var bg = c.layers.addSolid([0.5, 0.5, 0.5], "Seg Plate", ${CW}, ${CH}, 1);`,
      'try { bg.property("ADBE Effect Parade").addProperty("ADBE Fractal Noise"); } catch (e0) {}',
      'var s = c.layers.addShape(); s.name = "Seg Ellipse";',
      'var g = s.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group").property("ADBE Vectors Group");',
      `g.addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([${2 * RX}, ${2 * RY}]);`,
      'g.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue([0.95, 0.3, 0.1, 1]);',
      'var p = s.property("ADBE Transform Group").property("ADBE Position");',
      `p.setValueAtTime(0, [${FROM.join(", ")}]); p.setValueAtTime(1, [${TO.join(", ")}]);`,
      "p.setInterpolationTypeAtKey(1, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "p.setInterpolationTypeAtKey(2, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "return { comp_id: c.id };",
    ].join("\n"),
  });
  const SG = scene.result?.comp_id;
  if (typeof SG !== "number") {
    check(step("the scene for it"), false, `could not be built: ${why(scene) || brief(scene)}`);
    return;
  }
  const ellipseAt = (f) => ({ cx: FROM[0] + ((TO[0] - FROM[0]) * f) / N, cy: FROM[1] + ((TO[1] - FROM[1]) * f) / N, rx: RX, ry: RY });
  const MID = N / 2;
  const at = ellipseAt(MID);
  const r2 = (v) => Math.round(v * 100) / 100;
  const box = { left: r2(at.cx - RX - 4), top: r2(at.cy - RY - 4), right: r2(at.cx + RX + 4), bottom: r2(at.cy + RY + 4) };
  const timing = (d) => `${d.timing?.helper?.s_per_frame ?? "?"} s a frame (helper), ${d.timing?.helper?.total_s ?? "?"} s in the helper, GPU peak ${d.vram_peak_gb ?? "?"} GB, ${d.device ?? "?"}`;
  /** IoU of the written matte files with the ellipse on five frames spread over the run. */
  const measure = (dir) => {
    const files = listDir(dir).filter(isPng).sort();
    const rows = [...new Set([0, 0.25, 0.5, 0.75, 1].map((u) => Math.round(u * (files.length - 1))))].map((i) => {
      try {
        return { frame: i, iou: ellipseIou(readPng(path.join(dir, files[i])), ellipseAt(i), CW, CH) };
      } catch (e) {
        return { frame: i, iou: null, err: shortErr(e) };
      }
    });
    return { ok: files.length === N && rows.every((r) => typeof r.iou === "number" && r.iou >= SEG_MIN_IOU), note: `${files.length} files; IoU ${rows.map((r) => `${r.frame}: ${r.iou === null ? "unread" : r.iou.toFixed(3)}`).join(", ")}` };
  };

  // ---- a box prompt through SAM 3 ----
  const box3 = await segmentRun({ comp_id: SG, prompts: [{ name: "ellipse", time: MID / FPS, box }], name: "Seg3Box", model: "sam3", max_seconds: 120, wait_s: 0, expect }, expect);
  const d1 = box3.last;
  const m1 = d1.ok === true && d1.state === "written" ? measure(String(d1.objects?.[0]?.folder ?? "")) : { ok: false, note: "not written" };
  check(
    step("a box prompt: the matte is the ellipse (IoU 0.9 or more on 5 frames), the answer names the model that ran"),
    d1.ok === true && d1.state === "written" && d1.model === "sam3" && m1.ok,
    d1.ok === true ? `model ${d1.model} (${d1.model_chosen}); ${m1.note}; ${timing(d1)}; ${box3.seconds} s end to end` : `${[d1.state, d1.error].filter(Boolean).join(" ") || "no answer"}: ${why(d1)}`
  );

  // ---- a text prompt: the first phrase that finds something ----
  const phrases = ["ellipse", "circle", "oval"];
  let found = null;
  for (const text of phrases) {
    const run = await segmentRun({ comp_id: SG, prompts: [{ name: "shape", text }], name: "Seg3Text", max_instances: 4, max_seconds: 120, wait_s: 0, expect }, expect);
    const d = run.last;
    if (d.error === "no_instances") {
      console.log(`INFO  SAM 3 found nothing for "${text}" on the ellipse plate (${timing(d)})`);
      continue;
    }
    found = { text, run, d };
    break;
  }
  if (!found) {
    skip(step('a text prompt on the plate: "ellipse", "circle" and "oval" found no instance'), "the model found nothing (its answer; the text path ran and answered no_instances)");
    return;
  }
  const { text, run, d } = found;
  if (d.state === "needs_choice") {
    check(
      step(`text "${text}" found several instances: needs_choice first, nothing written, every instance listed with a score`),
      d.needs_choice === true &&
        /^NEEDS A CHOICE/.test(String(d.message)) &&
        Array.isArray(d.instances) &&
        d.instances.length > 1 &&
        d.instances.every((i) => typeof i.score === "number" && typeof i.instance === "number") &&
        fs.existsSync(String(d.review_path)),
      `${d.instances?.length} instances ${js(d.instances?.map((i) => [i.instance, i.score]), 120)}; review sheet ${fs.existsSync(String(d.review_path)) ? "written" : "missing"}; ${timing(d)}`
    );
    const again = await segmentRun({ comp_id: SG, prompts: [{ name: "shape", text, select: { mode: "best" } }], name: "Seg3Text", max_instances: 4, max_seconds: 120, wait_s: 0, expect }, expect);
    return reportText(again.last, `${text} + select best`, again);
  }
  return reportText(d, text, run);

  function reportText(done, label, r) {
    const inst = (done.instances ?? []).filter((i) => i.kept);
    const m = done.ok === true && done.state === "written" ? measure(String(done.objects?.[0]?.folder ?? "")) : { ok: false, note: "not written" };
    check(
      step(`text "${label}": one instance kept, its layer written, the matte is the ellipse, the review sheet written`),
      done.ok === true && done.state === "written" && done.model === "sam3" && inst.length === 1 && m.ok && fs.existsSync(String(done.review_path)),
      done.ok === true
        ? `${(done.instances ?? []).length} instance(s) ${js((done.instances ?? []).map((i) => [i.instance, i.score, i.kept]), 100)}; layer ${inst[0]?.layer}; ${m.note}; ${timing(done)}; ${r.seconds} s end to end`
        : `${[done.state, done.error].filter(Boolean).join(" ") || "no answer"}: ${why(done)}`
    );
  }
}

// ---- ae_key (CorridorKey) ----

/** The longest one ae_key run may take, from its first call to its written layers, before the smoke cancels it. */
const CK_MAX_MS = 20 * 60_000;

/** One ae_key run: the first call, then calls with its job_id until the layers are written, it failed, or CK_MAX_MS passed (then it is cancelled). */
async function keyRun(args, expect) {
  const started = Date.now();
  const first = await call("ae_key", args);
  let last = first;
  while (last.ok === true && last.state === "running" && typeof last.job_id === "string" && Date.now() - started < CK_MAX_MS) {
    last = await call("ae_key", { action: "status", job_id: last.job_id, wait_s: 30, expect });
  }
  if (last.ok === true && last.state === "running" && typeof last.job_id === "string") {
    last = await call("ae_key", { action: "cancel", job_id: last.job_id, expect });
  }
  return { first, last, seconds: Math.round((Date.now() - started) / 1000) };
}

/**
 * ae_key (CorridorKey 2.0), live: a green screen plate keyed on this machine's GPU. Only a person installs CorridorKey
 * (the panel: settings menu, AI models, CorridorKey, tick the licence, Install), so without it the step is logged as SKIP
 * with the tool's own refusal (corridorkey_missing) and the smoke test goes on.
 *
 * The plate is the file named by CHROMA_CK_PLATE (a green screen movie or an image sequence's first frame; set by
 * `node qa/corridorkey-live.mjs <plate>`), else a precomp of an orange ellipse moving over a green solid, built here.
 * Checks: the cut-out layer ('<plate> KEY') sits above the plate, which is switched off; the sequence is in the folder the
 * tool names; the receipt matches; the review sheet is written; the picture check's verdict is reported (a fail is the
 * keyer's answer on the plate: it is shown, not hidden).
 */
async function corridorKeyStep(expect) {
  const CW = 640;
  const CH = 360;
  const FPS = 24;
  const step = (what) => `ae_key (${what})`;
  const plateFile = process.env.CHROMA_CK_PLATE ? path.resolve(process.env.CHROMA_CK_PLATE) : null;
  if (plateFile && !fs.existsSync(plateFile)) {
    check(step("the plate named by CHROMA_CK_PLATE"), false, `${plateFile} does not exist`);
    return;
  }
  const code = plateFile
    ? [
        `var io = new ImportOptions(new File(${JSON.stringify(plateFile.replace(/\\/g, "/"))}));`,
        // An image sequence from its first file; a movie as it is (AE refuses a movie imported as a sequence).
        /\.(exr|png|jpe?g|tiff?|dpx|tga|psd)$/i.test(plateFile) ? "try { io.sequence = true; io.forceAlphabetical = false; } catch (e0) {}" : "",
        "var item = app.project.importFile(io);",
        // The comp is made at the plate's size, so the plate fills it centred (a comp resized after the layer is added
        // leaves the layer where it was, off centre).
        `var c = app.project.items.addComp("W8 Key", item.width, item.height, 1, item.duration > 0 ? item.duration : 2, item.frameRate > 0 ? item.frameRate : ${FPS});`,
        "var pl = c.layers.add(item);",
        'pl.name = "Key Plate";',
        "return { comp_id: c.id, w: c.width, h: c.height, fps: c.frameRate };",
      ].join("\n")
    : [
        `var inner = app.project.items.addComp("W8 Key Plate Source", ${CW}, ${CH}, 1, 2, ${FPS});`,
        `inner.layers.addSolid([0.05, 0.75, 0.15], "Green", ${CW}, ${CH}, 1);`,
        'var s = inner.layers.addShape(); s.name = "Subject";',
        'var g = s.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group").property("ADBE Vectors Group");',
        'g.addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([160, 220]);',
        'g.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue([0.9, 0.35, 0.2, 1]);',
        'var p = s.property("ADBE Transform Group").property("ADBE Position");',
        "p.setValueAtTime(0, [220, 180]); p.setValueAtTime(2, [420, 180]);",
        `var c = app.project.items.addComp("W8 Key", ${CW}, ${CH}, 1, 2, ${FPS});`,
        "var pl = c.layers.add(inner);",
        'pl.name = "Key Plate";',
        "return { comp_id: c.id, w: c.width, h: c.height, fps: c.frameRate };",
      ].join("\n");
  const scene = await call("ae_run_jsx", { mutates: true, label: "qa smoke: key scene", expect, code });
  const KC = scene.result?.comp_id;
  if (typeof KC !== "number") {
    check(step("the scene for it"), false, `could not be built: ${why(scene) || brief(scene)}`);
    return;
  }
  const one = await keyRun({ comp_id: KC, layer: { name: "Key Plate" }, outputs: "cutout", range: { start: 0, end: 1 }, max_seconds: 120, wait_s: 0, expect }, expect);
  const d = one.last;
  if (d.error === "corridorkey_missing") {
    skip(step("a green screen plate keyed by CorridorKey"), `CorridorKey is not installed or its self-test did not pass here (${String(d.message ?? "").slice(0, 160)})`);
    return;
  }
  const written = d.ok === true || d.code === "picture_check_failed";
  const layerName = "Key Plate KEY";
  const cut = (d.layers ?? d.write?.layers ?? []).find((l) => l.name === layerName);
  const folder = String(d.key_folder ?? "");
  const files = folder ? listDir(path.join(folder, "cutout")).filter((f) => !f.startsWith(".")) : [];
  check(
    step("a green screen plate: keyed in the background, picked up by its job_id, the cut-out layer written above the plate"),
    written && Boolean(cut) && cut.enabled === true && d.write?.receipt?.matches === true && files.length > 0,
    written
      ? `${d.frames} frames in ${d.seconds ?? "?"} s on ${d.device ?? "?"} (GPU peak ${d.vram_peak_gb ?? "?"} GB), input ${d.input?.mode}; layer ${cut ? `${cut.name} #${cut.index}` : "missing"}; ${files.length} files in ${folder}; receipt ${d.write?.receipt?.matches}; ${one.seconds} s end to end`
      : `${[d.state, d.error ?? d.code].filter(Boolean).join(" ") || "no answer"}: ${why(d)}`
  );
  if (!written) return;
  check(step("the review sheet is written and the picture check says what it saw"), fs.existsSync(String(d.review_path)) && Boolean(d.picture?.verdict), `review ${d.review_path}; picture ${d.picture?.verdict}: ${js((d.picture?.checks ?? []).map((c) => [c.check, c.verdict]), 120)}`);
  const read = await call("ae_run_jsx", {
    mutates: false,
    label: "qa smoke: key read",
    expect,
    code: [
      `var c = app.project.itemByID(${KC});`,
      "var out = { layers: [] };",
      "for (var i = 1; i <= c.numLayers; i++) { var l = c.layer(i); out.layers.push({ index: l.index, name: l.name, enabled: l.enabled === true }); }",
      "return out;",
    ].join("\n"),
  });
  const rows = read.result?.layers ?? [];
  const k = rows.find((l) => l.name === layerName);
  const pl = rows.find((l) => l.name === "Key Plate");
  check(step("read back in After Effects: the cut-out is above the plate and on, the plate is off"), Boolean(k && pl) && k.index < pl.index && k.enabled === true && pl.enabled === false, js(rows, 200));
}

/** Steps that can run by themselves (--only <name>), each given the expect guard of the project named for it. */
const ONLY_STEPS = { segment: segmentStep, "segment-sam3": segmentSam3Step, corridorkey: corridorKeyStep, pictures: pictureChecksStep };

async function main() {
  if (ONLY !== null && !Object.hasOwn(ONLY_STEPS, ONLY)) throw new Error(`--only takes one of: ${Object.keys(ONLY_STEPS).join(", ")} (got "${ONLY}"). Nothing was run.`);
  const client = createClient();
  await assertSafeInitialProject(client);
  await resetQaProject(client);
  await postMcp({
    jsonrpc: "2.0",
    id: ++seq,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "qa-smoke", version: "1" } },
  });

  await learnAskFirst();
  fs.mkdirSync(MEDIA, { recursive: true });
  // --only <step>: that step alone. Its tool needs a saved project, so the empty one is named first (the whole run names
  // its project after the scene, below); the font warm-up and the other scenes are left out.
  if (ONLY !== null) {
    const named = await call("ae_save", { expect: { project_path: "<unsaved>" }, save_as: { path: AEP, overwrite: true } });
    if (named.applied !== true) throw new Error(`Could not name the project for --only ${ONLY} with ae_save save_as: ${why(named) || brief(named)}`);
    await ONLY_STEPS[ONLY]({ project_path: AEP });
    return;
  }
  fs.writeFileSync(path.join(MEDIA, "a.png"), Buffer.from(RED_PNG, "base64"));
  fs.writeFileSync(path.join(MEDIA, "b.png"), Buffer.from(BLUE_PNG, "base64"));
  fs.writeFileSync(CLICKS_WAV, clickWav(120, 4));

  const settings = await call("ae_auto_checkpoint");
  const autoOn = settings.auto_checkpoint?.enabled === true;
  check("ae_auto_checkpoint", settings.applies_to?.length > 0, JSON.stringify(settings.auto_checkpoint));
  // With auto checkpoints off (the user's choice), every write must report "skipped".
  const want = (status) => (autoOn ? status : "skipped");

  // ---------- font warm-up ----------
  // AE 26.3 on a PC with many fonts (PR #19, Windows) opens "Unknown BIB Error. cannot access font" warnings,
  // several times over about 2 minutes, on the first scan of the font list in a session; every later check then
  // failed as "a popup is open". The scan is ours, so the smoke answers those warnings (OK, their only button)
  // while it runs, once, here, instead of letting them land in the middle of other steps.
  {
    const warm = await fontSearchAnsweringWarnings({ action: "search", query: "zz-chroma-no-such-font", page_size: 1 });
    const w = warm.result;
    check(
      "ae_fonts (warm-up: the whole font list is scanned; AE's font warnings are answered)",
      w.available === false || (w.available === true && w.scan_truncated === false && w.total_matches === 0 && warm.leftOpen === 0),
      `${w.scanned ?? 0} fonts in ${w.scan_calls ?? "?"} call(s), ${warm.seconds} s; ${warm.answered} warning(s) answered, ${warm.leftOpen} left open${warm.texts.length ? `: ${warm.texts.join(" | ").slice(0, 160)}` : ""}${notOursNote(warm.notOurs)}${w.available === false ? `; ${w.reason}` : ""}`
    );
  }

  // ---------- scene ----------
  const scene = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: scene",
    expect: { project_path: "<unsaved>" },
    code: [
      'var c = app.project.items.addComp("Smoke", 640, 360, 1, 3, 25);',
      'c.layers.addSolid([0.15, 0.15, 0.18], "BG", 640, 360, 1);',
      'var t = c.layers.addText("Hello"); t.name = "Title";',
      't.property("ADBE Transform Group").property("ADBE Position").setValue([320, 120]);',
      'var d = c.layers.addShape(); d.name = "Dot";',
      'var g = d.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group").property("ADBE Vectors Group");',
      'g.addProperty("ADBE Vector Shape - Ellipse").property("ADBE Vector Ellipse Size").setValue([60, 60]);',
      'g.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue([1, 0.8, 0.1, 1]);',
      'var p = d.property("ADBE Transform Group").property("ADBE Position");',
      // A straight, linear move, so the review has something definite to flag.
      "p.setValueAtTime(0, [80, 240]); p.setValueAtTime(1.5, [560, 240]); p.setValueAtTime(2.5, [560, 300]);",
      "for (var k = 1; k <= 3; k++) p.setInterpolationTypeAtKey(k, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      // An empty comp for ae_skill_run to write into, so the Smoke comp keeps its three layers.
      'var sk = app.project.items.addComp("Skill target", 320, 180, 1, 1, 25);',
      // An empty comp for the 0.4 layer, audio and animation tools, so they leave the Smoke comp alone.
      'var lc = app.project.items.addComp("Layers", 640, 360, 1, 3, 25);',
      // The 120 BPM click track in a comp of its own, for ae_audio_analyze.
      `var wav = app.project.importFile(new ImportOptions(new File(${JSON.stringify(CLICKS_WAV.replace(/\\/g, "/"))})));`,
      'var au = app.project.items.addComp("Audio", 320, 180, 1, 4, 25); au.layers.add(wav);',
      "return { comp_id: c.id, skill_comp_id: sk.id, layers_comp_id: lc.id, audio_comp_id: au.id };",
    ].join("\n"),
  });
  const COMP = scene.result?.comp_id;
  const SKILL_COMP = scene.result?.skill_comp_id;
  const LAYERS_COMP = scene.result?.layers_comp_id;
  const AUDIO_COMP = scene.result?.audio_comp_id;
  if (typeof COMP !== "number") throw new Error("Could not build the smoke scene: " + JSON.stringify(scene));

  // The scene above was a write on an unsaved project, so it took no checkpoint.
  check("ae_run_jsx (unsaved project)", scene.applied === true && scene.checkpoint?.status === "skipped", cpNote(scene));
  // ae_run_jsx now refuses project.save (its safety lint names ae_save), so the untitled project is named with ae_save save_as.
  // overwrite: true, because a second run into the same --dir finds Smoke.aep already there (save_as refuses an existing file otherwise).
  let r = await call("ae_save", { expect: { project_path: "<unsaved>" }, save_as: { path: AEP, overwrite: true } });
  check(
    "ae_save (save_as, untitled project)",
    r.applied === true && r.receipt?.matches !== false && r.previous_project_path === "<unsaved>" && /Smoke\.aep$/i.test(String(r.project_path)) && fs.existsSync(AEP),
    `${path.basename(String(r.project_path))}; ${why(r)}`
  );
  // Without a named project every later write is refused by the guard, so stop here instead of failing hundreds of steps.
  if (r.applied !== true) throw new Error("Could not name the smoke project with ae_save save_as: " + (why(r) || brief(r)));
  const expect = { project_path: AEP };

  // ---------- writes, each with its checkpoint ----------
  const dot = { name: "Dot" };
  const opacity = ["ADBE Transform Group", "ADBE Opacity"];
  r = await call("ae_set_property", { comp_id: COMP, layer: dot, path: opacity, value: 80, expect });
  check("ae_set_property", r.applied && r.receipt?.matches !== false && r.checkpoint?.status === want("created"), cpNote(r));

  // Review, fix with easy_ease, review again: the Dot's keys start out linear.
  r = await call("ae_motion_review", { comp_id: COMP });
  const dotLinear = (r.findings ?? []).filter((f) => f.kind === "linear" && f.severity === "medium" && f.layer.name === "Dot");
  check(
    "ae_motion_review (before)",
    r.ok && dotLinear.length >= 1 && dotLinear.every((f) => f.fix?.tool === "ae_set_keyframe_ease"),
    `${r.counts?.medium} medium, kinds ${Object.keys(r.by_kind ?? {}).join(", ")}`
  );

  r = await call("ae_set_keyframe_ease", { comp_id: COMP, layer: dot, path: ["ADBE Transform Group", "ADBE Position"], ease: "easy_ease", expect });
  check("ae_set_keyframe_ease", r.applied && r.checkpoint?.status === want("reused"), cpNote(r));

  r = await call("ae_motion_review", { comp_id: COMP });
  check("ae_motion_review (after)", r.ok && r.counts?.medium === 0, `${r.counts?.medium} medium, ${r.counts?.low} low`);

  // Ask for an ease the way an agent would: the question comes back to be asked in the chat
  // (never in the panel), with each option's curve; the chosen curve is then applied.
  r = await call("ae_ask_user", {
    question: "QA smoke: which ease?",
    kind: "ease",
    options: [
      { id: "in_out", label: "Ease in-out", curve: [0.42, 0, 0.58, 1] },
      { id: "snappy", label: "Snappy", curve: [0.2, 0, 0, 1] },
    ],
    wait_seconds: 0,
  });
  const askedCurve = r.options?.find((o) => o.id === "in_out")?.curve;
  check(
    "ae_ask_user",
    r.status === "ask_in_chat" && JSON.stringify(askedCurve) === JSON.stringify([0.42, 0, 0.58, 1]) && /question block/.test(String(r.message)) && r.ask_id === undefined,
    `${r.status}, curve ${JSON.stringify(askedCurve)}`
  );

  r = await call("ae_set_keyframe_ease", { comp_id: COMP, layer: dot, path: ["ADBE Transform Group", "ADBE Position"], ease: { curve: askedCurve ?? [0.42, 0, 0.58, 1] }, expect });
  check(
    "ae_set_keyframe_ease (curve)",
    r.applied && r.receipt?.matches === true && r.segments?.length === 2 && r.checkpoint?.status === want("reused"),
    `segments ${JSON.stringify(r.segments)}; ${cpNote(r)}`
  );

  // Effects on the BG: add, switch off, apply a preset from AE's own folder, remove.
  const bg = { name: "BG" };
  r = await call("ae_add_effect", { comp_id: COMP, layer: bg, effect: "ADBE Gaussian Blur 2", params: [{ param: "Blurriness", value: 4 }], expect });
  check("ae_add_effect", r.applied && r.receipt?.matches === true && r.checkpoint?.status === want("reused"), `${r.effect?.name}, ${r.effect?.params?.length} params`);
  r = await call("ae_set_effect", { comp_id: COMP, layer: bg, effect: { index: 1 }, enabled: false, expect });
  check("ae_set_effect", r.applied && r.receipt?.matches === true && r.effect?.enabled === false, `enabled ${r.effect?.enabled}`);
  r = await call("ae_list_presets", { filter: "Colorize", source: "app", limit: 1 });
  const smokePreset = r.presets?.[0]?.path;
  check("ae_list_presets", r.count > 0 && /\.ffx$/i.test(String(smokePreset)), `${r.count} match, ${r.scanned} scanned`);
  r = await call("ae_apply_preset", { comp_id: COMP, layer: bg, preset_path: smokePreset, expect });
  check("ae_apply_preset", r.applied && r.receipt?.matches === true && r.effects_added?.length >= 1, `added ${(r.effects_added ?? []).map((e) => e.name).join(", ")}`);
  r = await call("ae_remove_effect", { comp_id: COMP, layer: bg, effect: { index: 1 }, expect });
  check("ae_remove_effect", r.applied && r.receipt?.matches === true && r.removed?.matchName === "ADBE Gaussian Blur 2", `removed ${r.removed?.name}`);

  // Track the Dot's right edge for a few frames (its middle is flat), then
  // write the track to a null.
  r = await call("ae_track_point", { comp_id: COMP, point: [110, 240], end: 0.4, apply: { null_name: "Smoke Track", expect } });
  check(
    "ae_track_point",
    r.ok && r.frames_tracked === r.frames_requested && r.applied && r.receipt?.matches === true && fs.existsSync(String(r.preview_path)),
    `${r.frames_tracked}/${r.frames_requested} frames, min confidence ${r.min_confidence}, null ${r.null?.name}`
  );
  await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: remove track null",
    expect: { ...expect, comp_id: COMP },
    code: `app.project.itemByID(${COMP}).layer("Smoke Track").remove(); return 0;`,
  });

  // A green screen plate in its own comp: key it, and the check must measure it.
  const plate = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: green plate",
    expect,
    code: [
      'var k = app.project.items.addComp("Smoke Key", 320, 180, 1, 1, 25);',
      'k.layers.addSolid([0.1, 0.72, 0.22], "Screen", 320, 180, 1);',
      'k.layers.addSolid([0.85, 0.65, 0.55], "Subject", 120, 100, 1);',
      'var p = app.project.items.addComp("Smoke Key Test", 320, 180, 1, 1, 25); p.layers.add(k);',
      "return p.id;",
    ].join("\n"),
  });
  r = await call("ae_key_greenscreen", { comp_id: plate.result, layer: { index: 1 }, clip_black: 20, expect });
  check(
    "ae_key_greenscreen",
    r.ok && r.applied && r.receipt?.matches === true && r.screen_detected?.kind === "green" && r.metrics && r.metrics.screen_left_pct < 1,
    `verdict ${r.verdict}, screen left ${r.metrics?.screen_left_pct}%, holes ${r.metrics?.holes_pct}%`
  );

  r = await call("ae_set_text", { comp_id: COMP, layer: { name: "Title" }, text: "Smoke test", style: { fontSize: 40, fillColor: [1, 1, 1] }, expect });
  check("ae_set_text", r.applied && r.checkpoint?.status === want("reused"), cpNote(r));

  r = await call("ae_import_footage", { paths: [path.join(MEDIA, "a.png")], expect });
  const itemId = r.item_ids?.[0];
  check("ae_import_footage", r.applied && typeof itemId === "number" && r.checkpoint?.status === want("reused"), `item ${itemId}; ${cpNote(r)}`);

  r = await call("ae_replace_footage", { item_id: itemId, path: path.join(MEDIA, "b.png"), expect });
  check("ae_replace_footage", r.applied && /b\.png$/i.test(String(r.after_path)) && r.checkpoint?.status === want("reused"), cpNote(r));

  r = await call("ae_render_queue_add", { comp_id: COMP, output_path: path.join(RENDER, "rq_smoke.mov"), expect });
  check("ae_render_queue_add", r.applied && r.checkpoint?.status === want("reused"), `rq index ${r.index}; ${cpNote(r)}`);

  r = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: marker",
    expect: { ...expect, comp_id: COMP },
    code: `var c = app.project.itemByID(${COMP}); c.markerProperty.setValueAtTime(1, new MarkerValue("smoke")); return c.markerProperty.numKeys;`,
  });
  check("ae_run_jsx (write)", r.applied && r.result === 1 && r.checkpoint?.status === want("reused"), cpNote(r));

  // A project skill with two steps (args, prev and results), listed, then run into its own comp.
  r = await call("ae_skill_save", {
    name: "smoke-null",
    description: "Adds a null named from args.",
    steps: ["var c = app.project.itemByID(args.comp_id);\nvar n = c.layers.addNull();\nn.name = args.name;\nreturn n;", 'return prev.name + " " + results.length;'],
    scope: "project",
    overwrite: true,
    args_example: { comp_id: 1, name: "Rig" },
    expect: { project_path: AEP },
  });
  check("ae_skill_save", r.ok && fs.existsSync(path.join(ROOT, "Chroma", "MCP", "skills", "smoke-null", "2.jsx")), (r.files ?? []).join(", "));
  r = await call("ae_skill_list");
  check("ae_skill_list", r.ok && (r.skills ?? []).some((x) => x.name === "smoke-null" && x.scope === "project"), `${r.count} skill(s)`);
  r = await call("ae_skill_run", { name: "smoke-null", args: { comp_id: SKILL_COMP, name: "Rig" }, expect: { ...expect, comp_id: SKILL_COMP } });
  check("ae_skill_run", r.applied && r.value === "Rig 1" && r.receipt?.matches === true && r.checkpoint?.status === want("reused"), cpNote(r));

  // Two copies of the Smoke comp with the title from data, and a 9:16 reframe of it.
  r = await call("ae_build_from_data", {
    template_comp_id: COMP,
    rows: [{ lang: "en", t: "Hello" }, { lang: "tr", t: "Merhaba" }],
    mapping: [{ column: "t", layer: { name: "Title" }, target: "text" }],
    name: "{{template}} {{lang}}",
    expect,
  });
  check("ae_build_from_data", r.applied && r.receipt?.matches === true && r.comps?.length === 2 && r.checkpoint?.status === want("reused"), (r.comps ?? []).map((c) => c.name).join(", "));
  r = await call("ae_reframe", { comp_id: COMP, targets: [{ aspect: "9:16" }], expect });
  const vertical = r.comps?.[0];
  check("ae_reframe", r.applied && r.receipt?.matches === true && vertical?.width === 360 && vertical?.height === 640, `${vertical?.name}, ${(vertical?.outside_safe ?? []).length} outside the safe area`);

  // A still dropped in the asset folder goes into the _Assets bin, once.
  const staged = path.join(ROOT, "Chroma", "MCP", "assets", "stills", "red.png");
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, Buffer.from(RED_PNG, "base64"));
  // The importer judges a file "still being written" by the newest of mtime, ctime and birthtime with a 2 s settle.
  // utimes only moves mtime (ctime and birthtime stay at "now"), so the file has to age for real: wait it out.
  await sleep(2500);
  r = await call("ae_import_assets", { expect: { project_path: AEP } });
  const again = await call("ae_import_assets", { dry_run: true, expect: { project_path: AEP } });
  check("ae_import_assets", r.ok && r.imported?.length === 1 && r.receipt?.matches === true && again.to_import?.length === 0, `${r.imported?.[0]?.name} into ${r.bin}; ${cpNote(r)}`);

  // ---------- 0.4: layers ----------
  // Plate (solid), then MATTE (text) on top, then Ctrl (null) between them, so
  // the matte is not the layer directly above: that needs AE 23's setTrackMatte.
  const LC = LAYERS_COMP;
  r = await call("ae_create_layer", { comp_id: LC, type: "solid", name: "Plate", color: [0.2, 0.4, 0.8], expect });
  check("ae_create_layer (solid)", r.applied && r.receipt?.matches === true && r.layer?.kind === "solid" && r.checkpoint?.status === want("reused"), cpNote(r));
  r = await call("ae_create_layer", { comp_id: LC, type: "text", text: "MATTE", expect });
  check("ae_create_layer (text)", r.applied && r.receipt?.matches === true && r.layer?.text === "MATTE" && r.layer?.index === 1, `${r.layer?.name} #${r.layer?.index}`);
  r = await call("ae_create_layer", { comp_id: LC, type: "null", name: "Ctrl", placement: { below: { name: "MATTE" } }, expect });
  check("ae_create_layer (null, placed)", r.applied && r.receipt?.matches === true && r.layer?.index === 2, `#${r.layer?.index}`);
  r = await call("ae_create_layer", { comp_id: LC, type: "light", name: "Key", light_type: "spot", parent: { name: "Ctrl" }, placement: { bottom: true }, expect });
  check("ae_create_layer (light, parented)", r.applied && r.receipt?.matches === true && r.layer?.lightType === "spot" && r.layer?.parent === 2, `#${r.layer?.index}, parent ${r.layer?.parent}`);
  r = await call("ae_set_track_matte", { comp_id: LC, layer: { name: "Plate" }, matte: { name: "MATTE" }, type: "alpha", expect });
  check(
    "ae_set_track_matte",
    r.applied && r.receipt?.matches === true && r.layer?.trackMatte?.type === "alpha" && r.layer?.trackMatte?.layer?.name === "MATTE",
    `api ${r.api}; ${(r.receipt?.mismatches ?? []).map((m) => m.message).join("; ")}`
  );
  r = await call("ae_set_track_matte", { comp_id: LC, layer: { name: "Plate" }, type: "none", show_matte: true, expect });
  check("ae_set_track_matte (remove)", r.applied && r.receipt?.matches === true && r.layer?.trackMatte?.type === "none", `previous ${r.previous_matte?.name}`);
  r = await call("ae_precompose", { comp_id: LC, layers: [{ name: "MATTE" }, { name: "Plate" }], name: "Smoke Precomp", expect });
  check(
    "ae_precompose",
    r.applied && r.receipt?.matches === true && r.new_comp?.layers?.length === 2 && r.precomp_layer?.index === 1,
    `${r.new_comp?.name}: ${(r.new_comp?.layers ?? []).map((l) => l.name).join(", ")}`
  );

  // ---------- 0.4: markers and cue keys ----------
  r = await call("ae_add_markers", { comp_id: LC, markers: [{ time: 0.5, comment: "one" }, { time: 1, comment: "two", label: 3 }], expect });
  check("ae_add_markers", r.applied && r.receipt?.matches === true && r.added === 2 && r.checkpoint?.status === want("reused"), `${r.numMarkers} markers`);
  r = await call("ae_add_markers", {
    comp_id: LC,
    layer: { name: "Ctrl" },
    transcript: { text: "1\n00:00:00,500 --> 00:00:01,000\nANNA: Hello.\n\n2\n00:00:01,200 --> 00:00:02,000\nBEN: Hi there.\n" },
    expect,
  });
  check("ae_add_markers (transcript)", r.applied && r.receipt?.matches === true && r.added === 2 && r.relative_to === "layer", `${r.numMarkers} on Ctrl`);
  r = await call("ae_get_markers", { comp_id: LC });
  check("ae_get_markers", r.numMarkers === 2 && r.markers?.[1]?.comment === "two" && r.markers?.[1]?.label === 3, JSON.stringify(r.markers?.map((m) => [m.time, m.comment])));
  r = await call("ae_remove_markers", { comp_id: LC, comment_contains: "one", expect });
  check("ae_remove_markers", r.applied && r.receipt?.matches === true && r.removed?.length === 1 && r.numMarkers === 1, `${r.numMarkers} left`);
  r = await call("ae_cue_keys", { comp_id: LC, layer: { name: "Ctrl" }, path: ["ADBE Transform Group", "ADBE Scale"], times: [0.5, 1, 1.5, 2], peak: [120, 120], expect });
  check("ae_cue_keys", r.applied && r.receipt?.matches === true && r.keys_set >= 8, `${r.keys_set} keys, base ${JSON.stringify(r.base)}; ${(r.receipt?.mismatches ?? []).slice(0, 2).map((m) => m.message).join("; ")}`);

  // ---------- 0.4: keyframes, roving, rest bounds ----------
  const SCALE = ["ADBE Transform Group", "ADBE Scale"];
  const POS = ["ADBE Transform Group", "ADBE Position"];
  r = await call("ae_get_keyframes", { comp_id: LC, layer: { name: "Ctrl" }, path: SCALE });
  check("ae_get_keyframes", r.numKeys >= 8 && r.keys?.[1]?.in?.name === "easy ease", `${r.numKeys} keys; key 2 in: ${r.keys?.[1]?.in?.name}`);
  r = await call("ae_remove_keyframes", { comp_id: LC, layer: { name: "Ctrl" }, path: SCALE, start: 1.4, expect });
  check("ae_remove_keyframes (range)", r.applied && r.receipt?.matches === true && r.removed?.length >= 3, `${r.removed?.length} removed, ${r.numKeys} left`);
  r = await call("ae_remove_keyframes", { comp_id: LC, layer: { name: "Ctrl" }, path: SCALE, all: true, static_value_at: 0, expect });
  check("ae_remove_keyframes (all)", r.applied && r.receipt?.matches === true && r.numKeys === 0, `kept ${JSON.stringify(r.static_value)}`);

  // A linear move through a middle key: the review's fix eases the ends and roves the middle.
  await call("ae_create_layer", { comp_id: LC, type: "solid", name: "Mover", color: [1, 0.5, 0], width: 80, height: 80, expect });
  await call("ae_set_property", {
    comp_id: LC,
    layer: { name: "Mover" },
    path: POS,
    keyframes: [
      { time: 0, value: [100, 180], interp: "linear" },
      { time: 1, value: [320, 180], interp: "linear" },
      { time: 2, value: [540, 180], interp: "linear" },
    ],
    expect,
  });
  r = await call("ae_motion_review", { comp_id: LC });
  const moverLinear = (r.findings ?? []).find((f) => f.kind === "linear" && f.layer?.name === "Mover");
  check("ae_motion_review (roving fix)", moverLinear?.fix?.args?.rove_between === true, String(moverLinear?.message ?? JSON.stringify(r.by_kind)));
  if (moverLinear?.fix) {
    r = await call("ae_set_keyframe_ease", moverLinear.fix.args);
    check("ae_set_keyframe_ease (rove_between)", r.applied && r.receipt?.matches === true && JSON.stringify(r.result?.roving) === "[2]", `roving ${JSON.stringify(r.result?.roving)}`);
  }
  r = await call("ae_motion_review", { comp_id: LC });
  const moverLeft = (r.findings ?? []).filter((f) => f.layer?.name === "Mover" && f.severity === "medium");
  check("ae_motion_review (after roving)", r.ok && moverLeft.length === 0, `${moverLeft.length} medium on Mover: ${moverLeft.map((f) => f.kind).join(",")}`);

  // A box that comes to rest half past the right edge.
  await call("ae_create_layer", { comp_id: LC, type: "solid", name: "Edge", color: [0.2, 1, 0.4], width: 100, height: 100, expect });
  await call("ae_set_property", { comp_id: LC, layer: { name: "Edge" }, path: POS, keyframes: [{ time: 0, value: [320, 300] }, { time: 1, value: [640, 300] }], expect });
  r = await call("ae_motion_review", { comp_id: LC });
  const edgeCut = (r.findings ?? []).find((f) => f.kind === "cut_off" && f.layer?.name === "Edge");
  check("ae_motion_review (rest bounds)", Boolean(edgeCut) && edgeCut.suggested_shift?.[0] < 0, String(edgeCut?.message ?? JSON.stringify(r.bounds_unchecked ?? r.by_kind)));

  // ---------- ae_plan: read before a task; questions follow the panel's Ask first (off by default) ----------
  {
    // The setting is switched here and put back to what the run found (restoreAskFirst), also when a step throws or the run is stopped.
    const wasOn = await readAskFirst();
    const canSwitch = wasOn !== null && ASK_FIRST.original === wasOn;
    try {
      if (!canSwitch) {
        skip("ae_plan (Ask first off and on)", "the panel's Ask first setting could not be read, so the smoke does not switch it");
        throw new SkipBlock();
      }
      if (wasOn) await setAskFirst(false);
      r = await call("ae_plan", { request: "make the edge box bounce in", intent: "animate", comp_id: LC, layers: ["Edge"] });
      check(
        "ae_plan (Ask first off: no question, the defaults as assumptions, a plan of real tools)",
        r.ok === true && r.ask_first === false && Array.isArray(r.questions) && r.questions.length === 0 && r.assumptions?.length > 0 && r.understood?.comp?.id === LC && r.understood?.layers?.[0]?.name === "Edge" && r.plan?.some((x) => x.tool === "ae_set_keyframe_ease"),
        `${r.assumptions?.length} assumption(s): ${(r.assumptions ?? []).map((x) => `${x.id}=${x.assumed}`).join(", ")}; plan ${(r.plan ?? []).map((x) => x.tool).join(" > ")}`
      );
      const on = await postMcp({ ask_first: true }, "/admin/plan");
      r = await call("ae_plan", { request: "make the edge box bounce in", intent: "animate", comp_id: LC, layers: ["Edge"] });
      const qs = r.questions ?? [];
      check(
        "ae_plan (Ask first on, switched like the panel button: questions with options from the comp)",
        on?.ask_first === true && r.ask_first === true && qs.some((q) => q.id === "duration" && q.options?.length === 3) && qs.some((q) => q.id === "feel" && q.kind === "ease"),
        `${qs.length} question(s): ${qs.map((q) => q.id).join(", ")}`
      );
      const answers = Object.fromEntries(qs.map((q) => [q.id, q.default]));
      r = await call("ae_plan", { request: "make the edge box bounce in", intent: "animate", comp_id: LC, layers: ["Edge"], answers });
      check("ae_plan (the answers close the questions)", r.ok === true && (r.questions ?? []).length === 0 && Object.keys(r.answered ?? {}).length === qs.length, JSON.stringify(r.answered));
    } catch (e) {
      if (!(e instanceof SkipBlock)) throw e;
    } finally {
      await restoreAskFirst();
    }
  }

  // ---------- 0.4: reads ----------
  r = await call("ae_comp_tree", {});
  const layersNode = (r.comps ?? []).find((c) => c.name === "Layers");
  check("ae_comp_tree", layersNode?.contains === 1 && (r.unused ?? []).some((c) => c.name === "Skill target"), `${r.num_comps} comps, unused ${(r.unused ?? []).map((c) => c.name).join(", ")}`);
  r = await call("ae_comp_tree", { comp_id: LC });
  check("ae_comp_tree (one comp)", r.contains?.[0]?.name === "Smoke Precomp", JSON.stringify(r.contains?.map((n) => n.name)));
  r = await call("ae_fonts", {});
  check("ae_fonts", r.text_layers >= 2 && r.fonts?.length >= 1 && typeof r.missing_known === "boolean", `${(r.fonts ?? []).map((f) => `${f.font}${f.missing ? " (missing)" : ""}`).join(", ")}`);
  r = await call("ae_get_project", { type: "comp", sort: "name", limit: 2 });
  check("ae_get_project (paged)", r.items?.length === 2 && r.total >= 5 && r.next_offset === 2, `${r.total} comps; ${(r.items ?? []).map((i) => i.name).join(", ")}`);
  r = await call("ae_get_comp", { comp_id: LC, limit: 1 });
  check("ae_get_comp (paged)", r.layers?.length === 1 && r.next_offset === 1, `${r.numLayers} layers, next ${r.next_offset}`);

  // ---------- 0.4: shapes, Essential Graphics, templates, versions, batch ----------
  await call("ae_create_layer", { comp_id: LC, type: "shape", name: "Art", expect });
  r = await call("ae_shape", {
    comp_id: LC,
    layer: { name: "Art" },
    add: [
      { type: "rect", name: "Card", size: [200, 120], roundness: 12, fill: { color: [0, 0.5, 1] }, stroke: { color: [1, 1, 1], width: 4 } },
      { type: "polygon", name: "Hex", points: 6, outer_radius: 60, fill: { color: [1, 0.8, 0] } },
    ],
    expect,
  });
  check("ae_shape", r.applied && r.receipt?.matches === true && r.contents?.length === 2, `${(r.contents ?? []).map((c) => `${c.name}: ${(c.items ?? []).map((i) => i.kind).join("+")}`).join("; ")}`);

  r = await call("ae_render_templates", {});
  check("ae_render_templates", r.render_settings?.length > 0 && r.output_modules?.length > 0 && typeof r.audio_template_found === "boolean", `${r.source}; AIFF 48kHz ${r.audio_template_found ? "found" : "missing"}`);
  const audioTemplate = r.audio_template_found === true; // ae_loudness_check on a comp renders audio with it

  // The precomp made earlier from MATTE and Plate becomes a template; its layer in Layers gets an override.
  const PRE = (await call("ae_get_project", { type: "comp", name_contains: "Smoke Precomp" })).items?.[0]?.id;
  r = await call("ae_set_essential_graphics", { comp_id: PRE, action: "add", layer: { name: "MATTE" }, path: ["ADBE Transform Group", "ADBE Opacity"], name: "Matte opacity", expect });
  check("ae_set_essential_graphics (add)", r.applied && r.receipt?.matches === true, `${r.essential_graphics?.controllers?.length} controllers`);
  r = await call("ae_set_essential_graphics", { comp_id: PRE, action: "template_name", name: "Smoke Template", expect });
  check("ae_set_essential_graphics (name)", r.applied && r.receipt?.matches === true, String(r.essential_graphics?.template_name));
  r = await call("ae_set_essential_graphics", { comp_id: LC, action: "set_override", layer: { name: "Smoke Precomp" }, name: "Matte opacity", value: 50, expect });
  check("ae_set_essential_graphics (override)", r.applied && r.receipt?.matches === true, JSON.stringify(r.essential_graphics?.overrides));
  r = await call("ae_get_essential_graphics", { comp_id: LC, layer: { name: "Smoke Precomp" } });
  check("ae_get_essential_graphics", r.overrides?.[0]?.value === 50, JSON.stringify(r.overrides));

  r = await call("ae_batch_set", {
    comp_id: LC,
    ops: [
      { layer: { name: "Mover" }, path: ["ADBE Transform Group", "ADBE Opacity"], value: 60 },
      { layer: { name: "Edge" }, path: ["ADBE Transform Group", "ADBE Opacity"], expression: "50 + 50 * Math.sin(time * 4)" },
      { layer: { name: "Art" }, path: ["ADBE Transform Group", "ADBE Rotate Z"], keyframes: [{ time: 0, value: 0 }, { time: 2, value: 90 }] },
    ],
    expect,
  });
  check("ae_batch_set", r.ok && r.done === 3 && r.matches === true, `${r.chunks?.length} chunk(s); ${(r.mismatches ?? []).slice(0, 2).map((m) => m.message).join("; ")}`);

  // A still with two versions on disk: import v001, then version up.
  fs.writeFileSync(path.join(MEDIA, "tile_v001.png"), Buffer.from(RED_PNG, "base64"));
  fs.writeFileSync(path.join(MEDIA, "tile_v002.png"), Buffer.from(BLUE_PNG, "base64"));
  const tile = await call("ae_import_footage", { paths: [path.join(MEDIA, "tile_v001.png")], expect });
  const tileId = tile.item_ids?.[0];
  r = await call("ae_version_footage", { item_ids: [tileId] });
  check("ae_version_footage (report)", r.outdated === 1 && r.items?.[0]?.latest === 2, `item ${tileId}: v${r.items?.[0]?.current} -> v${r.items?.[0]?.latest}`);
  r = await call("ae_version_footage", { item_ids: [tileId], update: true, expect });
  check("ae_version_footage (update)", r.applied && r.receipt?.matches === true && Boolean(r.log_path), `${path.basename(String(r.items?.[0]?.target))}, log ${path.basename(String(r.log_path))}`);

  // ---------- 0.4: masks, text animators, layout, purge, house style ----------
  r = await call("ae_mask", { comp_id: LC, layer: { name: "Mover" }, add: [{ name: "Round", shape: "ellipse", box: [0, 0, 80, 80], feather: [6, 6] }], expect });
  check("ae_mask (add)", r.applied && r.receipt?.matches === true && r.masks?.[0]?.vertices === 4, JSON.stringify(r.masks?.[0]?.box));
  r = await call("ae_mask", { comp_id: LC, layer: { name: "Mover" }, set: [{ mask: { name: "Round" }, mode: "subtract", inverted: true }], expect });
  check("ae_mask (set)", r.applied && r.receipt?.matches === true && r.masks?.[0]?.mode === "subtract", `${r.masks?.[0]?.mode}, inverted ${r.masks?.[0]?.inverted}`);

  await call("ae_create_layer", { comp_id: LC, type: "text", text: "Reveal me", name: "Reveal", expect });
  r = await call("ae_text_animator", {
    comp_id: LC,
    layer: { name: "Reveal" },
    properties: { opacity: 0, position: [0, 30, 0] },
    selector: { based_on: "characters", shape: "ramp_up" },
    reveal: { from: 0, to: 100, start_time: 0, duration: 1.5 },
    expect,
  });
  check("ae_text_animator", r.applied && r.receipt?.matches === true, `${(r.animator?.properties ?? []).map((p) => p.matchName).join(", ")}; ${(r.receipt?.mismatches ?? []).slice(0, 2).map((m) => m.message).join("; ")}`);

  for (const n of ["Box1", "Box2", "Box3"]) await call("ae_create_layer", { comp_id: LC, type: "solid", name: n, width: 40, height: 40, color: [0.9, 0.9, 0.9], expect });
  await call("ae_batch_set", {
    comp_id: LC,
    ops: [80, 200, 520].map((x, i) => ({ layer: { name: `Box${i + 1}` }, path: ["ADBE Transform Group", "ADBE Position"], value: [x, 260] })),
    expect,
  });
  r = await call("ae_align", { comp_id: LC, layers: [{ name: "Box1" }, { name: "Box2" }, { name: "Box3" }], distribute: "horizontal", expect });
  check("ae_align (distribute)", r.applied && r.receipt?.matches === true, (r.moved ?? []).map((m) => `${m.name} ${Math.round(m.delta?.[0])}`).join(", "));
  r = await call("ae_align", { comp_id: LC, layers: [{ name: "Box1" }, { name: "Box2" }, { name: "Box3" }], align: "top", to: "title_safe", expect });
  check("ae_align (top, title safe)", r.applied && r.receipt?.matches === true && Math.abs((r.layers?.[0]?.rect?.[1] ?? 0) - 36) < 0.6, JSON.stringify(r.layers?.map((l) => l.rect?.map((v) => Math.round(v)))));

  r = await call("ae_purge_unused", {});
  const purgeable = r.count;
  check("ae_purge_unused (list)", r.dry_run === true && purgeable >= 1, (r.items ?? []).map((i) => `${i.name} (${i.kind})`).join(", "));
  r = await call("ae_purge_unused", { kinds: ["footage"], apply: true, expect });
  check("ae_purge_unused (apply)", r.applied && r.receipt?.matches === true && (r.removed ?? []).length >= 1, `${(r.removed ?? []).length} removed`);

  r = await call("ae_house_style_check", { comp_id: LC, brand_colors: ["#3399ff", "#ffcc00"], fonts: ["Arial"], min_font_size: 10 });
  check("ae_house_style_check", r.ok && Array.isArray(r.findings) && r.checked?.text >= 1, `${r.counts?.medium} medium, ${r.counts?.low} low: ${[...new Set((r.findings ?? []).map((f) => f.kind))].join(", ")}`);

  // ======================================================================
  // Waves 1-3 (149 tools in all, 69 of them new). NONE of these steps has run in a live After Effects yet;
  // the arguments and checks come from the tools' zod schemas and results. Expect to adjust some on the first run.
  // Each group works in a scratch comp of its own, so the Smoke, Layers and Audio comps keep what the later checks read.
  // ======================================================================
  const wave = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: waves 1-3 scene",
    expect,
    code: [
      "function mk(n, w, h, d) { return app.project.items.addComp(n, w, h, 1, d, 25); }",
      "var ids = {};",
      // Work: four solids for the stagger, rig, fit text and path tools (8 s so captions-style timing fits).
      'var wk = mk("Wave Work", 640, 360, 8); ids.work = wk.id;',
      'for (var i = 1; i <= 4; i++) { var s = wk.layers.addSolid([0.2 * i, 0.5, 0.9 - 0.2 * i], "Row" + i, 60, 60, 1); s.property("ADBE Transform Group").property("ADBE Position").setValue([100 * i, 200]); }',
      'var cp = mk("Wave Captions", 640, 360, 8); ids.caps = cp.id;',
      // A 4 s comp used as a precomp layer "Clip": the time remap tools need a layer with a source length.
      'var rs = mk("Wave Remap Src", 320, 180, 4); rs.layers.addSolid([0.9, 0.4, 0.1], "Src", 320, 180, 1); ids.remap_src = rs.id;',
      'var rm = mk("Wave Remap", 640, 360, 8); var clip = rm.layers.add(rs); clip.name = "Clip"; ids.remap = rm.id;',
      'var cm = mk("Wave Cam", 640, 360, 4); cm.layers.addSolid([0.2, 0.4, 0.8], "CamPlate", 640, 360, 1); ids.cam = cm.id;',
      // Two text layers that overlap, on a dark plate.
      'var lg = mk("Wave Legibility", 640, 360, 4); ids.leg = lg.id;',
      'lg.layers.addSolid([0.1, 0.1, 0.12], "Leg BG", 640, 360, 1);',
      'var la = lg.layers.addText("Legibility check"); la.name = "Leg A";',
      'var lb = lg.layers.addText("Overlap"); lb.name = "Leg B";',
      'la.property("ADBE Transform Group").property("ADBE Position").setValue([320, 170]);',
      'lb.property("ADBE Transform Group").property("ADBE Position").setValue([330, 180]);',
      'var vc = mk("Wave Variants", 640, 360, 4); ids.vars = vc.id;',
      'var v1 = vc.layers.addSolid([1, 0.6, 0.1], "V1", 80, 80, 1); var v2 = vc.layers.addSolid([0.1, 0.6, 1], "V2", 80, 80, 1);',
      'v1.property("ADBE Transform Group").property("ADBE Position").setValue([200, 180]);',
      'v2.property("ADBE Transform Group").property("ADBE Position").setValue([440, 180]);',
      'var ma = mk("MC A", 320, 180, 2); ma.layers.addSolid([1, 1, 1], "Mover", 40, 40, 1); ids.mca = ma.id;',
      'var mb = mk("MC B", 320, 180, 2); mb.layers.addSolid([1, 1, 1], "Mover", 40, 40, 1); ids.mcb = mb.id;',
      // Layer ops: four plain solids and one locked one on top.
      'var po = mk("Wave Ops", 640, 360, 4); ids.ops = po.id;',
      'for (var j = 1; j <= 4; j++) po.layers.addSolid([0.5, 0.5, 0.5], "Op" + j, 80, 80, 1);',
      'var lk = po.layers.addSolid([0.9, 0.2, 0.2], "Op Lock", 80, 80, 1); lk.locked = true;',
      "return ids;",
    ].join("\n"),
  });
  const W = wave.result ?? {};
  if (typeof W.work !== "number") throw new Error("Could not build the waves 1-3 scene: " + brief(wave));
  const TR = "ADBE Transform Group";
  const ROT = [TR, "ADBE Rotate Z"];
  let ramPurgeAvailable = null; // from ae_memory_status: PurgeTarget.ALL_MEMORY_CACHES needs AE 24.3+

  // ---------- wave 1: session ----------
  r = await call("ae_session_changes", { rebase: true });
  if (r.tracking_enabled === false) skip("ae_session_changes (rebase)", "session tracking is off on this server (tracking_enabled is false)");
  else check("ae_session_changes (rebase)", r.rebased === true && !r.__isError, `baseline ${r.baseline ? "taken" : "none (session tracking off?)"}`);

  // ---------- wave 1: ae_comp_settings, ae_get_comp_settings ----------
  {
    const cs0 = await call("ae_get_comp_settings", { comp_id: W.work });
    const g0 = cs0.guide_count;
    check("ae_get_comp_settings", typeof g0 === "number" && cs0.comp_id === W.work && cs0.width === 640, `${g0} guide(s), motion blur ${cs0.motion_blur}, unreadable ${(cs0.unreadable ?? []).join(",") || "none"}`);
    r = await call("ae_comp_settings", {
      comp_id: W.work,
      expect,
      settings: { motion_blur: !cs0.motion_blur, shutter_angle: 180, motion_blur_samples: 16, motion_blur_adaptive_limit: 128, work_area: { start: 0, duration: Math.min(1, cs0.duration ?? 1) } },
      guides: [
        { action: "add", orientation: "vertical", position: 400 },
        { action: "add", orientation: "horizontal", position: 300 },
        { action: "set", index: g0, position: 420 },
        { action: "remove", index: g0 + 1 },
      ],
    });
    check("ae_comp_settings", okWrite(r), why(r));
    r = await call("ae_get_comp_settings", { comp_id: W.work, match: { width: 640, height: 360, fps: 25 } });
    check("ae_get_comp_settings (guides, brief match)", r.guide_count === g0 + 1 && r.match?.ok === true, `${r.guide_count} guide(s); differences ${JSON.stringify(r.match?.differences)}`);
    // Put the switches and the work area back, remove the guide that is left.
    r = await call("ae_comp_settings", {
      comp_id: W.work,
      expect,
      settings: {
        motion_blur: cs0.motion_blur,
        shutter_angle: cs0.shutter_angle,
        motion_blur_samples: cs0.motion_blur_samples,
        motion_blur_adaptive_limit: cs0.motion_blur_adaptive_limit,
        work_area: cs0.work_area,
      },
      guides: [{ action: "remove", index: g0 }],
    });
    check("ae_comp_settings (restore)", okWrite(r), why(r));
  }

  // ---------- wave 1: ae_multi_comp_apply (two small comps; Smoke itself is not touched) ----------
  {
    const op = { tool: "ae_set_property", args: { layer: { name: "Mover" }, path: [TR, "ADBE Opacity"], value: 50 } };
    r = await call("ae_multi_comp_apply", { op, name_pattern: "^MC (A|B)$", dry_run: true, expect });
    check("ae_multi_comp_apply (dry run)", r.ok && r.dry_run === true && r.would_run === 2 && r.would_fail === 0, brief(r));
    r = await call("ae_multi_comp_apply", { op, name_pattern: "^MC (A|B)$", fingerprints: true, pause_ms: 100, expect });
    check("ae_multi_comp_apply (run)", r.ok && r.state === "done" && r.summary?.ok === 2, brief(r.summary));
    check("ae_multi_comp_apply (undo note)", /step/.test(r.undo_note ?? ""), String(r.undo_note ?? "no undo_note").slice(0, 100));
    const job = r.job_id;
    r = await call("ae_multi_comp_apply", { resume_job_id: job, expect });
    check("ae_multi_comp_apply (resume a done job)", r.state === "done" && r.summary?.pending === 0, brief(r.summary));
    r = await call("ae_multi_comp_apply", { op: { tool: "ae_set_property", args: { layer: { name: "No Such Layer" }, path: [TR, "ADBE Opacity"], value: 10 } }, name_pattern: "^MC (A|B)$", expect });
    check("ae_multi_comp_apply (missing layer is skipped)", r.summary?.skipped === 2 && r.summary?.failed === 0, brief(r.summary));
    r = await call("ae_multi_comp_apply", { op: { tool: "ae_set_property", args: { layer: { index: 1 }, path: [TR, "ADBE Opacity"], value: 10 } }, name_pattern: "^MC (A|B)$", expect });
    check("ae_multi_comp_apply (index selector refused for 2 comps)", refused(r), why(r).slice(0, 120));
  }

  // ---------- wave 1: ae_layer_ops (Wave Ops comp: Op Lock on top, then Op4..Op1) ----------
  {
    const ops = (args) => call("ae_layer_ops", { comp_id: W.ops, expect, ...args });
    const ops4 = [{ name: "Op1" }, { name: "Op2" }, { name: "Op3" }, { name: "Op4" }];
    r = await ops({ action: "reorder", layers: [{ name: "Op1" }], move_to: "beginning", dry_run: true });
    check("ae_layer_ops (dry run)", r.dry_run === true && !r.__isError, brief(r.stack ?? r));
    r = await ops({ action: "parent", layers: [{ name: "Op2" }], parent: { name: "Op1" } });
    check("ae_layer_ops (parent)", okWrite(r) && typeof r.parent_id === "number", why(r));
    r = await ops({ action: "parent", layers: [{ name: "Op2" }], unparent: true });
    check("ae_layer_ops (unparent)", okWrite(r), why(r));
    r = await ops({ action: "reorder", layers: [{ name: "Op1" }], move_to: "beginning" });
    check("ae_layer_ops (reorder)", okWrite(r), why(r));
    r = await ops({ action: "sort", layers: ops4, sort_by: "name" });
    check("ae_layer_ops (sort)", okWrite(r), why(r));
    r = await ops({ action: "trim", layers: [{ name: "Op3" }], start_time: 0.5, in_point: 0.75, out_point: 2.5 });
    check("ae_layer_ops (trim: start, in and out)", okWrite(r), why(r));
    r = await ops({ action: "switches", layers: [{ name: "Op2" }, { name: "Op3" }], shy: true, label_color: 5, blend_mode: "screen" });
    check("ae_layer_ops (switches)", okWrite(r), why(r));
    r = await ops({ action: "rename", layers: [{ name: "Op1" }], find: "Op1", replace: "First" });
    check("ae_layer_ops (rename)", okWrite(r) && r.renames?.length === 1, why(r));
    r = await ops({ action: "delete", layers: [{ name: "Op Lock" }] });
    check("ae_layer_ops (delete of a locked layer is refused)", refused(r), why(r).slice(0, 120));
    r = await ops({ action: "delete", layers: [{ name: "Op Lock" }], unlock_locked: true });
    check("ae_layer_ops (delete, unlock_locked)", okWrite(r) && r.deleted_total === 1 && Array.isArray(r.unlocked), why(r));
    // Into another comp first (so "Op4" is still one name), then in place.
    r = await ops({ action: "duplicate", layers: [{ name: "Op4" }], to_comp_id: W.mcb });
    check("ae_layer_ops (duplicate into another comp)", okWrite(r), why(r));
    r = await ops({ action: "duplicate", layers: [{ name: "Op4" }], count: 2 });
    check("ae_layer_ops (duplicate in place)", okWrite(r) && r.duplicates_total === 2, why(r));
  }

  // ---------- wave 2: captions (Wave Captions, 25 fps, 8 s) ----------
  {
    const srt = "1\n00:00:00,400 --> 00:00:02,000\nHello there friends\n\n2\n00:00:03,200 --> 00:00:04,400\nSecond caption here\n";
    const words = JSON.stringify({
      words: [
        { text: "Hello", start: 0.4, end: 0.8, type: "word" },
        { text: "there", start: 0.8, end: 1.2, type: "word" },
        { text: "friends.", start: 1.2, end: 1.8, type: "word" },
        { text: "Second", start: 3.2, end: 3.6, type: "word" },
        { text: "caption", start: 3.6, end: 4.0, type: "word" },
        { text: "here", start: 4.0, end: 4.4, type: "word" },
      ],
    });
    const hl = { color: [1, 0.8, 0] };
    r = await call("ae_captions_plan", { transcript: { text: srt }, frame_rate: 25 });
    check("ae_captions_plan", r.count === 2 && r.estimated_word_times === true, `${r.count} captions; ${(r.warnings ?? []).length} warning(s)`);
    r = await call("ae_captions", { comp_id: W.caps, transcript: { text: words }, highlight: hl, box: {}, style: { font_size: 60 }, expect });
    check("ae_captions", okWrite(r) && r.count === 2 && r.created?.length >= 2, `${r.created?.length} layers created; outside safe ${JSON.stringify(r.outside_safe)}; ${why(r)}`);
    r = await call("ae_captions_read", { comp_id: W.caps });
    check("ae_captions_read", r.total_captions === 2 && r.captions?.[0]?.highlight?.present === true, `${r.total_captions} captions`);
    check("ae_captions_read (box expressions)", (r.boxes ?? []).every((b) => (b.expression_errors ?? []).length === 0), `${(r.boxes ?? []).length} box(es)`);
    r = await call("ae_captions", { comp_id: W.caps, transcript: { text: words, to_s: 3 }, highlight: hl, box: {}, style: { font_size: 60 }, expect });
    check("ae_captions (re-run updates by name, drops the stale one)", okWrite(r) && (r.updated ?? []).includes("Caption 001") && (r.removed ?? []).includes("Caption 002"), `updated ${JSON.stringify(r.updated)}, removed ${JSON.stringify(r.removed)}; ${why(r)}`);
    r = await call("ae_captions", { comp_id: W.caps, name_prefix: "Hold", mode: "single", transcript: { text: words }, highlight: { color: [0, 1, 1] }, expect });
    check("ae_captions (single layer, hold keys)", okWrite(r), why(r));
    r = await call("ae_captions_read", { comp_id: W.caps, mode: "single", name_prefix: "Hold" });
    check("ae_captions_read (single)", r.captions?.length === 1, `${r.captions?.[0]?.numKeys} Source Text keys`);
    // A continuation chunk: number 3 on, remove_stale must not touch 1 and 2.
    r = await call("ae_captions", { comp_id: W.caps, first_number: 3, remove_stale: true, transcript: { text: "1\n00:00:05,000 --> 00:00:06,000\nChunk three\n" }, expect });
    check("ae_captions (continuation from number 3)", okWrite(r) && (r.removed ?? []).length === 0, `created ${JSON.stringify(r.created)}; ${why(r)}`);
    r = await call("ae_captions_read", { comp_id: W.caps, from_number: 3, to_number: 3 });
    check("ae_captions_read (from_number, to_number)", r.captions?.length === 1, `${r.captions?.length} caption(s)`);
  }

  // ---------- wave 2: fit text (Wave Work) ----------
  {
    r = await call("ae_create_layer", { comp_id: W.work, type: "text", name: "FitTitle", text: "A VERY LONG TITLE THAT WILL NOT FIT THE BOX", expect });
    check("ae_create_layer (text for fitting)", okWrite(r), why(r));
    const fitLayer = [{ name: "FitTitle" }];
    r = await call("ae_measure_text", { comp_id: W.work, layers: fitLayer, max_width: 300 });
    check("ae_measure_text (overflow)", r.layers?.[0]?.fits === false && r.layers?.[0]?.bounds?.width > 300, `width ${r.layers?.[0]?.bounds?.width}, size ${r.layers?.[0]?.fontSize}`);
    r = await call("ae_fit_text", { comp_id: W.work, layers: fitLayer, max_width: 300, dry_run: true, expect });
    check("ae_fit_text (dry run)", r.dry_run === true && r.layers?.[0]?.plan?.status === "resize", JSON.stringify(r.layers?.[0]?.plan));
    r = await call("ae_fit_text", { comp_id: W.work, layers: fitLayer, max_width: 300, expect });
    check("ae_fit_text (size)", r.ok && r.applied === true && r.all_fit === true && r.receipt?.matches !== false, `${r.passes?.length} pass(es); ${JSON.stringify((r.layers ?? []).map((l) => [l.status, l.from_size, l.to_size]))}`);
    r = await call("ae_measure_text", { comp_id: W.work, layers: fitLayer, max_width: 300 });
    check("ae_measure_text (fits now)", r.layers?.[0]?.fits === true, `width ${r.layers?.[0]?.bounds?.width}`);
    r = await call("ae_fit_text", { comp_id: W.work, layers: fitLayer, mode: "live", max_width: 200, dry_run: true, expect });
    check("ae_fit_text (live, dry run)", r.dry_run === true && Array.isArray(r.would), JSON.stringify(r.would));
    r = await call("ae_fit_text", { comp_id: W.work, layers: fitLayer, mode: "live", max_width: 200, expect });
    check("ae_fit_text (live expression)", okWrite(r), why(r));
    r = await call("ae_fit_text", { comp_id: W.work, layers: fitLayer, mode: "unlive", expect });
    check("ae_fit_text (unlive)", okWrite(r), why(r));
    r = await call("ae_text_backdrop", { comp_id: W.work, layer: fitLayer[0], padding: [20, 10], expect });
    check("ae_text_backdrop", okWrite(r), `${r.backdrop?.kind ?? "no backdrop"}; ${why(r)}`);
    r = await call("ae_set_text", { comp_id: W.work, layer: fitLayer[0], ranges: [{ match: "LONG", style: { fauxBold: true, fillColor: [1, 0, 0] } }], expect });
    check("ae_set_text (ranges)", okWrite(r), why(r));
  }

  // ---------- wave 2: stagger (Row1 to Row3 in Wave Work) ----------
  {
    const rows = [{ name: "Row1" }, { name: "Row2" }, { name: "Row3" }];
    const OP = [TR, "ADBE Opacity"];
    r = await call("ae_batch_set", {
      comp_id: W.work,
      ops: rows.map((l) => ({ layer: l, path: OP, keyframes: [{ time: 0, value: 0 }, { time: 1, value: 100 }] })),
      expect,
    });
    check("ae_batch_set (opacity keys for the stagger)", r.ok && r.done === 3, `${r.done} done`);
    r = await call("ae_stagger", { comp_id: W.work, layers: rows, step: 0.2, order: "center_out", dry_run: true, expect });
    check("ae_stagger (dry run)", r.dry_run === true && r.layers?.length === 3, `${r.layers?.length} layer(s) planned`);
    r = await call("ae_stagger", { comp_id: W.work, layers: rows, step: 0.2, order: "stack", expect });
    check("ae_stagger (layers)", okWrite(r), why(r));
    const keysArgs = { comp_id: W.work, mode: "keys", layers: rows, property_path: OP, total: 0.6, order: "random", seed: 7, expect };
    const planA = await call("ae_stagger", { ...keysArgs, dry_run: true });
    const planB = await call("ae_stagger", { ...keysArgs, dry_run: true });
    check("ae_stagger (same seed, same plan)", JSON.stringify(planA.layers?.map((l) => l.offset)) === JSON.stringify(planB.layers?.map((l) => l.offset)) && planA.layers?.length === 3, JSON.stringify(planA.layers?.map((l) => l.offset)));
    r = await call("ae_stagger", keysArgs);
    check("ae_stagger (keys)", okWrite(r) && JSON.stringify(r.layers?.map((l) => l.offset)) === JSON.stringify(planA.layers?.map((l) => l.offset)), why(r));
    r = await call("ae_stagger", { comp_id: W.work, mode: "copy_keys", source: rows[0], layers: [rows[1], rows[2]], property_path: OP, step: 0.25, replace_existing: true, expect });
    check("ae_stagger (copy_keys)", okWrite(r), why(r));
    r = await call("ae_stagger_layout", { comp_id: W.work, pattern: "grid", layers: rows, columns: 2, spacing: [120, 90], expect });
    check("ae_stagger_layout (grid)", okWrite(r), why(r));
    r = await call("ae_stagger_layout", { comp_id: W.work, pattern: "radial", layers: rows, radius: 100, origin: [320, 180], expect });
    check("ae_stagger_layout (radial)", okWrite(r), why(r));
  }

  // ---------- wave 2: rig (Rig Controls null, Row4) ----------
  {
    const holder = { name: "Rig Controls" };
    r = await call("ae_rig_add_controls", {
      comp_id: W.work,
      layer: holder,
      create_if_missing: true,
      controls: [
        { name: "Speed", kind: "slider", value: 50 },
        { name: "Spin", kind: "angle", value: 90 },
        { name: "Show", kind: "checkbox", value: true },
        { name: "Tint", kind: "color", value: [0, 0.5, 1] },
        { name: "Center", kind: "point", value: [100, 100] },
        { name: "Mode", kind: "dropdown", items: ["A", "B", "C"], value: 2 },
      ],
      expect,
    });
    check("ae_rig_add_controls", okWrite(r), why(r));
    r = await call("ae_rig_add_controls", { comp_id: W.work, layer: holder, controls: [{ name: "Target", kind: "layer", layer: { name: "Row1" } }, { name: "Many", kind: "dropdown", items: Array.from({ length: 20 }, (_, i) => `Item ${i + 1}`) }], expect });
    check("ae_rig_add_controls (layer control, 20 dropdown items)", okWrite(r), why(r));
    r = await call("ae_rig_add_controls", { comp_id: W.work, layer: holder, controls: [{ name: "Big", kind: "slider", value: 5e6 }], expect });
    check("ae_rig_add_controls (slider over 1e6 refused)", refused(r), why(r).slice(0, 120));
    r = await call("ae_rig_list", { comp_id: W.work });
    check("ae_rig_list", Array.isArray(r.controls) && r.controls.length >= 8, `${r.controls?.length} controls`);
    r = await call("ae_rig_link", { comp_id: W.work, links: [{ layer: { name: "Row4" }, path: ROT, control: { name: "Spin", layer: holder } }], replace: true, expect });
    check("ae_rig_link", okWrite(r), why(r));
    r = await call("ae_rig_rename", { comp_id: W.work, layer: holder, control: "Spin", new_name: "Twist", expect });
    check("ae_rig_rename", okWrite(r), why(r));
    r = await call("ae_expr_recipes", { recipe: "wiggle" });
    check("ae_expr_recipes", r.recipes?.length === 1 && r.recipes[0].name === "wiggle", `${r.recipes?.[0]?.name}`);
    r = await call("ae_expr_recipe", { comp_id: W.work, layer: { name: "Row4" }, path: [TR, "ADBE Position"], recipe: "wiggle", controller: holder, replace: true, expect });
    check("ae_expr_recipe (wiggle)", okWrite(r), why(r));
    r = await call("ae_rig_unlink", { comp_id: W.work, targets: [{ layer: { name: "Row4" }, path: [TR, "ADBE Position"] }, { layer: { name: "Row4" }, path: ROT }], expect });
    check("ae_rig_unlink", okWrite(r), why(r));
  }

  // ---------- wave 2: time remap (Wave Remap: precomp layer Clip, 4 s source) ----------
  {
    const clip = { name: "Clip" };
    const tr = (args) => call("ae_time_remap", { comp_id: W.remap, layer: clip, expect, ...args });
    r = await call("ae_get_time_remap", { comp_id: W.remap, layer: clip });
    check("ae_get_time_remap", r.ok && r.eligible === true && r.remap_enabled === false, `source ${r.source?.duration}s; ${r.ineligible_reason ?? ""}`);
    r = await call("ae_get_time_remap", { comp_id: W.work, layer: { name: "Row1" } });
    check("ae_get_time_remap (a solid is not eligible)", r.eligible === false && Boolean(r.ineligible_reason), String(r.ineligible_reason));
    r = await tr({ operation: "enable" });
    check("ae_time_remap (enable)", okWrite(r) && r.after?.remap_enabled === true, `AE's own keys: ${JSON.stringify((r.keys ?? []).map((k) => [k.time, k.value]))}; ${why(r)}`);
    r = await tr({ operation: "ramp", points: [{ time: 0, speed: 100 }, { time: 1, speed: 10000 }] });
    check("ae_time_remap (ramp past the source end is refused)", refused(r), why(r).slice(0, 140));
    r = await tr({ operation: "freeze", at_time: 1 });
    check("ae_time_remap (freeze)", okWrite(r), why(r));
    r = await tr({ operation: "ramp", method: "per_frame", points: [{ time: 0, speed: 100 }, { time: 2, speed: 0 }] });
    check("ae_time_remap (ramp, per_frame)", okWrite(r), why(r));
    r = await tr({ operation: "ramp", method: "bezier", points: [{ time: 0, speed: 100 }, { time: 2, speed: 0 }] });
    check("ae_time_remap (ramp, bezier: ease speed unit)", okWrite(r), why(r));
    r = await tr({ operation: "reverse" });
    check("ae_time_remap (reverse)", okWrite(r), why(r));
    r = await tr({ operation: "hold_last_frame" });
    check("ae_time_remap (hold_last_frame)", okWrite(r), why(r));
    r = await tr({ operation: "loop", loop_type: "cycle" });
    check("ae_time_remap (loop)", okWrite(r), why(r));
    r = await tr({ operation: "disable" });
    check("ae_time_remap (disable)", okWrite(r) && r.after?.remap_enabled === false, why(r));
    r = await tr({ operation: "speed", speed_percent: 200 });
    check("ae_time_remap (speed 200)", okWrite(r), why(r));
    r = await call("ae_get_time_remap", { comp_id: W.remap, layer: clip, sample_times: [0, 1] });
    check("ae_get_time_remap (after)", r.ok && r.stretch === 50, `stretch ${r.stretch}`);
  }

  // ---------- wave 2: camera (Wave Cam) ----------
  {
    r = await call("ae_camera_rig", {
      comp_id: W.cam,
      name: "SmokeCam",
      preset: "push_in",
      lens: { focal_length: 35 },
      motion: { amount: 600, duration: 2 },
      focus: { layer: { name: "CamPlate" }, aperture: 20 },
      spread: { layers: [{ name: "CamPlate" }], near: 300, far: 300 },
      expect,
    });
    check("ae_camera_rig (two nodes, push in, DOF, spread)", okWrite(r) && r.camera?.two_node === true, why(r));
    check("ae_camera_rig (active camera, depth of field)", r.is_active_camera === true && r.camera?.dof === true, `active ${r.is_active_camera}, dof ${r.camera?.dof}`);
    r = await call("ae_scene_3d_report", { comp_id: W.cam, time: 0 });
    check("ae_scene_3d_report", r.camera?.source === "layer" && r.camera?.name === "SmokeCam" && r.camera?.two_node === true && r.layers_by_depth?.length >= 1, `${r.counts?.three_d} 3D layer(s); ${JSON.stringify(r.warnings)}`);
    r = await call("ae_camera_rig", { comp_id: W.cam, name: "SmokeDolly", nodes: "one", preset: "dolly", expect });
    check("ae_camera_rig (one node, dolly)", okWrite(r) && r.camera?.two_node === false, why(r));
    r = await call("ae_camera_rig", { comp_id: W.cam, preset: "orbit", nodes: "one", expect });
    check("ae_camera_rig (orbit with one node is refused)", refused(r), why(r).slice(0, 120));
  }

  // ---------- wave 2: paths (shape layers PathTest and PathBake in Wave Work) ----------
  {
    const zeroes = [[0, 0], [0, 0], [0, 0], [0, 0]];
    await call("ae_create_layer", { comp_id: W.work, type: "shape", name: "PathTest", expect });
    await call("ae_shape", { comp_id: W.work, layer: { name: "PathTest" }, add: [{ type: "path", name: "Zig", vertices: [[0, 0], [100, 0], [100, 80], [0, 80]], in_tangents: zeroes, out_tangents: zeroes, closed: false, stroke: { color: [1, 1, 1], width: 4 } }], expect });
    await call("ae_create_layer", { comp_id: W.work, type: "shape", name: "PathBake", expect });
    await call("ae_shape", { comp_id: W.work, layer: { name: "PathBake" }, add: [{ type: "path", name: "Zag", vertices: [[0, 0], [50, 0], [50, 50], [0, 50]], in_tangents: zeroes, out_tangents: zeroes, closed: true, stroke: { color: [1, 1, 1], width: 4 } }], expect });
    const pTest = { layer: { name: "PathTest" }, shape: { group: { index: 1 }, path: { index: 1 } } };
    const pBake = { layer: { name: "PathBake" }, shape: { group: { index: 1 }, path: { index: 1 } } };
    r = await call("ae_path_read", { comp_id: W.work, target: pTest, include_operators: true });
    check("ae_path_read", r.path?.vertexCount === 4 && r.path?.closed === false, `${r.path?.vertexCount} vertices; ${JSON.stringify(r.operators ?? null).slice(0, 80)}`);
    // Unkeyed edits first: the keyed write comes last, because a keyed path refuses bake and the others.
    r = await call("ae_path_write", { comp_id: W.work, target: pTest, operation: "resample", resample: { count: 12 }, dry_run: true, expect });
    check("ae_path_write (dry run)", r.dry_run === true && r.vertex_count === 12, `${r.vertex_count} vertices planned`);
    r = await call("ae_path_write", { comp_id: W.work, target: pTest, operation: "resample", resample: { count: 12 }, expect });
    check("ae_path_write (resample)", okWrite(r), why(r));
    r = await call("ae_path_write", { comp_id: W.work, target: pTest, operation: "smooth", smooth: { method: "catmull_rom" }, expect });
    check("ae_path_write (smooth)", okWrite(r), why(r));
    r = await call("ae_path_write", { comp_id: W.work, target: pTest, operation: "mirror", mirror: { axis: "x" }, expect });
    check("ae_path_write (mirror)", okWrite(r), why(r));
    r = await call("ae_path_operator", { comp_id: W.work, layer: { name: "PathTest" }, group: { index: 1 }, operator: "trim", trim: { draw_on: { start_time: 0, duration: 1 } }, expect });
    check("ae_path_operator (trim, draw-on)", okWrite(r), why(r));
    r = await call("ae_path_operator", { comp_id: W.work, layer: { name: "PathTest" }, group: { index: 1 }, operator: "repeater", repeater: { grid: { columns: 3, rows: 2, spacing: [30, 30] }, order: "above" }, expect });
    check("ae_path_operator (repeater grid)", okWrite(r), `transform children ${JSON.stringify(r.transform_children ?? null).slice(0, 80)}; ${why(r)}`);
    r = await call("ae_path_operator", { comp_id: W.work, layer: { name: "PathTest" }, group: { index: 1 }, operator: "offset", offset: { amount: 6, line_join: "round" }, expect });
    check("ae_path_operator (offset)", okWrite(r), why(r));
    // Link the unkeyed PathBake to PathTest, then unlink and bake it.
    r = await call("ae_path_link", { comp_id: W.work, target: pBake, source: pTest, expect });
    check("ae_path_link (link)", okWrite(r), why(r));
    r = await call("ae_path_link", { comp_id: W.work, target: pBake, unlink: true, bake: true, expect });
    check("ae_path_link (unlink, bake)", okWrite(r) && r.baked === true, why(r));
    r = await call("ae_path_write", { comp_id: W.work, target: pTest, operation: "reverse", time: 0, expect });
    check("ae_path_write (path key at a time)", okWrite(r) && r.numKeys === 1, `${r.numKeys} key(s); ${why(r)}`);
    r = await call("ae_path_connector", { comp_id: W.work, from: { layer: { name: "PathTest" } }, to: { layer: { name: "PathBake" } }, name: "Smoke Connector", expect });
    check("ae_path_connector", okWrite(r), why(r));
    // The keyed path cannot be baked: link it, unlink it without bake.
    r = await call("ae_path_link", { comp_id: W.work, target: pTest, source: pBake, expect });
    check("ae_path_link (onto a keyed path)", okWrite(r), why(r));
    r = await call("ae_path_link", { comp_id: W.work, target: pTest, unlink: true, expect });
    check("ae_path_link (unlink, no bake)", okWrite(r), why(r));
  }

  // ---------- wave 2: describe, explain; wave 1: annotate, preflight ----------
  {
    r = await call("ae_describe_comp", { comp_id: W.work, gantt: true, include_layers: true });
    check("ae_describe_comp", r.ok === true && r.read_only === true && typeof r.summary === "string" && r.layers?.length === Math.min(r.comp?.num_layers, 200), `${r.comp?.num_layers} layers, ${r.beats?.length} beats, ${r.throughout?.length} throughout`);
    check("ae_describe_comp (gantt, roles)", fs.existsSync(String(r.gantt?.path)) && Object.values(r.roles ?? {}).reduce((a, b) => a + b, 0) === r.layers?.length, String(r.gantt?.path ?? "no gantt").slice(-40));
    r = await call("ae_describe_comp", { comp_id: W.work, max_layers: 1 });
    check("ae_describe_comp (paging)", r.range?.to === 1 && r.range?.next_from_layer === 2, JSON.stringify(r.range));
    r = await call("ae_describe_comp", { comp_id: W.work, from_layer: 9999 });
    check("ae_describe_comp (from_layer past the end is refused)", refused(r), why(r).slice(0, 100));

    r = await call("ae_annotate_frame", { comp_id: COMP, time: 1 });
    check("ae_annotate_frame", r.ok && fs.existsSync(String(r.path)) && r.frames?.[0]?.layer_count >= 1, `${r.width}x${r.height}, ${r.frames?.[0]?.layer_count} layer(s) drawn`);
    r = await call("ae_annotate_frame", { comp_id: COMP, time: 0.5, time_b: 2, layers: "all", layer_ids: [999], outlines: true, tags: true, anchors: false });
    check("ae_annotate_frame (A/B pair, an id that is not in the comp)", r.ok && r.mode === "pair" && r.frames?.length === 2, `missing ${JSON.stringify(r.frames?.[0]?.missing_layer_ids)}`);

    // Hide a probe layer, then ask why it does not show.
    await call("ae_create_layer", { comp_id: W.work, type: "solid", name: "Explain probe", color: [1, 0, 0], expect });
    r = await call("ae_layer_ops", { action: "switches", comp_id: W.work, layers: [{ name: "Explain probe" }], enabled: false, expect });
    check("ae_layer_ops (switch a layer off)", okWrite(r), why(r));
    r = await call("ae_explain_layer", { comp_id: W.work, layer: { name: "Explain probe" }, time: 0 });
    check("ae_explain_layer", r.verdict === "hidden" && r.findings?.[0]?.id === "disabled" && r.findings[0].severity === "blocks", `${r.verdict}: ${r.headline}`);
    check("ae_explain_layer (limits stated)", Array.isArray(r.limits) && r.limits.length >= 3, `${r.limits?.length} limits`);
    r = await call("ae_explain_layer", { comp_id: W.work, point: [10, 10], time: 0 });
    check("ae_explain_layer (point)", r.verdict === "point_only" && Array.isArray(r.at_point?.candidates), `${r.at_point?.candidates?.length} candidate(s)`);
    r = await call("ae_explain_layer", { comp_id: W.remap, layer: { name: "Clip" }, time: 0, inside: true });
    check("ae_explain_layer (inside a precomp)", r.findings !== undefined && !r.__isError, `${r.verdict}`);
    r = await call("ae_explain_layer_proof", { comp_id: W.work, layer: { name: "Explain probe" }, suspect: "enabled", time: 0, expect });
    check("ae_explain_layer_proof", r.applied === true && r.receipt?.matches === true && r.proof?.copy_removed === true && ["confirmed", "not_confirmed", "inconclusive"].includes(r.verdict), `${r.verdict}; ${why(r)}`);
    r = await call("ae_explain_layer_proof", { comp_id: W.work, layer: { name: "Explain probe" }, suspect: "solo", time: 0, expect });
    check("ae_explain_layer_proof (a suspect that does not apply is refused before a checkpoint)", refused(r) && !r.checkpoint, why(r).slice(0, 120));

    r = await call("ae_preflight", { comp_ids: [W.work], force_eval: true });
    check(
      "ae_preflight (delivery, forced expressions)",
      r.ok && ["blocked", "warnings", "clear", "incomplete"].includes(r.verdict) && !(r.findings ?? []).some((f) => /not been implemented/.test(String(f.message ?? ""))),
      `${r.verdict}: ${JSON.stringify(r.counts)}`
    );
    r = await call("ae_preflight", { scope: "health" });
    check("ae_preflight (health)", r.ok && r.scope === "health" && r.health !== undefined, `${r.progress?.comps_scanned} comps scanned`);

    // Comp mode only reads: the comp and its time are not touched.
    r = await call("ae_scrub_check", { comp_id: COMP, samples: 6 });
    check("ae_scrub_check (comp)", r.ok === true && ["pass", "warn", "fail"].includes(r.verdict) && r.coverage?.sample_points >= 2 && fs.existsSync(String(r.chart?.path)), `${r.verdict}; ${r.coverage?.sample_points} pairs, ${r.findings?.length} finding(s)`);
    r = await call("ae_scrub_check", { comp_id: COMP, start: 0, end: 0.001 });
    check("ae_scrub_check (a sub-frame range is refused)", r.ok === false && r.error === "range_too_short", String(r.error));
  }

  // ---------- wave 2: footage interpretation and proxies (a still: loop and fields do not apply to it) ----------
  {
    r = await call("ae_import_footage", { paths: [path.join(MEDIA, "a.png")], expect });
    const FOOT = r.item_ids?.[0];
    check("ae_import_footage (for the interpretation steps)", r.applied && typeof FOOT === "number", `item ${FOOT}`);
    r = await call("ae_get_footage_interpretation", { item_ids: [FOOT] });
    check("ae_get_footage_interpretation", r.items?.[0]?.id === FOOT, `${r.items?.[0]?.is_still ? "still" : "not a still"}, pixel aspect ${r.items?.[0]?.pixel_aspect}`);
    r = await call("ae_set_footage_interpretation", { item_id: FOOT, pixel_aspect: 2, expect });
    check("ae_set_footage_interpretation (pixel aspect)", okWrite(r), why(r));
    r = await call("ae_set_footage_interpretation", { item_id: FOOT, pixel_aspect: 1, expect });
    check("ae_set_footage_interpretation (put back)", okWrite(r), why(r));
    r = await call("ae_set_footage_interpretation", { item_id: FOOT, loop: 2, expect });
    check("ae_set_footage_interpretation (loop on a still is refused)", refused(r), why(r).slice(0, 120));
    const clips = makeVideoFixtures();
    if (!clips) {
      skip("ae_set_footage_interpretation (alpha, fields, pulldown, conform, and loop on video)", "ffmpeg is not on PATH, so there is no video fixture: the scratch project has stills and a WAV only");
    } else {
      r = await call("ae_import_footage", { paths: [clips.alpha, clips.opaque, clips.interlaced], expect });
      const [VA, VO, VI] = r.item_ids ?? [];
      check("ae_import_footage (three video fixtures made with ffmpeg)", r.applied === true && [VA, VO, VI].every((n) => typeof n === "number"), `items ${js(r.item_ids)}`);
      if ([VA, VO, VI].every((n) => typeof n === "number")) {
        VIDEO = { alpha: VA, opaque: VO, interlaced: VI };
        for (const alpha of [{ mode: "straight" }, { mode: "premultiplied", premul_color: [0, 0, 0] }, { mode: "ignore" }, { mode: "guess" }]) {
          r = await call("ae_set_footage_interpretation", { item_id: VA, alpha, expect });
          check(`ae_set_footage_interpretation (alpha ${alpha.mode}, on a clip with alpha)`, okWrite(r), why(r));
        }
        r = await call("ae_set_footage_interpretation", { item_id: VI, field_separation: "upper_field_first", high_quality_field_separation: true, expect });
        check("ae_set_footage_interpretation (fields: upper first, high quality)", okWrite(r), why(r));
        r = await call("ae_set_footage_interpretation", { item_id: VI, pulldown: "wssww", expect });
        check("ae_set_footage_interpretation (pulldown on 29.97 fps)", okWrite(r), why(r));
        r = await call("ae_set_footage_interpretation", { item_id: VI, pulldown: "off", conform_frame_rate: 25, expect });
        check("ae_set_footage_interpretation (pulldown off, conform to 25 fps)", okWrite(r), why(r));
        r = await call("ae_set_footage_interpretation", { item_id: VA, loop: 3, expect });
        check("ae_set_footage_interpretation (loop on video)", okWrite(r), why(r));
        r = await call("ae_set_footage_interpretation", { item_id: VA, loop: 1, expect });
        check("ae_set_footage_interpretation (loop back to 1)", okWrite(r), why(r));
      }
    }
    r = await call("ae_get_footage_interpretation", { only_findings: true });
    check("ae_get_footage_interpretation (project audit)", Array.isArray(r.items) && typeof r.warnings === "number", `${r.items?.length} item(s) with findings, ${r.warnings} warning(s)`);
    r = await call("ae_footage_proxy", { item_ids: [FOOT], action: "set_solid", solid: { color: [0.5, 0.5, 0.5], width: 480, height: 270 }, use_proxy: true, expect });
    check("ae_footage_proxy (set_solid)", okWrite(r), why(r));
    r = await call("ae_footage_proxy", { item_ids: [FOOT], action: "use_off", expect });
    check("ae_footage_proxy (use_off)", okWrite(r), why(r));
    r = await call("ae_footage_proxy", { item_ids: [FOOT], action: "clear", expect });
    check("ae_footage_proxy (clear)", okWrite(r), why(r));
  }

  // ---------- busy handling, dialogs, render pre-checks, import and layout (unreleased; first live run) ----------
  // Scratch project only: main() refuses to start on anything else. Nothing here opens a popup or starts a render.
  {
    // Many items in one undo step (two stills; pixel aspect is the one setting a still can take).
    const impDir = path.join(MEDIA, "imp");
    fs.mkdirSync(impDir, { recursive: true });
    const impOne = path.join(impDir, "imp_one.png");
    const impTwo = path.join(impDir, "imp_two.png");
    fs.writeFileSync(impOne, Buffer.from(RED_PNG, "base64"));
    fs.writeFileSync(impTwo, Buffer.from(BLUE_PNG, "base64"));
    // The importer waits for a file to age (2 s) before it counts as written.
    await sleep(2500);

    r = await call("ae_import_footage", { paths: [path.join(MEDIA, "a.png"), path.join(MEDIA, "b.png")], expect });
    const BATCH = r.item_ids ?? [];
    check("ae_import_footage (for the batch interpretation steps)", r.applied && BATCH.length === 2, `items ${BATCH.join(", ")}`);
    r = await call("ae_set_footage_interpretation", { item_ids: BATCH, pixel_aspect: 2, expect });
    check("ae_set_footage_interpretation (item_ids: two items, one undo step)", okWrite(r) && r.batch === true && r.summary?.requested === 2, `${JSON.stringify(r.summary)}; ${why(r)}`);
    r = await call("ae_set_footage_interpretation", { item_ids: BATCH, pixel_aspect: 1, overrides: [{ item_id: BATCH[1], pixel_aspect: 1 }], expect });
    check("ae_set_footage_interpretation (item_ids, put back, with an override)", okWrite(r) && r.batch === true, `${JSON.stringify(r.summary)}; ${why(r)}`);
    r = await call("ae_set_footage_interpretation", { item_ids: BATCH, loop: 2, expect });
    check("ae_set_footage_interpretation (item_ids: loop on stills refuses all, writes nothing)", refused(r) && r.error === "interpretation_rejected" && !r.checkpoint, why(r).slice(0, 120));

    // Import by paths with interpretation in the same undo step; dry run first, then write, then nothing left to import.
    r = await call("ae_import_assets", { paths: [impOne, impTwo], interpret: { pixel_aspect: 2 }, dry_run: true, expect });
    check("ae_import_assets (paths, dry run)", r.ok && r.to_import?.length === 2, `${r.to_import?.length} to import`);
    r = await call("ae_import_assets", { paths: [impOne, impTwo], interpret: { pixel_aspect: 2 }, rules: [{ match: { name_glob: "imp_two*" }, interpret: { pixel_aspect: 1 } }], expect });
    check("ae_import_assets (paths, interpret and a rule)", r.ok && r.imported?.length === 2 && r.receipt?.matches === true, `${r.imported?.length} imported into ${r.bin}; ${cpNote(r)}; ${why(r)}`);
    r = await call("ae_import_assets", { paths: [impOne, impTwo], dry_run: true, expect });
    check("ae_import_assets (paths: files already in the project are skipped)", r.ok && r.to_import?.length === 0, `${r.to_import?.length} left`);

    // Pre-render sequence check on its own: reads the footage list and the folders, changes nothing.
    r = await call("ae_preflight", { scope: "sequences" });
    check("ae_preflight (scope sequences)", r.ok !== false && r.scope === "sequences" && r.sequences !== undefined, `${r.verdict ?? ""}`);

    // Layout: a master comp, one typed rectangle region filled with a footage item. Dry run changes nothing.
    const master = await call("ae_create_comp", { mode: "new", name: "smoke_layout", width: 640, height: 360, fps: 25, duration: 2, unique_name: true, expect });
    const LAYOUT = master.comps?.[0]?.id;
    check("ae_create_comp (target for ae_layout_apply)", master.applied === true && typeof LAYOUT === "number", why(master));
    const regionsArg = [{ name: "Smoke Panel A", rect: [0, 0, 320, 180], content: { footage_id: BATCH[0] } }];
    r = await call("ae_layout_apply", { comp_id: LAYOUT, regions: regionsArg, dry_run: true, expect });
    const layersAfterDry = (await call("ae_describe_comp", { comp_id: LAYOUT })).comp?.num_layers;
    check("ae_layout_apply (dry run: the plan, nothing written)", r.ok === true && r.dry_run === true && r.plan?.regions?.length === 1 && layersAfterDry === 0, `${JSON.stringify(r.plan?.regions?.[0]?.layer_rect)}; layers ${layersAfterDry}`);
    r = await call("ae_layout_apply", { comp_id: LAYOUT, regions: regionsArg, expect });
    check("ae_layout_apply (a typed rect region, written)", okWrite(r) && r.placed?.length === 1 && r.placed[0].name === "Smoke Panel A", `${cpNote(r)}; ${why(r)}`);
    r = await call("ae_layout_apply", { comp_id: LAYOUT, regions: [{ name: "Smoke Panel A", rect: [0, 0, 100, 100], content: { footage_id: BATCH[1] } }, { name: "Smoke Panel A", rect: [100, 0, 100, 100], content: { footage_id: BATCH[1] } }], dry_run: true, expect });
    check("ae_layout_apply (a duplicate region name is refused)", refused(r), why(r).slice(0, 120));

    // The template read that ae_layout_apply works from. The layout fields (rect, masks, flags, source) are merged flat into each layer row; only the top-level `layout` and `regions` are nested.
    r = await call("ae_describe_comp", { comp_id: LAYOUT, layout: true, include_layers: true });
    check("ae_describe_comp (layout: true)", r.ok === true && r.layout !== undefined && Array.isArray(r.regions) && r.layers?.some((l) => l.rect !== undefined && l.masks_total !== undefined), `${r.regions?.length} region(s); ${r.layers?.length} layer(s); row keys ${Object.keys(r.layers?.[0] ?? {}).join(",")}`);
  }

  // ---------- wave 3: legibility (Wave Legibility: two overlapping texts) ----------
  {
    for (const n of ["Leg A", "Leg B"]) await call("ae_set_text", { comp_id: W.leg, layer: { name: n }, style: { fontSize: 60, fillColor: [1, 1, 1] }, expect });
    r = await call("ae_check_text_overlap", { comp_id: W.leg, times: [1] });
    check("ae_check_text_overlap", r.ok && r.read_only === true && r.overlap_count >= 1, `${r.text_layers} text layer(s), ${r.overlap_count} overlap(s)`);
    r = await call("ae_estimate_legibility", { comp_id: W.leg, times: [1] });
    check("ae_estimate_legibility", r.ok && r.read_only === true && typeof r.verdict === "string" && (!r.times_checked?.[0]?.annotated_path || /\.png$/i.test(r.times_checked[0].annotated_path)), `verdict ${r.verdict}`);
    const compsBefore = (await call("ae_get_project", { type: "comp", limit: 1 })).total;
    r = await call("ae_check_legibility", { comp_id: W.leg, times: [1], expect });
    check("ae_check_legibility", r.applied === true && r.receipt?.matches !== false && r.temp_comp?.copy_removed === true, `${r.verdict}: ${r.pass} pass, ${r.fail} fail, ${r.inconclusive} inconclusive; ${cpNote(r)}`);
    const compsAfter = (await call("ae_get_project", { type: "comp", limit: 1 })).total;
    check("ae_check_legibility (the copy is gone)", compsBefore === compsAfter, `${compsBefore} -> ${compsAfter} comps`);
    r = await call("ae_check_legibility", { comp_id: W.leg, times: [1], layers: [{ name: "does-not-exist" }], expect });
    check("ae_check_legibility (a bad selector is refused)", refused(r), why(r).slice(0, 100));
  }

  // ---------- wave 3: variants (Wave Variants; ask:false, so nobody has to answer) ----------
  {
    const vA = { id: "a", label: "Shift right", ops: [{ op: "offset", layers: [{ name: "V1" }, { name: "V2" }], delta: [60, 0] }] };
    const vB = { id: "b", label: "Staggered", ops: [{ op: "shift_time", layers: [{ name: "V1" }, { name: "V2" }], stagger: 0.25 }] };
    r = await call("ae_variants", { comp_id: W.vars, variants: [vA, vB], dry_run: true, expect });
    check("ae_variants (dry run)", r.ok && r.dry_run === true && !r.__isError, brief(r).slice(0, 120));
    r = await call("ae_variants", { comp_id: W.vars, variants: [vA, vB], ask: false, times: [0.5], expect });
    check("ae_variants", okWrite(r) && r.copies?.length === 2 && typeof r.set_id === "string", `${r.set_id}; ${why(r)}`);
    check("ae_variants (sheet rendered)", Boolean(r.renders?.sheet_path) && fs.existsSync(String(r.renders.sheet_path)) && (r.renders.errors ?? []).length === 0, String(r.renders?.sheet_path ?? "no sheet").slice(-40));
    r = await call("ae_variants_pick", { comp_id: W.vars, set_id: r.set_id, variant_id: "b", expect });
    check("ae_variants_pick", okWrite(r) && r.applied_variant?.id === "b", `${JSON.stringify(r.cleanup)}; ${why(r)}`);
    const vC = { id: "c", label: "Longer", ops: [{ op: "comp_duration", seconds: 3 }] };
    const vD = { id: "d", label: "Up", ops: [{ op: "offset", layers: [{ name: "V1" }], delta: [0, -40] }] };
    r = await call("ae_variants", { comp_id: W.vars, variants: [vC, vD], ask: false, expect });
    const discardId = r.set_id;
    r = await call("ae_variants_discard", { comp_id: W.vars, set_id: discardId, expect });
    check("ae_variants_discard", okWrite(r), `${JSON.stringify(r.cleanup)}; ${why(r)}`);
  }

  // ---------- wave 2: memory (the purges that can drop the undo history come later) ----------
  {
    r = await call("ae_memory_status", { warn_above_mb: 1, min_free_mb: 1 });
    ramPurgeAvailable = r.ae?.purge_targets_available?.ram ?? null;
    check("ae_memory_status", Boolean(r.ae) && Boolean(r.server) && typeof r.preflight?.ready === "boolean", `AE ${r.ae?.memory_in_use_bytes ?? "unreadable"} bytes; ready ${r.preflight?.ready}`);
    r = await call("ae_memory_status", { prefs: [{ section: "No Such Section", key: "No Such Key" }] });
    check("ae_memory_status (a missing pref)", r.ae?.prefs?.[0]?.exists === false, JSON.stringify(r.ae?.prefs?.[0]));
    r = await call("ae_memory_purge", { target: "image", expect });
    check("ae_memory_purge (image)", r.applied === true && r.purged === true && r.undo_history_cleared === false, `${why(r)}; receipt ${r.receipt?.matches}`);
    r = await call("ae_memory_purge", { target: "image", only_above_mb: 1_000_000, expect });
    check("ae_memory_purge (watchdog below its threshold)", r.purged === false && r.skipped_reason === "below_threshold", String(r.skipped_reason));
    r = await call("ae_memory_purge", { target: "snapshot", expect });
    check("ae_memory_purge (snapshot)", r.applied === true && !(r.warnings ?? []).some((w) => /RAM preview/.test(w)), why(r));
    r = await call("ae_memory_purge", { target: "ram", expect });
    check("ae_memory_purge (ram without the confirm flag is refused)", refused(r), why(r).slice(0, 100));
  }

  // ---------- wave 3: learn taste (Wave Work, last, because the trim changes a layer) ----------
  {
    r = await call("ae_taste_baseline", { comp_id: W.work });
    check("ae_taste_baseline", r.ok === true && r.layers > 0 && typeof r.baseline_id === "string", `${r.layers} layers, ${r.animated_properties} animated properties`);
    r = await call("ae_learn_taste", { comp_id: W.work, record: false });
    check("ae_learn_taste (no edits)", r.ok === true && r.changed === false && r.observations?.length === 0, JSON.stringify(r.counts));
    r = await call("ae_layer_ops", { action: "trim", comp_id: W.work, layers: [{ name: "Row3" }], out_point: 2, expect });
    check("ae_layer_ops (trim, as the edit to learn from)", okWrite(r), why(r));
    r = await call("ae_learn_taste", { comp_id: W.work, record: false });
    check("ae_learn_taste (after an agent write, so no ask)", r.ok === true && r.changed === true && r.agent_wrote_since_baseline === true && r.ask === null, JSON.stringify({ wrote: r.agent_wrote_since_baseline, counts: r.counts }));
    r = await call("ae_taste_rules", { action: "save", rule_ids: ["ease_influence"] });
    check("ae_taste_rules (save without a yes is refused)", refused(r), why(r).slice(0, 100));
    r = await call("ae_taste_rules", { action: "save", rule_ids: ["ease_influence"], ask_id: "ask_none" });
    check("ae_taste_rules (save with an unanswered ask)", r.ok === false && ["not_answered", "unknown_rule"].includes(r.error), String(r.error));
    r = await call("ae_taste_rules", { action: "list" });
    check("ae_taste_rules (list)", r.ok === true && Array.isArray(r.saved), `${r.saved?.length} saved rule(s), ${r.proposals?.length} proposal(s)`);
  }

  // ======================================================================
  // Waves 4 and 5 (167 tools after wave 4, 173 after wave 5). NONE of these steps has run in a live After Effects yet;
  // the arguments and checks come from the tools' current zod schemas and results (the build handoffs were only a start).
  // They run before the first plain ae_save of this script (the save_as at the top takes no checkpoint), so they take no new auto checkpoint (the checkpoint list check below counts them).
  // Each group works in comps of its own. The compositing groups share one textured, moving plate: fractal noise and twelve
  // bright or dark squares, 640 x 360, panning 16 px over half a second inside a 480 x 270 shot. Tracks cover 0 to 0.2 s (6 frames).
  // ======================================================================
  const w45 = await call("ae_run_jsx", {
    mutates: true,
    label: "qa smoke: waves 4-5 scene",
    expect,
    code: [
      "function mk(n, w, h, d) { return app.project.items.addComp(n, w, h, 1, d, 25); }",
      "var ids = {};",
      'var src = mk("W4 Plate Src", 640, 360, 2); ids.src = src.id;',
      'var tex = src.layers.addSolid([0.5, 0.5, 0.5], "Texture", 640, 360, 1);',
      'try { var nz = tex.property("ADBE Effect Parade").addProperty("ADBE Fractal Noise"); try { nz.property("Contrast").setValue(220); } catch (e1) {} try { nz.property("Scale").setValue(30); } catch (e2) {} try { nz.property("Complexity").setValue(6); } catch (e3) {} } catch (e0) {}',
      "for (var i = 0; i < 12; i++) {",
      '  var sq = src.layers.addSolid(i % 2 === 0 ? [1, 1, 1] : [0.05, 0.05, 0.05], "Mark" + i, 28, 28, 1);',
      '  sq.property("ADBE Transform Group").property("ADBE Position").setValue([60 + (i % 4) * 150 + (i * 13) % 40, 50 + Math.floor(i / 4) * 120 + (i * 29) % 30]);',
      "}",
      // A 480 x 270 shot: the plate pans [240,135] -> [256,141] in half a second (linear keys).
      "function shot(n) {",
      "  var c = mk(n, 480, 270, 2);",
      '  var p = c.layers.add(src); p.name = "Plate";',
      '  var pos = p.property("ADBE Transform Group").property("ADBE Position");',
      "  pos.setValueAtTime(0, [240, 135]); pos.setValueAtTime(0.5, [256, 141]);",
      "  pos.setInterpolationTypeAtKey(1, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "  pos.setInterpolationTypeAtKey(2, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "  return c;",
      "}",
      'ids.planar = shot("W4 Planar").id;',
      // Stabilize: Plate (moving) is the track source; five plates with no keys or effects are the targets (each ae_stabilize call needs a fresh one).
      'var st = shot("W4 Stab"); ids.stab = st.id;',
      'var sn = ["StabA", "StabB", "StabC", "StabD", "StabR"];',
      "for (var s = 0; s < sn.length; s++) { var q = st.layers.add(src); q.name = sn[s]; }",
      'ids.clean = shot("W4 Clean").id;',
      // clone_offset refuses a plate with animated transform keys, so it gets a comp with an unkeyed plate.
      'var cc = mk("W4 CloneSrc", 480, 270, 2); var cl = cc.layers.add(src); cl.name = "Plate"; ids.clone = cc.id;',
      // The residual check needs motion in the picture itself, not in the layer's keys: a precomp that pans, placed on an unkeyed layer.
      'var mvs = mk("W4 Moving Src", 640, 360, 2); var mvp = mvs.layers.add(src);',
      'var mpos = mvp.property("ADBE Transform Group").property("ADBE Position");',
      "mpos.setValueAtTime(0, [320, 180]); mpos.setValueAtTime(0.5, [336, 186]);",
      "mpos.setInterpolationTypeAtKey(1, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "mpos.setInterpolationTypeAtKey(2, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      'var sv = mk("W4 StabV", 480, 270, 2); var svl = sv.layers.add(mvs); svl.name = "Plate"; ids.stabv = sv.id;',
      'ids.inpaint = shot("W4 Inpaint").id;',
      'ids.inp_out = mk("W4 Inpaint Out", 480, 270, 2).id;',
      'ids.matte = shot("W4 Matte").id;',
      'var lc = shot("W4 Locked"); lc.layer("Plate").locked = true; ids.locked = lc.id;',
      // Screen replacement: a dark plate, a lighter 160 x 90 screen that pans, an insert comp of the same 16:9 shape.
      'var sc = mk("W4 Screen", 480, 270, 2); ids.screen = sc.id;',
      'sc.layers.addSolid([0.08, 0.08, 0.1], "SR Plate", 480, 270, 1);',
      'var scr = sc.layers.addSolid([0.55, 0.6, 0.7], "SR Screen", 160, 90, 1);',
      'var sp = scr.property("ADBE Transform Group").property("ADBE Position");',
      "sp.setValueAtTime(0, [240, 135]); sp.setValueAtTime(0.4, [256, 141]);",
      "sp.setInterpolationTypeAtKey(1, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      "sp.setInterpolationTypeAtKey(2, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);",
      // Textured like the PC insert: a flat fill gives the slip check nothing to follow, and a checkerboard alone repeats (a match one period away reads as a slip), so one white mark that occurs once goes on it.
      'var ins = mk("W4 Insert", 640, 360, 2); var ifill = ins.layers.addSolid([0.9, 0.2, 0.2], "Insert Fill", 640, 360, 1); try { var ck = ifill.property("ADBE Effect Parade").addProperty("ADBE Checkerboard"); try { ck.property("Color").setValue([0.3, 0.04, 0.04, 1]); } catch (e1) {} } catch (e0) {} ins.layers.addSolid([1, 1, 1], "Insert Mark", 120, 60, 1); ids.insert = ins.id;',
      // ae_screen_foreground: a plate comp with a green screen that pans and a skin-coloured "hand" over its left part,
      // placed in a comp with a null that moves like the screen (the track).
      'var gsp = mk("W6 GS Plate", 480, 270, 2); gsp.layers.addSolid([0.08, 0.08, 0.1], "BG", 480, 270, 1);',
      'var gss = gsp.layers.addSolid([0.38, 0.71, 0.22], "Green", 160, 90, 1); var gsq = gss.property("ADBE Transform Group").property("ADBE Position");',
      "gsq.setValueAtTime(0, [240, 135]); gsq.setValueAtTime(0.4, [256, 141]);",
      'var gsh = gsp.layers.addSolid([0.72, 0.55, 0.45], "Hand", 40, 120, 1); gsh.property("ADBE Transform Group").property("ADBE Position").setValue([200, 150]);',
      'var gs = mk("W6 GS", 480, 270, 2); var gpl = gs.layers.add(gsp); gpl.name = "GS Plate"; ids.gs = gs.id;',
      'var gref = gs.layers.addNull(2); gref.name = "GS Ref"; var grp = gref.property("ADBE Transform Group").property("ADBE Position");',
      "grp.setValueAtTime(0, [240, 135]); grp.setValueAtTime(0.4, [256, 141]);",
      // ae_occluder_matte: a wall with a stripe, a dark walker crossing it left to right, an insert over the middle
      // (to keep the walker in front of), and a still null as the wall's track.
      'var ocp = mk("W7 Occ Plate", 320, 180, 2); ocp.layers.addSolid([0.75, 0.72, 0.65], "Wall", 320, 180, 1);',
      'var ocs = ocp.layers.addSolid([0.3, 0.35, 0.6], "Stripe", 320, 12, 1); ocs.property("ADBE Transform Group").property("ADBE Position").setValue([160, 70]);',
      'var ocw = ocp.layers.addSolid([0.12, 0.1, 0.1], "Walker", 28, 180, 1); var ocwp = ocw.property("ADBE Transform Group").property("ADBE Position");',
      "ocwp.setValueAtTime(0, [40, 90]); ocwp.setValueAtTime(0.8, [280, 90]);",
      'var oc = mk("W7 Occ", 320, 180, 2); var ocl = oc.layers.add(ocp); ocl.name = "Occ Plate"; ids.occ = oc.id;',
      'var oci = oc.layers.addSolid([0.9, 0.2, 0.6], "Occ INSERT", 200, 100, 1); oci.moveBefore(ocl);',
      'var ocr = oc.layers.addNull(2); ocr.name = "Occ Ref";',
      // Wave 5 fixtures.
      'var ops = mk("W5 Ops", 640, 360, 4); ids.ops = ops.id;',
      'var on = ["OpA", "OpB", "OpC", "OpD", "OpE", "OpM"];',
      "for (var j = 0; j < on.length; j++) ops.layers.addSolid([0.4, 0.5, 0.6], on[j], 100, 100, 1);",
      'var alt = mk("W5 Alt", 320, 180, 2); var al = alt.layers.addSolid([0.9, 0.3, 0.3], "Alt", 100, 100, 1); ids.alt_item = al.source.id;',
      'var fxc = mk("W5 FX", 640, 360, 2); fxc.layers.addSolid([0.3, 0.3, 0.4], "Backdrop", 640, 360, 1); ids.fx = fxc.id;',
      'var kc = mk("W5 Key", 640, 360, 4); kc.layers.addSolid([1, 0.5, 0], "Keys", 80, 80, 1); kc.layers.addSolid([0, 0.5, 1], "Keys2", 80, 80, 1); ids.key = kc.id;',
      'var tc = mk("W5 Text", 640, 360, 4); var tl = tc.layers.addText("W5 text"); tl.name = "W5Text"; ids.text = tc.id;',
      'ids.d3 = mk("W5 3D", 640, 360, 4).id;',
      'var sg = mk("W5 Settings", 640, 360, 4); sg.layers.addSolid([0.2, 0.2, 0.25], "Fill", 640, 360, 1); ids.settings = sg.id;',
      "return ids;",
    ].join("\n"),
  });
  const WS = w45.result ?? {};
  if (typeof WS.planar !== "number" || typeof WS.ops !== "number") throw new Error("Could not build the waves 4-5 scene: " + brief(w45));
  const compCount = async () => (await call("ae_get_project", { type: "comp", limit: 1 })).total;

  // ---------- wave 4: planar tracking (ae_track_multi, ae_track_read, ae_track_apply) ----------
  {
    const PL = WS.planar;
    const wholePlate = { rect: [0, 0, 480, 270] };
    r = await call("ae_track_multi", { comp_id: PL, auto_points: { region: wholePlate, count: 4 }, ref_time: 0, start: 0, end: 0.2, model: "similarity", preview: true });
    check(
      "ae_track_multi (auto points)",
      r.ok === true && r.complete === true && r.frames >= 5 && r.frames_ok >= r.frames - 1 && fs.existsSync(String(r.preview_path)) && fs.existsSync(String(r.track_path)),
      `${r.frames_ok}/${r.frames} frames, ${r.points?.length} points, rms ${JSON.stringify(r.rms_px)}; ${r.message ?? ""}`
    );
    const planarTrack = r.track_id;
    // ae_track_join: the same plate tracked from a later reference frame, joined onto the first (3 or more shared frames).
    {
      const later = await call("ae_track_multi", { comp_id: PL, auto_points: { region: wholePlate, count: 4 }, ref_time: 0.2, start: 0.08, end: 0.32, model: "similarity", preview: false });
      const j = later.ok === true && typeof planarTrack === "string" ? await call("ae_track_join", { comp_id: PL, base: { track_id: planarTrack }, add: { track_id: later.track_id } }) : later;
      check(
        "ae_track_join (a track from a later reference joined onto the first)",
        j.ok === true && typeof j.track_id === "string" && j.first_time === 0 && j.last_time >= 0.3 && j.frames_ok >= j.frames - 1 && j.join?.shared_frames >= 3,
        `${j.frames_ok}/${j.frames} frames ${j.first_time}-${j.last_time} s; shared ${j.join?.shared_frames}; disagreement ${js(j.join?.disagreement_px, 80)}; ${why(j)}`
      );
    }
    // ae_track_edges: the track's corners put on the plate's own sides frame by frame (a short range), saved as a new track.
    {
      const te = typeof planarTrack === "string" ? await call("ae_track_edges", { comp_id: PL, track: { track_id: planarTrack }, corners: [[120, 70], [360, 70], [360, 200], [120, 200]], ref_time: 0, start: 0, end: 0.12, follow: false }) : { ok: false, message: "no track" };
      check(
        "ae_track_edges (a track's corners measured on the plate's own sides)",
        te.ok === true && typeof te.track_id === "string" && te.frames_measured >= 3 && Array.isArray(te.corners) && te.corners.length === 4,
        `${te.frames_measured} frames measured (${te.kind}), moved ${js(te.moved, 80)}; ${why(te)}`
      );
    }
    // ae_photoshop_fill: a still that is not there is refused before Photoshop is started.
    {
      const pf = await call("ae_photoshop_fill", { file: path.join(os.tmpdir(), "chroma-smoke-no-such-still.png"), polygons: [[[0, 0], [10, 0], [10, 10]]], user_confirmed: true });
      check("ae_photoshop_fill (a missing still refused, Photoshop not started)", pf.ok === false && pf.error === "not_found", why(pf));
    }
    // A small budget stops with a continue id; the continue finishes the track.
    r = await call("ae_track_multi", { comp_id: PL, auto_points: { region: wholePlate, count: 4 }, ref_time: 0, start: 0, end: 0.2, max_frames: 3, preview: false });
    if (r.ok && r.complete === false && r.continue_track_id) {
      const cont = await call("ae_track_multi", { comp_id: PL, continue_track_id: r.continue_track_id, preview: false });
      check("ae_track_multi (continue after a small budget)", cont.ok === true && cont.complete === true, `${cont.frames} frames after the continue`);
    } else {
      check("ae_track_multi (small budget)", r.ok === true && r.complete === true, "finished inside the budget");
    }
    // isolate_layers renders a temporary copy with only the plate on, and removes it in the same call.
    r = await call("ae_track_multi", { comp_id: PL, auto_points: { region: wholePlate, count: 4 }, ref_time: 0, start: 0, end: 0.08, isolate_layers: [{ name: "Plate" }], preview: false, expect });
    check("ae_track_multi (isolate_layers, expect)", r.ok === true && r.temp_comp?.copy_removed === true && r.receipt?.matches === true, `${r.frames_ok}/${r.frames} frames; ${why(r)}`);
    r = await call("ae_track_multi", { comp_id: PL, auto_points: { region: wholePlate, count: 4 }, ref_time: 0, start: 0, end: 0.08, model: "perspective", preview: false });
    check("ae_track_multi (perspective with 4 points is allowed, with a note)", r.ok === true || /needs 4|bad_args/.test(JSON.stringify(r)), `${r.ok} ${(r.notes ?? []).length} note(s); ${r.message ?? ""}`.slice(0, 160));

    // Write the track as nulls, then read the nulls back as a track and compare.
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "nulls", null_prefix: "W4 Plate", solved_null: true, expect });
    check("ae_track_apply (nulls, solved null)", r.ok === true && r.applied === true && r.receipt?.matches === true && (r.nulls?.length ?? 0) >= 2, `${r.nulls?.length} nulls, ${r.frames_written} frames; ${why(r)}`);
    const nullNames = (r.nulls ?? []).map((n) => n.name).filter((n) => !/solved/i.test(String(n)));
    if (nullNames.length > 0) {
      r = await call("ae_track_read", { comp_id: PL, source: { nulls: nullNames.map((name) => ({ name })), model: "similarity" }, preview: false });
      check("ae_track_read (nulls)", r.ok === true && r.frames >= 2 && r.rms_px?.max < 2, `${r.frames} frames, rms ${JSON.stringify(r.rms_px)}; ${r.message ?? ""}`);
    } else {
      skip("ae_track_read (nulls)", "ae_track_apply nulls returned no point nulls to read back");
    }
    r = await call("ae_track_read", { comp_id: PL, source: { track_id: planarTrack }, preview: false });
    check("ae_track_read (a stored track_id)", r.ok === true && r.track_id === planarTrack, `${r.frames} frames`);
    r = await call("ae_track_read", { comp_id: PL, source: { transform: { layer: { name: "Plate" } } }, preview: false });
    check("ae_track_read (transform: the plate's own keys)", r.ok === true && r.frames >= 5 && r.model === "similarity", `${r.frames} frames, model ${r.model}; ${r.message ?? ""}`);

    // A Corner Pin on a solid, then the same track as a layer transform, CC Power Pin and transform + residual pin on others.
    for (const [nm, size] of [["W4 Pin", [200, 120]], ["W4 Pin2", [200, 120]], ["W4 Pin3", [200, 120]], ["W4 Pin4", [200, 120]], ["W4 Pin5", [200, 120]]]) {
      await call("ae_create_layer", { comp_id: PL, type: "solid", name: nm, color: [1, 0, 0], width: size[0], height: size[1], expect });
    }
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "corner_pin", layer: { name: "W4 Pin" }, expect });
    check("ae_track_apply (corner_pin)", r.ok === true && r.applied === true && r.receipt?.matches === true, `${r.frames_written} frames, effect index ${r.written?.[0]?.effect_index}; ${why(r)}`);
    r = await call("ae_track_read", { comp_id: PL, source: { corner_pin: { layer: { name: "W4 Pin" } } }, preview: false });
    check("ae_track_read (corner_pin)", r.ok === true && r.model === "perspective" && Array.isArray(r.source_info?.param_table), `param table: ${JSON.stringify(r.source_info?.param_table)}`);
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "transform", layer: { name: "W4 Pin" }, replace_keys: true, expect });
    check("ae_track_apply (transform)", r.ok === true && r.applied === true && r.receipt?.matches === true, `${r.frames_written} frames; ${why(r)}`);
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "power_pin", layer: { name: "W4 Pin2" }, expect });
    check("ae_track_apply (power_pin)", r.ok === true && r.applied === true && r.receipt?.matches === true, `${r.frames_written} frames; ${why(r)}`);
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "transform_pin", layer: { name: "W4 Pin3" }, expect });
    check("ae_track_apply (transform_pin)", r.ok === true && r.applied === true && r.receipt?.matches === true, `${r.frames_written} frames; ${why(r)}`);
    // refit_model / smooth_frames: written from an adjusted copy saved under a new track_id; the original track stays.
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "corner_pin", layer: { name: "W4 Pin5" }, refit_model: "translate", smooth_frames: 1, expect });
    check(
      "ae_track_apply (refit_model and smooth_frames: an adjusted copy under a new track_id)",
      r.ok === true && r.applied === true && r.receipt?.matches === true && r.track_adjusted?.model === "translate" && r.track_adjusted?.from_track_id === planarTrack && r.track_id === r.track_adjusted?.track_id && r.track_id !== planarTrack,
      `corner shake ${JSON.stringify(r.track_adjusted?.corner_jitter_px)}; ${why(r)}`
    );
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "transform", layer: { name: "W4 Pin4" }, range: { start: 0, end: 0.08 }, expect });
    check("ae_track_apply (transform, a time range)", r.ok === true && r.applied === true && r.receipt?.matches === true && r.frames_written <= 4, `${r.frames_written} frames; ${why(r)}`);
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "transform", layer: { name: "W4 Pin" }, expect });
    check("ae_track_apply (keys already on the layer refuse the write without replace_keys)", refused(r), why(r).slice(0, 120));
    // The host's refusals, on layers built for them: a 3D layer and a layer with separated Position dimensions.
    for (const nm of ["W4 Pin 3D", "W4 Pin Sep"]) await call("ae_create_layer", { comp_id: PL, type: "solid", name: nm, color: [0, 1, 0], width: 100, height: 60, expect });
    await call("ae_run_jsx", {
      mutates: true,
      label: "qa smoke: a 3D layer and separated Position",
      expect: { ...expect, comp_id: PL },
      code: `var c = app.project.itemByID(${PL}); c.layer("W4 Pin 3D").threeDLayer = true; c.layer("W4 Pin Sep").property("ADBE Transform Group").property("ADBE Position").dimensionsSeparated = true; return 1;`,
    });
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "transform", layer: { name: "W4 Pin 3D" }, expect });
    check("ae_track_apply (a 3D layer is refused before anything changes)", refused(r) && /3D layer; planar tracks work in 2D only/.test(why(r)), why(r).slice(0, 120));
    r = await call("ae_track_apply", { comp_id: PL, track: { track_id: planarTrack }, mode: "transform", layer: { name: "W4 Pin Sep" }, expect });
    check("ae_track_apply (separated Position dimensions are refused before anything changes)", refused(r) && /separated Position dimensions/.test(why(r)), why(r).slice(0, 120));
    await call("ae_create_comp", { mode: "new", name: "W4 Anamorphic", width: 160, height: 90, pixel_aspect: 2, fps: 25, duration: 1, expect });
    const ana = await compIdByName("W4 Anamorphic");
    r = await call("ae_track_multi", { comp_id: ana, auto_points: { region: { rect: [0, 0, 160, 90] }, count: 4 }, ref_time: 0, start: 0, end: 0.2, preview: false });
    // Non-square pixels are tracked in comp pixels (#24): an empty comp may still be refused, for its blank frame, not for its pixels.
    check("ae_track_multi (a comp with non-square pixels is not refused for its pixels)", (r.ok === true || refused(r)) && !/square pixels only/.test(why(r)), r.ok === true ? "tracked" : why(r).slice(0, 120));
    await call("ae_run_jsx", {
      mutates: true,
      label: "qa smoke: remove planar layers",
      expect: { ...expect, comp_id: PL },
      code: `var c = app.project.itemByID(${PL}); for (var i = c.numLayers; i >= 1; i--) { var n = c.layer(i).name; if (n.indexOf("W4 Plate ") === 0 || n.indexOf("W4 Pin") === 0) c.layer(i).remove(); } return c.numLayers;`,
    });
    skip("ae_track_read (tracker: AE Tracker points)", "the scratch project has no AE Tracker data, and a script cannot make any");
  }

  // ---------- wave 4: stabilize (ae_stabilize, ae_stabilize_roundtrip) ----------
  {
    const ST = WS.stab;
    // FIRST wave 4 live check: does a guide layer inside a nested comp stay out of the parent's render and of saveFrameToPng?
    const stabTrack = { transform: { layer: { name: "Plate" } }, model: "translate", ref_time: 0 };
    r = await call("ae_stabilize_roundtrip", { comp_id: ST, plate: { name: "StabR" }, track: stabTrack, pad_px: 40, expect });
    check("ae_stabilize_roundtrip (build)", r.ok === true && r.applied === true && r.receipt?.matches === true && typeof r.roundtrip_error_px === "number" && r.roundtrip_error_px < 0.05, `error ${r.roundtrip_error_px} px; ${why(r)}`);
    const rigWork = r.work_comp?.id;
    const rigOuter = r.outer_layer?.id;
    if (Array.isArray(r.picture_change)) {
      check(
        "ae_stabilize_roundtrip (the guide layer stays out of the shot: picture_change is 0)",
        r.guide_plate_renders_suspected !== true && r.picture_change.every((p) => p.mean_abs_diff !== null && p.mean_abs_diff < 1),
        `picture_change ${JSON.stringify(r.picture_change)}; suspected ${r.guide_plate_renders_suspected}`
      );
    } else {
      skip("ae_stabilize_roundtrip (picture_change)", `the build returned no picture_change (${r.sheet_error ?? "no renders were made"})`);
    }
    r = await call("ae_stabilize_roundtrip", { comp_id: ST, action: "remove", rig_layer: { id: rigOuter }, expect });
    check("ae_stabilize_roundtrip (remove)", r.ok === true && r.applied === true && r.receipt?.matches === true && r.removed?.work_comp?.id === rigWork, `removed ${JSON.stringify(r.removed)}; ${why(r)}`);

    r = await call("ae_stabilize", { comp_id: ST, layer: { name: "StabA" }, track: stabTrack, verify: false, sheets: false, expect });
    check("ae_stabilize (layer_transform, lock)", r.ok === true && r.applied === true && r.receipt?.matches === true && r.target === "layer_transform" && r.frames_written >= 2, `${r.frames_written} keys; ${why(r)}`);
    r = await call("ae_stabilize", { comp_id: ST, layer: { name: "StabB" }, track: stabTrack, target: "transform_effect", edges: "motion_tile", shutter_angle: 90, verify: false, sheets: false, expect });
    check(
      "ae_stabilize (transform_effect + motion_tile): LIVE CHECK the param_tables",
      r.ok === true && r.applied === true && r.receipt?.matches === true && (r.param_tables?.transform_effect ?? []).some((p) => p.role === "rotation"),
      `${JSON.stringify(r.param_tables)}; ${why(r)}`
    );
    r = await call("ae_stabilize", { comp_id: ST, layer: { name: "StabB" }, track: stabTrack, target: "transform_effect", expect });
    check("ae_stabilize (a plate that already has a Stabilize Transform is refused)", refused(r), why(r).slice(0, 120));
    r = await call("ae_stabilize", { comp_id: ST, layer: { name: "StabC" }, track: stabTrack, target: "transform_effect", edges: "scale_to_fill", mode: "smooth", verify: false, sheets: false, expect });
    check("ae_stabilize (smooth, scale_to_fill)", r.ok === true && r.applied === true && r.receipt?.matches === true && (r.zoom === undefined || r.zoom >= 1), `zoom ${r.zoom}; ${why(r)}`);
    r = await call("ae_stabilize", { comp_id: ST, layer: { name: "StabD" }, track: stabTrack, target: "corner_pin", verify: false, sheets: false, expect });
    check("ae_stabilize (corner_pin)", r.ok === true && r.applied === true && r.receipt?.matches === true && r.target === "corner_pin", `${r.frames_written} keys; ${why(r)}`);
    // The residual check (verify: true) renders and measures at the track's points, so the picture must really move inside the frame.
    // W4 StabV holds a panning precomp on an unkeyed layer; ae_track_multi tracks it, and ae_stabilize locks it with that track.
    const vt = await call("ae_track_multi", { comp_id: WS.stabv, auto_points: { region: { rect: [0, 0, 480, 270] }, count: 4 }, ref_time: 0, start: 0, end: 0.2, model: "similarity", preview: false });
    r = await call("ae_stabilize", { comp_id: WS.stabv, layer: { name: "Plate" }, track: { track_id: vt.track_id }, verify: true, verify_frames: 3, sheets: false, max_renders: 8, expect });
    check(
      "ae_stabilize (verify: residual motion measured at the track's points, under 2 px)",
      vt.ok === true && r.ok === true && r.applied === true && typeof r.residual?.rms_px === "number" && r.residual.rms_px < 2,
      `track ${vt.ok} (${vt.message ?? "ok"}); residual ${JSON.stringify(r.residual)?.slice(0, 140)}; meets the 0.5 px target: ${r.residual?.meets_target}; ${r.verify_error ?? why(r)}`
    );
  }

  // ---------- wave 4: clean plate, patch checks and fits, inpaint ----------
  {
    const CL = WS.clean;
    const hole = { rect: [160, 90, 80, 60] }; // [x, y, w, h], planar's region form
    const holeBox = { kind: "rect", rect: [160, 90, 240, 150] }; // [x0, y0, x1, y1], the patch tools' form
    const pick = await call("ae_cleanplate_pick", { comp_id: CL, region: hole, mode: "static", start: 0, end: 0.4, every_n: 4, max_renders: 12, contact_sheet: true });
    check("ae_cleanplate_pick", pick.ok === true && typeof pick.recommended_ref_time === "number" && /^sampled \d+ of \d+$/.test(String(pick.sampled)), `ref ${pick.recommended_ref_time}, ${pick.sampled}; ${pick.message ?? ""}`);
    check("ae_cleanplate_pick (contact sheet)", fs.existsSync(String(pick.contact_sheet_path)), String(pick.contact_sheet_path ?? "no sheet").slice(-40));
    const refT = typeof pick.recommended_ref_time === "number" ? pick.recommended_ref_time : 0;
    const setup = await call("ae_cleanplate_setup", { comp_id: CL, plate: { name: "Plate" }, source: "freeze", ref_time: refT, region: hole, name: "W4 Patch", expect });
    // A written patch whose picture check did not pass answers ok:false, code picture_check_failed, applied true: still a written patch.
    check("ae_cleanplate_setup (freeze)", (setup.ok === true || setup.code === "picture_check_failed") && setup.applied === true && setup.receipt?.matches === true && typeof setup.patch_layer?.id === "number", `${why(setup)}; picture ${setup.picture?.verdict}`);
    check("ae_cleanplate_setup (freeze: needs_fix until the hole is cleaned, and why)", setup.needs_fix === true && /frozen_or_unpainted_frame/.test(String(setup.needs_fix_reason)) && (setup.fixes_in_order ?? []).length >= 2, `${(setup.fixes_in_order ?? []).length} fixes in order; reason ${setup.needs_fix_reason}`);
    check("ae_cleanplate_setup (freeze: the picture block, report_to_user, the finishing checks left pending)", pictureProblems(setup.picture).length === 0 && typeof setup.report_to_user === "string" && setup.report_to_user !== "" && pictureNearTop(setup), `verdict ${setup.picture?.verdict}; checks ${(setup.picture?.checks ?? []).map((c) => `${c.check}:${c.verdict}`).join(" ")}; pending ${(setup.picture?.pending_finish ?? []).map((c) => c.check).join(",")}; ${pictureProblems(setup.picture).join("; ")}`);
    check("ae_cleanplate_setup (the patch comp is comp-sized, the sheet is written)", setup.patch_comp?.width === 480 && setup.patch_comp?.height === 270 && typeof setup.before_after_sheet === "string", `${setup.patch_comp?.name} ${setup.patch_comp?.width}x${setup.patch_comp?.height}`);
    const patchId = setup.patch_layer?.id;
    const clone = await call("ae_cleanplate_setup", { comp_id: WS.clone, plate: { name: "Plate" }, source: "clone_offset", offset: { dx: 120, dy: 0, frames: 0 }, ref_time: 0, region: hole, feather_px: 10, expansion_px: 1, name: "W4 Clone", expect });
    // The arguments need no fix for a clone; needs_fix is true only when the measured picture is fail or not_verified, and then says so.
    const cloneBad = ["fail", "not_verified"].includes(clone.picture?.verdict);
    check("ae_cleanplate_setup (clone_offset: needs_fix only from a measured picture, expansion raised to half the feather)", (clone.ok === true || clone.code === "picture_check_failed") && clone.applied === true && clone.needs_fix === cloneBad && (cloneBad ? clone.needs_fix_reason === "picture_check" : clone.needs_fix_reason === undefined) && clone.mask?.expansion_px === 5 && pictureProblems(clone.picture).length === 0 && typeof clone.report_to_user === "string", `needs_fix ${clone.needs_fix} (${clone.needs_fix_reason ?? "no reason"}), picture ${clone.picture?.verdict}, expansion ${clone.mask?.expansion_px}; ${why(clone)}`);
    r = await call("ae_cleanplate_setup", { comp_id: WS.locked, plate: { name: "Plate" }, source: "freeze", ref_time: 0, region: hole, expect });
    check("ae_cleanplate_setup (a locked plate is refused before anything changes)", r.ok === false, why(r).slice(0, 120));

    // patch_check and region_stats on the freeze patch, few frames (neighbours 0.04 s apart, so pops are measurable).
    if (typeof patchId === "number") {
      const compsBefore = await compCount();
      r = await call("ae_patch_check", { comp_id: CL, patch_layers: [{ id: patchId }], times: [0, 0.04, 0.08, 0.12], grain_probes: 1, max_renders: 40, expect });
      check("ae_patch_check (footprint from the patch layer's masks)", r.applied === true && r.temp_comp?.copy_removed === true && r.receipt?.matches === true && Array.isArray(r.checks) && r.checks.length >= 3 && Boolean(r.series_path), `verdict ${r.verdict}, ${r.checks?.length} checks; ${r.sampled?.note}; ${why(r)}`);
      check("ae_patch_check (leaves no copy)", (await compCount()) === compsBefore, `${compsBefore} comps`);
      r = await call("ae_patch_check", { comp_id: CL, patch_layers: [{ id: patchId }], region: holeBox, times: [0, 0.04, 0.08, 0.12], grain_probes: 0, max_renders: 4, expect });
      check("ae_patch_check (a render budget cuts the run and says so)", r.applied === true && r.temp_comp?.copy_removed === true && r.render_budget?.cut === true && r.sampled?.frames_measured < r.sampled?.frames_sampled, `budget ${JSON.stringify(r.render_budget)}; measured ${r.sampled?.frames_measured} of ${r.sampled?.frames_sampled}; ${r.sampled?.note}`);
      r = await call("ae_region_stats", { comp_id: CL, regions: [{ name: "centre", shape: holeBox }], times: [0, 0.04, 0.08], max_samples: 4 });
      check("ae_region_stats (read-only)", r.ok === true && r.read_only === true && (r.regions?.[0]?.frames?.length ?? 0) >= 2, `${r.regions?.[0]?.frames?.length} frames; ${r.sampled?.note}; ${r.message ?? ""}`);
      check("ae_region_stats (series, graph and region image are written)", fs.existsSync(String(r.series_path)) && fs.existsSync(String(r.graph_path)) && fs.existsSync(String(r.regions_png)), `${String(r.graph_path ?? "").slice(-30)}`);
      const trkRead = await call("ae_track_read", { comp_id: CL, source: { transform: { layer: { name: "Plate" } } }, preview: false });
      r = await call("ae_region_stats", { comp_id: CL, regions: [{ name: "tracked", shape: holeBox, track: { track_id: trkRead.track_id } }], times: [0, 0.04, 0.08], max_samples: 4 });
      check("ae_region_stats (a region that follows a track)", r.ok === true && r.regions?.[0]?.tracked === true, `${r.regions?.[0]?.frames?.length} frames; ${r.message ?? ""}`);
      r = await call("ae_region_stats", { comp_id: CL, regions: [{ shape: holeBox }], hide_layers: [{ id: patchId }], times: [0, 0.08], max_samples: 2, expect });
      check("ae_region_stats (hide_layers: a temporary copy, removed again)", r.applied === true && r.temp_comp?.copy_removed === true && r.receipt?.matches === true, why(r));

      const fit = { comp_id: CL, layer: { id: patchId }, region: holeBox, ref_time: 0, expect };
      r = await call("ae_patch_color_match", { ...fit, start: 0, end: 0.2, step: 2, dry_run: true });
      check("ae_patch_color_match (dry_run)", r.ok !== false && r.complete === true && r.temp_comp?.copy_removed === true && r.receipt?.matches === true, `${r.curves?.samples?.length} samples; swing ${r.drift?.flicker_luma_swing}; ${r.message ?? ""}`);
      r = await call("ae_patch_color_match", { ...fit, start: 0, end: 0.2, step: 2 });
      check("ae_patch_color_match (levels)", r.ok !== false && r.complete === true && (r.applied === false || (r.write?.applied === true && r.write?.receipt?.matches === true)), `applied ${r.applied}; ${(r.write?.receipt?.mismatches ?? []).map((m) => m.message).join("; ")}; ${r.message ?? ""}`);
      r = await call("ae_patch_color_match", { ...fit, start: 0, end: 0.2, step: 1, max_renders: 4, dry_run: true });
      check("ae_patch_color_match (max_renders gives a continue_id or finishes)", r.ok !== false && (r.complete === true || typeof r.continue_id === "string"), `complete ${r.complete}, continue ${r.continue_id}`);
      r = await call("ae_patch_grain", { comp_id: CL, layer: { id: patchId }, region: holeBox, ref_time: 0, start: 0, end: 0.2, samples: 2, dry_run: true, expect });
      check("ae_patch_grain (dry_run: measure only)", r.ok !== false && r.sigma_before?.plate_ring?.spatial?.length === 3, `ring ${JSON.stringify(r.sigma_before?.plate_ring?.spatial)}, patch ${JSON.stringify(r.sigma_before?.patch?.spatial)}, frozen ${r.sigma_before?.frozen_grain}; ${r.message ?? ""}`);
      r = await call("ae_patch_grain", { comp_id: CL, layer: { id: patchId }, region: holeBox, ref_time: 0, start: 0, end: 0.2, samples: 2, rounds: 1, expect });
      check("ae_patch_grain (add and tune)", r.ok !== false && (r.grain_added === false || (r.write?.applied === true && r.write?.receipt?.matches === true)), `intensity ${r.start_intensity} -> ${r.final_intensity}; mode index ${r.write?.grain?.viewing_mode_index}; converged ${r.converged}; ${r.message ?? ""}`);
      if (r.grain_added === true) check("ae_patch_grain (Size from the plate's grain texture)", typeof r.size === "number" && ["measured", "default"].includes(r.size_from) && "plate_lag1" in (r.grain_texture ?? {}), `size ${r.size} (${r.size_from}); plate texture ${r.grain_texture?.plate_lag1}, patch ${r.grain_texture?.patch_lag1}`);
      r = await call("ae_patch_finish", { comp_id: CL, layer: { id: patchId }, region: holeBox, ref_time: 0, start: 0, end: 0.2, samples: 3, dry_run: true, expect });
      check("ae_patch_finish (dry_run: the plan)", r.ok !== false && r.applied === false && typeof r.measured === "object", `plan ${JSON.stringify(Object.keys(r.plan ?? {}))}; ${r.message ?? ""}`);
      r = await call("ae_patch_finish", { comp_id: CL, layer: { id: patchId }, region: holeBox, ref_time: 0, start: 0, end: 0.2, samples: 3, expect });
      check("ae_patch_finish", r.ok !== false && (r.applied === false || (r.write?.applied === true && r.write?.receipt?.matches === true)), `${(r.write?.receipt?.mismatches ?? []).map((m) => m.message).join("; ")}; ${r.message ?? ""}`);
    } else {
      skip("ae_patch_check / ae_region_stats / ae_patch_color_match / ae_patch_grain / ae_patch_finish", "ae_cleanplate_setup made no patch layer to measure");
    }

    // inpaint: spatial first (one render of the isolated plate), then temporal with an object that moves, placed masked in a scratch comp.
    const IP = WS.inpaint;
    const inp = await call("ae_inpaint_plate", { comp_id: IP, plate_layer: { name: "Plate" }, regions: [{ rect: [160, 90, 60, 60] }], method: "spatial", spatial: "diffuse", grow_px: 4, expect });
    check("ae_inpaint_plate (spatial: the picture block, report_to_user and the low-confidence check)", pictureProblems(inp.picture).length === 0 && typeof inp.report_to_user === "string" && inp.report_to_user !== "" && pictureCheck(inp, "low_confidence") !== undefined && pictureNearTop(inp), `${pictureCheckLines(inp.picture, 200)}; ${pictureProblems(inp.picture).join("; ")}`);
    check("ae_inpaint_plate (spatial: applied, clean receipt, still imported)", inp.applied === true && inp.receipt?.matches === true && typeof inp.item?.id === "number", `${pictureCheckLines(inp.picture, 120)}; ${why(inp)}; ${inp.message ?? ""}`);
    check("ae_inpaint_plate (spatial: the whole hole is spatial, png in the plates folder, plate copy removed)", (inp.fill?.filled?.spatial_share ?? 0) >= 0.99 && /Chroma[\\/]MCP[\\/][^\\/]+ plates[\\/]/.test(String(inp.fill?.png_path)) && inp.fill?.plate_copy?.removed === true, `spatial ${inp.fill?.filled?.spatial_share}; ${String(inp.fill?.png_path).slice(-40)}`);
    const inp2 = await call("ae_inpaint_plate", { comp_id: IP, plate_layer: { name: "Plate" }, regions: [{ rect: [160, 90, 60, 60] }], method: "auto", object_moves: true, ref_time: 0.1, start: 0, end: 0.2, max_frames: 6, place_in_comp: { comp_id: WS.inp_out, mode: "masked" }, expect });
    check("ae_inpaint_plate (temporal: the picture block, and a failed one is still written)", pictureProblems(inp2.picture).length === 0 && typeof inp2.report_to_user === "string" && (inp2.picture?.verdict === "fail" ? inp2.ok === false && inp2.code === "picture_check_failed" && inp2.applied === true : inp2.ok === true), `${pictureCheckLines(inp2.picture, 200)}`);
    check("ae_inpaint_plate (temporal, placed masked in another comp)", inp2.applied === true && inp2.receipt?.matches === true && Boolean(inp2.layer), `${pictureCheckLines(inp2.picture, 120)}; ${why(inp2)}; ${inp2.message ?? ""}`);
    check("ae_inpaint_plate (a second still does not overwrite the first)", Boolean(inp2.fill?.png_path) && inp2.fill?.png_path !== inp.fill?.png_path, String(inp2.fill?.png_path).slice(-40));
    r = await call("ae_inpaint_plate", { comp_id: IP, plate_layer: { name: "Plate" }, regions: [{ rect: [0, 0, 100000, 100000] }], expect });
    check("ae_inpaint_plate (a hole over 25% of the frame is refused)", r.ok === false && r.error === "refused", `${r.error}: ${String(r.message ?? "").slice(0, 100)}`);

    // source still renders the frame to a PNG beside the saved project (no painted file needed), and reload reads it again.
    const still = await call("ae_cleanplate_setup", { comp_id: CL, plate: { name: "Plate" }, source: "still", ref_time: 0, region: hole, name: "W4 Still", expect });
    // Nothing is painted yet, so there is nothing to measure: ok, needs_fix, and a warn that says the check runs on reload.
    check(
      "ae_cleanplate_setup (still: the frame rendered to a PNG beside the project; not painted yet, so no picture check, needs_fix, and a warn that says so)",
      still.ok === true && still.applied === true && typeof still.patch_comp?.id === "number" && still.needs_fix === true && still.picture?.verdict === "warn" && still.picture?.checks?.[0]?.check === "still_not_painted",
      `needs_fix ${still.needs_fix} (${still.needs_fix_reason ?? "no reason"}); picture ${still.picture?.verdict}: ${still.picture?.checks?.[0]?.check}; ${why(still)}`
    );
    if (typeof still.patch_comp?.id === "number") {
      r = await call("ae_cleanplate_setup", { comp_id: CL, action: "reload", patch_comp_id: still.patch_comp.id, expect });
      check("ae_cleanplate_setup (reload: the still is read again, no dialog; the patch is checked again)", (r.ok === true || r.code === "picture_check_failed") && r.applied !== false && r.reloaded === true && pictureProblems(r.picture).length === 0 && typeof r.report_to_user === "string" && typeof r.needs_fix === "boolean", `picture ${r.picture?.verdict}; needs_fix ${r.needs_fix} (${r.needs_fix_reason ?? "no reason"}); ${why(r)}`);
    }
  }

  // ---------- wave 4: mattes (ae_mask_follow, ae_garbage_matte, ae_caf_prep) ----------
  {
    const MT = WS.matte;
    const tr0 = await call("ae_track_read", { comp_id: MT, source: { transform: { layer: { name: "Plate" } } }, preview: false });
    const trk = tr0.track_id;
    check("ae_track_read (transform, for the mattes)", tr0.ok === true && typeof trk === "string", `${tr0.frames} frames`);
    r = await call("ae_mask_follow", { comp_id: MT, layer: { name: "Plate" }, new_mask: { region: { rect: [100, 60, 120, 80] }, name: "Smoke follow" }, track: { track_id: trk }, mode: "subtract", expansion: 3, expect });
    check("ae_mask_follow (new mask, tracked)", r.applied === true && r.receipt?.matches === true && r.mask !== undefined && r.frames?.keyed >= 2, `${r.frames?.keyed}/${r.frames?.solved} keys, bezier err ${r.max_bezier_error_px}; ${why(r)}`);
    r = await call("ae_mask_follow", { comp_id: MT, layer: { name: "Plate" }, mask: { name: "Smoke follow" }, track: { track_id: trk }, replace_keys: true, scale_feather: true, feather: 8, expect });
    check("ae_mask_follow (existing mask, replace keys, scaled feather)", r.applied === true && r.receipt?.matches === true && !r.feather_fallback && !r.path_error && !r.work_area_error, `${why(r)}`);
    r = await call("ae_garbage_matte", { comp_id: MT, targets: [{ name: "Plate" }], region: { ellipse: [240, 135, 60, 40] }, track: { track_id: trk }, matte_type: "alpha", name: "Smoke GM", feather: 6, choke: 2, replace_existing_matte: true, expect });
    check("ae_garbage_matte (tracked, hidden, choke)", r.applied === true && r.receipt?.matches === true, `choke ${JSON.stringify(r.choke)}; keys ${JSON.stringify(r.frames)}; ${why(r)}`);
    r = await call("ae_caf_prep", { comp_id: MT, layer: { name: "Plate" }, new_mask: { region: { rect: [200, 150, 80, 60] }, name: "Smoke CAF" }, track: { track_id: trk }, expansion: 6, expect });
    check("ae_caf_prep (tracked Subtract mask, work area)", r.applied === true && r.receipt?.matches === true && Array.isArray(r.instructions) && r.instructions.length >= 5 && r.open_panel?.tool === "ae_open_panel", `work area ${JSON.stringify(r.work_area)}; ${why(r)}`);
    r = await call("ae_caf_prep", { comp_id: MT, layer: { name: "Plate" }, find_fill: true });
    check("ae_caf_prep (find_fill, read only)", r.ok === true && r.find_fill === true && Array.isArray(r.candidates), `${r.candidates?.length} candidate(s)`);
    skip("ae_caf_prep (the Content-Aware Fill itself)", "Generate Fill Layer has no scripting API; only the prep and find_fill are covered");
  }

  // ---------- wave 4: screen replacement (ae_screen_corners, ae_screen_replace) ----------
  {
    const SR = WS.screen;
    // SR INSERT goes directly above the screen layer, so the second write sits under the first: the first is switched off for it.
    const setLayersEnabled = async (compId, names, on) =>
      call("ae_run_jsx", { mutates: true, label: `qa smoke: switch ${on ? "on" : "off"} the earlier insert`, expect, code: `var c = app.project.itemByID(${compId}); var want = ${JSON.stringify(names)}; var n = 0; for (var i = 1; i <= c.numLayers; i++) { var l = c.layer(i); for (var k = 0; k < want.length; k++) { if (l.name === want[k]) { l.enabled = ${on ? "true" : "false"}; n++; } } } return n;` });
    const trueCorners = [[160, 90], [320, 90], [320, 180], [160, 180]];
    const guess = [[164, 86], [324, 93], [322, 184], [157, 177]];
    r = await call("ae_screen_corners", { comp_id: SR, ref_time: 0, corners: guess, search_px: 14, preview: true });
    const snapped = r.corners_snapped;
    check(
      "ae_screen_corners (snaps rough corners onto a step edge)",
      r.ok === true && r.read_only === true && r.corners?.length === 4 && Array.isArray(snapped) && trueCorners.every((t, i) => Math.hypot(snapped[i][0] - t[0], snapped[i][1] - t[1]) < 2) && fs.existsSync(String(r.preview_path)),
      `${(r.corners ?? []).map((c) => `${c.name}:${c.method}/${c.confidence}`).join(" ")}; aspect ${r.aspect?.estimate} (${r.aspect?.method}); ${r.message ?? ""}`
    );
    const trS = await call("ae_track_read", { comp_id: SR, source: { transform: { layer: { name: "SR Screen" } } }, preview: false });
    check("ae_track_read (transform, for the screen)", trS.ok === true && trS.frames >= 5, `${trS.frames} frames`);
    if (Array.isArray(snapped) && typeof trS.track_id === "string") {
      r = await replaceChosen({
        comp_id: SR,
        track: { track_id: trS.track_id },
        corners: snapped,
        ref_time: 0,
        insert: { item_id: WS.insert },
        plate: { name: "SR Screen" },
        name: "SR",
        insert_aspect: 16 / 9,
        max_samples: 4,
        contact_sheet: true,
        expect,
      });
      let acceptedNote = standInNote(r);
      if (r.code === "corners_not_verified") {
        // The corner check could not judge the snapped corners on this plate: the acceptance, said in the line.
        acceptedNote += `[corners_not_verified (${js(r.unjudged_reasons, 100)}), sent through the acceptance with a user_instruction] `;
        r = await replaceChosen({ comp_id: SR, track: { track_id: trS.track_id }, corners: snapped, ref_time: 0, insert: { item_id: WS.insert }, plate: { name: "SR Screen" }, name: "SR", insert_aspect: 16 / 9, max_samples: 4, contact_sheet: true, allow_unverified_corners: true, user_instruction: "smoke test: corners snapped by ae_screen_corners", expect });
      }
      const picLines = (x) => `picture ${x.picture?.verdict ?? "none"}: ${(x.picture?.checks ?? []).map((c) => `${c.check}=${c.verdict} (${String(c.summary).slice(0, 140)})`).join(" | ")}${slipNote(x)}`;
      check("ae_screen_replace (CC Power Pin)", r.applied === true && ["pass", "warn"].includes(r.picture?.verdict) && r.receipt?.matches === true && Boolean(r.insert?.comp) && /power_pin|corner_pin/.test(String(r.pin?.kind)) && Boolean(r.sheet_path), `${acceptedNote}${picLines(r)}; pin ${r.pin?.kind} (${r.pin?.values_used}); skipped ${JSON.stringify((r.look_skipped ?? []).map((s) => s.step))}; ${why(r)}${await coverNote(SR, r)}`);
      await setLayersEnabled(SR, ["SR INSERT"], false);
      // LIVE-ONLY facts to read off the result: pin.param_table (CC Power Pin point names and order), pin.expansion.mode, look.levels.unit, look.blur, measured.edge.sigma_px.
      r = await replaceChosen({
        comp_id: SR,
        track: { track_id: trS.track_id },
        corners: snapped,
        ref_time: 0,
        insert: { item_id: WS.insert },
        plate: { name: "SR Screen" },
        name: "SR2",
        insert_aspect: 16 / 9,
        pin: "corner_pin",
        motion_blur: "transform_pin",
        reflections: true,
        match_look: true,
        contact_sheet: false,
        max_samples: 3,
        expect,
      });
      let acceptedNote2 = standInNote(r);
      if (r.code === "corners_not_verified") {
        acceptedNote2 += `[corners_not_verified (${js(r.unjudged_reasons, 100)}), sent through the acceptance with a user_instruction] `;
        r = await replaceChosen({ comp_id: SR, track: { track_id: trS.track_id }, corners: snapped, ref_time: 0, insert: { item_id: WS.insert }, plate: { name: "SR Screen" }, name: "SR2", insert_aspect: 16 / 9, pin: "corner_pin", motion_blur: "transform_pin", reflections: true, match_look: true, contact_sheet: false, max_samples: 3, allow_unverified_corners: true, user_instruction: "smoke test: corners snapped by ae_screen_corners", expect });
      }
      check("ae_screen_replace (corner pin, transform_pin blur, reflections)", r.applied === true && ["pass", "warn"].includes(r.picture?.verdict) && r.receipt?.matches === true && r.motion_blur?.mode === "transform_pin", `${acceptedNote2}${picLines(r)}; skipped ${JSON.stringify((r.look_skipped ?? []).map((s) => s.step))}; ${why(r)}${await coverNote(SR, r)}`);
      await setLayersEnabled(SR, ["SR INSERT"], true);
      r = await replaceChosen({ comp_id: SR, track: { track_id: trS.track_id }, corners: snapped, ref_time: 0, insert: { item_id: WS.screen }, name: "SR3", expect });
      const selfCode = r.code ?? r.error;
      check("ae_screen_replace (an insert that is the target comp is refused: a comp cannot contain itself)", r.ok === false && selfCode !== "ask_first_draft" && /cannot contain itself/.test(String(r.message)), `${standInNote(r)}code ${selfCode}; ${why(r).slice(0, 120)}`);
    } else {
      skip("ae_screen_replace", "ae_screen_corners or ae_track_read gave no corners or track to use");
    }
  }

  // ---------- picture checks: the results that say when the picture is wrong (screen replace, masks and paths in comp pixels, clean plate, fill, matte edge) ----------
  // In scenes of its own (comps "PC ..."), removed again at the end. Also runs alone: --only pictures. CHROMA_SMOKE_PHOTOSHOP=1 adds the Photoshop fill.
  await pictureChecksStep(expect);

  // ---------- wave 7: keeping what crosses a green screen in front of the insert (ae_screen_foreground) ----------
  {
    const GS = WS.gs;
    const trG = await call("ae_track_read", { comp_id: GS, source: { transform: { layer: { name: "GS Ref" } } }, preview: false });
    check("ae_track_read (transform, for the green screen)", trG.ok === true && trG.frames >= 5, `${trG.frames} frames`);
    const gsCorners = [[160, 90], [320, 90], [320, 180], [160, 180]];
    // These ARE the green screen's corners. The skin-coloured hand (40 x 120) is taller than the 90 px screen and splits its key region in two,
    // so the corner check, which follows the piece that holds the middle, reads the left side at the hand's edge (about 60 px in) and refuses.
    // The hand is the point of the step (what crosses the screen), so the corners are accepted here, in the user's words, as a user would.
    const GS_CORNER_ACCEPT = { allow_corner_offset: true, user_instruction: "qa smoke: the corners are the green screen's own; the hand across it splits the key region, which the corner check cannot follow" };
    r = typeof trG.track_id === "string" ? await replaceChosen({ comp_id: GS, track: { track_id: trG.track_id }, corners: gsCorners, ref_time: 0, insert: { item_id: WS.insert }, plate: { name: "GS Plate" }, name: "GS", insert_aspect: 16 / 9, match_look: false, contact_sheet: false, ...GS_CORNER_ACCEPT, expect }) : { ok: false, message: "no track" };
    check("ae_screen_replace (green screen, for the foreground)", r.applied === true && r.receipt?.matches === true, why(r));
    if (r.applied === true) {
      r = await call("ae_screen_foreground", { comp_id: GS, insert: { name: "GS INSERT" }, plate: { name: "GS Plate" }, max_samples: 3, expect });
      const recOk = Array.isArray(r.receipts) && r.receipts.length === 3 && r.receipts.every((x) => x?.matches === true);
      check(
        "ae_screen_foreground (key, clips, wrap and sheet, measured)",
        r.ok === true && r.applied === true && r.mode === "built" && r.key?.screen === "green" && r.key.clip_white > r.key.clip_black && recOk && (r.check?.quality?.fg_see_through_pct ?? 100) < 2 && fs.existsSync(String(r.sheet_path)),
        `colour ${js(r.key?.screen_colour_8bit, 30)}; clips ${r.key?.clip_black}/${r.key?.clip_white}; wrap ${r.wrap?.strength} r${r.wrap?.map_radius_px}; quality ${js(r.check?.quality, 160)}; ${why(r)}`
      );
      // LIVE-ONLY facts to read off the result: key.measured (raw matte percentiles), wrap.fit.per_radius, check.edge.
      r = await call("ae_screen", { action: "foreground", comp_id: GS, insert: { name: "GS INSERT" }, plate: { name: "GS Plate" }, max_samples: 2, contact_sheet: false, expect });
      check("ae_screen (family: action foreground re-tunes the same parts)", r.ok === true && r.mode === "retuned", `${r.mode}; ${why(r)}`);
      r = await call("ae_screen_foreground", { comp_id: GS, insert: { name: "GS INSERT" }, remove: true, expect });
      check("ae_screen_foreground (remove: the parts taken out)", r.ok === true && r.applied === true && r.removed?.layers?.length === 5 && r.removed?.comps?.length === 3, `${js(r.removed, 160)}; ${why(r)}`);
      // The markers re-tune in paint mode when the old MARKERS layer carries the user's own comment: the old layer and its
      // paint stay, and it is the NEW paint effect that goes before Keylight. Built again (the parts were just removed), driven
      // through the host's own markers mode with a two-frame hold-out of 8x8 PNGs (the tool's markers search needs a real
      // plate with black-and-white markers; the host call is what carries the fix), and cleaned up with the parts.
      {
        const fgMk = path.join(MEDIA, "fgmk");
        fs.mkdirSync(fgMk, { recursive: true });
        for (const k of [0, 1]) fs.writeFileSync(path.join(fgMk, `GSmk_${String(k).padStart(5, "0")}.png`), Buffer.from(RED_PNG, "base64"));
        const firstMk = path.join(fgMk, "GSmk_00000.png");
        const built = await call("ae_screen_foreground", { comp_id: GS, insert: { name: "GS INSERT" }, plate: { name: "GS Plate" }, max_samples: 2, contact_sheet: false, expect });
        const mkRun = (start) =>
          call("ae_run_jsx", {
            mutates: true,
            label: "qa smoke: markers paint re-tune",
            expect,
            code: `var a = ${JSON.stringify({ comp_id: GS, mode: "markers", name: built.name, parts: built.parts, plain_markers: { first_file: firstMk, fps: 24, start, pixel_aspect: 1 }, expect })}; var r = __chromaAe.screenfgApply(a); return { mode: r.mode, replaced: r.replaced };`,
          });
        // The KEY comp's plate (the layer with Keylight), its effects in order with each Calculations paint's Second Layer, and the MARKERS layers.
        const readKey = async (label) =>
          (
            await call("ae_run_jsx", {
              mutates: false,
              label,
              code: [
                `var kc = app.project.itemByID(${built.parts?.comps?.key ?? 0}); var out = { markers: [], fx: [] };`,
                "for (var i = 1; i <= kc.numLayers; i++) {",
                "  var l = kc.layer(i);",
                '  if (/ MARKERS$/.test(l.name)) out.markers.push({ name: l.name, comment: String(l.comment), index: l.index });',
                '  var fx = l.property("ADBE Effect Parade"); var hasKl = false; var rows = [];',
                "  for (var j = 1; j <= fx.numProperties; j++) {",
                "    var e = fx.property(j);",
                '    if (e.matchName === "Keylight 906") hasKl = true;',
                '    var sec = null; if (e.matchName === "ADBE Calculations") { try { sec = e.property("ADBE Calculations-0006").value; } catch (eS) {} }',
                "    rows.push({ match: e.matchName, name: e.name, second: sec });",
                "  }",
                "  if (hasKl) out.fx = rows;",
                "}",
                "return out;",
              ].join("\n"),
            })
          ).result ?? null;
        if (built.ok === true && built.parts) {
          const first = await mkRun(0);
          const mode1 = first.result?.mode;
          if (mode1 !== "paint") {
            skip("ae_screen_foreground markers re-tune with a user-commented MARKERS layer", `the first markers run was ${mode1 ?? "not made"}, not paint: the plate is not laid 1:1 in the KEY comp here (${why(first)})`);
          } else {
            const before = await readKey("qa smoke: key comp before the re-tune");
            const paintAt = (before?.fx ?? []).findIndex((e) => e.match === "ADBE Calculations");
            // The user's comment on the MARKERS layer.
            const cm = await call("ae_run_jsx", {
              mutates: true,
              label: "qa smoke: comment on the MARKERS layer",
              expect,
              code: `var kc = app.project.itemByID(${built.parts.comps.key}); for (var i = 1; i <= kc.numLayers; i++) { if (/ MARKERS$/.test(kc.layer(i).name)) kc.layer(i).comment = "the user's hold-out"; } return true;`,
            });
            const again = await mkRun(0.5);
            const after = await readKey("qa smoke: key comp after the re-tune");
            const fx = after?.fx ?? [];
            const paints = fx.map((e, i) => ({ ...e, i })).filter((e) => e.match === "ADBE Calculations");
            const kl = fx.findIndex((e) => e.match === "Keylight 906");
            const mk = after?.markers ?? [];
            check(
              "ae_screen_foreground markers re-tune with a user-commented MARKERS layer (the new paint goes before Keylight, the old stays)",
              cm.ok !== false &&
                again.result?.mode === "paint" &&
                again.result?.replaced === false &&
                mk.length === 2 &&
                mk.some((x) => x.comment === "the user's hold-out") &&
                paints.length === 2 &&
                paints[0].i === paintAt &&
                kl === paints[1].i + 1 &&
                // the new paint reads the new layer (index 1), the old one the user's, pushed down
                paints[1].second === 1 &&
                paints[0].second !== 1,
              `first ${mode1}; markers ${js(mk, 200)}; fx ${js(fx.map((e) => `${e.match}:${e.second ?? ""}`), 240)}; ${why(again)}`
            );
            // Clear the comment so the removal below takes both layers as the tool's own.
            await call("ae_run_jsx", { mutates: true, label: "qa smoke: clear the MARKERS comment", expect, code: `var kc = app.project.itemByID(${built.parts.comps.key}); for (var i = 1; i <= kc.numLayers; i++) { if (/ MARKERS$/.test(kc.layer(i).name)) kc.layer(i).comment = ""; } return true;` });
          }
          await call("ae_screen_foreground", { comp_id: GS, insert: { name: "GS INSERT" }, remove: true, expect });
        } else {
          skip("ae_screen_foreground markers re-tune with a user-commented MARKERS layer", `the parts were not built again: ${why(built)}`);
        }
      }
    } else {
      skip("ae_screen_foreground", "ae_screen_replace made no insert on the green screen");
    }
  }

  // ---------- wave 7b: keeping what passes in front of a replaced surface (ae_occluder_matte) ----------
  {
    const OC = WS.occ;
    // A still null has no keys: its span is given (without it the read refused and the occluder steps never ran).
    const trO = await call("ae_track_read", { comp_id: OC, source: { transform: { layer: { name: "Occ Ref" } }, start: 0, end: 0.8 }, preview: false });
    const occArgs = { comp_id: OC, insert: { name: "Occ INSERT" }, plate: { name: "Occ Plate" }, track: { track_id: trO.track_id }, region: { kind: "polygon", points: [[60, 40], [260, 40], [260, 140], [60, 140]] }, ref_time: 0, start: 0, end: 0.8, sample_every: 4, name: "Walker" };
    r = typeof trO.track_id === "string" ? await call("ae_occluder_matte", { ...occArgs, expect }) : trO;
    check(
      "ae_occluder_matte (the walker kept in front: solid inside, soft edge, both sequences imported)",
      r.ok === true && r.frames >= 20 && r.occluder?.frames_with_it >= 10 && r.write?.receipt?.matches === true && fs.existsSync(String(r.edge_folder)) && r.import_colour?.measured === true,
      `${r.frames} frames; ${js(r.occluder, 160)}; import ${js(r.import_colour, 120)}; ${why(r)}`
    );
    // LIVE-ONLY facts to read off the result: import_colour (what this project's colour management does to a PNG).
    if (r.ok === true) {
      r = await call("ae_occluder_matte", { ...occArgs, replace_existing: true, expect });
      check("ae_occluder_matte (replace_existing: its own layers left out of the plate, then replaced)", r.ok === true && r.write?.replaced === true && r.write?.receipt?.matches === true, `${js(r.occluder, 120)}; ${why(r)}`);
      // Behind glass: the parts rigid with the track kept in front, the reflections as a layer in Add mode, nothing searched for in passing.
      r = await call("ae_occluder_matte", { ...occArgs, name: "Glass", moving: false, fixed: true, reflections: true, expect });
      check(
        "ae_occluder_matte (behind glass: fixed parts, a REFLECTIONS layer in Add mode, moving off)",
        r.ok === true && r.write?.receipt?.matches === true && typeof r.fixed?.px_at_ref === "number" && fs.existsSync(String(r.reflections?.folder)),
        `${js(r.fixed, 80)}; ${js(r.reflections, 160)}; ${why(r)}`
      );
      // TODO(seg_layer): no smoke step yet for ae_occluder_matte's seg_layer (run live on HCW's U-Haul Walk only): segment the Walker here (ae_segment, a box round it, the insert in hide_layers) and run the occluder with seg_layer "<name> SEG <obj>".
    }
  }

  // ---------- wave 8: a matte of an object from SAM 2.1, run on this machine (ae_segment) ----------
  // In a comp of its own; logged as SKIP when this machine has no segmentation runtime. Also runs alone: --only segment.
  await segmentStep(expect);
  // One extra step with SAM 3 (a box and a text prompt) when SAM 3 is installed and usable here; SKIP with what is missing otherwise.
  await segmentSam3Step(expect);
  // One extra step with CorridorKey (ae_key) when it is installed and usable here; SKIP with the tool's refusal otherwise.
  await corridorKeyStep(expect);

  // ---------- wave 6: tool families, 3D projection, camera solve check, element colour match, slip along a track ----------
  {
    const w6 = await call("ae_run_jsx", {
      mutates: true,
      label: "qa smoke: wave 6 scene",
      expect,
      code: [
        "function mk(n, w, h, d) { return app.project.items.addComp(n, w, h, 1, d, 25); }",
        `var src = app.project.itemByID(${WS.src});`,
        "var ids = {};",
        // 3D projection: a rotated one-node camera, four 3D nulls, AE's own toComp as the answer.
        'var pc = mk("W6 Proj", 480, 270, 1);',
        "var pts = [[150, 80, 100], [330, 60, -80], [240, 200, 0], [90, 230, 250]];",
        'for (var i = 0; i < pts.length; i++) { var n = pc.layers.addNull(); n.threeDLayer = true; n.name = "P" + i; n.property("ADBE Transform Group").property("ADBE Position").setValue(pts[i]); }',
        'var cam = pc.layers.addCamera("Cam", [240, 135]); cam.autoOrient = AutoOrientType.NO_AUTO_ORIENT; var cg = cam.property("ADBE Transform Group");',
        'cg.property("ADBE Position").setValue([300, 100, -700]); cg.property("ADBE Orientation").setValue([10, 25, 5]); cg.property("ADBE Rotate X").setValue(-8); cg.property("ADBE Rotate Y").setValue(12); cg.property("ADBE Rotate Z").setValue(4);',
        'cam.property("ADBE Camera Options Group").property("ADBE Camera Zoom").setValue(600);',
        'var probe = pc.layers.addNull(); var pp = probe.property("ADBE Transform Group").property("ADBE Position"); ids.proj_truth = [];',
        'for (var j = 0; j < pts.length; j++) { pp.expression = \'var L = thisComp.layer("P\' + j + \'"); L.toComp(L.anchorPoint);\'; var v = pp.valueAtTime(0.5, false); ids.proj_truth.push([v[0], v[1]]); }',
        "probe.remove(); ids.proj = pc.id;",
        // Camera solve check: the noise plate as a 3D plane under a moving camera, four nulls on it.
        'var sc = mk("W6 Solve", 480, 270, 1); var pl = sc.layers.add(src); pl.threeDLayer = true; pl.property("ADBE Transform Group").property("ADBE Position").setValue([240, 135, 0]);',
        'var sp = [[160, 85], [320, 85], [160, 185], [320, 185]]; for (var k = 0; k < sp.length; k++) { var sn = sc.layers.addNull(); sn.threeDLayer = true; sn.name = "Track " + k; sn.property("ADBE Transform Group").property("ADBE Position").setValue([sp[k][0], sp[k][1], 0]); }',
        'var sca = sc.layers.addCamera("Solve Cam", [240, 135]); sca.autoOrient = AutoOrientType.NO_AUTO_ORIENT; var sg = sca.property("ADBE Transform Group");',
        'sg.property("ADBE Position").setValuesAtTimes([0, 0.96], [[240, 135, -600], [290, 115, -520]]); sg.property("ADBE Rotate Y").setValuesAtTimes([0, 0.96], [0, -5]); sca.property("ADBE Camera Options Group").property("ADBE Camera Zoom").setValue(600);',
        "ids.solve = sc.id;",
        // Element colour match: the plate shifted 150 px right as the element, masked (layer x 150-310 is comp x 220-380), red output white 0.85.
        'var ec = mk("W6 Element", 480, 270, 1); ec.layers.add(src).name = "Plate"; var el = ec.layers.add(src); el.name = "Element"; el.property("ADBE Transform Group").property("ADBE Position").setValue([390, 135]);',
        'var em = el.property("ADBE Mask Parade").addProperty("ADBE Mask Atom"); var es = new Shape(); es.vertices = [[150, 40], [310, 40], [310, 230], [150, 230]]; es.closed = true; em.property("ADBE Mask Shape").setValue(es);',
        'var lv = el.property("ADBE Effect Parade").addProperty("ADBE Pro Levels2"); lv.name = "Mismatch"; var unit = 1; for (var q = 1; q <= lv.numProperties; q++) { if (lv.property(q).name === "Red Input White" && lv.property(q).value > 1.5) unit = lv.property(q).value; } for (var q2 = 1; q2 <= lv.numProperties; q2++) { if (lv.property(q2).name === "Red Output White") lv.property(q2).setValue(0.85 * unit); }',
        "ids.element = ec.id;",
        // Slip: an insert of other content parented to a moving plate (it sticks), checked along the plate's track.
        'var lc = mk("W6 Slip", 480, 270, 1); var lp = lc.layers.add(src); lp.name = "Plate"; var lpos = lp.property("ADBE Transform Group").property("ADBE Position"); lpos.setValuesAtTimes([0, 0.96], [[240, 135], [270, 150]]);',
        'var li = lc.layers.add(src); li.name = "Insert"; li.property("ADBE Transform Group").property("ADBE Scale").setValue([60, 60]); li.property("ADBE Transform Group").property("ADBE Position").setValue([200, 160]);',
        'var lm = li.property("ADBE Mask Parade").addProperty("ADBE Mask Atom"); var ls = new Shape(); ls.vertices = [[250, 110], [450, 110], [450, 260], [250, 260]]; ls.closed = true; lm.property("ADBE Mask Shape").setValue(ls); li.parent = lp;',
        "ids.slip = lc.id;",
        "return ids;",
      ].join("\n"),
    });
    const W6 = w6.result ?? {};
    if (typeof W6.proj !== "number") {
      skip("wave 6 (families, projection, solve check, element match, slip)", `the scene could not be built: ${brief(w6)}`);
    } else {
      // Tool families: an action runs its member; the old name still answers.
      r = await call("ae_track", { action: "read", comp_id: WS.planar, source: { transform: { layer: { name: "Plate" } } }, preview: false });
      const old = await call("ae_track_read", { comp_id: WS.planar, source: { transform: { layer: { name: "Plate" } } }, preview: false });
      check("ae_track (family: action read = ae_track_read)", r.ok === true && old.ok === true && r.frames === old.frames, `${r.frames} frames vs ${old.frames}`);
      r = await call("ae_render_queue", { action: "status" });
      check("ae_render_queue (family: action status)", r.ok !== false && typeof r.numItems === "number", `${r.numItems} items`);

      // The other families, each with one cheap action, against the member under its old name: the same answer or the same refusal.
      // (ae_deliver and ae_collect are checked further down, where the render queue item and the collect folder exist.)
      {
        // ae_aerender: no job is started; a job id that does not exist gives the same refusal from both.
        let fam = await call("ae_aerender", { action: "status", job_id: "qa-no-such-job" });
        let mem = await call("ae_aerender_status", { job_id: "qa-no-such-job" });
        check("ae_aerender (family: action status = ae_aerender_status, no such job)", refused(fam) && refused(mem) && /No aerender job/i.test(why(fam)) && sameAnswer(fam, mem, () => 0), `family: ${why(fam).slice(0, 60)}; member: ${why(mem).slice(0, 60)}`);

        fam = await call("ae_rig", { action: "list", comp_id: W.work });
        mem = await call("ae_rig_list", { comp_id: W.work });
        check("ae_rig (family: action list = ae_rig_list)", !refused(fam) && Array.isArray(fam.controls) && sameAnswer(fam, mem, (x) => x.controls?.length), `${fam.controls?.length} controls vs ${mem.controls?.length}; ${why(fam)}`);

        const pathTarget = { layer: { name: "PathTest" }, shape: { group: { index: 1 }, path: { index: 1 } } };
        fam = await call("ae_path", { action: "read", comp_id: W.work, target: pathTarget });
        mem = await call("ae_path_read", { comp_id: W.work, target: pathTarget });
        check("ae_path (family: action read = ae_path_read)", !refused(fam) && typeof fam.path?.vertexCount === "number" && sameAnswer(fam, mem, (x) => [x.path?.vertexCount, x.path?.closed]), `${fam.path?.vertexCount} vertices vs ${mem.path?.vertexCount}; ${why(fam)}`);

        // ae_patch: the check on the slip comp's insert (a temporary copy of the comp, removed again).
        const patchArgs = { comp_id: W6.slip, patch_layers: [{ name: "Insert" }], region: { kind: "rect", rect: [158, 118, 278, 208] }, times: [0, 0.2], grain_probes: 0, max_renders: 6, expect };
        fam = await call("ae_patch", { action: "check", ...patchArgs });
        mem = await call("ae_patch_check", patchArgs);
        check("ae_patch (family: action check = ae_patch_check)", fam.applied === true && Array.isArray(fam.checks) && fam.temp_comp?.copy_removed === true && sameAnswer(fam, mem, (x) => [x.applied, x.verdict, x.checks?.length, x.temp_comp?.copy_removed]), `family ${fam.verdict}, ${fam.checks?.length} checks; member ${mem.verdict}, ${mem.checks?.length} checks; ${why(fam)}`);

        fam = await call("ae_checkpoint", { action: "list", expect });
        mem = await call("ae_checkpoint_list", { expect });
        check("ae_checkpoint (family: action list = ae_checkpoint_list)", !refused(fam) && Array.isArray(fam.checkpoints) && sameAnswer(fam, mem, (x) => x.checkpoints?.length), `${fam.checkpoints?.length} checkpoints vs ${mem.checkpoints?.length}; ${why(fam)}`);

        fam = await call("ae_skill", { action: "list" });
        mem = await call("ae_skill_list", {});
        check("ae_skill (family: action list = ae_skill_list)", !refused(fam) && (fam.skills ?? []).some((x) => x.name === "smoke-null") && sameAnswer(fam, mem, (x) => (x.skills ?? []).map((s) => s.name).sort()), `${fam.count} skill(s) vs ${mem.count}; ${why(fam)}`);

        // ae_loudness: the measure of the WAV file (no After Effects render), not the level change.
        fam = await call("ae_loudness", { action: "check", audio_path: CLICKS_WAV, standard: "streaming" });
        mem = await call("ae_loudness_check", { audio_path: CLICKS_WAV, standard: "streaming" });
        check("ae_loudness (family: action check = ae_loudness_check)", fam.ok === true && fam.source?.sample_rate === 48000 && sameAnswer(fam, mem, (x) => [x.measurement?.integrated_lufs, x.verdict?.gain_needed_db]), `${fam.measurement?.integrated_lufs} LUFS vs ${mem.measurement?.integrated_lufs}; ${why(fam)}`);

        // ae_cleanplate: the reference-frame pick (reads frames, changes nothing, no contact sheet).
        const pickArgs = { comp_id: WS.clean, region: { rect: [160, 90, 80, 60] }, mode: "static", start: 0, end: 0.4, every_n: 4, max_renders: 12, contact_sheet: false };
        fam = await call("ae_cleanplate", { action: "pick", ...pickArgs });
        mem = await call("ae_cleanplate_pick", pickArgs);
        check("ae_cleanplate (family: action pick = ae_cleanplate_pick)", !refused(fam) && typeof fam.recommended_ref_time === "number" && sameAnswer(fam, mem, (x) => [x.recommended_ref_time, x.sampled]), `ref ${fam.recommended_ref_time} vs ${mem.recommended_ref_time}, ${fam.sampled}; ${why(fam)}`);

        // ae_screen: the corner snap (reads one frame, changes nothing, no preview image).
        const cornerArgs = { comp_id: WS.screen, ref_time: 0, corners: [[164, 86], [324, 93], [322, 184], [157, 177]], search_px: 14, preview: false };
        fam = await call("ae_screen", { action: "corners", ...cornerArgs });
        mem = await call("ae_screen_corners", cornerArgs);
        check("ae_screen (family: action corners = ae_screen_corners)", !refused(fam) && Array.isArray(fam.corners_snapped) && sameAnswer(fam, mem, (x) => x.corners_snapped), `snapped ${js(fam.corners_snapped, 80)}; ${why(fam)}`);

        // ae_recent_ops: the writes above and in the waves before it, newest first, each with its tool and outcome.
        r = await call("ae_recent_ops", { limit: 50 });
        const ops = r.ops ?? [];
        const t = ops[0]?.tool;
        const sets = await call("ae_recent_ops", { tool: t, limit: 5 });
        check(
          "ae_recent_ops (lists the writes with their outcomes)",
          !refused(r) && ops.length > 0 && r.count === ops.length && ops.every((o) => typeof o.tool === "string" && o.tool.length > 0) && ops.some((o) => typeof o.outcome === "string") && typeof t === "string" && (sets.ops ?? []).length > 0 && (sets.ops ?? []).every((o) => o.tool === t),
          `${ops.length} write(s), newest ${ops[0]?.tool} ${ops[0]?.outcome}; outcomes ${[...new Set(ops.map((o) => o.outcome))].join(", ")}; filter ${t}: ${(sets.ops ?? []).length}; ${why(r)}`
        );
      }

      // 3D projection: ae_scene_3d_report's screen positions against AE's toComp (the rotation order was wrong before).
      r = await call("ae_scene_3d_report", { comp_id: W6.proj, time: 0.5 });
      const off = (W6.proj_truth ?? []).map((t, i) => {
        const e = (r.layers_by_depth ?? []).find((x) => x.name === `P${i}`);
        return e?.screen ? Math.hypot(e.screen[0] - t[0], e.screen[1] - t[1]) : Infinity;
      });
      check("ae_scene_3d_report (a rotated camera lands where AE's toComp does)", off.length === 4 && Math.max(...off) < 0.05, `largest miss ${Math.max(...off).toFixed(4)} px`);

      // Camera solve check through the true camera: every null sticks.
      r = await call("ae_camera_solve_check", { comp_id: W6.solve, max_frames: 6 });
      check("ae_camera_solve_check (a true camera sticks)", r.ok === true && r.verdict === "the solve sticks" && (r.error_px?.max ?? 99) < 0.6, `${r.verdict}; error ${JSON.stringify(r.error_px)}; ${r.message ?? ""}`);

      // Element colour match: one pair (the same picture on element and plate), red was darkened to 0.85.
      r = await call("ae_color_match_element", { comp_id: W6.element, layer: { name: "Element" }, pairs: [{ name: "same area", element: { kind: "rect", rect: [240, 80, 360, 190] }, plate: { kind: "rect", rect: [90, 80, 210, 190] } }], time: 0, expect });
      check("ae_color_match_element (undoes a known red gain)", r.applied === true && (r.worst_left_levels ?? 99) < 2 && Math.abs((r.levels?.red?.in_white ?? 1) - 0.85) < 0.03, `left ${r.worst_left_levels} levels; red ${JSON.stringify(r.levels?.red)}; ${r.message ?? ""}`);

      // Slip along the plate's track: an insert parented to the plate does not slide.
      r = await call("ae_patch_check", { comp_id: W6.slip, patch_layers: [{ name: "Insert" }], region: { kind: "rect", rect: [158, 118, 278, 208] }, region_track: { transform: { layer: { name: "Plate" } } }, times: [0, 0.2, 0.4, 0.6, 0.8], grain_probes: 0, max_renders: 30, expect });
      const slip = (r.checks ?? []).find((c) => c.check === "slip");
      check("ae_patch_check (slip along region_track: a parented insert sticks)", slip?.verdict === "ok" && (slip?.numbers?.max_slip_px ?? 99) < 0.5, `${slip?.summary ?? why(r)}`);

      // Matte check: the masked insert's alpha is one clean piece with a hard edge, and the temporary copy goes away. // edge "off": this step is about the alpha (holes, garbage); the matte edge check has its own step (picture checks)
      r = await call("ae_matte_check", { comp_id: W6.slip, layer: { name: "Insert" }, samples: 2, edge: "off", expect });
      // A moving anti-aliased edge flips a few pixels by sub-pixel steps; the tool's own limit (5% of edge pixels) decides "clean".
      check("ae_matte_check (a clean rectangular matte)", r.ok === true && r.verdict === "clean" && r.frames?.every((f) => f.holes_total === 0 && f.garbage_total === 0) && r.temp_comp?.copy_removed === true, `${r.verdict}; chatter ${JSON.stringify(r.frames?.map((f) => f.edge_chatter))}, edge ${JSON.stringify(r.edge_width_px)} px, holes ${JSON.stringify(r.frames?.map((f) => f.holes_total))}, garbage ${JSON.stringify(r.frames?.map((f) => f.garbage_total))}, copy removed ${r.temp_comp?.copy_removed}; ${why(r)}`);
    }
  }

  // ---------- wave 5: ae_run_jsx and skill safety lint, ae_status detail, property metadata ----------
  const OPS = WS.ops;
  const TRN = "ADBE Transform Group";
  const OPAC = [TRN, "ADBE Opacity"];
  {
    r = await call("ae_run_jsx", { code: "system.callSystem('cmd /c dir');", mutates: false, label: "lint callSystem" });
    check("ae_run_jsx (safety lint: an outside program)", r.__isError === true && /system\.callSystem/.test(JSON.stringify(r)), brief(r).slice(0, 120));
    r = await call("ae_run_jsx", { code: "app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);", mutates: true, label: "lint close", expect });
    check("ae_run_jsx (safety lint: project.close names ae_project_session)", r.__isError === true && /ae_project_session/.test(JSON.stringify(r)), brief(r).slice(0, 120));
    r = await call("ae_run_jsx", { code: "app.project.save(new File('x.aep'));", mutates: true, label: "lint save", expect });
    check("ae_run_jsx (safety lint: project.save names ae_save)", r.__isError === true && /ae_save/.test(JSON.stringify(r)), brief(r).slice(0, 120));
    r = await call("ae_run_jsx", { code: "app.project.item(1).remove();", mutates: false, label: "lint write as read" });
    check("ae_run_jsx (safety lint: a write with mutates false)", r.__isError === true && /mutates: true/.test(JSON.stringify(r)), brief(r).slice(0, 120));
    r = await call("ae_run_jsx", { code: "return app.version;", mutates: false, label: "lint allows reads" });
    check("ae_run_jsx (safety lint: a plain read passes)", !r.__isError && Boolean(r.result), brief(r).slice(0, 80));
    r = await call("ae_skill_save", { name: "smoke-unsafe", description: "Must be refused.", steps: ["system.callSystem('cmd /c dir');"], scope: "project", overwrite: true, expect });
    check("ae_skill_save (safety lint: a step with an outside program is refused)", refused(r) && /callSystem/.test(JSON.stringify(r)), why(r).slice(0, 120) || brief(r).slice(0, 120));

    r = await call("ae_status", { detail: true });
    const d = r.detail ?? {};
    check("ae_status (detail)", Array.isArray(d.selected_properties) && Array.isArray(d.project_selection) && d.build !== undefined && Array.isArray(d.missing), `viewer ${d.viewer?.type ?? "none"}, lang ${d.iso_language}, rendering_disabled ${d.rendering_disabled}, missing ${(d.missing ?? []).join("; ")}`);
    check("ae_status (detail has no user or machine name)", !/userName|machineName/.test(JSON.stringify(r)));
    check("ae_status (default unchanged)", (await call("ae_status")).detail === undefined);

    r = await call("ae_get_layer_props", { comp_id: OPS, layer: { name: "OpA" }, path: OPAC, depth: 1, meta: true });
    check("ae_get_layer_props (meta: what the property accepts)", r.property?.meta?.value_type === "OneD" && r.property.meta.max === 100, brief(r.property?.meta ?? r).slice(0, 140));
    r = await call("ae_set_property", { comp_id: OPS, layer: { name: "OpA" }, path: OPAC, value: 140, expect });
    check("ae_set_property (a value over the property's maximum is refused before the undo group)", refused(r), why(r).slice(0, 120));
    r = await call("ae_set_property", { comp_id: OPS, layer: { name: "OpA" }, path: OPAC, expression: "thisIsNotDefined(", expect });
    check("ae_set_property (a broken expression is a receipt mismatch with expression_error)", r.applied === true && r.receipt?.matches === false && String(r.expression_error ?? "").length > 0, `expression_error ${String(r.expression_error).slice(0, 80)}`);
    r = await call("ae_set_property", { comp_id: OPS, layer: { name: "OpA" }, path: OPAC, expression: "", expression_enabled: false, expect });
    check("ae_set_property (clear the expression)", r.applied === true && r.receipt?.matches !== false, why(r));

    r = await call("ae_run_jsx", { code: "var l = app.project.itemByID(" + OPS + ").layer('OpM'); var m = l.property('ADBE Mask Parade').addProperty('ADBE Mask Atom'); return m.name;", mutates: true, label: "qa smoke: w5 mask", expect });
    const maskPath = ["ADBE Mask Parade", String(r.result), "ADBE Mask Shape"];
    r = await call("ae_set_property", { comp_id: OPS, layer: { name: "OpM" }, path: maskPath, value: { vertices: [[0, 0], [100, 0], [100, 100]], closed: true }, expect });
    check("ae_set_property (a mask path value)", okWrite(r), why(r));
    r = await call("ae_get_layer_props", { comp_id: OPS, layer: { name: "OpM" }, path: maskPath, depth: 1, shape_values: true });
    check("ae_get_layer_props (shape_values: the path reads back)", r.property?.value?.num_vertices === 3, brief(r.property?.value ?? r).slice(0, 120));
    r = await call("ae_set_property", { comp_id: WS.text, layer: { name: "W5Text" }, path: ["ADBE Text Properties", "ADBE Text Document"], value: { text: "w5", font: "NoSuchFont-Regular" }, expect });
    if (refused(r)) check("ae_set_property (an unknown font is refused with candidates)", /not available|candidates|No installed font/i.test(JSON.stringify(r)), why(r).slice(0, 140));
    else skip("ae_set_property (an unknown font is refused with candidates)", "this AE did not check the font (it has no app.fonts, which needs AE 24.0)");
  }

  // ---------- wave 5: ae_layer_ops (split, stretch, replace source, solid settings, the missing switches, separate dimensions) ----------
  {
    const wops = (args) => call("ae_layer_ops", { comp_id: OPS, expect, ...args });
    r = await wops({ action: "switches", layers: [{ name: "OpA" }], effects_active: false, preserve_transparency: true, comment: "smoke", stretch: 200 });
    check("ae_layer_ops (switches: effects_active, preserve_transparency, comment, stretch 200)", okWrite(r), why(r));
    r = await wops({ action: "switches", layers: [{ name: "OpA" }], stretch: 100, effects_active: true, preserve_transparency: false, comment: "" });
    check("ae_layer_ops (switches back, stretch 100)", okWrite(r), why(r));
    r = await wops({ action: "switches", layers: [{ name: "OpA" }], stretch: 0.5 });
    check("ae_layer_ops (a stretch between -1 and 1 is refused)", refused(r), why(r).slice(0, 120));
    r = await wops({ action: "switches", layers: [{ name: "OpA" }], frame_blending: "frame_mix", auto_orient: "along_path" });
    check("ae_layer_ops (frame blending and auto-orient)", okWrite(r), why(r));
    r = await wops({ action: "switches", layers: [{ name: "OpA" }], frame_blending: "none", auto_orient: "off" });
    check("ae_layer_ops (frame blending and auto-orient reset)", okWrite(r), why(r));
    r = await wops({ action: "switches", layers: [{ name: "OpA" }], environment: true, dry_run: true });
    check("ae_layer_ops (environment layer dry run lists its renderer warning or a skip)", !r.__isError && r.dry_run === true, brief(r).slice(0, 140));
    r = await wops({ action: "split", layers: [{ name: "OpB" }], time: 1.5, dry_run: true });
    check("ae_layer_ops (split dry run)", r.dry_run === true && !r.__isError, brief(r.splits ?? r).slice(0, 140));
    r = await wops({ action: "split", layers: [{ name: "OpB" }], time: 1.5 });
    check("ae_layer_ops (split)", okWrite(r) && r.duplicates_total === 1, why(r));
    r = await wops({ action: "split", layers: [{ name: "OpC" }], time: 9999 });
    check("ae_layer_ops (a split outside the layer changes nothing)", !r.__isError && (r.no_op === true || r.applied === true), brief(r.skipped ?? r).slice(0, 120));
    r = await wops({ action: "separate_dimensions", layers: [{ name: "OpC" }], enable: true });
    check("ae_layer_ops (separate Position)", okWrite(r), why(r));
    r = await wops({ action: "separate_dimensions", layers: [{ name: "OpC" }], enable: false });
    check("ae_layer_ops (unify Position)", okWrite(r), why(r));
    r = await wops({ action: "replace_source", layers: [{ name: "OpD" }], item_id: WS.alt_item, keep_size: true, dry_run: true });
    check("ae_layer_ops (replace_source dry run)", r.dry_run === true && Array.isArray(r.replacements), brief(r.replacements ?? r).slice(0, 140));
    r = await wops({ action: "replace_source", layers: [{ name: "OpD" }], item_id: WS.alt_item, keep_size: true });
    check("ae_layer_ops (replace_source)", okWrite(r), why(r));
    r = await wops({ action: "replace_source", layers: [{ name: "OpD" }], item_id: OPS });
    check("ae_layer_ops (replace_source with the comp itself is refused)", refused(r), why(r).slice(0, 120));
    r = await wops({ action: "solid_settings", layers: [{ name: "OpE" }], color: [0.2, 0.4, 0.6], dry_run: true });
    check("ae_layer_ops (solid_settings dry run lists the layers that use the solid)", r.dry_run === true && !r.__isError, brief(r.solids ?? r).slice(0, 140));
    r = await wops({ action: "solid_settings", layers: [{ name: "OpE" }], color: [0.2, 0.4, 0.6], width: 120, scope: "layer_only" });
    check("ae_layer_ops (solid_settings, this layer only)", okWrite(r), why(r));
  }

  // ---------- wave 5: ae_comp_settings (name, size around an anchor, frame rate, duration, trim to work area, guides) ----------
  {
    const SG = WS.settings;
    const g0 = await call("ae_get_comp_settings", { comp_id: SG });
    check("ae_get_comp_settings (guides carry their direction)", Array.isArray(g0.guides) && g0.guides.every((g) => g.orientation === undefined || g.orientation === "horizontal" || g.orientation === "vertical"), `${g0.guide_count} guide(s)`);
    r = await call("ae_comp_settings", { comp_id: SG, settings: { name: "W5 Settings renamed", pixel_aspect: 1 }, expect });
    check("ae_comp_settings (rename, pixel aspect)", okWrite(r), why(r));
    r = await call("ae_comp_settings", { comp_id: SG, settings: { size: { width: g0.width + 200, height: g0.height + 100, anchor: "center" } }, expect });
    check("ae_comp_settings (anchored resize: the layer keeps its place, no doubled shift)", okWrite(r) && (r.resize?.layers_moved ?? 0) >= 1, `moved ${r.resize?.layers_moved}; ${why(r)}`);
    r = await call("ae_comp_settings", { comp_id: SG, settings: { size: { width: g0.width, height: g0.height, anchor: "center" } }, expect });
    check("ae_comp_settings (resize back)", okWrite(r), why(r));
    r = await call("ae_comp_settings", { comp_id: SG, settings: { name: "W5 Settings renamed" }, expect });
    check("ae_comp_settings (setting what is already set is a no-op)", r.no_op === true, brief(r).slice(0, 100));
    r = await call("ae_comp_settings", { comp_id: SG, settings: { drop_frame: true }, expect });
    check("ae_comp_settings (drop frame at 25 fps is refused)", refused(r) && /29\.97|59\.94/.test(JSON.stringify(r)), why(r).slice(0, 120));
    r = await call("ae_comp_settings", { comp_id: SG, settings: { frame_rate: 29.97, drop_frame: true }, expect });
    check("ae_comp_settings (29.97 drop frame)", okWrite(r) && r.settings?.drop_frame === true, why(r));
    r = await call("ae_comp_settings", { comp_id: SG, settings: { frame_rate: g0.fps, drop_frame: false }, expect });
    check("ae_comp_settings (frame rate back to the original)", okWrite(r), why(r));
    r = await call("ae_comp_settings", { comp_id: SG, settings: { duration: { seconds: g0.duration + 4 } }, expect });
    check("ae_comp_settings (duration longer: the layer follows)", okWrite(r) && (r.duration_change?.extended_count ?? 0) >= 1, `extended ${r.duration_change?.extended_count}; ${why(r)}`);
    r = await call("ae_comp_settings", { comp_id: SG, settings: { work_area: { start: 1, duration: 2 } }, expect });
    check("ae_comp_settings (work area for the trim)", okWrite(r), why(r));
    r = await call("ae_comp_settings", { comp_id: SG, settings: { trim_to_work_area: true }, expect });
    check("ae_comp_settings (trim to work area: the comp is 2 s)", okWrite(r) && r.settings?.duration > 1.9 && r.settings?.duration < 2.1, `duration ${r.settings?.duration}; ${why(r)}`);
    r = await call("ae_comp_settings", { comp_id: SG, guides: [{ action: "add", orientation: "vertical", position: 25, position_type: "percentage", color: [1, 0, 0], pinned: true }], expect });
    gated("ae_comp_settings (26.5 guide colour, pinned and percentage position read back)", r, (x) => okWrite(x) && x.settings?.guides?.some((g) => g.position_kind === "percentage" && g.pinned === true), /After Effects 26\.5|no GuideOptions/i, why(r).slice(0, 120));
  }

  // ---------- wave 5: ae_create_comp, ae_project_items, ae_project_settings ----------
  {
    const made = await call("ae_create_comp", { mode: "new", name: "smoke_pi_comp", width: 640, height: 360, fps: 25, duration_frames: 50, bg_color: "#102030", unique_name: true, expect });
    check("ae_create_comp (new: applied, receipt matches)", made.applied === true && made.receipt?.matches === true, why(made));
    const compId = made.comps?.[0]?.id;
    check("ae_create_comp (read back as 2 s, 640x360)", made.comps?.[0]?.duration === 2 && made.comps?.[0]?.width === 640, `${made.comps?.[0]?.duration} s, ${made.comps?.[0]?.width}x${made.comps?.[0]?.height}`);
    const wide = await call("ae_create_comp", { mode: "new", name: "smoke_pi_par", width: 640, height: 360, fps: 25, duration: 2, pixel_aspect: 2, unique_name: true, expect });
    check("ae_create_comp (a valid pixel aspect of 2)", wide.applied === true && wide.receipt?.matches === true, why(wide));
    r = await call("ae_create_comp", { mode: "new", name: "smoke_pi_bad", width: 640, height: 360, fps: 25, duration: 2, pixel_aspect: 500, expect });
    check("ae_create_comp (a pixel aspect of 500 is refused before anything changes)", refused(r), why(r).slice(0, 100));
    const pngItem = (await call("ae_import_footage", { paths: [path.join(MEDIA, "a.png")], expect })).item_ids?.[0];
    const fromFoot = await call("ae_create_comp", { mode: "from_footage", item_id: pngItem, duration: 2, fps: 25, add_layer: true, unique_name: true, expect });
    check("ae_create_comp (from_footage: a still needs a duration and a frame rate, the footage becomes a layer)", fromFoot.applied === true && fromFoot.receipt?.matches === true, `${fromFoot.comps?.[0]?.name}; ${why(fromFoot)}`);
    const deepDry = await call("ae_create_comp", { mode: "duplicate", comp_id: compId, deep: true, expect });
    check("ae_create_comp (a deep duplicate is a dry run by default)", deepDry.dry_run === true && deepDry.would_create_total === 1, brief(deepDry).slice(0, 120));
    const dup = await call("ae_create_comp", { mode: "duplicate", comp_id: compId, deep: true, dry_run: false, expect });
    check("ae_create_comp (deep duplicate applied)", dup.applied === true && dup.receipt?.matches === true, why(dup));
    const planDry = await call("ae_project_items", { ops: [{ action: "create_folder", name: "smoke_pi_bin" }, { action: "move", item_ids: [compId], folder_path: "smoke_pi_bin/inner" }], expect });
    check("ae_project_items (a dry run by default)", planDry.dry_run === true && planDry.applied === false, brief(planDry).slice(0, 120));
    const applied = await call("ae_project_items", { ops: [{ action: "move", item_ids: [compId], folder_path: "smoke_pi_bin/inner" }, { action: "label", item_ids: [compId], label: 5 }, { action: "comment", item_ids: [compId], text: "smoke" }], dry_run: false, expect });
    check("ae_project_items (move into a new folder path, label, comment)", applied.applied === true && applied.receipt?.matches === true, why(applied));
    const renamed = await call("ae_project_items", { action: "rename", item_id: compId, name: "smoke_pi_renamed", dry_run: false, expect });
    check("ae_project_items (rename)", renamed.applied === true && renamed.receipt?.matches === true, why(renamed));
    r = await call("ae_project_items", { action: "organize", preset: "by_kind", dry_run: true, expect });
    check("ae_project_items (organize by kind, dry run)", r.dry_run === true && !r.__isError, brief(r).slice(0, 120));
    r = await call("ae_project_items", { action: "delete", item_ids: [OPS], dry_run: true, expect });
    check("ae_project_items (a comp used by nothing is deletable; the dry run lists it)", r.dry_run === true && !r.__isError, brief(r).slice(0, 120));
    const doomed = [compId, wide.comps?.[0]?.id, fromFoot.comps?.[0]?.id, ...(dup.comps ?? []).map((c) => c.id)].filter((x) => typeof x === "number");
    // remove_empty_folders from the project root would also delete __chroma_qa__ (the empty ownership folder qa/runner.js adds), so it works inside smoke_pi_bin only; the bin itself is then deleted by id.
    const binId = (applied.created_folders ?? []).find((fo) => fo.name === "smoke_pi_bin")?.id;
    const binOps = typeof binId === "number" ? [{ action: "remove_empty_folders", parent_id: binId }, { action: "delete", item_ids: [binId] }] : [];
    const cleanup = await call("ae_project_items", { ops: [{ action: "delete", item_ids: doomed }, ...binOps], dry_run: false, expect });
    check("ae_project_items (delete the comps made here, remove the empty folders inside the smoke bin, then the bin)", cleanup.applied === true && cleanup.receipt?.matches === true && typeof binId === "number", `bin ${binId}; ${why(cleanup)}`);

    const ps = await call("ae_project_settings", {});
    check("ae_project_settings (read)", ps.ok === true && typeof ps.bits_per_channel === "number" && Array.isArray(ps.list_color_profiles) && Array.isArray(ps.available_gpu_types) && Array.isArray(ps.probed?.not_found), `${ps.bits_per_channel} bpc, ${ps.list_color_profiles?.length} profiles, gpu ${(ps.available_gpu_types ?? []).join("/")}`);
    r = await call("ae_project_settings", { set: { bits_per_channel: ps.bits_per_channel }, expect });
    check("ae_project_settings (setting the current value is a no-op)", r.applied === true && r.no_op === true && r.receipt?.matches === true, brief(r).slice(0, 100));
    r = await call("ae_project_settings", { set: { working_space: "definitely not a profile" }, expect });
    check("ae_project_settings (a colour profile that is not in the list is refused)", refused(r), why(r).slice(0, 100));
  }

  // ---------- wave 5: ae_view (UI state: the playhead, selection, viewer options; no undo step, no checkpoint) ----------
  {
    const FX = WS.fx;
    r = await call("ae_view", { comp_id: FX, open: { in: "viewer" }, time: { time: 1 }, select: { layers: [{ name: "Backdrop" }] }, expect });
    const before = r.previous_state;
    check("ae_view (open in the viewer, playhead, select a layer)", r.applied === true && r.receipt?.matches === true, `${why(r)}; skipped ${JSON.stringify(r.skipped ?? [])}`);
    check("ae_view (the result carries the previous and the new state)", before !== undefined && r.state !== undefined, `dirty ${r.dirty_before} -> ${r.dirty_after}`);
    r = await call("ae_view", { comp_id: FX, time: { frame: 5 }, expect });
    check("ae_view (playhead by frame)", r.applied === true && r.receipt?.matches === true, why(r));
    r = await call("ae_view", { comp_id: FX, viewer_options: { checkerboards: true }, expect });
    gated("ae_view (viewer options)", r, (x) => x.applied === true && x.receipt?.matches === true, /no active viewer/i, why(r).slice(0, 120));
    r = await call("ae_view", { comp_id: FX, viewer_options: { checkerboards: false }, expect });
    gated("ae_view (viewer options back)", r, (x) => x.applied === true && x.receipt?.matches === true, /no active viewer/i, why(r).slice(0, 120));
    if (before) {
      r = await call("ae_view", { restore: before, expect });
      check("ae_view (restore the earlier state)", r.applied === true, `${why(r)}; skipped ${JSON.stringify(r.skipped ?? [])}`);
    } else {
      skip("ae_view (restore)", "the first call returned no previous_state");
    }
    r = await call("ae_view", { comp_id: FX, time: { time: 1, frame: 25 }, expect });
    check("ae_view (time and frame together are refused)", refused(r), why(r).slice(0, 100));
  }

  // ---------- wave 5: keyframes (ae_keyframes_transform, ae_detect_cuts, ae_get_keyframes), markers, per-key ease extras ----------
  {
    const K = WS.key;
    const POSK = [TRN, "ADBE Position"];
    r = await call("ae_set_property", {
      comp_id: K,
      layer: { name: "Keys" },
      path: POSK,
      keyframes: [{ time: 0, value: [100, 180], interp: "bezier" }, { time: 1, value: [300, 120], interp: "bezier" }, { time: 2, value: [500, 180], interp: "bezier" }],
      expect,
    });
    check("ae_set_property (three position keys for the keyframe tools)", okWrite(r), why(r));
    r = await call("ae_set_keyframe_ease", { comp_id: K, layer: { name: "Keys" }, path: POSK, ease: "easy_ease", expect });
    check("ae_set_keyframe_ease (easy ease before the transforms)", r.applied === true && r.receipt?.matches === true, why(r));
    const KT = { comp_id: K, targets: [{ layer: { name: "Keys" }, path: POSK }] };
    r = await call("ae_keyframes_transform", { ...KT, operation: { type: "shift", frames: 6 }, dry_run: true });
    check("ae_keyframes_transform (dry run)", r.ok === true && r.dry_run === true && (r.targets?.[0]?.moves?.length ?? 0) >= 3, `${r.targets?.[0]?.moves?.length} keys planned`);
    const kBefore = await call("ae_get_keyframes", { comp_id: K, layer: { name: "Keys" }, path: POSK });
    r = await call("ae_keyframes_transform", { ...KT, operation: { type: "shift", frames: 6 }, expect });
    check("ae_keyframes_transform (shift by 6 frames)", r.applied === true && r.receipt?.matches === true && r.keys_selected >= 3, `${r.keys_selected} keys moved; ${why(r)}`);
    const kAfter = await call("ae_get_keyframes", { comp_id: K, layer: { name: "Keys" }, path: POSK });
    check("ae_keyframes_transform (a shift keeps every key's ease)", kBefore.numKeys === kAfter.numKeys && JSON.stringify((kBefore.keys ?? []).map((k) => [k.in, k.out])) === JSON.stringify((kAfter.keys ?? []).map((k) => [k.in, k.out])), `${kAfter.numKeys} keys`);
    r = await call("ae_keyframes_transform", { ...KT, operation: { type: "reverse" }, expect });
    check("ae_keyframes_transform (reverse)", r.applied === true && r.receipt?.matches === true, why(r));
    r = await call("ae_keyframes_transform", { ...KT, operation: { type: "scale", factor: 1.5 }, expect });
    check("ae_keyframes_transform (scale time by 1.5)", r.applied === true && r.receipt?.matches === true, why(r));
    r = await call("ae_keyframes_transform", { ...KT, operation: { type: "move_to", time: 0.5 }, expect });
    check("ae_keyframes_transform (move the first key to 0.5 s)", r.applied === true && r.receipt?.matches === true, why(r));
    r = await call("ae_keyframes_transform", { ...KT, operation: { type: "copy_to", layer: { name: "Keys2" }, path: POSK, relative_value: true, at_time: 0.2 }, expect });
    check("ae_keyframes_transform (copy to another layer, relative value)", r.applied === true && r.receipt?.matches === true, why(r));
    r = await call("ae_keyframes_transform", { comp_id: K, keys: "selected", operation: { type: "reverse" }, dry_run: true });
    check("ae_keyframes_transform (keys: selected, with none selected, says so and touches nothing)", r.error === "no_match" || r.ok === true, String(r.error ?? "a selection was found"));
    r = await call("ae_remove_keyframes", { comp_id: K, layer: { name: "Keys" }, path: POSK, keys: "selected", dry_run: true, expect });
    check("ae_remove_keyframes (keys: selected, dry run)", r.error === "no_match" || r.dry_run === true || r.ok === true, String(r.error ?? `${r.count} selected`));
    // A real selection, made with ae_view: two keys selected, then the keyframe tools act on exactly those.
    r = await call("ae_view", { comp_id: K, select: { keys: [{ layer: { name: "Keys" }, path: POSK, indexes: [1, 2] }], deselect_others: true }, expect });
    check("ae_view (select two keys)", r.applied === true && r.receipt?.matches === true, `${why(r)}; skipped ${js(r.skipped)}`);
    r = await call("ae_keyframes_transform", { comp_id: K, keys: "selected", operation: { type: "shift", frames: 2 }, dry_run: true });
    gated("ae_keyframes_transform (keys: selected plans the two keys ae_view selected)", r, (x) => x.ok === true && x.keys_selected === 2, /No keys match that selection|keySelected/i, `keys_selected ${r.keys_selected}; ${r.error ?? ""}`);
    r = await call("ae_view", { comp_id: K, select: { properties: [{ layer: { name: "Keys2" }, path: POSK }], deselect_others: true }, expect });
    check("ae_view (select a property)", r.applied === true && r.receipt?.matches === true, `${why(r)}; skipped ${js(r.skipped)}`);
    r = await call("ae_view", { comp_id: K, open: { in: "layer", layer: { name: "Keys" } }, expect });
    gated("ae_view (open a layer in the layer panel)", r, (x) => x.applied === true && x.receipt?.matches === true, /no openInViewer|Layer panel|no active viewer/i, `${why(r)}; skipped ${js(r.skipped)}`);
    r = await call("ae_view", { select: { items: [WS.fx], deselect_others: true }, expect });
    check("ae_view (select a project item)", r.applied === true && r.receipt?.matches === true, `${why(r)}; skipped ${js(r.skipped)}`);

    // Per-key interpolation and label on the Keys2 copy.
    r = await call("ae_set_keyframe_ease", { comp_id: K, layer: { name: "Keys2" }, path: POSK, keys: [1], in_interp: "linear", out_interp: "bezier", label: 3, expect });
    gated("ae_set_keyframe_ease (per-key in and out interpolation, key label)", r, (x) => x.applied === true && x.receipt?.matches === true, /After Effects 22\.6|setLabelAtKey/i, js(r.receipt?.mismatches ?? why(r)));

    // Scene Edit Detection needs footage with cuts. A pre-comp layer is an AV layer with video and no cuts; a text layer is not one.
    r = await call("ae_detect_cuts", { comp_id: W.remap, layer: { name: "Clip" } });
    check("ae_detect_cuts (a pre-comp layer is refused before AE is asked: AE scans footage layers only)", refused(r) && /pre-comp: After Effects runs Scene Edit Detection on footage layers only/.test(why(r)), why(r).slice(0, 140));
    r = await call("ae_detect_cuts", { comp_id: COMP, layer: { name: "Title" } });
    check("ae_detect_cuts (a text layer is refused: not an AV layer)", refused(r), why(r).slice(0, 120));
    if (!VIDEO) {
      skip("ae_detect_cuts (markers, split, split_precomp)", "no video fixture (ffmpeg is not on PATH), so these modes would find nothing to write");
    } else {
      for (const mode of ["list", "markers", "split", "split_precomp"]) {
        const name = `Cuts ${mode}`;
        await call("ae_create_comp", { mode: "from_footage", item_id: VIDEO.opaque, name, expect });
        const cid = await compIdByName(name);
        r = await call("ae_detect_cuts", { comp_id: cid, layer: { index: 1 }, mode, ...(mode === "list" ? {} : { expect: { ...expect, comp_id: cid } }) });
        const two = r.cut_count === 2;
        if (mode === "list") check("ae_detect_cuts (list: the two cuts of the three-shot fixture)", r.ok === true && two && js(r.cuts) === "[1,2]", `${r.cut_count} cut(s) ${js(r.cuts)}; ${why(r)}`);
        else check(`ae_detect_cuts (${mode})`, r.applied === true && two && r.receipt?.matches !== false, `${r.cut_count} cut(s); ${why(r)}`);
      }
    }

    // Markers: edit, move, and the 16.0 fields (on the Layers comp, after its earlier marker checks).
    r = await call("ae_add_markers", { comp_id: LC, markers: [{ time: 2, comment: "edit me", duration: 0.5, label: 4, chapter: "Ch", url: "https://example.com" }], expect });
    check("ae_add_markers (setup for the edit)", okWrite(r), `${r.numMarkers} markers; ${why(r)}`);
    r = await call("ae_add_markers", { comp_id: LC, edit: [{ time: 2, move_to: 2.4, set: { comment: "moved" } }], dry_run: true });
    check("ae_add_markers (edit dry run)", r.ok === true && r.dry_run === true && r.edits?.[0]?.moved === true, js(r.edits?.[0], 140));
    r = await call("ae_add_markers", { comp_id: LC, edit: [{ time: 2, move_to: 2.4, set: { comment: "moved" } }], expect });
    check("ae_add_markers (edit and move)", okWrite(r) && r.edited === 1, why(r));
    const mk = await call("ae_get_markers", { comp_id: LC });
    const moved = (mk.markers ?? []).find((m) => Math.abs(m.time - 2.4) < 0.01);
    check("ae_add_markers (an edited marker keeps its other fields, the old time is empty)", Boolean(moved) && moved.comment === "moved" && moved.label === 4 && moved.chapter === "Ch" && moved.url === "https://example.com" && !(mk.markers ?? []).some((m) => Math.abs(m.time - 2) < 0.01), js(moved));
    r = await call("ae_add_markers", { comp_id: LC, markers: [{ time: 0.2, comment: "region", duration: 0.2, protected_region: true, frame_target: "_blank", params: { k: "v" } }], expect });
    check("ae_add_markers (protected_region, frame_target, params)", okWrite(r), why(r));
    const mk2 = await call("ae_get_markers", { comp_id: LC });
    const reg = (mk2.markers ?? []).find((m) => Math.abs(m.time - 0.2) < 0.01);
    check("ae_get_markers (the 16.0 fields read back)", Boolean(reg) && reg.protected_region === true && reg.frame_target === "_blank" && reg.params?.k === "v", js(reg));
  }

  // ---------- wave 5: text (ae_set_text typography, ae_text_animator selectors), masks, effects, shapes ----------
  {
    const T = WS.text;
    const tl = { name: "W5Text" };
    r = await call("ae_set_text", { comp_id: T, layer: tl, style: { caps: "all", kerning: "optical", ligature: false }, paragraph: { justify: "full_center", space_after: 6 }, expect });
    check("ae_set_text (typography and paragraph options)", okWrite(r), why(r));
    r = await call("ae_set_text", { comp_id: T, layer: tl, style: { font: "NoSuchFont-Regular" }, expect });
    if (refused(r)) check("ae_set_text (an unknown font is refused with near matches)", FONT_REFUSAL.test(JSON.stringify(r)), why(r).slice(0, 140));
    else skip("ae_set_text (an unknown font is refused with near matches)", "this AE did not check the font (it has no app.fonts, which needs AE 24.0)");
    r = await call("ae_set_text", { comp_id: T, layer: tl, paragraphs: [{ index: 0, style: { fillColor: [1, 0, 0] } }], expect });
    check("ae_set_text (a paragraph's character style)", okWrite(r), why(r));

    r = await call("ae_text_animator", { comp_id: T, layer: tl, name: "Wiggle", properties: { position: [0, 20, 0], rotation: 8, stroke_width: 2, skew: 10 }, selector: { type: "wiggly", max_amount: 100, min_amount: -100, wiggles_per_second: 3, correlation: 40, lock_dimensions: false, based_on: "characters" }, expect });
    check("ae_text_animator (wiggly selector): LIVE CHECK the child match names", r.applied === true && r.receipt?.matches === true, `${JSON.stringify(r.selectors?.[0]?.fields)}; ${why(r)}`);
    r = await call("ae_text_animator", { comp_id: T, layer: tl, properties: { opacity: 0 }, selector: { type: "range", units: "index", start: 0, end: 3, mode: "add", shape: "round" }, more_selectors: [{ type: "expression", expression: "Math.sin(textIndex * 0.8) * 50 + 50" }], reveal: { property: "end", from: 0, to: 12, start_time: 0, duration: 1 }, expect });
    check("ae_text_animator (range selector in index units plus an expression selector)", r.applied === true && r.receipt?.matches === true, `${JSON.stringify(r.selectors?.map((s) => s.type))}; ${why(r)}`);
    r = await call("ae_text_animator", { comp_id: T, layer: tl, properties: { opacity: 50 }, selector: { type: "range", shape: "round", smoothness: 50 }, expect });
    check("ae_text_animator (smoothness with a round shape is refused before anything changes)", refused(r) && /smoothness applies only to the square shape/i.test(why(r)), why(r).slice(0, 140));
    r = await call("ae_text_animator", { comp_id: T, layer: tl, properties: { opacity: 100 }, grouping: { anchor_point_grouping: "word", grouping_alignment: [0, 0] }, expect });
    check("ae_text_animator (More Options: grouping)", r.applied === true && r.receipt?.matches === true, JSON.stringify(r.grouping));
    // A variable font on this machine (macOS: Skia; Windows: Bahnschrift), on its own layer, with a weight from its own axis range.
    let vf = null;
    for (const q of ["Skia", "Bahnschrift", "Segoe UI Variable", "SF Pro"]) {
      const f = await call("ae_fonts", { action: "search", query: q, page_size: 25 });
      vf = (f.fonts ?? []).find((x) => x.has_design_axes && (x.axes ?? []).some((a) => a.tag === "wght"));
      if (vf) break;
    }
    if (vf) {
      const ax = vf.axes.find((a) => a.tag === "wght");
      const vl = { name: "W5 Variable" };
      await call("ae_create_layer", { comp_id: T, type: "text", name: vl.name, text: "Variable", expect: { ...expect, comp_id: T } });
      r = await call("ae_set_text", { comp_id: T, layer: vl, style: { font: vf.postscript }, expect: { ...expect, comp_id: T } });
      check(`ae_set_text (a variable font: ${vf.postscript})`, r.applied === true, why(r));
      r = await call("ae_text_animator", { comp_id: T, layer: vl, variable_axes: [{ tag: "wght", value: ax.max + 1000 }], expect });
      check("ae_text_animator (a weight past the font's own axis range is refused before anything changes)", refused(r) && /can't go above/i.test(why(r)), why(r).slice(0, 140));
      const mid = Math.round(((ax.min + ax.max) / 2) * 100) / 100;
      r = await call("ae_text_animator", { comp_id: T, layer: vl, variable_axes: [{ tag: "wght", value: mid }], expect });
      gated(`ae_text_animator (variable font axis wght ${mid} on ${vf.postscript}, AE 26)`, r, (x) => x.applied === true && x.receipt?.matches === true, /After Effects 26\.0|addVariableFontAxis/i, js(r.variable_axes, 120));
    }
    r = await call("ae_text_animator", { comp_id: T, layer: tl, variable_axes: [{ tag: "wght", value: 700 }], expect });
    // The layer's font decides: a variable one (Space Grotesk on the Windows rig) takes the axis, any other is refused by name.
    gated("ae_text_animator (wght on the layer's own font: applied if it is variable, else refused before anything changes)", r, (x) => (x.applied === true && x.receipt?.matches === true) || (refused(x) && /not a variable font|has no axis/i.test(why(x))), /After Effects 26\.0|addVariableFontAxis/i, why(r).slice(0, 140));

    // Masks: a second mask, its attributes, a duplicate and a move in one call.
    r = await call("ae_mask", { comp_id: OPS, layer: { name: "OpA" }, add: [{ name: "First", shape: "ellipse", box: [0, 0, 80, 80] }, { name: "Edge", shape: "rect", box: [0, 0, 60, 60] }], expect });
    check("ae_mask (add two)", okWrite(r) && (r.masks ?? []).length >= 2, JSON.stringify(r.masks?.map((m) => m.name)));
    r = await call("ae_mask", { comp_id: OPS, layer: { name: "OpA" }, set: [{ mask: { name: "Edge" }, feather_falloff: "linear", motion_blur: "on", color: [0, 1, 0], locked: false }], duplicate: [{ mask: { name: "Edge" }, count: 1 }], move_to: [{ mask: { name: "Edge" }, index: 1 }], expect });
    check("ae_mask (attributes, duplicate, move_to)", okWrite(r) && (r.duplicated ?? []).length === 1, `${JSON.stringify(r.duplicated)} order ${JSON.stringify(r.masks?.map((m) => m.name))} unsupported ${JSON.stringify(r.unsupported)} warnings ${JSON.stringify(r.warnings)}`);

    // Effects: stack order, duplicate, a popup by label, a layer style.
    const FX = WS.fx;
    await call("ae_create_layer", { comp_id: FX, type: "solid", name: "FxPlate", color: [0.6, 0.6, 0.6], expect });
    r = await call("ae_add_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: "ADBE Gaussian Blur 2", name: "Blur A", params: [{ param: "Blurriness", value: 3 }], expect });
    check("ae_add_effect (Blur A)", okWrite(r), why(r));
    r = await call("ae_add_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: "ADBE Tint", name: "Tint B", expect });
    check("ae_add_effect (Tint B)", okWrite(r), why(r));
    r = await call("ae_set_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: { name: "Tint B" }, move_to: 1, expect });
    check("ae_set_effect (move_to: Tint B to the top of the stack)", okWrite(r) && r.effect?.index === 1, `index ${r.effect?.index}; ${why(r)}`);
    r = await call("ae_set_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: { name: "Blur A" }, duplicate: 1, expect });
    check("ae_set_effect (duplicate: the copy is located)", okWrite(r) && r.duplicate_located === true, `located ${r.duplicate_located}; scope ${r.expression_scan_scope}; ${why(r)}`);
    r = await call("ae_add_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: "ADBE Gaussian Blur 2", name: "Blur H", params: [{ param: "Blur Dimensions", value: "Horizontal" }], expect });
    gated("ae_add_effect (a popup set by its label, AE 26.0)", r, (x) => okWrite(x), /reports no menu labels/i, why(r).slice(0, 140));
    r = await call("ae_add_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: "dropShadow", expect });
    gated("ae_add_effect (a layer style, or told to use a preset)", r, (x) => x.applied === true, /not addable by script/i, why(r).slice(0, 140));

    // Shapes: stroke details and gradient fills, duplicate, move, then the path operators.
    await call("ae_create_layer", { comp_id: FX, type: "shape", name: "Shapes", expect });
    r = await call("ae_shape", { comp_id: FX, layer: { name: "Shapes" }, add: [{ type: "rect", name: "Dashed", size: [200, 80], stroke: { color: [1, 1, 1], width: 6, line_cap: "round", line_join: "round", dashes: [{ dash: 12, gap: 8 }], taper: { start_length: 20 } }, gradient_fill: { type: "radial", start_point: [0, 0], end_point: [100, 0] } }], expect });
    check("ae_shape (stroke cap, join, dashes, taper and a radial gradient fill)", okWrite(r), why(r));
    r = await call("ae_shape", { comp_id: FX, layer: { name: "Shapes" }, duplicate: [{ name: "Dashed", count: 2 }], expect });
    check("ae_shape (duplicate a group twice, located)", okWrite(r) && r.duplicate_located === true, `located ${r.duplicate_located}; ${why(r)}`);
    r = await call("ae_shape", { comp_id: FX, layer: { name: "Shapes" }, move: [{ index: 1, to: 2 }], expect });
    check("ae_shape (move a group)", okWrite(r), why(r));
    for (const [operator, extra] of [
      ["merge", { merge: { mode: "add" } }],
      ["round_corners", { round_corners: { radius: 20 } }],
      ["zig_zag", { zig_zag: { size: 6, ridges_per_segment: 4 } }],
      ["pucker_bloat", { pucker_bloat: { amount: 25 } }],
      ["twist", { twist: { angle: 45 } }],
      ["wiggle_paths", { wiggle_paths: { size: 5, random_seed: 3 } }],
      ["wiggle_transform", { wiggle_transform: { wiggles_per_second: 2 } }],
    ]) {
      r = await call("ae_path_operator", { comp_id: FX, layer: { name: "Shapes" }, group: { index: 1 }, operator, ...extra, expect });
      check(`ae_path_operator (${operator})`, okWrite(r), why(r));
    }
    r = await call("ae_add_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: "ADBE Set Matte3", name: "Matte S", expect });
    check("ae_add_effect (Set Matte, for the layer picker)", okWrite(r), why(r));
    r = await call("ae_set_effect", { comp_id: FX, layer: { name: "FxPlate" }, effect: { name: "Matte S" }, params: [{ param: 1, value: { layer: { name: "Backdrop" }, stage: "masks" } }], expect });
    gated("ae_set_effect (a layer picker with a stage, AE 26.5)", r, (x) => okWrite(x), /After Effects 26\.5|setInputLayerAndStage/i, why(r).slice(0, 140));
  }

  // ---------- wave 5: 3D layers and cameras (lights, meshes, vertical text, focus options) ----------
  {
    const D = WS.d3;
    r = await call("ae_create_layer", { comp_id: D, type: "solid", name: "W5 HDRI", color: [0.5, 0.5, 0.5], expect });
    check("ae_create_layer (a solid to use as the light source)", okWrite(r), why(r));
    r = await call("ae_create_layer", { comp_id: D, type: "light", name: "W5 Env", light_type: "environment", light_source: { name: "W5 HDRI" }, light_options: { intensity: 80 }, expect });
    gated("ae_create_layer (environment light with a source layer)", r, (x) => x.applied === true && Array.isArray(x.receipt?.mismatches), /Environment lights need After Effects 24\.3/i, why(r).slice(0, 140));
    r = await call("ae_create_layer", { comp_id: D, type: "light", name: "W5 Spot", light_type: "spot", light_options: { cone_angle: 40, casts_shadows: true, shadow_darkness: 50 }, expect });
    check("ae_create_layer (spot light options read back)", okWrite(r), why(r));
    r = await call("ae_create_layer", { comp_id: D, type: "mesh", name: "W5 Cube", mesh_type: "cube", mesh_options: { width: 300, height: 200, depth: 100 }, bevel_options: { radius: 5, sides: 3 }, expect });
    gated("ae_create_layer (a cube mesh, AE 26.3)", r, (x) => okWrite(x), /Parametric mesh layers need After Effects 26\.3|ParametricMeshType/i, why(r).slice(0, 140));
    r = await call("ae_create_layer", { comp_id: D, type: "text", name: "W5 Vertical", text: "ABC", orientation: "vertical", font: "ArialMT", expect });
    gated("ae_create_layer (vertical text with a checked font, AE 24.2)", r, (x) => x.applied === true, /Vertical (box )?text needs After Effects 24\.2/i, why(r).slice(0, 140));
    r = await call("ae_create_layer", { comp_id: D, type: "text", name: "W5 BadFont", text: "x", font: "NoSuchFont-Regular", expect });
    if (refused(r)) check("ae_create_layer (an unknown font is refused before anything changes)", FONT_REFUSAL.test(JSON.stringify(r)), why(r).slice(0, 140));
    else skip("ae_create_layer (an unknown font is refused before anything changes)", "this AE did not check the font (it has no app.fonts, which needs AE 24.0)");
    r = await call("ae_camera_rig", { comp_id: D, name: "W5 Cam", expect });
    check("ae_camera_rig (a new camera)", okWrite(r), why(r));
    r = await call("ae_camera_rig", { comp_id: D, camera: { name: "W5 Cam" }, lens: { focal_length: 35 }, depth_of_field: true, focus: { aperture: 20 }, expect });
    check("ae_camera_rig (retune an existing camera: lens, depth of field, aperture)", okWrite(r), why(r));
    r = await call("ae_camera_rig", { comp_id: D, camera: { name: "W5 Cam" }, lens: { focal_length: 35 }, expect });
    check("ae_camera_rig (the same retune again is a no-op)", r.no_op === true, brief(r).slice(0, 100));
    r = await call("ae_camera_rig", { comp_id: D, camera: { name: "W5 Cam" }, focus: { focus_area_width: 40, near_far_blur_level: [150, 80] }, expect });
    gated("ae_camera_rig (26.3 focus options, or reported absent in the warnings)", r, (x) => x.applied === true && (x.probe?.focus_area_width !== undefined || /focus_area_width property/.test(JSON.stringify(x.warnings))), /26\.3|focus_area_width/i, JSON.stringify({ probe: r.probe, warnings: r.warnings }).slice(0, 160));
    r = await call("ae_scene_3d_report", { comp_id: D });
    check("ae_scene_3d_report (lights and models are listed)", Array.isArray(r.lights) && r.lights.some((l) => l.name === "W5 Spot") && Array.isArray(r.models), `${(r.lights ?? []).length} light(s), ${(r.models ?? []).length} model(s); ${JSON.stringify(r.warnings)?.slice(0, 80)}`);
    r = await call("ae_describe_comp", { comp_id: D });
    check("ae_describe_comp (a 3D comp with lights, a camera and text)", r.ok === true && r.read_only === true, `${r.comp?.num_layers} layers; ${r.summary?.slice(0, 80)}`);
    r = await call("ae_annotate_frame", { comp_id: D, time: 0 });
    // AE 26.3 never finishes rendering this comp (W5 Env takes its image from W5 HDRI, and W5 Cube is a 3D layer it
    // lights) and then renders no frame until it is restarted (PR #19): there the frame must be refused before
    // anything renders, naming the light. The frame steps after this one show AE still renders.
    if (r.ok === true) {
      check("ae_annotate_frame (a 3D comp)", fs.existsSync(String(r.path)), `${r.frames?.[0]?.layer_count} layer(s) drawn`);
    } else {
      check(
        "ae_annotate_frame (a 3D comp: on AE 26.3 refused before AE renders, naming the environment light)",
        /never finishes rendering "W5 3D".*"W5 Env" takes its image from a layer/.test(why(r)),
        why(r).slice(0, 180)
      );
    }
  }

  // ---------- wave 5: reads, expressions, fonts, footage (ae_get_layer_full, ae_find_layers, ae_validate_expressions, ae_purge_unused, ae_fonts, ae_import_footage, ae_replace_footage, ae_brief) ----------
  {
    const T = WS.text;
    r = await call("ae_get_layer_full", { comp_id: T, layer: { name: "W5Text" }, include: ["transform", "text"], meta: true, text_full: true, bounds: { points_to_comp: [[0, 0]] } });
    check("ae_get_layer_full (meta: the transform properties carry their value type)", /value_type/.test(JSON.stringify(r.transform ?? {})), JSON.stringify(r.transform ?? {}).slice(0, 100));
    check("ae_get_layer_full (bounds: the rectangle and four corners)", Boolean(r.bounds?.rect) && (r.bounds?.corners_comp ?? []).length === 4, js(r.bounds, 140));
    r = await call("ae_find_layers", { comp_id: WS.d3, type: "model_3d" });
    check("ae_find_layers (type model_3d is accepted)", typeof r.total_matched === "number", `matched ${r.total_matched}`);
    r = await call("ae_validate_expressions", { comp_id: OPS, fix: { find: "__no_such_text__", replace: "x" } });
    check("ae_validate_expressions (fix without apply is a project-wide dry run)", r.dry_run === true && /whole project/.test(String(r.scope_note)), String(r.scope_note).slice(0, 100));
    r = await call("ae_purge_unused", { consolidate: true });
    check("ae_purge_unused (consolidate duplicate footage: a dry run lists the groups)", r.mode === "consolidate" && typeof r.group_count === "number", `${r.group_count} group(s)`);
    r = await call("ae_purge_unused", { reduce_to_comp_ids: [WS.fx] });
    check("ae_purge_unused (reduce the project to one comp: a dry run)", r.mode === "reduce" && r.keep_comps?.[0]?.id === WS.fx, `${r.remove_count} item(s) would go`);
    r = await call("ae_get_essential_graphics", { comp_id: WS.fx });
    check("ae_get_essential_graphics (a comp with no controllers)", Array.isArray(r.controllers), `${r.controllers?.length} controllers`);
    // A media-replacement slot: a template comp with a footage layer (a.png), a parent comp that uses it, and b.png as the
    // replacement. Gated on this AE's media replacement (the tool says so in its refusal when canAdd is false).
    {
      const MEDIA_GATE = /canAdd|can't add|cannot add|media replacement|isMediaReplacementCompatible|setAlternateSource|AE 18|does not support|not available/i;
      const ia = await call("ae_import_footage", { paths: [path.join(MEDIA, "a.png")], expect });
      const egA = ia.item_ids?.[0];
      const egB = (await call("ae_import_footage", { paths: [path.join(MEDIA, "b.png")], expect })).item_ids?.[0];
      const egScene = await call("ae_run_jsx", {
        mutates: true,
        label: "qa smoke: media slot scene",
        expect,
        code: [
          `var fa = app.project.itemByID(${egA ?? 0}); var fb = app.project.itemByID(${egB ?? 0});`,
          'var tpl = app.project.items.addComp("W9 Media Template", 320, 180, 1, 2, 24); var tl = tpl.layers.add(fa); tl.name = "Media Slot Layer";',
          'var par = app.project.items.addComp("W9 Media Parent", 320, 180, 1, 2, 24); var pl = par.layers.add(tpl); pl.name = "Media Template Use";',
          "return { tpl: tpl.id, par: par.id };",
        ].join("\n"),
      });
      const EG = egScene.result ?? {};
      if (typeof EG.tpl !== "number" || typeof egA !== "number" || typeof egB !== "number") {
        skip("ae_set_essential_graphics (set_media, and add of a media slot)", `the template and parent comps could not be built: ${brief(egScene)}`);
      } else {
        r = await call("ae_set_essential_graphics", { comp_id: EG.tpl, action: "add", layer: { name: "Media Slot Layer" }, name: "Smoke Media", expect });
        if (refused(r) && MEDIA_GATE.test(JSON.stringify(r))) {
          skip("ae_set_essential_graphics (set_media, and add of a media slot)", `this AE refuses a media slot: ${why(r).slice(0, 140)}`);
        } else {
          check("ae_set_essential_graphics (add: the layer's media slot, a controller named Smoke Media)", r.applied === true && r.receipt?.matches === true, `${why(r)}; ${brief(r).slice(0, 120)}`);
          r = await call("ae_set_essential_graphics", { comp_id: EG.par, action: "set_media", layer: { name: "Media Template Use" }, name: "Smoke Media", item_id: egB, expect });
          if (refused(r) && MEDIA_GATE.test(JSON.stringify(r))) {
            skip("ae_set_essential_graphics set_media", `this AE refuses the replacement: ${why(r).slice(0, 140)}`);
          } else {
            check("ae_set_essential_graphics (set_media: b.png behind the slot, the receipt agrees)", r.applied === true && r.receipt?.matches === true, `item ${egB} (a.png ${egA}), template ${EG.tpl}, parent ${EG.par}; mismatches ${JSON.stringify(r.receipt?.mismatches)}; slot after ${JSON.stringify(r.receipt?.after?.overrides)}; ${why(r)}`);
            // Read back in its own call: the parent layer's overrides name b.png's item as the slot's alternate source.
            const back = await call("ae_get_essential_graphics", { comp_id: EG.par, layer: { name: "Media Template Use" } });
            const flat = (list) => (list ?? []).flatMap((o) => [o, ...flat(o.children)]);
            const slot = flat(back.overrides).find((o) => o.name === "Smoke Media");
            // AE puts footage set as a slot's media inside a new one-layer precomp: the slot reports that precomp, and the item set is behind it.
            check("ae_get_essential_graphics (the slot's media is the item set, itself or inside AE's one-layer precomp)", slot?.alternate_source_id === egB || slot?.alternate_source_inner_id === egB, `item ${egB}; slot ${JSON.stringify(slot)}`);
          }
        }
      }
    }
    r = await call("ae_batch_set", { comp_id: OPS, ops: [{ layer: { name: "OpE" }, path: OPAC, expression: "wiggle(1, 5)" }], expect });
    check("ae_batch_set (an expression that evaluates clean)", r.ok === true && r.matches === true, (r.mismatches ?? []).slice(0, 2).map((m) => m.message).join("; "));
    r = await call("ae_batch_set", { comp_id: OPS, ops: [{ layer: { name: "OpE" }, path: OPAC, expression: "wigle(1, 5)" }], expect });
    check("ae_batch_set (a broken expression is a mismatch)", r.matches === false && (r.mismatches ?? []).some((m) => /expression_error/.test(String(m.path))), (r.mismatches ?? []).slice(0, 2).map((m) => m.path).join("; "));
    await call("ae_set_property", { comp_id: OPS, layer: { name: "OpE" }, path: OPAC, expression: "", expression_enabled: false, expect });
    r = await call("ae_render_templates", { action: "save", kind: "render_settings", name: "chroma-smoke-w5", expect });
    check("ae_render_templates (save without an item is refused)", refused(r), why(r).slice(0, 100));
    skip("ae_render_templates (save, a real template)", "a saved template goes into the user's After Effects preferences, which the smoke does not touch");

    // Fonts: every font file on disk, search, check (with glyphs), a replace dry run, the composed lines, a captions font check, the preflight glyph check.
    // check_files reads every font's location, which can raise AE's font warnings on a PC with a broken font: answered like the warm-up.
    {
      const fc = await fontSearchAnsweringWarnings({ action: "check_files" });
      const x = fc.result;
      check(
        "ae_fonts (check_files: every font file on disk)",
        x.available === false || (x.available === true && x.fonts > 0 && Array.isArray(x.problems) && x.scan_truncated === false && fc.leftOpen === 0),
        `${x.fonts} fonts, ${x.files} files, ${x.problem_fonts} problem(s) ${JSON.stringify(x.problem_counts)}${(x.problems ?? []).length ? ": " + x.problems.slice(0, 3).map((p) => `${p.postscript} ${p.problem}`).join(", ") : ""}, ${x.without_file?.count ?? 0} without a file, ${x.seconds} s; ${fc.answered} warning(s) answered${notOursNote(fc.notOurs)}${x.available === false ? "; " + x.reason : ""}`
      );
    }
    r = await call("ae_fonts", { action: "search", query: "arial", page_size: 5 });
    check("ae_fonts (search)", r.available === true && Array.isArray(r.fonts) && r.fonts.length >= 1 && typeof r.total_matches === "number", `${r.total_matches} matches, scanned ${r.scanned}${r.scan_truncated ? " (cut short)" : ""}`);
    const psName = r.fonts?.[0]?.postscript;
    if (psName) {
      r = await call("ae_fonts", { action: "check", fonts: [psName, "No-Such-Font-Xyz"], text: "Sehir ğıİ" });
      check("ae_fonts (check: exists, near matches for a missing one, glyph coverage)", r.available === true && r.checked?.[0]?.exists === true && r.checked?.[1]?.exists === false && Array.isArray(r.checked?.[1]?.candidates), `problems ${r.problems}; glyphs ${JSON.stringify(r.checked?.[0]?.glyphs?.supported)}`);
      r = await call("ae_fonts", { action: "replace", from: psName, to: psName });
      check("ae_fonts (replace, dry run)", r.dry_run === true && r.applied === false && (r.ok !== false || r.error === "unsupported"), `${r.affected_layers ?? "-"} layers; ${r.reason ?? ""}`);
      r = await call("ae_fonts", { action: "replace", from: psName, to: "ArialMT", dry_run: false, expect });
      check("ae_fonts (replace on an unsaved or dirty project is refused for want of a checkpoint)", r.error === "checkpoint_required" || r.no_op === true || r.ok === false, `${r.error ?? (r.applied ? "applied" : "no-op")}: ${String(r.message ?? "").slice(0, 100)}`);
    } else {
      skip("ae_fonts (check, replace)", "ae_fonts search found no Arial to use (no app.fonts, which needs AE 24.0)");
    }
    r = await call("ae_measure_text", { comp_id: W.caps, lines: true, max_lines: 2 });
    check("ae_measure_text (lines: AE's composed lines)", (r.layers ?? []).length >= 1 && r.layers.every((l) => l.composed && (l.composed.supported === false || (Array.isArray(l.composed.lines) && l.composed.flags))), `${r.layers?.[0]?.composed?.line_count ?? "n/a"} lines on ${r.layers?.[0]?.name}`);
    r = await call("ae_captions", { comp_id: WS.text, name_prefix: "FontProbe", transcript: { text: "1\n00:00:00,400 --> 00:00:01,000\nHi\n" }, style: { font: "No-Such-Font-Xyz" }, expect });
    if (refused(r)) check("ae_captions (an unknown font is refused before anything is written)", FONT_REFUSAL.test(JSON.stringify(r)), why(r).slice(0, 100));
    else skip("ae_captions (an unknown font is refused before anything is written)", "this AE did not check the font (it has no app.fonts, which needs AE 24.0)");
    r = await call("ae_preflight", { comp_ids: [WS.text] });
    check("ae_preflight (the glyph check ran, or says why not)", r.ok !== false && r.checked?.glyphs !== undefined, `${r.checked?.glyphs}`);

    // Footage: reload, placeholders, import_as on a file that is not layered.
    const fi = await call("ae_import_footage", { paths: [path.join(MEDIA, "b.png")], expect });
    const footId = fi.item_ids?.[0];
    r = await call("ae_replace_footage", { action: "reload", item_ids: [footId], expect });
    check("ae_replace_footage (reload)", r.applied === true && Array.isArray(r.reloaded) && r.reloaded.includes(footId), brief(r).slice(0, 160));
    r = await call("ae_import_footage", { placeholders: [{ name: "QA Plate", width: 320, height: 180, fps: 24, duration: 2 }], expect });
    check("ae_import_footage (a placeholder)", r.applied === true && Array.isArray(r.placeholder_ids) && r.placeholder_ids.length === 1 && r.receipt?.matches === true, brief(r).slice(0, 160));
    // A placeholder is missing footage: take it out so the preflight, collect and relink steps later see a clean project.
    if ((r.placeholder_ids ?? []).length > 0) {
      const del = await call("ae_project_items", { action: "delete", item_ids: r.placeholder_ids, dry_run: false, expect });
      check("ae_project_items (delete the placeholder again)", del.applied === true && del.receipt?.matches === true, why(del));
    }
    r = await call("ae_import_footage", { paths: [path.join(MEDIA, "a.png")], import_as: "comp", expect });
    check("ae_import_footage (import_as comp on a PNG is refused, nothing is imported)", refused(r) || /can't be imported as|canImportAs/.test(JSON.stringify(r)), brief(r).slice(0, 160));
    // A layered file the smoke writes itself (qa/psd-writer.mjs: three flat-colour raster layers), imported as a comp; and a whole
    // project (a checkpoint copy the run already made). What each import created is removed again, so later steps see the same project.
    {
      const psd = path.join(MEDIA, "smoke_layers.psd");
      fs.writeFileSync(psd, writePsd({ width: 16, height: 9, layers: [{ name: "Smoke Base", rgb: [200, 30, 30] }, { name: "Smoke Middle", rgb: [30, 200, 30] }, { name: "Smoke Top", rgb: [30, 30, 200] }] }));
      const dropCreated = async (x, label) => {
        const ids = [...(x.new_comp_ids ?? []), ...(x.new_folder_ids ?? []), ...(typeof x.created_folder_id === "number" ? [x.created_folder_id] : [])];
        if (!ids.length) return;
        await call("ae_run_jsx", { mutates: true, label, expect, code: `var ids = ${JSON.stringify([...new Set(ids)])}; for (var i = 0; i < ids.length; i++) { try { app.project.itemByID(ids[i]).remove(); } catch (e) {} } return true;` });
      };
      r = await call("ae_import_footage", { paths: [psd], import_as: "comp", expect });
      const compId = r.main_comp_id ?? r.new_comp_ids?.[0];
      if (refused(r) && /can't be imported as|canImportAs/.test(JSON.stringify(r))) {
        skip("ae_import_footage (import_as comp from a PSD)", `this AE does not import the smoke's PSD as a comp: ${why(r).slice(0, 160)}`);
      } else {
        const lay = typeof compId === "number" ? await call("ae_run_jsx", { mutates: false, label: "qa smoke: layers of the PSD comp", code: `var c = app.project.itemByID(${compId}); var out = []; for (var i = 1; i <= c.numLayers; i++) out.push(c.layer(i).name); return out;` }) : {};
        const names = Array.isArray(lay.result) ? lay.result : [];
        check(
          "ae_import_footage (import_as comp from a PSD the smoke wrote: a comp with its three layers)",
          r.applied === true && typeof compId === "number" && ["Smoke Base", "Smoke Middle", "Smoke Top"].every((n) => names.includes(n)),
          `comp ${compId}; layers ${JSON.stringify(names)}; ${why(r)}`
        );
        await dropCreated(r, "qa smoke: remove the PSD comp");
      }
      const aeps = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name);
          if (e.isDirectory()) walk(f);
          else if (/\.aep$/i.test(e.name) && path.resolve(f) !== path.resolve(AEP)) aeps.push(f);
        }
      };
      try {
        walk(ROOT);
      } catch {
        // nothing saved yet
      }
      if (!aeps.length) {
        skip("ae_import_footage (import_as project)", "no other .aep was saved under the run's folder to import (no checkpoint yet)");
      } else {
        r = await call("ae_import_footage", { paths: [aeps[0]], import_as: "project", expect });
        if (refused(r) && /can't be imported as|canImportAs/.test(JSON.stringify(r))) {
          skip("ae_import_footage (import_as project)", `this AE does not import a project this way: ${why(r).slice(0, 160)}`);
        } else {
          check(
            "ae_import_footage (import_as project: a saved .aep of the run comes in as a folder with its items)",
            r.applied === true && (typeof r.created_folder_id === "number" || (r.new_folder_ids ?? []).length > 0 || (r.new_comp_ids ?? []).length > 0),
            `${path.basename(aeps[0])}; folder ${r.created_folder_id}, ${(r.new_comp_ids ?? []).length} comp(s); ${why(r)}`
          );
          await dropCreated(r, "qa smoke: remove the imported project");
        }
      }
    }

    // Brief swatches: a generated .ase, preview only (nothing is saved without confirm).
    const ase = path.join(MEDIA, "swatches.ase");
    fs.writeFileSync(ase, aseFile([[1, 0, 0], [0, 0.5, 1]]));
    r = await call("ae_brief", { import_swatches: { path: ase } });
    check("ae_brief (import_swatches: the colours are listed, nothing is saved)", r.ok === true && r.saved === false && (r.swatch_import?.colors ?? []).map((c) => String(c).toLowerCase()).includes("#ff0000"), JSON.stringify(r.swatch_import?.colors));
  }

  // The agent's own guarded writes above must not show up as the user's changes.
  r = await call("ae_session_changes", {});
  if (r.tracking_enabled === false) skip("ae_session_changes (lists)", "session tracking is off on this server (tracking_enabled is false)");
  else check("ae_session_changes (lists)", Array.isArray(r.interrupted_ops) && Array.isArray(r.acknowledged_interrupted_ops), `changes ${r.changes === null ? "none (no baseline)" : JSON.stringify(r.changes?.changed)}, ${r.interrupted_ops?.length} interrupted`);

  r = await call("ae_save", { expect });
  check("ae_save", r.applied && r.receipt?.matches !== false && Boolean(r.backup_path), path.basename(String(r.backup_path)));

  // The project is saved and clean now, which aerender needs. Nothing here writes.
  r = await call("ae_audio_analyze", { comp_id: AUDIO_COMP, expect, wait_seconds: 120 });
  check(
    "ae_audio_analyze (aerender)",
    r.ok && r.state === "done" && Math.abs((r.tempo?.bpm ?? 0) - 120) < 3,
    `${r.state ?? r.error}: ${r.tempo?.bpm} BPM, ${r.onsets?.length} onsets, ${r.beats?.length} beats ${r.message ?? ""}`
  );
  r = await call("ae_audio_analyze", { audio_path: CLICKS_WAV });
  check("ae_audio_analyze (file)", r.ok && Math.abs((r.tempo?.bpm ?? 0) - 120) < 3 && r.onsets?.length === 8, `${r.tempo?.bpm} BPM, ${r.onsets?.length} onsets`);
  r = await call("ae_export_mogrt", { comp_id: PRE, path: path.join(RENDER, "qa_template.mogrt"), overwrite: true, expect });
  // Space Grotesk is installed locally, not from Adobe Fonts, and AE would open a modal "fonts were not synced" dialog
  // during the export. Called without allow_font_dialog the tool must refuse and name the font; that refusal is the pass.
  // An Adobe Fonts font or a comp without local fonts exports for real, which passes as well.
  if (r.ok && r.file?.size > 0 && r.file?.fresh === true) {
    check("ae_export_mogrt", true, `${r.controllers} controller(s), ${r.file?.size} bytes`);
  } else if (/not from Adobe Fonts/i.test(why(r))) {
    // The font is whatever the text layers got on this machine (Space Grotesk on the Windows rig, Myriad Pro on macOS AE):
    // the refusal must name one and the way past the dialog.
    check("ae_export_mogrt", /not from Adobe Fonts: [^(]+\(/i.test(why(r)) && /allow_font_dialog/.test(why(r)), `refused before the export, as designed: ${why(r).slice(0, 160)}`);
  } else {
    check("ae_export_mogrt", false, `${r.controllers ?? "?"} controller(s), ${r.file?.size ?? "no file"} ${why(r)}`);
  }

  r = await call("ae_set_property", { comp_id: COMP, layer: dot, path: opacity, value: 90, expect });
  check("ae_set_property (after save)", r.applied && r.checkpoint?.status === want("created") && !r.checkpoint?.unsaved_changes_not_included, cpNote(r));

  r = await call("ae_checkpoint_create", { expect, label: "smoke manual" });
  check("ae_checkpoint_create", r.applied && fs.existsSync(String(r.checkpoint_path)), path.basename(String(r.checkpoint_path)));

  r = await call("ae_checkpoint_list", { expect });
  const autos = (r.checkpoints ?? []).filter((c) => c.auto).length;
  const manuals = (r.checkpoints ?? []).filter((c) => !c.auto).length;
  check("ae_checkpoint_list", autos === (autoOn ? 2 : 0) && manuals === 1, `${autos} auto, ${manuals} manual`);

  // ---------- reads ----------
  r = await call("ae_status");
  check("ae_status", /Smoke\.aep$/i.test(String(r.project_path)), `dirty ${r.dirty}`);
  r = await call("ae_brief", { set: { goal: "QA smoke", feel: ["clean"] }, expect });
  check("ae_brief", r.saved && fs.existsSync(String(r.brief_path)) && !r.missing?.includes("goal"), `${path.basename(String(r.brief_path))}, ${r.missing?.length} missing`);
  // Read only: the taste is the user's own, across projects.
  r = await call("ae_taste");
  check("ae_taste", r.ok && typeof r.taste?.allow_linear_non_motion === "boolean", JSON.stringify(r.taste));
  r = await call("ae_get_project", { depth: 2 });
  check("ae_get_project", JSON.stringify(r).includes("Smoke"));
  r = await call("ae_get_comp", { comp_id: COMP });
  check("ae_get_comp", (r.layers ?? []).length === 3, `${(r.layers ?? []).length} layers`);
  r = await call("ae_get_layer_props", { comp_id: COMP, layer: dot, path: opacity, depth: 1 });
  check("ae_get_layer_props", JSON.stringify(r).includes("90"), "opacity reads 90");
  r = await call("ae_get_layer_full", { comp_id: COMP, layer: { name: "Title" } });
  check("ae_get_layer_full", JSON.stringify(r).includes("Smoke test"), "text reads back");
  r = await call("ae_find_layers", { comp_id: COMP, name_contains: "dot" });
  check("ae_find_layers", r.total_matched === 1, `matched ${r.total_matched}`);
  r = await call("ae_list_effects", { filter: "Gaussian" });
  check("ae_list_effects", JSON.stringify(r).includes("Gaussian Blur"), `${r.total_installed} installed`);
  r = await call("ae_validate_expressions", { comp_id: COMP });
  check("ae_validate_expressions", !r.__isError && !r.__error && r.error_count === 0, `${r.total_expressions} expressions`);
  const fp = await call("ae_comp_fingerprint", { comp_id: COMP });
  check("ae_comp_fingerprint", typeof fp.id === "string", `${fp.summary?.propertyCount} properties`);
  await call("ae_set_property", { comp_id: COMP, layer: dot, path: opacity, value: 70, expect });
  r = await call("ae_comp_diff", { before_id: fp.id });
  check("ae_comp_diff", (r.changed ?? []).length >= 1, `${(r.changed ?? []).length} changed`);
  r = await call("ae_snapshot_frame", { comp_id: COMP, time: 1, max_size: 320 });
  check("ae_snapshot_frame", r.ok && r.width === 320 && fs.existsSync(String(r.full_path)), `${r.width}x${r.height}`);

  // The same frame in a 32 bpc project: AE's saveFrameToPng writes a tenth of each colour channel there (issue #25);
  // the server multiplies it back, so the two grabs match. The project's depth is put back after.
  {
    const base = r.full_path;
    const was = await call("ae_run_jsx", { label: "smoke: project to 32 bpc", mutates: true, expect, code: "var b = app.project.bitsPerChannel; app.project.bitsPerChannel = 32; return b;" });
    const at32 = await call("ae_snapshot_frame", { comp_id: COMP, time: 1, max_size: 320 });
    const cmp = at32.ok ? await call("ae_compare_frames", { a_path: String(base), b_path: String(at32.full_path) }) : null;
    const diff = cmp?.pairs?.[0]?.mean_abs_diff;
    check(
      "ae_snapshot_frame (32 bpc: the frame keeps its brightness)",
      at32.ok === true && typeof at32.range_restored === "string" && typeof diff === "number" && diff < 0.03,
      `mean_abs_diff ${diff}, restored ${typeof at32.range_restored === "string"}, project was ${was.result} bpc`
    );
    await call("ae_run_jsx", { label: "smoke: project depth back", mutates: true, expect, code: `app.project.bitsPerChannel = ${typeof was.result === "number" ? was.result : 8}; return app.project.bitsPerChannel;` });
  }
  r = await call("ae_compare_frames", { comp_id: COMP, times: [0, 1.5] });
  check("ae_compare_frames", !r.__isError && !r.__error, "two frames compared");

  // ---------- wave 7: Cryptomatte (ae_cryptomatte_list, ae_cryptomatte_select) on an EXR written here ----------
  {
    const exr = path.join(MEDIA, "crypto_qa.exr");
    writeCryptoExr(exr);
    const imp = await call("ae_import_footage", { paths: [exr], expect });
    const exrItem = imp.item_ids?.[0];
    check("ae_import_footage (a Cryptomatte EXR written here)", imp.applied === true && typeof exrItem === "number", why(imp));
    const made = typeof exrItem === "number" ? await call("ae_create_comp", { mode: "from_footage", item_id: exrItem, name: "Wave Crypto", fps: 25, duration: 1, add_layer: true, unique_name: true, expect }) : null;
    const CR = made?.comps?.[0]?.id;
    if (typeof CR === "number") {
      const lay = { index: 1 };
      const regions = [
        { name: "box", shape: { kind: "rect", rect: [4, 4, 26, 28] } },
        { name: "ball", shape: { kind: "rect", rect: [38, 4, 60, 28] } },
        { name: "seam", shape: { kind: "rect", rect: [31, 4, 33, 28] } },
      ];
      const lumaOf = (res, n) => res.regions?.find((g) => g.name === n)?.frames?.[0]?.luma?.mean;
      r = await call("ae_cryptomatte_list", { comp_id: CR, layer: lay });
      check("ae_cryptomatte_list", r.ok === true && r.cryptomatte_layers?.[0]?.name === "CryptoObject" && js(r.cryptomatte_layers?.[0]?.names) === js(["box", "ball"]), js(r.cryptomatte_layers ?? r, 200));
      // The family answers as its member does.
      const crFam = await call("ae_cryptomatte", { action: "list", comp_id: CR, layer: lay });
      check(
        "ae_cryptomatte (family: action list = ae_cryptomatte_list)",
        crFam.ok === true && js(crFam.cryptomatte_layers?.[0]?.names) === js(r.cryptomatte_layers?.[0]?.names),
        js(crFam.cryptomatte_layers ?? crFam, 160)
      );
      r = await call("ae_cryptomatte_select", { comp_id: CR, layer: lay, select: ["ball"], expect });
      check("ae_cryptomatte_select", r.applied === true && r.receipt?.matches === true && js(r.selected) === js(["ball"]), `${r.effect?.name}; ${why(r)}`);
      let st = await call("ae_region_stats", { comp_id: CR, regions, times: [0, 0.04], max_samples: 2 });
      check(
        "ae_cryptomatte_select (Matte Only on a render: white on the ball, black on the box, half on the seam)",
        lumaOf(st, "ball") > 0.95 && lumaOf(st, "box") < 0.05 && Math.abs(lumaOf(st, "seam") - 0.5) < 0.15,
        `ball ${lumaOf(st, "ball")}, box ${lumaOf(st, "box")}, seam ${lumaOf(st, "seam")}; ${st.message ?? ""}`
      );
      r = await call("ae_cryptomatte_select", { comp_id: CR, layer: lay, select: ["box"], replace: { index: 1 }, expect });
      check("ae_cryptomatte_select (replace: the box in its place)", r.applied === true && r.receipt?.matches === true && r.replaced?.index === 1, why(r));
      st = await call("ae_region_stats", { comp_id: CR, regions, times: [0, 0.04], max_samples: 2 });
      check("ae_cryptomatte_select (the box is white now)", lumaOf(st, "box") > 0.95 && lumaOf(st, "ball") < 0.05, `ball ${lumaOf(st, "ball")}, box ${lumaOf(st, "box")}`);
      r = await call("ae_cryptomatte_select", { comp_id: CR, layer: lay, select: ["teapot"], expect });
      check("ae_cryptomatte_select (a name that matches nothing is refused, nothing changes)", r.ok === false && r.error === "names_not_found" && r.applied === false, brief(r).slice(0, 120));
    } else {
      skip("ae_cryptomatte_list / ae_cryptomatte_select", "the Cryptomatte EXR could not be put in a comp: " + why(made ?? imp));
    }
  }
  r = await call("ae_contact_sheet", { comp_id: COMP, count: 6 });
  check("ae_contact_sheet", r.ok && r.frames?.length === 6 && r.flagged_frames?.length === 0, `${r.width}x${r.height}`);
  r = await call("ae_motion_graph", { comp_id: COMP, layer: dot, path: ["ADBE Transform Group", "ADBE Position"] });
  const profiles = (r.segments ?? []).map((s) => s.profile);
  check("ae_motion_graph", r.ok && profiles.length === 2 && profiles.every((p) => p === "ease in-out"), `profiles: ${profiles.join(", ")}`);
  r = await call("ae_render_queue_status");
  check("ae_render_queue_status", JSON.stringify(r).includes("Smoke"));
  r = await call("ae_quarantine_status");
  check("ae_quarantine_status", r.quarantined === false, `${r.count} quarantined`);
  r = await call("ae_dialogs", { screenshots: false });
  check("ae_dialogs", !r.__isError && !r.__error, `${(r.dialogs ?? []).length} dialog(s)`);
  {
    // The dialog list is a UI Automation script with a 15 s limit; if AE's UI is busy and either call is refused, wait and ask both again once.
    let fam = await call("ae_dialog", { action: "list", screenshots: false });
    let mem = await call("ae_dialogs", { screenshots: false });
    if (refused(fam) || refused(mem)) {
      await sleep(2000);
      fam = await call("ae_dialog", { action: "list", screenshots: false });
      mem = await call("ae_dialogs", { screenshots: false });
    }
    check("ae_dialog (family: action list = ae_dialogs)", !refused(fam) && sameAnswer(fam, mem, (x) => (x.dialogs ?? []).length), `${(fam.dialogs ?? []).length} dialog(s) vs ${(mem.dialogs ?? []).length}; ${why(fam)}`);
  }
  r = await call("ae_diagnostics", { log_lines: 20, include_dialogs: false });
  check("ae_diagnostics", r.ok && fs.existsSync(String(r.path)) && r.summary?.ae_answered === true, path.basename(String(r.path)));
  r = await call("ae_list_panels", { filter: "Chroma" });
  check("ae_list_panels", JSON.stringify(r).includes("london.chroma.aemcp"));
  r = await call("ae_ui_screenshot");
  if (r.error === "not_implemented_on_this_os") skip("ae_ui_screenshot", `not built for ${process.platform} yet`);
  else if (r.error === "screen_locked_or_asleep") skip("ae_ui_screenshot", "the Mac's screen was locked or asleep during the run, so there was nothing to capture");
  else
    check(
      "ae_ui_screenshot",
      (r.ok && r.width > 300 && fs.existsSync(String(r.path))) || r.error === "ae_minimized",
      r.ok ? `${r.width}x${r.height}` : r.error === "ae_minimized" ? "ae_minimized (AE is minimized)" : String(r.error)
    );

  // ---------- wave 3: loudness (the Audio comp holds the 120 BPM click track) ----------
  // The comp measure renders audio with aerender, so the project must be saved and clean first.
  await call("ae_save", { expect });
  if (audioTemplate) {
    r = await call("ae_loudness_check", { comp_id: AUDIO_COMP, expect: { ...expect, comp_id: AUDIO_COMP }, wait_seconds: 110 });
    check(
      "ae_loudness_check (comp, aerender)",
      r.ok === true && r.state === "done" && r.source?.sample_rate > 0 && typeof r.verdict === "object",
      `${r.state ?? r.error}: ${r.measurement?.integrated_lufs} LUFS, true peak ${r.measurement?.true_peak_dbtp} dBTP ${r.message ?? ""}`
    );
  } else {
    skip("ae_loudness_check (comp, aerender)", "no AIFF 48 kHz output module template (ae_render_templates audio_template_found is false)");
  }
  r = await call("ae_loudness_check", { audio_path: CLICKS_WAV, standard: "streaming" });
  check("ae_loudness_check (file)", r.ok === true && r.source?.sample_rate === 48000 && typeof r.verdict === "object", `${r.measurement?.integrated_lufs} LUFS, gain needed ${r.verdict?.gain_needed_db} dB`);
  {
    const lx = { ...expect, comp_id: AUDIO_COMP };
    r = await call("ae_loudness_apply", { comp_id: AUDIO_COMP, gain_db: -3, expect: lx });
    check("ae_loudness_apply (-3 dB)", okWrite(r) && (r.layers ?? []).length >= 1, `${(r.layers ?? []).map((l) => l.name).join(", ")}; ${why(r)}`);
    r = await call("ae_loudness_apply", { comp_id: AUDIO_COMP, gain_db: 3, expect: lx });
    check("ae_loudness_apply (+3 dB, back)", okWrite(r), why(r));
    // The click layer starts at 0 and ends with the comp, so the default comp-scope fade fits.
    r = await call("ae_loudness_apply", { comp_id: AUDIO_COMP, fade_in: 0.5, fade_out: 0.5, expect: lx });
    check("ae_loudness_apply (fades)", okWrite(r), why(r));
    r = await call("ae_loudness_apply", { comp_id: AUDIO_COMP, gain_db: 0, fade_in: 0.25, fade_scope: "layer", expect: lx });
    check("ae_loudness_apply (fade, layer scope)", okWrite(r), why(r));
    r = await call("ae_loudness_apply", { comp_id: AUDIO_COMP, gain_db: 12, true_peak_db: -3, true_peak_max_db: -1, expect: lx });
    check("ae_loudness_apply (a gain over the true-peak ceiling is refused)", r.ok === false && r.error === "true_peak_conflict", String(r.error));
  }

  // ---------- background render (needs a saved, clean project) ----------
  await call("ae_save", { expect });
  const om = await call("ae_run_jsx", {
    mutates: false,
    label: "qa smoke: output module templates",
    code: "var t = app.project.renderQueue.item(1).outputModule(1).templates; var out = []; for (var i = 0; i < t.length; i++) out.push(t[i]); return out;",
  });
  // A still-sequence module keeps the render to a few frames. Windows AE has a PNG one; macOS AE has none, but has
  // "TIFF Sequence with Alpha" (seen on AE 26.2.1).
  const seqTemplates = om.result ?? [];
  const pngTemplate = seqTemplates.find((t) => /png/i.test(t)) ?? seqTemplates.find((t) => /tiff sequence/i.test(t));
  const seqExt = pngTemplate && !/png/i.test(pngTemplate) ? "tif" : "png";
  r = await call("ae_aerender_start", {
    expect,
    comp_name: "Smoke",
    output_path: path.join(RENDER, pngTemplate ? `smoke_[#####].${seqExt}` : "smoke.avi"),
    start_frame: 0,
    end_frame: 4,
    ...(pngTemplate ? { output_module_template: pngTemplate } : {}),
  });
  let job = r;
  for (let i = 0; i < 150 && r.job_id; i++) {
    job = await call("ae_aerender_status", { job_id: r.job_id });
    if (job.state && !/running|starting|queued/i.test(job.state)) break;
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  const frames = fs.existsSync(RENDER) ? fs.readdirSync(RENDER).filter((f) => /^smoke/i.test(f)) : [];
  check(
    "ae_aerender_start/status",
    job.state === "succeeded" && job.exit_code === 0 && frames.length === (pngTemplate ? 5 : 1),
    `${job.state}, ${frames.length} file(s)`
  );

  // The render read back by AE itself, against the job's five frames.
  if (job.state === "succeeded") {
    const v = await call("ae_verify_render", { job_id: r.job_id, expect });
    check(
      "ae_verify_render",
      v.ok && v.matches === true && v.render?.frames === 5 && v.imported_item === null,
      (v.checks ?? []).map((c) => `${c.what} ${JSON.stringify(c.actual)}${c.ok ? "" : " (expected " + JSON.stringify(c.expected) + ")"}`).join(", ") || String(v.message ?? v.error)
    );
  }

  // ======================================================================
  // Waves 1-3, late block (not run live yet, see the note above the first waves 1-3 step).
  // These steps rewrite the render queue, render for a while, close and reopen the project or drop the undo history,
  // so they go last, in this order. Each one leaves the project saved and open for the next, or is the last of its kind.
  // Wave 5 adds to it: ae_fonts replace (right after the first save), a batch plan with queue items (in the render queue block),
  // the queue item flag, aerender -rqindex and queue item removal (before the render batch), and ae_save save_as / increment
  // (last, between ae_project_session new and close: they move the open project, so nothing after them may use Smoke.aep).
  // ======================================================================
  const smokeKey = (await call("ae_get_project", { type: "comp", name_contains: "Smoke Key" })).items?.find((i) => i.name === "Smoke Key");
  const firstFrame = job.state === "succeeded" && pngTemplate ? frames.slice().sort()[0] : undefined; // smoke_00000.png of the aerender step
  r = await call("ae_save", { expect });
  check("ae_save (before the late block)", r.applied && r.receipt?.matches !== false, path.basename(String(r.backup_path)));

  // ---------- wave 5: ae_fonts replace for real (Project.replaceFont is not undoable; the project is saved and clean here) ----------
  {
    const used = await call("ae_fonts", {});
    const fromFont = (used.fonts ?? []).find((f) => f.font && !f.missing)?.font;
    const found = await call("ae_fonts", { action: "search", query: "a", page_size: 25 });
    const toFont = (found.fonts ?? []).map((f) => f.postscript).find((p) => p && p !== fromFont);
    if (!fromFont || !toFont) {
      skip("ae_fonts (replace, applied)", `no used font to replace (${fromFont ?? "none"}) or no other installed font to replace it with (${toFont ?? "none"}); needs AE 24.5`);
    } else {
      r = await call("ae_fonts", { action: "replace", from: fromFont, to: toFont, dry_run: false, expect });
      gated("ae_fonts (replace, applied after a checkpoint, read back)", r, (x) => (x.applied === true && x.receipt?.matches === true) || x.no_op === true, /24\.5|unsupported|replaceFont/i, `${fromFont} -> ${toFont}; ${why(r)}`);
      await call("ae_save", { expect });
    }
  }

  // ---------- wave 2: scrub check on a render file (imports it, checks it, removes it again) ----------
  if (firstFrame) {
    r = await call("ae_scrub_check", { path: path.join(RENDER, firstFrame), sequence: true, fps: 25, samples: 4, expect });
    check("ae_scrub_check (render file)", r.ok === true && r.imported_state === "removed" && r.left_in_project === null, `${r.verdict}; imported ${r.imported_state}; ${r.message ?? ""}`);
    r = await call("ae_get_project", { type: "comp", name_contains: "Scrub check" });
    check("ae_scrub_check (no temp comp left behind)", (r.items ?? []).length === 0, `${(r.items ?? []).length} left`);
    await call("ae_save", { expect });
  } else {
    skip("ae_scrub_check (render file)", "the aerender step produced no PNG sequence (no PNG output module template, or the render failed)");
  }

  // ---------- wave 3: render queue edits (queue items past the first are removed again at the end) ----------
  {
    const specs = await call("ae_delivery_specs", { item_index: 1 });
    check(
      "ae_delivery_specs",
      Array.isArray(specs.specs) && specs.specs.length >= 12 && specs.specs.find((s) => s.id === "gif")?.feasible === false,
      `${specs.specs?.length} specs; this AE can do: ${(specs.specs ?? []).filter((s) => s.feasible).map((s) => s.id).join(", ")}`
    );
    {
      const fam = await call("ae_deliver", { action: "specs", item_index: 1 });
      check("ae_deliver (family: action specs = ae_delivery_specs)", !refused(fam) && Array.isArray(fam.specs) && fam.specs.length >= 12 && sameAnswer(fam, specs, (x) => (x.specs ?? []).map((s) => `${s.id}:${s.feasible}`)), `${fam.specs?.length} specs vs ${specs.specs?.length}; ${why(fam)}`);
    }
    r = await call("ae_render_queue_add", { comp_id: COMP, output_path: path.join(RENDER, "rqedit_a.mov"), expect });
    const rqIdx = r.index;
    check("ae_render_queue_add (item for the edit steps)", r.applied && typeof rqIdx === "number" && rqIdx >= 2, `index ${rqIdx}`);
    const insp = await call("ae_render_queue_inspect", { item_index: rqIdx, settings: true });
    const fileBefore = insp.items?.[0]?.output_modules?.[0]?.file;
    check("ae_render_queue_inspect", Boolean(insp.items?.[0]?.render_settings) && Boolean(fileBefore), `${path.basename(String(fileBefore))}`);
    r = await call("ae_render_queue_inspect", { include_templates: true });
    check("ae_render_queue_inspect (templates)", Array.isArray(r.render_settings_templates) && Array.isArray(r.output_module_templates), `${r.render_settings_templates?.length} render settings, ${r.output_module_templates?.length} output module templates`);
    r = await call("ae_render_queue_edit", { item_index: rqIdx, comp_id: COMP, skip_frames: 1, time_span: "work_area", log_type: "errors_and_settings", expect });
    check("ae_render_queue_edit", okWrite(r), why(r));
    r = await call("ae_render_queue_edit", { item_index: rqIdx, output_modules: [{ index: 1, settings: { Format: "H.264" } }], expect });
    check("ae_render_queue_edit (Format is read-only: refused)", refused(r), why(r).slice(0, 100));
    r = await call("ae_render_queue_duplicate", { item_index: rqIdx, comp_id: COMP, count: 1, expect });
    check("ae_render_queue_duplicate", okWrite(r) && r.copies?.[0]?.item?.output_modules?.[0]?.file !== fileBefore, `copy writes ${path.basename(String(r.copies?.[0]?.item?.output_modules?.[0]?.file))}; ${why(r)}`);
    const yt = (specs.specs ?? []).find((s) => s.id === "youtube_1080p");
    if (yt?.feasible) {
      r = await call("ae_render_queue_apply_spec", { item_index: rqIdx, comp_id: COMP, specs: ["youtube_1080p"], output_folder: RENDER, allow_stretch: true, allow_overwrite: true, expect });
      // Channels "RGB" is not offered for an H.264 template: it comes back in results[].skipped[] with optional: true and is no failure.
      const optSkips = (r.results ?? []).flatMap((x) => (x.skipped ?? []).filter((k) => k.optional === true).map((k) => k.key));
      const realSkips = (r.results ?? []).flatMap((x) => (x.skipped ?? []).filter((k) => k.optional !== true).map((k) => k.key));
      check("ae_render_queue_apply_spec", okWrite(r) && realSkips.length === 0, why(r) || `optional skips: ${optSkips.join(", ") || "none"}`);
    } else {
      skip("ae_render_queue_apply_spec", `youtube_1080p is not feasible here: ${yt?.refusal ?? yt?.reason ?? "no reason given"}`);
    }
    r = await call("ae_check_delivery_file", { spec_id: "youtube_1080p", file_path: path.join(RENDER, "no_such_file.mp4") });
    check("ae_check_delivery_file (missing file)", r.exists === false && r.ok === false, JSON.stringify(r.issues));
    if (firstFrame) {
      r = await call("ae_check_delivery_file", { spec_id: "png_sequence", file_path: path.join(RENDER, firstFrame) });
      check("ae_check_delivery_file (a real frame)", r.exists === true && r.size_bytes > 0, `${r.size_bytes} bytes; ${JSON.stringify(r.issues)}`);
    } else {
      skip("ae_check_delivery_file (a real frame)", "no rendered frame to check");
    }
    // A batch can name queue items as well (plan only here; the batch step below renders). The plan wants a saved, clean project.
    await call("ae_save", { expect });
    r = await call("ae_render_batch_plan", { queue_items: [{ rq_index: rqIdx, item_comp_id: COMP, name: "rqitem" }], output_dir: path.join(ROOT, "batch_out_rq") });
    check("ae_render_batch_plan (a Render Queue item)", r.ok === true && r.valid === true && r.item_count === 1, `${r.item_count} item(s); errors ${js(r.errors)}`);
    r = await call("ae_render_batch_plan", { queue_items: [{ rq_index: rqIdx, item_comp_id: 999999 }], output_dir: path.join(ROOT, "batch_out_rq") });
    check("ae_render_batch_plan (a Render Queue item of another comp is invalid)", r.valid === false || refused(r), js(r.errors?.[0]));
    r = await call("ae_run_jsx", {
      mutates: true,
      label: "qa smoke: remove the queue items the edit steps added",
      expect,
      code: "var q = app.project.renderQueue; for (var i = q.numItems; i >= 2; i--) q.item(i).remove(); return q.numItems;",
    });
    check("ae_render_queue_* (cleanup, the first item is left)", r.applied !== false && r.result === 1, `${r.result} item(s) in the queue`);
    await call("ae_save", { expect });
  }

  // ---------- wave 5: queue item flag, aerender -rqindex, queue item removal (a short PNG item; the project is saved and clean) ----------
  {
    r = await call("ae_render_queue_add", { comp_id: COMP, output_path: path.join(RENDER, "w5_rq.mov"), expect });
    const idx = r.index;
    check("ae_render_queue_add (item for the wave 5 steps)", r.applied && typeof idx === "number", `index ${idx}`);
    let q = await call("ae_render_queue_inspect", { item_index: idx });
    const qComp = q.items?.[0]?.comp_id;
    r = await call("ae_render_queue_edit", {
      item_index: idx,
      comp_id: qComp,
      time_span: { start: 0, duration: 0.2 },
      ...(pngTemplate ? { output_modules: [{ index: 1, template: pngTemplate, file: path.join(RENDER, `w5rq_[#####].${seqExt}`) }] } : {}),
      expect,
    });
    check("ae_render_queue_edit (a short time span" + (pngTemplate ? `, ${seqExt.toUpperCase()} sequence output` : "") + ")", okWrite(r), why(r));
    r = await call("ae_render_queue_edit", { item_index: idx, comp_id: qComp, queued: false, expect });
    q = await call("ae_render_queue_inspect", { item_index: idx });
    check("ae_render_queue_edit (queued false: the Render checkbox is off)", okWrite(r) && q.items?.[0]?.render === false, `${q.items?.[0]?.status}; ${why(r)}`);
    r = await call("ae_render_queue_edit", { item_index: idx, comp_id: qComp, queued: true, expect });
    q = await call("ae_render_queue_inspect", { item_index: idx });
    check("ae_render_queue_edit (queued true)", okWrite(r) && q.items?.[0]?.render === true, `${q.items?.[0]?.status}; ${why(r)}`);
    r = await call("ae_render_queue_edit", { item_index: idx, comp_id: qComp, queued: true, expect });
    check("ae_render_queue_edit (queued again is a no-op)", r.applied && r.no_op === true, brief(r).slice(0, 120));

    // The edits left the project dirty: rq_index must refuse until it is saved. Then the wrong comp, an output_path, and the real run.
    r = await call("ae_aerender_start", { rq_index: idx, item_comp_id: qComp, expect });
    check("ae_aerender_start (rq_index on a dirty project is refused, naming ae_save)", refused(r) && /ae_save|save/i.test(why(r) + JSON.stringify(r)), why(r).slice(0, 120));
    await call("ae_save", { expect });
    r = await call("ae_aerender_start", { rq_index: idx, item_comp_id: 999999, expect });
    check("ae_aerender_start (rq_index with another comp's id is refused)", refused(r), why(r).slice(0, 120));
    r = await call("ae_aerender_start", { rq_index: idx, item_comp_id: qComp, output_path: path.join(RENDER, "x.mov"), expect });
    check("ae_aerender_start (rq_index with output_path is refused: the item brings its own)", refused(r), why(r).slice(0, 120));
    if (pngTemplate) {
      r = await call("ae_aerender_start", { rq_index: idx, item_comp_id: qComp, expect });
      check("ae_aerender_start (rq_index)", r.ok && r.state === "running" && !JSON.stringify(r.args ?? []).includes("-comp") && JSON.stringify(r.args ?? []).includes("-rqindex") && (r.output_paths ?? []).length >= 1, brief(r).slice(0, 200));
      const rqJob = r.job_id;
      for (let i = 0; i < 120 && rqJob; i++) {
        await sleep(2000);
        r = await call("ae_aerender_status", { job_id: rqJob });
        if (r.state !== "running") break;
      }
      check("ae_aerender_status (rq_index job)", r.state === "succeeded" && r.rq_index === idx && (r.output_paths ?? []).length >= 1, `${r.state} ${r.percent ?? ""}%`);
      if (r.state === "succeeded") {
        r = await call("ae_verify_render", { job_id: rqJob, expect: { ...expect, comp_id: COMP } });
        check("ae_verify_render (a Render Queue job: every output is checked, the import is removed)", r.ok === true && (r.job_outputs ?? []).length >= 1 && r.imported_item_state === "removed", brief(r).slice(0, 200));
      }
    } else {
      skip("ae_aerender_start (rq_index) / ae_aerender_status / ae_verify_render (rq job)", "no PNG or TIFF sequence output module template to keep the render to a few frames");
    }

    // Removal: a dry run (a plan), then the item itself, then a row that names the wrong comp.
    r = await call("ae_render_queue_edit", { remove_filter: { status: "done" }, dry_run: true, expect });
    check("ae_render_queue_edit (remove_filter dry run)", r.dry_run === true && !r.__isError, js(r.would_remove ?? r, 120));
    q = await call("ae_render_queue_inspect", {});
    const before = q.numItems;
    const last = q.items?.[before - 1];
    r = await call("ae_render_queue_edit", { remove: [{ index: before, comp_id: last?.comp_id }], expect });
    check("ae_render_queue_edit (remove an item)", okWrite(r) && r.num_items === before - 1, `${before} -> ${r.num_items}; ${cpNote(r)}; ${why(r)}`);
    r = await call("ae_render_queue_edit", { remove: [{ index: 1, comp_id: 999999 }], expect });
    check("ae_render_queue_edit (remove with the wrong comp id is refused)", refused(r), why(r).slice(0, 120));
    await call("ae_save", { expect });
  }

  // ---------- ae_render_queue_render: AE's own render in the background (OPT-IN: it keeps AE busy; not run live yet) ----------
  // Set CHROMA_SMOKE_RENDER_IN_AE=1 to run it. A 0.2 s PNG sequence item is rendered by AE itself; meanwhile every AE tool must be refused
  // at once (not hang, not quarantine), the status tool must answer, and the steps after this one must still work.
  if (process.env.CHROMA_SMOKE_RENDER_IN_AE !== "1") {
    skip("ae_render_queue_render / ae_render_queue_render_status", "opt-in: set CHROMA_SMOKE_RENDER_IN_AE=1 (After Effects is busy for the render)");
  } else if (!pngTemplate) {
    skip("ae_render_queue_render / ae_render_queue_render_status", "no PNG or TIFF sequence output module template to keep the render to a few frames");
  } else {
    // The aerender step makes this folder; it is refused on a machine with too many CEP extensions, and AE then fails with "Directory does not exist".
    fs.mkdirSync(RENDER, { recursive: true });
    r = await call("ae_render_queue_add", { comp_id: COMP, output_path: path.join(RENDER, "rqrender_a.mov"), expect });
    const rIdx = r.index;
    check("ae_render_queue_add (item for ae_render_queue_render)", r.applied && typeof rIdx === "number", `index ${rIdx}`);
    const rq0 = await call("ae_render_queue_inspect", { item_index: rIdx });
    const rComp = rq0.items?.[0]?.comp_id;
    r = await call("ae_render_queue_edit", {
      item_index: rIdx,
      comp_id: rComp,
      time_span: { start: 0, duration: 0.2 },
      output_modules: [{ index: 1, template: pngTemplate, file: path.join(RENDER, `rqrender_[#####].${seqExt}`) }],
      queued: true,
      expect,
    });
    check("ae_render_queue_edit (item for ae_render_queue_render)", okWrite(r), why(r));
    // Refusals first: nothing may start. The wrong project path is a guard refusal.
    r = await call("ae_render_queue_render", { expect: { project_path: "C:\no\such\project.aep" } });
    check("ae_render_queue_render (wrong project is refused)", refused(r), why(r).slice(0, 120));
    r = await call("ae_render_queue_render", { expect });
    const rJob = r.job_id;
    check("ae_render_queue_render (returns at once with a job id)", r.ok === true && r.started === true && r.state === "running" && typeof rJob === "string", brief(r).slice(0, 200));
    if (rJob) {
      const t0 = Date.now();
      r = await call("ae_get_project", {});
      check("ae_get_project (during the render: refused at once, not sent to AE)", refused(r) && /rendering/i.test(why(r) + JSON.stringify(r)) && Date.now() - t0 < 5000, `${Date.now() - t0} ms; ${why(r).slice(0, 100)}`);
      r = await call("ae_status", {});
      if (Boolean(r.rendering) || /rendering/i.test(JSON.stringify(r))) check("ae_status (during the render: answers with the render state)", true, js(r.rendering ?? r, 120));
      else {
        // A 0.2 s item can finish before this call is answered (seen on macOS: the render took 1.6 s); then there is no render state to show.
        const done = await call("ae_render_queue_render_status", { job_id: rJob });
        if (done.state && done.state !== "running") skip("ae_status (during the render: answers with the render state)", `the render had already ended (${done.state}) when ae_status was answered`);
        else check("ae_status (during the render: answers with the render state)", false, js(r, 120));
      }
      let st = await call("ae_render_queue_render_status", { job_id: rJob });
      for (let i = 0; i < 150 && st.state === "running"; i++) {
        await sleep(2000);
        st = await call("ae_render_queue_render_status", { job_id: rJob });
      }
      check("ae_render_queue_render_status (finished, item DONE, frames on disk)", st.state === "finished" && st.render_ok === true && (st.outputs ?? []).every((o) => o.exists && o.bytes > 0), `${st.state}; ${st.summary ?? st.error ?? ""}`.slice(0, 220));
      // AE answers again: later steps must work, and nothing was quarantined.
      r = await call("ae_get_project", {});
      check("ae_get_project (after the render: AE answers again)", !r.__isError && Array.isArray(r.items ?? r.tree ?? r.children ?? [r]), brief(r).slice(0, 120));
      r = await call("ae_status", {});
      check("ae_status (after the render: no quarantine)", !r.rendering && (r.quarantine ?? []).length === 0, js(r.quarantine ?? [], 120));
      r = await call("ae_verify_render", { path: path.join(RENDER, `rqrender_00000.${seqExt}`), sequence: true, comp_id: rComp, expect: { ...expect, comp_id: rComp } });
      // The item rendered 0.2 s (5 frames) of the comp; a path says nothing about the range, so the frame count
      // is compared with the whole comp and must differ, while fps and size match.
      const vc = Object.fromEntries((r.checks ?? []).map((c) => [c.what, c]));
      check(
        "ae_verify_render (a frame from ae_render_queue_render: fps and size match, the 5 rendered frames are reported)",
        r.ok === true && vc.fps?.ok === true && vc.size?.ok === true && vc.frames?.actual === 5,
        (r.checks ?? []).map((c) => `${c.what} ${JSON.stringify(c.actual)}${c.ok ? "" : " (comp " + JSON.stringify(c.expected) + ")"}`).join(", ") || why(r)
      );
    }
    // Remove the DONE item again so the later steps see the queue they expect.
    const rq1 = await call("ae_render_queue_inspect", {});
    const doneItem = (rq1.items ?? []).find((i) => i.comp_id === rComp && i.status === "done" && /rqrender_/.test(String(i.output_modules?.[0]?.file)));
    if (doneItem) await call("ae_render_queue_edit", { remove: [{ index: doneItem.index, comp_id: doneItem.comp_id }], expect });
    await call("ae_save", { expect });
  }

  // ---------- wave 3: render batch (a frozen copy of the saved project, aerender in the background) ----------
  const rbOut = path.join(ROOT, "batch_out");
  let batchSpec = null;
  if (pngTemplate) batchSpec = { name: seqExt, output_module_template: pngTemplate, extension: seqExt, sequence: true };
  else {
    const lossless = (om.result ?? []).find((t) => /lossless/i.test(t));
    if (lossless) batchSpec = { name: "lossless", output_module_template: lossless, extension: "mov" };
  }
  if (batchSpec && smokeKey) {
    const job1 = { comps: ["Smoke Key"], specs: [batchSpec], output_dir: rbOut };
    r = await call("ae_render_batch_plan", job1);
    check("ae_render_batch_plan", r.ok === true && r.valid === true && r.item_count === 1, `${r.item_count} item(s); errors ${JSON.stringify(r.errors)}`);
    r = await call("ae_render_batch_plan", { comps: ["__no_such_comp__"], output_dir: rbOut });
    check("ae_render_batch_plan (a missing comp)", r.valid === false && r.errors?.[0]?.code === "comp_not_found", JSON.stringify(r.errors?.[0]));
    r = await call("ae_render_batch", { expect, ...job1, preflight: true, max_cpu_percent: 50 });
    const batchId = r.batch_id;
    check("ae_render_batch", r.ok === true && r.applied === true && typeof batchId === "string" && r.frozen_project !== AEP, `${batchId}; ${r.error ?? ""} ${r.message ?? ""}`.slice(0, 200));
    let rb = r;
    for (let i = 0; i < 150 && batchId; i++) {
      rb = await call("ae_render_batch_status", { batch_id: batchId });
      if (rb.state && rb.state !== "running") break;
      await sleep(2000);
    }
    check("ae_render_batch_status (finished)", rb.state === "succeeded" && rb.items?.[0]?.output_bytes > 0, `${rb.state}, ${rb.items?.[0]?.output_bytes} bytes, ${rb.items?.[0]?.error ?? ""}`);
    r = await call("ae_render_batch_status", {});
    check("ae_render_batch_status (recent batches)", Array.isArray(r.batches) && r.batches.some((b) => b.batch_id === batchId), `${r.batches?.length} batch(es)`);
    r = await call("ae_render_batch_plan", job1);
    check("ae_render_batch_plan (the new output is protected)", r.items?.[0]?.existing?.would_block === true, JSON.stringify(r.items?.[0]?.existing));
    r = await call("ae_render_batch_resume", { expect, batch_id: batchId });
    check("ae_render_batch_resume (a finished batch keeps its output)", r.ok === true && r.reset === 0 && r.kept === 1, `${r.state}, kept ${r.kept}, reset ${r.reset}`);
    r = await call("ae_render_batch_cancel", { batch_id: batchId });
    check("ae_render_batch_cancel (a finished batch is a no-op)", r.ok === true && r.already_finished === true, String(r.state));
    // A long render to cancel: 960 frames of a 1920x1080 noise-and-blur solid (minutes of work for aerender), PNG sequence into its own
    // folder. Started, cancelled once its item runs and has written a frame, then checked: state, the process, and the partial output.
    {
      const longScene = await call("ae_run_jsx", {
        mutates: true,
        label: "qa smoke: a long comp for the batch cancel",
        expect,
        code: [
          'var lc = app.project.items.addComp("W9 Long Render", 1920, 1080, 1, 40, 24);',
          'var ls = lc.layers.addSolid([0.4, 0.5, 0.6], "Long Solid", 1920, 1080, 1);',
          'var fx = ls.property("ADBE Effect Parade");',
          'try { var fn = fx.addProperty("ADBE Fractal Noise"); fn.property("ADBE Fractal Noise-0013").setValue(10); fn.property("ADBE Fractal Noise-0016").expression = "time * 40"; } catch (eN) {}',
          'try { var gb = fx.addProperty("ADBE Gaussian Blur 2"); gb.property("ADBE Gaussian Blur 2-0001").setValue(300); } catch (eB) {}',
          "return { id: lc.id, frames: Math.round(lc.duration * lc.frameRate) };",
        ].join("\n"),
      });
      if (typeof longScene.result?.id !== "number") {
        check("ae_render_batch_cancel (a long comp for the running batch)", false, brief(longScene));
      } else {
        await call("ae_save", { expect });
        const longOut = path.join(ROOT, "batch_long");
        r = await call("ae_render_batch", { expect, comps: ["W9 Long Render"], specs: [batchSpec], output_dir: longOut, preflight: true, max_cpu_percent: 50 });
        const longId = r.batch_id;
        check("ae_render_batch (a long batch to cancel)", r.ok === true && r.applied === true && typeof longId === "string", `${longId}; ${r.error ?? ""} ${r.message ?? ""}`.slice(0, 200));
        if (typeof longId === "string") {
          // Wait for the item to run and for aerender to have written a frame.
          let st = r;
          let jobId = null;
          let written = 0;
          for (let i = 0; i < 90; i++) {
            st = await call("ae_render_batch_status", { batch_id: longId });
            jobId = st.items?.[0]?.job_id ?? jobId;
            written = fs.existsSync(longOut) ? fs.readdirSync(longOut, { recursive: true }).filter((f) => /\.(png|tif)$/i.test(String(f))).length : 0;
            if (st.items?.[0]?.state === "running" && written >= 1) break;
            if (st.state && st.state !== "running") break;
            await sleep(2000);
          }
          const mid = st.items?.[0]?.state;
          const jobBefore = jobId ? await call("ae_aerender_status", { job_id: jobId }) : {};
          const pid = jobBefore.pid;
          r = await call("ae_render_batch_cancel", { batch_id: longId });
          check("ae_render_batch_cancel (a running batch: cancelled, its aerender stopped)", r.ok === true && r.state === "cancelled" && mid === "running", `was ${mid}, ${written} frame(s) written; now ${r.state}; ${why(r)}`);
          await sleep(3000);
          st = await call("ae_render_batch_status", { batch_id: longId });
          const jobAfter = jobId ? await call("ae_aerender_status", { job_id: jobId }) : {};
          let alive = null;
          if (typeof pid === "number") {
            try {
              process.kill(pid, 0);
              alive = true;
            } catch {
              alive = false;
            }
          }
          const after = fs.existsSync(longOut) ? fs.readdirSync(longOut, { recursive: true }).filter((f) => /\.(png|tif)$/i.test(String(f))).length : 0;
          check(
            "ae_render_batch_status (after the cancel: the batch and its item are cancelled, the aerender process is gone)",
            st.state === "cancelled" && st.items?.[0]?.state === "cancelled" && !/running/i.test(String(jobAfter.state)) && alive !== true,
            `${st.state}/${st.items?.[0]?.state}; job ${jobAfter.state}; pid ${pid} alive ${alive}`
          );
          // The tool keeps what was finished: the frames written so far stay, and the render did not run to its end.
          check("ae_render_batch_cancel (the frames written before the cancel are kept, the render was cut short)", after >= written && after < longScene.result.frames, `${written} before, ${after} after, of ${longScene.result.frames}`);
        }
      }
    }
  } else {
    skip("ae_render_batch_plan / ae_render_batch / _status / _resume / _cancel", "no PNG or Lossless output module template to render with, or no Smoke Key comp");
  }

  // ---------- wave 3: delivery chain (a recipe, then a run that renders through the batch above) ----------
  if (batchSpec && smokeKey) {
    const dex = { project_path: AEP };
    await call("ae_save", { expect });
    r = await call("ae_deliver_recipe", {
      action: "set",
      name: "smoke",
      comp_id: smokeKey.id,
      stages: [
        { kind: "preflight" },
        { kind: "house_style" },
        { kind: "save", args: { backup: false } },
        { kind: "render", args: { output_dir: path.join(ROOT, "deliver_out"), specs: [batchSpec] } },
        { kind: "verify" },
      ],
      checkpoint_mode: "each_write",
      expect: dex,
    });
    check("ae_deliver_recipe (set)", r.ok === true && r.recipe?.stages?.length === 5, `${(r.warnings ?? []).join("; ")}`);
    r = await call("ae_deliver_recipe", { action: "get", name: "smoke", expect: dex });
    check("ae_deliver_recipe (get)", r.ok === true && !r.__isError, brief(r).slice(0, 140));
    r = await call("ae_deliver_recipe", { action: "list", expect: dex });
    check("ae_deliver_recipe (list)", r.ok === true && (r.recipes ?? []).some((x) => x.name === "smoke"), `${(r.recipes ?? []).length} recipe(s)`);
    r = await call("ae_deliver_step", { action: "start", recipe: "smoke", dry_run: true, expect: dex });
    check("ae_deliver_step (dry run)", r.ok === true && r.dry_run === true && r.stages?.length === 5, `${r.stages?.length} stages`);
    let run = await call("ae_deliver_step", { action: "start", recipe: "smoke", expect: dex });
    const runId = run.run_id;
    for (let i = 0; i < 60 && run.state === "waiting"; i++) {
      await sleep(5000);
      run = await call("ae_deliver_step", { action: "next", run_id: runId, expect: dex });
    }
    check("ae_deliver_step (done, or stopped at a named stage)", run.state === "done" || (run.state === "blocked" && typeof run.stopped_at === "string"), `${run.state}${run.stopped_at ? " at " + run.stopped_at : ""}; ${run.stop_reason ?? run.message ?? ""}`.slice(0, 200));
    check("ae_deliver_step (outputs come from the batch)", (run.outputs ?? []).length >= 1 || run.state === "blocked", `${(run.outputs ?? []).length} output(s)`);
    r = await call("ae_deliver_status", { run_id: runId, expect: dex });
    check("ae_deliver_status", r.ok !== false && typeof r.report === "string" && r.report.startsWith("Delivery report"), String(r.report ?? r.message ?? "no report").slice(0, 60));
    r = await call("ae_deliver_status", { list: true, expect: dex });
    check("ae_deliver_status (list)", r.ok !== false && !r.__isError, brief(r).slice(0, 100));
    if (run.state !== "done") {
      r = await call("ae_deliver_step", { action: "cancel", run_id: runId, expect: dex });
      check("ae_deliver_step (cancel the open run)", r.ok !== false && !r.__isError, String(r.state));
    }
    r = await call("ae_deliver_recipe", { action: "delete", name: "smoke", expect: dex });
    check("ae_deliver_recipe (delete)", r.ok === true && r.deleted === "smoke", String(r.deleted));
    await call("ae_save", { expect });
  } else {
    skip("ae_deliver_recipe / ae_deliver_step / ae_deliver_status", "the render stage needs the batch above (an output module template to render with)");
  }

  // ---------- wave 3: collect files, report, relink (relink closes the project and reopens it) ----------
  {
    const dest = path.join(ROOT, "collect");
    r = await call("ae_collect_files", { dest, expect });
    check("ae_collect_files (dry run)", r.dry_run === true && typeof r.files === "number" && typeof r.bytes === "number", `${r.files} file(s), ${r.bytes_human}; not collected: ${JSON.stringify(r.problems_total ?? 0)} problem(s)`);
    // A call works for max_seconds and a zip runs on in the background: call again with the same arguments until both are done.
    let col = await call("ae_collect_files", { dest, dry_run: false, zip: true, report: "markdown", expect });
    for (let i = 0; i < 30 && (col.complete !== true || col.zip?.status === "running"); i++) {
      await sleep(2000);
      col = await call("ae_collect_files", { dest, dry_run: false, zip: true, report: "markdown", expect });
    }
    check("ae_collect_files (copy)", col.complete === true && col.errors_total === 0, `${col.files_done}/${col.files_total} file(s), ${col.copied_files} copied`);
    check("ae_collect_files (zip verified)", col.zip?.ok === true && col.zip?.verified === true, JSON.stringify(col.zip ?? null).slice(0, 120));
    r = await call("ae_collect_files", { dest, dry_run: false, report: "none", expect });
    check("ae_collect_files (resume copies nothing again)", r.complete === true && r.copied_files === 0, `${r.copied_files} copied`);
    r = await call("ae_collect_report", { dest, format: "json", write: false });
    check("ae_collect_report (json)", Array.isArray(r.report?.comps) && r.report.comps.length > 0 && Boolean(r.report?.ae), `${r.report?.comps?.length} comps`);
    {
      const fam = await call("ae_collect", { action: "report", dest, format: "json", write: false });
      check("ae_collect (family: action report = ae_collect_report)", !refused(fam) && Array.isArray(fam.report?.comps) && fam.report.comps.length > 0 && sameAnswer(fam, r, (x) => x.report?.comps?.length), `${fam.report?.comps?.length} comps vs ${r.report?.comps?.length}; ${why(fam)}`);
    }
    r = await call("ae_collect_report", { dest });
    check("ae_collect_report (markdown, written)", r.format === "markdown" && typeof r.markdown === "string" && r.markdown.length > 0, `written ${JSON.stringify(r.written)}`);
    r = await call("ae_collect_relink", { dest, confirm_close_project: true, expect });
    check("ae_collect_relink", okWrite(r) && r.original_reopened === true && r.copy_saved === true && r.errors_total === 0, `relinked ${r.relinked}, proxies ${r.proxies_relinked}; ${why(r)}`);
    // The original must be open again for what follows; if it is not, try to put it back.
    r = await call("ae_status");
    if (!new RegExp("Smoke\\.aep$", "i").test(String(r.project_path))) {
      // Discarding is only safe for the smoke's own scratch files: the collect copy under ROOT, or an unsaved project.
      const openPath = r.project_path == null ? "<unsaved>" : String(r.project_path);
      const norm = (x) => x.split("\\").join("/").toLowerCase();
      if (openPath !== "<unsaved>" && !norm(openPath).startsWith(norm(ROOT) + "/")) {
        throw new Error("After ae_collect_relink the open project is not the smoke's own (" + openPath + "); not discarding it.");
      }
      const back = await call("ae_project_session", { action: "open", path: AEP, expect: { project_path: openPath }, if_dirty: "discard", user_confirmed: true });
      check("ae_collect_relink (original reopened by hand)", back.applied === true, brief(back).slice(0, 120));
    }
  }

  // ---------- wave 2: memory purges that can drop the undo history ----------
  {
    if (ramPurgeAvailable === false) skip("ae_memory_purge (ram, confirmed)", "this AE has no ALL_MEMORY_CACHES purge target (needs AE 24.3+)");
    else {
    r = await call("ae_memory_purge", { target: "ram", confirm_undo_purge: true, expect });
    check("ae_memory_purge (ram, confirmed)", r.applied === true && r.purged === true && r.undo_history_cleared === null && r.undo_history_may_be_cleared === true, `${why(r)}; ${(r.warnings ?? []).length} warning(s)`);
    }
    r = await call("ae_memory_purge", { target: "undo", confirm_undo_purge: true, expect });
    check("ae_memory_purge (undo, confirmed)", r.applied === true && r.purged === true && r.undo_history_cleared === true, why(r));
    // Opt-in: the purge also wipes the machine's own disk cache (hours to rebuild), not only the scratch project's.
    if (process.env.CHROMA_SMOKE_PURGE_ALL !== "1") {
      skip("ae_memory_purge (all)", "opt-in: set CHROMA_SMOKE_PURGE_ALL=1 (it also wipes the machine's disk cache, which can take hours to rebuild)");
    } else {
      r = await call("ae_memory_purge", { target: "all", confirm_undo_purge: true, confirm_disk_cache_wipe: true, expect });
      check("ae_memory_purge (all, confirmed, opt-in)", r.applied === true && r.purged === true, `${why(r)}; ${(r.warnings ?? []).length} warning(s)`);
      r = await call("ae_memory_purge", { target: "all", confirm_undo_purge: true, expect });
      check("ae_memory_purge (all without confirm_disk_cache_wipe is refused)", refused(r), why(r).slice(0, 100));
    }
  }

  // ---------- wave 3: project session (open, new, close change the open project: this is the last block) ----------
  {
    r = await call("ae_project_session", { action: "autosave" });
    check("ae_project_session (autosave read)", !r.__isError && typeof r.auto_save?.prefs_available === "boolean" && r.policy?.enabled === false, `prefs available ${r.auto_save?.prefs_available}`);
    r = await call("ae_project_session", { action: "autosave", policy: { enabled: true, after_minutes: 5 }, user_confirmed: true, expect });
    check("ae_project_session (timed-save policy on)", r.policy?.enabled === true && r.policy?.max_backups === 10 && !r.__isError, JSON.stringify(r.policy ?? r).slice(0, 120));
    r = await call("ae_project_session", { action: "autosave", policy: { enabled: false } });
    check("ae_project_session (timed-save policy off)", r.policy?.enabled === false, JSON.stringify(r.policy ?? r).slice(0, 120));
    r = await call("ae_project_session", { action: "recover" });
    check("ae_project_session (recover list)", Array.isArray(r.files) && Array.isArray(r.searched), `${r.files?.length} file(s) in ${r.searched?.length} folder(s)`);
    // A dirty project must ask, never close.
    await call("ae_set_property", { comp_id: COMP, layer: dot, path: opacity, value: 85, expect });
    r = await call("ae_project_session", { action: "close", expect });
    check("ae_project_session (close on a dirty project asks)", r.needs_user === true && r.applied === false, `options ${JSON.stringify(r.options)}`);
    // Open the same project again, saving the change first (a backup goes to Chroma/MCP/backups).
    r = await call("ae_project_session", { action: "open", path: AEP, if_dirty: "save", expect });
    check("ae_project_session (open, if_dirty save)", okWrite(r) && r.opened === true && /Chroma[\\/]MCP[\\/]backups[\\/]/.test(String(r.backup_path)) && typeof r.missing_footage?.count === "number", `missing footage ${r.missing_footage?.count}; backup ${path.basename(String(r.backup_path))}; ${why(r)}`);
    // app.project.dirty is undocumented and can read null; AE then asks (needs_user) and the scratch project is discarded on purpose.
    r = await call("ae_project_session", { action: "new", expect });
    if (r.needs_user === true && r.dirty === null) {
      console.log("  note: AE did not report the dirty flag (known limit); discarding the scratch project");
      r = await call("ae_project_session", { action: "new", expect, if_dirty: "discard", user_confirmed: true });
    }
    check("ae_project_session (new)", okWrite(r) && r.created === true, why(r));

    // ae_save save_as and increment move the open project to a new file, so nothing after them may use Smoke.aep.
    // The untitled project ae_project_session new just made can only be named with save_as; increment then saves the next _vNNN beside it.
    const same = (a, b) => String(a).split("\\").join("/").toLowerCase() === String(b).split("\\").join("/").toLowerCase();
    let openAt = "<unsaved>";
    // A folder of its own per run: save_as refuses an existing file, and a re-run into the same --dir would find SmokeSaveAs.aep (and its _v002, _v003).
    const saveAsDir = path.join(ROOT, `saveas_${Date.now()}`);
    fs.mkdirSync(saveAsDir, { recursive: true });
    const savedAs = path.join(saveAsDir, "SmokeSaveAs.aep");
    r = await call("ae_save", { expect: { project_path: "<unsaved>" }, save_as: { path: savedAs } });
    check("ae_save (save_as: an untitled project gets its first file)", r.applied === true && r.receipt?.matches !== false && r.previous_project_path === "<unsaved>" && fs.existsSync(savedAs), `${path.basename(String(r.project_path))}; ${why(r)}`);
    if (r.applied === true) openAt = String(r.project_path);
    r = await call("ae_save", { expect: { project_path: openAt }, save_as: { path: savedAs } });
    check("ae_save (save_as onto an existing file is refused unless overwrite)", refused(r), why(r).slice(0, 120));
    r = await call("ae_save", { expect: { project_path: openAt }, increment: true });
    check("ae_save (increment: the next _vNNN beside it, the old file stays)", r.applied === true && /SmokeSaveAs_v002\.aep$/i.test(String(r.project_path)) && fs.existsSync(savedAs) && fs.existsSync(String(r.project_path)), `${path.basename(String(r.project_path))}; ${why(r)}`);
    if (r.applied === true) openAt = String(r.project_path);
    r = await call("ae_status");
    check("ae_status (the open project is the incremented file)", same(r.project_path, openAt), String(r.project_path));
    r = await call("ae_save", { expect: { project_path: openAt }, increment: true });
    check("ae_save (a second increment gives _v003)", r.applied === true && /SmokeSaveAs_v003\.aep$/i.test(String(r.project_path)), path.basename(String(r.project_path)));
    if (r.applied === true) openAt = String(r.project_path);

    r = await call("ae_project_session", { action: "close", expect: { project_path: openAt } });
    if (r.needs_user === true && r.dirty === null) {
      r = await call("ae_project_session", { action: "close", expect: { project_path: openAt }, if_dirty: "discard", user_confirmed: true });
    }
    check("ae_project_session (close leaves an empty untitled project)", okWrite(r) && r.closed === true, why(r));
  }

  // Everything the MCP wrote for Smoke.aep is in Chroma/MCP beside it: none of the old folders and files.
  {
    const stem = path.basename(AEP, path.extname(AEP));
    const old = ["_mcp_backups", "_mcp_checkpoints", "_assets", "ae-skills", "_collect", `${stem} chroma plates`, `${stem} chroma captions`, ...[".brief.json", ".deliver.json", ".jobs.json", ".versions.json"].map((s) => stem + s)];
    const left = old.filter((n) => fs.existsSync(path.join(ROOT, n)));
    const mcp = path.join(ROOT, "Chroma", "MCP");
    const inside = fs.existsSync(mcp) ? fs.readdirSync(mcp).sort() : [];
    check("project folder (the MCP's files in Chroma/MCP, none of its own beside the .aep)", left.length === 0 && ["backups", "chp"].every((n) => inside.includes(n)) && !inside.includes("checkpoints"), left.length ? `left beside the .aep: ${left.join(", ")}` : `Chroma/MCP: ${inside.join(", ")}`);
  }
}

let fatal = null;
try {
  await main();
} catch (err) {
  fatal = err instanceof Error ? err.message : String(err);
  console.error(`\nStopped: ${fatal}`);
}
await restoreAskFirst();
const passed = results.filter((x) => x.ok).length;
console.log(`\n${passed}/${results.length} passed${fatal ? " (stopped early)" : ""}${skipped.length ? `, ${skipped.length} skipped` : ""}. Project: ${AEP}`);
const outDir = path.join(__dirname, "out");
fs.mkdirSync(outDir, { recursive: true });
// One step's results never replace the whole run's: qa/live-evidence.mjs reads smoke.json.
const outName = ONLY === null ? "smoke.json" : "smoke-only.json";
// --only: a step that was skipped checked nothing, which is no pass either, so it exits 1 like a failure.
const onlyChecked = ONLY === null || results.length > 0;
if (ONLY !== null) console.log(`Only "${ONLY}" ran${onlyChecked ? "" : ", and checked nothing (skipped)"}: results in qa/out/${outName} (qa/out/smoke.json, the whole run's, is left as it was).`);
fs.writeFileSync(
  path.join(outDir, outName),
  JSON.stringify({ project: AEP, ...(ONLY !== null ? { only: ONLY } : {}), passed, total: results.length, fatal, skipped, results }, null, 2)
);
process.exitCode = fatal || passed !== results.length || !onlyChecked ? 1 : 0;
