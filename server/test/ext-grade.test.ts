/** ae_grade_match: the measuring and the solver (grade-math.ts), the host functions (grade.jsx) and the loop against a simulated Lumetri. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { AeGradeMatchSchema, gradeTools, maskToBlocks, SHOT_EFFECT_NAME, timesFor } from "../src/tools/ext/grade.js";
import {
  BASIC_DEFAULTS,
  broyden,
  CLIPPED_TOP_LEVELS,
  findNeutralBlocks,
  frameSums,
  luma,
  measureOf,
  modelApply,
  nextValues,
  oneSidedTargets,
  residualOf,
  sampleTimes,
  solveLinear,
  statsOf,
  wbOf,
  type BasicValues,
  type OneSidedTarget,
  type RgbaImage,
} from "../src/tools/ext/grade-math.js";
import { FakeGroup, FakeLayer, FakeProject, FakeProperty, GUARD, loadHost, PropertyValueType, type FakeComp } from "./support/fake-ae.js";

// The neutral finder can be made to land elsewhere after the first write (see the re-check test); by default it is the real one.
const finder = vi.hoisted(() => ({ flip: null as null | ((found: any) => any) }));
vi.mock("../src/tools/ext/grade-math.js", async () => {
  const m = await vi.importActual<typeof import("../src/tools/ext/grade-math.js")>("/src/tools/ext/grade-math.ts");
  return {
    ...m,
    findNeutralBlocks: (img: any, mask: any) => {
      const found = m.findNeutralBlocks(img, mask);
      return finder.flip && found ? finder.flip(found) : found;
    },
  };
});

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-grade-"));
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
vi.setConfig({ testTimeout: 60000 });
const tmpDirs: string[] = [];
afterEach(() => {
  finder.flip = null;
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// ---------- a picture and a simulated Lumetri ----------

const W = 160;
const H = 90;
type Rgb = [number, number, number];
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** A frame with a grey wall (left), a skin-coloured tone ramp (middle), saturated patches (right) and a dark floor. */
function base(x: number, y: number): Rgb {
  if (y >= 75) return [0.07, 0.07, 0.08];
  if (x < 50) return [0.62, 0.62, 0.62];
  if (x < 110) {
    const t = 0.04 + (0.92 * (x - 50)) / 60;
    return [t, t * 0.78, t * 0.62];
  }
  if (y < 25) return [0.75, 0.2, 0.15];
  if (y < 50) return [0.2, 0.6, 0.25];
  return [0.2, 0.3, 0.7];
}

/** No neutral in it: every surface is orange or red, like a sunset. */
function sunset(x: number, y: number): Rgb {
  const t = 0.15 + (0.75 * x) / W;
  return y < 45 ? [t, t * 0.55, t * 0.2] : [t * 0.9, t * 0.3, t * 0.15];
}

/** The shot's own light: a stop and a bit under, cooler, flatter. */
function condition(c: Rgb): Rgb {
  const lin = c.map((v) => Math.pow(v, 2.2) * Math.pow(2, -0.9));
  let [r, g, b] = lin.map((v) => Math.pow(v, 1 / 2.2));
  r *= 0.92;
  b *= 1.09;
  g *= 1.02;
  return [r, g, b].map((v) => clamp01(0.45 + (v - 0.45) * 0.85)) as Rgb;
}

/** A stand-in for Lumetri's Basic Correction, deliberately not the shape the solver's starting sensitivities assume. */
function lumetri(c: Rgb, q: BasicValues): Rgb {
  let [r, g, b] = c;
  r *= 1 + 0.0035 * q.temperature;
  b *= 1 - 0.0035 * q.temperature;
  g *= 1 - 0.0025 * q.tint;
  const out = [r, g, b].map((v) => {
    let u = Math.pow(Math.pow(clamp01(v), 2.2) * Math.pow(2, q.exposure), 1 / 2.2);
    u = 0.45 + (u - 0.45) * (1 + q.contrast / 120);
    u += (q.whites / 100) * 0.15 * Math.pow(clamp01(u), 3);
    u += (q.blacks / 100) * 0.1 * Math.pow(1 - clamp01(u), 3);
    return u;
  });
  const y = luma(out[0], out[1], out[2]);
  return out.map((v) => clamp01(y + ((v - y) * q.saturation) / 100)) as Rgb;
}

function picture(f: (x: number, y: number) => Rgb): RgbaImage {
  const data = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = f(x, y);
      const i = (y * W + x) * 4;
      for (let k = 0; k < 3; k++) data[i + k] = Math.round(clamp01(c[k]) * 255);
      data[i + 3] = 255;
    }
  }
  return { width: W, height: H, data };
}

// ---------- grade-math ----------

