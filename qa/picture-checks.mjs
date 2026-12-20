// qa/picture-checks.mjs: the pure helpers of the picture-check steps in qa/smoke-mcp.mjs.
// No After Effects, no files except encodePngRgba's return value: everything here is plain data in, plain data out,
// so server/test/qa-picture-checks.test.ts can run it. Plain Node 20, no dependencies besides node:zlib.
//
// The transform maths here is written on its own, from After Effects' documented layer transform (anchor, position,
// scale in percent, rotation in degrees, clockwise on screen), and NOT shared with the server's comp-space code: the smoke
// uses it to check that code against the values After Effects itself reports for the layer and its parents.

import { deflateSync } from "node:zlib";

/** The four verdicts a `picture` block may carry. */
export const PICTURE_VERDICTS = ["pass", "warn", "fail", "not_verified"];

/**
 * What is wrong with a `picture` block, as plain sentences; an empty list when it is well formed: a known verdict, a list of
 * checks that each have a name, a known verdict and a summary. Never throws.
 */
export function pictureProblems(picture) {
  if (!picture || typeof picture !== "object" || Array.isArray(picture)) return ["there is no picture block"];
  const out = [];
  if (!PICTURE_VERDICTS.includes(picture.verdict)) out.push(`verdict is ${JSON.stringify(picture.verdict)}`);
  if (!Array.isArray(picture.checks)) {
    out.push("checks is not a list");
    return out;
  }
  picture.checks.forEach((c, i) => {
    if (!c || typeof c !== "object") out.push(`checks[${i}] is not an object`);
    else {
      if (typeof c.check !== "string" || c.check === "") out.push(`checks[${i}] has no name`);
      if (!PICTURE_VERDICTS.includes(c.verdict)) out.push(`checks[${i}] (${c.check}) has verdict ${JSON.stringify(c.verdict)}`);
      if (typeof c.summary !== "string" || c.summary === "") out.push(`checks[${i}] (${c.check}) has no summary`);
    }
  });
  return out;
}

/** The picture check named `name` in a result's picture block, or undefined. */
export function pictureCheck(result, name) {
  const checks = result?.picture?.checks;
  return Array.isArray(checks) ? checks.find((c) => c?.check === name) : undefined;
}

/**
 * The layers that sit above the insert and can hide it: enabled, not a guide layer (a screen draft is one) and not a matte.
 * `layers` is the comp's layers from the top (index 1) down, each { id, name, index, enabled, guide }. An insert written
 * directly above its plate lies under every layer above the plate: a screen that is its own layer (a solid, an earlier
 * insert of the same screen) covers it, and the effect check, which switches the insert off and sees no change, is right.
 */
export function coveringLayers(layers, insertId) {
  if (!Array.isArray(layers)) return [];
  const at = layers.findIndex((l) => l?.id === insertId);
  if (at < 0) return [];
  return layers.slice(0, at).filter((l) => l?.enabled === true && l?.guide !== true).map((l) => String(l.name));
}

/** True when `picture` and `report_to_user` are both among the first `n` keys of the result (a cut-off view must still show them). */
export function pictureNearTop(result, n = 8) {
  if (!result || typeof result !== "object") return false;
  const keys = Object.keys(result).slice(0, n);
  return keys.includes("picture") && keys.includes("report_to_user");
}

/**
 * What is wrong with an ae_screen_replace answer to a track that ended in the middle of the shot (a refusal): empty when it is
 * code track_quality, outcome not_applied, applied false, gate.check ended_early with the covered and asked range and what is
 * missing, and next steps that name ae_track_join. Never throws.
 */
