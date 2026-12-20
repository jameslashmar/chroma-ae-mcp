/**
 * server/src/tools/ext/occlusion.ts
 *
 * The `occlusion` check of ae_screen_replace: on which judged frames does something stand in front of the surface
 * inside the insert's quad, so that the insert now covers it?
 *
 * It uses the two renders the patch check already makes at every judged frame: the comp as it is (`composite`, the
 * insert on, plus whatever holdout sits above it) and the same frame with the insert off (`plate`). Nothing is rendered
 * for it.
 *
 *   1. Each plate is rectified: the quad at that frame (the corners carried by the track) is sampled on a fixed grid in
 *      the quad's own coordinates, so a surface that moves as the track says gives the same picture on every frame.
 *   2. The surface's clean look is the per-cell median of the rectified plates over all judged frames, after a robust
 *      brightness and colour fit of every frame to it (gain and offset per channel, Tukey weights). Something that
 *      passes in front is on fewer than half of the frames, so the median does not show it. When it stands over a part
 *      of the surface on half of the frames or more, the median there IS that thing (and the frames named would be the
 *      empty ones). The surface is on the track's plane, so in the rectified grid it looks the same on every frame, while
 *      something in front is not on that plane and changes from frame to frame: where a cell has a second look that is
 *      steady like the rest of the footage (at least 3 frames and a quarter of them) while the median's look is
 *      much looser, the clean look there is taken over the frames of that steady look. Cells are joined into regions
 *      (the ring too), a region is accepted on the evidence summed over it, and the frames its cells chose are filled
 *      in over the gaps, so neighbouring cells choose the same way (see chooseModes). The composite's clean look
 *      and the ring's follow the plate's choice per cell. The cells' frames that are not the surface are left out of
 *      the brightness fit.
 *   3. The grid reaches a few cells beyond the quad, on the surface's own plane. A cell differs when the plate falls
 *      outside the clean look's 3x3 envelope by more than a few levels (so a track that is a fraction of a cell off does
 *      not read as a difference). The result is opened (thin lines go) and cut into blobs.
 *   4. A blob is something in FRONT of the surface when it reaches across the quad's edge: it has cells inside the quad and
 *      cells in the ring just outside it (or leaves the frame there: where the frame cuts the screen, a blob cell next to an off-frame cell
 *      counts as a crossing as well). A change that stays inside the quad (a reflection
 *      on glass, a light, the screen's own moving picture) is not counted: a thing standing in front comes from outside.
 *   5. The composite gets its own clean look the same way (per-cell median over the judged frames, after the same gain and
 *      offset fit). In a blob, the plate's change from its clean look is set against the composite's change from its own: a
 *      cell is covered when the plate changed there and the composite did not follow (the share of the plate's change that
 *      shows in the composite, over a 5x5 neighbourhood (radius OCCLUSION_CARRY_RADIUS), is under OCCLUSION_CARRY) and the composite is not the plate
 *      itself there. An insert always differs from the plate, so a plate change that crosses the quad is not covered just
 *      for that: with a glare layer that puts the plate's highlights back over the insert (reflections) the composite
 *      carries the change, and with a holdout above the insert it shows the plate.
 *   6. A frame whose cells are nearly all different is a picture that changes everywhere (a screen showing video, a
 *      cut): it is not judged. Too few judged frames, or such frames on half of them, is not measured.
 *
 * Limits (said in the docs): something that stays where it is, unchanged, on more than half of the judged frames is as steady as the
 * surface and is the clean look (then nothing names it, and the empty frames are not flagged either); something that stays where it is on every judged frame is the clean look; lettering fixed
 * on glass moves with the surface and cannot be told from the picture; something that floats inside the quad without
 * touching its edge is not counted; a shadow that darkens the surface more than the threshold and reaches the edge reads
 * as in front.
 */

import type { RgbaImage } from "./png-utils.js";
import type { PictureCheck } from "../../picture-verdict.js";

type Vec2 = [number, number];

// ---------- the thresholds (first values, tuned on four real plates: see docs/releases/0.13.0.md) ----------

/** Cells along the quad's longer side at most (the grid keeps about 3 px per cell, 24 cells at the least). */
export const OCCLUSION_GRID_LONG = 96;
/** Fewer judged frames than this cannot give a clean look: not verified. */
export const OCCLUSION_MIN_FRAMES = 6;
/** 8-bit levels the plate may lie outside the clean look's 3x3 envelope before a cell is "in front". */
export const OCCLUSION_DIFF_LEVELS = 28;
/** 8-bit levels the composite may differ from the plate for it to count as showing the plate at a cell (a holdout above the insert). */
export const OCCLUSION_COVER_LEVELS = 24;
/** A cell counts as held out when the composite shows the plate on at least this share of the frames where the plate agrees with its clean look. */
export const OCCLUSION_HELD_SHARE = 0.5;
/** The neighbourhood the carried share is read over: cells each way (2 = 5x5). */
export const OCCLUSION_CARRY_RADIUS = 2;
/** The share of the plate's change (from its clean look) that the composite must show, over a cell's neighbourhood, for the change to count as carried (not covered). */
export const OCCLUSION_CARRY = 0.05;
/** A blob smaller than this share of the quad is not something in front (grain, a look-alike speck). */
export const OCCLUSION_MIN_BLOB_SHARE = 0.01;
/** A frame with more than this share of the quad "in front" changes everywhere (video, a cut): it is not judged. */
export const OCCLUSION_EVERYWHERE_SHARE = 0.9;
/** A blob must run on this many cells past the quad's edge, in the colour it has at the edge (a thing in front goes on past it; a glare or a rim's highlight does not). */
export const OCCLUSION_RING_DEPTH = 3;
/** Largest 8-bit channel step from the edge cell's colour for a walk past the edge to count as the same thing. */
export const OCCLUSION_CONTINUE_LEVELS = 30;
/** A blob needs this many edge cells whose walk goes on past the edge. */
export const OCCLUSION_MIN_CROSSINGS = 8;
/** Levels (8-bit, largest channel step) within which frames count as the same look at a cell when the surface's own look is looked for: half the "differs" threshold. */
export const OCCLUSION_MODE_RADIUS = 14;
/** A second look at a cell (a mode) must hold at least this share of the frames that see the cell, and 3 frames, to replace the median. */
export const OCCLUSION_MODE_MIN_SHARE = 0.25;
/** Over a connected region of such cells the evidence (how many times looser the median's look is than the surface's) must average at least this. */
export const OCCLUSION_MODE_MIN_GAIN = 2;
/** A covered share of the quad from which a frame counts as occluded (warn). */
export const OCCLUSION_WARN_SHARE = 0.02;
/** A covered share of the quad from which a frame counts as clearly occluded (fail, with OCCLUSION_FAIL_FRAMES of them). */
export const OCCLUSION_FAIL_SHARE = 0.08;
/** The number of clearly occluded judged frames that fails the check. */
export const OCCLUSION_FAIL_FRAMES = 2;