describe("grade-math: white balance and neutral areas", () => {
  it("reads a warm colour as a lower ln(B/R) and a magenta one as a lower green ratio", () => {
    expect(wbOf([0.5, 0.5, 0.5])).toEqual({ wbT: 0, wbG: 0 });
    expect(wbOf([0.6, 0.5, 0.4]).wbT).toBeLessThan(0);
    expect(wbOf([0.55, 0.45, 0.55]).wbG).toBeLessThan(0);
  });

  it("finds the grey wall under a cool cast and measures that cast", () => {
    const img = picture((x, y) => condition(base(x, y)));
    const n = findNeutralBlocks(img, null)!;
    expect(n).not.toBeNull();
    // Every neutral block sits on the wall (x < 50, above the floor).
    for (const [x0, y0, x1, y1] of n.blocks) {
      expect(x1).toBeLessThanOrEqual(50);
      expect(y1).toBeLessThanOrEqual(75);
      expect(x0).toBeGreaterThanOrEqual(0);
      expect(y0).toBeGreaterThanOrEqual(0);
    }
    expect(n.blocks.length).toBeGreaterThanOrEqual(10);
    // The cast is cool: more blue than red.
    expect(n.wbT).toBeGreaterThan(0.1);
  });

  it("finds nothing in a picture with no neutral surface, rather than greying a colour", () => {
    expect(findNeutralBlocks(picture(sunset), null)).toBeNull();
  });

  it("picks a grey under a strong blue cast over larger, less coloured green foliage", () => {
    // Grey wall at the left under a cool sky (ln(B/R) +0.37, saturation 0.31, on the blue-amber axis); at the right a
    // bigger green surface that is LESS coloured (saturation 0.18) but sits off the axis (green over red and blue, +0.18).
    const grey: Rgb = [0.4, 0.48, 0.58];
    const foliage: Rgb = [0.33, 0.4, 0.34];
    const img = picture((x, y) => (y >= 75 ? [0.07, 0.07, 0.08] : x < 50 ? grey : foliage));
    const n = findNeutralBlocks(img, null)!;
    expect(n).not.toBeNull();
    for (const [x0, , x1, y1] of n.blocks) {
      expect(x0).toBeGreaterThanOrEqual(0);
      expect(x1).toBeLessThanOrEqual(50);
      expect(y1).toBeLessThanOrEqual(75);
    }
    expect(n.wbT).toBeGreaterThan(0.3);
    expect(Math.abs(n.wbG)).toBeLessThan(0.05);
    // The old rule (least coloured first) would have taken the foliage: it is less coloured than the cast grey.
    expect(wbOf(foliage).wbG).toBeGreaterThan(0.12);
  });

  it("finds a grey under a strong warm cast too (light moves greys along blue-amber both ways)", () => {
    const n = findNeutralBlocks(picture((x, y) => (y >= 75 ? [0.07, 0.07, 0.08] : x < 50 ? [0.62, 0.5, 0.36] : [0.33, 0.4, 0.34])), null)!;
    expect(n).not.toBeNull();
    expect(n.wbT).toBeLessThan(-0.4);
    for (const b of n.blocks) expect(b[2]).toBeLessThanOrEqual(50);
  });

  it("returns no neutrals for a frame of only green and magenta surfaces", () => {
    const img = picture((x, y) => (y >= 75 ? [0.07, 0.07, 0.08] : x < 80 ? [0.33, 0.4, 0.34] : [0.6, 0.35, 0.55]));
    expect(findNeutralBlocks(img, null)).toBeNull();
  });

  it("looks only inside the region", () => {
    const mask = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 60; x < W; x++) mask[y * W + x] = 1;
    // The wall is outside: what is left inside has no neutral cluster (the ramp made green here, off the blue-amber axis,
    // since a skin-coloured ramp is as good a grey under tungsten light as any as far as colour goes).
    const green = (x: number, y: number): Rgb => {
      const c = base(x, y);
      return x >= 50 && x < 110 && y < 75 ? [c[0] * 0.8, c[1], c[2] * 0.85] : c;
    };
    expect(findNeutralBlocks(picture(green), mask)).toBeNull();
    // With the wall inside, it is found.
    expect(findNeutralBlocks(picture(green), null)).not.toBeNull();
  });
});

