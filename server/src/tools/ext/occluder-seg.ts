/**
 * server/src/tools/ext/occluder-seg.ts
 *
 * ae_occluder_matte's `seg_layer`: a segmentation matte of what passes in front (a '<name> SEG <obj>' layer from
 * ae_segment: an image sequence of 8-bit RGBA PNGs at comp size, RGB white, the matte in alpha, one file per comp
 * frame from <base>_00000.png on) read straight from its files, with no render. Here: which comp frame shows which
 * file, the frame's alpha (the union of up to 4 layers), that alpha carried into the reference box for the clean
 * look and cut to a frame's box for the matte, and the self-check of the segmentation against the colour difference.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { dilateMask, erodeMask, labelComponents } from "./occluder-math.js";
import { PlanarError } from "./planar.js";
import { applyH, type Mat3 } from "./planar-math.js";

/** What occluderSegRead (occluder.jsx) tells of one layer. */
export interface SegLayerRead {
  id: number;
  index: number;
  name: string;
  enabled: boolean;
  start_time: number;
  in_point: number;
  out_point: number;
  stretch: number;
  time_remap: boolean;
  three_d: boolean;
  parented: boolean;
  /** Anchor point on the position, scale 100%, no rotation, none of them keyed; null when it could not be read. */
  transform_default: boolean | null;
  source: {
    id: number;
    name: string;
    kind: string;
    file: string | null;
    is_still: boolean;
    width: number;
    height: number;
    frame_rate: number | null;
    frames: number | null;
  } | null;
}

export interface SegRead {
  layers: SegLayerRead[];
}

