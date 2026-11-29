import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { clearImportLutCache, identityLut, invertCurve, lutFromRender, measureImportLut, rampPng } from "../src/tools/ext/import-lut.js";
import {
  boxBlur,
  dilateMask,
  edgeMatte,
  erodeMask,
  gaussBlur,
  insideDistance,
  labelComponents,
  labOf,
  laplacian,
  lightGain,
  linOf,
  linOfLit,
  lowerEnvelope,
  maskedMedian,
  maskedQuantile,
  occluderMatte,
  occluderScore,
  polygonMasks,
  reflectionOf,
  rigidParts,
  smoothFit,
  srgbByte,
  coverEdge,
  type EdgeMatteResult,
  type Lab,
  type LinRgb,
} from "../src/tools/ext/occluder-math.js";
import {
  AeOccluderMatteSchema,
  mergeEdges,
  boxOf,
  cleanLook,
  cropFrame,
  frameToRef,
  occluderMismatches,
  occluderTools,
  sampleOf,
  scoreFrame,
  surfaceMasks,
  warpFrameToRef,
  warpRefToFrame,
  type Sample,
} from "../src/tools/ext/occluder.js";
import { saveTrack } from "../src/tools/ext/planar.js";
import type { Mat3, PlanarTrack } from "../src/tools/ext/planar-math.js";
import { FakeLayer, FakeProject, loadHost, type FakeComp } from "./support/fake-ae.js";

// The track store and the frame folder live under the data dir: keep them out of the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-occluder-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
beforeAll(() => {
  process.env.LOCALAPPDATA = dataDir;
  process.env.HOME = dataDir;
  process.env.XDG_DATA_HOME = dataDir;
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => clearImportLutCache());
vi.setConfig({ testTimeout: 60000 });

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Out = Record<string, any>;
type Pt = [number, number];
const translate = (tx: number, ty: number): Mat3 => [1, 0, tx, 0, 1, ty, 0, 0, 1];

/** An sRGB image as interleaved bytes from f(x, y, c). */
function rgbOf(w: number, h: number, f: (x: number, y: number, c: number) => number): Uint8Array {
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) out[(y * w + x) * 3 + c] = Math.max(0, Math.min(255, Math.round(f(x, y, c))));
  return out;
}

/** Linear planes from f(x, y) -> [r, g, b]. */
function lin(w: number, h: number, f: (x: number, y: number) => number[]): LinRgb {
  const n = w * h;
  const o: LinRgb = { w, h, r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n) };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = f(x, y);
      o.r[y * w + x] = v[0];
      o.g[y * w + x] = v[1];
      o.b[y * w + x] = v[2];
    }
  }
  return o;
}

const tex = (x: number, y: number, c: number) => 140 + 30 * Math.sin(0.31 * x + c) * Math.cos(0.27 * y) + 20 * Math.sin(0.11 * x + 0.17 * y + c);

// ---------- pure: colour, blurs, light ----------