describe("grade-math: stats, times and the solver", () => {
  it("measures the luma percentiles, saturation and the neutral colour of a frame", () => {
    const img = picture(base);
    const n = findNeutralBlocks(img, null)!;
    const s = statsOf(frameSums(img, null, n.blocks));
    expect(s.p2).toBeLessThan(0.1);
    expect(s.p98).toBeGreaterThan(0.6);
    expect(s.p25).toBeLessThan(s.p50);
    expect(s.p50).toBeLessThan(s.p75);
    expect(s.neutral!.rgb[0]).toBeCloseTo(0.62, 2);
    expect(Math.abs(s.neutral!.wbT)).toBeLessThan(0.01);
    const m = measureOf(s, "off");
    expect(m.temperature).toBeNull();
    expect(m.exposure).toBe(s.p50);
  });

  it("spreads frames through a span, on frame boundaries, inside it", () => {
    const t = sampleTimes(1, 2, 0.04, 3);
    expect(t).toHaveLength(3);
    for (const v of t) {
      expect(v).toBeGreaterThanOrEqual(1);
      expect(v).toBeLessThan(2);
      expect(Math.abs(v / 0.04 - Math.round(v / 0.04))).toBeLessThan(1e-6);
    }
    expect(sampleTimes(0, 0.04, 0.04, 3)).toEqual([0]);
  });

  it("solves a linear system and refuses a singular one", () => {
    expect(solveLinear([[2, 0], [0, 4]], [2, 2])).toEqual([1, 0.5]);
    expect(solveLinear([[1, 2], [2, 4]], [1, 2])).toBeNull();
  });

  it("Broyden's update explains the last step and keeps each slider's own sign", () => {
    const J = [[1, 0], [0, 1]];
    const out = broyden(J, [1, 0], [2, 0.5]);
    expect(out[0][0]).toBeCloseTo(2);
    expect(out[1][0]).toBeCloseTo(0.5);
    // A step that says the slider now works backwards does not flip it.
    expect(broyden(J, [1, 0], [-1, 0])[0][0]).toBe(1);
  });

  it("shrinks the whole step to the trust radius (working units) and keeps the sliders in their ranges", () => {
    // Asked for +10 stops and +1000 saturation (20 working units): scaled together to a radius of 1.
    const q = nextValues(["exposure", "saturation"], { ...BASIC_DEFAULTS }, [[0.1, 0], [0, 0.05]], [1, 1], 1);
    expect(q.exposure).toBeCloseTo(0.5, 3);
    expect(q.saturation).toBeCloseTo(150, 3);
    // Exposure tops out at +7 (the range Lumetri reports in After Effects 2026 and 2027).
    const top = nextValues(["exposure"], { ...BASIC_DEFAULTS, exposure: 6.8 }, [[0.1]], [1], 1);
    expect(top.exposure).toBe(7);
  });
});

describe("grade-math: one-sided targets for a clipped hero", () => {
  it("reads a clipped top as a floor for Whites and a crushed bottom as a ceiling for Blacks", () => {
    const sky = (x: number, y: number): Rgb => (y < 12 ? [1, 1, 1] : base(x, y));
    const ref = statsOf(frameSums(picture(sky), null, null));
    expect(ref.p98 * 255).toBeGreaterThanOrEqual(CLIPPED_TOP_LEVELS);
    const one = oneSidedTargets(ref);
    expect(one.map((o) => [o.slider, o.kind])).toEqual([["whites", "at_least"]]);
    expect(one[0].why).toMatch(/top is clipped \(p98 \d+(\.\d+)?\): Whites matched as at least/);
    // A hero with room at both ends is matched as before.
    expect(oneSidedTargets(statsOf(frameSums(picture(base), null, null)))).toEqual([]);
    // Crushed blacks: more than 2% pure black.
    const black = statsOf(frameSums(picture((x, y) => (y < 12 ? [0, 0, 0] : base(x, y))), null, null));
    expect(oneSidedTargets(black).map((o) => [o.slider, o.kind])).toContainEqual(["blacks", "at_most"]);
  });

  it("a one-sided measure is 0 once the shot is on the right side of the hero's value", () => {
    const one: OneSidedTarget[] = [
      { slider: "whites", kind: "at_least", hero_levels: 255, why: "" },
      { slider: "blacks", kind: "at_most", hero_levels: 0, why: "" },
    ];
    expect(residualOf("whites", 1, 0.9, one)).toBeCloseTo(0.1);
    expect(residualOf("whites", 1, 1, one)).toBe(0);
    expect(residualOf("whites", 0.95, 1, one)).toBe(0);
    expect(residualOf("blacks", 0, 0.05, one)).toBeCloseTo(-0.05);
    expect(residualOf("blacks", 0.04, 0.01, one)).toBe(0);
    // Not one-sided: the plain difference, both ways.
    expect(residualOf("exposure", 0.5, 0.6, one)).toBeCloseTo(-0.1);
    expect(residualOf("whites", 0.5, 0.6, undefined)).toBeCloseTo(-0.1);
  });
});