// ---------- geometry ----------

/** The homography that maps the unit square (UL, UR, LR, LL = (0,0), (1,0), (1,1), (0,1)) onto the quad (UL, UR, LR, LL). */
export function squareToQuad(q: Vec2[]): number[] | null {
  if (q.length !== 4) return null;
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const dy3 = y0 - y1 + y2 - y3;
  let g = 0;
  let h = 0;
  if (Math.abs(dx3) > 1e-12 || Math.abs(dy3) > 1e-12) {
    const det = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(det) < 1e-12) return null;
    g = (dx3 * dy2 - dx2 * dy3) / det;
    h = (dx1 * dy3 - dx3 * dy1) / det;
  }
  const m = [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1];
  return m.every(Number.isFinite) ? m : null;
}

function mapPoint(m: number[], u: number, v: number): Vec2 | null {
  const w = m[6] * u + m[7] * v + m[8];
  if (!(w > 1e-9)) return null;
  return [(m[0] * u + m[1] * v + m[2]) / w, (m[3] * u + m[4] * v + m[5]) / w];
}

function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Adds the bilinear RGB at image pixel (x, y) (pixel centres at integers) to `out`; false outside the image. */
function sampleRgb(img: RgbaImage, x: number, y: number, out: number[]): boolean {
  if (!(x >= 0 && y >= 0 && x <= img.width - 1 && y <= img.height - 1)) return false;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(img.width - 1, x0 + 1);
  const y1 = Math.min(img.height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const d = img.data;
  const i00 = (y0 * img.width + x0) * 4;
  const i10 = (y0 * img.width + x1) * 4;
  const i01 = (y1 * img.width + x0) * 4;
  const i11 = (y1 * img.width + x1) * 4;
  for (let c = 0; c < 3; c++) {
    out[c] += (d[i00 + c] * (1 - fx) + d[i10 + c] * fx) * (1 - fy) + (d[i01 + c] * (1 - fx) + d[i11 + c] * fx) * fy;
  }
  return true;
}

// ---------- small statistics ----------

function median(a: number[]): number {
  if (a.length === 0) return 0;
  const s = a.slice().sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Robust fit y = a x + b over the valid points (Tukey weights, a few passes). a is kept in [0.4, 2.5]; a flat x gives a = 1. */
export function robustGainOffset(x: ArrayLike<number>, y: ArrayLike<number>, valid: ArrayLike<number>): { a: number; b: number } {
  const n = x.length;
  let a = 1;
  let b = 0;
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = valid[i] ? 1 : 0;
  for (let pass = 0; pass < 6; pass++) {
    let sw = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
      if (!w[i]) continue;
      sw += w[i];
      sx += w[i] * x[i];
      sy += w[i] * y[i];
      sxx += w[i] * x[i] * x[i];
      sxy += w[i] * x[i] * y[i];
    }
    if (sw < 8) break;
    const mx = sx / sw;
    const my = sy / sw;
    const vx = sxx / sw - mx * mx;
    if (vx > 4) {
      a = Math.min(2.5, Math.max(0.4, (sxy / sw - mx * my) / vx));
      b = my - a * mx;
    } else {
      a = 1;
      b = my - mx;
    }
    const res: number[] = [];
    for (let i = 0; i < n; i++) if (valid[i]) res.push(Math.abs(y[i] - (a * x[i] + b)));
    const s = Math.max(3, 1.4826 * median(res));
    const c = 4.685 * s;
    for (let i = 0; i < n; i++) {
      if (!valid[i]) {
        w[i] = 0;
        continue;
      }
      const r = Math.abs(y[i] - (a * x[i] + b)) / c;
      w[i] = r >= 1 ? 0 : (1 - r * r) * (1 - r * r);
    }
  }
  return { a, b };
}

// ---------- the collector ----------

/** Cells of ring beyond the quad's edge, at the most (a quarter of the long side's cell count, 3 to 8). */
function ringCells(long: number): number {
  return Math.max(3, Math.min(8, Math.round(long * 0.06)));
}

interface FrameGrid {
  time: number;
  plate: Float32Array;
  comp: Float32Array;
  valid: Uint8Array;
  /** The unit square -> comp pixels map of the quad at this frame. */
  map: number[];
}

export interface OcclusionFrame {
  time: number;
  state: "clean" | "occluded" | "everywhere" | "unusable";
  /** The share of the quad that something stands in front of (a blob that runs on past the quad's edge, differing from the clean look). */
  present: number;
  /** The share of the quad the insert covers where something stands in front (the composite does not show the plate there). */
  covered: number;
  /** The share of the quad that differs from the clean look without reaching across its edge (a reflection, a light, the screen's own picture): not counted. */
  inside_only: number;
  /** The share of the plate's change (from its clean look) over the cells in front that the composite shows: 1 = all of it (a holdout), 0 = none (the insert is painted over it). */
  carry?: number;
  /** The covered cells' bounding box in comp pixels [x0, y0, x1, y1]. */
  bbox?: [number, number, number, number];
}

export interface OcclusionResult {
  /** false: the clean look could not be built (too few usable frames). */
  measured: boolean;
  reason?: string;
  frames: OcclusionFrame[];
  grid: [number, number];
}

export class OcclusionCollector {
  private grids: FrameGrid[] = [];
  /** The quad's cells, and the ring around them. */
  private nx = 0;
  private ny = 0;
  private ring = 0;

  /**
   * Takes the plate (insert off) and composite (comp as it is) renders at `time`, and the quad (UL, UR, LR, LL) in comp
   * pixels at that time. The images may be at another scale than the comp: the quad is scaled by image over comp width.
   */
  add(o: { time: number; plate: RgbaImage; composite: RgbaImage; quad: Vec2[]; comp: { width: number; height: number } }): void {
    const { plate, composite, comp } = o;
    const map = squareToQuad(o.quad);
    if (!map || plate.width < 2 || plate.height < 2 || comp.width <= 0 || comp.height <= 0) return;
    const sameSize = composite.width === plate.width && composite.height === plate.height;
    const sx = plate.width / comp.width;
    const sy = plate.height / comp.height;
    if (this.nx === 0) {
      const wPx = ((dist(o.quad[0], o.quad[1]) + dist(o.quad[3], o.quad[2])) / 2) * sx;
      const hPx = ((dist(o.quad[0], o.quad[3]) + dist(o.quad[1], o.quad[2])) / 2) * sy;
      const long = Math.max(wPx, hPx);
      const short = Math.min(wPx, hPx);
      if (!(short >= 6)) return;
      const cellsLong = Math.max(24, Math.min(OCCLUSION_GRID_LONG, Math.round(long / 3)));
      const cellsShort = Math.max(12, Math.round((cellsLong * short) / long));
      this.nx = wPx >= hPx ? cellsLong : cellsShort;
      this.ny = wPx >= hPx ? cellsShort : cellsLong;
      this.ring = ringCells(cellsLong);
    }
    const { nx, ny, ring } = this;
    const NX = nx + 2 * ring;
    const NY = ny + 2 * ring;
    const n = NX * NY;
    const grid: FrameGrid = { time: o.time, plate: new Float32Array(n * 3), comp: new Float32Array(n * 3), valid: new Uint8Array(n), map };
    // About one sub-sample per two pixels of a cell, 1 to 3 each way.
    const cellPx = Math.max((dist(o.quad[0], o.quad[1]) * sx) / nx, (dist(o.quad[0], o.quad[3]) * sy) / ny);
    const sub = Math.max(1, Math.min(3, Math.round(cellPx / 2)));
    const accP = [0, 0, 0];
    const accC = [0, 0, 0];
    for (let j = 0; j < NY; j++) {
      for (let i = 0; i < NX; i++) {
        accP[0] = accP[1] = accP[2] = 0;
        accC[0] = accC[1] = accC[2] = 0;
        let ok = true;
        for (let sj = 0; sj < sub && ok; sj++) {
          for (let si = 0; si < sub; si++) {
            const u = (i - ring + (si + 0.5) / sub) / nx;
            const v = (j - ring + (sj + 0.5) / sub) / ny;
            const p = mapPoint(map, u, v);
            if (!p) {
              ok = false;
              break;
            }
            const px = p[0] * sx - 0.5;
            const py = p[1] * sy - 0.5;
            if (!sampleRgb(plate, px, py, accP)) {
              ok = false;
              break;
            }
            if (sameSize) sampleRgb(composite, px, py, accC);
            else sampleRgb(plate, px, py, accC);
          }
        }
        if (!ok) continue;
        const k = j * NX + i;
        const norm = 1 / (sub * sub);
        for (let c = 0; c < 3; c++) {
          grid.plate[k * 3 + c] = accP[c] * norm;
          grid.comp[k * 3 + c] = accC[c] * norm;
        }
        grid.valid[k] = 1;
      }
    }
    this.grids.push(grid);
  }

  /** How many frames were taken. */
  get count(): number {
    return this.grids.length;
  }

  result(): OcclusionResult {
    const { nx, ny, ring } = this;
    if (nx === 0 || this.grids.length === 0) return { measured: false, reason: "no frame could be sampled inside the quad", frames: [], grid: [nx, ny] };
    const NX = nx + 2 * ring;
    const NY = ny + 2 * ring;
    const n = NX * NY;
    const inside = new Uint8Array(n);
    let insideCount = 0;
    for (let j = ring; j < ring + ny; j++) {
      for (let i = ring; i < ring + nx; i++) {
        inside[j * NX + i] = 1;
        insideCount++;
      }
    }
    const frames: OcclusionFrame[] = this.grids.map((g) => ({ time: g.time, state: "unusable", present: 0, covered: 0, inside_only: 0 }));
    const usableIdx: number[] = [];
    this.grids.forEach((g, gi) => {
      let v = 0;
      for (let k = 0; k < n; k++) if (inside[k]) v += g.valid[k];
      if (v >= 0.5 * insideCount) usableIdx.push(gi);
    });
    if (usableIdx.length < OCCLUSION_MIN_FRAMES) {
      return { measured: false, reason: `${usableIdx.length} frame${usableIdx.length === 1 ? "" : "s"} with the quad inside the picture (at least ${OCCLUSION_MIN_FRAMES} are needed to tell what the surface looks like without anything in front of it)`, frames, grid: [nx, ny] };
    }
    const usable = usableIdx.map((gi) => this.grids[gi]);
    // The clean look: per-cell median over the usable frames, the brightness and colour of every frame fitted to it, twice.
    // Built for the plate and, the same way, for the composite.
    const bgValid = new Uint8Array(n);
    // `sel` (from chooseModes) names, for the cells of a region where something stands over the surface on most frames, the frames the median is taken over.
    const cleanLook = (pick: (g: FrameGrid) => Float32Array, sel?: Array<Uint8Array | undefined> | null, start?: Array<Array<{ a: number; b: number }>>) => {
      const gains = start
        ? start.map((r) => r.map((q) => ({ a: q.a, b: q.b })))
        : usable.map(() => [
            { a: 1, b: 0 },
            { a: 1, b: 0 },
            { a: 1, b: 0 },
          ]);
      const bg = new Float32Array(n * 3);
      const buildBackground = () => {
        const col: number[] = [];
        for (let k = 0; k < n; k++) {
          if (!inside[k]) continue;
          let cnt = 0;
          for (const g of usable) if (g.valid[k]) cnt++;
          bgValid[k] = cnt >= Math.max(3, Math.ceil(usable.length / 2)) ? 1 : 0;
          if (!bgValid[k]) continue;
          for (let c = 0; c < 3; c++) {
            col.length = 0;
            for (let f = 0; f < usable.length; f++) {
              const g = usable[f];
              if (!g.valid[k]) continue;
              if (sel && sel[k] && !sel[k]![f]) continue;
              const gn = gains[f][c];
              col.push((pick(g)[k * 3 + c] - gn.b) / gn.a);
            }
            bg[k * 3 + c] = median(col);
          }
        }
      };
      buildBackground();
      for (let iter = 0; iter < 2; iter++) {
        for (let f = 0; f < usable.length; f++) {
          const g = usable[f];
          for (let c = 0; c < 3; c++) {
            const x = new Float64Array(n);
            const y = new Float64Array(n);
            const v = new Uint8Array(n);
            for (let k = 0; k < n; k++) {
              x[k] = bg[k * 3 + c];
              y[k] = pick(g)[k * 3 + c];
              // Cells where this frame is known not to show the surface (something stands over it) do not take part in the fit.
              v[k] = inside[k] && g.valid[k] && bgValid[k] && !(sel && sel[k] && !sel[k]![f]) ? 1 : 0;
            }
            gains[f][c] = robustGainOffset(x, y, v);
          }
        }
        buildBackground();
      }
      return { bg, gains };
    };
    let { bg, gains } = cleanLook((g) => g.plate);
    let { bg: cbg, gains: cgains } = cleanLook((g) => g.comp);
    // The ring outside the quad gets a clean look of its own (same fits, median of the frames), so that a change that runs on past the edge
    // can be told from one that stops at it: a reflection on glass does not change the rim round it.
    const ringBg = new Float32Array(n * 3);
    const ringValid = new Uint8Array(n);
    const buildRing = (sel?: Array<Uint8Array | undefined> | null) => {
      const col: number[] = [];
      for (let k = 0; k < n; k++) {
        if (inside[k]) continue;
        let cnt = 0;
        for (const g of usable) if (g.valid[k]) cnt++;
        if (cnt < Math.max(3, Math.ceil(usable.length / 2))) continue;
        ringValid[k] = 1;
        for (let c = 0; c < 3; c++) {
          col.length = 0;
          for (let f = 0; f < usable.length; f++) {
            const g = usable[f];
            if (!g.valid[k]) continue;
            if (sel && sel[k] && !sel[k]![f]) continue;
            col.push((g.plate[k * 3 + c] - gains[f][c].b) / gains[f][c].a);
          }
          ringBg[k * 3 + c] = median(col);
        }
      }
    };
    buildRing();
    // Something that stands over part of the surface on half of the frames or more makes the median that thing. Where a cell has a second, denser look
    // that the median does not show, the clean look there is taken over the frames of that look (the plate's choice, for the composite and the ring too).
    const modes = chooseModes(usable, gains, inside, bgValid, bg, ringValid, ringBg, NX, NY, insideCount);
    if (modes) {
      ({ bg, gains } = cleanLook((g) => g.plate, modes, gains));
      ({ bg: cbg, gains: cgains } = cleanLook((g) => g.comp, modes));
      buildRing(modes);
    }
    // Pass 1: per frame, the cells that differ from the plate's clean look, and the blobs of them that stand in front.
    const stash: Array<{ pred: Float32Array; predC: Float32Array; mask: Uint8Array; front: Uint8Array; usableCells: number; rawInside: number } | undefined> = [];
    for (let f = 0; f < usable.length; f++) {
      const g = usable[f];
      // Expected plate: the clean look through this frame's fit, and its 3x3 envelope per channel.
      const pred = new Float32Array(n * 3);
      const predC = new Float32Array(n * 3);
      const ringPred = new Float32Array(n * 3);
      for (let k = 0; k < n; k++) {
        if (inside[k]) {
          for (let c = 0; c < 3; c++) {
            pred[k * 3 + c] = gains[f][c].a * bg[k * 3 + c] + gains[f][c].b;
            predC[k * 3 + c] = cgains[f][c].a * cbg[k * 3 + c] + cgains[f][c].b;
          }
        } else if (ringValid[k]) {
          for (let c = 0; c < 3; c++) ringPred[k * 3 + c] = gains[f][c].a * ringBg[k * 3 + c] + gains[f][c].b;
        }
      }
      let mask: Uint8Array = new Uint8Array(n);
      let usableCells = 0;
      for (let j = ring; j < ring + ny; j++) {
        for (let i = ring; i < ring + nx; i++) {
          const k = j * NX + i;
          if (!g.valid[k] || !bgValid[k]) continue;
          usableCells++;
          let d = 0;
          for (let c = 0; c < 3; c++) {
            let l = Infinity;
            let h = -Infinity;
            for (let dj = -1; dj <= 1; dj++) {
              for (let di = -1; di <= 1; di++) {
                const ii = i + di;
                const jj = j + dj;
                if (ii < ring || jj < ring || ii >= ring + nx || jj >= ring + ny) continue;
                const kk = jj * NX + ii;
                if (!bgValid[kk]) continue;
                const v = pred[kk * 3 + c];
                if (v < l) l = v;
                if (v > h) h = v;
              }
            }
            const v = g.plate[k * 3 + c];
            d = Math.max(d, l - v, v - h);
          }
          if (d > OCCLUSION_DIFF_LEVELS) mask[k] = 1;
        }
      }
      if (usableCells < 0.4 * insideCount) continue;
      mask = open4(mask, NX, NY);
      let rawInside = 0;
      for (let k = 0; k < n; k++) if (mask[k]) rawInside++;
      // Blobs that stand in front: they run on past the quad's edge.
      const front = frontBlobs(mask, g, NX, NY, ring, Math.max(3, Math.round(OCCLUSION_MIN_BLOB_SHARE * usableCells)), ringPred, ringValid);
      stash[f] = { pred, predC, mask, front, usableCells, rawInside };
    }
    // A cell whose clean look is itself the thing in front (it stands there on most of the judged frames, so the median is it): where the plate
    // agrees with the clean look the composite already shows the plate (a holdout above the insert). The frames that differ from it are then the
    // empty surface, not something in front, and nothing there is covered.
    const held = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      if (!inside[k] || !bgValid[k]) continue;
      let agree = 0;
      let shown = 0;
      for (let f = 0; f < usable.length; f++) {
        const st = stash[f];
        const g = usable[f];
        if (!st || !g.valid[k] || st.mask[k]) continue;
        agree++;
        let d = 0;
        for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(g.comp[k * 3 + c] - g.plate[k * 3 + c]));
        if (d <= OCCLUSION_COVER_LEVELS) shown++;
      }
      if (agree >= 3 && shown >= OCCLUSION_HELD_SHARE * agree) held[k] = 1;
    }
    // Pass 2: where the composite does not follow the plate's change.
    for (let f = 0; f < usable.length; f++) {
      const st = stash[f];
      if (!st) continue;
      const g = usable[f];
      const out = frames[usableIdx[f]];
      const { pred, predC, mask, usableCells, rawInside } = st;
      const front = st.front.slice();
      for (let k = 0; k < n; k++) if (held[k]) front[k] = 0;
      let present = 0;
      let covered = 0;
      let sumNum = 0;
      let sumDen = 0;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      // The change of the plate from its clean look, and of the composite from its own, per cell (summed over the three channels as a dot product).
      const pp = new Float32Array(n);
      const cp = new Float32Array(n);
      for (let k = 0; k < n; k++) {
        if (!front[k]) continue;
        for (let c = 0; c < 3; c++) {
          const dp = g.plate[k * 3 + c] - pred[k * 3 + c];
          const dc = g.comp[k * 3 + c] - predC[k * 3 + c];
          pp[k] += dp * dp;
          cp[k] += dp * dc;
        }
      }
      for (let k = 0; k < n; k++) {
        if (!front[k]) continue;
        present++;
        sumNum += cp[k];
        sumDen += pp[k];
        // The share of the plate's change that the composite shows, over the blob cells of the 5x5 neighbourhood (radius OCCLUSION_CARRY_RADIUS).
        const ki = k % NX;
        const kj = (k - ki) / NX;
        let num = 0;
        let den = 0;
        for (let dj = -OCCLUSION_CARRY_RADIUS; dj <= OCCLUSION_CARRY_RADIUS; dj++) {
          for (let di = -OCCLUSION_CARRY_RADIUS; di <= OCCLUSION_CARRY_RADIUS; di++) {
            const ii = ki + di;
            const jj = kj + dj;
            if (ii < 0 || jj < 0 || ii >= NX || jj >= NY) continue;
            const kk = jj * NX + ii;
            if (!front[kk]) continue;
            num += cp[kk];
            den += pp[kk];
          }
        }
        // Carried: the composite shows the plate itself there (a holdout above the insert), or follows the plate's change (a glare layer's highlights).
        let shows = 0;
        for (let c = 0; c < 3; c++) shows = Math.max(shows, Math.abs(g.comp[k * 3 + c] - g.plate[k * 3 + c]));
        if (shows > OCCLUSION_COVER_LEVELS && (!(den > 0) || num / den < OCCLUSION_CARRY)) {
          covered++;
          const i = ki - ring;
          const j = kj - ring;
          const p = mapPoint(g.map, (i + 0.5) / nx, (j + 0.5) / ny);
          if (p) {
            x0 = Math.min(x0, p[0]);
            y0 = Math.min(y0, p[1]);
            x1 = Math.max(x1, p[0]);
            y1 = Math.max(y1, p[1]);
          }
        }
      }
      if (sumDen > 0) out.carry = sumNum / sumDen;
      out.present = present / usableCells;
      out.covered = covered / usableCells;
      out.inside_only = Math.max(0, rawInside - present) / usableCells;
      if (rawInside / usableCells > OCCLUSION_EVERYWHERE_SHARE) out.state = "everywhere";
      else out.state = out.covered >= OCCLUSION_WARN_SHARE ? "occluded" : "clean";
      if (covered > 0 && Number.isFinite(x0)) out.bbox = [Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1)];
    }
    return { measured: true, frames, grid: [nx, ny] };
  }
}