export function endedEarlyRefusalProblems(r) {
  if (!r || typeof r !== "object") return ["there is no result"];
  const out = [];
  if (r.ok !== false) out.push(`ok is ${JSON.stringify(r.ok)}`);
  if (r.code !== "track_quality") out.push(`code is ${JSON.stringify(r.code ?? r.error)}`);
  if (r.outcome !== "not_applied") out.push(`outcome is ${JSON.stringify(r.outcome)}`);
  const g = r.gate;
  if (!g || typeof g !== "object") return [...out, "there is no gate"];
  if (g.check !== "ended_early") out.push(`gate.check is ${JSON.stringify(g.check)}`);
  else {
    if (!(typeof g.missing_s === "number" && g.missing_s > 0)) out.push("gate.missing_s is not a positive number");
    if (!(typeof g.covered?.from === "number" && typeof g.covered?.to === "number")) out.push("gate.covered has no from and to");
    if (!(typeof g.asked?.from === "number" && typeof g.asked?.to === "number")) out.push("gate.asked has no from and to");
  }
  if (!Array.isArray(r.next_steps) || !r.next_steps.some((x) => /ae_track_join/.test(String(x)))) out.push("next_steps do not name ae_track_join");
  return out;
}

/**
 * What is wrong with an ae_screen_replace answer to a short track the user accepted: empty when it is written (applied), the
 * picture has a coverage check with the warn verdict, accepted echoes the user's words, and report_to_user says how much of the
 * shot the insert covers. Never throws.
 */
export function acceptedShortTrackProblems(r, words) {
  if (!r || typeof r !== "object") return ["there is no result"];
  const out = [];
  if (r.applied !== true) out.push(`not applied: ${r.code ?? r.error ?? "?"}`);
  const c = pictureCheck(r, "coverage");
  if (!c) out.push("the picture has no coverage check");
  else if (c.verdict !== "warn") out.push(`coverage verdict is ${JSON.stringify(c.verdict)}`);
  if (typeof r.accepted?.user_instruction !== "string" || !r.accepted.user_instruction.includes(words)) out.push(`accepted echo ${JSON.stringify(r.accepted)}`);
  if (typeof r.report_to_user !== "string" || !/insert covers/.test(r.report_to_user)) out.push("report_to_user does not say what the insert covers");
  return out;
}

/** The farthest any point of `got` is from the same-numbered point of `want` (px); Infinity when the lists differ in length or hold a bad point. */
export function maxPointDistance(got, want) {
  if (!Array.isArray(got) || !Array.isArray(want) || got.length !== want.length || got.length === 0) return Infinity;
  let worst = 0;
  for (let i = 0; i < want.length; i++) {
    const a = got[i];
    const b = want[i];
    if (!Array.isArray(a) || !Array.isArray(b) || !Number.isFinite(a[0]) || !Number.isFinite(a[1]) || !Number.isFinite(b[0]) || !Number.isFinite(b[1])) return Infinity;
    worst = Math.max(worst, Math.hypot(a[0] - b[0], a[1] - b[1]));
  }
  return worst;
}

/** The points moved by [dx, dy]. */
export function shiftPoints(points, dx, dy) {
  return points.map((p) => [p[0] + dx, p[1] + dy]);
}

/** A box [left, top, width, height] as its corners, upper left, upper right, lower right, lower left. */
export function boxCorners(box) {
  const [l, t, w, h] = box;
  return [
    [l, t],
    [l + w, t],
    [l + w, t + h],
    [l, t + h],
  ];
}

/** Four guesses that cannot make a quad: the upper right and lower right swapped, so the outline crosses itself. */
export function bowtieOf(corners) {
  return [corners[0], corners[2], corners[1], corners[3]];
}

// ---------- the 2D transform chain ----------

/** The first two numbers of a value as a point; null when it has none. */
function pointOf(v) {
  return Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1]) ? [v[0], v[1]] : null;
}

/**
 * The chain of transforms from rows as ExtendScript reads them (`anchor`, `position`, `scale` as arrays of two or three
 * numbers, `rotation` in degrees), the layer first and then each parent. Null when a row cannot be used.
 */
export function chainFromRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const chain = [];
  for (const r of rows) {
    const anchor = pointOf(r?.anchor);
    const position = pointOf(r?.position);
    const scale = pointOf(r?.scale);
    if (!anchor || !position || !scale || !Number.isFinite(r?.rotation)) return null;
    chain.push({ anchor, position, scale, rotation: r.rotation });
  }
  return chain;
}

