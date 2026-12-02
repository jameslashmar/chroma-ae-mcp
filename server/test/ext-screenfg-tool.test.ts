import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PanelHost } from "../src/panel-host.js";
import { QuarantineStore } from "../src/quarantine.js";
import { SingleWriterQueue } from "../src/queue.js";
import type { ToolContext } from "../src/tools/common.js";
import { clearImportLutCache } from "../src/tools/ext/import-lut.js";
import { AeScreenForegroundSchema, screenfgTools } from "../src/tools/ext/screenfg.js";

// The sheet goes to the data dir's frames folder: keep it out of the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-screenfg-"));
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
const tmpDirs: string[] = [];
afterEach(() => {
  // What AE does to an imported PNG is measured once per project setting: each test measures its own.
  clearImportLutCache();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Out = Record<string, any>;
const tool = screenfgTools[0];

// ---------- a plate: a green screen (the area) with a skin disc crossing it, its edge carrying some screen ----------

const W = 160;
const H = 120;
const GREEN = [97, 181, 57];
const SKIN = [184, 140, 115];
const NEW = [128, 190, 250];
const AREA = { x0: 20, y0: 15, x1: 140, y1: 105 };
const inArea = (x: number, y: number) => x >= AREA.x0 && x < AREA.x1 && y >= AREA.y0 && y < AREA.y1;

/** The subject's true coverage at (x, y) and time t: a disc of radius 18 moving right, with a 2 px soft edge. */
function cover(x: number, y: number, t: number): number {
  const cx = 55 + 30 * t;
  const d = Math.hypot(x + 0.5 - cx, y + 0.5 - 60);
  return Math.min(1, Math.max(0, (18 - d) / 2 + 0.5));
}

interface KeyState {
  enabled: boolean;
  colour: number[];
  cb: number;
  cw: number;
  despot?: number;
}

/** Blue tracking markers on the screen, fixed to it: 6 x 6 px squares. */
const MARKERS: Array<[number, number]> = [[110, 25], [125, 90], [40, 95], [100, 40]];
const BLUE = [52, 84, 230];
const onMarker = (x: number, y: number) => MARKERS.some(([mx, my]) => x >= mx && x < mx + 6 && y >= my && y < my + 6);

/** Black-and-white checker markers fixed to the screen (they ride its pin, 3 px a frame): 8 x 8 px, quarters alternating. */
const PLAIN: Array<[number, number]> = [[0.15, 0.2], [0.6, 0.2], [0.15, 0.75], [0.5, 0.5]];
function plainAt(x: number, y: number, t: number): number[] | null {
  const f = Math.round(t * 10);
  for (const [u, v] of PLAIN) {
    const mx = 20 + 3 * f + u * 120;
    const my = 15 + v * 90;
    if (x >= mx && x < mx + 8 && y >= my && y < my + 8) return (x - mx < 4) === (y - my < 4) ? [12, 12, 14] : [240, 240, 236];
  }
  return null;
}

/** The plate's pixel; a screen that is no key colour (`grey`) for the refusal test; with or without markers. */
function platePx(x: number, y: number, t: number, grey: boolean, markers = false, plain = false, bar = false): number[] {
  const a = cover(x, y, t);
  const screen = grey ? [120, 120, 125] : markers && onMarker(x, y) ? BLUE : bar && y >= 95 && y < 99 ? [10, 10, 12] : plain && inArea(x, y) ? (plainAt(x, y, t) ?? GREEN) : GREEN;
  if (!inArea(x, y)) return [40, 40, 45];
  // The old screen bleeds into the subject's edge: its colour mixed in where the coverage is under 1.
  return [0, 1, 2].map((c) => a * SKIN[c] + (1 - a) * screen[c]);
}

/** A Keylight stand-in: the raw matte is 0.1 on the screen and 0.88 inside the subject, clipped as set; markers are opaque unless their colour was changed to the key's. */
function keyAlpha(x: number, y: number, t: number, k: KeyState, markers = false, changed = false): number {
  if (!inArea(x, y)) return 1;
  const raw = markers && onMarker(x, y) && cover(x, y, t) < 0.5 && !changed ? 0.95 : 0.1 + 0.78 * cover(x, y, t);
  const lo = k.cb / 100;
  const hi = k.cw / 100;
  return Math.min(1, Math.max(0, (raw - lo) / Math.max(1e-3, hi - lo)));
}

function png(f: (x: number, y: number) => number[]): PNG {
  const p = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = f(x, y);
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) p.data[i + c] = Math.max(0, Math.min(255, Math.round(v[c])));
      p.data[i + 3] = Math.max(0, Math.min(255, Math.round((v[3] ?? 1) * 255)));
    }
  }
  return p;
}

interface FakeOpts {
  grey?: boolean;
  markers?: boolean;
  plain?: boolean;
  /** The host lays the plain markers' sequence over the plate (Calculations) instead of cutting them out. */
  paint?: boolean;
  projectPath?: string;
  /** Parts already there: all, some (marked as this tool's), or only a comp and layer of the user's with the KEY's name. */
  existing?: "all" | "some" | "foreign";
  /** What the earlier parts copied from their insert (their source, span and pin against the insert now), and the layer they were copied from when it is not this insert. */
  copies?: Array<Record<string, unknown>>;
  owner?: { index: number; id: number; name: string } | null;
  info?: Record<string, any>;
  insert?: Record<string, any>;
  failRenders?: boolean;
  breakRead?: (read: any) => void;
  /** Part comps the host's remove kept because other comps still use them. */
  kept?: Array<{ name: string; used_in: string[] }>;
  /** The import probe: what an imported PNG's values come back as (default: as written), how much each channel leaks into the others, or a probe that fails. */
  importCurve?: (v: number) => number;
  importMix?: number;
  probeFails?: boolean;
  /** A black bar right across the screen (y 95-98): plain, but it runs on, so it is no marker. */
  bar?: boolean;
  /** Seconds each render takes on a faked clock. */
  renderSeconds?: number;
  /** The plain markers' pass renders the KEY comp at half size (its frames are 2000 and up). */
  smallMarkersRenders?: boolean;
}