/**
 * Where the median is the thing in front, not the surface. The surface moves with the track, so in the rectified grid it is the same on every
 * frame (after the gain fit) and a cell sees it with the noise of the footage; something standing in front is not on the surface's plane, so
 * its look at a cell scatters from frame to frame. At each cell the frames' looks (the plate after the gain fit, the largest channel step as the
 * distance) are split in two: the frames within OCCLUSION_DIFF_LEVELS of the median (the median's look, M) and the rest. The steadiness of M is
 * its mean distance from the median; the typical steadiness of the footage is the median of that over all the cells (the noise). A cell is a
 * candidate when M is looser than that noise (1.25 times, and 1.25 times looser than S) while the densest ball of radius OCCLUSION_MODE_RADIUS among the rest (S) is
 * as steady as the noise (at most 2 times), M and S each hold 3 frames and OCCLUSION_MODE_MIN_SHARE of the frames that see the cell. The
 * candidates are joined into 4-connected regions (the cells of the quad and of the ring together), and a region counts only when it is
 * not just a few cells and the evidence, summed over it, is clear (M OCCLUSION_MODE_MIN_GAIN times looser than S on average), so neighbouring cells choose
 * the same way and a cell does not flip on its own. Returns, per cell of such a region, the frames of S, over which the clean look is then
 * taken; the other cells keep the median. A thing that holds still on more than half of the frames is as steady as the surface: nothing
 * separates them, the median stays (a limit).
 */