/** A point in one layer's pixels to its parent's space (the comp's for the last one in the chain). */
function upOne(link, p) {
  const dx = (p[0] - link.anchor[0]) * (link.scale[0] / 100);
  const dy = (p[1] - link.anchor[1]) * (link.scale[1] / 100);
  const a = (link.rotation * Math.PI) / 180;
  return [link.position[0] + dx * Math.cos(a) - dy * Math.sin(a), link.position[1] + dx * Math.sin(a) + dy * Math.cos(a)];
}

/** A point in the layer's own pixels to comp pixels, through the layer and each parent in `chain`. */
export function layerPointToComp(chain, p) {
  let cur = p;
  for (const link of chain) cur = upOne(link, cur);
  return cur;
}

/**
 * Every point a path is made of, in comp pixels, in a fixed order: for each vertex the vertex, the end of its in handle and the
 * end of its out handle. `path` is in LAYER pixels ({ vertices, inTangents, outTangents }, tangents relative to the vertex, as
 * ae_path_read gives them); with `chain` null it is taken as comp pixels already.
 */
export function pathPoints(path, chain) {
  const n = path.vertices.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const v = path.vertices[i];
    const tin = path.inTangents?.[i] ?? [0, 0];
    const tout = path.outTangents?.[i] ?? [0, 0];
    const trio = [v, [v[0] + tin[0], v[1] + tin[1]], [v[0] + tout[0], v[1] + tout[1]]];
    for (const p of trio) out.push(chain ? layerPointToComp(chain, p) : [p[0], p[1]]);
  }
  return out;
}

/** The farthest the read-back path (layer pixels, mapped through `chain`) is from the input path (comp pixels), vertices and handle ends; Infinity when the counts differ. */
export function pathDeviation(readback, chain, input) {
  if (!readback?.vertices || !input?.vertices || readback.vertices.length !== input.vertices.length) return Infinity;
  return maxPointDistance(pathPoints(readback, chain), pathPoints(input, null));
}

/** The comp-pixel centre of a layer point: where the layer's own point `p` (default its anchor) sits in the comp. */
export function compPositionOf(chain, p) {
  return layerPointToComp(chain, p ?? chain[0].anchor);
}

/**
 * Every check of a picture block on one line: `name=verdict (summary)`, so a failed verdict can be read from the line
 * without the result. "no picture block" when there is none.
 */
export function pictureCheckLines(picture, summaryChars = 160) {
  if (!picture || !Array.isArray(picture.checks)) return "no picture block";
  return `${picture.verdict}: ${picture.checks.map((c) => `${c?.check}=${c?.verdict} (${String(c?.summary ?? "").slice(0, summaryChars)})`).join(" | ")}`;
}

// ---------- Ask first ----------

/** What the smoke says when it stands in for the user (the words of the user_instruction it sends to pass the Ask first gate). */
export const ASK_FIRST_STAND_IN = "qa smoke: the test stands in for the user and says these corners are the ones to use";

const codeOf = (r) => (r && typeof r === "object" ? String(r.code ?? r.error ?? "") : "");

/**
 * Calls a tool whose corners the TEST chose, so it runs the same with Ask first on and off. `state.askFirst` is true, false or
 * null (unknown). When Ask first is on (known, or learnt from the first `ask_first_draft` refusal, which is then said once
 * through `say`), the call carries accept_corners and a user_instruction that stands in for the user, and the answer is marked
 * `__stood_in`. A call that already has its own user_instruction (for another flag) keeps it and only gets accept_corners: an
 * instruction given for another flag does not pass the Ask first gate. Never writes to `state` except to learn the setting.
 */
export async function callChosenCorners(callFn, name, args, state, say = () => {}) {
  const own = typeof args.user_instruction === "string" && args.user_instruction.trim() !== "";
  const standIn = own ? { ...args, accept_corners: true } : { ...args, accept_corners: true, user_instruction: ASK_FIRST_STAND_IN };
  const mark = (r) => {
    if (r && typeof r === "object") r.__stood_in = true;
    return r;
  };
  if (state.askFirst === true) return mark(await callFn(name, standIn));
  const first = await callFn(name, args);
  if (codeOf(first) !== "ask_first_draft") return first;
  if (state.askFirst !== true) {
    state.askFirst = true;
    say("Ask first is on (learnt from the first ask_first_draft refusal)");
  }
  return mark(await callFn(name, standIn));
}

