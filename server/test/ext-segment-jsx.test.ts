import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeFile, FakeLayer, FakeProject, ImportOptions, loadHost, type FakeComp } from "./support/fake-ae.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `chroma-segjsx-${tag}-`));
  tmpDirs.push(d);
  return d;
};
const GUARD = { project_path: "<unsaved>" };

// AVLayer.replaceSource as AE has it: the layer (its id, effects, track-matte users) stays, its source changes. Only for
// this file: other tests rely on fake layers without it.
(FakeLayer.prototype as any).replaceSource = function (this: FakeLayer, item: unknown) {
  this.source = item;
};

function scene() {
  const project = new FakeProject();
  const comp = project.addComp("Main", 64, 36, 2) as FakeComp;
  comp.frameRate = 10;
  const plate = comp.layers.add(project.addFootage("plate.mov", 64, 36)) as FakeLayer;
  plate.name = "Plate";
  const h = loadHost(project, ["segment.jsx"]);
  // Every ImportOptions the host makes, to check how it imports.
  const made: ImportOptions[] = [];
  h.G.ImportOptions = class extends ImportOptions {
    constructor(f: any) {
      super(f);
      made.push(this);
    }
  };
  // The fake reads frames and rate from the file name: <w>x<h>_<fps>fps_<frames>f.
  const seq = tmp("seq");
  // a run folder of ours carries the tool's marker
  const first = (obj: string, run = "Walk seg", marked = true) => {
    const dir = path.join(seq, run, obj);
    fs.mkdirSync(dir, { recursive: true });
    if (marked) fs.writeFileSync(path.join(seq, run, ".chroma-segment.json"), "{}");
    const f = path.join(dir, `Walk_${obj}_64x36_10fps_10f_00000.png`);
    fs.writeFileSync(f, "x");
    return f;
  };
  return { project, comp, plate, A: h.A, G: h.G, undo: h.undo, made, seq, first };
}

const applyArgs = (s: ReturnType<typeof scene>, extra: Record<string, unknown> = {}) => ({
  comp_id: s.comp.id,
  name: "Walk",
  objects: [
    { obj: "hand", first_file: s.first("hand"), frames: 10 },
    { obj: "arm", first_file: s.first("arm"), frames: 10 },
  ],
  fps: 10,
  start_time: 0.5,
  pixel_aspect: 1,
  replace_existing: false,
  folder_name: "Chroma MCP",
  expect: GUARD,
  ...extra,
});