describe("colour and filters", () => {
  it("Lab: white, black and red land where CIE puts them", () => {
    const lab = labOf(new Uint8Array([255, 255, 255, 0, 0, 0, 255, 0, 0]), 3, 1);
    expect(lab.L[0]).toBeCloseTo(100, 0);
    expect(Math.abs(lab.a[0])).toBeLessThan(0.5);
    expect(lab.L[1]).toBeCloseTo(0, 3);
    expect(lab.a[2]).toBeGreaterThan(70);
  });

  it("sRGB bytes round-trip through linear light", () => {
    const all = new Uint8Array(256 * 3);
    for (let v = 0; v < 256; v++) all[v * 3] = all[v * 3 + 1] = all[v * 3 + 2] = v;
    const l = linOf(all, 256, 1);
    for (let v = 0; v < 256; v++) expect(srgbByte(l.r[v])).toBe(v);
    expect(srgbByte(-1)).toBe(0);
    expect(srgbByte(2)).toBe(255);
  });

  it("box and Gaussian blurs keep a flat field, and a box blur averages a ramp", () => {
    const flat = new Float32Array(30 * 20).fill(7);
    expect(Math.max(...gaussBlur(flat, 30, 20, 1.5))).toBeCloseTo(7, 4);
    const ramp = new Float32Array(30 * 20).map((_, i) => i % 30);
    const b = boxBlur(ramp, 30, 20, 2);
    expect(b[10 * 30 + 15]).toBeCloseTo(15, 4);
    expect(gaussBlur(ramp, 30, 20, 0)[5]).toBe(5);
    // the Laplacian of a ramp is zero inside it
    expect(laplacian(ramp, 30, 20)[10 * 30 + 15]).toBeCloseTo(0, 5);
  });

  it("linOfLit moves the light by the gain on lightness", () => {
    const planes = [new Float32Array([118, 118]), new Float32Array([118, 118]), new Float32Array([118, 118])];
    const L = new Float32Array([50, 50]);
    const g = linOfLit(planes, L, new Float32Array([1, 1.2]), 2, 1);
    const base = linOf(new Uint8Array([118, 118, 118]), 1, 1).r[0];
    expect(g.r[0]).toBeCloseTo(base, 5);
    const yOf = (l: number) => Math.pow((l + 16) / 116, 3);
    expect(g.r[1] / g.r[0]).toBeCloseTo(yOf(60) / yOf(50), 3);
  });

  it("the light is measured where nothing is in front: a dark sweater does not darken the clean look round it", () => {
    const w = 120;
    const h = 80;
    const clean = rgbOf(w, h, (x, y, c) => 150 + 0 * x + 0 * y + c);
    // The frame: 20% brighter in lightness, a dark disc in front.
    const B = labOf(clean, w, h);
    const frame = rgbOf(w, h, (x, y, c) => ((x - 60) ** 2 + (y - 40) ** 2 < 400 ? 25 : 150 + c));
    const A = labOf(frame, w, h);
    for (let i = 0; i < w * h; i++) if (A.L[i] > 40) A.L[i] *= 1.2;
    const inside = new Uint8Array(w * h).fill(1);
    const { gain, overall } = lightGain(A, B, inside);
    expect(overall).toBeCloseTo(1.2, 1);
    // right next to the disc the gain is still the frame's light, not pulled down by the disc
    expect(gain[40 * w + 84]).toBeGreaterThan(1.15);
    expect(gain[40 * w + 84]).toBeLessThan(1.25);
  });
});

// ---------- pure: score and matte ----------

