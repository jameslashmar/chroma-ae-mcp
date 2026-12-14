/**
 * server/src/tools/ext/comp-space.ts
 *
 * Comp pixels versus layer pixels for masks and mask paths (ae_mask, ae_path_write).
 *
 * The model reads coordinates off a picture of the COMP (a half-size snapshot); a mask lives in LAYER
 * pixels. On a scaled, moved, rotated or parented layer the two differ. With `space: "comp"` the host
 * converts inside After Effects (panel/host/ext/compspace.jsx); this file is the Node side:
 *
 *  - a pure twin of the 2D conversion (anchor, position, scale, rotation, any number of parents), used
 *    to map the mask that was READ BACK from the layer to comp pixels without touching the project;
 *  - the judgement of that outline (placement against the input, area, inside the frame, animated
 *    transform) as a PictureBlock;
 *  - the proof image: the comp rendered at `time` with the read-back outline drawn on it.
 *
 * Read-back route: for 2D layers the transform chain is read (a read-only call, nothing is added to
 * the comp) and the outline is mapped here with the twin, so it is a calculation independent of the
 * one After Effects made with expressions. A 3D layer needs a camera projection that is not
 * re-implemented here; its read-back is mapped with the homography the write itself verified.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { buildJsxCall } from "../../jsx.js";
import { overallVerdict, type PictureBlock, type PictureCheck } from "../../picture-verdict.js";
import { proofImagePart, type ImagePart } from "../../proof-image.js";
import { defaultFramesDir } from "../render.js";
import type { LayerSelector, ToolContext } from "../common.js";
import { captureCompFrame, decodePngFile } from "./frames.js";
import { LABEL_MASK_LEGEND, LABEL_MASK_LEGEND_INPUT } from "./proof-labels.js";
import { drawCross, drawLabel, drawLine, drawPolygon, writeScaledCopy, encodePng } from "./png-utils.js";
import { queued } from "./track.js";

export type Pt = [number, number];

/** Over this, the outline read back from the layer is not where the input asked for it. */
export const MAX_DEV_PX = 1.5;
/** Under this area (px squared, in comp pixels) a closed mask is a speck, not a mask. */
export const MIN_AREA_PX2 = 4;
/** Comp-space probe tolerances the host uses (documented here so the tests can name them). */
export const ROUND_TRIP_TOLERANCE_PX = 0.5;
/** The proof frame is the existing snapshot path: half size. */
export const PROOF_SNAPSHOT_SCALE = 0.5;
/** A proof image is also offered in this long edge when the half-size one is too big to attach. */
const ATTACH_FALLBACK_EDGE = 640;
/** Masks drawn on one proof. */
const MAX_PROOF_MASKS = 6;
/** Steps per bezier segment when an outline is flattened for the area and the drawing. */
const CURVE_STEPS = 16;

// ---------- the 2D transform chain (twin of the conversion) ----------

/** One layer's transform (percent for scale, degrees for rotation); position and anchor are the first two values. */
export interface ChainLink {
  anchor: Pt;
  position: Pt;
  scale: Pt;
  rotation: number;
}

