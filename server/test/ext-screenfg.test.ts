import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AeScreenForegroundSchema,
  maskBox,
  pinQuad,
  planInsertMb,
  planTimes,
  setMismatches,
  plainMarkerMismatches,
  structureMismatches,
} from "../src/tools/ext/screenfg.js";
import {
  alphaOf,
  boxBlur3,
  classify,
  clipAlpha,
  clipsFrom,
  cornerSpeed,
  cropImage,
  dilate,
  edgeBox,
  erode,
  excessOf,
  findMarkers,
  findPlainMarkers,
  plainMarkerHoldout,
  plainMarkerPaint,
  unitToQuad,
  fitWrap,
  hueDist,
  hueSat,
  markerMask,
  keyQuality,
  maskFromAlpha,
  MIN_FG_PX,
  resizeMask,
  screenColourInside,
  swapCheck,
  wrapMapOf,
  type KeyColour,
} from "../src/tools/ext/screenfg-math.js";
import { applyH, invertH, layerMatrix } from "../src/tools/ext/planar-math.js";
import type { RgbaImage } from "../src/tools/ext/png-utils.js";
import { FakeGroup, FakeLayer, FakeProject, FakeProperty, GUARD, loadHost, PropertyValueType, type FakeComp } from "./support/fake-ae.js";

// ---------- synthetic pictures ----------

const GREEN: [number, number, number] = [0.38, 0.71, 0.22];
const SKIN: [number, number, number] = [0.72, 0.55, 0.45];

function image(w: number, h: number, px: (x: number, y: number) => [number, number, number, number?]): RgbaImage {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = px(x, y);
      const i = (y * w + x) * 4;
      data[i] = Math.round(Math.min(1, Math.max(0, r)) * 255);
      data[i + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255);
      data[i + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255);
      data[i + 3] = Math.round((a ?? 1) * 255);
    }
  }
  return { width: w, height: h, data };
}

function ones(w: number, h: number): Uint8Array {
  return new Uint8Array(w * h).fill(1);
}

/** A disc of radius r at (cx, cy) with a soft edge `soft` px wide: alpha 1 inside, 0 outside. */
function disc(w: number, h: number, cx: number, cy: number, r: number, soft = 2): Float32Array {
  const a = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a[y * w + x] = Math.min(1, Math.max(0, (r - Math.hypot(x - cx, y - cy)) / soft + 0.5));
  return a;
}

function keyOf(rgb: [number, number, number]): KeyColour {
  return { rgb, dom: 1, excess: excessOf(rgb[0], rgb[1], rgb[2], 1), pixels: 1, coverage: 1 };
}

// ---------- the measuring ----------

describe("screenfg-math", () => {
  it("finds a green screen's colour inside the area, half covered by a hand, and refuses a picture", () => {
    const w = 80;
    const h = 60;
    // Shaded green (+-8%) with a skin disc over a third of it.
    const img = image(w, h, (x, y) => (Math.hypot(x - 20, y - 30) < 18 ? SKIN : [GREEN[0] * (0.92 + 0.0027 * x), GREEN[1] * (0.92 + 0.0027 * x), GREEN[2] * (0.92 + 0.0027 * x)]));
    const k = screenColourInside([{ img, inside: ones(w, h) }], 1)!;
    expect(k.dom).toBe(1);
    for (let c = 0; c < 3; c++) expect(Math.abs(k.rgb[c] - GREEN[c])).toBeLessThan(0.05);
    expect(k.coverage).toBeGreaterThan(0.6);
    expect(k.coverage).toBeLessThan(0.8);
    // A blue screen.
    const blue = image(w, h, () => [0.15, 0.3, 0.75]);
    expect(screenColourInside([{ img: blue, inside: ones(w, h) }], 1)!.dom).toBe(2);
    // A picture: grey and skin, no key colour.
    const pic = image(w, h, (x) => (x < 40 ? [0.5, 0.5, 0.5] : SKIN));
    expect(screenColourInside([{ img: pic, inside: ones(w, h) }], 1)).toBeNull();
    // A red field is not a key colour either.
    expect(screenColourInside([{ img: image(w, h, () => [0.8, 0.2, 0.2]), inside: ones(w, h) }], 1)).toBeNull();
    // Only the inside counts: a box inside the hand has no screen in it.
    const inside = new Uint8Array(w * h);
    for (let y = 22; y < 38; y++) for (let x = 12; x < 28; x++) inside[y * w + x] = 1;
    expect(screenColourInside([{ img, inside }], 1)).toBeNull();
  });

  it("sorts sure screen and sure foreground from the plate, leaving the edge and a shadow to neither", () => {
    const w = 60;
    const h = 40;
    const img = image(w, h, (x) => {
      if (x < 20) return GREEN;
      if (x < 30) return [GREEN[0] * 0.5, GREEN[1] * 0.5, GREEN[2] * 0.5]; // a shadow on the screen
      return SKIN;
    });
    const { screen, fg } = classify(img, ones(w, h), keyOf(GREEN), 3);
    const at = (m: Uint8Array, x: number) => m[20 * w + x];
    expect(at(screen, 8)).toBe(1);
    expect(at(fg, 45)).toBe(1);
    // The shadow (excess half the screen's) and the pixels near each border are neither.
    expect(at(screen, 25)).toBe(0);
    expect(at(fg, 25)).toBe(0);
    expect(at(fg, 31)).toBe(0);
    expect(at(screen, 19)).toBe(0);
  });

  it("finds tracking markers: small blobs of one colour that is not the key's, not a hand or a shirt", () => {
    const w = 120;
    const h = 90;
    const BLUE: [number, number, number] = [0.2, 0.33, 0.9];
    const sq = (x: number, y: number, x0: number, y0: number, s = 6) => x >= x0 && x < x0 + s && y >= y0 && y < y0 + s;
    const markers = image(w, h, (x, y) => {
      if (Math.hypot(x - 85, y - 60) < 16) return SKIN;
      if (sq(x, y, 15, 15) || sq(x, y, 60, 20) || sq(x, y, 30, 65)) return BLUE;
      return GREEN;
    });
    const k = keyOf(GREEN);
    const mk = findMarkers([{ img: markers, inside: ones(w, h) }], k)!;
    expect(mk).not.toBeNull();
    expect(hueDist(mk.hue, hueSat(...BLUE).hue)).toBeLessThan(3);
    expect(mk.blobs).toBe(3);
    expect(mk.spread_deg).toBeLessThan(3);
    // The marker pixels are left out of the sure foreground, the hand is not.
    const plain = classify(markers, ones(w, h), k, 1);
    const withMk = classify(markers, ones(w, h), k, 1, mk);
    expect(plain.fg[17 * w + 17]).toBe(1);
    expect(withMk.fg[17 * w + 17]).toBe(0);
    expect(withMk.fg[60 * w + 85]).toBe(1);
    expect(markerMask(markers, ones(w, h), mk)[17 * w + 17]).toBe(1);
    expect(markerMask(markers, ones(w, h), mk)[60 * w + 85]).toBe(0);
    // One large blue patch is a shirt, not markers; a lone marker is not enough either; nothing saturated: none.
    const shirt = image(w, h, (x, y) => (x > 70 && y > 30 ? BLUE : sq(x, y, 15, 15) ? BLUE : GREEN));
    expect(findMarkers([{ img: shirt, inside: ones(w, h) }], k)).toBeNull();
    const lone = image(w, h, (x, y) => (sq(x, y, 15, 15) ? BLUE : GREEN));
    expect(findMarkers([{ img: lone, inside: ones(w, h) }], k)).toBeNull();
    expect(findMarkers([{ img: image(w, h, () => GREEN), inside: ones(w, h) }], k)).toBeNull();
    // Fingertips over the screen's edge are small skin blobs too, with the background on one side: not markers
    // (HCW's green cloud, held at its lower edge). With real markers inside as well, the markers win.
    const DARK: [number, number, number] = [0.15, 0.18, 0.12];
    const tips = (x: number, y: number) => y >= 70 && [20, 50, 80].some((x0) => x >= x0 && x < x0 + 6 && y < 78);
    const edgeScene = (withMarkers: boolean) =>
      image(w, h, (x, y) => (tips(x, y) ? SKIN : y >= 74 ? DARK : withMarkers && (sq(x, y, 15, 15) || sq(x, y, 60, 20)) ? BLUE : GREEN));
    expect(findMarkers([{ img: edgeScene(false), inside: ones(w, h) }], k)).toBeNull();
    const both = findMarkers([{ img: edgeScene(true), inside: ones(w, h) }], k)!;
    expect(hueDist(both.hue, hueSat(...BLUE).hue)).toBeLessThan(3);
    expect(both.blobs).toBe(2);
    // Hue helpers.
    expect(hueSat(1, 0, 0).hue).toBe(0);
    expect(hueSat(0, 1, 0).hue).toBe(120);
    expect(hueSat(0, 0, 1).hue).toBe(240);
    expect(hueSat(0.5, 0.5, 0.5).sat).toBe(0);
    expect(hueDist(350, 10)).toBe(20);
  });

  it("puts Clip Black over the screen's raw matte and Clip White under the subject's", () => {
    const n = 2000;
    const alpha = new Float32Array(n);
    const screen = new Uint8Array(n);
    const fg = new Uint8Array(n);
    for (let i = 0; i < 1000; i++) {
      alpha[i] = 0.05 + (0.15 * i) / 999; // screen 0.05..0.20
      screen[i] = 1;
    }
    for (let i = 1000; i < n; i++) {
      alpha[i] = 0.86 + (0.1 * (i - 1000)) / 999; // subject 0.86..0.96
      fg[i] = 1;
    }
    const c = clipsFrom([{ alpha, screen, fg }]);
    expect(c.black).toBeCloseTo(21.9, 0);
    expect(c.white).toBeCloseTo(84.1, 0);
    expect(c.fg_px).toBe(1000);
    // Too little foreground: no Clip White.
    const few = clipsFrom([{ alpha, screen, fg: fg.map((v, i) => (i < 1000 + MIN_FG_PX - 1 ? v : 0)) }]);
    expect(few.white).toBeNull();
    // Clip White never comes within 20 of Clip Black.
    const close = clipsFrom([{ alpha: alpha.map((v, i) => (i < 1000 ? 0.4 : 0.45)), screen, fg }]);
    expect(close.white! - close.black).toBeGreaterThanOrEqual(20 - 1e-9);
    // The clipped matte.
    const cl = clipAlpha(Float32Array.from([0.1, 0.24, 0.5, 0.835, 0.95]), 24, 83.5);
    expect(Array.from(cl).map((v) => Math.round(v * 1000) / 1000)).toEqual([0, 0, 0.437, 1, 1]);
  });

  it("blurs as Fast Box Blur x3 does: constants stay, the sum is kept, a naive version agrees", () => {
    const w = 23;
    const h = 17;
    const src = new Float32Array(w * h).map((_, i) => ((i * 7919) % 13) / 13);
    const out = boxBlur3(src, w, h, 2);
    // Naive: three box passes with edge repeat.
    const pass = (a: Float32Array) => {
      const t = new Float32Array(w * h);
      const o = new Float32Array(w * h);
      const c = (v: number, hi: number) => Math.min(hi, Math.max(0, v));
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s = 0;
        for (let k = -2; k <= 2; k++) s += a[y * w + c(x + k, w - 1)];
        t[y * w + x] = s / 5;
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s = 0;
        for (let k = -2; k <= 2; k++) s += t[c(y + k, h - 1) * w + x];
        o[y * w + x] = s / 5;
      }
      return o;
    };
    const naive = pass(pass(pass(src)));
    for (let i = 0; i < w * h; i++) expect(out[i]).toBeCloseTo(naive[i], 5);
    expect(Array.from(boxBlur3(new Float32Array(50).fill(0.3), 10, 5, 3)).every((v) => Math.abs(v - 0.3) < 1e-6)).toBe(true);
  });

  it("makes the wrap map only just inside the subject's edge", () => {
    const w = 60;
    const h = 60;
    const a = disc(w, h, 30, 30, 18);
    const W = wrapMapOf(a, w, h, 3);
    expect(W[30 * w + 30]).toBeLessThan(1e-6); // the middle
    expect(W[30 * w + 2]).toBe(0); // outside
    const rim = W[30 * w + 30 + 16];
    expect(rim).toBeGreaterThan(0.05);
    expect(rim).toBeLessThan(0.6);
  });

  it("fits the old screen's bleed into the edge (strength and radius), whatever the shading", () => {
    const w = 90;
    const h = 90;
    const alpha = disc(w, h, 45, 45, 30);
    const key = keyOf(GREEN);
    for (const [trueW, trueR] of [
      [0.6, 3],
      [0.35, 4],
    ] as Array<[number, number]>) {
      const W = wrapMapOf(alpha, w, h, trueR);
      // The subject shaded darker toward its left (40%), plus the screen bleeding in, plus the screen outside.
      const plate = image(w, h, (x, y) => {
        const i = y * w + x;
        if (alpha[i] < 0.5) return GREEN;
        const shade = 0.6 + (0.4 * x) / w;
        return [0, 1, 2].map((c) => SKIN[c] * shade + trueW * W[i] * GREEN[c]) as [number, number, number];
      });
      const fit = fitWrap([{ plate, alpha, inside: ones(w, h) }], key, [2, 3, 4, 6])!;
      expect(fit.radius).toBe(trueR);
      expect(fit.strength).toBeGreaterThan(trueW * 0.85);
      expect(fit.strength).toBeLessThan(trueW * 1.15);
      expect(fit.r2).toBeGreaterThan(0.8);
    }
    // No bleed: strength near 0.
    const clean = image(w, h, (x, y) => (alpha[y * w + x] < 0.5 ? GREEN : SKIN));
    expect(fitWrap([{ plate: clean, alpha, inside: ones(w, h) }], key, [3])!.strength).toBeLessThan(0.05);
    // No subject at all: null.
    expect(fitWrap([{ plate: image(w, h, () => GREEN), alpha: new Float32Array(w * h), inside: ones(w, h) }], key, [3])).toBeNull();
  });

  it("picks a radius a layer's opacity can reach when the best fit would need over 100%", () => {
    const w = 90;
    const h = 90;
    const alpha = disc(w, h, 45, 45, 30);
    const W2 = wrapMapOf(alpha, w, h, 2);
    const plate = image(w, h, (x, y) => {
      const i = y * w + x;
      if (alpha[i] < 0.5) return GREEN;
      return [0, 1, 2].map((c) => SKIN[c] + 1.5 * W2[i] * GREEN[c]) as [number, number, number];
    });
    const fit = fitWrap([{ plate, alpha, inside: ones(w, h) }], keyOf(GREEN), [2, 3, 4, 6])!;
    expect(fit.per_radius.find((p) => p.radius === 2)!.strength).toBeGreaterThan(1.1);
    expect(fit.radius).toBeGreaterThan(2);
    expect(fit.strength).toBeLessThanOrEqual(1);
  });

  it("says how completely the comp swapped the old screen in the edge for the new one", () => {
    const w = 90;
    const h = 90;
    const alpha = disc(w, h, 45, 45, 30);
    const W = wrapMapOf(alpha, w, h, 3);
    const k = 0.5;
    const NEW: [number, number, number] = [0.5, 0.75, 0.98];
    const plate = image(w, h, (x, y) => {
      const i = y * w + x;
      if (alpha[i] < 0.5) return GREEN;
      return [0, 1, 2].map((c) => SKIN[c] + k * W[i] * GREEN[c]) as [number, number, number];
    });
    const comp = (swap: number) =>
      image(w, h, (x, y) => {
        const i = y * w + x;
        if (alpha[i] < 0.5) return NEW;
        return [0, 1, 2].map((c) => SKIN[c] + k * W[i] * GREEN[c] + swap * k * W[i] * (NEW[c] - GREEN[c])) as [number, number, number];
      });
    const full = swapCheck(plate, comp(1), alpha, ones(w, h), keyOf(GREEN), 3)!;
    expect(full.swapped_pct).toBeGreaterThan(85);
    expect(full.swapped_pct).toBeLessThan(115);
    expect(swapCheck(plate, comp(0), alpha, ones(w, h), keyOf(GREEN), 3)!.swapped_pct).toBeLessThan(10);
    expect(swapCheck(plate, comp(0.5), alpha, ones(w, h), keyOf(GREEN), 3)!.swapped_pct).toBeGreaterThan(35);
  });

  it("judges the finished key on the plate's sure pixels", () => {
    const w = 20;
    const h = 10;
    const plate = image(w, h, (x) => (x < 10 ? GREEN : SKIN));
    const screen = new Uint8Array(w * h).map((_, i) => (i % w < 10 ? 1 : 0));
    const fg = new Uint8Array(w * h).map((_, i) => (i % w >= 10 ? 1 : 0));
    const good = image(w, h, (x) => (x < 10 ? [0, 0, 0, 0] : [...SKIN, 1]));
    const q = keyQuality([{ plate, keyed: good, screen, fg }]);
    expect(q).toMatchObject({ fg_see_through_pct: 0, screen_left_p999: 0, fg_colour_shift_levels: 0 });
    const thin = image(w, h, (x) => (x < 10 ? [0, 0, 0, 0.2] : [SKIN[0], SKIN[1] + 0.04, SKIN[2], x < 15 ? 0.9 : 1]));
    const q2 = keyQuality([{ plate, keyed: thin, screen, fg }]);
    expect(q2.fg_see_through_pct).toBe(50);
    expect(q2.screen_left_p999).toBeCloseTo(0.2, 2);
    expect(q2.fg_colour_shift_levels).toBeGreaterThan(2);
  });

  it("measures corner speed as the picture shows it, and the masks and boxes", () => {
    const frames = [0, 1, 2, 3].map((k) => ({ time: k / 24, corners: [[10 + k * 2, 5], [50 + k * 2, 5], [50 + k * 2, 30 + k * 4], [10 + k * 2, 30]] as Array<[number, number]> }));
    const sp = cornerSpeed(frames, 1.5);
    expect(sp.max).toBeCloseTo(5, 3); // 3 px of x at pixel aspect 1.5 and 4 px of y
    expect(sp.frames).toBe(3);
    expect(cornerSpeed(frames.slice(0, 1), 1).max).toBe(0);
    const m = new Uint8Array(100);
    for (let y = 3; y < 7; y++) for (let x = 3; x < 7; x++) m[y * 10 + x] = 1;
    expect(erode(m, 10, 10, 1).reduce((s, v) => s + v, 0)).toBe(4);
    expect(dilate(m, 10, 10, 1).reduce((s, v) => s + v, 0)).toBe(36);
    expect(maskBox(m, 10, 10, 1)).toEqual({ x: 2, y: 2, w: 6, h: 6 });
    expect(maskBox(new Uint8Array(100), 10, 10, 1)).toBeNull();
    expect(Array.from(resizeMask(m, 10, 10, 5, 5))).toHaveLength(25);
    const img = image(10, 10, (x, y) => [x / 10, y / 10, 0, (m[y * 10 + x] ? 1 : 0)]);
    expect(maskFromAlpha(img).reduce((s, v) => s + v, 0)).toBe(16);
    expect(alphaOf(img)[33]).toBe(1);
    const c = cropImage(img, 2, 3, 4, 2);
    expect([c.width, c.height, c.data[0]]).toEqual([4, 2, Math.round(0.2 * 255)]);
    const box = edgeBox(alphaOf(img), ones(10, 10), 10, 10, 6)!;
    expect(box.size).toBe(6);
  });
});

