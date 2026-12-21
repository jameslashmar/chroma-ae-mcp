import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeFile, FakeGroup, FakeLayer, FakeProject, ImportOptions, TrackMatteType, loadHost, type FakeComp } from "./support/fake-ae.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-keyjsx-${tag}-`));
  tmpDirs.push(d);
  return d;
};
const GUARD = { project_path: "<unsaved>" };

// AVLayer.duplicate and replaceSource as AE has them: the duplicate has the original's picture, transform values,
// parent, effects, masks and track matte, and sits directly above it. Only for this file.
(FakeLayer.prototype as any).replaceSource = function (this: FakeLayer, item: unknown) {
  this.source = item;
};
(FakeLayer.prototype as any).duplicate = function (this: FakeLayer) {
  const copy = new FakeLayer(this.comp, this.name);
  copy.source = this.source;
  copy.rect = { ...this.rect };
  copy.parent = this.parent;
  copy.threeDLayer = this.threeDLayer;
  copy.startTime = this.startTime;
  copy.inPoint = this.inPoint;
  copy.outPoint = this.outPoint;
  copy.trackMatteLayer = this.trackMatteLayer;
  copy.trackMatteType = this.trackMatteType;
  for (const n of ["Anchor Point", "Position", "Scale", "Rotation", "Opacity"]) copy.transform(n).staticValue = JSON.parse(JSON.stringify(this.transform(n).staticValue));
  const fx = this.group.property("ADBE Effect Parade") as FakeGroup;
  const cfx = copy.group.property("ADBE Effect Parade") as FakeGroup;
  for (const e of fx.props) cfx.props.push(Object.assign(new FakeGroup((e as FakeGroup).name, e.matchName, []), { parentProperty: cfx }));
  const mk = this.group.property("ADBE Mask Parade") as FakeGroup;
  const cmk = copy.group.property("ADBE Mask Parade") as FakeGroup;
  for (const m of mk.props) cmk.props.push(Object.assign(new FakeGroup((m as FakeGroup).name, m.matchName, []), { parentProperty: cmk, maskMode: (m as any).maskMode }));
  this.comp.stack.splice(this.comp.stack.indexOf(this), 0, copy);
  return copy;
};

const W = 64;
const H = 36;
const FPS = 10;

function scene(opts: { plateFile?: string } = {}) {
  const project = new FakeProject();
  const comp = project.addComp("Main", W, H, 4) as FakeComp;
  comp.frameRate = FPS;
  const plateItem = project.importFile(new ImportOptions(new FakeFile(opts.plateFile ?? `C:/plates/Plate_${W}x${H}_${FPS}fps_30f_00000.exr`)));
  const plate = comp.layers.add(plateItem) as FakeLayer;
  plate.name = "Plate";
  const other = comp.layers.add(project.addFootage("bg.mov", W, H)) as FakeLayer;
  other.name = "Other";
  const h = loadHost(project, ["key-ai.jsx"]);
  const out = tmp("out");
  /** A run folder of ours: <run>/<kind>/<name>_<kind>_<WxH>_<fps>fps_<n>f_00000.png, with the marker. */
  const run = (name = "Plate key", frames = 10, kinds: string[] = ["cutout", "matte"], marked = true) => {
    const dir = path.join(out, name);
    fs.mkdirSync(dir, { recursive: true });
    if (marked) fs.writeFileSync(path.join(dir, ".chroma-key.json"), "{}");
    const files: Record<string, string> = {};
    for (const k of kinds) {
      fs.mkdirSync(path.join(dir, k), { recursive: true });
      const f = path.join(dir, k, `Plate_${k}_${W}x${H}_${FPS}fps_${frames}f_00000.png`);
      fs.writeFileSync(f, "x");
      files[k] = f;
    }
    return { dir, files };
  };
  return { project, comp, plate, plateItem, other, A: h.A, G: h.G, undo: h.undo, run };
}

const NAMES = { cutout: "Plate KEY", matte: "Plate KEY MATTE" };
const applyArgs = (s: ReturnType<typeof scene>, files: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  comp_id: s.comp.id,
  plate_id: s.plate.id,
  names: NAMES,
  ...(files.cutout ? { cutout: { first_file: files.cutout, frames: 10 } } : {}),
  ...(files.matte ? { matte: { first_file: files.matte, frames: 10 } } : {}),
  mode: "direct",
  fps: FPS,
  start_time: 0.5,
  pixel_aspect: 1,
  cutout_on: true,
  plate_enabled: false,
  replace_existing: false,
  folder_name: "Chroma MCP",
  expect: GUARD,
  ...extra,
});