function chooseModes(
  usable: FrameGrid[],
  gains: Array<Array<{ a: number; b: number }>>,
  inside: Uint8Array,
  bgValid: Uint8Array,
  bg: Float32Array,
  ringValid: Uint8Array,
  ringBg: Float32Array,
  NX: number,
  NY: number,
  insideCount: number,
): Array<Uint8Array | undefined> | null {
  const F = usable.length;
  const n = NX * NY;
  const rb = OCCLUSION_MODE_RADIUS;
  const v = new Float64Array(F * 3);
  const fr: number[] = [];
  const load = (k: number): number => {
    fr.length = 0;
    for (let f = 0; f < F; f++) {
      if (!usable[f].valid[k]) continue;
      for (let c = 0; c < 3; c++) v[fr.length * 3 + c] = (usable[f].plate[k * 3 + c] - gains[f][c].b) / gains[f][c].a;
      fr.push(f);
    }
    return fr.length;
  };
  const away = (a: number, x: ArrayLike<number>, xo: number) => Math.max(Math.abs(v[a * 3] - x[xo]), Math.abs(v[a * 3 + 1] - x[xo + 1]), Math.abs(v[a * 3 + 2] - x[xo + 2]));
  // The steadiness of the median's look at every cell, and the noise: its median over the cells.
  const looseM = new Float32Array(n);
  const usableCell = new Uint8Array(n);
  const tAll: number[] = [];
  for (let k = 0; k < n; k++) {
    if (!(inside[k] ? bgValid[k] : ringValid[k])) continue;
    const m = load(k);
    if (m < OCCLUSION_MIN_FRAMES) continue;
    const mu = inside[k] ? bg : ringBg;
    let cnt = 0;
    let sum = 0;
    for (let a = 0; a < m; a++) {
      const d = away(a, mu, k * 3);
      if (d <= OCCLUSION_DIFF_LEVELS) {
        cnt++;
        sum += d;
      }
    }
    looseM[k] = cnt > 0 ? sum / cnt : 0;
    usableCell[k] = 1;
    tAll.push(looseM[k]);
  }
  if (tAll.length === 0) return null;
  const noise = Math.max(2, median(tAll));
  const cand = new Uint8Array(n);
  const sel: Array<Uint8Array | undefined> = new Array(n);
  const evid = new Float32Array(n);
  const inR: number[] = [];
  for (let k = 0; k < n; k++) {
    if (!usableCell[k] || looseM[k] < 1.25 * noise) continue;
    const m = load(k);
    const mu = inside[k] ? bg : ringBg;
    const need = Math.max(3, Math.ceil(OCCLUSION_MODE_MIN_SHARE * m));
    inR.length = 0;
    let nM = 0;
    for (let a = 0; a < m; a++) {
      if (away(a, mu, k * 3) <= OCCLUSION_DIFF_LEVELS) nM++;
      else inR.push(a);
    }
    if (nM < need || inR.length < need) continue;
    // S: the densest ball among the frames the median's look does not hold.
    let best = -1;
    let bestN = 0;
    for (const a of inR) {
      let c = 0;
      for (const b of inR) {
        if (Math.max(Math.abs(v[a * 3] - v[b * 3]), Math.abs(v[a * 3 + 1] - v[b * 3 + 1]), Math.abs(v[a * 3 + 2] - v[b * 3 + 2])) <= rb) c++;
      }
      if (c > bestN) {
        bestN = c;
        best = a;
      }
    }
    if (best < 0 || bestN < need) continue;
    const near: number[] = [];
    for (const b of inR) if (Math.max(Math.abs(v[best * 3] - v[b * 3]), Math.abs(v[best * 3 + 1] - v[b * 3 + 1]), Math.abs(v[best * 3 + 2] - v[b * 3 + 2])) <= rb) near.push(b);
    const centre = [0, 1, 2].map((c) => median(near.map((a) => v[a * 3 + c])));
    const members: number[] = [];
    let sum = 0;
    for (let a = 0; a < m; a++) {
      const d = away(a, centre, 0);
      if (d <= rb) {
        members.push(a);
        sum += d;
      }
    }
    if (members.length < need) continue;
    const looseS = sum / members.length;
    if (looseS > 2 * noise) continue;
    const ev = looseM[k] / Math.max(looseS, noise);
    if (ev < 1.25) continue;
    const s = new Uint8Array(F);
    for (const a of members) s[fr[a]] = 1;
    sel[k] = s;
    cand[k] = 1;
    evid[k] = ev;
  }
  const minCells = Math.max(4, Math.round(OCCLUSION_MIN_BLOB_SHARE * insideCount));
  const seen = new Uint8Array(n);
  const keep: Array<Uint8Array | undefined> = new Array(n);
  let any = false;
  const stack: number[] = [];
  for (let s0 = 0; s0 < n; s0++) {
    if (!cand[s0] || seen[s0]) continue;
    const cells: number[] = [];
    let total = 0;
    stack.push(s0);
    seen[s0] = 1;
    while (stack.length) {
      const k = stack.pop() as number;
      cells.push(k);
      total += evid[k];
      const i = k % NX;
      const j = (k - i) / NX;
      const nb = [i > 0 ? k - 1 : -1, i < NX - 1 ? k + 1 : -1, j > 0 ? k - NX : -1, j < NY - 1 ? k + NX : -1];
      for (const q of nb) {
        if (q >= 0 && cand[q] && !seen[q]) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    if (cells.length >= minCells && total / cells.length >= OCCLUSION_MODE_MIN_GAIN) {
      for (const k of cells) keep[k] = sel[k];
      any = true;
    }
  }
  if (!any) return null;
  // The cells of an accepted region that had no look of their own (the thing is as dark as the surface there, or the surface's ball is
  // thin) and that lie among cells that do take the frames those cells chose: the region chooses as one, and a gap does not leave the
  // median (the thing) in the middle of the clean look, where its edge would hide the thing from its neighbours' 3x3 envelope.
  for (let pass = 0; pass < 2; pass++) {
    const add: Array<[number, Uint8Array]> = [];
    for (let k = 0; k < n; k++) {
      if (keep[k] || !usableCell[k]) continue;
      const i = k % NX;
      const j = (k - i) / NX;
      const votes = new Int32Array(F);
      let nb = 0;
      for (let dj = -2; dj <= 2; dj++) {
        for (let di = -2; di <= 2; di++) {
          const ii = i + di;
          const jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= NX || jj >= NY) continue;
          const sk = keep[jj * NX + ii];
          if (!sk) continue;
          nb++;
          for (let f = 0; f < F; f++) votes[f] += sk[f];
        }
      }
      if (nb < 8) continue;
      const s = new Uint8Array(F);
      let c = 0;
      for (let f = 0; f < F; f++) {
        if (usable[f].valid[k] && votes[f] * 2 >= nb) {
          s[f] = 1;
          c++;
        }
      }
      if (c >= 3) add.push([k, s]);
    }
    for (const [k, s] of add) keep[k] = s;
  }
  return keep;
}

/** Erosion then dilation with the 4-neighbour cross: single cells and one-cell lines go. */
function open4(m: Uint8Array, nx: number, ny: number): Uint8Array {
  const er = new Uint8Array(m.length);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (!m[k]) continue;
      const ok = (i === 0 || m[k - 1]) && (i === nx - 1 || m[k + 1]) && (j === 0 || m[k - nx]) && (j === ny - 1 || m[k + nx]);
      if (ok) er[k] = 1;
    }
  }
  const out = new Uint8Array(m.length);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (er[k] || (i > 0 && er[k - 1]) || (i < nx - 1 && er[k + 1]) || (j > 0 && er[k - nx]) || (j < ny - 1 && er[k + nx])) out[k] = m[k] ? 1 : 0;
    }
  }
  return out;
}