/** A resolved seg layer: its files by frame index (0 = the sequence's first frame), and how comp time maps onto them. */
export interface SegSource {
  id: number;
  name: string;
  startTime: number;
  inPoint: number;
  outPoint: number;
  /** The sequence's frame rate (as interpreted in AE) and length. */
  fps: number;
  frames: number;
  /** Frame index to file. An index with no file (a gap in the numbering) is an empty matte. */
  files: Map<number, string>;
  folder: string;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A sequence's files from its first file: the files in its folder with the same name round a number, by number.
 * Frame index i is the file numbered (the first file's number + i), as AE numbers a sequence imported in numbered
 * order: a number missing from the folder is a frame with no file.
 */
export function sequenceFiles(first: string, list: (dir: string) => string[] = (d) => fs.readdirSync(d)): Map<number, string> {
  const dir = path.dirname(first);
  const base = path.basename(first);
  const m = /^(.*?)(\d+)(\.[^.]+)$/.exec(base);
  const out = new Map<number, string>();
  if (!m) {
    out.set(0, first);
    return out;
  }
  const [, head, digits, ext] = m;
  const start = Number(digits);
  const re = new RegExp(`^${esc(head)}(\\d+)${esc(ext)}$`, "i");
  for (const name of list(dir)) {
    const hit = re.exec(name);
    if (!hit) continue;
    const i = Number(hit[1]) - start;
    if (i >= 0 && !out.has(i)) out.set(i, path.join(dir, name));
  }
  if (!out.has(0)) out.set(0, first);
  return out;
}

/**
 * The seg layers as the tool can read them, or a refusal (PlanarError) naming what is wrong: each must be an image
 * sequence of PNGs with alpha at comp size, read one file per comp frame by its start time, so it may not be
 * stretched, time-remapped, moved, scaled, parented or 3D (ae_segment adds it with none of that).
 */
export function resolveSeg(read: SegRead, comp: { width: number; height: number; fps: number }, list?: (dir: string) => string[]): SegSource[] {
  const out: SegSource[] = [];
  for (const l of read.layers) {
    const src = l.source;
    const what = `seg_layer '${l.name}'`;
    if (!src || !src.file) throw new PlanarError("bad_args", `${what} is not an image sequence on disk (its source is ${src ? `a ${src.kind}` : "missing"}). seg_layer takes a '<name> SEG <obj>' layer from ae_segment, or another PNG sequence with the matte in alpha.`);
    if (src.is_still) throw new PlanarError("bad_args", `${what} is a single image, not a sequence: it needs one matte per frame.`);
    if (!/\.png$/i.test(src.file)) throw new PlanarError("bad_args", `${what} is not a PNG sequence (${path.basename(src.file)}): the matte is read from the PNGs' alpha.`);
    if (src.width !== comp.width || src.height !== comp.height) throw new PlanarError("bad_args", `${what} is ${src.width}x${src.height} and the comp ${comp.width}x${comp.height}: its matte is read pixel for pixel in comp pixels.`);
    if (Math.abs(l.stretch - 100) > 1e-6 || l.time_remap) throw new PlanarError("bad_args", `${what} is ${l.time_remap ? "time-remapped" : "time-stretched"}: its files are read one per comp frame from its start time. Take that off (ae_segment adds it without).`);
    if (l.three_d || l.parented || l.transform_default === false) throw new PlanarError("bad_args", `${what} is ${l.three_d ? "a 3D layer" : l.parented ? "parented" : "moved, scaled or rotated"}: its files are read in comp pixels as they are, so its transform must stay as added (ae_segment adds it so).`);
    const files = sequenceFiles(src.file, list);
    if (!fs.existsSync(files.get(0)!)) throw new PlanarError("not_found", `${what}: its first file is not on disk (${src.file}).`);
    const head = readPng(files.get(0)!);
    if (head.width !== comp.width || head.height !== comp.height) throw new PlanarError("bad_args", `${what}: its files are ${head.width}x${head.height}, the comp ${comp.width}x${comp.height}.`);
    if (!head.alpha) throw new PlanarError("bad_args", `${what}: its PNGs have no alpha channel, and the matte is read from alpha (ae_segment writes RGBA: white with the matte in alpha).`);
    const fps = src.frame_rate && src.frame_rate > 0 ? src.frame_rate : comp.fps;
    let frames = src.frames && src.frames > 0 ? src.frames : 0;
    if (!frames) for (const i of files.keys()) frames = Math.max(frames, i + 1);
    out.push({ id: l.id, name: l.name, startTime: l.start_time, inPoint: l.in_point, outPoint: l.out_point, fps, frames, files, folder: path.dirname(src.file) });
  }
  return out;
}

/** The sequence's frame index at comp time t (the frame AE shows then), or null where the layer shows nothing. */
export function segIndexAt(src: Pick<SegSource, "startTime" | "inPoint" | "outPoint" | "fps" | "frames">, t: number): number | null {
  const tol = 1e-3 / src.fps;
  if (t < src.inPoint - tol || t >= src.outPoint - tol) return null;
  const i = Math.floor((t - src.startTime) * src.fps + 1e-3);
  return i >= 0 && i < src.frames ? i : null;
}

function readPng(file: string): { width: number; height: number; alpha: boolean; data: Buffer } {
  const p = PNG.sync.read(fs.readFileSync(file)) as unknown as { width: number; height: number; alpha?: boolean; data: Buffer };
  return { width: p.width, height: p.height, alpha: p.alpha === true, data: p.data };
}

/** The alpha plane (0-255) of a PNG at w x h; an error when it has another size. */
export function readSegAlpha(file: string, w: number, h: number): Uint8Array {
  const p = readPng(file);
  if (p.width !== w || p.height !== h) throw new Error(`The seg frame ${file} is ${p.width}x${p.height}, not ${w}x${h}.`);
  const a = new Uint8Array(w * h);
  for (let i = 0; i < a.length; i++) a[i] = p.data[i * 4 + 3];
  return a;
}

/** The seg layers' matte over time: per comp frame, the union (the larger alpha) of every layer's file for it. */
export class SegReader {
  constructor(readonly sources: SegSource[], readonly width: number, readonly height: number) {}

  /** The union alpha at comp time t (0-255, comp size), and whether any layer had a file for it. Null alpha: nothing in front. */
  alphaAt(t: number): { alpha: Uint8Array | null; found: boolean } {
    let alpha: Uint8Array | null = null;
    let found = false;
    for (const s of this.sources) {
      const i = segIndexAt(s, t);
      const file = i === null ? undefined : s.files.get(i);
      if (!file || !fs.existsSync(file)) continue;
      found = true;
      const a = readSegAlpha(file, this.width, this.height);
      if (!alpha) alpha = a;
      else for (let k = 0; k < a.length; k++) if (a[k] > alpha[k]) alpha[k] = a[k];
    }
    return { alpha, found };
  }
}

/** The seg matte in a box at (x0, y0): 1 where its alpha is 0.5 or more (comp px; the box clipped to the comp). */
export function segInBox(alpha: Uint8Array | null, cw: number, box: { x0: number; y0: number; w: number; h: number }): Uint8Array {
  const out = new Uint8Array(box.w * box.h);
  if (!alpha) return out;
  const ch = alpha.length / cw;
  for (let y = 0; y < box.h; y++) {
    const Y = box.y0 + y;
    if (Y < 0 || Y >= ch) continue;
    for (let x = 0; x < box.w; x++) {
      const X = box.x0 + x;
      if (X >= 0 && X < cw && alpha[Y * cw + X] >= 128) out[y * box.w + x] = 1;
    }
  }
  return out;
}

/**
 * The seg matte carried into the reference box, as warpFrameToRef carries a frame: each box pixel (its comp px
 * centre p) takes the alpha at H(p), bilinear; 1 where that is 0.5 or more.
 */
export function segToRef(alpha: Uint8Array | null, cw: number, ch: number, H: Mat3, box: { x0: number; y0: number; w: number; h: number }): Uint8Array {
  const out = new Uint8Array(box.w * box.h);
  if (!alpha) return out;
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const q = applyH(H, [box.x0 + x + 0.5, box.y0 + y + 0.5]);
      if (!q) continue;
      const u = q[0] - 0.5;
      const v = q[1] - 0.5;
      if (!(u >= 0 && v >= 0 && u <= cw - 1 && v <= ch - 1)) continue;
      const x0 = Math.min(cw - 2, Math.floor(u));
      const y0 = Math.min(ch - 2, Math.floor(v));
      const fx = u - x0;
      const fy = v - y0;
      const i = y0 * cw + x0;
      const a = (alpha[i] * (1 - fx) + alpha[i + 1] * fx) * (1 - fy) + (alpha[i + cw] * (1 - fx) + alpha[i + cw + 1] * fx) * fy;
      if (a >= 127.5) out[y * box.w + x] = 1;
    }
  }
  return out;
}

