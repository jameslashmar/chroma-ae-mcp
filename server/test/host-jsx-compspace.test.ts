/**
 * compspace.jsx and the space "comp" paths of maskEdit and pathsApply run for real under node:vm against the
 * simulated AE DOM. The one thing the simulation cannot do is evaluate After Effects expressions, so the probe
 * (A.compSpaceProbe: the temporary null, its Point Controls and the fromComp / toComp expressions) is replaced
 * by the TypeScript twin of the layer transform. What is tested is everything around the probe: the batching,
 * the fit, the verification, the refusals, the tangent and box handling and the undo group. The probe's own
 * lines (and its clean-up on an error) are covered only as far as the simulation reaches; see the report.
 */
import { describe, expect, it } from "vitest";
import { compToLayer, layerToComp, type ChainLink, type Pt } from "../src/tools/ext/comp-space.js";
import { FakeProject, GUARD, loadHost, type FakeLayer } from "./support/fake-ae.js";

function scene() {
  const project = new FakeProject();
  const comp = project.addComp("Main", 1920, 1080, 4);
  return { project, comp };
}

function setTransform(layer: FakeLayer, t: { anchor?: Pt; position?: Pt; scale?: Pt; rotation?: number }) {
  if (t.anchor) layer.transform("ADBE Anchor Point").setValue([t.anchor[0], t.anchor[1], 0]);
  if (t.position) layer.transform("ADBE Position").setValue([t.position[0], t.position[1], 0]);
  if (t.scale) layer.transform("ADBE Scale").setValue([t.scale[0], t.scale[1], 100]);
  if (t.rotation !== undefined) layer.transform("ADBE Rotate Z").setValue(t.rotation);
}

function chainOf(layer: FakeLayer): ChainLink[] {
  const out: ChainLink[] = [];
  let cur: FakeLayer | null = layer;
  while (cur) {
    const v = (n: string) => cur!.transform(n).value as number[] | number;
    const a = v("ADBE Anchor Point") as number[];
    const p = v("ADBE Position") as number[];
    const s = v("ADBE Scale") as number[];
    out.push({ anchor: [a[0], a[1]], position: [p[0], p[1]], scale: [s[0], s[1]], rotation: v("ADBE Rotate Z") as number });
    cur = cur.parent;
  }
  return out;
}

/** Replaces the probe with the TypeScript twin of the layer's transform chain; returns the batch sizes it was asked for. */
function twinProbe(A: any, layer: FakeLayer, opts: { perturb?: (p: Pt) => Pt; map?: (op: string, p: Pt) => Pt | null } = {}) {
  const batches: number[] = [];
  A.compSpaceProbe = (_comp: unknown, _layer: unknown, _time: number, probes: Array<{ op: string; p: Pt }>) => {
    batches.push(probes.length);
    const chain = chainOf(layer);
    return probes.map((q) => {
      if (opts.map) return opts.map(q.op, q.p);
      const r = q.op === "from" ? compToLayer(chain, q.p) : layerToComp(chain, q.p);
      return opts.perturb ? opts.perturb(r as Pt) : r;
    });
  };
  return batches;
}

function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

function plateOnTransformedLayer() {
  const { project, comp } = scene();
  const host = loadHost(project, ["layers.jsx", "compspace.jsx", "masks.jsx", "paths.jsx"]);
  const { A } = host;
  A.createLayer({ comp_id: comp.id, type: "solid", name: "Plate", expect: GUARD });
  const layer = comp.stack[0];
  return { project, comp, host, A, layer };
}