/**
 * The 4-connected blobs of `m` (cells inside the quad that differ from the clean look) that stand in front of the surface: they
 * run on past the quad's edge. From each blob cell on the quad's edge a walk goes outward through the ring while the plate keeps
 * the colour of that cell (within OCCLUSION_CONTINUE_LEVELS); a walk that gets OCCLUSION_RING_DEPTH cells out (or meets the
 * frame's edge, at once or later) is a crossing, and so is a blob cell inside the quad that lies next to an off-frame cell (towards it, once per direction), and a blob with OCCLUSION_MIN_CROSSINGS of them, and `minInside` cells, is in front. A reflection
 * on glass or a highlight stops at the rim: that has another colour, or does not change from its own clean look. Returns the mask of the cells of those blobs.
 */
function frontBlobs(m: Uint8Array, g: FrameGrid, NX: number, NY: number, ring: number, minInside: number, ringPred: Float32Array, ringValid: Uint8Array): Uint8Array {
  const seen = new Uint8Array(m.length);
  const out = new Uint8Array(m.length);
  const stack: number[] = [];
  const iLast = NX - ring - 1;
  const jLast = NY - ring - 1;
  const need = Math.min(OCCLUSION_RING_DEPTH, ring);
  /** Walks outward from the edge cell k in direction (di, dj): true when it keeps the cell's colour for `need` cells, or reaches the frame's edge. */
  const walk = (k: number, di: number, dj: number): boolean => {
    const c0 = [g.plate[k * 3], g.plate[k * 3 + 1], g.plate[k * 3 + 2]];
    let kk = k;
    for (let step = 1; step <= need; step++) {
      kk += di + dj * NX;
      if (!g.valid[kk]) return true;
      for (let c = 0; c < 3; c++) if (Math.abs(g.plate[kk * 3 + c] - c0[c]) > OCCLUSION_CONTINUE_LEVELS) return false;
      // It must also differ from the ring cell's own clean look: the thing goes on over the rim, it is not a reflection that stops at it.
      if (ringValid[kk]) {
        let d = 0;
        for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(g.plate[kk * 3 + c] - ringPred[kk * 3 + c]));
        if (d <= OCCLUSION_DIFF_LEVELS) return false;
      }
    }
    return true;
  };
  for (let s = 0; s < m.length; s++) {
    if (!m[s] || seen[s]) continue;
    const members: number[] = [];
    let crossings = 0;
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const k = stack.pop() as number;
      members.push(k);
      const i = k % NX;
      const j = (k - i) / NX;
      if (i === ring && walk(k, -1, 0)) crossings++;
      if (i === iLast && walk(k, 1, 0)) crossings++;
      if (j === ring && walk(k, 0, -1)) crossings++;
      if (j === jLast && walk(k, 0, 1)) crossings++;
      // Where the frame cuts the screen, the blob's cells beside the off-frame cells are not on the grid's edge: each such cell walks towards them
      // (the first step leaves the image, so it counts), once per direction.
      if (i !== ring && i > 0 && !g.valid[k - 1]) crossings++;
      if (i !== iLast && i < NX - 1 && !g.valid[k + 1]) crossings++;
      if (j !== ring && j > 0 && !g.valid[k - NX]) crossings++;
      if (j !== jLast && j < NY - 1 && !g.valid[k + NX]) crossings++;
      const nb = [i > 0 ? k - 1 : -1, i < NX - 1 ? k + 1 : -1, j > 0 ? k - NX : -1, j < NY - 1 ? k + NX : -1];
      for (const q of nb) {
        if (q >= 0 && m[q] && !seen[q]) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    if (members.length >= minInside && crossings >= OCCLUSION_MIN_CROSSINGS) for (const k of members) out[k] = 1;
  }
  return out;
}