/** The import probe's comp (import-lut.ts: a ramp imported into a comp of its own and rendered). */
const PROBE = 90;
const IDS = { key: 50, area: 51, wrap: 52, wrap_in: 61, wrap_out: 62, wrapL: 63, keyL: 64, areaL: 65, insert: 66 };

function fakeAe(opts: FakeOpts = {}) {
  const calls: Array<{ fn: string; args: any }> = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chroma-screenfg-q-"));
  tmpDirs.push(dir);
  const queue = new SingleWriterQueue();
  const quarantine = new QuarantineStore(path.join(dir, "quarantine.json"));
  const key: KeyState = { enabled: false, colour: [0, 0, 0], cb: 0, cw: 100 };
  const wrap = { opacity: 0, colour: [0, 1, 0], map: 1, light: 2 };
  let grow = 2;
  let mb: { angle: number; phase: number } | null = null;
  let ctc: { from: number[]; to: number[] } | null = null;
  // The plain markers' hold-out: its first file and where it starts (the MARKERS layer in the KEY comp).
  let holdout: { first: string; start: number } | null = null;
  const holdoutAt = (t: number): PNG | null => {
    if (!holdout) return null;
    const i = Math.round((t - holdout.start) * 10);
    const file = holdout.first.replace(/_00000.png$/, `_${String(i).padStart(5, "0")}.png`);
    return fs.existsSync(file) ? PNG.sync.read(fs.readFileSync(file)) : null;
  };
  let built = opts.existing === "all";
  const ok = (result: unknown) => ({ ok: true, result, durationMs: 1 });
  const layerRead = (id: number, index: number, o: Record<string, unknown> = {}) => ({ index, id, name: `L${id}`, enabled: true, blending_mode: "normal", matte_id: null, matte_type: "none", opacity: 100, source_id: null, effects: [], ...o });
  const read = () => ({
    layers: {
      wrap_in: layerRead(IDS.wrap_in, 1, { blending_mode: "add", matte_id: IDS.wrapL, matte_type: "luma", opacity: wrap.opacity, effects: [{ match: "ADBE Box Blur2", enabled: true, params: { "ADBE Box Blur2-0001": wrap.light } }] }),
      wrap_out: layerRead(IDS.wrap_out, 2, { blending_mode: "subtract", matte_id: IDS.wrapL, matte_type: "luma", opacity: wrap.opacity, effects: [{ match: "ADBE Fill", enabled: true, params: { "ADBE Fill-0002": [...wrap.colour, 1] } }, { match: "ADBE Box Blur2", enabled: true, params: { "ADBE Box Blur2-0001": wrap.light } }] }),
      wrap: layerRead(IDS.wrapL, 3, { enabled: false }),
      key: layerRead(IDS.keyL, 4, { matte_id: IDS.areaL, matte_type: "alpha" }),
      area: layerRead(IDS.areaL, 5, { enabled: false }),
      insert: layerRead(IDS.insert, 6, { effects: mb ? [{ match: "CC Force Motion Blur", enabled: true, params: { "CC Force Motion Blur-0003": mb.angle, "CC Force Motion Blur-0005": mb.phase } }] : [] }),
    },
    inner: {
      key: layerRead(70, 1, {
        effects: [
          ...(ctc ? [{ match: "ADBE Change To Color", enabled: true, params: { "ADBE Change To Color-0001": [...ctc.from, 1], "ADBE Change To Color-0002": [...ctc.to, 1] } }] : []),
          { match: "Keylight 906", enabled: key.enabled, params: { "Keylight 906-0019": 2, "Keylight 906-0004": [...key.colour, 1], "Keylight 906-0012": key.cb, "Keylight 906-0013": key.cw, "Keylight 906-0018": key.despot ?? 0 } },
        ],
      }),
      area: layerRead(71, 1, { effects: [{ match: "ADBE Minimax", enabled: true, params: { "ADBE Minimax-0002": grow, "ADBE Minimax-0003": 2 } }] }),
      wrap: [layerRead(72, 1, { name: "alpha", blending_mode: "multiply" }), layerRead(73, 2, { effects: [{ match: "ADBE Invert", enabled: true, params: {} }, { match: "ADBE Box Blur2", enabled: true, params: { "ADBE Box Blur2-0001": wrap.map } }] })],
      markers: holdout
        ? {
            ...layerRead(80, 1, opts.paint ? { name: "Phone MARKERS", enabled: false } : { name: "Phone MARKERS", blending_mode: "silhouette_alpha" }),
            start: holdout.start,
            frames: fs.readdirSync(path.dirname(holdout.first)).filter((n) => n.endsWith(".png")).length,
            layer_index: 1,
            paint: opts.paint ? { enabled: true, index: ctc ? 2 : 1, keylight_index: ctc ? 3 : 2, second_layer: 1, opacity: 1 } : null,
          }
        : null,
    },
    order: [61, 62, 63, 64, 65, 66],
    comps: { key: { id: IDS.key }, area: { id: IDS.area }, wrap: { id: IDS.wrap } },
  });
  const parts = {
    comps: { key: { id: IDS.key, name: "Phone KEY" }, area: { id: IDS.area, name: "Phone AREA" }, wrap: { id: IDS.wrap, name: "Phone WRAP" } },
    layers: {
      wrap_in: { index: 1, id: IDS.wrap_in },
      wrap_out: { index: 2, id: IDS.wrap_out },
      wrap: { index: 3, id: IDS.wrapL },
      key: { index: 4, id: IDS.keyL },
      area: { index: 5, id: IDS.areaL },
      insert: { index: 6, id: IDS.insert },
    },
  };
  // The insert's pin corners on every frame of its span (10 fps, 1 s): moving 3 px a frame.
  const frames = Array.from({ length: 10 }, (_, f) => ({ t: f / 10, c: [[20 + 3 * f, 15], [140 + 3 * f, 15], [20 + 3 * f, 105], [140 + 3 * f, 105]], p: [80, 60] }));
  const existing = () =>
    opts.existing === "foreign"
      ? { layers: { key: { index: 4, id: IDS.keyL, source_id: IDS.key, marked: false }, area: null, wrap: null, wrap_in: null, wrap_out: null }, comps: { key: { id: IDS.key, marked: false }, area: null, wrap: null } }
      : built || opts.existing
      ? {
          layers: {
            key: { index: 4, id: IDS.keyL, source_id: IDS.key, marked: true },
            area: opts.existing === "some" ? null : { index: 5, id: IDS.areaL, source_id: IDS.area, marked: true },
            wrap: { index: 3, id: IDS.wrapL, source_id: IDS.wrap, marked: true },
            wrap_in: { index: 1, id: IDS.wrap_in, marked: true },
            wrap_out: { index: 2, id: IDS.wrap_out, marked: true },
          },
          comps: { key: { id: IDS.key, marked: true }, area: { id: IDS.area, marked: true }, wrap: { id: IDS.wrap, marked: true } },
          ...(opts.copies ? { copies: opts.copies } : {}),
          ...(opts.owner !== undefined ? { owner: opts.owner } : {}),
        }
      : { layers: { key: null, area: null, wrap: null, wrap_in: null, wrap_out: null }, comps: { key: null, area: null, wrap: null } };
  const host = new PanelHost({
    evalScript: async (script) => {
      const fn = script.slice("__chromaAe.".length, script.indexOf("("));
      const args = JSON.parse(script.slice(script.indexOf("(") + 1, script.lastIndexOf(")")));
      calls.push({ fn, args });
      if (fn === "checkGuard") return ok({ ok: true, project_path: opts.projectPath ?? "<unsaved>", comp_id: 1, comp_is_valid: true });
      if (fn === "screenfgInfo") {
        return ok({
          comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: 10, duration: 1, motion_blur: false, shutter_angle: 180, shutter_phase: -90 },
          ae_version: "27.0",
          can_set_track_matte: true,
          has_subtract: true,
          name: "Phone",
          insert: { index: 6, id: IDS.insert, name: "Phone INSERT", locked: false, enabled: true, in_point: 0, out_point: 1, source_kind: "comp", source_pixel_aspect: 1, motion_blur: false, opacity_keyed: false, effects: [], pin: "CC Power Pin", force_mb: null, frames, frames_truncated: false, ...opts.insert },
          plate: { index: 7, id: 99, name: "Plate", locked: false, enabled: true, source_kind: "footage" },
          plate_has_keylight: false,
          existing: existing(),
          ...opts.info,
        });
      }
      if (fn === "screenfgApply") {
        if (args.mode === "build") {
          built = true;
          grow = args.grow_px;
          wrap.map = args.map_radius;
          wrap.light = args.light_radius;
          if (args.insert_mb) mb = args.insert_mb;
          return ok({ built: true, name: args.name, ...parts, inner: { key: 70, area: 71, wrap_blur: 73 }, insert_mb: args.insert_mb ? { added: true, ...args.insert_mb } : null });
        }
        if (args.mode === "set") {
          const k = args.keylight;
          if (k) {
            if (k.enabled !== undefined) key.enabled = k.enabled;
            if (k.colour) key.colour = k.colour;
            if (k.clip_black !== undefined) key.cb = k.clip_black;
            if (k.clip_white !== undefined) key.cw = k.clip_white;
            if (k.despot_white !== undefined) key.despot = k.despot_white;
          }
          const w = args.wrap;
          if (w) {
            if (w.opacity !== undefined) wrap.opacity = w.opacity;
            if (w.colour) wrap.colour = w.colour;
            if (w.map_radius !== undefined) wrap.map = w.map_radius;
            if (w.light_radius !== undefined) wrap.light = w.light_radius;
          }
          if (args.grow_px !== undefined) grow = args.grow_px;
          if (args.insert_mb) mb = args.insert_mb;
          if (args.markers === null) ctc = null;
          else if (args.markers) ctc = { from: args.markers.from, to: args.markers.to };
          if (args.plain_markers === null) holdout = null;
          return ok({ set: ["done"], insert_mb: args.insert_mb ?? null });
        }
        if (args.mode === "markers") {
          holdout = { first: args.plain_markers.first_file, start: args.plain_markers.start };
          return ok({ mode: opts.paint && args.plain_markers.cut !== true ? "paint" : "cut", replaced: false, layer: { index: 1, id: 80, name: "Phone MARKERS" }, sequence: { id: 81 } });
        }
        if (args.mode === "remove") return ok({ removed: { layers: ["a", "b", "c", "d", "e"], comps: opts.kept ? [] : ["K", "A", "W"] }, kept: opts.kept ?? [] });
      }
      if (fn === "occluderProbeBegin") {
        if (opts.probeFails) throw new Error("the probe image could not be imported");
        return ok({ comp_id: PROBE, item_id: PROBE + 1 });
      }
      if (fn === "occluderProbeEnd") return ok({ removed: [PROBE, PROBE + 1] });
      if (fn === "screenfgRead") {
        const r = read();
        opts.breakRead?.(r);
        return ok(r);
      }
      if (fn === "snapshotFrame") {
        if (opts.failRenders) throw new Error("render failed");
        // A slow render, on the clock the render budget reads (the test fakes Date).
        if (opts.renderSeconds) vi.setSystemTime(Date.now() + opts.renderSeconds * 1000);
        const t = args.time;
        let pic: PNG;
        if (args.comp_id === PROBE) {
          // The ramp (rows grey, red, green, blue, 0-255) as AE shows it once imported.
          pic = new PNG({ width: 256, height: 4 });
          const cv = opts.importCurve ?? ((v: number) => v);
          for (let y = 0; y < 4; y++) {
            for (let x = 0; x < 256; x++) {
              const o = (y * 256 + x) * 4;
              for (let c = 0; c < 3; c++) pic.data[o + c] = y === 0 || y === c + 1 ? cv(x) : x > 0 ? (opts.importMix ?? 0) : 0;
              pic.data[o + 3] = 255;
            }
          }
        } else if (opts.smallMarkersRenders && /_f2\d\d\d_/.test(args.output_path)) pic = new PNG({ width: W / 2, height: H / 2 });
        else if (args.comp_id === IDS.area) pic = png((x, y) => [255, 255, 255, inArea(x, y) ? 1 : 0]);
        else if (args.comp_id === IDS.key) {
          const ho = holdoutAt(t);
          pic = png((x, y) => {
            const p = platePx(x, y, t, !!opts.grey, !!opts.markers, !!opts.plain, !!opts.bar);
            const cut = ho ? 1 - ho.data[(y * W + x) * 4 + 3] / 255 : 1;
            const plainOpaque = !!opts.plain && plainAt(x, y, t) !== null && inArea(x, y) && cover(x, y, t) < 0.5;
            const a = plainOpaque ? 1 : keyAlpha(x, y, t, key, !!opts.markers, !!ctc);
            return key.enabled ? [...p, a * cut] : [...p, cut];
          });
        } else {
          pic = png((x, y) => {
            const p = platePx(x, y, t, !!opts.grey, !!opts.markers);
            const a = keyAlpha(x, y, t, key, !!opts.markers, !!ctc);
            return [0, 1, 2].map((c) => a * p[c] + (1 - a) * NEW[c]);
          });
        }
        fs.mkdirSync(path.dirname(args.output_path), { recursive: true });
        fs.writeFileSync(args.output_path, PNG.sync.write(pic));
        return ok({ path: args.output_path, time: t });
      }
      throw new Error(`Unexpected script: ${script}`);
    },
    queue,
    quarantine,
  });
  const ctx: ToolContext = { bridge: host, queue, quarantine };
  return { ctx, calls, fns: () => calls.map((c) => c.fn), state: { key, wrap, get mb() { return mb; } } };
}