describe("segment.jsx", () => {
  it("imports one numbered sequence per object into 'Chroma MCP' and adds '<name> SEG <obj>' layers on top, switched off, in one undo step", () => {
    const s = scene();
    const r = s.A.segmentApply(applyArgs(s));
    expect(s.undo).toEqual({ begun: 1, ended: 1 });
    expect(s.comp.stack.map((l: FakeLayer) => l.name)).toEqual(["Walk SEG hand", "Walk SEG arm", "Plate"]);
    for (const l of s.comp.stack.slice(0, 2)) {
      expect(l.enabled).toBe(false);
      expect(l.startTime).toBe(0.5);
    }
    expect(s.made.length).toBe(2);
    for (const io of s.made) {
      expect(io.sequence).toBe(true);
      expect(io.forceAlphabetical).toBe(false);
    }
    const folder = s.project.all.find((it: any) => it.name === "Chroma MCP") as any;
    expect(folder).toBeTruthy();
    const seqs = s.project.all.filter((it: any) => / SEG /.test(it.name)) as any[];
    expect(seqs.map((q) => q.parentFolder)).toEqual([folder, folder]);
    expect(seqs[0].mainSource.conformFrameRate).toBe(10);
    expect(r.layers.map((l: any) => [l.obj, l.name, l.index])).toEqual([
      ["hand", "Walk SEG hand", 1],
      ["arm", "Walk SEG arm", 2],
    ]);
    expect(r.folder).toMatchObject({ name: "Chroma MCP", created: true });
    expect(r.replaced).toBe(false);
    // the read-back
    const d = s.A.segmentRead({ comp_id: s.comp.id, name: "Walk", folder_name: "Chroma MCP" });
    expect(d.layers.map((l: any) => [l.obj, l.enabled, l.start_time, l.source.frames])).toEqual([
      ["hand", false, 0.5, 10],
      ["arm", false, 0.5, 10],
    ]);
    expect(d.layers[0].source.file).toBe(s.first("hand"));
    expect(d.folder).toMatchObject({ name: "Chroma MCP" });
  });

  it("starts the layers exactly on the first frame, also from a rounded time (23.976 and 24 fps)", () => {
    for (const fps of [24, 23.976]) {
      const s = scene();
      s.comp.frameRate = fps;
      s.A.segmentApply(applyArgs(s, { fps, start_time: 7 / fps }));
      expect(s.comp.stack.slice(0, 2).map((l: FakeLayer) => l.startTime)).toEqual([7 / fps, 7 / fps]);
      // 7/fps rounded to four decimals is after frame 7 (the layer would be off there): back on the frame grid
      s.A.segmentApply(applyArgs(s, { fps, start_time: Math.round((7 / fps) * 10000) / 10000, replace_existing: true }));
      expect(s.comp.stack.slice(0, 2).map((l: FakeLayer) => l.startTime)).toEqual([7 / fps, 7 / fps]);
    }
    // a time far from any frame is kept as given
    const s = scene();
    s.comp.frameRate = 24;
    s.A.segmentApply(applyArgs(s, { fps: 24, start_time: 0.31 }));
    expect(s.comp.stack[0].startTime).toBe(0.31);
  });

  it("refuses a second run without replace_existing; with it the earlier layers and their sequences go and the folder is reused", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    expect(() => s.A.segmentApply(applyArgs(s))).toThrow(/already in the comp: pass replace_existing/);
    const handId = s.comp.stack[0].id;
    const r = s.A.segmentApply(applyArgs(s, { objects: [{ obj: "hand", first_file: s.first("hand", "Walk seg 2"), frames: 10 }], replace_existing: true }));
    expect(r.replaced).toBe(true);
    // the hand's layer stays and shows the new sequence; the arm's goes; both old sequences go
    expect(r.layers).toMatchObject([{ obj: "hand", id: handId, reused: true }]);
    expect(r.removed_layers).toEqual(["Walk SEG arm"]);
    expect(r.removed_items.length).toBe(2);
    expect(s.comp.stack[0].source.file.fsName).toBe(s.first("hand", "Walk seg 2"));
    expect(r.folder.created).toBe(false);
    expect(s.comp.stack.map((l: FakeLayer) => l.name)).toEqual(["Walk SEG hand", "Plate"]);
    expect(s.project.all.filter((it: any) => / SEG /.test(it.name)).length).toBe(1);
    expect(s.project.all.filter((it: any) => it.name === "Chroma MCP").length).toBe(1);
  });

  it("a longer run again: the reused layer spans the new sequence, not the earlier run's in and out points", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s, { objects: [{ obj: "hand", first_file: s.first("hand"), frames: 10 }] }));
    const hand = s.comp.stack[0] as FakeLayer;
    // replaceSource (and AE) keep the layer's old in and out points: here 0.5 s to 1.5 s
    hand.inPoint = 0.5;
    hand.outPoint = 1.5;
    const r = s.A.segmentApply(applyArgs(s, { start_time: 0, replace_existing: true, objects: [{ obj: "hand", first_file: s.first("hand", "Walk seg 2"), frames: 10 }] }));
    expect(r.layers).toMatchObject([{ obj: "hand", id: hand.id, reused: true }]);
    const seqDur = (hand.source as any).duration;
    expect(hand.startTime).toBe(0);
    expect(hand.inPoint).toBe(0);
    expect(hand.outPoint).toBeCloseTo(seqDur, 9);
  });

  it("a run again keeps the SEG layer a track matte points at, and never touches a user's layer of the same name", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const hand = s.comp.stack[0];
    const user = s.comp.layers.add(s.project.addFootage("insert.mov", 64, 36)) as FakeLayer;
    user.name = "Insert";
    user.setTrackMatte!(hand, 5012);
    // a layer of the user's that only shares the prefix
    const notes = s.comp.layers.add(s.project.addFootage("notes.png", 64, 36)) as FakeLayer;
    notes.name = "Walk SEG notes";
    s.A.segmentApply(applyArgs(s, { replace_existing: true, objects: [{ obj: "hand", first_file: s.first("hand", "Walk seg 2"), frames: 10 }, { obj: "arm", first_file: s.first("arm", "Walk seg 2"), frames: 10 }] }));
    expect(user.trackMatteLayer).toBe(hand);
    expect(s.comp.stack).toContain(hand);
    expect(s.comp.stack.map((l: FakeLayer) => l.name)).toContain("Walk SEG notes");
    expect(s.A.segmentRead({ comp_id: s.comp.id, name: "Walk" }).layers.map((l: any) => l.obj).sort()).toEqual(["arm", "hand"]);
    // a user's layer with the very name a new one would take: refused before anything changes
    const clash = s.comp.layers.add(s.project.addFootage("x.png", 64, 36)) as FakeLayer;
    clash.name = "Walk SEG leg";
    expect(() => s.A.segmentApply(applyArgs(s, { replace_existing: true, objects: [{ obj: "leg", first_file: s.first("leg", "Walk seg 3"), frames: 10 }] }))).toThrow(/ae_segment did not make it/);
  });

  it("a write that fails half way leaves nothing of itself behind, so it can be written again", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const before = s.comp.stack.map((l: FakeLayer) => [l.id, l.source]);
    const items = s.project.all.length;
    const importFile = s.project.importFile.bind(s.project);
    let calls = 0;
    s.project.importFile = (io: any) => {
      if (++calls === 2) throw new Error("disk full");
      return importFile(io);
    };
    const objects = [
      { obj: "hand", first_file: s.first("hand", "Walk seg 2"), frames: 10 },
      { obj: "leg", first_file: s.first("leg", "Walk seg 2"), frames: 10 },
    ];
    expect(() => s.A.segmentApply(applyArgs(s, { replace_existing: true, objects }))).toThrow(/disk full/);
    expect(s.comp.stack.map((l: FakeLayer) => [l.id, l.source])).toEqual(before);
    expect(s.project.all.length).toBe(items);
    s.project.importFile = importFile;
    const r = s.A.segmentApply(applyArgs(s, { replace_existing: true, objects }));
    expect(r.layers.map((l: any) => l.obj)).toEqual(["hand", "leg"]);
  });

  it("keeps an earlier sequence another comp still uses", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const other = s.project.addComp("Other", 64, 36, 2) as FakeComp;
    const used = s.comp.stack[0].source;
    other.layers.add(used);
    const r = s.A.segmentApply(applyArgs(s, { replace_existing: true }));
    expect(r.removed_items.map((i: any) => i.name)).toEqual(["Walk SEG arm"]);
    expect(s.project.all).toContain(used);
  });

  it("refuses a missing frame, a locked layer, a bad fps and a bad guard before changing anything", () => {
    const s = scene();
    expect(() => s.A.segmentApply(applyArgs(s, { objects: [{ obj: "hand", first_file: s.first("hand") + "x", frames: 10 }] }))).toThrow(/not on disk/);
    expect(() => s.A.segmentApply(applyArgs(s, { fps: 0 }))).toThrow(/fps/);
    expect(() => s.A.segmentApply(applyArgs(s, { objects: [] }))).toThrow(/objects is empty/);
    expect(() => s.A.segmentApply(applyArgs(s, { expect: undefined }))).toThrow(/expect/);
    s.A.segmentApply(applyArgs(s));
    s.comp.stack[0].locked = true;
    expect(() => s.A.segmentApply(applyArgs(s, { replace_existing: true }))).toThrow(/locked/);
    expect(s.comp.stack.length).toBe(3);
    expect(s.undo.begun).toBe(1);
  });

  it("lists every SEG layer and the occluder's own layers, which the render leaves out", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const fg = s.comp.layers.add(s.project.addFootage("plate.mov", 64, 36)) as FakeLayer;
    fg.name = "Side FG";
    const mt = s.comp.layers.add(s.project.addFootage("m.png", 64, 36)) as FakeLayer;
    mt.name = "Side MATTE";
    fg.setTrackMatte!(mt, 5015);
    const ed = s.comp.layers.add(s.project.addFootage("e.png", 64, 36)) as FakeLayer;
    ed.name = "Side EDGE";
    const lone = s.comp.layers.add(s.project.addFootage("x.png", 64, 36)) as FakeLayer;
    lone.name = "Logo FG";
    const d = s.A.segmentRead({ comp_id: s.comp.id });
    expect(d.layers).toEqual([]);
    expect(d.seg_layers.map((l: any) => l.name)).toEqual(["Walk SEG hand", "Walk SEG arm"]);
    expect(d.occluder_layers.map((l: any) => l.name).sort()).toEqual(["Side EDGE", "Side FG", "Side MATTE"]);
  });

  it("lists only layers of ours as SEG layers, so a user's plate with ' SEG ' in its name is never switched off for the render", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const userDir = tmp("user");
    const footage = s.project.addFootage("Cam SEG 01.mov", 64, 36) as any;
    footage.file = { fsName: path.join(userDir, "Cam SEG 01.mov") };
    const cam = s.comp.layers.add(footage) as FakeLayer;
    cam.name = "Cam SEG 01";
    const d = s.A.segmentRead({ comp_id: s.comp.id });
    expect(d.seg_layers.map((l: any) => l.name)).toEqual(["Walk SEG hand", "Walk SEG arm"]);
  });

  it("a run is its own layers exactly: run 'a SEG b' with object 'c' is not run 'a' with object 'b SEG c'", () => {
    const s = scene();
    // the marker names its run, as the tool writes it (the fake File reads the disk)
    s.G.File = class extends FakeFile {
      encoding = "";
      open() {
        return true;
      }
      read() {
        return fs.readFileSync(this.fsName, "utf8");
      }
      close() {}
    };
    const run = (name: string, obj: string, folder: string) => {
      const first = s.first(obj, folder);
      fs.writeFileSync(path.join(s.seq, folder, ".chroma-segment.json"), JSON.stringify({ tool: "ae_segment", name }));
      return { obj, first_file: first, frames: 10 };
    };
    s.A.segmentApply(applyArgs(s, { name: "a SEG b", objects: [run("a SEG b", "c", "a SEG b seg")] }));
    expect(s.comp.stack[0].name).toBe("a SEG b SEG c");
    // run 'a' replacing itself: the other run's layer is not its 'b SEG c', so it is not removed
    s.A.segmentApply(applyArgs(s, { name: "a", objects: [run("a", "d", "a seg")] }));
    const r = s.A.segmentApply(applyArgs(s, { name: "a", replace_existing: true, objects: [run("a", "e", "a seg 2")] }));
    expect(r.removed_layers).toEqual(["a SEG d"]);
    expect(s.comp.stack.map((l: FakeLayer) => l.name)).toContain("a SEG b SEG c");
    expect(s.A.segmentRead({ comp_id: s.comp.id, name: "a" }).layers.map((l: any) => l.obj)).toEqual(["e"]);
    // a name that is another run's layer exactly is refused, not doubled
    expect(() => s.A.segmentApply(applyArgs(s, { name: "a", objects: [run("a", "b SEG c", "a seg 3")] }))).toThrow(/belongs to another ae_segment run/);
  });

  it("without a run name in the marker, the object's folder tells the runs apart", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s, { name: "a SEG b", objects: [{ obj: "c", first_file: s.first("c", "a SEG b seg"), frames: 10 }] }));
    // marker "{}": run 'a' would read 'b SEG c' from the name, but the sequence sits in the folder of 'c'
    expect(s.A.segmentRead({ comp_id: s.comp.id, name: "a" }).layers).toEqual([]);
    expect(s.A.segmentRead({ comp_id: s.comp.id, name: "a SEG b" }).layers.map((l: any) => l.obj)).toEqual(["c"]);
  });

  it("a write that fails half way gives a swapped layer back its switched-on state and its sequence", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const hand = s.comp.stack.find((l: FakeLayer) => l.name === "Walk SEG hand") as FakeLayer;
    const before = hand.source;
    hand.enabled = true;
    const add = s.comp.layers.add;
    // the new object's layer is added after the hand's was swapped (the first object ends up on top)
    s.comp.layers.add = (src: any) => {
      if (/leg/.test(src.name)) throw new Error("boom");
      return add(src);
    };
    const objects = [
      { obj: "leg", first_file: s.first("leg", "Walk seg 2"), frames: 10 },
      { obj: "hand", first_file: s.first("hand", "Walk seg 2"), frames: 10 },
    ];
    expect(() => s.A.segmentApply(applyArgs(s, { replace_existing: true, objects }))).toThrow(/boom/);
    expect(hand.source).toBe(before);
    expect(hand.enabled).toBe(true);
  });

  it("removes the earlier layers last, and a removal that fails is reported without undoing the write", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const arm = s.comp.stack.find((l: FakeLayer) => l.name === "Walk SEG arm") as FakeLayer;
    (arm.source as any).remove = () => {
      throw new Error("busy");
    };
    const r = s.A.segmentApply(applyArgs(s, { replace_existing: true, objects: [{ obj: "hand", first_file: s.first("hand", "Walk seg 2"), frames: 10 }] }));
    expect(r.layers).toMatchObject([{ obj: "hand", reused: true }]);
    expect(r.removed_layers).toEqual(["Walk SEG arm"]);
    expect(r.not_removed).toEqual(["Walk SEG arm"]);
    expect(s.comp.stack.map((l: FakeLayer) => l.name)).toEqual(["Walk SEG hand", "Plate"]);
    expect(s.A.segmentFootageIn).toBeUndefined();
  });
  it("a sequence that cannot say its name once its removal failed is still reported, without reaching the rollback", () => {
    const s = scene();
    s.A.segmentApply(applyArgs(s));
    const arm = s.comp.stack.find((l: FakeLayer) => l.name === "Walk SEG arm") as FakeLayer;
    const src = arm.source as any;
    const name = src.name;
    let dead = false;
    Object.defineProperty(src, "name", {
      get() {
        if (dead) throw new Error("invalid object");
        return name;
      },
      configurable: true,
    });
    src.remove = () => {
      dead = true;
      throw new Error("busy");
    };
    const r = s.A.segmentApply(applyArgs(s, { replace_existing: true, objects: [{ obj: "hand", first_file: s.first("hand", "Walk seg 2"), frames: 10 }] }));
    expect(r.removed_layers).toEqual(["Walk SEG arm"]);
    expect(r.not_removed).toEqual(["(an item)"]);
  });
});