describe("key-ai.jsx keyRead", () => {
  it("describes the plate: its file, rate, remap, stretch, masks, effects, and whether it sits in the comp unmoved", () => {
    const s = scene();
    const d = s.A.keyRead({ comp_id: s.comp.id, layer: { id: s.plate.id } });
    expect(d.comp).toMatchObject({ width: W, height: H, fps: FPS });
    expect(d.layer).toMatchObject({ id: s.plate.id, name: "Plate", enabled: true, locked: false, time_remap: false, stretch: 100, parented: false, effects: 0, three_d: false });
    expect(d.layer.source).toMatchObject({ kind: "file", file: "C:/plates/Plate_64x36_10fps_30f_00000.exr", width: W, height: H, frame_rate: FPS, frames: 30, is_still: false });
    // a fresh fake layer has its anchor at the origin: not the unmoved case
    expect(d.layer.transform.identity).toBe(false);
    s.plate.transform("Anchor Point").staticValue = [W / 2, H / 2, 0];
    expect(s.A.keyRead({ comp_id: s.comp.id, layer: { id: s.plate.id } }).layer.transform).toMatchObject({ identity: true, reasons: [] });
    s.plate.transform("Scale").staticValue = [50, 50, 100];
    const moved = s.A.keyRead({ comp_id: s.comp.id, layer: { name: "Plate" } }).layer.transform;
    expect(moved.identity).toBe(false);
    expect(moved.reasons).toContain("scaled");
  });

  it("lists a selector that matches two layers as an error, and reads the hint layer too", () => {
    const s = scene();
    s.other.name = "Plate";
    expect(() => s.A.keyRead({ comp_id: s.comp.id, layer: { name: "Plate" } })).toThrow(/2 layers are named "Plate"/);
    s.other.name = "Other";
    const d = s.A.keyRead({ comp_id: s.comp.id, layer: { id: s.plate.id }, hint_layer: { name: "Other" } });
    expect(d.hint_layer.name).toBe("Other");
  });

  it("lists masks and the plate's own track matte, and the layers an earlier run left, ours marked", () => {
    const s = scene();
    const masks = s.plate.group.property("ADBE Mask Parade") as FakeGroup;
    masks.props.push(Object.assign(new FakeGroup("Mask 1", "ADBE Mask Atom", []), { maskMode: 6813, parentProperty: masks }));
    s.plate.trackMatteLayer = s.other;
    s.plate.trackMatteType = TrackMatteType.ALPHA;
    const r = s.run();
    s.A.keyApply(applyArgs(s, r.files, { mode: "render" }));
    // a layer of someone else's with the matte's name stays unmarked
    const d = s.A.keyRead({ comp_id: s.comp.id, layer: { id: s.plate.id }, names: NAMES, folder_name: "Chroma MCP" });
    expect(d.layer.masks).toEqual([{ index: 1, name: "Mask 1", mode: 6813 }]);
    expect(d.existing.map((e: any) => [e.kind, e.name, e.ours])).toEqual([
      ["cutout", "Plate KEY", true],
      ["matte", "Plate KEY MATTE", true],
    ]);
    expect(d.layer.track_matte).toMatchObject({ name: "Plate KEY MATTE", is_alpha: true });
    expect(d.folder).toMatchObject({ name: "Chroma MCP" });
  });
});