/** A point in a layer's own pixels to the space of its parent (or the comp when it has none). */
export function layerToParent(link: ChainLink, p: Pt): Pt {
  const dx = (p[0] - link.anchor[0]) * (link.scale[0] / 100);
  const dy = (p[1] - link.anchor[1]) * (link.scale[1] / 100);
  const a = (link.rotation * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [link.position[0] + dx * c - dy * s, link.position[1] + dx * s + dy * c];
}

/** The way back: a point in the parent's space to this layer's own pixels. Null when a scale is zero. */
export function parentToLayer(link: ChainLink, q: Pt): Pt | null {
  const sx = link.scale[0] / 100;
  const sy = link.scale[1] / 100;
  if (!(Math.abs(sx) > 1e-12) || !(Math.abs(sy) > 1e-12)) return null;
  const a = (link.rotation * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const ux = q[0] - link.position[0];
  const uy = q[1] - link.position[1];
  const rx = ux * c + uy * s;
  const ry = -ux * s + uy * c;
  return [link.anchor[0] + rx / sx, link.anchor[1] + ry / sy];
}

/** Layer pixels to comp pixels through the layer and its parents (`chain[0]` is the layer, then its parent, and so on). */
export function layerToComp(chain: ChainLink[], p: Pt): Pt {
  let cur = p;
  for (const link of chain) cur = layerToParent(link, cur);
  return cur;
}

/** Comp pixels to layer pixels. Null when a scale in the chain is zero. */
export function compToLayer(chain: ChainLink[], p: Pt): Pt | null {
  let cur: Pt | null = p;
  for (let i = chain.length - 1; i >= 0 && cur; i--) cur = parentToLayer(chain[i], cur);
  return cur;
}

/** Applies the 8-number homography `h` (as the host fitted it: comp to layer). Null on the horizon. */
export function applyHomography(h: number[], p: Pt): Pt | null {
  const w = h[6] * p[0] + h[7] * p[1] + 1;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return null;
  return [(h[0] * p[0] + h[1] * p[1] + h[2]) / w, (h[3] * p[0] + h[4] * p[1] + h[5]) / w];
}

/** The inverse of the homography `h` (layer to comp), as 8 numbers, or null when it is singular. */
export function invertHomography(h: number[]): number[] | null {
  const [a, b, c, d, e, f, g, i] = h;
  // The 3x3 matrix [[a b c] [d e f] [g i 1]] and its adjugate.
  const A = e - f * i;
  const B = c * i - b;
  const C = b * f - c * e;
  const D = f * g - d;
  const E = a - c * g;
  const F = c * d - a * f;
  const G = d * i - e * g;
  const H = b * g - a * i;
  const I = a * e - b * d;
  const det = a * A + b * D + c * G;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-18) return null;
  // inverse = adj / det; normalise so the bottom-right entry is 1.
  const adj = [A, B, C, D, E, F, G, H, I];
  const last = adj[8];
  if (Math.abs(last) < 1e-18) return null;
  return [adj[0] / last, adj[1] / last, adj[2] / last, adj[3] / last, adj[4] / last, adj[5] / last, adj[6] / last, adj[7] / last];
}

// ---------- paths ----------

/** A path in Shape form: vertices, tangents relative to their vertex, closed. */
export interface PathPoints {
  vertices: Pt[];
  inTangents: Pt[];
  outTangents: Pt[];
  closed: boolean;
}

const KAPPA = 0.5522847498;

/** The 4-vertex path of a rectangle or ellipse box [left, top, width, height] (the same points the host writes). */
export function boxPath(kind: "rect" | "ellipse", box: number[]): PathPoints {
  const [l, t, w, h] = box;
  if (kind === "rect") {
    return {
      vertices: [[l, t], [l + w, t], [l + w, t + h], [l, t + h]],
      inTangents: [[0, 0], [0, 0], [0, 0], [0, 0]],
      outTangents: [[0, 0], [0, 0], [0, 0], [0, 0]],
      closed: true,
    };
  }
  const cx = l + w / 2;
  const cy = t + h / 2;
  const ox = (w / 2) * KAPPA;
  const oy = (h / 2) * KAPPA;
  return {
    vertices: [[cx, t], [l + w, cy], [cx, t + h], [l, cy]],
    inTangents: [[-ox, 0], [0, -oy], [ox, 0], [0, oy]],
    outTangents: [[ox, 0], [0, oy], [-ox, 0], [0, -oy]],
    closed: true,
  };
}

const zero = (n: number): Pt[] => Array.from({ length: n }, () => [0, 0] as Pt);

/** The comp-space path a mask spec of ae_mask / ae_path_write asks for (rect and ellipse become their 4-vertex paths). */
export function specToPath(spec: { shape?: string; box?: number[]; vertices?: number[][]; in_tangents?: number[][]; out_tangents?: number[][]; closed?: boolean }): PathPoints | null {
  if ((spec.shape === "rect" || spec.shape === "ellipse") && spec.box) return boxPath(spec.shape, spec.box);
  if (spec.shape === "path" && spec.vertices) {
    const n = spec.vertices.length;
    return {
      vertices: spec.vertices.map((v) => [v[0], v[1]] as Pt),
      inTangents: spec.in_tangents ? spec.in_tangents.map((v) => [v[0], v[1]] as Pt) : zero(n),
      outTangents: spec.out_tangents ? spec.out_tangents.map((v) => [v[0], v[1]] as Pt) : zero(n),
      closed: spec.closed !== false,
    };
  }
  return null;
}

/** Maps every vertex and handle end of a path with `fn`; tangents stay offsets (mapped end minus mapped vertex). Null when a point cannot be mapped. */
export function mapPath(p: PathPoints, fn: (pt: Pt) => Pt | null): PathPoints | null {
  const vertices: Pt[] = [];
  const inTangents: Pt[] = [];
  const outTangents: Pt[] = [];
  for (let i = 0; i < p.vertices.length; i++) {
    const v = p.vertices[i];
    const mv = fn(v);
    if (!mv) return null;
    vertices.push(mv);
    const pair = (t: Pt): Pt | null => {
      if (t[0] === 0 && t[1] === 0) return [0, 0];
      const end = fn([v[0] + t[0], v[1] + t[1]]);
      return end ? [end[0] - mv[0], end[1] - mv[1]] : null;
    };
    const ti = pair(p.inTangents[i] ?? [0, 0]);
    const to = pair(p.outTangents[i] ?? [0, 0]);
    if (!ti || !to) return null;
    inTangents.push(ti);
    outTangents.push(to);
  }
  return { vertices, inTangents, outTangents, closed: p.closed };
}

/** The farthest any vertex or handle end of `readback` is from the same one of `input` (px). Infinity when the vertex counts differ. */
export function maxDeviation(readback: PathPoints, input: PathPoints): number {
  if (readback.vertices.length !== input.vertices.length) return Infinity;
  let worst = 0;
  const d = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  for (let i = 0; i < input.vertices.length; i++) {
    const rv = readback.vertices[i];
    const iv = input.vertices[i];
    worst = Math.max(worst, d(rv, iv));
    const ends: Array<[Pt, Pt]> = [
      [readback.inTangents[i] ?? [0, 0], input.inTangents[i] ?? [0, 0]],
      [readback.outTangents[i] ?? [0, 0], input.outTangents[i] ?? [0, 0]],
    ];
    for (const [rt, it] of ends) {
      if (rt[0] === 0 && rt[1] === 0 && it[0] === 0 && it[1] === 0) continue;
      worst = Math.max(worst, d([rv[0] + rt[0], rv[1] + rt[1]], [iv[0] + it[0], iv[1] + it[1]]));
    }
  }
  return worst;
}

/** The outline as a polyline: straight segments as they are, bezier segments cut into CURVE_STEPS pieces. Closed paths include the closing segment. */
export function flattenPath(p: PathPoints, steps = CURVE_STEPS): Pt[] {
  const n = p.vertices.length;
  const out: Pt[] = [];
  const segments = p.closed ? n : n - 1;
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % n;
    const p0 = p.vertices[i];
    const p3 = p.vertices[j];
    const o = p.outTangents[i] ?? [0, 0];
    const t = p.inTangents[j] ?? [0, 0];
    const p1: Pt = [p0[0] + o[0], p0[1] + o[1]];
    const p2: Pt = [p3[0] + t[0], p3[1] + t[1]];
    const straight = o[0] === 0 && o[1] === 0 && t[0] === 0 && t[1] === 0;
    out.push(p0);
    if (straight) continue;
    for (let k = 1; k < steps; k++) {
      const u = k / steps;
      const v = 1 - u;
      out.push([
        v * v * v * p0[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * p3[0],
        v * v * v * p0[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * p3[1],
      ]);
    }
  }
  if (!p.closed && n > 0) out.push(p.vertices[n - 1]);
  return out;
}

/** The area of a polygon (shoelace), always positive. */
export function polygonArea(pts: Pt[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) / 2;
}

function pointInPolygon(pt: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** True when no part of the outline is in the frame [0, width] x [0, height] and the mask does not cover the frame either. */
export function outlineOutsideFrame(flat: Pt[], closed: boolean, width: number, height: number): boolean {
  if (flat.length === 0) return true;
  if (flat.some((p) => p[0] >= 0 && p[0] <= width && p[1] >= 0 && p[1] <= height)) return false;
  // The outline may pass around the frame (a mask bigger than the picture): the frame's centre inside it counts as in.
  if (closed && flat.length >= 3 && pointInPolygon([width / 2, height / 2], flat)) return false;
  // A segment may cross the frame with both its ends outside it.
  for (let i = 0; i < flat.length - 1; i++) {
    if (segmentCrossesRect(flat[i], flat[i + 1], width, height)) return false;
  }
  if (closed && segmentCrossesRect(flat[flat.length - 1], flat[0], width, height)) return false;
  return true;
}

function segmentCrossesRect(a: Pt, b: Pt, w: number, h: number): boolean {
  const steps = 64;
  for (let k = 0; k <= steps; k++) {
    const u = k / steps;
    const x = a[0] + (b[0] - a[0]) * u;
    const y = a[1] + (b[1] - a[1]) * u;
    if (x >= 0 && x <= w && y >= 0 && y <= h) return true;
  }
  return false;
}

// ---------- judging the read-back ----------

/** What the host's compSpaceChain read returns. */
export interface ChainRead {
  time: number;
  chain: ChainLink[];
  is_3d: boolean;
  camera: boolean;
  transform_animated: boolean;
  pure_2d: boolean;
  comp?: { width: number; height: number; duration?: number; frame_rate?: number };
}

/** One mask to prove: where it ended up (read back, layer pixels) and, in comp space, what was asked for. */
export interface ProofMask {
  label: string;
  /** The mask path as read back from the layer (layer pixels). Null when it could not be read. */
  readback: PathPoints | null;
  /** The path that was asked for in comp pixels (space "comp"). */
  input?: PathPoints;
}

export interface JudgeInput {
  space: "layer" | "comp";
  time: number;
  frame: { width: number; height: number };
  chain: ChainRead | null;
  /** The comp-to-layer homography the write verified (3D layers), 8 numbers. */
  h?: number[];
  masks: ProofMask[];
  /** transform_animated as the write reported it (the chain read also has it). */
  transformAnimated?: boolean;
}

export interface JudgedMask {
  label: string;
  /** The read-back outline in comp pixels (null when it cannot be mapped). */
  comp: PathPoints | null;
  input?: PathPoints;
  dev_px: number | null;
  /** Max distance between the twin's and After Effects' own mapping of the read-back (when both exist). */
  models_differ_px: number | null;
  /** Deviation using only the mapping the write verified, for telling a wrong chain model from a wrong placement. */
  dev_ae_px: number | null;
  area_px2: number | null;
  outside: boolean;
}

export interface Judgement {
  masks: JudgedMask[];
  checks: PictureCheck[];
  max_dev_px: number | null;
  transform_animated: boolean;
  mapping: "chain" | "homography" | "none";
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

/** The pure judgement of a proof: no files, no After Effects. */
export function judgeMaskProof(input: JudgeInput): Judgement {
  const comp = input.space === "comp";
  const { chain, h } = input;
  const twin = chain && chain.pure_2d && chain.chain.length > 0 ? (p: Pt) => compFromChain(chain.chain, p) : null;
  const inv = h ? invertHomography(h) : null;
  const ae = inv ? (p: Pt) => applyHomography(inv, p) : null;
  const primary = twin ?? ae;
  const mapping: Judgement["mapping"] = twin ? "chain" : ae ? "homography" : "none";
  const judged: JudgedMask[] = [];
  for (const m of input.masks) {
    const rb = m.readback && primary ? mapPath(m.readback, primary) : null;
    const rbAe = m.readback && ae ? mapPath(m.readback, ae) : null;
    const dev = rb && m.input ? maxDeviation(rb, m.input) : null;
    const devAe = rbAe && m.input ? maxDeviation(rbAe, m.input) : null;
    const differ = twin && rb && rbAe ? maxDeviation(rb, rbAe) : null;
    const flat = rb ? flattenPath(rb) : [];
    const area = rb && rb.closed ? polygonArea(flat) : rb ? 0 : null;
    judged.push({
      label: m.label,
      comp: rb,
      input: m.input,
      dev_px: dev,
      dev_ae_px: devAe,
      models_differ_px: differ,
      area_px2: area,
      outside: rb ? outlineOutsideFrame(flat, rb.closed, input.frame.width, input.frame.height) : false,
    });
  }
  const checks: PictureCheck[] = [];
  const bad = comp ? ("fail" as const) : ("warn" as const);
  const mapped = judged.filter((j) => j.comp);
  const animated = (input.transformAnimated ?? false) || (chain?.transform_animated ?? false);

  // Placement: only when there is a comp-space input to compare with.
  const devs = judged.filter((j) => j.dev_px !== null);
  let maxDev: number | null = null;
  if (comp) {
    if (devs.length === 0) {
      checks.push({ check: "placement", verdict: "not_verified", summary: "The mask could not be read back and mapped to comp pixels, so its placement was not compared with the input." });
    } else {
      const worst = devs.reduce((a, b) => ((b.dev_px as number) > (a.dev_px as number) ? b : a));
      maxDev = worst.dev_px as number;
      if (maxDev > MAX_DEV_PX && worst.dev_ae_px !== null && worst.dev_ae_px <= ROUND_TRIP_TOLERANCE_PX) {
        checks.push({
          check: "placement",
          verdict: "not_verified",
          summary: `The layer-chain calculation puts "${worst.label}" ${r2(maxDev)} px from the input, but After Effects' own conversion agrees with the input (within ${r2(worst.dev_ae_px)} px): the two disagree, so the placement is not verified. Look at the proof image.`,
        });
      } else if (maxDev > MAX_DEV_PX) {
        checks.push({ check: "placement", verdict: "fail", summary: `"${worst.label}" sits up to ${r2(maxDev)} px from the comp-pixel input (limit ${MAX_DEV_PX} px).` });
      } else {
        checks.push({ check: "placement", verdict: "pass", summary: `The read-back outline matches the comp-pixel input within ${r2(maxDev)} px (limit ${MAX_DEV_PX} px).` });
      }
    }
  } else {
    checks.push({ check: "placement", verdict: "not_verified", not_measurable: true, summary: "space is \"layer\": there is no comp-pixel input to compare with. The drawn outline is where the mask really is; look at it." });
  }

  if (mapped.length === 0) {
    checks.push({
      check: "outline",
      verdict: comp ? "not_verified" : "warn",
      summary: mapping === "none" ? "The outline could not be placed in the comp (a 3D layer, or the transform could not be read), so it is not drawn and not checked for size or position." : "The mask could not be read back, so there is no outline to check.",
    });
  } else {
    const smallest = mapped.reduce((a, b) => ((b.area_px2 as number) < (a.area_px2 as number) ? b : a));
    const open = mapped.filter((j) => (j.comp as PathPoints).closed === false);
    if ((smallest.area_px2 as number) < MIN_AREA_PX2 && (smallest.comp as PathPoints).closed) {
      checks.push({ check: "area", verdict: bad, summary: `"${smallest.label}" covers ${r2(smallest.area_px2 as number)} px squared in the comp (under ${MIN_AREA_PX2}): it is a speck, not a mask.` });
    } else if (open.length === mapped.length) {
      checks.push({ check: "area", verdict: "warn", summary: "The mask is an open path: it has no area of its own." });
    } else {
      checks.push({ check: "area", verdict: "pass", summary: `The smallest mask covers ${r2(smallest.area_px2 as number)} px squared in the comp.` });
    }
    const out = mapped.filter((j) => j.outside);
    if (out.length > 0) {
      checks.push({ check: "in_frame", verdict: bad, summary: `"${out[0].label}" lies entirely outside the comp frame (${input.frame.width} x ${input.frame.height}).` });
    } else {
      checks.push({ check: "in_frame", verdict: "pass", summary: "The outline is in the comp frame." });
    }
  }
  if (animated) {
    checks.push({
      check: "transform_animated",
      verdict: "warn",
      summary: `The layer's transform (or a parent's, or the camera's) is animated: the mask is one static shape and matches the input at ${input.time}s only.`,
      worst_times: [input.time],
    });
  }
  return { masks: judged, checks, max_dev_px: maxDev === null ? null : r2(maxDev), transform_animated: animated, mapping };
}

function compFromChain(chain: ChainLink[], p: Pt): Pt | null {
  const out = layerToComp(chain, p);
  return Number.isFinite(out[0]) && Number.isFinite(out[1]) ? out : null;
}

// ---------- drawing ----------

const YELLOW: [number, number, number, number] = [255, 220, 0, 255];
const GREEN: [number, number, number, number] = [40, 220, 80, 255];
const RED: [number, number, number, number] = [255, 40, 40, 255];
const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const DARK: [number, number, number, number] = [0, 0, 0, 200];

/**
 * Draws the read-back outlines (yellow, a red cross on each vertex) and, in comp space, the input outlines (green) on `png`.
 * `factor` is picture pixels per comp pixel (0.5 for the half-size snapshot).
 */
export function drawProofOutlines(png: PNG, masks: Array<{ label: string; comp: PathPoints | null; input?: PathPoints; dev_px: number | null }>, factor: number): void {
  const scale = (pts: Pt[]): Pt[] => pts.map((p) => [p[0] * factor, p[1] * factor] as Pt);
  let row = 0;
  for (const m of masks.slice(0, MAX_PROOF_MASKS)) {
    if (m.input) {
      const flat = scale(flattenPath(m.input));
      drawPolyline(png, flat, m.input.closed, 1, GREEN);
    }
    if (m.comp) {
      const flat = scale(flattenPath(m.comp));
      drawPolyline(png, flat, m.comp.closed, 2, YELLOW);
      for (const v of m.comp.vertices) drawCross(png, v[0] * factor, v[1] * factor, 3, 1, RED);
    }
    const text = m.dev_px === null ? m.label : `${m.label}: ${r2(m.dev_px)} px off`;
    drawLabel(png, text, 4, 4 + row * 14, 1, WHITE, DARK);
    row++;
  }
  drawLabel(png, legend(masks.some((m) => m.input)), 4, Math.max(0, png.height - 14), 1, WHITE, DARK);
}

function legend(hasInput: boolean): string {
  return hasInput ? LABEL_MASK_LEGEND_INPUT : LABEL_MASK_LEGEND;
}

function drawPolyline(png: PNG, pts: Pt[], closed: boolean, thickness: number, rgba: [number, number, number, number]): void {
  if (pts.length === 0) return;
  if (closed) {
    drawPolygon(png, pts, thickness, rgba);
    return;
  }
  for (let i = 0; i + 1 < pts.length; i++) drawLine(png, Math.round(pts[i][0]), Math.round(pts[i][1]), Math.round(pts[i + 1][0]), Math.round(pts[i + 1][1]), thickness, rgba);
}

// ---------- the proof, end to end ----------

export interface MaskProof {
  picture: PictureBlock;
  max_dev_px: number | null;
  transform_animated: boolean;
  time: number;
  image: ImagePart | null;
  proof_path?: string;
  outline_comp: Array<{ mask: string; vertices: Pt[] }>;
  reportToUser: string;
}

export interface ProofRequest {
  ctx: ToolContext;
  toolName: string;
  compId: number;
  layer: LayerSelector;
  space: "layer" | "comp";
  /** The time the write used (the host's space_time), else the requested time, else the comp's current time (asked of the host). */
  time?: number;
  masks: Array<{ index: number; label: string; input?: PathPoints }>;
  /** From the write result: transform_animated, conversion.h. */
  written?: { transform_animated?: boolean; conversion?: { h?: number[] } };
}

interface PathReadout {
  path?: { vertices: number[][]; inTangents: number[][]; outTangents: number[][]; closed: boolean; truncated?: boolean };
}

const asPts = (v: number[][] | undefined): Pt[] => (v ?? []).map((p) => [Number(p[0]), Number(p[1])] as Pt);

/**
 * After a write: reads the masks back, maps them to comp pixels, renders the comp at `time` and draws the outline.
 * Never throws: a failure becomes a check. In space "comp" a failure is not_verified; in space "layer" it is a warn.
 * Takes the write queue itself (call it after the write has released it).
 */
export async function proveMasks(req: ProofRequest): Promise<MaskProof> {
  const comp = req.space === "comp";
  const failVerdict = comp ? ("not_verified" as const) : ("warn" as const);
  const opId = req.ctx.bridge.newOpId();
  const label = `${req.toolName}(${req.compId}) proof`;
  const note = (check: string, summary: string): MaskProof => {
    const checks: PictureCheck[] = [{ check, verdict: failVerdict, summary }];
    return {
      picture: { verdict: overallVerdict(checks), checks, frames_checked: 0 },
      max_dev_px: null,
      transform_animated: false,
      time: req.time ?? 0,
      image: null,
      outline_comp: [],
      reportToUser: `The mask was written, but the proof could not be made: ${summary}`,
    };
  };
  try {
    return await queued(req.ctx, label, opId, async () => {
      const read = async <T>(host: string, args: Record<string, unknown>): Promise<T> => {
        const res = await req.ctx.bridge.evalRaw<T>({ id: `${opId}_${host}`, script: buildJsxCall(host, args), label: `${label} ${host}`, mutates: false, toolName: req.toolName });
        return res.result as T;
      };
      const chain = await read<ChainRead & { layer?: unknown }>("compSpaceChain", { comp_id: req.compId, layer: req.layer, time: req.time });
      const time = Number(chain.time ?? req.time ?? 0);
      const frame = { width: Number(chain.comp?.width ?? 0), height: Number(chain.comp?.height ?? 0) };
      const proofMasks: ProofMask[] = [];
      for (const m of req.masks.slice(0, MAX_PROOF_MASKS)) {
        let readback: PathPoints | null = null;
        try {
          const r = await read<PathReadout>("pathsRead", { comp_id: req.compId, target: { layer: req.layer, mask: { index: m.index } }, time });
          if (r?.path && !r.path.truncated) readback = { vertices: asPts(r.path.vertices), inTangents: asPts(r.path.inTangents), outTangents: asPts(r.path.outTangents), closed: r.path.closed === true };
        } catch {
          readback = null;
        }
        proofMasks.push({ label: m.label, readback, input: m.input });
      }
      const judged = judgeMaskProof({ space: req.space, time, frame, chain, h: req.written?.conversion?.h, masks: proofMasks, transformAnimated: req.written?.transform_animated });
      const checks = [...judged.checks];
      let proofPath: string | undefined;
      let image: ImagePart | null = null;
      try {
        const framesDir = defaultFramesDir();
        fs.mkdirSync(framesDir, { recursive: true });
        const duration = Number(chain.comp?.duration ?? 0);
        const fps = Number(chain.comp?.frame_rate ?? 25) || 25;
        const when = duration > 0 ? Math.min(Math.max(0, time), Math.max(0, duration - 1 / fps)) : Math.max(0, time);
        const snap = await captureCompFrame({ ctx: req.ctx, opId, compId: req.compId, time: when, frameIndex: 0, framesDir, toolName: req.toolName });
        const png = decodePngFile(snap.path);
        const factor = frame.width > 0 ? png.width / frame.width : PROOF_SNAPSHOT_SCALE;
        drawProofOutlines(png, judged.masks, factor);
        proofPath = path.join(framesDir, `mask_proof_c${req.compId}_${Date.now()}.png`);
        fs.writeFileSync(proofPath, encodePng(png));
        fs.rmSync(snap.path, { force: true });
        image = proofImagePart(proofPath);
        if (!image) {
          const small = writeScaledCopy(proofPath, proofPath.replace(/\.png$/i, "_small.png"), { maxSize: ATTACH_FALLBACK_EDGE });
          image = proofImagePart(small.path);
        }
      } catch (err) {
        checks.push({ check: "proof_image", verdict: failVerdict, summary: `The comp could not be rendered for the proof image: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}` });
      }
      const verdict = overallVerdict(checks);
      const picture: PictureBlock = { verdict, checks, range: [time, time], frames_checked: 1, ...(proofPath ? { proof_path: proofPath } : {}) };
      return {
        picture,
        max_dev_px: judged.max_dev_px,
        transform_animated: judged.transform_animated,
        time,
        image,
        ...(proofPath ? { proof_path: proofPath } : {}),
        outline_comp: judged.masks.filter((j) => j.comp).map((j) => ({ mask: j.label, vertices: (j.comp as PathPoints).vertices.map((v) => [r2(v[0]), r2(v[1])] as Pt) })),
        reportToUser: reportFor(req, verdict, checks, judged),
      };
    });
  } catch (err) {
    return note("proof", `${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
  }
}

function reportFor(req: ProofRequest, verdict: PictureBlock["verdict"], checks: PictureCheck[], judged: Judgement): string {
  const where = req.space === "comp" ? "in comp pixels" : "in layer pixels";
  if (verdict === "pass") {
    const dev = judged.max_dev_px;
    return dev === null ? `The mask is written (${where}) and sits in the frame; the proof image shows the outline.` : `The mask is written (${where}) and lies within ${dev} px of where it was asked for; the proof image shows the outline.`;
  }
  const worst = checks.find((c) => c.verdict === "fail") ?? checks.find((c) => c.verdict === "not_verified" && c.not_measurable !== true) ?? checks.find((c) => c.verdict === "warn") ?? checks[0];
  if (verdict === "warn") return `The mask is written (${where}), with a note: ${worst.summary}`;
  return `The mask is written and kept (one undo step), but the picture check ${verdict === "fail" ? "failed" : "could not verify it"}: ${worst.summary}`;
}