describe("score and matte", () => {
  const w = 100;
  const h = 70;
  const clean = rgbOf(w, h, (x, y, c) => tex(x, y, c));
  const inside = new Uint8Array(w * h).fill(1);

  it("the score is near zero against itself and high where something stands in front", () => {
    const B = labOf(clean, w, h);
    expect(Math.max(...occluderScore(B, B, inside, null))).toBeLessThan(0.3);
    const frame = rgbOf(w, h, (x, y, c) => ((x - 30) ** 2 + (y - 35) ** 2 < 150 ? 20 + 5 * c : tex(x, y, c)));
    const s = occluderScore(labOf(frame, w, h), B, inside, null);
    expect(s[35 * w + 30]).toBeGreaterThan(1.6);
    expect(s[35 * w + 80]).toBeLessThan(0.7);
    // the persistent level is taken off, and nothing is scored outside `inside`
    const less = occluderScore(labOf(frame, w, h), B, inside, new Float32Array(w * h).fill(1));
    expect(less[35 * w + 30]).toBeCloseTo(s[35 * w + 30] - 1, 4);
    const none = occluderScore(labOf(frame, w, h), B, new Uint8Array(w * h), null);
    expect(Math.max(...none)).toBe(0);
  });

  it("a track a pixel off is tolerated", () => {
    const shifted = rgbOf(w, h, (x, y, c) => tex(x - 1, y + 1, c));
    const s = occluderScore(labOf(shifted, w, h), labOf(clean, w, h), inside, null);
    let over = 0;
    for (let y = 4; y < h - 4; y++) for (let x = 4; x < w - 4; x++) if (s[y * w + x] > 0.7) over++;
    expect(over).toBe(0);
  });

  it("the matte keeps what comes in from the edge, drops print inside the surface, fills holes", () => {
    const region = polygonMasks([[5, 5], [95, 5], [95, 65], [5, 65]], 0, 0, w, h, [7, 4]);
    const score = new Float32Array(w * h);
    // a body entering from the left edge, with a hole in it
    for (let y = 20; y < 50; y++) for (let x = 0; x < 40; x++) if (!((x - 20) ** 2 + (y - 35) ** 2 < 16)) score[y * w + x] = 3;
    // an island of print in the middle
    for (let y = 28; y < 40; y++) for (let x = 58; x < 78; x++) score[y * w + x] = 3;
    const res = occluderMatte(score, w, h, region.inside, region.bands[0], region.bands[1]);
    expect(res.fg[35 * w + 10]).toBe(1);
    expect(res.fg[35 * w + 20]).toBe(1); // the hole, filled
    expect(res.filledPx).toBeGreaterThan(0);
    expect(res.fg[35 * w + 67]).toBe(0);
    expect(res.dropped).toBe(1);
    // carried a little past the surface's edge where it reaches it
    expect(res.fg[35 * w + 2]).toBe(1);
  });

  it("components, dilation and erosion", () => {
    const m = new Uint8Array(20 * 10);
    for (let x = 2; x < 6; x++) m[5 * 20 + x] = 1;
    m[5 * 20 + 15] = 1;
    const lc = labelComponents(m, 20, 10);
    expect(lc.areas.slice(1).sort((a, b) => a - b)).toEqual([1, 4]);
    expect(dilateMask(m, 20, 10, 1).reduce((t, v) => t + v, 0)).toBe(18 + 9);
    expect(erodeMask(m, 20, 10, 1).reduce((t, v) => t + v, 0)).toBe(0);
    expect(dilateMask(m, 20, 10, 0)).toEqual(m);
  });

  it("masked median and quantile skip what is masked and fall back where too little is left", () => {
    const stack = [1, 2, 3, 4, 5].map((v) => new Float32Array([v, v]));
    const masks = [null, null, null, null, new Uint8Array([0, 1])];
    expect(Array.from(maskedMedian(stack, masks, [9, 9], 3))).toEqual([3, 2.5]);
    expect(maskedQuantile(stack, masks, [9, 9], 3, 0.8)[0]).toBeCloseTo(4.2, 5);
    const most = [1, 1, 1, 0, 0].map((v) => new Uint8Array([v, v]));
    expect(Array.from(maskedMedian(stack, most, [9, 8], 3))).toEqual([9, 8]);
  });

  it("the distance into a mask, capped", () => {
    const m = new Uint8Array(11 * 11);
    for (let y = 1; y < 10; y++) for (let x = 1; x < 10; x++) m[y * 11 + x] = 1;
    const d = insideDistance(m, 11, 11, 10);
    expect(d[5 * 11 + 5]).toBe(5);
    expect(d[1 * 11 + 5]).toBe(1);
    expect(d[0]).toBe(0);
    expect(insideDistance(m, 11, 11, 2)[5 * 11 + 5]).toBe(3);
  });
});

// ---------- pure: the soft edge ----------