describe("key-ai.jsx keyApply", () => {
  it("direct: duplicates the plate for the cut-out (its transform, parent and span kept; effects, masks and matte gone), swaps the keyed sequence in, switches the plate off, in one undo step", () => {
    const s = scene();
    const parent = s.comp.layers.addNull() as FakeLayer;
    s.plate.parent = parent;
    s.plate.transform("Position").staticValue = [10, 20, 0];
    s.plate.trackMatteLayer = s.other;
    s.plate.trackMatteType = TrackMatteType.ALPHA;
    const fx = s.plate.group.property("ADBE Effect Parade") as FakeGroup;
    fx.props.push(Object.assign(new FakeGroup("Levels", "ADBE Easy Levels2", []), { parentProperty: fx }));
    const mk = s.plate.group.property("ADBE Mask Parade") as FakeGroup;
    mk.props.push(Object.assign(new FakeGroup("Mask 1", "ADBE Mask Atom", []), { maskMode: 6813, parentProperty: mk }));
    const r = s.run("Plate key", 10, ["cutout"]);
    const res = s.A.keyApply(applyArgs(s, r.files));
    expect(s.undo).toEqual({ begun: 1, ended: 1 });
    expect(s.undo.labels).toEqual(["Chroma AE MCP: key"]);
    const cut = s.comp.stack.find((l) => l.name === "Plate KEY") as FakeLayer;
    expect(cut).toBeTruthy();
    // directly above the plate, with the plate's parent and position
    expect(s.comp.stack.indexOf(cut)).toBe(s.comp.stack.indexOf(s.plate) - 1);
    expect(cut.parent).toBe(parent);
    expect(cut.transform("Position").staticValue).toEqual([10, 20, 0]);
    // the plate's own effects, masks and matte are not on the cut-out
    expect((cut.group.property("ADBE Effect Parade") as FakeGroup).props.length).toBe(0);
    expect((cut.group.property("ADBE Mask Parade") as FakeGroup).props.length).toBe(0);
    expect(cut.trackMatteLayer).toBeNull();
    // the keyed sequence, from the first frame, on, and the plate off (its own effects and mask untouched)
    expect((cut.source as any).file.fsName).toBe(r.files.cutout);
    expect((cut.source as any).name).toBe("Plate KEY");
    expect(cut.startTime).toBe(0.5);
    expect(cut.inPoint).toBe(0.5);
    expect(cut.outPoint).toBeCloseTo(1.5, 6);
    expect(cut.enabled).toBe(true);
    expect(s.plate.enabled).toBe(false);
    expect(fx.props.length).toBe(1);
    expect(mk.props.length).toBe(1);
    const item = cut.source as any;
    expect(item.mainSource.conformFrameRate).toBe(FPS);
    expect(item.parentFolder.name).toBe("Chroma MCP");
    expect(res.layers).toEqual([{ kind: "cutout", id: cut.id, name: "Plate KEY", index: s.comp.stack.indexOf(cut) + 1, enabled: true }]);
    expect(res.plate).toMatchObject({ id: s.plate.id, enabled: false, previous_matte: { id: s.other.id } });
    expect(res.folder).toMatchObject({ name: "Chroma MCP", created: true });
  });

  it("render: adds a plain comp-sized layer above the plate; a matte layer is switched off and becomes the plate's ALPHA track matte, the plate staying on", () => {
    const s = scene({ plateFile: "C:/plates/clip.mov" });
    const r = s.run("Plate key", 10, ["matte"]);
    const res = s.A.keyApply(applyArgs(s, r.files, { mode: "render", cutout_on: false, plate_enabled: null }));
    const m = s.comp.stack.find((l) => l.name === "Plate KEY MATTE") as FakeLayer;
    expect(s.comp.stack.indexOf(m)).toBeLessThan(s.comp.stack.indexOf(s.plate));
    expect(m.enabled).toBe(false);
    expect(m.startTime).toBe(0.5);
    expect(s.plate.enabled).toBe(true);
    expect(s.plate.trackMatteLayer).toBe(m);
    expect(s.plate.trackMatteType).toBe(TrackMatteType.ALPHA);
    expect(res.plate.matte).toMatchObject({ id: m.id });
    expect(s.comp.stack.some((l) => l.name === "Plate KEY")).toBe(false);
  });

  it("both: the cut-out sits above the matte, the matte is the plate's track matte, the plate is switched off", () => {
    const s = scene();
    const r = s.run();
    s.A.keyApply(applyArgs(s, r.files));
    const names = s.comp.stack.map((l) => l.name);
    expect(names.indexOf("Plate KEY")).toBeLessThan(names.indexOf("Plate KEY MATTE"));
    expect(names.indexOf("Plate KEY MATTE")).toBeLessThan(names.indexOf("Plate"));
    expect((s.comp.stack.find((l) => l.name === "Plate KEY MATTE") as FakeLayer).enabled).toBe(false);
    expect(s.plate.enabled).toBe(false);
    expect(s.plate.trackMatteLayer?.name).toBe("Plate KEY MATTE");
  });

  it("replace_existing: the earlier layers and their footage go, the new ones take their place; without it the earlier run stops the write", () => {
    const s = scene();
    const r1 = s.run("Plate key");
    s.A.keyApply(applyArgs(s, r1.files));
    const r2 = s.run("Plate key 2");
    expect(() => s.A.keyApply(applyArgs(s, r2.files))).toThrow(/already in the comp: pass replace_existing/);
    const before = s.project.all.length;
    const res = s.A.keyApply(applyArgs(s, r2.files, { replace_existing: true }));
    expect(res.replaced).toBe(true);
    expect(res.removed_layers.sort()).toEqual(["Plate KEY", "Plate KEY MATTE"]);
    expect(res.removed_items.length).toBe(2);
    expect(s.project.all.length).toBe(before);
    expect(s.comp.stack.filter((l) => l.name.startsWith("Plate KEY")).length).toBe(2);
    expect(((s.comp.stack.find((l) => l.name === "Plate KEY") as FakeLayer).source as any).file.fsName).toBe(r2.files.cutout);
  });

  it("refuses before changing anything: a layer of someone else's with the name, a locked plate, a first frame that is not on disk", () => {
    const s = scene();
    s.other.name = "Plate KEY";
    const r = s.run();
    expect(() => s.A.keyApply(applyArgs(s, r.files))).toThrow(/ae_key did not make it/);
    s.other.name = "Other";
    s.plate.locked = true;
    expect(() => s.A.keyApply(applyArgs(s, r.files))).toThrow(/is locked/);
    s.plate.locked = false;
    expect(() => s.A.keyApply(applyArgs(s, { cutout: path.join(r.dir, "cutout", "nope_00000.png") }))).toThrow(/not on disk/);
    expect(s.undo.begun).toBe(0);
    expect(s.comp.stack.length).toBe(2);
  });

  it("is all or nothing: a failure half way takes out its layers and footage and gives the plate its switch and matte back", () => {
    const s = scene();
    s.plate.trackMatteLayer = s.other;
    s.plate.trackMatteType = TrackMatteType.LUMA;
    const r = s.run();
    let n = 0;
    const real = (FakeLayer.prototype as any).replaceSource;
    (FakeLayer.prototype as any).replaceSource = function (this: FakeLayer, item: unknown) {
      if (++n === 2) throw new Error("replaceSource failed");
      real.call(this, item);
    };
    try {
      expect(() => s.A.keyApply(applyArgs(s, r.files))).toThrow(/replaceSource failed/);
    } finally {
      (FakeLayer.prototype as any).replaceSource = real;
    }
    expect(s.comp.stack.map((l) => l.name)).toEqual(["Other", "Plate"]);
    expect(s.plate.enabled).toBe(true);
    expect(s.plate.trackMatteLayer).toBe(s.other);
    expect(s.project.all.filter((it: any) => /KEY/.test(it.name)).length).toBe(0);
    expect(s.project.all.some((it: any) => it.name === "Chroma MCP")).toBe(false);
  });

  it("needs a layer-based track matte (After Effects 23 or later) only when a matte is asked for", () => {
    const s = scene();
    s.comp.modernMattes = false;
    (s.plate as any).setTrackMatte = undefined;
    const r = s.run();
    expect(() => s.A.keyApply(applyArgs(s, { matte: r.files.matte }))).toThrow(/After Effects 23/);
    const only = s.run("Plate key 3", 10, ["cutout"]);
    expect(() => s.A.keyApply(applyArgs(s, only.files))).not.toThrow();
  });
});