// ---------- the verdict ----------

const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;
const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;

/** The tools the check names when it fails or warns. */
export const OCCLUSION_FIXES = [
  { tool: "ae_occluder_matte", why: "keeps what stands in front of the surface in front of the insert (pass the insert, the plate, the same track, region = the insert's four corners and the same expansion_pct; when it has written the holdout it judges the insert again and returns `picture`), built from the shot itself (a printed truck side, a screen showing a picture or a key colour); seg_layer from ae_segment can say what stands in front" },
  { tool: "ae_screen_foreground", why: "a hand or object over a green or blue screen: a measured key limited to the insert keeps it over the new picture" },
];

/**
 * Where the flagged frames are, as runs of consecutive judged frames ("0 to 0.4 s, 2.5 to 5.16 s"), not as one range from the first to the last:
 * the frames between two runs were judged clean. At most four runs, then a count of the rest.
 */
function runsText(judged: OcclusionFrame[]): string {
  const sorted = judged.slice().sort((a, b) => a.time - b.time);
  const runs: Array<[number, number]> = [];
  let open: [number, number] | null = null;
  for (const f of sorted) {
    if (f.covered >= OCCLUSION_WARN_SHARE) {
      if (open) open[1] = f.time;
      else open = [f.time, f.time];
    } else if (open) {
      runs.push(open);
      open = null;
    }
  }
  if (open) runs.push(open);
  const one = (r: [number, number]) => (r[0] === r[1] ? `${r2(r[0])}` : `${r2(r[0])} to ${r2(r[1])}`);
  const shown = runs.slice(0, 4).map(one).join(", ");
  const more = runs.length > 4 ? ` and ${runs.length - 4} more stretch${runs.length - 4 === 1 ? "" : "es"}` : "";
  return `${runs.length === 1 && runs[0][0] === runs[0][1] ? "at" : "over"} ${shown}${more} s`;
}

