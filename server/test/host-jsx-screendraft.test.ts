/**
 * screendraft.jsx run for real under node:vm against the simulated AE DOM: the five guide layers one create makes, the
 * comment that marks them, a second create that moves instead of duplicating, keys that follow a track, the read-back
 * through the comp-space chain and the remove. What the simulation cannot do is evaluate After Effects expressions, so the
 * outline's expression is checked as text (it is run for real only in After Effects: see qa/LIVE-CHECKLIST.md).
 */
import { describe, expect, it } from "vitest";
import { FakeProject, GUARD, loadHost } from "./support/fake-ae.js";

function scene() {
  const project = new FakeProject();
  // Strict references: a property held across an addProperty on its group (or a layer across a removal) is "Object is invalid", as in AE.
  project.strictRefs = true;
  project.strictAddRefs = true;
  const comp = project.addComp("Main", 480, 270, 4);
  const host = loadHost(project, ["layers.jsx", "compspace.jsx", "screendraft.jsx"]);
  host.A.createLayer({ comp_id: comp.id, type: "solid", name: "Plate", expect: GUARD });
  return { project, comp, host, A: host.A, undo: host.undo };
}

const CORNERS = [[160, 90], [320, 90], [320, 180], [160, 180]];
const ROLES = ["UL", "UR", "LR", "LL"];
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

describe("screendraftCreate", () => {
  it("makes four nulls and an outline at the top of the comp, as guide layers, in one undo group", () => {
    const { comp, A, undo } = scene();
    const r = plain(A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 1.5, plate: { name: "Plate" }, expect: GUARD }));
    expect(r.created.sort()).toEqual(["LL", "LR", "UL", "UR", "outline"]);
    expect(comp.stack).toHaveLength(6);
    // The new layers are the five on top; the plate is the last.
    expect(comp.stack[5].name).toBe("Plate");
    for (let i = 0; i < 4; i++) {
      const l = comp.stack.find((x: any) => x.name === `Screen draft ${ROLES[i]}`)!;
      expect(l.guideLayer).toBe(true);
      expect(l.locked).toBe(false);
      expect(l.shy).toBe(false);
      expect(l.label).toBe(11);
      expect(l.threeDLayer).toBe(false);
      expect(l.transform("ADBE Position").value.slice(0, 2)).toEqual(CORNERS[i]);
      expect(String(l.comment)).toMatch(new RegExp(`^Chroma AE MCP: ae_screen_draft ${ROLES[i]} \\{`));
      expect(r.layers[ROLES[i]]).toMatchObject({ id: l.id, name: `Screen draft ${ROLES[i]}` });
    }
    const outline = comp.stack.find((x: any) => x.name === "Screen draft outline")!;
    expect(outline.guideLayer).toBe(true);
    expect(String(outline.comment)).toMatch(/^Chroma AE MCP: ae_screen_draft outline/);
    expect(outline.transform("ADBE Position").value.slice(0, 2)).toEqual([0, 0]);
    expect(outline.transform("ADBE Scale").value.slice(0, 2)).toEqual([100, 100]);
    // A stroked closed path with no fill, whose path follows the nulls by expression.
    const contents = outline.property("ADBE Root Vectors Group");
    const group = contents.property(1);
    const names = [1, 2].map((i) => group.property("ADBE Vectors Group").property(i).matchName);
    expect(names).toEqual(["ADBE Vector Shape - Group", "ADBE Vector Graphic - Stroke"]);
    const path = group.property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
    expect(path.value.closed).toBe(true);
    expect(path.expression).toContain("createPath(p, [], [], true)");
    expect(path.expression).toContain("fromComp(L.toComp(L.anchorPoint))");
    for (const role of ROLES) expect(path.expression).toContain(`"Screen draft ${role}"`);
    // The top edge (UL to UR) is marked by a second, thicker, white segment: orientation is the corner names.
    const top = contents.property(2);
    expect(top.name).toBe("Top edge (UL to UR)");
    const topPath = top.property("ADBE Vectors Group").property(1).property("ADBE Vector Shape");
    expect(topPath.value.closed).toBe(false);
    expect(topPath.expression).toContain("createPath(p, [], [], false)");
    expect(topPath.expression).toContain('"Screen draft UL", "Screen draft UR"');
    const widths = [group, top].map((g: any) => g.property("ADBE Vectors Group").property(2).property("ADBE Vector Stroke Width").value);
    expect(widths[1]).toBe(widths[0] * 3);
  });

  it("opens and closes its own undo group", () => {
    const { comp, A, undo } = scene();
    const before = { begun: undo.begun, ended: undo.ended };
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    expect(undo.begun - before.begun).toBe(1);
    expect(undo.ended - before.ended).toBe(1);
  });

  it("moves an existing draft to the new corners instead of making a second one, and refuses with replace false", () => {
    const { comp, A } = scene();
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    const moved = [[100, 50], [300, 60], [310, 200], [90, 190]];
    const r = plain(A.screendraftCreate({ comp_id: comp.id, corners: moved, time: 2, expect: GUARD }));
    expect(r.created).toEqual([]);
    expect(r.moved.sort()).toEqual(["LL", "LR", "UL", "UR", "outline"]);
    expect(comp.stack).toHaveLength(6);
    expect(comp.stack.find((x: any) => x.name === "Screen draft UL")!.transform("ADBE Position").value.slice(0, 2)).toEqual(moved[0]);
    let err: any;
    try {
      A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, replace: false, expect: GUARD });
    } catch (e) {
      err = e;
    }
    expect(err.__refused).toBe(true);
    expect(err.__code).toBe("draft_exists");
    expect(comp.stack).toHaveLength(6);
  });

  it("makes only what is missing when part of a draft was deleted by hand", () => {
    const { comp, A } = scene();
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    comp.stack.find((x: any) => x.name === "Screen draft LR")!.remove();
    const r = plain(A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD }));
    expect(r.created).toEqual(["LR"]);
    expect(comp.stack.filter((x: any) => String(x.comment).startsWith("Chroma AE MCP: ae_screen_draft"))).toHaveLength(5);
  });

  it("keys the nulls over a track's range (follow_track), and a later create without keys takes them away", () => {
    const { comp, A } = scene();
    const times = [0, 0.5, 1];
    const keys = { times, corners: times.map((t) => CORNERS.map((c) => [c[0] + 10 * t, c[1] + 4 * t])) };
    const r = plain(A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, keys, track_id: "trk_x", expect: GUARD }));
    expect(r.keys).toBe(3);
    const ul = comp.stack.find((x: any) => x.name === "Screen draft UL")!;
    const pos = ul.transform("ADBE Position");
    expect(pos.numKeys).toBe(3);
    expect(pos.keyValue(3).slice(0, 2)).toEqual([170, 94]);
    expect(String(ul.comment)).toContain("\"track\":\"trk_x\"");
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    expect(pos.numKeys).toBe(0);
  });

  it("refuses bad corners, a missing plate and the wrong project, changing nothing", () => {
    const { comp, A } = scene();
    expect(() => A.screendraftCreate({ comp_id: comp.id, corners: CORNERS.slice(0, 3), time: 0, expect: GUARD })).toThrow(/four/);
    expect(() => A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, plate: { name: "Nope" }, expect: GUARD })).toThrow(/No layer named/);
    expect(() => A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: { project_path: "/somewhere/else.aep" } })).toThrow(/Target guard refused/);
    expect(comp.stack).toHaveLength(1);
  });
});