describe("compSpaceConvert", () => {
  it("converts to layer pixels by the layer's transform: hand-computed values with one parent", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    const parent = comp.layers.addNull();
    setTransform(parent, { anchor: [0, 0], position: [10, 20], scale: [100, 100], rotation: 0 });
    layer.parent = parent;
    setTransform(layer, { anchor: [50, 50], position: [200, 100], scale: [200, 200], rotation: 90 });
    twinProbe(A, layer);
    // comp (210, 140) is layer (60, 50) by hand; comp (190, 120) is layer (50, 60)... see comp-space.test.ts for the arithmetic
    const r = plain(A.compSpaceConvert(comp, layer, 0, [[210, 140], [190, 120], [210, 160]]));
    expect(r.points[0][0]).toBeCloseTo(60, 6);
    expect(r.points[0][1]).toBeCloseTo(50, 6);
    expect(r.points[1][0]).toBeCloseTo(50, 6);
    expect(r.points[1][1]).toBeCloseTo(60, 6);
    expect(r.affine).toBe(true);
    expect(r.model).toBe("affine");
    expect(r.round_trip_max_px).toBeLessThan(1e-6);
    expect(r.fit_max_px).toBeLessThan(1e-6);
  });

  it("costs the same number of expression evaluations for 4, 16 and 60 vertices", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { anchor: [100, 100], position: [800, 500], scale: [50, 50], rotation: 20 });
    const counts: Record<number, number> = {};
    for (const n of [4, 16, 60]) {
      const batches = twinProbe(A, layer);
      const pts = Array.from({ length: n }, (_v, i) => [300 + 20 * Math.cos(i), 200 + 15 * Math.sin(i * 1.3)] as Pt);
      // a closed path with a handle on every vertex: 3 points a vertex
      const specs = [{ shape: "path", vertices: pts, in_tangents: pts.map(() => [3, -2]), out_tangents: pts.map(() => [-3, 2]) }];
      const conv = A.compSpaceSpecs(comp, layer, 0, specs);
      expect(conv.specs[0].vertices).toHaveLength(n);
      expect(batches).toHaveLength(2);
      counts[n] = batches[0] + batches[1];
      expect(conv.conversion.probes).toBe(counts[n]);
    }
    // at most 4 fit points + 8 checked points in each direction
    expect(counts[4]).toBeLessThanOrEqual(20);
    expect(counts[16]).toBeLessThanOrEqual(20);
    expect(counts[60]).toBeLessThanOrEqual(20);
    expect(counts[60]).toBe(counts[16]);
    // eslint-disable-next-line no-console
    console.log(`probe evaluations for 4 / 16 / 60 vertices (with handles): ${counts[4]} / ${counts[16]} / ${counts[60]}`);
  });

  it("refuses when the conversion does not match After Effects at its own points", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { position: [800, 500], scale: [50, 50], rotation: 20 });
    // the probe answers a slightly different map for the points it is asked to verify than for the fit points
    let calls = 0;
    A.compSpaceProbe = (_c: unknown, _l: unknown, _t: number, probes: Array<{ op: string; p: Pt }>) => {
      calls++;
      const chain = chainOf(layer);
      return probes.map((q) => {
        const r = (q.op === "from" ? compToLayer(chain, q.p) : layerToComp(chain, q.p)) as Pt;
        return calls === 1 ? r : [r[0] + 2, r[1]];
      });
    };
    let err: any;
    try {
      A.compSpaceConvert(comp, layer, 0, [[100, 100], [400, 300]]);
    } catch (e) {
      err = e;
    }
    expect(err.__refused).toBe(true);
    expect(err.__code).toBe("comp_space_round_trip");
  });

  it("refuses a layer turned edge-on (3D) and a layer that cannot be mapped at all", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    layer.threeDLayer = true;
    // a squashed map: x is stretched 40 times as much as y (the layer seen at a graze)
    twinProbe(A, layer, { map: (op, p) => (op === "from" ? [p[0] * 40, p[1]] : [p[0] / 40, p[1]]) });
    let err: any;
    try {
      A.compSpaceConvert(comp, layer, 0, [[100, 100], [400, 300]]);
    } catch (e) {
      err = e;
    }
    expect(err.__code).toBe("comp_space_edge_on");
    expect(err.message).toMatch(/edge-on/);
    // flat: every probe lands on one line
    twinProbe(A, layer, { map: (_op, p) => [p[0], 0] });
    err = undefined;
    try {
      A.compSpaceConvert(comp, layer, 0, [[100, 100], [400, 300]]);
    } catch (e) {
      err = e;
    }
    expect(err.__code).toBe("comp_space_edge_on");
  });

  it("a non-uniform 2D scale is not edge-on", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { scale: [1000, 20] });
    twinProbe(A, layer);
    const r = plain(A.compSpaceConvert(comp, layer, 0, [[100, 100], [400, 300]]));
    expect(r.affine).toBe(true);
  });

  it("fits a perspective map (a 3D layer seen through a camera) and says so", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    layer.threeDLayer = true;
    const h = [1.1, 0.1, 3, -0.05, 0.9, 4, 0.0004, 0.0002];
    const hApply = (p: Pt): Pt => {
      const w = h[6] * p[0] + h[7] * p[1] + 1;
      return [(h[0] * p[0] + h[1] * p[1] + h[2]) / w, (h[3] * p[0] + h[4] * p[1] + h[5]) / w];
    };
    // inverse by Newton from the identity: enough for a test double
    const hInverse = (q: Pt): Pt => {
      let p: Pt = [q[0], q[1]];
      for (let i = 0; i < 60; i++) {
        const f = hApply(p);
        p = [p[0] - (f[0] - q[0]), p[1] - (f[1] - q[1])];
      }
      return p;
    };
    twinProbe(A, layer, { map: (op, p) => (op === "from" ? hApply(p) : hInverse(p)) });
    const r = plain(A.compSpaceConvert(comp, layer, 0, [[100, 100], [900, 300], [500, 800]]));
    expect(r.model).toBe("projective");
    expect(r.affine).toBe(false);
    const want = hApply([900, 300]);
    expect(r.points[1][0]).toBeCloseTo(want[0], 4);
    expect(r.points[1][1]).toBeCloseTo(want[1], 4);
    expect(r.layer_3d).toBe(true);
  });
});