// ---------- planning and receipts ----------

describe("plain (black-and-white) markers", () => {
  const w = 160;
  const h = 120;
  const k = keyOf(GREEN);
  // A screen seen in perspective (the insert's pin quad), and a black-and-white checker marker in each corner and the middle.
  const quad: Array<[number, number]> = [
    [20, 14],
    [142, 20],
    [16, 104],
    [146, 98],
  ];
  const toFrame = unitToQuad(quad)!;
  const marks = [
    [0.12, 0.15],
    [0.88, 0.15],
    [0.5, 0.5],
    [0.12, 0.85],
    [0.88, 0.85],
  ];
  const R = 0.055;
  // The plate: green, the checkers drawn in the screen's own plane, and a fingertip (skin) over the middle one's left half.
  const plate = (finger: boolean) => {
    return image(w, h, (x, y) => {
      if (finger && Math.hypot(x - 72, y - 60) < 9) return SKIN;
      // Each marker as an ellipse in the frame (the pin's map is near affine over a marker this small).
      for (const [mu, mv] of marks) {
        const c = applyFwd(mu, mv);
        const ex = applyFwd(mu + R, mv);
        const ey = applyFwd(mu, mv + R);
        const ax = [ex[0] - c[0], ex[1] - c[1]];
        const ay = [ey[0] - c[0], ey[1] - c[1]];
        const dx = x + 0.5 - c[0];
        const dy = y + 0.5 - c[1];
        const den = ax[0] * ay[1] - ax[1] * ay[0];
        const a = (dx * ay[1] - dy * ay[0]) / den;
        const b = (ax[0] * dy - ax[1] * dx) / den;
        if (a * a + b * b <= 1) return (a >= 0) === (b >= 0) ? [0.04, 0.04, 0.05] : [0.93, 0.93, 0.92];
      }
      return GREEN;
    });
  };
  const applyFwd = (u: number, v: number) => {
    const H = toFrame;
    const X = H[0] * u + H[1] * v + H[2];
    const Y = H[3] * u + H[4] * v + H[5];
    const W = H[6] * u + H[7] * v + H[8];
    return [X / W, Y / W];
  };

  it("finds them in the screen's own plane, with their clean look", () => {
    const found = findPlainMarkers([{ img: plate(false), inside: ones(w, h), toFrame }, { img: plate(false), inside: ones(w, h), toFrame }, { img: plate(true), inside: ones(w, h), toFrame }], k);
    expect(found).toHaveLength(5);
    for (const [mu, mv] of marks) expect(found.some((m) => Math.hypot(m.u - mu, m.v - mv) < 0.02)).toBe(true);
    // The middle one, half covered on one frame of three, is still found.
    const mid = found.find((m) => Math.hypot(m.u - 0.5, m.v - 0.5) < 0.02)!;
    expect(mid.seen).toBeGreaterThanOrEqual(2);
  });

  it("keeps a marker hidden behind a subject on some frames, and drops a glint whose place shows the clean screen on another", () => {
    // Frames 1-2: the markers. Frame 3: the middle marker under skin, and the top-left one gone: its place is clean green.
    // The inverse map and the clean plate once, not per pixel (per pixel this test took over a minute).
    const q = invertH(toFrame)!;
    const p = plate(false);
    const third = image(w, h, (x, y) => {
      const u = q[0] * (x + 0.5) + q[1] * (y + 0.5) + q[2];
      const v = q[3] * (x + 0.5) + q[4] * (y + 0.5) + q[5];
      const ww = q[6] * (x + 0.5) + q[7] * (y + 0.5) + q[8];
      if (Math.hypot(u / ww - 0.5, v / ww - 0.5) < 1.6 * R) return SKIN;
      if (Math.hypot(u / ww - 0.12, v / ww - 0.15) < 1.6 * R) return GREEN;
      const i = (y * w + x) * 4;
      return [p.data[i] / 255, p.data[i + 1] / 255, p.data[i + 2] / 255];
    });
    const found = findPlainMarkers([{ img: plate(false), inside: ones(w, h), toFrame }, { img: plate(false), inside: ones(w, h), toFrame }, { img: third, inside: ones(w, h), toFrame }], k);
    expect(found.some((m) => Math.hypot(m.u - 0.5, m.v - 0.5) < 0.02)).toBe(true);
    expect(found.some((m) => Math.hypot(m.u - 0.12, m.v - 0.15) < 0.02)).toBe(false);
    expect(found).toHaveLength(4);
    // Seen on four frames and its place screen on one (a frame blurred as the screen is lifted away): a marker still.
    const many = [plate(false), plate(false), plate(false), plate(false), third].map((img) => ({ img, inside: ones(w, h), toFrame }));
    expect(findPlainMarkers(many, k).some((m) => Math.hypot(m.u - 0.12, m.v - 0.15) < 0.02)).toBe(true);
  });

  it("finds black crosses tinted by the screen's glow (a tablet's + markers)", () => {
    const q = invertH(toFrame)!;
    const cross = image(w, h, (x, y) => {
      const ww = q[6] * (x + 0.5) + q[7] * (y + 0.5) + q[8];
      const u = (q[0] * (x + 0.5) + q[1] * (y + 0.5) + q[2]) / ww;
      const v = (q[3] * (x + 0.5) + q[4] * (y + 0.5) + q[5]) / ww;
      for (const [mu, mv] of marks) {
        const du = Math.abs(u - mu);
        const dv = Math.abs(v - mv);
        if ((du < R && dv < 0.25 * R) || (dv < R && du < 0.25 * R)) return [0.07, 0.15, 0.07];
      }
      return GREEN;
    });
    const found = findPlainMarkers([{ img: cross, inside: ones(w, h), toFrame }, { img: cross, inside: ones(w, h), toFrame }, { img: cross, inside: ones(w, h), toFrame }], k);
    expect(found).toHaveLength(5);
    for (const [mu, mv] of marks) expect(found.some((m) => Math.hypot(m.u - mu, m.v - mv) < 0.02)).toBe(true);
  });

  it("holds out the markers' own pixels and keeps a finger over one, with its edge", () => {
    const found = findPlainMarkers([{ img: plate(false), inside: ones(w, h), toFrame }, { img: plate(false), inside: ones(w, h), toFrame }], k);
    const img = plate(true);
    const ho = plainMarkerHoldout(img, toFrame, found, k);
    // Inside a quarter of a corner marker (not on its crossing, where a pixel is half black, half white).
    const c = applyFwd(0.12 + 0.5 * R, 0.15 + 0.5 * R);
    expect(ho.alpha[Math.floor(c[1]) * w + Math.floor(c[0])]).toBe(255);
    // The finger over the middle marker stays (and its rim), the marker's uncovered right half goes.
    expect(ho.alpha[60 * w + 72]).toBe(0);
    expect(ho.alpha[60 * w + 64]).toBe(0);
    const mid = applyFwd(0.5 + 0.6 * R, 0.5 + 0.4 * R);
    expect(ho.alpha[Math.floor(mid[1]) * w + Math.floor(mid[0])]).toBe(255);
    expect(ho.kept).toBeGreaterThan(0);
    // Nothing outside the markers' disks.
    expect(ho.alpha[60 * w + 120]).toBe(0);
    // A coloured marker or a hand is not a plain marker: none on a plain green screen with a skin blob.
    expect(findPlainMarkers([{ img: image(w, h, (x, y) => (Math.hypot(x - 80, y - 60) < 8 ? SKIN : GREEN)), inside: ones(w, h), toFrame }], k)).toHaveLength(0);
  });
});