describe("screendraftRead", () => {
  it("finds the layers by their comment, not their name, with the chain to read the corners from", () => {
    const { comp, A, undo } = scene();
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    // The user renamed one: it is still the draft's.
    comp.stack.find((x: any) => x.name === "Screen draft UR")!.name = "my corner";
    // And a layer that only has the draft's name is the user's own.
    const decoy = comp.layers.addNull();
    decoy.name = "Screen draft UL";
    const begun = undo.begun;
    const r = plain(A.screendraftRead({ comp_id: comp.id, time: 1 }));
    expect(undo.begun).toBe(begun);
    expect(r.any).toBe(true);
    expect(Object.keys(r.layers).sort()).toEqual(["LL", "LR", "UL", "UR", "outline"]);
    expect(r.layers.UR.name).toBe("my corner");
    expect(r.layers.UL.id).not.toBe(decoy.id);
    expect(r.layers.LL.chain).toHaveLength(1);
    expect(r.layers.LL.chain[0].position.slice(0, 2)).toEqual(CORNERS[3]);
    expect(r.layers.LL.pure_2d).toBe(true);
    expect(r.time).toBe(1);
    expect(r.comp).toMatchObject({ width: 480, height: 270 });
  });

  it("reports no draft in a comp without one", () => {
    const { comp, A } = scene();
    const r = plain(A.screendraftRead({ comp_id: comp.id }));
    expect(r.any).toBe(false);
    expect(r.layers).toEqual({});
  });
});

describe("screendraftRemove", () => {
  it("takes the five layers out and nothing else, in one undo group; no_op without a draft", () => {
    const { comp, A, undo } = scene();
    expect(plain(A.screendraftRemove({ comp_id: comp.id, expect: GUARD }))).toMatchObject({ no_op: true, removed: [] });
    A.screendraftCreate({ comp_id: comp.id, corners: CORNERS, time: 0, expect: GUARD });
    const decoy = comp.layers.addNull();
    decoy.name = "Screen draft UL";
    const before = undo.begun;
    const r = plain(A.screendraftRemove({ comp_id: comp.id, expect: GUARD }));
    expect(undo.begun - before).toBe(1);
    expect(r.removed.map((x: any) => x.role).sort()).toEqual(["LL", "LR", "UL", "UR", "outline"]);
    expect(comp.stack.map((x: any) => x.name).sort()).toEqual(["Plate", "Screen draft UL"].sort());
  });
});