describe("affine or perspective, judged in pixels", () => {
  // Deterministic noise of about 1e-4 px on every probe answer, as After Effects' own float precision could give.
  function noisy(): (p: Pt) => Pt {
    let n = 0;
    return (p) => {
      n++;
      return [p[0] + 1e-4 * Math.sin(n * 2.3), p[1] + 1e-4 * Math.cos(n * 1.7)];
    };
  }

  it("an unrotated, scaled 2D layer far from the origin stays affine and a comp rect stays a rect under 1e-4 px of probe noise", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { anchor: [0, 0], position: [2000, 50], scale: [50, 50], rotation: 0 });
    twinProbe(A, layer, { perturb: noisy() });
    const pts: Pt[] = [[3000, 150], [3200, 150], [3200, 250], [3000, 250]];
    const conv = plain(A.compSpaceConvert(comp, layer, 0, pts));
    expect(conv.model).toBe("affine");
    expect(conv.affine).toBe(true);
    twinProbe(A, layer, { perturb: noisy() });
    const r = plain(A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [3000, 150, 200, 100], name: "Far" }], space: "comp", time: 0, expect: GUARD }));
    expect(r.converted.add[0].shape).toBe("rect");
    expect(r.converted.add[0].box[0]).toBeCloseTo(2000, 2);
    expect(r.converted.add[0].box[1]).toBeCloseTo(200, 2);
    expect(r.converted.add[0].box[2]).toBeCloseTo(400, 2);
    expect(r.converted.add[0].box[3]).toBeCloseTo(200, 2);
    expect(JSON.stringify(r.warnings || [])).not.toMatch(/perspective/);
  });

  it("a real perspective (a 3D layer turned enough to matter) is still projective and a rect is refused", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    layer.threeDLayer = true;
    const h = [1.1, 0.1, 3, -0.05, 0.9, 4, 0.0004, 0.0002];
    const hApply = (p: Pt): Pt => {
      const w = h[6] * p[0] + h[7] * p[1] + 1;
      return [(h[0] * p[0] + h[1] * p[1] + h[2]) / w, (h[3] * p[0] + h[4] * p[1] + h[5]) / w];
    };
    const hInverse = (q: Pt): Pt => {
      let p: Pt = [q[0], q[1]];
      for (let i = 0; i < 60; i++) {
        const f = hApply(p);
        p = [p[0] - (f[0] - q[0]), p[1] - (f[1] - q[1])];
      }
      return p;
    };
    twinProbe(A, layer, { map: (op, p) => (op === "from" ? hApply(p) : hInverse(p)) });
    const conv = plain(A.compSpaceConvert(comp, layer, 0, [[100, 100], [900, 300], [500, 800]]));
    expect(conv.model).toBe("projective");
    let err: any;
    try {
      A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [100, 100, 800, 200], name: "P" }], space: "comp", time: 0, expect: GUARD });
    } catch (e) {
      err = e;
    }
    expect(err && err.__code).toBe("comp_space_box_perspective");
  });
});