describe("grade-math: the rough Lumetri model the first estimate starts from", () => {
  const colour: [number, number, number] = [0.45, 0.5, 0.62];
  it("Tint and Exposure barely move what a real Lumetri does not move with them", () => {
    // Tint +50 changed the median by -1.2 levels (of 255) on a real Lumetri; Exposure +1 left the mid-tone saturation within 1.2 levels.
    const y0 = luma(...colour);
    const tinted = modelApply(colour, { ...BASIC_DEFAULTS, tint: 50 });
    expect(Math.abs(luma(...tinted) - y0) * 255).toBeLessThan(4);
    // ... while the colour does move: green against magenta falls with positive Tint.
    expect(wbOf(tinted).wbG).toBeLessThan(wbOf(colour).wbG - 0.1);
    const bright = modelApply(colour, { ...BASIC_DEFAULTS, exposure: 1 });
    expect(luma(...bright)).toBeGreaterThan(y0 + 0.05);
    const spread = (c: number[]) => Math.max(...c) - Math.min(...c);
    expect(Math.abs(spread(bright) - spread(colour)) * 255).toBeLessThan(6);
  });
});

describe("grade.ts helpers", () => {
  it("turns a mask into row spans", () => {
    const m = new Uint8Array([0, 1, 1, 0, 1, 1, 1, 0]);
    expect(maskToBlocks(m, 4, 2)).toEqual([[1, 0, 3, 1], [0, 1, 3, 2]]);
  });

  it("takes the times given, or the layer's span inside the comp", () => {
    const info = { comp: { id: 1, name: "c", width: W, height: H, duration: 2, frame_duration: 0.04, work_area_start: 0, work_area_duration: 2, time: 0 }, layer: { index: 1, id: 1, name: "L", in_point: -1, out_point: 0.5, enabled: true, locked: false, has_video: true, adjustment_layer: false, effects_total: 0 }, effect: null, other_lumetri: 0 };
    expect(timesFor(info, [0.3, 0.1, 0.3], 3).times).toEqual([0.1, 0.3]);
    for (const t of timesFor(info, undefined, 3).times) expect(t).toBeLessThan(0.5);
    expect(timesFor({ ...info, layer: { ...info.layer, in_point: 3, out_point: 4 } }, undefined, 3).problem).toMatch(/not inside/);
  });
});

// ---------- grade.jsx under node:vm ----------

function makeLumetri(): FakeGroup {
  const P = (name: string, v: number, type: number = PropertyValueType.OneD) => new FakeProperty(name, `ADBE Lumetri-${name}`, type, v);
  const props = [
    P("Basic Correction", 0, PropertyValueType.NO_VALUE),
    P("Temperature", 0),
    P("Tint", 0),
    P("Exposure", 0),
    P("Contrast", 0),
    P("Highlights", 0),
    P("Shadows", 0),
    P("Whites", 0),
    P("Blacks", 0),
    P("Saturation", 100),
    P("Creative", 0, PropertyValueType.NO_VALUE),
    P("Saturation", 100),
  ];
  Object.assign(props[1], { hasMin: true, minValue: -100, hasMax: true, maxValue: 100 });
  return new FakeGroup("Lumetri Color", "ADBE Lumetri", props);
}

function withLumetri(layer: FakeLayer, make: (mn: string) => FakeGroup = (mn) => (mn === "ADBE Lumetri" ? makeLumetri() : new FakeGroup(mn, mn, []))) {
  const fx = layer.property("ADBE Effect Parade") as any;
  fx.addProperty = (mn: string) => {
    const g = make(mn) as any;
    g.parentProperty = fx;
    fx.props.push(g);
    Object.defineProperty(g, "propertyIndex", { get: () => fx.props.indexOf(g) + 1 });
    g.moveTo = (i: number) => {
      fx.props.splice(fx.props.indexOf(g), 1);
      fx.props.splice(i - 1, 0, g);
    };
    return g;
  };
  return fx;
}

function hostScene() {
  const project = new FakeProject();
  const comp = project.addComp("Edit", W, H, 4) as FakeComp;
  const shot = comp.layers.addSolid([0.5, 0.5, 0.5], "Shot B", W, H, 1) as FakeLayer;
  const fx = withLumetri(shot);
  const host = loadHost(project, ["grade.jsx"]);
  return { project, comp, shot, fx, ...host };
}