describe("plain markers' hold-out on real footage: pins off, a lens's fringe, hair beside them, the screen's edge", () => {
  const w = 160;
  const h = 160;
  const k = keyOf(GREEN);
  // The screen inset in the frame with a bezel round it, square: u = (x - 20) / 120, v = (y - 20) / 120.
  const toFrame = unitToQuad([
    [20, 20],
    [140, 20],
    [20, 140],
    [140, 140],
  ])!;
  const inside = new Uint8Array(w * h);
  for (let y = 20; y < 140; y++) for (let x = 20; x < 140; x++) inside[y * w + x] = 1;
  const R = 0.12;
  const BEZEL: [number, number, number] = [0.16, 0.16, 0.16];
  const HAIR: [number, number, number] = [0.13, 0.1, 0.08];
  // A lens's fringe on a checker's inner edges: a blue grey, a colour of its own taken alone.
  const FRINGE: [number, number, number] = [0.35, 0.45, 0.55];
  /** Checkers at marks; the whole picture moved by dx, dy px against the pins; a fringe; a lock of hair beside each. */
  const scene = (marks: Array<[number, number]>, o: { dx?: number; dy?: number; fringe?: boolean; hair?: boolean } = {}) =>
    image(w, h, (x, y) => {
      const u = (x + 0.5 - (o.dx ?? 0) - 20) / 120;
      const v = (y + 0.5 - (o.dy ?? 0) - 20) / 120;
      if (u < 0 || u > 1 || v < 0 || v > 1) return BEZEL;
      for (const [mu, mv] of marks) {
        const a = (u - mu) / R;
        const b = (v - mv) / R;
        if (o.hair && Math.hypot(a - 1.22, b) < 0.1) return HAIR;
        if (Math.hypot(a, b) > 1) continue;
        if (o.fringe && (Math.abs(a) < 0.05 || Math.abs(b) < 0.05)) return FRINGE;
        return (a >= 0) === (b >= 0) ? [0.04, 0.04, 0.05] : [0.93, 0.93, 0.92];
      }
      return GREEN;
    });
  const marks: Array<[number, number]> = [
    [0.3, 0.3],
    [0.7, 0.7],
  ];
  const find = (imgs: RgbaImage[]) => findPlainMarkers(imgs.map((img) => ({ img, inside, toFrame })), k);
  /** The frame pixel at a marker's local (a, b) (radii), the picture moved by dx, dy. */
  const px = (mu: number, mv: number, a: number, b: number, dx = 0, dy = 0) => Math.floor(20 + 120 * (mv + b * R) + dy) * w + Math.floor(20 + 120 * (mu + a * R) + dx);

  it("takes markers given by place, where the search would miss them, and holds them out", () => {
    const frames3 = [scene(marks), scene(marks), scene(marks)].map((img) => ({ img, inside, toFrame }));
    const given = findPlainMarkers(frames3, k, [{ u: 0.3, v: 0.3, r: 1.1 * R }]);
    expect(given).toHaveLength(1);
    expect(Math.hypot(given[0].u - 0.3, given[0].v - 0.3)).toBeLessThan(1e-9);
    const ho = plainMarkerHoldout(scene(marks), toFrame, given, k);
    expect(ho.px).toBeGreaterThan(0);
    expect(ho.alpha[px(0.3, 0.3, -0.1, 0.5)]).toBe(255);
    // The other marker, not given, is left alone.
    expect(ho.alpha[px(0.7, 0.7, -0.1, 0.5)]).toBe(0);
  });

  it("follows a marker given by place out to its own print when its radius is given too small", () => {
    const frames3 = [scene(marks), scene(marks), scene(marks)].map((img) => ({ img, inside, toFrame }));
    // Given at 0.6 of its reach: its print ran past 1.3 radii, was taken for something joined to it, and dropped.
    const given = findPlainMarkers(frames3, k, [{ u: 0.3, v: 0.3, r: 0.6 * R }]);
    expect(given).toHaveLength(1);
    expect(given[0].r).toBeGreaterThan(0.95 * R);
    expect(given[0].r).toBeLessThan(1.1 * R);
    const ho = plainMarkerHoldout(scene(marks), toFrame, given, k);
    // The whole print held out, not only its middle; the other marker, not given, left alone.
    expect(ho.alpha[px(0.3, 0.3, -0.1, 0.5)]).toBe(255);
    expect(ho.alpha[px(0.3, 0.3, 0.6, -0.6)]).toBe(255);
    expect(ho.alpha[px(0.7, 0.7, -0.1, 0.5)]).toBe(0);
  });

  it("holds a marker out where it is on a frame whose pins are a few px off", () => {
    const found = find([scene(marks), scene(marks), scene(marks)]);
    expect(found).toHaveLength(2);
    const still = plainMarkerHoldout(scene(marks), toFrame, found, k);
    const off = plainMarkerHoldout(scene(marks, { dx: 3, dy: -2 }), toFrame, found, k);
    expect(off.shifts).toEqual([
      [3, -2],
      [3, -2],
    ]);
    expect(off.px).toBeGreaterThanOrEqual(0.97 * still.px);
    expect(off.kept).toBe(0);
    // Just inside a white quarter's inner edge, where the pins put the black one.
    expect(off.alpha[px(0.3, 0.3, -0.1, 0.5, 3, -2)]).toBe(255);
  });

  it("holds out a marker smeared by a fast move, matched against its clean look smeared the same way", () => {
    const found = find([scene(marks), scene(marks), scene(marks)]);
    // The screen moved 10 px right while the shutter was open: the frame is the average of the picture along it.
    const shots = Array.from({ length: 11 }, (_, k) => scene(marks, { dx: k - 5 }));
    const smear: RgbaImage = { width: w, height: h, data: new Uint8Array(w * h * 4) };
    for (let i = 0; i < w * h * 4; i++) smear.data[i] = Math.round(shots.reduce((a2, s2) => a2 + s2.data[i], 0) / shots.length);
    const shift = (dx: number): Mat3 => {
      const T: Mat3 = [1, 0, dx, 0, 1, 0, 0, 0, 1];
      const H2 = toFrame;
      const out = new Array(9).fill(0) as unknown as Mat3;
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let q = 0; q < 3; q++) (out as number[])[r * 3 + c] += T[r * 3 + q] * H2[q * 3 + c];
      return out;
    };
    const still = plainMarkerHoldout(scene(marks), toFrame, found, k);
    const sharp = plainMarkerHoldout(smear, toFrame, found, k);
    const smeared = plainMarkerHoldout(smear, toFrame, found, k, { open: shift(-5), close: shift(5) });
    // Matched sharp, the smear's ends past the sharp print are taken for something in front and stay as dark streaks;
    // matched against the clean look smeared the same way, the whole smear goes.
    expect(sharp.alpha[px(0.3, 0.3, 1.0, 0, 4, 0)]).toBe(0);
    expect(smeared.alpha[px(0.3, 0.3, 1.0, 0, 4, 0)]).toBe(255);
    expect(smeared.px).toBeGreaterThan(1.25 * sharp.px);
    expect(smeared.kept).toBe(0);
    expect(still.px).toBeGreaterThan(0);
  });

  it("holds out a lens's tinted fringe on a checker's inner edges with the rest of it", () => {
    const imgs = [0, 1, 2].map(() => scene(marks, { fringe: true }));
    const found = find(imgs);
    expect(found).toHaveLength(2);
    const ho = plainMarkerHoldout(imgs[0], toFrame, found, k);
    for (const [mu, mv] of marks) {
      for (const [a, b] of [
        [0.02, 0.5],
        [0.02, -0.5],
        [0.5, 0.02],
        [-0.5, 0.02],
      ]) {
        expect(ho.alpha[px(mu, mv, a, b)]).toBe(255);
      }
    }
    expect(ho.kept).toBe(0);
  });

  it("never holds out what stood beside a marker on every frame it was seen on (hair): its clean look there is not known", () => {
    const imgs = [0, 1, 2].map(() => scene(marks, { hair: true }));
    const found = find(imgs);
    expect(found).toHaveLength(2);
    const ho = plainMarkerHoldout(imgs[0], toFrame, found, k);
    for (const [mu, mv] of marks) {
      expect(ho.alpha[px(mu, mv, 1.22, 0.02)]).toBe(0);
      // The checker itself still goes.
      expect(ho.alpha[px(mu, mv, 0.5, 0.5)]).toBe(255);
    }
    const m = found[0];
    expect(m.known.some((v) => v === 0)).toBe(true);
    expect(m.known.filter((v) => v === 1).length).toBeGreaterThan(0.9 * m.known.length);
  });

  it("finds a corner cross joined to the bezel at the others' size, and holds out its print, not the bezel", () => {
    const crosses: Array<[number, number]> = [
      [0.15, 0.15],
      [0.85, 0.15],
      [0.5, 0.5],
      [0.15, 0.85],
      [0.85, 0.85],
    ];
    const C = 0.08;
    // The pins' quad takes in a strip of the bezel along the top-right corner, and that cross's arm runs into it.
    const inStrip = (u: number, v: number) => u > 0.93 && v < 0.3;
    const img = image(w, h, (x, y) => {
      const u = (x + 0.5 - 20) / 120;
      const v = (y + 0.5 - 20) / 120;
      if (u < 0 || u > 1 || v < 0 || v > 1) return BEZEL;
      if (inStrip(u, v)) return [0.08, 0.08, 0.08];
      for (const [mu, mv] of crosses) {
        const du = Math.abs(u - mu);
        const dv = Math.abs(v - mv);
        if ((du <= C && dv < 0.2 * C) || (dv <= C && du < 0.2 * C)) return [0.05, 0.05, 0.05];
      }
      return GREEN;
    });
    const found = find([img, img, img]);
    expect(found).toHaveLength(5);
    const sizes = found.map((m) => m.r).sort((a, b) => a - b);
    expect(sizes[4]).toBeLessThan(1.3 * sizes[2]);
    expect(found.some((m) => Math.abs(m.u - 0.85) < 0.02 && Math.abs(m.v - 0.15) < 0.02)).toBe(true);
    const ho = plainMarkerHoldout(img, toFrame, found, k);
    let strip = 0;
    let held = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!inStrip((x + 0.5 - 20) / 120, (y + 0.5 - 20) / 120) || x >= 140 || y < 20) continue;
        strip++;
        if (ho.alpha[y * w + x]) held++;
      }
    }
    expect(held).toBeLessThan(0.1 * strip);
    // The cross itself goes, arm and all.
    expect(ho.alpha[Math.floor(20 + 120 * 0.15) * w + Math.floor(20 + 120 * (0.85 + 0.6 * C))]).toBe(255);
  });

  it("paints a held-out marker with the screen round it, a glare's gradient included, not the subject beside it", () => {
    const w2 = 80;
    const h2 = 60;
    // The screen pales to the right (a glare's haze); a subject (skin) stands just left of the marker.
    const screenAt = (x: number): [number, number, number] => [0.38 + (0.5 * x) / w2, 0.71 + (0.25 * x) / w2, 0.22 + (0.6 * x) / w2];
    const hole = (x: number, y: number) => Math.hypot(x - 40, y - 30) < 10;
    const img = image(w2, h2, (x, y) => (x < 26 && Math.abs(y - 30) < 12 ? SKIN : hole(x, y) ? [0.9, 0.9, 0.9] : screenAt(x + 0.5)));
    const held = new Uint8Array(w2 * h2);
    for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) if (hole(x, y)) held[y * w2 + x] = 255;
    const paint = plainMarkerPaint(img, held, k);
    const at = (x: number, y: number) => Array.from(paint.slice((y * w2 + x) * 4, (y * w2 + x) * 4 + 4));
    for (const x of [33, 40, 47]) {
      const p = at(x, 30);
      expect(p[3]).toBe(255);
      screenAt(x + 0.5).forEach((v, c) => expect(Math.abs(p[c] / 255 - v)).toBeLessThan(0.05));
    }
    expect(at(5, 5)[3]).toBe(0);
    expect(at(20, 30)[3]).toBe(0);
  });

  it("keeps a white door frame crossing a checker whole, over its white quarter too", () => {
    const found = find([scene(marks), scene(marks), scene(marks)]);
    expect(found).toHaveLength(2);
    // A blurred white bar down the frame over the first checker's right half: it mismatches the black quarter only.
    const bar = (x: number) => x >= 20 + 120 * 0.315 && x < 20 + 120 * 0.385;
    const clean = scene(marks);
    const door = image(w, h, (x, y) => {
      if (bar(x)) return [0.94, 0.94, 0.93];
      const i = (y * w + x) * 4;
      return [clean.data[i] / 255, clean.data[i + 1] / 255, clean.data[i + 2] / 255];
    });
    const ho = plainMarkerHoldout(door, toFrame, found, k);
    let held = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (bar(x) && ho.alpha[y * w + x]) held++;
    expect(held).toBe(0);
    // The other checker still goes.
    expect(ho.alpha[px(0.7, 0.7, 0.5, 0.5)]).toBe(255);
  });

  it("takes no plain blob for a marker when its shape runs on past it and no marker stands clear (background along a phone's edge)", () => {
    const strip = image(w, h, (x, y) => {
      const u = (x + 0.5 - 20) / 120;
      const v = (y + 0.5 - 20) / 120;
      if (u < 0 || u > 1 || v < 0 || v > 1) return BEZEL;
      return u > 0.48 && u < 0.52 && v > 0.25 && v < 0.75 ? [0.95, 0.95, 0.95] : GREEN;
    });
    expect(find([strip, strip, strip])).toHaveLength(0);
  });

  it("holds nothing out off the screen, near a marker by its edge", () => {
    const edge: Array<[number, number]> = [
      [0.14, 0.5],
      [0.7, 0.3],
      [0.7, 0.7],
    ];
    const imgs = [0, 1, 2].map(() => scene(edge));
    const found = find(imgs);
    expect(found.some((m) => Math.abs(m.u - 0.14) < 0.02)).toBe(true);
    const ho = plainMarkerHoldout(imgs[0], toFrame, found, k);
    for (let y = 0; y < h; y++) for (let x = 0; x < 20; x++) expect(ho.alpha[y * w + x]).toBe(0);
    expect(ho.alpha[px(0.14, 0.5, 0.5, 0.5)]).toBe(255);
  });
});