describe("maskEdit with space comp", () => {
  it("a rectangle on a layer that is only moved and scaled stays a rectangle, in layer pixels", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { anchor: [0, 0], position: [100, 50], scale: [50, 50], rotation: 0 });
    twinProbe(A, layer);
    // comp box [300, 150, 200, 100] -> layer box [(300-100)/0.5, (150-50)/0.5, 200/0.5, 100/0.5] = [400, 200, 400, 200]
    const r = plain(A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [300, 150, 200, 100], name: "Window" }], space: "comp", time: 1, expect: GUARD }));
    expect(r.space).toBe("comp");
    expect(r.space_time).toBe(1);
    expect(r.converted.add[0].shape).toBe("rect");
    expect(r.converted.add[0].box).toEqual([400, 200, 400, 200]);
    const list = A.maskList({ comp_id: comp.id, layer: { index: 1 } });
    expect(list.masks[0].box).toEqual([400, 200, 800, 400]);
    expect(r.transform_animated).toBe(false);
    expect(r.conversion.probe_batches).toBe(2);
  });

  it("a rotated layer gets the rectangle as a 4-vertex path and an ellipse as 4 bezier points with rotated tangents", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { anchor: [0, 0], position: [0, 0], scale: [100, 100], rotation: 90 });
    twinProbe(A, layer);
    // layer = rotate(-90) of comp: comp (x, y) -> layer (y, -x)
    const r = plain(A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [10, 20, 100, 50] }, { shape: "ellipse", box: [0, 0, 200, 100] }], space: "comp", expect: GUARD }));
    const rect = r.converted.add[0];
    expect(rect.shape).toBe("path");
    expect(rect.vertices).toHaveLength(4);
    expect(rect.vertices[0][0]).toBeCloseTo(20, 6);
    expect(rect.vertices[0][1]).toBeCloseTo(-10, 6);
    const ell = r.converted.add[1];
    expect(ell.shape).toBe("path");
    // the comp ellipse's first out-tangent is (k * 100, 0): in the layer it points along -y... rotated by -90: (0, -k*100)
    expect(ell.out_tangents[0][0]).toBeCloseTo(0, 6);
    expect(ell.out_tangents[0][1]).toBeCloseTo(-55.22847498, 4);
    // and both were written as paths: 4 vertices each
    const list = A.maskList({ comp_id: comp.id, layer: { index: 1 } });
    expect(list.masks.map((m: any) => m.vertices)).toEqual([4, 4]);
  });

  it("a mirrored layer (negative scale) also gets a path, so the vertex order is kept", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { anchor: [0, 0], position: [500, 0], scale: [-100, 100], rotation: 0 });
    twinProbe(A, layer);
    const r = plain(A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [100, 100, 50, 50] }], space: "comp", expect: GUARD }));
    expect(r.converted.add[0].shape).toBe("path");
    expect(r.converted.add[0].vertices[0][0]).toBeCloseTo(400, 6);
  });

  it("a path converts vertices and tangents as points: handle end minus vertex", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { anchor: [0, 0], position: [0, 0], scale: [200, 200], rotation: 0 });
    twinProbe(A, layer);
    const r = plain(
      A.maskEdit({
        comp_id: comp.id,
        layer: { index: 1 },
        add: [{ shape: "path", vertices: [[100, 100], [300, 100], [200, 300]], in_tangents: [[0, 0], [-20, 0], [0, 0]], out_tangents: [[20, 0], [0, 0], [0, 10]], closed: true }],
        space: "comp",
        expect: GUARD,
      })
    );
    const c = r.converted.add[0];
    expect(c.vertices).toEqual([[50, 50], [150, 50], [100, 150]]);
    // scale 200 % means the layer is twice as big: a comp tangent of 20 is 10 layer pixels
    expect(c.out_tangents[0]).toEqual([10, 0]);
    expect(c.in_tangents[1]).toEqual([-10, 0]);
    expect(c.out_tangents[2]).toEqual([0, 5]);
    expect(c.in_tangents[0]).toEqual([0, 0]);
    expect(c.closed).toBe(true);
  });

  it("reports transform_animated when the layer's position has keys", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { position: [100, 100] });
    layer.transform("ADBE Position").setValueAtTime(0, [100, 100, 0]);
    layer.transform("ADBE Position").setValueAtTime(2, [300, 100, 0]);
    twinProbe(A, layer);
    const r = plain(A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [300, 150, 200, 100] }], space: "comp", time: 1, expect: GUARD }));
    expect(r.transform_animated).toBe(true);
  });

  it("a parent's animated transform also counts", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    const parent = comp.layers.addNull();
    layer.parent = parent;
    parent.transform("ADBE Rotate Z").setValueAtTime(0, 0);
    parent.transform("ADBE Rotate Z").setValueAtTime(2, 45);
    twinProbe(A, layer);
    const chain = plain(A.compSpaceChain({ comp_id: comp.id, layer: { index: 2 }, time: 1 }));
    expect(chain.transform_animated).toBe(true);
    expect(chain.chain).toHaveLength(2);
    expect(chain.chain[1].rotation).toBeCloseTo(22.5, 6);
    expect(chain.pure_2d).toBe(true);
  });

  it("without space the shapes are written as given and the host never probes", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    const batches = twinProbe(A, layer);
    const r = plain(A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [10, 20, 100, 50] }], expect: GUARD }));
    expect(batches).toEqual([]);
    expect(r.space).toBeUndefined();
    expect(A.maskList({ comp_id: comp.id, layer: { index: 1 } }).masks[0].box).toEqual([10, 20, 110, 70]);
  });

  it("refuses a collapsed layer before opening an undo group, and a refused conversion leaves no mask behind", () => {
    const { comp, A, layer, host } = plateOnTransformedLayer();
    (layer as any).collapseTransformation = true;
    twinProbe(A, layer);
    let err: any;
    try {
      A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [10, 20, 100, 50] }], space: "comp", expect: GUARD });
    } catch (e) {
      err = e;
    }
    expect(err.__code).toBe("comp_space_collapsed");
    expect(err.__refused).toBe(true);
    expect(host.undo.begun).toBe(host.undo.ended);
    (layer as any).collapseTransformation = false;
    // an edge-on 3D layer is refused inside the group; the group is closed again and nothing was added
    layer.threeDLayer = true;
    twinProbe(A, layer, { map: (_op, p) => [p[0], 0] });
    const before = host.undo.begun;
    err = undefined;
    try {
      A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [10, 20, 100, 50] }], space: "comp", expect: GUARD });
    } catch (e) {
      err = e;
    }
    expect(err.__code).toBe("comp_space_edge_on");
    expect(host.undo.begun).toBe(before + 1);
    expect(host.undo.begun).toBe(host.undo.ended);
    expect(A.maskList({ comp_id: comp.id, layer: { index: 1 } }).count).toBe(0);
    expect(comp.stack.map((l: FakeLayer) => l.name)).not.toContain("Chroma comp-space probe");
  });

  it("a set that changes a shape converts it too, and leaves the other fields alone", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    setTransform(layer, { anchor: [0, 0], position: [0, 0], scale: [50, 50] });
    twinProbe(A, layer);
    A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [0, 0, 10, 10], name: "A" }], expect: GUARD });
    const r = plain(A.maskEdit({ comp_id: comp.id, layer: { index: 1 }, set: [{ mask: { name: "A" }, shape: "rect", box: [100, 100, 50, 50], opacity: 40 }], space: "comp", expect: GUARD }));
    expect(r.converted.set[0].box).toEqual([200, 200, 100, 100]);
    const m = A.maskList({ comp_id: comp.id, layer: { index: 1 } }).masks[0];
    expect(m.opacity).toBe(40);
    expect(m.box).toEqual([200, 200, 300, 300]);
  });
});