/** The score under which a pixel matches the clean look (occluderMatte's low threshold), and the score that seeds a part (its high one). */
const CHECK_LOW = 0.7;
const CHECK_HIGH = 1.6;
/** The smallest part (px at 1080 lines, x k²) that counts as a leak or a miss, and how far either keeps from seg's outline. */
const CHECK_LEAK_PX = 400;
const CHECK_MISS_PX = 600;
const CHECK_INSET_PX = 3;
const CHECK_CLEAR_PX = 4;
/** The share of a missed part that must differ clearly (over CHECK_HIGH): a hand's shadow on a screen, beside it, only darkens it a little. */
const CHECK_MISS_STRONG = 0.5;

export interface SegCheck {
  /** Seg's own pixels (2+ px inside its outline, on the surface) that match the clean look, in parts of CHECK_LEAK_PX or more. */
  leakPx: number;
  /** The colour difference's parts, away from seg, of CHECK_MISS_PX or more, that differ clearly. */
  missedPx: number;
}

/**
 * Where seg and the colour difference disagree strongly in a frame: seg says something stands in front where the
 * pixels match the clean look (a leak onto the surface, or an occluder of the surface's own colour: a dark sleeve
 * over a dark panel), or the difference finds a large part seg lacks (missed: another object, a hand seg lost).
 * `det`: today's detection (occluderMatte) in the frame box; `score` its score; `inner` the surface's inside; `edge`
 * the band along the surface's outline, left out of the misses (the detection is carried along it on purpose). A
 * missed part must differ clearly over half its pixels: on HCW's Laptop plate the hand's shadow beside it, a weak
 * difference the detection takes in with the hand, flagged 140 of 150 frames.
 */
export function segCheck(seg: Uint8Array, det: Uint8Array, score: Float32Array, inner: Uint8Array, w: number, h: number, k: number, edge: Uint8Array | null = null): SegCheck {
  const n = w * h;
  const inset = erodeMask(seg, w, h, Math.max(1, Math.round(CHECK_INSET_PX * k)));
  const leak = new Uint8Array(n);
  for (let i = 0; i < n; i++) leak[i] = inset[i] && inner[i] && score[i] < CHECK_LOW ? 1 : 0;
  const near = dilateMask(seg, w, h, Math.max(1, Math.round(CHECK_CLEAR_PX * k)));
  const miss = new Uint8Array(n);
  for (let i = 0; i < n; i++) miss[i] = det[i] && !near[i] && inner[i] && !(edge && edge[i]) ? 1 : 0;
  const sum = (m: Uint8Array, min: number, strongShare: number) => {
    const lc = labelComponents(m, w, h);
    const strong = new Float64Array(lc.areas.length);
    if (strongShare > 0) for (let i = 0; i < n; i++) if (lc.labels[i] && score[i] >= CHECK_HIGH) strong[lc.labels[i]]++;
    let s = 0;
    for (let l = 1; l < lc.areas.length; l++) if (lc.areas[l] >= min && strong[l] >= strongShare * lc.areas[l]) s += lc.areas[l];
    return s;
  };
  const k2 = k * k;
  return { leakPx: sum(leak, CHECK_LEAK_PX * k2, 0), missedPx: sum(miss, CHECK_MISS_PX * k2, CHECK_MISS_STRONG) };
}