describe("the soft edge", () => {
  const w = 120;
  const h = 90;
  const WHITE = [0.8, 0.8, 0.8];
  const NAVY = [0.03, 0.04, 0.1];
  const RED = [0.6, 0.03, 0.03];
  const DARK = [0.25, 0.15, 0.08];
  // Highlights brighter than the white panel: one mean hair colour made them see-through.
  const LIGHT = [0.95, 0.85, 0.6];
  const hair = (x: number) => (x % 4 < 2 ? DARK : LIGHT);
  const panel = (x: number, y: number) => (x >= 30 && x < 38 ? RED : (y >= 21 && y < 24) || (y >= 26 && y < 29) ? NAVY : WHITE);
  const VEIL = 0.4;
  const mix = (a: number[], b: number[], t: number) => a.map((v, c) => t * v + (1 - t) * b[c]);
  const B = lin(w, h, panel);
  const C = lin(w, h, (x, y) => (x >= 38 && y >= 30 ? hair(x) : x >= 38 && y >= 20 ? mix(hair(x), panel(x, y), VEIL) : panel(x, y)));
  // The detected matte: the veil, the hair, and a fringe of the old red stripe at x 36-37.
  const M = new Uint8Array(w * h);
  for (let y = 19; y < h; y++) for (let x = 36; x < w; x++) M[y * w + x] = 1;
  const soft = new Uint8Array(w * h).fill(1);
  const em = edgeMatte(C, B, M, soft, { inPx: 16, outPx: 4 });
  const at = (x: number, y: number) => em.alpha[y * w + x];

  it("the core is the detected matte's deep inside, where the plate copy shows", () => {
    expect(em.core[60 * w + 80]).toBe(1);
    expect(em.core[25 * w + 80]).toBe(0);
    expect(at(80, 60)).toBe(0); // the edge layer is clear over the core
    expect(em.bandPx).toBeGreaterThan(0);
  });

  it("a veil of hair over print is part see-through, and the print does not ride along", () => {
    let sum = 0;
    let k = 0;
    let err = 0;
    const NEW = [0.05, 0.6, 0.1];
    // Over a new picture the veil must look the same over the old navy rows as over the old white ones.
    const lum = { navy: [0, 0], white: [0, 0] };
    for (let y = 21; y < 29; y++) {
      for (let x = 60; x < 100; x++) {
        const i = y * w + x;
        const a = em.alpha[i];
        sum += a;
        k++;
        const got = [em.r[i], em.g[i], em.b[i]].map((v, c) => a * v + (1 - a) * NEW[c]);
        const truth = mix(hair(x), NEW, VEIL);
        err += got.reduce((t, v, c) => t + Math.abs(v - truth[c]), 0) / 3;
        const row = panel(x, y) === NAVY ? lum.navy : lum.white;
        row[0] += 0.2126 * got[0] + 0.7152 * got[1] + 0.0722 * got[2];
        row[1]++;
      }
    }
    expect(sum / k).toBeGreaterThan(VEIL - 0.15);
    expect(sum / k).toBeLessThan(VEIL + 0.15);
    // the strands, two px wide, are averaged into one colour: within that
    expect(err / k).toBeLessThan(0.15);
    expect(Math.abs(lum.navy[0] / lum.navy[1] - lum.white[0] / lum.white[1])).toBeLessThan(0.03);
    expect(em.softPx).toBeGreaterThan(100);
  });

  it("a fringe of the old surface inside the detected matte goes: at most the hair's soft edge is left, not the old red", () => {
    for (let y = 40; y < 80; y += 5) {
      expect(at(36, y)).toBeLessThan(0.35);
      for (const x of [36, 37]) {
        const i = y * w + x;
        expect(at(x, y)).toBeLessThan(0.6);
        expect(em.r[i] - em.g[i]).toBeLessThan(0.3);
      }
    }
  });

  it("highlights brighter than the panel stay solid", () => {
    for (let x = 42; x < 110; x++) if (hair(x) === LIGHT) expect(at(x, 33)).toBeGreaterThan(0.9);
  });

  it("nothing outside the band", () => {
    for (let x = 0; x < w; x++) expect(at(x, 5)).toBe(0);
  });

  it("where the hair looks like the surface it stands on, the detected matte holds (not at its outline)", () => {
    const TAN = [0.45, 0.32, 0.2];
    const BLONDE = [0.47, 0.33, 0.21];
    const Bt = lin(60, 60, () => TAN);
    const Ct = lin(60, 60, (x, y) => (y >= 20 ? (x % 6 < 3 ? BLONDE : [0.2, 0.12, 0.06]) : TAN));
    const Mt = new Uint8Array(60 * 60);
    for (let y = 19; y < 60; y++) for (let x = 0; x < 60; x++) Mt[y * 60 + x] = 1;
    const e = edgeMatte(Ct, Bt, Mt, new Uint8Array(60 * 60).fill(1), { inPx: 16, outPx: 4 });
    // a blonde strand 6 px in: kept
    expect(e.alpha[26 * 60 + 13]).toBeGreaterThan(0.85);
    // the matte's own outline row, where the frame is the tan surface: not kept solid
    expect(e.alpha[19 * 60 + 13]).toBeLessThan(0.5);
  });

  it("with the detection's evidence given, a deep part where it is weak is read like the edge (the surface there goes)", () => {
    // The detected matte grew over a stretch of the surface (x 50-119) beside the hair: deep in it, but weak there.
    const Bw = lin(w, h, () => WHITE);
    const Cw = lin(w, h, (x, y) => (y >= 40 && x < 50 ? hair(x) : WHITE));
    const Mw = new Uint8Array(w * h);
    for (let y = 40; y < h; y++) for (let x = 0; x < w; x++) Mw[y * w + x] = 1;
    const strong = new Uint8Array(w * h);
    for (let y = 40; y < h; y++) for (let x = 0; x < 50; x++) strong[y * w + x] = 1;
    const plain = edgeMatte(Cw, Bw, Mw, new Uint8Array(w * h).fill(1), { inPx: 16, outPx: 4 });
    const sure = edgeMatte(Cw, Bw, Mw, new Uint8Array(w * h).fill(1), { inPx: 16, outPx: 4, strong });
    // Without the evidence the stretch is core (the plate copy shows the old surface there); with it, it goes.
    expect(plain.core[70 * w + 75]).toBe(1);
    expect(sure.core[70 * w + 75]).toBe(0);
    expect(sure.alpha[70 * w + 75]).toBeLessThan(0.1);
    // The hair stays: solid deep in, its sure part the core.
    expect(sure.core[70 * w + 25]).toBe(1);
    expect(sure.core[70 * w + 45]).toBe(1);
    expect(sure.alpha[70 * w + 52]).toBeLessThan(0.15);
  });

  it("a hole the weak inside left in the silhouette is filled, where the outline stays open", () => {
    // Hair over a surface of its own colour (weak evidence everywhere); one patch inside it matches the surface.
    const Bt = lin(w, h, () => [0.45, 0.32, 0.2]);
    const Ct = lin(w, h, (x, y) => (y >= 30 && !(x >= 58 && x < 63 && y >= 58 && y < 63) ? (x % 6 < 3 ? [0.6, 0.45, 0.3] : [0.2, 0.12, 0.06]) : [0.45, 0.32, 0.2]));
    const Mt = new Uint8Array(w * h);
    for (let y = 30; y < h; y++) for (let x = 0; x < w; x++) Mt[y * w + x] = 1;
    const e = edgeMatte(Ct, Bt, Mt, new Uint8Array(w * h).fill(1), { inPx: 16, outPx: 4, strong: new Uint8Array(w * h) });
    expect(e.alpha[60 * w + 60]).toBe(1);
    expect(e.r[60 * w + 60]).toBeCloseTo(0.45, 3);
  });

  it("outside the surface the detected matte stands as it is", () => {
    const noSoft = edgeMatte(C, B, M, new Uint8Array(w * h), { inPx: 16, outPx: 4 });
    expect(noSoft.alpha[25 * w + 80]).toBe(1);
    expect(noSoft.r[25 * w + 80]).toBeCloseTo(C.r[25 * w + 80], 6);
    expect(noSoft.alpha[10 * w + 80]).toBe(0);
  });
});