/** The words a step adds to its line when the test stood in for the user, or "". */
export function standInNote(r) {
  return r && r.__stood_in === true ? "[Ask first is on: the test stood in for the user with accept_corners] " : "";
}

/**
 * What is wrong with the refusal of corners the test knows are wrong (12 px off): empty when the tool refused them by its own corner
 * check (code `refused` or `corners_not_verified`, outcome not_applied, nothing written) and NOT at the Ask first gate.
 */
export function cornerRefusalProblems(r, layersBefore, layersAfter) {
  if (!r || typeof r !== "object") return ["there is no result"];
  const out = [];
  const code = codeOf(r);
  if (r.ok !== false) out.push(`ok is ${JSON.stringify(r.ok)}, not a refusal`);
  if (r.outcome !== "not_applied") out.push(`outcome is ${JSON.stringify(r.outcome)}`);
  if (code === "ask_first_draft") out.push("refused at the Ask first gate, not by the corner check");
  else if (code !== "refused" && code !== "corners_not_verified") out.push(`code is ${JSON.stringify(code)}, not a corner refusal`);
  if (layersBefore === null || layersBefore !== layersAfter) out.push(`layers ${layersBefore} -> ${layersAfter}`);
  return out;
}

/**
 * What is wrong with the refusal at the Ask first gate (setting on, corners the test chose, no user_instruction): empty when it is
 * code ask_first_draft, outcome not_applied, nothing written, and next_steps name ae_screen_draft.
 */
export function askFirstGateProblems(r, layersBefore, layersAfter) {
  if (!r || typeof r !== "object") return ["there is no result"];
  const out = [];
  if (r.ok !== false) out.push(`ok is ${JSON.stringify(r.ok)}, not a refusal`);
  if (codeOf(r) !== "ask_first_draft") out.push(`code is ${JSON.stringify(codeOf(r))}`);
  if (r.outcome !== "not_applied") out.push(`outcome is ${JSON.stringify(r.outcome)}`);
  const steps = Array.isArray(r.next_steps) ? r.next_steps.join(" ") : "";
  if (!/ae_screen_draft/.test(steps)) out.push(`next_steps do not name ae_screen_draft (${steps.slice(0, 80) || "none"})`);
  if (layersBefore === null || layersBefore !== layersAfter) out.push(`layers ${layersBefore} -> ${layersAfter}`);
  return out;
}

// ---------- the screen draft ----------

/**
 * What is wrong with the read-back of the draft outline's path (the script's answer: `count`, `vertices`, `rows` of the outline
 * layer's transform, `expressionEnabled`, `expressionError`) against the null it should follow: empty when the path has four
 * vertices and its first vertex, taken to comp pixels through the layer's transform, is within `tolPx` of `nullAt`.
 */
export function outlineVertexProblems(read, nullAt, tolPx = 1) {
  if (!read || typeof read !== "object" || read.returned === null) return ["the script returned nothing"];
  const out = [];
  const where = `expression ${read.expressionEnabled === true ? "on" : "off"}${read.expressionError ? `, error "${String(read.expressionError).slice(0, 80)}"` : ""}`;
  if (!Array.isArray(read.vertices) || read.vertices.length !== 4) {
    out.push(`the outline path has ${Array.isArray(read.vertices) ? read.vertices.length : "no"} vertices, not 4 (${where})`);
    return out;
  }
  const chain = chainFromRows(read.rows);
  if (!chain) {
    out.push("the outline layer's transform could not be read");
    return out;
  }
  const at = layerPointToComp(chain, read.vertices[0]);
  const d = Math.hypot(at[0] - nullAt[0], at[1] - nullAt[1]);
  if (!(d <= tolPx)) out.push(`the first vertex is at [${at.map((v) => Math.round(v * 100) / 100).join(", ")}] in the comp, ${Number.isFinite(d) ? d.toFixed(2) : "?"} px from the null at [${nullAt.join(", ")}] (${where})`);
  return out;
}