describe("key-ai.jsx keyPrepareCopy", () => {
  function copyScene() {
    const s = scene();
    const copy = s.project.addComp("_chroma_plate_Main", W, H, 4) as FakeComp;
    const layer = copy.layers.add(s.plateItem) as FakeLayer;
    layer.name = "Plate";
    (copy as any).resolutionFactor = [2, 2];
    (layer as any).effectsActive = true;
    const mk = layer.group.property("ADBE Mask Parade") as FakeGroup;
    for (let i = 1; i <= 3; i++) mk.props.push(Object.assign(new FakeGroup(`Mask ${i}`, "ADBE Mask Atom", []), { maskMode: 6813, parentProperty: mk }));
    return { s, copy, layer, mk };
  }

  it("switches off every mask of the layer in the plate copy except the chosen ones, and the effects, and sets full resolution", () => {
    const { s, copy, layer, mk } = copyScene();
    const res = s.A.keyPrepareCopy({ copy_id: copy.id, layer_index: 1, layer_name: "Plate", keep: [2], effects_off: true, expect: GUARD });
    expect(res).toMatchObject({ masks_on: 1, masks_off: 2, full_res: true, effects_off: true });
    expect(mk.props.map((m: any) => m.maskMode)).toEqual([6812, 6813, 6812]);
    expect((copy as any).resolutionFactor).toEqual([1, 1]);
    expect((layer as any).effectsActive).toBe(false);
    // not a plate copy: refused
    expect(() => s.A.keyPrepareCopy({ copy_id: s.comp.id, layer_index: 1, layer_name: "Other", keep: [], effects_off: false, expect: GUARD })).toThrow(/not a plate copy/);
    expect(() => s.A.keyPrepareCopy({ copy_id: copy.id, layer_index: 1, layer_name: "Wrong", keep: [], effects_off: false, expect: GUARD })).toThrow(/not "Wrong"|is "Plate"/);
  });

  it("without keep or effects_off it only sets full resolution (a plate render)", () => {
    const { s, copy, layer, mk } = copyScene();
    const res = s.A.keyPrepareCopy({ copy_id: copy.id, layer_index: 1, layer_name: "Plate", keep: null, effects_off: false, expect: GUARD });
    expect(res).toMatchObject({ masks_on: 0, masks_off: 0, full_res: true, effects_off: false });
    expect((copy as any).resolutionFactor).toEqual([1, 1]);
    expect((layer as any).effectsActive).toBe(true);
    expect(mk.props.map((m: any) => m.maskMode)).toEqual([6813, 6813, 6813]);
  });
});