const run = async (extra: Record<string, unknown> = {}, ae = fakeAe()) => {
  const out = (await tool.handler(AeScreenForegroundSchema.parse({ comp_id: 1, insert: { name: "Phone INSERT" }, expect: { project_path: "<unsaved>" }, max_samples: 4, ...extra }), ae.ctx)) as Out;
  return { out, ae };
};

describe("ae_screen_foreground (the tool, against a fake bridge)", () => {
  it("builds, measures the screen colour, the clips and the wrap on renders, writes them in three guarded writes, and checks the result", async () => {
    const { out, ae } = await run();
    expect(out.ok).toBe(true);
    expect(out.mode).toBe("built");
    // Three guarded writes: build, Keylight on, clips and wrap.
    const applies = ae.calls.filter((c) => c.fn === "screenfgApply");
    expect(applies.map((c) => c.args.mode)).toEqual(["build", "set", "set"]);
    expect(applies[0].args).toMatchObject({ name: "Phone", insert: { index: 6, id: IDS.insert }, plate: { index: 7, id: 99 } });
    // The plate it keyed, named: a wrong guess shows.
    expect(out.plate).toEqual({ index: 7, id: 99, name: "Plate" });
    expect(out.receipts).toHaveLength(3);
    for (const r of out.receipts) expect(r.matches).toBe(true);
    // The screen colour, measured on the plate inside the area.
    out.key.screen_colour_8bit.forEach((v: number, c: number) => expect(Math.abs(v - GREEN[c])).toBeLessThanOrEqual(3));
    expect(out.key.screen).toBe("green");
    // The clips: just above the screen's raw 0.1 and just under the subject's 0.88.
    expect(out.key.clip_black).toBeCloseTo(12, 0);
    expect(out.key.clip_white).toBeCloseTo(86, 0);
    expect(ae.state.key).toMatchObject({ enabled: true, cb: out.key.clip_black, cw: out.key.clip_white });
    // The wrap: the edge carries the old screen (the plate mixes it in), so it is fitted and written.
    expect(out.wrap.fit).not.toBeNull();
    expect(out.wrap.strength).toBeGreaterThan(0);
    expect(ae.state.wrap.opacity).toBeCloseTo(out.wrap.strength * 100, 1);
    expect(ae.state.wrap.colour.map((v: number) => Math.round(v * 255))).toEqual(out.key.screen_colour_8bit);
    // The insert moves 3 px a frame and had no motion blur: CC Force Motion Blur, centred.
    expect(out.insert_motion_blur.set).toEqual({ angle: 180, phase: -90 });
    expect(ae.state.mb).toEqual({ angle: 180, phase: -90 });
    // The check: the subject is solid, nothing of the old screen is left, the subject's colour is the plate's.
    expect(out.check.quality.fg_see_through_pct).toBe(0);
    expect(out.check.quality.screen_left_p999).toBe(0);
    expect(out.check.quality.fg_colour_shift_levels).toBe(0);
    expect(out.check.edge.length).toBeGreaterThan(0);
    expect(fs.existsSync(out.sheet_path)).toBe(true);
    expect(out.measured_on.length).toBe(4);
  });

  it("finds black-and-white checker markers by shape, writes their hold-out on every frame, and cuts them out of the key", async () => {
    const proj = path.join(dataDir, "proj.aep");
    const ae = fakeAe({ plain: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj });
    const { out } = await run({ expect: { project_path: proj } }, ae);
    expect(out.ok).toBe(true);
    const pm = out.key.plain_markers;
    expect(pm.found).toBe(4);
    expect(pm.frames).toBe(10);
    expect(pm.of).toBe(10);
    expect(pm.held_out_px_mean).toBeGreaterThan(4 * 40);
    // A fourth guarded write puts the hold-out on top of the KEY comp; its receipt matches.
    const applies = ae.calls.filter((c) => c.fn === "screenfgApply");
    expect(applies.map((c) => c.args.mode)).toEqual(["build", "markers", "set", "set"]);
    expect(applies[1].args.plain_markers).toMatchObject({ fps: 10, start: 0 });
    for (const r of out.receipts) expect(r.matches).toBe(true);
    // Frame 3's hold-out: a marker's quarter is cut, the screen round it and the subject are not.
    const f3 = PNG.sync.read(fs.readFileSync(path.join(pm.folder, "Phone_markers_00003.png")));
    const at = (x: number, y: number) => f3.data[(y * W + x) * 4 + 3];
    const mx = 20 + 9 + 0.6 * 120;
    expect(at(Math.floor(mx + 1), 15 + 18 + 1)).toBe(255);
    expect(at(64, 60)).toBe(0);
    expect(at(120, 50)).toBe(0);
    // The markers do not count as subject when the clips are judged: Clip White stays the subject's.
    expect(out.key.clip_white).toBeCloseTo(86, 0);
    expect(out.notes.join(" ")).toContain("plain (black-and-white) marker(s) on the screen");
  });

  it("paints the checker markers out with the screen round them, over the plate just before Keylight, when the plate is laid 1:1", async () => {
    const proj = path.join(dataDir, "proj.aep");
    const ae = fakeAe({ plain: true, paint: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj });
    const { out } = await run({ expect: { project_path: proj } }, ae);
    expect(out.ok).toBe(true);
    const pm = out.key.plain_markers;
    expect(pm.mode).toBe("paint");
    for (const r of out.receipts) expect(r.matches).toBe(true);
    // Frame 3: a marker's quarter carries the screen's colour (green over red and blue), not white, at full alpha.
    const f3 = PNG.sync.read(fs.readFileSync(path.join(pm.folder, "Phone_markers_00003.png")));
    const px = (x: number, y: number) => Array.from(f3.data.slice((y * W + x) * 4, (y * W + x) * 4 + 4));
    const [r, g, b, a] = px(Math.floor(20 + 9 + 0.6 * 120 + 1), 15 + 18 + 1);
    expect(a).toBe(255);
    expect(g).toBeGreaterThan(r + 40);
    expect(g).toBeGreaterThan(b + 40);
    expect(px(64, 60)[3]).toBe(0);
    expect(out.notes.join(" ")).toContain("painted out with the screen round them");
  });

  it("keeps a marker given by place with too small a radius, and says when one given is left out", async () => {
    const proj = path.join(dataDir, "given", "proj.aep");
    // The first checker's centre at 0 s (8 x 8 px: its corners reach 5.7 px), given at 3 px: before, dropped with no word.
    const small = await run({ expect: { project_path: proj }, markers: { at: [[42, 37]], radius_px: 3 } }, fakeAe({ plain: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj }));
    expect(small.out.ok).toBe(true);
    expect(small.out.key.plain_markers).toMatchObject({ found: 1, frames: 10 });
    expect(small.out.key.plain_markers.held_out_px_mean).toBeGreaterThan(40);
    // A place on a black bar right across the screen: its print runs on however far it is followed, so it is no marker.
    const bar = await run({ expect: { project_path: proj }, markers: { at: [[80, 96.5]], radius_px: 3 } }, fakeAe({ bar: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj }));
    expect(bar.out.ok).toBe(true);
    expect(bar.out.key.plain_markers).toBeNull();
    expect(bar.out.notes.join(" ")).toMatch(/1 of the 1 marker\(s\) given by place were left out: each one's print runs on past where a marker reaches, even followed out to 2.5 times radius_px \(3 px\)/);
  });

  it("writes the markers' paint through what AE's colour management does to an imported PNG, and cuts when it cannot", async () => {
    const comp = (o: Record<string, unknown>) => ({ comp: { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: 10, duration: 1, motion_blur: false, shutter_angle: 180, shutter_phase: -90, ...o } });
    const ins = { anchor: [80, 60], scale: [100, 100] };
    // A Rec.709 Gamma 2.4 project: an imported PNG's values come back lighter (in AE, 40 came back as 51).
    const curve = (v: number) => Math.round(255 * Math.pow(v / 255, 0.8));
    const proj = path.join(dataDir, "colour", "proj.aep");
    const { out, ae } = await run({ expect: { project_path: proj } }, fakeAe({ plain: true, paint: true, importCurve: curve, insert: ins, projectPath: proj, info: comp({ working_space: "Rec.709 Gamma 2.4" }) }));
    expect(out.ok).toBe(true);
    const pm = out.key.plain_markers;
    expect(pm.mode).toBe("paint");
    expect(pm.import_colour).toMatchObject({ measured: true, round_trip_unchanged: false });
    expect(ae.fns()).toContain("occluderProbeEnd");
    // A marker's quarter on frame 3, painted: written darker, so that what AE shows of it is the screen's colour.
    const f3 = PNG.sync.read(fs.readFileSync(path.join(pm.folder, "Phone_markers_00003.png")));
    const i = ((15 + 18 + 1) * W + Math.floor(20 + 9 + 0.6 * 120 + 1)) * 4;
    const written = [f3.data[i], f3.data[i + 1], f3.data[i + 2]];
    expect(f3.data[i + 3]).toBe(255);
    written.forEach((v, c) => expect(Math.abs(curve(v) - GREEN[c])).toBeLessThanOrEqual(4));
    expect(written[1]).toBeLessThan(GREEN[1] - 10);
    expect(out.notes.join(" ")).toMatch(/AE converts imported PNGs on this project \(working space Rec.709 Gamma 2.4\): the markers' paint was written through the measured inverse/);
    // A working space that mixes the channels, or a probe that failed: cut out of the key (alpha only), not painted.
    for (const [o, why] of [
      [{ importMix: 12 }, /mixes the channels of an imported PNG \(up to 12 levels\)/],
      [{ probeFails: true }, /what AE does to an imported PNG on this project could not be measured \(.*could not be imported\)/],
    ] as Array<[FakeOpts, RegExp]>) {
      const p2 = path.join(dataDir, "colour2", `p${Object.keys(o)[0]}.aep`);
      const cut = await run({ expect: { project_path: p2 } }, fakeAe({ plain: true, paint: true, insert: ins, projectPath: p2, ...o }));
      expect(cut.out.ok).toBe(true);
      expect(cut.ae.calls.find((c) => c.fn === "screenfgApply" && c.args.mode === "markers")!.args.plain_markers.cut).toBe(true);
      expect(cut.out.key.plain_markers.mode).toBe("cut");
      expect(cut.out.notes.join(" ")).toMatch(why);
    }
  });

  it("says when a long insert's pins, and so the markers' hold-out, stop before its end", async () => {
    const proj = path.join(dataDir, "long", "proj.aep");
    // The host read the pins on the first frames only (3000 in AE; 10 here) of an insert 3250 frames long.
    const ae = fakeAe({ plain: true, insert: { anchor: [80, 60], scale: [100, 100], frames_truncated: true, span_frames: 3250 }, projectPath: proj });
    const { out } = await run({ expect: { project_path: proj } }, ae);
    expect(out.ok).toBe(true);
    expect(out.key.plain_markers).toMatchObject({ frames: 10, of: 3250 });
    const notes = out.notes.join(" ");
    expect(notes).toMatch(/The insert runs 3250 frames; its pins are read on the first 10 only/);
    expect(notes).toMatch(/covers the first 10 of the insert's 3250 frames, all its pins were read on/);
  });

  it("writes each call's hold-out to a folder of its own, never over files already there, and a re-tune leaves the last call's", async () => {
    const proj = path.join(dataDir, "fresh", "proj.aep");
    const plates = path.join(path.dirname(proj), "Chroma", "MCP", "proj plates");
    // Someone's own files in the folder the first call would have used.
    const theirs = path.join(plates, "Phone markers");
    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, "approved_0001.png"), "theirs");
    const look = (dir: string) => fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n)).toString("base64")]);
    const first = await run({ expect: { project_path: proj } }, fakeAe({ plain: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj }));
    expect(first.out.ok).toBe(true);
    const f1 = first.out.key.plain_markers.folder;
    expect(f1).toBe(path.join(plates, "Phone markers 2"));
    expect(look(theirs)).toEqual([["approved_0001.png", Buffer.from("theirs").toString("base64")]]);
    const frames1 = look(f1);
    expect(frames1).toHaveLength(10);
    // A re-tune writes to a new folder: the first call's frames, which undo or a checkpoint from before it still reads, stay.
    const again = await run({ expect: { project_path: proj } }, fakeAe({ plain: true, existing: "all", insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj }));
    expect(again.out.mode).toBe("retuned");
    expect(again.out.key.plain_markers.folder).toBe(path.join(plates, "Phone markers 3"));
    expect(look(f1)).toEqual(frames1);
  });

  it("takes its own frames and folder off again when the hold-out is not made", async () => {
    const proj = path.join(dataDir, "dropped", "proj.aep");
    const { out } = await run({ expect: { project_path: proj } }, fakeAe({ plain: true, smallMarkersRenders: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj }));
    expect(out.ok).toBe(true);
    expect(out.key.plain_markers.frames).toBe(0);
    expect(out.notes.join(" ")).toMatch(/hold-out was not made: the KEY comp renders at 80x60/);
    expect(fs.existsSync(path.join(path.dirname(proj), "Chroma", "MCP", "proj plates", "Phone markers"))).toBe(false);
  });

  it("keeps the markers' folder one folder inside the plates folder whatever the name holds (a backslash separates on Windows)", async () => {
    const proj = path.join(dataDir, "bs", "Spot", "proj.aep");
    const ae = fakeAe({ plain: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj, info: { name: "..\\..\\..\\Renders\\final" } });
    const { out } = await run({ expect: { project_path: proj } }, ae);
    expect(out.ok).toBe(true);
    const pm = out.key.plain_markers;
    expect(pm.frames).toBe(10);
    expect(path.dirname(pm.folder)).toBe(path.join(path.dirname(proj), "Chroma", "MCP", "proj plates"));
    expect(path.basename(pm.folder)).toBe(".._.._.._Renders_final markers");
    // Where "..\..\..\" from the plates folder leads on Windows: nothing was made there.
    expect(fs.existsSync(path.join(path.dirname(proj), "Renders"))).toBe(false);
  });

  it("with checker markers, keeps renders for Keylight's matte and the check whatever max_renders is: never stops after Keylight is on", async () => {
    const proj = path.join(dataDir, "proj.aep");
    // The least allowed (one measured frame), the budgets where a second and a third frame first fit (10, 15), and all four
    // (20). No timeout of its own: the suite's 120 s (vitest.config.ts) is what image tests get on CI's Windows runners.
    for (const n of [6, 10, 15, 20]) {
      const ae = fakeAe({ plain: true, insert: { anchor: [80, 60], scale: [100, 100] }, projectPath: proj });
      const { out } = await run({ expect: { project_path: proj }, max_renders: n }, ae);
      expect(out.ok).toBe(true);
      expect(out.check.frames.length).toBeGreaterThan(0);
      expect(out.budget.renders).toBeLessThanOrEqual(n);
      expect(fs.existsSync(out.sheet_path)).toBe(true);
      expect(out.measured_on).toHaveLength({ 6: 1, 10: 2, 15: 3, 20: 4 }[n]!);
      if (n < 20) expect(out.notes.join(" ")).toMatch(new RegExp(`Measured on \\d of the 4 frames, spread over them: max_renders ${n} leaves room`));
    }
  });

  it("measures on as many of 20 given times as leave renders for the matte and the check, and says so", async () => {
    const comp = { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: 30, duration: 1, motion_blur: false, shutter_angle: 180, shutter_phase: -90 };
    const times = Array.from({ length: 20 }, (_, k) => (k + 5) / 30);
    const { out } = await run({ times }, fakeAe({ info: { comp } }));
    expect(out.ok).toBe(true);
    // 17 frames x 3 renders + 4 checked frames x 2 = 59 of the default 60: before, all 60 went to measuring and the matte.
    expect(out.measured_on).toHaveLength(17);
    expect(out.check.frames).toHaveLength(4);
    expect(fs.existsSync(out.sheet_path)).toBe(true);
    expect(out.notes.join(" ")).toMatch(/Measured on 17 of the 20 frames, spread over them: max_renders 60/);
  });

  it("keeps time for the matte and the check under max_seconds, and names both limits when there is none", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // An hour back: the renders' files, stamped by the real clock, still count as fresh however far the renders move it.
    vi.setSystemTime(Date.now() - 3_600_000);
    try {
      // 1 s a render of 10: two frames measured (8 more renders would not fit after a third), then the matte and the check.
      const paced = await run({ max_seconds: 10 }, fakeAe({ renderSeconds: 1 }));
      expect(paced.out.ok).toBe(true);
      expect(paced.out.measured_on).toHaveLength(2);
      expect(paced.out.check.frames).toHaveLength(2);
      expect(paced.out.notes.join(" ")).toMatch(/Measuring stopped after 2 frame\(s\) so that Keylight's matte and the check still fit/);
      // 6 s a render: the first frame spends it all.
      const spent = await run({ max_seconds: 10 }, fakeAe({ renderSeconds: 6 }));
      expect(spent.out.ok).toBe(false);
      expect(spent.out.error).toBe("no_frames");
      expect(spent.out.message).toMatch(/render budget \(max_renders 60, max_seconds 10\) ran out before Keylight's matte/);
      expect(spent.out.message).toMatch(/larger max_renders or max_seconds/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the insert's speed with its keyed Rotation (motion_blur transform_pin keys the turn on the layer), not from the pin alone", async () => {
    // The pin stays put in the layer's own pixels; the layer turns 2 degrees a frame about its anchor, as
    // ae_screen_replace's transform_pin writes a turning screen.
    const c = [[20, 15], [140, 15], [20, 105], [140, 105]];
    const frames = Array.from({ length: 10 }, (_, f) => ({ t: f / 10, c, p: [80, 60], r: 2 * f }));
    const { out } = await run({}, fakeAe({ insert: { anchor: [80, 60], scale: [100, 100], rotation: 0, frames } }));
    expect(out.ok).toBe(true);
    // Its corners, 75 px from the anchor, move 2.6 px a frame (the pin alone reads 0): CC Force Motion Blur is added.
    expect(out.insert_motion_blur.speed_px_per_frame.max).toBeCloseTo(2.62, 1);
    expect(out.insert_motion_blur.set).toEqual({ angle: 180, phase: -90 });
  });

  it("finds blue tracking markers on the screen, changes them to the key colour before Keylight, and checks they are gone", async () => {
    const { out, ae } = await run({}, fakeAe({ markers: true }));
    expect(out.ok).toBe(true);
    expect(out.key.markers).not.toBeNull();
    expect(Math.abs(out.key.markers.hue_deg - 228)).toBeLessThan(8);
    expect(out.key.markers.blobs).toBeGreaterThanOrEqual(2);
    expect(out.key.markers.left_pct).toBe(0);
    const set2 = ae.calls.filter((c) => c.fn === "screenfgApply")[1].args;
    set2.markers.to.forEach((v: number, c: number) => expect(v).toBeCloseTo(out.key.screen_colour[c], 3));
    expect(set2.markers.hue_tolerance).toBeGreaterThanOrEqual(0.04);
    expect(set2.markers.hue_tolerance).toBeLessThanOrEqual(0.25);
    // The markers were left out of the sure foreground, so Clip White is still read off the subject.
    expect(out.key.clip_white).toBeCloseTo(86, 0);
    for (const r of out.receipts) expect(r.matches).toBe(true);
    expect(out.notes.join(" ")).toMatch(/Tracking markers on the screen/);
    // Asked to leave them: no Change To Color, and they stay.
    const off = await run({ markers: "off" }, fakeAe({ markers: true }));
    expect(off.out.key.markers).toBeNull();
    expect(off.ae.calls.filter((c) => c.fn === "screenfgApply")[1].args.markers).toBeNull();
  });

  it("re-tunes the parts an earlier call made instead of building them again", async () => {
    const { out, ae } = await run({ wrap: 0.4, insert_motion_blur: "keep" }, fakeAe({ existing: "all" }));
    expect(out.ok).toBe(true);
    expect(out.mode).toBe("retuned");
    const applies = ae.calls.filter((c) => c.fn === "screenfgApply");
    expect(applies.map((c) => c.args.mode)).toEqual(["set", "set", "set"]);
    // The reset turns Keylight off and opens the clips, so the plate can be measured again.
    expect(applies[0].args.keylight).toMatchObject({ enabled: false, clip_black: 0, clip_white: 100 });
    // ... and an earlier marker key comes off before the plate is measured.
    expect(applies[0].args.markers).toBeNull();
    expect(out.wrap.strength).toBe(0.4);
    expect(out.insert_motion_blur.set).toBeNull();
  });

  it("says the wrap is not swapped as measured when the project blends at 1.0 gamma", async () => {
    const comp = { id: 1, name: "Main", width: W, height: H, pixel_aspect: 1, fps: 10, duration: 1, motion_blur: false, shutter_angle: 180, shutter_phase: -90, linear_blending: true };
    const { out } = await run({}, fakeAe({ info: { comp } }));
    expect(out.ok).toBe(true);
    expect(out.wrap.strength).toBeGreaterThan(0);
    expect(out.notes.join(" ")).toMatch(/blends colours at 1.0 gamma: the wrap's strength \([\d.]+\) was fitted on the plate's display values/);
    // Display blending: no such note.
    const plain = await run();
    expect(plain.out.notes.join(" ")).not.toMatch(/1.0 gamma/);
  });

  it("uses given clips and screen colour, and leaves the wrap off when asked", async () => {
    const { out, ae } = await run({ clip_black: 15, clip_white: 80, screen_colour: [0.38, 0.71, 0.22], wrap: "off", contact_sheet: false });
    expect(out.ok).toBe(true);
    expect(out.key.clip_black).toBe(15);
    expect(out.key.clip_white).toBe(80);
    expect(out.wrap.strength).toBe(0);
    expect(out.sheet_path).toBeUndefined();
    expect(ae.calls.filter((c) => c.fn === "screenfgApply")[1].args.keylight).toMatchObject({ clip_black: 15, clip_white: 80 });
  });

  it("says so and how to remove the parts when the screen is no key colour", async () => {
    const { out } = await run({}, fakeAe({ grey: true }));
    expect(out.ok).toBe(false);
    expect(out.applied).toBe(true);
    expect(out.error).toBe("not_a_key_screen");
    expect(out.how_to_remove).toMatch(/remove: true/);
    expect(out.parts.comps).toMatchObject({ key: IDS.key });
    // Which layer it took for the plate, and what to do when that was not it.
    expect(out.plate).toEqual({ index: 7, id: 99, name: "Plate" });
    expect(out.message).toMatch(/the plate \("Plate", layer 7\)/);
    expect(out.message).toMatch(/call again with `plate`/);
  });

  it("removes the parts of an earlier call, and says when there are none", async () => {
    const gone = await run({ remove: true }, fakeAe({ existing: "all" }));
    expect(gone.out).toMatchObject({ ok: true, applied: true, removed_parts: true });
    expect(gone.ae.calls.find((c) => c.fn === "screenfgApply")!.args).toMatchObject({ mode: "remove", name: "Phone" });
    const none = await run({ remove: true });
    expect(none.out).toMatchObject({ ok: true, applied: false, no_op: true });
    expect(none.ae.fns()).not.toContain("screenfgApply");
    // Part comps a copy of the comp still uses stay, and the result says which and why.
    const kept = [{ name: "Phone KEY", used_in: ["Main 2"] }, { name: "Phone AREA", used_in: ["Main 2"] }];
    const some = await run({ remove: true }, fakeAe({ existing: "all", kept }));
    expect(some.out.kept_comps).toEqual(kept);
    expect(some.out.notes.join(" ")).toMatch(/'Phone KEY', 'Phone AREA' stayed in the project: other comps still use them \(Main 2\)/);
  });

  // What the parts copied from the insert at the build (the insert's source is comp 40 here).
  const copy = (part: string, o: Record<string, unknown> = {}) => ({ part, source_id: 40, in_point: 0, out_point: 1, ...(part === "wrap_in" ? { pin_px: 0 } : {}), ...o });
  const inSync = [copy("wrap_in"), copy("wrap_out"), copy("area")];

  it("re-tunes only parts that are this insert's copies as it is now", async () => {
    const same = await run({}, fakeAe({ existing: "all", insert: { source_id: 40 }, copies: inSync }));
    expect(same.out.mode).toBe("retuned");
    // The track fixed and applied again (its pin moved 20 px), or the insert re-trimmed: the AREA and wraps are on
    // the old quad, and a re-tune only sets their parameters.
    for (const [copies, msg] of [
      [[copy("wrap_in", { pin_px: 20 }), copy("wrap_out"), copy("area")], /pin corners or Position moved by up to 20 px/],
      [[copy("wrap_in"), copy("wrap_out", { out_point: 0.6 }), copy("area", { out_point: 0.6 })], /it runs 0-1 s, its copies 0-0.6 s/],
      [[copy("wrap_in", { source_id: 39 }), copy("wrap_out", { source_id: 39 }), copy("area", { source_id: 39 })], /copied from another source/],
    ] as Array<[Array<Record<string, unknown>>, RegExp]>) {
      const { out, ae } = await run({}, fakeAe({ existing: "all", insert: { source_id: 40 }, copies }));
      expect(out.ok).toBe(false);
      expect(out.message).toMatch(msg);
      expect(out.message).toMatch(/call with remove: true, then again/i);
      expect(ae.fns()).not.toContain("screenfgApply");
      // Taking them out is still allowed.
      const gone = await run({ remove: true }, fakeAe({ existing: "all", insert: { source_id: 40 }, copies }));
      expect(gone.out).toMatchObject({ ok: true, removed_parts: true });
    }
  });

  it("neither re-tunes nor removes the parts of another insert of the same name (a second `range` write)", async () => {
    const theirs = [copy("wrap_in", { source_id: 39 }), copy("wrap_out", { source_id: 39 }), copy("area", { source_id: 39 })];
    const owner = { index: 8, id: 77, name: "Phone INSERT" };
    for (const extra of [{}, { remove: true }]) {
      const { out, ae } = await run(extra, fakeAe({ existing: "all", insert: { source_id: 40 }, copies: theirs, owner }));
      expect(out.ok).toBe(false);
      expect(out.message).toMatch(/built for another insert layer here \("Phone INSERT", layer 8, id 77\).*another `name` \("Phone 2"\)/);
      expect(ae.fns()).not.toContain("screenfgApply");
    }
  });

  it("refuses before writing: no plate, a locked insert, a plate with Keylight, half an earlier build, a keyframed opacity", async () => {
    const cases: Array<[FakeOpts, RegExp]> = [
      [{ info: { plate: null } }, /No plate layer/],
      [{ insert: { locked: true } }, /locked/],
      [{ info: { plate_has_keylight: true } }, /already has Keylight/],
      [{ existing: "some" }, /are here \(key, wrap, wrap_in, wrap_out, key, area, wrap\) and some are missing: call it with remove: true, then again\./],
      // A comp and a layer of the user's with the KEY's name, not marked as this tool's: another name, not remove.
      [{ existing: "foreign" }, /has the name of a part of "Phone" \(key, key\) but not this tool's mark.*Pass another `name`; remove: true leaves it alone/],
      [{ insert: { opacity_keyed: true } }, /keyframed/],
      [{ info: { can_set_track_matte: false } }, /track mattes/],
      // Copies precomposed into KEY and AREA would lose a parent (a reframe or stabilise null) or be seen through
      // another camera: the key would be pulled off the plate.
      [{ info: { plate: { index: 7, id: 99, name: "Plate", locked: false, enabled: true, source_kind: "footage", parent: "Reframe null", three_d: false } } }, /plate "Plate" has a parent \("Reframe null"\)/],
      [{ insert: { three_d: true } }, /insert "Phone INSERT" is a 3D layer/],
    ];
    for (const [o, msg] of cases) {
      const { out, ae } = await run({}, fakeAe(o));
      expect(out.ok).toBe(false);
      expect(out.message).toMatch(msg);
      expect(ae.fns()).not.toContain("screenfgApply");
    }
  });

  it("reports a write that did not stick in its receipt, and a render that fails after the build", async () => {
    const broken = await run({}, fakeAe({ breakRead: (r) => (r.layers.wrap_in.blending_mode = "normal") }));
    expect(broken.out.receipts[0].matches).toBe(false);
    const failed = await run({}, fakeAe({ failRenders: true }));
    expect(failed.out.ok).toBe(false);
    expect(failed.out.applied).toBe(true);
    expect(failed.out.error).toBe("no_frames");
  });
});