// ---------- fixed parts and glass ----------

describe("fixed parts and the glass's reflections", () => {
  // A plain backing behind glass, a reflection (a soft bright band) sliding over it from sample to sample, and a
  // striped letter fixed in front of the glass.
  const BW = 120;
  const BH = 90;
  const inLetter = (x: number, y: number) => x >= 50 && x < 66 && y >= 30 && y < 46;
  const looks = (k: number) => {
    const L = new Float32Array(BW * BH);
    const band = 15 + 18 * k;
    for (let y = 0; y < BH; y++) {
      for (let x = 0; x < BW; x++) {
        const noise = ((x * 7 + y * 13 + k * 31) % 5) - 2;
        L[y * BW + x] = inLetter(x, y) ? (Math.floor(x / 3) % 2 ? 200 : 60) + noise : 90 + 60 * Math.exp(-((x - band) ** 2) / 72) + noise;
      }
    }
    return L;
  };
  const region = new Uint8Array(BW * BH);
  for (let y = 5; y < BH - 5; y++) for (let x = 5; x < BW - 5; x++) region[y * BW + x] = 1;

  it("the parts rigid with the track are fixed (to a pixel round them); a reflection sliding over the surface and plain backing are not", () => {
    const lums = Array.from({ length: 6 }, (_, k) => looks(k));
    const none = lums.map(() => new Uint8Array(BW * BH));
    const r = rigidParts(lums, none, BW, BH, region);
    let inside = 0;
    let letter = 0;
    let outside = 0;
    for (let y = 0; y < BH; y++) {
      for (let x = 0; x < BW; x++) {
        const i = y * BW + x;
        if (inLetter(x, y)) {
          letter++;
          inside += r.fg[i];
        } else if (r.fg[i] && !inLetter(x - 1, y) && !inLetter(x + 1, y) && !inLetter(x, y - 1) && !inLetter(x, y + 1) && !inLetter(x - 1, y - 1) && !inLetter(x + 1, y + 1) && !inLetter(x - 1, y + 1) && !inLetter(x + 1, y - 1)) outside++;
      }
    }
    expect(inside / letter).toBeGreaterThan(0.7);
    expect(outside).toBeLessThan(20);
    expect(r.ncc[40 * BW + 58]).toBeGreaterThan(0.9);
    // a sample that does not see the letter leaves it to the others; too few left and the spot is not judged
    const blind = lums.map((_, k) => {
      const m = new Uint8Array(BW * BH);
      if (k < 4) for (let i = 0; i < m.length; i++) m[i] = 1;
      return m;
    });
    expect(rigidParts(lums, blind, BW, BH, region).fg.reduce((a, b) => a + b, 0)).toBe(0);
  });

  it("the lower envelope runs under the light the reflections add", () => {
    const n = BW * BH;
    const plane = (x: number, y: number) => 60 + 0.3 * x + 0.1 * y;
    const floor = [0, 1, 2].map((c) => {
      const p = new Float32Array(n);
      for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) p[y * BW + x] = plane(x, y) - 10 * c + ((x * 3 + y * 5) % 7 < 3 ? 25 + 10 * Math.sin(x * 0.2) : 0);
      return p;
    });
    const env = lowerEnvelope(floor, BW, BH, region, region)!;
    for (const [x, y] of [[10, 10], [60, 45], [110, 80]]) {
      expect(Math.abs(env[0][y * BW + x] - plane(x, y))).toBeLessThan(3);
      expect(Math.abs(env[2][y * BW + x] - (plane(x, y) - 20))).toBeLessThan(3);
    }
    expect(lowerEnvelope(floor, BW, BH, new Uint8Array(n), region)).toBeNull();
    const fit = smoothFit(floor, BW, BH, new Uint8Array(n), region);
    expect(fit).toBeNull();
  });

  it("reflections are the frame less the surface's floor, never below 0, off the parts in front", () => {
    const w = 40;
    const h = 30;
    const n = w * h;
    const crop = new Uint8Array(n * 3);
    const floor = [0, 1, 2].map(() => new Float32Array(n).fill(100));
    const reg = new Uint8Array(n).fill(1);
    const hold = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const v = x < 15 ? 140 : x < 25 ? 80 : 100;
        crop[i * 3] = crop[i * 3 + 1] = crop[i * 3 + 2] = v;
        if (x >= 34) hold[i] = 1;
      }
    }
    reg[0] = 0;
    const R = reflectionOf(crop, floor, reg, hold, w, h, false, 0);
    expect(R[(10 * w + 5) * 3]).toBe(40);
    expect(R[(10 * w + 20) * 3]).toBe(0);
    expect(R[(10 * w + 36) * 3]).toBe(0);
    expect(R[0]).toBe(0);
    // gamma 1.0 blending: the encoded value of the linear difference
    const lin = (v: number) => Math.pow((v / 255 + 0.055) / 1.055, 2.4);
    const RL = reflectionOf(crop, floor, reg, null, w, h, true, 0);
    expect(RL[(10 * w + 5) * 3]).toBe(srgbByte(lin(140) - lin(100)));
    // smoothed: the grain is not a reflection
    const RS = reflectionOf(crop, floor, reg, null, w, h, false, 1);
    expect(RS[(10 * w + 5) * 3]).toBe(40);
    expect(RS[(10 * w + 14) * 3]).toBeLessThan(40);
  });

  it("a fixed part's matte is its coverage: solid inside, the share at the outline, the plate's colour", () => {
    const n = 4;
    const C = { w: 4, h: 1, r: Float32Array.from([0.1, 0.2, 0.3, 0.4]), g: new Float32Array(n).fill(0.5), b: new Float32Array(n).fill(0.6) };
    const e = coverEdge(C, [1, 0.4, 0.01, 0.9], Uint8Array.from([1, 1, 1, 0]));
    expect(Array.from(e.core)).toEqual([1, 0, 0, 0]);
    expect(e.alpha[1]).toBeCloseTo(0.4, 5);
    expect(e.r[1]).toBeCloseTo(0.2, 5);
    expect(e.alpha[2]).toBe(0);
    expect(e.alpha[3]).toBe(0);
    expect(e.softPx).toBe(1);
  });

  it("two edges merge: the core where either is solid, else the larger alpha with its colour", () => {
    const n = 3;
    const mk = (core: number[], alpha: number[], r: number): EdgeMatteResult => ({ core: Uint8Array.from(core), alpha: Float32Array.from(alpha), r: new Float32Array(n).fill(r), g: new Float32Array(n).fill(r), b: new Float32Array(n).fill(r), bandPx: 1, unmixedPx: 1, softPx: 0 });
    const a = mk([1, 0, 0], [0, 0.3, 0.9], 0.1);
    const b = mk([0, 0, 0], [0.5, 0.6, 0.2], 0.7);
    const m = mergeEdges(a, b, n);
    expect(Array.from(m.core)).toEqual([1, 0, 0]);
    expect(m.alpha[0]).toBe(0);
    expect(m.alpha[1]).toBeCloseTo(0.6, 5);
    expect(m.r[1]).toBeCloseTo(0.7, 5);
    expect(m.alpha[2]).toBeCloseTo(0.9, 5);
    expect(m.r[2]).toBeCloseTo(0.1, 5);
    expect(m.softPx).toBe(2);
    expect(mergeEdges(a, null, n)).toBe(a);
    expect(mergeEdges(null, b, n)).toBe(b);
    expect(mergeEdges(null, null, n).core.length).toBe(n);
  });
});