describe("grade.jsx", () => {
  it("adds Lumetri Color at the top of the effects, names it and sets the Basic sliders in one undo group", () => {
    const s = hostScene();
    s.fx.addProperty("ADBE Gaussian Blur 2");
    const out = s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { exposure: 0.8, temperature: 12, saturation: 110 }, expect: GUARD });
    expect(out).toMatchObject({ added: true, moved: true, effect: { index: 1, name: SHOT_EFFECT_NAME, matchName: "ADBE Lumetri" } });
    expect(out.written).toEqual({ temperature: 12, exposure: 0.8, saturation: 110 });
    expect(s.undo).toEqual({ begun: 1, ended: 1 });
    const fx = s.fx.property(1) as any;
    expect(fx.name).toBe(SHOT_EFFECT_NAME);
    // The Basic Correction Saturation (the first), not the Creative one.
    expect(fx.props[9].value).toBe(110);
    expect(fx.props[11].value).toBe(100);
  });

  it("updates the same effect the next time and clamps to a slider's own limit", () => {
    const s = hostScene();
    s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { exposure: 0.5 }, expect: GUARD });
    const out = s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { temperature: 140 }, expect: GUARD });
    expect(out.added).toBe(false);
    expect(out.clamped.join(" ")).toMatch(/temperature 140 -> 100/);
    expect((s.fx.props as any[]).filter((p) => p.matchName === "ADBE Lumetri")).toHaveLength(1);
    const info = s.A.gradeInfo({ comp_id: s.comp.id, layer: { id: s.shot.id } });
    expect(info.effect.values).toMatchObject({ exposure: 0.5, temperature: 100, saturation: 100 });
    expect(info.layer).toMatchObject({ id: s.shot.id, has_video: true, locked: false });
    expect(info.comp).toMatchObject({ width: W, height: H });
  });

  it("refuses an effect of that name that is not Lumetri, a keyed slider and a locked layer, before any undo group", () => {
    const s = hostScene();
    const blur = s.fx.addProperty("ADBE Gaussian Blur 2");
    blur.name = SHOT_EFFECT_NAME;
    expect(() => s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { exposure: 1 }, expect: GUARD })).toThrow(/not Lumetri Color/);
    blur.name = "Blur";
    s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { exposure: 1 }, expect: GUARD });
    const lum = (s.fx.props as any[]).find((p) => p.name === SHOT_EFFECT_NAME);
    lum.props[3].setValueAtTime(0, 1);
    lum.props[3].setValueAtTime(1, 2);
    expect(() => s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { exposure: 0 }, expect: GUARD })).toThrow(/keyframes/);
    s.shot.locked = true;
    expect(() => s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { tint: 1 }, expect: GUARD })).toThrow(/locked/);
    expect(() => s.A.gradeLumetriApply({ comp_id: s.comp.id, layer: { id: s.shot.id }, values: { hue: 1 }, expect: GUARD })).toThrow(/not a Basic Correction slider/);
    expect(s.undo.begun).toBe(1);
  });

  it("takes the new effect away again when Lumetri's sliders are not found by name", () => {
    const project = new FakeProject();
    const comp = project.addComp("Edit", W, H, 4) as FakeComp;
    const shot = comp.layers.addSolid([0.5, 0.5, 0.5], "Shot", W, H, 1) as FakeLayer;
    const fx = withLumetri(shot, (mn) => new FakeGroup("Lumetri", mn, [new FakeProperty("Température", "x", PropertyValueType.OneD, 0)]));
    const { A } = loadHost(project, ["grade.jsx"]);
    expect(() => A.gradeLumetriApply({ comp_id: comp.id, layer: { id: shot.id }, values: { temperature: 5 }, expect: GUARD })).toThrow(/no parameter named Temperature/);
    expect(fx.props).toHaveLength(0);
  });
});

// ---------- the tool, against a simulated After Effects ----------

interface Scene {
  ref: (x: number, y: number) => Rgb;
  shot: (x: number, y: number) => Rgb;
  existing?: Partial<BasicValues>;
}

const REF = 10;
const SHOT = 11;