describe("ae_screen_foreground planning", () => {
  it("plans frames inside the insert's span, snapped", () => {
    // Spread over the span less its last frame (1.9583 s), snapped to 1/24 s: the frame times themselves, not rounded
    // (1.2083 s is 33 µs before frame 29 starts, where footage shows frame 28).
    expect(planTimes(undefined, { start: 0, end: 2 }, 24, 4)).toEqual([6, 18, 29, 41].map((k) => k / 24));
    expect(planTimes([0.51, 3, 0.51], { start: 0, end: 2 }, 24, 4)).toEqual([0.5]);
    expect(planTimes([5], { start: 0, end: 2 }, 24, 4)).toEqual([]);
    // An insert cut half a frame before its first key (frame 10 at 10 fps) and after its last (frame 20), as
    // ae_screen_replace cuts one under motion blur: it shows frames 10 to 20, the last one included.
    expect(planTimes([2], { start: 0.95, end: 2.05 }, 10, 4)).toEqual([2]);
    expect(planTimes(undefined, { start: 0.95, end: 2.05 }, 10, 2)).toEqual([1.3, 1.8]);
  });

  it("carries the pin's corners into the comp with the layer's Position, Anchor Point, Scale and Rotation", () => {
    const c = [[20, 15], [140, 15], [20, 105], [140, 105]];
    // A transform_pin insert: the pin as it is, the layer turned 12 degrees and grown 6% about its anchor.
    const q = pinQuad({ t: 0, c, p: [500, 300], a: [80, 60], s: [106, 106], r: 12 }, {}, 1, 1);
    const M = layerMatrix({ anchor: [80, 60], position: [500, 300], scale_pct: [106, 106], rotation_deg: 12 });
    c.forEach((p, i) => {
      const e = applyH(M, p as [number, number])!;
      expect(q[i][0]).toBeCloseTo(e[0], 6);
      expect(q[i][1]).toBeCloseTo(e[1], 6);
    });
    // A frame without its own values takes the layer's; unturned, a non-square source in a non-square comp as before.
    const still = pinQuad({ t: 0, c, p: [80, 60] }, { anchor: [80, 60], scale: [50, 100], rotation: 0 }, 2, 1.5);
    expect(still[0][0]).toBeCloseTo(80 + ((20 - 80) * 0.5 * 2) / 1.5, 9);
    expect(still[0][1]).toBeCloseTo(60 + (15 - 60), 9);
  });

  const comp = { id: 1, name: "c", width: 100, height: 100, pixel_aspect: 1, fps: 24, duration: 4, motion_blur: false, shutter_angle: 180, shutter_phase: 0 };
  const insert = (o: Record<string, unknown>) => ({ index: 1, id: 2, name: "x INSERT", locked: false, enabled: true, in_point: 0, out_point: 4, source_kind: "comp", source_pixel_aspect: 1, motion_blur: false, opacity_keyed: false, effects: [], pin: "CC Power Pin", force_mb: null, frames: [], frames_truncated: false, ...o }) as any;

  it("adds CC Force Motion Blur, centred, to a moving insert that has none; leaves a still one", () => {
    const moving = planInsertMb("auto", { comp, insert: insert({}) }, { max: 5.5, at: 5.6 });
    expect(moving.set).toEqual({ angle: 180, phase: -90 });
    expect(moving.note).toMatch(/5\.5 px a frame/);
    expect(moving.note).toMatch(/camera blurs/);
    expect(planInsertMb("auto", { comp, insert: insert({}) }, { max: 1, at: 0 }).set).toBeNull();
    expect(planInsertMb("keep", { comp, insert: insert({}) }, { max: 9, at: 0 }).set).toBeNull();
  });

  it("centres a CC Force Motion Blur that runs ahead of the track, and leaves a centred one", () => {
    const ahead = planInsertMb("auto", { comp, insert: insert({ force_mb: { enabled: true, override: 1, angle: 180, phase: 0 } }) }, { max: 5.55, at: 1 });
    expect(ahead.set).toEqual({ angle: 180, phase: -90 });
    expect(ahead.note).toMatch(/1\.39 px/);
    expect(planInsertMb("auto", { comp, insert: insert({ force_mb: { enabled: true, override: 1, angle: 180, phase: -90 } }) }, { max: 5, at: 1 }).set).toBeNull();
    // The comp's own angle is used.
    const wide = planInsertMb("auto", { comp: { ...comp, shutter_angle: 270 }, insert: insert({}) }, { max: 4, at: 1 });
    expect(wide.set).toEqual({ angle: 270, phase: -135 });
    // Layer motion blur: only a note when the comp's phase is not centred.
    const layerMb = planInsertMb("auto", { comp: { ...comp, motion_blur: true }, insert: insert({ motion_blur: true }) }, { max: 4, at: 1 });
    expect(layerMb.set).toBeNull();
    expect(layerMb.note).toMatch(/comp's shutter phase 0/);
  });

  const layer = (id: number, index: number, o: Record<string, unknown> = {}) => ({ index, id, name: `L${id}`, enabled: true, blending_mode: "normal", matte_id: null, matte_type: "none", opacity: 100, source_id: null, effects: [], ...o }) as any;
  const parts = { comps: { key: 50, area: 51, wrap: 52 }, layers: { wrap_in: { index: 1, id: 11 }, wrap_out: { index: 2, id: 12 }, wrap: { index: 3, id: 13 }, key: { index: 4, id: 14 }, area: { index: 5, id: 15 }, insert: { index: 6, id: 16 } } };
  const goodRead = () => ({
    layers: {
      wrap_in: layer(11, 1, { blending_mode: "add", matte_id: 13, matte_type: "luma", opacity: 0, effects: [{ match: "ADBE Box Blur2", enabled: true, params: { "ADBE Box Blur2-0001": 8 } }] }),
      wrap_out: layer(12, 2, { blending_mode: "subtract", matte_id: 13, matte_type: "luma", opacity: 0, effects: [{ match: "ADBE Fill", enabled: true, params: { "ADBE Fill-0002": [0.38, 0.71, 0.22, 1] } }, { match: "ADBE Box Blur2", enabled: true, params: { "ADBE Box Blur2-0001": 8 } }] }),
      wrap: layer(13, 3, { enabled: false }),
      key: layer(14, 4, { matte_id: 15, matte_type: "alpha" }),
      area: layer(15, 5, { enabled: false }),
      insert: layer(16, 6, { effects: [{ match: "CC Force Motion Blur", enabled: true, params: { "CC Force Motion Blur-0003": 180, "CC Force Motion Blur-0005": -90 } }] }),
    },
    inner: {
      key: layer(20, 1, { effects: [{ match: "Keylight 906", enabled: true, params: { "Keylight 906-0019": 2, "Keylight 906-0004": [0.38, 0.71, 0.22, 1], "Keylight 906-0012": 24, "Keylight 906-0013": 83.5 } }] }),
      area: layer(21, 1, { effects: [{ match: "ADBE Minimax", enabled: true, params: { "ADBE Minimax-0002": 6, "ADBE Minimax-0003": 2 } }] }),
      wrap: [layer(22, 1, { name: "alpha", blending_mode: "multiply" }), layer(23, 2, { effects: [{ match: "ADBE Invert", enabled: true, params: {} }, { match: "ADBE Box Blur2", enabled: true, params: { "ADBE Box Blur2-0001": 3 } }] })],
    },
    order: [11, 12, 13, 14, 15, 16],
    comps: { key: { id: 50 }, area: { id: 51 }, wrap: { id: 52 } },
  });

  it("checks the built structure and catches what did not stick", () => {
    expect(structureMismatches(goodRead() as any, parts, 6)).toEqual([]);
    const bad = goodRead() as any;
    bad.layers.key.matte_type = "luma";
    bad.layers.wrap_out.blending_mode = "normal";
    bad.layers.wrap.enabled = true;
    bad.inner.area.effects[0].params["ADBE Minimax-0002"] = 2;
    const m = structureMismatches(bad, parts, 6).map((x) => x.path);
    expect(m).toEqual(expect.arrayContaining(["key.matte", "wrap_out.blending_mode", "mattes.enabled", "area.grow_px"]));
    const swapped = goodRead() as any;
    swapped.layers.key.index = 2;
    swapped.layers.wrap_out.index = 4;
    expect(structureMismatches(swapped, parts, 6).map((x) => x.path)).toContain("order");
    const missing = goodRead() as any;
    missing.layers.area = null;
    expect(structureMismatches(missing, parts, 6).map((x) => x.path)).toEqual(["layers.area"]);
  });

  it("checks the values a set wrote", () => {
    const plan = { keylight: { colour: [0.38, 0.71, 0.22], clip_black: 24, clip_white: 83.5 }, wrap: { opacity: 0, colour: [0.38, 0.71, 0.22], map_radius: 3, light_radius: 8 }, grow_px: 6, insert_mb: { angle: 180, phase: -90 } };
    expect(setMismatches(goodRead() as any, plan)).toEqual([]);
    const bad = goodRead() as any;
    bad.inner.key.effects[0].params["Keylight 906-0013"] = 100;
    bad.layers.wrap_in.opacity = 50;
    bad.layers.insert.effects[0].params["CC Force Motion Blur-0005"] = 0;
    expect(setMismatches(bad, plan).map((x) => x.path)).toEqual(expect.arrayContaining(["keylight.clip_white", "wrap_in.opacity", "insert.force_mb.phase"]));
  });

  it("validates its arguments", () => {
    const base = { comp_id: 1, insert: { name: "x INSERT" }, expect: { project_path: "<unsaved>" } };
    expect(AeScreenForegroundSchema.safeParse(base).success).toBe(true);
    expect(AeScreenForegroundSchema.parse(base)).toMatchObject({ wrap: "auto", insert_motion_blur: "auto", remove: false, max_samples: 8 });
    expect(AeScreenForegroundSchema.safeParse({ ...base, wrap: 1.5 }).success).toBe(false);
    expect(AeScreenForegroundSchema.safeParse({ ...base, screen_colour: [0, 1] }).success).toBe(false);
    expect(AeScreenForegroundSchema.safeParse({ ...base, expect: undefined }).success).toBe(false);
  });
});

// ---------- screenfg.jsx against the fake AE ----------

const P1 = (name: string, matchName: string, v: number) => new FakeProperty(name, matchName, PropertyValueType.OneD, v);
const P2 = (name: string, matchName: string, v: number[]) => new FakeProperty(name, matchName, PropertyValueType.TwoD, v);
const PC = (name: string, matchName: string, v: number[]) => new FakeProperty(name, matchName, PropertyValueType.COLOR, v);

function makeEffect(matchName: string, fail: Set<string>): FakeGroup {
  if (fail.has(matchName)) throw new Error(`Can not add property ${matchName}`);
  const params: Record<string, FakeProperty[]> = {
    "Keylight 906": [P1("View", "Keylight 906-0002", 11), PC("Screen Colour", "Keylight 906-0004", [0, 0, 0, 1]), P1("Clip Black", "Keylight 906-0012", 0), P1("Clip White", "Keylight 906-0013", 100), P1("Replace Method", "Keylight 906-0019", 4)],
    "ADBE Shift Channels": [1, 2, 3, 4].map((v) => P1(`ch${v}`, `ADBE Shift Channels-000${v}`, v)),
    "ADBE Invert": [P1("Channel", "ADBE Invert-0001", 1)],
    "ADBE Box Blur2": [P1("Blur Radius", "ADBE Box Blur2-0001", 0), P1("Iterations", "ADBE Box Blur2-0002", 3), P1("Repeat Edge Pixels", "ADBE Box Blur2-0004", 1)],
    "ADBE Minimax": [P1("Operation", "ADBE Minimax-0001", 2), P1("Radius", "ADBE Minimax-0002", 0), P1("Channel", "ADBE Minimax-0003", 1)],
    "ADBE Fill": [PC("Color", "ADBE Fill-0002", [1, 0, 0, 1])],
    "CC Force Motion Blur": [P1("Override", "CC Force Motion Blur-0002", 1), P1("Shutter Angle", "CC Force Motion Blur-0003", 180), P1("Shutter Phase", "CC Force Motion Blur-0005", 0)],
    "ADBE Change To Color": [PC("From", "ADBE Change To Color-0001", [1, 0, 0, 1]), PC("To", "ADBE Change To Color-0002", [0, 0, 1, 1]), P1("Change", "ADBE Change To Color-0003", 1), P1("Change By", "ADBE Change To Color-0004", 1), P1("Hue", "ADBE Change To Color-0005", 0.1), P1("Softness", "ADBE Change To Color-0008", 0.5)],
    "CC Power Pin": [P2("Top Left", "CC Power Pin-0002", [0, 0]), P2("Top Right", "CC Power Pin-0003", [100, 0]), P2("Bottom Left", "CC Power Pin-0004", [0, 100]), P2("Bottom Right", "CC Power Pin-0005", [100, 100])],
    "ADBE Pro Levels2": [P1("Input Black", "l1", 0)],
    "ADBE Calculations": [P1("Second Layer", "ADBE Calculations-0006", 0), P1("Second Layer Opacity", "ADBE Calculations-0008", 1)],
  };
  const g = new FakeGroup(matchName, matchName, params[matchName] ?? []);
  (g as any).enabled = true;
  return g;
}

function withEffects(layer: FakeLayer, fail: Set<string>, existing: string[] = []) {
  const fx = layer.property("ADBE Effect Parade") as any;
  const add = (mn: string) => {
    const g = makeEffect(mn, fail) as any;
    g.parentProperty = fx;
    fx.props.push(g);
    Object.defineProperty(g, "propertyIndex", { get: () => fx.props.indexOf(g) + 1 });
    g.remove = () => fx.props.splice(fx.props.indexOf(g), 1);
    g.moveTo = (i: number) => {
      fx.props.splice(fx.props.indexOf(g), 1);
      fx.props.splice(i - 1, 0, g);
    };
    return g;
  };
  fx.addProperty = add;
  for (const mn of existing) add(mn);
  return fx;
}

function fgScene(opts: { fail?: string[] } = {}) {
  const fail = new Set(opts.fail ?? []);
  const project = new FakeProject();
  const wrap = (l: FakeLayer): FakeLayer => {
    withEffects(l, fail);
    (l as any).duplicate = () => {
      const d = new FakeLayer(l.comp, l.name);
      d.source = l.source;
      d.rect = { ...l.rect };
      // Its span and its transform (keys too), as AE's duplicate does.
      Object.assign(d, { startTime: l.startTime, inPoint: l.inPoint, outPoint: l.outPoint });
      for (const n of ["ADBE Anchor Point", "ADBE Position", "ADBE Scale", "ADBE Rotate Z", "ADBE Opacity"]) {
        const from = l.transform(n);
        const to = d.transform(n);
        if (!from || !to) continue;
        to.staticValue = from.staticValue;
        to.keys = from.keys.map((k: any) => ({ ...k }));
      }
      l.comp.stack.splice(l.comp.stack.indexOf(l), 0, d);
      wrap(d);
      // Effects and their values (keys too) are copied, as AE's duplicate does.
      for (const e of (l.property("ADBE Effect Parade") as any).props) {
        const c = (d.property("ADBE Effect Parade") as any).addProperty(e.matchName);
        for (const p of e.props) {
          const q = c.props.find((x: any) => x.matchName === p.matchName);
          if (!q) continue;
          if (p.keys?.length) q.keys = p.keys.map((k: any) => ({ ...k }));
          else q.setValue(p.value);
        }
      }
      return d;
    };
    return l;
  };
  const prep = (c: FakeComp): FakeComp => {
    for (const k of ["add", "addSolid", "addNull"]) {
      const orig = c.layers[k];
      c.layers[k] = (...a: any[]) => wrap(orig(...a));
    }
    return c;
  };
  const comp = prep(project.addComp("Main", 320, 200, 4));
  comp.frameRate = 10;
  (project as any).items = {
    addComp: (name: string, w: number, h: number, pa: number, dur: number, fps: number) => {
      const c = prep(project.addComp(name, w, h, dur));
      c.pixelAspect = pa;
      c.frameRate = fps;
      return c;
    },
  };
  const clip = project.addFootage("Plate.mov", 320, 200);
  const plate = comp.layers.add(clip) as FakeLayer;
  plate.name = "Plate";
  const uiComp = prep(project.addComp("Phone INSERT", 160, 90, 4));
  const ins = comp.layers.add(uiComp) as FakeLayer;
  ins.name = "Phone INSERT";
  const pin = (ins.property("ADBE Effect Parade") as any).addProperty("CC Power Pin");
  const tl = pin.props[0] as FakeProperty;
  tl.setValueAtTime(0, [10, 10]);
  tl.setValueAtTime(1, [16, 18]);
  const hostLoad = () => {
    const h = loadHost(project, ["planar.jsx", "screenfg.jsx"]);
    h.G.BlendingMode = { NORMAL: 5212, ADD: 5220, SUBTRACT: 5248, MULTIPLY: 5216 };
    return h;
  };
  return { project, comp: comp as FakeComp, plate, ins, clip, hostLoad };
}

const names = (c: FakeComp) => c.stack.map((l) => l.name);
const fxList = (l: FakeLayer) => (l.property("ADBE Effect Parade") as any).props.map((g: any) => g.matchName);
const fxOf = (l: FakeLayer, mn: string) => (l.property("ADBE Effect Parade") as any).props.filter((g: any) => g.matchName === mn).pop();
const pv = (l: FakeLayer, mn: string, p: string) => fxOf(l, mn).props.find((x: any) => x.matchName === p).value;

function buildArgs(s: ReturnType<typeof fgScene>, over: Record<string, unknown> = {}) {
  return { comp_id: s.comp.id, mode: "build", name: "Phone", insert: { index: s.ins.index, id: s.ins.id }, plate: { index: s.plate.index, id: s.plate.id }, grow_px: 6, map_radius: 3, light_radius: 8, expect: GUARD, ...over };
}

describe("screenfg.jsx", () => {
  it("reads the insert, its pin's corners on every frame, the plate below it and no earlier parts, changing nothing", () => {
    const s = fgScene();
    const { A, undo } = s.hostLoad();
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.name).toBe("Phone");
    expect(info.plate).toMatchObject({ name: "Plate", source_kind: "footage" });
    expect(info.insert.pin).toBe("CC Power Pin");
    expect(info.insert.frames).toHaveLength(40);
    expect(info.insert.frames[10].c[0]).toEqual([16, 18]);
    expect(info.can_set_track_matte).toBe(true);
    expect(info.has_subtract).toBe(true);
    expect(Object.values(info.existing.layers).every((v) => v === null)).toBe(true);
    expect(undo.begun).toBe(0);
  });

  it("samples the pins on the comp's frames when the insert starts half a frame early (cut to its keys under motion blur)", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    // ae_screen_replace cuts an insert under motion blur from half a frame before its first key (frame 10 at 10 fps) to
    // half a frame after its last (frame 20).
    s.ins.inPoint = 0.95;
    s.ins.outPoint = 2.05;
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    const ts = info.insert.frames.map((f: any) => f.t * 10);
    expect(ts).toHaveLength(11);
    for (const k of ts) expect(Math.abs(k - Math.round(k))).toBeLessThan(1e-9);
    expect([ts[0], ts[10]].map(Math.round)).toEqual([10, 20]);
    // The pin as it is on frame 10 (its key at 1 s), not half way to the frame before.
    expect(info.insert.frames[0].c[0]).toEqual([16, 18]);
  });

  it("reads the project's colour settings: how the wrap blends, and what AE does to an imported PNG", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    Object.assign(s.project, { bitsPerChannel: 16, linearBlending: true, workingSpace: "Rec.709 Gamma 2.4", linearizeWorkingSpace: false });
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.comp).toMatchObject({ bits_per_channel: 16, linear_blending: true, working_space: "Rec.709 Gamma 2.4", linearize_working_space: false });
  });

  it("reads the pins on the first 3000 frames of a longer insert, and says how long it runs", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    s.comp.duration = 400;
    s.ins.outPoint = 400;
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.insert.frames).toHaveLength(3000);
    expect(info.insert.frames_truncated).toBe(true);
    expect(info.insert.span_frames).toBe(4000);
  });

  it("reads the insert's Rotation, Scale and Anchor Point on every frame they change on (transform_pin keys them)", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    const rot = s.ins.transform("ADBE Rotate Z");
    rot.setValueAtTime(0, 0);
    rot.setValueAtTime(1, 10);
    s.ins.transform("ADBE Scale").setValue([90, 90, 100]);
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.insert.frames[5].r).toBeCloseTo(5, 9);
    expect(info.insert.frames[10].r).toBe(10);
    // A Scale that stays is read once, for every frame.
    expect(info.insert.frames[5].s).toBeUndefined();
    expect(info.insert.scale).toEqual([90, 90]);
    expect(info.insert.rotation).toBe(0);
  });

  it("guesses the plate past another screen's insert and its parts (two screens replaced on one plate)", () => {
    const s = fgScene();
    // ae_screen_replace puts each insert just above the plate: the tablet's, replaced second, sits over the phone's.
    const tablet = s.comp.layers.add(s.project.addComp("Tablet INSERT", 160, 90, 4)) as FakeLayer;
    tablet.name = "Tablet INSERT";
    const { A } = s.hostLoad();
    expect(A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Tablet INSERT" } }).plate).toMatchObject({ name: "Plate", id: s.plate.id });
    // The phone keyed first: its wrap layers (copies of its insert), WRAP, KEY and AREA now sit between them.
    A.screenfgApply(buildArgs(s));
    expect(names(s.comp)).toEqual(["Tablet INSERT", "Phone wrap IN (new screen)", "Phone wrap OUT (old screen)", "Phone WRAP", "Phone KEY", "Phone AREA", "Phone INSERT", "Plate"]);
    expect(A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Tablet INSERT" } }).plate).toMatchObject({ name: "Plate", id: s.plate.id });
  });

  it("takes as its own parts only another screen's comps that no comp uses, never a second screen's of the same name", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    A.screenfgApply(buildArgs(s));
    // A second comp with its own "Phone INSERT" (two phones, both named alike): the first comp's parts are not its own.
    const other = s.project.addComp("Second", 320, 200, 4);
    const pl2 = other.layers.add(s.clip) as FakeLayer;
    pl2.name = "Plate";
    const ins2 = other.layers.add(s.ins.source) as FakeLayer;
    ins2.name = "Phone INSERT";
    const info2 = A.screenfgInfo({ comp_id: other.id, insert: { name: "Phone INSERT" } });
    expect(info2.existing.comps).toEqual({ key: null, area: null, wrap: null });
    // In the first comp they are its own.
    const info1 = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info1.existing.comps.key).not.toBeNull();
  });

  it("reads what the parts copied from their insert: its source, span and pin, against the insert now, and whose they are", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    A.screenfgApply(buildArgs(s));
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { id: s.ins.id } });
    expect(info.insert.source_id).toBe(s.ins.source!.id);
    expect(info.existing.copies.map((c: any) => c.part)).toEqual(["wrap_in", "wrap_out", "area"]);
    for (const c of info.existing.copies) expect(c).toMatchObject({ source_id: s.ins.source!.id, in_point: s.ins.inPoint, out_point: s.ins.outPoint });
    expect(info.existing.copies[0].pin_px).toBe(0);
    expect(info.existing.owner).toBeNull();
    // The track fixed and applied again: the insert's pin re-keyed, the copies left on the old quad.
    const tl = (s.ins.property("ADBE Effect Parade") as any).props.find((g: any) => g.matchName === "CC Power Pin").props[0] as FakeProperty;
    tl.setValueAtTime(1, [36, 18]);
    expect(A.screenfgInfo({ comp_id: s.comp.id, insert: { id: s.ins.id } }).existing.copies[0].pin_px).toBeCloseTo(20, 6);
    // A second insert of the same name (an ae_screen_replace `range` write: its own comp, its own span): the parts
    // are the first one's.
    const ins2 = s.comp.layers.add(s.project.addComp("Phone INSERT", 160, 90, 4)) as FakeLayer;
    ins2.name = "Phone INSERT";
    ins2.inPoint = 2;
    ins2.outPoint = 3.9;
    const info2 = A.screenfgInfo({ comp_id: s.comp.id, insert: { id: ins2.id }, plate: { id: s.plate.id } });
    expect(info2.existing.owner).toMatchObject({ id: s.ins.id, name: "Phone INSERT" });
  });

  it("builds the parts above ae_screen_replace's reflections layer, which stays on the insert", () => {
    // ae_screen_replace reflections: a plate copy in Screen mode, matted by the insert, directly above it. Under it the
    // hand got the glass's glare screened over it a second time.
    const s = fgScene();
    const refl = s.comp.layers.add(s.clip) as FakeLayer;
    refl.name = "Phone reflections";
    refl.setTrackMatte(s.ins, 5013);
    const { A } = s.hostLoad();
    A.screenfgApply(buildArgs(s));
    expect(names(s.comp)).toEqual(["Phone wrap IN (new screen)", "Phone wrap OUT (old screen)", "Phone WRAP", "Phone KEY", "Phone AREA", "Phone reflections", "Phone INSERT", "Plate"]);
    expect(refl.trackMatteLayer).toBe(s.ins);
  });

  it("builds KEY, AREA, WRAP and the two wrap layers above the insert in one undo group", () => {
    const s = fgScene();
    const { A, undo } = s.hostLoad();
    const r = A.screenfgApply(buildArgs(s, { insert_mb: { angle: 180, phase: -90 } }));
    expect(undo.begun).toBe(1);
    expect(undo.ended).toBe(1);
    expect(names(s.comp)).toEqual(["Phone wrap IN (new screen)", "Phone wrap OUT (old screen)", "Phone WRAP", "Phone KEY", "Phone AREA", "Phone INSERT", "Plate"]);
    const L = (n: string) => s.comp.layer(n)!;
    // The key: a copy of the plate with Keylight (Source, off until measured), matted by the area.
    const keyComp = s.project.itemByID(r.comps.key.id) as FakeComp;
    expect(keyComp.layer(1)!.source).toBe(s.clip);
    expect(fxList(keyComp.layer(1)!)).toEqual(["Keylight 906"]);
    expect(pv(keyComp.layer(1)!, "Keylight 906", "Keylight 906-0019")).toBe(2);
    expect(fxOf(keyComp.layer(1)!, "Keylight 906").enabled).toBe(false);
    expect(L("Phone KEY").trackMatteLayer).toBe(L("Phone AREA"));
    expect(L("Phone AREA").enabled).toBe(false);
    // The area: the insert's copy without motion blur, grown.
    const areaInner = (s.project.itemByID(r.comps.area.id) as FakeComp).layer(1)!;
    expect(fxList(areaInner)).toEqual(["CC Power Pin", "ADBE Minimax"]);
    expect(pv(areaInner, "ADBE Minimax", "ADBE Minimax-0002")).toBe(6);
    // Channel 2 is the alpha on AE 27 (1 is Color: the AREA stayed exactly the insert's alpha).
    expect(pv(areaInner, "ADBE Minimax", "ADBE Minimax-0003")).toBe(2);
    // The wrap map comp: blur(1 - a) under a Multiply of a.
    const wrapComp = s.project.itemByID(r.comps.wrap.id) as FakeComp;
    expect(names(wrapComp)).toEqual(["alpha", "1 - alpha, blurred"]);
    expect((wrapComp.layer(1) as any).blendingMode).toBe(5216);
    expect(fxList(wrapComp.layer(2)!)).toEqual(["ADBE Shift Channels", "ADBE Invert", "ADBE Box Blur2"]);
    expect(pv(wrapComp.layer(2)!, "ADBE Box Blur2", "ADBE Box Blur2-0001")).toBe(3);
    // The wrap layers: the pin kept, Subtract / Add, at opacity 0, luma-matted by WRAP.
    const out = L("Phone wrap OUT (old screen)");
    const inn = L("Phone wrap IN (new screen)");
    expect(fxList(out)).toEqual(["CC Power Pin", "ADBE Fill", "ADBE Box Blur2"]);
    expect(fxList(inn)).toEqual(["CC Power Pin", "ADBE Box Blur2"]);
    expect([(out as any).blendingMode, (inn as any).blendingMode]).toEqual([5248, 5220]);
    expect([out.trackMatteLayer, inn.trackMatteLayer]).toEqual([L("Phone WRAP"), L("Phone WRAP")]);
    expect(out.transform("ADBE Opacity").value).toBe(0);
    expect(L("Phone WRAP").enabled).toBe(false);
    // The insert got CC Force Motion Blur, centred; the plate is untouched.
    expect(pv(s.ins, "CC Force Motion Blur", "CC Force Motion Blur-0005")).toBe(-90);
    expect(r.insert_mb).toMatchObject({ added: true, phase: -90 });
    expect(fxList(s.plate)).toEqual([]);
    // The read-back names what it finds.
    const read = A.screenfgRead({ comp_id: s.comp.id, layer_ids: Object.fromEntries(Object.entries(r.layers).map(([k, v]: any) => [k, v.id])), comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id } });
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    expect(structureMismatches(read, parts, 6)).toEqual([]);
  });

  it("sets measured values on the parts, and the info read finds them for a re-tune", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    const r = A.screenfgApply(buildArgs(s));
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.existing.layers.key).toMatchObject({ id: r.layers.key.id });
    expect(info.existing.comps.wrap).toMatchObject({ id: r.comps.wrap.id });
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    const plan = { keylight: { enabled: true, colour: [0.38, 0.71, 0.22], clip_black: 24, clip_white: 83.5 }, wrap: { opacity: 97, colour: [0.38, 0.71, 0.22], map_radius: 4, light_radius: 9 }, grow_px: 7 };
    const res = A.screenfgApply({ comp_id: s.comp.id, mode: "set", parts, ...plan, expect: GUARD });
    expect(res.set).toEqual(expect.arrayContaining(["keylight.colour", "keylight.clip_white", "wrap.opacity", "wrap.map_radius", "grow_px"]));
    const read = A.screenfgRead({ comp_id: s.comp.id, layer_ids: Object.fromEntries(Object.entries(r.layers).map(([k, v]: any) => [k, v.id])), comps: parts.comps });
    expect(setMismatches(read, { ...plan, wrap: { ...plan.wrap, opacity: 97 } })).toEqual([]);
    // Markers: Change To Color goes in before Keylight, and a set with markers null takes it out again.
    const mk = { from: [0.2, 0.33, 0.9], to: [0.38, 0.71, 0.22], hue_tolerance: 0.1, softness: 0.3 };
    A.screenfgApply({ comp_id: s.comp.id, mode: "set", parts, markers: mk, expect: GUARD });
    const keyInner = (s.project.itemByID(r.comps.key.id) as FakeComp).layer(1)!;
    expect(fxList(keyInner)).toEqual(["ADBE Change To Color", "Keylight 906"]);
    expect(pv(keyInner, "ADBE Change To Color", "ADBE Change To Color-0003")).toBe(3);
    expect(pv(keyInner, "ADBE Change To Color", "ADBE Change To Color-0005")).toBe(0.1);
    const readMk = A.screenfgRead({ comp_id: s.comp.id, layer_ids: Object.fromEntries(Object.entries(r.layers).map(([k2, v]: any) => [k2, v.id])), comps: parts.comps });
    expect(setMismatches(readMk, { markers: mk })).toEqual([]);
    A.screenfgApply({ comp_id: s.comp.id, mode: "set", parts, markers: null, expect: GUARD });
    expect(fxList(keyInner)).toEqual(["Keylight 906"]);
    // A part that went missing is refused before anything is written.
    s.comp.layer("Phone WRAP")!.remove();
    expect(() => A.screenfgApply({ comp_id: s.comp.id, mode: "set", parts, ...plan, expect: GUARD })).toThrow(/wrap layer/);
  });

  it("refuses a second build by the same name, a locked insert and a plate that already has Keylight, before writing", () => {
    const s = fgScene();
    const { A, undo } = s.hostLoad();
    A.screenfgApply(buildArgs(s));
    const ins = s.comp.layer("Phone INSERT")!;
    const plate = s.comp.layer("Plate")!;
    expect(() => A.screenfgApply(buildArgs(s, { insert: { index: ins.index, id: ins.id }, plate: { index: plate.index, id: plate.id } }))).toThrow(/already in the comp/);
    const t = fgScene();
    const h = t.hostLoad();
    t.ins.locked = true;
    expect(() => h.A.screenfgApply(buildArgs(t))).toThrow(/locked/);
    t.ins.locked = false;
    (t.plate.property("ADBE Effect Parade") as any).addProperty("Keylight 906");
    expect(() => h.A.screenfgApply(buildArgs(t))).toThrow(/already has Keylight/);
    expect(h.undo.begun).toBe(0);
    expect(undo.begun).toBe(1);
  });

  it("puts Change To Color just before Keylight, after the plate's own effects its colours were measured with", () => {
    const s = fgScene();
    // The plate carries a grade: the KEY comp's copy keeps it, and the colours are measured on renders with it.
    (s.plate.property("ADBE Effect Parade") as any).addProperty("ADBE Pro Levels2");
    const { A } = s.hostLoad();
    const r = A.screenfgApply(buildArgs(s));
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    const keyInner = (s.project.itemByID(r.comps.key.id) as FakeComp).layer(1)!;
    expect(fxList(keyInner)).toEqual(["ADBE Pro Levels2", "Keylight 906"]);
    const mk = { from: [0.2, 0.33, 0.9], to: [0.38, 0.71, 0.22], hue_tolerance: 0.1, softness: 0.3 };
    A.screenfgApply({ comp_id: s.comp.id, mode: "set", parts, markers: mk, expect: GUARD });
    expect(fxList(keyInner)).toEqual(["ADBE Pro Levels2", "ADBE Change To Color", "Keylight 906"]);
    const read = A.screenfgRead({ comp_id: s.comp.id, layer_ids: Object.fromEntries(Object.entries(r.layers).map(([k, v]: any) => [k, v.id])), comps: parts.comps });
    expect(setMismatches(read, { markers: mk })).toEqual([]);
    // The receipt catches one at the top of the stack.
    const top = { ...read, inner: { ...read.inner, key: { ...read.inner.key, effects: [read.inner.key.effects[1], read.inner.key.effects[0], read.inner.key.effects[2]] } } };
    expect(setMismatches(top, { markers: mk }).map((x) => x.path)).toContain("markers.order");
  });

  it("refuses a set that would write a locked part before writing anything: Keylight stays as it was", () => {
    const s = fgScene();
    const { A, undo } = s.hostLoad();
    const r = A.screenfgApply(buildArgs(s));
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    A.screenfgApply({ comp_id: s.comp.id, mode: "set", parts, keylight: { enabled: true, clip_black: 24, clip_white: 83.5 }, expect: GUARD });
    s.comp.layer("Phone wrap IN (new screen)")!.locked = true;
    const begun = undo.begun;
    // A re-tune's reset, as the server sends it.
    const reset = { comp_id: s.comp.id, mode: "set", name: "Phone", parts, keylight: { enabled: false, clip_black: 0, clip_white: 100 }, wrap: { opacity: 0, map_radius: 3, light_radius: 8 }, grow_px: 6, markers: null, plain_markers: null, expect: GUARD };
    expect(() => A.screenfgApply(reset)).toThrow(/"Phone wrap IN \(new screen\)" is locked/);
    expect(undo.begun).toBe(begun);
    const keyInner = (s.project.itemByID(r.comps.key.id) as FakeComp).layer(1)!;
    expect(fxOf(keyInner, "Keylight 906").enabled).toBe(true);
    expect(pv(keyInner, "Keylight 906", "Keylight 906-0012")).toBe(24);
    // A part inside a precomp is named with it.
    s.comp.layer("Phone wrap IN (new screen)")!.locked = false;
    keyInner.locked = true;
    expect(() => A.screenfgApply(reset)).toThrow(/"Plate" in "Phone KEY" is locked/);
    expect(undo.begun).toBe(begun);
  });

  it("puts the WRAP layer on the comp's own time when layers are made at the current time (the preference off)", () => {
    const s = fgScene();
    const orig = s.comp.layers.add;
    // "Create Layers at Composition Start Time" off, the CTI at 3 s: layers.add starts the layer there.
    s.comp.layers.add = (...a: any[]) => {
      const l = orig(...a);
      l.startTime = 3;
      l.inPoint = 3;
      return l;
    };
    const { A } = s.hostLoad();
    A.screenfgApply(buildArgs(s));
    const wrap = s.comp.layer("Phone WRAP")!;
    expect([wrap.startTime, wrap.inPoint, wrap.outPoint]).toEqual([0, 0, s.comp.duration]);
  });

  it("refuses a parented or 3D plate or insert before writing: its copy in the KEY or AREA precomp would sit off it", () => {
    const s = fgScene();
    const { A, undo } = s.hostLoad();
    const nul = s.comp.layers.addNull() as FakeLayer;
    nul.name = "Reframe null";
    s.plate.parent = nul;
    const before = names(s.comp);
    expect(() => A.screenfgApply(buildArgs(s, { insert: { index: s.ins.index, id: s.ins.id }, plate: { index: s.plate.index, id: s.plate.id } }))).toThrow(/plate "Plate" has a parent \("Reframe null"\)/);
    s.plate.parent = null;
    s.ins.threeDLayer = true;
    expect(() => A.screenfgApply(buildArgs(s, { insert: { index: s.ins.index, id: s.ins.id }, plate: { index: s.plate.index, id: s.plate.id } }))).toThrow(/insert "Phone INSERT" is a 3D layer/);
    expect(undo.begun).toBe(0);
    expect(names(s.comp)).toEqual(before);
    // The info read says so, for the server to refuse before any write.
    s.ins.parent = nul;
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.insert).toMatchObject({ parent: "Reframe null", three_d: true });
    expect(info.plate).toMatchObject({ parent: null, three_d: false });
  });

  it("removes what it made when a step fails half way, in the same call", () => {
    const s = fgScene({ fail: ["ADBE Minimax"] });
    const { A } = s.hostLoad();
    const before = s.project.numItems;
    expect(() => A.screenfgApply(buildArgs(s))).toThrow(/Minimax could not be added/);
    expect(names(s.comp)).toEqual(["Phone INSERT", "Plate"]);
    expect(s.project.numItems).toBe(before);
  });

  it("puts the plain markers' hold-out on top of the KEY comp in Silhouette Alpha, replaces it, and takes it off", () => {
    const s = fgScene();
    const { A, G } = s.hostLoad() as any;
    G.BlendingMode.SILHOUETE_ALPHA = 5226;
    G.AlphaMode = { STRAIGHT: 1 };
    const r = A.screenfgApply(buildArgs(s));
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fg-mk-"));
    const first = path.join(dir, "Phone_markers_00000.png");
    fs.writeFileSync(first, "x");
    const pm = { first_file: first, fps: 10, start: 0, pixel_aspect: 1 };
    const res = A.screenfgApply({ comp_id: s.comp.id, mode: "markers", name: "Phone", parts, plain_markers: pm, expect: GUARD });
    expect(res.layer).toMatchObject({ index: 1, name: "Phone MARKERS" });
    const keyComp = s.project.itemByID(r.comps.key.id) as FakeComp;
    expect(names(keyComp)[0]).toBe("Phone MARKERS");
    expect((keyComp.layer(1) as any).blendingMode).toBe(5226);
    // The keyed plate is found by its Keylight, not by its index: a set still reaches it.
    A.screenfgApply({ comp_id: s.comp.id, mode: "set", name: "Phone", parts, keylight: { clip_black: 20 }, expect: GUARD });
    expect(pv(keyComp.layer(2)!, "Keylight 906", "Keylight 906-0012")).toBe(20);
    const read = A.screenfgRead({ comp_id: s.comp.id, name: "Phone", layer_ids: Object.fromEntries(Object.entries(r.layers).map(([k, v]: any) => [k, v.id])), comps: parts.comps });
    expect(read.inner.markers).toMatchObject({ name: "Phone MARKERS", blending_mode: "silhouette_alpha", enabled: true, layer_index: 1 });
    expect(read.inner.key.effects.map((e: any) => e.match)).toContain("Keylight 906");
    expect(plainMarkerMismatches(read, read.inner.markers.frames, 0)).toEqual([]);
    // Again: replaced, one MARKERS layer.
    const again = A.screenfgApply({ comp_id: s.comp.id, mode: "markers", name: "Phone", parts, plain_markers: pm, expect: GUARD });
    expect(again.replaced).toBe(true);
    expect(names(keyComp).filter((n) => n === "Phone MARKERS")).toHaveLength(1);
    // A missing sequence is refused before anything changes.
    expect(() => A.screenfgApply({ comp_id: s.comp.id, mode: "markers", name: "Phone", parts, plain_markers: { ...pm, first_file: path.join(dir, "nope.png") }, expect: GUARD })).toThrow(/not on disk/);
    // Off with a set (a re-tune measures the plate without it).
    const off = A.screenfgApply({ comp_id: s.comp.id, mode: "set", name: "Phone", parts, plain_markers: null, expect: GUARD });
    expect(off.set).toContain("plain_markers.removed");
    expect(names(keyComp)).not.toContain("Phone MARKERS");
    const readOff = A.screenfgRead({ comp_id: s.comp.id, name: "Phone", layer_ids: {}, comps: parts.comps });
    expect(setMismatches(readOff, { plain_markers: null })).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a markers re-tune that throws while laying the new sequence keeps the old hold-out; a layer with the user's own comment is not taken for it", () => {
    const s = fgScene();
    const { A, G } = s.hostLoad() as any;
    G.BlendingMode.SILHOUETE_ALPHA = 5226;
    G.AlphaMode = { STRAIGHT: 1 };
    const r = A.screenfgApply(buildArgs(s));
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    const keyComp = s.project.itemByID(r.comps.key.id) as FakeComp;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fg-mk2-"));
    const first = path.join(dir, "Phone_markers_00000.png");
    fs.writeFileSync(first, "x");
    const pm = { first_file: first, fps: 10, start: 0, pixel_aspect: 1, cut: true };
    const call = () => A.screenfgApply({ comp_id: s.comp.id, mode: "markers", name: "Phone", parts, plain_markers: pm, expect: GUARD });
    const old = call();
    const oldSeq = (keyComp.layer(1) as any).source;
    const items = s.project.numItems;
    const realAdd = (keyComp as any).layers.add;
    (keyComp as any).layers.add = () => {
      throw new Error("add boom");
    };
    expect(call).toThrow(/add boom/);
    (keyComp as any).layers.add = realAdd;
    // The old layer and its sequence are untouched, and the new sequence the failed call imported is gone again.
    expect(names(keyComp).filter((n) => n === "Phone MARKERS")).toHaveLength(1);
    expect(keyComp.layer(1)!.id).toBe(old.layer.id);
    expect((keyComp.layer(1) as any).source).toBe(oldSeq);
    expect(s.project.numItems).toBe(items);
    // A layer of that name with someone else's comment is the user's: it stays, and the new one is laid beside it.
    (keyComp.layer(1) as any).comment = "the user's hold-out";
    const again = call();
    expect(again.replaced).toBe(false);
    expect(names(keyComp).filter((n) => n === "Phone MARKERS")).toHaveLength(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a paint re-tune whose old MARKERS layer carries the user's comment moves the new paint before Keylight, not the old one", () => {
    const s = fgScene();
    const { A, G } = s.hostLoad() as any;
    G.BlendingMode.SILHOUETE_ALPHA = 5226;
    G.AlphaMode = { STRAIGHT: 1 };
    const r = A.screenfgApply(buildArgs(s));
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    const keyComp = s.project.itemByID(r.comps.key.id) as FakeComp;
    keyComp.layer(1)!.transform("ADBE Anchor Point").setValue([160, 100, 0]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fg-pk-"));
    const first = path.join(dir, "Phone_markers_00000.png");
    fs.writeFileSync(first, "x");
    const pm = { first_file: first, fps: 10, start: 0, pixel_aspect: 1 };
    const call = () => A.screenfgApply({ comp_id: s.comp.id, mode: "markers", name: "Phone", parts, plain_markers: pm, expect: GUARD });
    expect(call().mode).toBe("paint");
    const plateOf = () => {
      for (let i = 1; i <= keyComp.numLayers; i++) if (fxList(keyComp.layer(i)!).includes("ADBE Calculations")) return keyComp.layer(i)!;
      throw new Error("no plate with a paint");
    };
    const fx = () => (plateOf().property("ADBE Effect Parade") as any).props as any[];
    const oldPaint = fx().find((g) => g.matchName === "ADBE Calculations");
    // The old MARKERS layer is the user's now (their comment): it and its paint stay.
    (keyComp.layer(1) as any).comment = "the user's hold-out";
    const again = call();
    expect(again).toMatchObject({ mode: "paint", replaced: false });
    const list = fx();
    const paints = list.filter((g) => g.matchName === "ADBE Calculations");
    expect(paints).toHaveLength(2);
    const newPaint = paints.find((g) => g !== oldPaint);
    // The old paint stays where it was; the new one sits right before Keylight.
    expect(list.indexOf(oldPaint)).toBe(0);
    expect(list.indexOf(newPaint)).toBe(list.length - 2);
    expect(list[list.length - 1].matchName).toBe("Keylight 906");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("takes no comp of the user's with a part's name for a part, and remove leaves it", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    // The user's own hand key, not used anywhere: named as this screen's KEY part would be.
    const mine = s.project.addComp("Phone KEY", 320, 200, 4);
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.existing.comps.key).toBeNull();
    // Even sent by id, remove leaves it and says so.
    const r = A.screenfgApply({ comp_id: s.comp.id, mode: "remove", name: "Phone", parts: { layers: {}, comps: { key: mine.id } }, expect: GUARD });
    expect(r).toMatchObject({ no_op: true, left: ["Phone KEY"] });
    expect(s.project.itemByID(mine.id)).toBe(mine);
  });

  it("marks what it builds, and removes the marked parts of a set that is no longer whole", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    const r = A.screenfgApply(buildArgs(s));
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(info.existing.layers.key.marked).toBe(true);
    expect(info.existing.comps.wrap.marked).toBe(true);
    // The WRAP layer deleted by hand: its comp is left unused, and still found as this tool's by its mark.
    s.comp.layer("Phone WRAP")!.remove();
    const half = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    expect(half.existing.layers.wrap).toBeNull();
    expect(half.existing.comps.wrap).toMatchObject({ id: r.comps.wrap.id, marked: true });
    const layers = Object.fromEntries(Object.entries(half.existing.layers).filter(([, v]) => v));
    const gone = A.screenfgApply({ comp_id: s.comp.id, mode: "remove", name: "Phone", parts: { layers, comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id } }, expect: GUARD });
    expect(gone.removed.layers).toHaveLength(4);
    expect(gone.removed.comps).toHaveLength(3);
    expect(gone.left).toEqual([]);
    expect(names(s.comp)).toEqual(["Phone INSERT", "Plate"]);
  });

  it("keeps a part comp another comp still uses (a copy of this one) and removes only this comp's parts", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    const r = A.screenfgApply(buildArgs(s));
    // Ctrl+D or ae_variants: a copy of the comp whose layers use the same KEY, AREA and WRAP comps.
    const copy = s.project.addComp("Main 2", 320, 200, 4);
    for (const l of [...s.comp.stack].reverse()) (copy.layers.add(l.source) as FakeLayer).name = l.name;
    const info = A.screenfgInfo({ comp_id: s.comp.id, insert: { name: "Phone INSERT" } });
    const parts = { layers: info.existing.layers, comps: { key: info.existing.comps.key.id, area: info.existing.comps.area.id, wrap: info.existing.comps.wrap.id } };
    const gone = A.screenfgApply({ comp_id: s.comp.id, mode: "remove", name: "Phone", parts, expect: GUARD });
    expect(gone.removed.layers).toHaveLength(5);
    expect(gone.removed.comps).toEqual([]);
    expect(gone.kept.map((k: any) => k.name).sort()).toEqual(["Phone AREA", "Phone KEY", "Phone WRAP"]);
    for (const k of gone.kept) expect(k.used_in).toContain("Main 2");
    expect(names(s.comp)).toEqual(["Phone INSERT", "Plate"]);
    // The copy keeps its KEY, AREA and WRAP layers, and the comps they show.
    for (const id of [r.comps.key.id, r.comps.area.id, r.comps.wrap.id]) expect(s.project.itemByID(id)).not.toBeNull();
    expect(names(copy)).toContain("Phone KEY");
  });

  it("paints the plain markers over a plate laid 1:1, and cuts them out of the key instead when the server asks", () => {
    const s = fgScene();
    const { A, G } = s.hostLoad() as any;
    G.BlendingMode.SILHOUETE_ALPHA = 5226;
    G.AlphaMode = { STRAIGHT: 1 };
    const r = A.screenfgApply(buildArgs(s));
    const parts = { comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id }, layers: r.layers };
    const keyComp = s.project.itemByID(r.comps.key.id) as FakeComp;
    // The plate laid 1:1 in the KEY comp (its anchor at its centre, as a plate's is).
    keyComp.layer(1)!.transform("ADBE Anchor Point").setValue([160, 100, 0]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-fg-cut-"));
    const first = path.join(dir, "Phone_markers_00000.png");
    fs.writeFileSync(first, "x");
    const pm = { first_file: first, fps: 10, start: 0, pixel_aspect: 1 };
    expect(A.screenfgApply({ comp_id: s.comp.id, mode: "markers", name: "Phone", parts, plain_markers: pm, expect: GUARD }).mode).toBe("paint");
    // The paint's colour would not come back as written (AE's colour management on import): cut, by its alpha only.
    const cut = A.screenfgApply({ comp_id: s.comp.id, mode: "markers", name: "Phone", parts, plain_markers: { ...pm, cut: true }, expect: GUARD });
    expect(cut.mode).toBe("cut");
    expect((keyComp.layer(1) as any).blendingMode).toBe(5226);
    expect(fxList(keyComp.layer(2)!)).toEqual(["Keylight 906"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("removes the parts by id and leaves the insert", () => {
    const s = fgScene();
    const { A } = s.hostLoad();
    const r = A.screenfgApply(buildArgs(s));
    const before = s.project.numItems;
    const gone = A.screenfgApply({ comp_id: s.comp.id, mode: "remove", name: "Phone", parts: { layers: r.layers, comps: { key: r.comps.key.id, area: r.comps.area.id, wrap: r.comps.wrap.id } }, expect: GUARD });
    expect(gone.removed.layers).toHaveLength(5);
    expect(gone.removed.comps).toHaveLength(3);
    expect(names(s.comp)).toEqual(["Phone INSERT", "Plate"]);
    expect(s.project.numItems).toBe(before - 3);
    // Nothing left: no op, no undo group.
    expect(A.screenfgApply({ comp_id: s.comp.id, mode: "remove", name: "Phone", parts: { layers: {}, comps: {} }, expect: GUARD })).toMatchObject({ no_op: true });
  });
});