describe("pathsApply with space comp", () => {
  const shape = (vertices: Pt[]) => ({ vertices, inTangents: vertices.map(() => [0, 0]), outTangents: vertices.map(() => [0, 0]), closed: true });

  function withMask() {
    const ctx = plateOnTransformedLayer();
    ctx.A.maskEdit({ comp_id: ctx.comp.id, layer: { index: 1 }, add: [{ shape: "rect", box: [0, 0, 10, 10], name: "M" }], expect: GUARD });
    return ctx;
  }

  it("converts the vertices inside the write and reports what it wrote", () => {
    const { comp, A, layer } = withMask();
    setTransform(layer, { anchor: [0, 0], position: [100, 100], scale: [100, 100], rotation: 0 });
    twinProbe(A, layer);
    const target = { layer: { index: 1 }, mask: { index: 1 } };
    const r = plain(A.pathsApply({ comp_id: comp.id, target, path: shape([[110, 120], [210, 120], [210, 220]]), space: "comp", expect: GUARD }));
    expect(r.space).toBe("comp");
    expect(r.converted_path.vertices).toEqual([[10, 20], [110, 20], [110, 120]]);
    expect(r.wrote).toBe("value");
    const read = plain(A.pathsRead({ comp_id: comp.id, target }));
    expect(read.path.vertices).toEqual([[10, 20], [110, 20], [110, 120]]);
  });

  it("with time it writes a key at that time and converts at that time", () => {
    const { comp, A, layer } = withMask();
    setTransform(layer, { anchor: [0, 0], position: [100, 100], scale: [100, 100], rotation: 0 });
    twinProbe(A, layer);
    const target = { layer: { index: 1 }, mask: { index: 1 } };
    const r = plain(A.pathsApply({ comp_id: comp.id, target, path: shape([[110, 120], [210, 120], [210, 220]]), space: "comp", time: 1.5, expect: GUARD }));
    expect(r.wrote).toBe("key");
    expect(r.space_time).toBe(1.5);
  });

  it("refuses a shape-layer target before opening an undo group", () => {
    const { project, comp } = scene();
    const host = loadHost(project, ["layers.jsx", "compspace.jsx", "masks.jsx", "paths.jsx"]);
    const sh = comp.layers.addShape();
    const g = sh.group.property("ADBE Root Vectors Group") as any;
    expect(g).toBeTruthy();
    let err: any;
    try {
      host.A.pathsApply({ comp_id: comp.id, target: { layer: { index: 1 }, shape: {} }, path: shape([[0, 0], [1, 1]]), space: "comp", expect: GUARD });
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(host.undo.begun).toBe(0);
  });
});

describe("the real probe", () => {
  it("removes its temporary null even when a step throws (the simulation has no Point Control)", () => {
    const { comp, A, layer } = plateOnTransformedLayer();
    const before = comp.stack.length;
    let err: any;
    try {
      A.compSpaceProbe(comp, layer, 0, [{ op: "from", p: [1, 2] }]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(comp.stack).toHaveLength(before);
  });
});

describe("the probe's expressions", () => {
  it("a 3D layer is probed with fromCompToSurface (the camera ray onto its surface), a 2D layer with fromComp, the way back with toComp", () => {
    const { A } = plateOnTransformedLayer();
    const from = { op: "from", p: [10, 20] };
    expect(A.compSpaceProbeExpression(3, from, true)).toMatch(/layer\(3\).*L\.fromCompToSurface\(\[10, 20\]\)/);
    expect(A.compSpaceProbeExpression(3, from, false)).toMatch(/layer\(3\).*L\.fromComp\(\[10, 20\]\)/);
    expect(A.compSpaceProbeExpression(3, from, false)).not.toMatch(/fromCompToSurface/);
    expect(A.compSpaceProbeExpression(3, { op: "to", p: [1, 2] }, true)).toMatch(/\.toComp\(\[1, 2\]\)/);
  });
});