/** A closed path of `count` vertices round `center` at `radius`, with smooth tangents of length `handle` along the outline. */
export function polygonWithTangents(center, radius, count, handle) {
  const vertices = [];
  const inTangents = [];
  const outTangents = [];
  for (let i = 0; i < count; i++) {
    const a = (2 * Math.PI * i) / count;
    vertices.push([round2(center[0] + radius * Math.cos(a)), round2(center[1] + radius * Math.sin(a))]);
    // The direction of travel at this vertex, so the handles lie along the outline.
    const tx = -Math.sin(a);
    const ty = Math.cos(a);
    outTangents.push([round2(tx * handle), round2(ty * handle)]);
    inTangents.push([round2(-tx * handle), round2(-ty * handle)]);
  }
  return { vertices, inTangents, outTangents, closed: true };
}

const round2 = (v) => Math.round(v * 100) / 100 + 0; // + 0 turns -0 into 0

// ---------- a small PNG ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** An 8-bit RGBA PNG of `width` x `height` from `pixel(x, y)` returning [r, g, b, a] (0..255). */
export function encodePngRgba(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      for (let c = 0; c < 4; c++) raw[row + 1 + x * 4 + c] = Math.max(0, Math.min(255, Math.round(p[c])));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * A 256 x 256 still for the Photoshop fill step: a soft diagonal gradient with fine stripes, and a dark 40 px square with a light
 * centre in the middle (the "object" the fill removes). Returns the PNG bytes and the polygon that covers the object with a margin.
 */
export function fillStill() {
  const size = 256;
  const png = encodePngRgba(size, size, (x, y) => {
    const base = 90 + (x + y) / 4 + ((x * 7 + y * 13) % 11);
    const inSquare = x >= 108 && x < 148 && y >= 108 && y < 148;
    const inCentre = x >= 122 && x < 134 && y >= 122 && y < 134;
    if (inCentre) return [235, 235, 240, 255];
    if (inSquare) return [20, 20, 28, 255];
    return [base, base * 0.95, base * 0.9, 255];
  });
  return { png, size, polygon: [[100, 100], [156, 100], [156, 156], [100, 156]] };
}

/** The distance from a point to the closed outline through `quad` (comp px). */
function distanceToOutline(x, y, quad) {
  let best = Infinity;
  for (let i = 0; i < quad.length; i++) {
    const [ax, ay] = quad[i];
    const [bx, by] = quad[(i + 1) % quad.length];
    const dx = bx - ax;
    const dy = by - ay;
    const len = dx * dx + dy * dy;
    const t = len > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

/**
 * Two decoded images ({ width, height, channels, data }) compared pixel by pixel. `max` is the largest difference of any one
 * channel (levels of 255), `differing` how many pixels differ at all, `over` how many differ by more than `tolerance`, and,
 * when `quad` is given, `nearOutline` how many of those lie within `band` px of its outline. A different size or channel
 * count is not compared: `comparable` is false.
 */
export function pixelDifference(a, b, { tolerance = 1, quad = null, band = 6 } = {}) {
  if (!a || !b || a.width !== b.width || a.height !== b.height || a.channels !== b.channels) return { comparable: false, max: null, differing: null, over: null, nearOutline: null };
  let max = 0;
  let differing = 0;
  let over = 0;
  let nearOutline = 0;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const at = (y * a.width + x) * a.channels;
      let d = 0;
      for (let c = 0; c < a.channels; c++) d = Math.max(d, Math.abs(a.data[at + c] - b.data[at + c]));
      if (d > 0) differing++;
      if (d > max) max = d;
      if (d > tolerance) {
        over++;
        if (quad && distanceToOutline(x + 0.5, y + 0.5, quad) <= band) nearOutline++;
      }
    }
  }
  return { comparable: true, max, differing, over, nearOutline };
}