// ---------- the import curve ----------

describe("what AE does to an imported PNG", () => {
  const render = (f: (v: number, c: number) => number, leak = 0) => {
    const ramp = rampPng();
    const data = Buffer.from(ramp.data);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 256; x++) {
        const o = (y * 256 + x) * 4;
        for (let c = 0; c < 3; c++) data[o + c] = Math.min(255, Math.round(f(ramp.data[o + c], c)) + (y === 1 && c === 1 ? Math.round((leak * x) / 255) : 0));
      }
    }
    return { width: 256, height: 4, data };
  };

  it("the ramp: grey, red, green and blue rows", () => {
    const r = rampPng();
    expect([r.width, r.height]).toEqual([256, 4]);
    expect(Array.from(r.data.subarray((1 * 256 + 200) * 4, (1 * 256 + 200) * 4 + 4))).toEqual([200, 0, 0, 255]);
    expect(Array.from(r.data.subarray((3 * 256 + 9) * 4, (3 * 256 + 9) * 4 + 4))).toEqual([0, 0, 9, 255]);
  });

  it("the identity is found as such, and the inverse of a curve lands within a level or so", () => {
    const id = lutFromRender(render((v) => v));
    expect(id.identity).toBe(true);
    expect(id.maxError).toBe(0);
    // sRGB taken into a pure 2.4 gamma, as AE does on a Rec.709 Gamma 2.4 project: darks come back lifted
    const srgbToLin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : Math.pow((v / 255 + 0.055) / 1.055, 2.4));
    const conv = lutFromRender(render((v) => 255 * Math.pow(srgbToLin(v), 1 / 2.4)));
    expect(conv.identity).toBe(false);
    expect(conv.forward[0][40]).toBeGreaterThan(48);
    expect(conv.maxError).toBeLessThanOrEqual(4);
    expect(conv.mixing).toBe(0);
    expect(Math.abs(conv.forward[1][conv.inverse[1][40]] - 40)).toBeLessThanOrEqual(2);
    expect(invertCurve(id.forward[0])[77]).toBe(77);
  });

  it("channels that leak into each other are reported", () => {
    expect(lutFromRender(render((v) => v, 12)).mixing).toBeGreaterThanOrEqual(11);
  });

  it("a render of the wrong size is refused", () => {
    expect(() => lutFromRender({ width: 10, height: 4, data: Buffer.alloc(160) })).toThrow(/256 x 4/);
    expect(identityLut().inverse[2][123]).toBe(123);
  });
});