/**
 * The picture check of the result: pass when nothing stands in front where the insert covers it, warn for less than the fail rule, fail when
 * the insert covers more than OCCLUSION_FAIL_SHARE of the quad on at least OCCLUSION_FAIL_FRAMES judged frames, not_verified (and
 * not_measurable) when it could not be measured.
 */
export function occlusionCheck(res: OcclusionResult): PictureCheck {
  const check = "occlusion";
  if (!res.measured) {
    return { check, verdict: "not_verified", not_measurable: true, summary: `Whether something stands in front of the surface could not be measured: ${res.reason ?? "no frames"}.` };
  }
  const usable = res.frames.filter((f) => f.state !== "unusable");
  const judged = usable.filter((f) => f.state !== "everywhere");
  const everywhere = usable.length - judged.length;
  if (everywhere > 0 && everywhere >= usable.length / 2) {
    return {
      check,
      verdict: "not_verified",
      not_measurable: true,
      summary: `Whether something stands in front of the surface could not be measured: the picture inside the quad changes everywhere on ${everywhere} of ${usable.length} frames (a screen showing moving pictures, or a cut), so something in front of it cannot be told from it.`,
    };
  }
  if (judged.length < OCCLUSION_MIN_FRAMES) {
    return { check, verdict: "not_verified", not_measurable: true, summary: `Whether something stands in front of the surface could not be measured: only ${judged.length} frames could be judged (at least ${OCCLUSION_MIN_FRAMES} are needed).` };
  }
  const hit = judged.filter((f) => f.covered >= OCCLUSION_WARN_SHARE).sort((a, b) => b.covered - a.covered);
  const strong = hit.filter((f) => f.covered >= OCCLUSION_FAIL_SHARE);
  const held = judged.filter((f) => f.present >= OCCLUSION_WARN_SHARE && f.covered < OCCLUSION_WARN_SHARE);
  const evText = everywhere > 0 ? ` ${everywhere} more frame${everywhere === 1 ? "" : "s"} changed everywhere inside the quad and were not judged.` : "";
  if (hit.length === 0) {
    const worst = judged.reduce((m, f) => Math.max(m, f.covered), 0);
    const heldText = held.length > 0 ? ` Something does stand in front on ${held.length} of them, and the layers above the insert hold it out (the render shows it).` : "";
    return {
      check,
      verdict: "pass",
      summary: `Nothing stands in front of the surface where the insert covers it on ${judged.length} judged frames (most covered ${pct(worst)} of the quad).${heldText}${evText}`,
      samples: judged.map((f) => [r2(f.time), r4(f.covered)] as [number, number]),
    };
  }
  const times = hit.slice(0, 5).map((f) => f.time).sort((a, b) => a - b);
  const worst = hit[0];
  const where = worst.bbox ? `, around x ${worst.bbox[0]} to ${worst.bbox[2]}, y ${worst.bbox[1]} to ${worst.bbox[3]} in comp pixels` : "";
  const verdict = strong.length >= OCCLUSION_FAIL_FRAMES ? "fail" : "warn";
  const frameList = runsText(judged);
  return {
    check,
    verdict,
    summary: `Something stands in front of the surface on ${hit.length} of ${judged.length} judged frames, ${frameList}, and the insert is painted over it (up to ${pct(worst.covered)} of the quad at ${r2(worst.time)} s${where}).${evText} Hold it out with ae_occluder_matte (insert, plate, the same track, region = the insert's four corners and the same expansion_pct: it then judges the insert again and returns the new picture; a hand over a green or blue screen: ae_screen_foreground).`,
    worst_times: times,
    samples: judged.map((f) => [r2(f.time), r4(f.covered)] as [number, number]),
    fixes: OCCLUSION_FIXES,
  };
}