/** One edit comp: the hero on [0, 1), the shot on [1, 2), the shot's Lumetri applied to what it shows. */
function fakeAe(scene: Scene) {
  const calls: Array<{ fn: string; args: any }> = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-grade-q-"));
  tmpDirs.push(dir);
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const state: { q: BasicValues | null } = { q: scene.existing ? { ...BASIC_DEFAULTS, ...scene.existing } : null };
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const comp = { id: 1, name: "Edit", width: W, height: H, duration: 2, frame_duration: 0.04, work_area_start: 0, work_area_duration: 2, time: 0 };
  const layerOf = (id: number) =>
    id === REF
      ? { index: 2, id: REF, name: "Hero", in_point: 0, out_point: 1, enabled: true, locked: false, has_video: true, adjustment_layer: false, effects_total: 0 }
      : { index: 1, id: SHOT, name: "Shot B", in_point: 1, out_point: 2, enabled: true, locked: false, has_video: true, adjustment_layer: false, effects_total: state.q ? 1 : 0 };
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") return ok({ ok: true, project_path: "<unsaved>", comp_id: 1, comp_is_valid: true });
      if (fn === "gradeInfo") {
        const id = args.layer?.id;
        const effect = id === SHOT && state.q ? { index: 1, name: SHOT_EFFECT_NAME, matchName: "ADBE Lumetri", enabled: true, values: { ...state.q }, missing: [], keyed: [] } : null;
        return ok({ comp, layer: id ? layerOf(id) : null, effect, other_lumetri: 0 });
      }
      if (fn === "gradeLumetriApply") {
        state.q = { ...(state.q ?? BASIC_DEFAULTS), ...args.values };
        return ok({ layer: { index: 1, id: SHOT, name: "Shot B" }, effect: { index: 1, name: SHOT_EFFECT_NAME, matchName: "ADBE Lumetri" }, added: false, moved: false, written: args.values, clamped: [], table: [], notes: [] });
      }
      if (fn === "snapshotFrame") {
        const shotTime = args.time >= 1;
        const img = picture((x, y) => (shotTime ? lumetri(scene.shot(x, y), state.q ?? BASIC_DEFAULTS) : scene.ref(x, y)));
        const png = new PNG({ width: W, height: H });
        img.data.copy(png.data as Buffer);
        fs.mkdirSync(path.dirname(args.output_path), { recursive: true });
        fs.writeFileSync(args.output_path, PNG.sync.write(png));
        return ok({ path: args.output_path, time: args.time });
      }
      throw new Error(`Unexpected script: ${script}`);
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls, fns: () => calls.map((c) => c.fn), state };
}

const tool = gradeTools.find((t) => t.name === "ae_grade_match")!;
const run = async (ae: ReturnType<typeof fakeAe>, extra: Record<string, unknown> = {}) =>
  (await tool.handler(AeGradeMatchSchema.parse({ reference: { comp_id: 1, layer: { id: REF } }, shots: [{ comp_id: 1, layer: { id: SHOT } }], expect: { project_path: "<unsaved>" }, ...extra }), ae.ctx)) as any;

describe("ae_grade_match", () => {
  it("brings a darker, cooler, flatter shot to the hero: every slider within tolerance, the hero untouched", async () => {
    const ae = fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) });
    const out = await run(ae, { iterations: 6 });
    expect(out.ok).toBe(true);
    expect(out.applied).toBe(true);
    const s = out.shots[0];
    expect(s.neutral.source).toBe("found");
    expect(s.matched).toEqual(["exposure", "contrast", "whites", "blacks", "temperature", "tint", "saturation"]);
    expect(s.converged).toBe(true);
    for (const v of Object.values(s.left_after) as number[]) expect(Math.abs(v)).toBeLessThanOrEqual(2.01);
    // It was under, cool and flat: brighter, warmer, more contrast.
    expect(s.values.exposure).toBeGreaterThan(0.3);
    expect(s.values.temperature).toBeGreaterThan(5);
    expect(s.values.contrast).toBeGreaterThan(0);
    // Only the shot was written, each write behind the guard and read back in its own call.
    const writes = ae.calls.filter((c) => c.fn === "gradeLumetriApply");
    expect(writes.length).toBe(s.steps);
    expect(writes.every((c) => c.args.layer.id === SHOT)).toBe(true);
    const fns = ae.fns();
    fns.forEach((f, i) => {
      if (f !== "gradeLumetriApply") return;
      expect(fns.slice(0, i).lastIndexOf("checkGuard")).toBeGreaterThan(-1);
      expect(fns[i + 1]).toBe("gradeInfo");
    });
    expect(out.undo_steps).toBe(s.steps);
    // The hero's neutrals are grey, so the shot's are taken to grey.
    expect(Math.abs(out.reference.target.temperature)).toBeLessThan(1);
  });

  it("takes the shot's neutrals to the hero's own warm balance, not to grey", async () => {
    const warm: (x: number, y: number) => Rgb = (x, y) => {
      const [r, g, b] = base(x, y);
      return [clamp01(r * 1.06), g, b * 0.9];
    };
    const ae = fakeAe({ ref: warm, shot: (x, y) => condition(base(x, y)) });
    const out = await run(ae, { iterations: 6 });
    expect(out.reference.neutral.source).toBe("found");
    expect(out.reference.target.temperature).toBeLessThan(-10);
    expect(Math.abs(out.shots[0].left_after.temperature)).toBeLessThanOrEqual(1.5);
    const grey = await run(fakeAe({ ref: warm, shot: (x, y) => condition(base(x, y)) }), { iterations: 6, neutral_target: "grey" });
    expect(grey.reference.target.temperature).toBe(0);
    expect(grey.shots[0].values.temperature).toBeLessThan(out.shots[0].values.temperature);
  });

  it("a shot with no neutral surface keeps its white balance and says why; the rest is matched", async () => {
    const ae = fakeAe({ ref: base, shot: (x, y) => condition(sunset(x, y)) });
    const out = await run(ae, { iterations: 6, match: ["exposure", "temperature", "tint"] });
    const s = out.shots[0];
    expect(s.matched).toEqual(["exposure"]);
    expect(s.skipped.map((k: any) => k.slider)).toEqual(["temperature", "tint"]);
    expect(s.skipped[0].why).toMatch(/no neutral areas/);
    expect(s.values).toEqual({ exposure: expect.any(Number) });
    expect(ae.calls.filter((c) => c.fn === "gradeLumetriApply").every((c) => Object.keys(c.args.values).join() === "exposure")).toBe(true);
  });

  it("dry_run measures and estimates and writes nothing", async () => {
    const ae = fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) });
    const out = await run(ae, { dry_run: true });
    expect(out.applied).toBe(false);
    expect(out.shots[0].estimate.exposure).toBeGreaterThan(0);
    expect(ae.fns()).not.toContain("gradeLumetriApply");
    expect(ae.fns()).not.toContain("checkGuard");
  });

  it("the dry-run estimate for a darker, cooler, flatter shot has the signs a person would expect for Exposure, Contrast and Temperature", async () => {
    const out = await run(fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) }), { dry_run: true });
    const e = out.shots[0].estimate;
    expect(e.exposure).toBeGreaterThan(0);
    expect(e.contrast).toBeGreaterThan(0);
    expect(e.temperature).toBeGreaterThan(0);
  });

  it("refuses a shot that already has the effect without replace_existing, the hero as a shot, and renders nothing", async () => {
    const ae = fakeAe({ ref: base, shot: base, existing: { exposure: 0.4 } });
    const out = await run(ae);
    expect(out).toMatchObject({ ok: false, error: "bad_args" });
    expect(out.message).toMatch(/replace_existing/);
    expect(ae.fns()).not.toContain("snapshotFrame");
    const twice = await run(fakeAe({ ref: base, shot: base }), { shots: [{ comp_id: 1, layer: { id: REF } }] });
    expect(twice.message).toMatch(/is the reference/);
  });

  it("with replace_existing it continues from the effect's sliders", async () => {
    const ae = fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)), existing: { exposure: 0.4, highlights: -20 } });
    const out = await run(ae, { replace_existing: true, iterations: 6 });
    expect(out.ok).toBe(true);
    expect(out.shots[0].converged).toBe(true);
    // Highlights is never solved: it stays as the user left it.
    expect(ae.state.q!.highlights).toBe(-20);
    expect(ae.calls.filter((c) => c.fn === "gradeLumetriApply").every((c) => !("highlights" in c.args.values))).toBe(true);
  });

  it("a clipped hero top is matched one-sided: Whites only has to reach it, and the median is not pushed past the hero's", async () => {
    // The hero's sky is clipped (13% of the frame at 255); the shot's own sky is a little under it and the rest a touch darker.
    const heroSky = (x: number, y: number): Rgb => (y < 12 ? [1, 1, 1] : base(x, y));
    const shot = (x: number, y: number): Rgb => (y < 12 ? [0.93, 0.93, 0.93] : (base(x, y).map((v) => v * 0.9) as Rgb));
    const ae = fakeAe({ ref: heroSky, shot });
    const out = await run(ae, { iterations: 10, white_balance: "off" });
    expect(out.reference.one_sided).toEqual([expect.objectContaining({ slider: "whites", kind: "at_least" })]);
    expect(out.notes.join(" ")).toMatch(/hero's top is clipped \(p98 [\d.]+\): Whites matched as at least/);
    const s = out.shots[0];
    expect(s.one_sided).toEqual(out.reference.one_sided);
    // Whites is a shortfall only: never positive in the answer, and within tolerance once the shot reaches the hero's top.
    expect(s.left_before.whites).toBeLessThan(-2);
    expect(s.left_after.whites).toBeLessThanOrEqual(0);
    expect(s.left_after.whites).toBeGreaterThanOrEqual(-2.01);
    // The median is not dragged past the hero's: it lands within tolerance, not 10+ levels over.
    expect(s.left_after.exposure).toBeLessThanOrEqual(2.01);
    expect(s.left_after.exposure).toBeGreaterThanOrEqual(-2.01);
    // (Whether every other slider settles inside tolerance in the simulation's steps is not what this checks.)
  });

  it("colour_check warns when the neutral measures match but the mid tones' average colour does not, and never turns converged into a pass or a fail", async () => {
    // The same grey wall in both; the rest of the picture is a green surface in the hero and a warmer, olive one in the
    // shot (both off the blue-amber axis, so neither is taken for a neutral): the neutrals agree, the picture does not.
    const wall: Rgb = [0.5, 0.5, 0.5];
    const hero = (x: number, y: number): Rgb => (y >= 75 ? [0.07, 0.07, 0.08] : x < 80 ? wall : [0.3, 0.52, 0.3]);
    const shot = (x: number, y: number): Rgb => (y >= 75 ? [0.07, 0.07, 0.08] : x < 80 ? wall : [0.38, 0.4, 0.3]);
    const ae = fakeAe({ ref: hero, shot });
    const out = await run(ae, { iterations: 6, tolerance_levels: 3 });
    const s = out.shots[0];
    expect(s.matched).toContain("temperature");
    // The neutral measures (the wall) say matched ...
    expect(Math.abs(s.left_after.temperature)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(s.left_after.tint)).toBeLessThanOrEqual(1.5);
    // ... and the average colour says otherwise: a warn with the numbers, in percent, and what to do about it.
    expect(s.colour_check.verdict).toBe("warn");
    expect(s.colour_check.neutrals_matched).toBe(true);
    expect(Math.abs(s.colour_check.temperature)).toBeGreaterThan(s.colour_check.limit);
    expect(s.colour_check.units).toMatch(/log ratio x100/);
    expect(s.colour_check.sentence).toMatch(/same kind of scene/);
    expect(s.colour_check.sentence).toMatch(/`neutral` by hand/);
    expect(out.notes.join(" ")).toMatch(/Shot 1: The neutral areas match the hero's, but the mid tones' average colour differs/);
    // `converged` stays what the sliders say: the warning does not flip it either way.
    expect(s.converged).toBe(s.worst_left <= 3.01);
  });

  it("colour_check passes for a shot that really is matched, and is absent when white balance is not matched on neutrals", async () => {
    const out = await run(fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) }), { iterations: 6 });
    expect(out.shots[0].converged).toBe(true);
    expect(out.shots[0].colour_check.verdict).toBe("pass");
    const off = await run(fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) }), { iterations: 6, white_balance: "off" });
    expect(off.shots[0].colour_check).toBeUndefined();
  });

  it("looks for the neutrals again on the final render and says so when they are the same grey", async () => {
    const out = await run(fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) }), { iterations: 6 });
    const s = out.shots[0];
    expect(s.converged).toBe(true);
    expect(s.neutral_recheck.verdict).toBe("same");
    expect(Math.abs(s.neutral_recheck.difference.temperature)).toBeLessThan(s.neutral_recheck.limit);
    expect(s.neutral_recheck.action).toBe("none");
    // A neutral given by hand is not looked for again.
    const hand = await run(fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) }), { iterations: 6, shots: [{ comp_id: 1, layer: { id: SHOT }, neutral: { kind: "rect", rect: [0, 0, 48, 72] } }] });
    expect(hand.shots[0].neutral_recheck).toBeUndefined();
  });

  it("marks a shot not converged, with the numbers, when the finder picks a different grey on the final render", async () => {
    const ae = fakeAe({ ref: base, shot: (x, y) => condition(base(x, y)) });
    // After the first write the finder (stand-in) lands on the skin-coloured ramp instead of the wall.
    const ramp: Array<[number, number, number, number]> = [];
    for (let bx = 64; bx < 104; bx += 8) for (let by = 8; by < 64; by += 8) ramp.push([bx, by, bx + 8, by + 8]);
    finder.flip = (o) => (ae.calls.some((c) => c.fn === "gradeLumetriApply") ? { ...o, blocks: ramp } : o);
    const out = await run(ae, { iterations: 6 });
    const s = out.shots[0];
    expect(s.steps).toBeGreaterThan(0);
    expect(s.neutral_recheck.verdict).toBe("differs");
    expect(s.neutral_recheck.action).toBe("marked_not_converged");
    expect(Math.abs(s.neutral_recheck.difference.temperature)).toBeGreaterThan(s.neutral_recheck.limit);
    // The sliders themselves were within tolerance, the answer is not a pass.
    expect(s.worst_left).toBeLessThanOrEqual(2.01);
    expect(s.converged).toBe(false);
    expect(out.notes.join(" ")).toMatch(/Shot 1: after the match the neutral finder picks a different grey: temperature .* Marked not converged rather than run a second pass/);
  });

  it("writes nothing for a shot that already matches", async () => {
    const ae = fakeAe({ ref: base, shot: base });
    const out = await run(ae);
    expect(out.shots[0].steps).toBe(0);
    expect(out.shots[0].applied).toBe(false);
    expect(ae.fns()).not.toContain("gradeLumetriApply");
  });
});
